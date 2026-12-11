import assert from "node:assert/strict";
import { test } from "node:test";

import type { Redis } from "ioredis";

import { Store, type Withdrawal } from "./store";

/** The Redis commands `add` and `open` use, over plain maps. */
function fakeRedis() {
  const kv = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const set = (k: string) => sets.get(k) ?? sets.set(k, new Set()).get(k)!;
  return {
    kv,
    sets,
    redis: {
      set: async (k: string, v: string, nx?: string) => {
        if (nx === "NX" && kv.has(k)) return null;
        kv.set(k, v);
        return "OK";
      },
      get: async (k: string) => kv.get(k) ?? null,
      sadd: async (k: string, m: string) => (set(k).has(m) ? 0 : (set(k).add(m), 1)),
      smembers: async (k: string) => [...set(k)],
      mget: async (keys: string[]) => keys.map((k) => kv.get(k) ?? null),
      expire: async () => 1,
    } as unknown as Redis,
  };
}

const W: Withdrawal = {
  chain: "zcash",
  sequence: "7",
  account: "ab".repeat(32),
  address: "t1KPVSRgnFHPBWMJLC7taJioN6m5Q6jVBma",
  amount: "100000",
  block: "1",
  state: "open",
  createdAt: 1,
  updatedAt: 1,
};

test("a record written but never indexed as open is put back by the replay", async () => {
  const r = fakeRedis();
  const store = new Store(r.redis, "utxo");
  // The crash: the record's value landed, its id never reached the open set.
  r.kv.set("utxo:zcash:7", JSON.stringify(W));
  assert.deepEqual(await store.open(), []);

  assert.equal(await store.add(W), false);
  assert.deepEqual(await store.open(), [W]);
});

test("a replay never reopens a closed record", async () => {
  const r = fakeRedis();
  const store = new Store(r.redis, "utxo");
  r.kv.set("utxo:zcash:7", JSON.stringify({ ...W, state: "withdrawn" }));
  assert.equal(await store.add(W), false);
  assert.deepEqual(await store.open(), []);
});

test("a new record is added and listed open", async () => {
  const r = fakeRedis();
  const store = new Store(r.redis, "utxo");
  assert.equal(await store.add(W), true);
  assert.deepEqual(await store.open(), [W]);
});
