import { encodeFunctionData, getAddress, type Address } from "viem";

import type { ifs } from "@whm/common/evm";
import { forgeArtifact } from "@whm/common/evm/artifacts";
import type { WalletContext } from "../types";

import nttPauserJson from "../../../contracts/out/NttPauser.sol/NttPauser.json";

const erc1967ProxyJson = forgeArtifact("ERC1967Proxy");

export type DeployParams = WalletContext & {
  owner: Address;
  members: Address[];
};

export type DeployResult = {
  implAddress: string;
  implDeployTxHash: string;
  proxyAddress: string;
  deployTxHash: string;
  owner: string;
  members: string;
};

/**
 * Deploys the NttPauser implementation and an ERC-1967 proxy that runs `initialize(owner, members)`
 * in its constructor, so it is never live uninitialized, then reads the configuration back.
 *
 * The owner must be the keyless emergency admin: it owns every Hydration manager, so one TC motion
 * hands their pauser role to the proxy, and it alone changes members or upgrades.
 *
 * @param params Deployer wallet, owner and initial members.
 * @returns Implementation and proxy addresses with their deploy txs, and the configuration as read from chain.
 */
export async function deploy(params: DeployParams): Promise<DeployResult> {
  const { publicClient, walletClient, owner, members } = params;
  const { abi, bytecode } = nttPauserJson as ifs.ContractArtifact;

  const ownerCode = await publicClient.getCode({ address: owner });
  if (ownerCode && ownerCode !== "0x") throw new Error(`Owner unexpectedly has EVM code: ${owner}`);

  const implHash = await walletClient.deployContract({ abi, bytecode: bytecode.object, args: [] });
  const implReceipt = await publicClient.waitForTransactionReceipt({ hash: implHash });
  if (implReceipt.status !== "success" || !implReceipt.contractAddress) {
    throw new Error(`Implementation deployment failed: ${implHash}`);
  }
  const implAddress = implReceipt.contractAddress;

  const initializeData = encodeFunctionData({ abi, functionName: "initialize", args: [owner, members] });
  const proxyHash = await walletClient.deployContract({
    abi: erc1967ProxyJson.abi,
    bytecode: erc1967ProxyJson.bytecode.object,
    args: [implAddress, initializeData],
  });
  const proxyReceipt = await publicClient.waitForTransactionReceipt({ hash: proxyHash });
  if (proxyReceipt.status !== "success" || !proxyReceipt.contractAddress) {
    throw new Error(`Proxy deployment failed: ${proxyHash}`);
  }
  const proxyAddress = proxyReceipt.contractAddress;

  const [configuredOwner, configuredMembers] = (await Promise.all([
    publicClient.readContract({ address: proxyAddress, abi, functionName: "owner" }),
    publicClient.readContract({ address: proxyAddress, abi, functionName: "members" }),
  ])) as [Address, Address[]];
  if (getAddress(configuredOwner) !== owner) throw new Error(`Pauser owner mismatch: ${configuredOwner}`);
  if (
    configuredMembers.length !== members.length ||
    configuredMembers.some((member, i) => getAddress(member) !== members[i])
  ) {
    throw new Error(`Pauser members mismatch: ${configuredMembers.join(",")}`);
  }

  return {
    implAddress,
    implDeployTxHash: implReceipt.transactionHash,
    proxyAddress,
    deployTxHash: proxyReceipt.transactionHash,
    owner,
    members: members.join(","),
  };
}
