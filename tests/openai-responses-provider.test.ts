/**
 * @file openai-responses-provider.test.ts
 * @description OpenAIResponsesProvider (/responses) 请求格式、SSE 文本增量、function_call 分片与 cached_tokens 测试
 */

import { describe, expect, it } from 'vitest';
import { AIProviderError, OpenAIResponsesProvider } from '../src';

function createSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
  });
}

describe('OpenAIResponsesProvider (/responses)', () => {
  it('构造标准 /responses 请求体并正确解析 SSE 文本、分片 function_call 与 cached_tokens', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};

    let activity = false;
    const fetchMock: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return createSseResponse([
        'data: {"type":"response.reasoning_summary_text.delta","delta":"思考片段"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"好的，"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"正在查询"}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"fc_1","name":"get_canvas_summary","arguments":""}}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"limit\\":"}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"20}"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1200,"output_tokens":38,"input_tokens_details":{"cached_tokens":960}}}}\n\n'
      ]);
    };

    const provider = new OpenAIResponsesProvider({
      baseURL: 'https://api.example.test/v1',
      apiKey: 'sk-resp',
      model: 'gpt-5-mini',
      fetchImpl: fetchMock
    });

    let accepted = false;
    const deltas: string[] = [];
    const res = await provider.complete({
      messages: [
        { role: 'system', content: '你是画布助手' },
        { role: 'user', content: '看看画布', images: [{ dataUrl: 'data:image/png;base64,AAAA', detail: 'high' }] },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'prev_1', name: 'get_canvas_summary', argumentsJson: '{}' }]
        },
        { role: 'tool', toolCallId: 'prev_1', content: '{"status":"ok","summary":"空画布"}' }
      ],
      tools: [
        {
          name: 'get_canvas_summary',
          description: '读取画布摘要',
          inputSchema: { type: 'object', properties: { limit: { type: 'number' } } }
        }
      ],
      signal: new AbortController().signal,
      onImagesAccepted: () => {
        accepted = true;
      },
      onDelta: (d) => {
        if (d.reasoningActive) {
          activity = true;
          expect(d).toEqual({ reasoningActive: true });
        }
        if (d.text) deltas.push(d.text);
      }
    });

    expect(capturedUrl).toBe('https://api.example.test/v1/responses');
    expect(capturedBody.instructions).toBe('你是画布助手');
    expect(accepted).toBe(true);
    expect(capturedBody.input).toContainEqual({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '看看画布' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' }
      ]
    });
    expect((capturedBody.tools as { type: string; name: string }[])[0]).toMatchObject({
      type: 'function',
      name: 'get_canvas_summary'
    });

    expect(activity).toBe(true);
    expect(deltas).toEqual(['好的，', '正在查询']);
    expect(res.text).toBe('好的，正在查询');
    expect(res.finishReason).toBe('tool_calls');
    expect(res.toolCalls).toEqual([{ id: 'fc_1', name: 'get_canvas_summary', argumentsJson: '{"limit":20}' }]);
    expect(res.usage).toEqual({ promptTokens: 1200, completionTokens: 38, cachedPromptTokens: 960 });
  });

  it('正确分类 401 密钥错误', async () => {
    const provider = new OpenAIResponsesProvider({
      baseURL: 'https://api.example.test/v1',
      apiKey: 'sk-invalid',
      model: 'gpt-5-mini',
      fetchImpl: async () => new Response('invalid api key', { status: 401 })
    });

    await expect(
      provider.complete({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal
      })
    ).rejects.toBeInstanceOf(AIProviderError);
  });
});

it('流意外结束时不得当作成功完成', async () => {
  const provider = new OpenAIResponsesProvider({
    baseURL: 'https://example.test/v1',
    model: 'test',
    apiKey: 'test',
    fetchImpl: async () => createSseResponse(['data: {}\n\n'])
  });
  await expect(provider.complete({ messages: [], tools: [], signal: new AbortController().signal })).rejects.toThrow(
    '中断'
  );
});
