import { type FontWeight, type LayerMove, type SkyNoteEngine, type TextAlign, type TextBlock } from '@skynote/core';
import { type DesignStyleInput } from './design-presets';

export const MAX_SUMMARY_NODES = 60;
export const MAX_SELECTION_NODES = 20;
export const MAX_SEARCH_RESULTS = 40;
export const MAX_DETAIL_NODES = 20;
export const MAX_NODE_TEXT_SNIPPET = 180;

export const VALID_GEOMETRIES = new Set(['rectangle', 'ellipse', 'diamond', 'triangle', 'star']);
export const VALID_CONNECTOR_TYPES = new Set(['straight', 'orthogonal', 'curved']);
export const VALID_LAYER_MOVES = new Set<LayerMove>(['front', 'back', 'forward', 'backward']);

interface TextBlocksLike {
  readonly textBlocks?: readonly { readonly runs: readonly { readonly text: string }[] }[];
}

/** 提取节点纯文本摘要（平台中立，不耦合具体节点内部实现） */
export function extractNodeText(node: TextBlocksLike): string {
  const blocks = node.textBlocks;
  if (!blocks || blocks.length === 0) return '';
  return blocks
    .map((b) =>
      b.runs
        .map((r) => r.text)
        .join('')
        .trim()
    )
    .filter((t) => t.length > 0)
    .join(' / ')
    .slice(0, MAX_NODE_TEXT_SNIPPET);
}

/** 构造更新节点首个主文本块的 TextBlock 列表（保留原有 slot 与排版样式） */
export function buildUpdatedTextBlocks(
  node: {
    readonly nodeType: string;
    readonly textBlocks?: readonly { readonly id: string; readonly slot?: string }[];
  },
  nextText: string
): TextBlock[] {
  const existing = node.textBlocks;
  if (existing && existing.length > 0) {
    const cloned = JSON.parse(JSON.stringify(existing)) as TextBlock[];
    cloned[0] = { ...cloned[0]!, runs: [{ text: nextText }] };
    return cloned;
  }
  const slot = node.nodeType === 'frame' ? 'title' : node.nodeType === 'shape' ? 'label' : 'body';
  return [{ id: slot, slot, runs: [{ text: nextText }] }];
}

export function buildConnectorLabelBlocks(
  label: string
): [{ id: string; slot: string; position: number; runs: [{ text: string }] }] {
  return [{ id: 'label', slot: 'label', position: 0.5, runs: [{ text: label }] }];
}

export function canNodeTypeAcceptChildren(engine: SkyNoteEngine, nodeType: string): boolean {
  return Boolean(engine.nodeTypes.get(nodeType)?.acceptsChildren);
}

export function canNodeAcceptChildren(engine: SkyNoteEngine, nodeId: string): boolean {
  const node = engine.documentStore.getView().content.nodes[nodeId];
  if (!node || node.locked) return false;
  return canNodeTypeAcceptChildren(engine, node.nodeType);
}

export function defaultSizeForNodeType(nodeType: string, geometry?: string): { width: number; height: number } {
  switch (nodeType) {
    case 'frame':
      return { width: 520, height: 340 };
    case 'free-text':
      return { width: 240, height: 48 };
    case 'shape':
      return geometry === 'triangle' || geometry === 'star' ? { width: 120, height: 120 } : { width: 170, height: 88 };
    case 'web-link':
      return { width: 260, height: 120 };
    case 'sticky':
    default:
      return { width: 190, height: 140 };
  }
}

export function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function extractDesignInput(raw: Record<string, unknown>, fallbackPalette?: string): DesignStyleInput {
  return {
    palette: readOptionalString(raw.palette) ?? fallbackPalette,
    tone: readOptionalString(raw.tone),
    textRole: readOptionalString(raw.text_role),
    fill: readOptionalString(raw.fill),
    stroke: readOptionalString(raw.stroke),
    strokeWidth: readOptionalNumber(raw.stroke_width),
    radius: readOptionalNumber(raw.radius),
    opacity: readOptionalNumber(raw.opacity),
    textColor: readOptionalString(raw.text_color),
    fontSize: readOptionalNumber(raw.font_size),
    fontWeight: raw.font_weight as FontWeight | undefined,
    textAlign: raw.text_align as TextAlign | undefined
  };
}
