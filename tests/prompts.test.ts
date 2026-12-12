import { describe, it, expect, vi } from 'vitest';
import { SkyNoteEngine } from '@skynote/core';
import {
  AIAgentClient,
  MemoryAISessionStore,
  createCoreCanvasPort,
  type AIAgentClientOptions,
  type AIProviderRequest,
  type AIProviderResponse,
  type CanvasAITool,
  type AICapability
} from '../src';

const done: AIProviderResponse = { text: '完成', toolCalls: [], finishReason: 'stop' };
function tool(name: string): CanvasAITool {
  return {
    name,
    description: name,
    readOnly: true,
    inputSchema: { type: 'object' },
    async execute() {
      return { status: 'ok', summary: '已完成' };
    }
  };
}
function agent(config: Partial<AIAgentClientOptions> = {}) {
  return new AIAgentClient({
    canvas: createCoreCanvasPort(new SkyNoteEngine(), 'canvas-a'),
    provider: {
      id: 'mock',
      async complete() {
        return done;
      }
    },
    store: new MemoryAISessionStore(),
    ...config
  });
}
const teaching: AICapability = {
  id: 'teaching',
  name: '教学',
  tools: [tool('search_lesson')],
  prompts: [{ id: 'teaching.rules', content: '遵循教材', version: '2' }]
};

describe('系统提示词和接入能力', () => {
  it('保留字符串覆盖，新旧替换行为一致，重置时恢复工具对应的默认规则', async () => {
    const client = agent({ tools: [tool('capture_canvas_snapshot')], liveCommit: true, systemPrompt: '外部指令' });
    const first = await client.inspectSystemPrompt();
    expect(first.content).toBe('外部指令');
    client.setSystemPrompt({ mode: 'replace', content: '外部指令' });
    expect((await client.inspectSystemPrompt()).hash).toBe(first.hash);
    client.setSystemPrompt();
    const result = await client.inspectSystemPrompt();
    expect(result.content).toContain('capture_canvas_snapshot');
    expect(result.content).not.toContain('draw_ink_strokes');
    expect(result.content).not.toContain('read_session_attachment');
    expect(result.content).not.toContain('create_nodes_and_connectors');
    expect(result.hash).not.toBe(first.hash);
  });

  it('前置、模块覆盖及追加有固定顺序，关闭视觉规则仍保留工具', async () => {
    const config = {
      prepend: '开头',
      append: '结尾',
      modules: {
        identity: { mode: 'replace', content: '数学教师' },
        'teaching.rules': { mode: 'append', content: '用中文' },
        'canvas.visualReview': false
      }
    } as const;
    const client = agent({
      liveCommit: true,
      capabilities: [teaching],
      tools: [tool('capture_canvas_snapshot')],
      systemPrompt: config
    });
    const result = await client.inspectSystemPrompt();
    expect(result.content.startsWith('开头\n数学教师\n')).toBe(true);
    expect(result.content.endsWith('遵循教材\n用中文\n结尾')).toBe(true);
    expect(result.content).not.toContain('capture_canvas_snapshot');
    expect(result.modules.find((m) => m.id === 'canvas.visualReview')?.enabled).toBe(false);
    expect(result.modules.find((m) => m.id === 'teaching.rules')).toMatchObject({
      source: 'capability',
      capabilityId: 'teaching',
      version: '2'
    });
    expect(result.toolNames).toEqual(['capture_canvas_snapshot', 'search_lesson']);
    expect(result.estimatedTokens).toBeGreaterThan(0);
  });

  it('能力注册顺序无关，重名直接报错，配置错误不覆盖现有设置', async () => {
    const other = { id: 'a', name: 'A', tools: [], prompts: [{ id: 'a.rules', content: '规则' }] };
    const a = agent({ capabilities: [other, teaching] });
    const b = agent({ capabilities: [teaching, other] });
    expect(await a.inspectSystemPrompt()).toEqual(await b.inspectSystemPrompt());
    expect(() => agent({ capabilities: [teaching, teaching] })).toThrow(/能力 ID/);
    expect(() => agent({ tools: [tool('search_lesson')], capabilities: [teaching] })).toThrow(/工具名/);
    expect(() => agent({ capabilities: [{ ...other, prompts: [{ id: 'core.identity', content: '覆盖' }] }] })).toThrow(
      /模块 ID/
    );
    expect(() => a.setSystemPrompt({ modules: { typo: { mode: 'prepend', content: 'x' } } })).toThrow(/typo/);
    expect(await a.inspectSystemPrompt()).toEqual(await b.inspectSystemPrompt());
  });

  it('按轮冻结模型、工具与提示词，业务上下文仅作为数据传入，不进入存储', async () => {
    const store = new MemoryAISessionStore();
    const calls: AIProviderRequest[] = [];
    const runtime = vi.fn(async () => ({ lesson: '课程私有数据' }));
    const transform = vi.fn(async ({ prompt, providerId }) => prompt + ' ' + providerId);
    const client = agent({
      store,
      capabilities: [teaching],
      getRuntimeContext: runtime,
      systemPrompt: { transform },
      provider: {
        id: 'one',
        async complete(req) {
          calls.push(req);
          if (calls.length > 1) return done;
          client.setSystemPrompt({ append: '下轮生效' });
          client.setProvider({
            id: 'two',
            async complete(next) {
              calls.push(next);
              return done;
            }
          });
          return {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'tc1', name: 'search_lesson', argumentsJson: '{}' }]
          };
        }
      }
    });
    const first = await client.send('检索教材');
    expect(first.status).toBe('completed');
    expect(calls).toHaveLength(2);
    expect(transform).toHaveBeenCalledTimes(1);
    expect(runtime).toHaveBeenCalledTimes(1);
    for (const call of calls) {
      expect(call.messages[0]?.content).toContain('遵循教材 one');
      expect(call.messages[0]?.content).not.toContain('下轮生效');
      expect(call.messages[1]?.role).toBe('user');
      expect(call.messages[1]?.content).toContain('课程私有数据');
      expect(call.messages[2]?.content).toBe('检索教材');
      expect(call.tools[0]?.name).toBe('search_lesson');
    }
    expect(JSON.stringify(await store.getMessages(first.sessionId))).not.toContain('课程私有数据');
    await client.send('继续');
    expect(runtime).toHaveBeenCalledTimes(2);
    expect(calls[2]?.messages[0]?.content).toContain('下轮生效');
    expect(calls[2]?.messages.filter((m) => m.content.includes('课程私有数据'))).toHaveLength(1);
  });

  it('正在加载提示词时可取消，未返回的回调不会卡住下一轮', async () => {
    const complete = vi.fn(async () => done);
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const client = agent({
      provider: { id: 'one', complete },
      systemPrompt: {
        transform: () => {
          started();
          return new Promise<string>(() => {});
        }
      }
    });
    const run = client.send('取消');
    await ready;
    client.stop();
    expect((await run).status).toBe('stopped');
    expect(complete).not.toHaveBeenCalled();
    client.setSystemPrompt();
    expect((await client.send('重试')).status).toBe('completed');
  });

  it('业务回调失败不降级为无业务规则的请求', async () => {
    const complete = vi.fn(async () => done);
    const client = agent({
      provider: { id: 'one', complete },
      getRuntimeContext: () => {
        throw new Error('业务上下文不可用');
      }
    });
    expect((await client.send('生成')).error?.message).toContain('业务上下文不可用');
    expect(complete).not.toHaveBeenCalled();
    expect(client.isRunning).toBe(false);
  });
});
