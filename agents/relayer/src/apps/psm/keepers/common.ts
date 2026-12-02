import {
  BaseError,
  ContractFunctionRevertedError,
  TransactionReceiptNotFoundError,
  type Hash,
  type TransactionReceipt,
} from "viem";

import { submit, type Call, type ChainClients } from "../../../clients/hydration";
import type { Alerter } from "../../../engine/notify";
import type { Task } from "../../../engine/queue";
import logger from "../../../logger";

import { GAS_MARGIN_BPS, KEEPER_TX_STUCK_MS } from "../config";

export interface KeeperCtx {
  clients: ChainClients;
  /**
   * The process's one queue, shared with deliveries: one wallet, one nonce lane. `add` resolves the
   * receipt of a transaction the task sent, once its nonce is known mined, or undefined when the
   * simulation said the work is done or can never succeed (see `engine/queue.ts`).
   */
  queue: { add(task: Task): Promise<TransactionReceipt | undefined> };
  alerter: Alerter;
  /** Whether keepers may send (`PSM_KEEPER`). Watchers run regardless. */
  enabled: boolean;
  log: typeof logger;
  now: () => number;
}

/** A keeper's own transaction, broadcast and not yet seen mined. */
export interface Inflight {
  hash: Hash;
  nonce: number;
  label: string;
  sentAt: number;
}

export type InflightStatus =
  | { kind: "mined"; receipt: TransactionReceipt }
  | { kind: "pending" }
  /** Its nonce was spent by another transaction, a replacement, so this hash never mines. */
  | { kind: "replaced" };

/**
 * Whether `e` is a contract revert, named or not, as opposed to an RPC or transport fault.
 *
 * viem files every -32603 as a `ContractFunctionRevertedError`, whatever its message, and drops the
 * code. A revert carries its revert bytes, or says it reverted: Base answers 3 "execution reverted",
 * Hydration -32603 "VM Exception while processing transaction: revert", both with the bytes.
 */
export function isRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  const revert = e.walk((err) => err instanceof ContractFunctionRevertedError);
  if (!(revert instanceof ContractFunctionRevertedError)) return false;
  return (revert.raw !== undefined && revert.raw !== "0x") || /revert/i.test(revert.reason ?? "");
}

/**
 * Send one call through the shared queue and take the queue's receipt as the outcome, as deliveries
 * do. The queue holds the wallet's nonce until a transaction at it is known mined and resolves only
 * a receipt of a transaction this task sent, so there is no second wait here. `submit` simulates
 * first, so a revert surfaces here, named, before a nonce is spent.
 *
 * The queue resolves undefined after a send only when a repeat send at the same nonce simulated as
 * done or dead (engine/queue.ts settle(), then drain()'s isDone/isDead branch): the earlier send may
 * still mine. That send comes back as `inflight`, for the caller to carry and check. This is
 * defensive: with today's vault and facilitator none of the drain or flush revert names is done or
 * dead, so a keeper's repeat send rejects with its revert instead, the lane keeps the nonce held,
 * and the keeper carries nothing.
 *
 * @param opts `gasFloor`: the least gas limit to send with, whatever the estimate.
 * @returns The hash and the receipt; or `inflight` as above; or nothing when the queue judged the
 *          work already done and sent nothing.
 * @throws The queue's rejection: a revert, or an outcome the queue could not observe (the nonce
 *         mined without a receipt of this task's, or a fault). The keeper loop logs it and the next
 *         tick simulates again; the contracts refuse work already done.
 * @throws When the receipt is a revert.
 */
export async function sendAndWait(
  ctx: KeeperCtx,
  call: Call,
  label: string,
  opts: { gasFloor?: bigint } = {},
): Promise<{ hash?: Hash; receipt?: TransactionReceipt; inflight?: Inflight }> {
  const sent: { tx?: Inflight } = {};
  const receipt = await ctx.queue.add({
    label,
    logger: ctx.log,
    submit: async (nonce) => {
      const hash = await submit(ctx.clients, call, nonce, { gasMarginBps: GAS_MARGIN_BPS, gasFloor: opts.gasFloor });
      sent.tx = { hash, nonce, label, sentAt: ctx.now() };
      return hash;
    },
  });
  if (receipt) {
    if (receipt.status !== "success") throw new Error(`${label}: ${receipt.transactionHash} reverted on chain`);
    return { hash: receipt.transactionHash, receipt };
  }
  const tx = sent.tx;
  if (!tx) return {};
  return { hash: tx.hash, inflight: tx };
}

/**
 * Look again at a keeper transaction still in flight.
 *
 * With no receipt for its hash once its nonce is spent, it was replaced, the usual fix for a stuck
 * transaction, and this hash never mines. Clearing one wrongly, on an RPC pool that answers from
 * nodes at different heights, costs at most one wasted transaction: both keepers simulate before
 * they send, and the contracts refuse work already done.
 *
 * Past `KEEPER_TX_STUCK_MS` unmined it is reported. The queue's held-nonce alert reports a send once
 * while its task waits on the lane; after the task has left the lane it fires only for another task
 * that waits on it, and a keeper carrying a transaction adds none. So after the task has left the
 * lane, this alert is the one that reports the transaction, which holds back every later send on the
 * wallet, deliveries included. Reached only through sendAndWait's in-flight case, which is defensive
 * with today's keeper calls.
 */
export async function checkInflight(ctx: KeeperCtx, inflight: Inflight): Promise<InflightStatus> {
  const stuckKey = `psm:keeper-stuck:${inflight.hash}`;
  const receipt = await receiptOf(ctx, inflight.hash);
  if (receipt) {
    ctx.alerter.clear(stuckKey);
    return { kind: "mined", receipt };
  }

  const spent = await ctx.clients.publicClient.getTransactionCount({
    address: ctx.clients.account.address,
    blockTag: "latest",
  });
  if (spent > inflight.nonce) {
    // Mined between the two reads, or replaced.
    const late = await receiptOf(ctx, inflight.hash);
    ctx.alerter.clear(stuckKey);
    if (late) return { kind: "mined", receipt: late };
    ctx.log.warn(`${inflight.label}: ${inflight.hash} was replaced at nonce ${inflight.nonce}`);
    return { kind: "replaced" };
  }

  const age = ctx.now() - inflight.sentAt;
  if (age > KEEPER_TX_STUCK_MS) {
    ctx.alerter.alert(
      stuckKey,
      "stuck",
      `psm keeper: ${inflight.label} ${inflight.hash} unmined for ${Math.round(age / 60_000)} min; ` +
        `the wallet's nonce lane may be stuck, holding back deliveries too`,
    );
  }
  return { kind: "pending" };
}

async function receiptOf(ctx: KeeperCtx, hash: Hash): Promise<TransactionReceipt | undefined> {
  try {
    return await ctx.clients.publicClient.getTransactionReceipt({ hash });
  } catch (e) {
    if (e instanceof TransactionReceiptNotFoundError) return undefined;
    throw e;
  }
}

export const usdc = (v: bigint): string => `${(Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} USDC`;
