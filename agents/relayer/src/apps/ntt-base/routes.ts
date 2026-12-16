import type { Address } from "viem";

import { WORMHOLE } from "../../chains";
import type { ChainId } from "../../types";

/** A transfer leaving Hydration, delivered on another chain. */
export interface OutboundNttRoute {
  token: string;
  /** Hydration transceiver, as the Wormhole emitter. */
  sourceEmitter: Address;
  /** Wormhole chain the transfer must be addressed to. */
  destinationChain: ChainId;
  /** Destination NttManager. */
  manager: Address;
  /** Destination transceiver. */
  transceiver: Address;
}

/** Hydration -> Base: the reverse of the EURC entry in ntt's `ROUTES`. */
export const BASE_ROUTES: OutboundNttRoute[] = [
  {
    token: "EURC",
    sourceEmitter: "0x2e84fac378D67Dc2e11026fB4919E80263a87375",
    destinationChain: WORMHOLE.base,
    manager: "0xD1dc3517732c98502b5c1ba2389AcA9E9016d89a",
    transceiver: "0xa84b362290b0CFdB55e877dfc633284091e0B3F7",
  },
];
