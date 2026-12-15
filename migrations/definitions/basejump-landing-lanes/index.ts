import { wallet } from "@whm/common/evm";

import type { MigrationConfig } from "./types";

/**
 * BasejumpLanding upgrade on Hydration: one FIFO lane per destination asset.
 *
 *   001 deploy BasejumpLanding implementation on Hydration
 *
 * The single global queue becomes one lane per destination asset, and each queued entry keeps its
 * source asset, so an unfunded or unmapped asset never holds up another. Slots 0-5 are unchanged;
 * the lanes are appended.
 *
 * PRECONDITION: the old queue is empty (pendingHead == pendingTail). Step 001 refuses otherwise,
 * and the upgrade call itself runs `initializeLanes()`, which reverts if an entry was queued
 * after 001 ran. Drain with the old `fulfillPending()` first.
 *
 * ONE GOVERNANCE ACTION SITS OUTSIDE THIS MIGRATION. The proxy owner is the Hydration TC emergency
 * admin (0xaa7e…aa7e1), so the upgrade is a TC motion:
 *
 *   technicalCommittee.propose(threshold,
 *     dispatcher.dispatchAsEmergencyAdmin(
 *       evm.call(admin, landing, upgradeToAndCall(<001.implAddress>, initializeLanes()), ..)))
 *
 * Step 001 records the exact EVM calldata (`upgradeCalldata`, to = the proxy).
 *
 * ORDER: enact the motion only after basejump-emitter-upgrade (its step 002 passes). A queued payout
 * below the existential deposit blocks its lane, and the emitter's minimum is what keeps one out.
 * VAAs signed before that upgrade never expire, so list the emitter's VAAs on Wormholescan: every one
 * below the deposit (0.01 USDC) must be delivered first, after sending its recipient the deposit.
 *
 * It also needs both of these deployed:
 *   - the basejump relayer that calls `fulfillPending(destAsset)`. The upgrade removes
 *     `fulfillPending()`, so an older relayer cannot pay a queued payout.
 *   - the scan indexer that keys queued payouts on (landing, destAsset, id). Ids restart per lane,
 *     so a (landing, id) key merges a EURC and a USDC payout and can show a user the wrong state.
 *     If an older scan indexed lane events anyway, run `node admin.js rebuild transfers`.
 *
 * Required PK env vars:
 *   PK_HYDRATION — Hydration deployer (must hold an EVMAccounts.ContractDeployer slot)
 *
 * Env file: migrations/envs/<context>/basejump-landing-lanes.env
 */
const config: MigrationConfig = {
  name: "basejump-landing-lanes",
  description: "Deploy the per-asset-lanes BasejumpLanding implementation for the live Hydration pool proxy",
  pks: ["PK_HYDRATION"],

  setup(env) {
    const required = (k: string) => {
      const v = env[k];
      if (!v) throw new Error(`Missing ${k}`);
      return v;
    };

    return {
      hydration: wallet.getWallet(
        required("RPC_HYDRATION"),
        Number(required("CHAIN_ID_HYDRATION")),
        env.PK_HYDRATION as `0x${string}`,
      ),
    };
  },
};

export default config;
