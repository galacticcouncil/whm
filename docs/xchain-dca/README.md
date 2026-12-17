# Crosschain DCA on HOLLAR

A user on Ethereum pays USDC once and gets a DCA into ZEC. PRIME is minted from the USDC and bridged to
Hydration, where it is sold for HOLLAR, and that HOLLAR funds the DCA. The PRIME goes into the PRIME/HOLLAR pool.

Status: contracts built and tested on forks of both chains, not deployed. The DCA side (Hydration's DCA engine and
intents v2) exists.

## What the user does

In our app the user picks the amount, the number of slices and how often, a minimum price, and their ZEC address.
Their Ethereum wallet then signs one message, approves USDC and sends one transaction to our entry contract. The
same transaction can send a little ETH to the user's own address on Hydration, as gas in case they want to stop the
DCA there. ZEC then arrives as the slices fill. Entry needs a regular wallet: the message is checked as a plain
signature.

## How it works

```
Ethereum                                 Hydration                                                NEAR
USDC → entry contract: PRIME → PRIME bridge → DCA account → PRIME sold for HOLLAR → DCA: HOLLAR → ETH → intents v2 → ZEC
```

1. **Entry (Ethereum).** Our entry contract checks the user's signed message, mints exactly the chosen amount of
   PRIME from their USDC through Hastra's vaults at the vaults' price, and sends it over a new Ethereum leg of our
   PRIME bridge (~15–20 min). If anything fails, the whole transaction reverts and the user keeps the USDC.
2. **DCA account (Hydration).** A contract made for this one DCA. Its address follows from the user's choices, so it
   is known before anything arrives. It has no private key. Only the user's own address can stop the DCA or
   withdraw, paying Hydration gas in ETH.
3. **Start.** Our relayer reads the user's choices from the entry transaction and starts the account once the PRIME
   has arrived. It sells the PRIME for HOLLAR in the PRIME/HOLLAR pool, keeps a small HOLLAR reserve for fees, and
   creates the DCA.
4. **DCA.** Each period, Hydration's DCA engine sells one slice of HOLLAR for ETH, and intents v2 carries the ETH to
   NEAR, buys ZEC and sends it to the user.

If a step on Hydration fails, the funds wait in the DCA account. The user can stop the DCA and withdraw, and after
the deadline anyone can close the account toward the user's Ethereum address. Unfilled ZEC purchases on NEAR are
refunded after their deadline.

## Leaving Hydration

PRIME on Hydration is one asset backed by two stores, Ethereum's and Solana's. Exits to both chains are open from
the start. No rebalancing.

## Built and to build

**Built:** PRIME on Ethereum and Hastra's vaults · the PRIME bridge between Solana and Hydration · our bridge relayer
· the PRIME/HOLLAR pool and its price feed · Hydration's DCA engine · intents v2 (running in alpha, merged;
ownership handover pending) · our entry contract on Ethereum, and the DCA account and the contract that creates it
on Hydration, tested on forks of both chains.

**To build:** the Ethereum leg of the PRIME bridge (standard bridge contracts, deployed for 12 tokens before; one
technical committee motion) · a relayer route for it and a job that starts accounts · the deployment script · app
and SDK support · monitoring and review.

## Cost to the user

- Ethereum gas for the approval and the entry transaction; PRIME at the vaults' price, with no swap; no bridge fees.
- The PRIME → HOLLAR sale currently pays ~0.27 % extra. Large inflows push the pool's PRIME price down until
  arbitrage takes the PRIME out.
- A $10k DCA in 10 slices costs about 1.0 %: ~0.73 % the HOLLAR → ETH trade on Hydration, 0.20 % our fee, the rest
  relay and delivery. ETH liquidity on Hydration keeps slices to ~1–2k HOLLAR for now.

## Open

- **Two stores behind one asset:** an exit larger than a chain's store waits until transfers in from that chain
  refill it, and a price gap between the two chains' PRIME drains the dearer store.
- **Delivery of what a close sends to Ethereum:** no relayer route does it yet, so the user claims it on Ethereum.
- **Outside this work:** intents v2 ownership handed over (it is merged); one real DCA started from HOLLAR before
  launch.

Detail: [contracts.md](contracts.md) (how the contracts work) · [spec.md](spec.md) (work and efficiency) ·
[plan.md](plan.md) · [schema.md](schema.md)
