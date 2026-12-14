import { encodeFunctionData, getAddress, parseAbi } from "viem";

import type { MigrationStep } from "./types";
import { deployImpl } from "../../actions/basejump-emitter/deployImpl";

const emitterAbi = parseAbi([
  "function owner() view returns (address)",
  "function setMinNetAmount(address asset, uint256 min)",
  "function upgradeToAndCall(address impl, bytes data) payable",
]);

/** 1 USDC net, 100x USDC's existential deposit on Hydration. Step 002 checks the same literal. */
const USDC_MIN_NET = 1_000_000n;

const step: MigrationStep = {
  name: "001-deploy-emitter-impl",
  description: "Deploy the BasejumpEmitter implementation and record the Safe's upgrade call (no proxy change)",
  action: async (ctx) => {
    const required = (k: string) => {
      const v = ctx.env[k];
      if (!v || /^0x0+$/.test(v)) throw new Error(`${k} is unset or zero`);
      return v;
    };
    const { publicClient } = ctx.wallet.ethereum;
    const proxy = getAddress(required("ETHEREUM_EMITTER"));
    const safe = getAddress(required("ETHEREUM_TC_SAFE"));
    const usdc = getAddress(required("USDC_SOURCE_ASSET"));

    const owner = await publicClient.readContract({ address: proxy, abi: emitterAbi, functionName: "owner" });
    if (getAddress(owner) !== safe) throw new Error(`emitter owner ${owner}, expected the Ethereum TC Safe ${safe}`);

    // Instant (200), as the live emitter publishes.
    const { implAddress, consistencyLevel } = await deployImpl({ ...ctx.wallet.ethereum, consistencyLevel: 200 });

    const minCalldata = encodeFunctionData({ abi: emitterAbi, functionName: "setMinNetAmount", args: [usdc, USDC_MIN_NET] });
    const upgradeCalldata = encodeFunctionData({
      abi: emitterAbi,
      functionName: "upgradeToAndCall",
      args: [implAddress, minCalldata],
    });
    await publicClient.call({ account: safe, to: proxy, data: upgradeCalldata });

    console.log(`\n  Ethereum TC Safe ${safe} transaction:`);
    console.log(`    to:    ${proxy}`);
    console.log(`    value: 0`);
    console.log(`    data:  ${upgradeCalldata}`);
    console.log(`    (upgradeToAndCall(${implAddress}, setMinNetAmount(${usdc}, ${USDC_MIN_NET})))`);
    console.log(`  Then run this migration again: step 002 checks the result.`);

    return {
      implAddress,
      consistencyLevel,
      proxyAddress: proxy,
      safe,
      asset: usdc,
      minNetAmount: String(USDC_MIN_NET),
      minCalldata,
      upgradeCalldata,
    };
  },
};

export default step;
