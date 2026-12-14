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

const poked = updates.legs.find((l) => l.role === "gated-oracle")!;
const poke = { roundId: 17_959_325n, price: 160_101_061_625n, sourceUpdatedAt: 1_796_348_146n };
const gateEv = (address: string) =>
  ({ chain: "hydration", role: "gated-oracle", address, ref, eventName: "Poked", args: {} }) as LogEvent;

test("a DIA gate's poke delivers its key's round, by the DIA timestamp", async () => {
  const k = await poked.key(poke, gateEv("0x20566d81Eb8960B9A03004F19492A0211559Df05"), null as never);
  assert.equal(k, `dia:${keccak256(toBytes("ETH/USD"))}:1796348146`);
});

test("a pool share's poke is a delivered row of its own under ema", async () => {
  const gate = "0xC4209e6516072E31E1Be95e5214c1bB57a76E580";
  assert.equal(
    await poked.key(poke, gateEv(gate), null as never),
    `ema:${keccak256(toBytes("2-Pool-HUSDC"))}:1796348146`,
  );
  const row = poked.patch(poke, gateEv(gate));
  assert.equal(row.source_chain, "ema");
  assert.equal(row.value, "1601010616250000000000");
  assert.equal(row.receiver, gate.toLowerCase());
});

test("a poke of a retired gate is dropped", async () => {
  assert.equal(await poked.key(poke, gateEv("0x7f3c81A4b81db5A7f10A3a34298b74630d54a27d"), null as never), null);
});

const stored = updates.legs.find((l) => l.role === "gated-oracle" && l.abi?.name === "PriceUpdated")!;

test("a gate's seed is its first delivery, at the deploy's block time; a poke's round is Poked's", async () => {
  const gate = gateEv("0x88B8192464Ee72399f7023DeA852651343C8880a");
  const seed = { roundId: 1n, answer: 100_009_530n, timestamp: 1_796_846_268n };
  assert.equal(await stored.key(seed, gate, null as never), `dia:${keccak256(toBytes("USDC/USD"))}:1796846268`);
  assert.equal(stored.patch(seed, gate).value, "1000095300000000000");
  assert.equal(await stored.key({ ...seed, roundId: 2n }, gate, null as never), null);
});
