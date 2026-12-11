import assert from "node:assert/strict";
import { test } from "node:test";

import { createWatcher } from "./watch";

/**
 * A watcher over a scripted gas price.
 *
 * @param prices The price at each look, wei.
 * @returns The watcher and what it warned.
 */
function watcherOver(prices: bigint[]) {
  const warnings: string[] = [];
  let look = 0;
  const watcher = createWatcher({
    price: async () => prices[Math.min(look++, prices.length - 1)]!,
    intervalMs: 1,
    warn: (m) => warnings.push(m),
  });
  return { watcher, warnings, looks: () => look };
}

test("an order is relayed the first look its cost fits, then no longer watched", async () => {
  const { watcher } = watcherOver([500n, 400n, 200n, 100n]);
  const tried: bigint[] = [];
  watcher.add("order:1", {
    attempt: async (gasPrice) => {
      tried.push(gasPrice);
      return gasPrice <= 200n;
    },
  });
  await watcher.tick();
  await watcher.tick();
  await watcher.tick();
  await watcher.tick();
  assert.deepEqual(tried, [500n, 400n, 200n]);
  assert.equal(watcher.size, 0);
});

test("with nothing watched, a look reads no price", async () => {
  const { watcher, looks } = watcherOver([1n]);
  await watcher.tick();
  assert.equal(looks(), 0);
});

test("one order failing does not stop the others, and stays watched", async () => {
  const { watcher, warnings } = watcherOver([1n]);
  let relayed = false;
  watcher.add("order:1", {
    attempt: async () => {
      throw new Error("nonce too low");
    },
  });
  watcher.add("order:2", {
    attempt: async () => (relayed = true),
  });
  await watcher.tick();
  assert.equal(relayed, true);
  assert.equal(watcher.size, 1);
  assert.deepEqual(warnings, ["order:1: nonce too low"]);
});

test("an order relayed elsewhere is removed, and re-adding replaces it", async () => {
  const { watcher } = watcherOver([1n]);
  const calls: string[] = [];
  watcher.add("order:1", { attempt: async () => (calls.push("old"), false) });
  watcher.add("order:1", { attempt: async () => (calls.push("new"), false) });
  await watcher.tick();
  watcher.remove("order:1");
  await watcher.tick();
  assert.deepEqual(calls, ["new"]);
});

test("started, it keeps looking until stopped", async () => {
  const { watcher, looks } = watcherOver([1n]);
  watcher.add("order:1", { attempt: async () => false });
  watcher.start();
  await new Promise((r) => setTimeout(r, 30));
  watcher.stop();
  const seen = looks();
  assert.ok(seen >= 2, `looked ${seen} times`);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(looks(), seen);
});
