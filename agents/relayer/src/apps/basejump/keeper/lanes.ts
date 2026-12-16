import { parseAbi, zeroAddress, type Address, type Hex } from "viem";

import type { ChainClients } from "../../../clients/hydration";

export const landingAbi = parseAbi([
  "function lanes(address destAsset) view returns (uint64 head, uint64 tail)",
  "function payouts(address destAsset, uint64 id) view returns (address sourceAsset, uint128 amount, bytes32 recipient)",
  "function fulfillPending(address destAsset) external",
  "error NoPendingTransfers()",
  "error InsufficientBalance()",
  "error DispatchFailed()",
]);

const erc20Abi = parseAbi(["function balanceOf(address who) view returns (uint256)"]);

const receiverAbi = parseAbi(["function landing() view returns (bytes32)"]);

export interface Lane {
  head: bigint;
  tail: bigint;
  /** The head payout; absent when the lane is empty. */
  entry?: { amount: bigint; recipient: Hex };
  /** The landing's balance of the lane's asset. */
  balance: bigint;
}

/** One destination asset's lane at the latest block. */
export async function readLane(clients: ChainClients, landing: Address, asset: Address): Promise<Lane> {
  const { publicClient } = clients;
  const [head, tail] = await publicClient.readContract({
    address: landing,
    abi: landingAbi,
    functionName: "lanes",
    args: [asset],
  });
  if (head === tail) return { head, tail, balance: 0n };
  const [[, amount, recipient], balance] = await Promise.all([
    publicClient.readContract({ address: landing, abi: landingAbi, functionName: "payouts", args: [asset, head] }),
    publicClient.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [landing] }),
  ]);
  return { head, tail, entry: { amount, recipient }, balance };
}

/** The distinct non-zero landings behind the given receivers. */
export async function landingsOf(clients: ChainClients, receivers: Address[]): Promise<Address[]> {
  const found = new Set<Address>();
  for (const receiver of receivers) {
    const word = await clients.publicClient.readContract({
      address: receiver,
      abi: receiverAbi,
      functionName: "landing",
    });
    const addr = `0x${word.slice(-40)}`.toLowerCase() as Address;
    if (addr !== zeroAddress) found.add(addr);
  }
  return [...found];
}
