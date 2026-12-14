import { BaseError, type Address } from "viem";

import type { ChainClients } from "../../../clients/hydration";
import type { Queue } from "../../../engine/queue";
import { revertName } from "../../../engine/revert";
import logger from "../../../logger";

import { createTracker, format, type Alert } from "./alerts";
import { readLane } from "./lanes";
import { payHead } from "./pay";

/** Failed payments of one head before its lane pauses for `alertAfterMs`. */
export const MAX_REVERTS = 3;

const message = (e: unknown) =>
  (e instanceof BaseError ? e.shortMessage : (e as Error).message).split("\n")[0];

export interface KeeperDeps {
  clients: ChainClients;
  /** The app's queue, so payouts share the delivery wallet's nonce lane. */
  queue: Queue;
  landing: Address;
  /** Destination assets, one lane each, by display name. */
  assets: Record<string, Address>;
  alertAfterMs: number;
  notify(line: string): Promise<unknown>;
  now?: () => number;
}

/** Pays each lane's head once the landing holds enough of its asset; alerts on heads that wait. */
export function createKeeper(deps: KeeperDeps) {
  const { clients, queue, landing, alertAfterMs, notify } = deps;
  const now = deps.now ?? Date.now;
  const log = logger.child({ keeper: "basejump", landing });
  const tracker = createTracker(alertAfterMs, MAX_REVERTS, now);
  const names = new Map(Object.entries(deps.assets).map(([name, a]) => [a.toLowerCase(), name]));
  const name = (asset: Address) => names.get(asset.toLowerCase()) ?? asset;

  /** Pays the lane's heads in order while they are funded, at most the entries queued at the start. */
  async function payLane(asset: Address): Promise<void> {
    let lane = await readLane(clients, landing, asset);
    for (let left = lane.tail - lane.head; ; left--) {
      tracker.observe(asset, lane.entry ? lane.head : undefined);
      if (!lane.entry) return;
      if (tracker.paused(asset)) return tracker.waiting(asset, "paused after repeated failures");
      if (lane.balance < lane.entry.amount) {
        return tracker.waiting(asset, `pool holds ${lane.balance}, needs ${lane.entry.amount}`);
      }
      try {
        await payHead({ clients, queue, landing, log }, asset, lane.head);
      } catch (e) {
        const error = revertName(e) ?? message(e);
        log.warn(`${name(asset)} #${lane.head}: fulfillPending failed: ${error}`);
        tracker.failed(asset, error);
        return tracker.waiting(asset, `fulfillPending fails with ${error}`);
      }
      log.info(`${name(asset)} #${lane.head} paid`);
      if (left <= 1n) return;
      lane = await readLane(clients, landing, asset);
    }
  }

  /** One pass over every lane. */
  async function pass(): Promise<Alert[]> {
    let unread: string | undefined;
    for (const asset of Object.values(deps.assets)) {
      try {
        await payLane(asset);
      } catch (e) {
        unread = message(e);
        log.warn(`${name(asset)} lane unreadable: ${unread}`);
      }
    }
    if (unread === undefined) tracker.readable();
    else tracker.unreadable(unread);
    const alerts = tracker.drain();
    for (const a of alerts) {
      const line = format(a, name);
      log.warn(line);
      await notify(line).catch((e) => log.warn(`alert not sent: ${(e as Error).message}`));
    }
    return alerts;
  }

  let running: Promise<void> | undefined;
  let again = false;

  /** Runs passes until no poke arrived during the last one. Passes never overlap. */
  function poke(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await pass().catch((e) => log.warn(`pass failed: ${message(e)}`));
      } while (again);
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  /** Runs a pass every `intervalMs`; returns the stop function. */
  function start(intervalMs: number): () => void {
    const timer = setInterval(() => void poke(), intervalMs);
    return () => clearInterval(timer);
  }

  return { pass, poke, start };
}

export type Keeper = ReturnType<typeof createKeeper>;
