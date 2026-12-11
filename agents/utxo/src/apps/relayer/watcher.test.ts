import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { readInOrder } from "./watcher";

test("blocks are consumed in order, whatever order their fetches finish in", async () => {
  const seen: bigint[] = [];
  await readInOrder(
    1n,
    5n,
    3,
    async (n) => {
      await sleep(Number(6n - n) * 5);
      return n * 10n;
    },
    async (n, v) => {
      assert.equal(v, n * 10n);
      seen.push(n);
    },
  );
  assert.deepEqual(seen, [1n, 2n, 3n, 4n, 5n]);
});

test("a later block failing while an earlier one is pending is handled, and surfaces in its turn", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const seen: bigint[] = [];
    await assert.rejects(
      readInOrder(
        1n,
        3n,
        3,
        async (n) => {
          if (n === 2n) throw new Error("block #2 hash timed out");
          await sleep(30);
          return n;
        },
        async (n) => {
          seen.push(n);
        },
      ),
      /block #2/,
    );
    await sleep(50);
    assert.deepEqual(seen, [1n]);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
