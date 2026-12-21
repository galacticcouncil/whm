/** Mainnet transparent address versions: t1 (P2PKH) and t3 (P2SH). */
export const T1 = 0x1cb8;
export const T3 = 0x1cbd;

/** Blockchair's Zcash API — confirmations for a batch of transactions, no key below its free tier. */
export const BLOCKCHAIR = "https://api.blockchair.com/zcash";

/** Transactions Blockchair answers in one dashboard call. */
export const BLOCKCHAIR_BATCH = 10;

/** ZecBlock's Zcash API — the fallback when Blockchair fails or its free tier runs out, keyless. */
export const ZECBLOCK = "https://api.zecblock.com/v1";
