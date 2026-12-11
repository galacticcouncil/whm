/**
 * Node's native fetch, captured before anything else loads.
 *
 * `@certusone/wormhole-sdk` (relayer-engine's SDK, and ours) pulls in near-api-js 1.x, whose
 * `connect.js` assigns `globalThis.fetch` at import time — unconditionally — to a node-fetch 2
 * wrapper. Its `Response.body` is a Node `Readable` rather than a WHATWG `ReadableStream`, so
 * `response.body.getReader()` throws, and viem's HTTP transport fails on every request. viem takes
 * no per-transport fetch, so the global is the only lever.
 *
 * This module must be imported first: its body runs while the global is still native. An app that
 * imports the SDK, relayer-engine, or anything that loads them above `./boot` captures the wrapper
 * instead — `assertNativeFetch` then stops it at boot.
 */
const nativeFetch = globalThis.fetch;

/** Put the native fetch back, after the SDK's import-time polyfill has replaced it. */
export function restoreNativeFetch(): void {
  if (nativeFetch) globalThis.fetch = nativeFetch;
}

/**
 * Fail unless `globalThis.fetch` answers with a WHATWG body — what viem reads. Catches a capture
 * that ran after the polyfill, whatever viem version is installed.
 *
 * @param fetchFn The fetch to check; the global by default.
 * @throws When its response body has no `getReader`.
 */
export async function assertNativeFetch(fetchFn: typeof fetch = globalThis.fetch): Promise<void> {
  let body: unknown;
  try {
    body = (await fetchFn("data:text/plain,ok")).body;
  } catch (e) {
    throw new Error(`global fetch is not Node's native fetch: ${(e as Error).message}`);
  }
  if (typeof (body as ReadableStream | null)?.getReader !== "function") {
    throw new Error(
      "global fetch is not Node's native fetch: its body has no getReader — the Wormhole SDK " +
        "was imported before ./boot, so viem's HTTP requests would all fail",
    );
  }
}
