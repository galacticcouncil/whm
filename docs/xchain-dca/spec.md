# Crosschain DCA on PRIME — entry leg: work and efficiency

**Scope:** everything from the user's USDC on Ethereum until their DCA starts on Hydration, and their exits. The DCA
itself reuses intents v2 as is.

## Flow

1. **Ethereum.** The user signs one message, approves USDC and sends one transaction to our entry contract. It mints
   exactly the chosen PRIME through Hastra's vaults and sends it over the new Ethereum leg of our PRIME bridge to the
   user's DCA account. It also sends a little ETH (0.0005 by default), as WETH, to the user's own address on Hydration for gas.
   The transaction records the user's choices for our relayer.
2. **Hydration.** The PRIME lands in a per-DCA account whose address is fixed by the user's choices.
   - **No key.** The account is a contract, so no private key exists for it: neither the user nor we can sign for
     it.
   - **The user's control.** The user's own address, the same key as on Ethereum, is the only one that can cancel
     the account or withdraw from it on Hydration's EVM.
3. **Start.** A relayer creates and starts the account. It:
   1. keeps a fee reserve in PRIME;
   2. creates the DCA, which sells the rest slice by slice.
4. **Existing intents v2 from here.**
5. **Exits.** To Ethereum and to Solana, both open from the start.

## Work

| Piece | Where | Size | Reuses |
| --- | --- | --- | --- |
| Ethereum leg of the PRIME bridge | Ethereum + governance | standard bridge contracts (deployed for 12 tokens before); one technical committee motion on Hydration | the live PRIME bridge between Solana and Hydration; our bridge relayer |
| Entry contract | Ethereum | built: ~120 lines, no owner, not upgradeable | Hastra's vaults; the WETH bridge for the gas |
| DCA account + factory | Hydration | built: ~230 lines | call encoders, SCALE codec and dispatch calls (already used by two of our contracts); intents-v2 terms encoder |
| Relayer: route for the new leg, job that starts accounts | off-chain | small service | the relayer's existing bridge-watching pattern |
| Deployment script | — | one migration, two chains | the migration runner |
| App + SDK | off-chain | small | intents-v2 address derivation scripts |
| Review, monitoring | — | ~450 lines of contracts | internal audit process; fork tests on both chains (done) |

## Totals

| | |
| --- | --- |
| Governance | 1 technical committee motion |
| Audit | internal review |
| New code to maintain | 3 contracts (~450 lines) + a relayer job |

## Efficiency

| | |
| --- | --- |
| User cost | Ethereum gas for an approval and the entry transaction |
| Bridge fees | none |
| PRIME price | Hastra's vault price, no swap |
| Time until the DCA runs | ~15–20 min |
| Capacity | the bridge limit we set; ETH liquidity on Hydration, per slice |
| Our cost per user | ~$0.02 on Hydration |
| Ongoing operations | the relayer; watch the two custodies |
| Risk carried | PRIME on Hydration backed on two chains |

PRIME is sold one slice at a time, so it keeps its yield until then and its price moves the pool only by a slice.

## If something fails

| Failure | What happens | Funds | Recovery |
| --- | --- | --- | --- |
| The entry transaction reverts (signature, vaults, bridge limit, price above the user's cap) | nothing moves | user's USDC on Ethereum | — |
| PRIME arrives but no account is created | it waits at the account's address | PRIME on Hydration | anyone creates and starts it with the choices the entry recorded |
| Account can't start (schedule past the deadline, DCA rejected) | the whole start is undone | PRIME in the account | retry later; or the user withdraws |
| A DCA slice finds no trade within its slippage | that slice waits; the DCA keeps trying | PRIME reserved in the DCA | none needed |
| A slice's hand-off to intents v2 fails (stale price feed, bridge limit, slice too small, fee reserve used up) | that slice's ETH stays in the account; the DCA continues | WETH in the account | anyone re-sends it to the same destination |
| ZEC can't be bought on NEAR within the slippage | the ETH waits for the next slice | ETH on NEAR | after the deadline, refunded to the user's Ethereum address (intents v2) |
| The DCA stalls or the user wants out | — | PRIME / WETH in the account | the user cancels and withdraws, with gas from the entry's ETH; or, after the deadline, anyone closes the account and what is left goes, unsold, to the user's address on Hydration |

Nothing gets lost in a failure, and nothing can be sent anywhere except the user's own addresses or the destination
the user chose. Anyone can re-send, or close after the deadline. What a close returns is on Hydration, and the user
moves it from there.

## Outside this work

- **Intents v2:** ownership handoff (already merged to the main branch).
- **WETH depth on Hydration:** limits DCA slice size, not this leg.
- **One real DCA starting from PRIME** before launch.

## Open

- **Gas after a close:** a wallet with no ETH on Hydration can move the returned PRIME only through our app.

Technical detail: [contracts.md](contracts.md) · [plan.md](plan.md) · [schema.md](schema.md)
