import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { privateKeyNttBase } from "../../config";

const KEY = "ab".repeat(32);
const OTHER = "cd".repeat(32);

/** Import the config in a fresh process with exactly `env`; its last line, or undefined when it refused. */
function load(env: Record<string, string>): string | undefined {
  const script = 'import("./src/apps/ntt-base/config.ts").then((m) => { const c = m.FROM_SEQUENCE ? m : m.default; console.log(`${c.GRACE_SECONDS} ${c.FROM_SEQUENCE[73]}`); })';
  const r = spawnSync(process.execPath, ["--import", "tsx", "-e", script], {
    cwd: new URL("../../..", import.meta.url),
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
  });
  return r.status === 0 ? r.stdout.trim().split("\n").at(-1) : undefined;
}

test("config needs a grace period of at most a day and a starting sequence", () => {
  assert.equal(load({ NTT_BASE_GRACE_SECONDS: "900", FROM_SEQ_HYDRATION: "324" }), "900 324");
  assert.equal(load({ NTT_BASE_GRACE_SECONDS: "86400", FROM_SEQ_HYDRATION: "0" }), "86400 0");
  for (const env of <Record<string, string>[]>[
    { FROM_SEQ_HYDRATION: "324" },
    { NTT_BASE_GRACE_SECONDS: "900" },
    { NTT_BASE_GRACE_SECONDS: "oops", FROM_SEQ_HYDRATION: "324" },
    { NTT_BASE_GRACE_SECONDS: "-1", FROM_SEQ_HYDRATION: "324" },
    { NTT_BASE_GRACE_SECONDS: "86401", FROM_SEQ_HYDRATION: "324" },
    { NTT_BASE_GRACE_SECONDS: "900", FROM_SEQ_HYDRATION: "1e3" },
  ]) {
    assert.equal(load(env), undefined, JSON.stringify(env));
  }
});

test("the ntt-base key is refused when it is psm-base's", (t) => {
  const saved = { own: process.env.PRIVKEY_NTT_BASE, psm: process.env.PRIVKEY_BASE };
  t.after(() => {
    for (const [name, v] of [["PRIVKEY_NTT_BASE", saved.own], ["PRIVKEY_BASE", saved.psm]] as const) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  });

  process.env.PRIVKEY_NTT_BASE = KEY;
  delete process.env.PRIVKEY_BASE;
  assert.equal(privateKeyNttBase(), `0x${KEY}`);

  process.env.PRIVKEY_BASE = OTHER;
  assert.equal(privateKeyNttBase(), `0x${KEY}`);

  for (const psm of [KEY, `0x${KEY}`, `0X${KEY.toUpperCase()}`]) {
    process.env.PRIVKEY_BASE = psm;
    assert.throws(() => privateKeyNttBase());
  }
});
