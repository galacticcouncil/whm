import type { Address } from "viem";

import { optionalBigint, required } from "../../env";
import type { EthConfig } from "./chains/ethereum";
import type { LevelMode } from "./gas-level";

export const APP_NAME = "quoter";

/** Wormhole core bridge, Ethereum mainnet. */
const WORMHOLE_CORE_ETHEREUM = "0x98f3c9e6E3fAce36bAAd05FE09d375Ef1464288B";

/**
 * Intents v2 quotes (`/v2/relay-fee`) price gas at a level, not at spot — see
 * docs/intents-v2/relayer.md.
 */
export const intentsV2 = {
  /** How the 7-day window's hours set the level. */
  levelMode: "average" as LevelMode,
  /** The lowest level, wei (0.3 gwei): a very quiet week still prices a fee an ordinary hour fits. */
  floorWei: 300_000_000n,
  /** The margin on every v2 quote, bps: the relayer's earnings and the room above the level a relay fits in. */
  marginBps: 2_000n,
  /** Hours are clipped at this multiple of the median hour; spot above this multiple of the level is a spike. */
  spikeFactor: 5n,
  /** How often new blocks are read into the 7-day window. */
  refreshMs: 15 * 60_000,
};

export const config = {
  /**
   * Default margin when a request names none.
   *
   * Zero: this service answers what the delivery costs, and the caller owns its own headroom — the
   * SDK asks with `marginBps=2000`. A non-zero default would silently bias every quote that forgot
   * to pass one.
   */
  feeMarginBps: optionalBigint("FEE_MARGIN_BPS", 0n),
  ethereum: {
    rpc: required("ETH_RPC"),
    wormholeCore: (process.env.ETH_WORMHOLE_CORE ?? WORMHOLE_CORE_ETHEREUM) as Address,
    // Escape hatch, normally unset — the modelled envelope is the source of truth.
    gasLimitOverride: process.env.ETH_GAS_LIMIT ? BigInt(process.env.ETH_GAS_LIMIT) : undefined,
  } satisfies EthConfig,
};
