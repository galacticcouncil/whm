import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, toBytes } from "viem";

import type { LogEvent } from "../../types";

// The flow loads the app's config, which wants a database it never touches here.
process.env.DATABASE_URL ??= "postgres://test@localhost/test";
const { updates } = await import("./flows");

const publish = updates.legs.find((l) => l.role === "dia-oracle")!;
const ETH_ORACLE = "0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5";
const ref = { chain: "hydration", blockNumber: "1", blockTimestamp: 1, txHash: "0x1", logIndex: 0 };
const ev = (address: string) =>
  ({ chain: "hydration", role: "dia-oracle", address, ref, eventName: "OracleUpdate", args: {} }) as LogEvent;
const write = (key: string) => ({ key, value: 160_101_061_625n, timestamp: 1_796_348_146n });

test("a DIA write to the contract its adapter reads is a publish, keyed by key and DIA timestamp", async () => {
  const k = await publish.key(write("ETH/USD"), ev(ETH_ORACLE), null as never);
  assert.equal(k, `dia:${keccak256(toBytes("ETH/USD"))}:1796348146`);
  const row = publish.patch(write("ETH/USD"), ev(ETH_ORACLE));
  assert.equal(row.source_chain, "dia");
  assert.equal(row.value, "1601010616250000000000");
  assert.equal(row.emitter, ETH_ORACLE);
});

test("the same key written to another DIA contract is not the money market's", async () => {
  assert.equal(await publish.key(write("ETH/USD"), ev("0xdee629af973ebf5bf261ace12ffd1900ac715f5e"), null as never), null);
});

test("a key the money market does not price by is dropped", async () => {
  assert.equal(await publish.key(write("AAVE/USD"), ev(ETH_ORACLE), null as never), null);
});
