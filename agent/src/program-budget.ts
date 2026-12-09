export const PROGRAM_WAIT_BUDGET_MS = 10 * 60_000;

export class ProgramBudget {
  private readonly activeUntil: number;
  private waited = 0;

  constructor(private readonly now: () => number, activeMs: number, private readonly waitBudgetMs = PROGRAM_WAIT_BUDGET_MS) {
    this.activeUntil = now() + activeMs;
  }

  get deadline(): number { return this.activeUntil + this.waited; }

  expired(): boolean { return this.now() >= this.deadline; }

  waitBudgetUsed(): boolean { return this.waited >= this.waitBudgetMs; }

  creditWait(ms: number): void { this.waited = Math.min(this.waitBudgetMs, this.waited + Math.max(0, ms)); }
}

export class PausableAbort {
  private readonly controller = new AbortController();
  private remaining: number;
  private startedAt: number | null = null;
  private paused = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(activeMs: number, private readonly reason: Error, private readonly now: () => number = Date.now) {
    this.remaining = Math.max(0, activeMs);
    this.arm();
  }

  get signal(): AbortSignal { return this.controller.signal; }

  private arm(): void {
    if (this.controller.signal.aborted || this.paused) return;
    if (this.remaining <= 0) {
      this.controller.abort(this.reason);

      return;
    }
    this.startedAt = this.now();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.startedAt = null;
      this.remaining = 0;
      this.controller.abort(this.reason);
    }, this.remaining);
    this.timer.unref?.();
  }

  setWaiting(waiting: boolean): void {
    if (this.controller.signal.aborted || this.paused === waiting) return;
    if (waiting) {
      if (this.startedAt !== null) this.remaining = Math.max(0, this.remaining - Math.max(0, this.now() - this.startedAt));
      this.startedAt = null;
      if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
      this.paused = true;

      return;
    }
    this.paused = false;
    this.arm();
  }

  dispose(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.startedAt = null;
  }
}
