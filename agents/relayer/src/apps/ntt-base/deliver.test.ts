import assert from "node:assert/strict";
import test from "node:test";

import {
  encodeAbiParameters,
  encodeEventTopics,
  pad,
  type Address,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from "viem";

import type { ChainClients } from "../../clients/hydration";
import { managerDigest } from "../../engine/ntt";
import type { Queue, Task } from "../../engine/queue";
import { NotYetDue } from "../../engine/retry";
import logger from "../../logger";
import type { ParsedVaa } from "../../types";

import { attemptDelivery, deliverAbi, deliverOutbound } from "./deliver";
import type { OutboundNttRoute } from "./routes";

const MANAGER = `0x${"aa".repeat(20)}` as Address;
const TRANSCEIVER = `0x${"bb".repeat(20)}` as Address;
const BASE = 30;
const HEAD = 990n;
const MINED = 1_000n;
const TX = `0x${"01".repeat(32)}` as Hash;
const SIGNED_AT = 1_000;
const GRACE = 900;
const QUEUED_AT = 5_000n;
const LIMIT_DURATION = 3_600n;

const route: OutboundNttRoute = {
  token: "EURC",
  sourceEmitter: `0x${"cc".repeat(20)}`,
  destinationChain: BASE,
  manager: MANAGER,
  transceiver: TRANSCEIVER,
};

/** A transfer VAA carrying only what delivery reads: prefix, manager, manager payload length, toChain. */
function transferVaa(opts: { prefix?: string; manager?: Address; toChain?: number } = {}): ParsedVaa {
  const payload = Buffer.alloc(260);
  payload.write(opts.prefix ?? "9945ff10", 0, "hex");
  payload.write(pad(opts.manager ?? MANAGER, { size: 32 }).slice(2), 36, "hex");
  payload.writeUInt16BE(150, 68);
  payload.write("9945ff10", 136, "hex");
  payload.writeUInt16BE(opts.toChain ?? BASE, 213);
  const body = Buffer.concat([Buffer.alloc(51), payload]);
  const bytes = Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0]), body]);
  return { bytes, payload, sequence: 7n, emitterChain: 73, emitterAddress: Buffer.alloc(32), timestamp: SIGNED_AT };
}

const vaa = transferVaa();
const digest = managerDigest(vaa.emitterChain, vaa.payload);

function managerLog(eventName: "InboundTransferQueued" | "TransferRedeemed", d: Hash = digest, address = MANAGER) {
  return eventName === "TransferRedeemed"
    ? { address, topics: encodeEventTopics({ abi: deliverAbi, eventName, args: { digest: d } }), data: "0x" as Hex }
    : { address, topics: encodeEventTopics({ abi: deliverAbi, eventName }), data: encodeAbiParameters([{ type: "bytes32" }], [d]) };
}

function receipt(status: "success" | "reverted", logs: ReturnType<typeof managerLog>[] = []): TransactionReceipt {
  return { transactionHash: TX, status, blockNumber: MINED, logs } as unknown as TransactionReceipt;
}

type OnChain = "open" | "done" | "queued";

/**
 * Base as delivery sees it: the transfer's state per block, a queue that sends once, the send
 * mining as `mined`, and a record of every read and send.
 */
function harness(opts: {
  state?: Partial<Record<string, OnChain>>;
  mined?: TransactionReceipt;
  now?: number;
  /** The send's simulate refuses as done, after another delivery left the transfer in this state. */
  raced?: OnChain;
  /** The block number a cached read would serve; the node's head is served only uncached. */
  cached?: bigint;
}) {
  const reads: string[] = [];
  let racedTo: OnChain | undefined;
  let head = HEAD;
  const sends: { to: Address; functionName: string; args: readonly unknown[] }[] = [];
  // The race mines in a new block, so only reads at or after it see its state.
  const stateAt = (at: string) => (racedTo && BigInt(at) > HEAD ? racedTo : opts.state?.[at]) ?? "open";
  const publicClient = {
    getBlockNumber: async (a?: { cacheTime?: number }) => (a?.cacheTime === 0 ? head : (opts.cached ?? HEAD)),
    simulateContract: async () => ({}),
    // A block without a base fee prices the send as legacy.
    getBlock: async () => ({}),
    getGasPrice: async () => 1n,
    waitForTransactionReceipt: async (a: { hash: Hash }) => {
      assert.equal(a.hash, TX);
      return opts.mined ?? receipt("success", [managerLog("TransferRedeemed")]);
    },
    readContract: async (a: { functionName: string; blockNumber: bigint }) => {
      const at = a.blockNumber.toString();
      reads.push(at);
      const s = stateAt(at);
      switch (a.functionName) {
        case "isVAAConsumed":
        case "isMessageExecuted":
          return s !== "open";
        case "getInboundQueuedTransfer":
          return { amount: 1n, txTimestamp: s === "queued" ? QUEUED_AT : 0n, recipient: MANAGER };
        case "rateLimitDuration":
          return LIMIT_DURATION;
      }
      throw new Error(`unexpected read ${a.functionName}`);
    },
  };
  const wallet = {
    writeContract: async (a: { address: Address; functionName: string; args: readonly unknown[] }) => {
      sends.push({ to: a.address, functionName: a.functionName, args: a.args });
      return TX;
    },
  };
  const queue = {
    add: async (task: Task) => {
      if (opts.raced) {
        racedTo = opts.raced;
        head = HEAD + 1n;
        return undefined;
      }
      await task.submit(7);
    },
  } as unknown as Queue;
  const clients = { publicClient, wallet, account: { address: MANAGER } } as unknown as ChainClients;
  const deps = { clients, queue, log: logger, graceSeconds: GRACE, now: () => opts.now ?? 100_000 };
  const run = (v: ParsedVaa = vaa) => deliverOutbound(route, v, deps);
  const alerts: string[] = [];
  const attempt = (attempts: number) =>
    attemptDelivery(route, vaa, deps, { attempts, maxAttempts: 50 }, async (line) => alerts.push(line));
  return { run, reads, sends, attempt, alerts };
}

test("ignores what is not a transfer to this route's manager on Base", async () => {
  for (const v of [transferVaa({ prefix: "99455301" }), transferVaa({ manager: TRANSCEIVER }), transferVaa({ toChain: 2 })]) {
    const h = harness({});
    assert.equal(await h.run(v), "ignored");
    assert.deepEqual([h.reads, h.sends], [[], []]);
  }
});

test("inside the grace period: not yet due until timestamp + grace, nothing read", async () => {
  const h = harness({ now: SIGNED_AT + GRACE - 1 });
  await assert.rejects(h.run(), (e) => e instanceof NotYetDue && e.dueAt === SIGNED_AT + GRACE);
  assert.deepEqual([h.reads, h.sends], [[], []]);

  const due = harness({ now: SIGNED_AT + GRACE });
  assert.equal(await due.run(), "delivered");
});

test("already delivered: nothing sent, every read at one block", async () => {
  const h = harness({ state: { [HEAD.toString()]: "done" } });
  assert.equal(await h.run(), "already-delivered");
  assert.equal(h.sends.length, 0);
  assert.ok(h.reads.length > 0 && h.reads.every((at) => at === HEAD.toString()));
});

test("a cached block number behind the head does not hide a delivery", async () => {
  const h = harness({ cached: HEAD - 1n, state: { [HEAD.toString()]: "done" } });
  assert.equal(await h.run(), "already-delivered");
  assert.equal(h.sends.length, 0);
});

test("queued under the rate limit and not yet completable: not yet due, nothing sent", async () => {
  const completableAt = Number(QUEUED_AT + LIMIT_DURATION);
  const h = harness({ state: { [HEAD.toString()]: "queued" }, now: completableAt - 1 });
  await assert.rejects(h.run(), (e) => e instanceof NotYetDue && e.dueAt === completableAt);
  assert.equal(h.sends.length, 0);
});

test("queued and completable: completes it on the manager", async () => {
  const h = harness({ state: { [HEAD.toString()]: "queued" }, now: Number(QUEUED_AT + LIMIT_DURATION) });
  assert.equal(await h.run(), "delivered");
  assert.deepEqual(h.sends, [{ to: MANAGER, functionName: "completeInboundQueuedTransfer", args: [digest] }]);
});

test("open: delivers the VAA to the transceiver", async () => {
  const h = harness({});
  assert.equal(await h.run(), "delivered");
  assert.deepEqual(h.sends, [{ to: TRANSCEIVER, functionName: "receiveMessage", args: [`0x${vaa.bytes.toString("hex")}`] }]);
});

test("the simulate says done and Base reads done: already delivered", async () => {
  const h = harness({ raced: "done" });
  assert.equal(await h.run(), "already-delivered");
});

test("another delivery queued it between our read and our send: not yet due, not delivered", async () => {
  const h = harness({ raced: "queued" });
  await assert.rejects(h.run(), (e) => e instanceof NotYetDue && e.dueAt === Number(QUEUED_AT + LIMIT_DURATION));
});

test("the simulate says done while Base still reads open: throws", async () => {
  const h = harness({ raced: "open" });
  await assert.rejects(h.run(), (e) => !(e instanceof NotYetDue));
});

test("a delivery the rate limit queued is due when the receipt's block says", async () => {
  const h = harness({
    mined: receipt("success", [managerLog("InboundTransferQueued")]),
    state: { [MINED.toString()]: "queued" },
  });
  await assert.rejects(h.run(), (e) => e instanceof NotYetDue && e.dueAt === Number(QUEUED_AT + LIMIT_DURATION));
});

test("a reverted receipt throws", async () => {
  const h = harness({ mined: receipt("reverted", [managerLog("TransferRedeemed")]) });
  await assert.rejects(h.run(), (e) => !(e instanceof NotYetDue));
});

test("a receipt without the manager's verdict on this digest throws", async () => {
  const other = `0x${"ee".repeat(32)}` as Hash;
  for (const logs of [[], [managerLog("TransferRedeemed", other)], [managerLog("TransferRedeemed", digest, TRANSCEIVER)]]) {
    const h = harness({ mined: receipt("success", logs) });
    await assert.rejects(h.run(), (e) => !(e instanceof NotYetDue));
  }
});

test("the last attempt alerts when it fails, not yet due included; earlier attempts do not", async () => {
  const early = harness({ now: SIGNED_AT });
  await assert.rejects(early.attempt(49), NotYetDue);
  assert.equal(early.alerts.length, 0);

  const lastNotDue = harness({ now: SIGNED_AT });
  await assert.rejects(lastNotDue.attempt(50), NotYetDue);
  assert.equal(lastNotDue.alerts.length, 1);

  const lastFailed = harness({ mined: receipt("reverted", [managerLog("TransferRedeemed")]) });
  await assert.rejects(lastFailed.attempt(50));
  assert.equal(lastFailed.alerts.length, 1);

  const delivered = harness({});
  assert.equal(await delivered.attempt(50), "delivered");
  assert.equal(delivered.alerts.length, 0);
});
