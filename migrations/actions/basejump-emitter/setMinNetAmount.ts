import { parseAbi } from "viem";

import type { WalletContext } from "../types";

const emitterAbi = parseAbi([
  "function setMinNetAmount(address asset, uint256 min)",
  "function minNetAmount(address asset) view returns (uint256)",
]);

export type SetMinNetAmountParams = WalletContext & {
  emitterAddress: `0x${string}`;
  asset: `0x${string}`;
  min: bigint;
};

export type SetMinNetAmountResult = {
  txHash: string;
  asset: string;
  min: string;
};

export async function setMinNetAmount(params: SetMinNetAmountParams): Promise<SetMinNetAmountResult> {
  const { publicClient, walletClient, emitterAddress, asset, min } = params;

  const txHash = await walletClient.writeContract({
    address: emitterAddress,
    abi: emitterAbi,
    functionName: "setMinNetAmount",
    args: [asset, min],
  });
  await publicClient.waitForTransactionReceipt({ hash: txHash });

  const read = await publicClient.readContract({
    address: emitterAddress,
    abi: emitterAbi,
    functionName: "minNetAmount",
    args: [asset],
  });
  if (read !== min) throw new Error(`emitter minNetAmount(${asset}) = ${read}, expected ${min}`);

  return { txHash, asset, min: String(min) };
}
