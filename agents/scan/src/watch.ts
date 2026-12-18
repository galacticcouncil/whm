import { base58 } from "@scure/base";
import { pad, toEventSelector } from "viem";

import { LogMessagePublishedEvt, jsonTopic } from "./abi";
import { CHAINS } from "./chains";
import { PUBLISH } from "./chains/events";
import {
  BASEJUMP,
  DIA,
  INTENT,
  INTENT_V2,
  NTT,
  nttLegs,
  ORACLE,
  ORACLE_ROUTES,
  POOL_GATES,
  UTXO,
  WORMHOLE_CORE,
  type EvmLeg,
  type SolanaLeg,
} from "./deployments";
import type { Watch } from "./types";

/**
 * What to index, and where each cursor starts. Addresses come from deployments.ts.
 *
 * A watch entry is the unit of both ingestion and backfill: adding one indexes only that contract,
 * from only its own `from`, while everything else stays at the tip. Roles are how a flow addresses
 * a contract — never by address, so a redeployment or a second deployment of the same role is a
 * change here and nowhere else.
 */

/**
 * 2026-09-01 00:00 UTC on each chain — a block, a slot, a checkpoint — where the public dataset
 * starts.
 *
 * Robinhood's and HyperEVM's NTT came later, so theirs is the deploy: 2026-09-05 and
 * 2026-09-29.
 *
 * Full history starts 2026-07-28: hydration 13_349_127, base 49_203_727; solana from
 * SOL's first transaction (436_017_983).
 */
const SEPT_1 = {
  hydration: 14_056_293n,
  ethereum: 25_878_705n,
  base: 50_715_727n,
  robinhood: 54_675_547n,
  hyperevm: 47_156_536n,
  solana: 443_282_098n,
};

/** 2026-10-01 00:00 UTC on each chain — the smaller dataset indexing was tested on. */
const OCT_1 = {
  hydration: 15_237_663n,
  ethereum: 26_093_738n,
  base: 52_011_727n,
  robinhood: 76_928_654n,
  hyperevm: 47_332_216n,
  solana: 452_119_504n,
};

const FROM_CHAIN = OCT_1;
const FROM_CHAIN_ORA = OCT_1;

/** Where each cursor starts, by chain, then by what it indexes. */
const FROM = {
  hydration: {
    ntt: FROM_CHAIN.hydration,
    intents: FROM_CHAIN.hydration,
    basejump: FROM_CHAIN.hydration,
    /** The Base corridor's BasejumpLanding deploy. */
    basejumpBase: 18_201_808n,
    oracles: FROM_CHAIN_ORA.hydration,
    /** ZecUtxoEmitter's deploy. */
    utxoZec: 15_901_846n,
    /** IntentDispatcher's deploy. */
    intentsV2: 17_111_592n,
    /** The first GatedOracle's deploy (the 14 Dec set): each gate's seed is its first price. */
    gates: 18_137_279n,
    /** The gate keeper's first poke: a DIA round before it had nobody to copy it. */
    dia: 17_959_325n,
  },
  ethereum: {
    ntt: FROM_CHAIN.ethereum,
    intents: FROM_CHAIN.ethereum,
    basejump: FROM_CHAIN.ethereum,
    oracles: FROM_CHAIN_ORA.ethereum,
    /** IntentForwarder's deploy. */
    intentsV2: 26_434_322n,
  },
  base: {
    ntt: FROM_CHAIN.base,
    /** BasejumpEmitter's deploy. */
    basejump: 71_152_686n,
  },
  robinhood: { ntt: FROM_CHAIN.robinhood, oracles: FROM_CHAIN_ORA.robinhood },
  hyperevm: { ntt: FROM_CHAIN.hyperevm },
  solana: { ntt: FROM_CHAIN.solana, oracles: FROM_CHAIN_ORA.solana },
  near: {
    /** ntt deploy */
    ntt: 219_438_351n,
    /** zec utxo deploy. */
    utxoZec: 220_248_232n,
    /** intent router deploy. */
    intentsV2: 224_953_950n,
  },
};

const LOG_MESSAGE_PUBLISHED = toEventSelector(LogMessagePublishedEvt);

/**
 * A Wormhole core filter admitting only our own emitters. Without it the core is every protocol on
 * the chain, which on Ethereum is thousands of messages a day.
 *
 * @param senders Emitter addresses to keep.
 * @param topic0 The publish's topic: the core's event on an EVM chain, the decoded one elsewhere.
 */
function published(senders: string[], topic0 = LOG_MESSAGE_PUBLISHED): Watch["topics"] {
  return [topic0, senders.map((s) => pad(s as `0x${string}`, { size: 32 }))];
}

/** The EVM chains NTT legs are indexed on. */
const NTT_EVM = ["hydration", "ethereum", "base", "robinhood", "hyperevm"] as const;

/** Every EVM leg's contracts on a chain. */
const evmLegs = (chain: string) =>
  nttLegs(chain).filter((l): l is EvmLeg => typeof l !== "string" && "transceiver" in l);

/** Every Solana leg. */
const solanaLegs = () => nttLegs("solana") as SolanaLeg[];

/** Every NEAR leg's account. */
const nearLegs = () => nttLegs("near").filter((l): l is string => typeof l === "string");

/**
 * The Wormhole cores, filtered to the emitters we own: every token's transceiver, plus the intent
 * emitter on Hydration. NEAR's and Solana's cores are shared, so each is read through the managers'
 * own histories — and on Solana still filtered by emitter, since anything else a transaction of
 * ours publishes is not ours.
 */
const WORMHOLE: Watch[] = [
  ...NTT_EVM.map((chain) => ({
    chain,
    role: "wormhole-core",
    from: FROM[chain].ntt,
    at: [WORMHOLE_CORE[chain]],
    topics: published([
      ...evmLegs(chain).map((l) => l.transceiver),
      ...(chain === "hydration" ? [INTENT.emitter] : []),
    ]),
  })),
  {
    chain: "near",
    role: "wormhole-core",
    from: FROM.near.ntt,
    at: [WORMHOLE_CORE.near],
    via: nearLegs(),
  },
  {
    chain: "solana",
    role: "wormhole-core",
    from: FROM.solana.ntt,
    at: [WORMHOLE_CORE.solana],
    via: solanaLegs().map((l) => l.program),
    topics: published(
      solanaLegs().map((l) => `0x${Buffer.from(base58.decode(l.emitter)).toString("hex")}`),
      jsonTopic(PUBLISH),
    ),
  },
];

/**
 * Every token's NTT legs, one entry per chain.
 *
 * Managers and transceivers share an entry deliberately: a delivery emits `ReceivedMessage` on the
 * transceiver and `TransferRedeemed` on the manager in the same transaction, and only the first
 * names the VAA the second's digest belongs to. One entry means one getLogs, so they are stored —
 * and drained — in log order. Split them and the manager's leg finds no row.
 */
const NTT_LEGS: Watch[] = [
  ...NTT_EVM.map((chain) => ({
    chain,
    role: "ntt",
    from: FROM[chain].ntt,
    at: evmLegs(chain).flatMap((l) => [l.transceiver, l.manager]),
  })),
  {
    chain: "near",
    role: "ntt",
    from: FROM.near.ntt,
    at: nearLegs(),
  },
  {
    chain: "solana",
    role: "ntt",
    from: FROM.solana.ntt,
    at: solanaLegs().map((l) => l.program),
  },
];

/** Intents: placed on Hydration, forwarded on Ethereum. */
const INTENTS: Watch[] = [
  {
    chain: "hydration",
    role: "intent-emitter",
    from: FROM.hydration.intents,
    at: [INTENT.emitter],
  },
  {
    chain: "ethereum",
    role: "intent-receiver",
    from: FROM.ethereum.intents,
    at: [INTENT.receiver],
  },
];

/**
 * A watch entry for an intents v2 contract, empty until it is deployed. An address without its
 * deploy block is refused: a cursor at block 0 would pull Hydration's shared scan back to genesis.
 *
 * @param chain Where it is deployed.
 * @param role The role its flow legs name.
 * @param address The contract, blank until deployed.
 * @param from Its deploy block.
 * @returns The entry, or none.
 */
function intentV2(chain: string, role: string, address: string, from: bigint): Watch[] {
  if (!address) return [];
  if (from === 0n) throw new Error(`${role}: ${address} has no deploy block in FROM.${chain}`);
  return [{ chain, role, from, at: [address] }];
}

/**
 * Intents v2: published on Hydration, forwarded on Ethereum, swapped and paid out on NEAR. The ICE
 * intents that forward to the dispatcher came to its role later than its logs did: a cursor of their
 * own reads its history back for them, the logs it meets again ignored as duplicates.
 */
const INTENTS_V2: Watch[] = [
  ...intentV2("hydration", "intent-dispatcher", INTENT_V2.dispatcher, FROM.hydration.intentsV2),
  ...intentV2("hydration", "intent-dispatcher", INTENT_V2.dispatcher, FROM.hydration.intentsV2).map((w) => ({
    ...w,
    id: "intent-dispatcher-ice",
  })),
  ...intentV2("ethereum", "intent-forwarder", INTENT_V2.forwarder, FROM.ethereum.intentsV2),
  ...intentV2("near", "intent-router", INTENT_V2.router, FROM.near.intentsV2),
];

/** Basejump: the Ethereum and Base sources, each paid out of its Hydration landing pool. */
const BASEJUMPS: Watch[] = [
  {
    // BridgeInitiated names no sender, and who bridged is the first thing anyone asks.
    chain: "ethereum",
    role: "basejump-source",
    from: FROM.ethereum.basejump,
    at: [BASEJUMP.ethereum.emitter],
    sender: true,
  },
  {
    chain: "base",
    role: "basejump-source",
    from: FROM.base.basejump,
    at: [BASEJUMP.base.emitter],
    sender: true,
  },
  {
    chain: "hydration",
    role: "basejump-landing",
    from: FROM.hydration.basejump,
    at: [BASEJUMP.ethereum.landing],
  },
  {
    chain: "hydration",
    role: "basejump-landing",
    id: "basejump-landing-base",
    from: FROM.hydration.basejumpBase,
    at: [BASEJUMP.base.landing],
  },
];

/**
 * ZEC through Omni: the Hydration emitter a withdrawal leaves by, `withdraw-zec` signing it on NEAR,
 * and the NEAR connector a deposit is proven on — read through `ntt-zec`, which every deposit pays.
 */
const UTXO_ZEC: Watch[] = [
  {
    chain: "hydration",
    role: "utxo-emitter",
    from: FROM.hydration.utxoZec,
    at: [UTXO.zec.emitter],
  },
  {
    chain: "near",
    role: "utxo-withdraw",
    from: FROM.near.utxoZec,
    at: [UTXO.zec.withdraw],
  },
  {
    // The proof's arguments name what no log does: the Zcash transaction itself — and so who paid
    // — and the order, refund address included.
    chain: "near",
    role: "utxo-connector",
    from: FROM.near.ntt,
    at: [UTXO.zec.connector],
    via: [NTT.zec.near],
    calls: ["verify_deposit_v2"],
  },
];

/**
 * Oracle relays: each source's emitter, read off its chain's Wormhole core under a cursor of its
 * own — so the relays backfill from their own start while the core's NTT cursor stays where it is —
 * and the receivers on each destination.
 */
const ORACLES: Watch[] = [
  ...(["ethereum", "robinhood", "hydration"] as const).map((chain) => ({
    chain,
    role: "wormhole-core",
    id: "oracle-core",
    from: FROM[chain].oracles,
    at: [WORMHOLE_CORE[chain]],
    topics: published([ORACLE[chain].emitter]),
  })),
  {
    chain: "solana",
    role: "wormhole-core",
    id: "oracle-core",
    from: FROM.solana.oracles,
    at: [WORMHOLE_CORE.solana],
    via: [ORACLE.solana.program],
    topics: published(
      [`0x${Buffer.from(base58.decode(ORACLE.solana.emitter)).toString("hex")}`],
      jsonTopic(PUBLISH),
    ),
  },
  ...(["hydration", "robinhood"] as const).map((chain) => ({
    chain,
    role: "oracle-receiver",
    from: FROM[chain].oracles,
    at: [
      ...Object.values(ORACLE).map((r) => r.receiver),
      ...Object.values(ORACLE_ROUTES).map((r) => r.receiver),
    ]
      .filter((r) => r.chain === chain)
      .map((r) => r.address),
  })),
];

/**
 * The money market's gated oracles on Hydration: every DIA write to the contracts its adapters read
 * — the flow keeps the keys it prices by — and every poke of a `GatedOracle`, a DIA key's or a HOLLAR
 * pool share's, from its seed. DIA is read from the keeper's first poke, so a round is only ever
 * judged against a gate somebody was keeping.
 */
function gatedOracles(): Watch[] {
  return [
    {
      chain: "hydration",
      role: "dia-oracle",
      from: FROM.hydration.dia,
      at: [...new Set(Object.values(DIA).map((d) => d.oracle))],
    },
    {
      chain: "hydration",
      role: "gated-oracle",
      // a cursor of its own: the 9 Dec gates' cursor is past the 14 Dec set's deploy
      id: "gated-oracle-1214",
      from: FROM.hydration.gates,
      at: [...Object.values(DIA), ...Object.values(POOL_GATES)].map((d) => d.gate),
    },
  ];
}

export const WATCH: Watch[] = [
  ...WORMHOLE,
  ...NTT_LEGS,
  ...INTENTS,
  ...INTENTS_V2,
  ...BASEJUMPS,
  ...UTXO_ZEC,
  ...ORACLES,
  ...gatedOracles(),
].filter((w) => w.at.length > 0);

/** The watch entries on chains this process has an endpoint for. */
export const enabled: Watch[] = WATCH.filter((w) => CHAINS[w.chain]);
