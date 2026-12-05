import assert from "node:assert/strict";
import { test } from "node:test";

// The config reads these at import; nothing here reaches NEAR or 1Click.
const unused = [
  "RPC_NEAR",
  "ROUTER",
  "NEAR_ACCOUNT",
  "NEAR_PRIVKEY",
  "ONECLICK_KEY",
];
for (const k of unused) process.env[k] ??= "x";
process.env.SCAN_API = "https://scan.example/";
const { newestOrder } = await import("./scan");

test("the order to swap is the newest forwarded or swapped, not the newest published", async () => {
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify({ items: [{ seq: "329" }] }));
  }) as typeof fetch;
  try {
    const order = await newestOrder("0xpath", 1_000);
    assert.equal(order?.seq, "329");
  } finally {
    globalThis.fetch = realFetch;
  }
  const q = new URL(asked[0]).searchParams;
  assert.equal(new URL(asked[0]).pathname, "/api/orders");
  assert.deepEqual(
    [
      q.get("authPath"),
      q.get("publishedAfter"),
      q.get("state"),
      q.get("limit"),
    ],
    ["0xpath", "1000", "forwarded,swapped", "1"],
  );
});
