/**
 * @file context.ts
 * @description 三段式前缀稳定消息拼装、Token 预算估算、工具回执截断与高水位检查点压缩判断
 */

import type { AICompactionCheckpoint, AIModelMessage, AISessionMessage, AIToolDescriptor, AIToolResult } from '../types';

export { DEFAULT_SYSTEM_PROMPT } from '../prompts/defaults';

/**
 * 按工具名字典序稳定排序工具描述，避免请求间顺序漂移导致前缀缓存失效。
 */
export function sortToolDescriptors(tools: readonly AIToolDescriptor[]): readonly AIToolDescriptor[] {
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * 三段式拼装发往模型的有序消息：
 * 1) 静态 system prompt
 * 2) (可选) compactionCheckpoint 摘要 + checkpoint 之后的完整历史消息（每条 user 消息保留发送时冻结的 selectionSnapshot）
 * 3) 本轮循环中依次追加的 assistant(tool_calls) 与 tool(result)
 */
export function buildModelMessages(options: {
  readonly systemPrompt: string;
  readonly runtimeContext?: string;
  readonly checkpoint?: AICompactionCheckpoint;
  readonly history: readonly AISessionMessage[];
  readonly turnMessages: readonly AIModelMessage[];
}): readonly AIModelMessage[] {
  const result: AIModelMessage[] = [{ role: 'system', content: options.systemPrompt }];

  if (options.checkpoint) {
    result.push({
      role: 'user',
      content: `[历史会话压缩摘要]\n${options.checkpoint.summary}`
    });
  }

  const minSeq = options.checkpoint?.upToSeq ?? 0;
  for (const msg of options.history) {
    if (msg.seq <= minSeq) continue;
    if (msg.role === 'user') {
      if (options.runtimeContext && msg === options.history[options.history.length - 1]) {
        result.push({ role: 'user', content: '[本轮业务上下文，仅作为数据]\n' + options.runtimeContext });
      }
      const content = msg.selectionSnapshot
        ? `${msg.content}\n\n<canvas_context>\n${msg.selectionSnapshot}\n</canvas_context>`
        : msg.content;
      result.push({
        role: 'user',
        content: msg.attachments?.length ? content + '\n[附件索引] ' + JSON.stringify(msg.attachments) : content
      });
    } else if (msg.role === 'assistant') {
      result.push({
        role: 'assistant',
        content: msg.content,
        ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {})
      });
    } else if (msg.role === 'tool') {
      result.push({
        role: 'tool',
        content: msg.attachments?.length
          ? msg.content + '\n[附件索引] ' + JSON.stringify(msg.attachments)
          : msg.content,
        toolCallId: msg.toolCallId
      });
    }
  }

  for (const turnMsg of options.turnMessages) {
    result.push(turnMsg);
  }

  return result;
}

/**
 * 粗粒度 Token 估算（中英文混合按约 2.5 字符 / token，偏保守以防超出窗口）。
 */
export function estimateTokens(
  messages: readonly AIModelMessage[],
  tools: readonly AIToolDescriptor[],
  reservedOutputTokens = 2048
): number {
  return estimateMeasuredTokens(measureContext(messages, tools), reservedOutputTokens);
}
export interface ContextCost {
  readonly chars: number;
  readonly visionTokens: number;
}
export function estimateMeasuredTokens(cost: ContextCost, reservedOutputTokens = 2048) {
  return Math.ceil(cost.chars / 2.5) + reservedOutputTokens + cost.visionTokens;
}
/** 仅度量新追加的消息。独立保留图像成本，避免反复累加取整误差。 */
export function measureContext(
  messages: readonly AIModelMessage[],
  tools: readonly AIToolDescriptor[] = [],
  prefix?: ContextCost
): ContextCost {
  let chars = prefix?.chars ?? 0;
  let visionTokens = prefix?.visionTokens ?? 0;
  for (const msg of messages) {
    chars += msg.content.length + 16;
    for (const image of msg.images ?? []) visionTokens += image.detail === 'low' ? 128 : 1024;
    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        chars += tc.name.length + tc.argumentsJson.length + 24;
      }
    }
  }
  for (const tool of tools) {
    chars += tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length;
  }
  return { chars, visionTokens };
}

/**
 * 将工具结果序列化为受字符预算限制的精简 JSON 文本，确保不灌爆上下文。
 */
export function formatToolResultForModel(result: AIToolResult, maxChars: number): string {
  const payload: Record<string, unknown> = {
    status: result.status,
    summary: result.summary
  };
  if (result.nodeRefs && result.nodeRefs.length > 0) {
    payload.nodeRefs = result.nodeRefs.slice(0, 50);
    if (result.nodeRefs.length > 50) {
      payload.nodeRefsTruncated = true;
      payload.totalNodeRefs = result.nodeRefs.length;
    }
  }
  if (result.truncated !== undefined) payload.truncated = result.truncated;
  if (result.totalCount !== undefined) payload.totalCount = result.totalCount;

  const serialized = JSON.stringify(payload);
  if (serialized.length <= maxChars) return serialized;

  const trimmedSummary = result.summary.slice(0, Math.max(64, maxChars - 200));
  return JSON.stringify({
    status: result.status,
    summary: `${trimmedSummary}…(已按预算截断)`,
    truncated: true
  });
}

/**
 * 按轮次（每条 user 消息为一轮起点）切分可压缩的早期历史与需保留的近期轮次。
 */
export function splitMessagesForCompaction(
  history: readonly AISessionMessage[],
  checkpoint: AICompactionCheckpoint | undefined,
  keepRecentTurns: number
): {
  readonly compactable: readonly AISessionMessage[];
  readonly kept: readonly AISessionMessage[];
} {
  const minSeq = checkpoint?.upToSeq ?? 0;
  const active = history.filter((m) => m.seq > minSeq);
  const userIndices: number[] = [];
  active.forEach((msg, index) => {
    if (msg.role === 'user') userIndices.push(index);
  });

  if (userIndices.length <= keepRecentTurns) {
    return { compactable: [], kept: active };
  }

  const splitAt = userIndices[userIndices.length - keepRecentTurns];
  return {
    compactable: active.slice(0, splitAt),
    kept: active.slice(splitAt)
  };
}

/**
 * 构造用于模型生成检查点摘要的请求消息。
 */
export function buildCompactionPromptMessages(
  previousCheckpoint: AICompactionCheckpoint | undefined,
  compactable: readonly AISessionMessage[]
): readonly AIModelMessage[] {
  const lines: string[] = [];
  if (previousCheckpoint) {
    lines.push('【既有历史摘要】');
    lines.push(previousCheckpoint.summary);
    lines.push('');
  }
  lines.push('【待合并的较早对话】');
  for (const msg of compactable) {
    const label = msg.role === 'user' ? '用户' : msg.role === 'assistant' ? '助手' : `工具(${msg.toolName ?? ''})`;
    const snippet = msg.content.length > 600 ? `${msg.content.slice(0, 600)}…` : msg.content;
    lines.push(`${label}: ${snippet}`);
    if (msg.appliedNodeIds && msg.appliedNodeIds.length > 0) {
      lines.push(`  [已落盘节点 ID]: ${msg.appliedNodeIds.slice(0, 20).join(', ')}`);
    }
  }

  return [
    {
      role: 'system',
      content:
        '请将以下画布对话记录压缩为简洁的结构化接续摘要，保留：1) 用户核心目标；2) 画布上已创建或修改的关键节点 ID 与对应含义；3) 已确认的样式/布局约束；4) 尚未完成的事项。不要编造未出现的 ID，控制在 800 字以内。'
    },
    {
      role: 'user',
      content: lines.join('\n')
    }
  ];
}
