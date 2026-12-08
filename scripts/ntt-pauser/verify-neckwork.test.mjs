import assert from "node:assert/strict";
import test from "node:test";
import { targets } from "../verify-neckwork.mjs";
import { NTT_PAUSER } from "./verify-neckwork.mjs";

const impl = `0x${"12".repeat(20)}`;
const proxy = `0x${"56".repeat(20)}`;
const implTx = `0x${"34".repeat(32)}`;
const proxyTx = `0x${"78".repeat(32)}`;
const state = (output = { implAddress: impl, implDeployTxHash: implTx, proxyAddress: proxy, deployTxHash: proxyTx }) => ({
  environment: "prod", migration: "ntt-pauser", completedAt: "2026-12-08",
  steps: [{ name: "001-deploy-pauser", status: "completed", output }],
});

test("selects the implementation and the proxy from the one deploy step, each with its own tx", () => {
  assert.deepEqual(targets(state(), NTT_PAUSER), [
    { address: impl, tx: implTx, contract: "NttPauser" },
    { address: proxy, tx: proxyTx, contract: "ERC1967Proxy" },
  ]);
});

test("rejects another migration's state and a missing implementation tx", () => {
  assert.throws(() => targets({ ...state(), migration: "governance-hydration" }, NTT_PAUSER));
  assert.throws(() => targets(state({ implAddress: impl, proxyAddress: proxy, deployTxHash: proxyTx }), NTT_PAUSER));
});
