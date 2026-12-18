import { type SkyNoteEngine } from '@skynote/core';
import { createBuiltinNodeDescriptors, describeNodeInstanceConstraints } from '../protocol/node-registry';
import type { AICapability } from '../prompts/types';
import { createStructuredLayoutTool } from './structured-layout-tool';
import { type AICanvasPort, type AIPlanPrecondition, type CanvasAITool } from '../types';
import { MAX_SELECTION_NODES, extractNodeText } from './tool-utils';
import { createQueryTools } from './query-tools';
import { createNodesTool } from './create-tool';
import { createEditTools } from './edit-tools';
import { createArrangeTool } from './arrange-tool';

export { extractNodeText } from './tool-utils';
/**
 * 将 SkyNoteEngine 适配为标准 AICanvasPort，供 AIAgentClient 与内置工具安全操作画布。
 */
export function createCoreCanvasPort(engine: SkyNoteEngine, documentId: string): AICanvasPort {
  const store = engine.documentStore;

  return {
    documentId,
    isEditable: () => !engine.session.isReadOnly && !engine.session.inMaintenance,
    onUndo(listener) {
      let previous = store.undoEntries.length;
      return store.onHistoryChange(({ canRedo }) => {
        const size = store.undoEntries.length;
        const undone = canRedo && size < previous;
        previous = size;
        if (undone) listener();
      });
    },
    getViewportCenter: () => engine.session.viewportCenter,
    getViewportBounds: () => null,
    getSelectedNodeIds: () => [...engine.session.selectedNodeIds],

    verifyPreconditions(preconditions: readonly AIPlanPrecondition[]) {
      const nodes = store.getView().content.nodes;
      const conflicts: string[] = [];
      for (const p of preconditions) {
        const node = nodes[p.nodeId];
        if (p.mustExist && !node) {
          conflicts.push(`节点 ${p.nodeId} 已被删除`);
          continue;
        }
        if (node && p.expectedText !== undefined && extractNodeText(node) !== p.expectedText) {
          conflicts.push(`节点 ${p.nodeId} 正文已被修改`);
        }
      }
      return conflicts.length === 0 ? { ok: true } : { ok: false, conflicts };
    },

    commitBatch(label: string, fn: () => readonly string[], options?: { readonly groupId?: string }) {
      if (engine.session.isReadOnly || engine.session.inMaintenance) {
        return { ok: false, reason: '画布当前处于只读或维护状态' };
      }
      const before = store.undoEntries.at(-1);
      try {
        const batchOpts = options?.groupId ? { label, groupId: options.groupId } : label;
        const nodeIds = store.batch(() => fn(), batchOpts);
        const after = store.undoEntries.at(-1);
        const historyEntryId =
          after && after !== before && (options?.groupId ? after.groupId === options.groupId : after.id !== before?.id)
            ? after.id
            : undefined;
        return {
          ok: true,
          nodeIds,
          historyEntryId
        };
      } catch (error) {
        return {
          ok: false,
          reason: error instanceof Error ? error.message : '批量提交失败并已回滚'
        };
      }
    },

    undoHistoryEntry(historyEntryId: string) {
      if (engine.session.isReadOnly || engine.session.inMaintenance) {
        return { ok: false, reason: 'readonly' };
      }
      const top = store.undoEntries.at(-1);
      if (!top) return { ok: false, reason: 'empty' };
      if (top.id !== historyEntryId) return { ok: false, reason: 'not_top' };
      return store.undo() ? { ok: true } : { ok: false, reason: 'empty' };
    },

    buildSelectionSnapshot(nodeIds: readonly string[]) {
      if (nodeIds.length === 0) return undefined;
      const nodes = store.getView().content.nodes;
      const lines: string[] = [];
      const shown = nodeIds.slice(0, MAX_SELECTION_NODES);
      for (const id of shown) {
        const node = nodes[id];
        if (!node) continue;
        const text = extractNodeText(node);
        const parentHint = node.parentId ? ` parent=${node.parentId}` : '';
        const constraintHint = describeNodeInstanceConstraints(engine, node);
        lines.push(`- [${node.nodeType}] id=${node.id}${parentHint}${constraintHint}${text ? ` text="${text}"` : ''}`);
      }
      if (lines.length === 0) return undefined;
      if (nodeIds.length > MAX_SELECTION_NODES) {
        lines.push(`… 共选中 ${nodeIds.length} 个节点，已按上限展示前 ${MAX_SELECTION_NODES} 个`);
      }
      return lines.join('\n');
    },

    describeNodes(nodeIds: readonly string[]) {
      if (nodeIds.length === 0) return undefined;
      const nodes = store.getView().content.nodes;
      const lines: string[] = [];
      for (const id of nodeIds.slice(0, 20)) {
        const n = nodes[id];
        if (!n) continue;
        const txt = extractNodeText(n);
        lines.push(
          `- ${n.id} (${n.nodeType}) pos=(${Math.round(n.x)},${Math.round(n.y)}) size=${Math.round(n.width)}x${Math.round(n.height)}${txt ? ` "${txt}"` : ''}`
        );
      }
      if (nodeIds.length > 20) {
        lines.push(`… 共 ${nodeIds.length} 个节点`);
      }
      return lines.length > 0 ? lines.join('\n') : undefined;
    }
  };
}

export function createCoreCanvasTools(engine: SkyNoteEngine): readonly CanvasAITool[] {
  return [
    ...createQueryTools(engine),
    createNodesTool(engine),
    createNodesTool(engine, true),
    createStructuredLayoutTool(engine),
    ...createEditTools(engine),
    createArrangeTool(engine)
  ];
}

/** 创建包含核心画布工具与基础节点语义目录的标准能力包 */
export function createCoreCanvasCapability(engine: SkyNoteEngine): AICapability {
  return {
    id: 'core-canvas',
    name: '核心画布能力',
    tools: createCoreCanvasTools(engine),
    nodes: createBuiltinNodeDescriptors(engine)
  };
}
