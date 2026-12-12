import { type ConnectorStyle, type NodeEntity, type SkyNoteEngine } from '@skynote/core';
import { isValidPalette, resolveDesignStylePatch, type AIDesignPaletteName } from './design-presets';
import { extractCompletedArrayObjects, extractCompletedTopLevelValue } from './partial-json-stream';
import { findNonOverlappingCenter } from './placement';
import { type AIToolStreamContext, type AITempRefResolver, type CanvasAITool } from './types';
import {
  VALID_GEOMETRIES,
  VALID_CONNECTOR_TYPES,
  buildConnectorLabelBlocks,
  canNodeTypeAcceptChildren,
  canNodeAcceptChildren,
  defaultSizeForNodeType,
  readOptionalNumber,
  readOptionalString,
  extractDesignInput
} from './tool-utils';

export function createNodesTool(engine: SkyNoteEngine, sequence = false): CanvasAITool {
  const store = engine.documentStore;
  interface StreamCreateState {
    settings?: ReturnType<typeof drawingSettings>;
    emittedCount: number;
    origin: { x: number; y: number } | null;
    aliasToReal: Map<string, string>;
    emittedIdsByIndex: Map<number, string>;
    childCursor: Map<string, number>;
    autoCursorX: number;
    autoCursorY: number;
    autoIndex: number;
  }
  const streamCreateStates = new Map<string, StreamCreateState>();

  const newState = (): StreamCreateState => ({
    emittedCount: 0,
    origin: null,
    aliasToReal: new Map(),
    emittedIdsByIndex: new Map(),
    childCursor: new Map(),
    autoCursorX: 0,
    autoCursorY: 0,
    autoIndex: 0
  });
  const supported = ['sticky', 'shape', 'free-text', 'frame', 'web-link'].filter((type) => engine.nodeTypes.has(type));
  function assertNode(raw: Record<string, unknown>) {
    const type = raw.nodeType ?? 'sticky';
    if (typeof type !== 'string' || !supported.includes(type) || !engine.nodeTypes.has(type))
      throw new Error('不支持或未注册的节点类型');
    if (typeof raw.text !== 'string') throw new Error('缺少节点文字');
    if (
      type === 'shape' &&
      raw.geometry !== undefined &&
      (typeof raw.geometry !== 'string' || !VALID_GEOMETRIES.has(raw.geometry))
    )
      throw new Error('无效形状');
    for (const key of ['x', 'y', 'width', 'height']) {
      const value = raw[key];
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isFinite(value) || ((key === 'width' || key === 'height') && value <= 0))
      )
        throw new Error('节点尺寸或坐标无效');
    }
  }
  function connect(
    conn: Record<string, unknown>,
    aliasToReal: Map<string, string>,
    layoutMode: string,
    resolver?: AITempRefResolver
  ) {
    const rawFrom = readOptionalString(conn.from);
    const rawTo = readOptionalString(conn.to);
    if (!rawFrom || !rawTo) throw new Error('缺少连线端点');
    const fromId = aliasToReal.get(rawFrom) ?? resolver?.resolve(rawFrom);
    const toId = aliasToReal.get(rawTo) ?? resolver?.resolve(rawTo);
    if (!fromId || !toId || !store.getView().content.nodes[fromId] || !store.getView().content.nodes[toId])
      throw new Error('连线端点已失效');

    const connectorType =
      typeof conn.connectorType === 'string' && VALID_CONNECTOR_TYPES.has(conn.connectorType)
        ? conn.connectorType
        : layoutMode.startsWith('flow-')
          ? 'orthogonal'
          : 'curved';

    const style: ConnectorStyle = {};
    const stroke = readOptionalString(conn.stroke);
    if (stroke) style.stroke = stroke;
    const strokeWidth = readOptionalNumber(conn.strokeWidth);
    if (strokeWidth !== undefined) style.strokeWidth = Math.max(1, Math.min(12, strokeWidth));
    if (conn.dashed === true) style.strokeDashArray = [6, 4];
    if (conn.startArrow !== undefined) style.startArrow = Boolean(conn.startArrow);
    style.endArrow = conn.endArrow === undefined ? 'arrow' : Boolean(conn.endArrow);

    const connId = store.createConnector({
      from: { nodeId: fromId },
      to: { nodeId: toId },
      connectorType,
      style
    });
    if (!connId) throw new Error('创建连线失败');
    const labelText = readOptionalString(conn.label);
    if (labelText) {
      store.updateConnector(connId, { textBlocks: buildConnectorLabelBlocks(labelText) });
    }
    return [];
  }
  function drawingSettings(input: string | Record<string, unknown>) {
    const get = (key: string) => (typeof input === 'string' ? extractCompletedTopLevelValue(input, key) : input[key]);
    const rawPalette = get('palette');
    const palette: AIDesignPaletteName = isValidPalette(rawPalette) ? rawPalette : 'clean';
    const layoutMode = readOptionalString(get('layout')) ?? (sequence ? 'flow-vertical' : 'grid');
    const anchorNodeId = readOptionalString(get('anchorNodeId'));
    const coordinateMode = get('coordinateMode') === 'world' ? 'world' : 'auto';
    const gap = Math.max(12, Math.min(200, readOptionalNumber(get('gap')) ?? 48));

    return { palette, layoutMode, anchorNodeId, coordinateMode, gap };
  }
  function drawItems(
    state: StreamCreateState,
    partialArgsJson: string | Record<string, unknown>,
    completed: readonly Record<string, unknown>[],
    commit: AIToolStreamContext['commitImmediate'],
    limit = completed.length
  ) {
    if (limit <= state.emittedCount) return;

    // 首步确定布局，后续步骤复用同一坐标系，避免每次重扫累计 JSON。
    const { palette, layoutMode, anchorNodeId, coordinateMode, gap } = (state.settings ??=
      drawingSettings(partialArgsJson));

    if (!state.origin) {
      const anchorNode = anchorNodeId ? store.getView().content.nodes[anchorNodeId] : undefined;
      if (anchorNode) {
        state.origin = {
          x: Math.round(anchorNode.x + anchorNode.width / 2),
          y: Math.round(anchorNode.y + anchorNode.height / 2)
        };
      } else if (coordinateMode === 'world') {
        state.origin = { x: 0, y: 0 };
      } else {
        state.origin = findNonOverlappingCenter(engine, {
          width: 520,
          height: 320,
          preferredCenter: engine.session.viewportCenter
        });
      }
      state.autoCursorX = state.origin.x - 260;
      state.autoCursorY = state.origin.y - 160;
    }

    const origin = state.origin;
    for (let idx = state.emittedCount; idx < limit && idx < 100; idx++) {
      state.emittedCount = idx + 1;
      const raw = completed[idx]!;
      if (sequence) {
        if (raw.action === 'create_connector') {
          commit(() => connect(raw, state.aliasToReal, layoutMode));
          continue;
        }
        const ref = readOptionalString(raw.ref);
        if (
          raw.action !== 'create_node' ||
          !ref ||
          !raw.nodeType ||
          state.aliasToReal.has(ref) ||
          raw.parentRef !== undefined
        )
          throw new Error('节点类型、动作或引用无效');
      }
      assertNode(raw);
      const nodeType = readOptionalString(raw.nodeType) ?? 'sticky';
      const geometry =
        nodeType === 'shape' && typeof raw.geometry === 'string' && VALID_GEOMETRIES.has(raw.geometry)
          ? raw.geometry
          : undefined;
      const defSize = defaultSizeForNodeType(nodeType, geometry);
      const width = readOptionalNumber(raw.width) ?? defSize.width;
      const height = readOptionalNumber(raw.height) ?? defSize.height;
      const text = typeof raw.text === 'string' ? raw.text : '';
      const url = readOptionalString(raw.url);
      const alias = readOptionalString(raw.ref);
      const parentRef = readOptionalString(raw.parentRef);
      const rawX = readOptionalNumber(raw.x);
      const rawY = readOptionalNumber(raw.y);
      const design = resolveDesignStylePatch(extractDesignInput(raw, palette), palette);

      let parentId: string | undefined;
      if (parentRef) {
        const resolvedParent = state.aliasToReal.get(parentRef) ?? parentRef;
        const existingParent = store.getView().content.nodes[resolvedParent];
        if (!existingParent || !canNodeAcceptChildren(engine, resolvedParent)) {
          // 父容器尚未创建或不合法，跳过流式预渲染，交由 execute() 统一校验/创建
          continue;
        }
        parentId = resolvedParent;
      }

      let posX: number;
      let posY: number;
      if (rawX !== undefined || rawY !== undefined) {
        posX = Math.round(parentId ? (rawX ?? 24) : origin.x + (rawX ?? 0));
        posY = Math.round(parentId ? (rawY ?? 24) : origin.y + (rawY ?? 0));
      } else if (parentId) {
        const cIdx = state.childCursor.get(parentId) ?? 0;
        state.childCursor.set(parentId, cIdx + 1);
        const col = cIdx % 2;
        const row = Math.floor(cIdx / 2);
        posX = Math.round(28 + col * (width + 24));
        posY = Math.round(28 + row * (height + 24));
      } else if (layoutMode === 'row' || layoutMode === 'flow-horizontal') {
        posX = Math.round(state.autoCursorX);
        posY = Math.round(origin.y - height / 2);
        state.autoCursorX += width + gap;
      } else if (layoutMode === 'column' || layoutMode === 'flow-vertical') {
        posX = Math.round(origin.x - width / 2);
        posY = Math.round(state.autoCursorY);
        state.autoCursorY += height + gap;
      } else {
        const col = state.autoIndex % 3;
        const row = Math.floor(state.autoIndex / 3);
        state.autoIndex += 1;
        posX = Math.round(origin.x - 260 + col * (width + gap));
        posY = Math.round(origin.y - 160 + row * (height + gap));
      }

      const options: Record<string, unknown> = {};
      if (nodeType === 'shape') {
        options.geometry = geometry ?? 'rectangle';
        options.label = text;
      } else if (nodeType === 'frame') {
        options.title = text || '画框';
      } else if (nodeType === 'web-link') {
        options.url = url ?? 'https://example.com';
        options.title = text;
      } else {
        options.text = text;
      }

      const createdIds = commit(() => {
        const id = store.createNode({
          nodeType,
          x: posX,
          y: posY,
          parentId,
          autoWrap: false,
          options
        });
        if (!id) throw new Error('创建节点失败');
        const patch: Partial<NodeEntity> = {};
        const created = store.getView().content.nodes[id];
        if (created) {
          if (width !== created.width) patch.width = width;
          if (height !== created.height) patch.height = height;
          if (design.style) patch.style = design.style;
          if (design.textStyle) patch.textStyle = design.textStyle;
          if (Object.keys(patch).length > 0) {
            store.updateNode(id, patch, { label: '应用 AI 节点样式' });
          }
        }
        return [id];
      });

      const realId = createdIds[0];
      if (realId) {
        state.emittedIdsByIndex.set(idx, realId);
        if (alias) state.aliasToReal.set(alias, realId);
      }
    }
  }
  const streamHooks: Pick<CanvasAITool, 'streamArrayKey' | 'streamOptionKeys' | 'onStreamArgs' | 'clearStream'> = {
    streamArrayKey: sequence ? 'steps' : 'nodes',
    streamOptionKeys: ['layout', 'palette', 'anchorNodeId', 'coordinateMode', 'gap'],
    clearStream(id) {
      streamCreateStates.delete(id);
    },
    onStreamArgs(json, ctx) {
      const state = streamCreateStates.get(ctx.toolCallId) ?? newState();
      streamCreateStates.set(ctx.toolCallId, state);
      drawItems(
        state,
        json,
        ctx.completedView ?? ctx.completed ?? extractCompletedArrayObjects(json, sequence ? 'steps' : 'nodes'),
        ctx.commitImmediate
      );
    }
  };
  if (sequence)
    return {
      ...streamHooks,
      name: 'draw_sequence',
      readOnly: false,
      description:
        '按顺序绘制流程图，每步创建一个原生节点或一条连线。节点须提供唯一 ref、nodeType、text。连线 from/to 仅引用前面已创建的 ref。默认垂直排列。',
      inputSchema: {
        type: 'object',
        required: ['steps'],
        properties: {
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            items: {
              type: 'object',
              required: ['action'],
              properties: {
                action: { type: 'string', enum: ['create_node', 'create_connector'] },
                ref: { type: 'string' },
                nodeType: { type: 'string', enum: supported },
                geometry: { type: 'string', enum: [...VALID_GEOMETRIES] },
                text: { type: 'string' },
                x: { type: 'number' },
                y: { type: 'number' },
                from: { type: 'string' },
                to: { type: 'string' },
                label: { type: 'string' },
                url: { type: 'string' }
              }
            }
          }
        }
      },
      validate(args) {
        const steps = (args as { steps?: unknown } | null)?.steps;
        return Array.isArray(steps) && steps.length > 0 && steps.length <= 100
          ? { ok: true }
          : { ok: false, reason: '需要 1 到 100 个绘制步骤' };
      },
      async execute(args, ctx) {
        const steps = args.steps as Record<string, unknown>[];
        const state = streamCreateStates.get(ctx.toolCallId ?? '') ?? newState();
        if (ctx.toolCallId) streamCreateStates.delete(ctx.toolCallId);
        const start = state.emittedCount;

        const refs = steps
          .slice(start)
          .map((step) => (step.action === 'create_node' ? ctx.allocateTempRef('node') : undefined));
        const progressiveSteps = steps.slice(start).map((_, i) => (resolver: AITempRefResolver) => {
          let ids: readonly string[] = [];
          drawItems(
            state,
            args,
            steps,
            (fn) => {
              ids = fn();
              return ids;
            },
            start + i + 1
          );
          const ref = refs[i];
          if (ref && ids[0]) resolver.register(ref, ids[0]);
          return ids;
        });
        if (progressiveSteps.length) {
          const staged = ctx.stageOperation({
            toolName: 'draw_sequence',
            label: '绘制流程图',
            kind: 'append',
            tempRefs: refs.filter((ref): ref is string => Boolean(ref)),
            preconditions: [],
            progressiveSteps,
            apply: (resolver) => progressiveSteps.flatMap((step) => step(resolver))
          });
          if (!staged.ok) return { status: 'limit_exceeded', summary: staged.reason };
        }
        return { status: 'ok', summary: '流程图共 ' + steps.length + ' 步' };
      }
    };

  const createNodesAndConnectorsTool: CanvasAITool = {
    name: 'create_nodes_and_connectors',
    description:
      '暂存批量创建画布节点（支持 sticky/shape/free-text/frame/web-link）与连线。支持语义色板 (palette/tone/textRole)、自定义样式、嵌套进画框 (parentRef) 与自动排版 (grid/row/column/flow-horizontal/flow-vertical)。',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        palette: {
          type: 'string',
          enum: ['clean', 'business', 'blueprint', 'warm', 'dark'],
          description: '本批创意设计的默认主题色板，默认 clean'
        },
        layout: {
          type: 'string',
          enum: ['grid', 'row', 'column', 'flow-horizontal', 'flow-vertical'],
          description: '未显式指定 x/y 时的自动排布方式，默认 grid'
        },
        anchorNodeId: {
          type: 'string',
          description: '可选：分阶段作画叠放部件时，以某个已有节点的中心点作为相对坐标 (0,0) 原点（不触发自动避让推开）'
        },
        coordinateMode: {
          type: 'string',
          enum: ['auto', 'world'],
          description: '坐标模式：auto(默认，相对安全空位或锚点偏移)；world(显式 x/y 直接作为画布绝对世界坐标)'
        },
        gap: { type: 'number', description: '自动排布间距（像素，默认 48）' },
        nodes: {
          type: 'array',
          description: '待创建节点列表（最多 100 个）',
          items: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: '本批内自定义临时引用名，供 connectors 或子节点 parentRef 关联' },
              nodeType: {
                type: 'string',
                enum: supported,
                description: '节点类型，默认 sticky'
              },
              geometry: {
                type: 'string',
                enum: ['rectangle', 'ellipse', 'diamond', 'triangle', 'star'],
                description: '仅 nodeType="shape" 时有效，默认 rectangle'
              },
              text: {
                type: 'string',
                description: '节点文本内容（frame 为标题，shape 为标签，sticky/free-text 为正文）'
              },
              url: { type: 'string', description: '仅 nodeType="web-link" 时的网页链接地址' },
              parentRef: { type: 'string', description: '可选：所属 frame 的 ref 或已有真实 frame ID' },
              x: { type: 'number', description: '可选：相对画布或父容器的显式 X 偏移（缺省自动排布）' },
              y: { type: 'number', description: '可选：相对画布或父容器的显式 Y 偏移（缺省自动排布）' },
              width: { type: 'number', description: '可选：显式宽度' },
              height: { type: 'number', description: '可选：显式高度' },
              tone: {
                type: 'string',
                enum: ['primary', 'secondary', 'accent', 'success', 'warning', 'danger', 'neutral', 'surface'],
                description: '语义色板角色，自动赋予协调的填充/描边/文字色'
              },
              textRole: {
                type: 'string',
                enum: ['hero', 'heading', 'subheading', 'body', 'caption'],
                description: '排版字号与字重角色'
              },
              fill: { type: 'string' },
              stroke: { type: 'string' },
              strokeWidth: { type: 'number' },
              radius: { type: 'number' },
              opacity: { type: 'number' },
              textColor: { type: 'string' },
              fontSize: { type: 'number' },
              fontWeight: { type: 'string', enum: ['normal', 'bold'] },
              textAlign: { type: 'string', enum: ['left', 'center', 'right'] }
            },
            required: ['text']
          }
        },
        connectors: {
          type: 'array',
          description: '可选连线列表（from/to 可引用本批节点的 ref 或已有真实节点 ID）',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              label: { type: 'string', description: '连线中间显示的文字标注' },
              connectorType: { type: 'string', enum: ['straight', 'orthogonal', 'curved'] },
              stroke: { type: 'string' },
              strokeWidth: { type: 'number' },
              dashed: { type: 'boolean' },
              startArrow: { type: 'boolean' },
              endArrow: { type: 'boolean' }
            },
            required: ['from', 'to']
          }
        }
      },
      required: ['nodes'],
      additionalProperties: false
    },
    validate(args) {
      if (!args || typeof args !== 'object') return { ok: false, reason: '参数必须为对象' };
      const nodes = (args as { nodes?: unknown }).nodes;
      if (!Array.isArray(nodes) || nodes.length === 0) return { ok: false, reason: 'nodes 必须为非空数组' };
      if (nodes.length > 100) return { ok: false, reason: '单次最多创建 100 个节点' };
      return { ok: true };
    },
    ...streamHooks,
    async execute(args, ctx) {
      const streamState = ctx.toolCallId ? streamCreateStates.get(ctx.toolCallId) : undefined;
      if (ctx.toolCallId) streamCreateStates.delete(ctx.toolCallId);

      const palette: AIDesignPaletteName = isValidPalette(args.palette) ? args.palette : 'clean';
      const layoutMode = readOptionalString(args.layout) ?? 'grid';
      const anchorNodeId = readOptionalString(args.anchorNodeId);
      const coordinateMode = args.coordinateMode === 'world' ? 'world' : 'auto';
      const gap = Math.max(12, Math.min(200, readOptionalNumber(args.gap) ?? 48));
      const rawNodes = args.nodes as readonly Record<string, unknown>[];
      const rawConnectors = Array.isArray(args.connectors)
        ? (args.connectors as readonly Record<string, unknown>[])
        : [];

      const items = rawNodes.map((raw) => {
        assertNode(raw);
        const tempRef = ctx.allocateTempRef('node');
        const nodeType = readOptionalString(raw.nodeType) ?? 'sticky';
        const geometry =
          nodeType === 'shape' && typeof raw.geometry === 'string' && VALID_GEOMETRIES.has(raw.geometry)
            ? raw.geometry
            : undefined;
        const defSize = defaultSizeForNodeType(nodeType, geometry);
        const design = resolveDesignStylePatch(extractDesignInput(raw, palette), palette);
        return {
          tempRef,
          alias: readOptionalString(raw.ref) ?? tempRef,
          nodeType,
          geometry,
          text: typeof raw.text === 'string' ? raw.text : '',
          url: readOptionalString(raw.url),
          parentRef: readOptionalString(raw.parentRef),
          x: readOptionalNumber(raw.x),
          y: readOptionalNumber(raw.y),
          width: readOptionalNumber(raw.width) ?? defSize.width,
          height: readOptionalNumber(raw.height) ?? defSize.height,
          style: design.style,
          textStyle: design.textStyle
        };
      });

      // 严格校验 parentRef：仅允许嵌套进声明了 acceptsChildren 的容器节点（如 frame），禁止给非容器节点加子节点
      const aliasToItem = new Map(items.map((it) => [it.alias, it]));
      for (const item of items) {
        if (!item.parentRef) continue;
        const batchParent = aliasToItem.get(item.parentRef);
        if (batchParent) {
          if (batchParent.alias === item.alias) {
            return { status: 'invalid_args', summary: `节点 "${item.alias}" 不能将自身设为 parentRef` };
          }
          if (!canNodeTypeAcceptChildren(engine, batchParent.nodeType)) {
            return {
              status: 'invalid_args',
              summary: `节点 "${batchParent.alias}" (${batchParent.nodeType}) 不是容器节点，不支持嵌套子节点；请改用 nodeType="frame" 作为父容器，或省略 parentRef 并列摆放。`
            };
          }
        } else if (!ctx.hasTempRef(item.parentRef)) {
          const existingParent = store.getView().content.nodes[item.parentRef];
          if (!existingParent) {
            return { status: 'not_found', summary: `未找到指定的父容器节点 ${item.parentRef}` };
          }
          if (!canNodeAcceptChildren(engine, item.parentRef)) {
            return {
              status: 'invalid_args',
              summary: `已有节点 ${item.parentRef} (${existingParent.nodeType}) 不是容器节点，不支持添加子节点；仅 frame 等容器节点可作为 parentRef。`
            };
          }
        }
      }

      // 共享本次批量创建的闭包状态，供一次性 apply 与渐进微步 progressiveSteps 共用
      let computedOrigin: { x: number; y: number } | null = streamState?.origin ?? null;
      let rootPositions: Map<string, { x: number; y: number }> | null = null;
      const aliasToReal = new Map<string, string>(streamState?.aliasToReal);
      const childCursor = new Map<string, number>(streamState?.childCursor);

      // 补齐流式已绘制节点的 alias -> realId 映射（供后续连线或剩余子节点引用）
      const alreadyEmittedIds: string[] = [];
      if (streamState) {
        items.forEach((item, idx) => {
          const realId = streamState.emittedIdsByIndex.get(idx);
          if (realId) {
            aliasToReal.set(item.alias, realId);
            alreadyEmittedIds.push(realId);
          }
        });
      }

      const remainingItems = streamState ? items.filter((_, idx) => !streamState.emittedIdsByIndex.has(idx)) : items;

      if (remainingItems.length === 0 && rawConnectors.length === 0) {
        return {
          status: 'ok',
          summary: `已流式绘制 ${items.length} 个节点（色板 ${palette}，排布 ${layoutMode}）。`,
          nodeRefs: alreadyEmittedIds,
          totalCount: items.length
        };
      }

      const ensureLayoutComputed = (resolver: AITempRefResolver): void => {
        if (computedOrigin && rootPositions) return;
        const autoRootItems = items.filter((i) => !i.parentRef && i.x === undefined && i.y === undefined);
        let blockW = 240;
        let blockH = 180;
        if (autoRootItems.length > 0) {
          if (layoutMode === 'row' || layoutMode === 'flow-horizontal') {
            blockW = autoRootItems.reduce((sum, i) => sum + i.width, 0) + gap * Math.max(0, autoRootItems.length - 1);
            blockH = Math.max(...autoRootItems.map((i) => i.height));
          } else if (layoutMode === 'column' || layoutMode === 'flow-vertical') {
            blockW = Math.max(...autoRootItems.map((i) => i.width));
            blockH = autoRootItems.reduce((sum, i) => sum + i.height, 0) + gap * Math.max(0, autoRootItems.length - 1);
          } else {
            const cols = Math.max(1, Math.ceil(Math.sqrt(autoRootItems.length)));
            const cellW = Math.max(...autoRootItems.map((i) => i.width)) + gap;
            const cellH = Math.max(...autoRootItems.map((i) => i.height)) + gap;
            const rows = Math.ceil(autoRootItems.length / cols);
            blockW = cols * cellW - gap;
            blockH = rows * cellH - gap;
          }
        }
        if (!computedOrigin) {
          const anchor = anchorNodeId ? resolver.resolve(anchorNodeId) : undefined;
          const anchorNode = anchor ? store.getView().content.nodes[anchor] : undefined;
          if (anchorNodeId && !anchorNode) throw new Error('锚点缺失，已取消本次绘制');
          if (anchorNode) {
            computedOrigin = {
              x: Math.round(anchorNode.x + anchorNode.width / 2),
              y: Math.round(anchorNode.y + anchorNode.height / 2)
            };
          } else if (coordinateMode === 'world') {
            computedOrigin = { x: 0, y: 0 };
          } else {
            computedOrigin = findNonOverlappingCenter(engine, {
              width: blockW,
              height: blockH,
              preferredCenter: engine.session.viewportCenter
            });
          }
        }
        rootPositions = new Map();

        if (autoRootItems.length > 0) {
          if (layoutMode === 'row' || layoutMode === 'flow-horizontal') {
            let cursorX = computedOrigin.x - blockW / 2;
            for (const item of autoRootItems) {
              rootPositions.set(item.tempRef, {
                x: Math.round(cursorX),
                y: Math.round(computedOrigin.y - item.height / 2)
              });
              cursorX += item.width + gap;
            }
          } else if (layoutMode === 'column' || layoutMode === 'flow-vertical') {
            let cursorY = computedOrigin.y - blockH / 2;
            for (const item of autoRootItems) {
              rootPositions.set(item.tempRef, {
                x: Math.round(computedOrigin.x - item.width / 2),
                y: Math.round(cursorY)
              });
              cursorY += item.height + gap;
            }
          } else {
            const cols = Math.max(1, Math.ceil(Math.sqrt(autoRootItems.length)));
            const cellW = Math.max(...autoRootItems.map((i) => i.width)) + gap;
            const cellH = Math.max(...autoRootItems.map((i) => i.height)) + gap;
            const startX = computedOrigin.x - blockW / 2;
            const startY = computedOrigin.y - blockH / 2;
            autoRootItems.forEach((item, index) => {
              const col = index % cols;
              const row = Math.floor(index / cols);
              rootPositions!.set(item.tempRef, {
                x: Math.round(startX + col * cellW),
                y: Math.round(startY + row * cellH)
              });
            });
          }
        }
      };

      const createSingleItem = (item: (typeof items)[number], resolver: AITempRefResolver): readonly string[] => {
        ensureLayoutComputed(resolver);
        const origin = computedOrigin!;
        const rawParentId = item.parentRef
          ? (aliasToReal.get(item.parentRef) ?? resolver.resolve(item.parentRef))
          : undefined;
        // 落盘前再次守卫：确保只有合法容器才作为 parentId
        const parentId = rawParentId && canNodeAcceptChildren(engine, rawParentId) ? rawParentId : undefined;

        if (item.parentRef && !parentId) throw new Error('父容器已失效');
        let posX: number;
        let posY: number;
        if (item.x !== undefined || item.y !== undefined) {
          posX = Math.round(parentId ? (item.x ?? 24) : origin.x + (item.x ?? 0));
          posY = Math.round(parentId ? (item.y ?? 24) : origin.y + (item.y ?? 0));
        } else if (parentId) {
          const idx = childCursor.get(parentId) ?? 0;
          childCursor.set(parentId, idx + 1);
          const col = idx % 2;
          const row = Math.floor(idx / 2);
          posX = Math.round(28 + col * (item.width + 24));
          posY = Math.round(28 + row * (item.height + 24));
        } else {
          const autoPos = rootPositions!.get(item.tempRef) ?? { x: Math.round(origin.x), y: Math.round(origin.y) };
          posX = autoPos.x;
          posY = autoPos.y;
        }

        const options: Record<string, unknown> = {};
        if (item.nodeType === 'shape') {
          options.geometry = item.geometry ?? 'rectangle';
          options.label = item.text;
        } else if (item.nodeType === 'frame') {
          options.title = item.text || '画框';
        } else if (item.nodeType === 'web-link') {
          options.url = item.url ?? 'https://example.com';
          options.title = item.text;
        } else {
          options.text = item.text;
        }

        const id = store.createNode({
          nodeType: item.nodeType,
          x: posX,
          y: posY,
          parentId,
          autoWrap: false,
          options
        });
        if (!id) throw new Error(`无法创建类型 "${item.nodeType}" 的节点`);

        const patch: Partial<NodeEntity> = {};
        const created = store.getView().content.nodes[id];
        if (created) {
          if (item.width !== created.width) patch.width = item.width;
          if (item.height !== created.height) patch.height = item.height;
          if (item.style) patch.style = item.style;
          if (item.textStyle) patch.textStyle = item.textStyle;
          if (Object.keys(patch).length > 0) {
            store.updateNode(id, patch, { label: '应用 AI 节点样式' });
          }
        }

        resolver.register(item.tempRef, id);
        aliasToReal.set(item.alias, id);
        return [id];
      };

      const progressiveSteps: ((resolver: AITempRefResolver) => readonly string[])[] = [
        ...remainingItems.map((item) => (resolver: AITempRefResolver) => createSingleItem(item, resolver)),
        ...rawConnectors.map(
          (conn) => (resolver: AITempRefResolver) => connect(conn, aliasToReal, layoutMode, resolver)
        )
      ];

      const staged = ctx.stageOperation({
        toolName: 'create_nodes_and_connectors',
        label: `创建 ${items.length} 个节点`,
        kind: 'append',
        tempRefs: remainingItems.map((i) => i.tempRef),
        preconditions: [],
        progressiveSteps,
        apply(resolver) {
          const realIds: string[] = [];
          for (const step of progressiveSteps) {
            realIds.push(...step(resolver));
          }
          return realIds;
        }
      });

      if (!staged.ok) {
        return { status: 'limit_exceeded', summary: staged.reason };
      }

      const summaryText =
        alreadyEmittedIds.length > 0
          ? `已流式绘制 ${alreadyEmittedIds.length} 个节点，并暂存剩余 ${remainingItems.length} 个节点与 ${rawConnectors.length} 条连线（色板 ${palette}，排布 ${layoutMode}）。`
          : `已暂存创建 ${items.length} 个节点（色板 ${palette}，排布 ${layoutMode}）与 ${rawConnectors.length} 条连线。`;

      return {
        status: 'ok',
        summary: summaryText,
        nodeRefs: [...alreadyEmittedIds, ...remainingItems.map((i) => i.tempRef)],
        totalCount: items.length
      };
    }
  };

  return createNodesAndConnectorsTool;
}
