import { encodeFunctionData, getAddress, pad, parseAbi, type Hex } from "viem";

import type { ifs } from "@whm/common/evm";
import type { WalletContext } from "../types";

import receiverJson from "../../../contracts/out/BasejumpReceiver.sol/BasejumpReceiver.json";

// ERC-1967 implementation slot: bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1).
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const receiverAbi = parseAbi([
  "function owner() view returns (address)",
  "function authorizedEmitters(uint16) view returns (bytes32)",
  "function sourceChain() view returns (uint16)",
  "function proxiableUUID() view returns (bytes32)",
  "function setAuthorizedEmitter(uint16 chain, bytes32 emitter)",
  "function upgradeToAndCall(address impl, bytes data) payable",
]);

export type DeployImplParams = WalletContext & {
  proxy: Hex;
  sourceChain: number;
  /** The corridor's source emitter, an H160 on the source chain. */
  sourceEmitter: Hex;
};

export type DeployImplResult = {
  implAddress: string;
  currentImplAddress: string;
  proxyAddress: string;
  proxyOwner: string;
  sourceChain: string;
  sourceEmitter: string;
  // setAuthorizedEmitter(sourceChain, sourceEmitter), run inside the upgrade so the proxy is never
  // live on the new code unbound.
  bindCalldata: string;
  // upgradeToAndCall(implAddress, bindCalldata), to = proxyAddress — what the proxy owner submits.
  upgradeCalldata: string;
};

// Implementation only: the proxy owner is governance, so the upgrade is handed off as calldata.
export async function deployImpl(params: DeployImplParams): Promise<DeployImplResult> {
  const { publicClient, walletClient, proxy, sourceChain } = params;
  const { abi, bytecode } = receiverJson as ifs.ContractArtifact;
  const sourceEmitter = pad(getAddress(params.sourceEmitter), { size: 32 }).toLowerCase() as Hex;

  const slot = await publicClient.getStorageAt({ address: proxy, slot: IMPL_SLOT });
  const currentImplAddress = getAddress(`0x${(slot ?? "0x").slice(-40)}`);
  const [proxyOwner, live] = await Promise.all([
    publicClient.readContract({ address: proxy, abi: receiverAbi, functionName: "owner" }),
    publicClient.readContract({ address: proxy, abi: receiverAbi, functionName: "authorizedEmitters", args: [sourceChain] }),
  ]);

  // The bind can never be changed by a call, so it must be the emitter the corridor already uses.
  if (live.toLowerCase() !== sourceEmitter) {
    throw new Error(`live authorizedEmitters(${sourceChain}) = ${live}, expected ${sourceEmitter}`);
  }

  const implHash = await walletClient.deployContract({ abi, bytecode: bytecode.object, args: [] });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: implHash });
  if (!receipt.contractAddress) throw new Error("Implementation deployment failed — no contract address.");
  const implAddress = receipt.contractAddress;

  const uuid = await publicClient.readContract({ address: implAddress, abi: receiverAbi, functionName: "proxiableUUID" });
  if (uuid !== IMPL_SLOT) throw new Error(`proxiableUUID mismatch: ${uuid}`);

  const bindCalldata = encodeFunctionData({
    abi: receiverAbi,
    functionName: "setAuthorizedEmitter",
    args: [sourceChain, sourceEmitter],
  });
  const upgradeCalldata = encodeFunctionData({
    abi: receiverAbi,
    functionName: "upgradeToAndCall",
    args: [implAddress, bindCalldata],
  });

  // The motion must succeed from the owner against today's state.
  await publicClient.call({ account: proxyOwner, to: proxy, data: upgradeCalldata });

  return {
    implAddress,
    currentImplAddress,
    proxyAddress: proxy,
    proxyOwner,
    sourceChain: String(sourceChain),
    sourceEmitter,
    bindCalldata,
    upgradeCalldata,
  };
}
