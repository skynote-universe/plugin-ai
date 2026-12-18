import type { AISessionMessage } from '../types';

// 已完成的调用必须与回执相邻，停止时的下一段文本单独成条。
export function finishTranscript(
  messages: AISessionMessage[],
  partial: string,
  stopped: boolean,
  appliedNodeIds: readonly string[],
  historyEntryId: string | undefined,
  create: () => AISessionMessage
) {
  discardUnansweredCalls(messages);
  let index = findLastAssistantIndex(messages);
  if (partial || (index < 0 && (stopped || appliedNodeIds.length || historyEntryId))) {
    index = messages.length;
    messages.push({ ...create(), content: partial });
  }
  if (index >= 0 && (stopped || appliedNodeIds.length || historyEntryId)) {
    messages[index] = {
      ...messages[index],
      ...(stopped ? { stopped: true } : {}),
      ...(appliedNodeIds.length ? { appliedNodeIds } : {}),
      ...(historyEntryId ? { historyEntryId } : {})
    };
  }
}
/** 停止或冲突可能打断一组并行工具调用，后续对话只能重放有回执的请求。 */
function discardUnansweredCalls(messages: AISessionMessage[]) {
  const index = findLastAssistantIndex(messages);
  const msg = messages[index];
  if (!msg?.toolCalls?.length) return;
  const answered = new Set(messages.slice(index + 1).map((m) => m.toolCallId));
  messages[index] = { ...msg, toolCalls: msg.toolCalls.filter((call) => answered.has(call.id)) };
}
function findLastAssistantIndex(messages: readonly AISessionMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') return i;
  }
  return -1;
}
