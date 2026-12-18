/**
 * @file types.ts
 * @description @skynote/plugin-ai 公开协议与数据结构定义（平台中立）
 */

import type { Point, RectBounds } from '@skynote/core';
import type { AINodeDescriptor } from './protocol/node-registry';

export const AI_PLUGIN_ID = '@skynote/plugin-ai';

/** 标准化错误码，便于宿主 UI 按类型提示与重试 */
export type AIErrorCode =
  | 'auth_invalid'
  | 'endpoint_unreachable'
  | 'rate_limited'
  | 'canvas_conflict'
  | 'persistence_failed'
  | 'tool_failed'
  | 'budget_exceeded'
  | 'aborted'
  | 'unknown';

export interface AIErrorInfo {
  readonly code: AIErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

export interface AIToolCall {
  readonly id: string;
  readonly name: string;
  /** 模型返回的完整 JSON 字符串，执行前做解析与 Schema 校验 */
  readonly argumentsJson: string;
  /** Provider 透传元数据（如 Gemini OpenAI 兼容层返回的 extra_content.google.thought_signature） */
  readonly extraContent?: Readonly<Record<string, unknown>>;
}

export interface AIFileRef {
  readonly id: string;
  readonly name: string;
  readonly kind: 'image' | 'text' | 'canvas' | 'snapshot';
}

export interface AIFileData {
  readonly ref: AIFileRef;
  readonly original?: Blob;
  readonly image?: AIImageAttachment;
  readonly text?: string;
}

export interface AIImageAttachment {
  /** 标准 Data URL（如 data:image/jpeg;base64,...），消息中只保存引用，文件由宿主独立存储 */
  readonly dataUrl: string;
  readonly detail?: 'low' | 'high' | 'auto';
  readonly caption?: string;
}

export interface AIModelMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  /** 仅用于单次多模态请求，消息历史不内嵌图片数据 */
  readonly images?: readonly AIImageAttachment[];
  readonly toolCallId?: string;
  readonly toolCalls?: readonly AIToolCall[];
}

export interface AIToolDescriptor {
  readonly name: string;
  readonly description: string;
  /** 对象型 JSON Schema (type: "object") */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface AIUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** Provider 实际上报的 Prompt 前缀缓存命中 Token 数 */
  readonly cachedPromptTokens?: number;
}

export interface AIProviderRequest {
  /** 内置适配器在包含图片的请求得到 HTTP 成功响应时通知。 */
  readonly onImagesAccepted?: () => void;
  readonly messages: readonly AIModelMessage[];
  readonly tools: readonly AIToolDescriptor[];
  readonly signal: AbortSignal;
  readonly onDelta?: (delta: {
    /** 仅报告模型推理活动，不转发推理内容 */
    readonly reasoningActive?: boolean;
    readonly text?: string;
    readonly toolCallId?: string;
    readonly toolCallName?: string;
    readonly toolCallArgs?: string;
    readonly toolCallArgsChars?: number;
  }) => void;
}

export interface AIProviderResponse {
  readonly text: string;
  readonly toolCalls: readonly AIToolCall[];
  readonly finishReason: 'stop' | 'tool_calls' | 'length' | 'aborted';
  readonly usage?: AIUsage;
}

export interface AIProvider {
  readonly id: string;
  readonly label?: string;
  /** 模型上下文窗口上限（未知时省略，引擎使用保守预算） */
  readonly contextWindowTokens?: number;
  complete(request: AIProviderRequest): Promise<AIProviderResponse>;
  testConnection?(
    signal?: AbortSignal
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: AIErrorInfo }>;
}

/** 工具回执状态码 */
export type AIToolStatusCode =
  'ok' | 'invalid_args' | 'not_found' | 'conflict' | 'rejected' | 'limit_exceeded' | 'error';

export interface AIToolResult {
  readonly attachmentText?: string;
  readonly status: AIToolStatusCode;
  /** 喂回模型的精简语义回执（不含原始大文档 JSON） */
  readonly summary: string;
  /** 本次工具涉及的真实或计划内临时节点引用 */
  readonly nodeRefs?: readonly string[];
  readonly truncated?: boolean;
  readonly totalCount?: number;
  /** 可选瞬态视觉快照（如 capture_canvas_snapshot），仅注入下次请求，持久化由宿主单独处理 */
  readonly images?: readonly AIImageAttachment[];
}

export interface AIToolValidationResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface AIConfirmationRequest {
  readonly confirmationId: string;
  readonly runId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly targetIds: readonly string[];
  readonly affectedCount: number;
}

export interface AIPlanPrecondition {
  readonly nodeId: string;
  readonly expectedVersion?: string;
  readonly expectedText?: string;
  readonly mustExist: boolean;
}

export interface AIStagedOperation {
  readonly id: string;
  readonly toolName: string;
  readonly label: string;
  readonly kind: 'append' | 'modify' | 'delete';
  /** 计划内生成的临时引用 ID，供后续工具衔接 */
  readonly tempRefs: readonly string[];
  readonly preconditions: readonly AIPlanPrecondition[];
  /** 在同步 document.batch() 内执行，返回实际新建/修改的真实节点 ID 列表 */
  apply(resolver: AITempRefResolver): readonly string[];
  /** 可选渐进式微步骤：启用渐进绘制时按序逐批执行（共享同一 groupId 保持一步撤销） */
  readonly progressiveSteps?: readonly ((resolver: AITempRefResolver) => readonly string[])[];
}

export interface AITempRefResolver {
  resolve(ref: string): string | undefined;
  register(tempRef: string, realId: string): void;
}

export interface AIPlanSummaryItem {
  readonly toolName: string;
  readonly label: string;
  readonly kind: 'append' | 'modify' | 'delete';
  readonly tempRefs: readonly string[];
}

export interface AIToolStreamContext {
  /** 仅在同步回调内读取的累计视图。跨步骤保存请使用 completed 快照。 */
  readonly completedView?: readonly Record<string, unknown>[];
  readonly completed?: readonly Record<string, unknown>[];
  readonly runId: string;
  readonly toolCallId: string;
  /** 立即以当前轮共享 groupId 提交增量节点到画布（保持一步撤销） */
  commitImmediate(fn: () => readonly string[]): readonly string[];
}

export interface AIToolExecutionContext {
  readonly sessionId?: string;
  readonly currentFiles?: readonly AIFileData[];
  readonly documentId: string;
  readonly runId: string;
  readonly toolCallId?: string;
  readonly signal: AbortSignal;
  /** 冻结发送时的选区节点 ID 列表 */
  readonly frozenSelectionIds: readonly string[];
  /** 已注册节点语义描述符映射（供查询工具输出特有状态与非常规布局约束） */
  readonly nodeDescriptors?: ReadonlyMap<string, AINodeDescriptor>;
  /** 暂存一条写操作，待本轮结束后统一复核并经同步 document.batch() 提交 */
  stageOperation(
    op: Omit<AIStagedOperation, 'id'>
  ): { readonly ok: true; readonly operationId: string } | { readonly ok: false; readonly reason: string };
  /** 读取当前已暂存计划的摘要与临时引用 */
  getStagedOperations(): readonly AIPlanSummaryItem[];
  /** 检查某个临时引用是否已在计划中声明 */
  hasTempRef(tempRef: string): boolean;
  /** 分配计划内唯一临时引用 ID */
  allocateTempRef(prefix: string): string;
}

export interface CanvasAITool extends AIToolDescriptor {
  readonly readOnly: boolean;
  /** 默认按影响范围动态判定或固定需要确认；按需模式下删除与覆盖既有正文必须确认 */
  readonly requiresConfirmation?: boolean;
  /** 按实际目标动态判断是否需要确认及确认摘要 */
  describeConfirmation?(
    args: Record<string, unknown>,
    ctx: AIToolExecutionContext
  ): {
    readonly required: boolean;
    readonly summary: string;
    readonly targetIds: readonly string[];
    readonly affectedCount: number;
    /** 校验确认时的目标、内容和级联范围仍然有效 */
    readonly isCurrent?: () => boolean;
  };
  validate?(args: unknown): AIToolValidationResult;
  /** 可选流式增量绘制钩子：在工具参数流式传输期间每闭合一个完整元素即可实时画到画布 */
  readonly streamArrayKey?: string;
  /** 在首步冻结并与最终参数核对的顶层字段，包含可选且尚未出现的布局参数。 */
  readonly streamOptionKeys?: readonly string[];
  clearStream?(callId: string): void;
  onStreamArgs?(partialArgsJson: string, ctx: AIToolStreamContext): void;
  execute(args: Record<string, unknown>, ctx: AIToolExecutionContext): Promise<AIToolResult>;
}

/** 压缩锚点：UI 保留完整原始消息，模型上下文从此锚点之后拼装 */
export interface AICompactionCheckpoint {
  readonly upToSeq: number;
  readonly upToMessageId: string;
  readonly summary: string;
  readonly updatedAt: number;
}

export interface AISession {
  readonly id: string;
  readonly documentId: string;
  readonly title: string;
  readonly compactionCheckpoint?: AICompactionCheckpoint;
  readonly lastPromptTokens?: number;
  /** 会话累计 Token 用量（含前缀缓存命中统计） */
  readonly totalUsage?: AIUsage;
  readonly nextSeq: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt?: number;
}

export interface AISessionMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  /** 发送时冻结并附着在该条用户消息上的选区摘要，保证前缀缓存稳定复用 */
  readonly selectionSnapshot?: string;
  readonly attachments?: readonly AIFileRef[];
  readonly toolCalls?: readonly AIToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolStatus?: AIToolStatusCode;
  readonly toolDurationMs?: number;
  /** 本地截图回执，不随历史消息再次发给模型。 */
  readonly snapshot?: { readonly id: string; readonly state: 'captured' | 'included' | 'accepted' };
  /** 该轮应用到画布的真实节点 ID，用于点击定位 */
  readonly appliedNodeIds?: readonly string[];
  /** 对应的历史撤销条目 ID，用于安全撤销校验 */
  readonly historyEntryId?: string;
  readonly runId?: string;
  readonly stopped?: boolean;
  readonly createdAt: number;
}

export interface AIMessagePage {
  readonly messages: readonly AISessionMessage[];
  readonly nextCursor?: number;
  readonly hasMore: boolean;
}

export interface AISessionStore {
  listSessions(documentId: string, signal?: AbortSignal): Promise<readonly AISession[]>;
  getSession(sessionId: string, signal?: AbortSignal): Promise<AISession | null>;
  getMessages(
    sessionId: string,
    options?: { readonly cursor?: number; readonly limit?: number; readonly signal?: AbortSignal }
  ): Promise<AIMessagePage>;
  saveSession(session: AISession, signal?: AbortSignal, field?: 'title' | 'compactionCheckpoint'): Promise<void>;
  /** 原子追加消息并更新对应会话元数据；重复 ID 按幂等去重 */
  appendMessages(
    session: AISession,
    messages: readonly AISessionMessage[],
    signal?: AbortSignal,
    files?: readonly AIFileData[],
    /** 在写事务内合并最新元数据。序号由存储从当前 nextSeq 连续分配。 */
    merge?: (current: AISession) => AISession
  ): Promise<void>;
  softDeleteSession(sessionId: string, deletedAt: number, signal?: AbortSignal): Promise<void>;
}

/** 宿主画布端口：将插件与具体文档引擎/编辑器解耦 */
export interface AICanvasPort {
  readonly documentId: string;
  isEditable(): boolean;
  onUndo?(listener: () => void): () => void;
  getViewportCenter(): Point;
  getViewportBounds(): RectBounds | null;
  getSelectedNodeIds(): readonly string[];
  /** 校验前置条件（节点存活与相关正文未漂移） */
  verifyPreconditions(
    preconditions: readonly AIPlanPrecondition[]
  ): { readonly ok: true } | { readonly ok: false; readonly conflicts: readonly string[] };
  /** 在单个同步 document.batch() 中执行全部暂存写操作；传入相同 groupId 可将渐进微批合并为一步撤销 */
  commitBatch(
    label: string,
    fn: () => readonly string[],
    options?: { readonly groupId?: string }
  ):
    | { readonly ok: true; readonly nodeIds: readonly string[]; readonly historyEntryId?: string }
    | { readonly ok: false; readonly reason: string };
  /** 仅当撤销栈顶与 historyEntryId 精确一致时执行撤销 */
  undoHistoryEntry(
    historyEntryId: string
  ): { readonly ok: true } | { readonly ok: false; readonly reason: 'not_top' | 'empty' | 'readonly' };
  /** 读取当前选区的语义摘要文本（附在最新 user 消息尾部） */
  buildSelectionSnapshot(nodeIds: readonly string[]): string | undefined;
  /** 可选：读取指定真实节点的坐标与尺寸摘要，供分阶段作画下一轮精准衔接 */
  describeNodes?(nodeIds: readonly string[]): string | undefined;
}

export type AIRunPhase =
  | 'idle'
  | 'preparing'
  | 'responding'
  | 'tool_running'
  | 'awaiting_confirmation'
  | 'applying'
  | 'compacting'
  | 'completed'
  | 'stopped'
  | 'error';

export type AIAgentEvent =
  | { readonly type: 'phase'; readonly runId: string; readonly sessionId: string; readonly phase: AIRunPhase }
  | {
      readonly type: 'text:delta';
      readonly runId: string;
      readonly sessionId: string;
      readonly delta: string;
      readonly text: string;
    }
  | {
      readonly type: 'tool:generating';
      readonly runId: string;
      readonly sessionId: string;
      readonly toolName?: string;
      readonly argsChars: number;
      readonly callId?: string;
      readonly partialArgs?: string;
    }
  | {
      readonly type: 'tool:start';
      readonly runId: string;
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly summary: string;
    }
  | {
      readonly type: 'snapshot:status';
      readonly runId: string;
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly state: 'included' | 'accepted';
    }
  | {
      readonly type: 'tool:result';
      readonly snapshotId?: string;
      readonly runId: string;
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly result: AIToolResult;
      readonly durationMs: number;
    }
  | {
      readonly type: 'confirm:required';
      readonly runId: string;
      readonly sessionId: string;
      readonly confirmation: AIConfirmationRequest;
    }
  | {
      readonly type: 'usage:update';
      readonly runId: string;
      readonly sessionId: string;
      readonly usage: AIUsage;
      readonly totalUsage: AIUsage;
    }
  | {
      readonly type: 'applied:step';
      readonly runId: string;
      readonly sessionId: string;
      readonly nodeIds: readonly string[];
    }
  | {
      readonly type: 'applied';
      readonly runId: string;
      readonly sessionId: string;
      readonly nodeIds: readonly string[];
      readonly historyEntryId?: string;
    }
  | {
      readonly type: 'compaction:done';
      readonly runId: string;
      readonly sessionId: string;
      readonly checkpoint: AICompactionCheckpoint;
    }
  | {
      readonly type: 'persistence:error';
      readonly runId: string;
      readonly sessionId: string;
      readonly error: AIErrorInfo;
    }
  | { readonly type: 'error'; readonly runId: string; readonly sessionId: string; readonly error: AIErrorInfo };

export interface AIRunBudgets {
  /** 保守默认上下文窗口（Provider 未上报时使用） */
  readonly fallbackContextWindowTokens: number;
  /** 触发自动压缩的高水位比例，默认 0.75 */
  readonly compactionThresholdRatio: number;
  /** 压缩时保留最近完整对话轮数，默认 2 */
  readonly keepRecentTurns: number;
  /** 单个工具回执最大字符数，默认 3000 */
  readonly maxToolOutputChars: number;
  /** 单次工具参数最大字符数，默认 32000 */
  readonly maxToolArgsChars: number;
  /** 单轮暂存写操作最多允许创建的节点数，默认 500 */
  readonly maxStagedNodes: number;
  /** 单轮总时限，不计审批等待（毫秒），默认 600_000 */
  readonly maxRunDurationMs: number;
  /** 模型无输出时限，默认 120 秒 */
  readonly modelIdleTimeoutMs: number;
  /** 单个工具无进展时限，默认 60 秒 */
  readonly toolIdleTimeoutMs: number;
  /** 会话补写单独限时，默认 15 秒。 */
  readonly persistenceTimeoutMs?: number;
  /** 同一工具连续失败软熔断阈值，默认 3 */
  readonly maxConsecutiveToolFailures: number;
  /** 单轮可自愈画布冲突最大重试次数，默认 2 */
  readonly maxConflictRetries?: number;
}
