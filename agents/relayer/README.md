# relayer

Wormhole VAA relayer. Watches guardian-signed VAAs over a Spy stream and submits them to the
contract that consumes them, with Redis-backed retries and missed-VAA recovery from
[`@wormhole-foundation/relayer-engine`](https://github.com/wormhole-foundation/relayer-engine).

## Apps

One app per process, one process per container. Each is its own entry point —
`dist/<app>/app.js` — so nothing is selected at runtime and there is no way to end up running the
wrong one. Each keeps its own engine app and its own Redis namespace.

### `ntt`

Redeems NTT transfers **into Hydration** from Ethereum, Base, Solana, and Sui. Watches the eleven
deployed origin transceivers ([routes.ts](src/apps/ntt/routes.ts)) and submits each transfer VAA to
that route's Hydration transceiver.

### `ntt-near`

Completes UTXO withdrawals **from Hydration on NEAR** ([withdraw](../../docs/near-utxo/withdraw/spec.md)).
Each coin's emitter settles over NTT to the account its destination address derives and logs that
account beside it; this calls `complete(vaa, account)` on the coin's NEAR manager for it. Nobody holds
a key for a derived account, so somebody has to.

Same shape as `intent`: only the settlement is subscribed to, and the account is read from the source
transaction's `WithdrawRequested` (its indexed `sequence` and `nearAccount`), since a NEAR transfer
names its recipient as `sha256(account_id)`. A settlement without one is a raw transfer and is
skipped. One route per coin in [routes.ts](src/apps/ntt-near/routes.ts) — ZEC today; the app refuses
to run on a blank one. Signs on NEAR with `NEAR_ACCOUNT_ID` / `NEAR_PRIVKEY`; each `complete`
attaches 0.01 NEAR, the unused part refunded.

### `oracle`

Relays oracle price and rate VAAs **into Hydration**. Each source chain has its own OracleReceiver
deployment ([routes.ts](src/apps/oracle/routes.ts)); a VAA goes to the receiver for its source, which
verifies the emitter and writes the price in one call.

### `oracle-robinhood`

Relays oracle price VAAs **from Hydration to Robinhood Chain** — today the HDX price, the EMA
oracle precompile published by Hydration's OracleEmitter. Same shape as `oracle`, other direction:
each source has its own OracleReceiver on Robinhood ([routes.ts](src/apps/oracle-robinhood/routes.ts)),
and the wallet pays gas in ETH there. Subscribes through `onEmitter`, because the engine's SDK
predates Hydration (chain 73).

### `intent`

Relays intents **from Hydration to Ethereum**. Hydration settles WETH over NTT and publishes a
forwarding instruction beside it; this pairs the two and calls
`IntentReceiver.processOrder(nttVaa, instructionVaa, feeRequested)`, which delivers the settlement,
forwards it to the order's `depositAddress`, and reimburses the caller. The fee is measured, not
forecast — `estimateContractGas` on the real call at the order's own ceiling, priced at
`maxFeePerGas` — and is retried with backoff while it exceeds the order's `maxRelayFee`.

Only the settlement is subscribed to — the instruction is derived from the source transaction on
demand, so there is no pairing state to lose across restarts.

Its three addresses live in [routes.ts](src/apps/intent/routes.ts); the app validates them at
startup and refuses to run on a blank or malformed one.

### `intent-v2`

Relays intents v2 orders **from Hydration to Ethereum** ([spec](../../docs/intents-v2/spec.md)).
The `IntentDispatcher` bridges WETH to the `IntentForwarder` over NTT with the forwarding instruction
in the transfer's own payload, so one VAA carries everything: this calls
`IntentForwarder.processOrder(nttVaa, feeRequested)`, which delivers the settlement, pays the fee and
forwards the rest to the order's deposit address — a standing 1Click pass-through to its NEAR account.

It subscribes to the same WETH transceiver as `intent` and picks out orders by the transfer itself —
sent by the dispatcher, to the forwarder — so the two apps never act on each other's settlements.
Nothing is paired and the source transaction is never read, so an order goes out the moment the spy
delivers it: the router prices an order for minutes, not hours. The fee is measured as in `intent`.

There is no age cap: the ETH has to reach the NEAR account even after its order's price expired, as
the next order or the refund spends it from there. Retries run about eight hours. Its addresses live
in [routes.ts](src/apps/intent-v2/routes.ts) — the dispatcher and forwarder ship blank until the
`intents-v2` migration deploys them; at startup it refuses a blank route and a forwarder pinning
another dispatcher, and warns when its key is not an authorized relayer. Set `FROM_SEQ_HYDRATION` to
the transceiver's sequence at the dispatcher's deploy before the first run.

### `basejump`

Relays Basejump fast-path VAAs **into Hydration**. A source `BasejumpEmitter` publishes a net payout
instruction beside each NTT settlement; this submits it to that corridor's `BasejumpReceiver`
([routes.ts](src/apps/basejump/routes.ts)), which verifies the emitter and pays the recipient out of
the shared landing pool in one call. The settlement leg is the `ntt` app's — this one only carries
the payout.

A landing revert unwinds the VAA, so a retry is always safe; a pool shortfall queues instead of
reverting, so the only failures are transient and the retry budget is sized in hours. Latency is the
point, so it does not wait on Wormholescan for the source tx hash.

**Queued payouts.** When the landing's float is short, the payout queues instead of paying. The app
then pays it from the same wallet ([payouts.ts](src/apps/basejump/payouts.ts)): after each delivery
and every `QUEUED_PAYOUT_POLL_SECONDS`, it reads the queue head, the head's amount and the pool's
balance of that asset, and calls `fulfillPending()` only when the pool covers it and a simulation
passes. That call takes no arguments and pays the head to the recipient stored on chain. The landing
is read from each route's receiver, not configured.

**Parking.** When the pool covers the head but the `fulfillPending` simulation reverts
`DispatchFailed` (the runtime refuses the transfer itself, e.g. an amount below the asset's
existential deposit to an empty account), the keeper simulates and sends `parkPending()` instead.
It also takes no arguments: it pays the head if its dispatch succeeds (fixed gas stipend), otherwise
moves it to `parkedTransfers`, still reserved, and advances the head; it refuses an unfunded head
([BasejumpLanding.sol](../../contracts/src/basejump/BasejumpLanding.sol)). The keeper checks the
pool before it and never parks an unfunded head. A park ends the run. These two are the only calls
this adds. **A parked payout needs a human:** the keeper never calls `fulfillParked(id)`; anyone
can, once the cause is fixed (e.g. the recipient's account is funded), with
`contracts/scripts/basejump-landing/fulfillPending.ts --proxy <landing> --fulfill-parked <id>`
([script](../../contracts/scripts/basejump-landing/fulfillPending.ts)). On a landing without
`parkPending` the simulation reverts and the keeper sends nothing for that head.

After a `fulfillPending` whose own receipt shows success, the same run continues with the new head,
so a funded backlog clears in one run rather than one payout per poll, up to
`QUEUED_PAYOUT_MAX_PER_RUN` payouts per round (a poke arriving mid-round starts the next round at once; default 10, integer 1 to 100, validated at startup; the rest
waits for the next poll). Any other outcome (pool short, simulated revert, revert on chain, no
receipt, replaced transaction, a stale head read, a `parkPending` sent) ends the run exactly as before.

While the pool is short or the simulation reverts (other than a parkable `DispatchFailed`), nothing
is sent for the head. Every entry below the head, from id 0 in each process, is read back from
`parkedTransfers` at one **finalized** block whose `pendingHead` is past it (up to 100 per poll);
the head and the entry's words are read at that same block. Sends and dry runs stay at the latest
block. Reading at the finalized head means a block that is later retracted can never produce
"paid", at the cost of a delay: an all-clear or a park alert comes about 16-19 blocks (about 2 min)
after the head moves (finalized lagged latest by 16 and 19 blocks, measured 2026-11-09 on
rpc.hydradx.cloud). The keeper's own park is alerted at a finalized block at or after its
receipt's: at once when the finalized head has already reached that block, else by the scan. While
the finalized head (or an entry) cannot be read, nothing is read back: no park alert, the keeper's
own included, and no all-clear, until the scan resumes. That stall is itself alerted once after
`QUEUED_PAYOUT_SCAN_STALL_MINUTES` (default 15, an integer from 5 to 1440; it must stay well above
the finalized lag). The stall state is in process memory: a crash loop that restarts faster than
the stall time posts nothing (the restarts are the signal), and a process restarted after a stall
WARN posts the park alert once it reads the entry, but no "resumed" OK for the old WARN. The entry is read from the landing's storage, not
through the getter: the three words at
`keccak256(abi.encode(id, 8)) + 0, 1, 2` (`parkedTransfers` is storage slot 8; source asset, amount,
recipient), so the answer is the same on every implementation, including one rolled back to before
the park upgrade after an entry was parked. All three words zero is empty (paid); any non-zero word
is parked. Any failed read (the block, the head, or any word) counts as not read, and the same id
is read again on the next poll. Bound: "empty means paid" holds while (1) the read is on the
canonical chain (the finalized head), (2) slot 8 stays `parkedTransfers` with its (source asset,
amount, recipient) word order (pinned by `testParkedEntryStorageLayoutForTheKeeper`), and (3) only
a payment clears an entry, as in every landing implementation so far; an implementation that
cleared an entry without paying it would read as paid. An entry whose three words are all zero
reads as empty; its amount is 0. A parked entry with source asset 0 can never be paid
(`fulfillParked` reverts `NotParked` for it), and the keeper keeps it as parked.
Alerts, with
`T` = `QUEUED_PAYOUT_ALERT_MINUTES` (default 30):

| Alert | Trigger | First post | Repeat | Clear |
| --- | --- | --- | --- | --- |
| Head `waiting` (`WARN ... head-blocking for N min`) | the same entry is at the head while the pool is short, the simulation reverts (`parkPending`'s too, when tried), or the keeper's sent call has no receipt | when it has been at the head for `T`, counted from when this process first saw it there | never for that entry | when the head moves past it: `OK ... paid` once its `parkedTransfers` slot reads empty at a finalized block past it (at once if already read, else from the scan, about 19 blocks later); nothing while it is not read (a failed read is retried each poll and never yields `paid`); nothing if it was parked (the parked alert instead) |
| Head `reverting` (`WARN ... head-blocking for N min`) | 3 of the keeper's calls for that entry simulated clean, then reverted on chain; no clock | at the 3rd revert | never for that entry; sending for it pauses `T`, then `2T`, `4T` ... up to 6 h (or `T` if longer), each time 3 more calls revert | as for `waiting` |
| Parked (`WARN ... parked on landing`) | an entry is found in `parkedTransfers` at a finalized block: for the keeper's own successful `parkPending`, at a finalized block at or after its receipt's, or (anyone's park, or its own when the finalized head had not reached the receipt yet) when the scan reads it back below the head; the message gives the amount, the recipient, the head at the read (scan only), and for its own park the transaction and the pool balance it saw | when read: about 16-19 blocks after the park, later while the parked check is stalled | never for that entry in this process | never: nothing posts when `fulfillParked` pays it, and the keeper never calls `fulfillParked`. Recovery: `fulfillPending.ts --fulfill-parked <id>` (above) |
| Parked, at startup (same message) | an entry still in `parkedTransfers` when a new process reads from id 0 | at its first read in that process | never for that entry in this process | as for Parked |
| Parked check stalled (`WARN ... parked check ... stalled at #N`) | the read-back scan stays at the same id below the latest head without advancing (the finalized head or an entry cannot be read, or the finalized head stops moving); every park alert and all-clear from that id on is held meanwhile; the message gives the id, the minutes, the latest head and the last reason | when it has stayed for `QUEUED_PAYOUT_SCAN_STALL_MINUTES` (default 15) | never while that stall lasts (a new stall at a later id alerts again) | `OK ... parked check ... resumed` when the scan advances (a latest-head read at or below the scan, a stale answer, clears nothing) |
| Backlog (`WARN ... backlog`) | the oldest entry's age, counted from when this process first saw it queued; the message gives the age, the queue depth and the next re-alert age | at age `T`, unless a head alert is out for that entry | posted again at age `2T`, `4T`, `8T` ... while out (one post per jump past several), unless a head alert is out for that entry | `OK ... backlog cleared` when the queue is empty or the oldest age is below `T/2` |

All alert state is in process memory; a restart forgets it all.

### `psm-hydration` and `psm-base`

Relays the HOLLAR peg stability module's two legs (`docs/psm/spec.md`). The corridor has a
destination on each chain, so this is the one app with two entry points, each its own process and
wallet:

- `psm-hydration` delivers **Base to Hydration**: the vault's deposits, cancels and returned
  redemptions go to `HollarBaseFacilitator.receiveMessage`, which mints.
- `psm-base` delivers **Hydration to Base**: the facilitator's redemptions and refunds go to
  `HollarBaseVault.receiveMessage`, which books a credit and moves no money.

Both read one route table ([routes.ts](src/apps/psm/routes.ts)), keyed by destination chain. A route
names a source emitter and chain and a destination contract and chain; nothing about direction is
built in, so a corridor whose destinations are already served is more rows, not more code. The table
holds the mainnet proxies from `deployments/prod/psm-base.json` (steps 001 and 004), and both
processes refuse to start while any address is blank, malformed or zero, a chain id is unknown, a route runs from a chain to
itself, a served route has no return route, the two routes' contracts do not pair up, or two routes
share a source. Once the clients exist they refuse again if either client is on another chain than
the destination's, or if a served route's destination contract has no code. The pairing check is
relative: it cannot tell the two real addresses from each other swapped consistently across both
routes, and the code check proves a contract is there, not that it is the PSM contract bound to the
route's source emitter.

Reverts are named by [abi.ts](src/apps/psm/abi.ts). A second signed copy of a message a receiver
already consumed (`MessageAlreadyProcessed`, which a source-chain reorg can cause) is done;
everything else is retried. That includes a delivery that simulated clean and then mined as
reverted, which the queue alone counts as done once the transaction is broadcast: the handler reads
each receipt and throws on a revert, so the engine retries the job. The receipt has to be for the
transaction the delivery sent. viem's receipt wait follows a transaction replaced at the same nonce
and returns the replacement's receipt, which the handler refuses, so a replaced delivery is retried
rather than counted as landed.

The retry budget is 250 attempts with a backoff of 2^attempt x 60 s capped at 30 min, about 5.1 days,
because a delivery can fail for as long as a claims pause lasts and the contracts keep the VAA
replayable through it. A refusal that outlasts it leaves the job in the engine's failed set, and
nothing re-queues it, a restart included: the spy does not replay, the missed-VAA worker already
counts the sequence as seen, and the job id exists. Recover by submitting the VAA bytes to
`receiveMessage` yourself (the call is permissionless), or by retrying the failed job in Redis.

A receipt that does not appear within viem's 180 s default fails the attempt, and the engine retries
the job while the first transaction may still be pending. What the retry does then depends on the
node, because viem simulates it against the latest block but sends `eth_estimateGas` with no block
tag, so the node's own default decides:

- If that default is the latest block, the retry broadcasts a duplicate. It reverts once the first
  transaction lands (the duplicate pays for the core's signature check, then fails at the replay
  guard), so the cost is one reverted transaction's gas per retry that ran in that window. Nothing
  is delivered twice: the receivers refuse a message they already consumed.
- If that default is the pending block (anvil's is), the estimate sees the first transaction and
  reverts as already processed, so the retry counts the job done with nothing mined. Should that
  transaction be evicted from the pool afterwards, the delivery is lost and its job is complete;
  recover it as a parked job is recovered, by submitting the VAA to `receiveMessage`.
- A transaction that leaves the pool without mining leaves a gap in the wallet's nonce. The shared
  queue reads the nonce at start and reloads it only on "nonce too low", so the gap holds back every
  later transaction from that wallet until the process restarts. This is in the shared queue, not
  in the psm app, and every app on the queue has it.

Closing this takes two changes: the handler remembering each message's in-flight transaction, so a
retry checks that transaction before it sends another, and the queue resynchronising its nonce when a
sent transaction disappears from the pool.

`psm-hydration` signs with `PRIVKEY`, a key of its own like every other Hydration app's; `psm-base`
signs with `PRIVKEY_BASE`, which never falls back to `PRIVKEY`. Nothing compares the keys across
services, so each is deployed with its own. Namespaces are `psm-hydration-relayer` and
`psm-base-relayer`, overridden by `APP_NAME_PSM_HYDRATION` and `APP_NAME_PSM_BASE`.

Both processes must be running and subscribed before the vault's deposits open: every message either
emitter sends follows a deposit. The vault's first is a deposit; the facilitator's first is a
redemption or a refund, which needs a mint or a queued deposit. A floor of `0` does not reach an
emitter's sequence `0`: the missed-VAA
worker's look-ahead considers only sequences above the floor, and a later scan only the gaps between
sequences it has seen. The first message each emitter publishes is therefore delivered only if the
process was already listening.

#### Keepers and watchers

Each process also runs the spec's keeper for its chain and watches its contract, in loops started
before the engine listens, on the process's one wallet and queue (`src/apps/psm/keepers/`). Every
PSM transaction, deliveries included, carries a 20% gas margin: both contracts write
`block.timestamp` into storage, and an estimate taken in the block that last wrote it comes in short.

- **`drain` (psm-base).** Each minute: if the head is payable, `drain(10)`, falling back to
  `drain(1)`. Whether it is payable is asked of the vault: `claim()` simulated from the head's own
  address reverts with the reason, which decides the alert. A blacklisted head is drained like any
  other, and `drain` retires it into `unpayable`; the retirement is alerted. Not sent: a closed
  payout limit, a head above the payout capacity (never payable: the Safe's
  `cancelQueuedRedemptionFor` or a capacity raise), a head waiting on liquidity or the allowance.
- **`flushPendingMint` (psm-hydration).** Reads `pendingMints`, not logs (logs miss deliveries made
  through `EVM.call`): new ids a hundred per tick from a frontier, the ids last seen live, and a slow
  sweep of twenty older ids per tick for one a reorg revived. Flushes, oldest first, what fits the
  bucket's headroom and the inbound allowance read once per tick, up to five per tick, each waiting
  for its receipt.
- **One keeper transaction in flight.** The next is sent only once it has mined; one unmined for
  10 minutes is alerted, since an unmined transaction holds back the wallet's whole nonce lane. Once
  its nonce is spent with no receipt for its hash, it was replaced (the usual fix for a stuck
  transaction), and the keeper goes on.
- **Watchers.** psm-base: the vault's pause flags, the Base Wormhole message fee (non-zero breaks
  every fee-cap return), the reserve against principal + owed + unpayable (read at one block, alerted
  on the second short tick in a row), the books (principal
  against the facilitator's minted + queued, read keylessly over `RPC_HYDRATION`) both ways, and
  `Disputed` and `CreditUnpayable` logs, which need an `RPC_BASE` that serves `eth_getLogs`. The
  books alert when Hydration holds more than Base, and when principal has sat above it for an hour
  without falling: USDC in flight with no delivery landing, a relayer, its Redis or the spy down in
  either direction, or a `Disputed` message. psm-hydration: the facilitator's pause flags, and mints
  queued for over an hour.
- **Failing loops.** A keeper or watcher whose tick has failed five times in a row is alerted; a good
  tick clears that, so its next run of failures alerts again.
- **Parked deliveries.** A delivery still failing at attempt 5 (about half an hour in) and one parked
  after its last attempt are alerted. A job the store fails for stalling (its process died twice
  while running it) skips the handler and is not.

Alerts go to `DISCORD_WEBHOOK_URL`, which both psm services require (https), deduplicated per key and
repeated at most hourly; each start posts one message, so a dead channel shows on the day of a
deploy. An alert counts as sent once Discord takes it: a refused or timed-out post is retried,
backing off to every 10 minutes, until it goes through, a newer state of its key replaces it, or
the condition clears. At most 500 wait at once; past that the oldest is dropped with a log line.
The state is in memory: after a restart, a condition the watchers re-check each tick (reserve,
books, message fee, an unpayable head) is raised again, while a pause flag alerts only when it
changes under a running process, and the hours before queued mints and the books' in-flight USDC
are alerted start over. The log watcher reads back `PSM_LOG_LOOKBACK_BLOCKS` (about 4 hours) at
start and posts what it finds there again; after a longer psm-base outage, restart it with that
raised to cover the gap. `PSM_KEEPER=off` stops this wallet's sends
only: both calls are permissionless, and the watchers keep running. The incident lever for payouts
and mints is the on-chain pause.

## Configuration

Env holds only what changes between deployments. Routes, addresses, retry policy, backoff and age
caps are constants in each app's `config.ts` and `routes.ts`.

| Variable              | Description                                       | Default                               |
| --------------------- | ------------------------------------------------- | ------------------------------------- |
| `PRIVKEY`             | Signing key. Same name everywhere — **see below** | Required                              |
| `RPC_HYDRATION`       | Hydration EVM RPC (chain `222222`); `psm-base` reads the books over it | `https://hydration-rpc.n.dwellir.com` |
| `RPC_ETHEREUM`        | Ethereum RPC (`intent`, `intent-v2` only)         | `https://eth.llamarpc.com`            |
| `RPC_ROBINHOOD`       | Robinhood Chain RPC (`oracle-robinhood` only)     | `https://rpc.mainnet.chain.robinhood.com` |
| `RPC_BASE`            | Base RPC (`psm-base` only); must serve `eth_getLogs`, which `mainnet.base.org` refuses | Required (`psm-base`) |
| `PRIVKEY_BASE`        | Base signing key (`psm-base` only)                | Required                              |
| `RPC_NEAR`            | NEAR RPC (`ntt-near` only)                        | `https://free.rpc.fastnear.com`       |
| `NEAR_ACCOUNT_ID`     | NEAR signing account (`ntt-near` only)            | Required                              |
| `NEAR_PRIVKEY`        | Its `ed25519:` secret key (`ntt-near` only)       | Required                              |
| `PSM_KEEPER`          | `on`/`off`: the psm keepers send                  | `on`                                  |
| `PSM_FLUSH_FROM_ID`   | First pending-mint id the flush keeper reads      | `0`                                   |
| `PSM_LOG_CHUNK_BLOCKS` | Blocks per vault `eth_getLogs` query (`psm-base`); lower it for a provider that caps the range | `1000` |
| `PSM_LOG_LOOKBACK_BLOCKS` | Blocks the vault log watcher reads back at start (`psm-base`) | `7200` |
| `SPY_ENDPOINT`        | Wormhole Spy endpoint                             | `localhost:7073`                      |
| `REDIS_HOST`          | Redis host                                        | `localhost`                           |
| `REDIS_PORT`          | Redis port                                        | `6379`                                |
| `WORMHOLE_API_KEY`    | Wormholescan API key (raises rate limit)          | optional                              |
| `DISCORD_WEBHOOK_URL` | Gas alerts; for psm also keeper, watcher and parked-delivery alerts; for `basejump` also queued-payout alerts | Required (https) for psm, optional elsewhere |
| `QUEUED_PAYOUT_POLL_SECONDS` | How often `basejump` checks the landing's queue | `60`                           |
| `QUEUED_PAYOUT_ALERT_MINUTES` | Alert once when a queued payout waits longer, at the head or in the backlog (`basejump`) | `30` |
| `QUEUED_PAYOUT_MAX_PER_RUN` | Most payouts one keeper run sends before the next poll (`basejump`) | `10`                    |
| `QUEUED_PAYOUT_SCAN_STALL_MINUTES` | Alert once when the parked read-back has not advanced for this long (`basejump`; integer 5 to 1440) | `15` |
| `GAS_WARN_MULTIPLIER` | Warn below this multiple of one submission's cost | `50`                                  |
| `FROM_SEQ_<CHAIN>`    | Cold-start floor per chain — **see below**        | `0`                                   |
| `LOG_LEVEL`           | winston level                                     | `info`                                |
| `APP_NAME`            | Engine namespace override — **see below**         | per-app                               |

`PRIVKEY` is one name across every app, and the services still hold **different keys** — that is what
keeps the NTT, oracle, intent, basejump and psm-hydration wallets off each other's nonce.

## Development

```bash
pnpm install
pnpm --filter @whm/relayer dev oracle   # esbuild watch + run one app (reads .env)
pnpm --filter @whm/relayer redis        # local Redis
pnpm --filter @whm/relayer mainnet-spy
```

## Verification

There is no test suite. Five scripts run offline against a mocked JSON-RPC transport, need no secrets,
and exit non-zero on a failed check:

```bash
pnpm --filter @whm/relayer verify:hydration-fees  # fee pricing through submit(), per chain
pnpm --filter @whm/relayer verify:base-clients    # Base client: chain id, key isolation, fees
pnpm --filter @whm/relayer verify:psm-app         # psm routes: refuse-to-start, destination keying
pnpm --filter @whm/relayer verify:psm-keepers     # psm keepers, watchers, alerts, queue crash paths
pnpm --filter @whm/relayer verify:psm-reverts <path to contracts>
```

`verify:psm-drain-fork` runs the drain keeper and the vault watcher against the deployed vault on an
anvil fork of Base (`pnpm fork:base`; `RPC=` to point elsewhere): real USDC with its blacklist, real
Aave, the real Wormhole core with a guardian key swapped in.

`verify:psm-reverts` checks the psm app's revert handling against the PSM contracts as compiled. It
builds them with forge into a temporary directory (a few seconds), walks the call graph from
`receiveMessage` in the compiler's AST (virtual, `super` and library calls included) to find every
custom error a delivery can raise, and compares that set, and each signature, with `receiverAbi`. It takes the path to a `contracts` directory (or
`PSM_CONTRACTS_DIR`), needs Foundry and the contracts' installed dependencies, and exits 1 rather than
skip without them.
The type check is `tsc -p agents/relayer --noEmit` from the repo root; it covers `src/`, not `scripts/`.

## Production

```bash
pnpm --filter @whm/relayer build        # → dist/{ntt,ntt-near,oracle,oracle-robinhood,intent,basejump,psm-hydration,psm-base}/app.js
pnpm --filter @whm/relayer start:oracle
pnpm --filter @whm/relayer docker:up
```

`docker:up` deploys `stack.yml` as it stands, and the checked-in file holds placeholders for every
service's keys: run it only from a copy with every service's env filled, or add a service to the
running stack with its own env and leave the others as deployed.

One image; the swarm service names the entry point:

```yaml
app-oracle:
  image: galacticcouncil/relayer:latest
  command: [node, oracle/app.js]
```

## Notes

### The engine namespace is load-bearing

Every Redis key the engine writes derives from the app's `name`:

```
queue          {name}:{name}-relays
seen VAAs      {name}:missedVaasV3:seenVaas:{chain}:{emitter}
failed fetch   {name}:missedVaasV3:failedToFetch:{chain}:{emitter}
safe sequence  {name}:missedVaasV3:safeSequence:{chain}:{emitter}
```

Renaming orphans that state. The missed-VAA worker then falls back to the `FROM_SEQUENCE` floors and
rescans — replaying a backlog, or silently skipping everything before the floor. Each app's
`config.ts` carries the name already in Redis (`hydration-ntt-relayer`, `oracle-relayer`,
`intent-relayer`, `basejump-relayer`, `psm-hydration-relayer`, `psm-base-relayer`); `APP_NAME`
overrides it, which is only for running a second deployment beside the live one. Do not rename to
tidy up.

The `FROM_SEQUENCE` floors only matter on a cold start. Once a `safeSequence` exists the engine reads
from there, which is why they can sit at `0`. Each entry defaults from `FROM_SEQ_<CHAIN>`
(`FROM_SEQ_HYDRATION`, `FROM_SEQ_SOLANA`, …), so a floor can be set at deploy time — but only before
a namespace's first run, since nothing reads it afterwards.

Set one when an app subscribes to an emitter that was already busy before the app existed. Otherwise
the missed-VAA worker walks the whole history, and on chain 73 that walk does not even terminate: the
guardian gRPC returns `code 13` rather than `code 5` for old Hydration sequences, so
`tryFetchVaa` throws instead of returning null, the sequences land in `failedToFetch`, and
`calculateLastSafeSequence` pins `safeSequence` to `failedToFetch[0] - 1` on every 30s cycle
forever. Wormholescan's REST API serves those same VAAs fine — it is only the engine's internal gRPC
path, which has no fallback, that fails.

### Retry budget vs age cap

Throwing from a handler is the engine's retry mechanism, not a crash: BullMQ fails that one job and
reschedules it with backoff. But it is bounded — after `retries` attempts the job lands in the failed
set for good. The intent app's backoff budget (~2h) deliberately exceeds its age cap (1h), so an
unprofitable order exits via the logged "stale" path rather than accumulating in `failed`. Raising
`MAX_VAA_AGE_MS` above the retry window would break that.

### Chain 73 and the engine's SDK

relayer-engine depends on `@certusone/wormhole-sdk`, which predates Hydration and has no chain 73.
`app.chain(73).address(…)` therefore throws `Unrecognized wormhole chainId`. The engine layer
registers handlers under the pre-encoded emitter key instead
([engine/emitter.ts](src/engine/emitter.ts)) — for an EVM chain that encoding is only the address
left-padded to 32 bytes. Everything else degrades gracefully: the TokenBridge middleware skips it, no
provider is built for it, and only a missed-VAA metrics label reads `undefined`.

One consequence: the engine prefixes `0x` onto a `sourceTxHash` only for chains its SDK recognises as
EVM, so chain-73 hashes arrive bare and are normalised in [engine/vaa.ts](src/engine/vaa.ts).

### Why dependencies are not bundled

`@certusone/wormhole-sdk` pulls the Injective/Cosmos SDKs, which have circular CJS requires and
re-exported TS enums esbuild cannot flatten — the bundle builds and then dies at load with
`Cannot read properties of undefined (reading 'Mainnet')`. So `packages: "external"`, and the
Dockerfile installs them.

Related: those same packages ship a broken range. `@injectivelabs/networks` asks for
`ts-types@^1.10.12` and resolvers pick `1.20.12`, which dropped the enum it needs — so
relayer-engine cannot load at all. `ts-types` is pinned to `1.10.12` in both
[pnpm-workspace.yaml](../../pnpm-workspace.yaml) (pnpm, local) and this package's `overrides` (npm,
Docker). Both are needed; keep them in step.
