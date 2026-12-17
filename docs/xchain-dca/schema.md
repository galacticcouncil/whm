# SCHEMA — Crosschain DCA on HOLLAR

Data formats for [spec.md](spec.md); how the contracts behave is in [contracts.md](contracts.md). **Built** marks
what exists outside this work; the rest is the contracts in `contracts/src/xchain-dca`. The PRIME enters over a new
Ethereum leg of the PRIME NTT.

---

## 1. Units

| Asset | Chain | Decimals | Unit used below |
| --- | --- | --- | --- |
| USDC | Ethereum | 6 | `usdc` |
| PRIME | Ethereum, Solana, Hydration (asset 43) | 6 | `prime` |
| HOLLAR | Hydration (asset 222) | 18 | `hollar` |
| WETH | Ethereum, Hydration (asset 20) | 18 | `wei` |

Rates are fixed-point, scaled to one whole unit of the input asset:

| Rate | Meaning |
| --- | --- |
| `minHollarPerPrime` | HOLLAR wei per 1 PRIME (1e6 units) |
| `minWethPerHollar` | WETH wei per 1 HOLLAR (1e18 units) |

---

## 2. DCA parameters

ABI-encoded by the app, passed to the entry contract on Ethereum and to the DCA account on Hydration.

```solidity
struct DcaParams {
    uint128 amount;             // PRIME the account starts with
    uint128 minHollarPerPrime;  // floor for the PRIME → HOLLAR sale
    uint128 minWethPerHollar;   // per-trade hard floor of the ICE DCA
    uint128 feeReserve;         // HOLLAR held back from the budget for the forward fees
    uint128 maxRelayFee;        // intents-v2 relay ceiling per order, wei
    uint32  periodBlocks;       // blocks between trades, ≥ ICE MinDcaPeriod (15)
    uint32  slippagePpm;        // ICE DCA oracle slippage, ≤ 500_000
    uint16  tranches;           // number of trades
    IIntentDispatcher.Quote terms; // intents-v2 terms (Built type); `owner` is ignored
}
```

- **`terms.owner` is ignored.** The DCA account sets it to its own address before encoding the terms with
  `IntentCodec` (**Built**, version 1).
- **`depositAddress` is not a parameter.** It is derived off-chain from the terms (account → NEAR `A` → POA
  `0xN`), and the user binds it with the start signature (§3).

---

## 3. DCA account address and start signature

```
paramsHash = keccak256(abi.encode(params))
salt       = keccak256(abi.encode(user, paramsHash))
initCode   = EIP-1167 minimal-proxy creation code for `implementation`
account    = address(uint160(uint256(keccak256(abi.encodePacked(
                 bytes1(0xff), factory, salt, keccak256(initCode))))))
```

- `user` is the Ethereum address that calls `enter`. On Hydration it is the same address on the EVM, and it is
  the only caller allowed to `cancel` or `withdraw`.
- `factory` and `implementation` are the Hydration addresses. The entry contract and the SDK hold them.
- Hydration's EVM uses standard CREATE2, so the entry contract, the SDK and the factory compute the same address.

**Start signature.** EIP-712, signed by `user` on Ethereum:

```
domain  { name: "Hydration DCA", version: "1", chainId: 1, verifyingContract: account }
type    Start(address depositAddress)
```

The entry contract checks it before taking any USDC; the account checks it again at `start`.

---

## 4. Entry (Ethereum)

```solidity
interface IDcaOnramp {
    function enter(
        DcaParams calldata params,
        address depositAddress,
        bytes calldata signature,
        uint256 maxUsdc,
        uint256 gasDrop
    ) external payable returns (address account, uint64 sequence);
    function quoteUsdc(uint256 amount) external view returns (uint256);
    function accountOf(address user, DcaParams calldata params) external view returns (address);

    event Entered(
        address indexed account,
        address indexed user,
        address depositAddress,
        uint256 usdc,
        uint64 sequence,
        DcaParams params,
        bytes signature
    );
}
```

`enter`, in one transaction:

1. `account = accountOf(msg.sender, params)`; the start signature must recover to `msg.sender`.
2. `msg.value` = the PRIME NTT delivery price, plus, when `gasDrop` > 0, the WETH NTT delivery price and
   `gasDrop`. `gasDrop` is a multiple of 1e10 wei (WETH bridges at 8 decimals).
3. Mints exactly `params.amount` PRIME: `wYLDS.mint(PRIME.previewMint(amount))` from USDC, then
   `PRIME.mint(amount)`, taking at most `maxUsdc`. Each vault must take exactly what it quoted.
4. `NttManager.transfer(amount, 73, bytes32(account))` on the Ethereum PRIME hub, the 3-argument form: a
   rate-limit breach reverts.
5. With a `gasDrop`: wraps it into WETH and `WethNttManager.transfer(gasDrop, 73, bytes32(msg.sender))` on the
   **Built** WETH hub.
6. Emits `Entered`: everything `deployAndStart` needs. `sequence` is the PRIME NTT message sequence.

**NTT recipient encoding (Built format):** `bytes32(uint256(uint160(address)))`.

---

## 5. DCA account (Hydration)

```solidity
interface IDcaAccountFactory {
    function deploy(address user, DcaParams calldata params) external returns (address account); // anyone
    function deployAndStart(address user, DcaParams calldata params, address depositAddress, bytes calldata signature)
        external returns (address account);                                                       // anyone
    function accountOf(address user, DcaParams calldata params) external view returns (address);

    event AccountDeployed(address indexed account, address indexed user, DcaParams params);
}

interface IDcaAccount {
    function initialize(address user, bytes32 paramsHash) external;                                // factory, once
    function start(DcaParams calldata params, address depositAddress, bytes calldata signature) external; // anyone, once
    function cancel(DcaParams calldata params, uint128 intentId, uint64 closeDelay) external payable; // user only
    function withdraw(address token, address to) external;                                         // user only
    function resend(DcaParams calldata params) external;                                           // anyone
    function close(DcaParams calldata params, uint128 intentId) external;                          // anyone, after terms.deadline

    event Started(address depositAddress, uint256 prime, uint256 hollar, uint256 budget, uint256 perTranche);
    event Cancelled(uint128 intentId);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event Resent(uint256 weth, uint64 seq);
    event Closed(uint256 weth, uint64 seq);
    event SaleSkipped(uint32 assetIn, uint256 amount);
}
```

The account stores only `user`, `paramsHash`, `depositAddress` and its flags; every call passes `params`, which
must hash to `paramsHash`. `deploy` returns the existing account when it is already there. A non-zero `intentId`
must name a live intent: pass 0 once the DCA has completed.

`start()` checks the signature, that the PRIME has arrived and that the schedule (`tranches × periodBlocks` at
3 s a block) ends before `terms.deadline`. It then dispatches through `0x…0401` (**Built**), each call SCALE-encoded
with the runtime's pallet and call indices:

1. `Router.sell(43, 222, amount, amount × minHollarPerPrime / 1e6, [Stableswap(143): 43 → 222])`.
2. With WETH as the fee asset only: `Router.sell(222, 20, feeReserve, feeReserve × minWethPerHollar / 1e18, [])`.
3. `MultiTransactionPayment.set_currency(feeAsset)`. `feeAsset` is fixed by the factory: HOLLAR (222).
4. `Intent.submit_intent(input)`, where `input` is:

   ```
   IntentInput {
     data:        Dca { asset_in: 222, asset_out: 20,
                        amount_in: perTranche,
                        amount_out: perTranche × minWethPerHollar / 1e18,
                        slippage: slippagePpm, budget: Some(budget), period: periodBlocks },
     deadline:    None,
     on_resolved: Some(Forward { contract: IntentDispatcher,
                                 data: abi.encode(depositAddress, maxRelayFee,
                                                  IntentCodec.encodeQuote(terms with owner = account)) })
   }
   ```

   The forward data is at most 512 bytes.

**Sizing.** `perTranche = (HOLLAR balance − feeReserve) / tranches`, `budget = perTranche × tranches`. The remainder
stays with the fee reserve.

**Ownership.** ICE calls the forward as `evm_address(account) = account`. `IntentDispatcher.execute` checks
`msg.sender == terms.owner` (**Built**).

**Recovery without the user.**

- **`resend()`** sends all WETH above the WETH-fee reserve (none with HOLLAR fees) through
  `IntentDispatcher.dispatch(weth, depositAddress, maxRelayFee, terms)` (**Built**) as the account. The dispatcher
  accepts it because the caller is `terms.owner`. The destination is the bound `0xN`.
- **`close(intentId)`** works once `terms.deadline` has passed:
  1. removes the intent through `0x…0401` when `intentId` is non-zero; the unspent HOLLAR returns to the account;
  2. sells PRIME (≥ 0.01) and HOLLAR (≥ 0.01) for WETH at the parameters' floors; a sale that fails is skipped with
     `SaleSkipped`, and 1,000,000 gas stays back for the bridge;
  3. sends all the WETH, less the delivery price and trimmed to 1e10 wei, to `user` on Ethereum over the WETH NTT
     (**Built**).

  The only recipient it can reach is the user's own Ethereum address.

**Unaffected by these:** an unresolved DCA trade needs no action, because ICE keeps it eligible every period.
ETH left on NEAR is refunded by intents v2 after `terms.deadline`, to `terms.refundTo`.

---

## 6. Events relied on

| Event | Emitted by | Used for |
| --- | --- | --- |
| `Entered` | entry contract, Ethereum | the user's choices, `0xN` and signature: the relayer's input for `deployAndStart` |
| NTT `TransferSent` | PRIME NttManager, Ethereum (**Built**) | the deposit left Ethereum; its `recipient` is the `account` |
| NTT `TransferRedeemed` / `isMessageExecuted` | PRIME NttManager, Hydration (**Built**) | PRIME has arrived at the account |
| `AccountDeployed`, `Started` | factory, DCA account | the account exists; the DCA exists |
| ICE `DcaTradeExecuted`, lazy-executor `Executed` | runtime (**Built**) | per-tranche progress; forward failures |
| `OrderPublished`, `OrderSourced` | `IntentDispatcher` (**Built**) | the intents-v2 order per tranche |
| `Resent`, `Cancelled`, `Closed`, `SaleSkipped` | DCA account | recovery and close-out |
