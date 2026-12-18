import { it, expect, vi } from 'vitest';
import { SkyNoteEngine } from '@skynote/core';
import {
  AIAgentClient,
  createCoreCanvasPort,
  MemoryAISessionStore,
  type AIAgentClientOptions,
  type AIProviderResponse,
  type CanvasAITool,
  type AIProvider
} from '../src';

const done: AIProviderResponse = {
  text: '完成',
  finishReason: 'stop',
  toolCalls: [],
  usage: { promptTokens: 3, completionTokens: 1 }
};
const provider: AIProvider = {
  id: 'mock',
  async complete() {
    return done;
  }
};
function agent(options: Partial<AIAgentClientOptions> = {}) {
  return new AIAgentClient({
    canvas: createCoreCanvasPort(new SkyNoteEngine(), 'doc'),
    provider,
    store: new MemoryAISessionStore(),
    ...options
  });
}
it('同一会话并发发送时以提交顺序分配连续序号，保留标题和累计用量', async () => {
  const store = new MemoryAISessionStore();
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let ready!: () => void;
  const waiting = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const a = agent({
    store,
    provider: {
      id: 'slow',
      async complete() {
        ready();
        await gate;
        return done;
      }
    }
  });
  const b = agent({ store });
  const { id } = await a.createSession();
  await b.selectSession(id);
  const first = a.send('先发送');
  await waiting;
  await b.renameSession(id, '新标题');
  await b.send('先完成');
  resume();
  await first;
  const { messages } = await store.getMessages(id);
  expect(messages.map((m) => [m.seq, m.content])).toEqual([
    [1, '先完成'],
    [2, '完成'],
    [3, '先发送'],
    [4, '完成']
  ]);
  const saved = await store.getSession(id);
  expect(saved).toMatchObject({ nextSeq: 5, title: '新标题', totalUsage: { promptTokens: 6, completionTokens: 2 } });
  await store.appendMessages(saved!, messages);
  expect((await store.getMessages(id)).messages).toHaveLength(4);
  expect(await store.getSession(id)).toEqual(saved);
});

it('补写只阻塞原会话，切换可恢复，删除后可释放', async () => {
  const store = new MemoryAISessionStore();
  const a = agent({ store });
  const { id } = await a.createSession();
  vi.spyOn(store, 'appendMessages').mockRejectedValueOnce(new Error('quota'));
  expect((await a.send('原会话')).persistenceError).toBeDefined();
  const other = await a.createSession();
  expect(a.unsavedMessages).toHaveLength(0);
  expect((await a.send('新会话')).status).toBe('completed');
  await a.selectSession(id);
  expect(a.unsavedMessages).toHaveLength(2);
  expect((await a.send('再试')).error?.code).toBe('persistence_failed');
  await store.softDeleteSession(id, Date.now());
  expect(a.discardPendingPersistence(id)).toBe(true);
  await a.selectSession(other.id);
  expect((await a.send('继续')).status).toBe('completed');
});

it.each(['停止', '超时'])('持久化无响应时%s可以释放客户端，只补写一次', async (mode) => {
  const store = new MemoryAISessionStore();
  let started!: () => void;
  const wait = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.spyOn(store, 'appendMessages').mockImplementationOnce(async () => {
    started();
    await new Promise<void>(() => {});
  });
  const a = agent({ store, budgets: { persistenceTimeoutMs: 30 } });
  const work = a.send('测试');
  await wait;
  if (mode === '停止') a.stop();
  const result = await work;
  expect(result.status).toBe(mode === '停止' ? 'stopped' : 'completed');
  expect(result.persistenceError?.code).toBe('persistence_failed');
  expect(a.isRunning).toBe(false);
  expect(await a.retryPendingPersistence()).toBe(true);
  expect((await store.getMessages(result.sessionId)).messages).toHaveLength(2);
});

function singleCall(tool: CanvasAITool, args: string, stream?: string): AIProvider {
  let count = 0;
  return {
    id: 'mock',
    async complete(req) {
      if (count++) return done;
      if (stream) req.onDelta?.({ toolCallId: 'a', toolCallName: tool.name, toolCallArgs: stream });
      return { text: '', toolCalls: [{ name: tool.name, id: 'a', argumentsJson: args }], finishReason: 'tool_calls' };
    }
  };
}
it.each([false, true])('逐步回放忽略已完成步骤的旧条件，保留后续目标检查，外部改动=%s', async (external) => {
  const values: Record<string, string> = { a: 'old', b: 'old' };
  const canvas = createCoreCanvasPort(new SkyNoteEngine(), 'doc');
  const tool: CanvasAITool = {
    name: 'edit',
    description: '编辑',
    readOnly: false,
    inputSchema: {},
    async execute(_, ctx) {
      for (const id of ['a', 'b'])
        ctx.stageOperation({
          toolName: 'edit',
          kind: 'modify',
          label: id,
          tempRefs: [],
          preconditions: [{ nodeId: id, mustExist: true, expectedText: 'old' }],
          apply() {
            values[id] = 'new';
            return [id];
          }
        });
      return { status: 'ok', summary: '编辑' };
    }
  };
  const a = agent({
    canvas: {
      ...canvas,
      verifyPreconditions: (items) =>
        items.every((p) => values[p.nodeId] === p.expectedText) ? { ok: true } : { ok: false, conflicts: ['冲突'] }
    },
    tools: [tool],
    provider: singleCall(tool, '{}'),
    progressiveDelayMs: 1
  });
  a.subscribe((e) => {
    if (external && e.type === 'applied:step' && e.nodeIds[0] === 'a') values.b = '用户修改';
  });
  const result = await a.send('编辑');
  expect(result.status).toBe(external ? 'error' : 'completed');
  expect(values).toEqual({ a: 'new', b: external ? '用户修改' : 'new' });
});

const draw: CanvasAITool = {
  name: 'draw',
  description: '画图',
  readOnly: false,
  inputSchema: {},
  streamArrayKey: 'steps',
  streamOptionKeys: ['origin', 'gap'],
  onStreamArgs(_, ctx) {
    ctx.commitImmediate(() => ['node']);
  },
  async execute() {
    return { status: 'ok', summary: '绘制' };
  }
};
const stream = '{"origin":{"x":1,"y":2},"steps":[{"a":1}]}';
it.each([
  ['{"origin":{"x":4,"y":2},"steps":[{"a":1}]}', 'conflict'],
  ['{"origin":{"y":2,"x":1},"steps":[{"a":1}]}', 'ok'],
  ['{"origin":{"x":1,"y":2},"steps":[{"a":1}],"gap":99}', 'conflict']
])('核对流式参数 %s', async (args, toolStatus) => {
  const a = agent({ liveCommit: true, tools: [draw], provider: singleCall(draw, args, stream) });
  const statuses: string[] = [];
  a.subscribe((e) => {
    if (e.type === 'tool:result') statuses.push(e.result.status);
  });
  const result = await a.send('画图');
  expect(result.status).toBe('completed');
  expect(statuses).toEqual([toolStatus]);
  expect(result.appliedNodeIds).toEqual(['node']);
});

it('监听器和工具清理抛错也能释放运行状态并继续发送', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const fail = () => {
      throw new Error('清理失败');
    };
    const clearStream = vi.fn(fail);
    const a = agent({
      canvas: { ...createCoreCanvasPort(new SkyNoteEngine(), 'doc'), onUndo: () => fail },
      liveCommit: true,
      tools: [{ ...draw, clearStream }],
      provider: singleCall(draw, stream, stream)
    });
    a.subscribe((e) => {
      if (e.type === 'applied') fail();
    });
    expect((await a.send('画图')).status).toBe('completed');
    expect(clearStream).toHaveBeenCalledTimes(1);
    expect(a.isRunning).toBe(false);
    expect((await a.send('继续')).status).toBe('completed');
  } finally {
    warn.mockRestore();
  }
});
