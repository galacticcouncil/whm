import assert from "node:assert/strict";
import test from "node:test";

import { NotYetDue, retryDelay } from "./retry";

const backoff = { baseMs: 60_000, maxMs: 30 * 60_000 };

test("a failure backs off exponentially up to the cap", () => {
  assert.equal(retryDelay(backoff, 1, new Error("x")), 120_000);
  assert.equal(retryDelay(backoff, 3, new Error("x")), 480_000);
  assert.equal(retryDelay(backoff, 10, new Error("x")), backoff.maxMs);
});

test("not yet due waits until it is due, plus one base delay", () => {
  const now = 1_000_000;
  assert.equal(retryDelay(backoff, 1, new NotYetDue(now / 1000 + 7_200), now), 7_200_000 + backoff.baseMs);
  assert.equal(retryDelay(backoff, 1, new NotYetDue(now / 1000 - 5), now), backoff.baseMs);
});
