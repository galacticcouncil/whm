import { parseAbiItem, type Address, type Hash } from "viem";

/** The forwarder's fee event — one per order relayed for a fee. */
export const RELAY_FEE_PAID = parseAbiItem(
  "event RelayFeePaid(uint64 indexed transferSequence, address indexed relayer, uint256 fee)",
);

/** Blocks per `eth_getLogs` call — public RPCs cap the range (Flashbots at 2,000). */
const LOG_CHUNK = 2_000n;

/** The chain reads the pool needs; a viem PublicClient satisfies it. */
export interface PoolClient {
  getBlockNumber(): Promise<bigint>;
  getLogs(args: {
    address: Address;
    event: typeof RELAY_FEE_PAID;
    args: { relayer: Address };
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<
    {
      blockNumber: bigint | null;
      transactionHash: Hash | null;
      args: { transferSequence?: bigint; relayer?: Address; fee?: bigint };
    }[]
  >;
  getTransactionReceipt(args: { hash: Hash }): Promise<{ gasUsed: bigint; effectiveGasPrice: bigint }>;
}

export interface PoolDeps {
  eth: PoolClient;
  forwarder: Address;
  /** The relayer's account; only its relays count. */
  relayer: Address;
  /** What the pool starts with, wei — set aside from the relayer's funding. */
  initial: bigint;
  /** The first block whose relays count. */
  fromBlock: bigint;
}

/** Our relays over a span of blocks. */
export interface PoolWindow {
  relays: number;
  /** Σ fee − cost of the relays that covered their cost, wei. */
  margin: bigint;
  /** Σ cost − fee of the relays that did not, wei. */
  losses: bigint;
}

/** What the pool has counted. */
export interface PoolStats {
  initial: bigint;
  /** Σ fee − cost of our relays read so far, wei. */
  earned: bigint;
  relays: number;
  /** Losses set aside for relays not read yet, wei. */
  reserved: bigint;
  /** The last block read. */
  scanned: bigint;
}

export interface Pool {
  /** Read every relay since `fromBlock`. Call once before relaying. */
  init(): Promise<void>;
  /** @returns The pool, wei, after reading the blocks since the last read. */
  balance(): Promise<bigint>;
  /**
   * Set a relay's loss aside, if the pool still holds it after reading the latest blocks.
   *
   * @param sequence The order's transfer sequence.
   * @param loss Its estimated loss, wei.
   * @returns Whether it was reserved.
   */
  reserve(sequence: bigint, loss: bigint): Promise<boolean>;
  /**
   * Drop a reservation whose relay was never sent.
   *
   * @param sequence The order's transfer sequence.
   */
  release(sequence: bigint): void;
  /** @returns What the pool has counted, for logs and status. */
  stats(): PoolStats;
  /**
   * @param fromBlock The first block to count.
   * @returns Our relays read so far from that block on.
   */
  since(fromBlock: bigint): PoolWindow;
}

/**
 * The margin pool: what relays at a loss may spend. It starts at `initial` and moves by fee − cost
 * of each of our relays since `fromBlock`, read from chain — the fee from `RelayFeePaid`, the cost
 * from the receipt — so a restart loses nothing and every number is a real one.
 *
 * A relay at a loss reserves its estimated loss until its log is read, so several sent in one spike
 * cannot spend the same margin twice. A transaction of ours that reverted has no log: its
 * reservation stays until the process restarts, which errs on the side of a smaller pool.
 *
 * @param deps The client, the forwarder and relayer, the starting amount and block.
 * @returns The pool.
 */
export function createPool(deps: PoolDeps): Pool {
  const { eth, forwarder, relayer, initial, fromBlock } = deps;

  let earned = 0n;
  let relays = 0;
  let scanned = fromBlock - 1n;
  const reserved = new Map<bigint, bigint>();
  // Each relay read: its block and fee − cost. Tens a day, so kept whole.
  const history: { block: bigint; net: bigint }[] = [];
  // One scan at a time: two overlapping ones would count the same logs twice.
  let lock: Promise<unknown> = Promise.resolve();

  /** Read our relays in the blocks since the last scan into `earned`, releasing their reservations. */
  async function scan(): Promise<void> {
    const head = await eth.getBlockNumber();
    for (let from = scanned + 1n; from <= head; from += LOG_CHUNK) {
      const to = from + LOG_CHUNK - 1n < head ? from + LOG_CHUNK - 1n : head;
      const logs = await eth.getLogs({ address: forwarder, event: RELAY_FEE_PAID, args: { relayer }, fromBlock: from, toBlock: to });
      const read: { block: bigint; net: bigint }[] = [];
      for (const log of logs) {
        const receipt = await eth.getTransactionReceipt({ hash: log.transactionHash! });
        read.push({ block: log.blockNumber ?? to, net: (log.args.fee ?? 0n) - receipt.gasUsed * receipt.effectiveGasPrice });
      }
      // Applied per chunk once all of it is read, so a failed read leaves nothing half-counted.
      for (const r of read) earned += r.net;
      history.push(...read);
      relays += logs.length;
      for (const log of logs) reserved.delete(log.args.transferSequence!);
      scanned = to;
    }
  }

  /**
   * @param fn What to run once no scan is in flight.
   * @returns Its result.
   */
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  }

  /** @returns The pool now, wei, net of reservations. */
  function available(): bigint {
    let held = 0n;
    for (const loss of reserved.values()) held += loss;
    return initial + earned - held;
  }

  return {
    init: () => locked(scan),

    balance: () =>
      locked(async () => {
        await scan();
        return available();
      }),

    reserve: (sequence, loss) =>
      locked(async () => {
        await scan();
        if (loss > available()) return false;
        reserved.set(sequence, loss);
        return true;
      }),

    release(sequence) {
      reserved.delete(sequence);
    },

    stats: () => ({ initial, earned, relays, reserved: initial + earned - available(), scanned }),

    since(from) {
      const w: PoolWindow = { relays: 0, margin: 0n, losses: 0n };
      for (const r of history) {
        if (r.block < from) continue;
        w.relays++;
        if (r.net >= 0n) w.margin += r.net;
        else w.losses -= r.net;
      }
      return w;
    },
  };
}
