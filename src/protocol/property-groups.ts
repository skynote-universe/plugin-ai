/**
 * @file property-groups.ts
 * @description 跨工具复用的标准化属性块（统一 snake_case），作为 Schema 与节点文档的单一事实源。
 */

import type { AIPropSpec } from './schema';

export const AI_DESIGN_PALETTES = ['clean', 'business', 'blueprint', 'warm', 'dark'] as const;
export const AI_DESIGN_TONES = [
  'primary',
  'secondary',
  'accent',
  'success',
  'warning',
  'danger',
  'neutral',
  'surface'
] as const;
export const AI_TEXT_ROLES = ['hero', 'heading', 'subheading', 'body', 'caption'] as const;
export const AI_SHAPE_GEOMETRIES = ['rectangle', 'ellipse', 'diamond', 'triangle', 'star'] as const;
export const AI_CONNECTOR_TYPES = ['straight', 'orthogonal', 'curved'] as const;
export const AI_BATCH_LAYOUTS = ['grid', 'row', 'column', 'flow-horizontal', 'flow-vertical'] as const;

export const GEOMETRY_PROPS: Readonly<Record<string, AIPropSpec>> = {
  x: { type: 'number', description: '可选：相对画布原点或父容器的显式 X 偏移（缺省自动排布）' },
  y: { type: 'number', description: '可选：相对画布原点或父容器的显式 Y 偏移（缺省自动排布）' },
  width: { type: 'number', exclusiveMinimum: 0, description: '可选：显式宽度（像素）' },
  height: { type: 'number', exclusiveMinimum: 0, description: '可选：显式高度（像素）' }
};

export const DESIGN_PROPS: Readonly<Record<string, AIPropSpec>> = {
  palette: {
    type: 'string',
    enum: AI_DESIGN_PALETTES,
    description: '可选：覆盖当前节点主题色板'
  },
  tone: {
    type: 'string',
    enum: AI_DESIGN_TONES,
    description: '语义色板角色，自动赋予协调的填充/描边/高对比度文字色'
  },
  text_role: {
    type: 'string',
    enum: AI_TEXT_ROLES,
    description: '排版字号与字重角色'
  }
};

export const NODE_STYLE_PROPS: Readonly<Record<string, AIPropSpec>> = {
  fill: { type: 'string', description: '填充颜色（支持 HEX 或主题语义色）' },
  stroke: { type: 'string', description: '描边颜色' },
  stroke_width: { type: 'number', minimum: 0, maximum: 24, description: '描边粗细（像素）' },
  radius: { type: 'number', minimum: 0, maximum: 200, description: '圆角半径（像素）' },
  opacity: { type: 'number', minimum: 0, maximum: 1, description: '整体不透明度 0~1' }
};

export const TEXT_STYLE_PROPS: Readonly<Record<string, AIPropSpec>> = {
  text_color: { type: 'string', description: '文字颜色' },
  font_size: { type: 'number', minimum: 8, maximum: 160, description: '字号（像素）' },
  font_weight: { type: 'string', enum: ['normal', 'bold'], description: '字重' },
  text_align: { type: 'string', enum: ['left', 'center', 'right'], description: '文本水平对齐' }
};

export const CONNECTOR_STYLE_PROPS: Readonly<Record<string, AIPropSpec>> = {
  connector_type: { type: 'string', enum: AI_CONNECTOR_TYPES, description: '连线线型' },
  stroke: { type: 'string', description: '连线颜色' },
  stroke_width: { type: 'number', minimum: 1, maximum: 12, description: '连线粗细（像素）' },
  dashed: { type: 'boolean', description: '是否虚线' },
  start_arrow: { type: 'boolean', description: '是否显示起点箭头' },
  end_arrow: { type: 'boolean', description: '是否显示终点箭头（默认 true）' }
};

export const BATCH_LAYOUT_PROPS: Readonly<Record<string, AIPropSpec>> = {
  palette: {
    type: 'string',
    enum: AI_DESIGN_PALETTES,
    description: '本批创意设计的默认主题色板，默认 clean'
  },
  layout: {
    type: 'string',
    enum: AI_BATCH_LAYOUTS,
    description: '未显式指定 x/y 时的自动排布方式'
  },
  anchor_node_id: {
    type: 'string',
    description: '可选：分阶段作画叠放部件时，以某个已有节点的中心点作为相对坐标 (0,0) 原点（不触发自动避让推开）'
  },
  coordinate_mode: {
    type: 'string',
    enum: ['auto', 'world'],
    description: '坐标模式：auto(默认，相对安全空位或锚点偏移)；world(显式 x/y 直接作为画布绝对世界坐标)'
  },
  gap: { type: 'number', minimum: 12, maximum: 200, description: '自动排布间距（像素，默认 48）' }
};
