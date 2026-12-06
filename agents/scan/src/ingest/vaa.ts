import { decodeFunctionData, pad, parseAbi } from "viem";

const RECEIVE = parseAbi(["function receiveMessage(bytes vaa)"]);

/**
 * A VAA's identity — `chainId/emitter/sequence`, the same form Wormhole's own API uses, so an id
 * here pastes straight into a wormholescan lookup.
 *
 * It is the only name both ends of a transfer share: the source knows it at publish, and the
 * destination echoes it when the message is consumed.
 *
 * @param wormholeId Emitting chain's Wormhole id.
 * @param emitter Emitter address, h160 or already 32 bytes.
 * @param sequence The emitter's sequence.
 */
export function vaaId(wormholeId: number, emitter: string, sequence: bigint): string {
  const hex = emitter.replace(/^0x/, "");
  const padded = hex.length === 64 ? hex : pad(`0x${hex}` as `0x${string}`, { size: 32 }).slice(2);
  return `${wormholeId}/${padded.toLowerCase()}/${sequence}`;
}

/**
 * The message a transaction delivered to a receiver, read off its calldata: a direct
 * `receiveMessage(bytes)` call to the contract that logged. The receiver refuses any emitter but
 * its own, so a transaction that produced its logs has already passed that check.
 *
 * A delivery made through another contract carries its VAA somewhere this does not look, and reads
 * as none.
 *
 * @param tx The call: who it was sent to, and its calldata.
 * @param receiver The contract whose log it is.
 * @returns The VAA's id, or null when the transaction is not a direct delivery to `receiver`.
 */
export function deliveredVaa(
  tx: { to: string | null; input: string },
  receiver: string,
): string | null {
  if (tx.to?.toLowerCase() !== receiver.toLowerCase()) return null;
  let vaa: Buffer;
  try {
    const { args } = decodeFunctionData({ abi: RECEIVE, data: tx.input as `0x${string}` });
    vaa = Buffer.from(args[0].slice(2), "hex");
  } catch {
    return null;
  }
  // Version, guardian set and signatures, then the body: timestamp, nonce, emitter chain, emitter,
  // sequence, consistency.
  if (vaa.length < 6 || vaa[0] !== 1) return null;
  const body = 6 + 66 * vaa[5];
  if (vaa.length < body + 51) return null;
  return vaaId(
    vaa.readUInt16BE(body + 8),
    vaa.subarray(body + 10, body + 42).toString("hex"),
    vaa.readBigUInt64BE(body + 42),
  );
}
