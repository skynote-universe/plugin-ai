import {
  buildNodeCatalogPrompt,
  createNodeTypeSpecTool,
  type AINodeDescriptor
} from '../protocol/node-registry';
import type { CanvasAITool } from '../types';
import { builtinModules } from './defaults';
import type {
  AICapability,
  AIPromptInspection,
  AIPromptRunContext,
  AIResolvedPromptModule,
  AISystemPrompt,
  AIPromptOverride
} from './types';

export interface AIPromptBuilderOptions {
  readonly tools?: readonly CanvasAITool[];
  readonly nodes?: readonly AINodeDescriptor[];
  readonly capabilities?: readonly AICapability[];
  readonly liveCommit?: boolean;
}
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function checkId(ids: Set<string>, id: string, kind: string) {
  if (typeof id !== 'string' || !id.trim() || ids.has(id)) throw new Error(kind + ' 为空或重复 ' + id);
  ids.add(id);
}

export function resolveAICapabilities(options: AIPromptBuilderOptions) {
  const capabilities = new Set<string>();
  const tools = [...(options.tools ?? [])];
  const nodeMap = new Map<string, AINodeDescriptor>();
  for (const node of options.nodes ?? []) {
    if (node.nodeType.trim()) nodeMap.set(node.nodeType.trim(), node);
  }
  const custom: AIResolvedPromptModule[] = [];
  for (const cap of options.capabilities ?? []) {
    checkId(capabilities, cap.id, 'AI 能力 ID');
    tools.push(...cap.tools);
    for (const node of cap.nodes ?? []) {
      if (node.nodeType.trim()) nodeMap.set(node.nodeType.trim(), node);
    }
    for (const mod of cap.prompts ?? []) {
      if (typeof mod.content !== 'string' || !Number.isFinite(mod.order ?? 0))
        throw new Error('无效提示词模块 ' + mod.id);
      custom.push({ ...mod, source: 'capability', capabilityId: cap.id, enabled: true });
    }
  }
  const resolvedNodes = Object.freeze([...nodeMap.values()].sort((a, b) => compare(a.nodeType, b.nodeType)));
  const names = new Set<string>();
  for (const tool of tools) checkId(names, tool.name, 'AI 工具名');
  if (resolvedNodes.length > 0 && !names.has('get_node_type_spec')) {
    const specTool = createNodeTypeSpecTool(() => resolvedNodes);
    tools.push(specTool);
    names.add(specTool.name);
  }
  custom.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || compare(a.id, b.id));
  const modules: AIResolvedPromptModule[] = builtinModules(names, !!options.liveCommit).map((m) => ({
    ...m,
    source: 'builtin',
    enabled: true
  }));
  if (resolvedNodes.length > 0) {
    modules.push({
      id: 'canvas.nodeCatalog',
      version: '1',
      content: buildNodeCatalogPrompt(resolvedNodes),
      source: 'builtin',
      enabled: true
    });
  }
  modules.push(...custom);
  const ids = new Set(['business.prepend', 'business.append', 'business.replace', 'identity']);
  for (const mod of modules) checkId(ids, mod.id, '提示词模块 ID');
  return {
    tools,
    nodes: resolvedNodes,
    nodeMap: nodeMap as ReadonlyMap<string, AINodeDescriptor>,
    modules,
    capabilities: Object.freeze([...capabilities].sort()),
    toolNames: Object.freeze([...names].sort())
  };
}

function join(modules: readonly AIResolvedPromptModule[]) {
  return modules
    .filter((m) => m.enabled && m.content)
    .map((m) => m.content)
    .join('\n');
}

function applyOverride(mod: AIResolvedPromptModule, override?: AIPromptOverride | false): AIResolvedPromptModule {
  if (override === undefined) return mod;
  if (override === false) return { ...mod, enabled: false, override: 'disable' };
  if (!override || !['replace', 'prepend', 'append'].includes(override.mode) || typeof override.content !== 'string')
    throw new Error('无效提示词覆盖 ' + mod.id);
  const content =
    override.mode === 'replace'
      ? override.content
      : override.mode === 'prepend'
        ? override.content + '\n' + mod.content
        : mod.content + '\n' + override.content;
  return { ...mod, content, override: override.mode };
}

// 非加密指纹，仅用于对比两次组装的文本。
function fingerprint(content: string) {
  let h = 2166136261;
  for (let i = 0; i < content.length; i++) h = Math.imul(h ^ content.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** 编译静态模块和覆盖策略。每轮只运行一次可选的异步 transform。 */
export function compileSystemPrompt(resolved: ReturnType<typeof resolveAICapabilities>, config?: AISystemPrompt) {
  const options = typeof config === 'string' ? { mode: 'replace' as const, content: config } : (config ?? {});
  const { capabilities, toolNames } = resolved;
  const defaultPrompt = join(resolved.modules);
  const modules: AIResolvedPromptModule[] = [];
  const business = (id: string, content: string) => {
    if (typeof content !== 'string') throw new Error('提示词必须为字符串 ' + id);
    modules.push({ id: 'business.' + id, content, source: 'business', enabled: true });
  };
  if (options.mode === 'replace') {
    if (options.prepend !== undefined || options.append !== undefined || options.modules !== undefined)
      throw new Error('完整替换不能与模块覆盖、前置或追加同时使用');
    business('replace', options.content);
  } else {
    if (options.content !== undefined || (options.mode !== undefined && options.mode !== 'extend'))
      throw new Error('完整替换请指定 mode 为 replace');
    if (options.prepend !== undefined) business('prepend', options.prepend);
    const overrides = new Map(Object.entries(options.modules ?? {}));
    if (overrides.has('identity')) {
      if (overrides.has('core.identity')) throw new Error('身份模块重复配置');
      overrides.set('core.identity', overrides.get('identity')!);
      overrides.delete('identity');
    }
    for (const mod of resolved.modules) {
      modules.push(applyOverride(mod, overrides.get(mod.id)));
      overrides.delete(mod.id);
    }
    for (const [id, value] of overrides) if (value !== false) throw new Error('提示词模块未注册或不可用 ' + id);
    if (options.append !== undefined) business('append', options.append);
  }
  const prompt = join(modules);
  const transform = options.transform;
  modules.forEach((m) => Object.freeze(m));
  Object.freeze(modules);
  const inspect = (content: string): AIPromptInspection => {
    if (typeof content !== 'string') throw new Error('提示词处理函数必须返回字符串');
    return Object.freeze({
      content,
      modules,
      capabilities,
      toolNames,
      transformed: !!transform,
      estimatedTokens: Math.ceil(content.length / 2.5),
      hash: fingerprint(content)
    });
  };
  const cached = transform ? undefined : inspect(prompt);
  return async (run: AIPromptRunContext): Promise<AIPromptInspection> => {
    run.signal.throwIfAborted();
    if (cached) return cached;
    const content = await transform!({ ...run, defaultPrompt, prompt, modules, capabilities, toolNames });
    run.signal.throwIfAborted();
    return inspect(content);
  };
}
