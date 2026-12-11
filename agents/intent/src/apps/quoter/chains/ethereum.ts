import { createPublicClient, http, type Address, type PublicClient } from "viem";

import { calldataBytes, calldataGas, vaaBytes } from "../envelope";
import { GuardianQuorum } from "../guardians";
import type { ChainQuoter, GasEstimate } from "../types";

export interface EthConfig {
  rpc: string;
  wormholeCore: Address;
  /** Skip the model and price this many gas instead. Diagnostic; unset in normal operation. */
  gasLimitOverride?: bigint;
}

/** WETH, Ethereum mainnet. Accepted as a name for the native token — the settlement arrives as WETH
 *  and is unwrapped before the receiver pays out, so the two are the same wei. */
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

/** Base cost of any transaction. */
const INTRINSIC_GAS = 21_000n;

/**
 * Everything `processOrder` does once the calldata is paid for: signature verification, NTT delivery
 * through the transceiver and manager, the rate-limiter checks, the WETH unwrap, and two native
 * transfers.
 *
 * Pinned, because it is not derivable — and stable enough to pin. Measured across deliveries at
 * 555,345 four times over and 559,674 once (a cold-account touch).
 *
 * Re-pin after a receiver or NTT upgrade. Signature verification lives in here rather than
 * scaling with the quorum: every sample was at 13 signatures, so there is no second point to fit a
 * slope against, and claiming one would be false precision. The drift shows up for free — the
 * relayer estimates the real call for every order.
 */
const EXECUTION_GAS = 560_000n;

/** NTT transceiver message: fixed by the payload shape, not by the transfer. */
const NTT_PAYLOAD_BYTES = 217;

/**
 * `abi.encode(uint64 sequence, address depositAddress, uint256 maxRelayFee)`.
 */
const INSTRUCTION_PAYLOAD_BYTES = 96;

/** `processOrder(bytes nttVaa, bytes instructionVaa, uint256 feeRequested)`. */
const STATIC_ARGS = 1;

/**
 * Intents v2's `IntentForwarder.processOrder(bytes nttVaa, uint256 feeRequested)` once the calldata
 * is paid for: one VAA's signatures, NTT delivery, the WETH unwrap, the fee and the forward.
 *
 * Measured on mainnet over 48 relays at 13 signatures: 446,377 or 471,377 exactly — the higher one
 * when the call touches a cold account. Pinned at the higher, so the model (~510k in all) covers
 * every relay seen. Re-pin after a forwarder or NTT upgrade.
 */
const EXECUTION_GAS_V2 = 472_000n;

/**
 * The transceiver message v2 settles with: the NTT transfer (217 bytes) carrying the 37-byte
 * forward (version, deposit address, max relay fee) and its length prefixes. Measured as 1,284 bytes
 * of calldata per relay.
 */
const NTT_PAYLOAD_BYTES_V2 = 256;

export class EthereumQuoter implements ChainQuoter {
  readonly name = "ethereum";

  private readonly client: PublicClient;
  private readonly quorum: GuardianQuorum;
  private readonly override?: bigint;

  constructor(cfg: EthConfig) {
    this.client = createPublicClient({ transport: http(cfg.rpc) });
    this.quorum = new GuardianQuorum(this.client, cfg.wormholeCore);
    this.override = cfg.gasLimitOverride;
  }

  /**
   * Gas for `processOrder`, built from the call the relayer will make.
   *
   * Modelled on v1's `IntentReceiver`, the heavier call: two VAAs and two signature sets. v2's
   * `IntentForwarder` carries and verifies one, so the same figure bounds it from above.
   *
   * The `isVAAConsumed` branch is deliberately not modelled: when a generic NTT relayer already
   * delivered the settlement, `processOrder` skips `receiveMessage` and costs far less. That is
   * unknowable here — the settlement does not exist yet — so this always assumes delivery. The
   * relayer sees the truth and charges the lower amount.
   */
  async estimateGas(): Promise<GasEstimate> {
    const signatures = await this.quorum.get();
    const bytes = calldataBytes(STATIC_ARGS, [
      vaaBytes(signatures, NTT_PAYLOAD_BYTES),
      vaaBytes(signatures, INSTRUCTION_PAYLOAD_BYTES),
    ]);
    const calldata = calldataGas(bytes);

    return {
      total: this.override ?? INTRINSIC_GAS + calldata + EXECUTION_GAS,
      intrinsic: INTRINSIC_GAS,
      calldata,
      execution: EXECUTION_GAS,
      signatures,
      calldataBytes: bytes,
    };
  }

  /**
   * Gas for intents v2's `processOrder(nttVaa, feeRequested)`: one VAA, measured execution.
   *
   * @returns The estimate.
   */
  async estimateGasV2(): Promise<GasEstimate> {
    const signatures = await this.quorum.get();
    const bytes = calldataBytes(1, [vaaBytes(signatures, NTT_PAYLOAD_BYTES_V2)]);
    const calldata = calldataGas(bytes);
    return {
      total: INTRINSIC_GAS + calldata + EXECUTION_GAS_V2,
      intrinsic: INTRINSIC_GAS,
      calldata,
      execution: EXECUTION_GAS_V2,
      signatures,
      calldataBytes: bytes,
    };
  }

  /** @returns The latest block's base fee, wei. */
  async baseFee(): Promise<bigint> {
    const block = await this.client.getBlock();
    return block.baseFeePerGas ?? 0n;
  }

  /** @returns The priority fee a transaction adds now, wei. */
  tip(): Promise<bigint> {
    return this.client.estimateMaxPriorityFeePerGas();
  }

  /** @returns The client, for the gas history. */
  get publicClient(): PublicClient {
    return this.client;
  }

  /**
   * What the relayer will bill per unit of gas.
   *
   * `estimateFeesPerGas().maxFeePerGas`, because that is the exact primitive the relayer prices
   * with — not the base fee. The relayer *pays* the base fee (`effectiveGasPrice` equalled it on
   * every observed delivery, no priority tip), but it *charges* `maxFeePerGas`, which viem inflates
   * by a `baseFeeMultiplier` of 1.2 as its own headroom against the price moving before inclusion.
   *
   * Quoting the base fee instead made the ceiling and the ask identical — the caller's margin was
   * consumed by that multiplier rather than covering drift, so any upward move stalled the order.
   * The quote has to predict the ask, not the cost.
   */
  async gasPrice(): Promise<bigint> {
    const fees = await this.client.estimateFeesPerGas();
    return fees.maxFeePerGas ?? (await this.client.getGasPrice());
  }

  isNative(feeAsset: string): boolean {
    return feeAsset === "native" || feeAsset.toLowerCase() === WETH;
  }
}
