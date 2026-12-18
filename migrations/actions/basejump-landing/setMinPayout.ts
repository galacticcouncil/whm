import type { ifs } from "@whm/common/evm";
import type { WalletContext } from "../types";

import basejumpLandingJson from "../../../contracts/out/BasejumpLanding.sol/BasejumpLanding.json";

export type SetMinPayoutParams = WalletContext & {
  basejumpLandingAddress: `0x${string}`;
  destAsset: `0x${string}`;
  min: bigint;
};

export type SetMinPayoutResult = {
  txHash: string;
  destAsset: string;
  min: string;
};

export async function setMinPayout(
  params: SetMinPayoutParams,
): Promise<SetMinPayoutResult> {
  const { publicClient, walletClient, basejumpLandingAddress, destAsset, min } = params;
  const { abi } = basejumpLandingJson as ifs.ContractArtifact;

  const txHash = await walletClient.writeContract({
    address: basejumpLandingAddress,
    abi,
    functionName: "setMinPayout",
    args: [destAsset, min],
  });
  await publicClient.waitForTransactionReceipt({ hash: txHash });

  return {
    txHash,
    destAsset,
    min: String(min),
  };
}
