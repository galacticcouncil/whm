import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { inclusions } from "./blockchair";
import { BLOCKCHAIR, ZECBLOCK } from "./consts";

const A = "aa".repeat(32);
const B = "bb".repeat(32);
const C = "cc".repeat(32);

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Upstreams by exact URL; anything else is an unexpected request. */
function upstreams(table: Record<string, Response>): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    calls.push(String(url));
    const reply = table[String(url)];
    if (!reply) throw new TypeError(`unexpected upstream ${url}`);
    return reply.clone();
  }) as typeof fetch;
  return calls;
}

test("Blockchair answers a batch in one request", async () => {
  const calls = upstreams({
    [`${BLOCKCHAIR}/dashboards/transactions/${A},${B}`]: Response.json({
      data: {
        [A]: { transaction: { block_id: 3_695_551, time: "2026-12-20 04:40:33" } },
        [B]: { transaction: { block_id: -1, time: "2026-12-20 04:41:00" } },
      },
    }),
  });
  const out = await inclusions([A, B]);
  assert.deepEqual([...out], [[A, { block: 3_695_551, blockTimestamp: 1_797_741_633_000 }]]);
  assert.equal(calls.length, 1);
});

test("a batch Blockchair fails on is read from ZecBlock", async () => {
  const calls = upstreams({
    [`${BLOCKCHAIR}/dashboards/transactions/${A},${B},${C}`]: Response.json(
      { data: null, context: { code: 430, error: "blacklisted" } },
      { status: 430 },
    ),
    [`${ZECBLOCK}/transactions/${A}/summary`]: Response.json({
      data: { txid: A, blockHeight: 3_695_551, blockTime: 1_797_741_633, isCanonical: true },
    }),
    [`${ZECBLOCK}/transactions/${B}/summary`]: Response.json(
      { status: 404, detail: "Transaction not found" },
      { status: 404 },
    ),
    [`${ZECBLOCK}/transactions/${C}/summary`]: Response.json({
      data: { txid: C, blockHeight: 3_600_000, blockTime: 1_795_000_000, isCanonical: false },
    }),
  });
  const out = await inclusions([A, B, C]);
  assert.deepEqual([...out], [[A, { block: 3_695_551, blockTimestamp: 1_797_741_633_000 }]]);
  assert.equal(calls.length, 4);
});

test("both failing is an error, not an empty answer", async () => {
  upstreams({
    [`${BLOCKCHAIR}/dashboards/transactions/${A}`]: new Response("quota", { status: 402 }),
    [`${ZECBLOCK}/transactions/${A}/summary`]: new Response("busy", { status: 429 }),
  });
  await assert.rejects(inclusions([A]), /blockchair: 402.*zecblock: 429/);
});
