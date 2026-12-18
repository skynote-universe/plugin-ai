import { type NodeEntity, type SkyNoteEngine } from '@skynote/core';
import { defineAITool } from '../protocol/define-tool';
import { type AIPlanPrecondition, type CanvasAITool } from '../types';
import { canNodeAcceptChildren, readOptionalNumber, readOptionalString } from './tool-utils';

const GEOMETRIC_ARRANGE_ACTIONS = new Set([
  'align-left',
  'align-center-x',
  'align-right',
  'align-top',
  'align-center-y',
  'align-bottom',
  'distribute-x',
  'distribute-y',
  'row',
  'column',
  'grid'
]);

function hasLayoutAncestor(engine: SkyNoteEngine, nodeId: string): boolean {
  const nodes = engine.documentStore.getView().content.nodes;
  let cursor = nodes[nodeId]?.parentId;
  const visited = new Set<string>([nodeId]);
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = nodes[cursor];
    if (!parent) break;
    if (parent.layout?.type) return true;
    cursor = parent.parentId;
  }
  return false;
}

export function createArrangeTool(engine: SkyNoteEngine): CanvasAITool {
  const store = engine.documentStore;

  return defineAITool({
    name: 'arrange_nodes',
    describeConfirmation(args, ctx) {
      const targetIds = Array.isArray(args.node_ids)
        ? args.node_ids
            .map(String)
            .map((id) => id.trim())
            .filter((id) => !ctx.hasTempRef(id))
        : [];
      return {
        required: targetIds.length >= 10,
        summary: '将重新排列 ' + targetIds.length + ' 个已有节点。',
        targetIds,
        affectedCount: targetIds.length
      };
    },
    description:
      '对指定节点执行确定性排版与容器整理：对齐、等距分布（distribute-x/y 至少需要 3 个自由节点）、横排/竖排/网格重排、组合/解组、包裹进新画框 (wrap-frame) 或移入指定容器 (reparent)。',
    readOnly: false,
    params: {
      action: {
        type: 'string',
        required: true,
        enum: [
          'align-left',
          'align-center-x',
          'align-right',
          'align-top',
          'align-center-y',
          'align-bottom',
          'distribute-x',
          'distribute-y',
          'row',
          'column',
          'grid',
          'group',
          'ungroup',
          'wrap-frame',
          'reparent'
        ],
        description: '排版或容器整理动作'
      },
      node_ids: {
        type: 'array',
        required: true,
        minItems: 1,
        items: { type: 'string', minLength: 1 },
        description: '待整理节点 ID 列表（可引用真实 ID 或本轮临时引用）'
      },
      gap: { type: 'number', minimum: 8, maximum: 200, description: 'row/column/grid 排布时的间距（默认 36）' },
      columns: { type: 'integer', minimum: 1, description: 'grid 排布时的列数（可选，默认自动开方）' },
      frame_title: { type: 'string', description: 'action="wrap-frame" 时新画框的标题' },
      parent_id: { type: 'string', description: 'action="reparent" 时的目标父容器 ID（省略表示移回根画布）' }
    },
    async execute(args, ctx) {
      const action = String(args.action).trim();
      const rawNodeIds = (args.node_ids as unknown[]).map((v) => String(v ?? '').trim()).filter(Boolean);
      const gap = Math.max(8, Math.min(200, readOptionalNumber(args.gap) ?? 36));
      const columns = readOptionalNumber(args.columns);
      const frameTitle = readOptionalString(args.frame_title) ?? '分组画框';
      const rawParentId = readOptionalString(args.parent_id);

      if (action === 'reparent' && rawParentId && !ctx.hasTempRef(rawParentId)) {
        const existingParent = store.getView().content.nodes[rawParentId];
        if (!existingParent) {
          return { status: 'not_found', summary: `未找到目标父容器节点 ${rawParentId}` };
        }
        if (!canNodeAcceptChildren(engine, rawParentId)) {
          return {
            status: 'invalid_args',
            summary: `节点 ${rawParentId} (${existingParent.nodeType}) 不是容器节点，不支持将其他节点移入其中；请使用 frame 或 wrap-frame。`
          };
        }
      }

      const managedSkipped: string[] = [];
      if (GEOMETRIC_ARRANGE_ACTIONS.has(action)) {
        for (const id of rawNodeIds) {
          if (!ctx.hasTempRef(id) && hasLayoutAncestor(engine, id)) {
            managedSkipped.push(id);
          }
        }
      }

      const preconditions: AIPlanPrecondition[] = rawNodeIds
        .filter((id) => !ctx.hasTempRef(id))
        .map((id) => ({ nodeId: id, mustExist: true }));

      const frameTempRef = action === 'wrap-frame' ? ctx.allocateTempRef('frame') : undefined;

      const staged = ctx.stageOperation({
        toolName: 'arrange_nodes',
        label: `整理排布 (${action})`,
        kind: action === 'wrap-frame' ? 'append' : 'modify',
        tempRefs: frameTempRef ? [frameTempRef] : [],
        preconditions,
        apply(resolver) {
          const resolvedIds = rawNodeIds.map((id) => resolver.resolve(id)).filter((id): id is string => Boolean(id));
          const viewNodes = store.getView().content.nodes;
          const targets = resolvedIds.map((id) => viewNodes[id]).filter((n): n is Readonly<NodeEntity> => Boolean(n));
          if (targets.length === 0) return [];

          if (action === 'group') {
            const gid = store.groupNodes(resolvedIds, { label: 'AI 组合节点' });
            return gid ? [gid] : resolvedIds;
          }
          if (action === 'ungroup') {
            return store.ungroupNodes(resolvedIds, { label: 'AI 解散组合' });
          }
          if (action === 'reparent') {
            const resolvedParent = rawParentId ? resolver.resolve(rawParentId) : undefined;
            if (resolvedParent && !canNodeAcceptChildren(engine, resolvedParent)) {
              throw new Error(`目标节点 ${resolvedParent} 不支持嵌套子节点`);
            }
            store.reparentNodes(resolvedIds, resolvedParent, { label: 'AI 调整节点容器' });
            return resolvedIds;
          }
          if (action === 'wrap-frame') {
            const minX = Math.min(...targets.map((n) => n.x));
            const minY = Math.min(...targets.map((n) => n.y));
            const maxX = Math.max(...targets.map((n) => n.x + n.width));
            const maxY = Math.max(...targets.map((n) => n.y + n.height));
            const pad = 36;
            const frameId = store.createNode({
              nodeType: 'frame',
              x: Math.round(minX - pad),
              y: Math.round(minY - pad),
              autoWrap: false,
              options: { title: frameTitle }
            });
            if (frameId) {
              store.updateNode(frameId, {
                width: Math.max(200, Math.round(maxX - minX + pad * 2)),
                height: Math.max(140, Math.round(maxY - minY + pad * 2))
              });
              store.reparentNodes(resolvedIds, frameId, { label: 'AI 移入新画框' });
              if (frameTempRef) resolver.register(frameTempRef, frameId);
              return [frameId, ...resolvedIds];
            }
            return resolvedIds;
          }

          // 几何对齐 / 分布 / 网格排布（跳过受父级派生布局控制的节点）
          const freeTargets = targets.filter((n) => !hasLayoutAncestor(engine, n.id));
          if (freeTargets.length === 0) return [];

          const minX = Math.min(...freeTargets.map((n) => n.x));
          const maxX = Math.max(...freeTargets.map((n) => n.x + n.width));
          const midX = (minX + maxX) / 2;
          const minY = Math.min(...freeTargets.map((n) => n.y));
          const maxY = Math.max(...freeTargets.map((n) => n.y + n.height));
          const midY = (minY + maxY) / 2;

          if (action === 'align-left') {
            for (const n of freeTargets) store.updateNode(n.id, { x: Math.round(minX) });
          } else if (action === 'align-center-x') {
            for (const n of freeTargets) store.updateNode(n.id, { x: Math.round(midX - n.width / 2) });
          } else if (action === 'align-right') {
            for (const n of freeTargets) store.updateNode(n.id, { x: Math.round(maxX - n.width) });
          } else if (action === 'align-top') {
            for (const n of freeTargets) store.updateNode(n.id, { y: Math.round(minY) });
          } else if (action === 'align-center-y') {
            for (const n of freeTargets) store.updateNode(n.id, { y: Math.round(midY - n.height / 2) });
          } else if (action === 'align-bottom') {
            for (const n of freeTargets) store.updateNode(n.id, { y: Math.round(maxY - n.height) });
          } else if (action === 'distribute-x' && freeTargets.length >= 3) {
            const sorted = [...freeTargets].sort((a, b) => a.x - b.x);
            const totalW = sorted.reduce((s, n) => s + n.width, 0);
            const span = sorted[sorted.length - 1]!.x + sorted[sorted.length - 1]!.width - sorted[0]!.x;
            const space = Math.max(8, (span - totalW) / (sorted.length - 1));
            let cursor = sorted[0]!.x;
            for (const n of sorted) {
              store.updateNode(n.id, { x: Math.round(cursor) });
              cursor += n.width + space;
            }
          } else if (action === 'distribute-y' && freeTargets.length >= 3) {
            const sorted = [...freeTargets].sort((a, b) => a.y - b.y);
            const totalH = sorted.reduce((s, n) => s + n.height, 0);
            const span = sorted[sorted.length - 1]!.y + sorted[sorted.length - 1]!.height - sorted[0]!.y;
            const space = Math.max(8, (span - totalH) / (sorted.length - 1));
            let cursor = sorted[0]!.y;
            for (const n of sorted) {
              store.updateNode(n.id, { y: Math.round(cursor) });
              cursor += n.height + space;
            }
          } else if (action === 'row') {
            let cursor = minX;
            for (const n of freeTargets) {
              store.updateNode(n.id, { x: Math.round(cursor), y: Math.round(minY) });
              cursor += n.width + gap;
            }
          } else if (action === 'column') {
            let cursor = minY;
            for (const n of freeTargets) {
              store.updateNode(n.id, { x: Math.round(minX), y: Math.round(cursor) });
              cursor += n.height + gap;
            }
          } else if (action === 'grid') {
            const cols = Math.max(1, columns ? Math.floor(columns) : Math.ceil(Math.sqrt(freeTargets.length)));
            const cellW = Math.max(...freeTargets.map((n) => n.width)) + gap;
            const cellH = Math.max(...freeTargets.map((n) => n.height)) + gap;
            freeTargets.forEach((n, idx) => {
              const col = idx % cols;
              const row = Math.floor(idx / cols);
              store.updateNode(n.id, {
                x: Math.round(minX + col * cellW),
                y: Math.round(minY + row * cellH)
              });
            });
          }

          return freeTargets.map((n) => n.id);
        }
      });

      if (!staged.ok) return { status: 'limit_exceeded', summary: staged.reason };
      const layoutNote =
        managedSkipped.length > 0
          ? `\n注意：${managedSkipped.join(', ')} 受自动布局或派生布局控制，已跳过自由坐标重排（如需自由定位请先使用 reparent 移出容器或调用对应布局专用工具）。`
          : '';
      return {
        status: 'ok',
        summary: `已暂存对 ${rawNodeIds.length} 个节点执行「${action}」整理操作。${layoutNote}`,
        nodeRefs: frameTempRef ? [frameTempRef] : rawNodeIds,
        totalCount: rawNodeIds.length
      };
    }
  });
}
