/**
 * @file openai-provider.test.ts
 * @description OpenAICompatibleProvider SSE 流式增量、分片 tool_calls、缓存命中 usage 与错误分类测试
 */

import { describe, expect, it } from 'vitest';
import { AIProviderError, OpenAICompatibleProvider } from '../src';

function createSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
  });
}

describe('OpenAICompatibleProvider', () => {
  it('正确解析 SSE 流式文本、分片 tool_calls 与 cached_tokens 用量', async () => {
    let activity = false;
    const fetchMock: typeof fetch = async () =>
      createSseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"思考片段"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"正在"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"处理","tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_canvas","arguments":"{\\"lim"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"_summary","arguments":"it\\":10}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":45,"prompt_tokens_details":{"cached_tokens":820}}}\n\n',
        'data: [DONE]\n\n'
      ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: 'https://api.example.test/v1',
      apiKey: 'sk-test',
      model: 'test-model',
      fetchImpl: fetchMock
    });

    const deltas: string[] = [];
    const res = await provider.complete({
      messages: [{ role: 'user', content: '查看画布' }],
      tools: [],
      signal: new AbortController().signal,
      onDelta: (d) => {
        if (d.reasoningActive) {
          activity = true;
          expect(d).toEqual({ reasoningActive: true });
        }
        if (d.text) deltas.push(d.text);
      }
    });

    expect(activity).toBe(true);
    expect(deltas).toEqual(['正在', '处理']);
    expect(res.text).toBe('正在处理');
    expect(res.finishReason).toBe('tool_calls');
    expect(res.toolCalls).toEqual([{ id: 'call_1', name: 'get_canvas_summary', argumentsJson: '{"limit":10}' }]);
    expect(res.usage).toEqual({ promptTokens: 1000, completionTokens: 45, cachedPromptTokens: 820 });
  });

  it('将 401 分类为 auth_invalid，将 429 分类为 rate_limited', async () => {
    const provider401 = new OpenAICompatibleProvider({
      baseURL: 'https://api.example.test/v1',
      apiKey: 'sk-bad',
      model: 'test-model',
      fetchImpl: async () => new Response('unauthorized', { status: 401 })
    });
    await expect(
      provider401.complete({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({ info: { code: 'auth_invalid', retryable: false } });

    const provider429 = new OpenAICompatibleProvider({
      baseURL: 'https://api.example.test/v1',
      apiKey: 'sk-ok',
      model: 'test-model',
      fetchImpl: async () => new Response('too many requests', { status: 429 })
    });
    try {
      await provider429.complete({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AIProviderError);
      expect((error as AIProviderError).info.code).toBe('rate_limited');
      expect((error as AIProviderError).info.retryable).toBe(true);
    }
  });

  it('完整透传 Gemini OpenAI 兼容层 tool_calls 的 extra_content (thought_signature)', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    let callCount = 0;
    const fetchMock: typeof fetch = async (_input, init) => {
      callCount += 1;
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (callCount === 1) {
        return createSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_sig","function":{"name":"inspect_canvas","arguments":"{}"},"extra_content":{"google":{"thought_signature":"sig_abc_123"}}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n'
        ]);
      }
      return createSseResponse([
        'data: {"choices":[{"delta":{"content":"已完成"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    };

    const provider = new OpenAICompatibleProvider({
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'AIza-test',
      model: 'gemini-3.8-flash',
      fetchImpl: fetchMock
    });

    const first = await provider.complete({
      messages: [{ role: 'user', content: '检查画布' }],
      tools: [],
      signal: new AbortController().signal
    });

    expect(first.toolCalls).toEqual([
      {
        id: 'call_sig',
        name: 'inspect_canvas',
        argumentsJson: '{}',
        extraContent: { google: { thought_signature: 'sig_abc_123' } }
      }
    ]);

    await provider.complete({
      messages: [
        { role: 'user', content: '检查画布' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: 'call_sig', content: '{"status":"ok"}' }
      ],
      tools: [],
      signal: new AbortController().signal
    });

    const secondMessages = capturedBodies[1]?.messages as Array<{
      role: string;
      tool_calls?: Array<{ id: string; extra_content?: unknown }>;
    }>;
    const assistantMsg = secondMessages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.tool_calls?.[0]?.extra_content).toEqual({
      google: { thought_signature: 'sig_abc_123' }
    });
  });

  it('当 user 消息携带瞬态视觉快照 images 时正确编码为多模态 image_url 数组', async () => {
    let sentBody: Record<string, unknown> = {};
    const fetchMock: typeof fetch = async (_input, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return createSseResponse([
        'data: {"choices":[{"delta":{"content":"画面清晰"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    };

    const provider = new OpenAICompatibleProvider({
      baseURL: 'https://api.example.test/v1',
      apiKey: 'sk-test',
      model: 'vision-model',
      fetchImpl: fetchMock
    });

    let accepted = false;
    await provider.complete({
      onImagesAccepted: () => {
        accepted = true;
      },
      messages: [
        {
          role: 'user',
          content: '帮我看看这个排版',
          images: [{ dataUrl: 'data:image/jpeg;base64,AAAA', detail: 'low' }]
        }
      ],
      tools: [],
      signal: new AbortController().signal
    });

    expect(accepted).toBe(true);
    const messages = sentBody.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]?.content).toEqual([
      { type: 'text', text: '帮我看看这个排版' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA', detail: 'low' } }
    ]);
  });
});

it('流意外结束时不得当作成功完成', async () => {
  const provider = new OpenAICompatibleProvider({
    baseURL: 'https://example.test/v1',
    model: 'test',
    apiKey: 'test',
    fetchImpl: async () => createSseResponse(['data: {}\n\n'])
  });
  await expect(provider.complete({ messages: [], tools: [], signal: new AbortController().signal })).rejects.toThrow(
    '中断'
  );
});
