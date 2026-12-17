# PLAN — Crosschain DCA on HOLLAR

Status: **contracts built and tested on forks; not deployed.** Design: [spec.md](spec.md). Contracts:
[contracts.md](contracts.md). Formats: [schema.md](schema.md). Live reads: 2026-11-23.

**Goal.** An Ethereum user pays USDC; PRIME is minted from it and sent over our PRIME bridge. On Hydration it is
sold for HOLLAR, which buys HOLLAR and supports its peg. That HOLLAR funds a DCA into ZEC, and the PRIME goes into
the PRIME/HOLLAR pool.

**Scope:** the entry leg, up to the DCA starting, and exits. The DCA side (ICE DCA, lazy-executor forward,
intents v2) is reused unchanged. Its items here are dependencies: D6, D7, W4, W5, and the per-tranche rows in §6.

---

## 1. Decisions

| # | Decision | Chosen | Alternatives and why not |
| --- | --- | --- | --- |
| D1 | What arrives and buys HOLLAR | **PRIME** (pool 143 pays +27 bps today; lands a yield-bearing asset) | USDC over the live NTT: no build, +17 bps, no PRIME. An instant HOLLAR mint repaid by a PRIME backfill: HOLLAR unbacked in flight, new vault and facilitator code. Basejump: 10k pool |
| D2 | How PRIME reaches Hydration | **a new Ethereum leg on the PRIME NTT; our entry contract mints PRIME from the user's USDC through Hastra's vaults and bridges it in one call** | The user brings PRIME and bridges it: two steps and their own swap, and the choices handed to our relayer off-chain. USDC over Circle's bridge to Solana, PRIME bought there: a Solana entry program and its audit. A separate Ethereum-PRIME asset: splits liquidity |
| D3 | Where PRIME is sold | **pool 143 only** | A new pool: needs seeding and a peg. PRIME as pallet-hsm collateral on pool 143: refills the pool at $1, but needs a referendum and puts PRIME in HOLLAR's backing; not planned |
| D4 | No Hydration signature | **counterfactual DCA account**, its address fixed by `(user, params)` | A user-signed Hydration permit: 2 signatures and a network switch. A shared owner: 100 concurrent DCAs, funds commingled. A runtime "submit on behalf of": a hydration-node change |
| D5 | Ethereum UX | **one signed message, a USDC approval and one transaction to the entry contract** | No contract: an approval and a bridge transaction, plus the user's own swap. A wallet batch (EIP-5792) can still make approve + enter one step where supported |
| D6 | Tranche size (DCA side, reused) | **cap ~1–2k HOLLAR** until WETH depth improves | — |
| D7 | Outbound rail (DCA side, reused) | **intents v2 on WETH (built), unchanged** | A USDC rail: ~0.65 % cheaper per tranche, but needs dispatcher, forwarder and router variants (later) |
| D8 | Exits and custody | **No rebalancing. Exits to Ethereum and Solana open from the start**: the Ethereum hub gets its Hydration peer at deploy | Ethereum exits closed until its custody is large, with a Solana exit program for exits bound to Ethereum: a program, its audit and a crank. A keeper bot: ~2–3 bps of the amount moved, plus inventory |
| D9 | Binding the payout | **the user's EIP-712 `Start(depositAddress)` signature** (chain id 1, the account as verifying contract), checked by the entry contract before any USDC moves and by the account at start | A Wormhole message from the entry contract, verified on Hydration: more code on both sides for the same binding |
| D10 | Fee currency | **HOLLAR**, pinned by the account at start; the reserve comes out of the sale | WETH: a second sale at start over a 4-hop route |
| D11 | The sale | **all the PRIME at start, in pool 143**; the user's floor is the only price check | A DCA from PRIME: keeps PRIME's yield, but the pool gets no PRIME and no HOLLAR is held |
| D12 | Gas on Hydration | **the user's own**; the entry can send an optional amount of ETH, as WETH, to their Hydration address | A gasless cancel through a permit: a controller key and more code |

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
| W3 | **Relayer + app/SDK.** Relayer: a route Ethereum → Hydration for PRIME, and a job that reads `Entered`, waits for the PRIME at the account and calls `deployAndStart`. SDK: params, account address, terms, `0xN`, the start signature. App: the USDC approval and `enter`, with a fee reserve well above the measured fee, a default gas amount, no second `enter` for the same account, and `intentId` 0 once a DCA has completed |
| W4 | **Dependency, DCA side (reused): intents v2 readiness.** Ownership handoff, its own gates; an alpha run with HOLLAR as the DCA input |
| W5 | **Dependency, DCA side (reused): WETH depth on Hydration.** A target tranche size at a set cost |
| W6 | **Monitoring.** Entries, inbound transfers, PRIME waiting at addresses with no account yet, accounts not yet started, sale prices against peg, pool 143 balance, DCA forward failures, sales skipped at close, oracle age, custody per chain |
| W8 | **Entry contract (Ethereum).** **Built.** Checks the start signature, mints exact PRIME through Hastra's vaults within the user's USDC cap, bridges it to the account, optionally sends gas as WETH to the user's Hydration address, and records the choices in one event. No owner, not upgradeable |
| W9 | **Deployment script.** One migration: the Hydration factory, then the entry contract with the factory's and implementation's addresses |

## 4. Gates

| Gate | Evidence |
| --- | --- |
| G1 fresh account, end to end | **Passed** on a fork of live Hydration: PRIME arrives at a fresh account address → `deployAndStart` → DCA, 2 trades → each forward reaches `OrderPublished` for the signed `0xN`. Fee paid in HOLLAR, ~0.002 per trade. After the deadline, `close()` without gas for a leftover sale skips it and still bridges the WETH; with gas it sells the leftover HOLLAR over the stored route and bridges it |
| G2 address commitment | The entry contract's address equals the factory's for the same `(user, params)`; other params give another address. Tested; checked once more on the deployed pair |
| G3 WETH depth | W5's target met |
| G4 intents v2 | Ownership handoff, its own gates |
| G5 Ethereum hub | Small entry delivered; custody-per-chain monitoring live |
| G6 monitoring | W6 live before the canary |
| G8 entry | **Passed** on a mainnet fork: exact PRIME minted through Hastra's vaults from a contract caller; the gas sent through the live WETH hub |

## 5. Stages

1. **In parallel:** W2, W4 and W9.
2. **Then:** W3, followed by G2 and G5.
3. **Canary:** ZEC only, tranches ≤ 1–2k HOLLAR, small deposits, modest inbound limits.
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
| PRIME → HOLLAR sale, pool 143 | currently in the user's favour: +27 bps at $1k–$10k, +31 at $100k (indicative dry-run) |
| **Per tranche (1k HOLLAR):** HOLLAR → WETH | ~0.73 % one way (10k: +2.7 %) |
| ICE forward fee | ~0.002 HOLLAR (fork) |
| Ethereum relay | ≈ $0.20 |
| 1Click | 20 bps app fee (ours) + ~0.0001 % |
| ZEC delivery | 0.00072 ZEC ≈ $0.56 per delivery, batchable |
| **One-time** | Ethereum deploys ≈ $2 + a technical committee motion; the contracts' review |

**Example:** a $10k DCA in 10 tranches costs ≈ 1.0 %. Of that, ~0.73 % is the HOLLAR → WETH leg and
0.20 % is our 1Click fee.

## 7. Exits and failures

| Event | Result |
| --- | --- |
| The entry transaction reverts | nothing moves; the user keeps their USDC |
| PRIME arrives but no account is created | it waits at the account's address; anyone creates and starts it from the choices in `Entered` |
| `start()` floor not met | PRIME waits in the account; retry, or the user withdraws |
| User stops the DCA | `cancel()`, then `withdraw()`, from the user's address on Hydration |
| A forward fails | that tranche's WETH stays in the account; withdraw or re-send |
| A sale at `close()` fails | skipped; the WETH still goes to Ethereum; the unsold asset waits for another `close()` or a withdraw |
| NEAR can't fill before the deadline | ETH refunded to the user's Ethereum address |
| An exit beyond a chain's custody | waits until transfers in from that chain refill it |

## 8. Risks and trust

- **Two custodies behind asset 43.**
  - An exit beyond a chain's custody sticks until that custody is refilled.
  - A rate gap between the two chains' PRIME drains the dearer custody.
  - Both are accepted with exits open from the start. Conditions: a modest inbound limit, custody monitoring.
  - A Hastra freeze hits every holder.
- **Hastra's vaults** price every entry; a pause, a freeze or a stale NAV makes entries revert.
- **PRIME exposure** sits with pool 143's liquidity providers until arbitrage takes the PRIME out. PRIME's own
  risks are credit on Figure's HELOCs, Hastra's operator, and Hastra's freeze authority.
- **WETH depth** caps tranche size.
- **Pool 143 depth:** each sale moves its price; large inflows lower the user's rate until arbitrage takes the
  PRIME out.
- **The peg support is temporary:** the DCA sells the HOLLAR back over its schedule.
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
