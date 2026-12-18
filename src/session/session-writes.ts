import { waitForResult } from '../runtime/run-timeout';
import type { AISession, AISessionMessage, AISessionStore, AIFileData, AIUsage } from '../types';

interface TurnWrite {
  readonly session: AISession;
  readonly messages: readonly AISessionMessage[];
  readonly files: readonly AIFileData[];
  readonly usage?: AIUsage;
}

export function addUsage(previous: AIUsage | undefined, delta: AIUsage): AIUsage {
  const cached = (previous?.cachedPromptTokens ?? 0) + (delta.cachedPromptTokens ?? 0);
  return {
    promptTokens: (previous?.promptTokens ?? 0) + delta.promptTokens,
    completionTokens: (previous?.completionTokens ?? 0) + delta.completionTokens,
    ...(cached ? { cachedPromptTokens: cached } : {})
  };
}

/** 每个会话最多保留一个待补写轮次。重试只写原始消息，绝不重新执行工具。 */
export class SessionWrites {
  private readonly pending = new Map<string, TurnWrite>();
  constructor(
    private readonly store: AISessionStore,
    private readonly timeout = 15000
  ) {}
  get(id: string) {
    return this.pending.get(id);
  }
  discard(id: string) {
    return this.pending.delete(id);
  }
  rename(id: string, title: string) {
    const write = this.get(id);
    if (write) this.pending.set(id, { ...write, session: { ...write.session, title } });
  }
  async save(write: TurnWrite, signal?: AbortSignal): Promise<AISession> {
    const { session, messages, files, usage } = write;
    const controller = new AbortController();
    const abort = () => controller.abort();
    // 已停止的轮次仍要保存部分结果；保存期间新来的停止信号则中断等待。
    if (!signal?.aborted) signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('保存会话超时，请重试')), this.timeout);
    let committed = session;
    try {
      await waitForResult(controller.signal, () =>
        this.store.appendMessages(session, messages, controller.signal, files, (current) => {
          // 写事务中的会话可能已有其他客户端提交的轮次，只累加本轮增量。
          committed = {
            ...current,
            nextSeq: current.nextSeq + messages.length,
            updatedAt: Math.max(current.updatedAt, session.updatedAt),
            ...(usage
              ? { lastPromptTokens: session.lastPromptTokens, totalUsage: addUsage(current.totalUsage, usage) }
              : {})
          };
          return committed;
        })
      );
      this.pending.delete(session.id);
      return committed;
    } catch (error) {
      this.pending.set(session.id, write);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}
