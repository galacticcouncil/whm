import { base58 } from "@scure/base";
import { pad } from "viem";

import { LogMessagePublishedEvt } from "../../abi";
import { wormholeId } from "../../chains";
import { PUBLISH, type Publish } from "../../chains/events";
import { DIA, ORACLE, ORACLE_ROUTES } from "../../deployments";
import { vaaId } from "../../ingest/vaa";
import type { Flow, LogEvent } from "../../types";

import { OracleUpdateEvt, PokedEvt, PriceReceivedEvt, PriceUpdatedEvt } from "./abi";
import { DIA_FEEDS, POOL_FEEDS } from "./feeds";

/** Each relay's emitter as the VAA names it — 32 bytes — by source chain. */
const EMITTERS = new Map<string, string>(
  Object.entries(ORACLE).map(([chain, r]) => [
    chain,
    chain === "solana"
      ? `0x${Buffer.from(base58.decode(r.emitter)).toString("hex")}`
      : pad(r.emitter as `0x${string}`, { size: 32 }),
  ]),
);

/** The EVM chains a relay publishes from. */
const EVM_SOURCES = Object.keys(ORACLE).filter((c) => c !== "solana");

/** Each receiver's source chain, by its address. */
const SOURCE_OF = new Map<string, string>([
  ...Object.entries(ORACLE).map(([chain, r]) => [r.receiver.address.toLowerCase(), chain] as const),
  ...Object.entries(ORACLE_ROUTES).map(
    ([route, r]) => [r.receiver.address.toLowerCase(), route] as const,
  ),
]);

/**
 * The route a source's asset also rides, or null.
 *
 * @param source Source chain.
 * @param assetId As the payload carries it, lowercase.
 */
const routeOf = (source: string, assetId: string) =>
  Object.entries(ORACLE_ROUTES).find(
    ([, r]) => r.source === source && (r.assets as readonly string[]).includes(assetId),
  )?.[0] ?? null;

/** An update as the payload carries it: `abi.encode(uint8 action, bytes32 assetId, uint256 value, uint64 timestamp)`. */
interface Update {
  action: number;
  assetId: `0x${string}`;
  value: bigint;
}

/**
 * Read an oracle payload, or null for anything else.
 *
 * @param payload Hex.
 */
function update(payload: string): Update | null {
  const b = Buffer.from(payload.replace(/^0x/, ""), "hex");
  if (b.length !== 128) return null;
  const action = b[31];
  if (action !== 1 && action !== 2) return null;
  return {
    action,
    assetId: `0x${b.subarray(32, 64).toString("hex")}`,
    value: BigInt(`0x${b.subarray(64, 96).toString("hex")}`),
  };
}

/**
 * An update's identity: its source, its asset, and the VAA's timestamp — the one thing the
 * receiver's `PriceReceived` shares with the publish.
 *
 * @param source Source chain.
 * @param assetId As the payload carries it.
 * @param vaaTime Unix seconds.
 */
const key = (source: string, assetId: string, vaaTime: number | bigint) =>
  `${source}:${assetId.toLowerCase()}:${vaaTime}`;

/**
 * A publish's row, whichever chain published it — or null when it is not one of our relays'.
 *
 * @param emitter The emitter, 32 bytes.
 * @param sequence The emitter's sequence.
 * @param payload The payload.
 * @param ev The publishing event.
 * @param vaaTime The VAA's timestamp: what the chain states, else the block's.
 */
function published(
  emitter: string,
  sequence: bigint,
  payload: string,
  ev: LogEvent,
  vaaTime = Math.floor(ev.ref.blockTimestamp / 1000),
) {
  if (EMITTERS.get(ev.chain) !== pad(emitter as `0x${string}`, { size: 32 }).toLowerCase()) {
    return null;
  }
  const u = update(payload);
  if (!u) return null;
  return {
    key: key(ev.chain, u.assetId, vaaTime),
    patch: {
      source_chain: ev.chain,
      asset_id: u.assetId.toLowerCase(),
      vaa_time: vaaTime,
      action: u.action,
      value: u.value.toString(),
      emitter: emitter.toLowerCase(),
      sequence: sequence.toString(),
      vaa_id: vaaId(wormholeId(ev.chain), emitter, sequence),
      published: ev.ref,
    },
  };
}

/**
 * The same publish's row under the route its asset also rides — or null when it rides none.
 *
 * @param emitter The emitter, 32 bytes.
 * @param sequence The emitter's sequence.
 * @param payload The payload.
 * @param ev The publishing event.
 */
function routed(emitter: string, sequence: bigint, payload: string, ev: LogEvent) {
  const p = published(emitter, sequence, payload, ev);
  const route = p && routeOf(ev.chain, p.patch.asset_id);
  if (!route) return null;
  return {
    key: key(route, p.patch.asset_id, p.patch.vaa_time),
    patch: { ...p.patch, source_chain: route },
  };
}

interface Logged {
  sender: `0x${string}`;
  sequence: bigint;
  payload: `0x${string}`;
}

interface Received {
  assetId: `0x${string}`;
  price: bigint;
  timestamp: bigint;
}

/** DIA and the gates write 8 decimals; a row holds 18. */
const DIA_SCALE = 10n ** 10n;

/** The DIA contract each key is read from — its updater may write the same key elsewhere too. */
const DIA_ORACLE = new Map<string, string>(
  Object.entries(DIA).map(([k, d]) => [k, d.oracle.toLowerCase()]),
);

/** A DIA feed's asset id, by its key. */
const DIA_ASSET = new Map(DIA_FEEDS.map((f) => [f.dia as string, f.assetId.toLowerCase()]));

/** Each gate's feed — its rows' source and asset id — by the gate's address. */
const GATE_OF = new Map(
  [...DIA_FEEDS, ...POOL_FEEDS].map((f) => [
    f.oracle.toLowerCase(),
    { source: f.source, assetId: f.assetId.toLowerCase() },
  ]),
);

interface DiaUpdate {
  key: string;
  value: bigint;
  timestamp: bigint;
}

interface Poked {
  roundId: bigint;
  price: bigint;
  sourceUpdatedAt: bigint;
}

interface Stored {
  roundId: bigint;
  answer: bigint;
  timestamp: bigint;
}

/**
 * A gate's seed: the price it was deployed with, a delivery of its own at the deploy's block time —
 * or null for a poke's round, which `Poked` delivers, and for a contract that is not one of the gates.
 *
 * @param a The decoded `PriceUpdated`.
 * @param ev The event.
 */
function seeded(a: Stored, ev: LogEvent) {
  const g = GATE_OF.get(ev.address.toLowerCase());
  if (!g || a.roundId !== 1n) return null;
  return {
    key: key(g.source, g.assetId, a.timestamp),
    patch: {
      source_chain: g.source,
      asset_id: g.assetId,
      vaa_time: a.timestamp.toString(),
      action: 1,
      value: (a.answer * DIA_SCALE).toString(),
      dest_chain: ev.chain,
      receiver: ev.address.toLowerCase(),
      delivered: ev.ref,
    },
  };
}

/**
 * A DIA write's row — or null for a key the money market does not read, or one written to a
 * contract its adapter does not read.
 *
 * @param a The decoded `OracleUpdate`.
 * @param ev The event.
 */
function diaPublished(a: DiaUpdate, ev: LogEvent) {
  if (DIA_ORACLE.get(a.key) !== ev.address.toLowerCase()) return null;
  const assetId = DIA_ASSET.get(a.key)!;
  return {
    key: key("dia", assetId, a.timestamp),
    patch: {
      source_chain: "dia",
      asset_id: assetId,
      vaa_time: a.timestamp.toString(),
      action: 1,
      value: (a.value * DIA_SCALE).toString(),
      emitter: ev.address.toLowerCase(),
      published: ev.ref,
    },
  };
}

/** The decoded publish's emitter, `0x`-prefixed. */
const emitterOf = (a: Publish) => `0x${a.emitter}`;

/**
 * Oracle updates: published by a relay's emitter, delivered by its receiver.
 *
 * Nothing the receiver emits names the VAA, but it does name the VAA's timestamp — which on every
 * source is the publishing block's, or on Solana what the shim stamped — so an update is keyed by
 * source, asset and that timestamp, and either end can land first. A receiver reverts an update that
 * is out of order or older than its window, so a publish that never delivers is simply one it
 * refused; the pages call it expired.
 *
 * DIA's feeds ride the same rows under `dia`: its updater's `OracleUpdate` is the publish, its
 * `GatedOracle`'s `Poked` the delivery, keyed by the DIA timestamp both carry. A round never poked
 * was refused by the gate — or superseded before the keeper came round. A pool share's gate reads
 * an EMA, whose round is the block: nothing publishes it, so its pokes are delivered rows under `ema`,
 * keyed by the poke's block time. Either gate's first price is the seed it was deployed with.
 */
export const updates: Flow = {
  name: "oracle",
  table: "oracle_updates",
  key: { column: "id", type: "TEXT" },
  states: { published: 0, delivered: 1 },
  columns: {
    source_chain: "TEXT",
    asset_id: "TEXT",
    /** The VAA's timestamp, unix seconds. */
    vaa_time: "BIGINT",
    /** 1 a price, 2 a rate. */
    action: "SMALLINT",
    /** 18 decimals, in the feed's own unit. */
    value: "NUMERIC",
    emitter: "TEXT",
    sequence: "BIGINT",
    vaa_id: "TEXT",
    dest_chain: "TEXT",
    receiver: "TEXT",
    published: "JSONB",
    delivered: "JSONB",
  },
  indexes: [
    `CREATE INDEX IF NOT EXISTS idx_oracle_updates_asset ON oracle_updates (asset_id, vaa_time DESC);`,
  ],
  legs: [
    {
      role: "wormhole-core",
      chains: EVM_SOURCES,
      abi: LogMessagePublishedEvt,
      state: "published",
      key: (a: Logged, ev: LogEvent) => published(a.sender, a.sequence, a.payload, ev)?.key ?? null,
      patch: (a: Logged, ev: LogEvent) => published(a.sender, a.sequence, a.payload, ev)!.patch,
    },
    {
      // The same publish again, under the route of a second receiver on that emitter.
      role: "wormhole-core",
      chains: EVM_SOURCES,
      abi: LogMessagePublishedEvt,
      state: "published",
      key: (a: Logged, ev: LogEvent) => routed(a.sender, a.sequence, a.payload, ev)?.key ?? null,
      patch: (a: Logged, ev: LogEvent) => routed(a.sender, a.sequence, a.payload, ev)!.patch,
    },
    {
      // Solana, as its watcher decodes the post.
      role: "wormhole-core",
      chains: ["solana"],
      json: PUBLISH,
      state: "published",
      key: (a: Publish, ev: LogEvent) =>
        published(emitterOf(a), BigInt(a.seq), a.data, ev, a.timestamp)?.key ?? null,
      patch: (a: Publish, ev: LogEvent) =>
        published(emitterOf(a), BigInt(a.seq), a.data, ev, a.timestamp)!.patch,
    },
    {
      role: "dia-oracle",
      abi: OracleUpdateEvt,
      state: "published",
      key: (a: DiaUpdate, ev: LogEvent) => diaPublished(a, ev)?.key ?? null,
      patch: (a: DiaUpdate, ev: LogEvent) => diaPublished(a, ev)!.patch,
    },
    {
      role: "gated-oracle",
      abi: PokedEvt,
      state: "delivered",
      key: (a: Poked, ev: LogEvent) => {
        const g = GATE_OF.get(ev.address.toLowerCase());
        return g ? key(g.source, g.assetId, a.sourceUpdatedAt) : null;
      },
      patch: (a: Poked, ev: LogEvent) => ({
        source_chain: GATE_OF.get(ev.address.toLowerCase())!.source,
        asset_id: GATE_OF.get(ev.address.toLowerCase())!.assetId,
        vaa_time: a.sourceUpdatedAt.toString(),
        value: (a.price * DIA_SCALE).toString(),
        dest_chain: ev.chain,
        receiver: ev.address.toLowerCase(),
        delivered: ev.ref,
      }),
    },
    {
      role: "gated-oracle",
      abi: PriceUpdatedEvt,
      state: "delivered",
      key: (a: Stored, ev: LogEvent) => seeded(a, ev)?.key ?? null,
      patch: (a: Stored, ev: LogEvent) => seeded(a, ev)!.patch,
    },
    {
      role: "oracle-receiver",
      abi: PriceReceivedEvt,
      state: "delivered",
      key: (a: Received, ev: LogEvent) => {
        const source = SOURCE_OF.get(ev.address.toLowerCase());
        return source ? key(source, a.assetId, a.timestamp) : null;
      },
      patch: (a: Received, ev: LogEvent) => ({
        source_chain: SOURCE_OF.get(ev.address.toLowerCase()),
        asset_id: a.assetId.toLowerCase(),
        vaa_time: a.timestamp.toString(),
        value: a.price.toString(),
        dest_chain: ev.chain,
        receiver: ev.address.toLowerCase(),
        delivered: ev.ref,
      }),
    },
  ],
};
