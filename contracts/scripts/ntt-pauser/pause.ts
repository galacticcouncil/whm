import "dotenv/config";

import { getAddress, isAddress, parseAbi, parseEventLogs, type Address } from "viem";

import { args } from "@whm/common";
import { ifs, wallet } from "@whm/common/evm";

import nttPauserJson from "../../out/NttPauser.sol/NttPauser.json";

const { optionalArg, requiredArg, requiredEnv } = args;
const { getWallet } = wallet;

/** Every Hydration NTT manager, per hydration-ntt's token `deployment.json` (chains.Hydration.manager). */
const MANAGERS: Record<string, Address> = {
  dai: "0xcFd576F88C90844AEBF45378Fd09931281D8b14d",
  eurc: "0x8dd1286A29dF5a2785FB638d6fB1598144Cfbc4C",
  hdx: "0x16Ac5B8d9078ed4cf5A522F907fd9dDb6C8841f1",
  hollar: "0x4188f147eec68921C1ee2d72898a263722a76844",
  hype: "0x76FA328577Ee8A0E1872eD182c1bcd0A2dB47750",
  jitosol: "0xcE73C15B9ED02413066DE5B904A36F8e8f9B5331",
  near: "0x374E5239a2342Be6Bf31B410EC03984D03A8b7dE",
  prime: "0xFCaF4aA069C565d25539028970703F01e47D3E0B",
  sol: "0x9e200C0f28D92D296b201D96C8269d3CAFFfA9FF",
  spy: "0x4382cC762FdbB90d756FF5F2f099a76281f1A2aF",
  sui: "0x978443f00cAB6b09445140321EC73a221ebFF5F8",
  susds: "0x1973E7044d9A7C7bB2d6ea1693A296a9e4B7E448",
  usdc: "0xEcEab64542A875C4472671D9Ed1E690cdD4e28fC",
  usdt: "0x5E6C488103b47F804824AE15861638af4C436795",
  wbtc: "0x6BFca089916c045b0Ca4A09B655aF9F926189993",
  weth: "0xB5cEf790D52A57fa619eD96eDd64c5328F3DCFb7",
  zec: "0xe20cED5f5798cD4FeBc7aE182309b9f51345e0cC",
};

const managerAbi = parseAbi(["function isPaused() view returns (bool)"]);

/**
 * Reads the run configuration from env and flags.
 * @returns RPC, chain, the member's key, the pauser proxy and the managers to pause.
 */
function getConfig() {
  const rpcUrl = requiredEnv("RPC");
  const chainId = requiredEnv("CHAIN_ID");

  const privateKey = process.env.PK || requiredArg("--pk");
  const pauser = requiredArg("--pauser");
  const tokens = optionalArg("--token");

  if (!isAddress(pauser)) throw new Error("Invalid pauser address.");

  const names = tokens ? tokens.split(",").map((t) => t.trim().toLowerCase()) : Object.keys(MANAGERS);
  const managers = names.map((name) => {
    const manager = MANAGERS[name];
    if (!manager) throw new Error(`Unknown token ${name}; known: ${Object.keys(MANAGERS).join(",")}`);
    return manager;
  });

  return {
    rpcUrl,
    chainId: Number(chainId),
    privateKey: privateKey as `0x${string}`,
    pauser: getAddress(pauser),
    names,
    managers,
  };
}

/**
 * Pauses the chosen Hydration NTT managers through NttPauser in one transaction, as a member.
 *
 * Usage:
 *   RPC=… CHAIN_ID=222222 PK=0x… npx tsx contracts/scripts/ntt-pauser/pause.ts --pauser 0x… [--token usdc,weth]
 *
 * With no --token every manager is paused. The pauser is best effort per manager, so the result
 * lists each one that failed and re-reads `isPaused()` on all of them.
 */
async function main() {
  const config = getConfig();
  const { publicClient, walletClient, account } = getWallet(config.rpcUrl, config.chainId, config.privateKey);
  const { abi } = nttPauserJson as ifs.ContractArtifact;

  const isMember = await publicClient.readContract({
    address: config.pauser,
    abi,
    functionName: "isMember",
    args: [account.address],
  });
  if (!isMember) throw new Error(`${account.address} is not an NttPauser member.`);

  console.log(`Pausing ${config.names.join(", ")} via ${config.pauser} as ${account.address}...`);
  const { request } = await publicClient.simulateContract({
    account,
    address: config.pauser,
    abi,
    functionName: "pause",
    args: [config.managers],
  });
  const hash = await walletClient.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Pause reverted: ${hash}`);
  console.log("Tx:", hash);

  const logs = parseEventLogs({ abi, logs: receipt.logs }) as { eventName: string; args: any }[];
  for (const log of logs) {
    if (log.eventName === "PauseFailed") console.log(`  failed  ${log.args.manager}  ${log.args.reason}`);
    if (log.eventName === "Paused") {
      const { paused, skipped, failed } = log.args;
      console.log(`Paused ${paused}, already paused ${skipped}, failed ${failed}.`);
    }
  }

  const states = await Promise.all(
    config.managers.map((address) => publicClient.readContract({ address, abi: managerAbi, functionName: "isPaused" })),
  );
  config.names.forEach((name, i) => console.log(`  ${name.padEnd(8)} ${config.managers[i]}  ${states[i] ? "paused" : "NOT PAUSED"}`));
  if (states.some((paused) => !paused)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
