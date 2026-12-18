import { pad } from "viem";

import type { MigrationStep } from "./types";
import { setLanding } from "../../actions/basejump-receiver/setLanding";

const step: MigrationStep = {
  name: "010-set-landing@receiver",
  description: "Point the Hydration receiver at the landing pool",
  action: async (ctx) => {
    // The landing step 005 gave the emitter: invariant 1 holds by construction.
    return await setLanding({
      ...ctx.wallet.hydration,
      receiverAddress: ctx.outputs["008-deploy-receiver"].proxyAddress as `0x${string}`,
      landing: pad(ctx.outputs["001-deploy-landing"].proxyAddress as `0x${string}`, { size: 32 }),
    });
  },
};

export default step;
