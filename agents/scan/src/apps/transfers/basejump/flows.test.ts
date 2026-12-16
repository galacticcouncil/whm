import assert from "node:assert/strict";
import test from "node:test";

import type { LogEvent, Queryable } from "../../../types";
import { basejump, STATUS } from "./flows";

const LANDING = "0x70e9b12c3b19cb5f0e59984a5866278ab69df976";
const USDC = "0x0000000000000000000000000000000100000015";
const EURC = "0x000000000000000000000000000000010000002c";

const leg = (name: string) => basejump.legs.find((l) => l.abi?.name === name)!;

const event = (name: string, destAsset: string, id: bigint): [Record<string, unknown>, LogEvent] => {
  const args = { id, sourceAsset: "0x" + "ab".repeat(20), destAsset, recipient: "0x" + "11".repeat(32), amount: 5n };
  return [args, { chain: "hydration", role: "basejump-landing", address: LANDING, ref: { txHash: "0x01", logIndex: 0 } as never, eventName: name, args }];
};

/** A drain transaction whose queued rows are `rows`, by pending id. */
function fakeDb(rows: Map<string, string>) {
  const db = {
    async query(_sql: string, params: unknown[]) {
      const id = rows.get(params[0] as string);
      return { rows: id ? [{ id }] : [] };
    },
  } as unknown as Queryable;
  return { db };
}

test("queue ids are per lane: the same id in two assets is two payouts", () => {
  const [usdc, usdcEv] = event("TransferQueued", USDC, 0n);
  const [eurc, eurcEv] = event("TransferQueued", EURC, 0n);
  const a = leg("TransferQueued").patch(usdc, usdcEv).pending_id;
  const b = leg("TransferQueued").patch(eurc, eurcEv).pending_id;
  assert.notEqual(a, b);
});

for (const name of ["PendingTransferFulfilled", "PendingTransferRemoved"]) {
  test(`${name} settles the row its lane queued`, async () => {
    const [queued, queuedEv] = event("TransferQueued", EURC, 3n);
    const pendingId = leg("TransferQueued").patch(queued, queuedEv).pending_id as string;
    const { db } = fakeDb(new Map([[pendingId, "init-base-9"]]));
    const [args, ev] = event(name, EURC, 3n);
    assert.equal(await leg(name).key(args, ev, db), "init-base-9");
    const [other, otherEv] = event(name, USDC, 3n);
    assert.notEqual(await leg(name).key(other, otherEv, db), "init-base-9");
  });
}

test("a removed payout is terminal, ranks with fulfilled, and needs a queued one", () => {
  assert.equal(basejump.states.removed, basejump.states.fulfilled);
  assert.equal(basejump.requires?.removed, "queued");
  assert.equal(leg("PendingTransferRemoved").state, "removed");
});

test("every state past initiated has a status, and only a payout counts as completed", () => {
  for (const state of Object.keys(basejump.states)) {
    if (state !== "initiated") assert.ok(STATUS[state], state);
  }
  assert.equal(STATUS.queued, "held");
  assert.equal(STATUS.removed, "failed");
  assert.deepEqual(
    Object.keys(STATUS).filter((s) => STATUS[s] === "completed").sort(),
    ["completed", "fulfilled"],
  );
});
