import assert from "node:assert/strict";
import { test } from "node:test";

import type { Terms } from "./terms";
import { cachedRecipientValid, delivery, isInvalidAddress, recipientValid, routeFor, type AcceptsAddress, type UtxoRoute } from "./utxo";

const ZEC = "nep141:zec.omft.near";
const ROUTE: UtxoRoute = {
  withdraw: "withdraw-zec.hydration-whm.near",
  path_prefix: "zcash:v1:",
  address_prefixes: ["t1", "t3"],
  min_amount: "100000",
};
const t: Terms = {
  maxSlippageBps: 300n,
  maxFillMultiplier: 2n,
  minOutPerIn: 0n,
  minDelivery: 1n,
  deadlineMs: 0,
  recipientKind: 0,
  destinationAsset: ZEC,
  recipient: "t1KPVSRgnFHPBWMJLC7taJioN6m5Q6jVBma",
};

test("a transparent address of a routed token takes the route", () => {
  assert.equal(routeFor(t, { [ZEC]: ROUTE }), ROUTE);
  assert.equal(routeFor({ ...t, recipient: "t3Vz22vK5z2LcKEdg16Yv4FFneEL1zg9ojd" }, { [ZEC]: ROUTE }), ROUTE);
});

test("anything else stays on POA", () => {
  assert.equal(routeFor(t, {}), undefined);
  assert.equal(routeFor({ ...t, recipient: "zs1z7rejlpsa98s2rrrfkwmaxu53e4ue0ulcrw0h4x5g8jl04tak0d3mm47vdtahatqrlkngh9sly" }, { [ZEC]: ROUTE }), undefined);
  assert.equal(routeFor({ ...t, recipientKind: 1, recipient: "t1x.near" }, { [ZEC]: ROUTE }), undefined);
  assert.equal(routeFor({ ...t, destinationAsset: "nep141:wrap.near" }, { [ZEC]: ROUTE }), undefined);
});

test("the router delivers a transfer, native NEAR or a routed withdrawal — from the route's minimum", () => {
  const routes = { [ZEC]: ROUTE };
  assert.deepEqual(delivery(t, routes), { deliverable: true, minPayout: 100_000n });
  assert.deepEqual(delivery({ ...t, recipientKind: 1, recipient: "alice.near" }, routes), { deliverable: true, minPayout: 1n });
  assert.deepEqual(delivery({ ...t, destinationAsset: "nep141:wrap.near", recipient: "alice.near" }, routes), { deliverable: true, minPayout: 1n });
  assert.deepEqual(delivery(t, {}), { deliverable: false, minPayout: 1n });
});

/** A withdraw contract that takes `valid` and panics `InvalidAddress` on anything else. */
function withdrawTaking(valid: string): AcceptsAddress & { asked: string[] } {
  const asked: string[] = [];
  return Object.assign(async (withdraw: string, address: string) => {
    asked.push(`${withdraw} ${address}`);
    return address === valid;
  }, { asked });
}

test("a routed withdrawal's address must pass the withdraw contract, not only its prefix", async () => {
  const routes = { [ZEC]: ROUTE };
  const accepts = withdrawTaking(t.recipient);
  assert.equal(await recipientValid(t, routes, accepts), true);
  // The right prefix, a broken checksum: the router would swap it, the withdraw contract never pays it.
  assert.equal(await recipientValid({ ...t, recipient: "t1KPVSRgnFHPBWMJLC7taJioN6m5Q6jVBmb" }, routes, accepts), false);
  assert.deepEqual(accepts.asked, [
    `${ROUTE.withdraw} ${t.recipient}`,
    `${ROUTE.withdraw} t1KPVSRgnFHPBWMJLC7taJioN6m5Q6jVBmb`,
  ]);
  assert.equal(await recipientValid({ ...t, recipient: "zs1notaroute" }, routes, accepts), false);
});

test("a transfer or a wNEAR withdrawal needs a NEAR account id, as the router does", async () => {
  const never: AcceptsAddress = async () => assert.fail("no withdraw contract is asked");
  const routes = { [ZEC]: ROUTE };
  assert.equal(await recipientValid({ ...t, recipientKind: 1, recipient: "alice.near" }, routes, never), true);
  assert.equal(await recipientValid({ ...t, recipientKind: 1, recipient: "Alice.Near" }, routes, never), false);
  const wnear = { ...t, destinationAsset: "nep141:wrap.near" };
  assert.equal(await recipientValid({ ...wnear, recipient: "bob.near" }, routes, never), true);
  assert.equal(await recipientValid({ ...wnear, recipient: "bob..near" }, routes, never), false);
});

test("a withdraw contract that cannot be asked fails the check rather than refusing the recipient", async () => {
  const down: AcceptsAddress = async () => {
    throw new Error("fetch failed");
  };
  await assert.rejects(recipientValid(t, { [ZEC]: ROUTE }, down), /fetch failed/);
});

test("a verdict is asked once per terms; a failed ask holds the swap for one pass only", async () => {
  const routes = { [ZEC]: ROUTE };
  const cache = new Map<string, boolean>();
  const warned: string[] = [];
  const warn = (m: string) => warned.push(m);
  let calls = 0;
  let down = true;
  const flaky: AcceptsAddress = async () => {
    calls++;
    if (down) throw new Error("Unknown RPC error");
    return true;
  };

  assert.equal(await cachedRecipientValid(cache, "p", t, routes, flaky, warn), false);
  assert.equal(cache.has("p"), false);
  assert.match(warned[0], /recipient check failed \(Unknown RPC error\)/);

  down = false;
  assert.equal(await cachedRecipientValid(cache, "p", t, routes, flaky, warn), true);
  assert.equal(await cachedRecipientValid(cache, "p", t, routes, flaky, warn), true);
  assert.equal(calls, 2);

  const bad = { ...t, recipient: "t1KPVSRgnFHPBWMJLC7taJioN6m5Q6jVBmb" };
  const accepts = withdrawTaking(t.recipient);
  assert.equal(await cachedRecipientValid(cache, "q", bad, routes, accepts, warn), false);
  assert.equal(await cachedRecipientValid(cache, "q", bad, routes, accepts, warn), false);
  assert.equal(accepts.asked.length, 1);
  assert.equal(cache.get("q"), false);
  assert.equal(warned.length, 2);
  assert.match(warned[1], /cannot be paid/);
});

test("only the withdraw contract's InvalidAddress panic refuses an address", () => {
  // As near-api-js reports a `path_of` view on mainnet.
  const panic = new Error('wasm execution failed with error: HostError(GuestPanic { panic_msg: "InvalidAddress" })');
  assert.equal(isInvalidAddress(panic), true);
  assert.equal(isInvalidAddress(new Error("Account withdraw-zec.hydration-whm.near does not exist at block height 1")), false);
  assert.equal(isInvalidAddress(new TypeError("fetch failed")), false);
  assert.equal(isInvalidAddress(undefined), false);
});
