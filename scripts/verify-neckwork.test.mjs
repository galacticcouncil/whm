import assert from "node:assert/strict";
import test from "node:test";
import { requireMatch, targets } from "./verify-neckwork.mjs";

const address = `0x${"12".repeat(20)}`;
const tx = `0x${"34".repeat(32)}`;
const deployment = {
  migration: "example",
  steps: [
    ["001-deploy", "implAddress", "Impl", "implDeployTxHash"],
    ["001-deploy", "proxyAddress", "ERC1967Proxy"],
  ],
};
const state = () => ({
  environment: "prod", migration: "example", completedAt: "2026-10-15",
  steps: [{ name: "001-deploy", status: "completed", output: { implAddress: address, implDeployTxHash: tx, proxyAddress: address, deployTxHash: tx } }],
});

test("selects every recorded deployment and rejects fork or incomplete state", () => {
  assert.deepEqual(targets(state(), deployment).map((target) => target.contract), ["Impl", "ERC1967Proxy"]);
  assert.throws(() => targets({ ...state(), environment: "fork" }, deployment));
  assert.throws(() => targets({ ...state(), completedAt: null }, deployment));
  const missing = state();
  missing.steps[0].output.proxyAddress = "";
  assert.throws(() => targets(missing, deployment));
  const noTx = state();
  delete noTx.steps[0].output.implDeployTxHash;
  assert.throws(() => targets(noTx, deployment));
});

test("requires a runtime match for the requested chain and address", () => {
  const record = { chainId: "222222", address, runtimeMatch: "match" };
  assert.equal(requireMatch(record, address), record);
  assert.doesNotThrow(() => requireMatch({ ...record, runtimeMatch: "exact_match" }, address));
  for (const change of [
    { runtimeMatch: null, match: "exact_match" }, { runtimeMatch: "unknown" },
    { chainId: "1" }, { address: `0x${"56".repeat(20)}` },
  ]) assert.throws(() => requireMatch({ ...record, ...change }, address));
});
