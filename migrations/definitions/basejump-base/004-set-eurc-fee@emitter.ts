import type { MigrationStep } from "./types";
import { setAssetFee } from "../../actions/basejump-emitter/setAssetFee";

/** 0.1 EURC, retained by the landing. Step 012 checks the same literal. */
const EURC_FEE = 100_000n;

const step: MigrationStep = {
  name: "004-set-eurc-fee@emitter",
  description: "Set the per-transfer EURC fee retained by the landing",
  action: async (ctx) => {
    const required = (k: string) => {
      if (!ctx.env[k]) throw new Error(`Missing ${k}`);
      return ctx.env[k] as string;
    };

    return await setAssetFee({
      ...ctx.wallet.base,
      emitterAddress: ctx.outputs["001-deploy-emitter"].proxyAddress as `0x${string}`,
      asset: required("EURC_SOURCE_ASSET") as `0x${string}`,
      fee: EURC_FEE,
    });
  },
};

export default step;
