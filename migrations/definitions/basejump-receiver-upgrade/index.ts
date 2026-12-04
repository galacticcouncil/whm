import { wallet } from "@whm/common/evm";

import type { MigrationConfig } from "./types";

/**
 * BasejumpReceiver implementation upgrade on Hydration: pin the corridor's source.
 *
 * The receiver deployed by basejump-ethereum (step 005) accepts whatever the inherited
 * `authorizedEmitters` mapping holds, for any chain, and that mapping stays writable by its owner
 * with no event. The pinned implementation accepts exactly one (chain, emitter) pair, bound once by
 * `setSourceEmitter` and never changed by a call; it refuses a zero emitter; and it keys replay
 * protection on (sequence, payload hash) as well as the VAA hash, so a re-observed message (same
 * transfer, new envelope after a source-chain reorg) is not paid twice. Storage is append-only
 * (slots 0-4 unchanged, slots 5-7 new and empty on the live proxy).
 *
 *   001 deploy BasejumpReceiver implementation on Hydration
 *
 * ONE GOVERNANCE ACTION SITS OUTSIDE THIS MIGRATION. The proxy is owner-gated and the owner is the
 * Hydration TC emergency admin (0xaa7e…aa7e1), so the upgrade itself is a TC motion, not a step:
 *
 *   technicalCommittee.propose(threshold,
 *     dispatcher.dispatchAsEmergencyAdmin(
 *       evm.call(admin, receiver, upgradeToAndCall(<001.implAddress>, setSourceEmitter(2, <emitter>)), ..)))
 *
 * Binding inside the upgrade call matters: the new code delivers nothing until it is bound, so an
 * upgrade with empty calldata would stop the corridor until a second motion. Step 001 checks that
 * SOURCE_EMITTER is what the live proxy already authorizes for SOURCE_CHAIN, and that the proxy is
 * not already bound, then records the exact EVM calldata (`upgradeCalldata`, to = the proxy).
 *
 * The upgrade can enact before or after the landing upgrade (basejump-landing-upgrade): the
 * receiver calls the same four-argument `transfer` on either landing implementation.
 *
 * The emitter address is the Ethereum BasejumpEmitter proxy, deployments/prod/basejump-ethereum.json
 * step 001. The fork test contracts/test/basejump/fork/BasejumpReceiverForkTest.sol enacts this
 * call against live Hydration state and replays real VAAs through it.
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
