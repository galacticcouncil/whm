/**
 * Intents v2 relay fee — what the quoter (agents/intent) and the relayer (agents/relayer) must agree
 * on. See docs/intents-v2/relayer.md.
 */

const BPS = 10_000n;

/**
 * The lowest gas level a v2 quote is priced at, wei (0.3 gwei). The quoter never prices below it,
 * so the relayer treats a ceiling under the floor fee as a lowball and never relays it at a loss.
 */
export const FLOOR_WEI = 300_000_000n;

/** The margin the SDK asks the quoter for (`marginBps`), in basis points. */
export const MARGIN_BPS = 2_000n;

/**
 * The lowest ceiling the quoter returns for this much gas: the floor level with the SDK's margin.
 *
 * @param gas The relay's gas.
 * @returns The floor fee, wei.
 */
export function floorFee(gas: bigint): bigint {
  return (gas * FLOOR_WEI * (BPS + MARGIN_BPS)) / BPS;
}
