import type { SkyNoteEngine } from '@skynote/core';
import {
  AIAgentClient,
  MemoryAISessionStore,
  createCoreCanvasPort,
  createCoreCanvasTools,
  extractNodeText,
  type AIProvider
} from '@skynote/plugin-ai';

// 所有图形都通过画布工具创建，坐标以示例中心为原点。
function shape(
  ref: string,
  text: string,
  x: number,
  y: number,
  tone = 'surface',
  geometry = 'rectangle',
  width = 126,
  height = 52
) {
  return {
    ref,
    text,
    node_type: 'shape',
    geometry,
    tone,
    x: x - width / 2,
    y: y - height / 2,
    width,
    height,
    stroke_width: 1.5,
    radius: geometry === 'rectangle' ? 12 : 0
  };
}

function link(from: string, to: string, label?: string) {
  return { from, to, label, connector_type: 'straight', stroke_width: 1.5 };
}

export const editPrompt = '把等待评审改成评审通过，标为绿色。';

export const demos = {
  approval: {
    prompt: '画一个申请流程，材料齐全就审批，缺少材料就退回补充。',
    nodes: [
      shape('apply', '提交申请', -218, -70),
      shape('check', '材料齐全？', 0, -70, 'secondary', 'diamond', 168, 106),
      shape('pass', '进入审批', 218, -70, 'success'),
      shape('return', '退回补充', 0, 98, 'warning')
    ],
    connectors: [link('apply', 'check'), link('check', 'pass', '是'), link('check', 'return', '否')]
  },
  architecture: {
    prompt: '画出 AI Agent 的请求、工具调用与上下文读取路径。',
    nodes: [
      shape('ui', '用户对话', 0, -136),
      shape('agent', 'AI Agent · 任务编排', 0, 0, 'secondary', 'rectangle', 184, 64),
      shape('model', '模型服务', -236, 0),
      shape('tools', '画布工具', 236, 0),
      shape('memory', '会话存储', 0, 136)
    ],
    connectors: [
      link('ui', 'agent', '请求'),
      link('agent', 'model', '推理'),
      link('agent', 'tools', '执行'),
      link('agent', 'memory', '读写')
    ]
  },
  edit: {
    prompt: '用三个步骤表示需求从提交到上线的过程。',
    nodes: [
      shape('submit', '提交需求', -216, 0),
      shape('review', '等待评审', 0, 0, 'warning'),
      shape('release', '上线发布', 216, 0)
    ],
    connectors: [link('submit', 'review'), link('review', 'release')]
  }
};

// 只模拟模型响应。第二轮使用当前文档中的真实 ID 更新节点，不重建流程图。
export function offlineProvider(engine: SkyNoteEngine, scene: keyof typeof demos): AIProvider {
  const plan = demos[scene];
  return {
    id: 'offline-demo',
    async complete({ messages }) {
      const last = messages.at(-1);
      if (last?.role === 'tool') return { text: '已收到画布回执。', finishReason: 'stop', toolCalls: [] };
      const update = scene === 'edit' && last?.content.includes(editPrompt);
      const target =
        update &&
        Object.values(engine.documentStore.getView().content.nodes).find(
          (node) => extractNodeText(node) === '等待评审'
        );
      if (update && !target) return { text: '未找到待评审的节点。', finishReason: 'stop', toolCalls: [] };
      const args = target
        ? { updates: [{ node_id: target.id, text: '评审通过', tone: 'success' }] }
        : { coordinate_mode: 'world', nodes: plan.nodes, connectors: plan.connectors };
      return {
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: target ? 'edit-1' : 'draw-1',
            name: target ? 'update_nodes' : 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify(args)
          }
        ]
      };
    }
  };
}

export function createFlowAssistant(engine: SkyNoteEngine, provider: AIProvider = offlineProvider(engine, 'approval')) {
  return new AIAgentClient({
    provider,
    store: new MemoryAISessionStore(),
    canvas: createCoreCanvasPort(engine, 'flow-demo'),
    tools: createCoreCanvasTools(engine),
    liveCommit: true,
    progressiveDelayMs: 360
  });
}
