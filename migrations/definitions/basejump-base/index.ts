import { wallet } from "@whm/common/evm";

import type { MigrationConfig } from "./types";

/**
 * Basejump, Base -> Hydration direct corridor. Both ends in one migration.
 *
 * Two contracts, one per role: BasejumpEmitter on Base, BasejumpReceiver on Hydration.
 * Neither carries the other's entrypoints — the corridor is inbound-only, so a shared base
 * would have given each end four slots it never reads.
 *
 * Supersedes two deployments, both left on chain and disarmed separately with
 * setLandingDest(0) — which reverts bridgeViaWormhole before any token is pulled:
 *   - the MRL stack (Base 0xf5b9334e…529b + Moonbeam proxy + XcmTransactor), committee-owned,
 *     one Safe call. Record: deployments/archive/basejump-base.json
 *   - the first direct NTT source (0x9c007310…c4d2), deployer-owned. Record:
 *     deployments/archive/basejump-base-ntt.json. Replaced rather than upgraded because
 *     dropping its unused tokenBridge slot would shift every slot after it.
 *
 *   001 deploy BasejumpEmitter (UUPS proxy) on Base, consistency 201 (safe)
 *   002 check the emitter is disarmed (landing unset)
 *   003 set the EURC NttManager @emitter
 *   004 set the EURC fee @emitter
 *   005 set the EURC net minimum @emitter
 *   006 deploy BasejumpReceiver (UUPS proxy) on Hydration
 *   007 bind the Base emitter @receiver (set once)
 *   008 point the receiver at the landing
 *   009 transfer receiver ownership to the Hydration TC
 *   010 transfer emitter ownership to the Base TC Safe
 *   011 record the TC motion's landing calls (no transaction)
 *   012 record the Safe's arming call (no transaction)      <- go-live switch, LAST
 *
 * Base steps deploy FRESH and leave the emitter DISARMED: with `landing` unset,
 * `bridgeViaWormhole` reverts before pulling any token. Every wiring call stays on the deployer
 * key. The fee and the net minimum are literals in the step that sets them and in 012, which
 * checks them.
 *
 * Hydration steps (006-009) deploy the receiver and wire it to the emitter deployed in 001,
 * read straight from ctx.outputs — no env-copied address, so the two ends cannot diverge.
 *
 * REUSES the existing landing 0x70e9b12c…df976, shared with basejump-ethereum and TC-owned.
 * Nothing here deploys or configures it. Opening the corridor takes, after this migration:
 *
 *   - Treasury: the EURC float sent to the landing
 *   - TC motion on the landing: setDestAsset(EURC, asset 44), then
 *     setAuthorizedBridge(<006-deploy-receiver.proxyAddress>, true)   (recorded by 011)
 *   - Base TC Safe: emitter.setLanding(pad(landing))                   (recorded by 012)
 *
 * 012 refuses unless the superseded Base senders read landingDest() = 0. Until the Safe's call
 * the corridor stays dark, so this migration is safe to run in full.
 *
 * Inbound only, by code rather than by configuration: the emitter declares no receive path
 * and the receiver no send path. Hydration -> Base is out of scope.
 *
 * Required PK env vars:
 *   PK           — Base deployer
 *   PK_HYDRATION — Hydration deployer (must hold an EVMAccounts.ContractDeployer slot)
 *
 * Env file: migrations/envs/<context>/basejump-base.env
 */
const config: MigrationConfig = {
  name: "basejump-base",
  description: "Deploy the direct Base -> Hydration Basejump corridor",
  pks: ["PK", "PK_HYDRATION"],

  setup(env) {
    const required = (k: string) => {
      const v = env[k];
      if (!v) throw new Error(`Missing ${k}`);
      return v;
    };

    return {
      base: wallet.getWallet(
        required("RPC_BASE"),
        Number(required("CHAIN_ID_BASE")),
        env.PK as `0x${string}`,
      ),
      hydration: wallet.getWallet(
        required("RPC_HYDRATION"),
        Number(required("CHAIN_ID_HYDRATION")),
        env.PK_HYDRATION as `0x${string}`,
      ),
    };
  },
};

export default config;
