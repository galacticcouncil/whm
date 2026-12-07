# Relayer — the relay fee

Every order carries `maxRelayFee`, the ceiling: the most the Ethereum relayer may take for
`processOrder` ([spec.md §5](spec.md#5-ethereum--the-forwarder)). It is fixed when the order is built;
a TWAP fixes it once, when the schedule is set up, for every tranche.

The fee is a **fixed fee per tranche**: the quoter prices it from the week's gas, not the moment's,
and our relayer always claims it whole. Below it we keep the margin; above it we pay the difference
from that margin, within limits. Tranches go out as soon as they arrive, and the user knows the fee
up front.

| | |
| --- | --- |
| Ceiling | 7-day clipped average base fee (floor 0.3 gwei) + tip, × v2 gas × 1.2 |
| Relayer claims | always the whole ceiling |
| Relays when | cost ≤ ceiling; or an honest ceiling, cost ≤ 3× it, and the margin pool covers the loss |
| Otherwise | waits, re-checked every block |
| User pays | the ceiling, whoever relays |

## Quoter (`agents/intent/src/apps/quoter`)

`GET /v2/relay-fee` — Ethereum, native ETH, the gas always modelled, the margin fixed. v1's
`/relay-fee?chain=…&marginBps=…` stays spot-priced, unchanged.

### Gas level

1. Every block's base fee over the last 7 days (50,400 blocks), from `eth_feeHistory`.
2. Reduced to hourly medians (300 blocks each, 168 values) — one busy block says nothing about an hour.
3. Each hour clipped at `SPIKE_FACTOR` (5) × the week's median hour.
4. Averaged: `level = max(FLOOR, clipped average)`.

Clipping keeps a spike from setting the fee. Unclipped, Dec 2026's four hours at ~100 gwei would have
added about 2.4 gwei to the week's average and raised every fee for a week; the relayer does not relay
during those hours either. The floor keeps a very quiet week from pricing a fee that an ordinary hour
exceeds, and is what tells an honest ceiling from a lowball (see [When to relay](#when-to-relay)).

`gas-level.ts` loads the window at start (about 50 calls of 1024 blocks — the quoter's RPC must serve
7-day `eth_feeHistory`; publicnode needs an archive token, MEV Blocker and Flashbots serve it), then
reads the new blocks every 15 min and drops the oldest. `/api/status` shows the level.

### Fee

```
gasPrice = level + tip                           (tip: estimateMaxPriorityFeePerGas now)
ceiling  = gas × gasPrice × 1.2                  (MARGIN_BPS, @whm/common/relay)
```

The margin is the quoter's, not the caller's: the relayer's floor-fee check assumes it, so a caller
choosing a smaller one would price its own orders out of loss cover. It is what fills the pool in the
hours below the level.

`gas` is v2's `processOrder(nttVaa, feeRequested)`: 21,000 + calldata for one VAA (1,284 bytes at 13
signatures) + 472,000 execution, about 510k. Execution measured on mainnet over 48 relays is 446,377,
or 471,377 when the call touches a cold account; the model takes the higher.

On 7 Dec 2026 the level was 0.364 gwei (median hour 0.196): a fee of ≈ 0.00023 ETH. The lowest fee is
the floor's, ≈ 0.00018 ETH; the dispatcher's `maxRelayFee × 2 ≤ bridgeAmount` makes the smallest
tranche twice that.

### Spikes

A spike does not change the fee — it comes from the week — only how soon the first tranches go: the
relayer covers up to 3× the fee from the pool, and past that the tranche waits for the first block gas
allows. So the quoter always quotes, and flags `spike: true` when the base fee now is above
`SPIKE_FACTOR` × the level, for the SDK to warn that the first tranches may be delayed.

The one refusal is `503 { error: "gas history loading" }`, while the 7-day window loads after a start.

### Response

| Field | Meaning |
| --- | --- |
| `feeRequested` | the ceiling to commit as `maxRelayFee` |
| `gasLimit`, `gas` | the modelled gas and its parts |
| `gasPriceWei` | the level plus the tip now |
| `costNativeWei` | `gasLimit × gasPriceWei`, before the margin |
| `marginBps` | the shared margin, 2000 |
| `levelGasPriceWei` | the base fee priced at: the 7-day clipped average, or the floor |
| `spotGasPriceWei` | the base fee now, for reference |
| `basis` | `average` or `floor` |
| `spike` | the base fee now is above `SPIKE_FACTOR` × the level: the first tranches may wait |

## Relayer (`agents/relayer/src/apps/intent-v2`)

### Claim

`processOrder(vaa, maxRelayFee)` — always the whole ceiling.

### When to relay

For each order, from its settlement VAA:

```
gas  = estimateContractGas(processOrder(vaa, ceiling))     (also simulates: a revert surfaces here)
cost = gas × (latest base fee + tip)                        (what the transaction pays, not maxFeePerGas)
```

`limits.ts`, then `pool.ts`:

1. `cost ≤ ceiling` → relay; `ceiling − cost` is margin.
2. `ceiling < floorFee(gas)` → wait. `floorFee = gas × FLOOR × 1.2` is the lowest ceiling our quoter
   returns (`@whm/common/relay`, shared by both sides), so anything below was not priced by it — a
   caller that skipped the SDK. It still goes whenever `cost ≤ ceiling`, never at a loss.
3. `cost > MAX_COST_MULTIPLE (3) × ceiling` → wait. The loss on one tranche is at most twice its fee.
4. The margin pool reserves `cost − ceiling` → relay at a loss; if it cannot, wait.

### Margin pool

```
pool = INITIAL_POOL (0.02 ETH) + Σ (fee − gasUsed × effectiveGasPrice)   over our relays since POOL_FROM_BLOCK
```

Read from chain — our `RelayFeePaid` logs and their receipts — at start, then only the new blocks each
time a loss is considered. A restart loses nothing and every number is a real one. A loss is reserved
until its relay's log is read, so several relays in one spike cannot spend the same margin. When the
pool cannot cover an order, the `margin pool empty` alert fires and the order waits like any other.

`INITIAL_POOL` is the share of the relayer's funding set aside for launching into a busy week, before
any margin has been earned. Known gap: a transaction of ours that reverts has no log, so its
reservation stays until a restart — erring towards a smaller pool.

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
| `waiting on gas` | waited an hour; says why: below the floor fee, over 3×, or the pool |
| `margin pool empty` | the pool could not cover an order's loss |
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
owner-set up to a day). After it anyone may process the order and claim the whole ceiling. The user
pays the ceiling either way, so an outside relayer costs the user nothing extra. Ours relays inside its
hour unless an order waits, and then gas is too high for anyone to relay it at a profit.

A tranche relayed late is not lost: once its order's price expires (`price_validity`, a day), a later
tranche sweeps its ETH (`maxFillMultiplier`), or the deadline refunds it.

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
spot (p90 ≈ 30×) — the clipped average with the margin pool covers the same weeks at a fraction.

Base fee only: the tip is left out, and at ~0.1 gwei it can be a large share of the cost (the quoter's
gas price includes it). Resolution is one window (~3.4 h).

## Backtest

Every block's base fee from 1 Jan 2025 (block 21525000) to 7 Dec 2026, 5.05M blocks. Synthetic flow
of about 6.7 tranches a day: a TWAP every 30 h (1, 3, 7 or 14 days, 6 tranches) and two single swaps a
day, each fee from the level when scheduled. The relayer's decision and pool run every block, with
~497k gas and a 0.01 gwei tip; honest quotes only, and our relayer always up.

**Launching on 1 Jan 2026** (floor 0.3 gwei, spike 5, 3×, pool 0.02 ETH, 7 days, 20%), by quarter:

| Quarter | Tranches | Relayed at once | Waited > 1 h | Longest wait | Avg fee, ETH | Margin, ETH | Losses, ETH | Pool low, ETH |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026 Q1 | 600 | 97.8% | 5 | 3.4 h | 0.000191 | 0.080 | 0.008 | 0.020 |
| 2026 Q2 | 622 | 94.2% | 14 | 5.6 h | 0.000242 | 0.072 | 0.026 | 0.092 |
| 2026 Q3 | 624 | 96.6% | 3 | 2.5 h | 0.000191 | 0.076 | 0.011 | 0.138 |
| 2026 Q4 | 382 | 95.3% | 8 | 6 h | 0.000191 | 0.044 | 0.011 | 0.203 |

No tranche waited a day; 30 of 2,228 (1.3%) outlasted the exclusive window. The pool never fell below
its start and ended at 0.236 ETH: this year the fee mostly sits at the floor, above the hours it is
spent in.

**Variations**, same launch:

| Change | Waited > 1 h | Longest | Avg fee, ETH | Pool at end, ETH |
| --- | --- | --- | --- | --- |
| — (as above) | 30 | 6 h | 0.000205 | 0.236 |
| floor 0.2 gwei | 39 | 6.4 h | lower (min 0.000129) | 0.136 |
| 5× instead of 3× | 14 | 4 h | 0.000205 | 0.210 |
| margin 10% | 36 | 6.1 h | 0.000188 | 0.202 |
| margin 0% | 38 | 6.3 h | 0.000171 | 0.169 |
| 14-day window | 32 | 6.2 h | — | 0.230 |
| initial pool 0.01 ETH | 30 | 6 h | — | 0.226 |

The initial pool never binds in this year's gas, and 14 days changes little.

**Launching on 1 Jan 2025**, into 1–30 gwei and frequent spikes: the pool hit zero on 19 Jan, two
tranches waited over a day (the longest 35 h), then margins rebuilt it — 0.92 ETH by Dec 2026, with
1.29 ETH of margin against 0.38 of losses over the two years. Only a return to 2025's gas makes the
initial pool matter.

**Bursty flow** — TWAPs only ever scheduled in weeks priced at the floor, from Jan 2025: the pool's low
was 0.0165 ETH, no tranche waited a day, longest 7.3 h. (Run with quotes held back during spikes, as
an earlier draft of the quoter did.)

The constants stand as set. The levers, if the pool grows faster than wanted: a lower floor (cheaper
fees, a few more waits past the window), then the margin.

## Before shipping

1. **Set `POOL_FROM_BLOCK`** to the deploy's block.
2. **SDK** (`xc-intents/src/quote/relayFee.ts`): call `/v2/relay-fee`, show the fee as fixed per
   tranche, warn on `spike`, retry the loading 503. Ships with the quoter.
3. **Roll out** relayer first (it works with any ceiling), then the quoter, then the SDK.
