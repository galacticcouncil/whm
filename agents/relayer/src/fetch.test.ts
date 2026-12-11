import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNativeFetch } from "./fetch";

const native = globalThis.fetch;

test("Node's native fetch passes", async () => {
  await assertNativeFetch(native);
});

test("the fetch the Wormhole SDK installs is refused", async () => {
  // Importing the SDK replaces the global, exactly as it does when an app imports it above ./boot.
  await import("@certusone/wormhole-sdk");
  const polyfill = globalThis.fetch;
  globalThis.fetch = native;
  assert.notEqual(polyfill, native);
  await assert.rejects(assertNativeFetch(polyfill), /not Node's native fetch/);
});

test("a fetch whose body is a Node stream is refused", async () => {
  const nodeStyle = (async () => ({ body: { pipe() {} } })) as unknown as typeof fetch;
  await assert.rejects(assertNativeFetch(nodeStyle), /no getReader/);
});
