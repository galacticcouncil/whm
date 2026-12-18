import assert from "node:assert/strict";
import test from "node:test";

import { engineOptions } from "./app";
import { NotYetDue } from "./retry";

const cfg = { spyEndpoint: "localhost:7073", redis: { host: "localhost", port: 6379 } };

test("the engine's backoff waits for a NotYetDue and backs off exponentially otherwise", () => {
  const backoff = { baseMs: 60_000, maxMs: 30 * 60_000 };
  const fn = engineOptions(cfg, { name: "t", backoff }).retryBackoffOptions?.backOffFn;
  assert.ok(fn);
  const due = Math.floor(Date.now() / 1000) + 86_400;
  const wait = fn(1, "custom", new NotYetDue(due));
  assert.ok(wait > 86_000_000 && wait <= 86_400_000 + backoff.baseMs);
  assert.equal(fn(1, "custom", new Error("x")), 120_000);
  assert.equal(fn(9, "custom", new Error("x")), backoff.maxMs);
});

test("no backoff configured: the engine keeps its own retry timing", () => {
  assert.equal(engineOptions(cfg, { name: "t", retries: 8 }).retryBackoffOptions, undefined);
});
