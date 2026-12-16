import { wallet } from "@whm/common/evm";

import type { MigrationConfig } from "./types";

/**
 * BasejumpEmitter upgrade on Ethereum: a net minimum for USDC, so every payout clears the
 * Hydration existential deposit of asset 21.
 *
 *   001 deploy the BasejumpEmitter implementation (consistency 200) and record the Safe's call
 *   002 check the Safe enacted it                                   (no transaction)
 *
 * The emitter (deployments/prod/basejump-ethereum.json, 001) is owned by the Ethereum TC Safe, so
 * the upgrade is one Safe transaction to the proxy:
 *
 *   upgradeToAndCall(<001.implAddress>, setMinNetAmount(USDC, 1_000_000))
 *
 * Step 001 simulates it from the Safe before recording it. The new storage slot is appended and
 * the consistency level is the implementation's constructor argument, a literal 200 here.
 * Step 002 fails until the Safe transaction has enacted; run the migration again after it.
 *
 * ORDER: before basejump-landing-lanes, which relies on this minimum.
 *
 * Required PK env vars:
 *   PK_ETHEREUM — Ethereum deployer
 *
 * Env file: migrations/envs/<context>/basejump-emitter-upgrade.env
 */
const config: MigrationConfig = {
  name: "basejump-emitter-upgrade",
  description: "Deploy the BasejumpEmitter implementation with a net minimum for the live Ethereum emitter",
  pks: ["PK_ETHEREUM"],

  setup(env) {
    const required = (k: string) => {
      const v = env[k];
      if (!v) throw new Error(`Missing ${k}`);
      return v;
    };

    return {
      ethereum: wallet.getWallet(
        required("RPC_ETHEREUM"),
        Number(required("CHAIN_ID_ETHEREUM")),
        env.PK_ETHEREUM as `0x${string}`,
      ),
    };
  },
};

export default config;
