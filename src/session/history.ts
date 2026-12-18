import { buildCompactionPromptMessages, estimateTokens } from './context';
import type { AICompactionCheckpoint, AIProvider } from '../types';
import type { RunTimeout } from '../runtime/run-timeout';
import type { AISession, AISessionMessage, AISessionStore } from '../types';
import { waitForResult } from '../runtime/run-timeout';

// 数据库存储按消息分页，分页边界不一定是完整轮次。只在检查点处截断。
export async function loadActiveHistory(store: AISessionStore, session: AISession, signal: AbortSignal) {
  const pages: AISessionMessage[][] = [];
  const floor = session.compactionCheckpoint?.upToSeq ?? 0;
  let cursor: number | undefined;
  for (;;) {
    const page = await waitForResult(signal, () => store.getMessages(session.id, { cursor, limit: 500, signal }));
    const active = page.messages.filter((m) => m.seq > floor);
    pages.push(active);
    if (!page.hasMore || active.length < page.messages.length || active[0]?.seq === floor + 1) break;
    const next = page.nextCursor ?? active[0]?.seq;
    if (next === undefined || (cursor !== undefined && next >= cursor)) throw new Error('会话历史分页游标未前进');
    cursor = next;
  }
  return pages.reverse().flat();
}

/** 按整轮分批，最后一批完成前不推进存储检查点。 */
export async function summarizeHistory(
  messages: readonly AISessionMessage[],
  previous: AICompactionCheckpoint | undefined,
  provider: AIProvider,
  windowSize: number,
  signal: AbortSignal,
  deadline: RunTimeout,
  now: () => number
) {
  const ends: number[] = [];
  for (let i = 1; i < messages.length; i++) if (messages[i].role === 'user') ends.push(i);
  ends.push(messages.length);
  let start = 0,
    turn = 0,
    checkpoint = previous;
  while (start < messages.length) {
    let end = start;
    let upper = Math.min(ends.length, turn + 128);
    // 限定单次试算的轮次，避免长会话每批都重新序列化全部剩余历史。
    let candidate = upper;
    while (candidate > turn) {
      const next = ends[candidate - 1];
      const prompt = buildCompactionPromptMessages(checkpoint, messages.slice(start, next));
      if (estimateTokens(prompt, []) < windowSize) {
        end = next;
        turn = candidate;
        deadline.enter('model');
        const res = await waitForResult(signal, () =>
          provider.complete({
            messages: prompt,
            tools: [],
            signal,
            onDelta: () => {
              if (!signal.aborted) deadline.progress();
            }
          })
        );
        deadline.enter('other');
        signal.throwIfAborted();
        if (res.finishReason !== 'stop' || !res.text.trim()) return null;
        const last = messages[end - 1];
        checkpoint = { upToSeq: last.seq, upToMessageId: last.id, summary: res.text.trim(), updatedAt: now() };
        break;
      }
      upper = candidate - 1;
      candidate = Math.ceil((turn + upper) / 2);
    }
    if (end === start) return null;
    start = end;
  }
  return checkpoint ?? null;
}
