import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { verify } from "../verify-neckwork.mjs";

/** The NttPauser implementation and its proxy, as the ntt-pauser migration records them. */
export const NTT_PAUSER = {
  migration: "ntt-pauser",
  steps: [
    ["001-deploy-pauser", "implAddress", "NttPauser", "implDeployTxHash"],
    ["001-deploy-pauser", "proxyAddress", "ERC1967Proxy"],
  ],
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  verify(NTT_PAUSER).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
