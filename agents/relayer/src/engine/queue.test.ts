import assert from "node:assert/strict";
import test from "node:test";

import * as winston from "winston";
import {
  ContractFunctionRevertedError,
  encodeErrorResult,
  parseAbi,
  type Account,
  type Hash,
  type PublicClient,
  type TransactionReceipt,
} from "viem";

import type { FeeOverrides } from "../utils/fees";
import { bumpFees, createQueue, type Task } from "./queue";
import { assertSuccess } from "./receipt";

const silent = winston.createLogger({ silent: true });
const ADDRESS = `0x${"11".repeat(20)}` as const;
const START: FeeOverrides = { kind: "eip1559", maxFeePerGas: 1_000n, maxPriorityFeePerGas: 0n };

const errors = parseAbi(["error MessageAlreadyProcessed()", "error Paused()"]);
const revert = (errorName: "MessageAlreadyProcessed" | "Paused") =>
  new ContractFunctionRevertedError({ abi: errors, data: encodeErrorResult({ abi: errors, errorName }), functionName: "x" });

type Tx = { label: string; nonce: number; hash: Hash; fees: FeeOverrides };

const tip = (f: FeeOverrides) => (f.kind === "legacy" ? f.gasPrice : f.maxPriorityFeePerGas);
const cap = (f: FeeOverrides) => (f.kind === "legacy" ? f.gasPrice : f.maxFeePerGas);

/** One wallet on one chain: a mempool that replaces only at +10% on both fee fields, and a contract that delivers each message once. */
class Chain {
  mined = 7;
  pool = new Map<Hash, Tx>();
  sends: Tx[] = [];
  receipts = new Map<Hash, TransactionReceipt>();
  minedAt = new Map<number, Hash>();
  delivered = new Set<string>();
  /** Runs at each receipt wait, so a test can mine or drop in between. */
  onWait: (hash: Hash, call: number) => void | Promise<void> = () => {};
  waits = 0;
  private serial = 0;

  send(label: string, nonce: number, fees: FeeOverrides): Hash {
    if (this.delivered.has(label)) throw revert("MessageAlreadyProcessed");
    if (nonce < this.mined) throw new Error("nonce too low");
    for (const [h, tx] of this.pool) {
      if (tx.nonce !== nonce) continue;
      if (cap(fees) * 10n < cap(tx.fees) * 11n || tip(fees) * 10n < tip(tx.fees) * 11n || tip(fees) === tip(tx.fees)) {
        throw new Error("replacement transaction underpriced");
      }
      this.pool.delete(h);
    }
    const hash = `0x${(++this.serial).toString(16).padStart(64, "0")}` as Hash;
    const tx = { label, nonce, hash, fees };
    this.pool.set(hash, tx);
    this.sends.push(tx);
    return hash;
  }

  mine(hash: Hash, status: "success" | "reverted" = "success"): void {
    const tx = this.pool.get(hash);
    assert.ok(tx, `${hash} is not pending`);
    assert.equal(tx.nonce, this.mined, "mined out of order");
    this.pool.delete(hash);
    this.mined++;
    this.minedAt.set(tx.nonce, hash);
    if (status === "success") this.delivered.add(tx.label);
    this.receipts.set(hash, { transactionHash: hash, status } as TransactionReceipt);
  }

  /** A transaction this queue did not send, at the next nonce. */
  foreign(): Hash {
    const hash = `0x${"ff".repeat(31)}${(++this.serial).toString(16).padStart(2, "0")}` as Hash;
    this.pool.set(hash, { label: "foreign", nonce: this.mined, hash, fees: START });
    return hash;
  }

  client(): PublicClient {
    return {
      getChainId: async () => 8453,
      getBalance: async () => 10n ** 21n,
      getGasPrice: async () => 1n,
      getTransactionCount: async ({ blockTag }: { blockTag?: string }) =>
        blockTag === "pending" ? Math.max(this.mined, ...[...this.pool.values()].map((t) => t.nonce + 1)) : this.mined,
      getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
        const r = this.receipts.get(hash);
        if (!r) throw new Error("receipt not found");
        return r;
      },
      waitForTransactionReceipt: async ({ hash }: { hash: Hash }) => {
        await this.onWait(hash, ++this.waits);
        await new Promise((r) => setTimeout(r, 1));
        const own = this.receipts.get(hash);
        if (own) return own;
        // viem follows a transaction that replaced this one at its nonce.
        const sent = this.sends.find((s) => s.hash === hash);
        const replacer = sent && this.minedAt.get(sent.nonce);
        if (replacer) return this.receipts.get(replacer)!;
        throw new Error("Timed out while waiting for transaction");
      },
    } as unknown as PublicClient;
  }
}

function setup(chain: Chain, extra: { discordWebhook?: string } = {}) {
  const queue = createQueue({
    publicClient: chain.client(),
    account: { address: ADDRESS } as Account,
    warnMultiplier: 1n,
    fees: async () => START,
    receiptTimeoutMs: 1,
    roundDelayMs: 1,
    ...extra,
  });
  const task = (label: string): Task => ({ label, logger: silent, submit: async (n, fees) => chain.send(label, n, fees!) });
  return { queue, task };
}

const at = (chain: Chain) => chain.sends.map((s) => `${s.label}@${s.nonce}`);
const settle = <X>(p: Promise<X>) => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
const until = async (cond: () => boolean) => {
  for (let i = 0; !cond(); i++) {
    assert.ok(i < 5_000, "condition never held");
    await new Promise((r) => setTimeout(r, 1));
  }
};
const T = { timeout: 10_000 };

test("a mined send resolves with its own receipt and moves the lane one nonce", T, async () => {
  const chain = new Chain();
  chain.onWait = (hash) => chain.mine(hash);
  const { queue, task } = setup(chain);
  assert.equal(await queue.init(), 7);
  const r = await queue.add(task("A"));
  assert.equal(r?.transactionHash, chain.sends[0].hash);
  assert.equal(queue.nonce, 8);
});

test("a pending send holds the nonce: later tasks wait, resends stay at the same nonce", T, async () => {
  const chain = new Chain();
  const { queue, task } = setup(chain);
  await queue.init();
  const a = queue.add(task("A"));
  const b = queue.add(task("B"));
  await until(() => chain.waits >= 4);
  assert.ok(at(chain).every((s) => s === "A@7"), "only A, only at 7");
  assert.equal(queue.nonce, 7);

  const last = [...chain.pool.keys()][0];
  chain.mine(last);
  chain.onWait = (hash) => chain.mine(hash);
  assert.equal((await a)?.transactionHash, last);
  assert.equal((await b)?.status, "success");
  assert.deepEqual(at(chain).filter((s) => s.startsWith("B")), ["B@8"]);
  assert.equal(chain.mined, 9);
});

test("each resend replaces the last: +12.5% on both fee fields, a zero tip raised too", T, async () => {
  const chain = new Chain();
  const { queue, task } = setup(chain);
  await queue.init();
  chain.onWait = (_hash, call) => {
    if (call === 4) chain.mine([...chain.pool.keys()][0]);
  };
  const r = await queue.add(task("A"));
  assert.equal(chain.sends.length, 4, "every resend was accepted as a replacement");
  for (let i = 1; i < chain.sends.length; i++) {
    const prev = chain.sends[i - 1].fees as Extract<FeeOverrides, { kind: "eip1559" }>;
    const next = chain.sends[i].fees as Extract<FeeOverrides, { kind: "eip1559" }>;
    assert.ok(next.maxFeePerGas * 1000n >= prev.maxFeePerGas * 1125n);
    assert.ok(next.maxPriorityFeePerGas * 1000n >= prev.maxPriorityFeePerGas * 1125n);
    assert.ok(next.maxPriorityFeePerGas > prev.maxPriorityFeePerGas);
  }
  assert.equal(r?.transactionHash, chain.sends[3].hash);
});

test("bumpFees raises a legacy gasPrice by at least 12.5% and at least 1 wei", () => {
  const legacy = bumpFees({ kind: "legacy", gasPrice: 1_000_001n });
  assert.equal(legacy.kind, "legacy");
  assert.ok(legacy.kind === "legacy" && legacy.gasPrice * 1000n >= 1_000_001n * 1125n);
  const tiny = bumpFees({ kind: "legacy", gasPrice: 1n });
  assert.ok(tiny.kind === "legacy" && tiny.gasPrice >= 2n);
});

test("fees stop rising after the bump limit; the send keeps going out at that price", T, async () => {
  const chain = new Chain();
  const { queue, task } = setup(chain);
  await queue.init();
  const a = settle(queue.add(task("A")));
  await until(() => chain.waits >= 30);
  const caps = chain.sends.map((s) => cap(s.fees));
  const top = caps[caps.length - 1];
  assert.ok(top < cap(START) * 4n, "bounded");
  assert.ok(caps.filter((c) => c === top).length === 1, "the capped price is sent once, then refused as known");
  chain.mine([...chain.pool.keys()][0]);
  assert.ok((await a).ok);
});

test("a dropped send is sent again at the same nonce; no nonce is skipped", T, async () => {
  const chain = new Chain();
  chain.onWait = (hash, call) => {
    if (call === 1) chain.pool.delete(hash);
    else chain.mine(hash);
  };
  const { queue, task } = setup(chain);
  await queue.init();
  const a = queue.add(task("A"));
  const b = queue.add(task("B"));
  assert.equal((await a)?.transactionHash, chain.sends[1].hash);
  await b;
  assert.deepEqual(at(chain), ["A@7", "A@7", "B@8"]);
  assert.equal(chain.mined, 9);
});

test("a reverted receipt is the task's outcome, and assertSuccess turns it into a throw", T, async () => {
  const chain = new Chain();
  chain.onWait = (hash) => chain.mine(hash, "reverted");
  const { queue, task } = setup(chain);
  await queue.init();
  const r = await queue.add(task("A"));
  assert.equal(r?.status, "reverted");
  assert.equal(queue.nonce, 8);
  assert.throws(() => assertSuccess(r, "A"));
  assert.doesNotThrow(() => assertSuccess(undefined, "A"));
  assert.doesNotThrow(() => assertSuccess({ status: "success" } as TransactionReceipt, "A"));
});

test("a nonce spent by a foreign transaction rejects the task and moves the lane past it", T, async () => {
  const chain = new Chain();
  chain.onWait = (_hash, call) => {
    if (call !== 1) return;
    chain.pool.clear();
    chain.mine(chain.foreign());
  };
  const { queue, task } = setup(chain);
  await queue.init();
  await assert.rejects(queue.add(task("A")));
  assert.equal(queue.nonce, 8);
  chain.onWait = (hash) => chain.mine(hash);
  assert.equal((await queue.add(task("A")))?.status, "success");
  assert.deepEqual(at(chain), ["A@7", "A@8"]);
});

test("a simulate verdict before any send: done resolves undefined, a failure rejects, the lane stays", T, async () => {
  const chain = new Chain();
  const { queue } = setup(chain);
  await queue.init();
  const done: Task = { label: "D", logger: silent, submit: async () => Promise.reject(revert("MessageAlreadyProcessed")) };
  const paused: Task = { label: "P", logger: silent, submit: async () => Promise.reject(revert("Paused")) };
  assert.equal(await queue.add(done), undefined);
  await assert.rejects(queue.add(paused));
  assert.equal(queue.nonce, 7);
  assert.equal(chain.sends.length, 0);
});

test("a resend that simulates as done while the first send is pending waits for that send's receipt", T, async () => {
  const chain = new Chain();
  const { queue } = setup(chain);
  await queue.init();
  let calls = 0;
  const a: Task = {
    label: "A",
    logger: silent,
    submit: async (n, fees) => (++calls === 1 ? chain.send("A", n, fees!) : Promise.reject(revert("MessageAlreadyProcessed"))),
  };
  const b = { label: "B", logger: silent, submit: async (n: number, fees?: FeeOverrides) => chain.send("B", n, fees!) };
  const ra = queue.add(a);
  const rb = queue.add(b);
  await until(() => chain.waits >= 4);
  assert.deepEqual(at(chain), ["A@7"], "B is not handed the nonce A's send occupies");
  chain.mine(chain.sends[0].hash);
  chain.onWait = (hash) => chain.mine(hash);
  assert.equal((await ra)?.transactionHash, chain.sends[0].hash);
  assert.equal((await rb)?.status, "success");
  assert.deepEqual(at(chain), ["A@7", "B@8"]);
});

test("a resend that fails while nothing is pending at the nonce ends the task; the lane does not loop", T, async () => {
  const chain = new Chain();
  const { queue, task } = setup(chain);
  await queue.init();
  let calls = 0;
  const a: Task = {
    label: "A",
    logger: silent,
    submit: async (n, fees) => {
      if (++calls === 1) return chain.send("A", n, fees!);
      // A revert viem cannot decode: no name.
      throw new ContractFunctionRevertedError({ abi: [], functionName: "x" });
    },
  };
  chain.onWait = (hash, call) => {
    if (call === 1) chain.pool.delete(hash);
  };
  await assert.rejects(queue.add(a));
  assert.equal(queue.nonce, 7, "nothing mined at 7, so the next task takes it");
  chain.onWait = (hash) => chain.mine(hash);
  assert.equal((await queue.add(task("B")))?.status, "success");
  assert.deepEqual(at(chain), ["A@7", "B@7"]);
});

test("a first send that fails with nothing out rejects at once; one refused while the nonce is occupied holds", T, async () => {
  const chain = new Chain();
  const { queue, task } = setup(chain);
  await queue.init();
  const broken: Task = { label: "X", logger: silent, submit: async () => Promise.reject(new Error("fetch failed")) };
  await assert.rejects(queue.add(broken));
  assert.equal(queue.nonce, 7);

  const other = chain.foreign();
  let done = false;
  const held = settle(queue.add(broken)).then((r) => ((done = true), r));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(done, false, "held while a transaction is pending at 7");
  chain.mine(other);
  const r = await held;
  assert.equal(r.ok, false);
  chain.onWait = (hash) => chain.mine(hash);
  assert.equal((await queue.add(task("B")))?.status, "success");
  assert.deepEqual(at(chain), ["B@8"]);
});

test("a lagging receipt wait: the spent nonce is read and the task gets its own receipt", T, async () => {
  const chain = new Chain();
  const client = chain.client();
  client.waitForTransactionReceipt = (async ({ hash }: { hash: Hash }) => {
    if (chain.pool.has(hash)) chain.mine(hash);
    throw new Error("Timed out");
  }) as never;
  const queue = createQueue({
    publicClient: client,
    account: { address: ADDRESS } as Account,
    warnMultiplier: 1n,
    fees: async () => START,
    receiptTimeoutMs: 1,
    roundDelayMs: 1,
  });
  await queue.init();
  const r = await queue.add({ label: "A", logger: silent, submit: async (n, fees) => chain.send("A", n, fees!) });
  assert.equal(r?.transactionHash, chain.sends[0].hash);
  assert.equal(chain.sends.length, 1);
  assert.equal(queue.nonce, 8);
});

test("nonce too low at the first send: the task goes again at the chain's nonce", T, async () => {
  const chain = new Chain();
  chain.onWait = (hash) => chain.mine(hash);
  const { queue, task } = setup(chain);
  await queue.init();
  chain.mined = 9;
  assert.equal((await queue.add(task("A")))?.status, "success");
  assert.deepEqual(at(chain), ["A@9"]);
});

test("a held lane alerts once per held task", T, async () => {
  const posts: string[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    posts.push(JSON.parse(init.body).content);
    return new Response(null, { status: 204 });
  }) as never;
  try {
    const chain = new Chain();
    const { queue, task } = setup(chain, { discordWebhook: "https://discord.invalid/hook" });
    await queue.init();
    const a = queue.add(task("A"));
    await until(() => chain.waits >= 25);
    assert.equal(posts.length, 1);
    chain.mine([...chain.pool.keys()][0]);
    await a;

    const b = queue.add(task("B"));
    await until(() => chain.waits >= 50);
    assert.equal(posts.length, 2, "the next held task alerts on its own");
    chain.mine([...chain.pool.keys()][0]);
    await b;
  } finally {
    globalThis.fetch = saved;
  }
});
