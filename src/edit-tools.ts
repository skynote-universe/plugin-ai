import { describeEdit, describeDeletion } from './approval';
import {
  type ConnectorStyle,
  type LayerMove,
  type NodeEntity,
  type NodeStyle,
  type NodeTextStyle,
  type SkyNoteEngine
} from '@skynote/core';
import { isValidPalette, resolveDesignStylePatch, type AIDesignPaletteName } from './design-presets';
import { type AIPlanPrecondition, type CanvasAITool } from './types';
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

export function createEditTools(engine: SkyNoteEngine): readonly CanvasAITool[] {
  const store = engine.documentStore;
  const updateNodesTool: CanvasAITool = {
    name: 'update_nodes',
    describeConfirmation: (args, ctx) => describeEdit(engine, args, ctx),
    description:
      '暂存批量修改已有节点的文本、位置、尺寸、旋转、形状、样式、语义配色 (palette/tone/textRole)、层级 (layer) 或锁定状态。',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        palette: {
          type: 'string',
          enum: ['clean', 'business', 'blueprint', 'warm', 'dark'],
          description: '可选默认主题色板'
        },
        updates: {
          type: 'array',
          description: '待更新节点列表（最多 100 项）',
          items: {
            type: 'object',
            properties: {
              nodeId: { type: 'string', description: '目标节点真实 ID 或本轮临时引用' },
              text: { type: 'string', description: '替换节点主文本内容' },
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              rotation: { type: 'number' },
              geometry: { type: 'string', enum: ['rectangle', 'ellipse', 'diamond', 'triangle', 'star'] },
              tone: {
                type: 'string',
                enum: ['primary', 'secondary', 'accent', 'success', 'warning', 'danger', 'neutral', 'surface']
              },
              textRole: { type: 'string', enum: ['hero', 'heading', 'subheading', 'body', 'caption'] },
              fill: { type: 'string' },
              stroke: { type: 'string' },
              strokeWidth: { type: 'number' },
              radius: { type: 'number' },
              opacity: { type: 'number' },
              textColor: { type: 'string' },
              fontSize: { type: 'number' },
              fontWeight: { type: 'string', enum: ['normal', 'bold'] },
              textAlign: { type: 'string', enum: ['left', 'center', 'right'] },
              layer: { type: 'string', enum: ['front', 'back', 'forward', 'backward'] },
              locked: { type: 'boolean' }
            },
            required: ['nodeId']
          }
        }
      },
      required: ['updates'],
      additionalProperties: false
    },
    validate(args) {
      if (!args || typeof args !== 'object') return { ok: false, reason: '参数必须为对象' };
      const updates = (args as { updates?: unknown }).updates;
      if (!Array.isArray(updates) || updates.length === 0) return { ok: false, reason: 'updates 必须为非空数组' };
      if (updates.length > 100) return { ok: false, reason: '单次最多更新 100 个节点' };
      return { ok: true };
    },
    async execute(args, ctx) {
      const palette: AIDesignPaletteName = isValidPalette(args.palette) ? args.palette : 'clean';
      const rawUpdates = args.updates as readonly Record<string, unknown>[];
      const existingNodes = store.getView().content.nodes;
      const preconditions: AIPlanPrecondition[] = [];

      for (const item of rawUpdates) {
        const nodeId = readOptionalString(item.nodeId);
        if (!nodeId) return { status: 'invalid_args', summary: '存在缺少 nodeId 的更新项' };
        if (!ctx.hasTempRef(nodeId)) {
          const found = existingNodes[nodeId];
          if (!found) return { status: 'not_found', summary: `未找到节点 ${nodeId}` };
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
            const resolvedId = resolver.resolve(String(raw.nodeId).trim());
            if (!resolvedId) continue;
            const node = store.getView().content.nodes[resolvedId];
            if (!node) continue;

            const patch: Partial<NodeEntity> = {};
            const x = readOptionalNumber(raw.x);
            const y = readOptionalNumber(raw.y);
            const width = readOptionalNumber(raw.width);
            const height = readOptionalNumber(raw.height);
            const rotation = readOptionalNumber(raw.rotation);
            if (x !== undefined) patch.x = x;
            if (y !== undefined) patch.y = y;
            if (width !== undefined && width >= 20) patch.width = width;
            if (height !== undefined && height >= 20) patch.height = height;
            if (rotation !== undefined) patch.rotation = rotation;
            if (typeof raw.locked === 'boolean') patch.locked = raw.locked;
            if (typeof raw.geometry === 'string' && VALID_GEOMETRIES.has(raw.geometry) && node.nodeType === 'shape') {
              (patch as { geometry?: string }).geometry = raw.geometry;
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
      return {
        status: 'ok',
        summary: `已暂存更新 ${rawUpdates.length} 个节点的属性与样式。`,
        nodeRefs: rawUpdates.map((u) => String(u.nodeId)),
        totalCount: rawUpdates.length
      };
    }
  };

  const updateConnectorsTool: CanvasAITool = {
    name: 'update_connectors',
    describeConfirmation: (args, ctx) => describeEdit(engine, args, ctx, true),
    description: '暂存批量修改已有连线的线型、颜色、粗细、虚线、起止箭头或中间标注文字。',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        updates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              connectorId: { type: 'string' },
              connectorType: { type: 'string', enum: ['straight', 'orthogonal', 'curved'] },
              label: { type: 'string' },
              stroke: { type: 'string' },
              strokeWidth: { type: 'number' },
              dashed: { type: 'boolean' },
              startArrow: { type: 'boolean' },
              endArrow: { type: 'boolean' }
            },
            required: ['connectorId']
          }
        }
      },
      required: ['updates'],
      additionalProperties: false
    },
    validate(args) {
      if (!args || typeof args !== 'object') return { ok: false, reason: '参数必须为对象' };
      const updates = (args as { updates?: unknown }).updates;
      if (!Array.isArray(updates) || updates.length === 0) return { ok: false, reason: 'updates 必须为非空数组' };
      return { ok: true };
    },
    async execute(args, ctx) {
      const rawUpdates = args.updates as readonly Record<string, unknown>[];
      const connectors = store.getView().content.connectors;
      for (const item of rawUpdates) {
        const cid = readOptionalString(item.connectorId);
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
            const cid = String(raw.connectorId).trim();
            const existing = store.getView().content.connectors[cid];
            if (!existing) continue;
            const style: ConnectorStyle = {};
            const stroke = readOptionalString(raw.stroke);
            if (stroke) style.stroke = stroke;
            const strokeWidth = readOptionalNumber(raw.strokeWidth);
            if (strokeWidth !== undefined) style.strokeWidth = Math.max(1, Math.min(12, strokeWidth));
            if (typeof raw.dashed === 'boolean') style.strokeDashArray = raw.dashed ? [6, 4] : undefined;
            if (typeof raw.startArrow === 'boolean') style.startArrow = raw.startArrow;
            if (typeof raw.endArrow === 'boolean') style.endArrow = raw.endArrow ? 'arrow' : false;

            const patch: Record<string, unknown> = Object.keys(style).length > 0 ? { style } : {};
            if (typeof raw.connectorType === 'string' && VALID_CONNECTOR_TYPES.has(raw.connectorType)) {
              patch.connectorType = raw.connectorType;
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
  };

  const deleteEntitiesTool: CanvasAITool = {
    name: 'delete_entities',
    description: '删除指定的画布节点或连线（仅按用户明确要求执行，遵循当前审批设置，支持撤销）。',
    readOnly: false,
    requiresConfirmation: true,
    describeConfirmation: (args) => describeDeletion(engine, args),
    inputSchema: {
      type: 'object',
      properties: {
        nodeIds: { type: 'array', items: { type: 'string' }, description: '待删除的节点 ID 列表' },
        connectorIds: { type: 'array', items: { type: 'string' }, description: '待删除的连线 ID 列表' }
      },
      additionalProperties: false
    },
    validate(args) {
      if (!args || typeof args !== 'object') return { ok: false, reason: '参数必须为对象' };
      const { nodeIds, connectorIds } = args as { nodeIds?: unknown; connectorIds?: unknown };
      const nCount = Array.isArray(nodeIds) ? nodeIds.length : 0;
      const cCount = Array.isArray(connectorIds) ? connectorIds.length : 0;
      if (nCount + cCount === 0) return { ok: false, reason: '至少提供一个待删除的 nodeIds 或 connectorIds' };
      return { ok: true };
    },
    async execute(args, ctx) {
      const nodeIds = Array.isArray(args.nodeIds)
        ? (args.nodeIds as unknown[]).map((v) => String(v ?? '').trim()).filter(Boolean)
        : [];
      const connectorIds = Array.isArray(args.connectorIds)
        ? (args.connectorIds as unknown[]).map((v) => String(v ?? '').trim()).filter(Boolean)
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
  };

  return [updateNodesTool, updateConnectorsTool, deleteEntitiesTool];
}
