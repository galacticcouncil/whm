import assert from "node:assert/strict";
import { test } from "node:test";

import Fastify from "fastify";
import { parseGwei } from "viem";

import type { Level } from "./gas-level";
import type { ChainQuoter, GasEstimate, IntentsV2Quoter } from "./types";

// config.ts reads its RPC at import; nothing here reaches it.
process.env.ETH_RPC ??= "http://127.0.0.1:1";
const { routes } = await import("./routes");

const V1_GAS: GasEstimate = { total: 650_000n, intrinsic: 21_000n, calldata: 69_000n, execution: 560_000n, signatures: 13, calldataBytes: 4_000 };
const V2_GAS: GasEstimate = { total: 510_000n, intrinsic: 21_000n, calldata: 17_000n, execution: 472_000n, signatures: 13, calldataBytes: 1_284 };

const v1: ChainQuoter = {
  name: "ethereum",
  estimateGas: async () => V1_GAS,
  gasPrice: async () => parseGwei("1"),
  isNative: (a) => a === "native",
};

/**
 * @param level The level, or undefined while loading.
 * @param spot The base fee now.
 * @returns A server answering /relay-fee.
 */
function server(level: Level | undefined, spot = parseGwei("0.4")) {
  const quoter: IntentsV2Quoter = {
    estimateGasV2: async () => V2_GAS,
    baseFee: async () => spot,
    tip: async () => parseGwei("0.01"),
  };
  const app = Fastify();
  routes({ ethereum: v1 }, { quoter, level: { level: () => level }, spikeFactor: 5n, marginBps: 2_000n })(app);
  return app;
}

const LEVEL: Level = { wei: parseGwei("0.35"), basis: "average", medianWei: parseGwei("0.2"), hours: 168 };

test("v2 is priced at the level plus the tip, with the shared margin whatever the caller asks", async () => {
  const res = await server(LEVEL).inject("/v2/relay-fee?marginBps=0");
  assert.equal(res.statusCode, 200);
  const q = res.json();
  assert.equal(q.marginBps, "2000");
  const price = parseGwei("0.36");
  assert.equal(q.gasPriceWei, price.toString());
  assert.equal(q.costNativeWei, (V2_GAS.total * price).toString());
  assert.equal(q.feeRequested, ((V2_GAS.total * price * 12n) / 10n).toString());
  assert.deepEqual([q.levelGasPriceWei, q.spotGasPriceWei, q.basis], [
    LEVEL.wei.toString(),
    parseGwei("0.4").toString(),
    "average",
  ]);
  assert.equal(q.gas.execution, "472000");
});

test("v2 refuses while the history loads", async () => {
  const res = await server(undefined).inject("/v2/relay-fee");
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().error, "gas history loading");
});

test("during a spike v2 still quotes the level's fee, flagged", async () => {
  const calm = (await server(LEVEL).inject("/v2/relay-fee")).json();
  const res = await server(LEVEL, parseGwei("1.75") + 1n).inject("/v2/relay-fee");
  assert.equal(res.statusCode, 200);
  const q = res.json();
  assert.equal(q.spike, true);
  assert.equal(calm.spike, false);
  assert.equal(q.feeRequested, calm.feeRequested);
  assert.equal(q.spotGasPriceWei, (parseGwei("1.75") + 1n).toString());
});

test("v1's /relay-fee is priced at spot as before", async () => {
  const res = await server(LEVEL).inject("/relay-fee?chain=ethereum&marginBps=2000");
  assert.equal(res.statusCode, 200);
  const q = res.json();
  assert.equal(q.gasPriceWei, parseGwei("1").toString());
  assert.equal(q.feeRequested, ((V1_GAS.total * parseGwei("1") * 12n) / 10n).toString());
  assert.equal(q.levelGasPriceWei, undefined);
  assert.equal(q.gas.execution, "560000");
});
