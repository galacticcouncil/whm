import { BLOCKCHAIR, BLOCKCHAIR_BATCH, ZECBLOCK } from "./consts";

/** Where a transaction landed. */
export interface Inclusion {
  block: number;
  /** Unix ms. */
  blockTimestamp: number;
}

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * The block each transaction is in, for those that are in one. One request per `BLOCKCHAIR_BATCH`
 * transactions; a transaction still in the mempool, or unknown, is simply absent. A batch Blockchair
 * fails on is asked of ZecBlock instead, one transaction at a time.
 *
 * @param txids Transaction ids, hex.
 */
export async function inclusions(txids: string[]): Promise<Map<string, Inclusion>> {
  const out = new Map<string, Inclusion>();
  for (let i = 0; i < txids.length; i += BLOCKCHAIR_BATCH) {
    const slice = txids.slice(i, i + BLOCKCHAIR_BATCH);
    let landed: Map<string, Inclusion>;
    try {
      landed = await fromBlockchair(slice);
    } catch (blockchair) {
      try {
        landed = await fromZecblock(slice);
      } catch (zecblock) {
        throw new Error(`${(blockchair as Error).message}; ${(zecblock as Error).message}`);
      }
    }
    for (const [txid, at] of landed) out.set(txid, at);
  }
  return out;
}

async function fromBlockchair(txids: string[]): Promise<Map<string, Inclusion>> {
  const out = new Map<string, Inclusion>();
  const res = await fetch(`${BLOCKCHAIR}/dashboards/transactions/${txids.join(",")}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`blockchair: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as {
    data?: Record<string, { transaction?: { block_id: number; time: string } }>;
  };
  for (const [txid, d] of Object.entries(body.data ?? {})) {
    const t = d?.transaction;
    if (!t || t.block_id < 0) continue;
    out.set(txid, {
      block: t.block_id,
      blockTimestamp: Date.parse(`${t.time.replace(" ", "T")}Z`),
    });
  }
  return out;
}

/**
 * ZecBlock's transaction summary, which covers mined transactions: one that is unknown or still in
 * the mempool is a 404.
 */
async function fromZecblock(txids: string[]): Promise<Map<string, Inclusion>> {
  const out = new Map<string, Inclusion>();
  for (const txid of txids) {
    const res = await fetch(`${ZECBLOCK}/transactions/${txid}/summary`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`zecblock: ${res.status} ${await res.text()}`);
    const { data: t } = (await res.json()) as {
      data?: { blockHeight: number | null; blockTime: number | null; isCanonical?: boolean };
    };
    if (!t || !t.blockHeight || t.blockHeight < 0 || !t.blockTime || t.isCanonical === false)
      continue;
    out.set(txid, { block: t.blockHeight, blockTimestamp: t.blockTime * 1000 });
  }
  return out;
}
