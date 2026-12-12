/**
 * @file structured-layout-tool.ts
 * @description 声明式复合创意布局工具 (create_structured_layout)：
 * 模型只需输出结构语义（分组、卡片与连线），确定性布局引擎自动计算画框尺寸、卡片排布、留白与配色，
 * 支持 kanban（看板）、quadrant（四象限）、architecture（分层架构）、swimlane（泳道流程）与 slides（多页画板）。
 */

import type { ConnectorStyle, NodeEntity, SkyNoteEngine } from '@skynote/core';
import {
  isValidPalette,
  isValidTone,
  resolveDesignStylePatch,
  type AIDesignPaletteName,
  type AIDesignTone
} from './design-presets';
import { findNonOverlappingCenter } from './placement';
import type { AITempRefResolver, CanvasAITool } from './types';

export type StructuredLayoutKind = 'kanban' | 'quadrant' | 'architecture' | 'swimlane' | 'slides';

const VALID_KINDS = new Set<StructuredLayoutKind>(['kanban', 'quadrant', 'architecture', 'swimlane', 'slides']);
const VALID_ITEM_TYPES = new Set(['sticky', 'shape', 'free-text']);
const VALID_GEOMETRIES = new Set(['rectangle', 'ellipse', 'diamond']);
const DEFAULT_SECTION_TONES: readonly AIDesignTone[] = [
  'primary',
  'secondary',
  'accent',
  'warning',
  'success',
  'neutral'
];

interface ParsedLayoutItem {
  readonly tempRef: string;
  readonly alias: string;
  readonly text: string;
  readonly nodeType: string;
  readonly geometry?: string;
  readonly tone?: AIDesignTone;
}

interface ParsedLayoutSection {
  readonly tempRef: string;
  readonly alias: string;
  readonly title: string;
  readonly tone: AIDesignTone;
  readonly items: readonly ParsedLayoutItem[];
}

interface ParsedConnection {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly dashed: boolean;
}

function readStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function estimateCardHeight(text: string, baseHeight: number): number {
  const lineCount = text.split('\n').reduce((acc, line) => acc + Math.max(1, Math.ceil(line.length / 16)), 0);
  return Math.max(baseHeight, Math.min(220, 34 + lineCount * 22));
}

function buildConnectorLabelBlocks(
  label: string
): [{ id: string; slot: string; position: number; runs: [{ text: string }] }] {
  return [{ id: 'label', slot: 'label', position: 0.5, runs: [{ text: label }] }];
}

export function createStructuredLayoutTool(engine: SkyNoteEngine): CanvasAITool {
  const store = engine.documentStore;

  return {
    name: 'create_structured_layout',
    description:
      '声明式创意复合布局工具：需要统一布局时创建多区画框结构，等待完整参数后逐步执行，支持 kanban(多列看板)、quadrant(2x2四象限)、architecture(分层架构图)、swimlane(泳道流程图) 与 slides(多页演示画板)，并支持跨区语义连线。',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['kanban', 'quadrant', 'architecture', 'swimlane', 'slides'],
          description: '复合创意布局类型'
        },
        title: { type: 'string', description: '可选：整体顶层大标题' },
        palette: {
          type: 'string',
          enum: ['clean', 'business', 'blueprint', 'warm', 'dark'],
          description: '整体设计主题色板，默认 clean'
        },
        sections: {
          type: 'array',
          description: '分区列表（看板列 / 四象限 / 架构层级 / 泳道 / 演示页），最多 12 个分区',
          items: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: '分区临时引用 ID（可选）' },
              title: { type: 'string', description: '分区画框标题' },
              tone: {
                type: 'string',
                enum: ['primary', 'secondary', 'accent', 'success', 'warning', 'danger', 'neutral', 'surface']
              },
              items: {
                type: 'array',
                description: '该分区内的卡片或步骤节点列表',
                items: {
                  type: 'object',
                  properties: {
                    ref: { type: 'string', description: '节点临时引用 ID，供 connections 引用' },
                    text: { type: 'string', description: '卡片或步骤正文' },
                    nodeType: { type: 'string', enum: ['sticky', 'shape', 'free-text'] },
                    geometry: { type: 'string', enum: ['rectangle', 'ellipse', 'diamond'] },
                    tone: {
                      type: 'string',
                      enum: ['primary', 'secondary', 'accent', 'success', 'warning', 'danger', 'neutral', 'surface']
                    }
                  },
                  required: ['text']
                }
              }
            },
            required: ['title', 'items']
          }
        },
        connections: {
          type: 'array',
          description: '可选：节点或分区之间的连线（from/to 引用本批 ref 或已有节点 ID）',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              label: { type: 'string' },
              dashed: { type: 'boolean' }
            },
            required: ['from', 'to']
          }
        }
      },
      required: ['kind', 'sections'],
      additionalProperties: false
    },
    validate(args) {
      if (!args || typeof args !== 'object') return { ok: false, reason: '参数必须为对象' };
      const { kind, sections } = args as { kind?: unknown; sections?: unknown };
      if (typeof kind !== 'string' || !VALID_KINDS.has(kind as StructuredLayoutKind)) {
        return { ok: false, reason: 'kind 必须为 kanban / quadrant / architecture / swimlane / slides 之一' };
      }
      if (!Array.isArray(sections) || sections.length === 0) {
        return { ok: false, reason: 'sections 必须为非空数组' };
      }
      if (sections.length > 12) {
        return { ok: false, reason: '单次复合布局最多支持 12 个分区' };
      }
      return { ok: true };
    },
    async execute(args, ctx) {
      const kind = args.kind as StructuredLayoutKind;
      const title = readStr(args.title);
      const palette: AIDesignPaletteName = isValidPalette(args.palette) ? args.palette : 'clean';
      const rawSections = args.sections as readonly Record<string, unknown>[];
      const rawConnections = Array.isArray(args.connections)
        ? (args.connections as readonly Record<string, unknown>[])
        : [];

      const sections: ParsedLayoutSection[] = rawSections.map((sec, sIdx) => {
        const secRef = ctx.allocateTempRef('sec');
        const secTone: AIDesignTone = isValidTone(sec.tone)
          ? sec.tone
          : DEFAULT_SECTION_TONES[sIdx % DEFAULT_SECTION_TONES.length]!;
        const rawItems = Array.isArray(sec.items) ? (sec.items as readonly Record<string, unknown>[]) : [];
        const defaultNodeType = kind === 'architecture' || kind === 'swimlane' ? 'shape' : 'sticky';
        const items: ParsedLayoutItem[] = rawItems.slice(0, 24).map((rawItem) => {
          const itemRef = ctx.allocateTempRef('item');
          const rawType = readStr(rawItem.nodeType);
          const nodeType = rawType && VALID_ITEM_TYPES.has(rawType) ? rawType : defaultNodeType;
          const rawGeom = readStr(rawItem.geometry);
          const geometry =
            nodeType === 'shape' ? (rawGeom && VALID_GEOMETRIES.has(rawGeom) ? rawGeom : 'rectangle') : undefined;
          return {
            tempRef: itemRef,
            alias: readStr(rawItem.ref) ?? itemRef,
            text: typeof rawItem.text === 'string' ? rawItem.text : '',
            nodeType,
            geometry,
            tone: isValidTone(rawItem.tone) ? rawItem.tone : undefined
          };
        });
        return {
          tempRef: secRef,
          alias: readStr(sec.ref) ?? secRef,
          title: readStr(sec.title) ?? `分区 ${sIdx + 1}`,
          tone: secTone,
          items
        };
      });

      const connections: ParsedConnection[] = [];
      for (const c of rawConnections) {
        const from = readStr(c.from);
        const to = readStr(c.to);
        if (!from || !to) continue;
        const label = readStr(c.label);
        connections.push({
          from,
          to,
          ...(label ? { label } : {}),
          dashed: c.dashed === true
        });
      }

      const titleTempRef = title ? ctx.allocateTempRef('title') : undefined;
      const allTempRefs: string[] = [
        ...(titleTempRef ? [titleTempRef] : []),
        ...sections.flatMap((s) => [s.tempRef, ...s.items.map((i) => i.tempRef)])
      ];

      interface PlannedBox {
        readonly section: ParsedLayoutSection;
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
        readonly childRects: readonly { x: number; y: number; width: number; height: number }[];
      }

      const aliasToReal = new Map<string, string>();
      const sectionFrameIds = new Map<string, string>();
      let planned: PlannedBox[] | null = null;

      const ensurePlanned = (): readonly PlannedBox[] => {
        if (planned) return planned;
        const pad = 28;
        const itemGap = 18;
        const sectionGap = 32;
        const relBoxes: PlannedBox[] = [];

        if (kind === 'kanban') {
          const colWidth = 260;
          const cardWidth = colWidth - pad * 2;
          const heights = sections.map((sec) => {
            const cardHeights = sec.items.map((i) => estimateCardHeight(i.text, 82));
            const contentH = cardHeights.reduce((a, b) => a + b, 0) + itemGap * Math.max(0, cardHeights.length - 1);
            return Math.max(220, pad * 2 + contentH);
          });
          const uniformH = Math.max(...heights, 220);

          sections.forEach((sec, idx) => {
            let cursorY = pad;
            const childRects = sec.items.map((item) => {
              const h = estimateCardHeight(item.text, 82);
              const rect = { x: pad, y: cursorY, width: cardWidth, height: h };
              cursorY += h + itemGap;
              return rect;
            });
            relBoxes.push({
              section: sec,
              x: idx * (colWidth + sectionGap),
              y: 0,
              width: colWidth,
              height: uniformH,
              childRects
            });
          });
        } else if (kind === 'quadrant') {
          const cellW = 420;
          const cardW = Math.floor((cellW - pad * 2 - itemGap) / 2);
          const cellHeights = sections.map((sec) => {
            const rows = Math.max(1, Math.ceil(sec.items.length / 2));
            return Math.max(240, pad * 2 + rows * 96 + (rows - 1) * itemGap);
          });
          const uniformH = Math.max(...cellHeights, 260);

          sections.forEach((sec, idx) => {
            const col = idx % 2;
            const row = Math.floor(idx / 2);
            const childRects = sec.items.map((item, iIdx) => {
              const c = iIdx % 2;
              const r = Math.floor(iIdx / 2);
              return {
                x: pad + c * (cardW + itemGap),
                y: pad + r * (96 + itemGap),
                width: cardW,
                height: estimateCardHeight(item.text, 84)
              };
            });
            relBoxes.push({
              section: sec,
              x: col * (cellW + sectionGap),
              y: row * (uniformH + sectionGap),
              width: cellW,
              height: uniformH,
              childRects
            });
          });
        } else if (kind === 'architecture' || kind === 'swimlane') {
          const cardW = kind === 'swimlane' ? 176 : 190;
          const cardH = kind === 'swimlane' ? 84 : 78;
          const gapX = kind === 'swimlane' ? 44 : 24;
          const maxItems = Math.max(1, ...sections.map((s) => s.items.length));
          const laneW = Math.max(560, pad * 2 + maxItems * cardW + Math.max(0, maxItems - 1) * gapX);
          const laneH = pad * 2 + cardH;

          sections.forEach((sec, idx) => {
            const rowW = sec.items.length * cardW + Math.max(0, sec.items.length - 1) * gapX;
            const offsetX = kind === 'architecture' ? Math.max(pad, Math.round((laneW - rowW) / 2)) : pad;
            const childRects = sec.items.map((_, iIdx) => ({
              x: offsetX + iIdx * (cardW + gapX),
              y: pad,
              width: cardW,
              height: cardH
            }));
            relBoxes.push({
              section: sec,
              x: 0,
              y: idx * (laneH + sectionGap),
              width: laneW,
              height: laneH,
              childRects
            });
          });
        } else {
          const slideW = 640;
          const slideH = 380;
          sections.forEach((sec, idx) => {
            const count = Math.max(1, sec.items.length);
            const cols = count <= 2 ? count : count <= 4 ? 2 : 3;
            const rows = Math.ceil(count / cols);
            const cardW = Math.floor((slideW - pad * 2 - (cols - 1) * itemGap) / cols);
            const cardH = Math.min(130, Math.floor((slideH - pad * 2 - (rows - 1) * itemGap) / rows));
            const childRects = sec.items.map((_, iIdx) => {
              const c = iIdx % cols;
              const r = Math.floor(iIdx / cols);
              return {
                x: pad + c * (cardW + itemGap),
                y: pad + r * (cardH + itemGap),
                width: cardW,
                height: Math.max(72, cardH)
              };
            });
            relBoxes.push({
              section: sec,
              x: idx * (slideW + sectionGap),
              y: 0,
              width: slideW,
              height: slideH,
              childRects
            });
          });
        }

        const totalW = Math.max(...relBoxes.map((b) => b.x + b.width), 300);
        const totalH = Math.max(...relBoxes.map((b) => b.y + b.height), 220);
        const titleExtraH = title ? 84 : 0;
        const center = findNonOverlappingCenter(engine, {
          width: totalW,
          height: totalH + titleExtraH,
          preferredCenter: engine.session.viewportCenter
        });
        const baseX = Math.round(center.x - totalW / 2);
        const baseY = Math.round(center.y - (totalH + titleExtraH) / 2 + titleExtraH);

        planned = relBoxes.map((b) => ({
          ...b,
          x: Math.round(baseX + b.x),
          y: Math.round(baseY + b.y)
        }));
        return planned;
      };

      const progressiveSteps: ((resolver: AITempRefResolver) => readonly string[])[] = [];

      // 步骤 1：顶层大标题
      if (title && titleTempRef) {
        progressiveSteps.push((resolver) => {
          const boxes = ensurePlanned();
          if (boxes.length === 0) return [];
          const minX = Math.min(...boxes.map((p) => p.x));
          const maxX = Math.max(...boxes.map((p) => p.x + p.width));
          const minY = Math.min(...boxes.map((p) => p.y));
          const titleId = store.createNode({
            nodeType: 'free-text',
            x: Math.round((minX + maxX) / 2 - 220),
            y: Math.round(minY - 76),
            options: { text: title }
          });
          if (!titleId) throw new Error('标题创建失败');
          const titlePatch = resolveDesignStylePatch({ palette, textRole: 'hero', textAlign: 'center' }, palette);
          store.updateNode(titleId, {
            width: 440,
            height: 46,
            ...(titlePatch.textStyle ? { textStyle: titlePatch.textStyle } : {})
          });
          resolver.register(titleTempRef, titleId);
          return [titleId];
        });
      }

      // 步骤 2：逐个分区画框 + 逐张内部卡片生长
      sections.forEach((sec, sIdx) => {
        progressiveSteps.push((resolver) => {
          const box = ensurePlanned()[sIdx]!;
          const frameId = store.createNode({
            nodeType: 'frame',
            x: box.x,
            y: box.y,
            autoWrap: false,
            options: { title: sec.title }
          });
          if (!frameId) throw new Error(`无法创建分区画框「${sec.title}」`);

          const frameStyle = resolveDesignStylePatch({ palette, tone: 'surface', strokeWidth: 2, radius: 12 }, palette);
          const accentStroke = resolveDesignStylePatch({ palette, tone: sec.tone }, palette).style?.stroke;
          store.updateNode(frameId, {
            width: box.width,
            height: box.height,
            style: {
              ...frameStyle.style,
              ...(accentStroke ? { stroke: accentStroke } : {})
            }
          });
          resolver.register(sec.tempRef, frameId);
          aliasToReal.set(sec.alias, frameId);
          sectionFrameIds.set(sec.tempRef, frameId);
          return [frameId];
        });

        sec.items.forEach((item, iIdx) => {
          progressiveSteps.push((resolver) => {
            const box = ensurePlanned()[sIdx]!;
            const frameId = sectionFrameIds.get(sec.tempRef);
            if (!frameId || !store.getView().content.nodes[frameId]) throw new Error('分区画框已失效');
            const rect = box.childRects[iIdx]!;
            const options: Record<string, unknown> =
              item.nodeType === 'shape'
                ? { geometry: item.geometry ?? 'rectangle', label: item.text }
                : { text: item.text };

            const itemId = store.createNode({
              nodeType: item.nodeType,
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              parentId: frameId,
              options
            });
            if (!itemId) throw new Error('分区节点创建失败');

            const itemTone = item.tone ?? sec.tone;
            const design = resolveDesignStylePatch(
              {
                palette,
                tone: itemTone,
                textRole: item.nodeType === 'free-text' ? 'subheading' : 'body',
                radius: item.nodeType === 'shape' ? 10 : undefined
              },
              palette
            );
            const patch: Partial<NodeEntity> = {
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              ...(design.style ? { style: design.style } : {}),
              ...(design.textStyle ? { textStyle: design.textStyle } : {})
            };
            store.updateNode(itemId, patch, { label: '应用创意布局卡片样式' });
            resolver.register(item.tempRef, itemId);
            aliasToReal.set(item.alias, itemId);
            return [itemId];
          });
        });
      });

      // 步骤 3：跨区/同区连线
      for (const conn of connections) {
        progressiveSteps.push((resolver) => {
          const fromId = aliasToReal.get(conn.from) ?? resolver.resolve(conn.from);
          const toId = aliasToReal.get(conn.to) ?? resolver.resolve(conn.to);
          if (!fromId || !toId || !store.getView().content.nodes[fromId] || !store.getView().content.nodes[toId])
            throw new Error('连线端点已失效');
          const style: ConnectorStyle = {
            endArrow: 'arrow',
            ...(conn.dashed ? { strokeDashArray: [6, 4] } : {})
          };
          const connId = store.createConnector({
            from: { nodeId: fromId },
            to: { nodeId: toId },
            connectorType: kind === 'swimlane' || kind === 'architecture' ? 'orthogonal' : 'curved',
            style
          });
          if (!connId) throw new Error('连线创建失败');
          if (conn.label) {
            store.updateConnector(connId, { textBlocks: buildConnectorLabelBlocks(conn.label) });
          }
          return [];
        });
      }

      const staged = ctx.stageOperation({
        toolName: 'create_structured_layout',
        label: `创建 ${kind} 创意布局${title ? `「${title}」` : ''}`,
        kind: 'append',
        tempRefs: allTempRefs,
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

      if (!staged.ok) return { status: 'limit_exceeded', summary: staged.reason };
      const totalItems = sections.reduce((sum, s) => sum + s.items.length, 0);
      return {
        status: 'ok',
        summary: `已暂存创建 ${kind} 复合布局（${sections.length} 个分区，${totalItems} 个内容节点，${connections.length} 条连线，色板 ${palette}）。`,
        nodeRefs: sections.map((s) => s.tempRef),
        totalCount: allTempRefs.length
      };
    }
  };
}
