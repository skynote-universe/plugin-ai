import type { SkyNoteEngine } from '@skynote/core';
import type { AIToolExecutionContext } from '../types';

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && !!v.trim()).map((v) => v.trim())
    : [];
}

/** 用同一份目标快照生成确认摘要与提交前校验，避免等待期间授权范围漂移。 */
export function describeEdit(
  engine: SkyNoteEngine,
  args: Record<string, unknown>,
  ctx: AIToolExecutionContext,
  connector = false
) {
  const updates = Array.isArray(args.updates) ? args.updates : [];
  const targets = new Set<string>();
  let overwrite = false;
  for (const item of updates) {
    const id = item?.[connector ? 'connector_id' : 'node_id'];
    if (typeof id !== 'string' || ctx.hasTempRef(id.trim())) continue;
    targets.add(id.trim());
    if (typeof item[connector ? 'label' : 'text'] === 'string' || item.locked === false) overwrite = true;
  }
  const targetIds = [...targets];
  const snapshot = () => {
    const content = engine.documentStore.getView().content;
    return JSON.stringify(targetIds.map((id) => (connector ? content.connectors[id] : content.nodes[id])));
  };
  const baseline = snapshot();
  return {
    required: overwrite || targetIds.length >= 10,
    targetIds,
    affectedCount: targetIds.length,
    summary:
      '将修改 ' +
      targetIds.length +
      (connector ? ' 条已有连线' : ' 个已有节点') +
      (overwrite ? '，涉及文字覆盖或解锁。' : '。'),
    isCurrent: () => snapshot() === baseline
  };
}

export function describeDeletion(engine: SkyNoteEngine, args: Record<string, unknown>) {
  const snapshot = () => {
    const { nodes, connectors } = engine.documentStore.getView().content;
    const children = new Map<string, string[]>();
    for (const node of Object.values(nodes)) {
      if (!node.parentId) continue;
      const list = children.get(node.parentId) ?? [];
      list.push(node.id);
      children.set(node.parentId, list);
    }
    const ids = new Set(strings(args.node_ids));
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
    const edges = new Set(strings(args.connector_ids));
    for (const edge of Object.values(connectors)) {
      if (ids.has(edge.from.nodeId ?? '') || ids.has(edge.to.nodeId ?? '')) edges.add(edge.id);
    }
    const nodeIds = [...ids].sort(),
      edgeIds = [...edges].sort();
    return {
      nodeIds,
      edgeIds,
      signature: JSON.stringify([nodeIds.map((id) => [id, nodes[id]]), edgeIds.map((id) => [id, connectors[id]])])
    };
  };
  const { nodeIds, edgeIds, signature } = snapshot();
  const targetIds = [...nodeIds, ...edgeIds];
  return {
    required: true,
    summary: '将删除 ' + nodeIds.length + ' 个节点和 ' + edgeIds.length + ' 条连线（含子节点及关联连线）。',
    targetIds,
    affectedCount: targetIds.length,
    isCurrent: () => snapshot().signature === signature
  };
}
