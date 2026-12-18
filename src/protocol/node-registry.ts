/**
 * @file node-registry.ts
 * @description 统一节点语义注册表：管理节点视觉展示、属性生效矩阵、非常规布局行为提示，
 * 自动派生 System Prompt 静态节点目录、按需查询工具 get_node_type_spec 以及实例级动态布局标签。
 */

import type { SkyNoteEngine } from '@skynote/core';
import { defineAITool } from './define-tool';
import type { CanvasAITool } from '../types';

export type AINodeLayoutMode = 'free' | 'derived' | 'hybrid';

export interface AINodeViewLike {
  readonly id: string;
  readonly nodeType: string;
  readonly parentId?: string;
  readonly locked?: boolean;
  readonly layout?: { readonly type: string; readonly options?: Readonly<Record<string, unknown>> };
  readonly layoutState?: { readonly collapsed?: boolean };
  readonly [key: string]: unknown;
}

export interface AINodePropertyDoc {
  readonly name: string;
  readonly effect: string;
  readonly values?: string;
}

export interface AINodeDescriptor {
  /** 对应 CanvasDocument 节点类型（如 sticky / shape / frame / table / mindmap-topic） */
  readonly nodeType: string;
  /** 中文名称 */
  readonly label: string;
  /** 一句话视觉展示与适用场景说明（进入 System Prompt 目录） */
  readonly summary: string;
  /** 默认尺寸参考 */
  readonly defaultSize?: { readonly width: number; readonly height: number };
  /** 是否允许作为 parent_ref 容器 */
  readonly acceptsChildren?: boolean;
  /** 主文本槽位语义（如 正文 / 顶栏标题 / 图形标签 / 单元格） */
  readonly textSlot?: string;
  /** 布局控制模式：free(自由坐标) / derived(派生布局) / hybrid(可切换自动布局的容器) */
  readonly layoutMode?: AINodeLayoutMode;
  /** 创建与更新路由提示 */
  readonly createTools: readonly string[];
  readonly updateTools: readonly string[];
  /** 该节点实际生效的属性及视觉效果说明（供 get_node_type_spec 按需查询） */
  readonly properties?: readonly AINodePropertyDoc[];
  /** 非常规行为与布局特例提示（如派生布局禁改子坐标、折叠分支逻辑存在但不可见） */
  readonly behaviorHints?: readonly string[];
  /** 布局或文案避坑约束（如菱形文字宜短） */
  readonly constraints?: readonly string[];
  /** 可选只读摘要钩子：供 get_node_details / 选区快照输出节点特有状态与实例级约束 */
  describeNode?(node: AINodeViewLike): string | undefined;
}

/** 按 nodeType 确定性排序并生成一行式静态目录（保护前缀缓存） */
export function buildNodeCatalogPrompt(nodes: readonly AINodeDescriptor[]): string {
  if (nodes.length === 0) return '';
  const sorted = [...nodes].sort((a, b) => (a.nodeType < b.nodeType ? -1 : a.nodeType > b.nodeType ? 1 : 0));
  const lines = [
    '可用原生节点目录（创建与编辑优先对照，详细属性与行为约束可调用 get_node_type_spec）：',
    ...sorted.map((item) => {
      const tags: string[] = [];
      if (item.acceptsChildren) tags.push('支持 parent_ref 嵌套');
      if (item.layoutMode === 'derived') tags.push('派生布局，禁手动改子坐标');
      if (item.layoutMode === 'hybrid') tags.push('可开启自动布局');
      if (item.defaultSize) tags.push(`默认 ${item.defaultSize.width}x${item.defaultSize.height}`);
      const meta = tags.length > 0 ? `（${tags.join('；')}）` : '';
      const create = item.createTools.length > 0 ? ` | 创建: ${item.createTools.join('/')}` : '';
      const update = item.updateTools.length > 0 ? ` | 更新: ${item.updateTools.join('/')}` : '';
      return `- ${item.nodeType}(${item.label}): ${item.summary}${meta}${create}${update}`;
    })
  ];
  return lines.join('\n');
}

/** 格式化单个节点类型的详细规格说明，供 get_node_type_spec 返回 */
export function formatNodeTypeSpec(desc: AINodeDescriptor): string {
  const parts: string[] = [
    `## ${desc.nodeType}（${desc.label}）`,
    `- 展示与定位：${desc.summary}`,
    ...(desc.defaultSize ? [`- 默认尺寸：${desc.defaultSize.width}×${desc.defaultSize.height}`] : []),
    ...(desc.textSlot ? [`- 主文本槽位：${desc.textSlot}`] : []),
    ...(desc.acceptsChildren ? ['- 容器能力：支持作为 parent_ref 嵌套子节点'] : []),
    ...(desc.layoutMode ? [`- 布局模式：${desc.layoutMode}`] : []),
    `- 创建工具：${desc.createTools.join(', ') || '无'}`,
    `- 更新工具：${desc.updateTools.join(', ') || '无'}`
  ];
  if (desc.behaviorHints && desc.behaviorHints.length > 0) {
    parts.push('- 特殊行为与布局说明：');
    for (const hint of desc.behaviorHints) parts.push(`  * ${hint}`);
  }
  if (desc.constraints && desc.constraints.length > 0) {
    parts.push('- 使用约束：');
    for (const c of desc.constraints) parts.push(`  * ${c}`);
  }
  if (desc.properties && desc.properties.length > 0) {
    parts.push('- 生效属性：');
    for (const prop of desc.properties) {
      parts.push(`  * ${prop.name}: ${prop.effect}${prop.values ? `（可选值: ${prop.values}）` : ''}`);
    }
  }
  return parts.join('\n');
}

/** 创建按需查询节点规格的只读工具 */
export function createNodeTypeSpecTool(getNodes: () => readonly AINodeDescriptor[]): CanvasAITool {
  return defineAITool({
    name: 'get_node_type_spec',
    description:
      '按需查询已注册节点类型的详细属性说明、视觉展示效果、可用工具及非常规布局行为约束。省略 node_types 时列出全部类型概览。',
    readOnly: true,
    params: {
      node_types: {
        type: 'array',
        description: '需要查看详细属性与行为约束的节点类型列表（如 ["shape", "frame", "table"]）',
        items: { type: 'string', minLength: 1 },
        minItems: 1,
        maxItems: 20
      }
    },
    async execute(args) {
      const all = getNodes();
      const map = new Map(all.map((d) => [d.nodeType, d]));
      const requested = Array.isArray(args.node_types)
        ? (args.node_types as string[]).map((s) => s.trim()).filter(Boolean)
        : [];
      if (requested.length === 0) {
        if (all.length === 0) {
          return { status: 'ok', summary: '当前未注册节点语义目录。', totalCount: 0 };
        }
        return {
          status: 'ok',
          summary: buildNodeCatalogPrompt(all),
          totalCount: all.length
        };
      }

      const sections: string[] = [];
      const missing: string[] = [];
      for (const t of requested) {
        const found = map.get(t);
        if (found) sections.push(formatNodeTypeSpec(found));
        else missing.push(t);
      }
      if (sections.length === 0) {
        return {
          status: 'not_found',
          summary: `未找到节点类型规格：${missing.join(', ')}。当前已注册：${all.map((d) => d.nodeType).join(', ') || '无'}`
        };
      }
      const missingNote = missing.length > 0 ? `\n\n未注册类型：${missing.join(', ')}` : '';
      return {
        status: 'ok',
        summary: sections.join('\n\n') + missingNote,
        totalCount: sections.length
      };
    }
  });
}

/**
 * 动态提取单个节点实例的非常规布局/锁定/折叠约束标签。
 * 普通自由节点返回空字符串（零额外 Token 开销），仅在存在派生布局、锁定或折叠态时输出简短标注。
 */
export function describeNodeInstanceConstraints(
  engine: SkyNoteEngine,
  node: AINodeViewLike,
  descriptors?: ReadonlyMap<string, AINodeDescriptor>
): string {
  const tags: string[] = [];
  const nodes = engine.documentStore.getView().content.nodes;

  if (node.locked) {
    tags.push('locked=true[已锁定，不可移动/编辑]');
  }

  if (node.layout?.type) {
    const opts = node.layout.options;
    const dir = typeof opts?.direction === 'string' ? opts.direction : typeof opts?.structure === 'string' ? opts.structure : '';
    const gap = typeof opts?.gap === 'number' ? `,gap=${opts.gap}` : '';
    const detail = dir ? `(${dir}${gap})` : '';
    tags.push(`layout=${node.layout.type}${detail}[子节点坐标由布局自动派生]`);
  }

  if (node.layoutState?.collapsed) {
    tags.push('collapsed=true[子分支已折叠，视觉隐藏但逻辑保留]');
  }

  // 检查祖先是否存在自动布局或锁定
  let cursorId = node.parentId;
  const visited = new Set<string>([node.id]);
  let foundLayoutAncestor = false;
  let foundLockedAncestor = false;
  while (cursorId && !visited.has(cursorId)) {
    visited.add(cursorId);
    const parent = nodes[cursorId];
    if (!parent) break;
    if (!foundLayoutAncestor && parent.layout?.type) {
      foundLayoutAncestor = true;
      tags.push(`managed_by=${parent.id}(${parent.layout.type})[坐标由父布局自动计算，不可手动改x/y]`);
    }
    if (!foundLockedAncestor && parent.locked) {
      foundLockedAncestor = true;
      tags.push(`ancestor_locked=${parent.id}[祖先已锁定，不可移动]`);
    }
    cursorId = parent.parentId;
  }

  const custom = descriptors?.get(node.nodeType)?.describeNode?.(node);
  if (custom) tags.push(custom);

  return tags.length > 0 ? ` {${tags.join('; ')}}` : '';
}

/** 为核心基础节点生成默认节点语义描述符（按 engine.nodeTypes 自动过滤未注册类型） */
export function createBuiltinNodeDescriptors(engine: SkyNoteEngine): readonly AINodeDescriptor[] {
  const all: readonly AINodeDescriptor[] = [
    {
      nodeType: 'sticky',
      label: '便签',
      summary: '圆角便签卡片，带底色与内边距，适合头脑风暴要点与短卡片',
      defaultSize: { width: 190, height: 140 },
      textSlot: '正文',
      layoutMode: 'free',
      createTools: ['create_nodes_and_connectors', 'draw_sequence', 'create_structured_layout'],
      updateTools: ['update_nodes'],
      properties: [
        { name: 'text', effect: '便签正文内容' },
        { name: 'tone / palette', effect: '语义色板，自动配色与文字对比度' },
        { name: 'fill / stroke / radius / opacity', effect: '背景色、描边、圆角与透明度' },
        { name: 'font_size / font_weight / text_align / text_color', effect: '正文排版样式' }
      ],
      constraints: ['单张便签正文宜精简，避免超长段落导致溢出']
    },
    {
      nodeType: 'shape',
      label: '形状',
      summary: '几何图形（rectangle/ellipse/diamond/triangle/star），适合流程图节点与架构模块',
      defaultSize: { width: 170, height: 88 },
      textSlot: '图形居中标签',
      layoutMode: 'free',
      createTools: ['create_nodes_and_connectors', 'draw_sequence', 'create_structured_layout'],
      updateTools: ['update_nodes'],
      properties: [
        { name: 'geometry', effect: '形状轮廓', values: 'rectangle / ellipse / diamond / triangle / star' },
        { name: 'text', effect: '图形内部标签文字' },
        { name: 'tone / palette / fill / stroke / stroke_width / radius', effect: '图形外观样式' },
        { name: 'text_role / font_size / font_weight / text_color', effect: '标签排版样式' }
      ],
      constraints: ['diamond（菱形）与 triangle 有效文字区域远小于矩形，文字宜控制在简短词组或适当增大 width/height']
    },
    {
      nodeType: 'frame',
      label: '画框容器',
      summary: '带顶栏标题的分组容器，可包裹/嵌套子节点，用于分区、看板列与架构层',
      defaultSize: { width: 520, height: 340 },
      acceptsChildren: true,
      textSlot: '顶栏标题',
      layoutMode: 'hybrid',
      createTools: ['create_nodes_and_connectors', 'create_structured_layout', 'arrange_nodes(wrap-frame)'],
      updateTools: ['update_nodes', 'arrange_nodes(reparent)'],
      properties: [
        { name: 'text', effect: '显示在画框顶部的标题' },
        { name: 'fill / stroke / stroke_width / radius', effect: '画框底色、边框与圆角' }
      ],
      behaviorHints: [
        '自由画框内的子节点 x/y 为相对画框左上角的局部坐标',
        '若画框开启了自动布局（节点详情含 layout=...），其子节点位置由容器自动排布，手动修改子节点 x/y 会被覆盖'
      ]
    },
    {
      nodeType: 'free-text',
      label: '自由文本',
      summary: '无背景无边框的纯文本节点，适合画布大标题、章节标注与说明文字',
      defaultSize: { width: 240, height: 48 },
      textSlot: '纯文本正文',
      layoutMode: 'free',
      createTools: ['create_nodes_and_connectors', 'draw_sequence'],
      updateTools: ['update_nodes'],
      properties: [
        { name: 'text', effect: '文本内容' },
        { name: 'text_role', effect: '预设标题/正文字号字重', values: 'hero / heading / subheading / body / caption' },
        { name: 'font_size / font_weight / text_align / text_color', effect: '文本样式' }
      ],
      constraints: ['无边框填充语义，不应拿来做流程图步骤框']
    },
    {
      nodeType: 'web-link',
      label: '网页链接',
      summary: '网页链接卡片，展示标题与 URL，宿主支持卡片与原位预览态',
      defaultSize: { width: 260, height: 120 },
      textSlot: '链接标题',
      layoutMode: 'free',
      createTools: ['create_nodes_and_connectors', 'draw_sequence'],
      updateTools: ['update_nodes'],
      properties: [
        { name: 'text', effect: '链接卡片标题' },
        { name: 'url', effect: 'HTTP(S) 目标链接地址' }
      ],
      describeNode(node) {
        const url = (node as { webLink?: { url?: string; displayMode?: string } }).webLink?.url;
        const mode = (node as { webLink?: { displayMode?: string } }).webLink?.displayMode;
        const parts = [url ? `url=${url}` : '', mode ? `mode=${mode}` : ''].filter(Boolean);
        return parts.length > 0 ? parts.join(' ') : undefined;
      }
    }
  ];

  return all.filter((item) => engine.nodeTypes.has(item.nodeType));
}
