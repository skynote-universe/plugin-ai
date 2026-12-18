/**
 * @file schema.ts
 * @description 零依赖轻量 AI 工具参数 Schema 描述符、JSON Schema 编译器与运行时校验器。
 * 统一强制 snake_case 键名、additionalProperties: false 与确定性键序（保护前缀缓存）。
 */

import type { AIToolValidationResult } from '../types';

export const SNAKE_CASE_KEY_RE = /^[a-z][a-z0-9_]*$/;

export interface AIStringPropSpec {
  readonly type: 'string';
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly required?: boolean;
}

export interface AINumberPropSpec {
  readonly type: 'number' | 'integer';
  readonly description?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly required?: boolean;
}

export interface AIBooleanPropSpec {
  readonly type: 'boolean';
  readonly description?: string;
  readonly required?: boolean;
}

export interface AIArrayPropSpec {
  readonly type: 'array';
  readonly description?: string;
  readonly items: AIPropSpec;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly required?: boolean;
}

export interface AIObjectPropSpec {
  readonly type: 'object';
  readonly description?: string;
  readonly properties: Readonly<Record<string, AIPropSpec>>;
  /** 若某数组子字段递归引用当前对象结构，指定该字段名以有限深度展开 */
  readonly selfRefKey?: string;
  /** 有限递归展开深度（默认 4） */
  readonly maxDepth?: number;
  /** 至少满足其中一组必填字段，如 [['node_ids'], ['connector_ids']] */
  readonly anyOfRequired?: readonly (readonly string[])[];
  readonly required?: boolean;
}

export type AIPropSpec = AIStringPropSpec | AINumberPropSpec | AIBooleanPropSpec | AIArrayPropSpec | AIObjectPropSpec;

export interface AIObjectCompileOptions {
  readonly anyOfRequired?: readonly (readonly string[])[];
  readonly validateNaming?: boolean;
}

export function assertSnakeCaseKey(key: string, context = '参数字段'): void {
  if (!SNAKE_CASE_KEY_RE.test(key)) {
    throw new Error(`${context} "${key}" 必须使用 snake_case 命名（^[a-z][a-z0-9_]*$）`);
  }
}

function compileProp(spec: AIPropSpec, path: string, validateNaming: boolean, depth: number): Record<string, unknown> {
  if (spec.type === 'string') {
    const out: Record<string, unknown> = { type: 'string' };
    if (spec.enum) out.enum = [...spec.enum];
    if (spec.minLength !== undefined) out.minLength = spec.minLength;
    if (spec.maxLength !== undefined) out.maxLength = spec.maxLength;
    if (spec.description) out.description = spec.description;
    return out;
  }
  if (spec.type === 'number' || spec.type === 'integer') {
    const out: Record<string, unknown> = { type: spec.type };
    if (spec.minimum !== undefined) out.minimum = spec.minimum;
    if (spec.maximum !== undefined) out.maximum = spec.maximum;
    if (spec.exclusiveMinimum !== undefined) out.exclusiveMinimum = spec.exclusiveMinimum;
    if (spec.description) out.description = spec.description;
    return out;
  }
  if (spec.type === 'boolean') {
    const out: Record<string, unknown> = { type: 'boolean' };
    if (spec.description) out.description = spec.description;
    return out;
  }
  if (spec.type === 'array') {
    const out: Record<string, unknown> = {
      type: 'array',
      items: compileProp(spec.items, `${path}[]`, validateNaming, depth)
    };
    if (spec.minItems !== undefined) out.minItems = spec.minItems;
    if (spec.maxItems !== undefined) out.maxItems = spec.maxItems;
    if (spec.description) out.description = spec.description;
    return out;
  }

  return compileObjectNode(spec as AIObjectPropSpec, path, validateNaming, depth);
}

function compileObjectNode(
  spec: AIObjectPropSpec,
  path: string,
  validateNaming: boolean,
  depth: number
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const keys = Object.keys(spec.properties);
  const maxDepth = spec.maxDepth ?? 4;

  for (const key of keys) {
    if (validateNaming) assertSnakeCaseKey(key, path ? `${path}.${key}` : key);
    const child = spec.properties[key]!;
    if (child.required) required.push(key);

    if (spec.selfRefKey && key === spec.selfRefKey && child.type === 'array') {
      if (depth < maxDepth) {
        const nextItems = compileObjectNode(spec, `${path}.${key}[]`, validateNaming, depth + 1);
        const arrOut: Record<string, unknown> = { type: 'array', items: nextItems };
        if (child.minItems !== undefined) arrOut.minItems = child.minItems;
        if (child.maxItems !== undefined) arrOut.maxItems = child.maxItems;
        if (child.description) arrOut.description = child.description;
        properties[key] = arrOut;
      } else {
        // 到达展开深度上限，保留基础对象数组声明
        const leafProperties: Record<string, unknown> = {};
        const leafRequired: string[] = [];
        for (const k of keys) {
          if (k === spec.selfRefKey) continue;
          const leafChild = spec.properties[k]!;
          if (leafChild.required) leafRequired.push(k);
          leafProperties[k] = compileProp(leafChild, `${path}.${key}[].${k}`, validateNaming, depth + 1);
        }
        const leafObj: Record<string, unknown> = {
          type: 'object',
          properties: leafProperties,
          additionalProperties: false
        };
        if (leafRequired.length > 0) leafObj.required = leafRequired;
        const arrOut: Record<string, unknown> = { type: 'array', items: leafObj };
        if (child.minItems !== undefined) arrOut.minItems = child.minItems;
        if (child.maxItems !== undefined) arrOut.maxItems = child.maxItems;
        if (child.description) arrOut.description = child.description;
        properties[key] = arrOut;
      }
      continue;
    }

    properties[key] = compileProp(child, path ? `${path}.${key}` : key, validateNaming, depth);
  }

  const out: Record<string, unknown> = {
    type: 'object',
    properties,
    additionalProperties: false
  };
  if (spec.description) out.description = spec.description;
  if (required.length > 0) out.required = required;
  if (spec.anyOfRequired && spec.anyOfRequired.length > 0) {
    out.anyOf = spec.anyOfRequired.map((group) => ({ required: [...group] }));
  }
  return out;
}

export function compileObjectSchema(
  properties: Readonly<Record<string, AIPropSpec>>,
  options?: AIObjectCompileOptions
): Readonly<Record<string, unknown>> {
  return compileObjectNode(
    {
      type: 'object',
      properties,
      anyOfRequired: options?.anyOfRequired
    },
    '',
    options?.validateNaming ?? true,
    0
  );
}

function validateValue(spec: AIPropSpec, value: unknown, path: string): string | null {
  if (spec.type === 'string') {
    if (typeof value !== 'string') return `${path} 必须为字符串`;
    if (spec.minLength !== undefined && value.length < spec.minLength) {
      return `${path} 长度不能少于 ${spec.minLength}`;
    }
    if (spec.maxLength !== undefined && value.length > spec.maxLength) {
      return `${path} 长度不能超过 ${spec.maxLength}`;
    }
    if (spec.enum && !spec.enum.includes(value)) {
      return `${path} 必须为 ${spec.enum.join(' / ')} 之一`;
    }
    return null;
  }

  if (spec.type === 'number' || spec.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return `${path} 必须为有效数字`;
    if (spec.type === 'integer' && !Number.isInteger(value)) return `${path} 必须为整数`;
    if (spec.minimum !== undefined && value < spec.minimum) return `${path} 不能小于 ${spec.minimum}`;
    if (spec.exclusiveMinimum !== undefined && value <= spec.exclusiveMinimum) {
      return `${path} 必须大于 ${spec.exclusiveMinimum}`;
    }
    if (spec.maximum !== undefined && value > spec.maximum) return `${path} 不能大于 ${spec.maximum}`;
    return null;
  }

  if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') return `${path} 必须为布尔值`;
    return null;
  }

  if (spec.type === 'array') {
    if (!Array.isArray(value)) return `${path} 必须为数组`;
    if (spec.minItems !== undefined && value.length < spec.minItems) {
      return `${path} 至少需要 ${spec.minItems} 项`;
    }
    if (spec.maxItems !== undefined && value.length > spec.maxItems) {
      return `${path} 最多允许 ${spec.maxItems} 项`;
    }
    for (let i = 0; i < value.length; i++) {
      const err = validateValue(spec.items, value[i], `${path}[${i}]`);
      if (err) return err;
    }
    return null;
  }

  return validateObjectNode(spec as AIObjectPropSpec, value, path);
}

function validateObjectNode(spec: AIObjectPropSpec, value: unknown, path: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return path ? `${path} 必须为对象` : '参数必须为对象';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!Object.hasOwn(spec.properties, key)) {
      const loc = path ? `${path}.${key}` : key;
      return `不支持的参数字段 "${loc}"`;
    }
  }
  for (const [key, child] of Object.entries(spec.properties)) {
    const val = obj[key];
    const loc = path ? `${path}.${key}` : key;
    if (val === undefined) {
      if (child.required) return `缺少必填参数 "${loc}"`;
      continue;
    }
    if (spec.selfRefKey && key === spec.selfRefKey && child.type === 'array') {
      if (!Array.isArray(val)) return `${loc} 必须为数组`;
      if (child.minItems !== undefined && val.length < child.minItems) {
        return `${loc} 至少需要 ${child.minItems} 项`;
      }
      if (child.maxItems !== undefined && val.length > child.maxItems) {
        return `${loc} 最多允许 ${child.maxItems} 项`;
      }
      for (let i = 0; i < val.length; i++) {
        const err = validateObjectNode(spec, val[i], `${loc}[${i}]`);
        if (err) return err;
      }
      continue;
    }
    const err = validateValue(child, val, loc);
    if (err) return err;
  }

  if (spec.anyOfRequired && spec.anyOfRequired.length > 0) {
    const satisfied = spec.anyOfRequired.some((group) => group.every((k) => obj[k] !== undefined));
    if (!satisfied) {
      const groups = spec.anyOfRequired.map((g) => g.join(' + ')).join(' 或 ');
      return `${path ? `${path} ` : ''}至少需要提供 ${groups}`;
    }
  }
  return null;
}

export function validateByObjectSpec(
  properties: Readonly<Record<string, AIPropSpec>>,
  value: unknown,
  options?: Pick<AIObjectCompileOptions, 'anyOfRequired'>
): AIToolValidationResult {
  const err = validateObjectNode(
    {
      type: 'object',
      properties,
      anyOfRequired: options?.anyOfRequired
    },
    value,
    ''
  );
  return err ? { ok: false, reason: err } : { ok: true };
}
