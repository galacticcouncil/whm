# Crosschain DCA on HOLLAR — entry leg: work and efficiency

**Scope:** everything from the user's USDC on Ethereum until their DCA starts on Hydration, and their exits. The DCA
itself reuses intents v2 as is.

## Flow

1. **Ethereum.** The user signs one message, approves USDC and sends one transaction to our entry contract. It mints
   exactly the chosen PRIME through Hastra's vaults and sends it over the new Ethereum leg of our PRIME bridge to the
   user's DCA account. Optionally it also sends a little ETH, as WETH, to the user's own address on Hydration for gas.
   The transaction records the user's choices for our relayer.
2. **Hydration.** The PRIME lands in a per-DCA account whose address is fixed by the user's choices.
   - **No key.** The account is a contract, so no private key exists for it: neither the user nor we can sign for
     it.
   - **The user's control.** The user's own address, the same key as on Ethereum, is the only one that can cancel
     the account or withdraw from it on Hydration's EVM.
3. **Start.** A relayer creates and starts the account. It:
   1. sells the PRIME for HOLLAR in the PRIME/HOLLAR pool;
   2. keeps a fee reserve in HOLLAR;
   3. creates the DCA.
4. **Existing intents v2 from here.**
5. **Exits.** To Ethereum and to Solana, both open from the start.

## Work

| Piece | Where | Size | Reuses |
| --- | --- | --- | --- |
| Ethereum leg of the PRIME bridge | Ethereum + governance | standard bridge contracts (deployed for 12 tokens before); one technical committee motion on Hydration | the live PRIME bridge between Solana and Hydration; our bridge relayer |
| Entry contract | Ethereum | built: ~120 lines, no owner, not upgradeable | Hastra's vaults; the WETH bridge for the gas |
| DCA account + factory | Hydration | built: ~330 lines | router and call encoders, SCALE codec and dispatch calls (already used by two of our contracts); intents-v2 terms encoder |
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
| Capacity | the bridge limit we set; the PRIME/HOLLAR pool's depth |
| Our cost per user | ~$0.02 on Hydration |
| Ongoing operations | the relayer; watch the two custodies |
| Risk carried | PRIME on Hydration backed on two chains |

The sale into HOLLAR currently gives the user ~0.27 % extra. Large inflows push the pool's PRIME price down until
arbitrage takes the PRIME out.

## If something fails

| Failure | What happens | Funds | Recovery |
| --- | --- | --- | --- |
| The entry transaction reverts (signature, vaults, bridge limit, price above the user's cap) | nothing moves | user's USDC on Ethereum | — |
| PRIME arrives but no account is created | it waits at the account's address | PRIME on Hydration | anyone creates and starts it with the choices the entry recorded |
| Account can't start (sale below its floor, DCA rejected) | the whole start is undone | PRIME in the account | retry later; or the user withdraws |
| A DCA slice finds no trade within its price floor | that slice waits; the DCA keeps trying | HOLLAR reserved in the DCA | none needed |
| A slice's hand-off to intents v2 fails (stale price feed, bridge limit, slice too small, fee reserve used up) | that slice's ETH stays in the account; the DCA continues | WETH in the account | anyone re-sends it to the same destination |
| ZEC can't be bought on NEAR within the floor | the ETH waits for the next slice | ETH on NEAR | after the deadline, refunded to the user's Ethereum address (intents v2) |
| The DCA stalls or the user wants out | — | HOLLAR / WETH in the account | the user cancels and withdraws, with gas from the entry's optional ETH; or, after the deadline, anyone closes the account and what is left goes to the user's Ethereum address |
| A sale at close fails | that sale is skipped; the rest still goes to Ethereum | the unsold asset in the account | a later close, or the user withdraws |

Nothing gets lost in a failure, and nothing can be sent anywhere except the user's own addresses or the destination
the user chose. The two "anyone" recoveries (re-send and close after the deadline) make sure the user never has to
act on Hydration.

## Outside this work

- **Intents v2:** ownership handoff (already merged to the main branch).
- **WETH depth on Hydration:** limits DCA slice size, not this leg.
- **One real DCA starting from HOLLAR** before launch.

## Open

- **Delivery of a close to Ethereum:** no relayer route delivers it yet; the user claims it there.
- **The gas the entry sends:** how much ETH the app adds by default.

Technical detail: [contracts.md](contracts.md) · [plan.md](plan.md) · [schema.md](schema.md)
