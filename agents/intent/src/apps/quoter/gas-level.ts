import type { PublicClient } from "viem";

import log from "../../logger";

/** Ethereum blocks per hour — 12 s slots. */
export const BLOCKS_PER_HOUR = 300;

/** The window the level averages over: 7 days. */
export const WINDOW_BLOCKS = 7 * 24 * BLOCKS_PER_HOUR;

/** Blocks per `eth_feeHistory` call — the most nodes serve. */
const FEE_HISTORY_BLOCKS = 1024;

/**
 * How the window's hours set the level: their clipped average, or their 75th or 90th percentile. A
 * higher level costs the user more per tranche and leaves fewer tranches waiting for gas to drop.
 */
export type LevelMode = "average" | "p75" | "p90";

/** Where the level came from: the mode, or the floor above it. */
export type Basis = LevelMode | "floor";

/** The gas price a quote is priced at. */
export interface Level {
  /** Base fee, wei. */
  wei: bigint;
  basis: Basis;
  /** The window's median hour, wei. */
  medianWei: bigint;
  /** Hours averaged. */
  hours: number;
}

/**
 * @param xs Values; not modified.
 * @returns Their median (the mean of the middle two for an even count); 0 for none.
 */
export function median(xs: bigint[]): bigint {
  if (xs.length === 0) return 0n;
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2n;
}

/**
 * @param xs Values; not modified.
 * @param pct The percentile, 0–100.
 * @returns The sorted value at index ⌊pct × n / 100⌋, the last at most; 0 for none.
 */
export function percentile(xs: bigint[], pct: number): bigint {
  if (xs.length === 0) return 0n;
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[Math.min(s.length - 1, Math.floor((pct * s.length) / 100))]!;
}

/**
 * Each hour's median base fee — one busy block says nothing about the hour.
 *
 * @param baseFees Base fee per block, oldest first.
 * @param perHour Blocks per hour.
 * @returns The medians, oldest hour first; a trailing partial hour counts as an hour.
 */
export function hourlyMedians(baseFees: bigint[], perHour = BLOCKS_PER_HOUR): bigint[] {
  const out: bigint[] = [];
  for (let i = 0; i < baseFees.length; i += perHour) out.push(median(baseFees.slice(i, i + perHour)));
  return out;
}

/**
 * The average hour with each clipped at `spikeFactor` × the median hour, so a few hours of spike
 * raise the level a little rather than set it.
 *
 * @param medians Hourly medians.
 * @param spikeFactor The clip, as a multiple of their median.
 * @returns The clipped average, wei; 0 for none.
 */
export function clippedAverage(medians: bigint[], spikeFactor: bigint): bigint {
  if (medians.length === 0) return 0n;
  const cap = median(medians) * spikeFactor;
  const sum = medians.reduce((acc, m) => acc + (m < cap ? m : cap), 0n);
  return sum / BigInt(medians.length);
}

/**
 * The level a quote is priced at.
 *
 * @param baseFees Base fee per block over the window, oldest first.
 * @param floorWei The lowest level, wei.
 * @param spikeFactor The hourly clip, for the average.
 * @param mode How the hours set the level.
 * @returns The level.
 */
export function levelOf(baseFees: bigint[], floorWei: bigint, spikeFactor: bigint, mode: LevelMode): Level {
  const medians = hourlyMedians(baseFees);
  const wei =
    mode === "average" ? clippedAverage(medians, spikeFactor) : percentile(medians, mode === "p75" ? 75 : 90);
  return {
    wei: wei > floorWei ? wei : floorWei,
    basis: wei > floorWei ? mode : "floor",
    medianWei: median(medians),
    hours: medians.length,
  };
}

/**
 * @param spotWei The base fee now.
 * @param level The level.
 * @param spikeFactor How far above the level counts as a spike.
 * @returns Whether gas spikes now — the quote holds, but its first tranches may wait.
 */
export function isSpike(spotWei: bigint, level: bigint, spikeFactor: bigint): boolean {
  return spotWei > level * spikeFactor;
}

export interface GasLevelConfig {
  floorWei: bigint;
  spikeFactor: bigint;
  mode: LevelMode;
  /** How often new blocks are read in, ms. */
  refreshMs: number;
  /** Blocks averaged over; 7 days unless a test says otherwise. */
  windowBlocks?: number;
}

/** The fee-history read the level needs; a viem PublicClient satisfies it. */
export type FeeHistoryClient = Pick<PublicClient, "getBlockNumber" | "getFeeHistory">;

/**
 * The last 7 days of Ethereum base fees and the level they give. Loaded once at start — about 50
 * `eth_feeHistory` calls, so the RPC must serve history that deep — then topped up with the new
 * blocks every `refreshMs`, dropping the oldest.
 */
export class GasLevel {
  private fees: bigint[] = [];
  private last = -1n;
  private current: Level | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly window: number;

  constructor(
    private readonly client: FeeHistoryClient,
    private readonly cfg: GasLevelConfig,
  ) {
    this.window = cfg.windowBlocks ?? WINDOW_BLOCKS;
  }

  /** Whether the window is loaded — no v2 quote before. */
  get ready(): boolean {
    return this.current !== undefined;
  }

  /** @returns The level, or undefined while loading. */
  level(): Level | undefined {
    return this.current;
  }

  /** @returns The newest block read in. */
  get head(): bigint {
    return this.last;
  }

  /**
   * Read every block since the last read — the whole window the first time — and recompute.
   * A failed read keeps what was there; the next refresh starts where this one stopped.
   */
  async refresh(): Promise<void> {
    const head = await this.client.getBlockNumber();
    const start = this.last < 0n ? head - BigInt(this.window) + 1n : this.last + 1n;
    for (let from = start; from <= head; from += BigInt(FEE_HISTORY_BLOCKS)) {
      const count = Number(head - from + 1n < BigInt(FEE_HISTORY_BLOCKS) ? head - from + 1n : BigInt(FEE_HISTORY_BLOCKS));
      const newest = from + BigInt(count) - 1n;
      const h = await this.client.getFeeHistory({ blockCount: count, blockNumber: newest, rewardPercentiles: [] });
      // The last entry is the block after `newest`, not yet mined.
      this.fees.push(...h.baseFeePerGas.slice(0, count));
      this.last = newest;
    }
    if (this.fees.length > this.window) this.fees = this.fees.slice(this.fees.length - this.window);
    this.current = levelOf(this.fees, this.cfg.floorWei, this.cfg.spikeFactor, this.cfg.mode);
  }

  /** Load, retrying until it succeeds, then keep refreshing. Resolves once loaded. */
  async start(): Promise<void> {
    for (let attempt = 1; !this.ready; attempt++) {
      try {
        await this.refresh();
      } catch (e) {
        log.warn(`gas history load failed (attempt ${attempt}): ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, Math.min(attempt, 10) * 3_000));
      }
    }
    this.timer = setInterval(() => {
      this.refresh().catch((e) => log.warn(`gas history refresh failed: ${(e as Error).message}`));
    }, this.cfg.refreshMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
