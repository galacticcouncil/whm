import type { MigrationStep } from "./types";
import { setMinPayout } from "../../actions/basejump-landing/setMinPayout";

const step: MigrationStep = {
  name: "003-set-min-payout@landing",
  description: "Refuse EURC payouts below the Hydration existential deposit",
  action: async (ctx) => {
    const required = (k: string) => {
      if (!ctx.env[k]) throw new Error(`Missing ${k}`);
      return ctx.env[k] as string;
    };

    return await setMinPayout({
      ...ctx.wallet.hydration,
      basejumpLandingAddress: ctx.outputs["001-deploy-landing"].proxyAddress as `0x${string}`,
      destAsset: required("EURC_DEST_ASSET") as `0x${string}`,
      min: BigInt(required("EURC_MIN_PAYOUT")),
    });
  },
};

export default step;
