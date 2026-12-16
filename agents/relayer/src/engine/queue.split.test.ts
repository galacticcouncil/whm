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
import { createQueue, type Task } from "./queue";

const silent = winston.createLogger({ silent: true });
const errors = parseAbi(["error MessageAlreadyProcessed()"]);
const done = () =>
  new ContractFunctionRevertedError({
    abi: errors,
    data: encodeErrorResult({ abi: errors, errorName: "MessageAlreadyProcessed" }),
    functionName: "receiveMessage",
  });

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Tx = { hash: Hash; msg: string; nonce: number; fees: FeeOverrides };
const fee = (f: FeeOverrides) => (f.kind === "legacy" ? [f.gasPrice, f.gasPrice] : [f.maxFeePerGas, f.maxPriorityFeePerGas]);

/**
 * One wallet behind a load balancer over two nodes with separate mempools. Each receipt wait and
 * nonce read lets the network move: switch nodes, drop a pending send, or mine one at the chain's
 * nonce. Some sends fail at the RPC, before or after the node took them. The contract delivers each message once; a second copy mines as reverted.
 */
class Net {
  mined = 0;
  nodes = [new Map<Hash, Tx>(), new Map<Hash, Tx>()];
  read = 0;
  sendTo = 0;
  sends: Tx[] = [];
  receipts = new Map<Hash, TransactionReceipt>();
  minedAt = new Map<number, Hash>();
  delivered = new Map<string, number>();
  violations: string[] = [];
  private serial = 0;

  constructor(private r: () => number) {}

  send(msg: string, nonce: number, fees: FeeOverrides): Hash {
    if (this.delivered.has(msg)) throw done();
    if (this.r() < 0.1) throw new Error("fetch failed");
    if (nonce < this.mined) throw new Error("nonce too low");
    if (nonce > this.mined) this.violations.push(`${msg}@${nonce} sent while chain at ${this.mined}`);
    const pool = this.nodes[this.sendTo];
    for (const [h, tx] of pool) {
      if (tx.nonce !== nonce) continue;
      const [c0, t0] = fee(tx.fees);
      const [c1, t1] = fee(fees);
      if (c1 * 10n < c0 * 11n || t1 * 10n < t0 * 11n || c1 <= c0 || t1 <= t0) {
        throw new Error("replacement transaction underpriced");
      }
      pool.delete(h);
    }
    const hash = `0x${(++this.serial).toString(16).padStart(64, "0")}` as Hash;
    const tx = { hash, msg, nonce, fees };
    pool.set(hash, tx);
    this.sends.push(tx);
    // The node took it, and its answer was lost.
    if (this.r() < 0.05) throw new Error("fetch failed");
    return hash;
  }

  step(): void {
    const x = this.r();
    if (x < 0.15) this.read = this.r() < 0.5 ? 0 : 1;
    else if (x < 0.3) this.sendTo = this.r() < 0.5 ? 0 : 1;
    else if (x < 0.4) {
      const pool = this.nodes[this.r() < 0.5 ? 0 : 1];
      const [first] = pool.keys();
      if (first) pool.delete(first);
    } else if (x < 0.75) {
      const ready = this.nodes.flatMap((n) => [...n.values()]).filter((t) => t.nonce === this.mined);
      if (ready.length) this.mine(ready[Math.floor(this.r() * ready.length)]);
    }
  }

  mine(tx: Tx): void {
    for (const pool of this.nodes) for (const [h, t] of pool) if (t.nonce === tx.nonce) pool.delete(h);
    this.mined++;
    this.minedAt.set(tx.nonce, tx.hash);
    const again = this.delivered.has(tx.msg);
    if (again) this.violations.push(`${tx.msg} mined twice`);
    this.delivered.set(tx.msg, (this.delivered.get(tx.msg) ?? 0) + 1);
    this.receipts.set(tx.hash, { transactionHash: tx.hash, status: again ? "reverted" : "success" } as TransactionReceipt);
  }

  client(): PublicClient {
    const pendingCount = () => {
      const held = new Set([...this.nodes[this.read].values()].map((t) => t.nonce));
      let p = this.mined;
      while (held.has(p)) p++;
      return p;
    };
    return {
      chain: { id: 8453 },
      getChainId: async () => 8453,
      getBalance: async () => 10n ** 21n,
      getGasPrice: async () => 1n,
      getTransactionCount: async ({ blockTag }: { blockTag?: string }) => {
        this.step();
        return blockTag === "pending" ? pendingCount() : this.mined;
      },
      getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
        const r = this.receipts.get(hash);
        if (!r) throw new Error("receipt not found");
        return r;
      },
      waitForTransactionReceipt: async ({ hash }: { hash: Hash }) => {
        this.step();
        this.step();
        await new Promise((res) => setTimeout(res, 0));
        const own = this.receipts.get(hash);
        if (own) return own;
        // viem follows a replacement only when the read node still knows the original.
        const sent = this.nodes[this.read].get(hash) ?? this.sends.find((s) => s.hash === hash);
        const replacer = sent && this.minedAt.get(sent.nonce);
        if (replacer) return this.receipts.get(replacer)!;
        throw new Error("Timed out while waiting for transaction");
      },
    } as unknown as PublicClient;
  }
}

/** One seed: four jobs plus, in most seeds, a stalled re-run of one, each retried on rejection like the engine. */
async function run(seed: number): Promise<Net> {
  const r = rng(seed);
  const net = new Net(r);
  const queue = createQueue({
    publicClient: net.client(),
    account: { address: `0x${"11".repeat(20)}` } as Account,
    warnMultiplier: 1n,
    fees: async () => ({ kind: "eip1559", maxFeePerGas: 1_000n, maxPriorityFeePerGas: 1n }),
    receiptTimeoutMs: 1,
    roundDelayMs: 0,
  });
  await queue.init();
  const jobs = ["A", "B", "C", "D"];
  if (r() < 0.7) jobs.push(jobs[Math.floor(r() * 4)]);
  await Promise.all(
    jobs.map(async (msg) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const mine: Hash[] = [];
        const task: Task = {
          label: msg,
          logger: silent,
          submit: async (n, fees) => {
            const h = net.send(msg, n, fees!);
            mine.push(h);
            return h;
          },
        };
        try {
          const receipt = await queue.add(task);
          if (receipt && !mine.includes(receipt.transactionHash)) net.violations.push(`${msg} got a receipt it did not send`);
          if (!receipt || receipt.status === "success") return;
        } catch {
          // The engine retries the job.
        }
      }
      net.violations.push(`${msg} never settled`);
    }),
  );
  return net;
}

test("split mempools, drops, a stalled duplicate and engine retries: no skipped nonce, one delivery each", { timeout: 60_000 }, async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const net = await run(seed);
    assert.deepEqual(net.violations, [], `seed ${seed}`);
    for (const msg of ["A", "B", "C", "D"]) assert.equal(net.delivered.get(msg), 1, `seed ${seed}: ${msg}`);
  }
});
