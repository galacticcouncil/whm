import { settlementAmount, settlementSequence } from "../../engine/ntt";
import type { ParsedVaa } from "../../types";

import type { OrderView } from "./alerts";
import type { Forward } from "./forward";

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
