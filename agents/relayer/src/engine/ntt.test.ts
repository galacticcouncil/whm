import assert from "node:assert/strict";
import test from "node:test";

import { parseVaaWithBytes } from "@wormhole-foundation/relayer-engine";
import { keccak256, toHex } from "viem";

import { managerDigest, transferToChain, vaaHash } from "./ntt";

test("vaaHash is the hash the core contract stores: keccak256 of the SDK's body digest", () => {
  const signatures = Buffer.concat([0, 1].map((i) => Buffer.concat([Buffer.from([i]), Buffer.alloc(65, 0x11 + i)])));
  const body = Buffer.concat([Buffer.alloc(51, 0x22), Buffer.from("9945ff10", "hex")]);
  const bytes = Buffer.concat([Buffer.from([1, 0, 0, 0, 4, 2]), signatures, body]);
  assert.equal(vaaHash(bytes), keccak256(toHex(parseVaaWithBytes(bytes).hash)));
});

/** Hydration EURC transceiver sequence 386, as the guardians signed it. */
const VAA_386 = Buffer.from(
  "AQAAAAcNAPfn/PMyypLmRVMD8oMrjaONNBePVg3/5IZGgLvllmyYFHoxoYGco+1jSdV+rKI103ZgTK0yicfWqcCdv9fVtzUBAeIPVqKL0LpPgFq8QetSIbKNez841R67ccMJnhRutd75KEMXUo+p+6lApY0Drrm6aUe5Gf/e95H/QAXCRSpqodQAA1yVfiGsGVbMfc64/QWR+RoPwQdsNnFhf9NEVuVu2RPgNoiL3GvhFDdbBHv0oJ3dVanrD2/cNAZ3uZh5C5EHKBUBBDUv1gqjeFEA5PO9ZZw4YGWs/qtyidC4x0a/2zdTqMCWKY2ogs57h8nep/S/8EvtjBDMkq1Hv2QlEvKUGtZjrpsBBj2o38nBm0FOLMmVoj4TxXDq2GqaFoCm1b4g85pMosbnLuJBnVvAjQ7IWeJIlOg5ePVE/lZpDbjK1EXHqXeMsrYBB/O/wjJPT/Fvzapy9twP0b3IoyZ1JNtnnkUY8DZ9EU4dGwArzMCUoUXej7FfCNd79gcnbLuGlEYYDDXv0X3980MBCAiBQI+QdS7iG8zUwJZy8ARBK2w1YVJ5CyoEToB79fqJfSIkPn8gA/HAXpRGwipY4xdTo0a8qi3Zr83Oqsx1EpMAClaeES4GNjGneKLjVxPXB0dTIrE9KT3FKoMiGJX1r+KwfJowS4zHHoCdgQkfnqkq6+D3n2OvtEIsoAgpdqO8Su4ADUkyvrHjYd3Xbwl7S16cFQBIF32JlXvp94lrmT1dlAt8Qh4UgBXVsMoSp6OaaL71TjG5a7amLs7/mUH+twv+1FgADqMQSvYROEEHJgqxWS9JpIEG0qdNGDeZ6PgbnbhZXunkGZm4GaANsF8Lm+nJeEAgUCne3FQDDOZaw1ZDD9U4mJMADwMm2gb70mWtWn2WoEBrm8rRWt+J70QVwuQveyxidwILdFvXW+YxyuTvf41A2vGVweoxDT+TzvRr/t2KrtIjcCsBEDaQTnJMIVBiSJZlZld4NwA4fIE57LXnvwSDwIp0BRR0PPDh8cnNilO+sXYDjdkn2yKrUXhoz+HaejbuS0k7xhYBEYiRFMiDOQaPppFjmrFKTEPbUoNPa/atSoNTm65PAjS3HSxD7j1oBNQHLvuHBu7tZhbJ4EKLqrRdh948evybxZgBaxmyaAAAAAAASQAAAAAAAAAAAAAAAC6E+sN41n3C4RAm+0kZ6AJjqHN1AAAAAAAAAYLKmUX/EAAAAAAAAAAAAAAAAI3RKGop31onhftjjW+xWYFEz7xMAAAAAAAAAAAAAAAA0dw1F3MsmFArXBuiOJrKnpAW2JoAkQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGAAAAAAAAAAAAAAAAAGN12sw/UEiV8TNPKDk3C+ttw88AAT5lOVFQGAAAAAQtA9FkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAALAAAAAAAAAAAAAAAAEwW7aQ5677Zuuln1ra4ombXjh0/AB4AAA==",
  "base64",
);

test("a real Hydration -> Base transfer: digest and hash are what Base recorded for it", () => {
  const vaa = parseVaaWithBytes(VAA_386);
  const payload = Buffer.from(vaa.payload);
  assert.equal(transferToChain(payload), 30);
  // The manager's TransferRedeemed topic in the delivering transaction.
  assert.equal(managerDigest(vaa.emitterChain, payload), "0xfce160613fc08fc2c83d762f962684c30c01d7e01b70e0f39101c5a08670783f");
  // The transceiver's isVAAConsumed key for it reads true on Base.
  assert.equal(vaaHash(VAA_386), "0x2eea273113c86f0cdc3d05175813dbdd9bf77bff0db02903343b42b3e50d78b6");
});
