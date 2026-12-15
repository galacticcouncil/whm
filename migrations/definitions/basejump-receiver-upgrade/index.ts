import { wallet } from "@whm/common/evm";

import type { MigrationConfig } from "./types";

/**
 * BasejumpReceiver upgrade on Hydration: pin the Ethereum corridor's receiver to its one source.
 *
 *   001 deploy BasejumpReceiver implementation on Hydration
 *
 * The pinned receiver accepts exactly one (chain, emitter), bound once by `setAuthorizedEmitter`,
 * and keys replay on (sequence, transfer without its NTT sequence), so a VAA re-signed after a
 * source reorg that kept the emitter's order is refused. A reorg that reorders, drops or inserts
 * the emitter's transfers is not caught; see docs/basejump/spec.md. Messages delivered before the upgrade keep their VAA-hash record.
 * Storage is append-only: `sourceChain` follows `landing`, and is 0 on the live proxy, so the
 * bind runs exactly once.
 *
 * ONE GOVERNANCE ACTION SITS OUTSIDE THIS MIGRATION. The proxy owner is the Hydration TC emergency
 * admin (0xaa7e…aa7e1), so the upgrade is a TC motion:
 *
 *   technicalCommittee.propose(threshold,
 *     dispatcher.dispatchAsEmergencyAdmin(
 *       evm.call(admin, receiver, upgradeToAndCall(<001.implAddress>, setAuthorizedEmitter(2, <emitter>)), ..)))
 *
 * Binding inside the upgrade call matters: the new code delivers nothing until it is bound. Step
 * 001 checks SOURCE_EMITTER is what the live proxy already authorizes for SOURCE_CHAIN, simulates
 * the call from the owner, and records the exact EVM calldata (`upgradeCalldata`, to = the proxy).
 * It can enact before or after basejump-landing-lanes: both landings take the same `transfer`.
 *
 * Required PK env vars:
 *   PK_HYDRATION — Hydration deployer (must hold an EVMAccounts.ContractDeployer slot)
 *
 * Env file: migrations/envs/<context>/basejump-receiver-upgrade.env
 */
const config: MigrationConfig = {
  name: "basejump-receiver-upgrade",
  description: "Deploy the source-pinned BasejumpReceiver implementation for the live Ethereum-corridor receiver",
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
