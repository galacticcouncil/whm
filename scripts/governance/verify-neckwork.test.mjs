import assert from "node:assert/strict";
import test from "node:test";
import { targets } from "../verify-neckwork.mjs";
import { GOVERNANCE_HYDRATION } from "./verify-neckwork.mjs";

const address = `0x${"12".repeat(20)}`;
const tx = `0x${"34".repeat(32)}`;
const state = () => ({
  environment: "prod", migration: "governance-hydration", completedAt: "2026-10-15",
  steps: [
    { name: "001-deploy-dispatcher-implementation", status: "completed", output: { implAddress: address, deployTxHash: tx } },
    { name: "002-deploy-dispatcher-proxy", status: "completed", output: { proxyAddress: address, deployTxHash: tx } },
  ],
});

test("selects the dispatcher implementation and proxy and rejects another migration's state", () => {
  assert.deepEqual(targets(state(), GOVERNANCE_HYDRATION).map((target) => target.contract), ["GovernanceDispatcher", "ERC1967Proxy"]);
  assert.throws(() => targets({ ...state(), migration: "ntt-pauser" }, GOVERNANCE_HYDRATION));
});
