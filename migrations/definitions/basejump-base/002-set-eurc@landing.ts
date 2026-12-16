import type { MigrationStep } from "./types";
import { setDestAsset } from "../../actions/basejump-landing/setDestAsset";

const step: MigrationStep = {
  name: "002-set-eurc@landing",
  description: "Map Base EURC to Hydration EURC (asset 44) on the landing",
  action: async (ctx) => {
    const required = (k: string) => {
      if (!ctx.env[k]) throw new Error(`Missing ${k}`);
      return ctx.env[k] as string;
    };

    return await setDestAsset({
      ...ctx.wallet.hydration,
      basejumpLandingAddress: ctx.outputs["001-deploy-landing"].proxyAddress as `0x${string}`,
      sourceAsset: required("EURC_SOURCE_ASSET") as `0x${string}`,
      destAsset: required("EURC_DEST_ASSET") as `0x${string}`,
    });
  },
};

export default step;
