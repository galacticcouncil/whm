/** Thrown by a handler whose work cannot be done before `dueAt`; the engine retries it then. */
export class NotYetDue extends Error {
  /** @param dueAt Unix seconds from which the work can be done. */
  constructor(readonly dueAt: number) {
    super(`not due until ${dueAt}`);
    this.name = "NotYetDue";
  }
}

/**
 * Delay before an attempt that failed with `err`: min(2^attempts * base, max), except that a
 * `NotYetDue` waits until it is due, plus one base delay so the chain's clock has passed it too.
 *
 * @param backoff Base and cap of the exponential backoff.
 * @param attempts Attempts made so far, from 1.
 * @param err What the attempt threw.
 * @param now Current time in ms.
 * @returns Milliseconds to wait.
 */
export function retryDelay(
  backoff: { baseMs: number; maxMs: number },
  attempts: number,
  err: unknown,
  now = Date.now(),
): number {
  if (err instanceof NotYetDue) return Math.max(err.dueAt * 1000 - now, 0) + backoff.baseMs;
  return Math.min(2 ** attempts * backoff.baseMs, backoff.maxMs);
}
