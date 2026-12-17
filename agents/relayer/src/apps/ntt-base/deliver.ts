import { decodeEventLog, isAddressEqual, parseAbi, toHex, type Address, type Hash, type PublicClient, type TransactionReceipt } from "viem";

import { submit, type ChainClients } from "../../clients/hydration";
import { isForManager, isNttTransfer, managerDigest, transferToChain, vaaHash } from "../../engine/ntt";
import type { Queue } from "../../engine/queue";
import { NotYetDue } from "../../engine/retry";
import type logger from "../../logger";
import type { ParsedVaa } from "../../types";

import type { OutboundNttRoute } from "./routes";

export const deliverAbi = parseAbi([
  "function receiveMessage(bytes encodedMessage)",
  "function completeInboundQueuedTransfer(bytes32 digest)",
  "function isVAAConsumed(bytes32 hash) view returns (bool)",
  "function isMessageExecuted(bytes32 digest) view returns (bool)",
  "function getInboundQueuedTransfer(bytes32 digest) view returns ((uint72 amount, uint64 txTimestamp, address recipient))",
  "function rateLimitDuration() view returns (uint64)",
  "event InboundTransferQueued(bytes32 digest)",
  "event TransferRedeemed(bytes32 indexed digest)",
  "error TransferAlreadyCompleted(bytes32 vaaHash)",
  "error InboundQueuedTransferNotFound(bytes32 digest)",
  "error InboundQueuedTransferStillQueued(bytes32 digest, uint256 transferTimestamp)",
]);

/** What a delivery did; anything unproven throws for the engine to retry. */
export type Outcome = "ignored" | "already-delivered" | "delivered";

export interface Deps {
  clients: ChainClients;
  queue: Queue;
  log: typeof logger;
  graceSeconds: number;
  /** Current time in unix seconds. */
  now: () => number;
}

type State = { kind: "open" } | { kind: "done" } | { kind: "queued"; completableAt: number };

/**
 * The transfer's state on Base, every value read at block `at`.
 *
 * @param at Block number to read at.
 */
async function readState(
  route: OutboundNttRoute,
  digest: Hash,
  hash: Hash,
  client: PublicClient,
  at: bigint,
): Promise<State> {
  const manager = { address: route.manager, abi: deliverAbi, blockNumber: at } as const;
  const [consumed, executed, queued, duration] = await Promise.all([
    client.readContract({ address: route.transceiver, abi: deliverAbi, functionName: "isVAAConsumed", args: [hash], blockNumber: at }),
    client.readContract({ ...manager, functionName: "isMessageExecuted", args: [digest] }),
    client.readContract({ ...manager, functionName: "getInboundQueuedTransfer", args: [digest] }),
    client.readContract({ ...manager, functionName: "rateLimitDuration" }),
  ]);
  // A queued transfer also reads executed, so the queue entry is checked first.
  if (queued.txTimestamp !== 0n) return { kind: "queued", completableAt: Number(queued.txTimestamp + duration) };
  return consumed || executed ? { kind: "done" } : { kind: "open" };
}

/** The manager's verdict on `digest` in the receipt's logs. */
function managerVerdict(receipt: TransactionReceipt, manager: Address, digest: Hash): "redeemed" | "queued" | undefined {
  for (const entry of receipt.logs) {
    if (!isAddressEqual(entry.address, manager)) continue;
    try {
      const event = decodeEventLog({ abi: deliverAbi, data: entry.data, topics: entry.topics });
      if (event.eventName === "TransferRedeemed" && event.args.digest === digest) return "redeemed";
      if (event.eventName === "InboundTransferQueued" && event.args.digest === digest) return "queued";
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Deliver one Hydration -> Base transfer nobody claimed within the grace period, or complete it
 * once the Base manager's inbound rate limit has released it.
 *
 * @throws NotYetDue while inside the grace period or the rate-limit delay; anything else unproven.
 */
export async function deliverOutbound(route: OutboundNttRoute, vaa: ParsedVaa, d: Deps): Promise<Outcome> {
  if (
    !isNttTransfer(vaa.payload) ||
    !isForManager(vaa.payload, route.manager) ||
    transferToChain(vaa.payload) !== route.destinationChain
  ) {
    return "ignored";
  }

  const dueAt = vaa.timestamp + d.graceSeconds;
  if (d.now() < dueAt) throw new NotYetDue(dueAt);

  const { publicClient } = d.clients;
  const digest = managerDigest(vaa.emitterChain, vaa.payload);
  // Uncached: viem keeps the last block number for a while, which can predate a delivery that just mined.
  const read = (at: bigint) => readState(route, digest, vaaHash(vaa.bytes), publicClient, at);

  const state = await read(await publicClient.getBlockNumber({ cacheTime: 0 }));
  if (state.kind === "done") return "already-delivered";
  if (state.kind === "queued" && d.now() < state.completableAt) throw new NotYetDue(state.completableAt);

  const call =
    state.kind === "queued"
      ? { to: route.manager, functionName: "completeInboundQueuedTransfer", args: [digest] }
      : { to: route.transceiver, functionName: "receiveMessage", args: [toHex(vaa.bytes)] };
  const label = `${route.token} ${call.functionName} ${digest}`;
  // The queue resolves once the send is out, without a hash when it refused the send as done.
  let hash: Hash | undefined;
  await d.queue.add({
    label,
    logger: d.log,
    submit: async (n) => (hash = await submit(d.clients, { ...call, abi: deliverAbi }, n)),
  });
  const receipt = hash ? await publicClient.waitForTransactionReceipt({ hash }) : undefined;
  if (!receipt) {
    // A refusal as done proves the VAA was consumed, not that the rate limit let the payment through.
    const after = await read(await publicClient.getBlockNumber({ cacheTime: 0 }));
    if (after.kind === "done") return "already-delivered";
    if (after.kind === "queued") throw new NotYetDue(after.completableAt);
    throw new Error(`${label}: refused as done, but the transfer reads open`);
  }
  if (receipt.status !== "success") throw new Error(`${label}: ${receipt.transactionHash} reverted on chain`);

  const verdict = managerVerdict(receipt, route.manager, digest);
  if (verdict === "redeemed") return "delivered";
  if (verdict === "queued") {
    const after = await read(receipt.blockNumber);
    if (after.kind === "queued") throw new NotYetDue(after.completableAt);
  }
  throw new Error(`${label}: no manager verdict in ${receipt.transactionHash}`);
}

/** The engine's attempt count for a job; bullmq counts from 1. */
export interface Attempt {
  attempts: number;
  maxAttempts: number;
}

/**
 * One engine attempt. A failure on the last attempt, a NotYetDue included, is alerted before it is
 * rethrown, since the engine drops the job after it.
 *
 * @param job The attempt count; absent when not run by the engine.
 * @param alert Where the give-up line goes.
 */
export async function attemptDelivery(
  route: OutboundNttRoute,
  vaa: ParsedVaa,
  d: Deps,
  job: Attempt | undefined,
  alert: (line: string) => Promise<unknown>,
): Promise<Outcome> {
  try {
    return await deliverOutbound(route, vaa, d);
  } catch (e) {
    if (job && job.attempts >= job.maxAttempts) {
      const line =
        `ntt-base ${route.token} sequence ${vaa.sequence}: gave up after ${job.attempts} attempts, ` +
        `not delivered on Base (${(e as Error).message.split("\n")[0]})`;
      d.log.error(line);
      await alert(line);
    } else if (e instanceof NotYetDue) {
      d.log.debug(`${route.token} to Base: ${e.message}`);
    }
    throw e;
  }
}
