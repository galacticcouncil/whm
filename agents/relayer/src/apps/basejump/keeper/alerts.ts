import type { Address } from "viem";

export type Alert =
  | { kind: "head-stuck"; asset: Address; id: bigint; minutes: number; reason: string }
  | { kind: "head-reverting"; asset: Address; id: bigint; reverts: number; error: string }
  | { kind: "head-cleared"; asset: Address; id: bigint }
  | { kind: "lanes-unreadable"; minutes: number; error: string };

/** One line per alert, for Discord. */
export function format(a: Alert, name: (asset: Address) => string): string {
  switch (a.kind) {
    case "head-stuck":
      return `WARN Basejump ${name(a.asset)} payout #${a.id} at the head for ${a.minutes} min: ${a.reason}`;
    case "head-reverting":
      return `WARN Basejump ${name(a.asset)} payout #${a.id}: fulfillPending failed ${a.reverts} times in a row (${a.error}); lane paused`;
    case "head-cleared":
      return `OK Basejump ${name(a.asset)} payout #${a.id} left the head`;
    case "lanes-unreadable":
      return `WARN Basejump landing lanes unreadable for ${a.minutes} min: ${a.error}`;
  }
}

interface Head {
  id: bigint;
  since: number;
  reverts: number;
  pausedUntil: number;
  /** Any alert raised for this head; head-stuck is not raised after head-reverting. */
  alerted: boolean;
  reverting: boolean;
}

/** Per-lane head state in process memory; one alert per (asset, id), cleared when the head moves. */
export function createTracker(alertAfterMs: number, maxReverts: number, now: () => number) {
  const heads = new Map<Address, Head>();
  let out: Alert[] = [];
  let unreadableSince: number | undefined;
  let unreadableAlerted = false;
  const minutes = (since: number) => Math.round((now() - since) / 60_000);

  return {
    /** Record the lane's head; undefined when the lane is empty. */
    observe(asset: Address, id: bigint | undefined): void {
      const h = heads.get(asset);
      if (h?.id === id) return;
      if (h?.alerted) out.push({ kind: "head-cleared", asset, id: h.id });
      heads.delete(asset);
      if (id !== undefined) heads.set(asset, { id, since: now(), reverts: 0, pausedUntil: 0, alerted: false, reverting: false });
    },
    waiting(asset: Address, reason: string): void {
      const h = heads.get(asset);
      if (!h || h.alerted || now() - h.since < alertAfterMs) return;
      h.alerted = true;
      out.push({ kind: "head-stuck", asset, id: h.id, minutes: minutes(h.since), reason });
    },
    /** After `maxReverts` failures in a row the lane pauses for `alertAfterMs`. */
    failed(asset: Address, error: string): void {
      const h = heads.get(asset);
      if (!h || ++h.reverts < maxReverts) return;
      h.pausedUntil = now() + alertAfterMs;
      if (!h.reverting) out.push({ kind: "head-reverting", asset, id: h.id, reverts: h.reverts, error });
      h.reverting = h.alerted = true;
      h.reverts = 0;
    },
    paused: (asset: Address): boolean => now() < (heads.get(asset)?.pausedUntil ?? 0),
    readable(): void {
      unreadableSince = undefined;
      unreadableAlerted = false;
    },
    unreadable(error: string): void {
      unreadableSince ??= now();
      if (unreadableAlerted || now() - unreadableSince < alertAfterMs) return;
      unreadableAlerted = true;
      out.push({ kind: "lanes-unreadable", minutes: minutes(unreadableSince), error });
    },
    /** The alerts raised since the last call. */
    drain(): Alert[] {
      const alerts = out;
      out = [];
      return alerts;
    },
  };
}
