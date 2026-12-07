import { createPublicClient, createWalletClient, formatEther, http, pad } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";

import { createAlerter, notifyDiscord } from "@whm/common/discord";

import { boot } from "../../boot";
import { WORMHOLE } from "../../chains";
import { alerts as alertConfig, engineConfig, privateKey } from "../../config";
import { createApp } from "../../engine/app";
import { onEmitter } from "../../engine/emitter";
import {
  isNttTransfer,
  settlementAmount,
  settlementSequence,
  transferPayload,
  transferSender,
  transferTo,
} from "../../engine/ntt";
import { createQueue } from "../../engine/queue";
import { isDone, revertName } from "../../engine/revert";
import { parseVaa } from "../../engine/vaa";
import logger from "../../logger";
import type { Next, ParsedVaa, RelayerCtx } from "../../types";

import { forwarderAbi } from "./abi";
import { alerts } from "./alerts";
import {
  ALERT_AFTER_MS,
  ALERT_REPEAT_MS,
  APP_NAME,
  BLOCKS_PER_DAY,
  FROM_SEQUENCE,
  INITIAL_POOL,
  MAX_COST_MULTIPLE,
  POOL_FROM_BLOCK,
  RETRIES,
  RETRY_BASE_MS,
  RELAY_GAS,
  RETRY_MAX_MS,
  RPC_ETHEREUM,
  SENT_GRACE_MS,
  STATUS_HOUR_UTC,
  WATCH_INTERVAL_MS,
} from "./config";
import { forwardOf, type Forward } from "./forward";
import { decide, type Limits, type WaitReason } from "./limits";
import { giveUpAlert } from "./middleware";
import { createPool } from "./pool";
import { createDaily, othersSince, type StatusRedis } from "./status";
import { orderView, vaaId } from "./utils";
import { route } from "./routes";
import { createWatcher } from "./watch";

/** When an order may be relayed above its ceiling. */
const LIMITS: Limits = { maxCostMultiple: MAX_COST_MULTIPLE };

/**
 * Intents v2 — the dispatcher on Hydration bridges WETH to the IntentForwarder over NTT, with the
 * forwarding instruction in the transfer's own payload. This calls
 * `IntentForwarder.processOrder(nttVaa, feeRequested)`, which delivers the settlement, pays the fee
 * and forwards the rest to POA's deposit address for the order's NEAR account.
 *
 * One VAA carries everything, so nothing is paired and the source transaction is never read — the
 * order is relayed the moment the spy delivers it, or the first block gas allows after that.
 *
 * The fee claimed is always the order's whole ceiling. Within it, the relay goes at once and the
 * margin feeds a pool; above it, the pool covers the loss for an honestly priced order within
 * bounded cost, and otherwise the order waits (docs/intents-v2/relayer.md).
 */
async function start(): Promise<void> {
  const { transceiver, dispatcher, forwarder } = route();
  const account = privateKeyToAccount(privateKey());

  const eth = createPublicClient({ chain: mainnet, transport: http(RPC_ETHEREUM) });
  const wallet = createWalletClient({ account, chain: mainnet, transport: http(RPC_ETHEREUM) });

  // The transfer names both as Wormhole universal addresses.
  const dispatcherKey = pad(dispatcher, { size: 32 }).slice(2).toLowerCase();
  const forwarderKey = pad(forwarder, { size: 32 }).slice(2).toLowerCase();

  // A forwarder pinning another dispatcher rejects every order this would pick out — refuse to run.
  const [pinned, authorized, allowlist, exclusiveWindow] = await Promise.all([
    eth.readContract({ address: forwarder, abi: forwarderAbi, functionName: "dispatcher" }),
    eth.readContract({
      address: forwarder,
      abi: forwarderAbi,
      functionName: "authorizedRelayer",
      args: [account.address],
    }),
    eth.readContract({ address: forwarder, abi: forwarderAbi, functionName: "authorizedRelayerCount" }),
    eth.readContract({ address: forwarder, abi: forwarderAbi, functionName: "exclusiveWindow" }),
  ]);
  const windowS = Number(exclusiveWindow);
  if (pinned.slice(2).toLowerCase() !== dispatcherKey) {
    throw new Error(`forwarder ${forwarder} pins dispatcher ${pinned}, routes.ts names ${dispatcher}`);
  }

  const { discordWebhook } = alertConfig();
  const alerter = createAlerter({ webhook: discordWebhook, repeatMs: ALERT_REPEAT_MS, log: logger });
  const queue = createQueue({
    publicClient: eth,
    account,
    ...alertConfig(),
    post: (summary, level) => notifyDiscord(discordWebhook, alerts.gas(summary, level), logger),
  });

  const nonce = await queue.init();
  logger.info(`  account:     ${account.address} (nonce ${nonce})`);
  logger.info(`  transceiver: ${transceiver} @ hydration`);
  logger.info(`  dispatcher:  ${dispatcher} @ hydration`);
  logger.info(`  forwarder:   ${forwarder} @ ethereum`);
  if (allowlist > 0n && !authorized) {
    // Not fatal — orders still go through once their exclusive window lapses — but they lose it.
    logger.warn(`  ${account.address} is not an authorized relayer: every order waits out the window`);
    alerter.alert("not-authorized", "warn", alerts.notAuthorized(account.address));
  }

  const pool = createPool({ eth, forwarder, relayer: account.address, initial: INITIAL_POOL, fromBlock: POOL_FROM_BLOCK });
  await pool.init();
  const counted = pool.stats();
  logger.info(
    `  pool:        ${formatEther(counted.initial + counted.earned)} ETH ` +
      `(${formatEther(counted.initial)} initial, ${formatEther(counted.earned)} from ${counted.relays} relays since block ${POOL_FROM_BLOCK})`,
  );

  const watcher = createWatcher({
    price,
    intervalMs: WATCH_INTERVAL_MS,
    warn: (message) => logger.warn(`Watcher: ${message}`),
  });

  /** When each order was last submitted, unix ms. */
  const sent = new Map<bigint, number>();

  /**
   * @param sequence An order's transfer sequence.
   * @returns Whether it was submitted within SENT_GRACE_MS — maybe not mined yet.
   */
  function recentlySent(sequence: bigint): boolean {
    const at = sent.get(sequence);
    if (at === undefined) return false;
    if (Date.now() - at < SENT_GRACE_MS) return true;
    sent.delete(sequence);
    return false;
  }

  /**
   * processOrder's arguments. Built in one place so the gas estimate and the submission are the
   * same call — an estimate of a slightly different call is worse than no estimate.
   */
  function orderArgs(nttVaa: Buffer, fee: bigint) {
    return [`0x${nttVaa.toString("hex")}`, fee] as const;
  }

  /**
   * @returns What a transaction pays per gas now: the latest base fee plus the tip — not
   *          maxFeePerGas, which only caps it.
   */
  async function price(): Promise<bigint> {
    const [block, tip] = await Promise.all([eth.getBlock(), eth.estimateMaxPriorityFeePerGas()]);
    return (block.baseFeePerGas ?? 0n) + tip;
  }

  /**
   * What forwarding this order takes, measured rather than forecast: the real call's gas, claiming
   * the order's whole ceiling.
   *
   * @param nttVaa The settlement.
   * @param ceiling The order's maxRelayFee.
   * @returns The call's gas.
   * @throws The call's own revert, when the order is not deliverable at this block.
   */
  function estimate(nttVaa: Buffer, ceiling: bigint): Promise<bigint> {
    return eth.estimateContractGas({
      address: forwarder,
      abi: forwarderAbi,
      functionName: "processOrder",
      args: orderArgs(nttVaa, ceiling),
      account,
    });
  }

  /**
   * Deliver a settlement and forward it, in one call. Simulated first so a revert surfaces as a
   * named error before a nonce is spent.
   */
  async function forward(nttVaa: Buffer, fee: bigint, nonce: number) {
    const args = orderArgs(nttVaa, fee);

    await eth.simulateContract({
      address: forwarder,
      abi: forwarderAbi,
      functionName: "processOrder",
      args,
      account,
    });

    return wallet.writeContract({
      address: forwarder,
      abi: forwarderAbi,
      functionName: "processOrder",
      args,
      nonce,
      chain: mainnet,
      account,
    });
  }

  /**
   * Relay an order at this cost if the limits allow it: within its ceiling always, above it when
   * `decide` allows and the margin pool covers the loss. Claims the whole ceiling either way.
   *
   * @param vaa The settlement.
   * @param order Its forwarding instruction.
   * @param gas The relay's gas.
   * @param cost What the relay costs now, wei.
   * @param log The order's logger.
   * @returns Null once submitted (or found done), else why it waits.
   * @throws When the submission fails for a reason not proven done.
   */
  async function relay(
    vaa: ParsedVaa,
    order: Forward,
    gas: bigint,
    cost: bigint,
    log: typeof logger,
  ): Promise<WaitReason | null> {
    const sequence = settlementSequence(vaa.payload);
    const ceiling = order.maxRelayFee;
    // The watcher and the engine's retry may reach the same order at once; one submission is enough.
    if (recentlySent(sequence)) return null;

    const decision = decide({ cost, ceiling, gas }, LIMITS);
    if (!decision.relay) return decision.reason;
    if (decision.loss > 0n && !(await pool.reserve(sequence, decision.loss))) {
      alerter.alert("pool", "pool-empty", alerts.poolEmpty(await pool.balance(), decision.loss));
      return "pool";
    }
    if (decision.loss > 0n) alerter.clear("pool");

    log.info(
      `Order ${sequence}: ${settlementAmount(vaa.payload, 18)} wei -> ${order.depositAddress}, ` +
        `fee ${ceiling}, cost ${cost} (${decision.loss > 0n ? `loss ${decision.loss} from the pool` : `margin ${ceiling - cost}`})`,
    );
    sent.set(sequence, Date.now());
    try {
      await queue.add({
        label: `order ${sequence}`,
        logger: log,
        submit: (n) => forward(vaa.bytes, ceiling, n),
      });
    } catch (e) {
      pool.release(sequence);
      sent.delete(sequence);
      throw e;
    }
    alerter.clear(`order:${sequence}`);
    return null;
  }

  /**
   * An order is the dispatcher's transfer to the forwarder. The forwarder checks the same before it
   * delivers anything; checking here keeps every other WETH transfer — v1's, a user's — from costing
   * a gas estimate.
   *
   * @param vaa A VAA from the transceiver.
   * @returns Whether it settles an order.
   */
  function isOrder(vaa: ParsedVaa): boolean {
    return (
      isNttTransfer(vaa.payload) &&
      transferSender(vaa.payload) === dispatcherKey &&
      transferTo(vaa.payload) === forwarderKey
    );
  }

  /**
   * Hand an order waiting on gas to the watcher. Without a measured gas — an order seeded at start —
   * the first look measures it, and stops watching an order already forwarded or not deliverable:
   * the engine's retries own those.
   *
   * @param vaa The settlement.
   * @param order Its forwarding instruction.
   * @param log The order's logger.
   * @param gas The relay's gas, if measured.
   */
  function watch(vaa: ParsedVaa, order: Forward, log: typeof logger, gas?: bigint): void {
    let measured = gas;
    watcher.add(`order:${settlementSequence(vaa.payload)}`, {
      attempt: async (gasPrice) => {
        if (measured === undefined) {
          try {
            measured = await estimate(vaa.bytes, order.maxRelayFee);
          } catch (e) {
            log.info(`Order ${settlementSequence(vaa.payload)} not watched: ${revertName(e) ?? (e as Error).message}`);
            return true;
          }
        }
        return (await relay(vaa, order, measured, measured * gasPrice, log)) === null;
      },
    });
  }

  /**
   * Decide what to do with one settlement VAA.
   *
   * `next()` acks it: not ours, or already forwarded. Throwing hands it back for another attempt with
   * backoff, for what resolves on its own — the inbound rate limit releasing it, gas falling within
   * the limits, the exclusive window lapsing for a relayer outside it. An order waiting on gas is
   * also handed to the watcher, which relays it the first block it may.
   */
  async function handle(ctx: RelayerCtx, next: Next): Promise<void> {
    const { vaa } = ctx;
    const attempt = ctx.storage?.job?.attempts ?? 0;
    if (!isOrder(vaa)) return next();

    const sequence = settlementSequence(vaa.payload);
    const log = ctx.logger!.child({ order: sequence.toString() });
    const key = `order:${sequence}`;

    // The dispatcher always writes one, so this is a dispatcher we do not understand — worth seeing.
    const order = forwardOf(transferPayload(vaa.payload));
    if (!order) {
      log.error(`Order ${sequence} carries no forwarding instruction`);
      alerter.alert(key, "no-forward", alerts.noForward(sequence, vaaId(vaa)));
      return next();
    }
    // Waiting is normal for a while — a gas spike, the rate limit — and alerted once it is not.
    const late = Date.now() - vaa.timestamp * 1000 >= ALERT_AFTER_MS;

    // Submitted moments ago — by the watcher, or an attempt before this one — and maybe not mined yet.
    if (recentlySent(sequence)) throw new Error(`Order ${sequence} submitted recently; waiting for it to land`);

    let gas: bigint;
    let gasPrice: bigint;
    try {
      [gas, gasPrice] = await Promise.all([estimate(vaa.bytes, order.maxRelayFee), price()]);
    } catch (e) {
      const name = revertName(e);
      if (isDone(name)) {
        log.info(`Order ${sequence} already forwarded`);
        alerter.clear(key);
        watcher.remove(key);
        return next();
      }
      log.warn(`Order ${sequence} not deliverable yet (${name ?? "no revert data"}); retrying`);
      if (late) {
        const revert = name ?? "no revert data";
        alerter.alert(key, "not-deliverable", alerts.notDeliverable(orderView(vaa, order), revert, Date.now(), windowS));
      }
      throw e;
    }

    const cost = gas * gasPrice;
    const reason = await relay(vaa, order, gas, cost, log);
    if (reason === null) {
      watcher.remove(key);
      return next();
    }

    watch(vaa, order, log, gas);
    const message =
      `Order ${sequence} waiting (${reason}, attempt ${attempt}/${RETRIES}): ` +
      `cost ${cost} > ceiling ${order.maxRelayFee}; checking every block`;
    log.warn(message);
    if (late) alerter.alert(key, "waiting", alerts.waiting(orderView(vaa, order), cost, reason, Date.now(), windowS));
    throw new Error(message);
  }

  const app = createApp(engineConfig(), {
    name: APP_NAME,
    retries: RETRIES,
    backoff: { baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS },
    startingSequence: FROM_SEQUENCE,
  });

  onEmitter(app, WORMHOLE.hydration, transceiver, handle as never);
  app.use(giveUpAlert(alerter, windowS) as never);

  /**
   * Put the orders the engine still holds back under the watcher, so a restart does not leave them
   * until their next backoff retry — up to 70 min. Waiting and delayed jobs are retries to come;
   * failed ones are orders the engine gave up on, whose ETH waits in the forwarder.
   */
  async function seed(): Promise<void> {
    const store = app.storage as unknown as { vaaQueue?: JobQueue } | undefined;
    const jobs = (await store?.vaaQueue?.getJobs(["delayed", "waiting", "failed"])) ?? [];
    let seeded = 0;
    for (const job of jobs) {
      if (!job?.data?.vaaBytes) continue;
      const vaa = parseVaa(Buffer.from(job.data.vaaBytes, "base64"));
      if (!isOrder(vaa)) continue;
      const order = forwardOf(transferPayload(vaa.payload));
      if (!order) continue;
      watch(vaa, order, logger.child({ order: settlementSequence(vaa.payload).toString() }));
      seeded++;
    }
    logger.info(`  watching:    ${seeded} order(s) from ${jobs.length} queued job(s)`);
  }

  try {
    await seed();
  } catch (e) {
    // The engine's retries still bring every order back; the watcher only gets them sooner.
    logger.warn(`Watcher seed failed: ${(e as Error).message}`);
  }
  watcher.start();
  await startStatus();
  await app.listen();

  /** The relayer's last 24 h, the pool, and what it has left to spend. */
  async function statusReport() {
    const [head, poolNow, wallet, gasPrice] = await Promise.all([
      eth.getBlockNumber(),
      pool.balance(),
      eth.getBalance({ address: account.address }),
      price(),
    ]);
    const from = head - BLOCKS_PER_DAY;
    const { initial, earned } = pool.stats();
    return alerts.status({
      pool: poolNow,
      initial,
      earned,
      day: pool.since(from),
      others: await othersSince(eth, forwarder, account.address, from),
      waiting: watcher.size,
      wallet,
      gasPrice,
      relayCost: RELAY_GAS * gasPrice,
    });
  }

  /** Post the daily status at STATUS_HOUR_UTC, once a day across restarts — the claim is in Redis. */
  async function startStatus(): Promise<void> {
    const store = app.storage as unknown as { vaaQueue?: { client: Promise<StatusRedis> } } | undefined;
    const redis = await store?.vaaQueue?.client;
    if (!redis) {
      logger.warn("No engine Redis: the daily status is off");
      return;
    }
    const key = (day: string) => `${APP_NAME}:status:${day}`;
    const daily = createDaily({
      hourUtc: STATUS_HOUR_UTC,
      claim: async (day) => (await redis.set(key(day), "1", "EX", 3 * 86_400, "NX")) === "OK",
      release: async (day) => {
        await redis.del(key(day));
      },
      post: async () => notifyDiscord(discordWebhook, await statusReport(), logger),
      warn: (message) => logger.warn(message),
    });
    setInterval(() => void daily.tick(Date.now()), 60_000).unref();
  }
}

/** The engine's BullMQ queue, as far as seeding reads it: each job's VAA, base64. */
interface JobQueue {
  getJobs(types: string[]): Promise<({ data?: { vaaBytes?: string } } | undefined)[]>;
}

boot("intent-v2", start);
