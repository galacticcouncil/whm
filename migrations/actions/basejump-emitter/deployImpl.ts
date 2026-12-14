import { parseAbi } from "viem";

import type { ifs } from "@whm/common/evm";
import type { WalletContext } from "../types";

import emitterJson from "../../../contracts/out/BasejumpEmitter.sol/BasejumpEmitter.json";

const levelAbi = parseAbi(["function CONSISTENCY_LEVEL() view returns (uint8)"]);

export type DeployImplParams = WalletContext & {
  consistencyLevel: 200 | 201;
};

export type DeployImplResult = {
  implAddress: `0x${string}`;
  consistencyLevel: string;
};

/** Deploys an implementation and reads its level back before any proxy points at it. */
export async function deployImpl(params: DeployImplParams): Promise<DeployImplResult> {
  const { publicClient, walletClient, consistencyLevel } = params;
  const { abi, bytecode } = emitterJson as ifs.ContractArtifact;

  if (consistencyLevel !== 200 && consistencyLevel !== 201) {
    throw new Error(`consistencyLevel must be 200 or 201, got ${consistencyLevel}`);
  }

  const hash = await walletClient.deployContract({ abi, bytecode: bytecode.object, args: [consistencyLevel] });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) {
    throw new Error("Implementation deployment failed — no contract address.");
  }
  const implAddress = receipt.contractAddress;

  const level = await publicClient.readContract({ address: implAddress, abi: levelAbi, functionName: "CONSISTENCY_LEVEL" });
  if (level !== consistencyLevel) {
    throw new Error(`implementation ${implAddress} reports CONSISTENCY_LEVEL ${level}, expected ${consistencyLevel}`);
  }

  return { implAddress, consistencyLevel: String(level) };
}
