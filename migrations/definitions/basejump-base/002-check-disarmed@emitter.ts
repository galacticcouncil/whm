import { parseAbi } from "viem";

import type { MigrationStep } from "./types";

const emitterAbi = parseAbi(["function landing() view returns (bytes32)"]);

/** Sends nothing. The emitter stays disarmed (landing unset) until the Safe's call recorded in 012. */
const step: MigrationStep = {
  name: "002-check-disarmed@emitter",
  description: "Check the fresh emitter is disarmed (landing unset)",
  action: async (ctx) => {
    const emitterAddress = ctx.outputs["001-deploy-emitter"].proxyAddress as `0x${string}`;
    const landing = await ctx.wallet.base.publicClient.readContract({
      address: emitterAddress,
      abi: emitterAbi,
      functionName: "landing",
    });
    if (BigInt(landing) !== 0n) throw new Error(`emitter ${emitterAddress} is armed (landing ${landing})`);

    return { emitterAddress, landing };
  },
};

export default step;
