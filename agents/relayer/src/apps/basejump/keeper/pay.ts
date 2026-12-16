import type { Address } from "viem";

import { submit, type ChainClients } from "../../../clients/hydration";
import type { Queue } from "../../../engine/queue";
import { assertSuccess } from "../../../engine/receipt";
import type logger from "../../../logger";

import { landingAbi } from "./lanes";

export interface PayDeps {
  clients: ChainClients;
  queue: Queue;
  landing: Address;
  log: typeof logger;
}

/**
 * Pay the head of `asset`'s lane. The landing takes the amount and recipient from its own storage.
 *
 * @throws When the call would revert, or reverted on chain.
 */
export async function payHead(deps: PayDeps, asset: Address, id: bigint): Promise<void> {
  const { clients, queue, landing, log } = deps;
  const call = { to: landing, abi: landingAbi, functionName: "fulfillPending", args: [asset] } as const;
  const label = `basejump payout ${asset} #${id}`;
  const receipt = await queue.add({
    label,
    logger: log,
    submit: (n, fees) => submit(clients, call, n, { fees }),
  });
  assertSuccess(receipt, label);
}
