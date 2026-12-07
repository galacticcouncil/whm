import type { Address } from "viem";

import { RELAY_FEE_PAID } from "./pool";

/** Blocks per `eth_getLogs` call, as the pool reads them. */
const LOG_CHUNK = 2_000n;

/** The Redis call the daily claim needs — an ioredis client satisfies it. */
export interface StatusRedis {
  set(key: string, value: string, ex: "EX", seconds: number, nx: "NX"): Promise<unknown>;
  del(key: string): Promise<number>;
}

export interface DailyDeps {
  /** The UTC hour the report goes out at, 0–23. */
  hourUtc: number;
  /**
   * Take today's report for this process.
   *
   * @param day The UTC day, `YYYY-MM-DD`.
   * @returns Whether it is ours to post — false when it already went out today.
   */
  claim(day: string): Promise<boolean>;
  /** @param day Give today's report back, after a post that failed. */
  release(day: string): Promise<void>;
  /** @returns Whether the post went through. */
  post(): Promise<boolean>;
  warn(message: string): void;
}

/**
 * A report once a UTC day, at `hourUtc` — never because the process started. A restart before the
 * hour posts at the hour; one after it posts only if today's report has not gone out, which the
 * claim (kept outside the process) decides. A failed post gives the day back to the next tick.
 *
 * @param deps The hour, the claim, the post and the logger.
 * @returns `tick`, to call every minute or so.
 */
export function createDaily(deps: DailyDeps) {
  let done: string | undefined;
  let busy = false;

  return {
    /**
     * Post today's report if it is due and not yet out.
     *
     * @param nowMs Now, unix ms.
     */
    async tick(nowMs: number): Promise<void> {
      const now = new Date(nowMs);
      const day = now.toISOString().slice(0, 10);
      if (busy || done === day || now.getUTCHours() < deps.hourUtc) return;
      busy = true;
      try {
        if (!(await deps.claim(day))) {
          done = day;
          return;
        }
        if (await deps.post()) done = day;
        else await deps.release(day);
      } catch (e) {
        deps.warn(`daily status: ${(e as Error).message}`);
      } finally {
        busy = false;
      }
    },
  };
}

/** The reads `othersSince` needs; a viem PublicClient satisfies it. */
export interface LogsClient {
  getBlockNumber(): Promise<bigint>;
  getLogs(args: { address: Address; event: typeof RELAY_FEE_PAID; fromBlock: bigint; toBlock: bigint }): Promise<
    { args: { relayer?: Address } }[]
  >;
}

/**
 * Orders other relayers took — after our exclusive window, or with us down.
 *
 * @param eth The client.
 * @param forwarder The forwarder.
 * @param us Our relayer.
 * @param fromBlock The first block to count.
 * @returns How many each took, by address.
 */
export async function othersSince(
  eth: LogsClient,
  forwarder: Address,
  us: Address,
  fromBlock: bigint,
): Promise<Map<string, number>> {
  const head = await eth.getBlockNumber();
  const by = new Map<string, number>();
  for (let from = fromBlock; from <= head; from += LOG_CHUNK) {
    const to = from + LOG_CHUNK - 1n < head ? from + LOG_CHUNK - 1n : head;
    const logs = await eth.getLogs({ address: forwarder, event: RELAY_FEE_PAID, fromBlock: from, toBlock: to });
    for (const log of logs) {
      const r = log.args.relayer?.toLowerCase();
      if (r && r !== us.toLowerCase()) by.set(r, (by.get(r) ?? 0) + 1);
    }
  }
  return by;
}
