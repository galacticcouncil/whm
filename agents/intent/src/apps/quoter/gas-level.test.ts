import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGwei } from "viem";

import {
  BLOCKS_PER_HOUR,
  clippedAverage,
  GasLevel,
  hourlyMedians,
  isSpike,
  levelOf,
  median,
  percentile,
  WINDOW_BLOCKS,
  type FeeHistoryClient,
} from "./gas-level";

const GWEI = parseGwei("1");
const FLOOR = parseGwei("0.3");

/**
 * @param hours Hours of blocks.
 * @param wei The base fee of every block in them.
 * @returns The blocks' base fees.
 */
const flat = (hours: number, wei: bigint): bigint[] => Array(hours * BLOCKS_PER_HOUR).fill(wei);

test("median of odd and even counts", () => {
  assert.equal(median([3n, 1n, 2n]), 2n);
  assert.equal(median([4n, 1n, 3n, 2n]), 2n);
  assert.equal(median([]), 0n);
});

test("an hour's median ignores its few busiest blocks", () => {
  const hour = flat(1, parseGwei("0.2"));
  hour[0] = 100n * GWEI;
  hour[1] = 100n * GWEI;
  assert.deepEqual(hourlyMedians(hour), [parseGwei("0.2")]);
});

test("a 4-hour 100-gwei spike in a 0.5-gwei week barely moves the level", () => {
  const week = [...flat(164, parseGwei("0.5")), ...flat(4, 100n * GWEI)];
  const level = levelOf(week, FLOOR, 5n, "average");
  // Each spike hour counts at 5 × the median hour (2.5 gwei), not 100.
  assert.equal(level.wei, (164n * parseGwei("0.5") + 4n * parseGwei("2.5")) / 168n);
  assert.equal(level.basis, "average");
  assert.equal(level.hours, 168);
  assert.ok(level.wei < parseGwei("0.6"));
});

test("a quiet week is priced at the floor", () => {
  const level = levelOf(flat(168, parseGwei("0.1")), FLOOR, 5n, "average");
  assert.deepEqual([level.wei, level.basis, level.medianWei], [FLOOR, "floor", parseGwei("0.1")]);
});

test("clipping is at the factor × the median hour", () => {
  assert.equal(clippedAverage([1n, 1n, 1n, 100n], 5n), (1n + 1n + 1n + 5n) / 4n);
});

test("a percentile is the sorted value at ⌊p × n⌋", () => {
  const hours = Array.from({ length: 168 }, (_, i) => BigInt(i + 1));
  assert.equal(percentile(hours, 75), 127n);
  assert.equal(percentile(hours, 90), 152n);
  assert.equal(percentile([5n], 90), 5n);
  assert.equal(percentile([], 75), 0n);
});

test("p75 and p90 price at the window's busier hours, unclipped", () => {
  // 120 hours at 0.4 gwei, 30 at 1, 18 at 50: the clip never touches a percentile.
  const week = [...flat(120, parseGwei("0.4")), ...flat(30, GWEI), ...flat(18, 50n * GWEI)];
  assert.deepEqual([levelOf(week, FLOOR, 5n, "p75").wei, levelOf(week, FLOOR, 5n, "p75").basis], [GWEI, "p75"]);
  assert.equal(levelOf(week, FLOOR, 5n, "p90").wei, 50n * GWEI);
  // Below the floor, the floor still wins.
  assert.equal(levelOf(flat(168, parseGwei("0.1")), FLOOR, 5n, "p90").basis, "floor");
});

test("spot above the factor × the level is a spike", () => {
  assert.equal(isSpike(parseGwei("1.5"), parseGwei("0.3"), 5n), false);
  assert.equal(isSpike(parseGwei("1.5") + 1n, parseGwei("0.3"), 5n), true);
});

/**
 * A chain whose block n has base fee n wei, answering eth_feeHistory as a node does: one entry per
 * block plus the next block's.
 *
 * @param head The latest block.
 * @returns The client and the windows it was asked for.
 */
function chain(head: { n: bigint }) {
  const calls: [bigint, number][] = [];
  const client = {
    getBlockNumber: async () => head.n,
    getFeeHistory: async ({ blockCount, blockNumber }: { blockCount: number; blockNumber: bigint }) => {
      calls.push([blockNumber, blockCount]);
      const oldest = blockNumber - BigInt(blockCount) + 1n;
      return {
        oldestBlock: oldest,
        baseFeePerGas: Array.from({ length: blockCount + 1 }, (_, i) => oldest + BigInt(i)),
        gasUsedRatio: [],
      };
    },
  } as unknown as FeeHistoryClient;
  return { client, calls };
}

test("the window loads in 1024-block reads, then tops up and drops its oldest", async () => {
  const head = { n: 10_000n };
  const { client, calls } = chain(head);
  const level = new GasLevel(client, { floorWei: 0n, spikeFactor: 1_000n, mode: "average", refreshMs: 60_000, windowBlocks: 2_000 });
  assert.equal(level.ready, false);

  await level.refresh();
  assert.deepEqual(calls, [
    [9_024n, 1024],
    [10_000n, 976],
  ]);
  assert.equal(level.ready, true);
  assert.equal(level.head, 10_000n);
  // Blocks 8,001…10,000 — base fee = block number — so the hours average near 9,000.
  const first = level.level()!.wei;
  assert.ok(first > 8_900n && first < 9_100n, `level ${first}`);

  head.n = 10_300n;
  await level.refresh();
  assert.deepEqual(calls.at(-1), [10_300n, 300]);
  assert.ok(level.level()!.wei - first > 250n, "an hour later the window moved an hour");
});

test("the real window is 7 days of 12 s blocks", () => {
  assert.equal(WINDOW_BLOCKS, 50_400);
});
