import assert from "node:assert/strict";
import { test } from "node:test";

import type { ConnectorConfig } from "../chains";

import { pickCoin, spend, type Coin } from "./coins";

const CONFIG = {
  withdraw_bridge_fee: { fee_min: "0", fee_rate: 0 },
  min_change_amount: "1000",
} as unknown as ConnectorConfig;

test("two accounts of one pass that fit the same coin get two different coins", () => {
  const coins: Coin[] = [
    ["aa@0", 50_000n],
    ["bb@1", 80_000n],
    ["cc@2", 9_000n],
  ];
  const first = pickCoin(coins, CONFIG, 20_000n, 100n);
  assert.equal(first, "aa:0");
  spend(coins, first);
  assert.equal(pickCoin(coins, CONFIG, 20_000n, 100n), "bb:1");
  assert.deepEqual(coins, [
    ["bb@1", 80_000n],
    ["cc@2", 9_000n],
  ]);
});

test("spending a coin the set does not hold changes nothing", () => {
  const coins: Coin[] = [["aa@0", 50_000n]];
  spend(coins, "zz:9");
  assert.deepEqual(coins, [["aa@0", 50_000n]]);
});
