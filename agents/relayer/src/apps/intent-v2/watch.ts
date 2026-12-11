/** One order waiting on gas. */
export interface Watched {
  /**
   * Relay it if it may go at this gas price.
   *
   * @param gasPrice What a transaction pays per gas now, wei.
   * @returns Whether it no longer needs watching — relayed, or found already done.
   */
  attempt(gasPrice: bigint): Promise<boolean>;
}

export interface WatcherDeps {
  /** @returns What a transaction pays per gas now — base fee plus tip, wei. */
  price(): Promise<bigint>;
  /** How often to look, ms — about a block. */
  intervalMs: number;
  /** Where a failed look is reported. */
  warn(message: string): void;
}

/**
 * Re-checks orders waiting on gas every block, so one goes the first block it may rather than at its
 * next backoff retry — dips in a spike last minutes, and retries an hour apart miss them. The
 * engine's job stays the source of truth: it retries on its own schedule, and after a restart puts
 * the order back here on its next attempt.
 *
 * @param deps The price source, the interval and the logger.
 * @returns The watcher.
 */
export function createWatcher(deps: WatcherDeps) {
  const watched = new Map<string, Watched>();
  let timer: NodeJS.Timeout | undefined;

  /** One look: price once, then try every order in turn. */
  async function tick(): Promise<void> {
    if (watched.size === 0) return;
    const gasPrice = await deps.price();
    for (const [key, w] of [...watched]) {
      try {
        if (await w.attempt(gasPrice)) watched.delete(key);
      } catch (e) {
        deps.warn(`${key}: ${(e as Error).message}`);
      }
    }
  }

  /** Look, then schedule the next look once this one is done — looks never overlap. */
  function loop(): void {
    timer = setTimeout(() => {
      tick()
        .catch((e) => deps.warn(`gas check failed: ${(e as Error).message}`))
        .finally(() => {
          if (timer) loop();
        });
    }, deps.intervalMs);
  }

  return {
    /**
     * Watch an order, replacing what was watched under its key.
     *
     * @param key The order's key.
     * @param w How to relay it.
     */
    add(key: string, w: Watched): void {
      watched.set(key, w);
    },

    /** @param key The order's key, relayed elsewhere. */
    remove(key: string): void {
      watched.delete(key);
    },

    /** @returns How many orders wait. */
    get size(): number {
      return watched.size;
    },

    tick,

    start(): void {
      if (!timer) loop();
    },

    stop(): void {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
