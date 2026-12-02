/**
 * src/utils/dbRetry.ts
 *
 * Postgres lock-conflict retry helper. Postgres reports SQLSTATE 40P01 when it
 * breaks a deadlock cycle by aborting one participant, and 40001 when it
 * aborts a transaction on a serialization / write conflict; Prisma surfaces
 * either, from a batch or interactive `$transaction`, as its own code P2034
 * ("Transaction failed due to a write conflict or a deadlock"). The aborted
 * transaction was rolled back whole, so re-running the same operation after
 * the contender finishes almost always succeeds — the abort is intrinsic to
 * the protocol, not a bug in our code.
 *
 * Up to 3 retries with a small jittered backoff so simultaneous losers don't
 * all retry in lockstep. Surfaces the error untouched on the 4th failure so
 * callers can record it exactly as before.
 *
 * The thunk must BUILD its queries on every call: a Prisma batch
 * `$transaction([...])` given the same PrismaPromise objects a second time is
 * not a re-run. Pass `() => prisma.$transaction(rows.map(...))`, never a
 * prebuilt array.
 *
 * Originally lived inline in src/utils/macAddresses.ts (the bulk MAC
 * reconcile path); factored out here so the sample-write buffer can
 * reuse the same retry shape without duplicating the SQLSTATE-extraction
 * code that has to be defensive about Prisma adapter shapes.
 */

import { sleep } from "./sleep.js";

/** SQLSTATEs and the Prisma code that mean "rolled back by a lock conflict, safe to re-run". */
const RETRYABLE_CODES = new Set(["40P01", "40001", "P2034"]);

export async function retryOnDeadlock<T>(op: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await op();
    } catch (err: unknown) {
      if (!isRetryableLockConflict(err)) throw err;
      lastErr = err;
      const backoffMs = 25 + Math.floor(Math.random() * 75);
      await sleep(backoffMs);
    }
  }
  throw lastErr;
}

function isRetryableLockConflict(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  // Prisma surfaces driver errors with the original SQLSTATE under a few
  // possible paths depending on the adapter version. Be defensive about
  // the shape so we don't accidentally swallow unrelated errors.
  const e = err as Record<string, unknown>;
  if (typeof e.code === "string" && RETRYABLE_CODES.has(e.code)) return true;
  const meta = e.meta as Record<string, unknown> | undefined;
  if (meta) {
    const adapterErr = meta.driverAdapterError as Record<string, unknown> | undefined;
    const cause = adapterErr?.cause as Record<string, unknown> | undefined;
    const originalCode = cause?.originalCode;
    if (typeof originalCode === "string" && RETRYABLE_CODES.has(originalCode)) return true;
    const causeCode = cause?.code;
    if (typeof causeCode === "string" && RETRYABLE_CODES.has(causeCode)) return true;
  }
  // Last-resort fallback on the message text.
  const msg = typeof e.message === "string" ? e.message : "";
  return msg.includes("deadlock detected") || msg.includes("write conflict or a deadlock");
}

/**
 * Lock-order comparator: plain code-unit order on a row key (an id, a MAC, an
 * ARM resource id). Batch writers sort by it before a multi-row write so two
 * writers touching overlapping rows take their row locks in the same order and
 * queue instead of deadlocking. Not locale-aware on purpose — the order only
 * has to be the same in every writer.
 */
export function compareLockKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
