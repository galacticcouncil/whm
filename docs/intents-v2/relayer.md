# Relayer — the relay fee

Every order carries `maxRelayFee`, the ceiling: the most the Ethereum relayer may take for
`processOrder` ([spec.md §5](spec.md#5-ethereum--the-forwarder)). It is fixed when the order is built;
a TWAP fixes it once, when the schedule is set up, for every tranche.

The fee is a **ceiling per tranche**: the quoter prices it from the week's gas, not the moment's. A
tranche is relayed only while the ceiling covers its gas, so no relay runs at a loss; in a spike the
tranche waits for gas to drop. Our relayer claims the gas with a 30% margin, at most the ceiling, and
the forwarder sends the rest on into the user's swap. The user knows the fee up front,
and the SDK refuses orders that a spike could push past their deadline.

| | |
| --- | --- |
| Ceiling | 7-day level base fee (floor 0.3 gwei) + tip, × v2 gas × 1.2 |
| Relayer claims | cost × 1.125 × 1.3, at most the ceiling |
| Relays when | cost ≤ ceiling |
| Otherwise | waits, re-checked every block |
| User pays | our claim; the whole ceiling to a relayer outside the exclusive window |

## Quoter (`agents/intent/src/apps/quoter`)

`GET /v2/relay-fee` — Ethereum, native ETH, the gas always modelled, the margin fixed. v1's
`/relay-fee?chain=…&marginBps=…` stays spot-priced, unchanged.

### Gas level

1. Every block's base fee over the last 7 days (50,400 blocks), from `eth_feeHistory`.
2. Reduced to hourly medians (300 blocks each, 168 values) — one busy block says nothing about an hour.
3. Reduced to one value by `intentsV2.levelMode` (quoter `config.ts`):
   - `average` (the default): each hour clipped at `SPIKE_FACTOR` (5) × the week's median hour, then
     averaged;
   - `p75` / `p90`: the 75th / 90th percentile of the hours, unclipped — a higher fee, fewer waits.
4. `level = max(FLOOR, that value)`.

Clipping keeps a spike from setting the fee. Unclipped, Dec 2026's four hours at ~100 gwei would have
added about 2.4 gwei to the week's average and raised every fee for a week; the relayer does not relay
during those hours either. The floor keeps a very quiet week from pricing a fee that an ordinary hour
exceeds.

`gas-level.ts` loads the window at start (about 50 calls of 1024 blocks — the quoter's RPC must serve
7-day `eth_feeHistory`; publicnode needs an archive token, MEV Blocker and Flashbots serve it), then
reads the new blocks every 15 min and drops the oldest. `/api/status` shows the level.

### Fee

```
gasPrice = level + tip                           (tip: estimateMaxPriorityFeePerGas now)
ceiling  = gas × gasPrice × 1.2                  (intentsV2.marginBps, quoter config.ts)
```

The margin is the quoter's, not the caller's, the same on every quote. It is the relayer's earnings
and the room above the level a relay still fits in: a tranche relays while the base fee is at most
about 1.2 × the level.

`gas` is v2's `processOrder(nttVaa, feeRequested)`: 21,000 + calldata for one VAA (1,284 bytes at 13
signatures) + 472,000 execution, about 510k. Execution measured on mainnet over 48 relays is 446,377,
or 471,377 when the call touches a cold account; the model takes the higher.

On 7 Dec 2026 the level was 0.364 gwei (median hour 0.196): a fee of ≈ 0.00023 ETH. The lowest fee is
the floor's, ≈ 0.00018 ETH; the dispatcher's `maxRelayFee × 2 ≤ bridgeAmount` makes the smallest
tranche twice that.

### Spikes

A spike does not change the fee — it comes from the week — only how soon tranches go: a tranche
whose relay costs more than its fee waits for the first block gas allows. The quoter always quotes;
the SDK decides from the response whether an order would wait (`xc-intents` `relayFeeQuote`):

```
relayNow = gasLimit × (spotGasPriceWei + tip) × 1.2 ≤ feeRequested     tip = gasPriceWei − levelGasPriceWei
```

While `relayNow` is false the SDK refuses a swap, and a TWAP running under a day (`GasSpike`). The
1.2 headroom is room for gas to rise between placing an order and its relay. Its terms last a day past
the ICE deadline or the last tranche — the router's order price, `price_validity`, is a day too — so a
relay that waits out a spike still swaps; only one landing after the deadline is refunded.

The one refusal is `503 { error: "gas history loading" }`, while the 7-day window loads after a start.

### Response

| Field | Meaning |
| --- | --- |
| `feeRequested` | the ceiling to commit as `maxRelayFee` |
| `gasLimit`, `gas` | the modelled gas and its parts |
| `gasPriceWei` | the level plus the tip now |
| `costNativeWei` | `gasLimit × gasPriceWei`, before the margin |
| `marginBps` | the shared margin, 2000 |
| `levelGasPriceWei` | the base fee priced at: the 7-day level, or the floor |
| `spotGasPriceWei` | the base fee now, for reference |
| `basis` | `average`, `p75`, `p90` (the mode), or `floor` |
| `spike` | the base fee now is above `SPIKE_FACTOR` × the level; the SDK uses `relayNow` instead |

## Relayer (`agents/relayer/src/apps/intent-v2`)

### Claim

`processOrder(vaa, fee)` with `fee = min(ceiling, cost × BLOCK_RISE × (1 + RELAY_MARGIN))`
(`claimOf`, `utils.ts`):

- `cost` — the relay's measured gas × (latest base fee + tip), as below;
- `BLOCK_RISE_BPS` 11,250 — the base fee rises at most 12.5% a block, so a relay landing a block
  after the decision still covers its gas;
- `RELAY_MARGIN_BPS` 3,000 — our margin.

The forwarder pays the relayer `fee` and forwards `amount − fee` to the user's deposit, so what we do
not claim buys destination asset. At 7 Dec gas (cost ≈ 0.000049 ETH, ceiling ≈ 0.000238) the claim is
≈ 0.000072 and ≈ 0.000166 goes on to the user. Near the ceiling the claim is the ceiling and the
margin shrinks towards zero.

### When to relay

For each order, from its settlement VAA:

```
gas  = estimateContractGas(processOrder(vaa, ceiling))     (also simulates: a revert surfaces here)
cost = gas × (latest base fee + tip)                        (what the transaction pays, not maxFeePerGas)
```

`cost ≤ ceiling` → relay, `ceiling − cost` is margin; otherwise wait. Nothing else: a relay never
runs at a loss on purpose, whoever priced the ceiling.

### Margin pool

```
pool = INITIAL_POOL (0.02 ETH) + Σ (fee − gasUsed × effectiveGasPrice)   over our relays since POOL_FROM_BLOCK
```

A counter for the daily status, read from chain — our `RelayFeePaid` logs and their receipts — at
start and at each status. A restart loses nothing and every number is a real one. Its losses are only
gas that rose between the decision, priced at the latest block, and the block the relay landed in.

### Waiting

An order that waits on gas goes to the watcher (`watch.ts`): every block (~12 s) it prices gas once,
re-runs the decision for each waiting order with its measured gas, and relays the first block one
passes. Spikes rise and fall within minutes — the base fee moves at most 12.5% a block, so 0.2 → 189
gwei takes ~12 min and back down ~10 min — and busy hours swing around a level; a once-an-hour look
misses those dips.

The engine's job stays the record: it also retries on its own backoff (2, 4 … 64 min, then 70 min a
time, `RETRIES = 26`, about a day) and re-registers the order with the watcher on each attempt — after
a restart, the next attempt brings it back. An order submitted in the last 10 min is not submitted
again. An order that reverts as not deliverable (the inbound rate limit) waits on the backoff alone.

### Alerts

| Alert | When |
| --- | --- |
| `waiting on gas` | waited an hour: gas costs more than the ceiling |
| `not deliverable` | `processOrder` reverts an hour after the VAA |
| `gave up` | the last retry failed; the ETH waits in the forwarder until someone processes it |

### Daily status

Once a day at 08:00 UTC (`STATUS_HOUR_UTC`), a green `daily status`: the pool and what it has earned
since its start block, the last 24 h's relays with their margin and losses, orders other relayers
took, orders waiting now, and the wallet with how many relays it pays for at today's gas. A restart
never posts it: the day is claimed in the engine's Redis (`intent-v2-relayer:status:{day}`, kept 3
days), so a restart after the report posts nothing until tomorrow, and one after a missed report posts
it once on start.

## Exclusive window

The forwarder gives authorized relayers `exclusiveWindow` from the VAA's time (an hour at deploy,
owner-set up to a day). After it anyone may process the order and claim the whole ceiling. Ours
relays inside its hour unless an order waits, and then gas is too high for anyone to relay it at a
profit.

A tranche relayed late is not lost: it swaps until its order's price expires (`price_validity`, a
day) or the terms' deadline, whichever is first; after that a later tranche sweeps its ETH
(`maxFillMultiplier`), or, past the deadline, it is refunded.

## Ethereum's base fee since Dencun

Why the fee is priced from a week, not the moment. Every block from 13 Mar 2024 (block 19426587) to
30 Nov 2026, read as `eth_feeHistory` windows of 1024 blocks (~3.4 h each, 6934 windows).

**Level** — window medians, gwei:

| Quarter | Median | p90   | p99   | Highest window |
| ------- | ------ | ----- | ----- | -------------- |
| 2024 Q1 | 27.78  | 47.66 | 64.99 | 67.99          |
| 2024 Q2 | 7.87   | 20.53 | 44.57 | 167.14         |
| 2024 Q3 | 2.65   | 12.77 | 27.70 | 121.09         |
| 2024 Q4 | 10.39  | 25.48 | 44.38 | 81.37          |
| 2025 Q1 | 1.09   | 11.12 | 33.62 | 113.85         |
| 2025 Q2 | 0.80   | 3.60  | 9.61  | 19.16          |
| 2025 Q3 | 0.37   | 2.33  | 7.71  | 11.18          |
| 2025 Q4 | 0.11   | 0.73  | 2.76  | 30.06          |
| 2026 Q1 | 0.06   | 0.24  | 1.10  | 5.64           |
| 2026 Q2 | 0.16   | 0.64  | 2.13  | 8.12           |
| 2026 Q3 | 0.09   | 0.26  | 1.91  | 2.94           |
| 2026 Q4 | 0.09   | 0.38  | 2.18  | 29.18          |

**Spikes are short.** The longest stretch in which even each window's lowest base fee stayed above
k × the previous 7 days' median:

| k    | Longest | When     |
| ---- | ------- | -------- |
| 1.2× | 72 h    | Dec 2025 |
| 2×   | 65 h    | Dec 2025 |
| 3×   | 45 h    | Dec 2025 |
| 5×   | 24 h    | Dec 2025 |

A sustained multi-day rise of 5× did not happen; what did happen is a ceiling priced in a dip.

**A ceiling priced at spot stalls.** A TWAP started every ~10 h across the period, its ceiling fixed
at the start; a tranche is stuck if every window's lowest base fee over 24 h of retries is above the
ceiling. Share stuck, by TWAP length:

| Ceiling           | 1d / 3d / 7d / 14d            | Worst TWAP |
| ----------------- | ----------------------------- | ---------- |
| spot × 1.2        | 0.80% / 2.67% / 4.25% / 5.74% | 93%        |
| spot × 3          | 0.01% / 0.20% / 0.46% / 0.72% | 76%        |
| 7-day high × 1.2  | 0 / 0 / 0 / ≤0.001%           | 2%         |

The worst TWAPs start in a quiet hour: 88% of a 1-day TWAP from 4 Sep 2024, 93% of a 14-day from
17 Sep 2024. Multiplying spot barely helps; pricing from the week does. A 7-day *high* would cost 6–7×
spot (p90 ≈ 30×) — the clipped average covers the same weeks at a fraction, its tranches waiting out
the spikes.

Base fee only: the tip is left out, and at ~0.1 gwei it can be a large share of the cost (the quoter's
gas price includes it). Resolution is one window (~3.4 h).

## Backtest

Every block's base fee from 1 Jan 2025 (block 21525000) to 7 Dec 2026, 5.05M blocks. A tranche starts
at every hour, its fee fixed then; it relays at the first block whose base fee fits it. 500k gas, base
fee only (the tip measured ~1,000 wei). The full comparison with the earlier loss-covering rule is in
[relay-rework.md](relay-rework.md).

| Gas | Level | Avg fee, ETH | At once | > 1 h | > 6 h | > 24 h | Net per 1,000 tranches, ETH |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026 | `average` | 0.000195 | 87.9% | 5.35% | 1.18% | 0.01% | +0.118 |
| 2026 | `p75` | 0.000213 | 89.0% | 4.59% | 0.90% | 0.01% | +0.132 |
| 2026 | `p90` | 0.000326 | 93.1% | 2.43% | 0.27% | 0.01% | +0.230 |
| 2025 | `average` | 0.00094 | 77.5% | 13.6% | 4.74% | 0.72% | +0.420 |
| 2025 | `p75` | 0.00120 | 81.7% | 10.1% | 2.90% | 0.41% | +0.620 |
| 2025 | `p90` | 0.00219 | 92.0% | 3.15% | 0.41% | 0 | +1.495 |

No relay at a loss in any row. In 2026 the floor set the level most of the time.

**Spikes**, sampled every 5 minutes with `average`: how often gas is above the fee, and from such a
moment, how long until it fits again:

| Gas | Above the fee | p50 | p90 | p99 | Longest |
| --- | --- | --- | --- | --- | --- |
| 2026 | 11.3% | 45 min | 5.6 h | 16 h | 24.2 h |
| 2025 | 22.7% | 1.7 h | 10.8 h | 36 h | 44.8 h |

With the ×1.2 headroom the SDK refuses 14.0% of the time (2026) and 27.1% (2025). A TWAP of a day or
more placed in a spike refunds only if the spike outlasts its run plus the day's grace: never in 2026;
in 2025 only a TWAP under ~21 h at the start of the longest spike.

A swap the gate lets through relays 5 minutes later at the earliest; it refunds only if it cannot
relay within the grace. Share of accepted swaps refunded, 2026 gas:

| Headroom | Refused | Grace 1 h | 2 h | 6 h | 24 h |
| --- | --- | --- | --- | --- | --- |
| none | 11.3% | 0.155% | 0.092% | 0.019% | 0 |
| ×1.2 (shipped) | 14.0% | 0.074% | 0.041% | 0.006% | 0 |
| ×1.5 | 17.8% | 0.033% | 0.016% | 0.001% | 0 |

2025 gas at ×1.2 and a 24 h grace: 0.0027%.

## Before shipping

1. **Roll out** the relayer first (it works with any ceiling), then the quoter, then the SDK
   (`xc-intents`: `relayFeeQuote` and the `GasSpike` gate, the 24 h grace).
