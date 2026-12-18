/**
 * PROBE (xchain DCA on live Hydration): deploy DcaAccountFactory against the live intents v2 dispatcher,
 * land PRIME at a counterfactual DCA account, start it with `deployAndStart` and the user's EIP-712
 * signature, then run the DCA's trades and forwards the way the collator does — ICE `submit_solution` and
 * lazy-executor `dispatch_top`, both unsigned — and check:
 *
 *   - the factory deploys and creates clones from inside a contract;
 *   - start sells nothing: it pins PRIME as the fee currency and submits a PRIME → WETH DCA;
 *   - each trade sells one slice, queues its forward and pays its fee in PRIME;
 *   - each forward reaches the dispatcher's `OrderPublished` with the signed deposit address;
 *   - after the deadline, a close stops the DCA and sends the PRIME and WETH left, unsold, to the user's
 *     address on Hydration, which moves the PRIME by a plain transaction if it holds some WETH too, and by
 *     a call permit if it does not.
 *
 * Done by hand: PRIME arrives by an ERC20 transfer, not an NTT mint; ICE is switched to passthrough by
 * storage and the probe submits the solution (the real solver runs in the node, not the runtime); the
 * block height jumps over each DCA period.
 *
 *   forge build (contracts/) first, then, outside the sandbox:
 *   npx tsx chopsticks/probes/_probeDcaAccount.ts
 *   TRADES=2 runs the DCA to its end before the close; the default stops halfway. PORT moves the fork,
 *   so both can run at once.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import {
  bytesToHex,
  createPublicClient,
  decodeEventLog,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  hexToBytes,
  http,
  keccak256,
  parseAbi,
  parseSignature,
  stringToHex,
  toEventSelector,
  zeroAddress,
  type Abi,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AccountId } from "polkadot-api";

import { configs } from "../lib/configs";
import { spawnForks, teardownForks, type Network } from "../lib/network";
import { EthClient } from "../lib/eth/client";
import { sendRawEthTxs } from "../lib/eth/submit";
import { findEvmLogs, type EventRecord } from "../lib/events";

// ─── Artifacts ───────────────────────────────────────────────────

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts/out");
const artifact = (path: string) =>
  JSON.parse(readFileSync(resolve(OUT, path), "utf8")) as { abi: Abi; bytecode: { object: Hex } };
const FACTORY = artifact("DcaAccountFactory.sol/DcaAccountFactory.json");
const ACCOUNT = artifact("DcaAccount.sol/DcaAccount.json");
const DISPATCHER_ABI = artifact("IntentDispatcher.sol/IntentDispatcher.json").abi;

// ─── Live Hydration ──────────────────────────────────────────────

const DISPATCHER = getAddress("0x2c967d7e00a18c1c926fd77de733a27c3fdb3f2b");
const TRANSCEIVER = getAddress("0x8acce9CA511d5D7213F8C3f813B8916087cd00ae");
const PRIME_ERC20 = getAddress("0x000000000000000000000000000000010000002b");
const WETH_ERC20 = getAddress("0x0000000000000000000000000000000100000014");
const CALL_PERMIT = getAddress("0x000000000000000000000000000000000000080a");
const ETH_USD = getAddress("0x1AF549Fe19A9B73D094173C41e18BF7F357F594b");
const ZEC_USD = getAddress("0xd76f6e296e34ad163439d16731800c3e2c081c6e");

const PRIME_ID = 43;
const WETH_ID = 20;

// anvil keys 0–3
const DEPLOYER_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const RELAYER_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const BRIDGE_PK = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const USER_PK = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex;

const ZEC = "nep141:zec.omft.near";
const DEPOSIT = getAddress("0x04624e5890ed9c703D94652E19E4e327E2F4002a");
const PRIME_AMOUNT = 2_000n * 10n ** 6n;
const TRANCHES = 2;
const TRADES = Number(process.env.TRADES ?? 1);
const PERIOD = 15;
const FEE_RESERVE = 10n ** 6n;
const MAX_RELAY_FEE = 10n ** 14n;
/** Short enough to build blocks past it for close: dev_timeTravel breaks the parachain's slot check. */
const DEADLINE_S = 240n;
/** Hydration charges ~366 gas per stored byte: the factory also deploys the 20 KB implementation. */
const DEPLOY_GAS = 15_000_000n;
const START_GAS = 15_000_000n;
const CLOSE_GAS = 15_000_000n;

const ERC20_ABI = parseAbi(["function transfer(address to, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const FEED_ABI = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"]);
const ORDER_PUBLISHED = toEventSelector(
  "OrderPublished(bytes32,uint64,address,address,uint128,uint128,uint64,bytes)",
);
const ORDER_SOURCED = toEventSelector("OrderSourced(uint64,uint256,address,uint256)");
const STARTED = toEventSelector("Started(address,uint256,uint256,uint256)");
const LOG_MESSAGE_PUBLISHED = toEventSelector("LogMessagePublished(address,uint64,uint32,bytes,uint8)");
const CLOSED = toEventSelector("Closed(uint256,uint256)");

// ─── Helpers ─────────────────────────────────────────────────────

const ss58 = (h160: Hex): string => AccountId(63).dec(`0x45544800${h160.slice(2).toLowerCase()}${"00".repeat(8)}`);
const eq = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const json = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x instanceof Uint8Array ? bytesToHex(x) : x));

function hex(v: unknown): Hex {
  if (typeof v === "string") return v as Hex;
  if (v instanceof Uint8Array) return bytesToHex(v);
  return (v as { asHex(): string }).asHex() as Hex;
}

async function retry<T>(fn: () => Promise<T>, tries = 12): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await sleep(400);
    }
  }
}

const eventsAt = (net: Network, at: string): Promise<EventRecord[]> =>
  retry(() => net.client.getUnsafeApi().query.System.Events.getValue({ at }) as Promise<EventRecord[]>);

const evName = ({ event }: EventRecord): string => {
  const e = event as { type: string; value: { type: string } };
  return `${e.type}.${e.value.type}`;
};
const evValue = ({ event }: EventRecord): any => (event as { value: { value: unknown } }).value.value;
const find = (evs: EventRecord[], name: string): any => {
  const e = evs.find((r) => evName(r) === name);
  return e ? evValue(e) : undefined;
};

const QUIET = /^(System|ParachainSystem|Timestamp|TransactionPayment|MultiTransactionPayment\.(FeeWithdrawn)|Balances|Tokens|Currencies|EVM\.Log|Treasury|DynamicFees|EmaOracle|Omnipool|Stableswap|Router|CircuitBreaker|XYK|Aave|EVMAccounts|Staking|Referrals)/;
function printEvents(evs: EventRecord[]): void {
  for (const r of evs) {
    const name = evName(r);
    if (QUIET.test(name)) continue;
    console.log(`      · ${name} ${json(evValue(r)).slice(0, 400)}`);
  }
}

function ethOutcome(evs: EventRecord[]): { ok: boolean; detail: string }[] {
  return evs
    .filter((r) => evName(r) === "Ethereum.Executed")
    .map((r) => {
      const v = evValue(r);
      return { ok: v.exit_reason.type === "Succeed", detail: `${v.exit_reason.type}.${v.exit_reason.value?.type ?? ""}` };
    });
}

const results: boolean[] = [];
const record = (step: string, ok: boolean, detail = ""): boolean => {
  results.push(ok);
  console.log(`   ${ok ? "✅" : "❌"} ${step}${detail ? ` — ${detail}` : ""}`);
  return ok;
};

type ForkChain = {
  head: { number: number; meta: Promise<any> };
  newBlock(p?: { transactions?: string[]; unsafeBlockHeight?: number }): Promise<{ hash: string; number: number }>;
};

// ─── Probe ───────────────────────────────────────────────────────

async function main(): Promise<void> {
  const nets = await spawnForks([{ ...configs.hydration, port: Number(process.env.PORT ?? configs.hydration.port) }]);
  const { hydration } = nets;
  try {
    const pub = createPublicClient({ transport: http(hydration.url.replace("ws://", "http://").replace("[::]", "127.0.0.1")) });
    const api = hydration.client.getUnsafeApi() as any;
    const chain = hydration.chain as unknown as ForkChain;
    const meta = await chain.head.meta;
    const read = <T>(address: Hex, abi: Abi, functionName: string, args: unknown[] = []): Promise<T> =>
      retry(() => pub.readContract({ address, abi, functionName, args } as never) as Promise<T>);

    console.log(`\n── Runtime (block ${chain.head.number}) ──`);
    const pallets: string[] = meta.registry.metadata.pallets.map((p: { name: { toString(): string } }) => p.name.toString());
    const ICE = pallets.find((p) => /^ice$/i.test(p));
    const LAZY = pallets.find((p) => /^lazyexecutor$/i.test(p));
    const INTENT = pallets.find((p) => /^intent$/i.test(p));
    record("ICE, Intent and LazyExecutor pallets", !!ICE && !!LAZY && !!INTENT, `${ICE}, ${INTENT}, ${LAZY}`);
    const index = (p: string, c: string): string => Array.from(meta.tx[p][c].callIndex as Uint8Array).join("/");
    const indices = {
      submit_intent: index("intent", "submitIntent"),
      remove_intent: index("intent", "removeIntent"),
      set_currency: index("multiTransactionPayment", "setCurrency"),
    };
    record("encoder call indices match the runtime",
      indices.submit_intent === "98/0" && indices.remove_intent === "98/1" && indices.set_currency === "203/0",
      json(indices));
    const solverMode = await retry<any>(() => api.query[ICE!].CurrentSolverMode.getValue());
    const minPeriod = await Promise.resolve()
      .then(() => api.constants[INTENT!].MinDcaPeriod())
      .catch(() => "?");
    console.log(`   ICE solver mode ${json(solverMode)}; MinDcaPeriod ${json(minPeriod)}`);

    const now = BigInt(Math.floor(Number(await retry<any>(() => api.query.Timestamp.Now.getValue())) / 1000));
    const maxFeedAge = await read<bigint>(DISPATCHER, DISPATCHER_ABI, "maxFeedAge");
    const minOrder = await read<bigint>(DISPATCHER, DISPATCHER_ABI, "minOrderAmount");
    const route = await read<{ ethFeed: Hex }>(DISPATCHER, DISPATCHER_ABI, "priceRoute", [ZEC]);
    let ethUsd = 0n;
    for (const [name, feed] of [["ETH/USD", ETH_USD], ["ZEC/USD", ZEC_USD]] as const) {
      const [, answer, , updatedAt] = await read<[bigint, bigint, bigint, bigint, bigint]>(feed, FEED_ABI as Abi, "latestRoundData");
      if (name === "ETH/USD") ethUsd = answer;
      console.log(`   ${name} ${answer} — ${Number(now - updatedAt)} s old (max ${maxFeedAge})`);
    }
    record("dispatcher prices ZEC", route.ethFeed !== zeroAddress, `minOrderAmount ${minOrder}`);

    // ── keys and funding ──
    const deployer = privateKeyToAccount(DEPLOYER_PK);
    const relayer = privateKeyToAccount(RELAYER_PK);
    const bridge = privateKeyToAccount(BRIDGE_PK);
    const user = privateKeyToAccount(USER_PK);
    const funded = [deployer, relayer, bridge];
    await hydration.setStorage({
      System: { Account: funded.map((a) => [[ss58(a.address)], { providers: 1, data: { free: 10n ** 18n } }]) },
      Tokens: {
        Accounts: [
          ...funded.map((a) => [[ss58(a.address), WETH_ID], { free: 10n ** 21n }]),
          [[ss58(bridge.address), PRIME_ID], { free: PRIME_AMOUNT * 2n }],
        ],
      },
      EVMAccounts: { ContractDeployer: [[[deployer.address], true]] },
    });
    const deployerClient = new EthClient(hydration, deployer, { chainId: 222222 });
    const relayerClient = new EthClient(hydration, relayer, { chainId: 222222 });
    const bridgeClient = new EthClient(hydration, bridge, { chainId: 222222 });

    // ── deploy ──
    console.log("\n── Deploy ──");
    const { address: factory, rawTx } = await deployerClient.signDeploy(
      encodeDeployData({ abi: FACTORY.abi, bytecode: FACTORY.bytecode.object, args: [DISPATCHER] }),
      DEPLOY_GAS,
    );
    const deployEvs = await eventsAt(hydration, (await sendRawEthTxs(hydration, [rawTx])).blockHash);
    const deployOut = ethOutcome(deployEvs);
    const implementation = deployOut[0]?.ok ? await read<Hex>(factory, FACTORY.abi, "implementation") : zeroAddress;
    const implCode = implementation === zeroAddress ? "0x" : await retry(() => pub.getCode({ address: implementation }));
    if (!record("factory deploys and creates the implementation from inside a contract",
      deployOut[0]?.ok === true && !!implCode && implCode.length > 2,
      `${deployOut[0]?.detail}, factory ${factory}, implementation ${implementation}`)) {
      printEvents(deployEvs);
      process.exitCode = 1;
      return;
    }

    // ── choices, account, signature ──
    const minWethPerPrime = (10n ** 26n / ethUsd) * 90n / 100n;
    const params = {
      amount: PRIME_AMOUNT,
      minWethPerPrime,
      feeReserve: FEE_RESERVE,
      maxRelayFee: MAX_RELAY_FEE,
      periodBlocks: PERIOD,
      slippagePpm: 30_000,
      tranches: TRANCHES,
      terms: {
        owner: zeroAddress,
        quoteId: keccak256(stringToHex(`dca-probe-${now}`)),
        maxSlippageBps: 100,
        maxFillMultiplier: 2,
        minOutPerIn: 0n,
        minDelivery: 1_000_000n,
        deadline: now + DEADLINE_S,
        recipientKind: 0,
        refundTo: user.address,
        destinationAsset: ZEC,
        recipient: "t1KPVSRgnFHPBWMJLC7taJioN6m5Q6jVBma",
      },
    };
    const account = await read<Hex>(factory, FACTORY.abi, "accountOf", [user.address, params]);
    const signature = await user.signTypedData({
      domain: { name: "Hydration DCA", version: "1", chainId: 1, verifyingContract: account },
      types: { Start: [{ name: "depositAddress", type: "address" }] },
      primaryType: "Start",
      message: { depositAddress: DEPOSIT },
    });
    console.log(`   account ${account}, user ${user.address}, floor ${minWethPerPrime} wei WETH per PRIME`);

    // ── arrival ──
    console.log("\n── PRIME arrives ──");
    const arrival = await bridgeClient.sendBatch([
      await bridgeClient.signCall(PRIME_ERC20, encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [account, PRIME_AMOUNT] }), 500_000n),
    ]);
    const arrivalEvs = await eventsAt(hydration, arrival.blockHash);
    const tokens = (id: number): Promise<any> => retry(() => api.query.Tokens.Accounts.getValue(ss58(account), id));
    const prime = async (): Promise<bigint> => BigInt((await tokens(PRIME_ID)).free);
    const primeReserved = async (): Promise<bigint> => BigInt((await tokens(PRIME_ID)).reserved);
    record("PRIME at the account address", ethOutcome(arrivalEvs)[0]?.ok === true && (await prime()) === PRIME_AMOUNT,
      `${await prime()} units`);

    // ── start ──
    console.log("\n── deployAndStart ──");
    const startRaw = await relayerClient.signCall(
      factory,
      encodeFunctionData({ abi: FACTORY.abi, functionName: "deployAndStart", args: [user.address, params, DEPOSIT, signature] }),
      START_GAS,
    );
    const startBlock = await sendRawEthTxs(hydration, [startRaw]);
    const startEvs = await eventsAt(hydration, startBlock.blockHash);
    const startOut = ethOutcome(startEvs)[0];
    printEvents(startEvs);
    if (!record("deployAndStart succeeds", startOut?.ok === true, startOut?.detail)) {
      process.exitCode = 1;
      return;
    }

    const started = findEvmLogs(startEvs, STARTED, account)[0];
    const startedArgs = started
      ? (decodeEventLog({ abi: ACCOUNT.abi, data: hex(started.data), topics: started.topics.map(hex) as [Hex] }).args as any)
      : undefined;
    record("Started from the account", !!startedArgs && eq(startedArgs.depositAddress, DEPOSIT),
      startedArgs ? `budget ${startedArgs.budget}, per trade ${startedArgs.perTranche}` : "no event");
    record("no PRIME sold: the budget is reserved, the rest is free",
      !startEvs.some((r) => /^(Router|Stableswap|Omnipool)\./.test(evName(r)))
        && (await primeReserved()) === BigInt(startedArgs?.budget ?? -1) && (await prime()) === PRIME_AMOUNT - BigInt(startedArgs?.budget ?? 0),
      `free ${await prime()}, reserved ${await primeReserved()}`);

    const submitted = startEvs.find((r) => evName(r).startsWith(`${INTENT}.`) && evValue(r)?.id !== undefined);
    const intentId = submitted ? BigInt(evValue(submitted).id) : -1n;
    const intent = intentId >= 0n ? await retry<any>(() => api.query[INTENT!].Intents.getValue(intentId)) : undefined;
    const dca = intent?.data?.value;
    record("DCA intent stored as started",
      intent?.data?.type === "Dca" && BigInt(dca?.amount_in ?? -1) === BigInt(startedArgs?.perTranche ?? -2)
        && BigInt(dca?.remaining_budget ?? -1) === BigInt(startedArgs?.budget ?? -2) && Number(dca?.period) === PERIOD,
      `id ${intentId}, ${json(dca ?? null)}`);

    const currency = async (): Promise<string> =>
      json(await retry<any>(() => api.query.MultiTransactionPayment.AccountCurrencyMap.getValue(ss58(account))));
    record("fee currency pinned", (await currency()) === String(PRIME_ID), await currency());
    const currencySet = find(startEvs, "MultiTransactionPayment.CurrencySet");
    record("start pins it itself (CurrencySet)", Number(currencySet?.asset_id) === PRIME_ID, json(currencySet ?? null));
    const weth = async (): Promise<bigint> => BigInt((await tokens(WETH_ID)).free);

    // ── trades and forwards ──
    await hydration.setStorage({ [ICE!]: { CurrentSolverMode: "Passthrough" } });
    console.log(`   ICE solver mode now ${json(await retry<any>(() => api.query[ICE!].CurrentSolverMode.getValue()))}`);
    // Passthrough needs a route wired to the intent's pair; only one direction is stored.
    type Hop = { pool: unknown; asset_in: number; asset_out: number };
    const stored = async (a: number, b: number): Promise<Hop[] | undefined> =>
      retry<any>(() => api.query.Router.Routes.getValue({ asset_in: a, asset_out: b }));
    const forward = await stored(PRIME_ID, WETH_ID);
    const backward = forward ? undefined : await stored(WETH_ID, PRIME_ID);
    const hops: Hop[] = forward ?? [...(backward ?? [])].reverse().map((h) => ({ pool: h.pool, asset_in: h.asset_out, asset_out: h.asset_in }));
    record("PRIME → WETH route", hops.length > 0 && hops[0].asset_in === PRIME_ID && hops[hops.length - 1].asset_out === WETH_ID,
      `${forward ? "stored" : "reversed"}: ${hops.map((h) => `${h.asset_in}→${h.asset_out}`).join(", ")}`);
    const perTranche = BigInt(startedArgs?.perTranche ?? 0n);
    for (let round = 1; round <= TRADES; round++) {
      console.log(`\n── Trade ${round} ──`);
      const live = await retry<any>(() => api.query[INTENT!].Intents.getValue(intentId));
      const lastExec = Number(live?.data?.value?.last_execution_block ?? chain.head.number);
      const height = Math.max(chain.head.number + 1, lastExec + PERIOD);
      const solution = {
        resolved_intents: [{
          id: intentId,
          data: { type: "Swap", value: { asset_in: PRIME_ID, asset_out: WETH_ID, amount_in: perTranche, amount_out: 0n, partial: { type: "No", value: undefined } } },
        }],
        trades: [{ direction: { type: "ExactIn", value: undefined }, amount_in: perTranche, amount_out: 0n, route: hops }],
        score: 0n,
        built_at: chain.head.number,
      };
      const primeBefore = await prime();
      const reservedBefore = await primeReserved();
      const wethBefore = await weth();
      const bare = hex(await api.tx[ICE!].submit_solution({ solution }).getBareTx());
      const trade = await chain.newBlock({ transactions: [bare], unsafeBlockHeight: height });
      const tradeEvs = await eventsAt(hydration, trade.hash);
      printEvents(tradeEvs);
      const executed = find(tradeEvs, `${ICE}.SolutionExecuted`);
      const fill = find(tradeEvs, `${INTENT}.DcaTradeExecuted`) ?? find(tradeEvs, `${INTENT}.DcaCompleted`);
      record(`trade ${round} at block ${trade.number}`, Number(executed?.intents_executed ?? 0) === 1, json(fill ?? executed ?? null));
      const queued = find(tradeEvs, `${LAZY}.Queued`);
      record("forward queued", queued !== undefined,
        queued ? `id ${queued.id}, fee ${queued.fees}` : json(find(tradeEvs, `${INTENT}.FailedToQueueCallback`) ?? null));
      const primeAfter = await prime();
      const wethAfter = await weth();
      record("one slice sold", reservedBefore - (await primeReserved()) === perTranche, `reserved ${reservedBefore} → ${await primeReserved()}`);
      record("fee currency still pinned", (await currency()) === String(PRIME_ID), await currency());
      // The forward fee is taken at queue time from the free PRIME, so the WETH grows by the whole trade.
      const amountOut = fill?.amount_out === undefined ? undefined : BigInt(fill.amount_out);
      record("forward fee paid in PRIME",
        primeAfter < primeBefore && wethAfter > wethBefore && (amountOut === undefined || wethAfter - wethBefore === amountOut),
        `trade out ${amountOut ?? "?"}, WETH Δ ${wethAfter - wethBefore}, PRIME Δ ${primeAfter - primeBefore}`);
      if (queued === undefined) continue;

      console.log(`\n── Forward ${round} ──`);
      const dispatchTop = hex(await api.tx[LAZY!].dispatch_top({ id: BigInt(queued.id ?? 0) }).getBareTx());
      const fwd = await chain.newBlock({ transactions: [dispatchTop] });
      const fwdEvs = await eventsAt(hydration, fwd.hash);
      printEvents(fwdEvs);
      const done = find(fwdEvs, `${LAZY}.Executed`);
      record("dispatch_top Ok", done?.result?.success === true || done?.result?.type === "Ok", json(done ?? null));
      const order = findEvmLogs(fwdEvs, ORDER_PUBLISHED, DISPATCHER)[0];
      const orderArgs = order
        ? (decodeEventLog({ abi: DISPATCHER_ABI, data: hex(order.data), topics: order.topics.map(hex) as [Hex] }).args as any)
        : undefined;
      record("OrderPublished to the signed deposit address",
        !!orderArgs && eq(orderArgs.depositAddress, DEPOSIT) && eq(orderArgs.caller, account),
        orderArgs ? `seq ${orderArgs.seq}, amount ${orderArgs.amount} wei` : "none");
      const sourced = findEvmLogs(fwdEvs, ORDER_SOURCED, DISPATCHER)[0];
      record("OrderSourced names the intent", !!sourced && BigInt(hex(sourced.topics[2])) === intentId);
      const ntt = findEvmLogs(fwdEvs, LOG_MESSAGE_PUBLISHED).find((l) => eq(`0x${hex(l.topics[1]).slice(-40)}`, TRANSCEIVER));
      record("NTT transfer published", !!ntt);
      console.log(`   account WETH after forward ${await weth()}`);
    }

    const remaining = await retry<any>(() => api.query[INTENT!].Intents.getValue(intentId));
    const done = TRADES === TRANCHES;
    record(done ? "DCA completed and removed" : "DCA still running", (remaining === undefined) === done);

    // ── close ──
    console.log("\n── Close after the deadline ──");
    const clock = async (): Promise<bigint> => BigInt(await retry<any>(() => api.query.Timestamp.Now.getValue())) / 1000n;
    while ((await clock()) <= params.terms.deadline) await hydration.client._request("dev_newBlock", [{ count: 20 }]);
    console.log(`   clock ${await clock()} past the deadline ${params.terms.deadline}`);

    if (!done) {
      const donate = await bridgeClient.sendBatch([
        await bridgeClient.signCall(WETH_ERC20, encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [account, 10n ** 15n] }), 500_000n),
      ]);
      record("WETH left in the account", ethOutcome(await eventsAt(hydration, donate.blockHash))[0]?.ok === true, `${await weth()} wei`);
    }
    const primeLeft = (await prime()) + (await primeReserved());
    const wethLeft = BigInt((await tokens(WETH_ID))?.free ?? 0);

    const raw = await relayerClient.signCall(
      account,
      encodeFunctionData({ abi: ACCOUNT.abi, functionName: "close", args: [params, done ? 0n : intentId] }),
      CLOSE_GAS,
    );
    const closeEvs = await eventsAt(hydration, (await sendRawEthTxs(hydration, [raw])).blockHash);
    printEvents(closeEvs);
    const closeOut = ethOutcome(closeEvs)[0];
    record("close succeeds", closeOut?.ok === true && findEvmLogs(closeEvs, CLOSED, account).length === 1, closeOut?.detail);
    record("it sells nothing", !closeEvs.some((r) => /^(Router|Stableswap|Omnipool)\./.test(evName(r))));
    record("the DCA is gone", (await retry<any>(() => api.query[INTENT!].Intents.getValue(intentId))) === undefined);
    const total = async (who: Hex, id: number): Promise<bigint> => {
      const a = await retry<any>(() => api.query.Tokens.Accounts.getValue(ss58(who), id));
      return BigInt(a?.free ?? 0) + BigInt(a?.reserved ?? 0);
    };
    record("the user holds all the PRIME and WETH left, the account none",
      (await total(user.address, PRIME_ID)) === primeLeft && (await total(user.address, WETH_ID)) === wethLeft
        && (await total(account, PRIME_ID)) === 0n && (await total(account, WETH_ID)) === 0n,
      `${primeLeft} PRIME units, ${wethLeft} wei`);

    // An Ethereum transaction is refused when its sender holds no WETH, even with its gas paid in PRIME.
    const userClient = new EthClient(hydration, user, { chainId: 222222 });
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [relayer.address, primeLeft / 2n] });
    const move = await userClient.sendBatch([await userClient.signCall(PRIME_ERC20, data, 500_000n)]);
    const moveOut = ethOutcome(await eventsAt(hydration, move.blockHash))[0];
    if (!done) {
      record("with WETH too, the user moves the PRIME by a plain transaction", moveOut?.ok === true, moveOut?.detail);
    } else {
      record("with PRIME alone, the user's plain transaction is refused", moveOut === undefined, moveOut?.detail);

      // The way the Hydration app sends for such a wallet: a signed call permit, its fee paid in PRIME.
      const deadline = (await clock()) + 3_600n;
      const permit = { from: user.address, to: PRIME_ERC20, value: 0n, data, gaslimit: 500_000n, nonce: 0n, deadline };
      const sig = parseSignature(
        await user.signTypedData({
          domain: { name: "Call Permit Precompile", version: "1", chainId: 222222, verifyingContract: CALL_PERMIT },
          types: {
            CallPermit: [
              { name: "from", type: "address" },
              { name: "to", type: "address" },
              { name: "value", type: "uint256" },
              { name: "data", type: "bytes" },
              { name: "gaslimit", type: "uint64" },
              { name: "nonce", type: "uint256" },
              { name: "deadline", type: "uint256" },
            ],
          },
          primaryType: "CallPermit",
          message: permit,
        }),
      );
      const bare = await api.tx.MultiTransactionPayment.dispatch_permit({
        from: user.address,
        to: PRIME_ERC20,
        value: [0n, 0n, 0n, 0n],
        data: hexToBytes(data),
        gas_limit: permit.gaslimit,
        deadline: [deadline, 0n, 0n, 0n],
        v: Number(sig.v),
        r: sig.r,
        s: sig.s,
      }).getBareTx();
      const before = await total(relayer.address, PRIME_ID);
      const sent = await chain.newBlock({ transactions: [hex(bare)] });
      printEvents(await eventsAt(hydration, sent.hash));
      const got = (await total(relayer.address, PRIME_ID)) - before;
      const rest = await total(user.address, PRIME_ID);
      record("it moves the PRIME by a call permit, the fee paid in PRIME", got === primeLeft / 2n && rest > 0n && rest < primeLeft - got,
        `moved ${got}, fee ${primeLeft - got - rest} units`);
    }

    const failed = results.filter((ok) => !ok).length;
    console.log(`\n🥢 ${failed ? "❌" : "✅"} ${results.length - failed}/${results.length}`);
    if (failed) process.exitCode = 1;
  } finally {
    await teardownForks(nets).catch(() => {});
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error("PROBE ERROR:", e?.stack ?? e?.message ?? e);
    process.exit(1);
  });
