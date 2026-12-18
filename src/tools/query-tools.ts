import { type SkyNoteEngine } from '@skynote/core';
import { defineAITool } from '../protocol/define-tool';
import { describeNodeInstanceConstraints } from '../protocol/node-registry';
import { type CanvasAITool } from '../types';
import {
  MAX_SUMMARY_NODES,
  MAX_SELECTION_NODES,
  MAX_SEARCH_RESULTS,
  MAX_DETAIL_NODES,
  extractNodeText,
  readOptionalNumber,
  readOptionalString
} from './tool-utils';

export function createQueryTools(engine: SkyNoteEngine): readonly CanvasAITool[] {
  const store = engine.documentStore;

  const getCanvasSummaryTool: CanvasAITool = defineAITool({
    name: 'get_canvas_summary',
    description: '读取当前画布的限量语义摘要（节点总数、连线总数、类型统计、节点列表、实例级布局约束与视口中心）。',
    readOnly: true,
    params: {
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_SUMMARY_NODES,
        description: `最多返回的节点摘要数量（默认 30，最大 ${MAX_SUMMARY_NODES}）`
      }
    },
    async execute(args, ctx) {
      const rawLimit = readOptionalNumber(args.limit);
      const limit = Math.max(1, Math.min(MAX_SUMMARY_NODES, rawLimit ? Math.floor(rawLimit) : 30));
      const view = store.getView();
      const allNodes = Object.values(view.content.nodes);
      const allConnectors = Object.values(view.content.connectors);
      const typeCounts = new Map<string, number>();
      for (const n of allNodes) {
        typeCounts.set(n.nodeType, (typeCounts.get(n.nodeType) ?? 0) + 1);
      }

      const typeSummary = [...typeCounts.entries()].map(([t, c]) => `${t}:${c}`).join(', ') || '空画布';
      const sample = allNodes.slice(0, limit).map((n) => {
        const txt = extractNodeText(n);
        const parentHint = n.parentId ? ` in:${n.parentId}` : '';
        const constraintHint = describeNodeInstanceConstraints(engine, n, ctx.nodeDescriptors);
        return `${n.id}(${n.nodeType}${parentHint}) [${Math.round(n.x)},${Math.round(n.y)} ${Math.round(n.width)}x${Math.round(n.height)}]${constraintHint}${txt ? ` "${txt}"` : ''}`;
      });
      const staged = ctx.getStagedOperations();
      const stagedNote = staged.length > 0 ? `；本轮已暂存 ${staged.length} 项写计划` : '';
      const center = engine.session.viewportCenter;

      return {
        status: 'ok',
        summary: `共 ${allNodes.length} 个节点 [${typeSummary}]，${allConnectors.length} 条连线，视口中心 (${Math.round(center.x)}, ${Math.round(center.y)})${stagedNote}。\n节点列表:\n${sample.join('\n') || '（无）'}`,
        nodeRefs: allNodes.slice(0, limit).map((n) => n.id),
        totalCount: allNodes.length,
        truncated: allNodes.length > limit
      };
    }
  });

  const getSelectionContextTool: CanvasAITool = defineAITool({
    name: 'get_selection_context',
    description: '读取本轮发送时冻结的选区节点语义（含文本、类型、坐标尺寸、父子关系与布局/锁定约束）。',
    readOnly: true,
    params: {},
    async execute(_args, ctx) {
      const ids = ctx.frozenSelectionIds;
      if (ids.length === 0) {
        return { status: 'ok', summary: '当前没有选中任何画布节点。', totalCount: 0 };
      }
      const nodes = store.getView().content.nodes;
      const allNodes = Object.values(nodes);
      const shown = ids.slice(0, MAX_SELECTION_NODES);
      const lines: string[] = [];
      for (const id of shown) {
        const node = nodes[id];
        if (!node) continue;
        const text = extractNodeText(node);
        const childCount = allNodes.filter((n) => n.parentId === id).length;
        const constraintHint = describeNodeInstanceConstraints(engine, node, ctx.nodeDescriptors);
        lines.push(
          `id=${node.id} type=${node.nodeType} pos=(${Math.round(node.x)},${Math.round(node.y)}) size=${Math.round(node.width)}x${Math.round(node.height)} parent=${node.parentId ?? 'root'} children=${childCount}${constraintHint} text="${text}"`
        );
      }
      return {
        status: 'ok',
        summary: lines.join('\n') || '选中节点已不存在。',
        nodeRefs: shown,
        totalCount: ids.length,
        truncated: ids.length > MAX_SELECTION_NODES
      };
    }
  });

  const searchNodesTool: CanvasAITool = defineAITool({
    name: 'search_nodes',
    description: '按文本关键词、节点类型或父容器 ID 检索画布中的目标节点。',
    readOnly: true,
    params: {
      query: { type: 'string', description: '按节点文本不区分大小写模糊匹配（可选）' },
      node_type: { type: 'string', description: '按节点类型过滤，如 sticky / shape / frame / free-text / table' },
      parent_id: { type: 'string', description: '按所属容器 ID 过滤（传 "root" 表示只查顶层节点）' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_SEARCH_RESULTS,
        description: `最多返回条数（默认 20，最大 ${MAX_SEARCH_RESULTS}）`
      }
    },
    async execute(args, ctx) {
      const query = readOptionalString(args.query)?.toLowerCase();
      const nodeType = readOptionalString(args.node_type);
      const parentId = readOptionalString(args.parent_id);
      const rawLimit = readOptionalNumber(args.limit);
      const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, rawLimit ? Math.floor(rawLimit) : 20));

      const allNodes = Object.values(store.getView().content.nodes);
      const matched = allNodes.filter((n) => {
        if (nodeType && n.nodeType !== nodeType) return false;
        if (parentId === 'root' && n.parentId !== undefined) return false;
        if (parentId && parentId !== 'root' && n.parentId !== parentId) return false;
        if (query && !extractNodeText(n).toLowerCase().includes(query)) return false;
        return true;
      });

      const shown = matched.slice(0, limit);
      const lines = shown.map((n) => {
        const text = extractNodeText(n);
        const constraintHint = describeNodeInstanceConstraints(engine, n, ctx.nodeDescriptors);
        return `${n.id} (${n.nodeType}) pos=(${Math.round(n.x)},${Math.round(n.y)}) size=${Math.round(n.width)}x${Math.round(n.height)}${n.parentId ? ` parent=${n.parentId}` : ''}${constraintHint}${text ? ` "${text}"` : ''}`;
      });
      return {
        status: 'ok',
        summary:
          matched.length === 0
            ? '未检索到符合条件的画布节点。'
            : `共命中 ${matched.length} 个节点：\n${lines.join('\n')}`,
        nodeRefs: shown.map((n) => n.id),
        totalCount: matched.length,
        truncated: matched.length > limit
      };
    }
  });

  const getNodeDetailsTool: CanvasAITool = defineAITool({
    name: 'get_node_details',
    description:
      '按节点 ID 批量读取详细几何属性、样式、完整文本、子元素、关联连线 ID、特有节点状态及布局约束（单次最多 20 个）。',
    readOnly: true,
    params: {
      node_ids: {
        type: 'array',
        required: true,
        minItems: 1,
        maxItems: MAX_DETAIL_NODES,
        items: { type: 'string', minLength: 1 },
        description: '需要查看详情的真实节点 ID 列表'
      }
    },
    async execute(args, ctx) {
      const rawIds = (args.node_ids as unknown[]).map((v) => String(v ?? '').trim()).filter(Boolean);
      const ids = rawIds.slice(0, MAX_DETAIL_NODES);
      const view = store.getView();
      const nodes = view.content.nodes;
      const connectors = Object.values(view.content.connectors);
      const allNodes = Object.values(nodes);

      const details: string[] = [];
      const foundIds: string[] = [];
      for (const id of ids) {
        const n = nodes[id];
        if (!n) {
          details.push(`- ${id}: 不存在`);
          continue;
        }
        foundIds.push(id);
        const children = allNodes.filter((c) => c.parentId === id).map((c) => c.id);
        const relConns = connectors
          .filter((c) => c.from.nodeId === id || c.to.nodeId === id)
          .map((c) => `${c.id}(${c.from.nodeId ?? '?'}->${c.to.nodeId ?? '?'},${c.connectorType})`);
        const geom =
          typeof (n as { geometry?: unknown }).geometry === 'string'
            ? (n as { geometry?: string }).geometry
            : undefined;
        const styleParts = [
          n.style?.fill ? `fill=${typeof n.style.fill === 'string' ? n.style.fill : 'gradient'}` : '',
          n.style?.stroke ? `stroke=${n.style.stroke}` : '',
          n.style?.radius !== undefined ? `radius=${JSON.stringify(n.style.radius)}` : '',
          n.textStyle?.fontSize ? `font_size=${n.textStyle.fontSize}` : '',
          n.textStyle?.color ? `text_color=${n.textStyle.color}` : ''
        ].filter(Boolean);
        const constraintHint = describeNodeInstanceConstraints(engine, n, ctx.nodeDescriptors);

        details.push(
          `- ${n.id} [${n.nodeType}${geom ? `/${geom}` : ''}] pos=(${Math.round(n.x)},${Math.round(n.y)}) size=${Math.round(n.width)}x${Math.round(n.height)} rot=${Math.round(n.rotation)} locked=${n.locked} parent=${n.parentId ?? 'root'}` +
            constraintHint +
            (styleParts.length > 0 ? ` style={${styleParts.join(', ')}}` : '') +
            (children.length > 0 ? ` children=[${children.slice(0, 12).join(',')}]` : '') +
            (relConns.length > 0 ? ` connectors=[${relConns.slice(0, 8).join(',')}]` : '') +
            ` text="${extractNodeText(n)}"`
        );
      }

      return {
        status: foundIds.length > 0 ? 'ok' : 'not_found',
        summary: details.join('\n'),
        nodeRefs: foundIds,
        totalCount: rawIds.length,
        truncated: rawIds.length > MAX_DETAIL_NODES
      };
    }
  });

  return [getCanvasSummaryTool, getSelectionContextTool, searchNodesTool, getNodeDetailsTool];
}
