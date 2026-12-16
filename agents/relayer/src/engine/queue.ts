import {
  formatEther,
  formatGwei,
  type Account,
  type Hash,
  type PublicClient,
  type TransactionReceipt,
} from "viem";

import logger from "../logger";
import { chainFees, type FeeOverrides } from "../utils/fees";
import { notifyDiscord as postDiscord } from "./notify";
import { isDead, isDone, revertName } from "./revert";

/** Enough gas for one submission; below this the process is out of runway and exits. */
const MIN_GAS = 1_000_000n;

/** One round: how long a send gets to mine before it is sent again with higher fees. */
const RECEIPT_TIMEOUT_MS = 60_000;

/** Pause between rounds in which nothing of the task was out. */
const ROUND_DELAY_MS = 5_000;

/** Rounds a task holds the lane before it is alerted. */
const ALERT_ROUND = 5;

/** Fee bumps per task; past this a held send is re-sent at the same fees. */
const MAX_BUMPS = 10;

const CHAIN_NAMES: Record<number, string> = {
  1: "ethereum",
  4663: "robinhood",
  8453: "base",
  222222: "hydration",
  11155111: "sepolia",
  84532: "base-sepolia",
};

export interface Task {
  /** Short identifier for logs, e.g. the manager sequence or the token. */
  label: string;
  logger: typeof logger;
  /**
   * Send the transaction. The queue owns the nonce so submissions stay strictly ordered.
   * Called again at the same nonce with higher fees while nothing at that nonce has mined.
   *
   * @param nonce Nonce to submit under.
   * @param fees Fees to send with.
   * @returns The broadcast transaction's hash.
   */
  submit(nonce: number, fees?: FeeOverrides): Promise<Hash>;
}

/** A queued task plus the settlement of the promise `add` handed its caller. */
interface Queued extends Task {
  resolve(receipt: TransactionReceipt | undefined): void;
  reject(err: unknown): void;
}

export interface QueueDeps {
  publicClient: PublicClient;
  account: Account;
  /** Alert sink for low/exhausted gas and a held lane. Optional — omit to log only. */
  discordWebhook?: string;
  /**
   * Posts the balance alert in the app's own format instead of plain text to `discordWebhook`.
   *
   * @param summary The balance line.
   * @param level `error` when the wallet cannot pay for another submission.
   * @returns Whether the post went through.
   */
  post?: (summary: string, level: "warn" | "error") => Promise<boolean>;
  /** Warn when the balance drops below this multiple of one submission's cost. */
  warnMultiplier: bigint;
  /** Fees for a task's first send; defaults to `chainFees` for the client's chain. */
  fees?: () => Promise<FeeOverrides>;
  receiptTimeoutMs?: number;
  roundDelayMs?: number;
}

/**
 * Fees that replace a pending send at the same nonce: nodes want at least +10% on every field.
 *
 * @param fees The last send's fees.
 * @returns Each field raised by 12.5%, and by at least 1 wei.
 */
export function bumpFees(fees: FeeOverrides): FeeOverrides {
  const up = (v: bigint) => {
    const raised = (v * 1125n + 999n) / 1000n;
    return raised > v ? raised : v + 1n;
  };
  return fees.kind === "legacy"
    ? { kind: "legacy", gasPrice: up(fees.gasPrice) }
    : { kind: "eip1559", maxFeePerGas: up(fees.maxFeePerGas), maxPriorityFeePerGas: up(fees.maxPriorityFeePerGas) };
}

/**
 * Serialised, nonce-managed submission queue.
 *
 * The engine can hand us several VAAs at once, and a relayer wallet has one nonce — so submissions
 * run one at a time rather than racing. The lane moves past a nonce only once a transaction at it
 * has mined, so no nonce is skipped and a task is never sent at a later nonce while an earlier send
 * of it can still mine. A send that does not mine in time is sent again at the same nonce with
 * higher fees. A task that fails for a reason that means "already done" resolves; anything else
 * rejects, because only a proven outcome may be reported as one.
 */
export function createQueue(deps: QueueDeps) {
  const { publicClient, account, warnMultiplier } = deps;
  const receiptTimeoutMs = deps.receiptTimeoutMs ?? RECEIPT_TIMEOUT_MS;
  const roundDelayMs = deps.roundDelayMs ?? ROUND_DELAY_MS;
  const firstFees =
    deps.fees ??
    (() => {
      if (!publicClient.chain) throw new Error("queue: the public client has no chain to price fees for");
      return chainFees(publicClient.chain, publicClient);
    });

  const pending: Queued[] = [];
  let nonce: number;
  let processing = false;
  let started = false;
  let lowBalanceWarned = false;
  let chainLabel: string | undefined;

  async function label(): Promise<string> {
    if (chainLabel) return chainLabel;
    const id = await publicClient.getChainId();
    chainLabel = `${CHAIN_NAMES[id] ?? "chain"} (${id})`;
    return chainLabel;
  }

  function notifyDiscord(message: string, summary: string, level: "warn" | "error"): Promise<boolean> {
    return deps.post ? deps.post(summary, level) : postDiscord(deps.discordWebhook, message);
  }

  /** Exit rather than submit into a wallet that cannot pay — a half-sent queue is worse. */
  async function checkBalance(): Promise<void> {
    const [balance, gasPrice, chain] = await Promise.all([
      publicClient.getBalance({ address: account.address }),
      publicClient.getGasPrice(),
      label(),
    ]);

    const minBalance = gasPrice * MIN_GAS;
    const warnBalance = minBalance * warnMultiplier;
    const multiplier = minBalance > 0n ? Number((balance * 100n) / minBalance) / 100 : 0;
    const pct = Math.min(100, Math.round((multiplier / Number(warnMultiplier)) * 100));
    const bar =
      "█".repeat(Math.round((pct / 100) * 20)) + "░".repeat(20 - Math.round((pct / 100) * 20));

    const summary =
      `${chain} | \`${account.address}\` | ${multiplier.toFixed(1)}x/${warnMultiplier}x ` +
      `[${bar}] ${pct}% | ${(+formatEther(balance)).toFixed(4)} ETH @ ` +
      `${(+formatGwei(gasPrice)).toFixed(2)} gwei`;

    if (balance < minBalance) {
      const msg = `KILL out of gas | ${summary}`;
      logger.error(msg);
      if (started) await notifyDiscord(msg, summary, "error");
      process.exit(1);
    }

    if (balance < warnBalance) {
      if (!lowBalanceWarned) {
        const msg = `WARN low gas | ${summary}`;
        logger.warn(msg);
        // Warned once Discord took it; a refused post is tried again at the next check.
        lowBalanceWarned = await notifyDiscord(msg, summary, "warn");
      }
    } else {
      lowBalanceWarned = false;
    }

    logger.info(`Gas: ${summary}`);
  }

  const short = (e: unknown) => ((e as Error).message ?? String(e)).split("\n")[0];

  /** The receipt for `hash`, or of the same-nonce send that replaced it; undefined on timeout. */
  async function waitReceipt(hash: Hash): Promise<TransactionReceipt | undefined> {
    try {
      return await publicClient.waitForTransactionReceipt({ hash, timeout: receiptTimeoutMs });
    } catch {
      return undefined;
    }
  }

  /** The wallet's transaction count at `blockTag`, or undefined when the RPC cannot say. */
  async function count(blockTag: "latest" | "pending"): Promise<number | undefined> {
    try {
      return await publicClient.getTransactionCount({ address: account.address, blockTag });
    } catch {
      return undefined;
    }
  }

  /** The receipt of whichever of `hashes` mined. */
  async function minedOf(hashes: Hash[]): Promise<TransactionReceipt | undefined> {
    for (const hash of hashes) {
      const receipt = await publicClient.getTransactionReceipt({ hash }).catch(() => undefined);
      if (receipt?.transactionHash.toLowerCase() === hash.toLowerCase()) return receipt;
    }
    return undefined;
  }

  /**
   * Send `task` at nonce `n` until a transaction at `n` mines, bumping fees on each resend.
   *
   * @returns The receipt of a transaction this task sent; "requeue" when `n` was spent while
   *          nothing of this task was out.
   * @throws The send's refusal once nothing is pending at `n`, or when `n` was spent by a
   *         transaction this task did not send.
   */
  async function sendAt(task: Task, n: number): Promise<TransactionReceipt | "requeue"> {
    const sent: Hash[] = [];
    const ours = (r: TransactionReceipt) =>
      sent.some((h) => h.toLowerCase() === r.transactionHash.toLowerCase());
    let fees = await firstFees();

    for (let round = 1; ; round++) {
      let refused: unknown;
      try {
        const hash = await task.submit(n, fees);
        sent.push(hash);
        task.logger.info(`${task.label} sent in ${hash} (nonce ${n}, round ${round})`);
      } catch (e) {
        // The simulate's verdict before anything went out: the outer classification applies.
        if (sent.length === 0 && revertName(e) !== undefined) throw e;
        refused = e;
        task.logger.warn(`${task.label}: send at nonce ${n} refused: ${short(e)}`);
      }

      let receipt = sent.length > 0 ? await waitReceipt(sent[sent.length - 1]) : undefined;

      const mined = receipt ? n + 1 : await count("latest");
      if (mined !== undefined && mined > n) {
        if (sent.length === 0) {
          nonce = mined;
          return "requeue";
        }
        nonce = n + 1;
        const own = receipt && ours(receipt) ? receipt : await minedOf(sent);
        if (own) return own;
        const by = receipt ? ` by ${receipt.transactionHash}` : "";
        throw new Error(`${task.label}: nonce ${n} was spent${by}; no send of this task mined`);
      }

      if (refused !== undefined) {
        // A refusal ends the task only once nothing is pending at n; until then a send of ours, or
        // one this node lost the answer to, may still mine there.
        const known = await count("pending");
        if (known === undefined ? sent.length === 0 : known <= n) throw refused;
      }

      if (round === ALERT_ROUND) {
        const chain = await label().catch(() => "chain");
        const message = `WARN ${chain} lane held at nonce ${n} by ${task.label}: ${round} rounds without a receipt`;
        task.logger.warn(message);
        void postDiscord(deps.discordWebhook, message);
      }
      if (round <= MAX_BUMPS) fees = bumpFees(fees);
      if (sent.length === 0) await new Promise((r) => setTimeout(r, roundDelayMs));
    }
  }

  async function drain(): Promise<void> {
    if (processing || pending.length === 0) return;

    processing = true;
    const task = pending.shift()!;

    try {
      const receipt = await sendAt(task, nonce);
      if (receipt === "requeue") {
        task.logger.info(`${task.label}: nonce spent meanwhile, going again at ${nonce}`);
        pending.unshift(task);
        return;
      }
      task.logger.info(`${task.label} mined in ${receipt.transactionHash} (${receipt.status}); next nonce ${nonce}`);
      task.resolve(receipt);
    } catch (e) {
      const name = revertName(e);
      const message = (e as Error).message ?? String(e);

      if (isDone(name)) {
        // The name says which kind of done: a replayed VAA, or — on the PSM receivers — a second
        // signed copy of a message they already consumed (see DONE_ERRORS in ./revert).
        task.logger.info(`${task.label} already completed (${name})`);
        task.resolve(undefined);
      } else if (isDead(name)) {
        // Nothing was written and no retry can change that — drop it, but at warn: a VAA that aged
        // out of maxPriceAge is a real gap in the feed, not a completion.
        task.logger.warn(`${task.label} dropped, cannot succeed (${name})`);
        task.resolve(undefined);
      } else {
        // Not proven finished — a queued settlement, a failing forward, an RPC blip. Hand it
        // back so the engine retries with backoff rather than acking a failure as a success.
        task.logger.warn(`${task.label} failed${name ? ` (${name})` : ""}: ${message}`);
        task.reject(e);
      }
    } finally {
      processing = false;
      try {
        await checkBalance();
      } catch (e) {
        // An RPC blip on the balance read; the next task checks again.
        logger.warn(`Balance check failed: ${(e as Error).message}`);
      }
      void drain();
    }
  }

  return {
    /** Load the starting nonce and assert the wallet can pay. Call once before listening. */
    async init(): Promise<number> {
      await checkBalance();
      started = true;
      nonce = await publicClient.getTransactionCount({ address: account.address });
      return nonce;
    },

    /**
     * Queue one submission.
     *
     * Awaiting the result is what keeps the submission inside the caller's workflow: a rejection
     * here surfaces as a handler throw, which is the only thing the engine will retry. Discard it
     * and a failed transaction is indistinguishable from a delivered one.
     *
     * @param task What to send, and how to label it in the log.
     * @returns The receipt of a transaction this task sent, success or reverted (see
     *          `assertSuccess`); undefined when the work turned out to be already done or dead.
     *          Rejects on anything unproven, for the caller to hand back to the engine.
     */
    add(task: Task): Promise<TransactionReceipt | undefined> {
      return new Promise<TransactionReceipt | undefined>((resolve, reject) => {
        pending.push({ ...task, resolve, reject });
        void drain();
      });
    },

    get nonce(): number {
      return nonce;
    },
  };
}

export type Queue = ReturnType<typeof createQueue>;
