/**
 * @file partial-json-stream.ts
 * @description 零依赖流式部分 JSON 状态机解析器（平台中立纯函数）：
 * 用于在 SSE 流式传输大型工具参数期间，实时提取尚未闭合的 JSON 中已经完整闭合的数组对象与顶层标量/对象字段，
 * 支撑 AI 边输出参数边在画布上逐个节点/逐笔实时绘制。
 */

/** 在部分 JSON 字符串中查找顶层属性 `"key":` 后的值起始索引；未找到返回 -1 */
function findTopLevelPropertyValueStart(json: string, key: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let i = 0;
  const len = json.length;

  while (i < len) {
    const ch = json[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '{' || ch === '[') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth -= 1;
      i += 1;
      continue;
    }

    // 仅在顶层对象 (depth === 1) 匹配键名
    if (depth === 1 && ch === '"') {
      const start = i + 1;
      let end = start;
      let esc = false;
      while (end < len) {
        const c = json[end]!;
        if (esc) {
          esc = false;
        } else if (c === '\\') {
          esc = true;
        } else if (c === '"') {
          break;
        }
        end += 1;
      }
      if (end >= len) return -1;
      const foundKey = json.slice(start, end);
      let cursor = end + 1;
      while (cursor < len && /\s/.test(json[cursor]!)) cursor += 1;
      if (cursor < len && json[cursor] === ':') {
        cursor += 1;
        while (cursor < len && /\s/.test(json[cursor]!)) cursor += 1;
        if (foundKey === key) {
          return cursor < len ? cursor : -1;
        }
      }
      i = end + 1;
      continue;
    }

    i += 1;
  }

  return -1;
}

/** 每次输入累计参数，只消费上次游标之后的字符。每个工具调用独享扫描状态。 */
export class StreamArrayReader {
  private offset = 0;
  private depth = 0;
  private quote = -1;
  private escaped = false;
  private keyState: 'none' | 'colon' | 'value' = 'none';
  private inside = false;
  private arrayStart = -1;
  /** 数组前的完整顶层字段可在首步恢复，无需等待整包。 */
  header(json: string): Record<string, unknown> {
    const fields = JSON.parse(json.slice(0, this.arrayStart) + '[]}');
    delete fields[this.key];
    return fields;
  }
  private start = -1;
  private finished = false;
  constructor(private readonly key: string) {}
  read(json: string): Record<string, unknown>[] {
    const added: Record<string, unknown>[] = [];
    if (json.length < this.offset) throw new Error('流式参数发生回退');
    while (!this.finished && this.offset < json.length) {
      const i = this.offset++;
      const ch = json[i];
      if (this.quote >= 0) {
        if (this.escaped) this.escaped = false;
        else if (ch === '\\') this.escaped = true;
        else if (ch === '"') {
          if (this.depth === 1 && json.slice(this.quote + 1, i) === this.key) this.keyState = 'colon';
          this.quote = -1;
        }
        continue;
      }
      if (this.keyState !== 'none') {
        if (/\s/.test(ch)) continue;
        if (this.keyState === 'colon' && ch === ':') {
          this.keyState = 'value';
          continue;
        }
        if (this.keyState === 'value' && ch === '[') {
          this.inside = true;
          this.arrayStart = i;
        }
        this.keyState = 'none';
      }
      if (ch === '"') {
        this.quote = i;
        continue;
      }
      if (ch === '{' || ch === '[') {
        if (this.inside && this.depth === 2 && ch === '{') this.start = i;
        this.depth++;
      } else if (ch === '}' || ch === ']') {
        this.depth--;
        if (this.inside && this.depth === 1) {
          this.finished = true;
          break;
        }
        if (this.inside && this.depth === 2 && this.start >= 0 && ch === '}') {
          try {
            const item: unknown = JSON.parse(json.slice(this.start, i + 1));
            if (item && typeof item === 'object' && !Array.isArray(item)) added.push(item as Record<string, unknown>);
          } catch {
            /* 无效片段交给最终参数校验处理 */
          }
          this.start = -1;
        }
      }
    }
    return added;
  }
}

export function extractCompletedArrayObjects(partialJson: string, arrayKey: string): Record<string, unknown>[] {
  return new StreamArrayReader(arrayKey).read(partialJson);
}
/**
 * 从未闭合的流式 JSON 中提取某个已完整闭合的顶层字段值（字符串、数字、布尔或小对象如 origin）。
 */
export function extractCompletedTopLevelValue(partialJson: string, key: string): unknown {
  const start = findTopLevelPropertyValueStart(partialJson, key);
  if (start < 0) return undefined;

  const first = partialJson[start]!;
  const len = partialJson.length;

  if (first === '"') {
    let i = start + 1;
    let esc = false;
    while (i < len) {
      const c = partialJson[i]!;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') {
        try {
          return JSON.parse(partialJson.slice(start, i + 1)) as unknown;
        } catch {
          return undefined;
        }
      }
      i += 1;
    }
    return undefined;
  }

  if (first === '{' || first === '[') {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < len; i += 1) {
      const c = partialJson[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth += 1;
      else if (c === '}' || c === ']') {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(partialJson.slice(start, i + 1)) as unknown;
          } catch {
            return undefined;
          }
        }
      }
    }
    return undefined;
  }

  // 原始字面量（数字 / true / false / null），需见到后续分隔符才确认已完整输出
  let end = start;
  while (end < len && !/[\s,}\]]/.test(partialJson[end]!)) end += 1;
  if (end >= len) return undefined;
  try {
    return JSON.parse(partialJson.slice(start, end)) as unknown;
  } catch {
    return undefined;
  }
}
