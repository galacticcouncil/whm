import { settlementAmount, settlementSequence } from "../../engine/ntt";
import type { ParsedVaa } from "../../types";

import type { OrderView } from "./alerts";
import { BLOCK_RISE_BPS, RELAY_MARGIN_BPS } from "./config";
import type { Forward } from "./forward";

const BPS = 10_000n;

/**
 * What our relayer claims for an order: the relay's gas now, a block's base-fee rise and our margin
 * on top, never above the ceiling. The forwarder sends the rest on to the user's deposit.
 *
 * @param cost What the relay costs now, wei.
 * @param ceiling The order's maxRelayFee, wei.
 * @returns The fee to claim, wei.
 */
export function claimOf(cost: bigint, ceiling: bigint): bigint {
  const claim = (cost * BLOCK_RISE_BPS * (BPS + RELAY_MARGIN_BPS)) / (BPS * BPS);
  return claim < ceiling ? claim : ceiling;
}

/**
 * @param vaa A settlement VAA.
 * @returns Its id, `chain/emitter/sequence`, as Wormholescan looks it up.
 */
export function vaaId(vaa: ParsedVaa): string {
  return `${vaa.emitterChain}/${vaa.emitterAddress.toString("hex")}/${vaa.sequence}`;
}

/**
 * @param vaa The order's settlement VAA.
 * @param forward Its forwarding instruction.
 * @returns The order, as alerts show it.
 */
export function orderView(vaa: ParsedVaa, forward: Forward): OrderView {
  return {
    sequence: settlementSequence(vaa.payload),
    amount: settlementAmount(vaa.payload, 18),
    forward,
    vaaId: vaaId(vaa),
    vaaTimestamp: vaa.timestamp,
  };
}
