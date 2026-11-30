/**
 * Limits on how much a page with many scenes may do at once: how many models load together, and how many WebGL
 * contexts stay alive. Browsers drop the oldest context past about 16 per page, and on a small device far fewer
 * fit in memory, so the page keeps its own, lower limit and decides which scene goes back to its poster.
 */

/** Runs at most `limit` tasks at once, the rest in the order they were queued. */
export class LoadQueue {
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running >= this.limit) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#running += 1;
    try {
      return await task();
    } finally {
      this.#running -= 1;
      this.#waiting.shift()?.();
    }
  }
}

/** Live WebGL contexts per page: 4, or 2 on a device that reports 4 GB of memory or less. */
export function contextLimit(deviceMemory: number | undefined): number {
  return deviceMemory !== undefined && deviceMemory <= 4 ? 2 : 4;
}

/** The scenes holding a WebGL context. Making room evicts the one seen longest ago. */
export class ContextPool<T> {
  readonly #live = new Set<T>();

  /** `lastSeen` is when a scene was last on screen (Infinity while it is); `evict` sends it back to its poster. */
  constructor(
    readonly limit: number,
    private readonly lastSeen: (item: T) => number,
    private readonly evict: (item: T) => void,
  ) {}

  get size(): number {
    return this.#live.size;
  }

  /** Takes a context for `item`, evicting others first if the page is at its limit. */
  acquire(item: T): void {
    this.#live.delete(item);
    while (this.#live.size >= this.limit) {
      let oldest: T | undefined;
      for (const other of this.#live) {
        if (oldest === undefined || this.lastSeen(other) < this.lastSeen(oldest)) oldest = other;
      }
      this.#live.delete(oldest!);
      this.evict(oldest!);
    }
    this.#live.add(item);
  }

  release(item: T): void {
    this.#live.delete(item);
  }
}
