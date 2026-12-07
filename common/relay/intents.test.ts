import assert from "node:assert/strict";
import { test } from "node:test";

import { FLOOR_WEI, MARGIN_BPS, floorFee } from "./intents";

test("the floor is 0.3 gwei with the SDK's 20% margin", () => {
  assert.equal(FLOOR_WEI, 300_000_000n);
  assert.equal(MARGIN_BPS, 2_000n);
});

test("the floor fee is the gas at the floor level with the margin", () => {
  // 500k gas × 0.3 gwei × 1.2 = 0.00018 ETH.
  assert.equal(floorFee(500_000n), 180_000_000_000_000n);
});
