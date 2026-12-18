/**
 * @file openai-provider.ts
 * @description 标准 OpenAI Chat Completions 兼容流式 Provider（BYOK 与兼容端点共用，平台中立）
 */

import type {
  AIErrorInfo,
  AIModelMessage,
  AIProvider,
  AIProviderRequest,
  AIProviderResponse,
  AIToolCall,
  AIUsage
} from '../types';

export interface OpenAICompatibleProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly baseURL: string;
  readonly apiKey: string;
  readonly model: string;
  readonly contextWindowTokens?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
}

export class AIProviderError extends Error {
  constructor(readonly info: AIErrorInfo) {
    super(info.message);
    this.name = 'AIProviderError';
  }
}

interface RawToolCallDelta {
  readonly index?: number;
  readonly id?: string;
  readonly function?: {
    readonly name?: string;
    readonly arguments?: string;
  };
  readonly extra_content?: Readonly<Record<string, unknown>>;
}

interface RawStreamChunk {
  readonly choices?: readonly {
    readonly delta?: {
      readonly reasoning_content?: string;
      readonly reasoning?: string;
      readonly content?: string | null;
      readonly tool_calls?: readonly RawToolCallDelta[];
    };
    readonly finish_reason?: string | null;
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly prompt_tokens_details?: {
      readonly cached_tokens?: number;
    };
    readonly prompt_cache_hit_tokens?: number;
  };
}

interface RawNonStreamResponse {
  readonly choices?: readonly {
    readonly message?: {
      readonly content?: string | null;
      readonly tool_calls?: readonly {
        readonly id?: string;
        readonly function?: { readonly name?: string; readonly arguments?: string };
        readonly extra_content?: Readonly<Record<string, unknown>>;
      }[];
    };
    readonly finish_reason?: string | null;
  }[];
  readonly usage?: RawStreamChunk['usage'];
}

export class OpenAICompatibleProvider implements AIProvider {
  readonly id: string;
  readonly label: string;
  readonly contextWindowTokens?: number;

  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly extraHeaders?: Readonly<Record<string, string>>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleProviderOptions) {
    this.id = options.id ?? 'openai-compatible';
    this.label = options.label ?? options.model;
    this.contextWindowTokens = options.contextWindowTokens;
    this.endpointUrl = normalizeChatEndpoint(options.baseURL);
    this.apiKey = options.apiKey.trim();
    this.model = options.model.trim();
    this.extraHeaders = options.extraHeaders;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async complete(request: AIProviderRequest): Promise<AIProviderResponse> {
    if (!this.apiKey) {
      throw new AIProviderError({ code: 'auth_invalid', message: '请先配置模型 API 密钥', retryable: false });
    }
    if (!this.model) {
      throw new AIProviderError({ code: 'endpoint_unreachable', message: '请先配置模型名称', retryable: false });
    }

    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages.map(toOpenAIMessage),
      stream: true,
      stream_options: { include_usage: true }
    };
    if (request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema
        }
      }));
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          ...this.extraHeaders
        },
        body: JSON.stringify(body),
        signal: request.signal
      });
    } catch (error) {
      if (request.signal.aborted || isAbortError(error)) {
        throw new AIProviderError({ code: 'aborted', message: '请求已取消', retryable: false });
      }
      throw new AIProviderError({
        code: 'endpoint_unreachable',
        message: '无法连接到模型端点，请核对端点地址与浏览器跨域 (CORS) 配置',
        retryable: true
      });
    }

    if (!response.ok) {
      throw classifyHttpError(response.status, await safeReadText(response));
    }

    if (request.messages.some((m) => m.role === 'user' && m.images?.length)) request.onImagesAccepted?.();
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream') || !response.body) {
      const json = (await response.json()) as RawNonStreamResponse;
      return parseNonStreamResponse(json, request.onDelta);
    }

    return readSseStream(response.body, request.signal, request.onDelta);
  }

  async testConnection(
    signal?: AbortSignal
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: AIErrorInfo }> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await this.complete({
        messages: [{ role: 'user', content: 'ping' }],
        tools: [],
        signal: controller.signal
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof AIProviderError) return { ok: false, error: error.info };
      return {
        ok: false,
        error: { code: 'unknown', message: error instanceof Error ? error.message : '连接测试失败', retryable: true }
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

function normalizeChatEndpoint(baseURL: string): string {
  const trimmed = baseURL.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

function toOpenAIMessage(msg: AIModelMessage): Record<string, unknown> {
  if (msg.role === 'tool') {
    return { role: 'tool', tool_call_id: msg.toolCallId ?? '', content: msg.content };
  }
  if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: msg.content || null,
      tool_calls: msg.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.argumentsJson },
        ...(tc.extraContent ? { extra_content: tc.extraContent } : {})
      }))
    };
  }
  if (msg.role === 'user' && msg.images && msg.images.length > 0) {
    return {
      role: 'user',
      content: [
        { type: 'text', text: msg.content },
        ...msg.images.map((img) => ({
          type: 'image_url',
          image_url: {
            url: img.dataUrl,
            ...(img.detail ? { detail: img.detail } : {})
          }
        }))
      ]
    };
  }
  return { role: msg.role, content: msg.content };
}

function parseUsage(raw: RawStreamChunk['usage']): AIUsage | undefined {
  if (!raw || typeof raw.prompt_tokens !== 'number' || typeof raw.completion_tokens !== 'number') return undefined;
  const cached = raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens;
  return {
    promptTokens: raw.prompt_tokens,
    completionTokens: raw.completion_tokens,
    ...(typeof cached === 'number' ? { cachedPromptTokens: cached } : {})
  };
}

function normalizeFinishReason(raw: string | null | undefined, hasTools: boolean): AIProviderResponse['finishReason'] {
  if (raw === 'length' || raw === 'content_filter') return 'length';
  if (raw === 'tool_calls' || hasTools) return 'tool_calls';
  return 'stop';
}

function parseNonStreamResponse(raw: RawNonStreamResponse, onDelta?: AIProviderRequest['onDelta']): AIProviderResponse {
  const choice = raw.choices?.[0];
  const text = choice?.message?.content ?? '';
  if (text) onDelta?.({ text });
  const toolCalls: AIToolCall[] = (choice?.message?.tool_calls ?? []).map((tc, idx) => ({
    id: tc.id ?? `call_${idx + 1}`,
    name: tc.function?.name ?? '',
    argumentsJson: tc.function?.arguments ?? '{}',
    ...(tc.extra_content ? { extraContent: tc.extra_content } : {})
  }));
  return {
    text,
    toolCalls,
    finishReason: normalizeFinishReason(choice?.finish_reason, toolCalls.length > 0),
    usage: parseUsage(raw.usage)
  };
}

async function readSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onDelta?: AIProviderRequest['onDelta']
): Promise<AIProviderResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let finished = false;
  let buffer = '';
  let text = '';
  let finishReason: string | null | undefined;
  let usage: AIUsage | undefined;
  const toolAcc = new Map<
    number,
    { id: string; name: string; args: string; extraContent?: Readonly<Record<string, unknown>> }
  >();

  try {
    while (true) {
      if (signal.aborted) {
        throw new AIProviderError({ code: 'aborted', message: '请求已取消', retryable: false });
      }
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          finished = true;
          continue;
        }
        if (!payload) continue;

        let chunk: RawStreamChunk;
        try {
          chunk = JSON.parse(payload) as RawStreamChunk;
        } catch {
          continue;
        }

        const parsedUsage = parseUsage(chunk.usage);
        if (parsedUsage) usage = parsedUsage;

        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) {
          finished = true;
          finishReason = choice.finish_reason;
        }

        if (choice.delta?.reasoning_content || choice.delta?.reasoning) onDelta?.({ reasoningActive: true });
        const deltaText = choice.delta?.content;
        if (deltaText) {
          text += deltaText;
          onDelta?.({ text: deltaText });
        }

        for (const tc of choice.delta?.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const prev = toolAcc.get(idx) ?? { id: tc.id ?? `call_${idx + 1}`, name: '', args: '' };
          if (tc.id) prev.id = tc.id;
          if (tc.function?.name) prev.name += tc.function.name;
          if (tc.function?.arguments) prev.args += tc.function.arguments;
          if (tc.extra_content) prev.extraContent = tc.extra_content;
          toolAcc.set(idx, prev);
          if (tc.function?.name || tc.function?.arguments) {
            let totalChars = 0;
            for (const entry of toolAcc.values()) totalChars += entry.args.length;
            onDelta?.({
              toolCallId: prev.id,
              ...(prev.name ? { toolCallName: prev.name } : {}),
              toolCallArgs: prev.args,
              toolCallArgsChars: totalChars
            });
          }
        }
      }
      if (done) break;
    }
  } catch (error) {
    if (error instanceof AIProviderError) throw error;
    if (signal.aborted || isAbortError(error)) {
      throw new AIProviderError({ code: 'aborted', message: '请求已取消', retryable: false });
    }
    throw new AIProviderError({ code: 'endpoint_unreachable', message: '模型流式响应中断', retryable: true });
  } finally {
    reader.releaseLock();
  }

  if (!finished)
    throw new AIProviderError({
      code: 'endpoint_unreachable',
      message: '模型流在完成前中断，未提交待处理内容',
      retryable: true
    });
  const toolCalls: AIToolCall[] = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => ({
      id: item.id,
      name: item.name,
      argumentsJson: item.args || '{}',
      ...(item.extraContent ? { extraContent: item.extraContent } : {})
    }));

  return {
    text,
    toolCalls,
    finishReason: normalizeFinishReason(finishReason, toolCalls.length > 0),
    usage
  };
}

function classifyHttpError(status: number, bodyText: string): AIProviderError {
  if (status === 401 || status === 403) {
    return new AIProviderError({ code: 'auth_invalid', message: '模型 API 密钥无效或无权限', retryable: false });
  }
  if (status === 429) {
    return new AIProviderError({ code: 'rate_limited', message: '模型服务触发限流，请稍后重试', retryable: true });
  }
  const detail = bodyText.trim().slice(0, 160);
  return new AIProviderError({
    code: 'endpoint_unreachable',
    message: detail ? `模型端点返回 HTTP ${status}：${detail}` : `模型端点返回 HTTP ${status}`,
    retryable: status >= 500
  });
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}
