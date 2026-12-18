import type { AICanvasPort, AIErrorInfo } from '../types';
import type { AIPlanBuffer } from './staging';
import type { RunTimeout } from './run-timeout';

/** 暂存宿主支持整批提交或逐步回放。每次成功后立即记账，后续失败也保留已完成的步骤。 */
export async function applyDeferredPlan(options: {
  canvas: AICanvasPort;
  plan: AIPlanBuffer;
  groupId: string;
  delay: number;
  signal: AbortSignal;
  deadline: RunTimeout;
  record: (ids: readonly string[], entry: string | undefined, progressive: boolean) => void;
}): Promise<AIErrorInfo | undefined> {
  const { canvas, plan, groupId, delay, signal, deadline, record } = options;
  const conflict = (message: string): AIErrorInfo => ({ code: 'canvas_conflict', message, retryable: true });
  const initial = canvas.verifyPreconditions(plan.getAllPreconditions());
  if (!initial.ok) return conflict('提交前检测到画布冲突：' + initial.conflicts.join('；'));
  const steps = delay > 0 ? plan.createProgressiveSteps(canvas) : [];
  const progressive = steps.length > 1;
  const commits = progressive ? steps : [() => plan.applyAll()];
  const interval = computeAdaptiveStepDelay(delay, commits.length);

  for (const [index, step] of commits.entries()) {
    if (index) await sleepWithAbort(interval, signal);
    deadline.check();
    signal.throwIfAborted();
    if (!canvas.isEditable()) return conflict('画布当前不可编辑，已取消本次提交');

    const result = canvas.commitBatch('AI 画布助手', step, progressive ? { groupId } : undefined);
    if (!result.ok) return conflict(result.reason);
    record(result.nodeIds, result.historyEntryId, progressive);
  }
}
/**
 * 根据总步骤数自适应计算每步渐进绘制延迟：
 * - 少量步骤（<=6）：保持基准节奏（如 180ms），逐个清晰显现；
 * - 大量步骤（>6）：按总时长约 1.8s 线性收紧，最低不低于 55ms，避免拖沓或一闪而过。
 */
function computeAdaptiveStepDelay(baseMs: number, totalSteps: number): number {
  if (baseMs <= 0 || totalSteps <= 1) return 0;
  if (totalSteps <= 6) return baseMs;
  return Math.max(55, Math.min(baseMs, Math.round(1800 / totalSteps)));
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
