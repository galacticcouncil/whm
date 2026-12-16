import { pad } from "viem";

import type { MigrationStep } from "./types";
import { setAuthorizedEmitter } from "../../actions/basejump-receiver/setAuthorizedEmitter";

const step: MigrationStep = {
  name: "009-set-emitter@receiver",
  description: "Authorize the Base emitter as fast-path source",
  action: async (ctx) => {
    const required = (k: string) => {
      if (!ctx.env[k]) throw new Error(`Missing ${k}`);
      return ctx.env[k] as string;
    };

    // Read from step 004, not env: a fresh deployment is a NEW Wormhole emitter, and an
    // env-copied address could authorize one that does not exist on this context.
    const sourceEmitter = ctx.outputs["004-deploy-emitter"].proxyAddress;

    return await setAuthorizedEmitter({
      ...ctx.wallet.hydration,
      receiverAddress: ctx.outputs["008-deploy-receiver"].proxyAddress as `0x${string}`,
      emitterChain: Number(required("WORMHOLE_ID_BASE")),
      emitter: pad(sourceEmitter as `0x${string}`, { size: 32 }),
    });
  },
};

export default step;
