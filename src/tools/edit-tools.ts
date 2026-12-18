import { describeEdit, describeDeletion } from './approval';
import {
  type ConnectorStyle,
  type LayerMove,
  type NodeEntity,
  type NodeStyle,
  type NodeTextStyle,
  type SkyNoteEngine
} from '@skynote/core';
import { defineAITool } from '../protocol/define-tool';
import { isValidPalette, resolveDesignStylePatch, type AIDesignPaletteName } from './design-presets';
import {
  AI_DESIGN_PALETTES,
  AI_SHAPE_GEOMETRIES,
  CONNECTOR_STYLE_PROPS,
  DESIGN_PROPS,
  GEOMETRY_PROPS,
  NODE_STYLE_PROPS,
  TEXT_STYLE_PROPS
} from '../protocol/property-groups';
import { type AIPlanPrecondition, type CanvasAITool } from '../types';
import {
  VALID_GEOMETRIES,
  VALID_CONNECTOR_TYPES,
  VALID_LAYER_MOVES,
  extractNodeText,
  buildUpdatedTextBlocks,
  buildConnectorLabelBlocks,
  readOptionalNumber,
  readOptionalString,
  extractDesignInput
} from './tool-utils';

/** 检测节点是否处于父级自动布局或派生布局子树中（x/y 由父布局计算） */
function findManagingLayoutAncestor(engine: SkyNoteEngine, nodeId: string): { id: string; type: string } | null {
  const nodes = engine.documentStore.getView().content.nodes;
  let cursor = nodes[nodeId]?.parentId;
  const visited = new Set<string>([nodeId]);
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = nodes[cursor];
    if (!parent) break;
    if (parent.layout?.type) return { id: parent.id, type: parent.layout.type };
    cursor = parent.parentId;
  }
  return null;
}

export function createEditTools(engine: SkyNoteEngine): readonly CanvasAITool[] {
  const store = engine.documentStore;

  const updateNodesTool: CanvasAITool = defineAITool({
    name: 'update_nodes',
    describeConfirmation: (args, ctx) => describeEdit(engine, args, ctx),
    description:
      '暂存批量修改已有节点的文本、链接地址、位置、尺寸、旋转、形状、样式、语义配色 (palette/tone/text_role)、层级 (layer) 或锁定状态。注意：处于自动布局容器或思维导图子树中的节点不可自由修改 x/y。',
    readOnly: false,
    params: {
      palette: {
        type: 'string',
        enum: AI_DESIGN_PALETTES,
        description: '可选默认主题色板'
      },
      updates: {
        type: 'array',
        required: true,
        minItems: 1,
        maxItems: 100,
        description: '待更新节点列表（1 到 100 项）',
        items: {
          type: 'object',
          properties: {
            node_id: { type: 'string', required: true, description: '目标节点真实 ID 或本轮临时引用' },
            text: { type: 'string', description: '替换节点主文本内容' },
            url: { type: 'string', description: '仅 node_type="web-link" 时有效：替换网页链接地址' },
            x: GEOMETRY_PROPS.x!,
            y: GEOMETRY_PROPS.y!,
            width: { type: 'number', minimum: 20, description: '可选：显式宽度（像素，最小 20）' },
            height: { type: 'number', minimum: 20, description: '可选：显式高度（像素，最小 20）' },
            rotation: { type: 'number', description: '旋转角度（度）' },
            geometry: { type: 'string', enum: AI_SHAPE_GEOMETRIES, description: '仅 shape 节点有效' },
            ...DESIGN_PROPS,
            ...NODE_STYLE_PROPS,
            ...TEXT_STYLE_PROPS,
            layer: { type: 'string', enum: ['front', 'back', 'forward', 'backward'], description: '图层层级调整' },
            locked: { type: 'boolean', description: '是否锁定节点' }
          }
        }
      }
    },
    async execute(args, ctx) {
      const palette: AIDesignPaletteName = isValidPalette(args.palette) ? args.palette : 'clean';
      const rawUpdates = args.updates as readonly Record<string, unknown>[];
      const existingNodes = store.getView().content.nodes;
      const preconditions: AIPlanPrecondition[] = [];
      const layoutWarnings: string[] = [];

      for (const item of rawUpdates) {
        const nodeId = readOptionalString(item.node_id);
        if (!nodeId) return { status: 'invalid_args', summary: '存在缺少 node_id 的更新项' };
        if (!ctx.hasTempRef(nodeId)) {
          const found = existingNodes[nodeId];
          if (!found) return { status: 'not_found', summary: `未找到节点 ${nodeId}` };
          if (item.x !== undefined || item.y !== undefined) {
            const manager = findManagingLayoutAncestor(engine, nodeId);
            if (manager) {
              layoutWarnings.push(
                `节点 ${nodeId} 处于布局 ${manager.id}(${manager.type}) 控制下，已跳过 x/y 修改（如需自由移动请先移出容器或使用对应布局专用工具）`
              );
            }
          }
          preconditions.push({
            nodeId,
            mustExist: true,
            ...(typeof item.text === 'string' ? { expectedText: extractNodeText(found) } : {})
          });
        }
      }

      const staged = ctx.stageOperation({
        toolName: 'update_nodes',
        label: `更新 ${rawUpdates.length} 个节点`,
        kind: 'modify',
        tempRefs: [],
        preconditions,
        apply(resolver) {
          const updatedIds: string[] = [];
          for (const raw of rawUpdates) {
            const resolvedId = resolver.resolve(String(raw.node_id).trim());
            if (!resolvedId) continue;
            const node = store.getView().content.nodes[resolvedId];
            if (!node) continue;

            const managed = findManagingLayoutAncestor(engine, resolvedId);
            const patch: Partial<NodeEntity> = {};
            const x = readOptionalNumber(raw.x);
            const y = readOptionalNumber(raw.y);
            const width = readOptionalNumber(raw.width);
            const height = readOptionalNumber(raw.height);
            const rotation = readOptionalNumber(raw.rotation);
            if (!managed) {
              if (x !== undefined) patch.x = x;
              if (y !== undefined) patch.y = y;
            }
            if (width !== undefined && width >= 20) patch.width = width;
            if (height !== undefined && height >= 20) patch.height = height;
            if (rotation !== undefined) patch.rotation = rotation;
            if (typeof raw.locked === 'boolean') patch.locked = raw.locked;
            if (typeof raw.geometry === 'string' && VALID_GEOMETRIES.has(raw.geometry) && node.nodeType === 'shape') {
              (patch as { geometry?: string }).geometry = raw.geometry;
            }
            if (typeof raw.url === 'string' && raw.url.trim() && node.nodeType === 'web-link') {
              const existingWebLink = (node as { webLink?: Record<string, unknown> }).webLink ?? {};
              (patch as { webLink?: Record<string, unknown> }).webLink = {
                ...existingWebLink,
                url: raw.url.trim()
              };
            }
            if (typeof raw.text === 'string') {
              patch.textBlocks = buildUpdatedTextBlocks(node, raw.text);
            }

            const design = resolveDesignStylePatch(extractDesignInput(raw, palette), palette);
            if (design.style) patch.style = design.style as NodeStyle;
            if (design.textStyle) patch.textStyle = design.textStyle as NodeTextStyle;

            if (Object.keys(patch).length > 0) {
              store.updateNode(resolvedId, patch, { label: 'AI 更新节点' });
            }
            if (typeof raw.layer === 'string' && VALID_LAYER_MOVES.has(raw.layer as LayerMove)) {
              store.moveLayers([resolvedId], raw.layer as LayerMove, { label: 'AI 调整节点层级' });
            }
            updatedIds.push(resolvedId);
          }
          return updatedIds;
        }
      });

      if (!staged.ok) return { status: 'limit_exceeded', summary: staged.reason };
      const warningText = layoutWarnings.length > 0 ? `\n注意：${layoutWarnings.join('；')}` : '';
      return {
        status: 'ok',
        summary: `已暂存更新 ${rawUpdates.length} 个节点的属性与样式。${warningText}`,
        nodeRefs: rawUpdates.map((u) => String(u.node_id)),
        totalCount: rawUpdates.length
      };
    }
  });

  const updateConnectorsTool: CanvasAITool = defineAITool({
    name: 'update_connectors',
    describeConfirmation: (args, ctx) => describeEdit(engine, args, ctx, true),
    description: '暂存批量修改已有连线的线型、颜色、粗细、虚线、起止箭头或中间标注文字。',
    readOnly: false,
    params: {
      updates: {
        type: 'array',
        required: true,
        minItems: 1,
        maxItems: 100,
        description: '待更新连线列表（1 到 100 条）',
        items: {
          type: 'object',
          properties: {
            connector_id: { type: 'string', required: true, description: '目标连线 ID' },
            label: { type: 'string', description: '连线中间标注文字' },
            ...CONNECTOR_STYLE_PROPS
          }
        }
      }
    },
    async execute(args, ctx) {
      const rawUpdates = args.updates as readonly Record<string, unknown>[];
      const connectors = store.getView().content.connectors;
      for (const item of rawUpdates) {
        const cid = readOptionalString(item.connector_id);
        if (!cid || !connectors[cid]) {
          return { status: 'not_found', summary: `未找到连线 ${cid ?? ''}` };
        }
      }

      const staged = ctx.stageOperation({
        toolName: 'update_connectors',
        label: `更新 ${rawUpdates.length} 条连线`,
        kind: 'modify',
        tempRefs: [],
        preconditions: [],
        apply() {
          for (const raw of rawUpdates) {
            const cid = String(raw.connector_id).trim();
            const existing = store.getView().content.connectors[cid];
            if (!existing) continue;
            const style: ConnectorStyle = {};
            const stroke = readOptionalString(raw.stroke);
            if (stroke) style.stroke = stroke;
            const strokeWidth = readOptionalNumber(raw.stroke_width);
            if (strokeWidth !== undefined) style.strokeWidth = Math.max(1, Math.min(12, strokeWidth));
            if (typeof raw.dashed === 'boolean') style.strokeDashArray = raw.dashed ? [6, 4] : undefined;
            if (typeof raw.start_arrow === 'boolean') style.startArrow = raw.start_arrow;
            if (typeof raw.end_arrow === 'boolean') style.endArrow = raw.end_arrow ? 'arrow' : false;

            const patch: Record<string, unknown> = Object.keys(style).length > 0 ? { style } : {};
            if (typeof raw.connector_type === 'string' && VALID_CONNECTOR_TYPES.has(raw.connector_type)) {
              patch.connectorType = raw.connector_type;
            }
            if (typeof raw.label === 'string') {
              patch.textBlocks = raw.label.trim() ? buildConnectorLabelBlocks(raw.label.trim()) : [];
            }
            store.updateConnector(cid, patch);
          }
          return [];
        }
      });

      if (!staged.ok) return { status: 'limit_exceeded', summary: staged.reason };
      return {
        status: 'ok',
        summary: `已暂存更新 ${rawUpdates.length} 条连线样式与标注。`,
        totalCount: rawUpdates.length
      };
    }
  });

  const deleteEntitiesTool: CanvasAITool = defineAITool({
    name: 'delete_entities',
    description: '删除指定的画布节点或连线（仅按用户明确要求执行，遵循当前审批设置，支持撤销）。',
    readOnly: false,
    requiresConfirmation: true,
    describeConfirmation: (args) => describeDeletion(engine, args),
    params: {
      node_ids: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        description: '待删除的节点 ID 列表'
      },
      connector_ids: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        description: '待删除的连线 ID 列表'
      }
    },
    anyOfRequired: [['node_ids'], ['connector_ids']],
    validate(args) {
      const nCount = Array.isArray(args.node_ids) ? args.node_ids.length : 0;
      const cCount = Array.isArray(args.connector_ids) ? args.connector_ids.length : 0;
      if (nCount + cCount === 0) return { ok: false, reason: '至少提供一个待删除的 node_ids 或 connector_ids' };
      return { ok: true };
    },
    async execute(args, ctx) {
      const nodeIds = Array.isArray(args.node_ids)
        ? (args.node_ids as unknown[]).map((v) => String(v ?? '').trim()).filter(Boolean)
        : [];
      const connectorIds = Array.isArray(args.connector_ids)
        ? (args.connector_ids as unknown[]).map((v) => String(v ?? '').trim()).filter(Boolean)
        : [];

      const preconditions: AIPlanPrecondition[] = nodeIds
        .filter((id) => !ctx.hasTempRef(id))
        .map((id) => ({ nodeId: id, mustExist: true }));

      const staged = ctx.stageOperation({
        toolName: 'delete_entities',
        label: `删除 ${nodeIds.length} 个节点与 ${connectorIds.length} 条连线`,
        kind: 'delete',
        tempRefs: [],
        preconditions,
        apply(resolver) {
          const resolvedNodes = nodeIds.map((id) => resolver.resolve(id)).filter((id): id is string => Boolean(id));
          store.removeEntities({ nodeIds: resolvedNodes, connectorIds }, { label: 'AI 删除画布元素' });
          return [];
        }
      });

      if (!staged.ok) return { status: 'limit_exceeded', summary: staged.reason };
      return {
        status: 'ok',
        summary: `已暂存删除 ${nodeIds.length} 个节点与 ${connectorIds.length} 条连线。`,
        totalCount: nodeIds.length + connectorIds.length
      };
    }
  });

  return [updateNodesTool, updateConnectorsTool, deleteEntitiesTool];
}
