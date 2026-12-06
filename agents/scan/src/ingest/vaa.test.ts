import assert from "node:assert/strict";
import { test } from "node:test";

import { encodeFunctionData, parseAbi } from "viem";

import { deliveredVaa, vaaId } from "./vaa";

const VAULT = "0xd5fd74f570343245afce4a4c0b24b59179cfdfa7";
const FACILITATOR = "0xda30cfdf3647c291cb3b0eed6ac5f0fea7f393c4";

/** A v1 VAA: header, `signatures` guardian signatures, then the body. */
function vaa(emitterChain: number, emitter: string, sequence: bigint, signatures = 13): `0x${string}` {
  const header = Buffer.alloc(6);
  header[0] = 1;
  header[5] = signatures;
  const body = Buffer.alloc(51 + 100);
  body.writeUInt16BE(emitterChain, 8);
  Buffer.from(emitter.slice(2).padStart(64, "0"), "hex").copy(body, 10);
  body.writeBigUInt64BE(sequence, 42);
  return `0x${Buffer.concat([header, Buffer.alloc(66 * signatures), body]).toString("hex")}`;
}

const receive = (bytes: `0x${string}`, fn = "receiveMessage") =>
  encodeFunctionData({ abi: parseAbi([`function ${fn}(bytes vaa)`]), args: [bytes] });

test("a direct delivery names its message", () => {
  const input = receive(vaa(30, VAULT, 7n));
  assert.equal(deliveredVaa({ to: FACILITATOR, input }, FACILITATOR), vaaId(30, VAULT, 7n));
});

test("the receiver's case does not matter", () => {
  const input = receive(vaa(73, FACILITATOR, 0n));
  assert.equal(
    deliveredVaa({ to: VAULT.toUpperCase().replace("0X", "0x"), input }, VAULT),
    vaaId(73, FACILITATOR, 0n),
  );
});

test("the signature count sets where the body starts", () => {
  const input = receive(vaa(30, VAULT, 3n, 19));
  assert.equal(deliveredVaa({ to: FACILITATOR, input }, FACILITATOR), vaaId(30, VAULT, 3n));
});

test("a call to another contract delivers nothing", () => {
  const input = receive(vaa(30, VAULT, 7n));
  assert.equal(deliveredVaa({ to: VAULT, input }, FACILITATOR), null);
  assert.equal(deliveredVaa({ to: null, input }, FACILITATOR), null);
});

test("another function delivers nothing", () => {
  const input = receive(vaa(30, VAULT, 7n), "completeTransfer");
  assert.equal(deliveredVaa({ to: FACILITATOR, input }, FACILITATOR), null);
  assert.equal(deliveredVaa({ to: FACILITATOR, input: "0xf6b19c74" }, FACILITATOR), null);
});

test("a cut-off call or message delivers nothing", () => {
  const input = receive(vaa(30, VAULT, 7n));
  assert.equal(deliveredVaa({ to: FACILITATOR, input: input.slice(0, 80) }, FACILITATOR), null);
  assert.equal(deliveredVaa({ to: FACILITATOR, input: receive("0x0100") }, FACILITATOR), null);
  const short = vaa(30, VAULT, 7n).slice(0, 2 + 2 * (6 + 66 * 13 + 40)) as `0x${string}`;
  assert.equal(deliveredVaa({ to: FACILITATOR, input: receive(short) }, FACILITATOR), null);
});
