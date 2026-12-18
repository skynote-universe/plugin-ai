/**
 * @file define-tool.ts
 * @description 统一声明式 AI 工具定义工厂：从单一参数规格派生 inputSchema 与运行时校验，强制 snake_case 命名。
 */

import { assertSnakeCaseKey, compileObjectSchema, validateByObjectSpec, type AIPropSpec } from './schema';
import type {
  AIToolExecutionContext,
  AIToolResult,
  AIToolStreamContext,
  AIToolValidationResult,
  CanvasAITool
} from '../types';

export interface DefineAIToolConfig {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly params: Readonly<Record<string, AIPropSpec>>;
  readonly anyOfRequired?: readonly (readonly string[])[];
  readonly requiresConfirmation?: boolean;
  describeConfirmation?: CanvasAITool['describeConfirmation'];
  /** 业务级补充校验（在 Schema 基础校验通过后执行） */
  validate?(args: Record<string, unknown>): AIToolValidationResult;
  readonly streamArrayKey?: string;
  readonly streamOptionKeys?: readonly string[];
  clearStream?(callId: string): void;
  onStreamArgs?(partialArgsJson: string, ctx: AIToolStreamContext): void;
  execute(args: Record<string, unknown>, ctx: AIToolExecutionContext): Promise<AIToolResult>;
}

export function defineAITool(config: DefineAIToolConfig): CanvasAITool {
  assertSnakeCaseKey(config.name, '工具名');
  if (config.streamArrayKey) {
    assertSnakeCaseKey(config.streamArrayKey, `工具 ${config.name} 的 streamArrayKey`);
  }
  for (const key of config.streamOptionKeys ?? []) {
    assertSnakeCaseKey(key, `工具 ${config.name} 的 streamOptionKeys`);
  }

  const inputSchema = compileObjectSchema(config.params, {
    anyOfRequired: config.anyOfRequired,
    validateNaming: true
  });

  return {
    name: config.name,
    description: config.description,
    readOnly: config.readOnly,
    inputSchema,
    ...(config.requiresConfirmation !== undefined ? { requiresConfirmation: config.requiresConfirmation } : {}),
    ...(config.describeConfirmation ? { describeConfirmation: config.describeConfirmation } : {}),
    ...(config.streamArrayKey ? { streamArrayKey: config.streamArrayKey } : {}),
    ...(config.streamOptionKeys ? { streamOptionKeys: config.streamOptionKeys } : {}),
    ...(config.clearStream ? { clearStream: config.clearStream } : {}),
    ...(config.onStreamArgs ? { onStreamArgs: config.onStreamArgs } : {}),
    validate(args: unknown): AIToolValidationResult {
      const baseCheck = validateByObjectSpec(config.params, args, {
        anyOfRequired: config.anyOfRequired
      });
      if (!baseCheck.ok) return baseCheck;
      return config.validate ? config.validate(args as Record<string, unknown>) : { ok: true };
    },
    execute: config.execute
  };
}
