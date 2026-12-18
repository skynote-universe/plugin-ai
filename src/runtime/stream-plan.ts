import type { DrawingQueue } from './drawing-queue';
import { StreamArrayReader, extractCompletedTopLevelValue } from './partial-json-stream';
import type { AIRunBudgets, AIProviderResponse, CanvasAITool } from '../types';

export type StreamVerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly callId: string; readonly reason: string; readonly hasEmitted: boolean };

// 同一响应只预执行首个无审批工具，后续调用必须等前序回执。
export class StreamPlan {
  private first?: string;
  private tool?: CanvasAITool;
  private reader?: StreamArrayReader;
  private options?: Record<string, unknown>;
  private readonly scheduled: string[] = [];
  private readonly completed: Record<string, unknown>[] = [];
  private emittedCount = 0;
  private acceptFailedReason?: string;

  constructor(
    private readonly budgets: AIRunBudgets,
    private readonly runId: string,
    private readonly queue: DrawingQueue,
    private readonly streams: Map<string, CanvasAITool>,
    private readonly commit: (id: string, fn: () => readonly string[]) => readonly string[]
  ) {}

  get pending() {
    return this.scheduled.length > 0;
  }

  get callId() {
    return this.first;
  }

  accept(id: string, tool: CanvasAITool | undefined, json: string | undefined) {
    this.first ??= id;
    if (
      this.acceptFailedReason ||
      id !== this.first ||
      !tool?.onStreamArgs ||
      !tool.streamArrayKey ||
      tool.requiresConfirmation ||
      tool.describeConfirmation ||
      !json ||
      json.length > this.budgets.maxToolArgsChars
    )
      return;
    if (this.tool && this.tool !== tool) {
      this.acceptFailedReason = '流式工具发生变化';
      return;
    }
    this.tool = tool;
    this.reader ??= new StreamArrayReader(tool.streamArrayKey);
    this.streams.set(id, tool);
    for (const item of this.reader.read(json)) {
      if (this.scheduled.length >= this.budgets.maxStagedNodes) break;
      if (!this.options) {
        this.options = this.reader.header(json);
        for (const key of tool.streamOptionKeys ?? []) this.options[key] = extractCompletedTopLevelValue(json, key);
      }
      this.scheduled.push(signature(item));
      this.queue.enqueue(() => {
        const completed = this.completed;
        const size = completed.push(item);
        tool.onStreamArgs!(json, {
          runId: this.runId,
          toolCallId: id,
          completedView: completed,
          get completed() {
            return completed.slice(0, size);
          },
          commitImmediate: (fn) => {
            const ids = this.commit(id, fn);
            if (ids.length > 0) this.emittedCount += ids.length;
            return ids;
          }
        });
      });
    }
  }

  verify(response: AIProviderResponse): StreamVerifyResult {
    if (!this.pending && !this.acceptFailedReason) return { ok: true };
    const id = this.first ?? '';
    const fail = (reason: string): StreamVerifyResult => ({
      ok: false,
      callId: id,
      reason,
      hasEmitted: this.emittedCount > 0
    });
    if (this.acceptFailedReason) return fail(this.acceptFailedReason);
    const call = response.toolCalls[0];
    const key = this.tool?.streamArrayKey;
    if (
      !key ||
      !call ||
      call.id !== this.first ||
      call.name !== this.tool?.name ||
      call.argumentsJson.length > this.budgets.maxToolArgsChars
    )
      return fail('流式调用与最终结果不一致');

    let final: Record<string, unknown>;
    try {
      final = JSON.parse(call.argumentsJson) as Record<string, unknown>;
    } catch {
      return fail('流式最终参数不是合法 JSON');
    }
    for (const [name, value] of Object.entries(this.options ?? {})) {
      if (signature(value) !== signature(final?.[name])) {
        return fail('流式绘制顶层参数与最终结果不一致：' + name);
      }
    }
    const items = final?.[key];
    if (!Array.isArray(items) || this.scheduled.some((item, i) => signature(items[i]) !== item)) {
      return fail('流式步骤与最终参数不一致');
    }
    return { ok: true };
  }
}

// 同一对象的属性顺序可随模型适配器变化，数组顺序则不能变化。
function signature(value: unknown) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]])
        )
      : v
  );
}
