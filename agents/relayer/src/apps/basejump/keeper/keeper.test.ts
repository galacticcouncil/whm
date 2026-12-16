import assert from "node:assert/strict";
import test from "node:test";

import logger from "../../../logger";
import { format, type Alert } from "./alerts";
import { createKeeper, MAX_REVERTS } from "./index";

logger.silent = true;

const LANDING = "0x00000000000000000000000000000000000000aa" as const;
const USDC = "0x0000000000000000000000000000000100000015" as const;
const EURC = "0x000000000000000000000000000000010000002c" as const;
const MIN = 60_000;
const T = 30 * MIN;

/** An in-memory landing with fulfillPending's rules: pay the lane head when the pool covers it. */
function world() {
  const w = {
    lanes: new Map<string, bigint[]>([
      [USDC, []],
      [EURC, []],
    ]),
    heads: new Map<string, bigint>([
      [USDC, 0n],
      [EURC, 0n],
    ]),
    pool: new Map<string, bigint>([
      [USDC, 0n],
      [EURC, 0n],
    ]),
    /** Heads whose dispatch fails: `sim` at simulation, `chain` only once mined. */
    failing: new Map<string, "sim" | "chain">(),
    upgraded: true,
    /** A lane whose head entry cannot be read. */
    unreadable: undefined as string | undefined,
    /** Receipts succeed without moving the head. */
    headStuck: false,
    sends: [] as string[],
    t: 0,
    enqueue(asset: string, amount: bigint) {
      w.lanes.get(asset)!.push(amount);
    },
    entry(asset: string) {
      return w.lanes.get(asset)![Number(w.heads.get(asset)!)];
    },
    payable(asset: string) {
      const amount = w.entry(asset);
      return amount !== undefined && w.pool.get(asset)! >= amount;
    },
    pay(asset: string) {
      w.pool.set(asset, w.pool.get(asset)! - w.entry(asset)!);
      w.heads.set(asset, w.heads.get(asset)! + 1n);
    },
  };
  const publicClient: any = {
    async readContract({ functionName, args, address }: any) {
      switch (functionName) {
        case "lanes":
          if (!w.upgraded) throw new Error("execution reverted");
          return [w.heads.get(args[0])!, BigInt(w.lanes.get(args[0])!.length)];
        case "payouts":
          if (args[0] === w.unreadable) throw new Error("payouts read failed");
          return [USDC, w.lanes.get(args[0])![Number(args[1])], "0x" + "11".repeat(32)];
        case "balanceOf":
          return w.pool.get(address)!;
      }
      throw new Error("unexpected read " + functionName);
    },
    async simulateContract({ args }: any) {
      const asset = args[0];
      if (!w.payable(asset)) throw new Error("InsufficientBalance");
      if (w.failing.get(asset) === "sim") throw new Error("DispatchFailed");
      return {};
    },
    async getBlock() {
      return { baseFeePerGas: null };
    },
  };
  const wallet: any = {
    chain: { id: 222222 },
    async writeContract({ args }: any) {
      w.sends.push(args[0]);
      return "0x" + w.sends.length.toString(16).padStart(64, "0");
    },
  };
  const queue: any = {
    async add(task: any) {
      const hash = await task.submit(w.sends.length, { kind: "legacy", gasPrice: 1n });
      const asset = w.sends.at(-1)!;
      if (w.sends.length > 10) throw new Error("runaway");
      const ok = w.payable(asset) && !w.failing.has(asset);
      if (ok && !w.headStuck) w.pay(asset);
      return { transactionHash: hash, status: ok ? "success" : "reverted" };
    },
  };
  const keeper = createKeeper({
    clients: { publicClient, wallet, account: { address: "0x01" } } as any,
    queue,
    landing: LANDING,
    assets: { USDC, EURC },
    alertAfterMs: T,
    notify: async () => {},
    now: () => w.t,
  });
  return { w, keeper };
}

test("a funded head is paid, and a funded backlog clears in one pass", async () => {
  const { w, keeper } = world();
  for (const amount of [5n, 6n, 7n]) w.enqueue(USDC, amount);
  w.pool.set(USDC, 18n);
  assert.deepEqual(await keeper.pass(), []);
  assert.deepEqual(w.sends, [USDC, USDC, USDC]);
  assert.equal(w.heads.get(USDC), 3n);
  assert.equal(w.pool.get(USDC), 0n);
});

test("lanes are independent: an unfunded head does not hold another asset's lane", async () => {
  const { w, keeper } = world();
  w.enqueue(USDC, 100n);
  w.enqueue(EURC, 5n);
  w.pool.set(EURC, 5n);
  await keeper.pass();
  assert.deepEqual(w.sends, [EURC]);
  assert.equal(w.heads.get(USDC), 0n);
  assert.equal(w.heads.get(EURC), 1n);
});

test("an unfunded head waits and alerts once after the threshold", async () => {
  const { w, keeper } = world();
  w.enqueue(USDC, 100n);
  w.pool.set(USDC, 40n);
  assert.deepEqual(await keeper.pass(), []);
  w.t = T - 1;
  assert.deepEqual(await keeper.pass(), []);
  w.t = T;
  assert.deepEqual(await keeper.pass(), [
    { kind: "head-stuck", asset: USDC, id: 0n, minutes: 30, reason: "pool holds 40, needs 100" },
  ]);
  w.t = 3 * T;
  assert.deepEqual(await keeper.pass(), []);
  assert.deepEqual(w.sends, []);
});

test("a reverting head alerts once, pauses its lane, and retries after the pause", async () => {
  const { w, keeper } = world();
  w.enqueue(USDC, 5n);
  w.pool.set(USDC, 5n);
  w.failing.set(USDC, "chain");
  const alerts: Alert[] = [];
  for (let i = 0; i < MAX_REVERTS; i++) alerts.push(...(await keeper.pass()));
  assert.equal(w.sends.length, MAX_REVERTS);
  assert.equal(alerts.length, 1);
  const { error, ...rest } = alerts[0] as Extract<Alert, { kind: "head-reverting" }>;
  assert.deepEqual(rest, { kind: "head-reverting", asset: USDC, id: 0n, reverts: MAX_REVERTS });
  assert.ok(error.length > 0);
  w.t = T - 1;
  assert.deepEqual(await keeper.pass(), []);
  assert.equal(w.sends.length, MAX_REVERTS, "no send while paused");
  w.t = T;
  for (let i = 0; i < MAX_REVERTS; i++) assert.deepEqual(await keeper.pass(), []);
  assert.equal(w.sends.length, 2 * MAX_REVERTS);
});

test("a head that fails its simulation counts as a failure and sends nothing", async () => {
  const { w, keeper } = world();
  w.enqueue(EURC, 5n);
  w.pool.set(EURC, 5n);
  w.failing.set(EURC, "sim");
  const alerts: Alert[] = [];
  for (let i = 0; i < MAX_REVERTS; i++) alerts.push(...(await keeper.pass()));
  assert.deepEqual(alerts, [{ kind: "head-reverting", asset: EURC, id: 0n, reverts: MAX_REVERTS, error: "DispatchFailed" }]);
  assert.deepEqual(w.sends, []);
});

test("a head that alerted short pool still alerts once when it starts reverting", async () => {
  const { w, keeper } = world();
  w.enqueue(EURC, 5n);
  await keeper.pass();
  w.t = T;
  assert.equal((await keeper.pass())[0]?.kind, "head-stuck");
  w.pool.set(EURC, 5n);
  w.failing.set(EURC, "chain");
  const alerts: Alert[] = [];
  for (let i = 0; i < MAX_REVERTS + 1; i++) alerts.push(...(await keeper.pass()));
  assert.deepEqual(
    alerts.map((a) => a.kind),
    ["head-reverting"],
  );
});

test("one pass sends at most once per entry queued when the lane was read", async () => {
  const { w, keeper } = world();
  w.enqueue(USDC, 5n);
  w.enqueue(USDC, 5n);
  w.pool.set(USDC, 100n);
  w.headStuck = true;
  await keeper.pass();
  assert.equal(w.sends.length, 2);
});

test("a lane that cannot be read does not stop the other lane", async () => {
  const { w, keeper } = world();
  w.enqueue(USDC, 5n);
  w.enqueue(EURC, 5n);
  w.pool.set(USDC, 5n);
  w.pool.set(EURC, 5n);
  w.unreadable = USDC;
  await keeper.pass();
  assert.deepEqual(w.sends, [EURC]);
});

test("a head that moves clears its alerts", async () => {
  const { w, keeper } = world();
  w.enqueue(USDC, 100n);
  w.enqueue(USDC, 100n);
  await keeper.pass();
  w.t = T;
  assert.equal((await keeper.pass())[0]?.kind, "head-stuck");
  w.pool.set(USDC, 100n);
  assert.deepEqual(await keeper.pass(), [{ kind: "head-cleared", asset: USDC, id: 0n }]);
  w.t = 2 * T - 1;
  assert.deepEqual(await keeper.pass(), [], "the new head's clock starts when it reaches the head");
});

test("a landing without lanes alerts once after the threshold and is paid once upgraded", async () => {
  const { w, keeper } = world();
  w.upgraded = false;
  w.enqueue(USDC, 5n);
  w.pool.set(USDC, 5n);
  assert.deepEqual(await keeper.pass(), []);
  w.t = T;
  const [alert] = await keeper.pass();
  assert.equal(alert?.kind, "lanes-unreadable");
  w.t = 2 * T;
  assert.deepEqual(await keeper.pass(), []);
  w.upgraded = true;
  await keeper.pass();
  assert.deepEqual(w.sends, [USDC]);
});

test("format gives one line per alert naming the asset and the payout", () => {
  const alerts: Alert[] = [
    { kind: "head-stuck", asset: USDC, id: 7n, minutes: 30, reason: "r" },
    { kind: "head-reverting", asset: EURC, id: 8n, reverts: 3, error: "e" },
    { kind: "head-cleared", asset: USDC, id: 7n },
    { kind: "lanes-unreadable", minutes: 30, error: "e" },
  ];
  const name = (a: string) => (a === USDC ? "USDC" : "EURC");
  for (const a of alerts) {
    const line = format(a, name);
    assert.ok(line.length > 0 && !line.includes("\n"));
    if ("asset" in a) assert.ok(line.includes(name(a.asset)) && line.includes(`#${a.id}`));
  }
});

test("start runs passes on a timer until stopped", async (t) => {
  const { w, keeper } = world();
  const stop = keeper.start(5);
  t.after(stop);
  w.enqueue(EURC, 1n);
  w.pool.set(EURC, 1n);
  for (let i = 0; i < 100 && w.sends.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(w.sends, [EURC]);
});
