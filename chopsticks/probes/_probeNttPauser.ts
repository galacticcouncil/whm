/**
 * PROBE (NttPauser): one Technical Committee seat pauses every Hydration NTT manager, on a fork of
 * live Hydration.
 *
 *   1. deploy NttPauser (owner = emergency admin, members = a test key + the live committee), or
 *      take an existing one with --address
 *   2. enact the setup motion (every manager's `transferPauserCapability(pauser)`) and check every
 *      manager's pauser
 *   3. a SUBSTRATE seat pauses through `evm.call`: unbound and plain (gas from an account it never
 *      funded), wrapped in `dispatch_with_fee_payer`, and after `bind_evm_address`
 *   4. the test key calls `pause(all managers)`: all paused, none failed
 *   5. outbound stops: a funded WETH `transfer` reverts with the sequence unchanged; HDX (locking)
 *      reverts with `RequireContractIsNotPaused`
 *   6. enact the unpause motion: every manager resumes and the same WETH transfer goes through
 *   7. enact a `setMember(test key, false)` motion: the test key can no longer pause
 *   8. every live committee seat must be a member; any that is not gets a `setMember(seat, true)`
 *      motion, printed and enacted
 *
 * Motions are enacted under a TC `Members` origin through a preimage and a scheduler entry; the
 * seat's calls under its `Signed` origin the same way (a papi-signed `EVM.call` fails BadProof on a
 * fork).
 *
 * SIGN THIS: the setup, unpause and missing-seat motions print the `technicalCommittee.propose`
 * call a seat submits. Run with `--address <prod proxy>` and they are the real motions for it. The
 * contract cannot list its members, so a seat that left the committee is not detected here: remove
 * it with the same motion shape and `allowed = false`.
 *
 *   pnpm --filter @whm/contracts build
 *   npx tsx chopsticks/probes/_probeNttPauser.ts
 *   npx tsx chopsticks/probes/_probeNttPauser.ts --address <NttPauser proxy>
 */
import { AccountId, type PolkadotClient, type SS58String, type TypedApi } from "polkadot-api";
import {
  bytesToHex,
  createPublicClient,
  decodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  hexToBytes,
  http,
  isAddress,
  pad,
  parseAbi,
  toEventSelector,
  toFunctionSelector,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { hydration as hydrationDescriptors } from "@galacticcouncil/descriptors";

import { forgeArtifact } from "@whm/common/evm/artifacts";

import { configs } from "../lib/configs";
import { spawnForks, teardownForks, type Network } from "../lib/network";
import { EthClient } from "../lib/eth/client";
import { checkIfEthereumExecuted, findEvmLogs, logEvents, type EventRecord } from "../lib/events";
import { toJson } from "../lib/utils";

type HydrationApi = TypedApi<typeof hydrationDescriptors>;

/** Every Hydration NTT manager, per hydration-ntt's token `deployment.json` (chains.Hydration.manager). */
const MANAGER_BY_TOKEN: Record<string, Address> = {
  dai: "0xcFd576F88C90844AEBF45378Fd09931281D8b14d",
  eurc: "0x8dd1286A29dF5a2785FB638d6fB1598144Cfbc4C",
  hdx: "0x16Ac5B8d9078ed4cf5A522F907fd9dDb6C8841f1",
  hollar: "0x4188f147eec68921C1ee2d72898a263722a76844",
  hype: "0x76FA328577Ee8A0E1872eD182c1bcd0A2dB47750",
  jitosol: "0xcE73C15B9ED02413066DE5B904A36F8e8f9B5331",
  near: "0x374E5239a2342Be6Bf31B410EC03984D03A8b7dE",
  prime: "0xFCaF4aA069C565d25539028970703F01e47D3E0B",
  sol: "0x9e200C0f28D92D296b201D96C8269d3CAFFfA9FF",
  spy: "0x4382cC762FdbB90d756FF5F2f099a76281f1A2aF",
  sui: "0x978443f00cAB6b09445140321EC73a221ebFF5F8",
  susds: "0x1973E7044d9A7C7bB2d6ea1693A296a9e4B7E448",
  usdc: "0xEcEab64542A875C4472671D9Ed1E690cdD4e28fC",
  usdt: "0x5E6C488103b47F804824AE15861638af4C436795",
  wbtc: "0x6BFca089916c045b0Ca4A09B655aF9F926189993",
  weth: "0xB5cEf790D52A57fa619eD96eDd64c5328F3DCFb7",
  zec: "0xe20cED5f5798cD4FeBc7aE182309b9f51345e0cC",
};
const MANAGERS = Object.values(MANAGER_BY_TOKEN);

const EMERGENCY_ADMIN: Address = getAddress("0xaa7e0000000000000000000000000000000aa7e1");
const HDX_ASSET_ID = 0;
const WETH_ASSET_ID = 20;
/** `max_fee_per_gas` of every substrate-side `EVM.call`; gas × this is held up front and the rest refunded. */
const MAX_FEE_PER_GAS = 10_000_000_000n;
/** One manager `transferPauserCapability` or `unpause`. */
const SIMPLE_CALL_GAS = 100_000n;
/** `account_id` prefix of an account derived from an H160 (`ETH\0`). */
const ETH_PREFIX = "45544800";

const WETH_MANAGER = getAddress("0xB5cEf790D52A57fa619eD96eDd64c5328F3DCFb7"); // burning
const HDX_MANAGER = getAddress("0x16Ac5B8d9078ed4cf5A522F907fd9dDb6C8841f1"); // locking, Hydration is the hub
const WETH = "0x0000000000000000000000000000000100000014" as Hex;
const CHAIN_ETHEREUM = 2;
const AMOUNT = 10n ** 16n; // 0.01 WETH, no dust at 8 trimmed decimals

const DEPLOYER_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const MEMBER_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;

/** A seat's `pause([manager])` through the pauser: the pauser's checks plus one manager SSTORE. */
const SEAT_PAUSE_GAS = 150_000n;
/** Funded on the fork when the live admin holds less; the real top-up is any signed transfer. */
const ADMIN_GAS_TOPUP = 5n * 10n ** 16n;

const ERC20_ABI = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);
const MANAGER_ABI = parseAbi([
  "function owner() view returns (address)",
  "function pauser() view returns (address)",
  "function isPaused() view returns (bool)",
  "function unpause()",
  "function transferPauserCapability(address newPauser)",
  "function transfer(uint256 amount, uint16 recipientChain, bytes32 recipient) payable returns (uint64)",
  "function nextMessageSequence() view returns (uint64)",
  "function quoteDeliveryPrice(uint16, bytes) view returns (uint256[], uint256)",
]);
const PAUSER_ABI = parseAbi([
  "function owner() view returns (address)",
  "function isMember(address) view returns (bool)",
  "function pause(address[] managers) returns (uint256 paused, uint256 skipped, uint256 failed)",
  "function setMember(address account, bool allowed)",
]);
const PAUSED = toEventSelector("Paused(address,uint256,uint256,uint256)");
const NOT_PAUSED = toFunctionSelector("RequireContractIsNotPaused()");

const ADDRESS_FLAG = process.argv.indexOf("--address");
const EXISTING = ADDRESS_FLAG >= 0 ? process.argv[ADDRESS_FLAG + 1] : undefined;
if (EXISTING !== undefined && !isAddress(EXISTING)) throw new Error(`--address: invalid ${EXISTING}`);

// ─── Helpers ─────────────────────────────────────────────────────

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const b32 = (a: Address): Hex => pad(a.toLowerCase() as Hex, { size: 32 });

/** Retry a read through chopsticks' post-block lag. */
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
  return `${e.type}.${e.value?.type}`;
};

/**
 * A `BoundedVec<u8>` storage value — `compact(len) ++ bytes`. `dev_setStorage` writes hex verbatim,
 * so a bare call stores a zero-length preimage that the scheduler drops as `CallUnavailable`.
 */
function boundedBytes(hex: Hex): string {
  const n = (hex.length - 2) / 2;
  const byte = (v: number) => (v & 0xff).toString(16).padStart(2, "0");
  let prefix: string;
  if (n < 1 << 6) prefix = byte(n << 2);
  else if (n < 1 << 14) prefix = byte((n << 2) | 0b01) + byte((n << 2) >> 8);
  else if (n < 1 << 30) prefix = [0, 8, 16, 24].map((s) => byte(((n << 2) | 0b10) >>> s)).join("");
  else throw new Error(`boundedBytes: ${n} exceeds the 4-byte compact mode`);
  return `0x${prefix}${hex.slice(2)}`;
}

/**
 * Inner results of `Dispatcher.*CallDispatched` events — the outer extrinsic is `Ok` either way.
 * The Err arm carries `{post_info, error}`, the Ok arm a bare `PostDispatchInfo`.
 */
function dispatcherResults(events: EventRecord[]): { ok: boolean; err: string | null }[] {
  const out: { ok: boolean; err: string | null }[] = [];
  for (const { event } of events) {
    const e = event as { type: string; value: { type: string; value?: { result?: { value?: { error?: unknown } } } } };
    if (e.type === "Dispatcher" && e.value?.type?.endsWith("CallDispatched")) {
      const err = e.value.value?.result?.value?.error;
      out.push(err === undefined ? { ok: true, err: null } : { ok: false, err: toJson(err) });
    }
  }
  return out;
}

/** The scheduler's own verdict on a task, for calls that do not go through the dispatcher. */
function schedulerResult(events: EventRecord[]): string {
  const e = events.find((r) => evName(r) === "Scheduler.Dispatched")?.event as
    | { value: { value: { result: unknown } } }
    | undefined;
  return e ? toJson(e.value.value.result) : "not dispatched";
}

/**
 * Revert data of a failing `eth_call`, or `"ok"` when it succeeds.
 * @returns The revert bytes, `null` when the RPC returned none.
 */
async function revertOf(fn: () => Promise<unknown>): Promise<Hex | null | "ok"> {
  try {
    await fn();
    return "ok";
  } catch (e) {
    const walk = (e as { walk?: (f: (x: unknown) => boolean) => unknown }).walk;
    const found = walk?.call(e, (x) => typeof (x as { data?: unknown })?.data === "string") as { data?: Hex } | undefined;
    return found?.data ?? null;
  }
}

// ─── Hydration accounts and calls ────────────────────────────────

/** One EVM call the emergency admin, or a seat, makes. */
type AdminLeg = { label: string; target: Address; input: Hex; gas: bigint };

/** One committee seat and how it reaches the EVM. */
type Seat = {
  ss58: SS58String;
  accountId: Hex;
  /** `msg.sender` of its EVM calls (`evm_address` rule). */
  evm: Address;
  /** An `ETH\0` account, i.e. an EVM wallet. */
  evmNative: boolean;
  /** Substrate account bound with `EVMAccounts.bind_evm_address`. */
  bound: boolean;
  feeCurrency: number;
  feeBalance: bigint;
};

/** A ready-to-sign motion and the bytes it is built from. */
type Motion = {
  threshold: number;
  proposal: Hex;
  lengthBound: number;
  propose: Hex;
  /** WETH the emergency admin must hold: the largest leg's up-front reserve. Unused gas is refunded. */
  reserve: bigint;
};

/**
 * The typed API over a Hydration client.
 * @param client papi client on Hydration.
 * @returns Typed API for the bundled descriptors.
 */
const typedApi = (client: PolkadotClient): HydrationApi => client.getTypedApi(hydrationDescriptors);

/**
 * U256 as papi encodes it: four little-endian u64 limbs.
 * @param value The number.
 * @returns Its limbs.
 */
function u256(value: bigint): [bigint, bigint, bigint, bigint] {
  const mask = (1n << 64n) - 1n;
  return [value & mask, (value >> 64n) & mask, (value >> 128n) & mask, (value >> 192n) & mask];
}

/**
 * Hydration's `evm_address`: bytes 4..24 of an `ETH\0` account, the first 20 bytes of any other.
 * @param accountId 32-byte account id.
 * @returns The EVM `msg.sender` of that account.
 */
function evmAddressOf(accountId: Hex): Address {
  const body = accountId.slice(2).toLowerCase();
  const truncated = body.startsWith(ETH_PREFIX) && body.endsWith("0".repeat(16));
  return getAddress(`0x${truncated ? body.slice(8, 48) : body.slice(0, 40)}`);
}

/**
 * The substrate account pallet_evm charges for an unbound H160.
 * @param address EVM address.
 * @returns Its `ETH\0` account id.
 */
function truncatedAccountOf(address: Address): Hex {
  return `0x${ETH_PREFIX}${address.slice(2).toLowerCase()}${"00".repeat(8)}`;
}

/**
 * SS58 with Hydration's prefix.
 * @param accountId 32-byte account id.
 * @returns The address.
 */
const ss58Of = (accountId: Hex): SS58String => AccountId(63).dec(hexToBytes(accountId));

/**
 * Free balance of HDX or a Tokens asset.
 * @param api Typed Hydration API.
 * @param who Account.
 * @param currency Asset id.
 * @returns Free balance.
 */
async function freeBalance(api: HydrationApi, who: SS58String, currency: number): Promise<bigint> {
  if (currency === HDX_ASSET_ID) return (await api.query.System.Account.getValue(who)).data.free;
  return (await api.query.Tokens.Accounts.getValue(who, currency)).free;
}

/**
 * Reads the live committee and, for each seat, its EVM address and fee balance. The typed
 * descriptors omit `TechnicalCommittee` and `EVMAccounts` storage, so those go through the unsafe API.
 * Seats are read one at a time, like {@link readManagers}.
 * @param client papi client on Hydration.
 * @returns One entry per member, in storage order.
 */
async function readCommittee(client: PolkadotClient): Promise<Seat[]> {
  const api = typedApi(client);
  const unsafe = client.getUnsafeApi();
  const members = (await unsafe.query.TechnicalCommittee.Members.getValue()) as SS58String[];
  const seats: Seat[] = [];
  for (const ss58 of members) {
    const accountId = bytesToHex(AccountId().enc(ss58));
    const evm = evmAddressOf(accountId);
    const evmNative = accountId.slice(2).toLowerCase().startsWith(ETH_PREFIX);
    const bound = !evmNative && (await unsafe.query.EVMAccounts.AccountExtension.getValue(evm)) !== undefined;
    // Fee currency per `account_currency`: the set one if any, else WETH for an EVM account, HDX otherwise.
    const set = await api.query.MultiTransactionPayment.AccountCurrencyMap.getValue(ss58);
    const feeCurrency = set ?? (evmNative ? WETH_ASSET_ID : HDX_ASSET_ID);
    const feeBalance = await freeBalance(api, ss58, feeCurrency);
    seats.push({ ss58, accountId, evm, evmNative, bound, feeCurrency, feeBalance });
  }
  return seats;
}

/**
 * Reads owner, pauser and pause state of each manager, one call at a time: dozens of concurrent
 * `eth_call`s on a fork crash the chopsticks executor (`RuntimeError: unreachable`).
 * @param client EVM public client.
 * @param managers Manager addresses.
 * @returns One entry per manager, in input order.
 */
async function readManagers(
  client: PublicClient,
  managers: Address[],
): Promise<{ manager: Address; owner: Address; pauser: Address; paused: boolean }[]> {
  const states: { manager: Address; owner: Address; pauser: Address; paused: boolean }[] = [];
  for (const manager of managers) {
    const read = <T>(functionName: "owner" | "pauser" | "isPaused") =>
      retry(() => client.readContract({ address: manager, abi: MANAGER_ABI, functionName })) as Promise<T>;
    const owner = await read<Address>("owner");
    const pauser = await read<Address>("pauser");
    const paused = await read<boolean>("isPaused");
    states.push({ manager, owner: getAddress(owner), pauser: getAddress(pauser), paused });
  }
  return states;
}

/**
 * The setup motion's legs: each manager hands its pauser role to NttPauser.
 * @param pauser The NttPauser proxy.
 * @param managers Managers it does not hold the role for yet.
 * @returns One leg per manager.
 */
const setupLegs = (pauser: Address, managers: Address[]): AdminLeg[] =>
  managers.map((manager) => ({
    label: `${manager}.transferPauserCapability(${pauser})`,
    target: manager,
    input: encodeFunctionData({ abi: MANAGER_ABI, functionName: "transferPauserCapability", args: [pauser] }),
    gas: SIMPLE_CALL_GAS,
  }));

/**
 * The unpause motion's legs. `unpause()` reverts on a manager that is not paused and `batch_all`
 * would fail the whole motion, so pass only paused managers.
 * @param managers Paused managers.
 * @returns One leg per manager.
 */
const unpauseLegs = (managers: Address[]): AdminLeg[] =>
  managers.map((manager) => ({
    label: `${manager}.unpause()`,
    target: manager,
    input: encodeFunctionData({ abi: MANAGER_ABI, functionName: "unpause" }),
    gas: SIMPLE_CALL_GAS,
  }));

/**
 * `NttPauser.setMember`: adds or removes one member.
 * @param pauser The NttPauser proxy.
 * @param account The member's EVM address.
 * @param allowed True to add, false to remove.
 * @returns The leg.
 */
const setMemberLeg = (pauser: Address, account: Address, allowed: boolean): AdminLeg => ({
  label: `${pauser}.setMember(${account}, ${allowed})`,
  target: pauser,
  input: encodeFunctionData({ abi: PAUSER_ABI, functionName: "setMember", args: [account, allowed] }),
  gas: SIMPLE_CALL_GAS,
});

/**
 * `EVM.call` from `source`, as a substrate extrinsic; the origin must map to `source`.
 * @param api Typed Hydration API.
 * @param source The EVM `msg.sender`.
 * @param leg Target, input and gas limit.
 * @returns The call, priced at {@link MAX_FEE_PER_GAS}.
 */
function evmCall(api: HydrationApi, source: Address, leg: AdminLeg): ReturnType<HydrationApi["tx"]["EVM"]["call"]> {
  return api.tx.EVM.call({
    source,
    target: leg.target,
    input: hexToBytes(leg.input),
    value: u256(0n),
    gas_limit: leg.gas,
    max_fee_per_gas: u256(MAX_FEE_PER_GAS),
    max_priority_fee_per_gas: undefined,
    nonce: undefined,
    access_list: [],
    authorization_list: [],
  });
}

/**
 * Builds `technicalCommittee.propose` for `dispatch_as_emergency_admin(batch_all([dispatch_evm_call(evm.call), …]))`.
 *
 * `dispatch_evm_call` turns an EVM revert into a dispatch error, so `batch_all` rolls every leg
 * back together. `dispatch_as_emergency_admin` itself still returns `Ok`; its
 * `EmergencyAdminCallDispatched` event carries the batch's real result.
 *
 * @param api Typed Hydration API.
 * @param legs The emergency admin's EVM calls, in order.
 * @param committeeSize Current committee size, for the majority threshold.
 * @returns The encoded proposal and the propose call a seat signs.
 */
async function buildMotion(api: HydrationApi, legs: AdminLeg[], committeeSize: number): Promise<Motion> {
  const calls = legs.map(
    (leg) => api.tx.Dispatcher.dispatch_evm_call({ call: evmCall(api, EMERGENCY_ADMIN, leg).decodedCall }).decodedCall,
  );
  const proposalTx = api.tx.Dispatcher.dispatch_as_emergency_admin({ call: api.tx.Utility.batch_all({ calls }).decodedCall });
  const proposal = await proposalTx.getEncodedData();
  const threshold = Math.ceil(committeeSize / 2);
  const propose = await api.tx.TechnicalCommittee.propose({
    threshold,
    proposal: proposalTx.decodedCall,
    length_bound: proposal.length,
  }).getEncodedData();
  const reserve = legs.reduce((max, leg) => (leg.gas > max ? leg.gas : max), 0n) * MAX_FEE_PER_GAS;
  return { threshold, proposal: bytesToHex(proposal), lengthBound: proposal.length, propose: bytesToHex(propose), reserve };
}

/**
 * Formats a WETH amount for logs.
 * @param wei Amount in wei.
 * @returns Six-decimal string with unit.
 */
const weth = (wei: bigint): string => `${(Number(wei) / 1e18).toFixed(6)} WETH`;

const results: boolean[] = [];
const record = (step: string, ok: boolean, detail = ""): boolean => {
  results.push(ok);
  console.log(`   ${ok ? "✅" : "❌"} ${step}${detail ? ` — ${detail}` : ""}`);
  return ok;
};

// ─── Probe ───────────────────────────────────────────────────────

async function main(): Promise<void> {
  const nets = await spawnForks([{ ...configs.hydration, endpoint: "wss://hydration-rpc.n.dwellir.com" }]);
  const { hydration } = nets;
  try {
    const pub = createPublicClient({
      transport: http(hydration.url.replace("ws://", "http://").replace("[::]", "127.0.0.1")),
    });
    const api = typedApi(hydration.client);
    const registry = (await (hydration.chain.head as never as { registry: Promise<any> }).registry) as any;
    const chain = hydration.chain as unknown as { newBlock: () => Promise<{ hash: string }> };

    const isPaused = (m: Address) =>
      retry(() => pub.readContract({ address: m, abi: MANAGER_ABI, functionName: "isPaused" }));
    const sequence = (m: Address) =>
      retry(() => pub.readContract({ address: m, abi: MANAGER_ABI, functionName: "nextMessageSequence" }));

    /** Schedules `callHex` under `origin` for the next block through a preimage and builds it. */
    const enact = async (label: string, callHex: Hex, origin: unknown): Promise<EventRecord[]> => {
      const bytes = hexToBytes(callHex);
      const hash = registry.hash(bytes).toHex();
      const head = (await retry(() => hydration.client.getUnsafeApi().query.System.Number.getValue())) as number;
      await hydration.setStorage({ Preimage: { PreimageFor: [[[[hash, bytes.length]], boundedBytes(callHex)]] } });
      await hydration.setStorage({
        Scheduler: {
          Agenda: [[[head + 1], [{
            call: { Lookup: { hash, len: bytes.length } },
            origin,
            maybeId: null,
            priority: 0,
            maybePeriodic: null,
          }]]],
        },
      });
      // In-process build: the dev_newBlock RPC never returns on a heavy block.
      const evs = await eventsAt(hydration, (await chain.newBlock()).hash);
      const names = [...new Set(evs.map(evName))].filter((n) => !n.startsWith("System.") && !n.startsWith("RelayChainInfo"));
      console.log(`   · ${label}: ${names.join(" ")}`);
      if (!evs.some((e) => evName(e) === "Scheduler.Dispatched")) throw new Error(`"${label}" was never dispatched`);
      return evs;
    };

    // ── the committee ──
    const seats = await readCommittee(hydration.client);
    const tcOrigin = { TechnicalCommittee: { Members: [Math.ceil(seats.length / 2), seats.length] } };
    console.log(`\n── Technical Committee (${seats.length}) ──`);
    for (const s of seats) console.log(`   ${s.evm}  ${s.evmNative ? "EVM" : s.bound ? "bound" : "unbound"}  ${s.ss58}`);
    const seat: Seat | undefined = seats.find((s) => !s.evmNative);
    record("committee has a substrate seat to test", seat !== undefined, seat?.ss58 ?? "none");

    /**
     * Enacts admin legs as a TC motion; with `sign`, first prints the call a seat submits.
     * @returns The motion and its block's events.
     */
    const motion = async (label: string, legs: AdminLeg[], sign = false): Promise<{ m: Motion; evs: EventRecord[] }> => {
      const m = await buildMotion(api, legs, seats.length);
      if (sign) {
        for (const leg of legs) console.log(`     ${leg.label}`);
        console.log(`   proposal (${m.lengthBound} bytes) ${m.proposal}`);
        console.log(`   technicalCommittee.propose(${m.threshold}, proposal, ${m.lengthBound})`);
        console.log(`     SIGN THIS : ${m.propose}`);
        console.log(`   emergency admin must hold ≥ ${weth(m.reserve)} (asset ${WETH_ASSET_ID}) at ${ss58Of(truncatedAccountOf(EMERGENCY_ADMIN))}`);
      }
      const evs = await enact(label, m.proposal, tcOrigin);
      const inner = dispatcherResults(evs);
      record(`${label}: emergency admin batch Ok`, inner.length === 1 && inner[0].ok, inner.map((r) => r.err ?? "Ok").join(" "));
      return { m, evs };
    };

    // ── accounts ──
    const deployer = new EthClient(hydration, privateKeyToAccount(DEPLOYER_PK), { chainId: 222222 });
    const member = new EthClient(hydration, privateKeyToAccount(MEMBER_PK), { chainId: 222222 });
    const fund = (a: Address) => ({
      System: [[[ss58Of(truncatedAccountOf(a))], { providers: 1, data: { free: 10n ** 18n } }]],
      Tokens: [[[ss58Of(truncatedAccountOf(a)), WETH_ASSET_ID], { free: 10n ** 21n }]],
    });
    await hydration.setStorage({
      System: { Account: [...fund(deployer.address).System, ...fund(member.address).System] },
      Tokens: { Accounts: [...fund(deployer.address).Tokens, ...fund(member.address).Tokens] },
      EVMAccounts: { ContractDeployer: [[[deployer.address], true]] },
    });

    // ── emergency admin gas: a precondition, not a motion leg ──
    const adminAccount = ss58Of(truncatedAccountOf(EMERGENCY_ADMIN));
    const liveGas = await freeBalance(api, adminAccount, WETH_ASSET_ID);
    console.log(`\n── Emergency admin gas ──\n   live ${weth(liveGas)} (WETH, ${adminAccount})`);
    if (liveGas < ADMIN_GAS_TOPUP) {
      console.log(`   ⚠ topping up to ${weth(ADMIN_GAS_TOPUP)} on the fork; on mainnet send it before the motion`);
      await hydration.setStorage({ Tokens: { Accounts: [[[adminAccount, WETH_ASSET_ID], { free: ADMIN_GAS_TOPUP }]] } });
    }

    // ── 1. NttPauser ──
    console.log(`\n── 1. NttPauser ──`);
    let pauser: Address;
    if (EXISTING) {
      pauser = getAddress(EXISTING);
      console.log(`   existing ${pauser}`);
      await motion("setMember(test key, true)", [setMemberLeg(pauser, member.address, true)]);
    } else {
      const artifact = forgeArtifact("NttPauser");
      const proxy = forgeArtifact("ERC1967Proxy");
      const impl = await deployer.signDeploy(artifact.bytecode.object, 4_000_000n);
      const init = encodeFunctionData({
        abi: artifact.abi,
        functionName: "initialize",
        args: [EMERGENCY_ADMIN, [member.address, ...seats.map((s) => s.evm)]],
      });
      const deployed = await deployer.signDeploy(
        encodeDeployData({ abi: proxy.abi, bytecode: proxy.bytecode.object, args: [impl.address, init] }),
        4_000_000n,
      );
      const evs = await eventsAt(hydration, (await deployer.sendBatch([impl.rawTx, deployed.rawTx])).blockHash);
      if (evs.filter((e) => evName(e) === "Ethereum.Executed").length !== 2 || !checkIfEthereumExecuted(evs)) {
        logEvents(evs);
        throw new Error("NttPauser deploy failed");
      }
      pauser = deployed.address;
      console.log(`   implementation ${impl.address}\n   proxy          ${pauser}`);
    }
    const owner = await retry(() => pub.readContract({ address: pauser, abi: PAUSER_ABI, functionName: "owner" }));
    record("owner is the emergency admin", getAddress(owner) === EMERGENCY_ADMIN);

    const before = await readManagers(pub as never, MANAGERS);
    const livePaused = before.filter((m) => m.paused).map((m) => m.manager);
    if (livePaused.length) console.log(`   ⚠ already paused on mainnet: ${livePaused.join(", ")}`);

    // ── 2. setup motion ──
    console.log(`\n── 2. Setup motion ──`);
    const setup = setupLegs(pauser, before.filter((m) => m.pauser !== pauser).map((m) => m.manager));
    if (setup.length) await motion("setup", setup, true);
    const handed = await readManagers(pub as never, MANAGERS);
    record("every manager's pauser is NttPauser", handed.every((m) => m.pauser === pauser),
      handed.filter((m) => m.pauser !== pauser).map((m) => m.manager).join(", "));
    record("every manager's owner is still the emergency admin", handed.every((m) => m.owner === EMERGENCY_ADMIN));

    // ── 3. a substrate seat ──
    const targets = handed.filter((m) => !m.paused && m.manager !== WETH_MANAGER && m.manager !== HDX_MANAGER).map((m) => m.manager);
    if (seat && targets.length >= 3) {
      console.log(`\n── 3. Substrate seat ${seat.ss58} (msg.sender ${seat.evm}) ──`);
      const signed = { system: { Signed: seat.accountId } };
      const pauseLeg = (m: Address): AdminLeg => ({
        label: `pause([${m}])`,
        target: pauser,
        input: encodeFunctionData({ abi: PAUSER_ABI, functionName: "pause", args: [[m]] }),
        gas: SEAT_PAUSE_GAS,
      });
      const hex = async (tx: { getEncodedData: () => Promise<Uint8Array> }) => bytesToHex(await tx.getEncodedData());

      if (!seat.bound) {
        // Unbound: pallet_evm charges the `ETH\0` account of the seat's H160, which it never funded.
        const payer = ss58Of(truncatedAccountOf(seat.evm));
        const payerGas = await freeBalance(api, payer, WETH_ASSET_ID);
        const expected = payerGas >= SEAT_PAUSE_GAS * MAX_FEE_PER_GAS;
        const evs = await enact("evm.call (unbound)", await hex(evmCall(api, seat.evm, pauseLeg(targets[0]))), signed);
        record(`unbound plain evm.call ${expected ? "pauses" : "fails"} (payer ${weth(payerGas)})`,
          (await isPaused(targets[0])) === expected, schedulerResult(evs));

        const wrapped = api.tx.Dispatcher.dispatch_with_fee_payer({ call: evmCall(api, seat.evm, pauseLeg(targets[1])).decodedCall });
        const evs2 = await enact("dispatch_with_fee_payer(evm.call)", await hex(wrapped), signed);
        record("dispatch_with_fee_payer pauses from the seat's own balance", await isPaused(targets[1]),
          `fee asset ${seat.feeCurrency} balance ${seat.feeBalance}; ${dispatcherResults(evs2).map((r) => r.err ?? "Ok").join(" ")}`);

        const evs3 = await enact("bind_evm_address", await hex(api.tx.EVMAccounts.bind_evm_address()), signed);
        record("bind_evm_address succeeds", evs3.some((e) => evName(e) === "EVMAccounts.Bound"), schedulerResult(evs3));
      }
      const evs4 = await enact("evm.call (bound)", await hex(evmCall(api, seat.evm, pauseLeg(targets[2]))), signed);
      record("bound evm.call pauses", await isPaused(targets[2]), schedulerResult(evs4));
    } else {
      console.log(`\n── 3. Substrate seat: skipped (${seat ? "fewer than 3 unpaused managers" : "no substrate seat"}) ──`);
    }

    // ── 4. pause(all) ──
    console.log(`\n── 4. pause(all ${MANAGERS.length}) from the test member ──`);
    const pausedBefore = (await readManagers(pub as never, MANAGERS)).filter((m) => m.paused).length;
    const evs = await eventsAt(hydration, (await member.call(pauser, encodeFunctionData({ abi: PAUSER_ABI, functionName: "pause", args: [MANAGERS] }))).blockHash);
    record("pause executes", checkIfEthereumExecuted(evs));
    const summary = findEvmLogs(evs, PAUSED, pauser);
    if (summary.length === 1) {
      const [paused, skipped, failed] = decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
        bytesToHex(summary[0].data as Uint8Array),
      );
      record("Paused: none failed", failed === 0n, `paused ${paused}, skipped ${skipped}, failed ${failed}`);
      record("skipped = already paused", Number(skipped) === pausedBefore, `${skipped} vs ${pausedBefore}`);
    } else {
      record("one Paused event", false, `${summary.length}`);
      logEvents(evs);
    }
    const after = await readManagers(pub as never, MANAGERS);
    record(`all ${MANAGERS.length} managers paused`, after.every((m) => m.paused),
      after.filter((m) => !m.paused).map((m) => m.manager).join(", "));

    // ── 5. outbound stops ──
    console.log(`\n── 5. Outbound while paused ──`);
    await member.call(WETH, encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [WETH_MANAGER, 10n * AMOUNT] }));
    const [, price] = (await retry(() =>
      pub.readContract({ address: WETH_MANAGER, abi: MANAGER_ABI, functionName: "quoteDeliveryPrice", args: [CHAIN_ETHEREUM, "0x00"] }),
    )) as [readonly bigint[], bigint];
    const transfer = encodeFunctionData({ abi: MANAGER_ABI, functionName: "transfer", args: [AMOUNT, CHAIN_ETHEREUM, b32(member.address)] });
    const seq = await sequence(WETH_MANAGER);
    const blocked = await eventsAt(hydration, (await member.call(WETH_MANAGER, transfer, price)).blockHash);
    record("weth transfer reverts, sequence unchanged",
      checkIfEthereumExecuted(blocked, "Revert") && (await sequence(WETH_MANAGER)) === seq);

    const hdx = await revertOf(() => pub.call({
      account: member.address,
      to: HDX_MANAGER,
      data: encodeFunctionData({ abi: MANAGER_ABI, functionName: "transfer", args: [10n ** 12n, CHAIN_ETHEREUM, b32(member.address)] }),
    }));
    record("hdx (locking) transfer reverts", hdx !== "ok", String(hdx));
    if (typeof hdx === "string" && hdx !== "ok") record("…with RequireContractIsNotPaused", hdx.slice(0, 10) === NOT_PAUSED, hdx);

    // ── 6. unpause motion ──
    console.log(`\n── 6. Unpause motion ──`);
    await motion("unpause", unpauseLegs(MANAGERS), true);
    const resumed = await readManagers(pub as never, MANAGERS);
    record("every manager unpaused", resumed.every((m) => !m.paused), resumed.filter((m) => m.paused).map((m) => m.manager).join(", "));
    record("pauser role stays with NttPauser", resumed.every((m) => m.pauser === pauser));
    const sent = await eventsAt(hydration, (await member.call(WETH_MANAGER, transfer, price)).blockHash);
    record("weth transfer goes through, sequence +1",
      checkIfEthereumExecuted(sent) && (await sequence(WETH_MANAGER)) === seq + 1n);

    const isMember = (a: Address) =>
      retry(() => pub.readContract({ address: pauser, abi: PAUSER_ABI, functionName: "isMember", args: [a] }));

    // ── 7. remove the test key ──
    console.log(`\n── 7. setMember motion (remove the test key) ──`);
    await motion("setMember(test key, false)", [setMemberLeg(pauser, member.address, false)]);
    record("test key is no longer a member", !(await isMember(member.address)));
    const target = MANAGERS[0];
    const denied = await eventsAt(hydration, (await member.call(pauser, encodeFunctionData({ abi: PAUSER_ABI, functionName: "pause", args: [[target]] }))).blockHash);
    record("its pause() reverts and the manager stays live", checkIfEthereumExecuted(denied, "Revert") && !(await isPaused(target)));

    // ── 8. every live seat is a member ──
    console.log(`\n── 8. Live committee seats ──`);
    const missing: Seat[] = [];
    for (const s of seats) if (!(await isMember(s.evm))) missing.push(s);
    if (missing.length) {
      console.log(`   ⚠ ${missing.length} seat(s) not a member: ${missing.map((s) => s.evm).join(", ")}`);
      await motion("setMember(missing seats, true)", missing.map((s) => setMemberLeg(pauser, s.evm, true)), true);
    } else {
      console.log(`   all ${seats.length} seats are members`);
    }
    const stillMissing: Address[] = [];
    for (const s of seats) if (!(await isMember(s.evm))) stillMissing.push(s.evm);
    record(`every live seat is a member`, stillMissing.length === 0, stillMissing.join(", "));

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
