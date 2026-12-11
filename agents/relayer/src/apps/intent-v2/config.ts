import { parseEther } from "viem";

import { fromSeq, opt, rpc } from "../../config";
import { WORMHOLE } from "../../chains";

/**
 * Engine namespace. LOAD-BEARING — every Redis key derives from it. Renaming orphans the existing
 * queue and missed-VAA cursors, and the worker then rescans from FROM_SEQUENCE. Overridable only so
 * a second deployment can run beside the live one.
 */
export const APP_NAME = opt("APP_NAME", "intent-v2-relayer");

export const RPC_ETHEREUM = rpc("ethereum", "https://eth.llamarpc.com");

/**
 * Cold-start floor; ignored once a safeSequence exists in Redis.
 *
 * The transceiver is the WETH rail's, so everything it published before the dispatcher existed is a
 * plain transfer or a v1 settlement — work whose only outcome is "skip". Set FROM_SEQ_HYDRATION to
 * its sequence at the dispatcher's deploy before the namespace's first run.
 */
export const FROM_SEQUENCE = { [WORMHOLE.hydration]: fromSeq("hydration") };

/**
 * Retry an order that is not deliverable yet or not payable yet — rate-limit queued, gas above its
 * ceiling. Backoff is min(2^attempt * base, max): 2, 4, … 64 min, then 70 min a time,
 * about 24 hours in all, long enough to wait out Ethereum's gas spikes since Dencun
 * (docs/intents-v2/relayer.md). An order waiting on gas is also re-checked every block (watch.ts).
 *
 * No age cap, unlike v1: the ETH has to reach the order's NEAR account even after its price has
 * expired, since that is where the next order buys it or the refund returns it from. Undelivered, it
 * sits on Ethereum until someone processes it by hand — the last attempt alerts for that.
 */
export const RETRIES = 26;
export const RETRY_BASE_MS = 60_000;
export const RETRY_MAX_MS = 70 * 60_000;

/**
 * The margin pool's start, for the daily status: our relays since POOL_FROM_BLOCK add their
 * fee − cost to it.
 */
export const INITIAL_POOL = parseEther("0.02");

/** The first Ethereum block whose relays count towards the pool. */
export const POOL_FROM_BLOCK = 26_572_000n;

/** How often orders waiting on gas are re-checked — about a block. */
export const WATCH_INTERVAL_MS = 12_000;

/**
 * A relay submitted this recently is not submitted again — it may simply not be mined yet. Past it,
 * a transaction that never landed is sent anew.
 */
export const SENT_GRACE_MS = 10 * 60_000;

/**
 * The daily status goes out at this UTC hour — once a day, whatever restarts, claimed under
 * `{APP_NAME}:status:{day}` in the engine's Redis.
 */
export const STATUS_HOUR_UTC = 8;

/** Ethereum blocks in a day — the status's "last 24 h". */
export const BLOCKS_PER_DAY = 7_200n;

/**
 * The most Ethereum's base fee rises in one block, bps of it: a claim priced at the latest block
 * still covers a relay that lands in the next.
 */
export const BLOCK_RISE_BPS = 11_250n;

/**
 * Our margin on a relay's gas, bps. The forwarder sends whatever we do not claim of the ceiling on
 * to the user's deposit, so the margin is what we earn, not the ceiling.
 */
export const RELAY_MARGIN_BPS = 3_000n;

/** A relay's gas, for the status's cost figures — measured at 485–510k. */
export const RELAY_GAS = 500_000n;

/** An order still unforwarded this long after its VAA is alerted — gas above its ceiling, or a revert. */
export const ALERT_AFTER_MS = 60 * 60_000;

/** An alert still standing is posted again at most this often. */
export const ALERT_REPEAT_MS = 6 * 3_600_000;
