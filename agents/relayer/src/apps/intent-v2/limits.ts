import { intents } from "@whm/common/relay";

/** What the relayer accepts when an order's ceiling does not cover what relaying it costs. */
export interface Limits {
  /** The most a relay may cost, as a multiple of the order's ceiling. */
  maxCostMultiple: bigint;
}

/** Why an order waits instead of being relayed now. */
export type WaitReason = "below-floor" | "multiple" | "pool";

/** Relay now, losing `loss` wei (zero when the ceiling covers the cost) — or wait, and why. */
export type Decision = { relay: true; loss: bigint } | { relay: false; reason: WaitReason };

/**
 * Whether to relay an order at this cost. Within its ceiling it always is; above it, only for an
 * honestly priced ceiling — at least the quoter's floor fee for this gas, since our quoter never
 * returns less; anything under it is a lowball — and a bounded cost. Whether the margin pool can
 * carry the loss is the pool's to answer (`Pool.reserve`), since it changes with every relay.
 *
 * @param o The relay's `cost` now and its `gas`, and the order's `ceiling` — all wei but gas.
 * @param limits The relayer's limits.
 * @returns The decision.
 */
export function decide(o: { cost: bigint; ceiling: bigint; gas: bigint }, limits: Limits): Decision {
  if (o.cost <= o.ceiling) return { relay: true, loss: 0n };
  if (o.ceiling < intents.floorFee(o.gas)) return { relay: false, reason: "below-floor" };
  if (o.cost > o.ceiling * limits.maxCostMultiple) return { relay: false, reason: "multiple" };
  return { relay: true, loss: o.cost - o.ceiling };
}
