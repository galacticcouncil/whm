import assert from "node:assert/strict";
import { test } from "node:test";

import { alerts, orderFields, type OrderView } from "./alerts";

const DEPOSIT = "0xbb90de6070f7ca255b6fa7de671942e575308211";
const VAA_ID =
  "73/000000000000000000000000c0ffee0000000000000000000000000000000000/4211";
const SENT_S = 1_796_000_000;

const order: OrderView = {
  sequence: 4211n,
  amount: 2_500_000_000_000_000n,
  forward: { depositAddress: DEPOSIT, maxRelayFee: 150_000_000_000_000n },
  vaaId: VAA_ID,
  vaaTimestamp: SENT_S,
};

test("every relayer alert is headed intent-relayer [action], with its level", () => {
  const now = (SENT_S + 3_600) * 1000;
  const heads = [
    alerts.waiting(order, 400_000_000_000_000n, "pool", now, 3_600),
    alerts.poolEmpty(10_000_000_000_000n, 250_000_000_000_000n),
    alerts.notDeliverable(order, "SettlementNotReleased", now, 3_600),
    alerts.gaveUp(order, "fee 4e14 > ceiling 1.5e14", 26, now, 3_600),
    alerts.noForward(4211n, VAA_ID),
    alerts.notAuthorized("0x1111111111111111111111111111111111111111"),
    alerts.gas("ethereum (1) | 0.01 ETH", "warn"),
    alerts.gas("ethereum (1) | 0 ETH", "error"),
  ].map((a) => [a.component, a.action, a.level]);
  assert.deepEqual(heads, [
    ["intent-relayer", "waiting on gas", "warn"],
    ["intent-relayer", "margin pool empty", "warn"],
    ["intent-relayer", "not deliverable", "warn"],
    ["intent-relayer", "gave up", "error"],
    ["intent-relayer", "no forwarding instruction", "error"],
    ["intent-relayer", "not an authorized relayer", "warn"],
    ["intent-relayer", "gas low", "warn"],
    ["intent-relayer", "out of gas", "error"],
  ]);
});

test("an order shows its amounts in ETH, how long it waited, the window and its links", () => {
  const halfHourIn = (SENT_S + 1_800) * 1000;
  assert.deepEqual(orderFields(order, halfHourIn, 3_600), [
    ["Sequence", "4211"],
    ["Amount", "0.0025 ETH"],
    ["Ceiling", "0.00015 ETH"],
    ["Waiting", "30min"],
    ["Exclusive window", "30min left"],
    ["Deposit", `[0xbb90de…08211](https://etherscan.io/address/${DEPOSIT})`],
    ["VAA", `[wormholescan ↗](https://wormholescan.io/#/tx/${VAA_ID})`],
  ]);
  const dayIn = (SENT_S + 86_400) * 1000;
  assert.equal(
    orderFields(order, dayIn, 3_600)[4]![1],
    "lapsed — anyone may claim the whole ceiling",
  );
  assert.equal(orderFields(order, dayIn, 3_600)[3]![1], "1d");
});

test("waiting on gas, the cost now leads and the reason is said", () => {
  const now = (SENT_S + 3_600) * 1000;
  const a = alerts.waiting(order, 400_000_000_000_000n, "below-floor", now, 3_600);
  assert.deepEqual(a.fields![0], ["Cost now", "0.0004 ETH"]);
  assert.match(a.details!, /below the quoter's floor fee/);
  assert.match(alerts.waiting(order, 1n, "multiple", now, 3_600).details!, /the most the relayer pays/);
  assert.match(alerts.waiting(order, 1n, "pool", now, 3_600).details!, /margin pool cannot cover/);
});
