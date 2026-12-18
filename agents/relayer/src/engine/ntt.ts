import { concat, keccak256, pad, toHex, type Address, type Hash } from "viem";

/**
 * NTT transceiver payload parsing. Shared by every app that reads an NTT settlement, whichever
 * direction it travels.
 *
 * TransceiverMessage wire format, as far as the transfer's own payload:
 *
 *   offset  size  field
 *        0     4  prefix
 *        4    32  sourceNttManagerAddress
 *       36    32  recipientNttManagerAddress
 *       68     2  nttManagerPayload length
 *       70    32  id
 *      102    32  sender
 *      134     2  transfer payload length
 *      136     4  NTT prefix
 *      140     1  decimals
 *      141     8  amount, trimmed to `decimals`
 *      149    32  sourceToken
 *      181    32  to
 *      213     2  toChain
 *      215     2  payload length   — only when the transfer carries one
 *      217     n  payload
 *
 * `id` is `bytes32(uint256(sequence))`, so the uint64 sits in its last 8 bytes. This mirrors
 * `NttPayload.settlementOf` / `transferOf` in contracts/src/ntt, which the receivers re-read on-chain.
 */

/** Only transfers carry this prefix; the same emitter also publishes init/peer broadcasts. */
export const NTT_TRANSFER_PREFIX = "9945ff10";

const RECIPIENT_MANAGER_OFFSET = 36;
const MANAGER_PAYLOAD_LENGTH_OFFSET = 68;
const MANAGER_PAYLOAD_OFFSET = 70;
const SEQUENCE_OFFSET = 70 + 24;
const SENDER_OFFSET = 102;
const TRANSFER_LENGTH_OFFSET = 134;
const DECIMALS_OFFSET = 140;
const AMOUNT_OFFSET = 141;
const TO_OFFSET = 181;
const TO_CHAIN_OFFSET = 213;
const PAYLOAD_LENGTH_OFFSET = 215;

/** A transfer's length without a payload: prefix, decimals, amount, sourceToken, to, toChain. */
const BARE_TRANSFER_LENGTH = 79;

/**
 * Whether a transceiver message is a transfer rather than a setup broadcast.
 *
 * @param payload Raw transceiver payload bytes.
 */
export function isNttTransfer(payload: Buffer): boolean {
  return payload.subarray(0, 4).toString("hex") === NTT_TRANSFER_PREFIX;
}

/**
 * The NTT manager's sequence for a settlement.
 *
 * This is the key a settlement and its forwarding instruction share. It is not a Wormhole sequence —
 * those are per-emitter and unrelated.
 *
 * @param payload Raw transceiver payload bytes.
 */
export function settlementSequence(payload: Buffer): bigint {
  return payload.readBigUInt64BE(SEQUENCE_OFFSET);
}

/**
 * What a settlement releases, scaled out of NTT's trimmed representation.
 *
 * The instruction does not carry an amount — the receiver reads it here — so this is the only place
 * off-chain that knows an order's size. Mirrors `IntentReceiver`, which rejects any other precision
 * rather than guessing at the scale.
 *
 * @param payload Raw transceiver payload bytes.
 * @param decimals Precision the destination expects, 18 for native ETH.
 * @returns The amount in the destination's own units.
 * @throws When the settlement is trimmed to a precision the caller did not expect.
 */
export function settlementAmount(payload: Buffer, decimals: number): bigint {
  const trimmedTo = payload.readUInt8(DECIMALS_OFFSET);
  if (trimmedTo > decimals) {
    throw new Error(`settlement trimmed to ${trimmedTo}dp, cannot scale to ${decimals}dp`);
  }
  return payload.readBigUInt64BE(AMOUNT_OFFSET) * 10n ** BigInt(decimals - trimmedTo);
}

/**
 * Whether a settlement is addressed to a given destination NTT manager.
 *
 * One transceiver emitter serves one manager per token, but a relayer subscribing to several routes
 * still has to tell them apart before submitting.
 *
 * @param payload Raw transceiver payload bytes.
 * @param manager Expected destination NttManager address.
 */
export function isForManager(payload: Buffer, manager: Address): boolean {
  return recipientManager(payload) === pad(manager, { size: 32 }).slice(2).toLowerCase();
}

/**
 * The destination NTT manager as it sits on the wire — a padded EVM address, or `sha256(account_id)`
 * for a NEAR manager.
 *
 * @param payload Raw transceiver payload bytes.
 * @returns 32 bytes as lowercase hex, no `0x`.
 */
export function recipientManager(payload: Buffer): string {
  return payload.subarray(RECIPIENT_MANAGER_OFFSET, RECIPIENT_MANAGER_OFFSET + 32).toString("hex");
}

/**
 * Who called `transfer` on the source manager.
 *
 * @param payload Raw transceiver payload bytes.
 * @returns 32 bytes as lowercase hex, no `0x`.
 */
export function transferSender(payload: Buffer): string {
  return payload.subarray(SENDER_OFFSET, SENDER_OFFSET + 32).toString("hex");
}

/**
 * The transfer's recipient on the destination chain.
 *
 * @param payload Raw transceiver payload bytes.
 * @returns 32 bytes as lowercase hex, no `0x`.
 */
export function transferTo(payload: Buffer): string {
  return payload.subarray(TO_OFFSET, TO_OFFSET + 32).toString("hex");
}

/**
 * The transfer's own payload. NTT encodes it only when non-empty, so a transfer no longer than its
 * fixed fields carries none.
 *
 * @param payload Raw transceiver payload bytes.
 * @returns The payload; empty when the transfer carries none.
 */
export function transferPayload(payload: Buffer): Buffer {
  if (payload.readUInt16BE(TRANSFER_LENGTH_OFFSET) <= BARE_TRANSFER_LENGTH) return Buffer.alloc(0);
  const start = PAYLOAD_LENGTH_OFFSET + 2;
  return payload.subarray(start, start + payload.readUInt16BE(PAYLOAD_LENGTH_OFFSET));
}

/**
 * The Wormhole chain the transfer is addressed to.
 *
 * @param payload Raw transceiver payload bytes.
 */
export function transferToChain(payload: Buffer): number {
  return payload.readUInt16BE(TO_CHAIN_OFFSET);
}

/**
 * The digest the destination manager marks executed: keccak256(uint16 source chain ‖ manager
 * payload), as `TransceiverStructs.nttManagerMessageDigest` computes it.
 *
 * @param sourceChain Wormhole chain the transfer left from.
 * @param payload Raw transceiver payload bytes.
 */
export function managerDigest(sourceChain: number, payload: Buffer): Hash {
  const length = payload.readUInt16BE(MANAGER_PAYLOAD_LENGTH_OFFSET);
  const message = payload.subarray(MANAGER_PAYLOAD_OFFSET, MANAGER_PAYLOAD_OFFSET + length);
  return keccak256(concat([toHex(sourceChain, { size: 2 }), toHex(message)]));
}

/** Each guardian signature: index (1) · r (32) · s (32) · v (1). */
const SIGNATURE_LENGTH = 66;

/**
 * The hash a Wormhole transceiver marks consumed: `vm.hash`, keccak256 twice over the VAA body.
 *
 * @param vaaBytes The guardian-signed VAA.
 */
export function vaaHash(vaaBytes: Buffer): Hash {
  const body = vaaBytes.subarray(6 + vaaBytes.readUInt8(5) * SIGNATURE_LENGTH);
  return keccak256(keccak256(toHex(body)));
}
