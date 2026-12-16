import type { MigrationStep } from "./types";
import { setMinNetAmount } from "../../actions/basejump-emitter/setMinNetAmount";

/** 1 EURC net, about 86x EURC's existential deposit on Hydration. Step 012 checks the same literal. */
const EURC_MIN_NET = 1_000_000n;

const step: MigrationStep = {
  name: "005-set-eurc-min-amount@emitter",
  description: "Set the smallest net EURC payout, above the Hydration existential deposit",
  action: async (ctx) => {
    const required = (k: string) => {
      if (!ctx.env[k]) throw new Error(`Missing ${k}`);
      return ctx.env[k] as string;
    };

    return await setMinNetAmount({
      ...ctx.wallet.base,
      emitterAddress: ctx.outputs["001-deploy-emitter"].proxyAddress as `0x${string}`,
      asset: required("EURC_SOURCE_ASSET") as `0x${string}`,
      min: EURC_MIN_NET,
    });
  },
};

export default step;
