/**
 * @file design-presets.ts
 * @description AI 创意设计语义色板与排版角色映射（平台中立纯函数）：
 * 严格使用 SkyNote 原生 `$名称` 语义调色板引用（源自 @skynote/core CANVAS_PALETTE），
 * 零写死 Hex 色值，在浅色与深色画布主题下均可保持稳定对比度与协调观感。
 */

import type { FontWeight, NodeStyle, NodeTextStyle, TextAlign } from '@skynote/core';

export type AIDesignPaletteName = 'clean' | 'business' | 'blueprint' | 'warm' | 'dark';

export type AIDesignTone =
  'primary' | 'secondary' | 'accent' | 'success' | 'warning' | 'danger' | 'neutral' | 'surface';

export type AITextRole = 'hero' | 'heading' | 'subheading' | 'body' | 'caption';

interface ToneSwatch {
  readonly fill?: string;
  readonly stroke: string;
  readonly textColor?: string;
}

/** 基于 SkyNote 标准语义色 Token (`$名称`) 组合的 5 套设计主题色板 */
const PALETTES: Readonly<Record<AIDesignPaletteName, Readonly<Record<AIDesignTone, ToneSwatch>>>> = {
  clean: {
    primary: { fill: '$blue', stroke: '$sky', textColor: '$ink' },
    secondary: { fill: '$teal', stroke: '$emerald', textColor: '$ink' },
    accent: { fill: '$purple', stroke: '$violet', textColor: '$ink' },
    success: { fill: '$green', stroke: '$emerald', textColor: '$ink' },
    warning: { fill: '$yellow', stroke: '$amber', textColor: '$ink' },
    danger: { fill: '$pink', stroke: '$red', textColor: '$ink' },
    neutral: { fill: '$gray', stroke: '$ink', textColor: '$ink' },
    surface: { stroke: '$gray' }
  },
  business: {
    primary: { fill: '$purple', stroke: '$violet', textColor: '$ink' },
    secondary: { fill: '$gray', stroke: '$ink', textColor: '$ink' },
    accent: { fill: '$cyan', stroke: '$sky', textColor: '$ink' },
    success: { fill: '$teal', stroke: '$emerald', textColor: '$ink' },
    warning: { fill: '$yellow', stroke: '$amber', textColor: '$ink' },
    danger: { fill: '$pink', stroke: '$red', textColor: '$ink' },
    neutral: { fill: '$gray', stroke: '$sky', textColor: '$ink' },
    surface: { stroke: '$gray' }
  },
  blueprint: {
    primary: { fill: '$blue', stroke: '$sky', textColor: '$ink' },
    secondary: { fill: '$cyan', stroke: '$sky', textColor: '$ink' },
    accent: { fill: '$purple', stroke: '$violet', textColor: '$ink' },
    success: { fill: '$green', stroke: '$emerald', textColor: '$ink' },
    warning: { fill: '$orange', stroke: '$amber', textColor: '$ink' },
    danger: { fill: '$pink', stroke: '$red', textColor: '$ink' },
    neutral: { fill: '$gray', stroke: '$sky', textColor: '$ink' },
    surface: { stroke: '$sky' }
  },
  warm: {
    primary: { fill: '$orange', stroke: '$amber', textColor: '$ink' },
    secondary: { fill: '$yellow', stroke: '$amber', textColor: '$ink' },
    accent: { fill: '$pink', stroke: '$red', textColor: '$ink' },
    success: { fill: '$green', stroke: '$emerald', textColor: '$ink' },
    warning: { fill: '$yellow', stroke: '$amber', textColor: '$ink' },
    danger: { fill: '$pink', stroke: '$red', textColor: '$ink' },
    neutral: { fill: '$gray', stroke: '$amber', textColor: '$ink' },
    surface: { stroke: '$orange' }
  },
  dark: {
    primary: { fill: '$sky', stroke: '$cyan', textColor: '$ink' },
    secondary: { fill: '$violet', stroke: '$purple', textColor: '$ink' },
    accent: { fill: '$teal', stroke: '$emerald', textColor: '$ink' },
    success: { fill: '$emerald', stroke: '$green', textColor: '$ink' },
    warning: { fill: '$amber', stroke: '$yellow', textColor: '$ink' },
    danger: { fill: '$red', stroke: '$pink', textColor: '$ink' },
    neutral: { fill: '$gray', stroke: '$ink', textColor: '$ink' },
    surface: { stroke: '$violet' }
  }
};

const TEXT_ROLE_STYLES: Readonly<Record<AITextRole, Partial<NodeTextStyle>>> = {
  hero: { fontSize: 28, fontWeight: 700, lineHeight: 1.3 },
  heading: { fontSize: 20, fontWeight: 700, lineHeight: 1.35 },
  subheading: { fontSize: 16, fontWeight: 600, lineHeight: 1.4 },
  body: { fontSize: 14, fontWeight: 'normal', lineHeight: 1.55 },
  caption: { fontSize: 12, fontWeight: 'normal', lineHeight: 1.45 }
};

export interface DesignStyleInput {
  readonly palette?: string;
  readonly tone?: string;
  readonly textRole?: string;
  readonly fill?: string;
  readonly stroke?: string;
  readonly strokeWidth?: number;
  readonly radius?: number;
  readonly opacity?: number;
  readonly textColor?: string;
  readonly fontSize?: number;
  readonly fontWeight?: FontWeight;
  readonly textAlign?: TextAlign;
}

export function isValidPalette(value: unknown): value is AIDesignPaletteName {
  return typeof value === 'string' && value in PALETTES;
}

export function isValidTone(value: unknown): value is AIDesignTone {
  return typeof value === 'string' && value in PALETTES.clean;
}

export function isValidTextRole(value: unknown): value is AITextRole {
  return typeof value === 'string' && value in TEXT_ROLE_STYLES;
}

/**
 * 将语义设计参数与显式样式覆盖合并为标准 NodeStyle / NodeTextStyle 补丁。
 */
export function resolveDesignStylePatch(
  input: DesignStyleInput,
  defaultPalette: AIDesignPaletteName = 'clean'
): { readonly style?: Partial<NodeStyle>; readonly textStyle?: Partial<NodeTextStyle> } {
  const paletteName = isValidPalette(input.palette) ? input.palette : defaultPalette;
  const swatch = isValidTone(input.tone) ? PALETTES[paletteName][input.tone] : undefined;

  const style: Partial<NodeStyle> = {};
  if (swatch) {
    if (swatch.fill) style.fill = swatch.fill;
    style.stroke = swatch.stroke;
  }
  if (typeof input.fill === 'string' && input.fill.trim()) style.fill = input.fill.trim();
  if (typeof input.stroke === 'string' && input.stroke.trim()) style.stroke = input.stroke.trim();
  if (typeof input.strokeWidth === 'number' && Number.isFinite(input.strokeWidth) && input.strokeWidth >= 0) {
    style.strokeWidth = Math.min(20, input.strokeWidth);
  }
  if (typeof input.radius === 'number' && Number.isFinite(input.radius) && input.radius >= 0) {
    style.radius = Math.min(200, input.radius);
  }
  if (typeof input.opacity === 'number' && Number.isFinite(input.opacity)) {
    style.opacity = Math.max(0.05, Math.min(1, input.opacity));
  }

  const textStyle: Partial<NodeTextStyle> = {};
  if (isValidTextRole(input.textRole)) {
    Object.assign(textStyle, TEXT_ROLE_STYLES[input.textRole]);
  }
  if (swatch?.textColor) {
    textStyle.color = swatch.textColor;
  }
  if (typeof input.textColor === 'string' && input.textColor.trim()) textStyle.color = input.textColor.trim();
  if (typeof input.fontSize === 'number' && Number.isFinite(input.fontSize)) {
    textStyle.fontSize = Math.max(10, Math.min(96, Math.round(input.fontSize)));
  }
  if (input.fontWeight !== undefined) textStyle.fontWeight = input.fontWeight;
  if (input.textAlign !== undefined) textStyle.textAlign = input.textAlign;

  return {
    ...(Object.keys(style).length > 0 ? { style } : {}),
    ...(Object.keys(textStyle).length > 0 ? { textStyle } : {})
  };
}
