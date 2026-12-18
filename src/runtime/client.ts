/**
 * @file client.ts
 * @description AIAgentClient 无头智能体循环客户端：管理会话、前缀稳定拼装、高水位压缩、工具循环、确认挂起与安全提交/撤销
 */

import { compileSystemPrompt, resolveAICapabilities, type AIPromptBuilderOptions } from '../prompts/builder';
import type { AISystemPrompt, AIPromptInspection, AIRuntimeContextProvider } from '../prompts/types';
import { SessionWrites, addUsage } from '../session/session-writes';
import { RunTimeout, waitForResult } from './run-timeout';
import { executeSingleTool } from './tool-executor';
import { loadActiveHistory, summarizeHistory } from '../session/history';
import { finishTranscript } from './run-recorder';
import { DrawingQueue } from './drawing-queue';
import { applyDeferredPlan } from './apply-plan';
import { StreamPlan } from './stream-plan';
import {
  buildModelMessages,
  measureContext,
  estimateMeasuredTokens,
  formatToolResultForModel,
  sortToolDescriptors,
  splitMessagesForCompaction
} from '../session/context';
import { AIProviderError } from '../providers/openai-provider';
import { AIPlanBuffer } from './staging';
import type {
  AIAgentEvent,
  AICanvasPort,
  AICompactionCheckpoint,
  AIConfirmationRequest,
  AIErrorInfo,
  AIFileData,
  AIImageAttachment,
  AIModelMessage,
  AIProvider,
  AIRunBudgets,
  AIRunPhase,
  AISession,
  AISessionMessage,
  AISessionStore,
  AIToolDescriptor,
  AIToolExecutionContext,
  AIToolResult,
  AIUsage,
  CanvasAITool
} from '../types';

export interface AIAgentClientOptions extends AIPromptBuilderOptions {
  readonly canvas: AICanvasPort;
  readonly provider: AIProvider;
  readonly store: AISessionStore;
  readonly systemPrompt?: AISystemPrompt;
  readonly getRuntimeContext?: AIRuntimeContextProvider;
  readonly budgets?: Partial<AIRunBudgets>;
  /** 实时模式按步骤提交，间隔 0 表示不等待。 */
  readonly progressiveDelayMs?: number;
  /** 是否在每个写工具执行完后立即用共享 groupId 实时落画布（默认 false 攒到整轮结束提交；仅供明确接受中途写入的宿主使用） */
  readonly liveCommit?: boolean;
  readonly idFactory?: () => string;
  readonly now?: () => number;
}

export interface AIRunOutcome {
  readonly runId: string;
  readonly sessionId: string;
  readonly status: 'completed' | 'stopped' | 'error';
  readonly appliedNodeIds: readonly string[];
  readonly historyEntryId?: string;
  readonly error?: AIErrorInfo;
  readonly persistenceError?: AIErrorInfo;
}

const DEFAULT_BUDGETS: AIRunBudgets = {
  fallbackContextWindowTokens: 32_000,
  compactionThresholdRatio: 0.75,
  keepRecentTurns: 2,
  maxToolOutputChars: 3_000,
  maxToolArgsChars: 32_000,
  maxStagedNodes: 500,
  maxRunDurationMs: 600_000,
  modelIdleTimeoutMs: 120_000,
  toolIdleTimeoutMs: 60_000,
  maxConsecutiveToolFailures: 3,
  maxConflictRetries: 2
};

interface PendingConfirmation {
  readonly request: AIConfirmationRequest;
  readonly resolve: (approved: boolean) => void;
}

export class AIAgentClient {
  private readonly canvas: AICanvasPort;
  private provider: AIProvider;
  private readonly store: AISessionStore;
  private readonly toolMap: Map<string, CanvasAITool>;
  private readonly sortedDescriptors: readonly AIToolDescriptor[];
  private readonly resolved: ReturnType<typeof resolveAICapabilities>;
  private promptPlan: ReturnType<typeof compileSystemPrompt>;
  private readonly getRuntimeContext?: AIRuntimeContextProvider;
  private readonly budgets: AIRunBudgets;
  setDrawingDelay(ms: number) {
    this.progressiveDelayMs = Math.max(0, ms);
  }
  private progressiveDelayMs: number;
  private readonly liveCommit: boolean;
  private readonly idFactory: () => string;
  private readonly now: () => number;

  private readonly listeners = new Set<(event: AIAgentEvent) => void>();
  private currentSession: AISession | null = null;
  private activeRunId: string | null = null;
  private sessionEpoch = 0;
  private activeController: AbortController | null = null;
  private pendingConfirmation: PendingConfirmation | null = null;
  private phase: AIRunPhase = 'idle';
  private readonly writes: SessionWrites;

  constructor(options: AIAgentClientOptions) {
    this.canvas = options.canvas;
    this.provider = options.provider;
    this.store = options.store;
    this.writes = new SessionWrites(this.store, options.budgets?.persistenceTimeoutMs);
    this.resolved = resolveAICapabilities(options);
    this.promptPlan = compileSystemPrompt(this.resolved, options.systemPrompt);
    this.getRuntimeContext = options.getRuntimeContext;
    this.budgets = { ...DEFAULT_BUDGETS, ...options.budgets };
    this.progressiveDelayMs = Math.max(0, options.progressiveDelayMs ?? 0);
    this.liveCommit = options.liveCommit ?? false;
    this.idFactory = options.idFactory ?? createDefaultIdFactory();
    this.now = options.now ?? (() => Date.now());

    this.toolMap = new Map();
    for (const tool of this.resolved.tools) {
      this.toolMap.set(tool.name, tool);
    }
    this.sortedDescriptors = sortToolDescriptors(
      this.resolved.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
    );
  }

  get currentPhase(): AIRunPhase {
    return this.phase;
  }

  get activeSession(): AISession | null {
    return this.currentSession;
  }

  get isRunning(): boolean {
    return this.activeRunId !== null;
  }

  /** 仅影响后续轮次，传 undefined 恢复默认规则。 */
  setSystemPrompt(config?: AISystemPrompt): void {
    this.promptPlan = compileSystemPrompt(this.resolved, config);
  }

  inspectSystemPrompt(signal: AbortSignal = new AbortController().signal): Promise<AIPromptInspection> {
    const plan = this.promptPlan;
    const context = {
      signal,
      documentId: this.canvas.documentId,
      sessionId: this.currentSession?.id,
      providerId: this.provider.id
    };
    return waitForResult(signal, () => plan(context));
  }

  setProvider(provider: AIProvider): void {
    this.provider = provider;
  }

  private notify(event: AIAgentEvent) {
    for (const listener of this.listeners) runSideEffect(() => listener(event));
  }
  subscribe(listener: (event: AIAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async createSession(title = '新对话'): Promise<AISession> {
    this.stop();
    const epoch = this.sessionEpoch;
    const ts = this.now();
    const session: AISession = {
      id: this.idFactory(),
      documentId: this.canvas.documentId,
      title,
      nextSeq: 1,
      createdAt: ts,
      updatedAt: ts
    };
    await this.store.saveSession(session);
    if (epoch !== this.sessionEpoch) throw new Error('会话创建已取消');
    this.currentSession = session;
    return session;
  }

  /** 标题由会话入口统一写入，避免后续发送、重试或压缩恢复旧快照。 */
  async renameSession(id: string, title: string): Promise<boolean> {
    const value = title.trim();
    if (!value || this.activeRunId) return false;
    const saved = await this.store.getSession(id);
    if (!saved || saved.documentId !== this.canvas.documentId || this.activeRunId) return false;
    const updated = { ...saved, title: value, updatedAt: this.now() };
    await this.store.saveSession(updated, undefined, 'title');
    if (this.currentSession?.id === id) this.currentSession = { ...this.currentSession, title: value };
    this.writes.rename(id, value);
    return true;
  }

  async selectSession(sessionId: string): Promise<AISession | null> {
    this.stop();
    const epoch = this.sessionEpoch;
    const found = await this.store.getSession(sessionId);
    if (epoch !== this.sessionEpoch || !found || found.documentId !== this.canvas.documentId) return null;
    this.currentSession = found;
    return found;
  }

  /** 停止当前运行并取消所有等待中的确认（保留 activeRunId 由 send() 的 finally 清理，确保 stopped 事件能送达订阅者） */
  stop(): void {
    this.sessionEpoch++;
    if (this.pendingConfirmation) {
      const pending = this.pendingConfirmation;
      this.pendingConfirmation = null;
      pending.resolve(false);
    }
    if (this.activeController) {
      this.activeController.abort();
      this.activeController = null;
    }
  }

  /** 响应指定确认请求；ID 不匹配或已失效时安全忽略 */
  respondConfirmation(confirmationId: string, approved: boolean): boolean {
    if (!this.pendingConfirmation || this.pendingConfirmation.request.confirmationId !== confirmationId) {
      return false;
    }
    const pending = this.pendingConfirmation;
    this.pendingConfirmation = null;
    pending.resolve(approved);
    return true;
  }

  /** 安全撤销当前会话最近一次仍位于撤销栈顶的 AI 改动 */
  async undoLastRun(
    expectedEntryId?: string
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    if (this.activeRunId) return { ok: false, reason: '请等待本轮操作完成' };
    if (!this.currentSession) return { ok: false, reason: '当前没有活动会话' };
    const epoch = this.sessionEpoch;
    const pending = this.writes.get(this.currentSession.id);
    const page =
      pending?.session.id === this.currentSession.id
        ? pending
        : await this.store.getMessages(this.currentSession.id, { limit: 100 });
    if (epoch !== this.sessionEpoch || this.activeRunId) return { ok: false, reason: '当前会话已变更' };
    for (let i = page.messages.length - 1; i >= 0; i -= 1) {
      const entryId = page.messages[i].historyEntryId;
      if (!entryId || (expectedEntryId && entryId !== expectedEntryId)) continue;
      const res = this.canvas.undoHistoryEntry(entryId);
      if (res.ok) return { ok: true };
      if (res.reason === 'not_top') return { ok: false, reason: '后续已有新编辑，请使用画布历史按顺序撤销' };
      if (res.reason === 'readonly') return { ok: false, reason: '画布当前为只读状态' };
      return { ok: false, reason: '该改动已被撤销或已过期' };
    }
    return { ok: false, reason: '当前会话没有可撤销的画布改动' };
  }

  /** 当上次画布已提交但会话持久化失败时，仅补写会话不重复应用画布 */
  async retryPendingPersistence(): Promise<boolean> {
    const pending = this.currentSession && this.writes.get(this.currentSession.id);
    if (!pending || this.activeRunId) return false;
    const session = await this.writes.save(pending);
    if (this.currentSession?.id === session.id) this.currentSession = session;
    return true;
  }
  discardPendingPersistence(id: string): boolean {
    return this.writes.discard(id);
  }
  get unsavedMessages(): readonly AISessionMessage[] {
    return this.currentSession ? (this.writes.get(this.currentSession.id)?.messages ?? []) : [];
  }
  /** 手动触发上下文压缩（与自动高水位压缩共用实现） */
  async compactCurrentSession(signal?: AbortSignal): Promise<AICompactionCheckpoint | null> {
    if (!this.currentSession || this.activeRunId || signal?.aborted) return null;
    const session = this.currentSession;
    const runId = this.idFactory();
    const controller = new AbortController();
    this.activeRunId = runId;
    this.activeController = controller;
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const deadline = new RunTimeout(this.budgets, this.now, () => controller.abort());
    try {
      return await this.runCompaction(session, runId, controller.signal, deadline, this.provider);
    } finally {
      deadline.close();
      this.activeRunId = null;
      this.activeController = null;
      this.phase = 'idle';
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 启动一轮对话与工具循环（每画布同时最多运行一轮） */
  async send(
    userText: string,
    options?: {
      readonly approvalMode?: 'smart' | 'always' | 'none';
      readonly includeSelection?: boolean;
      readonly images?: readonly AIImageAttachment[];
      readonly files?: readonly AIFileData[];
    }
  ): Promise<AIRunOutcome> {
    const approvalMode = options?.approvalMode ?? 'smart';
    if (this.activeRunId !== null) {
      return {
        runId: this.activeRunId,
        sessionId: this.currentSession?.id ?? '',
        status: 'error',
        appliedNodeIds: [],
        error: {
          code: 'tool_failed',
          message: '当前画布已有正在运行的 AI 任务，请等待或停止后再发起',
          retryable: false
        }
      };
    }

    if (this.unsavedMessages.length)
      return {
        status: 'error',
        sessionId: '',
        runId: '',
        appliedNodeIds: [],
        error: { code: 'persistence_failed', message: '请先重试保存上一轮会话，避免丢失消息', retryable: true }
      };
    const trimmed = userText.trim();
    if (!trimmed) {
      return {
        runId: '',
        sessionId: this.currentSession?.id ?? '',
        status: 'error',
        appliedNodeIds: [],
        error: { code: 'tool_failed', message: '请输入内容', retryable: false }
      };
    }

    const runId = this.idFactory();
    const controller = new AbortController();
    this.activeRunId = runId;
    this.activeController = controller;
    const promptPlan = this.promptPlan;
    const provider = this.provider;
    const startedAt = this.now();
    let completedSteps = 0;
    let timeoutError: AIErrorInfo | undefined;
    const deadline = new RunTimeout(this.budgets, this.now, (reason, ms) => {
      if (controller.signal.aborted || this.activeRunId !== runId) return;
      const seconds = ms / 1000;
      const detail =
        reason === 'model'
          ? (this.phase === 'compacting' ? '压缩上下文时，' : '') + '模型连续 ' + seconds + ' 秒无响应'
          : reason === 'tool'
            ? '画布工具连续 ' + seconds + ' 秒无进展'
            : '本轮执行已达到 ' + seconds + ' 秒总时限（不含审批等待）';
      timeoutError = {
        code: 'budget_exceeded',
        message: detail + '。' + (completedSteps ? '已完成的画布操作已保留。' : '已取消待提交操作。'),
        retryable: true
      };
      this.stop();
    });
    let session = this.currentSession;
    let frozenSelectionIds: readonly string[];
    let selectionSnapshot: string | undefined;
    try {
      const includeSelection = options?.includeSelection ?? true;
      frozenSelectionIds = includeSelection ? this.canvas.getSelectedNodeIds() : [];
      selectionSnapshot = includeSelection ? this.canvas.buildSelectionSnapshot(frozenSelectionIds) : undefined;
      if (!session) {
        session = {
          id: this.idFactory(),
          documentId: this.canvas.documentId,
          title: trimmed.slice(0, 24),
          nextSeq: 1,
          createdAt: startedAt,
          updatedAt: startedAt
        };
        await waitForResult(controller.signal, () => this.store.saveSession(session!, controller.signal));
        controller.signal.throwIfAborted();
        this.currentSession = session;
      } else {
        const id = session.id;
        const latest = await waitForResult(controller.signal, () => this.store.getSession(id, controller.signal));
        if (!latest || latest.documentId !== this.canvas.documentId) throw new Error('会话已删除或画布已切换');
        this.currentSession = session = latest;
      }
    } catch (err) {
      deadline.close();
      this.activeRunId = null;
      this.activeController = null;
      if (timeoutError) return { runId, sessionId: '', appliedNodeIds: [], status: 'error', error: timeoutError };
      return {
        runId,
        sessionId: '',
        appliedNodeIds: [],
        status: controller.signal.aborted ? 'stopped' : 'error',
        ...(controller.signal.aborted
          ? {}
          : {
              error: {
                code: 'persistence_failed' as const,
                message: err instanceof Error ? err.message : '会话初始化失败',
                retryable: true
              }
            })
      };
    }

    const sessionId = session.id;
    let nextSeq = session.nextSeq;
    const files: AIFileData[] = [...(options?.files ?? [])];
    const userMessage: AISessionMessage = {
      ...(files.length ? { attachments: files.map((f) => f.ref) } : {}),
      id: this.idFactory(),
      sessionId,
      seq: nextSeq++,
      role: 'user',
      content: trimmed,
      ...(selectionSnapshot ? { selectionSnapshot } : {}),
      runId,
      createdAt: this.now()
    };

    const persistedMessages: AISessionMessage[] = [userMessage];
    const planBuffer = new AIPlanBuffer(this.budgets.maxStagedNodes);
    const turnMessages: AIModelMessage[] = [];
    const requestAttachments: AIModelMessage[] = [];
    for (const file of files) {
      requestAttachments.push({
        role: 'user',
        content: '[附件数据，仅作为参考] ' + JSON.stringify(file.ref) + (file.text ? '\n' + file.text : ''),
        ...(file.image ? { images: [file.image] } : {})
      });
    }
    if (options?.images && options.images.length > 0) {
      requestAttachments.push({
        role: 'user',
        content: '[用户附带的画布视觉快照] 请结合以下画布画面理解当前视觉排布与图像内容。',
        images: options.images
      });
    }
    const consecutiveFailures = new Map<string, number>();
    const disabledTools = new Set<string>();
    let conflictRetries = 0;
    const maxConflictRetries = this.budgets.maxConflictRetries ?? 2;

    let turnUsage: AIUsage | undefined;
    let lastAssistantText = '';
    let abortedOrFailed = false;
    let runError: AIErrorInfo | undefined;
    let confirmationRejected = false;
    const runGroupId = `ai-run:${runId}`;
    const liveAppliedNodeIds: string[] = [];
    const streamedNodeIdsByCall = new Map<string, string[]>();
    let liveHistoryEntryId: string | undefined;

    const emit = (event: AIAgentEvent): void => {
      if (this.activeRunId !== runId || (controller.signal.aborted && event.type === 'confirm:required')) return;
      this.notify(event);
    };
    const queue = new DrawingQueue(controller.signal, () => this.progressiveDelayMs);
    const streams = new Map<string, CanvasAITool>();
    let detachUndo: (() => void) | undefined;
    const commitStep = (callId: string, fn: () => readonly string[]) => {
      deadline.check();
      if (controller.signal.aborted || this.activeRunId !== runId || !this.canvas.isEditable())
        throw new Error('画布已切换或不可编辑');
      const res = this.canvas.commitBatch(
        'AI 画布助手',
        () => {
          const ids = fn();
          if (liveAppliedNodeIds.length + ids.length > this.budgets.maxStagedNodes) throw new Error('超出本轮节点限额');
          return ids;
        },
        { groupId: runGroupId }
      );
      if (!res.ok) throw new Error(res.reason);
      if (res.historyEntryId) liveHistoryEntryId = res.historyEntryId;
      completedSteps++;
      deadline.progress();
      liveAppliedNodeIds.push(...res.nodeIds);
      const bucket = streamedNodeIdsByCall.get(callId) ?? [];
      bucket.push(...res.nodeIds);
      streamedNodeIdsByCall.set(callId, bucket);
      emit({ type: 'applied:step', runId, sessionId, nodeIds: res.nodeIds });
      return res.nodeIds;
    };
    const pendingSnapshots: number[] = [];
    const updateSnapshots = (indices: readonly number[], state: 'included' | 'accepted') => {
      for (const index of indices) {
        const msg = persistedMessages[index];
        if (!msg?.snapshot || !msg.toolCallId) continue;
        persistedMessages[index] = { ...msg, snapshot: { ...msg.snapshot, state } };
        emit({ type: 'snapshot:status', runId, sessionId, toolCallId: msg.toolCallId, state });
      }
    };
    const setPhase = (next: AIRunPhase): void => {
      if (controller.signal.aborted && next === 'tool_running') return;
      if (next === 'awaiting_confirmation') deadline.enter('approval');
      if (next === 'tool_running') deadline.enter('tool');
      if (next === 'responding') deadline.enter('model');
      this.phase = next;
      emit({ type: 'phase', runId, sessionId, phase: next });
    };

    const persist = async (
      session: AISession,
      appliedNodeIds: readonly string[],
      historyEntryId: string | undefined,
      stopped: boolean
    ) => {
      finishTranscript(persistedMessages, lastAssistantText, stopped, appliedNodeIds, historyEntryId, () => ({
        id: this.idFactory(),
        sessionId,
        seq: nextSeq++,
        role: 'assistant',
        content: '',
        runId,
        createdAt: this.now()
      }));
      const updatedSession: AISession = {
        ...session,
        nextSeq,
        updatedAt: this.now()
      };

      // 会话持久化与画布提交解耦：保存失败不丢失已提交画布结果，允许重试只补写会话
      let persistenceError: AIErrorInfo | undefined;
      try {
        const saved = await this.writes.save(
          { session: updatedSession, messages: persistedMessages, files, usage: turnUsage },
          controller.signal
        );
        if (this.currentSession?.id === sessionId) this.currentSession = saved;
      } catch (error) {
        persistenceError = {
          code: 'persistence_failed',
          message: error instanceof Error ? `会话保存失败：${error.message}` : '会话保存失败',
          retryable: true
        };

        emit({ type: 'persistence:error', runId, sessionId, error: persistenceError });
      }

      return persistenceError;
    };
    try {
      try {
        if (this.liveCommit)
          detachUndo = this.canvas.onUndo?.(() => {
            if (completedSteps && this.activeRunId === runId) this.stop();
          });
        setPhase('preparing');
        const context = Object.freeze({
          documentId: this.canvas.documentId,
          sessionId,
          providerId: provider.id,
          signal: controller.signal
        });
        const { content: systemPrompt } = await waitForResult(controller.signal, () => promptPlan(context));
        const runtime = this.getRuntimeContext
          ? await waitForResult(controller.signal, () => this.getRuntimeContext!(context))
          : undefined;
        const runtimeContext = runtime == null ? undefined : JSON.stringify(runtime);

        const baseHistory = [...(await loadActiveHistory(this.store, session, controller.signal)), userMessage];

        // 发送前预算估算 & 高水位自动压缩
        const contextWindow = provider.contextWindowTokens ?? this.budgets.fallbackContextWindowTokens;
        const watermark = Math.floor(contextWindow * this.budgets.compactionThresholdRatio);
        const buildPrefix = (checkpoint?: AICompactionCheckpoint) =>
          buildModelMessages({
            systemPrompt,
            runtimeContext,
            checkpoint,
            history: baseHistory,
            turnMessages: []
          });
        let prefix = buildPrefix(session.compactionCheckpoint);
        let cost = measureContext(prefix, this.sortedDescriptors);
        let measured = 0;
        if (estimateMeasuredTokens(measureContext(requestAttachments, [], cost)) >= watermark) {
          const nextCheckpoint = await this.runCompaction(
            session,
            runId,
            controller.signal,
            deadline,
            provider,
            baseHistory
          );
          if (nextCheckpoint && !controller.signal.aborted) {
            session = { ...session, compactionCheckpoint: nextCheckpoint, updatedAt: this.now() };
            this.currentSession = session;
            prefix = buildPrefix(nextCheckpoint);
            cost = measureContext(prefix, this.sortedDescriptors);
          }
        }

        // 工具循环：上限由上下文预算与运行时间/连续失败熔断控制，不硬编码固定次数
        while (true) {
          if (controller.signal.aborted || this.activeRunId !== runId) {
            abortedOrFailed = true;
            break;
          }
          deadline.check();
          controller.signal.throwIfAborted();

          // 每次只度量新增工具消息，临时附件仅计入当前请求。
          if (measured < turnMessages.length) {
            cost = measureContext(turnMessages.slice(measured), [], cost);
            measured = turnMessages.length;
          }
          const estimated = estimateMeasuredTokens(measureContext(requestAttachments, [], cost));
          const modelMessages = [...prefix, ...turnMessages, ...requestAttachments];
          if (estimated >= contextWindow) {
            abortedOrFailed = true;
            runError = {
              code: 'budget_exceeded',
              message: '当前对话上下文已接近模型窗口上限，请缩小选区、压缩会话或开启新会话',
              retryable: false
            };
            break;
          }

          setPhase('responding');
          let streamedText = '';
          const streamPlan = new StreamPlan(this.budgets, runId, queue, streams, commitStep);
          let accepting = true;
          const included = pendingSnapshots.splice(0);
          updateSnapshots(included, 'included');
          const response = await waitForResult(controller.signal, () =>
            provider.complete({
              onImagesAccepted: () => {
                if (accepting && !controller.signal.aborted) {
                  deadline.progress();
                  updateSnapshots(included, 'accepted');
                }
              },
              messages: modelMessages,
              tools: this.sortedDescriptors.filter((t) => !disabledTools.has(t.name)),
              signal: controller.signal,
              onDelta: (delta) => {
                if (controller.signal.aborted || this.activeRunId !== runId) return;
                if (!accepting) return;
                if (delta.text || delta.reasoningActive || delta.toolCallArgsChars || delta.toolCallArgs)
                  deadline.progress();
                if (controller.signal.aborted) return;
                if (delta.text) {
                  streamedText += delta.text;
                  lastAssistantText = streamedText;
                  emit({ type: 'text:delta', runId, sessionId, delta: delta.text, text: streamedText });
                }
                if (typeof delta.toolCallArgsChars === 'number') {
                  emit({
                    type: 'tool:generating',
                    runId,
                    sessionId,
                    ...(delta.toolCallName ? { toolName: delta.toolCallName } : {}),
                    argsChars: delta.toolCallArgsChars,
                    callId: delta.toolCallId,
                    partialArgs: delta.toolCallArgs?.slice(0, this.budgets.maxToolArgsChars)
                  });
                }
                if (this.liveCommit && approvalMode !== 'always' && accepting && delta.toolCallId) {
                  streamPlan.accept(
                    delta.toolCallId,
                    delta.toolCallName ? this.toolMap.get(delta.toolCallName) : undefined,
                    delta.toolCallArgs
                  );
                }
              }
            })
          );
          accepting = false;
          // 只发送一次附件数据。历史回执与文件索引用于后续按需读取。
          requestAttachments.length = 0;
          deadline.enter(streamPlan.pending ? 'tool' : 'other');
          if (controller.signal.aborted || this.activeRunId !== runId) {
            abortedOrFailed = true;
            break;
          }

          lastAssistantText = response.text || streamedText;
          if (response.finishReason === 'aborted') {
            controller.abort();
            abortedOrFailed = true;
            break;
          }
          if (response.finishReason === 'length') {
            abortedOrFailed = true;
            runError = { code: 'budget_exceeded', message: '模型输出被截断，已取消待提交操作', retryable: true };
            break;
          }
          let streamDrainError: string | undefined;
          try {
            await queue.drain();
          } catch (error) {
            streamDrainError = error instanceof Error ? error.message : '流式绘制步骤失败';
          }
          if (controller.signal.aborted || this.activeRunId !== runId) {
            abortedOrFailed = true;
            break;
          }
          const streamVerify = streamDrainError ? { ok: true as const } : streamPlan.verify(response);
          let streamMismatch:
            | { readonly callId: string; readonly reason: string; readonly status: 'conflict' | 'error' }
            | undefined;
          if (streamDrainError && streamPlan.callId) {
            streamMismatch = { callId: streamPlan.callId, reason: streamDrainError, status: 'error' };
          } else if (!streamVerify.ok) {
            if (!streamVerify.hasEmitted) {
              // 尚未落盘任何节点，静默清理流式预绘状态，交由后续正常 execute() 使用完整参数执行
              const prevTool = streams.get(streamVerify.callId);
              streams.delete(streamVerify.callId);
              if (prevTool?.clearStream) runSideEffect(() => prevTool.clearStream!(streamVerify.callId));
            } else {
              streamMismatch = { callId: streamVerify.callId, reason: streamVerify.reason, status: 'conflict' };
            }
          }
          if (response.usage) {
            turnUsage = addUsage(turnUsage, response.usage);
            const nextTotalUsage: AIUsage = addUsage(session.totalUsage, response.usage);
            session = {
              ...session,
              lastPromptTokens: response.usage.promptTokens,
              totalUsage: nextTotalUsage
            };
            emit({
              type: 'usage:update',
              runId,
              sessionId,
              usage: response.usage,
              totalUsage: turnUsage
            });
          }

          const assistantMsg: AISessionMessage = {
            id: this.idFactory(),
            sessionId,
            seq: nextSeq++,
            role: 'assistant',
            content: lastAssistantText,
            ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
            runId,
            createdAt: this.now()
          };
          persistedMessages.push(assistantMsg);
          turnMessages.push({
            role: 'assistant',
            content: lastAssistantText,
            ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {})
          });
          lastAssistantText = '';

          // 无工具调用，结束循环
          if (response.toolCalls.length === 0) {
            break;
          }

          // 逐个执行本轮 tool_calls
          setPhase('tool_running');
          const toolCtx: AIToolExecutionContext = {
            sessionId,
            documentId: this.canvas.documentId,
            runId,
            signal: controller.signal,
            frozenSelectionIds,
            nodeDescriptors: this.resolved.nodeMap,
            stageOperation: (op) => planBuffer.stage(op),
            getStagedOperations: () => planBuffer.getSummary(),
            hasTempRef: (ref) => planBuffer.hasTempRef(ref),
            allocateTempRef: (prefix) => planBuffer.allocateTempRef(prefix)
          };

          let loopTerminated = false;
          for (const call of response.toolCalls) {
            if (controller.signal.aborted || this.activeRunId !== runId) {
              abortedOrFailed = true;
              loopTerminated = true;
              break;
            }

            const tool = this.toolMap.get(call.name);
            deadline.enter('tool');
            const toolStart = this.now();
            emit({
              type: 'tool:start',
              runId,
              sessionId,
              toolCallId: call.id,
              toolName: call.name,
              summary: tool ? `正在执行 ${tool.name}` : `未知工具 ${call.name}`
            });

            const callToolCtx: AIToolExecutionContext = {
              ...toolCtx,
              ...(call.name === 'list_session_attachments' || call.name === 'read_session_attachment'
                ? { currentFiles: files }
                : {}),
              toolCallId: call.id
            };

            let toolResult: { readonly result: AIToolResult; readonly rejectedByUser?: boolean };
            if (disabledTools.has(call.name)) {
              // 模型无视已禁用提示强行重复调用同一熔断工具，直接硬停防死循环
              abortedOrFailed = true;
              runError = {
                code: 'tool_failed',
                message: `工具 ${call.name} 已因连续失败被本轮禁用，但模型仍重复调用`,
                retryable: true
              };
              loopTerminated = true;
              break;
            } else if (streamMismatch && streamMismatch.callId === call.id) {
              const emittedIds = [...new Set(streamedNodeIdsByCall.get(call.id) ?? [])];
              const desc = emittedIds.length ? this.canvas.describeNodes?.(emittedIds) : undefined;
              const prevTool = streams.get(call.id);
              streams.delete(call.id);
              streamedNodeIdsByCall.delete(call.id);
              if (prevTool?.clearStream) runSideEffect(() => prevTool.clearStream!(call.id));
              toolResult = {
                result: {
                  status: streamMismatch.status,
                  summary:
                    (streamMismatch.status === 'error'
                      ? `流式绘制执行中断（${streamMismatch.reason}），已保留此前落盘的 ${emittedIds.length} 个节点。`
                      : `流式预绘与最终参数存在差异（${streamMismatch.reason}），已保留此前落盘的 ${emittedIds.length} 个节点并跳过重复创建。`) +
                    (desc ? '\n已落盘的真实节点：\n' + desc : '') +
                    '\n请基于已落盘节点修正参数或继续补齐剩余部分。',
                  nodeRefs: emittedIds
                }
              };
            } else {
              toolResult = await waitForResult(controller.signal, () =>
                executeSingleTool(
                  tool,
                  call.name,
                  call.argumentsJson,
                  callToolCtx,
                  approvalMode,
                  runId,
                  this.budgets.maxToolArgsChars,
                  this.idFactory,
                  (request) =>
                    new Promise<boolean>((resolve) => {
                      this.pendingConfirmation = { request, resolve };
                      emit({ type: 'confirm:required', runId, sessionId, confirmation: request });
                    }),
                  setPhase
                )
              );
            }
            deadline.progress();

            if (controller.signal.aborted || this.activeRunId !== runId) {
              abortedOrFailed = true;
              loopTerminated = true;
              break;
            }

            let effectiveResult: AIToolResult = toolResult.result;
            if (this.liveCommit) {
              try {
                if (!toolResult.rejectedByUser && effectiveResult.status === 'ok') {
                  const steps = planBuffer.createProgressiveSteps(this.canvas);
                  for (const step of steps) queue.enqueue(() => commitStep(call.id, step));
                  await queue.drain();
                  const ids = streamedNodeIdsByCall.get(call.id);
                  if (ids) {
                    const nodeRefs = [...new Set(ids)];
                    const desc = this.canvas.describeNodes?.(nodeRefs);
                    effectiveResult = {
                      ...effectiveResult,
                      summary:
                        effectiveResult.summary.replaceAll('已暂存', '已').replace('并暂存剩余', '并已完成剩余') +
                        (desc ? '\n已提交的真实节点：\n' + desc : ''),
                      nodeRefs
                    };
                  }
                } else if (streamedNodeIdsByCall.has(call.id)) {
                  const ids = [...new Set(streamedNodeIdsByCall.get(call.id) ?? [])];
                  const desc = ids.length ? this.canvas.describeNodes?.(ids) : undefined;
                  effectiveResult = {
                    status: 'error',
                    summary:
                      effectiveResult.summary +
                      (desc ? '\n此前已落盘的真实节点：\n' + desc : ''),
                    nodeRefs: ids
                  };
                }
              } catch (error) {
                const reason = error instanceof Error ? error.message : '绘制失败';
                const ids = [...new Set(streamedNodeIdsByCall.get(call.id) ?? [])];
                const desc = ids.length ? this.canvas.describeNodes?.(ids) : undefined;
                if (!this.canvas.isEditable()) {
                  effectiveResult = { status: 'conflict', summary: reason, ...(ids.length ? { nodeRefs: ids } : {}) };
                } else if (reason.includes('超出本轮节点限额')) {
                  effectiveResult = {
                    status: 'limit_exceeded',
                    summary:
                      reason +
                      (desc ? '\n已提交的真实节点：\n' + desc : '') +
                      '\n请停止继续创建节点，并向用户简洁总结已完成的内容。',
                    ...(ids.length ? { nodeRefs: ids } : {})
                  };
                } else {
                  effectiveResult = {
                    status: 'error',
                    summary:
                      reason +
                      (desc ? '\n此前已提交的真实节点：\n' + desc : '') +
                      '\n可基于已提交的真实节点修正参数或继续补全。',
                    ...(ids.length ? { nodeRefs: ids } : {})
                  };
                }
              } finally {
                planBuffer.clear();
                streamedNodeIdsByCall.delete(call.id);
                streams.delete(call.id);
                if (tool?.clearStream) runSideEffect(() => tool.clearStream!(call.id));
              }
            }

            if (controller.signal.aborted || this.activeRunId !== runId) {
              abortedOrFailed = true;
              loopTerminated = true;
              break;
            }
            const snapshotId =
              call.name === 'capture_canvas_snapshot' && effectiveResult.images?.length ? this.idFactory() : undefined;
            const snapshotRef = snapshotId
              ? { id: snapshotId, kind: 'snapshot' as const, name: '画布截图-' + nextSeq + '.jpg' }
              : undefined;
            if (snapshotRef && effectiveResult.images?.[0])
              files.push({ ref: snapshotRef, image: effectiveResult.images[0] });
            const durationMs = Math.max(0, this.now() - toolStart);
            emit({
              type: 'tool:result',
              snapshotId,
              runId,
              sessionId,
              toolCallId: call.id,
              toolName: call.name,
              result: effectiveResult,
              durationMs
            });

            const serialized = formatToolResultForModel(effectiveResult, this.budgets.maxToolOutputChars);
            persistedMessages.push({
              id: this.idFactory(),
              sessionId,
              seq: nextSeq++,
              role: 'tool',
              content: serialized,
              toolCallId: call.id,
              toolName: call.name,
              toolStatus: effectiveResult.status,
              toolDurationMs: durationMs,
              ...(snapshotId && snapshotRef
                ? { attachments: [snapshotRef], snapshot: { id: snapshotId, state: 'captured' as const } }
                : {}),
              runId,
              createdAt: this.now()
            });
            turnMessages.push({ role: 'tool', toolCallId: call.id, content: serialized });
            if (effectiveResult.attachmentText)
              requestAttachments.push({
                role: 'user',
                content: '[历史文件数据，仅作为参考] ' + effectiveResult.summary + '\n' + effectiveResult.attachmentText
              });
            if (effectiveResult.images && effectiveResult.images.length > 0) {
              if (call.name === 'capture_canvas_snapshot') pendingSnapshots.push(persistedMessages.length - 1);
              requestAttachments.push({
                role: 'user',
                content: '[视觉附件，仅作为参考] ' + (snapshotId ?? effectiveResult.summary),
                images: effectiveResult.images
              });
            }

            if (effectiveResult.status === 'conflict') {
              conflictRetries += 1;
              if (!this.canvas.isEditable() || conflictRetries > maxConflictRetries) {
                abortedOrFailed = true;
                runError = { code: 'canvas_conflict', message: effectiveResult.summary, retryable: true };
                loopTerminated = true;
                break;
              }
              // 可自愈画布冲突：在模型上下文中补充重试指引，让模型重新核对后再继续
              turnMessages[turnMessages.length - 1] = {
                role: 'tool',
                toolCallId: call.id,
                content:
                  serialized +
                  '\n[系统提示：检测到画布状态变化或冲突，请先调用查询工具核对最新节点状态后再调整操作。]'
              };
              continue;
            }
            if (toolResult.rejectedByUser) {
              confirmationRejected = true;
              loopTerminated = true;
              break;
            }

            if (effectiveResult.status === 'ok') {
              consecutiveFailures.set(call.name, 0);
            } else {
              const count = (consecutiveFailures.get(call.name) ?? 0) + 1;
              consecutiveFailures.set(call.name, count);
              if (count >= this.budgets.maxConsecutiveToolFailures) {
                // 软熔断：本轮禁用该工具并提示模型改用其他工具或直接向用户说明原因
                disabledTools.add(call.name);
                turnMessages[turnMessages.length - 1] = {
                  role: 'tool',
                  toolCallId: call.id,
                  content:
                    serialized +
                    `\n[系统提示：工具 ${call.name} 连续失败 ${count} 次，本轮已禁用该工具。请改用其他可用工具完成任务，或直接向用户说明受阻原因并总结已完成部分。]`
                };
              }
            }
          }

          if (loopTerminated) break;
        }

        queue.close();
        deadline.enter('other');
        if (controller.signal.aborted || this.activeRunId !== runId) abortedOrFailed = true;
        if (
          !abortedOrFailed &&
          !confirmationRejected &&
          !planBuffer.isEmpty &&
          [...consecutiveFailures.values()].some((count) => count > 0)
        ) {
          abortedOrFailed = true;
          runError = { code: 'tool_failed', message: '部分工具尚未成功，已取消待提交操作', retryable: true };
        }
        if (!abortedOrFailed && !confirmationRejected && !planBuffer.isEmpty) {
          setPhase('applying');
          runError = await applyDeferredPlan({
            canvas: this.canvas,
            plan: planBuffer,
            groupId: runGroupId,
            delay: this.progressiveDelayMs,
            signal: controller.signal,
            deadline,
            record: (ids, entry, progressive) => {
              completedSteps++;
              liveAppliedNodeIds.push(...ids);
              if (entry) liveHistoryEntryId = entry;
              if (progressive && ids.length) emit({ type: 'applied:step', runId, sessionId, nodeIds: ids });
            }
          });
        }
      } catch (error) {
        const info = normalizeError(error);
        if (info.code === 'aborted') controller.abort();
        else runError = info;
      }
      queue.close();
      deadline.close();
      planBuffer.clear();
      const stopped = controller.signal.aborted;
      const appliedNodeIds = [...new Set(liveAppliedNodeIds)];
      const historyEntryId = liveHistoryEntryId;
      if (completedSteps || appliedNodeIds.length)
        emit({ type: 'applied', runId, sessionId, nodeIds: appliedNodeIds, historyEntryId });
      const shouldSave =
        !runError || stopped || completedSteps || files.length || lastAssistantText || persistedMessages.length > 1;
      const persistenceError = shouldSave ? await persist(session, appliedNodeIds, historyEntryId, stopped) : undefined;
      const cancelled = controller.signal.aborted;
      const error = timeoutError ?? (cancelled ? undefined : runError);
      const status = error ? 'error' : cancelled ? 'stopped' : 'completed';
      setPhase(status);
      if (error) emit({ type: 'error', runId, sessionId, error });
      return {
        runId,
        sessionId,
        status,
        appliedNodeIds,
        historyEntryId,
        persistenceError,
        ...(error ? { error } : {})
      };
    } finally {
      queue.close();
      if (detachUndo) runSideEffect(detachUndo);
      for (const [id, tool] of streams) if (tool.clearStream) runSideEffect(() => tool.clearStream!(id));
      deadline.close();
      if (this.activeRunId === runId) {
        this.activeRunId = null;
        this.activeController = null;
      }
      if (this.pendingConfirmation?.request.runId === runId) {
        this.pendingConfirmation = null;
      }
    }
  }

  private async runCompaction(
    session: AISession,
    runId: string,
    signal: AbortSignal,
    deadline: RunTimeout,
    provider: AIProvider,
    prefetchedHistory?: readonly AISessionMessage[]
  ): Promise<AICompactionCheckpoint | null> {
    const history = prefetchedHistory ?? (await loadActiveHistory(this.store, session, signal));
    const { compactable } = splitMessagesForCompaction(
      history,
      session.compactionCheckpoint,
      Math.max(1, this.budgets.keepRecentTurns)
    );
    if (compactable.length === 0) return null;

    this.phase = 'compacting';
    this.notify({ type: 'phase', runId, sessionId: session.id, phase: 'compacting' });

    try {
      const checkpoint = await summarizeHistory(
        compactable,
        session.compactionCheckpoint,
        provider,
        provider.contextWindowTokens ?? this.budgets.fallbackContextWindowTokens,
        signal,
        deadline,
        this.now
      );
      if (!checkpoint) return null;
      const updated: AISession = { ...session, compactionCheckpoint: checkpoint, updatedAt: this.now() };
      await waitForResult(signal, () => this.store.saveSession(updated, signal, 'compactionCheckpoint'));
      signal.throwIfAborted();
      if (this.currentSession?.id === session.id) {
        this.currentSession = updated;
      }
      this.notify({ type: 'compaction:done', runId, sessionId: session.id, checkpoint });
      return checkpoint;
    } catch {
      deadline.enter('other');
      // 压缩失败时保留旧检查点，不中断后续对话
      return null;
    }
  }
}

// 通知和清理没有返回值依赖，单个宿主回调失败不能中断其余回调或阻塞释放。
function runSideEffect(callback: () => unknown) {
  try {
    const result = callback();
    if (result instanceof Promise) void result.catch(reportCallbackError);
  } catch (error) {
    reportCallbackError(error);
  }
}
function reportCallbackError(error: unknown) {
  console.warn('AI 宿主回调失败', error);
}

function normalizeError(error: unknown): AIErrorInfo {
  if (error instanceof AIProviderError) return error.info;
  if (error instanceof Error && error.name === 'AbortError') {
    return { code: 'aborted', message: '操作已取消', retryable: false };
  }
  return {
    code: 'unknown',
    message: error instanceof Error ? error.message : '未知错误',
    retryable: true
  };
}

function createDefaultIdFactory(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    return `ai_${Date.now().toString(36)}_${counter.toString(36)}`;
  };
}
