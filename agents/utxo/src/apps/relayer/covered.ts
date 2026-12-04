import type { Withdrawal } from "./store";

/** Above this many open records for one `A`, subsets are not searched — oldest first instead. */
const MAX_SEARCH = 16;

/**
 * The records a withdrawal of `held` pays out. Requests to one address share `A` and the contract
 * withdraws its whole balance, but a request whose credit has not landed yet must stay open — closed
 * now, its credit would land with nothing watching it.
 *
 * A record's amount is exactly what its credit adds to `A`, so the records whose credits have landed
 * sum to `held`. Taken: the records whose amounts come closest to `held` without passing it — exactly
 * it unless something else reached `A` — then the most records, then the first found. A wrong pick
 * among equal sums leaves as many records open as credits still to come, so the next credit still
 * finds one.
 *
 * @param records `A`'s open records, oldest first.
 * @param held What the withdrawal takes.
 * @returns The records it covers, oldest first.
 */
export function covered(records: Withdrawal[], held: bigint): Withdrawal[] {
  const amounts = records.map((w) => BigInt(w.amount));

  if (records.length > MAX_SEARCH) {
    let left = held;
    return records.filter((_, i) => {
      if (amounts[i] > left) return false;
      left -= amounts[i];
      return true;
    });
  }

  let best = 0;
  let bestSum = 0n;
  let bestCount = 0;
  for (let mask = 1; mask < 1 << records.length; mask++) {
    let sum = 0n;
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      if (mask & (1 << i)) {
        sum += amounts[i];
        count++;
      }
    }
    if (sum > held) continue;
    if (sum > bestSum || (sum === bestSum && count > bestCount)) {
      best = mask;
      bestSum = sum;
      bestCount = count;
    }
  }
  return records.filter((_, i) => best & (1 << i));
}
