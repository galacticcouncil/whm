import { encodeFunctionData, parseAbi } from "viem";

import type { MigrationStep } from "./types";
import { deployImpl } from "../../actions/basejump-landing/deployImpl";

const landingAbi = parseAbi([
  "function pendingHead() view returns (uint256)",
  "function pendingTail() view returns (uint256)",
  "function initializeLanes()",
]);

const step: MigrationStep = {
  name: "001-deploy-landing-impl",
  description: "Deploy the per-asset-lanes BasejumpLanding implementation (upgrade is a governance call)",
  action: async (ctx) => {
    const required = (k: string) => {
      const v = ctx.env[k];
      if (!v || /^0x0+$/.test(v)) throw new Error(`${k} is unset or zero`);
      return v as `0x${string}`;
    };
    const proxy = required("HYDRATION_LANDING");
    const receiver = required("HYDRATION_RECEIVER");
    const { publicClient } = ctx.wallet.hydration;

    const [head, tail] = await Promise.all([
      publicClient.readContract({ address: proxy, abi: landingAbi, functionName: "pendingHead" }),
      publicClient.readContract({ address: proxy, abi: landingAbi, functionName: "pendingTail" }),
    ]);
    if (head !== tail) {
      throw new Error(`landing queue holds ${tail - head} entries (head ${head}, tail ${tail}); drain it with fulfillPending() first`);
    }

    const initCalldata = encodeFunctionData({ abi: landingAbi, functionName: "initializeLanes" });
    const out = await deployImpl({ ...ctx.wallet.hydration, proxy, receiver, initCalldata });
    await publicClient.call({
      account: out.proxyOwner as `0x${string}`,
      to: proxy,
      data: out.upgradeCalldata as `0x${string}`,
    });

    console.log(`\n  Governance call for the proxy owner (${out.proxyOwner}):`);
    console.log(`    to:   ${out.proxyAddress}`);
    console.log(`    data: ${out.upgradeCalldata}`);
    console.log(`    (upgradeToAndCall(${out.implAddress}, initializeLanes()); replaces ${out.currentImplAddress})`);

    return { ...out, pendingHead: String(head), pendingTail: String(tail) };
  },
};

export default step;
