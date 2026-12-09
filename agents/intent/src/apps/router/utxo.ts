import { intents } from "@whm/common/near";

import type { Terms } from "./terms";

/** `router.utxo_routes()` — one per intents ledger id. */
export interface UtxoRoute {
  /** The withdraw contract — the `predecessor` `A_utxo` is derived under. */
  withdraw: string;
  path_prefix: string;
  address_prefixes: string[];
  min_amount: string;
}

/** wNEAR's ledger id — the router unwraps it to native NEAR, no route needed. */
const WNEAR = "nep141:wrap.near";

/**
 * How the router pays these terms out, as it decides it: an intents transfer, wNEAR as native NEAR,
 * or a withdrawal through the token's UTXO route — nothing else. A route's minimum is the least it
 * delivers at once.
 *
 * @param t The terms.
 * @param routes The router's routes.
 * @returns Whether it can deliver at all, and its minimum.
 */
export function delivery(t: Terms, routes: Record<string, UtxoRoute>): { deliverable: boolean; minPayout: bigint } {
  if (t.recipientKind !== 0 || t.destinationAsset === WNEAR) return { deliverable: true, minPayout: 1n };
  const route = routeFor(t, routes);
  return route ? { deliverable: true, minPayout: BigInt(route.min_amount) } : { deliverable: false, minPayout: 1n };
}

/**
 * Whether a withdraw contract takes an address: false when it rejects it, throws when it cannot be
 * asked.
 */
export type AcceptsAddress = (withdraw: string, address: string) => Promise<boolean>;

/**
 * @param e A failed `path_of` view.
 * @returns Whether the withdraw contract rejected the address — its `InvalidAddress` panic — rather
 *          than the call failing.
 */
export function isInvalidAddress(e: unknown): boolean {
  return /panic_msg: "InvalidAddress"/.test((e as Error)?.message ?? "");
}

/**
 * Whether the recipient can ever be paid: a NEAR account id for a transfer or a wNEAR withdrawal, as
 * the router requires; for a routed withdrawal, an address the route's withdraw contract accepts in
 * full — the router decodes it with the same code and refuses the swap otherwise; asking the
 * contract keeps the bot from sending a swap the router refuses. Terms that fail it never swap;
 * their ETH refunds after the deadline.
 *
 * @param t The terms.
 * @param routes The router's routes.
 * @param accepts Asks the withdraw contract.
 * @returns Whether the recipient is valid.
 * @throws When the withdraw contract cannot be asked.
 */
export async function recipientValid(
  t: Terms,
  routes: Record<string, UtxoRoute>,
  accepts: AcceptsAddress,
): Promise<boolean> {
  if (t.recipientKind !== 0 || t.destinationAsset === WNEAR) return intents.isAccountId(t.recipient);
  const route = routeFor(t, routes);
  return route ? accepts(route.withdraw, t.recipient) : false;
}

/**
 * {@link recipientValid}, once per terms: a verdict is kept, as a recipient never changes. A
 * withdraw contract that cannot be asked counts as not payable for this pass only — the terms do
 * not swap, refund and settle still plan, and the next pass asks again.
 *
 * @param cache Verdicts by `auth_path`.
 * @param path The terms' `auth_path`.
 * @param t The terms.
 * @param routes The router's routes.
 * @param accepts Asks the withdraw contract.
 * @param warn Logs a refusal or a failed ask.
 * @returns Whether the recipient is valid.
 */
export async function cachedRecipientValid(
  cache: Map<string, boolean>,
  path: string,
  t: Terms,
  routes: Record<string, UtxoRoute>,
  accepts: AcceptsAddress,
  warn: (message: string) => void,
): Promise<boolean> {
  const known = cache.get(path);
  if (known !== undefined) return known;
  let ok: boolean;
  try {
    ok = await recipientValid(t, routes, accepts);
  } catch (e) {
    warn(`[${path}] recipient check failed (${(e as Error)?.message}): no swap this pass, asked again next pass`);
    return false;
  }
  if (!ok) warn(`[${path}] recipient ${t.recipient} cannot be paid: no swap, the ETH refunds after the deadline`);
  cache.set(path, ok);
  return ok;
}

/**
 * The route a delivery of these terms takes, as the router decides it: a withdrawal of a routed
 * token to an address the route accepts.
 *
 * @param t The terms.
 * @param routes The router's routes.
 * @returns The route, or none — POA.
 */
export function routeFor(t: Terms, routes: Record<string, UtxoRoute>): UtxoRoute | undefined {
  const route = routes[t.destinationAsset];
  if (t.recipientKind !== 0 || !route) return undefined;
  return route.address_prefixes.some((p) => t.recipient.startsWith(p)) ? route : undefined;
}
