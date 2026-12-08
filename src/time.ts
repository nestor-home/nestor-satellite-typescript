/** Waiting: a pause that a signal cuts short, and the growing delay between attempts. */

/** The delay between attempts: it doubles up to its longest, and starts over after a success. */
export class Backoff {
  private delay: number;

  constructor(private readonly bounds: readonly [number, number]) {
    this.delay = bounds[0];
  }

  /** The delay the next `wait` sleeps, in milliseconds. */
  get ms(): number {
    return this.delay;
  }

  /** It worked: the next delay is the shortest. */
  reset(): void {
    this.delay = this.bounds[0];
  }

  /** It failed again: the next delay doubles, up to the longest. */
  grow(): void {
    this.delay = Math.min(this.delay * 2, this.bounds[1]);
  }

  /** Sleep the current delay; `false` when `signal` aborted meanwhile. */
  async wait(signal?: AbortSignal): Promise<boolean> {
    try {
      await sleep(this.delay, signal);
      return true;
    } catch {
      return false;
    }
  }
}

/** Waits `ms`; rejects with the signal's reason when it aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    const aborted = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", aborted, { once: true });
  });
}
