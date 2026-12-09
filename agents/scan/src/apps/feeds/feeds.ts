import { keccak256, toBytes } from "viem";

import { DIA, ORACLE, ORACLE_ROUTES, POOL_GATES } from "../../deployments";

/** One relayed oracle: what it is, where it comes from, and what it writes on arrival. */
export interface Feed {
  /** What a page addresses it by. */
  id: string;
  symbol: string;
  /**
   * As the payload carries it — `keccak256(symbol)` from an EVM emitter, a mint from Solana's;
   * `keccak256(key)` for a DIA key, `keccak256(name)` for a pool share.
   */
  assetId: `0x${string}`;
  /**
   * The chain its emitter runs on — a key of `ORACLE` — or `dia`, DIA's oracles on Hydration, or
   * `ema`, Hydration's EMA oracle behind a pool share's gate.
   */
  source: keyof typeof ORACLE | "dia" | "ema";
  /** A DIA feed's key, as its `OracleUpdate` names it. */
  dia?: keyof typeof DIA;
  /** A pool share's name, a key of `POOL_GATES`. */
  pool?: keyof typeof POOL_GATES;
  /** A second receiver's route on that emitter — a key of `ORACLE_ROUTES` — when not the relay's own. */
  route?: keyof typeof ORACLE_ROUTES;
  /** A price is in USD; a rate is in the underlying it converts to. */
  kind: "price" | "rate";
  unit: string;
  /** What the emitter reads, in a few words. */
  reads: string;
  /** The oracle its receiver writes — a DIA feed's or a pool share's `GatedOracle`. */
  oracle: string;
  /** The oracle stores the value × its `coefficient()`, which the pages read live. */
  discounted?: boolean;
  /** Hydration asset id, which the registry keys icons by; null where it has none. */
  icon: number | null;
}

/**
 * Every feed the relays carry, from deployments/prod/oracle-relay-<chain>.json — the asset ids its
 * `register-*@emitter` steps bound, and the oracle its latest `set-*@receiver` step pointed at.
 */
const RELAYED: Feed[] = [
  {
    id: "wsteth",
    symbol: "wstETH",
    assetId: "0x3725f7650a1fc235623c67881a5755db6c97d7575eddd7351396f0b26fe79334",
    source: "ethereum",
    kind: "rate",
    unit: "stETH",
    reads: "stEthPerToken() on wstETH",
    oracle: "0xBE6B91cCb5b41e68426Dcb584830A360093c2775",
    icon: null,
  },
  {
    id: "apyusd",
    symbol: "apyUSD",
    assetId: "0xde11c6e5fbb09ebf287fceb58deeb4a0e34ccb69e2deeb25dfe46ad04e35a5a8",
    source: "ethereum",
    kind: "rate",
    unit: "apxUSD",
    reads: "convertToAssets(1e18) on apyUSD",
    oracle: "0x80FaaC4Da72FCcABDa5B276D9A931252D6242Caf",
    icon: 46,
  },
  {
    id: "apyusd-discount",
    symbol: "apyUSD",
    assetId: "0xde11c6e5fbb09ebf287fceb58deeb4a0e34ccb69e2deeb25dfe46ad04e35a5a8",
    source: "ethereum",
    route: "ethereum-apyusd",
    kind: "rate",
    unit: "apxUSD",
    reads: "convertToAssets(1e18) on apyUSD",
    oracle: "0x69E3409b0A1EEe647971650f594Bce5e8529a0BD",
    discounted: true,
    icon: 46,
  },
  {
    id: "sol",
    symbol: "SOL",
    assetId: "0x069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001",
    source: "solana",
    kind: "price",
    unit: "USD",
    reads: "Kamino Scope, price #1",
    oracle: "0xf832dc4268Ac29C9C0B16De1784382BEee801Fb8",
    icon: 1_000_752,
  },
  {
    id: "jitosol",
    symbol: "JitoSOL",
    assetId: "0xfcd141e9832caf10ad917495ca0f271b5b293cd47027ea737007ed40eb39a0bd",
    source: "solana",
    kind: "rate",
    unit: "SOL",
    reads: "Jito stake pool, lamports per pool token",
    oracle: "0x64b7BbAC63E5aDcA0ec35C4AEBf9937Fc1d79C1D",
    icon: 40,
  },
  {
    id: "prime",
    symbol: "PRIME",
    assetId: "0x26759f460ee5f743ed66d27c8f2a5623bf39d53ed575955320661e6e13e0e3da",
    source: "solana",
    kind: "price",
    unit: "USD",
    reads: "Kamino Scope, price #383",
    oracle: "0x09221057Cf7E75953D199FB319E606972A6A82Cd",
    icon: 43,
  },
  {
    id: "spy",
    symbol: "SPY",
    assetId: "0xcea23e8f56b5ac447ac08d57e0808e35f468a65f29bb659b3d48934481e7c67a",
    source: "robinhood",
    kind: "price",
    unit: "USD",
    reads: "Chainlink SPY/USD",
    oracle: "0x802893C9CDD5AaC833E52783DF39e572fe8f8538",
    icon: 1_001_356,
  },
  {
    id: "hdx",
    symbol: "HDX",
    assetId: "0x8f515bbfa43ff773ef7c6c53cb11b1c7ead38052b30f6a928cc96c552714ca38",
    source: "hydration",
    kind: "price",
    unit: "USD",
    reads: "EMA oracle, USDT/HDX over 10 minutes",
    oracle: "0xD1a2198CBbC7cbfB602DF581D8614eD31682901D",
    icon: 0,
  },
];

/**
 * A DIA key's feed: published by DIA's updater on Hydration, written by its `GatedOracle` when a poke
 * finds the round newer and within the band.
 *
 * @param symbol As the pages show it.
 * @param key The DIA key.
 * @param icon Hydration asset id.
 */
const dia = (symbol: string, key: keyof typeof DIA, icon: number): Feed => ({
  id: `dia-${symbol.toLowerCase()}`,
  symbol,
  assetId: keccak256(toBytes(key)),
  source: "dia",
  dia: key,
  kind: "price",
  unit: "USD",
  reads: `DIA ${key}, gated by a Hydration EMA`,
  oracle: DIA[key].gate,
  icon,
});

/** The DIA keys the money market prices by. */
export const DIA_FEEDS: Feed[] = [
  dia("USDC", "USDC/USD", 22),
  dia("USDT", "USDT/USD", 10),
  dia("WBTC", "WBTC/USD", 19),
  dia("DOT", "DOT/USD", 5),
  dia("tBTC", "tBTC/USD", 1_000_765),
  dia("ETH", "ETH/USD", 34),
  dia("PAXG", "PAXG/USD", 39),
  dia("SOL", "SOL/USD", 1_000_752),
  dia("EUR", "EUR/USD", 44),
  dia("HYPE", "HYPE/USD", 1_001_355),
  dia("ZEC", "ZEC/USD", 1_001_357),
  dia("NEAR", "NEAR/USD", 1_001_358),
];

/**
 * A HOLLAR pool share's feed: its gate copies the share's 10-min EMA in HOLLAR, as the keeper pokes
 * it — on a move or a heartbeat — when DIA's view of the share agrees within the band.
 *
 * @param name A key of `POOL_GATES`, as the pages show it.
 */
const pool = (name: keyof typeof POOL_GATES): Feed => ({
  id: name.toLowerCase(),
  symbol: name,
  assetId: keccak256(toBytes(name)),
  source: "ema",
  pool: name,
  kind: "price",
  unit: "USD",
  reads: "EMA oracle, the share in HOLLAR over 10 minutes, HOLLAR at $1; DIA vetoes",
  oracle: POOL_GATES[name].gate,
  icon: POOL_GATES[name].asset,
});

/** The HOLLAR pool shares the money market prices by. */
export const POOL_FEEDS: Feed[] = (Object.keys(POOL_GATES) as (keyof typeof POOL_GATES)[]).map(pool);

/** Every feed the pages show: the relays', DIA's keys and the pool shares, each through its gate. */
export const FEEDS: Feed[] = [...RELAYED, ...DIA_FEEDS, ...POOL_FEEDS];

/**
 * A feed by its page id.
 *
 * @param id `Feed.id`.
 */
export const feed = (id: string) => FEEDS.find((f) => f.id === id) ?? null;
