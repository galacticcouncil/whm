import type { TransactionReceipt } from "viem";

/**
 * Throws unless the receipt is a success, so the engine retries the job.
 *
 * @param receipt The queue's receipt, or undefined when the work was already done.
 * @param label Task label for the error.
 */
export function assertSuccess(receipt: TransactionReceipt | undefined, label: string): void {
  if (receipt && receipt.status !== "success") {
    throw new Error(`${label}: ${receipt.transactionHash} reverted on chain`);
  }
}
