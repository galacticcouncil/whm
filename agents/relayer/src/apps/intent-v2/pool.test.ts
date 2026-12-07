import assert from "node:assert/strict";
import { test } from "node:test";

import type { Address, Hash } from "viem";

import { createPool, type PoolClient } from "./pool";

const FORWARDER = "0x31ab66509a8a0b5a0fdf33ff4a4297481863035c" as Address;
const US = "0x43a8a728e2514edeae8e0c9fab8b79fb5e4ecd5f" as Address;

interface Relay {
  block: bigint;
  sequence: bigint;
  relayer: Address;
  fee: bigint;
  cost: bigint;
}

/**
 * A chain holding these relays: getLogs filters by block range and relayer as the node would.
 *
 * @param relays The relays on it.
 * @param head Its latest block.
 * @returns The client, and every getLogs range asked for.
 */
function chain(relays: Relay[], head: { n: bigint }) {
  const ranges: [bigint, bigint][] = [];
  const hash = (r: Relay) => `0x${r.sequence.toString(16).padStart(64, "0")}` as Hash;
  const eth: PoolClient = {
    getBlockNumber: async () => head.n,
    getLogs: async ({ fromBlock, toBlock, args }) => {
      ranges.push([fromBlock, toBlock]);
      return relays
        .filter((r) => r.block >= fromBlock && r.block <= toBlock && r.relayer === args.relayer)
        .map((r) => ({
          blockNumber: r.block,
          transactionHash: hash(r),
          args: { transferSequence: r.sequence, relayer: r.relayer, fee: r.fee },
        }));
    },
    getTransactionReceipt: async ({ hash: h }) => {
      const r = relays.find((x) => hash(x) === h)!;
      return { gasUsed: r.cost, effectiveGasPrice: 1n };
    },
  };
  return { eth, ranges };
}

test("the pool is the initial amount plus fee − cost of our relays since the start block", async () => {
  const head = { n: 1_005_000n };
  const { eth, ranges } = chain(
    [
      { block: 999_999n, sequence: 1n, relayer: US, fee: 1_000n, cost: 0n }, // before the start
      { block: 1_000_000n, sequence: 2n, relayer: US, fee: 300n, cost: 200n }, // +100
      { block: 1_003_000n, sequence: 3n, relayer: US, fee: 300n, cost: 350n }, // −50
      { block: 1_004_000n, sequence: 4n, relayer: FORWARDER, fee: 9_000n, cost: 1n }, // not ours
    ],
    head,
  );
  const pool = createPool({ eth, forwarder: FORWARDER, relayer: US, initial: 1_000n, fromBlock: 1_000_000n });
  await pool.init();
  assert.equal(await pool.balance(), 1_050n);
  assert.equal(pool.stats().relays, 2);
  // Read in chunks from the start block to the head, then nothing again until a new block.
  assert.deepEqual(ranges, [
    [1_000_000n, 1_001_999n],
    [1_002_000n, 1_003_999n],
    [1_004_000n, 1_005_000n],
  ]);
});

test("a reservation holds its loss until the relay's log is read", async () => {
  const head = { n: 100n };
  const relays: Relay[] = [];
  const { eth } = chain(relays, head);
  const pool = createPool({ eth, forwarder: FORWARDER, relayer: US, initial: 1_000n, fromBlock: 1n });
  await pool.init();

  assert.equal(await pool.reserve(7n, 600n), true);
  assert.equal(await pool.balance(), 400n);
  // A second loss the rest cannot carry is refused.
  assert.equal(await pool.reserve(8n, 600n), false);

  // The relay lands: the real loss replaces the estimate.
  relays.push({ block: 101n, sequence: 7n, relayer: US, fee: 100n, cost: 650n });
  head.n = 101n;
  assert.equal(await pool.balance(), 450n);
});

test("a released reservation returns its loss", async () => {
  const { eth } = chain([], { n: 10n });
  const pool = createPool({ eth, forwarder: FORWARDER, relayer: US, initial: 500n, fromBlock: 1n });
  await pool.init();
  assert.equal(await pool.reserve(1n, 500n), true);
  assert.equal(await pool.balance(), 0n);
  pool.release(1n);
  assert.equal(await pool.balance(), 500n);
});

test("overlapping reads count each relay once", async () => {
  const head = { n: 10n };
  const { eth } = chain([{ block: 5n, sequence: 1n, relayer: US, fee: 10n, cost: 4n }], head);
  const pool = createPool({ eth, forwarder: FORWARDER, relayer: US, initial: 0n, fromBlock: 1n });
  const [a, b] = await Promise.all([pool.balance(), pool.balance()]);
  assert.deepEqual([a, b], [6n, 6n]);
});

test("a window sums our relays from a block on, margins and losses apart", async () => {
  const { eth } = chain(
    [
      { block: 10n, sequence: 1n, relayer: US, fee: 300n, cost: 100n }, // before the window
      { block: 20n, sequence: 2n, relayer: US, fee: 300n, cost: 200n }, // +100
      { block: 30n, sequence: 3n, relayer: US, fee: 300n, cost: 380n }, // −80
      { block: 40n, sequence: 4n, relayer: US, fee: 300n, cost: 290n }, // +10
    ],
    { n: 50n },
  );
  const pool = createPool({ eth, forwarder: FORWARDER, relayer: US, initial: 0n, fromBlock: 1n });
  await pool.init();
  assert.deepEqual(pool.since(20n), { relays: 3, margin: 110n, losses: 80n });
  assert.deepEqual(pool.since(41n), { relays: 0, margin: 0n, losses: 0n });
});
