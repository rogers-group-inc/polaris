/**
 * src/utils/advisoryLock.ts — run a function while holding a Postgres
 * session-level advisory lock on a dedicated side connection, so exactly one
 * process across an install (every role, every HA node) runs it at a time.
 *
 * A side connection, not a transaction: the work may be slow and may write
 * through the shared Prisma pool, and a transaction-scoped lock would pin a
 * pool connection (and xmin) for its whole length. The lock dies with the
 * connection, so a crash mid-run cannot leave it held.
 *
 * Polaris-reserved classids are 0x504c52xx ("PLR?"); see the list in
 * subnetService / mapRegionService / retentionPrune before picking a new one.
 */

import pg from "pg";
import { getDirectDatabaseUrl } from "./dbConnections.js";

/**
 * `fn()`'s result, or `null` when another process holds the lock (the caller
 * treats that as "skipped this tick"). With no database URL (unit tests, a
 * misconfigured dev box) the function runs uncoordinated.
 */
export async function withTryAdvisoryLock<T>(classId: number, objId: number, fn: () => Promise<T>): Promise<T | null> {
  const url = getDirectDatabaseUrl();
  if (!url) return fn();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const res = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      [classId, objId],
    );
    if (!res.rows[0]?.locked) return null;
    try {
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock($1, $2)", [classId, objId]);
    }
  } finally {
    await client.end();
  }
}
