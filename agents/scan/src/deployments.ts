/**
 * What is deployed where, one object per protocol, keyed by chain. Addresses only — where indexing
 * starts belongs to a watch entry, in watch.ts.
 *
 * Only the corridors actually running are listed.
 */

/**
 * The Wormhole cores. NEAR's and Solana's are only ever read through our own accounts.
 */
export const WORMHOLE_CORE = {
  hydration: "0x3792a6d63c31941B2805181771795D9176fA82A1",
  ethereum: "0x98f3c9e6E3fAce36bAAd05FE09d375Ef1464288B",
  base: "0xbebdb6C8ddC678FfA9f8748f85C815C556Dd8ac6",
  hyperevm: "0x7C0faFc4384551f063e05aee704ab943b8B53aB3",
  robinhood: "0x141fBa8AD5D61bdaB45A047cF60b5Ad9784987FB",
  near: "contract.wormhole_crypto.near",
  solana: "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth",
} as const;

/** A token's NTT leg on an EVM chain. */
export interface EvmLeg {
  manager: string;
  transceiver: string;
}

/** On Solana: the manager program, which is its own transceiver, and the emitter PDA it publishes as. */
export interface SolanaLeg {
  program: string;
  emitter: string;
}

/** A token's leg on any chain — a NEAR leg is its account. */
export type NttLeg = EvmLeg | SolanaLeg | string;

/**
 * NTT corridors, one per token, keyed by chain — from hydration-ntt's ops/tokens/<token>/deployment.json.
 * The home chain locks, Hydration burns. NEAR's legs are one account each, manager and transceiver in
 * one.
 */
export const NTT = {
  weth: {
    hydration: {
      manager: "0xB5cEf790D52A57fa619eD96eDd64c5328F3DCFb7",
      transceiver: "0x8acce9CA511d5D7213F8C3f813B8916087cd00ae",
    },
    ethereum: {
      manager: "0x283B14B5Dd352e32154Df014EA96834F395E04b6",
      transceiver: "0xbA0Cd32131b8206AF4feB79A1A3aaF0AEfe18b48",
    },
    robinhood: {
      manager: "0xB1A2ABCbC1FA276212f6eD239645161DeeA9861a",
      transceiver: "0x1352881a04cb9f9f5fB8442bc925e99EC15D3642",
    },
  },
  usdc: {
    hydration: {
      manager: "0xEcEab64542A875C4472671D9Ed1E690cdD4e28fC",
      transceiver: "0x0d7488B39AA64468a709eC3b3d354DeFE539eD97",
    },
    ethereum: {
      manager: "0x447b2c7485A3d6813F8197E605b10BcCD8dd8398",
      transceiver: "0xA108BD5dBc6CE665aEbB6895351e0609c76F8EFc",
    },
  },
  usdt: {
    hydration: {
      manager: "0x5E6C488103b47F804824AE15861638af4C436795",
      transceiver: "0xd2a16B736F32Df7C0DE72838837656FE0f85Ac0F",
    },
    ethereum: {
      manager: "0x9fbd9F16cE7Fa17097E91cc36DC1B7b47aDCa9De",
      transceiver: "0x45c566f6595CF93e639E77cc1bbE57A8D27901c2",
    },
  },
  dai: {
    hydration: {
      manager: "0xcFd576F88C90844AEBF45378Fd09931281D8b14d",
      transceiver: "0xe8660CA48f6f4D98BC48DB7Dd07C1a8E555801eA",
    },
    ethereum: {
      manager: "0x804F123f75cCa0A9c0Cba341F82f4A4DA86a5259",
      transceiver: "0x99673a01C5779Ebf59399B4B228c1825c0113571",
    },
  },
  wbtc: {
    hydration: {
      manager: "0x6BFca089916c045b0Ca4A09B655aF9F926189993",
      transceiver: "0x9a8a1ab288f6749Ce5626DEE1B5d59441BdC187F",
    },
    ethereum: {
      manager: "0x081b76AC3cFb65DCe93961d66cea44A74EC8Ef28",
      transceiver: "0x3FE8fBB8505c8dB2264f6Ebc5559c7C2b2647218",
    },
  },
  susds: {
    hydration: {
      manager: "0x1973E7044d9A7C7bB2d6ea1693A296a9e4B7E448",
      transceiver: "0x68Ecadd7934D4FcFEABAfB209C95D379B96400cb",
    },
    ethereum: {
      manager: "0x5085A4863f89eC9553F70187EE73B5aAe0fd14b5",
      transceiver: "0x7C236d237BEbBE1b7902131B31b7b3270005a810",
    },
  },
  eurc: {
    hydration: {
      manager: "0x8dd1286A29dF5a2785FB638d6fB1598144Cfbc4C",
      transceiver: "0x2e84fac378D67Dc2e11026fB4919E80263a87375",
    },
    base: {
      manager: "0xD1dc3517732c98502b5c1ba2389AcA9E9016d89a",
      transceiver: "0xa84b362290b0CFdB55e877dfc633284091e0B3F7",
    },
  },
  hdx: {
    hydration: {
      manager: "0x16Ac5B8d9078ed4cf5A522F907fd9dDb6C8841f1",
      transceiver: "0xdDE268D8B89834f6EF213002651D0586Ced646b9",
    },
    robinhood: {
      manager: "0xf1a5fE4252D9a1C39b0Fb9DE1F19049ee57ED188",
      transceiver: "0x97Cd0d08c376005d09afcC47fa9ce0C384fbA406",
    },
  },
  hollar: {
    hydration: {
      manager: "0x4188f147eec68921C1ee2d72898a263722a76844",
      transceiver: "0xE1d75C3c712BC61eBE892312F3455A67EC5D4799",
    },
    robinhood: {
      manager: "0xE58D508743DD36368946D5A72A7dcD7cE960cE12",
      transceiver: "0x27afd50e83379a53458446E9d5F4a557B5f55c19",
    },
  },
  spy: {
    hydration: {
      manager: "0x4382cC762FdbB90d756FF5F2f099a76281f1A2aF",
      transceiver: "0x9fAF16E590352B61ab5542af2560D54Fc62E97aA",
    },
    robinhood: {
      manager: "0x963835C20884dE59E6988030eB49D4D0eA24a26d",
      transceiver: "0x283B14B5Dd352e32154Df014EA96834F395E04b6",
    },
  },
  hype: {
    hydration: {
      manager: "0x76FA328577Ee8A0E1872eD182c1bcd0A2dB47750",
      transceiver: "0xe74f52D5816174D070Dc7DC0ef8cC80dd6eFc160",
    },
    hyperevm: {
      manager: "0xdcDd08BFB7b3B9381149A852Ba5F69Bd5d87676f",
      transceiver: "0xe3eD8E1217AB419123D54E2F0850BC736b595D68",
    },
  },
  near: {
    hydration: {
      manager: "0x374E5239a2342Be6Bf31B410EC03984D03A8b7dE",
      transceiver: "0xc74BcE0b4bC1b06D6e31d8EfAf55e7e148f281d1",
    },
    near: "ntt-near.hydration-whm.near",
  },
  zec: {
    hydration: {
      manager: "0xe20cED5f5798cD4FeBc7aE182309b9f51345e0cC",
      transceiver: "0x0dd43A80C6F96019B8f5699Df1890DFa33BdDE85",
    },
    near: "ntt-zec.hydration-whm.near",
  },
  sol: {
    hydration: {
      manager: "0x9e200C0f28D92D296b201D96C8269d3CAFFfA9FF",
      transceiver: "0x2F04AcF249091425d51e67EeA3C3161ccE283202",
    },
    solana: {
      program: "DiGxk55uAQNVzzg2FucPgdrQ4azb5SDvWQvzpzJD3o7J",
      emitter: "5J12e7mMcbbN3VkCrUPfZp2bDHMH3t1rKvxGcwuN53wx",
    },
  },
  jitosol: {
    hydration: {
      manager: "0xcE73C15B9ED02413066DE5B904A36F8e8f9B5331",
      transceiver: "0xF38D9C3bA6999Dc331b32B416083Fd7e02D17B04",
    },
    solana: {
      program: "9HFvXujdkXubvmf93gyzkH1g3VPowDrmp85sWsfdcBTh",
      emitter: "HgxvrPomT84AxgxknddAcC1iW9ysqHxmeoiKNZmQcovs",
    },
  },
  prime: {
    hydration: {
      manager: "0xFCaF4aA069C565d25539028970703F01e47D3E0B",
      transceiver: "0x4e7b1E55D2354d4Dc6ABD876096Dc201de0541D1",
    },
    solana: {
      program: "4T5m5NtRVewiCVzP2mnfeUoMYRqncfkrS21X2dhVCNRT",
      emitter: "GiTY93vtrK4jZZchrxdV9r28JByRs7Ary2rsTPyPabJc",
    },
  },
} as const;

/** Every token's leg on a chain. */
export function nttLegs(chain: string): NttLeg[] {
  return Object.values(NTT).flatMap((t) => {
    const leg = (t as Record<string, NttLeg>)[chain];
    return leg ? [leg] : [];
  });
}

/**
 * Intents: placed on Hydration, forwarded on Ethereum. The emitter's Wormhole messages are the
 * forwarding instructions, and its sequence counts intents alone, from zero — unlike the NTT
 * manager's, which every corridor riding that token shares.
 */
export const INTENT = {
  emitter: "0x98f1ebC9dcC8Ab7bA54D83C98500e9e313F793f2",
  receiver: "0x2173F6ecE25768e7EFc5199f70f8783d88Ba63c8",
} as const;

/**
 * Intents v2: the dispatcher on Hydration publishes each order and bridges its ETH; the forwarder on
 * Ethereum deposits it to POA; the router on NEAR signs the swaps, deliveries and refunds of the
 * accounts it derives. A blank address is not watched.
 */
export const INTENT_V2 = {
  dispatcher: "0x2c967d7e00a18c1c926fd77de733a27c3fdb3f2b",
  forwarder: "0x31ab66509a8a0b5a0fdf33ff4a4297481863035c",
  router: "intents-router.hydration-whm.near",
} as const;

/**
 * Basejump, by source chain (deployments/prod/basejump-*.json): each corridor's emitter, and the
 * landing pool on Hydration that pays it out.
 */
export const BASEJUMP = {
  ethereum: {
    emitter: "0xa72e2bf29c840eb93adbb9ee1aa41580f01c9944",
    landing: "0x70e9b12c3b19cb5f0e59984a5866278ab69df976",
  },
  base: {
    emitter: "0x0a2392f67805caa9a722f0def43bb8e1729ae7ca",
    landing: "0xd20662cab2d17bf821e48568e619ba36802921ca",
  },
} as const;

/**
 * UTXO coins through Omni: the coin's emitter on Hydration a withdrawal leaves by; our `UtxoWithdraw`
 * on NEAR, which signs each withdrawal for the account derived from its destination; and Omni's
 * connector on NEAR, which a deposit is proven, minted and handed to the coin's NTT manager on.
 */
export const UTXO = {
  zec: {
    emitter: "0xb3e365a6241683d5d4ef2701de6bedc16dcc259e",
    withdraw: "withdraw-zec.hydration-whm.near",
    connector: "zcash-connector.bridge.near",
  },
} as const;

/** Where a relay's updates land: the `OracleReceiver` on the destination chain. */
export interface OracleReceiver {
  chain: string;
  address: string;
}

/**
 * Oracle relays, keyed by the source chain (deployments/prod/oracle-relay-<chain>.json): the emitter
 * publishing each update, and the receiver writing it into the destination's oracles. Solana's
 * emitter is a program publishing as its emitter PDA.
 */
export const ORACLE = {
  ethereum: {
    emitter: "0xfbf682642a6a28760e717b637f12d014bd5db4b9",
    receiver: { chain: "hydration", address: "0x6913770466fed4dbc24337cd7f1ae92af4321083" },
  },
  solana: {
    program: "2knjvgqZKtU3nV1r9RaLshS9JYWMerZ1ysSFcDyTVsdn",
    emitter: "3FVzVAw85CaMEN8aLXi1qQN3GDGL45SbFFvb4DMZjwJ2",
    receiver: { chain: "hydration", address: "0x582e2fac5af62dc024396b5e7f549c72273a69c3" },
  },
  robinhood: {
    emitter: "0x9fbd9f16ce7fa17097e91cc36dc1b7b47adca9de",
    receiver: { chain: "hydration", address: "0x3b6e3469d8e64e306f235838e0fdf7b4d60a39ce" },
  },
  hydration: {
    emitter: "0x3f5cc44141a52529323f9be42dbb98fda7c1d066",
    receiver: { chain: "robinhood", address: "0x060f1ef6bb1c7ab31d2bbc3d2ae47e590952b958" },
  },
} as const;

/**
 * Receivers sharing a relay's emitter, each under a route of its own so its feed counts only what
 * it wrote: the relay it rides, the assets it carries, and the receiver. A publish of one of those
 * assets gets a row under the relay and another under each route.
 */
export const ORACLE_ROUTES = {
  /** Discounted apyUSD */
  "ethereum-apyusd": {
    source: "ethereum",
    assets: ["0xde11c6e5fbb09ebf287fceb58deeb4a0e34ccb69e2deeb25dfe46ad04e35a5a8"],
    receiver: { chain: "hydration", address: "0x75f0bc5d807d13073e3f555f0aaf83b538d2b432" },
  },
} as const;

/**
 * DIA's oracles on Hydration, by the keys the money market reads: its updater writes each value
 * straight to the contract, `OracleUpdate(key, value, timestamp)`, no bridge. Each key's
 * `GatedOracle` (money-market `contracts/GatedOracle.sol`) copies a round only when it is newer,
 * dated at most 60 s ahead of the block, and within its band of a Hydration EMA. Addresses are the
 * 14 Dec 2026 deployment (money-market `e963ffb`); the 9 Dec gates are retired.
 */
export const DIA = {
  "USDC/USD": { oracle: "0xdee629af973ebf5bf261ace12ffd1900ac715f5e", gate: "0x88B8192464Ee72399f7023DeA852651343C8880a" },
  "USDT/USD": { oracle: "0xdee629af973ebf5bf261ace12ffd1900ac715f5e", gate: "0x75271A0dAD515269DE39E80a1c2e98a42DC48307" },
  "WBTC/USD": { oracle: "0xdee629af973ebf5bf261ace12ffd1900ac715f5e", gate: "0xB43A93Dbb59ec72538C1f2D05E57509c5c7607D9" },
  "DOT/USD": { oracle: "0xdee629af973ebf5bf261ace12ffd1900ac715f5e", gate: "0xc725586e584133b6046Ab938481f7964642e0D2D" },
  "tBTC/USD": { oracle: "0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5", gate: "0x6E6dd8EFC4fa341A84B4af3cb401a49fF1E4d80f" },
  "ETH/USD": { oracle: "0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5", gate: "0x20566d81Eb8960B9A03004F19492A0211559Df05" },
  "PAXG/USD": { oracle: "0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5", gate: "0x7C47BDEE36A771C604C8b2e30F61E34248E80b28" },
  "SOL/USD": { oracle: "0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5", gate: "0xc45512aFc41f9A67AEf08F2F3EA9c9D32eDb3C24" },
  "EUR/USD": { oracle: "0xbf727e7a9104844653e2d2661849236de0ab1787", gate: "0x6cBd8df652033bA97558841988dDFAc105Efa155" },
  "HYPE/USD": { oracle: "0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5", gate: "0xeFC73771dA7FEe9c800b9760259e5a62b8A6503d" },
  "ZEC/USD": { oracle: "0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5", gate: "0x39488b64876425b3F4e4Af8D9BdE1B68387Ca3eD" },
  "NEAR/USD": { oracle: "0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5", gate: "0x506fD45c0c7ef12Cf4962904C0E1eAB90f1a2793" },
} satisfies Record<string, { oracle: string; gate: string }>;

/**
 * The HOLLAR stablepools' shares on Hydration (money-market `deploy-gated-oracles-hydration`): each
 * `GatedOracle`'s source is the share's 10-min EMA in HOLLAR at $1, read as a block round, and its
 * check the day EMA of the share in the pool's other asset × that asset's USD price — DIA can veto
 * the price, never set it. `asset` is the share's Hydration id.
 */
export const POOL_GATES = {
  "2-Pool-HUSDC": { asset: 110, gate: "0xC4209e6516072E31E1Be95e5214c1bB57a76E580" },
  "2-Pool-HUSDT": { asset: 111, gate: "0x5362656Ae7bB85cca56b8C926AB0265a478218dD" },
  "2-Pool-HUSDS": { asset: 112, gate: "0x4ddbAFCC16230d2aC69886100d0c7347344Db5B6" },
  "2-Pool-HUSDe": { asset: 113, gate: "0xF3B363c94293a1FeB8bD3aF878C4d0E26CE5ACa4" },
  "2-Pool-HUSDC.wh": { asset: 114, gate: "0x72C9b0e4dab1921797C0D4AfF8486Bf03499F568" },
  "2-Pool-HUSDT.wh": { asset: 115, gate: "0xBeA4F0163E9E293484c21Aa33db09E1a2D79a4E7" },
  "2-Pool-HEURC": { asset: 10_044, gate: "0xd39a178494F26b6Be5495F7f18D7153F9a65FaB6" },
} satisfies Record<string, { asset: number; gate: string }>;
