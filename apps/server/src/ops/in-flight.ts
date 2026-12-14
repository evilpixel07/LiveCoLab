/**
 * Counts work in progress (operations received and not yet acknowledged), so a shutdown can wait
 * for it before closing (ARCHITECTURE.md section 13).
 */
export class InFlight {
  private count = 0;
  private waiters: (() => void)[] = [];

  get size(): number {
    return this.count;
  }

  /** Counts `work` until it settles, whether it succeeds or fails. */
  track(work: Promise<unknown>): void {
    this.count += 1;
    const done = () => {
      this.count -= 1;
      if (this.count === 0) for (const wake of this.waiters.splice(0)) wake();
    };
    work.then(done, done);
  }

  /** Resolves `true` once nothing is in flight, or `false` if work remains after `timeoutMs`. */
  idle(timeoutMs: number): Promise<boolean> {
    if (this.count === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}
