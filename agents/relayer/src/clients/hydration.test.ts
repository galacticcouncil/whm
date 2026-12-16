import assert from "node:assert/strict";
import test from "node:test";

import { parseAbi } from "viem";

import { hydration } from "../chains";
import { receiveMessage, submit, type ChainClients } from "./hydration";

const abi = parseAbi(["function receiveMessage(bytes vaa) external"]);
const TO = `0x${"22".repeat(20)}` as const;

/** Clients whose wallet records each write; the chain's own fees are 2 * 100 + 0. */
function recording() {
  const writes: Record<string, unknown>[] = [];
  const clients = {
    account: { address: `0x${"11".repeat(20)}` },
    publicClient: {
      simulateContract: async () => ({}),
      getBlock: async () => ({ baseFeePerGas: 100n }),
      request: async () => "0x0",
    },
    wallet: {
      chain: hydration,
      writeContract: async (args: Record<string, unknown>) => {
        writes.push(args);
        return `0x${"33".repeat(32)}`;
      },
    },
  } as unknown as ChainClients;
  return { clients, writes };
}

test("submit sends with the fees it is given, either shape", async () => {
  const { clients, writes } = recording();
  const call = { to: TO, abi, functionName: "receiveMessage", args: ["0x01"] };
  await submit(clients, call, 7, { fees: { kind: "eip1559", maxFeePerGas: 1125n, maxPriorityFeePerGas: 1n } });
  await submit(clients, call, 7, { fees: { kind: "legacy", gasPrice: 999n } });
  await receiveMessage(clients, abi, TO, Buffer.from("01", "hex"), 7, {
    fees: { kind: "eip1559", maxFeePerGas: 2000n, maxPriorityFeePerGas: 3n },
  });
  assert.equal(writes[0].nonce, 7);
  assert.equal(writes[0].maxFeePerGas, 1125n);
  assert.equal(writes[0].maxPriorityFeePerGas, 1n);
  assert.equal(writes[1].gasPrice, 999n);
  assert.equal(writes[1].maxFeePerGas, undefined);
  assert.equal(writes[2].maxFeePerGas, 2000n);
  assert.equal(writes[2].maxPriorityFeePerGas, 3n);
});

test("submit without fees prices from the chain", async () => {
  const { clients, writes } = recording();
  await submit(clients, { to: TO, abi, functionName: "receiveMessage", args: ["0x01"] }, 7);
  assert.equal(writes[0].maxFeePerGas, 200n);
  assert.equal(writes[0].maxPriorityFeePerGas, 0n);
});
