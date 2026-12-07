import assert from "node:assert/strict";
import { test } from "node:test";

import { plan, type PlanInput } from "./plan";

const NOW = 1_800_000_000_000;
const ORDER = { seq: "7", amount: 1_000n, publishedAtMs: NOW - 60_000 };

/** Before the deadline, the newest order priced and credited, nothing bought yet. */
const base: PlanInput = {
  nowMs: NOW,
  deadlineMs: NOW + 86_400_000,
  maxFillMultiplier: 2n,
  minDelivery: 500n,
  eth: 1_000n,
  dest: 0n,
  order: ORDER,
  filled: new Set(),
  priceValidityMs: 3_600_000,
  maxOrderShortfallBps: 100n,
  minRefund: 100n,
  graceMs: 86_400_000,
  deliverable: true,
  minPayout: 1n,
};

test("swaps A's whole ETH once the order has landed", () => {
  assert.deepEqual(plan(base), { kind: "swap", seq: "7", amount: 1_000n });
});

test("caps the fill at maxFillMultiplier × the order", () => {
  assert.deepEqual(plan({ ...base, eth: 5_000n }), { kind: "swap", seq: "7", amount: 2_000n });
});

test("waits for POA's credit — within the shortfall counts, below it does not", () => {
  assert.equal(plan({ ...base, eth: 990n }).kind, "swap");
  assert.equal(plan({ ...base, eth: 989n }).kind, "wait");
  assert.equal(plan({ ...base, eth: 0n }).kind, "wait");
});

test("does not swap an order past its price, or one already filled", () => {
  assert.equal(plan({ ...base, order: { ...ORDER, publishedAtMs: NOW - 3_600_000 } }).kind, "wait");
  assert.equal(plan({ ...base, filled: new Set(["7"]) }).kind, "wait");
  assert.equal(plan({ ...base, order: undefined }).kind, "wait");
});

test("delivers from minDelivery before the deadline", () => {
  const bought = { ...base, eth: 0n, order: undefined };
  assert.equal(plan({ ...bought, dest: 499n }).kind, "wait");
  assert.equal(plan({ ...bought, dest: 500n }).kind, "deliver");
});

test("a priced order is swapped before a delivery", () => {
  assert.equal(plan({ ...base, dest: 500n }).kind, "swap");
});

test("after the deadline: deliver any output, then refund, then drop once the grace has passed", () => {
  const past = { ...base, nowMs: base.deadlineMs + 1, order: undefined };
  const gone = { ...past, nowMs: base.deadlineMs + base.graceMs + 1 };
  assert.equal(plan({ ...past, dest: 1n }).kind, "deliver");
  assert.equal(plan({ ...past, dest: 0n, eth: 100n }).kind, "refund");
  assert.equal(plan({ ...past, dest: 0n, eth: 99n }).kind, "wait");
  assert.equal(plan({ ...gone, dest: 0n, eth: 99n }).kind, "drop");
  assert.equal(plan({ ...gone, dest: 0n, eth: 0n }).kind, "drop");
});

test("an empty read just after the deadline does not drop a credit that lands on the next pass", () => {
  const past = { ...base, nowMs: base.deadlineMs + 1, order: undefined, eth: 0n, dest: 0n };
  assert.equal(plan(past).kind, "wait");
  assert.equal(plan({ ...past, nowMs: past.nowMs + 60_000, eth: 1_000n }).kind, "refund");
  assert.equal(plan({ ...past, nowMs: past.nowMs + 60_000, dest: 1n }).kind, "deliver");
});

/** Closed, the countdown just passed, a close VAA from scan; nothing priced. */
const closed: PlanInput = { ...base, order: undefined, settleAtMs: NOW - 1, closeVaa: "73/dispatcher/9" };

test("before a close's countdown, closed terms work as before", () => {
  const counting = { ...closed, settleAtMs: NOW + 60_000 };
  assert.equal(plan({ ...counting, order: ORDER }).kind, "swap");
  assert.equal(plan({ ...counting, eth: 0n, dest: 499n }).kind, "wait");
  assert.equal(plan({ ...counting, eth: 0n, dest: 500n }).kind, "deliver");
});

test("after the countdown a priced order still swaps first", () => {
  assert.equal(plan({ ...closed, order: ORDER }).kind, "swap");
});

test("after the countdown settles any output, minDelivery aside, and ETH from minRefund", () => {
  const settle = { kind: "settle", closeVaa: "73/dispatcher/9" };
  assert.deepEqual(plan({ ...closed, eth: 0n, dest: 1n }), settle);
  assert.deepEqual(plan({ ...closed, eth: 100n, dest: 0n }), settle);
  assert.equal(plan({ ...closed, eth: 99n, dest: 0n }).kind, "wait");
});

test("waits for scan's close VAA", () => {
  assert.equal(plan({ ...closed, closeVaa: undefined }).kind, "wait");
});

test("closed and empty: watched through the grace, then dropped", () => {
  const empty = { ...closed, eth: 0n, dest: 0n };
  assert.equal(plan(empty).kind, "wait");
  assert.equal(plan({ ...empty, nowMs: closed.settleAtMs! + closed.graceMs + 1 }).kind, "drop");
});

test("output below the route's minimum waits in A — before and after the deadline", () => {
  const routed = { ...base, eth: 0n, order: undefined, minPayout: 1_000n };
  assert.equal(plan({ ...routed, dest: 999n }).kind, "wait");
  assert.equal(plan({ ...routed, dest: 1_000n }).kind, "deliver");
  const past = { ...routed, nowMs: base.deadlineMs + 1 };
  assert.equal(plan({ ...past, dest: 999n }).kind, "wait");
  assert.equal(plan({ ...past, nowMs: base.deadlineMs + base.graceMs + 1, dest: 999n }).kind, "drop");
  assert.equal(plan({ ...past, dest: 999n, eth: 100n }).kind, "refund");
  assert.equal(plan({ ...past, dest: 1_000n }).kind, "deliver");
});

test("terms the router cannot deliver never swap; their ETH refunds or settles", () => {
  const stuck = { ...base, deliverable: false };
  assert.equal(plan(stuck).kind, "wait");
  assert.equal(plan({ ...stuck, eth: 0n, order: undefined, dest: 5_000n }).kind, "wait");
  assert.equal(plan({ ...stuck, nowMs: base.deadlineMs + 1, order: undefined }).kind, "refund");
  const closed = { ...stuck, order: undefined, settleAtMs: NOW - 1, closeVaa: "73/dispatcher/9" };
  assert.deepEqual(plan(closed), { kind: "settle", closeVaa: "73/dispatcher/9" });
  assert.equal(plan({ ...closed, eth: 0n, dest: 5_000n }).kind, "wait");
});
