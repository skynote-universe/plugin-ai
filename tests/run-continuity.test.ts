import { it, expect } from 'vitest';
import { SkyNoteEngine } from '@skynote/core';
import {
  AIAgentClient,
  createCoreCanvasPort,
  MemoryAISessionStore,
  estimateTokens,
  type AISessionMessage,
  type AIProvider,
  type AIProviderResponse,
  type AIProviderRequest
} from '../src';
import { StreamArrayReader } from '../src/runtime/partial-json-stream';

const done: AIProviderResponse = { text: '完成', finishReason: 'stop', toolCalls: [] };
const call = { id: 'r', name: 'read', argumentsJson: '{}' };
function setup(complete: AIProvider['complete'], contextWindowTokens = 128000) {
  const store = new MemoryAISessionStore();
  const client = new AIAgentClient({
    store,
    canvas: createCoreCanvasPort(new SkyNoteEngine(), 'canvas'),
    provider: { id: 'mock', complete, contextWindowTokens },
    tools: [
      {
        name: 'read',
        readOnly: true,
        description: '读取',
        inputSchema: { type: 'object' },
        async execute() {
          return { status: 'ok', summary: '完成' };
        }
      }
    ]
  });
  async function seed(count: number, content: string) {
    const session = await client.createSession();
    const messages: AISessionMessage[] = Array.from({ length: count }, (_, i) => ({
      sessionId: session.id,
      id: 'm' + i,
      seq: i + 1,
      role: i % 2 ? 'assistant' : 'user',
      content,
      createdAt: i,
      runId: 'r' + Math.floor(i / 2)
    }));
    return async (prepare?: (msgs: AISessionMessage[]) => void) => {
      prepare?.(messages);
      await store.appendMessages({ ...session, nextSeq: count + 1 }, messages);
      await client.selectSession(session.id);
      return session.id;
    };
  }
  return { store, client, seed };
}

it('跨页读取保留最早的用户消息、工具调用和回执', async () => {
  const requests: AIProviderRequest[] = [];
  const { client, seed } = setup(async (req) => {
    requests.push(req);
    return done;
  });
  const save = await seed(502, '旧消息');
  await save((messages) => {
    messages[0] = { ...messages[0], content: '最初的请求' };
    messages[1] = { ...messages[1], toolCalls: [call] };
    messages[2] = { ...messages[2], role: 'tool', toolCallId: call.id };
  });
  expect((await client.send('继续')).status).toBe('completed');
  expect(requests[0].messages.slice(1, 4)).toMatchObject([
    { role: 'user', content: '最初的请求' },
    { role: 'assistant', toolCalls: [call] },
    { role: 'tool', toolCallId: call.id }
  ]);
});

it.each(['停止', '断流'])('工具完成后%s，下一段文字单独保留且不重复', async (mode) => {
  let n = 0;
  const { store, client } = setup(async (req) => {
    if (!n++) return { text: '开始', toolCalls: [call], finishReason: 'tool_calls' };
    req.onDelta?.({ text: '已生成半段' });
    if (mode === '停止') client.stop();
    throw new Error('断流');
  });
  const outcome = await client.send('读取');
  expect(outcome.status).toBe(mode === '停止' ? 'stopped' : 'error');
  const { messages } = await store.getMessages(outcome.sessionId);
  expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  expect(messages[1].toolCalls).toEqual([call]);
  expect(messages[2].toolCallId).toBe(call.id);
  expect(messages[3].content).toBe('已生成半段');
  expect(!!messages[3].stopped).toBe(mode === '停止');
});

it('重命名后追加和压缩均保留最新标题', async () => {
  const { store, client } = setup(async () => done);
  const session = await client.createSession();
  await client.send('一');
  expect(await client.renameSession(session.id, '新标题')).toBe(true);
  await client.send('二');
  await client.send('三');
  await client.compactCurrentSession();
  expect((await store.getSession(session.id))?.title).toBe('新标题');
});

it('多批摘要均在预算内，摘要截断时不推进检查点', async () => {
  const requests: AIProviderRequest[] = [];
  let truncate = true;
  const { client, store, seed } = setup(async (req) => {
    requests.push(req);
    return truncate && requests.length === 2 ? { ...done, finishReason: 'length' } : done;
  }, 3500);
  const save = await seed(20, '长'.repeat(590));
  const id = await save();
  expect(await client.compactCurrentSession()).toBeNull();
  expect((await store.getSession(id))?.compactionCheckpoint).toBeUndefined();
  truncate = false;
  expect((await client.compactCurrentSession())?.upToSeq).toBe(16);
  expect(requests.every((req) => estimateTokens(req.messages, []) < 3500)).toBe(true);
  expect((await store.getMessages(id)).messages.length).toBe(20);
});

it('逐字符和整包解析一致，跳过同名嵌套数组、转义引号及不完整尾部', () => {
  const steps = Array.from({ length: 500 }, (_, i) => ({ i, text: '"}]\\', nested: [{ steps: [{ x: 1 }] }] }));
  const json = JSON.stringify({ block: { steps: [{}] }, steps, other: [{}] });
  const reader = new StreamArrayReader('steps');
  const actual = [];
  for (let i = 1; i <= json.length; i++) actual.push(...reader.read(json.slice(0, i)));
  expect(actual).toEqual(steps);
  expect(reader.read(json)).toEqual([]);
  expect(new StreamArrayReader('steps').read('{"steps":[{"ok":1},{"a":')).toEqual([{ ok: 1 }]);
});

it('增量估算与整包估算一致，临时视觉附件仅计入本次', async () => {
  const { measureContext, estimateMeasuredTokens } = await import('../src/session/context');
  const prefix = [{ role: 'system' as const, content: '画布系统提示词' }];
  const tools = [{ name: 'read', description: '读取', inputSchema: { type: 'object' } }];
  const tail = [
    { role: 'assistant' as const, content: '读', toolCalls: [call] },
    { role: 'tool' as const, toolCallId: call.id, content: '结果' }
  ];
  const attachment = [
    {
      role: 'user' as const,
      content: '参考图',
      images: [{ dataUrl: 'data:image/png;base64,AA==', detail: 'low' as const }]
    }
  ];
  const cost = measureContext(tail, [], measureContext(prefix, tools));
  expect(estimateMeasuredTokens(measureContext(attachment, [], cost))).toBe(
    estimateTokens([...prefix, ...tail, ...attachment], tools)
  );
  expect(estimateMeasuredTokens(cost)).toBe(estimateTokens([...prefix, ...tail], tools));
});
