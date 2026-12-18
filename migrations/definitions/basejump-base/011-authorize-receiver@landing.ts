import type { MigrationStep } from "./types";
import { setAuthorizedBridge } from "../../actions/basejump-landing/setAuthorizedBridge";

const step: MigrationStep = {
  name: "011-authorize-receiver@landing",
  description: "Authorize the receiver to pay out of the landing",
  action: async (ctx) => {
    return await setAuthorizedBridge({
      ...ctx.wallet.hydration,
      basejumpLandingAddress: ctx.outputs["001-deploy-landing"].proxyAddress as `0x${string}`,
      bridgeAddress: ctx.outputs["008-deploy-receiver"].proxyAddress as `0x${string}`,
      enabled: true,
    });
  },
};

export default step;
