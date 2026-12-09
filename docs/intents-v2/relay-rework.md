# Relay rework — the relay rule, the fee, and other chains

Measured on 7–8 Dec 2026. The gas figures come from every Ethereum block's base fee from 1 Jan 2025 to
7 Dec 2026, about 5.05M blocks read with `eth_feeHistory`. The liquidity figures come from live 1Click dry
quotes. Anything that was not measured is marked **not measured**.

## TL;DR

|                        |                                                                                                                                                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🔴 **What lost money** | The 3× loss cover, not the 7-day fee. Every one of the new relayer's first 8 relays came in during one gas burst, and each relayed at a loss.                                                                                                            |
| 🟢 **New relay rule**  | Relay only when cost ≤ fee. No loss cover: the pool is a status counter. Keep the quoter's fee and the router's 24 h `price_validity`.                                                                                                                   |
| ⏱️ **What it costs**   | Waits. In 2026 gas, 87.9% of tranches relay at once, 98.8% within 6 h, and 0.01% wait more than 24 h.                                                                                                                                                    |
| 🛡️ **SDK gate**        | While gas × 1.2 is above the fee, the SDK refuses swaps and TWAPs running under a day (`GasSpike`). Terms last 24 h past the ICE deadline or the last tranche, so a waiting relay still swaps. In 2026 gas: refused 14.0% of the time, no swap refunded. |
| 💸 **Claim**           | Our relayer claims cost × 1.125 × 1.3 (a block's rise, 30% margin), at most the fee; the forwarder sends the rest into the user's swap. At 7 Dec gas: ≈ 0.000072 of a 0.000238 fee. |
| 🎚️ **Fee level**       | A quoter switch: `average` (shipped), `p75` or `p90` (§2).                                                                                                                                                                                               |
| 🌐 **Other chains**    | 1Click quotes ETH on Base, Arbitrum and Robinhood, and SOL, to ZEC, NEAR and nBTC, at the same rate as Ethereum ETH. The limit on an L2 leg is how much WETH the NTT manager there has locked, not swap liquidity.                                       |

---

## 1. What happened

On 7 Dec the new relayer's first 8 relays all lost money:

| Time (UTC) | Order | Fee (ETH) | Gas used | Base fee (gwei) | Cost (ETH) | Net (ETH)    |
| ---------- | ----- | --------- | -------- | --------------- | ---------- | ------------ |
| 14:53      | 345   | 0.000219  | 510k     | 1.18            | 0.000599   | 🔴 −0.000380 |
| 15:09      | 346   | 0.000219  | 485k     | 1.45            | 0.000701   | 🔴 −0.000482 |
| 15:23      | 347   | 0.000219  | 485k     | 1.27            | 0.000615   | 🔴 −0.000397 |
| 16:00      | 349   | 0.000222  | 510k     | 0.79            | 0.000401   | 🔴 −0.000179 |
| 16:21      | 350   | 0.000228  | 510k     | 1.24            | 0.000630   | 🔴 −0.000401 |
| 16:22      | 351   | 0.000228  | 510k     | 1.18            | 0.000599   | 🔴 −0.000371 |
| 16:23      | 352   | 0.000228  | 510k     | 1.19            | 0.000605   | 🔴 −0.000376 |
| 16:26      | 353   | 0.000219  | 485k     | 0.90            | 0.000438   | 🔴 −0.000220 |

- **The fee level was right for the week, but these hours were above it.** Each fee covers a base fee up to about 0.44 gwei at the gas these relays used. Between 13:04 and 16:29 UTC, the base fee averaged 0.86 gwei (p90 1.57).
- **The rule allowed it.** It relays at a loss whenever cost ≤ 3× the fee, with the pool covering the difference.
- **One order went past even that limit.** The decision prices gas at the latest block's base fee, and order 346 landed one block later at +9.2%.
- **Daily status on 8 Dec:**

  | Relays | Margin (ETH) | Losses (ETH) | Net (ETH) | Pool (ETH)          |
  | ------ | ------------ | ------------ | --------- | ------------------- |
  | 14     | +0.000785    | −0.002806    | −0.002021 | 0.01798 (from 0.02) |

## 2. Fee and relay rule: now vs new

**Method.** A tranche starts at every hour of the period, and its fee is fixed at that moment, as the
quoter fixes it per action. The simulation assumes nothing about when orders arrive. A tranche relays
once the base fee meets the rule. Gas is 500k, and the cost counts the base fee only: the measured tip
was about 1,000 wei.

### 2026 gas

| Model                                                   | Avg fee (ETH) | At once | > 1 h | > 6 h | > 24 h | Net per 1,000 tranches (ETH)       | Relays at a loss |
| ------------------------------------------------------- | ------------- | ------- | ----- | ----- | ------ | ---------------------------------- | ---------------- |
| 🔴 **Now**: 7d clipped avg, floor 0.3, ×1.2, relay ≤ 3× | 0.000195      | 96.6%   | 1.19% | 0.09% | 0      | +0.092 (0.117 margin − 0.026 loss) | 12.1%            |
| 🟢 **New**: same fee, relay ≤ 1×                        | 0.000195      | 87.9%   | 5.35% | 1.18% | 0.01%  | **+0.118**                         | **0**            |
| 7d p75, floor 0.3, ×1.2, ≤ 1×                           | 0.000213      | 89.0%   | 4.59% | 0.90% | 0.01%  | +0.132                             | 0                |
| 7d p90, floor 0.3, ×1.2, ≤ 1×                           | 0.000326      | 93.1%   | 2.43% | 0.27% | 0.01%  | +0.230                             | 0                |
| 7d clipped avg, no floor, ×1.2, ≤ 1×                    | 0.000107      | 72.0%   | 12.8% | 2.86% | 0.21%  | +0.042                             | 0                |

### 2025 gas (1–30 gwei, frequent spikes)

| Model                          | Avg fee (ETH) | At once | > 1 h | > 6 h | > 24 h | Net per 1,000 tranches (ETH) | Relays at a loss |
| ------------------------------ | ------------- | ------- | ----- | ----- | ------ | ---------------------------- | ---------------- |
| 🔴 **Now** (≤ 3×)              | 0.00094       | 94.2%   | 2.07% | 0.15% | 0      | +0.216                       | 22.5%            |
| 🟢 **New**: same fee, ≤ 1×     | 0.00094       | 77.5%   | 13.6% | 4.74% | 0.72%  | **+0.420**                   | **0**            |
| 7d p75, ≤ 1×                   | 0.00120       | 81.7%   | 10.1% | 2.90% | 0.41%  | +0.620                       | 0                |
| 7d p90, ≤ 1×                   | 0.00219       | 92.0%   | 3.15% | 0.41% | 0      | +1.495                       | 0                |
| 7d clipped avg, no floor, ≤ 1× | 0.00092       | 75.2%   | 15.3% | 5.70% | 1.25%  | +0.405                       | 0                |

**Reading it:**

- The current rule nets positive over a year, but one relay in 8 (2026) to one in 4 (2025) loses money. A burst like 7 Dec puts many losing relays in a row.
- ≤ 1× removes every loss and nets more. What it costs is waiting.
- The 7-day level stays. The choice is the fee level:
  - the current clipped average is the cheapest for the user;
  - p90 costs +67% in 2026 and leaves nothing waiting past 24 h, even in 2025 gas.

### What a wait risks

|                                        | Value                                                  | Effect                                                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Order price (`price_validity`, router) | 86,400 s                                               | An order swaps until `min(terms deadline, VAA time + 24 h)` (`lib.rs:809`).                                                                                                   |
| Terms deadline (SDK grace)             | ICE deadline + 24 h (swap); last tranche + 24 h (TWAP) | Every order, the last tranche included, gets its full 24 h. Before the grace was 1 h (swap) and 2 h (TWAP), so a single swap or the last tranche refunded after a 1–2 h wait. |
| Exclusive window (forwarder)           | 3,600 s                                                | After 1 h anyone may relay. The fee is fixed, so this costs the user nothing; only our margin is at stake.                                                                    |
| Past the order's 24 h                  | —                                                      | The next order buys the ETH (`maxFillMultiplier`). Past the deadline the ETH in `A` refunds, as ETH on Ethereum.                                                              |
| A user who will not wait               | —                                                      | `close(terms, 0)` from the terms owner; then `settle` refunds `A`'s ETH. ETH still waiting for its relay refunds once it lands.                                               |

## 3. Gas facts behind the rule

**No time-of-day pattern (2026).** At every hour of the day, the median base fee is
0.085–0.123 gwei. Spikes are random bursts that hit any hour: at every hour, the p90 is 2.0–4.6× that
day's median. Order times cannot be predicted, so the rule has to hold at any hour.

**Spikes against the trailing 7-day median of hourly medians.** This is also what an SDK gate would block:

| Hourly median ≥ | 2026: share of hours | Longest run | p90 run | 2025: share of hours | Longest run |
| --------------- | -------------------- | ----------- | ------- | -------------------- | ----------- |
| 1.5×            | 31.2%                | 65 h        | 12 h    | 28.8%                | 84 h        |
| 2×              | 22.6%                | 39 h        | 9 h     | 22.5%                | 83 h        |
| 3×              | 14.0%                | 33 h        | 7 h     | 15.1%                | 77 h        |
| 5×              | 7.5%                 | 17 h        | 6 h     | 8.0%                 | 35 h        |

### The SDK gate

`/v2/relay-fee` returns the fee, the gas, the level and the base fee now, so the SDK decides alone:

```
relayNow = gasLimit × (spotGasPriceWei + tip) × 1.2 ≤ feeRequested     tip = gasPriceWei − levelGasPriceWei
```

While `relayNow` is false it refuses a swap, and a TWAP running under a day. Sampled every 5 minutes,
2025–2026, with the `average` level:

| Gas  | Above the fee | Then fits again within: p50 | p90    | p99  | Longest |
| ---- | ------------- | --------------------------- | ------ | ---- | ------- |
| 2026 | 11.3%         | 45 min                      | 5.6 h  | 16 h | 24.2 h  |
| 2025 | 22.7%         | 1.7 h                       | 10.8 h | 36 h | 44.8 h  |

- **TWAPs.** One placed in a spike refunds only if the spike outlasts its run + the 24 h grace: never
  in 2026; in 2025 only one under ~21 h at the start of the longest spike. Hence "at least a day".
- **Swaps.** One placed in calm gas relays a few minutes later; it refunds only if gas rises in
  between and stays up past the grace. The headroom (gas now × k ≤ fee) starts accepted swaps
  further below the threshold. Share of accepted swaps refunded, relay 5 minutes after placing:

| Headroom k (2026 gas) | Refused   | Grace 1 h | 2 h    | 6 h    | 24 h  |
| --------------------- | --------- | --------- | ------ | ------ | ----- |
| 1                     | 11.3%     | 0.155%    | 0.092% | 0.019% | 0     |
| **1.2 (shipped)**     | **14.0%** | 0.074%    | 0.041% | 0.006% | **0** |
| 1.5                   | 17.8%     | 0.033%    | 0.016% | 0.001% | 0     |

2025 gas at k = 1.2: refused 27.1% of the time; refunded 0.0027% with a 24 h grace.

## 4. Price moves vs gas

| Leg                      | Priced                                               | Checked                                                                | If the price moves against the user                                           |
| ------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Asset → WETH (Hydration) | ICE intent                                           | ICE resolution                                                         | ICE does not resolve, so no forward, no order, nothing bridged ✅             |
| ETH → destination (NEAR) | at dispatch: `outPerIn` (`IntentDispatcher.sol:203`) | the router's swap, minutes to hours later (`BelowFloor`, `lib.rs:898`) | no fill and no loss; the ETH waits in `A` for the next order or the refund ⚠️ |

Gas is not the only thing that leaves ETH unswapped. Longer relay waits also mean more price drift
before the NEAR swap. **Not measured:** how often `BelowFloor` has happened (the scan has it).

---

## 5. Other chains

### 1Click liquidity (dry quotes from intents balance, 8 Dec)

| Source         | Intents id              | → ZEC | → NEAR | → BTC (nBTC) | Sizes tested                           |
| -------------- | ----------------------- | ----- | ------ | ------------ | -------------------------------------- |
| ETH, Ethereum  | `nep141:eth.omft.near`  | ✅    | ✅     | ✅           | 0.05                                   |
| ETH, Base      | `nep141:base.omft.near` | ✅    | ✅     | ✅           | 0.01, 0.05                             |
| ETH, Arbitrum  | `nep141:arb.omft.near`  | ✅    | ✅     | ✅           | 0.01, 0.05                             |
| ETH, Robinhood | `nep141:hood.omft.near` | ✅    | ✅     | ✅           | 0.01, 0.05                             |
| SOL, Solana    | `nep141:sol.omft.near`  | ✅    | ✅     | ✅           | ≈ 0.01, 0.05, 0.2 ETH ($15, $70, $300) |

**Output at about $70:**

| Source                     | → ZEC            | → NEAR          | → BTC             |
| -------------------------- | ---------------- | --------------- | ----------------- |
| 0.05 ETH (any chain above) | ≈ 0.0939 ($71.5) | ≈ 23.98 ($72.0) | ≈ 0.00151 ($71.9) |
| 1.167 SOL                  | 0.0914 ($69.5)   | 23.16 ($69.5)   | 0.00147 ($69.6)   |

- BTC means `nep141:nbtc.bridge.near`, our route's token. `btc.omft.near` returns "No liquidity available".
- WETH is not a usable source: no NEAR liquidity on any chain, and no BTC at small sizes. The EVM leg has to end in native ETH, which the `wethUnwrap` managers deliver.

### Minimum tranche

The bridge minimums come from 1Click's "try at least" replies for a deposit from the source chain:

| Source         | Bridge minimum                          | ≈ USD     |
| -------------- | --------------------------------------- | --------- |
| ETH, Ethereum  | 0.000035 ETH                            | $0.05     |
| ETH, Base      | below 0.000001 ETH (that amount quoted) | < $0.0015 |
| ETH, Arbitrum  | 0.0000012 ETH                           | $0.0017   |
| ETH, Robinhood | 0.00001 ETH                             | $0.014    |
| SOL, Solana    | 0.00106 SOL                             | $0.06     |

No bridge minimum ever binds. Our own minimums do, and they are the same on every chain:

| Our minimum                                         | Value                  | ≈ USD                            |
| --------------------------------------------------- | ---------------------- | -------------------------------- |
| Relay fee ≤ half of what bridges → tranche ≥ 2× fee | Ethereum ≈ 0.00044 ETH | $0.64 (about 100× less on an L2) |
| nBTC route minimum (swap output)                    | 6,400 sat              | $3.04                            |
| ZEC route minimum (swap output)                     | 0.001 ZEC              | $0.76                            |

### Relay cost per chain (~500k gas, ~1.3 KB calldata)

| Chain        | Typical                     | Worst measured                                                        | How                                                                                             |
| ------------ | --------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 🔴 Ethereum  | 9.1e-5 ETH (base 0.18 gwei) | 0.18 ETH (367 gwei block, last 7 days); p99 block 61 gwei = 0.031 ETH | every block                                                                                     |
| 🟢 Base      | ~3e-6 ETH                   | 4.9e-6 ETH                                                            | `eth_feeHistory` 1 d + 300 sampled blocks over 7 d; L1 data fee ~2e-8 ETH from `GasPriceOracle` |
| 🟢 Arbitrum  | ~1e-5 ETH                   | 2.5e-4 ETH (one 0.50 gwei block)                                      | 300 sampled blocks over 7 d; L1 component ~9.5e-8 ETH from `NodeInterface`                      |
| ⚪ Robinhood | **not measured**            | **not measured**                                                      | —                                                                                               |

The L2 samples are sparse (300 blocks over 7 days), so short spikes may be missing.

### Getting the ETH there: NTT

Our WETH NTT already locks on two chains (`hydration-ntt/ops/tokens/weth/deployment.json`):

| Chain     | Mode    | Manager      | Token              |
| --------- | ------- | ------------ | ------------------ |
| Ethereum  | locking | `wethUnwrap` | WETH `0xC02a…6Cc2` |
| Robinhood | locking | `wethUnwrap` | WETH `0x0Bd7…AD73` |
| Hydration | burning | standard     | WETH asset         |

**Base and Arbitrum.** Each would be added the way Robinhood was: a locking `wethUnwrap` manager over
the chain's canonical WETH, paying out native ETH.

**The constraint: each locking chain pays out only what is locked there.**

- `NttManagerWethUnwrap._unlockTokens` calls `weth.withdraw(amount)` from the manager's own WETH.
- If the manager holds less than the amount, the redeem reverts and the transfer waits until enough is locked.

| Manager              | Locked WETH                                                              |
| -------------------- | ------------------------------------------------------------------------ |
| Ethereum             | 68.5 WETH (8 Dec)                                                        |
| New Base or Arbitrum | starts at 0; holds what users bridge in from that chain, or what we seed |
| Robinhood            | **not measured**                                                         |

An L2 route therefore needs enough locked WETH on that L2 for the orders sent to it.

**The forwarder on an L2.** It works the same way: one per-order POA deposit address from
`deposit_address(account_id, "eth:8453" | "eth:42161")`. No memo is needed, since MEMO is Stellar-only.

---

## 6. Open

- [x] Relay only when cost ≤ fee (relayer, new image).
- [x] Fee level switch in the quoter: `intentsV2.levelMode`, `average` until changed (new image).
- [x] SDK gate and 24 h grace (`xc-intents`, new release).
