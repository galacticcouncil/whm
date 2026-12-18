import { boot } from "../../boot";
import { WORMHOLE } from "../../chains";
import { alerts, engineConfig, privateKeyNttBase } from "../../config";
import { baseClients } from "../../clients/base";
import { createApp } from "../../engine/app";
import { onEmitter } from "../../engine/emitter";
import { notifyDiscord } from "../../engine/notify";
import { createQueue } from "../../engine/queue";
import logger from "../../logger";
import type { Next, RelayerCtx } from "../../types";

import { APP_NAME, FROM_SEQUENCE, GRACE_SECONDS, RETRIES, RETRY_BASE_MS, RETRY_MAX_MS, RPC_BASE } from "./config";
import { attemptDelivery, type Attempt } from "./deliver";
import { BASE_ROUTES } from "./routes";

/**
 * Backstop for NTT transfers from Hydration to Base: delivers each transfer nobody claimed within
 * the grace period, and completes the ones Base's manager queued under its inbound rate limit.
 */
async function start(): Promise<void> {
  const clients = await baseClients(RPC_BASE, privateKeyNttBase());
  const { account, publicClient } = clients;

  for (const route of BASE_ROUTES) {
    for (const address of [route.manager, route.transceiver]) {
      const code = await publicClient.getCode({ address });
      if (!code || code === "0x") throw new Error(`ntt-base ${route.token}: ${address} has no code on Base`);
    }
  }

  const { discordWebhook } = alerts();
  const queue = createQueue({ publicClient, account, ...alerts() });
  const nonce = await queue.init();
  logger.info(`  account: ${account.address} (nonce ${nonce}), grace ${GRACE_SECONDS} s`);

  const app = createApp(engineConfig(), {
    name: APP_NAME,
    retries: RETRIES,
    backoff: { baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS },
    startingSequence: FROM_SEQUENCE,
  });

  for (const route of BASE_ROUTES) {
    const handle = async (ctx: RelayerCtx, next: Next): Promise<void> => {
      const { vaa } = ctx;
      const log = ctx.logger!.child({ token: route.token, sequence: vaa.sequence.toString() });
      const job = (ctx as { storage?: { job?: Attempt } }).storage?.job;
      const outcome = await attemptDelivery(
        route,
        vaa,
        { clients, queue, log, graceSeconds: GRACE_SECONDS, now: () => Math.floor(Date.now() / 1000) },
        job,
        (line) => notifyDiscord(discordWebhook, line),
      );
      log.info(`${route.token} to Base: ${outcome}`);
      return next();
    };
    // Through onEmitter: the engine's own lookup does not know chain 73.
    onEmitter(app, WORMHOLE.hydration, route.sourceEmitter, handle as never);
  }

  await app.listen();
}

boot("ntt-base", start);
