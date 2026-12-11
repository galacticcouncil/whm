import assert from "node:assert/strict";
import { test } from "node:test";

import { claimOf } from "./utils";

test("the claim is the cost with a block's rise and the 30% margin", () => {
  // 0.000049 ETH × 1.125 × 1.3 = 0.0000716625 ETH, well under a 0.000238 ETH ceiling.
  assert.equal(claimOf(49_000_000_000_000n, 238_000_000_000_000n), 71_662_500_000_000n);
});

test("the claim never exceeds the ceiling", () => {
  assert.equal(claimOf(200_000_000_000_000n, 238_000_000_000_000n), 238_000_000_000_000n);
  assert.equal(claimOf(238_000_000_000_000n, 238_000_000_000_000n), 238_000_000_000_000n);
});
