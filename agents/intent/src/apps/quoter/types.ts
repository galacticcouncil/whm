/** What a destination delivery costs in gas, and where the number came from. */
export interface GasEstimate {
  total: bigint;
  intrinsic: bigint;
  calldata: bigint;
  execution: bigint;
  /** Signatures each VAA carries — quorum over the live guardian set. */
  signatures: number;
  /** Calldata the call carries, in bytes. */
  calldataBytes: number;
}

/// One per destination chain — the only thing a new chain implements.
export interface ChainQuoter {
  readonly name: string;
  /// Modelled gas for the destination call. See `chains/ethereum.ts` for what is derived and what
  /// is pinned.
  estimateGas(): Promise<GasEstimate>;
  /// What a unit of gas costs — the base fee, which is what the relayer actually pays.
  gasPrice(): Promise<bigint>;
  /// True when `feeAsset` names this chain's native token.
  isNative(feeAsset: string): boolean;
}

export interface RelayFeeQuery {
  chain?: string;
  /// Accepted for compatibility, but only native is quotable — see `routes.ts`.
  feeAsset?: string;
  gasLimit?: string;
  marginBps?: string;
}

/// What a v2 quote reads from its chain.
export interface IntentsV2Quoter {
  estimateGasV2(): Promise<GasEstimate>;
  /// The latest base fee, wei.
  baseFee(): Promise<bigint>;
  /// The priority fee now, wei.
  tip(): Promise<bigint>;
}

/// `GET /relay-fee` response. Amounts are decimal strings in wei.
export interface RelayFeeQuote {
  chain: string;
  feeAsset: string;
  feeRequested: string;
  gasLimit: string;
  gasPriceWei: string;
  costNativeWei: string;
  marginBps: string;
  /// The estimate's parts, so a caller can see why the number moved. Absent when `gasLimit` was
  /// overridden by the request, since then nothing was modelled.
  gas?: GasBreakdown;
}

/// `GET /v2/relay-fee` response, on Ethereum. Amounts are decimal strings in wei.
export interface RelayFeeQuoteV2 {
  feeRequested: string;
  gasLimit: string;
  /// The level plus the tip now.
  gasPriceWei: string;
  costNativeWei: string;
  /// The shared margin (`@whm/common/relay`), the same on every v2 quote.
  marginBps: string;
  /// The base fee the quote is priced at: the 7-day clipped average, or the floor.
  levelGasPriceWei: string;
  /// The base fee now, for reference.
  spotGasPriceWei: string;
  basis: "average" | "floor";
  /// Spot is above the spike factor × the level: the fee holds, but the first tranches may wait
  /// until gas drops.
  spike: boolean;
  gas: GasBreakdown;
}

/// A modelled estimate's parts.
export interface GasBreakdown {
  intrinsic: string;
  calldata: string;
  execution: string;
  signatures: number;
  calldataBytes: number;
}
