import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The workspace's shared code: source only, never published, so it is bundled — see `multiEntry`. */
const COMMON = new URL("../../common/", import.meta.url);
const { exports: COMMON_EXPORTS } = JSON.parse(
  readFileSync(new URL("package.json", COMMON), "utf8"),
);

/**
 * Resolves `@whm/common/*` to its source through the package's own `exports`, ahead of
 * `packages: "external"`, so it is the one package bundled.
 */
const bundleCommon = {
  name: "bundle-whm-common",
  setup(build) {
    build.onResolve({ filter: /^@whm\/common(\/.*)?$/ }, ({ path }) => {
      const target = COMMON_EXPORTS[`.${path.slice("@whm/common".length)}`];
      if (!target)
        return { errors: [{ text: `@whm/common does not export ${path}` }] };
      return { path: fileURLToPath(new URL(target, COMMON)) };
    });
  },
};

/**
 * One entry point per app, one container per entry point. Output is `dist/<app>/app.js`, so a swarm
 * service runs `node <app>/app.js` and nothing is selected at runtime.
 */
export const entryPoints = {
  "ntt/app": "src/apps/ntt/app.ts",
  "ntt-near/app": "src/apps/ntt-near/app.ts",
  "oracle/app": "src/apps/oracle/app.ts",
  "oracle-robinhood/app": "src/apps/oracle-robinhood/app.ts",
  "intent/app": "src/apps/intent/app.ts",
  "intent-v2/app": "src/apps/intent-v2/app.ts",
  "basejump/app": "src/apps/basejump/app.ts",
  // PSM has two destination chains, so it is the first app with two entry points — see
  // src/apps/psm/hydration.ts's doc comment for why.
  "psm-hydration/app": "src/apps/psm/hydration.ts",
  "psm-base/app": "src/apps/psm/base.ts",
  // ntt delivers into Hydration; ntt-base delivers Hydration -> Base with its own Base wallet.
  "ntt-base/app": "src/apps/ntt/base.ts",
};

/**
 * Build options shared by the dev and dist builds.
 *
 * @param config The root esbuild config.
 * @returns Options with `outfile` swapped for a multi-entry `outdir`.
 */
export function multiEntry(config) {
  const { outfile: _outfile, entryPoints: _entryPoints, ...base } = config;
  return {
    ...base,
    entryPoints,
    outdir: "dist",
    bundle: true,
    /**
     * Dependencies are NOT bundled, and this is load-bearing rather than a preference.
     *
     * relayer-engine pulls @certusone/wormhole-sdk, which pulls the Injective/Cosmos SDKs. Those
     * have circular CJS requires and re-exported TS enums that esbuild cannot flatten correctly: the
     * bundle builds fine and then dies at load with `Cannot read properties of undefined (reading
     * 'Mainnet')` inside @injectivelabs/networks. Leaving packages external sidesteps the whole
     * class of problem — the Dockerfile installs them instead. `@whm/common` is the exception: it
     * is not on npm, so `bundleCommon` bundles it.
     */
    packages: "external",
    plugins: [bundleCommon],
    minify: false,
    sourcemap: true,
  };
}
