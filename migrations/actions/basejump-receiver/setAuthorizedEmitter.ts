import { parseAbi } from "viem";

import type { ifs } from "@whm/common/evm";
import type { WalletContext } from "../types";

import receiverJson from "../../../contracts/out/BasejumpReceiver.sol/BasejumpReceiver.json";

const bindAbi = parseAbi([
  "function sourceChain() view returns (uint16)",
  "function authorizedEmitters(uint16) view returns (bytes32)",
]);

export type SetAuthorizedEmitterParams = WalletContext & {
  receiverAddress: `0x${string}`;
  emitter: `0x${string}`;
  emitterChain: number;
};

export type SetAuthorizedEmitterResult = {
  txHash: string;
  emitterChain: string;
  emitter: string;
};

export async function setAuthorizedEmitter(
  params: SetAuthorizedEmitterParams,
): Promise<SetAuthorizedEmitterResult> {
  const { publicClient, walletClient, receiverAddress, emitter, emitterChain } = params;
  const { abi } = receiverJson as ifs.ContractArtifact;

  const txHash = await walletClient.writeContract({
    address: receiverAddress,
    abi,
    functionName: "setAuthorizedEmitter",
    args: [emitterChain, emitter],
  });
  await publicClient.waitForTransactionReceipt({ hash: txHash });

  // The bind is set once, so check the pair the receiver now holds.
  const [chain, bound] = await Promise.all([
    publicClient.readContract({ address: receiverAddress, abi: bindAbi, functionName: "sourceChain" }),
    publicClient.readContract({ address: receiverAddress, abi: bindAbi, functionName: "authorizedEmitters", args: [emitterChain] }),
  ]);
  if (chain !== emitterChain || bound.toLowerCase() !== emitter.toLowerCase()) {
    throw new Error(`receiver bound (${chain}, ${bound}), expected (${emitterChain}, ${emitter})`);
  }

  return {
    txHash,
    emitterChain: String(emitterChain),
    emitter,
  };
}
