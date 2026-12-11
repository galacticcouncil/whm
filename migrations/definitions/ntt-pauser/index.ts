import { wallet } from "@whm/common/evm";

import type { MigrationConfig } from "./types";

/**
 * NttPauser on Hydration: any single Technical Committee seat pauses every Hydration NTT manager.
 *
 * Deploys the implementation and a proxy initialized with the emergency admin as owner and the live
 * committee's EVM addresses as members. The managers' pauser role moves to the proxy afterwards
 * through a TC motion, printed by `chopsticks/probes/_probeNttPauser.ts`, not here.
 *
 * Required PK env vars:
 *   PK_HYDRATION — Hydration deployer (must hold an EVMAccounts.ContractDeployer slot)
 *
 * Env file: migrations/envs/<context>/ntt-pauser.env
 */
const config: MigrationConfig = {
  name: "ntt-pauser",
  description: "Deploy NttPauser, the single-seat pause for every Hydration NTT manager",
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
