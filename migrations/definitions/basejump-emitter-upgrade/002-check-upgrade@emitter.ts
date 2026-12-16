import { getAddress, parseAbi } from "viem";

import type { MigrationStep } from "./types";

const emitterAbi = parseAbi([
  "function CONSISTENCY_LEVEL() view returns (uint8)",
  "function minNetAmount(address) view returns (uint256)",
]);

// ERC-1967 implementation slot: bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1).
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

// The same literal step 001 encodes.
const USDC_MIN_NET = 1_000_000n;

/** Sends nothing. Refuses until the Safe has enacted 001's call; run the migration again after it. */
const step: MigrationStep = {
  name: "002-check-upgrade@emitter",
  description: "Check the Safe enacted the upgrade: implementation, level and USDC minimum",
  action: async (ctx) => {
    const { publicClient } = ctx.wallet.ethereum;
    const deployed = ctx.outputs["001-deploy-emitter-impl"];
    const proxy = getAddress(deployed.proxyAddress);
    const usdc = getAddress(deployed.asset);

    const slot = await publicClient.getStorageAt({ address: proxy, slot: IMPL_SLOT });
    const impl = getAddress(`0x${(slot ?? "0x").slice(-40)}`);
    if (impl !== getAddress(deployed.implAddress)) {
      throw new Error(`emitter runs ${impl}, not ${deployed.implAddress}: the Safe call has not enacted`);
    }

    const [level, min] = await Promise.all([
      publicClient.readContract({ address: proxy, abi: emitterAbi, functionName: "CONSISTENCY_LEVEL" }),
      publicClient.readContract({ address: proxy, abi: emitterAbi, functionName: "minNetAmount", args: [usdc] }),
    ]);
    if (level !== 200) throw new Error(`emitter publishes at ${level}, expected 200`);
    if (min !== USDC_MIN_NET) throw new Error(`emitter USDC minimum ${min}, expected ${USDC_MIN_NET}`);

    return { implAddress: impl, consistencyLevel: String(level), minNetAmount: String(min) };
  },
};

export default step;
