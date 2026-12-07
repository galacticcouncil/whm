import type { FastifyInstance } from "fastify";

import { intents } from "@whm/common/relay";

import log from "../../logger";
import { config } from "./config";
import { isSpike, type Level } from "./gas-level";
import type {
  ChainQuoter,
  GasBreakdown,
  GasEstimate,
  IntentsV2Quoter,
  RelayFeeQuery,
  RelayFeeQuote,
  RelayFeeQuoteV2,
} from "./types";

const BPS = 10_000n;

/** What `/v2/relay-fee` quotes from: Ethereum's reads and its gas level. */
export interface IntentsV2 {
  quoter: IntentsV2Quoter;
  level: { level(): Level | undefined };
  spikeFactor: bigint;
}

/**
 * @param gas The modelled gas.
 * @returns Its parts, as a quote reports them.
 */
function breakdown(gas: GasEstimate): GasBreakdown {
  return {
    intrinsic: gas.intrinsic.toString(),
    calldata: gas.calldata.toString(),
    execution: gas.execution.toString(),
    signatures: gas.signatures,
    calldataBytes: gas.calldataBytes,
  };
}

/**
 * The quoter's own endpoints.
 *
 * @param chains Destination chains v1's `/relay-fee` can quote.
 * @param intentsV2 What `/v2/relay-fee` quotes from.
 * @returns A route registrar for `serve`.
 */
export function routes(chains: Record<string, ChainQuoter>, intentsV2: IntentsV2) {
  return (app: FastifyInstance): void => {
    app.get("/relay-fee", async (req, reply) => {
      const { chain, feeAsset = "native", gasLimit, marginBps } = req.query as RelayFeeQuery;
      if (!chain) {
        return reply.code(400).send({ error: "query param `chain` is required" });
      }

      const quoter = chains[chain];
      if (!quoter) {
        return reply.code(400).send({ error: `unknown chain '${chain}'` });
      }

      // The relay fee is paid out of what the receiver delivers, and that is always native — so
      // refuse rather than answer in wei and let the caller believe it got its own asset.
      if (!quoter.isNative(feeAsset)) {
        return reply
          .code(400)
          .send({ error: `only the native fee asset is quotable on ${chain}, got '${feeAsset}'` });
      }

      // Margin is per-caller: the relayer wants its real cost (marginBps=0), the SDK sizes
      // maxRelayFee with headroom (marginBps=2000). Defaults to FEE_MARGIN_BPS when omitted.
      const margin = marginBps !== undefined ? BigInt(marginBps) : config.feeMarginBps;

      try {
        const [gasPriceWei, gas] = await Promise.all([quoter.gasPrice(), quoter.estimateGas()]);
        // An explicit gasLimit replaces the model outright, so the breakdown would not describe
        // what was priced — it is left off rather than reported misleadingly.
        const limit = gasLimit ? BigInt(gasLimit) : gas.total;
        const costNativeWei = limit * gasPriceWei;

        const quote: RelayFeeQuote = {
          chain,
          feeAsset,
          feeRequested: ((costNativeWei * (BPS + margin)) / BPS).toString(),
          gasLimit: limit.toString(),
          gasPriceWei: gasPriceWei.toString(),
          costNativeWei: costNativeWei.toString(),
          marginBps: margin.toString(),
          ...(gasLimit ? {} : { gas: breakdown(gas) }),
        };
        return quote;
      } catch (err) {
        log.error(`quote failed (${chain}): ${(err as Error).message}`);
        return reply.code(502).send({ error: (err as Error).message });
      }
    });

    // Intents v2: a fixed fee per tranche on Ethereum, priced at the 7-day gas level rather than the
    // moment's gas — so a TWAP's ceiling is not set by when it was scheduled. A spike does not change
    // the fee, only how soon the first tranches go; `spike` says so for the SDK to warn.
    app.get("/v2/relay-fee", async (req, reply) => {
      // Fixed, not the caller's: the relayer's floor-fee check assumes this margin, so a caller could
      // otherwise price its own orders out of loss cover.
      const margin = intents.MARGIN_BPS;
      const level = intentsV2.level.level();
      if (!level) return reply.code(503).send({ error: "gas history loading" });

      try {
        const [gas, spot, tip] = await Promise.all([
          intentsV2.quoter.estimateGasV2(),
          intentsV2.quoter.baseFee(),
          intentsV2.quoter.tip(),
        ]);
        const gasPriceWei = level.wei + tip;
        const costNativeWei = gas.total * gasPriceWei;
        const quote: RelayFeeQuoteV2 = {
          feeRequested: ((costNativeWei * (BPS + margin)) / BPS).toString(),
          gasLimit: gas.total.toString(),
          gasPriceWei: gasPriceWei.toString(),
          costNativeWei: costNativeWei.toString(),
          marginBps: margin.toString(),
          levelGasPriceWei: level.wei.toString(),
          spotGasPriceWei: spot.toString(),
          basis: level.basis,
          spike: isSpike(spot, level.wei, intentsV2.spikeFactor),
          gas: breakdown(gas),
        };
        return quote;
      } catch (err) {
        log.error(`v2 quote failed: ${(err as Error).message}`);
        return reply.code(502).send({ error: (err as Error).message });
      }
    });

    // The service predates `/api/`-prefixed routes and the SDK calls it here.
    app.get("/health", async () => ({ ok: true }));
  };
}
