/**
 * @file openai-responses-provider.ts
 * @description OpenAI Responses API (/responses) 流式 Provider：支持 SSE 文本增量、function_call 参数分片、cached_tokens 与取消
 */

import { AIProviderError, type OpenAICompatibleProviderOptions } from './openai-provider';
import type {
  AIErrorInfo,
  AIModelMessage,
  AIProvider,
  AIProviderRequest,
  AIProviderResponse,
  AIToolCall,
  AIUsage
} from '../types';

export type OpenAIResponsesProviderOptions = OpenAICompatibleProviderOptions;

interface RawResponsesUsage {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly input_tokens_details?: {
    readonly cached_tokens?: number;
  };
}

interface RawResponsesOutputItem {
  readonly id?: string;
  readonly type?: string;
  readonly call_id?: string;
  readonly name?: string;
  readonly arguments?: string;
  readonly content?: readonly { readonly type?: string; readonly text?: string }[];
}

interface RawResponsesBody {
  readonly status?: string;
  readonly output?: readonly RawResponsesOutputItem[];
  readonly usage?: RawResponsesUsage;
  readonly error?: { readonly message?: string; readonly code?: string } | null;
}

interface RawResponsesSseEvent {
  readonly type?: string;
  readonly delta?: string;
  readonly output_index?: number;
  readonly item?: RawResponsesOutputItem;
  readonly arguments?: string;
  readonly name?: string;
  readonly response?: RawResponsesBody;
  readonly error?: { readonly message?: string };
  readonly message?: string;
}

export class OpenAIResponsesProvider implements AIProvider {
  readonly id: string;
  readonly label: string;
  readonly contextWindowTokens?: number;

  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly extraHeaders?: Readonly<Record<string, string>>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAIResponsesProviderOptions) {
    this.id = options.id ?? 'openai-responses';
    this.label = options.label ?? options.model;
    this.contextWindowTokens = options.contextWindowTokens;
    this.endpointUrl = normalizeResponsesEndpoint(options.baseURL);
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

    const { instructions, input } = toResponsesInput(request.messages);
    const body: Record<string, unknown> = {
      model: this.model,
      input,
      stream: true
    };
    if (instructions) {
      body.instructions = instructions;
    }
    if (request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.inputSchema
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
        message: '无法连接到 /responses 端点，请核对端点地址与浏览器跨域 (CORS) 配置',
        retryable: true
      });
    }

    if (!response.ok) {
      throw classifyHttpError(response.status, await safeReadText(response));
    }

    if (request.messages.some((m) => m.role === 'user' && m.images?.length)) request.onImagesAccepted?.();
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream') || !response.body) {
      const json = (await response.json()) as RawResponsesBody;
      return parseNonStreamResponses(json, request.onDelta);
    }

    return readResponsesSseStream(response.body, request.signal, request.onDelta);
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

function normalizeResponsesEndpoint(baseURL: string): string {
  const trimmed = baseURL.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/responses')) return trimmed;
  if (trimmed.endsWith('/chat/completions')) return `${trimmed.slice(0, -'/chat/completions'.length)}/responses`;
  return `${trimmed}/responses`;
}

function toResponsesInput(messages: readonly AIModelMessage[]): {
  readonly instructions?: string;
  readonly input: readonly Record<string, unknown>[];
} {
  const systemParts: string[] = [];
  const input: Record<string, unknown>[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content.trim()) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === 'user') {
      if (msg.images && msg.images.length > 0) {
        input.push({
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: msg.content },
            ...msg.images.map((img) => ({
              type: 'input_image',
              image_url: img.dataUrl,
              ...(img.detail ? { detail: img.detail } : {})
            }))
          ]
        });
      } else {
        input.push({ type: 'message', role: 'user', content: msg.content });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      if (msg.content) {
        input.push({ type: 'message', role: 'assistant', content: msg.content });
      }
      for (const tc of msg.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.argumentsJson
        });
      }
      continue;
    }
    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId ?? '',
        output: msg.content
      });
    }
  }

  return {
    instructions: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    input
  };
}

function parseResponsesUsage(raw: RawResponsesUsage | undefined): AIUsage | undefined {
  if (!raw || typeof raw.input_tokens !== 'number' || typeof raw.output_tokens !== 'number') return undefined;
  const cached = raw.input_tokens_details?.cached_tokens;
  return {
    promptTokens: raw.input_tokens,
    completionTokens: raw.output_tokens,
    ...(typeof cached === 'number' ? { cachedPromptTokens: cached } : {})
  };
}

function parseNonStreamResponses(body: RawResponsesBody, onDelta?: AIProviderRequest['onDelta']): AIProviderResponse {
  if (body.error?.message) {
    throw new AIProviderError({ code: 'endpoint_unreachable', message: body.error.message, retryable: true });
  }
  let text = '';
  const toolCalls: AIToolCall[] = [];
  for (const item of body.output ?? []) {
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if ((part.type === 'output_text' || part.type === 'text') && part.text) {
          text += part.text;
        }
      }
    } else if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id ?? item.id ?? `call_${toolCalls.length + 1}`,
        name: item.name ?? '',
        argumentsJson: item.arguments ?? '{}'
      });
    }
  }
  if (text) onDelta?.({ text });
  const finishReason: AIProviderResponse['finishReason'] =
    body.status === 'incomplete' ? 'length' : toolCalls.length > 0 ? 'tool_calls' : 'stop';
  return {
    text,
    toolCalls,
    finishReason,
    usage: parseResponsesUsage(body.usage)
  };
}

async function readResponsesSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onDelta?: AIProviderRequest['onDelta']
): Promise<AIProviderResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let finished = false;
  let buffer = '';
  let currentEventName = '';
  let text = '';
  let usage: AIUsage | undefined;
  let incomplete = false;
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();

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
        if (!line) {
          currentEventName = '';
          continue;
        }
        if (line.startsWith('event:')) {
          currentEventName = line.slice(6).trim();
          continue;
        }
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        let evt: RawResponsesSseEvent;
        try {
          evt = JSON.parse(payload) as RawResponsesSseEvent;
        } catch {
          continue;
        }

        const eventType = evt.type ?? currentEventName;
        if (
          (eventType === 'response.reasoning_summary_text.delta' || eventType === 'response.reasoning_text.delta') &&
          evt.delta
        )
          onDelta?.({ reasoningActive: true });
        else if (eventType === 'response.output_text.delta' && typeof evt.delta === 'string') {
          text += evt.delta;
          onDelta?.({ text: evt.delta });
        } else if (eventType === 'response.output_item.added' && evt.item?.type === 'function_call') {
          const idx = evt.output_index ?? toolAcc.size;
          toolAcc.set(idx, {
            id: evt.item.call_id ?? evt.item.id ?? `call_${idx + 1}`,
            name: evt.item.name ?? '',
            args: evt.item.arguments ?? ''
          });
        } else if (eventType === 'response.function_call_arguments.delta' && typeof evt.delta === 'string') {
          const idx = evt.output_index ?? 0;
          const prev = toolAcc.get(idx) ?? { id: `call_${idx + 1}`, name: '', args: '' };
          prev.args += evt.delta;
          toolAcc.set(idx, prev);
          let totalChars = 0;
          for (const entry of toolAcc.values()) totalChars += entry.args.length;
          onDelta?.({
            toolCallId: prev.id,
            ...(prev.name ? { toolCallName: prev.name } : {}),
            toolCallArgs: prev.args,
            toolCallArgsChars: totalChars
          });
        } else if (eventType === 'response.function_call_arguments.done') {
          const idx = evt.output_index ?? 0;
          const prev = toolAcc.get(idx) ?? { id: `call_${idx + 1}`, name: '', args: '' };
          if (evt.name) prev.name = evt.name;
          if (typeof evt.arguments === 'string') prev.args = evt.arguments;
          toolAcc.set(idx, prev);
        } else if (eventType === 'response.output_item.done' && evt.item?.type === 'function_call') {
          const idx = evt.output_index ?? toolAcc.size;
          const prev = toolAcc.get(idx) ?? { id: `call_${idx + 1}`, name: '', args: '' };
          if (evt.item.call_id ?? evt.item.id) prev.id = (evt.item.call_id ?? evt.item.id)!;
          if (evt.item.name) prev.name = evt.item.name;
          if (typeof evt.item.arguments === 'string') prev.args = evt.item.arguments;
          toolAcc.set(idx, prev);
        } else if (eventType === 'response.completed' || eventType === 'response.incomplete') {
          finished = true;
          if (eventType === 'response.incomplete' || evt.response?.status === 'incomplete') incomplete = true;
          const parsedUsage = parseResponsesUsage(evt.response?.usage);
          if (parsedUsage) usage = parsedUsage;
          // 兜底：若流里未逐条发 delta，但 completed.response.output 里带完整项
          if (toolAcc.size === 0 && evt.response?.output) {
            evt.response.output.forEach((item, idx) => {
              if (item.type === 'function_call') {
                toolAcc.set(idx, {
                  id: item.call_id ?? item.id ?? `call_${idx + 1}`,
                  name: item.name ?? '',
                  args: item.arguments ?? '{}'
                });
              }
            });
          }
        } else if (eventType === 'response.failed' || eventType === 'error') {
          const msg = evt.response?.error?.message ?? evt.error?.message ?? evt.message ?? '模型返回错误';
          throw new AIProviderError({ code: 'endpoint_unreachable', message: msg, retryable: true });
        }
      }
      if (done) break;
    }
  } catch (error) {
    if (error instanceof AIProviderError) throw error;
    if (signal.aborted || isAbortError(error)) {
      throw new AIProviderError({ code: 'aborted', message: '请求已取消', retryable: false });
    }
    throw new AIProviderError({ code: 'endpoint_unreachable', message: '/responses 流式响应中断', retryable: true });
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
      argumentsJson: item.args || '{}'
    }));

  return {
    text,
    toolCalls,
    finishReason: incomplete ? 'length' : toolCalls.length > 0 ? 'tool_calls' : 'stop',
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
