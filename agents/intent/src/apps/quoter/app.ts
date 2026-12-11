import { banner } from "../../banner";
import log from "../../logger";
import { boot, serve } from "../../server";

import { EthereumQuoter } from "./chains";
import { APP_NAME, config, intentsV2 } from "./config";
import { GasLevel } from "./gas-level";
import { routes } from "./routes";
import type { ChainQuoter } from "./types";

/**
 * Prices the destination relay fee, so the SDK can size `maxRelayFee` before an order exists.
 *
 * It only prices — no keys, no VAAs, no submission. The relayer does not use this: by the time it
 * runs, the call is real and `estimateContractGas` beats any forecast.
 */
async function start(): Promise<void> {
  banner(APP_NAME);

  const ethereum = new EthereumQuoter(config.ethereum);
  const chains: Record<string, ChainQuoter> = { ethereum };

  // v2 quotes wait for the 7-day window; until it loads they answer 503.
  const level = new GasLevel(ethereum.publicClient, {
    floorWei: intentsV2.floorWei,
    spikeFactor: intentsV2.spikeFactor,
    mode: intentsV2.levelMode,
    refreshMs: intentsV2.refreshMs,
  });
  void level.start().then(() => {
    const l = level.level()!;
    log.info(`gas level ${l.wei} wei (${l.basis}, median hour ${l.medianWei}, ${l.hours} h) at block ${level.head}`);
  });

  if (config.ethereum.gasLimitOverride) {
    log.warn(`ETH_GAS_LIMIT=${config.ethereum.gasLimitOverride} overrides the modelled envelope`);
  }

  await serve({
    name: APP_NAME,
    routes: routes(chains, { quoter: ethereum, level, spikeFactor: intentsV2.spikeFactor, marginBps: intentsV2.marginBps }),
    status: async () => ({
      intentsV2: (() => {
        const l = level.level();
        return l
          ? { levelWei: l.wei.toString(), basis: l.basis, medianHourWei: l.medianWei.toString(), hours: l.hours, head: level.head.toString() }
          : { loading: true };
      })(),
      chains: Object.fromEntries(
        await Promise.all(
          Object.entries(chains).map(async ([name, c]) => {
            const gas = await c.estimateGas();
            return [
              name,
              {
                gasLimit: gas.total.toString(),
                intrinsic: gas.intrinsic.toString(),
                calldata: gas.calldata.toString(),
                execution: gas.execution.toString(),
                signatures: gas.signatures,
                calldataBytes: gas.calldataBytes,
              },
            ] as const;
          }),
        ),
      ),
    }),
  });
}

boot(APP_NAME, start);
