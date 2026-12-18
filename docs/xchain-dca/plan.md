# PLAN — Crosschain DCA on PRIME

Status: **contracts built and tested on forks; not deployed.** Design: [spec.md](spec.md). Contracts:
[contracts.md](contracts.md). Formats: [schema.md](schema.md). Live reads: 2026-11-23.

**Goal.** An Ethereum user pays USDC; PRIME is minted from it and sent over our PRIME bridge. On Hydration
it funds a DCA into ZEC, which sells it slice by slice through the PRIME/HOLLAR pool.

**Scope:** the entry leg, up to the DCA starting, and exits. The DCA side (ICE DCA, lazy-executor forward,
intents v2) is reused unchanged. Its items here are dependencies: D6, D7, W4, W5, and the per-tranche rows in §6.

---

## 1. Decisions

| # | Decision | Chosen | Alternatives and why not |
| --- | --- | --- | --- |
| D1 | What arrives and funds the DCA | **PRIME** (a yield-bearing asset) | USDC over the live NTT: no build, +17 bps, no PRIME. An instant HOLLAR mint repaid by a PRIME backfill: HOLLAR unbacked in flight, new vault and facilitator code. Basejump: 10k pool |
| D2 | How PRIME reaches Hydration | **a new Ethereum leg on the PRIME NTT; our entry contract mints PRIME from the user's USDC through Hastra's vaults and bridges it in one call** | The user brings PRIME and bridges it: two steps and their own swap, and the choices handed to our relayer off-chain. USDC over Circle's bridge to Solana, PRIME bought there: a Solana entry program and its audit. A separate Ethereum-PRIME asset: splits liquidity |
| D3 | Where PRIME is sold | **pool 143 only** | A new pool: needs seeding and a peg. PRIME as pallet-hsm collateral on pool 143: refills the pool at $1, but needs a referendum and puts PRIME in HOLLAR's backing; not planned |
| D4 | No Hydration signature | **counterfactual DCA account**, its address fixed by `(user, params)` | A user-signed Hydration permit: 2 signatures and a network switch. A shared owner: 100 concurrent DCAs, funds commingled. A runtime "submit on behalf of": a hydration-node change |
| D5 | Ethereum UX | **one signed message, a USDC approval and one transaction to the entry contract** | No contract: an approval and a bridge transaction, plus the user's own swap. A wallet batch (EIP-5792) can still make approve + enter one step where supported |
| D6 | Tranche size (DCA side, reused) | **cap ~1–2k PRIME** until WETH depth improves | — |
| D7 | Outbound rail (DCA side, reused) | **intents v2 on WETH (built), unchanged** | A USDC rail: ~0.65 % cheaper per tranche, but needs dispatcher, forwarder and router variants (later) |
| D8 | Exits and custody | **No rebalancing. Exits to Ethereum and Solana open from the start**: the Ethereum hub gets its Hydration peer at deploy | Ethereum exits closed until its custody is large, with a Solana exit program for exits bound to Ethereum: a program, its audit and a crank. A keeper bot: ~2–3 bps of the amount moved, plus inventory |
| D9 | Binding the payout | **the user's EIP-712 `Start(depositAddress)` signature** (chain id 1, the account as verifying contract), checked by the entry contract before any USDC moves and by the account at start | A Wormhole message from the entry contract, verified on Hydration: more code on both sides for the same binding |
| D10 | Fee currency | **PRIME**, pinned by the account at start; the reserve comes out of the amount | HOLLAR or WETH: needs a sale at start |
| D11 | The sale | **none at start: the DCA sells PRIME for WETH, one slice per trade**, bounded by ICE's oracle slippage | All the PRIME for HOLLAR at start: holds HOLLAR over the schedule, but sells everything at once and gives up PRIME's yield |
| D12 | Gas on Hydration | **the user's own**; the app has the entry send 0.0005 ETH, as WETH, to their Hydration address; optional in the contract, so a WETH bridge at its limit does not block entries | A gasless cancel through a permit: a controller key and more code |
| D13 | What a close does | **returns the PRIME and WETH left, unsold, to the user's address on Hydration** | Selling it: the same one-off sale, moved to the deadline. Bridging it to Ethereum: a peer, limits and a delivery the relayer does not do |
| D14 | Price limit | **per-trade slippage against the live price, 3 % by default**; the app sets the fixed floor at ~20 % of the price at entry | A fixed minimum price picked by the user: nobody knows the price a month ahead, and the DCA stops once the market moves past it |

---

## 2. Built

| Piece | State |
| --- | --- |
| PRIME on Ethereum; Hastra's vaults (USDC → wYLDS → PRIME) | live, third party; mint at the vaults' price, open to contracts |
| PRIME NTT, Solana hub ↔ Hydration (asset 43) | live; Solana outbound 449k PRIME/day |
| WETH NTT, Ethereum hub ↔ Hydration | live; carries the gas the entry sends |
| NTT relayer | live, PRIME (from Solana), WETH and USDC routes |
| Pool 143 PRIME/HOLLAR and the PRIME checked oracle | live |
| ICE DCA + lazy-executor forward; dispatch precompile `0x0401` | live runtime |
| Intents v2 (dispatcher, forwarder, router, bot, relayer; SCALE and terms encoders) | alpha live; merged to the main branch; ownership handoff pending |
| W1, W8 | built, tested on forks; not deployed |

## 3. To build

| # | Work |
| --- | --- |
| W1 | **DCA account factory + account** (schema §5). **Built.** EIP-1167 clones; `deploy`, `deployAndStart`; `start()`, `cancel()`, `withdraw()`, plus the permissionless recovery functions `resend()` and `close()` (after the deadline) |
| W2 | **Ethereum PRIME NTT hub.** Manager (locking) + Wormhole transceiver on Ethereum; peers both ways, the Hydration side by a technical committee motion; deployment record. Deployed separately |
| W3 | **Relayer + app/SDK.** Relayer: a route Ethereum → Hydration for PRIME, and a job that reads `Entered`, waits for the PRIME at the account and calls `deployAndStart`. SDK: params, account address, terms, `0xN`, the start signature. App: the USDC approval and `enter`, with a fee reserve well above the measured fee, a gas amount of 0.0005 ETH, `slippagePpm` 30,000, `minWethPerPrime` at ~20 % of the price at entry, `minOutPerIn` 0, no second `enter` for the same account, and `intentId` 0 once a DCA has completed |
| W4 | **Dependency, DCA side (reused): intents v2 readiness.** Ownership handoff, its own gates; an alpha run with PRIME as the DCA input |
| W5 | **Dependency, DCA side (reused): WETH depth on Hydration.** A target tranche size at a set cost |
| W6 | **Monitoring.** Entries, inbound transfers, PRIME waiting at addresses with no account yet, accounts not yet started, trade prices against the oracle, pool 143 balance, DCA forward failures, oracle age, custody per chain |
| W8 | **Entry contract (Ethereum).** **Built.** Checks the start signature, mints exact PRIME through Hastra's vaults within the user's USDC cap, bridges it to the account, optionally sends gas as WETH to the user's Hydration address, and records the choices in one event. No owner, not upgradeable |
| W9 | **Deployment script.** One migration: the Hydration factory, then the entry contract with the factory's and implementation's addresses |

## 4. Gates

| Gate | Evidence |
| --- | --- |
| G1 fresh account, end to end | **Passed** on a fork of live Hydration: PRIME arrives at a fresh account address → `deployAndStart` → DCA, 2 trades → each forward reaches `OrderPublished` for the signed `0xN`. Nothing is sold at start; fee paid in PRIME, ~0.0015 per trade. After the deadline, `close()` halfway through and after the last trade returns everything left to the user. The node's V4 solver, run on live state, resolves the same DCA |
| G2 address commitment | The entry contract's address equals the factory's for the same `(user, params)`; other params give another address. Tested; checked once more on the deployed pair |
| G3 WETH depth | W5's target met |
| G4 intents v2 | Ownership handoff, its own gates |
| G5 Ethereum hub | Small entry delivered; custody-per-chain monitoring live |
| G6 monitoring | W6 live before the canary |
| G8 entry | **Passed** on a mainnet fork: exact PRIME minted through Hastra's vaults from a contract caller; the gas sent through the live WETH hub |

## 5. Stages

1. **In parallel:** W2, W4 and W9.
2. **Then:** W3, followed by G2 and G5.
3. **Canary:** ZEC only, tranches ≤ 1–2k PRIME, small deposits, modest inbound limits.
4. **Scale:** as WETH depth, the NTT limits and pool 143's depth allow.

## 6. Cost (live reads 2026-11-23)

Inputs: Ethereum gas 0.13 gwei, Hydration gas 0.0056 gwei, ETH ≈ 1,726 HOLLAR, ZEC ≈ 779 HOLLAR,
HDX ≈ 0.0058 HOLLAR.

| Item | Cost |
| --- | --- |
| **User, once:** Ethereum | approval + entry transaction, ~0.36M gas measured with a stand-in PRIME bridge, plus the WETH bridge with gas |
| Bridging | 0 (NTT delivery and Wormhole fee are 0) |
| PRIME price | Hastra's vault price, no swap |
| Hydration: deploy the account + `start()` | ≈ $0.02, paid by the relayer |
| **Per tranche (1k PRIME):** PRIME → WETH | ~0.46 % against PRIME's and ETH's price feeds: ~0.8 % from HOLLAR on, less ~0.3 % pool 143 pays over PRIME's feed (10k: ~2.2 %); solver run on live state, 2026-12-18 |
| ICE forward fee | ~0.0015 PRIME (fork) |
| Ethereum relay | ≈ $0.20 |
| 1Click | 20 bps app fee (ours) + ~0.0001 % |
| ZEC delivery | 0.00072 ZEC ≈ $0.56 per delivery, batchable |
| **One-time** | Ethereum deploys ≈ $2 + a technical committee motion; the contracts' review |

**Example:** a $10k DCA in 10 tranches costs ≈ 0.7 %. Of that, ~0.46 % is the PRIME → WETH leg and
0.20 % is our 1Click fee.

## 7. Exits and failures

| Event | Result |
| --- | --- |
| The entry transaction reverts | nothing moves; the user keeps their USDC |
| PRIME arrives but no account is created | it waits at the account's address; anyone creates and starts it from the choices in `Entered` |
| User stops the DCA | `cancel()`, then `withdraw()`, from the user's address on Hydration |
| A forward fails | that tranche's WETH stays in the account; withdraw or re-send |
| The DCA is unfinished at the deadline | anyone calls `close()`: the PRIME and WETH left go to the user's address on Hydration |
| NEAR can't fill before the deadline | ETH refunded to the user's Ethereum address |
| An exit beyond a chain's custody | waits until transfers in from that chain refill it |

## 8. Risks and trust

- **Two custodies behind asset 43.**
  - An exit beyond a chain's custody sticks until that custody is refilled.
  - A rate gap between the two chains' PRIME drains the dearer custody.
  - Both are accepted with exits open from the start. Conditions: a modest inbound limit, custody monitoring.
  - A Hastra freeze hits every holder.
- **Hastra's vaults** price every entry; a pause, a freeze or a stale NAV makes entries revert.
- **PRIME exposure** sits with the user until each slice sells, then with pool 143's liquidity providers until
  arbitrage takes the PRIME out. PRIME's own
  risks are credit on Figure's HELOCs, Hastra's operator, and Hastra's freeze authority.
- **WETH depth** caps tranche size.
- **Pool 143 carries every trade:** while it cannot sell PRIME, slices wait.
- **The fee reserve** must still hold PRIME's existential deposit (0.0099) at the last trade, or that trade's forward
  fails and its WETH waits for `resend()`.
- **Trusted:**
  - the Wormhole guardians;
  - the PRIME NTT owners;
  - Hastra's vaults;
  - Hydration governance (pool 143);
  - the PRIME oracle;
  - everything intents v2 trusts;
  - the relayer, for liveness only.

## 9. Later

- A USDC rail for intents v2 (D7).
- More stablecoins at entry: a new entry contract, which holds no state.
- Destinations beyond ZEC.
- A Hydration PRIME manager that tracks custody per chain, if exits stick.
