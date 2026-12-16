import { wallet } from "@whm/common/evm";

import type { MigrationConfig } from "./types";

/**
 * Basejump, Base -> Hydration direct corridor. Both ends in one migration.
 *
 * Three contracts: BasejumpLanding and BasejumpReceiver on Hydration, BasejumpEmitter on Base. The
 * landing is EURC's own, so its queue never waits behind the USDC corridor's.
 *
 *   001 deploy BasejumpLanding (UUPS proxy) on Hydration
 *   002 map Base EURC to asset 44 @landing
 *   003 set the EURC minimum payout @landing
 *   004 deploy BasejumpEmitter (UUPS proxy) on Base, consistency 201
 *   005 set the landing @emitter
 *   006 set the EURC NttManager @emitter
 *   007 set the EURC fee @emitter
 *   008 deploy BasejumpReceiver (UUPS proxy) on Hydration
 *   009 authorize the Base emitter @receiver
 *   010 point the receiver at the landing
 *   011 authorize the receiver @landing                    <- go-live switch
 *   012 transfer landing ownership to the Hydration TC
 *   013 transfer receiver ownership to the Hydration TC
 *   014 transfer emitter ownership to the Base TC Safe
 *
 * Every address is read from ctx.outputs, so the ends cannot diverge. Payouts queue until the
 * landing holds EURC; the relayer pays them once it does.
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
