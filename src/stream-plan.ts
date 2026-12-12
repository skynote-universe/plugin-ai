import type { DrawingQueue } from './drawing-queue';
import { StreamArrayReader, extractCompletedTopLevelValue } from './partial-json-stream';
import type { AIRunBudgets, AIProviderResponse, CanvasAITool } from './types';

// 同一响应只预执行首个无审批工具，后续调用必须等前序回执。
export class StreamPlan {
  private first?: string;
  private tool?: CanvasAITool;
  private reader?: StreamArrayReader;
  private options?: Record<string, unknown>;
  private readonly scheduled: string[] = [];
  private readonly completed: Record<string, unknown>[] = [];
  constructor(
    private readonly budgets: AIRunBudgets,
    private readonly runId: string,
    private readonly queue: DrawingQueue,
    private readonly streams: Map<string, CanvasAITool>,
    private readonly commit: (id: string, fn: () => readonly string[]) => readonly string[]
  ) {}
  get pending() {
    return this.scheduled.length > 0;
  }
  accept(id: string, tool: CanvasAITool | undefined, json: string | undefined) {
    this.first ??= id;
    if (
      id !== this.first ||
      !tool?.onStreamArgs ||
      !tool.streamArrayKey ||
      tool.requiresConfirmation ||
      tool.describeConfirmation ||
      !json ||
      json.length > this.budgets.maxToolArgsChars
    )
      return;
    if (this.tool && this.tool !== tool) throw new Error('流式工具发生变化');
    this.tool = tool;
    this.reader ??= new StreamArrayReader(tool.streamArrayKey);
    this.streams.set(id, tool);
    for (const item of this.reader.read(json)) {
      if (this.scheduled.length >= this.budgets.maxStagedNodes) break;
      if (!this.options) {
        this.options = this.reader.header(json);
        for (const key of tool.streamOptionKeys ?? []) this.options[key] = extractCompletedTopLevelValue(json, key);
      }
      this.scheduled.push(signature(item));
      this.queue.enqueue(() => {
        const completed = this.completed;
        const size = completed.push(item);
        tool.onStreamArgs!(json, {
          runId: this.runId,
          toolCallId: id,
          completedView: completed,
          get completed() {
            return completed.slice(0, size);
          },
          commitImmediate: (fn) => this.commit(id, fn)
        });
      });
    }
  }
  verify(response: AIProviderResponse) {
    if (!this.pending) return;
    const call = response.toolCalls[0];
    const key = this.tool?.streamArrayKey;
    if (
      !key ||
      !call ||
      call.id !== this.first ||
      call.name !== this.tool?.name ||
      call.argumentsJson.length > this.budgets.maxToolArgsChars
    )
      throw new Error('流式调用与最终结果不一致');
    const final = JSON.parse(call.argumentsJson);
    for (const [name, value] of Object.entries(this.options ?? {})) {
      if (signature(value) !== signature(final?.[name])) throw new Error('流式绘制参数与最终结果不一致：' + name);
    }
    const items = final?.[key];
    if (!Array.isArray(items) || this.scheduled.some((item, i) => signature(items[i]) !== item))
      throw new Error('流式步骤与最终参数不一致');
  }
}

// 同一对象的属性顺序可随模型适配器变化，数组顺序则不能变化。
function signature(value: unknown) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]])
        )
      : v
  );
}
