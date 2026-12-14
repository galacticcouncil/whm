# NttPauser: single-seat emergency pause for all Hydration NTT legs

## Goal

Any **single** Hydration Technical Committee (TC) member can pause **every** Hydration NTT manager
with one transaction. Resuming takes a TC majority motion. The pause side follows the existing XCM
killswitch, where any single TC seat can call `Parameters.suspend_xcm` (its `EmergencyOrigin`
accepts `EnsureSignedBy<TechCommAccounts>`). The resume side is lighter: `resume_xcm` needs
`AuthorityOrigin` (TC 2/3 or GeneralAdmin), while NTT `unpause()` needs only the EmergencyAdmin's
TC 1/2.

No runtime upgrade and no referendum: everything below uses existing on-chain machinery.

## Facts this design relies on (verified 2026-12-08, re-check before building)

- **Owner and pauser of every Hydration NTT manager** is `0xAA7e0000000000000000000000000000000AA7E1`,
  the runtime's synthetic `EmergencyAdminAccount`. It has no key. It acts only through
  `dispatcher.dispatch_as_emergency_admin(call)`, whose origin is **Root or `TechCommitteeMajority`**
  (`EnsureProportionAtLeast<1, 2>`)
  (`/workspace/gc/hydration-node/runtime/hydradx/src/governance/mod.rs:57,300,321`,
  `pallets/dispatcher/src/lib.rs:357-381`). So a TC motion can already pause, unpause and administer
  every Hydration leg.
- **EVM pause semantics** (`ManagerBase`, `PausableOwnable`, `PausableUpgradeable`):
  - `pause()` is `onlyOwnerOrPauser`; `unpause()` is `onlyOwner`.
  - `transferPauserCapability()` is `onlyOwnerOrPauser`, so the owner can always reclaim the role.
    It changes only the manager's pauser, not the transceivers'.
  - `_pause()` reverts with `RequireContractIsNotPaused` if already paused. Read state with `isPaused()`.
- **What a manager pause blocks** (all `whenNotPaused`, including the `NoRateLimiting`, `WithPayload`
  and `WethUnwrap` variants):
  - both `transfer` overloads and `transferWithPayload`;
  - `attestationReceived` and `executeMsg`;
  - `completeInboundQueuedTransfer`, `completeOutboundQueuedTransfer` and
    `cancelOutboundQueuedTransfer`.

  Inbound `WormholeTransceiver.receiveMessage` therefore reverts as a whole: `_setVAAConsumed` is
  rolled back, so the message is not consumed and can be redeemed after unpause. Outbound sends
  revert, so users keep their funds. This works for burning **and** locking legs, including `hdx`
  and `hollar`, where Hydration is the hub.

- **Pausing the managers is enough.** Transceiver functions have no `whenNotPaused` gate, so a
  transceiver pause blocks nothing. Leave the transceivers' pauser (`0xAA7E1`) untouched.
- **No on-chain TC membership read is available to EVM.** No precompile exposes
  `TechnicalCommittee.Members` (`runtime/hydradx/src/evm/precompiles/`). The contract therefore keeps
  its own member list, and tooling checks it against the chain (see "Drift check").
- **How a TC seat appears as an EVM `msg.sender`** (`pallets/evm-accounts/src/lib.rs`, `evm_address`):
  - for an `ETH\0`-prefixed account (EVM-native seat): bytes `4..24`;
  - otherwise (substrate seat): the first 20 bytes of the AccountId32.

  A substrate seat calls EVM with the `evm.call` extrinsic using that address as `source`. The
  `CallOrigin` check (`EnsureAddressTruncated`) is in `runtime/hydradx/src/evm/mod.rs:137-151`.
  The same rule maps `EmergencyAdminAccount` to `0xAA7E1`, so it can call EVM as the owner.

- **Who pays a substrate seat's gas** (`runtime/hydradx/src/evm/evm_fee.rs`, `withdraw_fee`):
  `AddressMapping` turns `source` back into the **bound** account, or, if the address is not bound,
  into the `ETH\0…` truncated account, a different account the seat never funded. An unbound seat's
  `evm.call` therefore fails for lack of gas. Each substrate seat needs one of:
  - a one-time `EVMAccounts.bind_evm_address` in advance, so the seat's own account pays; or
  - wrapping the call in `dispatcher.dispatch_with_fee_payer(evm.call(…))`, which makes the signer
    pay.

  `msg.sender` is the same H160 either way, so the member list does not depend on the choice. The
  paying account needs a balance in its fee currency.

- **Hydration NTT managers today.** There are 17, from each token's `deployment.json` →
  `.chains.Hydration.manager`. All of them have owner and pauser `0xAA7E1`. `weth` is
  `NttManagerWithPayload` behind the same proxy. The contract keeps no copy; the caller passes them
  (see "Where the manager list lives").

## Design

```
TC seat (any one) ──► NttPauser.pause([m1…mN]) ──► manager.pause()  ×N   (NttPauser is the pauser)
TC motion ──► dispatch_as_emergency_admin ──► manager.unpause() ×N        (EmergencyAdmin is the owner)
TC motion ──► dispatch_as_emergency_admin ──► NttPauser.setMember
```

### Contract: `contracts/src/ntt/NttPauser.sol`

The contract is small, UUPS-upgradeable like every stateful whm contract, and holds no funds. Like
the other UUPS contracts here it keeps plain state variables (`owner` and the `isMember` mapping),
has a `_disableInitializers()` constructor, and its proxy is initialized atomically at deployment. Interface:
`contracts/src/ntt/interfaces/INttPauser.sol`; the manager calls go through `INttManager`
(`pause()`, `pauser()`, `RequireContractIsNotPaused`).

- **Owner:** `initialize(owner_, members_)` sets it once; the value must be `0xAA7E1`. There is no
  setter.
  - `_authorizeUpgrade` is `onlyOwner`, so an upgrade is one TC motion through EmergencyAdmin. That
    grants nothing new: the same motion already owns every Hydration manager.
  - `initialize` rejects a zero owner and a zero member. An empty member list is allowed: the
    owner can always pause, and seats can be added later.
- **Members:**
  - a single `mapping(address => bool) isMember`, with no array and no cap;
  - `setMember(address account, bool allowed)`, `onlyOwner`, adds or removes one seat and emits
    `MemberSet(account, allowed)`. It rejects the zero address; setting the current value again is
    harmless;
  - a TC change is one motion with one `setMember` leg per seat that joins or leaves;
  - the contract cannot list its members. `MemberSet` events are the record.
- `pause(address[] calldata managers)`, callable by a member or the owner, returns
  `(paused, skipped, failed)`:
  - An empty list reverts with `EmptyList`.
  - Best effort: for each entry, `try pause()` directly, with no separate `isPaused()` read. A read
    outside the `try` would let one broken manager revert the whole batch.
  - An address without code counts as failed (`PauseFailed(manager, "")`): a call to it would
    revert outside the `catch`.
  - On success emit `ManagerPaused(manager, msg.sender)`.
  - On a revert that is exactly the `RequireContractIsNotPaused` selector, emit
    `AlreadyPaused(manager)` and continue. A repeated entry lands here the second time.
  - On any other revert emit `PauseFailed(manager, reason)` and **continue**. One misconfigured
    manager, such as one whose pauser role is not yet transferred, must not block the rest.
  - Emit a summary `Paused(caller, paused, skipped, failed)`.
- **No manager list.** The caller names the managers, so there is no allowlist to check. An
  allowlist would add nothing: the call can only reach `pause()` on an address, and a manager that
  does not name NttPauser as its pauser rejects it. Without a list, a new Hydration leg needs only
  its own `transferPauserCapability`, never a motion on NttPauser, and no on-chain copy can drift.
  One call with every manager keeps a single transaction for the seat that uses an EVM wallet,
  which cannot batch.
- **Deliberately absent:**
  - any passthrough for `transferPauserCapability`, `unpause`, or an arbitrary call;
  - `payable`, `receive`, `fallback`.

  A manager's pauser can call only `pause()` and `transferPauserCapability()`, so a compromised
  seat can only grief-pause. It cannot move roles or resume. It can pause again as soon as an
  unpause passes, so an illegitimate pause is answered with one motion that removes the seat
  (`setMember(seat, false)`) and unpauses together. If the contract itself is ever broken beyond an upgrade,
  the managers' owner moves the role with `transferPauserCapability` directly.

- Errors: `ZeroAddress`, `EmptyList`, `NotOwner`, `NotMember`.
- Events: `MemberSet`, `ManagerPaused`, `AlreadyPaused`, `PauseFailed`, `Paused`.

### Tests

`pnpm --filter @whm/contracts test` runs both suites.

**`contracts/test/ntt/NttPauserTest.sol`**, 27 tests, runs against `MockPausableNttManager`, which
reproduces NTT's `PausableOwnable` guards and errors exactly:

1. Initialization sets the state, rejects a zero owner and a zero member, accepts an empty member
   list, runs once, and the implementation is locked.
2. A member's `pause(list)` pauses every manager with the expected events; a one-element list
   pauses just that manager; the owner may call it; a non-member gets `NotMember`; an empty list
   gets `EmptyList`.
3. An already-paused manager is `AlreadyPaused`; a repeated entry is paused once and skipped once;
   a second call skips everything.
4. A manager whose pauser was not handed over, one that reverts with an unrelated error, one whose
   revert only starts with the already-paused selector, and an address without code are all
   `PauseFailed` while the others still pause.
5. Only the manager's owner unpauses; the pauser exposes no role passthrough and rejects value.
6. `setMember` is owner-only and rejects the zero address. An added seat can pause; a removed seat
   loses access at once while the others keep it.
7. Only the owner upgrades, and state survives the upgrade.
8. Fuzz: random member sets; only members and the owner can pause.

**`contracts/test/ntt/NttPauserForkTest.sol`** forks Hydration (`RPC_HYDRATION`; skipped when
unset) and uses the 17 live managers:

1. Every manager's `owner()` is `0xAA7E1`.
2. After the same `transferPauserCapability` calls the setup motion makes, one member
   `pause(all 17)` pauses them all with no failures.
3. Outbound `transfer` reverts with `RequireContractIsNotPaused` on a burning leg (`weth`) and a
   locking leg (`hdx`).
4. Inbound `attestationReceived` from the manager's own transceiver reverts the same way on `usdc`
   and `hollar`. `WormholeTransceiver` marks the VAA consumed in that same call, so the message stays
   redeemable after unpause; replaying a real VAA is left to the chopsticks probe.
5. Neither the pauser nor a member can unpause; EmergencyAdmin can, and the pauser role stays with
   NttPauser afterwards.

### Deployment and ops

**Migration `migrations/definitions/ntt-pauser/`** — `npm run migrate:ntt-pauser prod` (**run by
the user only**: `PK_HYDRATION`, whitelisted deployer; `fork` runs on `pnpm fork:hydration`):

- `001-deploy-pauser`: checks that the owner has no code, deploys `NttPauser` and an
  `ERC1967Proxy` whose constructor calls `initialize(NTT_PAUSER_OWNER, NTT_PAUSER_MEMBERS)`, then
  reads owner and members back. The proxy is never live uninitialized. Outputs `implAddress`,
  `implDeployTxHash`, `proxyAddress`, `deployTxHash`, `owner`, `members`.
- No ownership step: the owner is `0xAA7E1` from the first block.
- `migrations/envs/prod/ntt-pauser.env`: Dwellir `RPC_HYDRATION`, `NTT_PAUSER_OWNER` and
  `NTT_PAUSER_MEMBERS` (the live TC as EVM addresses; the probe prints them).
- State lands in `deployments/prod/ntt-pauser.json`. A prod run then verifies the implementation and
  the proxy on the neckwork explorer (`scripts/ntt-pauser/verify-neckwork.mjs`).

**Pause script `contracts/scripts/ntt-pauser/pause.ts`** — the one action a seat with an EVM key
runs:

```
RPC=… CHAIN_ID=222222 PK=0x… npx tsx contracts/scripts/ntt-pauser/pause.ts --pauser <proxy> [--token usdc,weth]
```

- Every manager by default; `--token` picks some by name from the script's map.
- Refuses unless the key is a member, simulates, sends one `pause(list)`, prints `Paused` and each
  `PauseFailed`, then re-reads `isPaused()` per manager and exits 1 if any stayed live.

**Motions** are printed by the chopsticks probe (below) as `SIGN THIS` call data, built and enacted
from the same bytes: setup, unpause, and adding any live TC seat that is not yet a member.

**Where the manager list lives.** It is the same 17 addresses in `pause.ts`, the probe and the
fork test, plus whatever UI fires the pause. A new Hydration leg is added to each of them; the
contract needs nothing.

**Drift check (TC members):**

- Read `TechnicalCommittee.Members` over the configured Dwellir RPC. Never use `rpc.hydradx.cloud`.
- Use **polkadot-api (papi)**, never `@polkadot/api`.
- Map each member to an EVM address with the `evm_address` rule above and check `isMember` for each.
  The probe does this and prints a `setMember(seat, true)` motion for any seat that is missing.
- A seat that has left the TC cannot be found through `isMember`, because the contract cannot list
  its members. Remove it in the same motion as the TC change, or rebuild the set from the proxy's
  `MemberSet` events and remove what is no longer on the TC.

**Setup motion shape** (one TC motion):

```
technicalCommittee.propose(threshold,
  dispatcher.dispatch_as_emergency_admin(
    utility.batch_all([
      dispatcher.dispatch_evm_call(evm.call(source=0xAA7E1, target=manager_i,
        input=transferPauserCapability(NttPauser), value=0, gasLimit, maxFee, None, None, [], [])),
      … one per manager …
    ])),
  lengthBound)
```

- Wrap each `evm.call` in `dispatcher.dispatch_evm_call`, which checks the EVM exit reason. A bare
  `evm.call` returns `Ok` even when the EVM reverts.
- With `batch_all`, any revert fails the whole batch atomically.
- `dispatch_as_emergency_admin` still returns outer `Ok`. Confirm success from the
  `EmergencyAdminCallDispatched` result and from each manager's `pauser()` afterwards.
- Use the TC majority threshold the runtime enforces (`TechCommitteeMajority`, at least 1/2). Read
  it the way the existing probe does.

### Fork probe: `chopsticks/probes/_probeNttPauser.ts`

`npx tsx chopsticks/probes/_probeNttPauser.ts [--address <proxy>]` after
`pnpm --filter @whm/contracts build`. Self-contained like the other TC probes. Motions are enacted
under a TC `Members` origin through a preimage and a scheduler entry; a seat's calls under its
`Signed` origin the same way, because a papi-signed `EVM.call` fails `BadProof` on a fork.

1. Print the live TC with each seat's EVM address and path. Deploy NttPauser with members = a test
   EVM key plus the live TC, or take `--address` and add the test key with a `setMember` motion.
   Top up the EmergencyAdmin's gas only if the live balance is short, and say so.
2. Enact the setup motion (**SIGN THIS** printed), then assert every manager's
   `pauser() == NttPauser` and owner unchanged.
3. As a substrate TC seat: plain `evm.call` while unbound (outcome predicted from the `ETH\0`
   account's WETH), `dispatch_with_fee_payer(evm.call)`, `bind_evm_address`, then bound `evm.call`;
   each pauses a different manager with a one-element `pause`.
4. The test key's `pause(all 17)`: all paused, none failed, skipped = already paused.
5. A funded WETH `transfer` reverts with the sequence unchanged; an HDX (locking) `transfer` reverts
   with `RequireContractIsNotPaused`.
6. Enact the unpause motion for all 17 (**SIGN THIS** printed): all resume, the pauser role stays,
   the same WETH transfer goes through. `unpause()` reverts on a live manager, so a real motion
   after a partial pause lists only the paused ones.
7. Enact a `setMember(test key, false)` motion: the test key's `pause()` reverts.
8. Check that every live TC seat is a member. If any is not, print (**SIGN THIS**) and enact a
   `setMember(seat, true)` motion for those seats.

With `--address <prod proxy>` the printed setup motion is the real one.

### Docs to update

- **`PAUSE.md`, Hydration section:** replace the `clear_ntt_minter` fast path with NttPauser.
  That path needs a TC 1/2 motion or a GeneralAdmin referendum (`NttEmergencyOrigin`), works one
  asset at a time, and doesn't cover `hdx`/`hollar`. Document:
  - how a seat fires it (EVM wallet, or substrate `evm.call` with its address bound or wrapped in
    `dispatch_with_fee_payer`);
  - what it blocks;
  - the unpause motion, and that after an illegitimate pause it also removes the seat with
    `setMember(seat, false)`;
  - the drift check;
  - a quarterly drill: single-manager `pause()` on a low-traffic token, then an unpause motion. Log
    it in the drill table.
- **`DEPLOYMENT.md` and `_handover.sh`:** a new Hydration leg's manager `pauser` becomes NttPauser,
  not `0xAA7E1`, and its address joins the manager list in `pause.ts`, the probe, the fork test and
  the UI. Keep the transceiver pauser at `0xAA7E1`, and keep the owner at `0xAA7E1`.

## Rollout (who does what)

1. **Agent:** contract and tests, migration, pause script, chopsticks probe (done); ops docs in
   hydration-ntt.
2. **User:** run the chopsticks probe; check the printed committee against `NTT_PAUSER_MEMBERS`.
3. **User:** `npm run migrate:ntt-pauser prod` (deploys and verifies).
4. **User:** re-run the probe with `--address <proxy>` and submit its setup **SIGN THIS**. The TC
   proposes, votes and closes.
5. **User:** confirm every manager's `pauser()` is the proxy. Run the first drill: `pause.ts
   --token <low-traffic token>`, then an unpause motion.
6. **Follow-up, out of scope here:** add a "Pause all NTT" button to the killswitch app
   (`galactic-apps …/killswitch/`). It calls `pause(all managers)` and shows each manager's
   `isPaused()` and any member-list drift.

## Constraints for the implementing agent

- **Branch:** `feat/ntt-pauser`, from `master`.
- **Commits:**
  - house style: lowercase imperative subject, `ntt:` scope;
  - no `Co-Authored-By` or AI attribution;
  - commit only, never push;
  - never commit audits, plans, logs or scratch files.
- **Keys:** never read, source or derive anything from `PK_*` / `*_PRIVATE_KEY` or key files. Every
  signing step (deploy, motion) belongs to the user.
- **Owner:** never move ownership of anything. The custodian stays `0xAA7E1` on Hydration. This
  change moves only the manager **pauser** role.
- **Tooling:** forge 1.5.1; Dwellir for Hydration RPC; papi for any Substrate scripting.
- **Done means:**
  - `pnpm --filter @whm/contracts build` and `test` pass, with the fork suite run, not skipped;
  - the chopsticks probe runs green on a fork;
  - `pause.ts` pauses on an anvil fork with the role handed over.

  Report exactly what was run.

## Out of scope

- Hub-side pausing (Ethereum, Base, Robinhood, HyperEVM, Solana, Sui) is covered separately in
  `PAUSE.md`: a 1/N TC Pauser Safe, pre-approved Squads transactions, the Sui blob.
- Runtime changes such as a live TC-membership precompile or an `EnsureSignedBy<TechCommAccounts>`
  dispatch. That would be a possible later step to remove member-list drift.
