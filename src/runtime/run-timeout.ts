import type { AIRunBudgets } from '../types';

type Wait = 'model' | 'tool' | 'approval' | 'other';

// 总时限只排除审批。进度更新仅移动空闲截止时间，不为每个流式片段重建定时器。
export class RunTimeout {
  private timer?: ReturnType<typeof setTimeout>;
  private mode: Wait = 'other';
  private pausedAt?: number;
  private idleAt = Infinity;
  private endAt: number;
  private closed = false;

  constructor(
    private budgets: AIRunBudgets,
    private now: () => number,
    private expire: (reason: 'model' | 'tool' | 'total', ms: number) => void
  ) {
    this.endAt = now() + budgets.maxRunDurationMs;
    this.schedule();
  }

  enter(mode: Wait) {
    if (this.closed) return;
    const now = this.now();
    if (this.pausedAt !== undefined) {
      this.endAt += now - this.pausedAt;
      this.pausedAt = undefined;
    } else if (this.check()) return;
    this.mode = mode;
    clearTimeout(this.timer);
    this.idleAt = Infinity;
    if (mode === 'approval') {
      this.pausedAt = now;
      return;
    }
    this.progress();
    this.schedule();
  }

  progress() {
    if (this.closed || this.pausedAt !== undefined || this.check()) return;
    if (this.mode === 'model') this.idleAt = this.now() + this.budgets.modelIdleTimeoutMs;
    if (this.mode === 'tool') this.idleAt = this.now() + this.budgets.toolIdleTimeoutMs;
  }

  // 主线程忙或标签页后台节流时，异步回调可能先于定时器恢复。
  check() {
    if (this.closed || this.pausedAt !== undefined || this.now() < Math.min(this.endAt, this.idleAt)) return false;
    this.close();
    if (this.endAt <= this.idleAt) this.expire('total', this.budgets.maxRunDurationMs);
    else if (this.mode === 'model') this.expire('model', this.budgets.modelIdleTimeoutMs);
    else this.expire('tool', this.budgets.toolIdleTimeoutMs);
    return true;
  }

  private schedule() {
    if (this.closed) return;
    this.timer = setTimeout(
      () => {
        if (!this.check()) this.schedule();
      },
      Math.max(1, Math.min(this.endAt, this.idleAt) - this.now())
    );
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

// 第三方 Provider 或工具可能忽略 signal。取消后立即释放调用方并忽略迟到的结果。
export async function waitForResult<T>(signal: AbortSignal, work: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([
      cancelled,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work();
      })
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
