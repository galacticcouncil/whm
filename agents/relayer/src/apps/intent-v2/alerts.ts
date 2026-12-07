import { formatEther, formatGwei } from "viem";

import {
  duration,
  link,
  short,
  type Embed,
  type Level,
} from "@whm/common/discord";

import type { Forward } from "./forward";
import type { WaitReason } from "./limits";
import type { PoolWindow } from "./pool";

/** The alerts' component. */
const COMPONENT = "intent-relayer";

/** Why an order waits, as an alert says it. */
const WAIT_REASONS: Record<WaitReason, string> = {
  "below-floor": "The order's ceiling is below the quoter's floor fee, so it is relayed only within it",
  multiple: "Ethereum gas costs more than the most the relayer pays for an order with this ceiling",
  pool: "Ethereum gas costs more than the ceiling and the margin pool cannot cover the difference",
};

/** One order, as the alerts show it. */
export interface OrderView {
  /** The settlement's NTT sequence. */
  sequence: bigint;
  /** ETH the settlement releases, wei. */
  amount: bigint;
  forward: Forward;
  /** The VAA's id, `chain/emitter/sequence`, and its time — unix seconds. */
  vaaId: string;
  vaaTimestamp: number;
}

/**
 * @param wei An amount, wei.
 * @returns It in ETH.
 */
function eth(wei: bigint): string {
  return `${formatEther(wei)} ETH`;
}

/** The relayer's day, as the daily status shows it. All amounts wei. */
export interface StatusView {
  /** The pool now, net of reservations. */
  pool: bigint;
  initial: bigint;
  /** Σ fee − cost of our relays since the pool's start block. */
  earned: bigint;
  /** Our relays over the last 24 h. */
  day: PoolWindow;
  /** Orders other relayers took over the last 24 h, by address. */
  others: Map<string, number>;
  /** Orders waiting on gas now. */
  waiting: number;
  wallet: bigint;
  /** What a transaction pays per gas now. */
  gasPrice: bigint;
  /** What one relay costs at that price. */
  relayCost: bigint;
}

/**
 * @param wei A signed amount, wei.
 * @returns It in ETH with its sign.
 */
function signed(wei: bigint): string {
  return `${wei < 0n ? "−" : "+"}${eth(wei < 0n ? -wei : wei)}`;
}

/**
 * What every order alert shows: the order, how long it has waited, and whether the forwarder's
 * exclusive window still keeps others from claiming the whole ceiling.
 *
 * @param o The order.
 * @param nowMs Now, unix ms.
 * @param exclusiveWindowS The forwarder's `exclusiveWindow`, seconds.
 * @returns The fields.
 */
export function orderFields(
  o: OrderView,
  nowMs: number,
  exclusiveWindowS: number,
): [string, string][] {
  const leftMs = (o.vaaTimestamp + exclusiveWindowS) * 1000 - nowMs;
  return [
    ["Sequence", o.sequence.toString()],
    ["Amount", eth(o.amount)],
    ["Ceiling", eth(o.forward.maxRelayFee)],
    ["Waiting", duration(nowMs - o.vaaTimestamp * 1000)],
    [
      "Exclusive window",
      leftMs > 0
        ? `${duration(leftMs)} left`
        : "lapsed — anyone may claim the whole ceiling",
    ],
    [
      "Deposit",
      link(
        short(o.forward.depositAddress, 8),
        `https://etherscan.io/address/${o.forward.depositAddress}`,
      ),
    ],
    ["VAA", link("wormholescan ↗", `https://wormholescan.io/#/tx/${o.vaaId}`)],
  ];
}

/** Every alert the intent-v2 relayer posts, worded in one place; the app only decides when. */
export const alerts = {
  /**
   * @param o The order.
   * @param cost What relaying it costs now, wei.
   * @param reason Why it is not relayed at that cost.
   * @param nowMs Now, unix ms.
   * @param exclusiveWindowS The forwarder's `exclusiveWindow`, seconds.
   * @returns The alert.
   */
  waiting: (
    o: OrderView,
    cost: bigint,
    reason: WaitReason,
    nowMs: number,
    exclusiveWindowS: number,
  ): Embed => ({
    component: COMPONENT,
    action: "waiting on gas",
    level: "warn",
    details: `${WAIT_REASONS[reason]} — checked every block until gas drops`,
    fields: [
      ["Cost now", eth(cost)],
      ...orderFields(o, nowMs, exclusiveWindowS),
    ],
  }),

  /**
   * @param pool What the margin pool holds, wei.
   * @param loss The loss an order needed covered, wei.
   * @returns The alert.
   */
  poolEmpty: (pool: bigint, loss: bigint): Embed => ({
    component: COMPONENT,
    action: "margin pool empty",
    level: "warn",
    details:
      "Orders above their ceiling wait until gas drops — the margin earned so far cannot cover more relays at a loss",
    fields: [
      ["Pool", eth(pool)],
      ["Needed", eth(loss)],
    ],
  }),

  /**
   * @param o The order.
   * @param revert Why `processOrder` reverts.
   * @param nowMs Now, unix ms.
   * @param exclusiveWindowS The forwarder's `exclusiveWindow`, seconds.
   * @returns The alert.
   */
  notDeliverable: (
    o: OrderView,
    revert: string,
    nowMs: number,
    exclusiveWindowS: number,
  ): Embed => ({
    component: COMPONENT,
    action: "not deliverable",
    level: "warn",
    details:
      "processOrder reverts — the inbound rate limit or an unreleased settlement clears on its own; retrying",
    fields: [["Revert", revert], ...orderFields(o, nowMs, exclusiveWindowS)],
  }),

  /**
   * @param o The order.
   * @param error The last attempt's failure.
   * @param attempts How many were made.
   * @param nowMs Now, unix ms.
   * @param exclusiveWindowS The forwarder's `exclusiveWindow`, seconds.
   * @returns The alert.
   */
  gaveUp: (
    o: OrderView,
    error: string,
    attempts: number,
    nowMs: number,
    exclusiveWindowS: number,
  ): Embed => ({
    component: COMPONENT,
    action: "gave up",
    level: "error",
    details:
      "Nothing retries it again: the ETH waits in the forwarder until someone calls processOrder(vaa, fee) with fee ≤ the ceiling",
    fields: [
      ["Attempts", attempts.toString()],
      ["Last error", error.slice(0, 300)],
      ...orderFields(o, nowMs, exclusiveWindowS),
    ],
  }),

  /**
   * @param sequence The settlement's NTT sequence.
   * @param vaaId The VAA's id, `chain/emitter/sequence`.
   * @returns The alert.
   */
  noForward: (sequence: bigint, vaaId: string): Embed => ({
    component: COMPONENT,
    action: "no forwarding instruction",
    level: "error",
    details:
      "The dispatcher sent the forwarder a transfer without a forward payload — a dispatcher this relayer does not understand",
    fields: [
      ["Sequence", sequence.toString()],
      ["VAA", link("wormholescan ↗", `https://wormholescan.io/#/tx/${vaaId}`)],
    ],
  }),

  /**
   * @param account The relayer's account.
   * @returns The alert.
   */
  notAuthorized: (account: string): Embed => ({
    component: COMPONENT,
    action: "not an authorized relayer",
    level: "warn",
    details:
      "The forwarder has an allowlist without this account: every order waits out the exclusive window, then anyone may take it",
    fields: [
      ["Account", link(account, `https://etherscan.io/address/${account}`)],
    ],
  }),

  /**
   * @param s The relayer's day.
   * @returns The daily status.
   */
  status: (s: StatusView): Embed => {
    const taken = [...s.others.values()].reduce((a, n) => a + n, 0);
    return {
      component: COMPONENT,
      action: "daily status",
      level: "ok",
      fields: [
        ["Pool", `${eth(s.pool)} (${eth(s.initial)} initial, ${signed(s.earned)} since start)`],
        [
          "Last 24 h",
          `${s.day.relays} relays · margin ${signed(s.day.margin)} · losses ${signed(-s.day.losses)} · ` +
            `net ${signed(s.day.margin - s.day.losses)}`,
        ],
        [
          "Taken by others",
          taken
            ? `${taken} — ${[...s.others]
                .map(([a, n]) => `${link(short(a, 8), `https://etherscan.io/address/${a}`)} ×${n}`)
                .join(", ")}`
            : "none",
        ],
        ["Waiting now", `${s.waiting} order${s.waiting === 1 ? "" : "s"}`],
        [
          "Wallet",
          `${eth(s.wallet)}${s.relayCost > 0n ? ` ≈ ${s.wallet / s.relayCost} relays at today's gas` : ""}`,
        ],
        ["Gas", `${formatGwei(s.gasPrice)} gwei · a relay ≈ ${eth(s.relayCost)}`],
      ],
    };
  },

  /**
   * @param summary The queue's balance line.
   * @param level `error` when the wallet cannot pay for another submission.
   * @returns The alert.
   */
  gas: (summary: string, level: Level): Embed => ({
    component: COMPONENT,
    action: level === "error" ? "out of gas" : "gas low",
    level,
    details:
      level === "error"
        ? "The relayer stopped — top up its wallet and restart it"
        : "Top up the relayer's wallet",
    fields: [["Wallet", summary]],
  }),
};
