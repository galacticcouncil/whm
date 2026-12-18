import { pad } from "viem";

import type { MigrationStep } from "./types";
import { setLanding } from "../../actions/basejump-emitter/setLanding";

const step: MigrationStep = {
  name: "005-set-landing@emitter",
  description: "Point NTT settlement at the Hydration landing pool",
  action: async (ctx) => {
    return await setLanding({
      ...ctx.wallet.base,
      emitterAddress: ctx.outputs["004-deploy-emitter"].proxyAddress as `0x${string}`,
      landing: pad(ctx.outputs["001-deploy-landing"].proxyAddress as `0x${string}`, { size: 32 }),
    });
  },
};

export default step;
