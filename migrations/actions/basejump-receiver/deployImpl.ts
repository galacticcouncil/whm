import { encodeFunctionData, getAbiItem, getAddress, pad, type Hex } from "viem";

import type { ifs } from "@whm/common/evm";
import type { WalletContext } from "../types";

import receiverJson from "../../../contracts/out/BasejumpReceiver.sol/BasejumpReceiver.json";

// ERC-1967 implementation slot: bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1).
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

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
  // setSourceEmitter(sourceChain, sourceEmitter) — run inside the upgrade, so the proxy is never
  // live on the new code unbound.
  bindCalldata: string;
  // upgradeToAndCall(implAddress, bindCalldata), to = proxyAddress — what the proxy owner submits.
  upgradeCalldata: string;
};

// Implementation only: the proxy is owner-gated and the owner is governance, so the upgrade is
// handed off as calldata rather than sent here.
export async function deployImpl(params: DeployImplParams): Promise<DeployImplResult> {
  const { publicClient, walletClient, proxy, sourceChain } = params;
  const { abi, bytecode } = receiverJson as ifs.ContractArtifact;
  const sourceEmitter = pad(getAddress(params.sourceEmitter), { size: 32 }).toLowerCase() as Hex;

  if (!getAbiItem({ abi, name: "setSourceEmitter" })) {
    throw new Error("receiver artifact has no setSourceEmitter — stale contracts/out?");
  }

  const slot = await publicClient.getStorageAt({ address: proxy, slot: IMPL_SLOT });
  const currentImplAddress = getAddress(`0x${(slot ?? "0x").slice(-40)}`);
  const proxyOwner = (await publicClient.readContract({ address: proxy, abi, functionName: "owner" })) as Hex;

  // The pair bound here can never be changed by a call, so it must be the one the corridor
  // already delivers from, read from the live proxy rather than trusted from env alone.
  const live = (await publicClient.readContract({
    address: proxy,
    abi,
    functionName: "authorizedEmitters",
    args: [sourceChain],
  })) as Hex;
  if (live.toLowerCase() !== sourceEmitter) {
    throw new Error(`live authorizedEmitters(${sourceChain}) = ${live}, expected ${sourceEmitter}`);
  }

  // A proxy already on the pinned code refuses a second bind, so the motion would revert.
  let bound: Hex | undefined;
  try {
    bound = (await publicClient.readContract({ address: proxy, abi, functionName: "sourceEmitter" })) as Hex;
  } catch {
    bound = undefined; // the deployed code predates the pin
  }
  if (bound && !/^0x0+$/.test(bound)) {
    throw new Error(`receiver already bound to ${bound}; nothing to upgrade for`);
  }

  const implHash = await walletClient.deployContract({ abi, bytecode: bytecode.object, args: [] });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: implHash });
  if (!receipt.contractAddress) throw new Error("Implementation deployment failed — no contract address.");
  const implAddress = receipt.contractAddress;

  // UUPS sanity: the new implementation must claim the slot the proxy delegates through.
  const uuid = await publicClient.readContract({ address: implAddress, abi, functionName: "proxiableUUID" });
  if (uuid !== IMPL_SLOT) throw new Error(`proxiableUUID mismatch: ${uuid}`);

  const bindCalldata = encodeFunctionData({ abi, functionName: "setSourceEmitter", args: [sourceChain, sourceEmitter] });
  const upgradeCalldata = encodeFunctionData({
    abi,
    functionName: "upgradeToAndCall",
    args: [implAddress, bindCalldata],
  });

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
