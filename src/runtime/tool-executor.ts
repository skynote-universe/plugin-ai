import type { AIConfirmationRequest, AIRunPhase, AIToolExecutionContext, AIToolResult, CanvasAITool } from '../types';
export async function executeSingleTool(
  tool: CanvasAITool | undefined,
  toolName: string,
  argumentsJson: string,
  ctx: AIToolExecutionContext,
  approvalMode: 'smart' | 'always' | 'none',
  runId: string,
  maxToolArgsChars: number,
  idFactory: () => string,
  confirm: (request: AIConfirmationRequest) => Promise<boolean>,
  setPhase: (phase: AIRunPhase) => void
): Promise<{ readonly result: AIToolResult; readonly rejectedByUser?: boolean }> {
  if (!tool) {
    return { result: { status: 'not_found', summary: `未注册工具 "${toolName}"` } };
  }
  if (argumentsJson.length > maxToolArgsChars) {
    return {
      result: { status: 'limit_exceeded', summary: `工具参数体积超过上限 (${maxToolArgsChars} 字符)` }
    };
  }

  let parsed: unknown;
  try {
    parsed = argumentsJson.trim() ? JSON.parse(argumentsJson) : {};
  } catch {
    return { result: { status: 'invalid_args', summary: '工具参数不是合法的 JSON 格式' } };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { result: { status: 'invalid_args', summary: '工具参数必须是 JSON 对象' } };
  }

  if (tool.validate) {
    const check = tool.validate(parsed);
    if (!check.ok) {
      return { result: { status: 'invalid_args', summary: check.reason ?? '工具参数校验未通过' } };
    }
  }

  const args = parsed as Record<string, unknown>;
  const confirmSpec = tool.describeConfirmation
    ? tool.describeConfirmation(args, ctx)
    : tool.requiresConfirmation
      ? { required: true, summary: `确认执行 ${tool.name}`, targetIds: [], affectedCount: 0 }
      : { required: false, summary: '', targetIds: [], affectedCount: 0 };

  const isCurrent = confirmSpec.isCurrent;
  if (approvalMode !== 'none' && (confirmSpec.required || (approvalMode === 'always' && !tool.readOnly))) {
    ctx.signal.throwIfAborted();
    setPhase('awaiting_confirmation');
    ctx.signal.throwIfAborted();
    const request: AIConfirmationRequest = {
      confirmationId: idFactory(),
      runId,
      toolName: tool.name,
      summary:
        confirmSpec.summary ||
        (Array.isArray(args.steps) ? '将按顺序执行 ' + args.steps.length + ' 个绘制步骤。' : '允许本次操作写入画布？'),
      targetIds: confirmSpec.targetIds,
      affectedCount: confirmSpec.affectedCount
    };
    const approved = await confirm(request);
    setPhase('tool_running');
    if (!approved) {
      return {
        result: { status: 'rejected', summary: '用户拒绝了该操作，本轮待应用计划已取消' },
        rejectedByUser: true
      };
    }
  }

  try {
    ctx.signal.throwIfAborted();
    if (isCurrent && !isCurrent())
      return {
        result: { status: 'conflict', summary: '操作目标在确认期间已变化，请先重新查询最新节点状态后再发起' }
      };
    const result = await tool.execute(
      args,
      !isCurrent
        ? ctx
        : {
            ...ctx,
            stageOperation(op) {
              // 敏感操作始终整体执行，避免在渐进步骤间扩大授权范围。
              return ctx.stageOperation({
                ...op,
                progressiveSteps: undefined,
                apply(resolver) {
                  ctx.signal.throwIfAborted();
                  if (!isCurrent()) throw new Error('操作目标已变化，请重新发起');
                  return op.apply(resolver);
                }
              });
            }
          }
    );
    return { result };
  } catch (error) {
    return {
      result: {
        status: 'error',
        summary: error instanceof Error ? error.message : '工具执行异常'
      }
    };
  }
}
