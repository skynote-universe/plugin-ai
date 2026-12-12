/**
 * @file placement.ts
 * @description 确定性空白区域智能落位算法（平台中立纯函数）：
 * 在画布中为新生成的节点组/画框/导图/表格寻找距离视口中心最近、与所有已有节点无重叠且对齐协调的干净空位。
 */

import type { Point, RectBounds, SkyNoteEngine } from '@skynote/core';

export interface PlacementRequest {
  /** 新内容块的预估宽度 */
  readonly width: number;
  /** 新内容块的预估高度 */
  readonly height: number;
  /** 首选中心点（通常为当前视口中心） */
  readonly preferredCenter: Point;
  /** 与已有节点之间保持的最小留白（像素，默认 64） */
  readonly margin?: number;
}

function rectsOverlap(a: RectBounds, b: RectBounds, margin: number): boolean {
  return (
    a.left < b.right + margin && a.right + margin > b.left && a.top < b.bottom + margin && a.bottom + margin > b.top
  );
}

function makeCenteredRect(center: Point, width: number, height: number): RectBounds {
  return {
    left: center.x - width / 2,
    top: center.y - height / 2,
    right: center.x + width / 2,
    bottom: center.y + height / 2
  };
}

function collectTopLevelBoxes(engine: SkyNoteEngine): RectBounds[] {
  const nodes = Object.values(engine.documentStore.getView().content.nodes);
  const boxes: RectBounds[] = [];
  for (const n of nodes) {
    // 子节点已包含在父画框/组合的视觉区域内；仅收集顶层节点即可准确反映画布占用
    if (n.parentId !== undefined) continue;
    boxes.push({
      left: n.x,
      top: n.y,
      right: n.x + Math.max(1, n.width),
      bottom: n.y + Math.max(1, n.height)
    });
  }
  return boxes;
}

/**
 * 为指定尺寸的新内容块寻找无重叠且与画布已有布局协调的中心点坐标。
 * - 若 preferredCenter 处本身无重叠，直接原地返回；
 * - 否则优先尝试紧邻已有内容右侧（顶对齐/居中对齐）、下方（左对齐/居中对齐）、左侧、上方，
 *   再按螺旋网格向外搜索最近无冲突空位。
 */
export function findNonOverlappingCenter(engine: SkyNoteEngine, request: PlacementRequest): Point {
  const width = Math.max(80, request.width);
  const height = Math.max(60, request.height);
  const margin = Math.max(24, request.margin ?? 64);
  const preferred = request.preferredCenter;

  const existing = collectTopLevelBoxes(engine);
  if (existing.length === 0) {
    return { x: Math.round(preferred.x), y: Math.round(preferred.y) };
  }

  const isFree = (center: Point): boolean => {
    const rect = makeCenteredRect(center, width, height);
    return !existing.some((box) => rectsOverlap(rect, box, margin));
  };

  if (isFree(preferred)) {
    return { x: Math.round(preferred.x), y: Math.round(preferred.y) };
  }

  // 计算现有画布整体包围盒，生成协调对齐的高优先级候选点
  const union: RectBounds = {
    left: Math.min(...existing.map((b) => b.left)),
    top: Math.min(...existing.map((b) => b.top)),
    right: Math.max(...existing.map((b) => b.right)),
    bottom: Math.max(...existing.map((b) => b.bottom))
  };
  const unionCenterX = (union.left + union.right) / 2;
  const unionCenterY = (union.top + union.bottom) / 2;

  const candidates: Point[] = [
    // 1. 整体右侧（顶对齐 & 居中对齐）
    { x: union.right + margin + width / 2, y: union.top + height / 2 },
    { x: union.right + margin + width / 2, y: unionCenterY },
    // 2. 整体下方（左对齐 & 居中对齐）
    { x: union.left + width / 2, y: union.bottom + margin + height / 2 },
    { x: unionCenterX, y: union.bottom + margin + height / 2 },
    // 3. 整体左侧与上方
    { x: union.left - margin - width / 2, y: union.top + height / 2 },
    { x: unionCenterX, y: union.top - margin - height / 2 }
  ];

  // 也尝试紧邻距离视口中心最近的几个已有节点右侧与下方
  const nearBoxes = [...existing]
    .sort((a, b) => {
      const da = Math.hypot((a.left + a.right) / 2 - preferred.x, (a.top + a.bottom) / 2 - preferred.y);
      const db = Math.hypot((b.left + b.right) / 2 - preferred.x, (b.top + b.bottom) / 2 - preferred.y);
      return da - db;
    })
    .slice(0, 6);

  for (const box of nearBoxes) {
    candidates.push(
      { x: box.right + margin + width / 2, y: box.top + height / 2 },
      { x: box.left + width / 2, y: box.bottom + margin + height / 2 }
    );
  }

  // 优先选距离 preferredCenter 最近的无重叠对齐候选点
  const freeAligned = candidates
    .filter(isFree)
    .sort(
      (a, b) => Math.hypot(a.x - preferred.x, a.y - preferred.y) - Math.hypot(b.x - preferred.x, b.y - preferred.y)
    );

  if (freeAligned.length > 0) {
    const best = freeAligned[0]!;
    return { x: Math.round(best.x), y: Math.round(best.y) };
  }

  // 兜底：向外螺旋搜索，保证必定找到干净空位
  const stepX = width + margin;
  const stepY = height + margin;
  for (let ring = 1; ring <= 8; ring++) {
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        if (Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue;
        const pt = { x: preferred.x + dx * stepX, y: preferred.y + dy * stepY };
        if (isFree(pt)) {
          return { x: Math.round(pt.x), y: Math.round(pt.y) };
        }
      }
    }
  }

  return {
    x: Math.round(union.right + margin + width / 2),
    y: Math.round(union.top + height / 2)
  };
}
