import type { SkyNoteEngine } from '@skynote/core';
import {
  AIAgentClient,
  createCoreCanvasPort,
  createCoreCanvasTools,
  MemoryAISessionStore,
  type AICapability,
  type AIProvider
} from '@skynote/plugin-ai';

const workflow: AICapability = {
  id: 'workflow',
  name: '审批流程',
  tools: [
    {
      name: 'get_review_steps',
      description: '读取当前业务的审批步骤',
      readOnly: true,
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        return { status: 'ok', summary: '提交申请 → 审核材料 → 通知结果' };
      }
    }
  ]
};

export function connect(engine: SkyNoteEngine, documentId: string, provider: AIProvider) {
  const client = new AIAgentClient({
    canvas: createCoreCanvasPort(engine, documentId),
    tools: createCoreCanvasTools(engine),
    store: new MemoryAISessionStore(),
    provider,
    capabilities: [workflow],
    liveCommit: true,
    progressiveDelayMs: 160
  });
  client.setSystemPrompt({
    modules: {
      'canvas.layout': { mode: 'append', content: '审批流程从左到右排列，分支标注条件。' }
    }
  });
  const unsubscribe = client.subscribe((event) => {
    if (event.type !== 'confirm:required') return;
    const { summary, confirmationId } = event.confirmation;
    client.respondConfirmation(confirmationId, window.confirm(summary));
  });
  return {
    client,
    dispose() {
      client.stop();
      unsubscribe();
    }
  };
}
