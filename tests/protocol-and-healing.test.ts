import { describe, expect, it } from 'vitest';
import { SkyNoteEngine } from '@skynote/core';
import { BasicNodesPlugin } from '@skynote/plugins-basic';
import {
  AIAgentClient,
  MemoryAISessionStore,
  SNAKE_CASE_KEY_RE,
  createCoreCanvasCapability,
  createCoreCanvasPort,
  createCoreCanvasTools,
  defineAITool,
  type AIProvider,
  type AIProviderRequest,
  type AIProviderResponse
} from '../src';

function createEngine() {
  return new SkyNoteEngine().use(new BasicNodesPlugin());
}

function assertAllSchemaSnakeCaseAndStrict(schema: unknown, path: string): void {
  if (!schema || typeof schema !== 'object') return;
  const obj = schema as Record<string, unknown>;
  if (obj.type === 'object') {
    expect(obj.additionalProperties, `${path} 缺少 additionalProperties: false`).toBe(false);
    const props = obj.properties as Record<string, unknown> | undefined;
    if (props) {
      for (const [key, val] of Object.entries(props)) {
        expect(SNAKE_CASE_KEY_RE.test(key), `${path}.${key} 必须为 snake_case`).toBe(true);
        assertAllSchemaSnakeCaseAndStrict(val, `${path}.${key}`);
      }
    }
  }
  if (obj.type === 'array' && obj.items) {
    assertAllSchemaSnakeCaseAndStrict(obj.items, `${path}[]`);
  }
}

describe('统一注册协议、Schema 规范化与模型自愈', () => {
  it('所有核心工具 Schema 参数 100% 为 snake_case 且全部层级启用 additionalProperties: false', () => {
    const engine = createEngine();
    const cap = createCoreCanvasCapability(engine);
    const client = new AIAgentClient({
      canvas: createCoreCanvasPort(engine, 'schema-doc'),
      store: new MemoryAISessionStore(),
      capabilities: [cap],
      provider: {
        id: 'noop',
        async complete() {
          return { text: '', toolCalls: [], finishReason: 'stop' };
        }
      }
    });

    for (const tool of cap.tools) {
      expect(SNAKE_CASE_KEY_RE.test(tool.name), `工具名 ${tool.name} 必须为 snake_case`).toBe(true);
      assertAllSchemaSnakeCaseAndStrict(tool.inputSchema, tool.name);
    }

    // draw_sequence 补齐了顶层布局参数与步骤样式参数
    const seqTool = cap.tools.find((t) => t.name === 'draw_sequence')!;
    const seqProps = seqTool.inputSchema.properties as Record<string, unknown>;
    expect(seqProps.layout).toBeDefined();
    expect(seqProps.palette).toBeDefined();
    expect(seqProps.anchor_node_id).toBeDefined();
    expect(seqProps.coordinate_mode).toBeDefined();
    expect(seqProps.gap).toBeDefined();
    const stepProps = ((seqProps.steps as Record<string, unknown>).items as Record<string, unknown>)
      .properties as Record<string, unknown>;
    expect(stepProps.node_type).toBeDefined();
    expect(stepProps.stroke_width).toBeDefined();
    expect(stepProps.connector_type).toBeDefined();
    expect(stepProps.tone).toBeDefined();

    expect(client.isRunning).toBe(false);
    engine.destroy();
  });

  it('defineAITool 拒绝 camelCase 字段名', () => {
    expect(() =>
      defineAITool({
        name: 'bad_tool',
        description: '测试',
        readOnly: true,
        params: { nodeId: { type: 'string' } },
        async execute() {
          return { status: 'ok', summary: '' };
        }
      })
    ).toThrow(/snake_case/);
  });

  it('节点语义目录自动注入 System Prompt，支持 get_node_type_spec 按需查询及动态布局约束标注', async () => {
    const engine = createEngine();
    const frameId = engine.documentStore.createNode({
      nodeType: 'frame',
      x: 0,
      y: 0,
      options: { title: '自动布局画框' }
    })!;
    engine.documentStore.updateNode(frameId, { layout: { type: 'flex', options: { direction: 'row', gap: 16 } } });
    const childId = engine.documentStore.createNode({
      nodeType: 'sticky',
      x: 20,
      y: 20,
      parentId: frameId,
      options: { text: '子便签' }
    })!;

    let turn = 0;
    const toolSummaries: string[] = [];
    const provider: AIProvider = {
      id: 'spec-test',
      async complete(req: AIProviderRequest): Promise<AIProviderResponse> {
        turn += 1;
        if (turn === 1) {
          expect(req.messages[0]?.content).toContain('可用原生节点目录');
          expect(req.tools.some((t) => t.name === 'get_node_type_spec')).toBe(true);
          return {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [
              { id: 'c1', name: 'get_node_type_spec', argumentsJson: JSON.stringify({ node_types: ['frame'] }) },
              { id: 'c2', name: 'get_node_details', argumentsJson: JSON.stringify({ node_ids: [frameId, childId] }) },
              {
                id: 'c3',
                name: 'update_nodes',
                argumentsJson: JSON.stringify({ updates: [{ node_id: childId, x: 500, y: 500, tone: 'success' }] })
              }
            ]
          };
        }
        return { text: '已查询并更新。', finishReason: 'stop', toolCalls: [] };
      }
    };

    const client = new AIAgentClient({
      canvas: createCoreCanvasPort(engine, 'catalog-doc'),
      store: new MemoryAISessionStore(),
      capabilities: [createCoreCanvasCapability(engine)],
      provider
    });
    client.subscribe((e) => {
      if (e.type === 'tool:result') toolSummaries.push(e.result.summary);
    });

    const outcome = await client.send('查看画框并调整子便签');
    expect(outcome.status).toBe('completed');
    expect(toolSummaries[0]).toContain('自动布局');
    expect(toolSummaries[1]).toContain('layout=flex(row,gap=16)');
    expect(toolSummaries[1]).toContain(`managed_by=${frameId}(flex)`);
    expect(toolSummaries[2]).toContain('已跳过 x/y 修改');
    // 受布局控制的子节点 x/y 未被强行覆盖为 500
    expect(engine.documentStore.getView().content.nodes[childId]!.x).toBe(20);
    engine.destroy();
  });

  it('画布冲突自愈：模型收到冲突回执后可重新核对并成功完成任务', async () => {
    const engine = createEngine();
    const id = engine.documentStore.createNode({
      nodeType: 'sticky',
      x: 0,
      y: 0,
      options: { text: '旧文案' }
    })!;

    let attempt = 0;
    const provider: AIProvider = {
      id: 'conflict-heal',
      async complete(req): Promise<AIProviderResponse> {
        attempt += 1;
        if (attempt === 1) {
          return {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'u1',
                name: 'update_nodes',
                argumentsJson: JSON.stringify({ updates: [{ node_id: id, text: 'AI 第一次修改' }] })
              }
            ]
          };
        }
        if (attempt === 2) {
          // 确认前用户修改了正文导致 conflict，模型收到冲突提示后重新提交
          expect(req.messages.at(-1)?.content).toContain('检测到画布状态变化或冲突');
          return {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'u2',
                name: 'update_nodes',
                argumentsJson: JSON.stringify({ updates: [{ node_id: id, text: 'AI 自愈后修改' }] })
              }
            ]
          };
        }
        return { text: '已基于最新内容完成修改。', finishReason: 'stop', toolCalls: [] };
      }
    };

    const client = new AIAgentClient({
      canvas: createCoreCanvasPort(engine, 'heal-doc'),
      store: new MemoryAISessionStore(),
      tools: createCoreCanvasTools(engine),
      provider
    });

    let confirmRound = 0;
    client.subscribe((e) => {
      if (e.type !== 'confirm:required') return;
      confirmRound += 1;
      if (confirmRound === 1) {
        // 模拟审批期间用户抢先修改了文本，触发 isCurrent() === false
        engine.documentStore.updateNode(id, { textBlocks: [{ id: 'body', slot: 'body', runs: [{ text: '用户刚改的' }] }] });
      }
      client.respondConfirmation(e.confirmation.confirmationId, true);
    });

    const outcome = await client.send('帮我改一下便签文案');
    expect(outcome.status).toBe('completed');
    expect(confirmRound).toBe(2);
    expect(engine.documentStore.getView().content.nodes[id]!.textBlocks?.[0]?.runs[0]?.text).toBe('AI 自愈后修改');
    engine.destroy();
  });
});
