import { parseAbiItem } from "viem";

/** `OracleReceiver` — an update verified, written, and passed to the oracle. `timestamp` is the VAA's. */
export const PriceReceivedEvt = parseAbiItem(
  "event PriceReceived(bytes32 indexed assetId, uint256 price, uint64 timestamp)",
);

/** DIA's oracle — its updater writing one key. `value` 8 decimals, `timestamp` unix seconds. */
export const OracleUpdateEvt = parseAbiItem(
  "event OracleUpdate(string key, uint128 value, uint128 timestamp)",
);

/**
 * `GatedOracle` — a source round copied in. `sourceUpdatedAt` is the round's timestamp: DIA's, or for
 * an EMA source, whose round is the block, the poke's block time.
 */
export const PokedEvt = parseAbiItem(
  "event Poked(uint80 indexed roundId, int256 price, uint256 sourceUpdatedAt)",
);
