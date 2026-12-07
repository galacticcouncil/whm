import assert from "node:assert/strict";
import { test } from "node:test";

import { parseEther } from "viem";

import { decide, type Limits } from "./limits";

// The floor fee at this gas is 500k × 0.3 gwei × 1.2 = 0.00018 ETH (@whm/common/relay).
const LIMITS: Limits = { maxCostMultiple: 3n };
const GAS = 500_000n;

test("within its ceiling an order is always relayed, whatever its ceiling", () => {
  assert.deepEqual(decide({ cost: parseEther("0.0001"), ceiling: parseEther("0.0001"), gas: GAS }, LIMITS), {
    relay: true,
    loss: 0n,
  });
  // A lowball still goes when gas allows it.
  assert.deepEqual(decide({ cost: 1n, ceiling: 2n, gas: GAS }, LIMITS), { relay: true, loss: 0n });
});

test("above its ceiling, a ceiling below the floor fee waits", () => {
  const ceiling = parseEther("0.00018") - 1n;
  assert.deepEqual(decide({ cost: ceiling + 1n, ceiling, gas: GAS }, LIMITS), { relay: false, reason: "below-floor" });
});

test("above its ceiling, an honest order is relayed at a loss up to the multiple", () => {
  const ceiling = parseEther("0.0002");
  assert.deepEqual(decide({ cost: ceiling * 3n, ceiling, gas: GAS }, LIMITS), {
    relay: true,
    loss: ceiling * 2n,
  });
  assert.deepEqual(decide({ cost: ceiling * 3n + 1n, ceiling, gas: GAS }, LIMITS), { relay: false, reason: "multiple" });
});

test("at exactly the floor fee the ceiling counts as honest", () => {
  const ceiling = parseEther("0.00018");
  assert.deepEqual(decide({ cost: ceiling + 10n, ceiling, gas: GAS }, LIMITS), { relay: true, loss: 10n });
});
