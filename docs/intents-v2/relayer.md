# Relayer — the relay fee ceiling

Every order carries `maxRelayFee`: the most the Ethereum relayer may take for `processOrder`
([spec.md §5](spec.md#5-ethereum--the-forwarder)). It is fixed when the order is built — for a TWAP,
once, when the schedule is set up, for every tranche. If gas on Ethereum later costs more than the
ceiling, no one relays that tranche at a profit. This note covers how the ceiling is priced, what the
relayer does above it, what Ethereum's base fee has done since Dencun, and the changes it suggests.

## How the ceiling is priced

The SDK asks the quoter's `GET /relay-fee` with `marginBps=2000`. The quoter
(`agents/intent/src/apps/quoter/routes.ts`) answers

```
ceiling = gas limit × gas price now × (1 + 20%)
```

— the spot gas price at the moment the user schedules. A TWAP that starts in a quiet hour carries a
quiet-hour ceiling for all its tranches.

The ceiling also sizes the order: the dispatcher needs what bridges to cover `minOrderAmount +
maxRelayFee` and twice the ceiling, so a larger ceiling raises the smallest tranche the SDK allows.

## What the relayer does above it

The intent-v2 relayer (`agents/relayer/src/apps/intent-v2`) measures the real cost of
`processOrder` and claims that, never more than the ceiling (`FeeExceedsCeiling`). When the real cost
is above the ceiling it retries with backoff — 2, 4, … 64 min, then 70 min a time, `RETRIES = 26`,
about 24 hours: the order's price window. It alerts the intents channel once an order has waited an
hour (gas above its ceiling, or `processOrder` reverting), and with `@here` after the last attempt:
the job then fails and the order's ETH waits in the forwarder until someone processes it by hand.

The forwarder gives authorized relayers `exclusiveWindow` from the VAA's time (an hour at deploy,
owner-set up to a day). After it anyone may process the order and claim the **whole** ceiling. So the
ceiling is what the user pays in the worst case, not only a cap.

A tranche relayed late is not lost: once its order's price expires (`price_validity`, a day), a later
tranche sweeps its ETH (`maxFillMultiplier`), or the deadline refunds it. The user gets a refund where
a swap was due.

## Ethereum's base fee since Dencun

Every block from 13 Mar 2024 (block 19426587) to 30 Nov 2026, read as `eth_feeHistory` windows of 1024
blocks (~3.4 h each, 6934 windows).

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

**Stuck tranches.** A TWAP starts every ~10 h across the period, its ceiling fixed at the start; a
tranche in each window of the TWAP is stuck if every window's lowest base fee during the relayer's
retries is above the ceiling. Share stuck, by TWAP length:

| Ceiling           | Retries 8 h: 1d / 3d / 7d / 14d | Retries 24 h (now): 1d / 3d / 7d / 14d | Worst TWAP, 8 h / 24 h |
| ----------------- | ------------------------------- | -------------------------------------- | ---------------------- |
| spot × 1.2 (now)  | 2.79% / 5.97% / 8.15% / 9.89%   | 0.80% / 2.67% / 4.25% / 5.74%          | 93% / 93%              |
| spot × 2          | 0.65% / 1.74% / 2.83% / 3.83%   | 0.09% / 0.51% / 1.14% / 1.81%          | 83% / 81%              |
| spot × 3          | 0.18% / 0.65% / 1.23% / 1.73%   | 0.01% / 0.20% / 0.46% / 0.72%          | 77% / 76%              |
| 7-day high × 1.2  | 0.01% / 0.06% / 0.13% / 0.20%   | 0 / 0 / 0 / ≤0.001%                    | 14% / 2%               |
| 30-day high × 1.2 | 0 / 0 / 0.02% / 0.03%           | 0 / 0 / 0 / 0                          | 6% / 0                 |

Retrying 36 h instead of 24 changes nothing at a trailing-high ceiling (all 0) and little at spot.

"Worst TWAP" is the largest share of one TWAP's tranches stuck. Under the current ceiling the worst
ones start in a quiet hour: 88% of a 1-day TWAP from 4 Sep 2024, 91% of a 3-day from 6 Dec 2025, 92%
of a 7-day from 28 Mar 2026, 93% of a 14-day from 17 Sep 2024. Multiplying spot barely helps there;
pricing from a trailing high does.

**What a trailing high costs.** The 7-day high is typically 6–7× the spot price (p90 ≈ 30×), the
30-day high ≈ 18–24× (p90 > 100×). The ceiling, the smallest tranche, and the worst-case fee to a
relayer outside the exclusive window grow by as much.

**Caveats.** Base fee only: the priority tip is left out, and at ~0.1 gwei it can be a large share of
the real cost (the quoter's gas price includes it). A window's lowest base fee is taken as reachable,
while the relayer looks once every 70 min, so the stuck shares are a little optimistic. Resolution is
one window (~3.4 h).

## Changes this suggests

1. **Quoter:** price the ceiling at `max(spot, 7-day high) × 1.2`, from gas prices the quoter samples
   itself, plus a floor in gwei so a quiet week cannot price it near zero.
2. **Exclusive window:** a longer window keeps a trailing-high ceiling from being claimed whole by an
   outside relayer while ours waits for a dip. Owner-set, at most a day.

With 1 and the relayer's 24 h of retries, no tranche would have been stuck since Dencun.
