import { PSM } from "../../../deployments";
import type { Flow, LogEvent, Queryable } from "../../../types";
import { bytes32ToAddress } from "../../../utils";

import {
  ClaimedEvt,
  CreditUnpayableEvt,
  DepositedEvt,
  DisputedEvt,
  MintedEvt,
  MintQueuedEvt,
  PendingMintCancelledEvt,
  PendingMintFlushedEvt,
  RedeemCreditedEvt,
  RedeemInitiatedEvt,
  RedeemReturnedEvt,
  RedemptionCancelledEvt,
} from "./abi";

interface Deposited {
  from: `0x${string}`;
  recipient: `0x${string}`;
  amount: bigint;
  sequence: bigint;
}

interface RedeemInitiated {
  from: `0x${string}`;
  baseRecipient: `0x${string}`;
  usdcAmount: bigint;
  sequence: bigint;
}

interface PendingMint {
  id: bigint;
}

interface Credited {
  index: bigint;
  recipient: `0x${string}`;
  fee: bigint;
  credited: bigint;
}

interface Payout {
  recipient: `0x${string}`;
  amount: bigint;
}


/** The corridor a vault or a facilitator belongs to, named by the vault's chain. */
const CORRIDORS = new Map<string, string>(
  Object.entries(PSM).flatMap(([chain, c]) => [
    [c.vault.toLowerCase(), chain],
    [c.facilitator.toLowerCase(), chain],
  ]),
);
const corridor = (ev: LogEvent) => CORRIDORS.get(ev.address.toLowerCase()) ?? ev.chain;

/**
 * A queue slot, namespaced by the contract that numbers it: the facilitator's pending mints and the
 * vault's credits each run a counter of their own, per corridor.
 */
const slot = (ev: LogEvent, id: bigint) => `${ev.address.toLowerCase()}:${id}`;

/** A message's row: the contract that published it, and its sequence there. */
const row = (ev: LogEvent, emitter: "vault" | "facilitator", sequence: bigint | string) =>
  `${corridor(ev)}-${emitter}-${sequence}`;

/** The row of a message this event's own contract published. */
const published = (ev: LogEvent, sequence: bigint) =>
  row(ev, ev.role === "psm-vault" ? "vault" : "facilitator", sequence);

/** The columns a message's row starts with. `to` is an address, left-padded or not. */
const opened = (
  ev: LogEvent,
  kind: "deposit" | "redeem",
  from: string,
  to: string,
  amount: bigint,
  sequence: bigint,
) => ({
  kind,
  corridor: corridor(ev),
  sender: from.toLowerCase(),
  recipient: bytes32ToAddress(to),
  amount: amount.toString(),
  sequence: sequence.toString(),
  initiated: ev.ref,
});

/**
 * The row of the message this event's transaction delivered, which ingest read off its calldata.
 * Either contract takes messages from the other alone, so the emitter is the corridor's other end.
 *
 * @returns The row, or null when the transaction delivered nothing ingest could read.
 */
const delivered = (ev: LogEvent): string | null =>
  ev.vaa
    ? row(
        ev,
        ev.role === "psm-vault" ? "facilitator" : "vault",
        ev.vaa.slice(ev.vaa.lastIndexOf("/") + 1),
      )
    : null;

/**
 * An event that found no row: a delivery whose message could not be read — made through another
 * contract, or on Hydration as a substrate call, instead of a direct ethereum transaction — or a
 * payment no queued credit explains. Kept rather than dropped: a delivery holds a queue slot later
 * events address, and the payout queue's head is counted over every credit. It has no `initiated`,
 * so the orphan rule keeps it out of lists.
 */
const orphan = (ev: LogEvent, kind: string) =>
  `orphan-${kind}-${ev.chain}-${ev.ref.txHash}-${ev.ref.logIndex}`;

/**
 * The credit a payment settles: the vault's lowest slot still queued. `Claimed` names no slot, and
 * the queue pays strictly head first, so with every credit stored that is exact; the recipient and
 * the amount only guard a gap. Both are the credit's own, so a credit read ahead of its origin
 * still counts.
 *
 * @param db The drain's transaction.
 */
async function findHead(
  db: Queryable,
  ev: LogEvent,
  recipient: string,
  amount: string,
): Promise<string | null> {
  const r = await db.query(
    `SELECT id FROM psm_transfers
      WHERE queue_id LIKE $1 AND credited IS NOT NULL
        AND claimed IS NULL AND unpayable IS NULL AND cancelled IS NULL
        AND recipient = lower($2) AND net_amount = $3::numeric
      ORDER BY queue_index
      LIMIT 1`,
    [`${ev.address.toLowerCase()}:%`, recipient, amount],
  );
  return r.rows[0]?.id ?? null;
}

/**
 * The HOLLAR PSM: USDC locked in a vault for HOLLAR minted on Hydration, and HOLLAR burned for USDC
 * paid out of the vault's queue.
 *
 * A row is one Wormhole message, keyed by who published it and its sequence there. The publishing
 * event names that sequence itself; a delivery's transaction carries the message, which ingest
 * reads off its calldata. Both ends compute the same key, so either may be read first, and the legs
 * that follow a queue entry address it by its slot.
 *
 * The vault's messages are minted on Hydration, or queued and then minted or cancelled. The
 * facilitator's are credited into the vault's queue and then paid, retired unpaid or cancelled; or
 * returned before they are booked, or disputed. A row takes one way out, so its `state` is where it
 * got to.
 *
 * What a cancel or a return sends back the other way is not followed. Its delivery is kept under
 * its message's key, so it still holds its queue slot, but it has no `initiated`, so it stays out
 * of lists.
 */
export const psm: Flow = {
  name: "psm",
  table: "psm_transfers",
  key: { column: "id", type: "TEXT" },
  unique: ["pending_id", "queue_id"],
  states: {
    initiated: 0,
    queued: 1,
    minted: 2,
    credited: 3,
    returned: 3,
    disputed: 3,
    claimed: 4,
    unpayable: 4,
    cancelled: 4,
  },
  // Only a delivery can be read ahead of its origin, and only a payment can miss its credit. What
  // follows a queue entry reaches a row by its slot, which the entry itself bound.
  requires: {
    minted: "initiated",
    mint_queued: "initiated",
    credited: "initiated",
    returned: "initiated",
    disputed: "initiated",
    claimed: "credited",
  },
  columns: {
    /** `deposit`, the vault's, minted on Hydration; or `redeem`, the facilitator's, paid by the vault. */
    kind: "TEXT",
    /** The vault's chain. */
    corridor: "TEXT",
    sender: "TEXT",
    recipient: "TEXT",
    /** USDC units, whichever way it goes. */
    amount: "NUMERIC",
    /** A credit's fee, taken when the vault books it. */
    fee: "NUMERIC",
    /** What the vault owes for it: `amount` less `fee`. */
    net_amount: "NUMERIC",
    /** The message's Wormhole sequence, per emitter. */
    sequence: "BIGINT",
    /** The facilitator's queued mint. */
    pending_id: "TEXT",
    /** The vault's queued credit. */
    queue_id: "TEXT",
    queue_index: "NUMERIC",
    initiated: "JSONB",
    mint_queued: "JSONB",
    /** Where it minted: its delivery, or the flush of its queue entry. */
    minted: "JSONB",
    credited: "JSONB",
    claimed: "JSONB",
    unpayable: "JSONB",
    /** A queued mint or a queued credit given up. */
    cancelled: "JSONB",
    returned: "JSONB",
    disputed: "JSONB",
  },
  indexes: [
    `CREATE INDEX IF NOT EXISTS idx_psm_transfers_recipient ON psm_transfers (recipient);`,
    `CREATE INDEX IF NOT EXISTS idx_psm_transfers_sender ON psm_transfers (sender);`,
    `CREATE INDEX IF NOT EXISTS idx_psm_transfers_queue ON psm_transfers (queue_index) WHERE queue_id IS NOT NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_psm_transfers_initiated ON psm_transfers (((initiated->>'blockTimestamp')::numeric) DESC);`,
  ],
  legs: [
    // ─── The vault's messages: minted on Hydration ───
    {
      role: "psm-vault",
      abi: DepositedEvt,
      state: "initiated",
      key: (a: Deposited, ev: LogEvent) => published(ev, a.sequence),
      patch: (a: Deposited, ev: LogEvent) =>
        opened(ev, "deposit", a.from, a.recipient, a.amount, a.sequence),
    },
    {
      // A flush emits it too, in a transaction that delivers nothing: the `PendingMintFlushed`
      // beside it is that mint's leg, and names its slot. A delivery ingest could not read looks
      // the same, so that one is dropped rather than kept as an orphan.
      role: "psm-facilitator",
      abi: MintedEvt,
      state: "minted",
      key: (_a: unknown, ev: LogEvent) => delivered(ev),
      patch: (_a: unknown, ev: LogEvent) => ({ minted: ev.ref }),
    },
    {
      role: "psm-facilitator",
      abi: MintQueuedEvt,
      state: "queued",
      key: (_a: PendingMint, ev: LogEvent) => delivered(ev) ?? orphan(ev, "queue"),
      patch: (a: PendingMint, ev: LogEvent) => ({
        pending_id: slot(ev, a.id),
        mint_queued: ev.ref,
      }),
    },
    {
      role: "psm-facilitator",
      abi: PendingMintFlushedEvt,
      state: "minted",
      keyBy: "pending_id",
      key: (a: PendingMint, ev: LogEvent) => slot(ev, a.id),
      patch: (_a: PendingMint, ev: LogEvent) => ({ minted: ev.ref }),
    },
    {
      role: "psm-facilitator",
      abi: PendingMintCancelledEvt,
      state: "cancelled",
      keyBy: "pending_id",
      key: (a: PendingMint, ev: LogEvent) => slot(ev, a.id),
      patch: (_a: PendingMint, ev: LogEvent) => ({ cancelled: ev.ref }),
    },

    // ─── The facilitator's messages: paid by the vault ───
    {
      role: "psm-facilitator",
      abi: RedeemInitiatedEvt,
      state: "initiated",
      key: (a: RedeemInitiated, ev: LogEvent) => published(ev, a.sequence),
      patch: (a: RedeemInitiated, ev: LogEvent) =>
        opened(ev, "redeem", a.from, a.baseRecipient, a.usdcAmount, a.sequence),
    },
    {
      // Names who it pays itself: a payment finds its credit by that, origin read or not.
      role: "psm-vault",
      abi: RedeemCreditedEvt,
      state: "credited",
      key: (_a: Credited, ev: LogEvent) => delivered(ev) ?? orphan(ev, "credit"),
      patch: (a: Credited, ev: LogEvent) => ({
        recipient: a.recipient.toLowerCase(),
        fee: a.fee.toString(),
        net_amount: a.credited.toString(),
        queue_id: slot(ev, a.index),
        queue_index: a.index.toString(),
        credited: ev.ref,
      }),
    },
    {
      role: "psm-vault",
      abi: ClaimedEvt,
      state: "claimed",
      key: async (a: Payout, ev: LogEvent, db: Queryable) =>
        (await findHead(db, ev, a.recipient, a.amount.toString())) ?? orphan(ev, "claim"),
      patch: (_a: Payout, ev: LogEvent) => ({ claimed: ev.ref }),
    },
    {
      role: "psm-vault",
      abi: CreditUnpayableEvt,
      state: "unpayable",
      keyBy: "queue_id",
      key: (a: { index: bigint }, ev: LogEvent) => slot(ev, a.index),
      patch: (_a: unknown, ev: LogEvent) => ({ unpayable: ev.ref }),
    },
    {
      role: "psm-vault",
      abi: RedemptionCancelledEvt,
      state: "cancelled",
      keyBy: "queue_id",
      key: (a: { index: bigint }, ev: LogEvent) => slot(ev, a.index),
      patch: (_a: unknown, ev: LogEvent) => ({ cancelled: ev.ref }),
    },
    {
      role: "psm-vault",
      abi: RedeemReturnedEvt,
      state: "returned",
      key: (_a: unknown, ev: LogEvent) => delivered(ev) ?? orphan(ev, "return"),
      patch: (_a: unknown, ev: LogEvent) => ({ returned: ev.ref }),
    },
    {
      role: "psm-vault",
      abi: DisputedEvt,
      state: "disputed",
      key: (_a: Payout, ev: LogEvent) => delivered(ev) ?? orphan(ev, "dispute"),
      patch: (_a: Payout, ev: LogEvent) => ({ disputed: ev.ref }),
    },
  ],
};
