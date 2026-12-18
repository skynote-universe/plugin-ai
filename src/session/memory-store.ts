/**
 * @file memory-store.ts
 * @description 平台中立的内存会话存储实现（供测试与无持久化宿主使用）
 */

import type { AIFileData, AIMessagePage, AISession, AISessionMessage, AISessionStore } from '../types';

export class MemoryAISessionStore implements AISessionStore {
  private readonly sessions = new Map<string, AISession>();
  private readonly messagesBySession = new Map<string, AISessionMessage[]>();

  async listSessions(documentId: string, signal?: AbortSignal): Promise<readonly AISession[]> {
    throwIfAborted(signal);
    return [...this.sessions.values()]
      .filter((s) => s.documentId === documentId && s.deletedAt === undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getSession(sessionId: string, signal?: AbortSignal): Promise<AISession | null> {
    throwIfAborted(signal);
    const found = this.sessions.get(sessionId);
    if (!found || found.deletedAt !== undefined) return null;
    return found;
  }

  async getMessages(
    sessionId: string,
    options?: { readonly cursor?: number; readonly limit?: number; readonly signal?: AbortSignal }
  ): Promise<AIMessagePage> {
    throwIfAborted(options?.signal);
    const list = this.messagesBySession.get(sessionId) ?? [];
    const limit = Math.max(1, options?.limit ?? 50);
    const filtered = options?.cursor === undefined ? list : list.filter((m) => m.seq < options.cursor!);
    const start = Math.max(0, filtered.length - limit);
    const page = filtered.slice(start);
    const hasMore = start > 0;
    return {
      messages: page,
      hasMore,
      nextCursor: hasMore ? page[0]?.seq : undefined
    };
  }

  async saveSession(session: AISession, signal?: AbortSignal, field?: 'title' | 'compactionCheckpoint'): Promise<void> {
    throwIfAborted(signal);
    const existing = this.sessions.get(session.id);
    if (existing && (existing.deletedAt !== undefined || existing.documentId !== session.documentId))
      throw new Error('会话已删除或画布已切换');
    const saved =
      existing && field
        ? { ...existing, [field]: session[field], updatedAt: Math.max(existing.updatedAt, session.updatedAt) }
        : session;
    if (
      existing &&
      field === 'compactionCheckpoint' &&
      (existing.compactionCheckpoint?.upToSeq ?? 0) >= (session.compactionCheckpoint?.upToSeq ?? 0)
    )
      return;

    this.sessions.set(session.id, saved);
    if (!this.messagesBySession.has(session.id)) {
      this.messagesBySession.set(session.id, []);
    }
  }

  async appendMessages(
    session: AISession,
    messages: readonly AISessionMessage[],
    signal?: AbortSignal,
    _files?: readonly AIFileData[],
    merge?: (current: AISession) => AISession
  ): Promise<void> {
    throwIfAborted(signal);
    const existing = this.sessions.get(session.id);
    if (existing && (existing.deletedAt !== undefined || existing.documentId !== session.documentId))
      throw new Error('会话已删除或画布已切换');
    const list = this.messagesBySession.get(session.id) ?? [];
    const ids = new Set(list.map((m) => m.id));
    let nextSeq = existing?.nextSeq ?? 1;
    const additions: AISessionMessage[] = [];
    for (const msg of messages) {
      if (msg.sessionId !== session.id) throw new Error('消息会话不匹配');
      if (ids.has(msg.id)) continue;
      ids.add(msg.id);
      additions.push({ ...msg, seq: nextSeq++ });
    }
    if (!additions.length) return;
    const metadata = existing && merge ? merge(existing) : session;
    const saved = { ...metadata, title: existing?.title ?? session.title, nextSeq };
    this.messagesBySession.set(session.id, list.concat(additions));
    this.sessions.set(session.id, saved);
  }

  async softDeleteSession(sessionId: string, deletedAt: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const existing = this.sessions.get(sessionId);
    if (!existing) return;
    this.sessions.set(sessionId, { ...existing, deletedAt, updatedAt: Math.max(existing.updatedAt, deletedAt) });
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('操作已取消', 'AbortError');
  }
}
