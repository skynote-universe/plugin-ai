/**
 * @file core-tools.test.ts
 * @description 全能核心画布工具集集成测试：语义色板创作、检索详情、批量编辑、排版整理与删除确认/一步撤销
 */

import { describe, expect, it, vi } from 'vitest';
import { SkyNoteEngine } from '@skynote/core';
import { BasicNodesPlugin } from '@skynote/plugins-basic';
import {
  AIAgentClient,
  createCoreCanvasPort,
  createCoreCanvasTools,
  extractCompletedArrayObjects,
  extractCompletedTopLevelValue,
  extractNodeText,
  MemoryAISessionStore,
  type AIProvider,
  type AIProviderRequest,
  type AIProviderResponse
} from '../src';

function createTestEngine(): SkyNoteEngine {
  const engine = new SkyNoteEngine();
  engine.use(new BasicNodesPlugin());
  return engine;
}

class SequenceProvider implements AIProvider {
  readonly id = 'seq-test';
  private idx = 0;
  constructor(private readonly steps: readonly ((req: unknown) => AIProviderResponse)[]) {}
  async complete(req: unknown): Promise<AIProviderResponse> {
    const fn = this.steps[this.idx];
    this.idx += 1;
    return fn ? fn(req) : { text: '完成', toolCalls: [], finishReason: 'stop' };
  }
}

describe('全能核心画布工具集 (createCoreCanvasTools)', () => {
  it('支持带语义色板与画框嵌套的流程图创建、搜索、详情、更新与排版整理', async () => {
    const engine = createTestEngine();
    const tools = createCoreCanvasTools(engine);
    const canvas = createCoreCanvasPort(engine, 'doc-full-1');
    const store = new MemoryAISessionStore();

    // 第一轮：用 blueprint 色板创建画框 + 3 个流程图节点 + 带标注连线
    const provider1 = new SequenceProvider([
      () => ({
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'tc_create',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({
              palette: 'blueprint',
              layout: 'flow-horizontal',
              nodes: [
                { ref: 'box', node_type: 'frame', text: '审批流程', width: 700, height: 260, tone: 'surface' },
                {
                  ref: 's1',
                  node_type: 'shape',
                  geometry: 'ellipse',
                  text: '提交申请',
                  parent_ref: 'box',
                  tone: 'primary'
                },
                {
                  ref: 's2',
                  node_type: 'shape',
                  geometry: 'diamond',
                  text: '主管审核',
                  parent_ref: 'box',
                  tone: 'warning'
                },
                {
                  ref: 's3',
                  node_type: 'shape',
                  geometry: 'rectangle',
                  text: '归档完成',
                  parent_ref: 'box',
                  tone: 'success'
                }
              ],
              connectors: [
                { from: 's1', to: 's2', label: '发起' },
                { from: 's2', to: 's3', label: '通过', dashed: true }
              ]
            })
          }
        ]
      }),
      () => ({ text: '已生成审批流程图。', toolCalls: [], finishReason: 'stop' })
    ]);

    const client = new AIAgentClient({ canvas, provider: provider1, store, tools });
    const createRes = await client.send('画一个审批流程图');
    expect(createRes.status).toBe('completed');
    expect(createRes.appliedNodeIds.length).toBe(4);

    const viewAfterCreate = engine.documentStore.getView().content;
    const allNodes = Object.values(viewAfterCreate.nodes);
    const frameNode = allNodes.find((n) => n.nodeType === 'frame')!;
    const shapeNodes = allNodes.filter((n) => n.nodeType === 'shape');
    const connectors = Object.values(viewAfterCreate.connectors);

    expect(frameNode).toBeDefined();
    expect(extractNodeText(frameNode)).toBe('审批流程');
    expect(shapeNodes.length).toBe(3);
    expect(shapeNodes.every((n) => n.parentId === frameNode.id)).toBe(true);
    expect(shapeNodes.some((n) => extractNodeText(n) === '主管审核')).toBe(true);
    expect(connectors.length).toBe(2);
    expect(extractNodeText(connectors[0]!)).toBe('发起');
    expect(connectors[1]!.style?.strokeDashArray).toEqual([6, 4]);

    // 第二轮：search_nodes -> get_node_details -> update_nodes & arrange_nodes
    const reviewNode = shapeNodes.find((n) => extractNodeText(n) === '主管审核')!;
    const connId = connectors[0]!.id;

    const provider2 = new SequenceProvider([
      () => ({
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          { id: 'tc_s', name: 'search_nodes', argumentsJson: JSON.stringify({ query: '审核', node_type: 'shape' }) },
          { id: 'tc_d', name: 'get_node_details', argumentsJson: JSON.stringify({ node_ids: [reviewNode.id] }) }
        ]
      }),
      () => ({
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'tc_u',
            name: 'update_nodes',
            argumentsJson: JSON.stringify({
              palette: 'warm',
              updates: [{ node_id: reviewNode.id, text: '总监终审', tone: 'danger', font_size: 18 }]
            })
          },
          {
            id: 'tc_uc',
            name: 'update_connectors',
            argumentsJson: JSON.stringify({
              updates: [{ connector_id: connId, label: '快速流转', connector_type: 'straight' }]
            })
          },
          {
            id: 'tc_arr',
            name: 'arrange_nodes',
            argumentsJson: JSON.stringify({
              action: 'row',
              node_ids: shapeNodes.map((n) => n.id),
              gap: 40
            })
          }
        ]
      }),
      () => ({ text: '已更新节点文案并横排对齐。', toolCalls: [], finishReason: 'stop' })
    ]);

    client.setProvider(provider2);
    const approvals: string[] = [];
    client.subscribe((event) => {
      if (event.type === 'confirm:required') {
        approvals.push(event.confirmation.toolName);
        client.respondConfirmation(event.confirmation.confirmationId, true);
      }
    });
    const updateRes = await client.send('把审核节点改成总监终审并横排对齐');
    expect(approvals).toEqual(['update_nodes', 'update_connectors']);
    expect(updateRes.status).toBe('completed');

    const updatedView = engine.documentStore.getView().content;
    const updatedReview = updatedView.nodes[reviewNode.id]!;
    expect(extractNodeText(updatedReview)).toBe('总监终审');
    expect(updatedReview.textStyle?.fontSize).toBe(18);
    expect(updatedReview.style?.fill).toBe('$pink');
    expect(updatedReview.style?.stroke).toBe('$red');
    expect(updatedView.connectors[connId]!.connectorType).toBe('straight');
    expect(extractNodeText(updatedView.connectors[connId]!)).toBe('快速流转');
  });

  it('delete_entities 强制触发二次确认，确认后删除并支持一步撤销恢复', async () => {
    const engine = createTestEngine();
    const id1 = engine.documentStore.createNode({ nodeType: 'sticky', x: 0, y: 0, options: { text: '保留' } })!;
    const id2 = engine.documentStore.createNode({ nodeType: 'sticky', x: 240, y: 0, options: { text: '待删' } })!;

    const tools = createCoreCanvasTools(engine);
    const canvas = createCoreCanvasPort(engine, 'doc-del-1');
    const store = new MemoryAISessionStore();

    const provider = new SequenceProvider([
      () => ({
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'tc_del', name: 'delete_entities', argumentsJson: JSON.stringify({ node_ids: [id2] }) }]
      }),
      () => ({ text: '已删除目标便签。', toolCalls: [], finishReason: 'stop' })
    ]);

    const client = new AIAgentClient({ canvas, provider, store, tools });
    let confirmCount = 0;
    client.subscribe((ev) => {
      if (ev.type === 'confirm:required') {
        confirmCount += 1;
        client.respondConfirmation(ev.confirmation.confirmationId, true);
      }
    });

    const outcome = await client.send('删掉那个待删便签');
    expect(outcome.status).toBe('completed');
    expect(confirmCount).toBe(1);
    expect(engine.documentStore.getView().content.nodes[id1]).toBeDefined();
    expect(engine.documentStore.getView().content.nodes[id2]).toBeUndefined();

    // 一步撤销完整恢复被删节点
    const undo = await client.undoLastRun();
    expect(undo.ok).toBe(true);
    expect(engine.documentStore.getView().content.nodes[id2]).toBeDefined();
  });

  it('create_structured_layout 支持看板/四象限/分层架构/泳道/多页画板生成并一步撤销', async () => {
    const kinds = ['kanban', 'quadrant', 'architecture', 'swimlane', 'slides'] as const;
    for (const kind of kinds) {
      const engine = createTestEngine();
      const tools = createCoreCanvasTools(engine);
      const canvas = createCoreCanvasPort(engine, `doc-layout-${kind}`);
      const store = new MemoryAISessionStore();

      const provider = new SequenceProvider([
        () => ({
          text: '',
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: `tc_${kind}`,
              name: 'create_structured_layout',
              argumentsJson: JSON.stringify({
                kind,
                title: `测试 ${kind}`,
                palette: 'blueprint',
                sections: [
                  {
                    ref: 'sec1',
                    title: '区域 A',
                    tone: 'primary',
                    items: [
                      { ref: 'a1', text: '事项 1' },
                      { ref: 'a2', text: '事项 2' }
                    ]
                  },
                  {
                    ref: 'sec2',
                    title: '区域 B',
                    tone: 'accent',
                    items: [{ ref: 'b1', text: '事项 3' }]
                  }
                ],
                connections: [{ from: 'a1', to: 'b1', label: '流转' }]
              })
            }
          ]
        }),
        () => ({ text: '已生成布局。', toolCalls: [], finishReason: 'stop' })
      ]);

      const client = new AIAgentClient({ canvas, provider, store, tools });
      const outcome = await client.send(`生成 ${kind}`);
      expect(outcome.status).toBe('completed');

      const content = engine.documentStore.getView().content;
      const nodes = Object.values(content.nodes);
      const frames = nodes.filter((n) => n.nodeType === 'frame');
      const titleNode = nodes.find((n) => n.nodeType === 'free-text');
      const connectors = Object.values(content.connectors);

      // 1 个顶层标题 + 2 个分区画框 + 3 个内容卡片 = 6 个节点
      expect(nodes.length).toBe(6);
      expect(frames.length).toBe(2);
      expect(titleNode).toBeDefined();
      expect(extractNodeText(titleNode!)).toBe(`测试 ${kind}`);
      expect(connectors.length).toBe(1);
      expect(extractNodeText(connectors[0]!)).toBe('流转');

      // 一步撤销完整清空
      const undo = await client.undoLastRun();
      expect(undo.ok).toBe(true);
      expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(0);
    }
  });

  it('视口中心已有内容时自动避让落位不重叠，且渐进式逐批绘制仍支持一步完整撤销', async () => {
    const engine = createTestEngine();
    // 先在视口中心 (0, 0) 放一个已有大画框
    const existingId = engine.documentStore.createNode({
      nodeType: 'frame',
      x: -200,
      y: -150,
      options: { title: '已有画框' }
    })!;
    engine.documentStore.updateNode(existingId, { width: 400, height: 300 });

    const tools = createCoreCanvasTools(engine);
    const canvas = createCoreCanvasPort(engine, 'doc-prog-1');
    const store = new MemoryAISessionStore();

    const provider = new SequenceProvider([
      () => ({
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'tc_prog',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({
              layout: 'row',
              nodes: [
                { ref: 'n1', text: '卡片 1' },
                { ref: 'n2', text: '卡片 2' },
                { ref: 'n3', text: '卡片 3' }
              ],
              connectors: [{ from: 'n1', to: 'n2' }]
            })
          }
        ]
      }),
      () => ({ text: '已逐步创建 3 张卡片。', toolCalls: [], finishReason: 'stop' })
    ]);

    const client = new AIAgentClient({ canvas, provider, store, tools, progressiveDelayMs: 5 });
    const stepBatches: readonly string[][] = [];
    client.subscribe((ev) => {
      if (ev.type === 'applied:step') {
        (stepBatches as string[][]).push([...ev.nodeIds]);
      }
    });

    const outcome = await client.send('再帮我加 3 张卡片');
    expect(outcome.status).toBe('completed');
    // 3 张卡片分 3 个微步依次落地
    expect(stepBatches.length).toBe(3);

    const nodes = engine.documentStore.getView().content.nodes;
    const existing = nodes[existingId]!;
    const newNodes = outcome.appliedNodeIds.map((id) => nodes[id]!);
    expect(newNodes.length).toBe(3);

    // 验证每一张新卡片都与已有画框零重叠
    for (const n of newNodes) {
      const overlaps =
        n.x < existing.x + existing.width &&
        n.x + n.width > existing.x &&
        n.y < existing.y + existing.height &&
        n.y + n.height > existing.y;
      expect(overlaps).toBe(false);
    }

    // 验证多微步共享 groupId，按一次撤销即可把 3 张卡片与连线全部撤回，同时保留原有画框
    const undo = await client.undoLastRun();
    expect(undo.ok).toBe(true);
    expect(Object.keys(engine.documentStore.getView().content.nodes)).toEqual([existingId]);
  });

  it('严禁向非容器节点（如 shape / sticky）添加子节点，parentRef 与 reparent 均明确拒绝', async () => {
    const engine = createTestEngine();
    const shapeId = engine.documentStore.createNode({
      nodeType: 'shape',
      x: 0,
      y: 0,
      options: { geometry: 'rectangle', label: '普通矩形' }
    })!;
    const stickyId = engine.documentStore.createNode({
      nodeType: 'sticky',
      x: 240,
      y: 0,
      options: { text: '普通便签' }
    })!;

    const tools = createCoreCanvasTools(engine);
    const canvas = createCoreCanvasPort(engine, 'doc-guard-1');
    const store = new MemoryAISessionStore();

    const toolResults: string[] = [];
    const provider = new SequenceProvider([
      () => ({
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'tc_bad_create',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({
              nodes: [
                { ref: 's1', node_type: 'shape', text: '非容器父节点' },
                { ref: 'c1', node_type: 'sticky', text: '非法子节点', parent_ref: 's1' }
              ]
            })
          },
          {
            id: 'tc_bad_reparent',
            name: 'arrange_nodes',
            argumentsJson: JSON.stringify({
              action: 'reparent',
              node_ids: [stickyId],
              parent_id: shapeId
            })
          }
        ]
      }),
      () => ({ text: '已修正。', toolCalls: [], finishReason: 'stop' })
    ]);

    const client = new AIAgentClient({ canvas, provider, store, tools });
    client.subscribe((ev) => {
      if (ev.type === 'tool:result') {
        toolResults.push(`${ev.toolName}:${ev.result.status}`);
      }
    });

    await client.send('尝试非法嵌套');
    expect(toolResults).toContain('create_nodes_and_connectors:invalid_args');
    expect(toolResults).toContain('arrange_nodes:invalid_args');
    // 画布未产生任何非法子节点
    const nodes = Object.values(engine.documentStore.getView().content.nodes);
    expect(nodes.length).toBe(2);
    expect(nodes.every((n) => n.parentId === undefined)).toBe(true);
  });

  it('liveCommit 分阶段边讲边画：每步即时落画布、anchorNodeId 精准叠放、最后编组且仍支持一步完整撤销', async () => {
    const engine = createTestEngine();
    const tools = createCoreCanvasTools(engine);
    const canvas = createCoreCanvasPort(engine, 'doc-live-1');
    const store = new MemoryAISessionStore();

    let stage1FaceId = '';
    const stage1NodeCountBeforeStage2: number[] = [];

    const provider = new SequenceProvider([
      // 阶段 1：先画脸部轮廓
      () => ({
        text: '先画出粉色圆脸轮廓…',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'tc_face',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({
              nodes: [
                {
                  ref: 'face',
                  node_type: 'shape',
                  geometry: 'ellipse',
                  text: '',
                  width: 200,
                  height: 180,
                  fill: '$pink'
                }
              ]
            })
          }
        ]
      }),
      // 阶段 2：此时脸应该已经实时落在画布上！拿到真实 faceId 叠放耳朵和鼻子
      () => {
        const currentNodes = Object.values(engine.documentStore.getView().content.nodes);
        stage1NodeCountBeforeStage2.push(currentNodes.length);
        stage1FaceId = currentNodes[0]!.id;
        return {
          text: '接下来基于脸部位置叠放耳朵和鼻子…',
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: 'tc_parts',
              name: 'create_nodes_and_connectors',
              argumentsJson: JSON.stringify({
                anchor_node_id: stage1FaceId,
                nodes: [
                  {
                    node_type: 'shape',
                    geometry: 'ellipse',
                    text: '',
                    x: -70,
                    y: -90,
                    width: 50,
                    height: 50,
                    fill: '$pink'
                  },
                  {
                    node_type: 'shape',
                    geometry: 'ellipse',
                    text: '',
                    x: 20,
                    y: -90,
                    width: 50,
                    height: 50,
                    fill: '$pink'
                  },
                  {
                    node_type: 'shape',
                    geometry: 'ellipse',
                    text: '',
                    x: -18,
                    y: -5,
                    width: 36,
                    height: 26,
                    fill: '$purple'
                  }
                ]
              })
            }
          ]
        };
      },
      // 阶段 3：把 4 个部件编组
      () => {
        const allIds = Object.keys(engine.documentStore.getView().content.nodes);
        return {
          text: '最后将各部件组合为一个整体。',
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: 'tc_grp',
              name: 'arrange_nodes',
              argumentsJson: JSON.stringify({ action: 'group', node_ids: allIds })
            }
          ]
        };
      },
      () => ({ text: '绘制完成！', toolCalls: [], finishReason: 'stop' })
    ]);

    const client = new AIAgentClient({ canvas, provider, store, tools, liveCommit: true });
    const outcome = await client.send('分步画一只可爱的草莓熊');

    expect(outcome.status).toBe('completed');
    // 阶段 2 开始前，阶段 1 的脸部节点就已经实时落到画布上
    expect(stage1NodeCountBeforeStage2).toEqual([1]);

    const nodes = Object.values(engine.documentStore.getView().content.nodes);
    const groupNode = nodes.find((n) => n.nodeType === 'group');
    expect(groupNode).toBeDefined();
    // 1 个 group + 4 个部件 = 5 个节点
    expect(nodes.length).toBe(5);

    // 验证 3 个阶段的实时提交共享同一个 groupId，按一次撤销即可全部清空
    const undo = await client.undoLastRun();
    expect(undo.ok).toBe(true);
    expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(0);
  });

  it('partial-json 流式解析器能准确提取已闭合的顶层字段与数组对象，忽略截断尾项', () => {
    const partial =
      '{"palette":"warm","origin":{"x":120,"y":240},"nodes":[{"ref":"a","text":"节点 \\"A\\" {ok}"},{"ref":"b","text":"节点 B"},{"ref":"c","text":"尚未闭合';
    expect(extractCompletedTopLevelValue(partial, 'palette')).toBe('warm');
    expect(extractCompletedTopLevelValue(partial, 'origin')).toEqual({ x: 120, y: 240 });
    const objs = extractCompletedArrayObjects(partial, 'nodes');
    expect(objs.length).toBe(2);
    expect(objs[0]).toEqual({ ref: 'a', text: '节点 "A" {ok}' });
    expect(objs[1]).toEqual({ ref: 'b', text: '节点 B' });
  });

  it('SSE 流式 JSON 增量绘制：create_nodes_and_connectors 边输出 JSON 边逐个画节点，完成后不重复且自动挂接连线并支持一步撤销', async () => {
    const engine = createTestEngine();
    const tools = createCoreCanvasTools(engine);
    const canvas = createCoreCanvasPort(engine, 'doc-stream-1');
    const store = new MemoryAISessionStore();

    const fullArgs = JSON.stringify({
      palette: 'business',
      layout: 'flow-horizontal',
      nodes: [
        { ref: 'a', node_type: 'shape', geometry: 'rectangle', text: '需求分析' },
        { ref: 'b', node_type: 'shape', geometry: 'rectangle', text: '方案设计' },
        { ref: 'c', node_type: 'shape', geometry: 'rectangle', text: '开发上线' }
      ],
      connectors: [
        { from: 'a', to: 'b', label: '评审通过' },
        { from: 'b', to: 'c' }
      ]
    });

    const nodeCountsDuringStream: number[] = [];
    let turn = 0;
    const provider: AIProvider = {
      id: 'stream-test',
      async complete(req: AIProviderRequest): Promise<AIProviderResponse> {
        turn += 1;
        if (turn === 1) {
          // 模拟 SSE 逐步推送 JSON 片段：每闭合一个 node 对象就触发一次 onDelta
          const idx1 = fullArgs.indexOf('},{"ref":"b"') + 1;
          const idx2 = fullArgs.indexOf('},{"ref":"c"') + 1;
          const idx3 = fullArgs.indexOf('],"connectors"');

          for (const cut of [idx1, idx2, idx3]) {
            const slice = fullArgs.slice(0, cut);
            req.onDelta?.({
              toolCallId: 'tc_stream_1',
              toolCallName: 'create_nodes_and_connectors',
              toolCallArgs: slice,
              toolCallArgsChars: slice.length
            });
            nodeCountsDuringStream.push(Object.keys(engine.documentStore.getView().content.nodes).length);
          }

          return {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'tc_stream_1', name: 'create_nodes_and_connectors', argumentsJson: fullArgs }]
          };
        }
        return { text: '流程图已完成。', toolCalls: [], finishReason: 'stop' };
      }
    };

    const client = new AIAgentClient({ canvas, provider, store, tools, liveCommit: true, progressiveDelayMs: 10 });
    const progress: number[] = [];
    client.subscribe((e) => {
      if (e.type === 'applied:step') progress.push(Object.keys(engine.documentStore.getView().content.nodes).length);
    });
    const outcome = await client.send('流式画一个三步流程图');

    expect(outcome.status).toBe('completed');
    // 同步突发只展示首步，其余按间隔执行。
    expect(nodeCountsDuringStream).toEqual([1, 1, 1]);
    expect(progress).toEqual([1, 2, 3, 3, 3]);
    // execute() 收尾时不重复创建节点，总节点数仍严格为 3，且 2 条连线正确挂接到流式节点上
    expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(3);
    expect(Object.keys(engine.documentStore.getView().content.connectors).length).toBe(2);

    // 一步撤销同时撤回流式绘制的 3 个节点与收尾挂接的 2 条连线
    const undo = await client.undoLastRun();
    expect(undo.ok).toBe(true);
    expect(Object.keys(engine.documentStore.getView().content.nodes).length).toBe(0);
    expect(Object.keys(engine.documentStore.getView().content.connectors).length).toBe(0);
  });
});

describe('AI 操作边界', () => {
  function setup(steps: ConstructorParameters<typeof SequenceProvider>[0] = []) {
    const engine = createTestEngine();
    const store = new MemoryAISessionStore();
    const canvas = createCoreCanvasPort(engine, 'doc-test');
    const client = new AIAgentClient({
      canvas,
      store,
      provider: new SequenceProvider(steps),
      tools: createCoreCanvasTools(engine)
    });
    return { engine, store, canvas, client };
  }
  function call(name: string, args: unknown): AIProviderResponse {
    return {
      text: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'call', name, argumentsJson: JSON.stringify(args) }]
    };
  }
  const make = () => call('create_nodes_and_connectors', { nodes: [{ node_type: 'sticky', text: 'AI' }] });
  it('空批次不会领取手动编辑的历史凭据', () => {
    const { engine, canvas } = setup();
    engine.documentStore.createNode({ nodeType: 'sticky', x: 0, y: 0 });
    const entry = engine.documentStore.undoEntries.at(-1)!;
    expect(entry).toBeDefined();
    expect(canvas.commitBatch('空操作', () => [], { groupId: 'ai-run:test' })).toMatchObject({
      ok: true,
      historyEntryId: undefined
    });
    expect(engine.documentStore.undoEntries.at(-1)).toBe(entry);
  });
  it('首次会话写入期间拒绝并发发送，停止后不触发模型', async () => {
    let requests = 0;
    const { client } = setup([
      () => {
        requests++;
        return make();
      }
    ]);
    const first = client.send('首次发送');
    const second = client.send('重复发送');
    client.stop();
    expect((await second).status).toBe('error');
    expect((await first).status).toBe('stopped');
    expect(requests).toBe(0);
    expect(client.isRunning).toBe(false);
  });
  it('第二轮模型输出截断时丢弃已暂存的节点', async () => {
    const { client, engine } = setup([make, () => ({ text: '未完成', finishReason: 'length', toolCalls: [] })]);
    expect((await client.send('生成')).status).toBe('error');
    expect(engine.documentStore.undoEntries).toHaveLength(0);
  });
  it('两次生成之间的手动编辑保留，整轮 AI 只占一个历史条目', async () => {
    const { client, engine } = setup([
      make,
      () => {
        expect(engine.documentStore.undoEntries).toHaveLength(0);
        engine.documentStore.createNode({ nodeType: 'sticky', x: 0, y: 0, options: { text: '手动' } });
        return make();
      }
    ]);
    const result = await client.send('生成两次');
    expect(result.appliedNodeIds).toHaveLength(2);
    expect(engine.documentStore.undoEntries).toHaveLength(2);
    expect(await client.undoLastRun()).toEqual({ ok: true });
    expect(Object.values(engine.documentStore.getView().content.nodes).map(extractNodeText)).toEqual(['手动']);
  });
  it('无需审批直接删除，下一轮未指定模式时恢复按需确认', async () => {
    let id = '';
    const remove = () => call('delete_entities', { node_ids: [id] });
    const { client, engine } = setup([remove, () => ({ text: '已删除', toolCalls: [], finishReason: 'stop' }), remove]);
    const doc = engine.documentStore;
    id = doc.createNode({ nodeType: 'sticky', x: 0, y: 0 })!;
    let requests = 0;
    client.subscribe((e) => {
      if (e.type === 'confirm:required') {
        requests++;
        client.respondConfirmation(e.confirmation.confirmationId, false);
      }
    });
    expect((await client.send('删除便签', { approvalMode: 'none' })).status).toBe('completed');
    expect(requests).toBe(0);
    expect(doc.getView().content.nodes[id]).toBeUndefined();
    expect(doc.undo()).toBe(true);
    await client.send('删除便签');
    expect(requests).toBe(1);
    expect(doc.getView().content.nodes[id]).toBeDefined();
  });
  it('确认删除展示全部子节点，并拒绝审批期间扩大的影响范围', async () => {
    let id = '';
    const { client, engine } = setup([() => call('delete_entities', { node_ids: [id] })]);
    const doc = engine.documentStore;
    id = doc.createNode({ nodeType: 'frame', x: 0, y: 0 })!;
    const append = () => doc.createNode({ nodeType: 'sticky', x: 0, y: 0, parentId: id });
    const child = append();
    let count = 0;
    const toolStatuses: string[] = [];
    client.subscribe((event) => {
      if (event.type === 'tool:result') toolStatuses.push(event.result.status);
      if (event.type !== 'confirm:required') return;
      count = event.confirmation.affectedCount;
      append();
      client.respondConfirmation(event.confirmation.confirmationId, true);
    });
    const result = await client.send('删除画框');
    expect(count).toBe(2);
    expect(toolStatuses).toEqual(['conflict']);
    expect(result.status).toBe('completed');
    expect(doc.getView().content.nodes[child!]).toBeDefined();
  });
  it.each(['smart', 'none'] as const)('目标已变更时整批回滚 %s', async (approvalMode) => {
    let id = '';
    const { engine, client } = setup([
      make,
      () => call('update_nodes', { updates: [{ node_id: id, text: '覆盖' }] }),
      () => {
        engine.documentStore.updateNode(id, { x: 100 });
        return { text: '好', toolCalls: [], finishReason: 'stop' };
      }
    ]);
    id = engine.documentStore.createNode({ nodeType: 'sticky', x: 0, y: 0, options: { text: '用户' } })!;
    client.subscribe((event) => {
      if (event.type === 'confirm:required') client.respondConfirmation(event.confirmation.confirmationId, true);
    });
    expect((await client.send('先新增再覆盖', { approvalMode })).error?.code).toBe('canvas_conflict');
    const nodes = engine.documentStore.getView().content.nodes;
    expect(Object.keys(nodes)).toEqual([id]);
    expect(nodes[id].x).toBe(100);
  });
});

it('历史消息按钮不会误撤另一轮的 AI 操作', async () => {
  const engine = createTestEngine();
  const provider: AIProvider = {
    id: 'multi',
    async complete(req) {
      if (req.messages.at(-1)?.role === 'tool') return { text: '已完成', toolCalls: [], finishReason: 'stop' };
      return {
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'create',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({ nodes: [{ node_type: 'sticky', text: '新增' }] })
          }
        ]
      };
    }
  };
  const client = new AIAgentClient({
    provider,
    canvas: createCoreCanvasPort(engine, 'multi'),
    tools: createCoreCanvasTools(engine),
    store: new MemoryAISessionStore()
  });
  const first = await client.send('第一轮');
  const second = await client.send('第二轮');
  expect(first.historyEntryId).toBeTruthy();
  expect(second.historyEntryId).toBeTruthy();
  expect((await client.undoLastRun(first.historyEntryId)).ok).toBe(false);
  expect(engine.documentStore.undoEntries).toHaveLength(2);
  expect((await client.undoLastRun(second.historyEntryId)).ok).toBe(true);
});

it.each(['model', 'tool', 'total', 'drawing', 'partial'] as const)('运行时限与进度 %s', async (mode) => {
  vi.useFakeTimers();
  try {
    const engine = createTestEngine();
    const steps = Array.from({ length: 4 }, (_, i) => ({
      action: 'create_node',
      ref: 'a' + i,
      node_type: 'sticky',
      text: '节点' + i
    }));
    let request: AIProviderRequest | undefined;
    let count = 0;
    const provider: AIProvider = {
      id: 'timeout-test',
      async complete(req) {
        request = req;
        if (count++ === 0 && (mode === 'tool' || mode === 'drawing' || mode === 'partial'))
          return {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [
              mode === 'tool'
                ? { id: 'read', name: 'get_canvas_summary', argumentsJson: '{}' }
                : { id: 'draw', name: 'draw_sequence', argumentsJson: JSON.stringify({ steps }) }
            ]
          };
        if (mode === 'drawing') return { text: '完成', finishReason: 'stop', toolCalls: [] };
        return new Promise<never>(() => {});
      }
    };
    const client = new AIAgentClient({
      provider,
      canvas: createCoreCanvasPort(engine, 'timeout'),
      tools: createCoreCanvasTools(engine).map((t) =>
        t.name === 'get_canvas_summary' ? { ...t, execute: () => new Promise<never>(() => {}) } : t
      ),
      store: new MemoryAISessionStore(),
      liveCommit: true,
      progressiveDelayMs: 40,
      budgets: { toolIdleTimeoutMs: mode === 'drawing' ? 90 : 60_000 }
    });
    const result = client.send('绘制');
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'total') {
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(100_000);
        request!.onDelta?.({ text: '继续' });
      }
      await vi.advanceTimersByTimeAsync(100_000);
      expect((await result).error?.message).toContain('600 秒总时限');
    } else if (mode === 'tool') {
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await result).error?.message).toContain('工具连续 60 秒');
    } else if (mode === 'model') {
      await vi.advanceTimersByTimeAsync(110_000);
      request!.onDelta?.({ toolCallArgsChars: 12 });
      await vi.advanceTimersByTimeAsync(119_999);
      expect(request!.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await result).error?.message).toContain('模型连续 120 秒');
    } else {
      await vi.advanceTimersByTimeAsync(121_000);
      expect((await result).appliedNodeIds).toHaveLength(4);
      if (mode === 'partial') expect((await result).error?.message).toContain('已保留');
      else expect((await result).status).toBe('completed');
    }
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('审批后只恢复剩余总时长，已消耗的时间不会重置', async () => {
  vi.useFakeTimers();
  try {
    const engine = createTestEngine();
    const nodeId = engine.documentStore.createNode({ nodeType: 'sticky', x: 0, y: 0 });
    let id = '';
    const client = new AIAgentClient({
      canvas: createCoreCanvasPort(engine, 'timeout-resume'),
      store: new MemoryAISessionStore(),
      tools: createCoreCanvasTools(engine),
      budgets: { maxRunDurationMs: 100 },
      provider: {
        id: 'delayed',
        async complete() {
          if (id) return new Promise<never>(() => {});
          await new Promise((resolve) => setTimeout(resolve, 40));
          return {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'delete', name: 'delete_entities', argumentsJson: JSON.stringify({ node_ids: [nodeId] }) }]
          };
        }
      }
    });
    client.subscribe((e) => {
      if (e.type === 'confirm:required') id = e.confirmation.confirmationId;
    });
    const result = client.send('删除');
    await vi.advanceTimersByTimeAsync(700_000);
    expect(client.respondConfirmation(id, true)).toBe(true);
    await vi.advanceTimersByTimeAsync(60);
    expect((await result).error?.message).toContain('总时限');
    expect(engine.documentStore.getView().content.nodes[nodeId!]).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])('长时间审批后批准或停止，批准=%s', async (approved) => {
  vi.useFakeTimers();
  try {
    const engine = createTestEngine();
    const nodeId = engine.documentStore.createNode({ nodeType: 'sticky', x: 0, y: 0 });
    const provider = new SequenceProvider([
      () => ({
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'delete', name: 'delete_entities', argumentsJson: JSON.stringify({ node_ids: [nodeId] }) }]
      })
    ]);
    const client = new AIAgentClient({
      provider,
      canvas: createCoreCanvasPort(engine, 'timeout'),
      tools: createCoreCanvasTools(engine),
      store: new MemoryAISessionStore(),
      budgets: { maxRunDurationMs: 50 }
    });
    let id = '';
    client.subscribe((ev) => {
      if (ev.type === 'confirm:required') id = ev.confirmation.confirmationId;
    });
    const result = client.send('删除');
    await vi.advanceTimersByTimeAsync(700_000);
    expect(id).toBeTruthy();
    if (approved) expect(client.respondConfirmation(id, true)).toBe(true);
    else client.stop();
    expect((await result).status).toBe(approved ? 'completed' : 'stopped');
    expect(client.respondConfirmation(id, true)).toBe(false);
    expect(Boolean(engine.documentStore.getView().content.nodes[nodeId!])).toBe(!approved);
  } finally {
    vi.useRealTimers();
  }
});

describe('原生绘制序列', () => {
  const start = { action: 'create_node', ref: 'a', node_type: 'shape', geometry: 'ellipse', text: '开始' };
  const process = { action: 'create_node', ref: 'b', node_type: 'shape', geometry: 'rectangle', text: '处理' };
  const edge = { action: 'create_connector', from: 'a', to: 'b', label: '下一步' };
  const note = { action: 'create_node', ref: 'c', node_type: 'sticky', text: '备注' };
  function setup(steps: unknown[], mode: 'stream' | 'full' | 'disconnect' | 'length' = 'full', delay = 0) {
    const engine = createTestEngine();
    const call = { id: 'sequence', name: 'draw_sequence', argumentsJson: JSON.stringify({ steps }) };
    let sent = false;
    const provider: AIProvider = {
      id: 'drawing',
      async complete(req) {
        if (sent) return { text: '完成', finishReason: 'stop', toolCalls: [] };
        sent = true;
        if (mode !== 'full') {
          const json = call.argumentsJson.slice(0, -2) + ',{"action":"create_';
          const delta = {
            toolCallId: call.id,
            toolCallName: call.name,
            toolCallArgs: json,
            toolCallArgsChars: json.length
          };
          req.onDelta?.(delta);
          req.onDelta?.(delta);
          if (mode === 'disconnect') throw new Error('断流');
        }
        return { text: '', finishReason: mode === 'length' ? 'length' : 'tool_calls', toolCalls: [call] };
      }
    };
    const client = new AIAgentClient({
      canvas: createCoreCanvasPort(engine, 'sequence'),
      provider,
      store: new MemoryAISessionStore(),
      tools: createCoreCanvasTools(engine),
      liveCommit: true,
      progressiveDelayMs: delay
    });
    const content = () => engine.documentStore.getView().content;
    const snapshots: string[] = [];
    client.subscribe((e) => {
      if (e.type === 'applied:step')
        snapshots.push(
          Object.values(content().nodes)
            .map((n) => n.nodeType)
            .join(',') +
            '|' +
            Object.keys(content().connectors).length
        );
    });
    return { client, snapshots, content, engine };
  }
  it.each([true, false])('逐次审批在首个流式节点前生效，批准=%s', async (approved) => {
    const { client, snapshots } = setup([start, process, edge], 'stream');
    let requests = 0;
    client.subscribe((event) => {
      if (event.type !== 'confirm:required') return;
      requests++;
      expect(snapshots).toEqual([]);
      client.respondConfirmation(event.confirmation.confirmationId, approved);
    });
    await client.send('流程图', { approvalMode: 'always' });
    expect(requests).toBe(1);
    expect(snapshots).toEqual(approved ? ['shape|0', 'shape,shape|0', 'shape,shape|1'] : []);
  });
  it.each(['full', 'stream'] as const)('按原生节点、连线、便签顺序提交且不重放 %s', async (mode) => {
    const { client, snapshots, content } = setup([start, process, edge, note], mode, 5);
    const result = await client.send('流程图');
    expect(result.status).toBe('completed');
    expect(snapshots).toEqual(['shape|0', 'shape,shape|0', 'shape,shape|1', 'shape,shape,sticky|1']);
    expect(result.appliedNodeIds).toHaveLength(3);
    expect((await client.undoLastRun()).ok).toBe(true);
    expect(Object.keys(content().nodes)).toHaveLength(0);
  });
  it.each(['disconnect', 'length'] as const)('中断只保留已执行步骤且可撤销 %s', async (mode) => {
    const { client, snapshots } = setup([start, process, edge], mode, 35);
    const result = await client.send('中断');
    expect(result.status).toBe('error');
    expect(result.appliedNodeIds).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(snapshots).toEqual(['shape|0']);
    expect((await client.undoLastRun()).ok).toBe(true);
  });
  it('停止时清除剩余队列', async () => {
    const { client, snapshots } = setup([start, process, edge, note], 'stream', 15);
    client.subscribe((e) => {
      if (e.type === 'applied:step' && snapshots.length === 2) client.stop();
    });
    const result = await client.send('停止');
    expect(result.status).toBe('stopped');
    expect(result.appliedNodeIds).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(snapshots).toEqual(['shape|0', 'shape,shape|0']);
    expect((await client.undoLastRun()).ok).toBe(true);
  });
  it.each(['stream', 'full'] as const)('拒绝未注册图元并返回错误回执供模型处理 %s', async (mode) => {
    const { client, snapshots } = setup([start, { ...process, node_type: 'rect' }, note], mode);
    const toolStatuses: string[] = [];
    client.subscribe((e) => {
      if (e.type === 'tool:result') toolStatuses.push(e.result.status);
    });
    const result = await client.send('非法类型');
    expect(result.status).toBe('completed');
    expect(toolStatuses).toEqual([mode === 'stream' ? 'error' : 'invalid_args']);
    if (mode === 'stream') {
      expect(snapshots).toEqual(['shape|0']);
      expect(result.appliedNodeIds).toHaveLength(1);
    } else {
      expect(snapshots).toEqual([]);
      expect(result.appliedNodeIds).toHaveLength(0);
    }
  });
  it('用户在绘制中撤销会停止后续写入并保留重做', async () => {
    const { client, engine, content, snapshots } = setup([start, process, edge, note], 'full', 10);
    client.subscribe((e) => {
      if (e.type === 'applied:step' && snapshots.length === 2) engine.documentStore.undo();
    });
    const result = await client.send('手动撤销');
    expect(result.status).toBe('stopped');
    expect(snapshots).toHaveLength(2);
    expect(Object.keys(content().nodes)).toHaveLength(0);
    expect(engine.documentStore.redo()).toBe(true);
    expect(Object.keys(content().nodes)).toHaveLength(2);
  });
  it('端点被用户删除后不得生成悬空连线或重建端点', async () => {
    const { client, content, engine, snapshots } = setup([start, process, edge, note]);
    const toolStatuses: string[] = [];
    client.subscribe((e) => {
      if (e.type === 'tool:result') toolStatuses.push(e.result.status);
      if (e.type === 'applied:step' && snapshots.length === 2)
        engine.documentStore.removeEntities({ nodeIds: [e.nodeIds[0]!] }, { label: '手动删除' });
    });
    const result = await client.send('删除端点');
    expect(result.status).toBe('completed');
    expect(toolStatuses).toEqual(['error']);
    expect(Object.keys(content().nodes)).toHaveLength(1);
    expect(Object.keys(content().connectors)).toHaveLength(0);
    expect((await client.undoLastRun()).ok).toBe(false);
  });
});
