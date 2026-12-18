/**
 * @file agent-client.test.ts
 * @description AIAgentClient 无头智能体循环客户端核心能力与安全边界测试
 */

import { describe, expect, it } from 'vitest';
import { SkyNoteEngine } from '@skynote/core';
import { BasicNodesPlugin } from '@skynote/plugins-basic';
import {
  AIAgentClient,
  createCoreCanvasPort,
  createCoreCanvasTools,
  MemoryAISessionStore,
  type AIAgentEvent,
  type AIProvider,
  type AIProviderRequest,
  type AIProviderResponse,
  type AISession,
  type AISessionMessage,
  type CanvasAITool
} from '../src';

class ScriptedProvider implements AIProvider {
  readonly id = 'scripted';
  readonly requests: AIProviderRequest[] = [];
  private cursor = 0;

  constructor(
    private readonly handlers: readonly ((
      req: AIProviderRequest
    ) => Promise<AIProviderResponse> | AIProviderResponse)[],
    readonly contextWindowTokens?: number
  ) {}

  async complete(request: AIProviderRequest): Promise<AIProviderResponse> {
    this.requests.push(request);
    const handler = this.handlers[this.cursor];
    this.cursor += 1;
    if (!handler) {
      return { text: '完成', toolCalls: [], finishReason: 'stop' };
    }
    return handler(request);
  }
}

function createHarness(
  provider: AIProvider,
  options?: {
    readonly extraTools?: readonly CanvasAITool[];
    readonly store?: MemoryAISessionStore;
    readonly budgets?: ConstructorParameters<typeof AIAgentClient>[0]['budgets'];
  }
) {
  const engine = new SkyNoteEngine().use(new BasicNodesPlugin());
  const store = options?.store ?? new MemoryAISessionStore();
  const canvas = createCoreCanvasPort(engine, 'doc-1');
  const tools = [...createCoreCanvasTools(engine), ...(options?.extraTools ?? [])];
  const client = new AIAgentClient({
    canvas,
    provider,
    store,
    tools,
    budgets: options?.budgets
  });
  return { engine, store, canvas, client };
}

describe('AIAgentClient 无头智能体循环客户端', () => {
  it('多轮工具循环：先读再暂存批量建节点与连线，单批提交、一步撤销，且不误撤后续手动编辑', async () => {
    const provider = new ScriptedProvider([
      () => ({
        text: '',
        toolCalls: [
          { id: 'c1', name: 'get_canvas_summary', argumentsJson: '{}' },
          {
            id: 'c2',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({
              nodes: [
                { ref: 'n1', text: '需求分析' },
                { ref: 'n2', text: '架构设计' }
              ],
              connectors: [{ from: 'n1', to: 'n2', label: '下一步' }]
            })
          }
        ],
        finishReason: 'tool_calls',
        usage: { promptTokens: 200, completionTokens: 60, cachedPromptTokens: 120 }
      }),
      (req) => {
        // 第 2 轮请求中，画布尚未落盘（暂存计划尚未提交）
        expect(req.messages.some((m) => m.role === 'tool')).toBe(true);
        return {
          text: '已创建 2 张便签并连线。',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 320, completionTokens: 20, cachedPromptTokens: 200 }
        };
      }
    ]);

    const { engine, client } = createHarness(provider);
    const events: AIAgentEvent[] = [];
    client.subscribe((e) => events.push(e));

    const outcome = await client.send('帮我创建需求分析和架构设计两张便签并连线');
    expect(outcome.status).toBe('completed');
    expect(outcome.appliedNodeIds.length).toBe(2);
    expect(outcome.historyEntryId).toBeDefined();

    // 画布已落盘 2 个节点和 1 条连线
    const view = engine.documentStore.getView();
    expect(Object.keys(view.content.nodes).length).toBe(2);
    expect(Object.keys(view.content.connectors).length).toBe(1);

    // 验证前缀缓存：第 1 轮与第 2 轮的 tools 字典序、system 与首条 user 消息字节完全一致
    expect(provider.requests.length).toBe(2);
    expect(provider.requests[0].tools.map((t) => t.name)).toEqual([
      'arrange_nodes',
      'create_nodes_and_connectors',
      'create_structured_layout',
      'delete_entities',
      'draw_sequence',
      'get_canvas_summary',
      'get_node_details',
      'get_selection_context',
      'search_nodes',
      'update_connectors',
      'update_nodes'
    ]);
    expect(provider.requests[1].tools).toEqual(provider.requests[0].tools);
    expect(provider.requests[1].messages[0]).toEqual(provider.requests[0].messages[0]);
    expect(provider.requests[1].messages[1]).toEqual(provider.requests[0].messages[1]);

    // 后续插入手动编辑：AI 安全撤销必须拒绝，不误撤用户手动编辑
    const manualId = engine.documentStore.createNode({
      nodeType: 'sticky',
      x: 500,
      y: 500,
      options: { text: '手动便签' }
    })!;
    const blockedUndo = await client.undoLastRun();
    expect(blockedUndo.ok).toBe(false);
    expect(engine.documentStore.getView().content.nodes[manualId]).toBeDefined();

    // 先撤销手动编辑，再调用 AI 撤销，一步完整回退 AI 的 2 个节点与 1 条连线
    expect(engine.documentStore.undo()).toBe(true);
    const aiUndo = await client.undoLastRun();
    expect(aiUndo.ok).toBe(true);
    expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(0);
    expect(Object.keys(engine.documentStore.getView().content.connectors).length).toBe(0);
  });

  it('破坏性工具确认：挂起等待确认，失效 ID 忽略，拒绝后丢弃已暂存计划不落盘', async () => {
    const deleteTool: CanvasAITool = {
      name: 'delete_nodes',
      description: '删除指定节点',
      readOnly: false,
      requiresConfirmation: true,
      inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } } },
      describeConfirmation(args) {
        const ids = Array.isArray(args.ids) ? (args.ids as string[]) : [];
        return { required: true, summary: `将删除 ${ids.length} 个节点`, targetIds: ids, affectedCount: ids.length };
      },
      async execute() {
        return { status: 'ok', summary: '已暂存删除' };
      }
    };

    const provider = new ScriptedProvider([
      () => ({
        text: '',
        toolCalls: [
          {
            id: 'c1',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({ nodes: [{ text: '临时便签' }] })
          },
          { id: 'c2', name: 'delete_nodes', argumentsJson: JSON.stringify({ ids: ['n_old'] }) }
        ],
        finishReason: 'tool_calls'
      })
    ]);

    const { engine, client } = createHarness(provider, { extraTools: [deleteTool] });
    client.subscribe((event) => {
      if (event.type === 'confirm:required') {
        expect(client.respondConfirmation('wrong-id', true)).toBe(false);
        expect(client.respondConfirmation(event.confirmation.confirmationId, false)).toBe(true);
      }
    });

    const outcome = await client.send('删掉旧节点并新建便签');
    expect(outcome.status).toBe('completed');
    expect(outcome.appliedNodeIds.length).toBe(0);
    expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(0);
  });

  it('停止取消：在途请求中止后丢弃暂存计划，不污染画布', async () => {
    let abortObserved = false;
    const provider = new ScriptedProvider([
      () => ({
        text: '',
        toolCalls: [
          {
            id: 'c1',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({ nodes: [{ text: '未提交便签' }] })
          }
        ],
        finishReason: 'tool_calls'
      }),
      (req) =>
        new Promise((_resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            abortObserved = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        })
    ]);

    const { engine, client, store } = createHarness(provider);
    const phases: string[] = [];
    client.subscribe((ev) => {
      if (ev.type === 'phase') phases.push(ev.phase);
    });
    const runPromise = client.send('先建便签再思考');
    // 等待进入第 2 轮 responding 后停止
    await new Promise((r) => setTimeout(r, 20));
    client.stop();

    const outcome = await runPromise;
    expect(abortObserved).toBe(true);
    expect(outcome.status).toBe('stopped');
    expect(phases[phases.length - 1]).toBe('stopped');
    expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(0);

    // 确认用户消息与已停止标记已持久化保存，不会被清空删除
    const saved = await store.getMessages(outcome.sessionId);
    expect(saved.messages.some((m) => m.role === 'user' && m.content === '先建便签再思考')).toBe(true);
    expect(saved.messages.some((m) => m.role === 'assistant' && m.stopped === true)).toBe(true);
  });

  it('同类工具连续 3 次非法参数失败后触发软熔断，禁用该工具并允许模型体面收尾且不提交半成品', async () => {
    const seenToolCounts: number[] = [];
    const provider = new ScriptedProvider([
      (req) => {
        seenToolCounts.push(req.tools.length);
        return {
          text: '',
          toolCalls: [{ id: 'c1', name: 'create_nodes_and_connectors', argumentsJson: '{"nodes":[]}' }],
          finishReason: 'tool_calls'
        };
      },
      (req) => {
        seenToolCounts.push(req.tools.length);
        return {
          text: '',
          toolCalls: [{ id: 'c2', name: 'create_nodes_and_connectors', argumentsJson: '{"nodes":[]}' }],
          finishReason: 'tool_calls'
        };
      },
      (req) => {
        seenToolCounts.push(req.tools.length);
        return {
          text: '',
          toolCalls: [{ id: 'c3', name: 'create_nodes_and_connectors', argumentsJson: '{"nodes":[]}' }],
          finishReason: 'tool_calls'
        };
      },
      (req) => {
        seenToolCounts.push(req.tools.length);
        expect(req.tools.some((t) => t.name === 'create_nodes_and_connectors')).toBe(false);
        expect(req.messages.at(-1)?.content).toContain('本轮已禁用该工具');
        return {
          text: '创建工具参数持续有误，暂未修改画布。',
          toolCalls: [],
          finishReason: 'stop'
        };
      }
    ]);

    const { client } = createHarness(provider);
    const outcome = await client.send('测试连续失败');
    expect(outcome.status).toBe('completed');
    expect(outcome.appliedNodeIds.length).toBe(0);
    expect(seenToolCounts[3]).toBe(seenToolCounts[0]! - 1);
  });

  it('手动与高水位上下文压缩：保留 UI 原始消息，模型请求从检查点摘要起拼装', async () => {
    const provider = new ScriptedProvider([
      () => ({ text: '第一轮回复', toolCalls: [], finishReason: 'stop' }),
      () => ({ text: '第二轮回复', toolCalls: [], finishReason: 'stop' }),
      () => ({ text: '第三轮回复', toolCalls: [], finishReason: 'stop' }),
      // 压缩请求
      () => ({ text: '结构化摘要：目标为梳理产品路线。', toolCalls: [], finishReason: 'stop' }),
      // 压缩后的第四轮请求
      () => ({ text: '第四轮回复', toolCalls: [], finishReason: 'stop' })
    ]);

    const { store, client } = createHarness(provider, { budgets: { keepRecentTurns: 2 } });
    await client.send('第一轮输入');
    await client.send('第二轮输入');
    await client.send('第三轮输入');

    const checkpoint = await client.compactCurrentSession();
    expect(checkpoint).not.toBeNull();
    expect(checkpoint!.summary).toContain('结构化摘要');

    // UI 仍保留全部 6 条原始消息
    const sessionId = client.activeSession!.id;
    const allBefore = await store.getMessages(sessionId, { limit: 100 });
    expect(allBefore.messages.length).toBe(6);

    // 第四轮发给模型的消息应以 system + 压缩摘要开头，且不包含已被压缩的第一轮原始消息
    await client.send('第四轮输入');
    const lastReq = provider.requests[provider.requests.length - 1];
    expect(lastReq.messages[1].content).toContain('[历史会话压缩摘要]');
    expect(lastReq.messages.some((m) => m.content.includes('第一轮输入'))).toBe(false);
    expect(lastReq.messages.some((m) => m.content.includes('第二轮输入'))).toBe(true);
  });

  it('双持久化容错：画布已提交但会话写入失败时保留画布结果，重试只补写会话不重复建节点', async () => {
    let failAppend = true;
    class FlakyStore extends MemoryAISessionStore {
      override async appendMessages(
        session: AISession,
        messages: readonly AISessionMessage[],
        signal?: AbortSignal
      ): Promise<void> {
        if (failAppend) throw new Error('IndexedDB QuotaExceeded');
        return super.appendMessages(session, messages, signal);
      }
    }

    const provider = new ScriptedProvider([
      () => ({
        text: '',
        toolCalls: [
          {
            id: 'c1',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({ nodes: [{ text: '持久化容错便签' }] })
          }
        ],
        finishReason: 'tool_calls'
      }),
      () => ({ text: '已完成创建。', toolCalls: [], finishReason: 'stop' })
    ]);

    const store = new FlakyStore();
    const { engine, client } = createHarness(provider, { store });

    const outcome = await client.send('创建一张便签');
    expect(outcome.status).toBe('completed');
    expect(outcome.appliedNodeIds.length).toBe(1);
    expect(outcome.persistenceError?.code).toBe('persistence_failed');
    expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(1);

    // 恢复存储后重试：只补写会话，不重复向画布建节点
    failAppend = false;
    expect(await client.retryPendingPersistence()).toBe(true);
    expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(1);
    const saved = await store.getMessages(client.activeSession!.id, { limit: 20 });
    expect(saved.messages.length).toBeGreaterThanOrEqual(3);
  });
});
