import assert from "node:assert/strict";
import { test } from "node:test";

import type { Address } from "viem";

import { alerts } from "./alerts";
import { createDaily, othersSince, type DailyDeps, type LogsClient } from "./status";

const at = (iso: string) => Date.parse(iso);

/**
 * A daily schedule over a shared claim store, as Redis would hold it across restarts.
 *
 * @param claimed The days already claimed.
 * @param post Whether each post goes through.
 * @returns The schedule and the posts it made.
 */
function daily(claimed: Set<string>, post: () => boolean = () => true) {
  const posts: string[] = [];
  let now = "";
  const deps: DailyDeps = {
    hourUtc: 8,
    claim: async (day) => (claimed.has(day) ? false : (claimed.add(day), true)),
    release: async (day) => {
      claimed.delete(day);
    },
    post: async () => {
      const ok = post();
      if (ok) posts.push(now);
      return ok;
    },
    warn: () => {},
  };
  const d = createDaily(deps);
  return {
    posts,
    tick: (iso: string) => {
      now = iso;
      return d.tick(at(iso));
    },
  };
}

test("one report a day, at the hour, not before", async () => {
  const s = daily(new Set());
  await s.tick("2026-12-08T07:59:00Z");
  await s.tick("2026-12-08T08:00:00Z");
  await s.tick("2026-12-08T08:01:00Z");
  await s.tick("2026-12-08T20:00:00Z");
  await s.tick("2026-12-09T08:00:30Z");
  assert.deepEqual(s.posts, ["2026-12-08T08:00:00Z", "2026-12-09T08:00:30Z"]);
});

test("a restart after today's report posts nothing until tomorrow", async () => {
  const claimed = new Set<string>();
  const before = daily(claimed);
  await before.tick("2026-12-08T08:00:00Z");

  const after = daily(claimed); // the process restarted
  await after.tick("2026-12-08T14:00:00Z");
  await after.tick("2026-12-09T07:00:00Z");
  assert.deepEqual(after.posts, []);
  await after.tick("2026-12-09T08:00:00Z");
  assert.deepEqual(after.posts, ["2026-12-09T08:00:00Z"]);
});

test("a day whose report never went out posts on the next start", async () => {
  const s = daily(new Set()); // down over 08:00, back at 14:00
  await s.tick("2026-12-08T14:00:00Z");
  assert.deepEqual(s.posts, ["2026-12-08T14:00:00Z"]);
});

test("a failed post is tried again next tick", async () => {
  let ok = false;
  const s = daily(new Set(), () => ok);
  await s.tick("2026-12-08T08:00:00Z");
  assert.deepEqual(s.posts, []);
  ok = true;
  await s.tick("2026-12-08T08:01:00Z");
  assert.deepEqual(s.posts, ["2026-12-08T08:01:00Z"]);
});

test("others' relays are counted by address, ours left out", async () => {
  const US = "0x43a8a728e2514edeae8e0c9fab8b79fb5e4ecd5f" as Address;
  const BOT = "0x0000000000be226afde21672a5e4adc45692e69d" as Address;
  const ranges: [bigint, bigint][] = [];
  const eth: LogsClient = {
    getBlockNumber: async () => 3_500n,
    getLogs: async ({ fromBlock, toBlock }) => {
      ranges.push([fromBlock, toBlock]);
      return fromBlock === 1_000n
        ? [{ args: { relayer: BOT } }, { args: { relayer: "0x43A8A728E2514EDEAE8E0C9FAB8B79FB5E4ECD5F" as Address } }]
        : [{ args: { relayer: BOT } }];
    },
  };
  const by = await othersSince(eth, US, US, 1_000n);
  assert.deepEqual([...by], [[BOT, 2]]);
  assert.deepEqual(ranges, [
    [1_000n, 2_999n],
    [3_000n, 3_500n],
  ]);
});

test("the status shows the pool, the day, others, waiting, wallet and gas", () => {
  const e = alerts.status({
    pool: 23_100_000_000_000_000n,
    initial: 20_000_000_000_000_000n,
    earned: 3_100_000_000_000_000n,
    day: { relays: 9, margin: 900_000_000_000_000n, losses: 200_000_000_000_000n },
    others: new Map([["0x0000000000be226afde21672a5e4adc45692e69d", 1]]),
    waiting: 0,
    wallet: 41_800_000_000_000_000n,
    gasPrice: 210_000_000n,
    relayCost: 105_000_000_000_000n,
  });
  assert.deepEqual([e.component, e.action, e.level], ["intent-relayer", "daily status", "ok"]);
  assert.deepEqual(e.fields!.map(([k]) => k), ["Pool", "Last 24 h", "Taken by others", "Waiting now", "Wallet", "Gas"]);
  assert.equal(e.fields![0]![1], "0.0231 ETH (0.02 ETH initial, +0.0031 ETH since start)");
  assert.equal(e.fields![1]![1], "9 relays · margin +0.0009 ETH · losses −0.0002 ETH · net +0.0007 ETH");
  assert.match(e.fields![2]![1], /^1 — \[0x000000…2e69d\]\(https:\/\/etherscan\.io\/address\/0x0000000000be226afde21672a5e4adc45692e69d\) ×1$/);
  assert.equal(e.fields![3]![1], "0 orders");
  assert.equal(e.fields![4]![1], "0.0418 ETH ≈ 398 relays at today's gas");
  assert.equal(e.fields![5]![1], "0.21 gwei · a relay ≈ 0.000105 ETH");
});
