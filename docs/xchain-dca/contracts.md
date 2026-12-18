# Crosschain DCA — how the contracts work

A user on Ethereum pays USDC once. PRIME is minted and bridged to Hydration, and a DCA from PRIME into ZEC
starts. Two contracts do this: `DcaOnramp` on Ethereum and `DcaAccountFactory` / `DcaAccount`
on Hydration. The DCA itself runs on Hydration's DCA engine and intents v2, unchanged.

```
Ethereum                                   Hydration
USDC → DcaOnramp: mint PRIME ──PRIME bridge──▶ DCA account → DCA: PRIME → ETH → intents v2 → ZEC
         └─ event: choices, deposit address, signature ──▶ relayer: deployAndStart
```

## What the user does

In the app the user picks the amount of PRIME, the number of trades and how often, and their ZEC address.
Their Ethereum wallet then does three things: sign one message, approve USDC, send one transaction. Nothing is
needed on Hydration unless they want out early or the DCA is still unfinished at the deadline; for that, the
same transaction sends a little ETH, 0.0005 by default, to their own address on Hydration as gas.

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
  before the deadline. It sells nothing: it sets PRIME as the fee currency, keeps a PRIME reserve for fees and
  creates the DCA. Each trade sells one slice of PRIME for ETH, the first right after the start, at no less than
  the live price less the allowed slippage, and hands the ETH to intents v2, which buys the ZEC and
  sends it to the user.
- **The account** is a contract without a private key. Only the user's address can cancel the DCA or withdraw.
- **Recovery without the user.** Anyone can re-send ETH that a failed hand-off left in the account, to the same
  deposit address. After the deadline anyone can close the account: the DCA stops, and the PRIME and WETH left go,
  unsold, to the user's own address on Hydration.

| Call | Chain | Who | When |
| --- | --- | --- | --- |
| `enter` | Ethereum | user | once |
| `deployAndStart` | Hydration | relayer, or anyone | once the PRIME has arrived, ~15–20 min |
| `cancel`, `withdraw` | Hydration | user | any time |
| `resend` | Hydration | anyone | after a failed hand-off |
| `close` | Hydration | anyone | after the deadline |

## Price protection

- **Per-trade slippage** is the real limit: the DCA engine compares each trade with its own current price and
  refuses one that is worse by more than the slippage, 3 % by default. It follows the market for the whole
  schedule.
- **The fixed floor** (`minWethPerPrime`) is set once at the start, so it cannot follow the price. The app
  sets it to ~20 % of the price at entry. It matters only if the engine has no price for the pair, or if ETH
  gets about five times dearer against PRIME. It cannot be zero.
- **ETH → ZEC** works the same way in intents v2: its own slippage against the live price, with no fixed minimum.

## Guarantees

- Funds can only reach the user's own addresses or the user's NEAR deposit address.
- The account address fixes the user and every choice: other choices give another address.
- A bad signature, a vault or bridge failure, or a price above the user's cap reverts the entry, and the user
  keeps the USDC.

## Tested

- **Hydration, on a fork of the live chain:** the factory deploys, the account starts without selling, and two
  DCA trades each sell one slice of PRIME and hand their ETH to intents v2, which publishes the order for the
  signed deposit address. The trades were submitted by the test, because Hydration's solver runs outside the
  runtime; the solver's own code was run separately on live state and finds the PRIME → ETH trade. Fees are paid
  in PRIME, about 0.0015 PRIME per trade. After the deadline, a close halfway and a close after the last trade
  both return everything left to the user.
- **Ethereum, on a fork of mainnet:** the onramp mints exact amounts through Hastra's real vaults. The PRIME
  bridge is not deployed yet, so the test uses a stand-in for it. The optional gas goes through the live WETH
  bridge.

## Not done yet

- Deployment: one migration, the Hydration factory first, then the onramp with the factory's addresses. Before
  the first entry, both must compute the same account address for the same input.
- The relayer's route for PRIME from Ethereum and its job that calls `deployAndStart`.
- Known limits: a trade that would lose more than the allowed slippage waits; a start that comes after the schedule no
  longer fits before the deadline is refused; a non-zero intent id passed to cancel or close must still exist, so
  after the DCA completes the app passes 0; the fee reserve must still hold at least 0.0099 PRIME at the last
  trade, or that trade's ETH waits for a re-send; a wallet with no WETH on Hydration can move the PRIME a close
  returns only through our app.
