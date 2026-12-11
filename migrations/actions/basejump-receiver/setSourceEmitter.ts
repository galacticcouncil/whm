import type { ifs } from "@whm/common/evm";
import type { WalletContext } from "../types";

import receiverJson from "../../../contracts/out/BasejumpReceiver.sol/BasejumpReceiver.json";

export type SetSourceEmitterParams = WalletContext & {
  receiverAddress: `0x${string}`;
  emitter: `0x${string}`;
  emitterChain: number;
};

export type SetSourceEmitterResult = {
  txHash: string;
  emitterChain: string;
  emitter: string;
};

/**
 * Binds the receiver's one source (chain, emitter). Set once: a second call reverts
 * `SourceEmitterAlreadySet`, so this is the corridor's go-live switch and cannot be re-pointed
 * later. Read back before returning: a receipt alone does not prove the pair the receiver holds.
 */
export async function setSourceEmitter(params: SetSourceEmitterParams): Promise<SetSourceEmitterResult> {
  const { publicClient, walletClient, receiverAddress, emitter, emitterChain } = params;
  const { abi } = receiverJson as ifs.ContractArtifact;

  const txHash = await walletClient.writeContract({
    address: receiverAddress,
    abi,
    functionName: "setSourceEmitter",
    args: [emitterChain, emitter],
  });
  await publicClient.waitForTransactionReceipt({ hash: txHash });

  const [chain, bound] = await Promise.all([
    publicClient.readContract({ address: receiverAddress, abi, functionName: "sourceChain" }),
    publicClient.readContract({ address: receiverAddress, abi, functionName: "sourceEmitter" }),
  ]);
  if (Number(chain) !== emitterChain || String(bound).toLowerCase() !== emitter.toLowerCase()) {
    throw new Error(`receiver bound (${chain}, ${bound}), expected (${emitterChain}, ${emitter})`);
  }

  return {
    txHash,
    emitterChain: String(emitterChain),
    emitter,
  };
}
