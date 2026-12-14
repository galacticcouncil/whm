import { WORMHOLE } from "../../chains";
import { opt, req, rpc } from "../../config";

/**
 * A required whole number.
 *
 * @throws When unset or not a decimal whole number.
 */
function reqWhole(name: string): bigint {
  const v = req(name).trim();
  if (!/^[0-9]+$/.test(v)) throw new Error(`${name} must be a whole number, got "${v}"`);
  return BigInt(v);
}

/**
 * Engine namespace. LOAD-BEARING — every Redis key derives from it, and it must differ from ntt's
 * and psm-base's, which subscribe to Hydration emitters too.
 */
export const APP_NAME = opt("APP_NAME_NTT_BASE", "ntt-base-relayer");

export const RPC_BASE = rpc("base", "https://mainnet.base.org");

/** Cold-start floor, required: the emitter's earlier transfers were delivered before this app ran. */
export const FROM_SEQUENCE = { [WORMHOLE.hydration]: reqWhole("FROM_SEQ_HYDRATION") };

/** At most a day, so a typo cannot hold transfers back for good. */
export const MAX_GRACE_SECONDS = 86_400;

/**
 * Seconds after a VAA's timestamp before ntt-base acts on it, so the user's own claim or the
 * Executor lands first and ours does not race it.
 */
export const GRACE_SECONDS = Number(reqWhole("NTT_BASE_GRACE_SECONDS"));
if (GRACE_SECONDS > MAX_GRACE_SECONDS) {
  throw new Error(`NTT_BASE_GRACE_SECONDS must be at most ${MAX_GRACE_SECONDS}, got ${GRACE_SECONDS}`);
}

/** min(2^attempt * 1 min, 30 min): 50 attempts is about 23 h. */
export const RETRIES = 50;
export const RETRY_BASE_MS = 60_000;
export const RETRY_MAX_MS = 30 * 60_000;
