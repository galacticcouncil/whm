# Crosschain DCA — how the contracts work

A user on Ethereum pays USDC once. PRIME is minted, bridged to Hydration and sold for HOLLAR, and a DCA from
HOLLAR into ZEC starts. Two contracts do this: `DcaOnramp` on Ethereum and `DcaAccountFactory` / `DcaAccount`
on Hydration. The DCA itself runs on Hydration's DCA engine and intents v2, unchanged.

```
Ethereum                                   Hydration
USDC → DcaOnramp: mint PRIME ──PRIME bridge──▶ DCA account: PRIME → HOLLAR → DCA: HOLLAR → ETH → intents v2 → ZEC
         └─ event: choices, deposit address, signature ──▶ relayer: deployAndStart
```

## What the user does

In the app the user picks the amount of PRIME, the number of trades and how often, the price floors and their
ZEC address. Their Ethereum wallet then does three things: sign one message, approve USDC, send one
transaction. Nothing is needed on Hydration unless they want out early; for that, the same transaction can send a
little ETH to their own address on Hydration as gas.

## Ethereum: DcaOnramp

1. Computes the user's DCA account address on Hydration from the user's address and their choices, by the
   same rule the Hydration factory uses.
2. Checks the user's signed message for that account and their NEAR deposit address, before taking any USDC.
3. Mints exactly the chosen amount of PRIME through Hastra's two vaults, USDC → wYLDS → PRIME, at the vaults'
   current price. The user sets the most USDC they will pay.
4. Sends the PRIME over the PRIME bridge to the account. If the bridge's limit is reached, the whole
   transaction reverts and the user keeps their USDC.
5. With a gas amount, wraps that ETH and sends it as WETH over the WETH bridge to the user's own address on
   Hydration.
6. Records in one event everything needed to start the DCA.

It has no owner, holds nothing between calls and cannot be upgraded.

## Hydration: the factory and the DCA account

- **Creating and starting.** The factory creates one account per user and set of choices, at the address the
  onramp sent to. `deployAndStart` creates it and starts the DCA in one call; anyone can call it with the data
  from the Ethereum event. Starting checks the signature, that the PRIME has arrived and that the schedule ends
  before the deadline. It then sells the PRIME for HOLLAR in the PRIME/HOLLAR pool at no less than the user's
  floor, keeps a reserve for fees and creates the DCA. Each DCA trade hands its ETH to intents v2, which buys
  the ZEC and sends it to the user.
- **The account** is a contract without a private key. Only the user's address can cancel the DCA or withdraw.
- **Recovery without the user.** Anyone can re-send ETH that a failed hand-off left in the account, to the same
  deposit address. After the deadline anyone can close the account: what is left is sold for WETH and bridged
  to the user's Ethereum address. A sale that fails is skipped, and the rest still goes.

| Call | Chain | Who | When |
| --- | --- | --- | --- |
| `enter` | Ethereum | user | once |
| `deployAndStart` | Hydration | relayer, or anyone | once the PRIME has arrived, ~15–20 min |
| `cancel`, `withdraw` | Hydration | user | any time |
| `resend` | Hydration | anyone | after a failed hand-off |
| `close` | Hydration | anyone | after the deadline |

## Guarantees

- Funds can only reach the user's own addresses or the user's NEAR deposit address.
- The account address fixes the user and every choice: other choices give another address.
- A bad signature, a vault or bridge failure, or a price above the user's cap reverts the entry, and the user
  keeps the USDC.

## Tested

- **Hydration, on a fork of the live chain:** the factory deploys, the account starts and sells its PRIME in
  the PRIME/HOLLAR pool, and two DCA trades each hand their ETH to intents v2, which publishes the order for
  the signed deposit address. The trades were submitted by the test, because Hydration's solver runs outside
  the runtime. The DCA's fees are paid in HOLLAR, about 0.002 HOLLAR per trade. After the deadline, a close
  without the gas for its leftover sale skips it and still bridges the WETH; with gas, it sells the leftover
  HOLLAR and bridges it to the user.
- **Ethereum, on a fork of mainnet:** the onramp mints exact amounts through Hastra's real vaults. The PRIME
  bridge is not deployed yet, so the test uses a stand-in for it. The optional gas goes through the live WETH
  bridge.

## Not done yet

- Deployment: one migration, the Hydration factory first, then the onramp with the factory's addresses. Before
  the first entry, both must compute the same account address for the same input.
- The relayer's route for PRIME from Ethereum and its job that calls `deployAndStart`.
- Nothing delivers the WETH a close sends to Ethereum: our relayer has no route for it, so until one is added
  the user claims it on Ethereum themselves.
- Known limits: the sale at start and at close can be front-run down to the user's floor, which the app sets
  close to its quote; while the market is below a floor, close skips that sale and the asset waits; a start that
  comes after the schedule no longer fits before the deadline is refused; a non-zero intent id passed to cancel or
  close must still exist, so after the DCA completes the app passes 0.
