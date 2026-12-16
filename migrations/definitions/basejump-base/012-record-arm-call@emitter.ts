import { encodeFunctionData, getAddress, pad, parseAbi } from "viem";

import type { MigrationStep } from "./types";

const emitterAbi = parseAbi([
  "function owner() view returns (address)",
  "function landing() view returns (bytes32)",
  "function nttManagerFor(address) view returns (address)",
  "function assetFee(address) view returns (uint256)",
  "function minNetAmount(address) view returns (uint256)",
  "function CONSISTENCY_LEVEL() view returns (uint8)",
  "function setLanding(bytes32)",
]);
const legacyAbi = parseAbi(["function landingDest() view returns (bytes32)"]);

// The same literals steps 001, 004 and 005 set.
const CONSISTENCY_SAFE = 201;
const EURC_FEE = 100_000n;
const EURC_MIN_NET = 1_000_000n;

/**
 * Sends nothing. Records the Base TC Safe call that arms the emitter, the last switch-on act. Refuses
 * unless the emitter is configured as deployed and the superseded Base senders are disarmed.
 */
const step: MigrationStep = {
  name: "012-record-arm-call@emitter",
  description: "Record the Base TC Safe call that arms the emitter, the last switch-on step (no transaction)",
  action: async (ctx) => {
    const required = (k: string) => {
      if (!ctx.env[k]) throw new Error(`Missing ${k}`);
      return ctx.env[k] as string;
    };
    const { publicClient } = ctx.wallet.base;

    const emitter = getAddress(ctx.outputs["001-deploy-emitter"].proxyAddress);
    const safe = getAddress(required("BASE_TC_SAFE"));
    const asset = getAddress(required("EURC_SOURCE_ASSET"));
    const manager = getAddress(required("EURC_NTT_MANAGER"));
    // Same env value step 008 gave the receiver: invariant 1 by construction.
    const landing = pad(getAddress(required("HYDRATION_LANDING")), { size: 32 }).toLowerCase() as `0x${string}`;
    const legacy = [getAddress(required("BASEJUMP_BASE_LEGACY")), getAddress(required("BASEJUMP_BASE_SUPERSEDED"))];

    const [owner, current, route, fee, min, level] = await Promise.all([
      publicClient.readContract({ address: emitter, abi: emitterAbi, functionName: "owner" }),
      publicClient.readContract({ address: emitter, abi: emitterAbi, functionName: "landing" }),
      publicClient.readContract({ address: emitter, abi: emitterAbi, functionName: "nttManagerFor", args: [asset] }),
      publicClient.readContract({ address: emitter, abi: emitterAbi, functionName: "assetFee", args: [asset] }),
      publicClient.readContract({ address: emitter, abi: emitterAbi, functionName: "minNetAmount", args: [asset] }),
      publicClient.readContract({ address: emitter, abi: emitterAbi, functionName: "CONSISTENCY_LEVEL" }),
    ]);

    if (getAddress(owner) !== safe) throw new Error(`emitter owner ${owner}, expected the Base TC Safe ${safe}`);
    if (BigInt(current) !== 0n) throw new Error(`emitter already armed (landing ${current})`);
    if (getAddress(route) !== manager) throw new Error(`emitter settles EURC via ${route}, expected ${manager}`);
    if (fee !== EURC_FEE) throw new Error(`emitter EURC fee ${fee}, expected ${EURC_FEE}`);
    if (min !== EURC_MIN_NET) throw new Error(`emitter EURC minimum ${min}, expected ${EURC_MIN_NET}`);
    if (level !== CONSISTENCY_SAFE) throw new Error(`emitter publishes at ${level}, expected ${CONSISTENCY_SAFE}`);

    // A superseded sender still armed would settle into the landing with nothing to pay the user.
    for (const sender of legacy) {
      const dest = await publicClient.readContract({ address: sender, abi: legacyAbi, functionName: "landingDest" });
      if (BigInt(dest) !== 0n) throw new Error(`legacy sender ${sender} still points at ${dest}`);
    }

    const data = encodeFunctionData({ abi: emitterAbi, functionName: "setLanding", args: [landing] });

    console.log(`\n  LAST switch-on step: Base TC Safe ${safe} transaction:`);
    console.log(`    to:    ${emitter}`);
    console.log(`    value: 0`);
    console.log(`    data:  ${data}   (setLanding(${landing}))`);
    console.log(`  Only after the TC motion (step 011) has enacted, the EURC float is in the landing and the relayer route is live.`);

    return { safe, emitter, value: "0", armCalldata: data, landing, consistencyLevel: String(level) };
  },
};

export default step;
