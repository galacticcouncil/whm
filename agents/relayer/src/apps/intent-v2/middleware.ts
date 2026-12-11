import type { Alerter } from "@whm/common/discord";

import { transferPayload } from "../../engine/ntt";
import type { Next, RelayerCtx } from "../../types";

import { alerts } from "./alerts";
import { forwardOf } from "./forward";
import { orderView } from "./utils";

/**
 * Error middleware: alerts an order's last failed attempt — the engine then parks it and nothing
 * re-queues it. As `parkedAlert` (engine/parked.ts): exactly three parameters, since the engine tells
 * error middleware apart by arity, and nothing may escape, since it is not awaited.
 *
 * @param alerter The app's alerter.
 * @param exclusiveWindowS The forwarder's `exclusiveWindow`, seconds.
 * @returns The middleware.
 */
export function giveUpAlert(alerter: Alerter, exclusiveWindowS: number) {
  return function onGiveUp(err: unknown, ctx: RelayerCtx, next: Next): void {
    try {
      const job = (ctx as Partial<RelayerCtx>).storage?.job;
      const forward =
        job && job.attempts >= job.maxAttempts
          ? forwardOf(transferPayload(ctx.vaa.payload))
          : null;
      if (job && forward) {
        const order = orderView(ctx.vaa, forward);
        const error = (err as Error)?.message ?? String(err);
        alerter.alert(
          `order:${order.sequence}`,
          "gave-up",
          alerts.gaveUp(
            order,
            error,
            job.attempts,
            Date.now(),
            exclusiveWindowS,
          ),
        );
      }
    } catch {
      // Reporting only.
    } finally {
      try {
        void Promise.resolve(next()).catch(() => {});
      } catch {
        // Reporting only.
      }
    }
  };
}
