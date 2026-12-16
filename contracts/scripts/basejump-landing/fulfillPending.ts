import "dotenv/config";

import { isAddress, parseAbi } from "viem";

import { args } from "@whm/common";
import { wallet } from "@whm/common/evm";

const { requiredArg, requiredEnv } = args;
const { getWallet } = wallet;

const landingAbi = parseAbi([
  "function lanes(address destAsset) view returns (uint64 head, uint64 tail)",
  "function payouts(address destAsset, uint64 id) view returns (address sourceAsset, uint128 amount, bytes32 recipient)",
  "function fulfillPending(address destAsset)",
]);

function getConfig() {
  const rpcUrl = requiredEnv("RPC");
  const chainId = requiredEnv("CHAIN_ID");

  const privateKey = process.env.PK_LANDING || process.env.PK || requiredArg("--pk");
  const proxy = requiredArg("--proxy");
  const asset = requiredArg("--asset");

  if (!isAddress(proxy)) throw new Error("Invalid proxy address.");
  if (!isAddress(asset)) throw new Error("Invalid destination asset address.");

  return {
    rpcUrl,
    chainId: Number(chainId),
    privateKey: privateKey as `0x${string}`,
    proxy: proxy as `0x${string}`,
    asset: asset as `0x${string}`,
  };
}

/** Pays the lane of one destination asset, head first, while the pool covers it. */
async function main() {
  const config = getConfig();
  const { publicClient, walletClient } = getWallet(config.rpcUrl, config.chainId, config.privateKey);

  const [head, tail] = await publicClient.readContract({
    address: config.proxy,
    abi: landingAbi,
    functionName: "lanes",
    args: [config.asset],
  });

  console.log(`Pending in ${config.asset}: ${tail - head} (head=${head}, tail=${tail})`);

  for (let id = head; id < tail; id++) {
    const [sourceAsset, amount, recipient] = await publicClient.readContract({
      address: config.proxy,
      abi: landingAbi,
      functionName: "payouts",
      args: [config.asset, id],
    });
    console.log(`\n[${id}] sourceAsset=${sourceAsset} amount=${amount} recipient=${recipient}`);

    console.log("     Fulfilling...");
    const hash = await walletClient.writeContract({
      address: config.proxy,
      abi: landingAbi,
      functionName: "fulfillPending",
      args: [config.asset],
      gas: 1_000_000n,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`     Tx: ${receipt.transactionHash} (status: ${receipt.status})`);
    if (receipt.status !== "success") break;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
