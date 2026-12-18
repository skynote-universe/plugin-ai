import type { AINodeDescriptor } from '../protocol/node-registry';
import type { CanvasAITool } from '../types';
export interface AIPromptModule {
  readonly id: string;
  readonly content: string;
  readonly order?: number;
  readonly version?: string;
}
export interface AICapability {
  readonly id: string;
  readonly name: string;
  readonly tools: readonly CanvasAITool[];
  readonly nodes?: readonly AINodeDescriptor[];
  readonly prompts?: readonly AIPromptModule[];
}
export interface AIPromptRunContext {
  readonly documentId: string;
  readonly sessionId?: string;
  readonly providerId: string;
  readonly signal: AbortSignal;
}
export interface AIResolvedPromptModule extends AIPromptModule {
  readonly source: 'builtin' | 'capability' | 'business';
  readonly capabilityId?: string;
  readonly enabled: boolean;
  readonly override?: 'append' | 'prepend' | 'replace' | 'disable';
}
export interface AIPromptContext extends AIPromptRunContext {
  readonly defaultPrompt: string;
  readonly prompt: string;
  readonly modules: readonly AIResolvedPromptModule[];
  readonly capabilities: readonly string[];
  readonly toolNames: readonly string[];
}
export interface AIPromptInspection {
  readonly content: string;
  readonly modules: readonly AIResolvedPromptModule[];
  readonly capabilities: readonly string[];
  readonly toolNames: readonly string[];
  readonly transformed: boolean;
  readonly estimatedTokens: number;
  readonly hash: string;
}
export interface AIPromptOverride {
  readonly mode: 'prepend' | 'append' | 'replace';
  readonly content: string;
}
export type AISystemPromptOptions = {
  readonly transform?: (context: AIPromptContext) => string | Promise<string>;
} & (
  | {
      readonly mode?: 'extend';
      readonly prepend?: string;
      readonly append?: string;
      readonly modules?: Readonly<Record<string, AIPromptOverride | false>>;
      readonly content?: never;
    }
  | {
      readonly mode: 'replace';
      readonly content: string;
      readonly prepend?: never;
      readonly append?: never;
      readonly modules?: never;
    }
);
export type AISystemPrompt = string | AISystemPromptOptions;
export type AIRuntimeContext = string | Readonly<Record<string, unknown>> | null | undefined;
export type AIRuntimeContextProvider = (context: AIPromptRunContext) => AIRuntimeContext | Promise<AIRuntimeContext>;
