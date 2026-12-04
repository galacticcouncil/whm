import assert from "node:assert/strict";
import { test } from "node:test";

import { covered } from "./covered";
import type { Withdrawal } from "./store";

/**
 * An open record of one `A`.
 *
 * @param sequence Its NTT sequence.
 * @param amount What its credit adds to `A`.
 * @returns The record.
 */
function record(sequence: string, amount: number): Withdrawal {
  return {
    chain: "zcash",
    sequence,
    account: "6c33f40eb24b9b8eb41e3efb9b585e0a6f0bcabc2ebe8494fd654b090c1906a6",
    address: "t1KWmdwwtLkesqgnpnA5aa7qVE7tUxuJc29",
    amount: String(amount),
    block: "0",
    state: "open",
    createdAt: Number(sequence),
    updatedAt: Number(sequence),
  };
}

const seqs = (ws: Withdrawal[]) => ws.map((w) => w.sequence);

test("a later request's credit closes only its own record; the earlier one in flight stays open", () => {
  const records = [record("92", 990_000), record("93", 490_000)];
  assert.deepEqual(seqs(covered(records, 490_000n)), ["93"]);
});

test("every credit landed: every record closes", () => {
  const records = [record("92", 990_000), record("93", 490_000)];
  assert.deepEqual(seqs(covered(records, 1_480_000n)), ["92", "93"]);
});

test("the records whose amounts sum to the balance close, whatever their order", () => {
  const records = [
    record("1", 300),
    record("2", 200),
    record("3", 500),
    record("4", 700),
  ];
  assert.deepEqual(seqs(covered(records, 1_000n)), ["1", "2", "3"]);
  assert.deepEqual(seqs(covered(records, 1_200n)), ["1", "2", "4"]);
});

test("something else in A: the records closest below the balance close, the rest stay open", () => {
  const records = [record("1", 300), record("2", 900)];
  assert.deepEqual(seqs(covered(records, 350n)), ["1"]);
  assert.deepEqual(seqs(covered(records, 100n)), []);
});

test("equal amounts with one credit landed: one of them closes, one stays open for the next", () => {
  const records = [record("1", 500), record("2", 500)];
  assert.equal(covered(records, 500n).length, 1);
});

test("more records than are searched: oldest first while they fit", () => {
  const records = Array.from({ length: 20 }, (_, i) =>
    record(String(i + 1), 100),
  );
  assert.deepEqual(seqs(covered(records, 250n)), ["1", "2"]);
});
