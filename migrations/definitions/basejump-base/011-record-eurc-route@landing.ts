import { encodeFunctionData, getAddress, pad, parseAbi } from "viem";

import type { MigrationStep } from "./types";

const landingAbi = parseAbi([
  "function owner() view returns (address)",
  "function destAssetFor(address) view returns (address)",
  "function authorizedBridges(address) view returns (bool)",
  "function setDestAsset(address,address)",
  "function setAuthorizedBridge(address,bool)",
]);

const managerAbi = parseAbi([
  "function token() view returns (address)",
  "function getPeer(uint16) view returns ((bytes32 peerAddress, uint8 tokenDecimals))",
]);

const ZERO = "0x0000000000000000000000000000000000000000";

/** Sends nothing. Checks the landing and the EURC settlement leg, then records the TC motion's two calls. */
const step: MigrationStep = {
  name: "011-record-eurc-route@landing",
  description: "Record the landing calls for the TC motion that opens the corridor (no transaction)",
  action: async (ctx) => {
    const required = (k: string) => {
      if (!ctx.env[k]) throw new Error(`Missing ${k}`);
      return ctx.env[k] as string;
    };
    const { publicClient } = ctx.wallet.hydration;

    const landing = getAddress(required("HYDRATION_LANDING"));
    const sourceAsset = getAddress(required("EURC_SOURCE_ASSET"));
    const destAsset = getAddress(required("EURC_DEST_ASSET"));
    const receiver = getAddress(ctx.outputs["006-deploy-receiver"].proxyAddress);
    const hydrationManager = getAddress(required("EURC_NTT_MANAGER_HYDRATION"));
    const baseManager = getAddress(required("EURC_NTT_MANAGER"));

    // The destination asset must be what the settlement leg delivers.
    const [token, peer, owner, currentDest, authorized] = await Promise.all([
      publicClient.readContract({ address: hydrationManager, abi: managerAbi, functionName: "token" }),
      publicClient.readContract({
        address: hydrationManager,
        abi: managerAbi,
        functionName: "getPeer",
        args: [Number(required("WORMHOLE_ID_BASE"))],
      }),
      publicClient.readContract({ address: landing, abi: landingAbi, functionName: "owner" }),
      publicClient.readContract({ address: landing, abi: landingAbi, functionName: "destAssetFor", args: [sourceAsset] }),
      publicClient.readContract({ address: landing, abi: landingAbi, functionName: "authorizedBridges", args: [receiver] }),
    ]);
    if (getAddress(token) !== destAsset) {
      throw new Error(`EURC_DEST_ASSET ${destAsset} is not the Hydration EURC manager's token() ${token}`);
    }
    if (peer.peerAddress.toLowerCase() !== pad(baseManager, { size: 32 }).toLowerCase()) {
      throw new Error(`Hydration manager ${hydrationManager} peers with ${peer.peerAddress}, not ${baseManager}`);
    }
    if (currentDest !== ZERO && getAddress(currentDest) !== destAsset) {
      throw new Error(`landing maps ${sourceAsset} to ${currentDest}, expected ${ZERO} or ${destAsset}`);
    }

    const setDestAssetCalldata = encodeFunctionData({
      abi: landingAbi,
      functionName: "setDestAsset",
      args: [sourceAsset, destAsset],
    });
    const setAuthorizedBridgeCalldata = encodeFunctionData({
      abi: landingAbi,
      functionName: "setAuthorizedBridge",
      args: [receiver, true],
    });

    console.log(`\n  TC motion for the landing owner (${owner}), to = ${landing}, in this order:`);
    console.log(`    1. setDestAsset(${sourceAsset}, ${destAsset})  current=${currentDest}`);
    console.log(`       data: ${setDestAssetCalldata}`);
    console.log(`    2. setAuthorizedBridge(${receiver}, true)  current=${authorized}`);
    console.log(`       data: ${setAuthorizedBridgeCalldata}`);

    return {
      landing,
      landingOwner: owner,
      receiver,
      sourceAsset,
      destAsset,
      destAssetBefore: currentDest,
      receiverAuthorizedBefore: String(authorized),
      setDestAssetCalldata,
      setAuthorizedBridgeCalldata,
    };
  },
};

export default step;
