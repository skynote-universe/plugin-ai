/**
 * @file index.ts
 * @description @skynote/plugin-ai 统一公开导出入口（平台中立无头智能体客户端）
 */

export * from './types';
export * from './prompts/types';
export type { AIPromptBuilderOptions } from './prompts/builder';
export * from './memory-store';
export { DEFAULT_SYSTEM_PROMPT, estimateTokens } from './context';
export * from './openai-provider';
export * from './openai-responses-provider';
export type { AIDesignPaletteName, AIDesignTone, AITextRole } from './design-presets';
export * from './placement';
export { extractCompletedArrayObjects, extractCompletedTopLevelValue } from './partial-json-stream';
export type { StructuredLayoutKind } from './structured-layout-tool';
export * from './builtin-tools';
export * from './client';
