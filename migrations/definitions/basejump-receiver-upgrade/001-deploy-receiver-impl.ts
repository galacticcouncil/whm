import type { MigrationStep } from "./types";
import { deployImpl } from "../../actions/basejump-receiver/deployImpl";

const step: MigrationStep = {
  name: "001-deploy-receiver-impl",
  description: "Deploy the pinned BasejumpReceiver implementation on Hydration (upgrade is a governance call)",
  action: async (ctx) => {
    const required = (k: string) => {
      const v = ctx.env[k];
      if (!v || /^0x0+$/.test(v)) throw new Error(`${k} is unset or zero`);
      return v;
    };
    const proxy = required("HYDRATION_RECEIVER") as `0x${string}`;
    const sourceChain = Number(required("SOURCE_CHAIN"));
    const sourceEmitter = required("SOURCE_EMITTER") as `0x${string}`;

    const out = await deployImpl({ ...ctx.wallet.hydration, proxy, sourceChain, sourceEmitter });

    console.log(`\n  Governance call for the proxy owner (${out.proxyOwner}):`);
    console.log(`    to:   ${out.proxyAddress}`);
    console.log(`    data: ${out.upgradeCalldata}`);
    console.log(
      `    (upgradeToAndCall(${out.implAddress}, setSourceEmitter(${out.sourceChain}, ${out.sourceEmitter})); replaces ${out.currentImplAddress})`,
    );

    return out;
  },
};

export default step;
