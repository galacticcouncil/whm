import type { MigrationStep } from "./types";
import { setOwner } from "../../actions/setOwner";

const step: MigrationStep = {
  name: "012-transfer-ownership@landing",
  description: "Transfer landing ownership to the Technical Committee",
  action: async (ctx) => {
    const required = (k: string) => {
      if (!ctx.env[k]) throw new Error(`Missing ${k}`);
      return ctx.env[k] as string;
    };

    return await setOwner({
      ...ctx.wallet.hydration,
      contract: ctx.outputs["001-deploy-landing"].proxyAddress as `0x${string}`,
      newOwner: required("LANDING_NEW_OWNER") as `0x${string}`,
    });
  },
};

export default step;
