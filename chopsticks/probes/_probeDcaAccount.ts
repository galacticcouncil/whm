/**
 * PROBE (xchain DCA on live Hydration): deploy DcaAccountFactory against the live intents v2 dispatcher
 * and WETH NttManagerWithPayload, land PRIME at a counterfactual DCA account, start it with
 * `deployAndStart` and the user's EIP-712 signature, then run the DCA's trades and forwards the way the
 * collator does — ICE `submit_solution` and lazy-executor `dispatch_top`, both unsigned — and check:
 *
 *   - the factory deploys and creates clones from inside a contract;
 *   - start sells the PRIME in pool 143, pins the fee currency and submits the DCA intent;
 *   - each trade queues its forward and pays its fee in the pinned currency;
 *   - each forward reaches the dispatcher's `OrderPublished` with the signed deposit address;
 *   - the last trade completes the DCA;
 *   - after the deadline, a close too short of gas for its leftover sale skips it and still bridges the
 *     WETH; a close with gas sells the leftover HOLLAR over the stored route and bridges it to the user.
 *
 * Done by hand: PRIME arrives by an ERC20 transfer, not an NTT mint; ICE is switched to passthrough by
 * storage and the probe submits the solution (the real solver runs in the node, not the runtime); the
 * block height jumps over each DCA period.
 *
 *   forge build (contracts/) first, then, outside the sandbox:
 *   npx tsx chopsticks/probes/_probeDcaAccount.ts
 *   FEE_ASSET=20 runs it with the fee reserve in WETH.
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
  http,
  keccak256,
  parseAbi,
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
const WETH_NTT = getAddress("0xB5cEf790D52A57fa619eD96eDd64c5328F3DCFb7");
const TRANSCEIVER = getAddress("0x8acce9CA511d5D7213F8C3f813B8916087cd00ae");
const HOLLAR = getAddress("0x531a654d1696ED52e7275A8cede955E82620f99a");
const PRIME_ERC20 = getAddress("0x000000000000000000000000000000010000002b");
const WETH_ERC20 = getAddress("0x0000000000000000000000000000000100000014");
const ETH_USD = getAddress("0x1AF549Fe19A9B73D094173C41e18BF7F357F594b");
const ZEC_USD = getAddress("0xd76f6e296e34ad163439d16731800c3e2c081c6e");

const PRIME_ID = 43;
const HOLLAR_ID = 222;
const WETH_ID = 20;
const FEE_ASSET = Number(process.env.FEE_ASSET ?? HOLLAR_ID);

// anvil keys 0–3
const DEPLOYER_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const RELAYER_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const BRIDGE_PK = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const USER_PK = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex;

const ZEC = "nep141:zec.omft.near";
const DEPOSIT = getAddress("0x04624e5890ed9c703D94652E19E4e327E2F4002a");
const PRIME_AMOUNT = 2_000n * 10n ** 6n;
const TRANCHES = 2;
const PERIOD = 15;
const FEE_RESERVE = 5n * 10n ** 18n;
const MAX_RELAY_FEE = 10n ** 14n;
/** Short enough to build blocks past it for close: dev_timeTravel breaks the parachain's slot check. */
const DEADLINE_S = 240n;
/** Hydration charges ~366 gas per stored byte: the factory also deploys the 20 KB implementation. */
const DEPLOY_GAS = 15_000_000n;
const START_GAS = 15_000_000n;
const CLOSE_GAS = 15_000_000n;
/** Too little for the leftover sale on top of what close keeps back for the bridge. */
const SKIP_GAS = 1_300_000n;

const ERC20_ABI = parseAbi(["function transfer(address to, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const FEED_ABI = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"]);
const ORDER_PUBLISHED = toEventSelector(
  "OrderPublished(bytes32,uint64,address,address,uint128,uint128,uint64,bytes)",
);
const ORDER_SOURCED = toEventSelector("OrderSourced(uint64,uint256,address,uint256)");
const STARTED = toEventSelector("Started(address,uint256,uint256,uint256,uint256)");
const LOG_MESSAGE_PUBLISHED = toEventSelector("LogMessagePublished(address,uint64,uint32,bytes,uint8)");
const CLOSED = toEventSelector("Closed(uint256,uint64)");
const SALE_SKIPPED = toEventSelector("SaleSkipped(uint32,uint256)");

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
  const nets = await spawnForks([configs.hydration]);
  const { hydration } = nets;
  try {
    const pub = createPublicClient({ transport: http(hydration.url.replace("ws://", "http://").replace("[::]", "127.0.0.1")) });
    const api = hydration.client.getUnsafeApi() as any;
    const chain = hydration.chain as unknown as ForkChain;
    const meta = await chain.head.meta;
    const read = <T>(address: Hex, abi: Abi, functionName: string, args: unknown[] = []): Promise<T> =>
      retry(() => pub.readContract({ address, abi, functionName, args } as never) as Promise<T>);

    console.log(`\n── Runtime (block ${chain.head.number}, fee asset ${FEE_ASSET}) ──`);
    const pallets: string[] = meta.registry.metadata.pallets.map((p: { name: { toString(): string } }) => p.name.toString());
    const ICE = pallets.find((p) => /^ice$/i.test(p));
    const LAZY = pallets.find((p) => /^lazyexecutor$/i.test(p));
    const INTENT = pallets.find((p) => /^intent$/i.test(p));
    record("ICE, Intent and LazyExecutor pallets", !!ICE && !!LAZY && !!INTENT, `${ICE}, ${INTENT}, ${LAZY}`);
    const index = (p: string, c: string): string => Array.from(meta.tx[p][c].callIndex as Uint8Array).join("/");
    const indices = {
      submit_intent: index("intent", "submitIntent"),
      remove_intent: index("intent", "removeIntent"),
      "router.sell": index("router", "sell"),
      set_currency: index("multiTransactionPayment", "setCurrency"),
    };
    record("encoder call indices match the runtime",
      indices.submit_intent === "98/0" && indices.remove_intent === "98/1" && indices["router.sell"] === "67/0" && indices.set_currency === "203/0",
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
      encodeDeployData({ abi: FACTORY.abi, bytecode: FACTORY.bytecode.object, args: [DISPATCHER, WETH_NTT, FEE_ASSET] }),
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
    const minWethPerHollar = (10n ** 26n / ethUsd) * 90n / 100n;
    const params = {
      amount: PRIME_AMOUNT,
      minHollarPerPrime: 10n ** 18n,
      minWethPerHollar,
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
    console.log(`   account ${account}, user ${user.address}, floor ${minWethPerHollar} wei WETH per HOLLAR`);

    // ── arrival ──
    console.log("\n── PRIME arrives ──");
    const arrival = await bridgeClient.sendBatch([
      await bridgeClient.signCall(PRIME_ERC20, encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [account, PRIME_AMOUNT] }), 500_000n),
    ]);
    const arrivalEvs = await eventsAt(hydration, arrival.blockHash);
    const prime = async (): Promise<bigint> =>
      BigInt((await retry<any>(() => api.query.Tokens.Accounts.getValue(ss58(account), PRIME_ID))).free);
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
      startedArgs ? `hollar ${startedArgs.hollar}, budget ${startedArgs.budget}, per trade ${startedArgs.perTranche}` : "no event");
    record("PRIME sold", (await prime()) === 0n);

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
    record("fee currency pinned", (await currency()) === String(FEE_ASSET), await currency());
    const currencySet = find(startEvs, "MultiTransactionPayment.CurrencySet");
    record("start pins it itself (CurrencySet)", Number(currencySet?.asset_id) === FEE_ASSET, json(currencySet ?? null));
    const hollar = (): Promise<bigint> => read<bigint>(HOLLAR, ERC20_ABI as Abi, "balanceOf", [account]);
    const weth = async (): Promise<bigint> =>
      BigInt((await retry<any>(() => api.query.Tokens.Accounts.getValue(ss58(account), WETH_ID))).free);
    console.log(`   account holds ${await hollar()} HOLLAR, ${await weth()} WETH, reserve ${await read<bigint>(account, ACCOUNT.abi, "wethReserve")}`);

    // ── trades and forwards ──
    await hydration.setStorage({ [ICE!]: { CurrentSolverMode: "Passthrough" } });
    console.log(`   ICE solver mode now ${json(await retry<any>(() => api.query[ICE!].CurrentSolverMode.getValue()))}`);
    // Passthrough needs a route wired to the intent's pair; only one direction is stored.
    type Hop = { pool: unknown; asset_in: number; asset_out: number };
    const stored = async (a: number, b: number): Promise<Hop[] | undefined> =>
      retry<any>(() => api.query.Router.Routes.getValue({ asset_in: a, asset_out: b }));
    const forward = await stored(HOLLAR_ID, WETH_ID);
    const backward = forward ? undefined : await stored(WETH_ID, HOLLAR_ID);
    const hops: Hop[] = forward ?? [...(backward ?? [])].reverse().map((h) => ({ pool: h.pool, asset_in: h.asset_out, asset_out: h.asset_in }));
    record("HOLLAR → WETH route", hops.length > 0 && hops[0].asset_in === HOLLAR_ID && hops[hops.length - 1].asset_out === WETH_ID,
      `${forward ? "stored" : "reversed"}: ${hops.map((h) => `${h.asset_in}→${h.asset_out}`).join(", ")}`);
    const perTranche = BigInt(startedArgs?.perTranche ?? 0n);
    for (let round = 1; round <= TRANCHES; round++) {
      console.log(`\n── Trade ${round} ──`);
      const live = await retry<any>(() => api.query[INTENT!].Intents.getValue(intentId));
      const lastExec = Number(live?.data?.value?.last_execution_block ?? chain.head.number);
      const height = Math.max(chain.head.number + 1, lastExec + PERIOD);
      const solution = {
        resolved_intents: [{
          id: intentId,
          data: { type: "Swap", value: { asset_in: HOLLAR_ID, asset_out: WETH_ID, amount_in: perTranche, amount_out: 0n, partial: { type: "No", value: undefined } } },
        }],
        trades: [{ direction: { type: "ExactIn", value: undefined }, amount_in: perTranche, amount_out: 0n, route: hops }],
        score: 0n,
        built_at: chain.head.number,
      };
      const hollarBefore = await hollar();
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
      const hollarAfter = await hollar();
      const wethAfter = await weth();
      console.log(`   HOLLAR free ${hollarBefore} → ${hollarAfter} (Δ ${hollarAfter - hollarBefore}); WETH ${wethBefore} → ${wethAfter}`);
      record("fee currency still pinned", (await currency()) === String(FEE_ASSET), await currency());
      // The forward fee is taken at queue time. Paid in HOLLAR, the WETH grows by the whole trade.
      const amountOut = fill?.amount_out === undefined ? undefined : BigInt(fill.amount_out);
      const feeInHollar = hollarAfter < hollarBefore && (amountOut === undefined || wethAfter - wethBefore === amountOut);
      const feeInWeth = hollarAfter === hollarBefore && (amountOut === undefined || wethAfter - wethBefore < amountOut);
      record(`forward fee paid in asset ${FEE_ASSET}`, FEE_ASSET === HOLLAR_ID ? feeInHollar : feeInWeth,
        `trade out ${amountOut ?? "?"}, WETH Δ ${wethAfter - wethBefore}, HOLLAR Δ ${hollarAfter - hollarBefore}`);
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
    record("DCA completed and removed", remaining === undefined);
    record("fee currency pinned after the last forward", (await currency()) === String(FEE_ASSET), await currency());

    // ── close ──
    console.log("\n── Close after the deadline ──");
    const clock = async (): Promise<bigint> => BigInt(await retry<any>(() => api.query.Timestamp.Now.getValue())) / 1000n;
    while ((await clock()) <= params.terms.deadline) await hydration.client._request("dev_newBlock", [{ count: 20 }]);
    console.log(`   clock ${await clock()} past the deadline ${params.terms.deadline}`);
    const close = (gas: bigint): Promise<Hex> =>
      relayerClient.signCall(account, encodeFunctionData({ abi: ACCOUNT.abi, functionName: "close", args: [params, 0n] }), gas);
    const closeLogs = (evs: EventRecord[]) => ({
      closed: findEvmLogs(evs, CLOSED, account).length,
      skipped: findEvmLogs(evs, SALE_SKIPPED, account).length,
      bridged: findEvmLogs(evs, LOG_MESSAGE_PUBLISHED).some((l) => eq(`0x${hex(l.topics[1]).slice(-40)}`, TRANSCEIVER)),
    });

    const held = 10n ** 15n;
    const donate = await bridgeClient.sendBatch([
      await bridgeClient.signCall(WETH_ERC20, encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [account, held] }), 500_000n),
    ]);
    record("WETH already held by the account", ethOutcome(await eventsAt(hydration, donate.blockHash))[0]?.ok === true, `${await weth()} wei`);
    const hollarHeld = await hollar();

    const skipEvs = await eventsAt(hydration, (await sendRawEthTxs(hydration, [await close(SKIP_GAS)])).blockHash);
    printEvents(skipEvs);
    const skipOut = ethOutcome(skipEvs)[0];
    const skip = closeLogs(skipEvs);
    record(`close with ${SKIP_GAS} gas succeeds`, skipOut?.ok === true, skipOut?.detail);
    record("it skips the HOLLAR sale and still bridges the WETH", skip.skipped === 1 && skip.closed === 1 && skip.bridged, json(skip));
    record("HOLLAR untouched", (await hollar()) === hollarHeld, `${await hollar()}`);

    const closeEvs = await eventsAt(hydration, (await sendRawEthTxs(hydration, [await close(CLOSE_GAS)])).blockHash);
    printEvents(closeEvs);
    const closeOut = ethOutcome(closeEvs)[0];
    const full = closeLogs(closeEvs);
    record("close with gas succeeds", closeOut?.ok === true, closeOut?.detail);
    record("it sells the leftover HOLLAR over the stored route and bridges the WETH",
      full.skipped === 0 && full.closed === 1 && full.bridged && (await hollar()) < 10n ** 16n,
      `${json(full)}, HOLLAR left ${await hollar()}, WETH left ${await weth()}`);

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
