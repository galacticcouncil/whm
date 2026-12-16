import { BaseError, ContractFunctionRevertedError, type Hash, type TransactionReceipt } from "viem";

import { submit, type Call, type ChainClients } from "../../../clients/hydration";
import type { Alerter } from "../../../engine/notify";
import type { Task } from "../../../engine/queue";
import { assertSuccess } from "../../../engine/receipt";
import logger from "../../../logger";

import { GAS_MARGIN_BPS } from "../config";

export interface KeeperCtx {
  clients: ChainClients;
  /** The process's one queue, shared with deliveries: one wallet, one nonce lane. */
  queue: { add(task: Task): Promise<TransactionReceipt | undefined> };
  alerter: Alerter;
  /** Whether keepers may send (`PSM_KEEPER`). Watchers run regardless. */
  enabled: boolean;
  log: typeof logger;
  now: () => number;
}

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
 * Send one call through the shared queue and wait for it to mine. `submit` simulates first, so a
 * revert surfaces here, named, before a nonce is spent.
 *
 * @param opts `gasFloor`: the least gas limit to send with, whatever the estimate.
 * @returns The hash and receipt; neither when the queue judged the work already done and sent nothing.
 * @throws The queue's rejection (a revert or a fault), or when the transaction reverted on chain.
 */
export async function sendAndWait(
  ctx: KeeperCtx,
  call: Call,
  label: string,
  opts: { gasFloor?: bigint } = {},
): Promise<{ hash?: Hash; receipt?: TransactionReceipt }> {
  const receipt = await ctx.queue.add({
    label,
    logger: ctx.log,
    submit: (nonce, fees) =>
      submit(ctx.clients, call, nonce, { gasMarginBps: GAS_MARGIN_BPS, gasFloor: opts.gasFloor, fees }),
  });
  assertSuccess(receipt, label);
  return receipt ? { hash: receipt.transactionHash, receipt } : {};
}

export const usdc = (v: bigint): string => `${(Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} USDC`;
