import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { verify } from "../verify-neckwork.mjs";

/** The GovernanceDispatcher implementation and its proxy, as the governance-hydration migration records them. */
export const GOVERNANCE_HYDRATION = {
  migration: "governance-hydration",
  steps: [
    ["001-deploy-dispatcher-implementation", "implAddress", "GovernanceDispatcher"],
    ["002-deploy-dispatcher-proxy", "proxyAddress", "ERC1967Proxy"],
  ],
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  verify(GOVERNANCE_HYDRATION).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
