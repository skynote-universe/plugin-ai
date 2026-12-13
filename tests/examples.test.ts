import { expect, it } from 'vitest';
import { SkyNoteEngine } from '@skynote/core';
import { BasicNodesPlugin } from '@skynote/plugins-basic';
import { extractNodeText } from '@skynote/plugin-ai';
import { createFlowAssistant, demos, editPrompt, offlineProvider } from '../examples/flow';

it.each(['approval', 'architecture', 'edit'] as const)('runs the offline %s example', async (scene) => {
  const engine = new SkyNoteEngine().use(new BasicNodesPlugin());
  const client = createFlowAssistant(engine, offlineProvider(engine, scene));
  client.setDrawingDelay(0);
  const content = () => engine.documentStore.getView().content;
  try {
    const plan = demos[scene];
    expect((await client.send(plan.prompt, { approvalMode: 'none' })).status).toBe('completed');
    const before = structuredClone(content());
    expect(Object.values(before.nodes).map((node) => extractNodeText(node))).toEqual(
      plan.nodes.map((node) => node.text)
    );
    expect(Object.keys(before.connectors)).toHaveLength(plan.connectors.length);
    if (scene !== 'edit') return;
    const target = Object.values(before.nodes).find((node) => extractNodeText(node) === '等待评审')!;
    expect((await client.send(editPrompt, { approvalMode: 'none' })).status).toBe('completed');
    const updated = content().nodes[target.id]!;
    expect(extractNodeText(updated)).toBe('评审通过');
    expect(updated.style?.fill).not.toBe(target.style?.fill);
    expect(content().connectors).toEqual(before.connectors);
    expect((await client.undoLastRun()).ok).toBe(true);
    const restored = content().nodes[target.id]!;
    expect(extractNodeText(restored)).toBe('等待评审');
    expect(restored.style).toEqual(target.style);
  } finally {
    engine.destroy();
  }
});
