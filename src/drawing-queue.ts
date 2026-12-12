/** 每轮共用一个时钟。首步同步执行，收到突发数据时仍保留步骤间隔。 */
export class DrawingQueue {
  private pending: (() => void)[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private last?: number;
  private wake?: () => void;
  private closed = false;
  private failure?: Error;
  constructor(
    private signal: AbortSignal,
    private delay: () => number
  ) {
    signal.addEventListener('abort', this.close, { once: true });
  }
  close = () => {
    this.closed = true;
    this.signal.removeEventListener('abort', this.close);
    clearTimeout(this.timer);
    this.pending.length = 0;
    this.wake?.();
  };
  enqueue(step: () => void) {
    if (this.closed || this.signal.aborted) return;
    this.pending.push(step);
    if (!this.timer) this.pump();
  }
  private pump() {
    this.timer = undefined;
    while (this.pending.length && !this.closed) {
      const base = this.delay();
      const interval = Math.min(base, Math.max(45, Math.round(1800 / this.pending.length)));
      const wait = this.last === undefined ? 0 : this.last + interval - Date.now();
      if (wait > 0) {
        this.timer = setTimeout(() => this.pump(), wait);
        return;
      }
      try {
        this.pending.shift()!();
        this.last = Date.now();
      } catch (error) {
        this.failure = error instanceof Error ? error : new Error(String(error));
        this.close();
        return;
      }
    }
    this.wake?.();
  }
  async drain() {
    if (this.pending.length)
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    this.wake = undefined;
    if (this.failure) throw this.failure;
  }
}
