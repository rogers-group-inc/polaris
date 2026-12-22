/**
 * src/services/sampleHistoryService.ts
 *
 * Tier-aware readers for the six chart history endpoints. Phase 4 of the
 * tiered sample-retention work. Each function takes (assetId, since, until,
 * tier[, extraKey, fetchSince]) and returns serialised sample rows + stats
 * matching the existing response shape the chart renderers expect, with two
 * additions on rollup tiers:
 *
 * `fetchSince` is the optional **lookback overflow** boundary — when set,
 * the query window extends to `[fetchSince, until]` so the rendered chart
 * has at least one sample BEFORE the visible window, letting the polyline
 * enter the chart area from the left edge instead of starting partway
 * through. Stats are still computed from samples within `[since, until]`
 * so the operator-visible counts and averages match the visible window
 * (overflow rows are for line continuity only). Defaults to `since` when
 * omitted, in which case behavior is unchanged. See the "Time-series chart
 * (SVG)" section of polaris-ui-canon for the convention.
 *
 *   - Gauge tables (monitor, telemetry, temperature, storage):
 *     samples keep the SAME field names the detail tier emits — e.g.
 *     `responseTimeMs`, `cpuPct`, `celsius`, `usedBytes`. On rollup tier
 *     those values are bucket averages instead of point measurements;
 *     `min*` / `max*` siblings + `sampleCount` are added so tooltips can
 *     show the bucket spread (and the chart can draw a max line). Telemetry
 *     rollups also carry `cpuCorePcts` (the per-core bucket AVERAGE, same
 *     field as detail's point readings, null slots = cores with no reading)
 *     and `cpuCoreMaxPcts` (the per-core bucket max).
 *
 *   - Counter tables (interface, ipsec): rollup samples ADD pre-computed
 *     rate fields (`inBytesPerSec`, `outBytesPerSec`, ..., or
 *     `incomingBytesPerSec` / `outgoingBytesPerSec` for ipsec) computed
 *     from the bucket's first/last counter endpoints. Cumulative counter
 *     fields (`inOctets`, `incomingBytes`, ...) are intentionally OMITTED
 *     on rollup tiers — those values are only meaningful as deltas, and
 *     the rate is what the chart actually plots. The frontend branches
 *     on `bucketSeconds > 0` to read the rate fields directly instead of
 *     diffing consecutive cumulative samples (which is what detail tier
 *     still needs). Interface rollups add `maxInBytesPerSec` /
 *     `maxOutBytesPerSec` — the bucket's highest per-poll rate, which the
 *     first/last endpoints cannot recover.
 *
 * BigInt → number coercion at the boundary, same as the existing
 * `bigIntToNumber()` helper in routes/assets.ts. Octets up to 2^53-1
 * (≈9 PB) fit safely.
 */

import { prisma } from "../db.js";
import type { SampleTier } from "./sampleQueryRouter.js";
import { coreVector, coreVectorWithGaps } from "../utils/cpuCores.js";
import { sdwanSegmentVerdict, sdwanSampleOutOfSla, type SdwanSeverityCause, type SdwanStripMetric, type SdwanStripSample, type SdwanStripTier } from "../utils/sdwanDimensions.js";
import { severityRank } from "./notificationTypes.js";
import { probeLossSeriesFrom } from "./alertChartService.js";
import { FC_ERROR_COLUMNS, fcErrorsFrom, type FcErrorCounters } from "../utils/fibreChannel.js";

function bn(v: bigint | null | undefined): number | null {
  if (v == null) return null;
  return Number(v);
}

// `coreVector` (utils/cpuCores) narrows `AssetTelemetrySample.cpuCorePcts`
// (jsonb, therefore `JsonValue` to Prisma) to the number vector the chart
// wants. jsonb is schemaless from the database's point of view, so that is the
// boundary where the shape is actually checked rather than asserted — anything
// that is not a finite-number array becomes null (charted as "no per-core
// data") instead of reaching the browser as a ragged array that renders as NaN
// coordinates in an SVG path. The cpuCorePct automation metric reads through
// the same narrowing.

/**
 * Counter-rate helper. `first` and `last` are cumulative counter values at
 * the boundaries of a bucket; `bucketStart` and `lastBucketSampleAt` give
 * the time delta. Returns null on missing endpoints or counter resets
 * (negative deltas), matching the detail-tier client-side diff behavior.
 */
function rate(first: number | null, last: number | null, bucketStartMs: number, lastSampleAtMs: number): number | null {
  if (first == null || last == null) return null;
  const delta = last - first;
  if (delta < 0) return null; // counter reset
  const seconds = (lastSampleAtMs - bucketStartMs) / 1000;
  if (seconds <= 0) return 0;
  return delta / seconds;
}

// ─── Detail-tier lookback anchor ─────────────────────────────────────────────

/**
 * How far back the row anchor may reach. Long enough for two samples of an
 * hourly stream (path checks top out at 3600 s); short enough that a series
 * that stopped reporting yesterday does not slant a line across the window
 * from a day-old reading.
 */
export const DETAIL_ANCHOR_CAP_MS = 2 * 60 * 60 * 1000;

/** Rows a counter stream needs before `since`: a rate point is drawn at the
 *  SECOND sample of each pair, so one row before the edge is not enough. */
export const ANCHOR_ROWS_RATE = 2;
/** Rows a gauge stream needs before `since`. */
export const ANCHOR_ROWS_GAUGE = 1;

type TimestampFilter = { gte?: Date; lte?: Date; lt?: Date };

/**
 * Read a detail-tier series with its lookback ANCHORED ON ROWS rather than on
 * a guessed duration. `fetchSince` (the route's fixed overflow) is a time
 * window, and a stream polled less often than that window — interfaces on an
 * agent host every 600 s, storage, path checks — has nothing in it, so the
 * line started minutes into the chart. Alongside the main read, this fetches
 * the newest `anchorRows` rows older than `fetchSince` (within
 * `DETAIL_ANCHOR_CAP_MS` of `since`) and prepends them. The two reads run in
 * parallel; when the overflow window already held enough rows the anchor only
 * adds `anchorRows` hidden rows. Callers keep filtering stats to `>= since`.
 * Without `fetchSince` the caller asked for no lookback and gets none.
 */
async function readDetailWithAnchor<T extends { timestamp: Date }>(
  since: Date,
  until: Date,
  fetchSince: Date | undefined,
  anchorRows: number,
  query: (timestamp: TimestampFilter, desc: boolean, take?: number) => Promise<T[]>,
): Promise<T[]> {
  const from = fetchSince ?? since;
  const cap = new Date(since.getTime() - DETAIL_ANCHOR_CAP_MS);
  const [rows, before] = await Promise.all([
    query({ gte: from, lte: until }, false),
    fetchSince && anchorRows > 0 && cap < from
      ? query({ lt: from, gte: cap }, true, anchorRows)
      : Promise.resolve([] as T[]),
  ]);
  return before.length ? [...before.reverse(), ...rows] : rows;
}

// ─── Monitor history (response time) ─────────────────────────────────────────

interface MonitorHistoryRow {
  timestamp:      Date;
  success?:       boolean;   // detail only
  /** Detail only — a failure taken while the parent was dark (drawn grey). */
  dependencyDown?: boolean | null;
  responseTimeMs: number | null;
  error?:         string | null;
  // Rollup-only:
  sampleCount?:       number;
  successCount?:      number;
  failureCount?:      number;
  /** Rollup only — how many of `failureCount` were dependency-suppressed. */
  dependencyFailureCount?: number | null;
  minResponseTimeMs?: number | null;
  maxResponseTimeMs?: number | null;
}

/**
 * The packet-loss line the response-time chart overlays on its right-hand axis.
 *
 * PACKETS, NOT POLL OUTCOMES, and every probe kind — the ICMP burst sweep's
 * rows are the reason this series has any resolution, and they are exactly
 * what the `samples` beside it exclude (their RTTs are a different transport's).
 * Detail tier buckets the raw rows through `probeLossSeriesFrom`, the same
 * arithmetic the alert email's loss chart draws, so the device page and the
 * email cannot disagree about one window. Rollup tiers read the bucket's own
 * columns, which split the same way the detail rows do: `sampleCount` /
 * `successCount` are the response-time poll's (one packet each) and
 * `packetsSent` / `packetsReceived` are the sweep's — added together they are
 * the same total the detail tier counts.
 *
 * `ratioPct` covers the VISIBLE window only (the lookback overflow feeds the
 * line's continuity, not the figure), and is what the chart's "Packet loss"
 * stat prints so the number beside the chart is the one its line averages to.
 * Null when the window held nothing countable.
 */
export interface MonitorLossSeries {
  bucketMs: number;
  points: Array<{ t: number; v: number }>;
  ratioPct: number | null;
}

/** 2-minute floor (finer only draws 0 %/100 % spikes between sweeps), scaled so
 *  a long detail window still plots ~120 points. Exported for tests. */
export function monitorLossBucketMs(windowMs: number): number {
  return Math.max(2 * 60 * 1000, Math.round(windowMs / 120));
}

export interface MonitorHistoryResult {
  samples: MonitorHistoryRow[];
  loss: MonitorLossSeries;
  stats: {
    total: number;
    failed: number;
    successRate: number | null;
    packetLossRate: number | null;
    avgMs: number | null;
    minMs: number | null;
    maxMs: number | null;
  };
}

export async function readMonitorHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  fetchSince?: Date,
): Promise<MonitorHistoryResult> {
  const queryFrom = fetchSince ?? since;
  const sinceMs = since.getTime();
  if (tier === "detail") {
    // EVERY probe kind in one read, split below: the ICMP sweep's rows feed the
    // `loss` line only, and `samples` / `stats` stay response-time poll only,
    // matching the hourly/daily rollups this same function reads at coarser
    // tiers — otherwise the sample counts would change meaning as the operator
    // widened the range.
    // The anchor is a response-time poll: a sweep row before the edge would
    // feed the loss line but leave the response line starting mid-chart.
    const allRows = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_GAUGE, (timestamp, desc, take) =>
      prisma.assetMonitorSample.findMany({
        where: {
          assetId, timestamp,
          ...(desc ? { OR: [{ probeKind: null }, { probeKind: "primary" }] } : {}),
        },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
        select: {
          timestamp: true, success: true, responseTimeMs: true, error: true, dependencyDown: true,
          probeKind: true, packetsSent: true, packetsReceived: true,
        },
      }));
    const bucketMs = monitorLossBucketMs(until.getTime() - sinceMs);
    const loss: MonitorLossSeries = {
      bucketMs,
      points: probeLossSeriesFrom(allRows, bucketMs).points,
      ratioPct: probeLossSeriesFrom(allRows.filter((r) => r.timestamp.getTime() >= sinceMs), bucketMs).ratioPct,
    };
    const rows = allRows
      .filter((r) => r.probeKind == null || r.probeKind === "primary")
      .map((r) => ({
        timestamp: r.timestamp, success: r.success, responseTimeMs: r.responseTimeMs,
        error: r.error, dependencyDown: r.dependencyDown,
      }));
    const visible = rows.filter((s) => s.timestamp.getTime() >= sinceMs);
    const total = visible.length;
    const failed = visible.filter((s) => !s.success).length;
    const ok = visible.filter((s) => s.success && typeof s.responseTimeMs === "number").map((s) => s.responseTimeMs as number);
    return {
      samples: rows,
      loss,
      stats: {
        total,
        failed,
        successRate: total ? (total - failed) / total : null,
        packetLossRate: total ? failed / total : null,
        avgMs: ok.length ? Math.round(ok.reduce((a, b) => a + b, 0) / ok.length) : null,
        minMs: ok.length ? Math.min(...ok) : null,
        maxMs: ok.length ? Math.max(...ok) : null,
      },
    };
  }

  const table = tier === "hourly" ? "asset_monitor_samples_hourly" : "asset_monitor_samples_daily";
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sampleCount: number;
    successCount: number;
    failureCount: number;
    dependencyFailureCount: number | null;
    avgResponseTimeMs: number | null;
    minResponseTimeMs: number | null;
    maxResponseTimeMs: number | null;
    packetsSent: number | null;
    packetsReceived: number | null;
  }>>(
    `SELECT "bucketStart", "sampleCount", "successCount", "failureCount",
            "dependencyFailureCount",
            "avgResponseTimeMs", "minResponseTimeMs", "maxResponseTimeMs",
            "packetsSent", "packetsReceived"
     FROM "${table}"
     WHERE "assetId" = $1 AND "bucketStart" >= $2 AND "bucketStart" <= $3
     ORDER BY "bucketStart" ASC`,
    assetId, queryFrom, until,
  );

  let total = 0, failed = 0;
  let weightedSum = 0, weightedCount = 0;
  let minMs: number | null = null, maxMs: number | null = null;
  for (const r of rows) {
    if (r.bucketStart.getTime() < sinceMs) continue;
    total += r.sampleCount;
    failed += r.failureCount;
    if (r.avgResponseTimeMs != null && r.successCount > 0) {
      weightedSum += r.avgResponseTimeMs * r.successCount;
      weightedCount += r.successCount;
    }
    if (r.minResponseTimeMs != null) minMs = minMs == null ? r.minResponseTimeMs : Math.min(minMs, r.minResponseTimeMs);
    if (r.maxResponseTimeMs != null) maxMs = maxMs == null ? r.maxResponseTimeMs : Math.max(maxMs, r.maxResponseTimeMs);
  }
  return {
    loss: rollupLossSeries(rows, sinceMs, tier === "hourly" ? 3_600_000 : 86_400_000),
    samples: rows.map((r) => ({
      timestamp:         r.bucketStart,
      responseTimeMs:    r.avgResponseTimeMs,
      sampleCount:       r.sampleCount,
      successCount:      r.successCount,
      failureCount:      r.failureCount,
      dependencyFailureCount: r.dependencyFailureCount,
      minResponseTimeMs: r.minResponseTimeMs,
      maxResponseTimeMs: r.maxResponseTimeMs,
    })),
    stats: {
      total,
      failed,
      successRate: total ? (total - failed) / total : null,
      packetLossRate: total ? failed / total : null,
      avgMs: weightedCount ? Math.round(weightedSum / weightedCount) : null,
      minMs,
      maxMs,
    },
  };
}

/**
 * A rollup tier's loss line: one point per bucket. The poll columns count one
 * packet per row and the sweep columns count their own packets, so the two sum
 * to what `probeLossSeriesFrom` counts on the detail tier. NULL sweep columns
 * (no sweep ran in that bucket) add nothing rather than reading as zero sent.
 * A bucket with nothing sent is skipped, never plotted as 0 % — a gap in
 * polling is not a period of perfect health. Pure; exported for tests.
 */
export function rollupLossSeries(
  rows: Array<{
    bucketStart: Date;
    sampleCount: number;
    successCount: number;
    packetsSent: number | null;
    packetsReceived: number | null;
  }>,
  sinceMs: number,
  bucketMs: number,
): MonitorLossSeries {
  const points: Array<{ t: number; v: number }> = [];
  let sent = 0;
  let recv = 0;
  for (const r of rows) {
    const s = (r.sampleCount || 0) + (r.packetsSent ?? 0);
    if (s <= 0) continue;
    const v = Math.min((r.successCount || 0) + (r.packetsReceived ?? 0), s);
    const t = r.bucketStart.getTime();
    points.push({ t, v: Math.round(((s - v) / s) * 1000) / 10 });
    if (t >= sinceMs) { sent += s; recv += v; }
  }
  return {
    bucketMs,
    points,
    ratioPct: sent ? Math.round(((sent - recv) / sent) * 1000) / 10 : null,
  };
}

/**
 * Timestamp of the newest SUCCESSFUL probe at or after `since`, read from the
 * detail table regardless of which tier the chart itself is rendering.
 *
 * The chart's stale banner ("Last successful update X ago") can't be derived
 * from a rollup sample: a rollup row's `timestamp` is its `bucketStart`, so on
 * the daily tier the newest point is up to 24h "old" by construction (and the
 * daily rollup itself only runs once a day at 02:30 UTC, so today's bucket
 * covers only the first hours of the UTC day). Measuring freshness off that
 * makes a perfectly healthy 1-minute probe look 17h stale the moment the
 * operator switches to 30d. Detail samples carry real timestamps, so ask them.
 *
 * Returns null when the detail tier holds no success in the window — either
 * the probe has genuinely been failing that long, or the last success predates
 * detail retention. Callers fall back to the rollup-derived value there.
 */
export async function readLastMonitorSuccessAt(assetId: string, since: Date): Promise<Date | null> {
  const row = await prisma.assetMonitorSample.findFirst({
    // Response-time poll only: a device whose SNMP agent is dead still answers
    // ping, and counting that as a success would report the monitored service
    // as recently healthy when it has not answered in hours.
    where: { assetId, success: true, timestamp: { gte: since }, OR: [{ probeKind: null }, { probeKind: "primary" }] },
    orderBy: { timestamp: "desc" },
    select: { timestamp: true },
  });
  return row?.timestamp ?? null;
}

// ─── Telemetry history (CPU + memory) ────────────────────────────────────────

interface TelemetryHistoryRow {
  timestamp:        Date;
  cpuPct:           number | null;
  // Per-logical-core utilisation, index = core id. On detail a point
  // reading (finite numbers only); on hourly/daily the bucket's per-core
  // AVERAGE, where a core with no reading in the bucket is a null slot so
  // later cores keep their index. null = no per-core data for this row (the
  // source reports none, or the bucket was rolled up before the rollups
  // carried per-core vectors).
  cpuCorePcts?:     (number | null)[] | null;
  // Rollup tiers only: the bucket's per-core MAXIMUM, indexed like
  // cpuCorePcts (same null-slot rule). Absent on detail.
  cpuCoreMaxPcts?:  (number | null)[] | null;
  memPct:           number | null;
  memUsedBytes:     number | null;
  memTotalBytes:    number | null;
  // Memory breakdown bands (bytes). Present on every tier; null when the
  // source reports no breakdown. The four sum to memTotalBytes when they
  // are present at all — see the agent's meminfo.go.
  memBuffersBytes?: number | null;
  memCachedBytes?:  number | null;
  memFreeBytes?:    number | null;
  swapUsedBytes?:   number | null;
  swapTotalBytes?:  number | null;
  // The vCenter band set, also on every tier. Disjoint from the agent's
  // above: a VM partitions its configured RAM into private / shared /
  // ballooned / swapped / compressed, an ESXi host partitions installed RAM
  // into consumed / ballooned / swapped. A row carries one set or neither,
  // and the chart picks its band table from whichever arrived.
  memPrivateBytes?:    number | null;
  memSharedBytes?:     number | null;
  memBalloonedBytes?:  number | null;
  memSwappedBytes?:    number | null;
  memCompressedBytes?: number | null;
  memConsumedBytes?:   number | null;
  // FortiGate active session count (null for other sources). On detail tier
  // this is the raw value; on rollup tiers it's the bucket average, with
  // min/max alongside.
  sessionCount?:    number | null;
  sampleCount?:     number;
  minCpuPct?:       number | null;
  maxCpuPct?:       number | null;
  minMemPct?:       number | null;
  maxMemPct?:       number | null;
  minSessionCount?: number | null;
  maxSessionCount?: number | null;
}

export interface TelemetryHistoryResult {
  samples: TelemetryHistoryRow[];
  stats: {
    total: number;
    avgCpuPct: number | null;
    maxCpuPct: number | null;
    avgMemPct: number | null;
    maxMemPct: number | null;
  };
}

export async function readTelemetryHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  fetchSince?: Date,
): Promise<TelemetryHistoryResult> {
  const queryFrom = fetchSince ?? since;
  const sinceMs = since.getTime();
  if (tier === "detail") {
    const samples = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_GAUGE, (timestamp, desc, take) => prisma.assetTelemetrySample.findMany({
      where: { assetId, timestamp },
      orderBy: { timestamp: desc ? "desc" : "asc" },
      take,
      select: {
        timestamp: true, cpuPct: true, cpuCorePcts: true,
        memPct: true, memUsedBytes: true, memTotalBytes: true,
        memBuffersBytes: true, memCachedBytes: true, memFreeBytes: true,
        swapUsedBytes: true, swapTotalBytes: true,
        memPrivateBytes: true, memSharedBytes: true, memBalloonedBytes: true,
        memSwappedBytes: true, memCompressedBytes: true, memConsumedBytes: true,
        sessionCount: true,
      },
    }));
    const rows: TelemetryHistoryRow[] = samples.map((s) => ({
      timestamp:     s.timestamp,
      cpuPct:        s.cpuPct,
      cpuCorePcts:   coreVector(s.cpuCorePcts),
      memPct:        s.memPct,
      memUsedBytes:  bn(s.memUsedBytes),
      memTotalBytes: bn(s.memTotalBytes),
      memBuffersBytes: bn(s.memBuffersBytes),
      memCachedBytes:  bn(s.memCachedBytes),
      memFreeBytes:    bn(s.memFreeBytes),
      swapUsedBytes:   bn(s.swapUsedBytes),
      swapTotalBytes:  bn(s.swapTotalBytes),
      memPrivateBytes:    bn(s.memPrivateBytes),
      memSharedBytes:     bn(s.memSharedBytes),
      memBalloonedBytes:  bn(s.memBalloonedBytes),
      memSwappedBytes:    bn(s.memSwappedBytes),
      memCompressedBytes: bn(s.memCompressedBytes),
      memConsumedBytes:   bn(s.memConsumedBytes),
      sessionCount:  s.sessionCount,
    }));
    const visible = rows.filter((r) => r.timestamp.getTime() >= sinceMs);
    const cpus = visible.map((r) => r.cpuPct).filter((x): x is number => typeof x === "number");
    const mems = visible.map((r) => r.memPct ?? (r.memTotalBytes && r.memUsedBytes ? (r.memUsedBytes / r.memTotalBytes) * 100 : null))
                     .filter((x): x is number => typeof x === "number");
    return {
      samples: rows,
      stats: {
        total:     visible.length,
        avgCpuPct: cpus.length ? cpus.reduce((a, b) => a + b, 0) / cpus.length : null,
        maxCpuPct: cpus.length ? Math.max(...cpus) : null,
        avgMemPct: mems.length ? mems.reduce((a, b) => a + b, 0) / mems.length : null,
        maxMemPct: mems.length ? Math.max(...mems) : null,
      },
    };
  }

  const table = tier === "hourly" ? "asset_telemetry_samples_hourly" : "asset_telemetry_samples_daily";
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sampleCount: number;
    avgCpuPct: number | null; minCpuPct: number | null; maxCpuPct: number | null;
    avgMemPct: number | null; minMemPct: number | null; maxMemPct: number | null;
    avgMemUsedBytes: bigint | null;
    maxMemUsedBytes: bigint | null;
    lastMemTotalBytes: bigint | null;
    avgMemBuffersBytes: bigint | null;
    avgMemCachedBytes: bigint | null;
    avgMemFreeBytes: bigint | null;
    avgSwapUsedBytes: bigint | null;
    lastSwapTotalBytes: bigint | null;
    avgMemPrivateBytes: bigint | null;
    avgMemSharedBytes: bigint | null;
    avgMemBalloonedBytes: bigint | null;
    avgMemSwappedBytes: bigint | null;
    avgMemCompressedBytes: bigint | null;
    avgMemConsumedBytes: bigint | null;
    avgSessionCount: number | null; minSessionCount: number | null; maxSessionCount: number | null;
    avgCpuCorePcts: unknown; maxCpuCorePcts: unknown;
  }>>(
    `SELECT "bucketStart", "sampleCount",
            "avgCpuPct", "minCpuPct", "maxCpuPct",
            "avgMemPct", "minMemPct", "maxMemPct",
            "avgMemUsedBytes", "maxMemUsedBytes", "lastMemTotalBytes",
            "avgMemBuffersBytes", "avgMemCachedBytes", "avgMemFreeBytes",
            "avgSwapUsedBytes", "lastSwapTotalBytes",
            "avgMemPrivateBytes", "avgMemSharedBytes", "avgMemBalloonedBytes",
            "avgMemSwappedBytes", "avgMemCompressedBytes", "avgMemConsumedBytes",
            "avgSessionCount", "minSessionCount", "maxSessionCount",
            "avgCpuCorePcts", "maxCpuCorePcts"
     FROM "${table}"
     WHERE "assetId" = $1 AND "bucketStart" >= $2 AND "bucketStart" <= $3
     ORDER BY "bucketStart" ASC`,
    assetId, queryFrom, until,
  );

  let total = 0;
  let cpuWeightedSum = 0, cpuWeightedCount = 0, cpuMax: number | null = null;
  let memWeightedSum = 0, memWeightedCount = 0, memMax: number | null = null;
  const out: TelemetryHistoryRow[] = rows.map((r) => {
    if (r.bucketStart.getTime() >= sinceMs) {
      total += r.sampleCount;
      if (r.avgCpuPct != null) { cpuWeightedSum += r.avgCpuPct * r.sampleCount; cpuWeightedCount += r.sampleCount; }
      if (r.maxCpuPct != null) cpuMax = cpuMax == null ? r.maxCpuPct : Math.max(cpuMax, r.maxCpuPct);
      if (r.avgMemPct != null) { memWeightedSum += r.avgMemPct * r.sampleCount; memWeightedCount += r.sampleCount; }
      if (r.maxMemPct != null) memMax = memMax == null ? r.maxMemPct : Math.max(memMax, r.maxMemPct);
    }
    return {
      timestamp:     r.bucketStart,
      cpuPct:        r.avgCpuPct,
      memPct:        r.avgMemPct,
      memUsedBytes:  bn(r.avgMemUsedBytes),
      memTotalBytes: bn(r.lastMemTotalBytes),
      // Per-core vectors: the bucket average under the detail field name, so
      // the per-core chart renders rollup buckets unchanged, plus the
      // per-core max for the max line. Null slots are gaps (see the row type).
      cpuCorePcts:    coreVectorWithGaps(r.avgCpuCorePcts),
      cpuCoreMaxPcts: coreVectorWithGaps(r.maxCpuCorePcts),
      memBuffersBytes: bn(r.avgMemBuffersBytes),
      memCachedBytes:  bn(r.avgMemCachedBytes),
      memFreeBytes:    bn(r.avgMemFreeBytes),
      swapUsedBytes:   bn(r.avgSwapUsedBytes),
      swapTotalBytes:  bn(r.lastSwapTotalBytes),
      memPrivateBytes:    bn(r.avgMemPrivateBytes),
      memSharedBytes:     bn(r.avgMemSharedBytes),
      memBalloonedBytes:  bn(r.avgMemBalloonedBytes),
      memSwappedBytes:    bn(r.avgMemSwappedBytes),
      memCompressedBytes: bn(r.avgMemCompressedBytes),
      memConsumedBytes:   bn(r.avgMemConsumedBytes),
      sessionCount:  r.avgSessionCount,
      sampleCount:   r.sampleCount,
      minCpuPct:     r.minCpuPct,
      maxCpuPct:     r.maxCpuPct,
      minMemPct:     r.minMemPct,
      maxMemPct:     r.maxMemPct,
      minSessionCount: r.minSessionCount,
      maxSessionCount: r.maxSessionCount,
    };
  });
  return {
    samples: out,
    stats: {
      total,
      avgCpuPct: cpuWeightedCount ? cpuWeightedSum / cpuWeightedCount : null,
      maxCpuPct: cpuMax,
      avgMemPct: memWeightedCount ? memWeightedSum / memWeightedCount : null,
      maxMemPct: memMax,
    },
  };
}

// ─── Hardware-sensor history (per sensor; mixed classes/units) ───────────────
//
// One series per sensor. `value` is the reading in `unit` (°C, RPM, V, …);
// `sensorClass` lets the UI group/label. `alarmStatus` rides the detail tier
// only (not aggregatable). The rollup tiers carry avg/min/max of `value`.

interface HardwareSensorHistoryRow {
  timestamp:    Date;
  sensorName:   string;
  sensorClass:  string;
  unit:         string | null;
  value:        number | null;
  alarmStatus?: string | null;
  sampleCount?: number;
  minValue?:    number | null;
  maxValue?:    number | null;
}

export interface HardwareSensorHistoryResult {
  samples: HardwareSensorHistoryRow[];
  stats: {
    total: number;
    avgValue: number | null;
    minValue: number | null;
    maxValue: number | null;
  };
}

export async function readHardwareSensorHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  sensorName: string | null,
  fetchSince?: Date,
): Promise<HardwareSensorHistoryResult> {
  const queryFrom = fetchSince ?? since;
  const sinceMs = since.getTime();
  if (tier === "detail") {
    // Anchored only when one sensor is asked for: across every sensor, "the
    // newest row" belongs to one of them and leaves the rest unanchored.
    const samples = await readDetailWithAnchor(since, until, fetchSince, sensorName ? ANCHOR_ROWS_GAUGE : 0, (timestamp, desc, take) =>
      prisma.assetHardwareSensorSample.findMany({
        where: { assetId, timestamp, ...(sensorName ? { sensorName } : {}) },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
      }));
    const rows: HardwareSensorHistoryRow[] = samples.map((s) => ({
      timestamp:   s.timestamp,
      sensorName:  s.sensorName,
      sensorClass: s.sensorClass,
      unit:        s.unit,
      value:       s.value,
      alarmStatus: s.alarmStatus,
    }));
    const visible = rows.filter((r) => r.timestamp.getTime() >= sinceMs);
    const vs = visible.map((r) => r.value).filter((x): x is number => typeof x === "number");
    return {
      samples: rows,
      stats: {
        total:    visible.length,
        avgValue: vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null,
        minValue: vs.length ? Math.min(...vs) : null,
        maxValue: vs.length ? Math.max(...vs) : null,
      },
    };
  }

  const table = tier === "hourly" ? "asset_hardware_sensor_samples_hourly" : "asset_hardware_sensor_samples_daily";
  const params: unknown[] = [assetId, queryFrom, until];
  let where = `"assetId" = $1 AND "bucketStart" >= $2 AND "bucketStart" <= $3`;
  if (sensorName) {
    params.push(sensorName);
    where += ` AND "sensorName" = $4`;
  }
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sensorName: string;
    sensorClass: string;
    unit: string | null;
    sampleCount: number;
    avgValue: number | null;
    minValue: number | null;
    maxValue: number | null;
  }>>(
    `SELECT "bucketStart", "sensorName", "sensorClass", "unit", "sampleCount", "avgValue", "minValue", "maxValue"
     FROM "${table}"
     WHERE ${where}
     ORDER BY "bucketStart" ASC`,
    ...params,
  );

  let total = 0;
  let weightedSum = 0, weightedCount = 0;
  let vmin: number | null = null, vmax: number | null = null;
  const out: HardwareSensorHistoryRow[] = rows.map((r) => {
    if (r.bucketStart.getTime() >= sinceMs) {
      total += r.sampleCount;
      if (r.avgValue != null) { weightedSum += r.avgValue * r.sampleCount; weightedCount += r.sampleCount; }
      if (r.minValue != null) vmin = vmin == null ? r.minValue : Math.min(vmin, r.minValue);
      if (r.maxValue != null) vmax = vmax == null ? r.maxValue : Math.max(vmax, r.maxValue);
    }
    return {
      timestamp:   r.bucketStart,
      sensorName:  r.sensorName,
      sensorClass: r.sensorClass,
      unit:        r.unit,
      value:       r.avgValue,
      sampleCount: r.sampleCount,
      minValue:    r.minValue,
      maxValue:    r.maxValue,
    };
  });
  return {
    samples: out,
    stats: {
      total,
      avgValue: weightedCount ? weightedSum / weightedCount : null,
      minValue: vmin,
      maxValue: vmax,
    },
  };
}

// ─── Storage history (per mountpoint) ────────────────────────────────────────

export interface StorageHistoryRow {
  timestamp:  Date;
  totalBytes: number | null;
  usedBytes:  number | null;
  sampleCount?:  number;
  minUsedBytes?: number | null;
  maxUsedBytes?: number | null;
}

export async function readStorageHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  mountPath: string,
  fetchSince?: Date,
): Promise<{ samples: StorageHistoryRow[] }> {
  const queryFrom = fetchSince ?? since;
  if (tier === "detail") {
    const samples = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_GAUGE, (timestamp, desc, take) =>
      prisma.assetStorageSample.findMany({
        where: { assetId, mountPath, timestamp },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
      }));
    return {
      samples: samples.map((s) => ({
        timestamp:  s.timestamp,
        totalBytes: bn(s.totalBytes),
        usedBytes:  bn(s.usedBytes),
      })),
    };
  }

  const table = tier === "hourly" ? "asset_storage_samples_hourly" : "asset_storage_samples_daily";
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sampleCount: number;
    avgUsedBytes: bigint | null;
    minUsedBytes: bigint | null;
    maxUsedBytes: bigint | null;
    lastTotalBytes: bigint | null;
  }>>(
    `SELECT "bucketStart", "sampleCount", "avgUsedBytes", "minUsedBytes", "maxUsedBytes", "lastTotalBytes"
     FROM "${table}"
     WHERE "assetId" = $1 AND "mountPath" = $2 AND "bucketStart" >= $3 AND "bucketStart" <= $4
     ORDER BY "bucketStart" ASC`,
    assetId, mountPath, queryFrom, until,
  );
  return {
    samples: rows.map((r) => ({
      timestamp:    r.bucketStart,
      totalBytes:   bn(r.lastTotalBytes),
      usedBytes:    bn(r.avgUsedBytes),
      sampleCount:  r.sampleCount,
      minUsedBytes: bn(r.minUsedBytes),
      maxUsedBytes: bn(r.maxUsedBytes),
    })),
  };
}

// ─── Process history (per pinned program — two gauges: cpu%, rss bytes) ──────

export interface ProcessHistoryRow {
  timestamp:     Date;
  cpuPct:        number | null;
  memRssBytes:   number | null;
  instanceCount?: number | null;
  sampleCount?:  number;
  minCpuPct?:    number | null;
  maxCpuPct?:    number | null;
  minMemRssBytes?: number | null;
  maxMemRssBytes?: number | null;
}

export async function readProcessHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  name: string,
  fetchSince?: Date,
): Promise<{ samples: ProcessHistoryRow[] }> {
  const queryFrom = fetchSince ?? since;
  if (tier === "detail") {
    const samples = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_GAUGE, (timestamp, desc, take) =>
      prisma.assetProcessSample.findMany({
        where: { assetId, name, timestamp },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
      }));
    return {
      samples: samples.map((s) => ({
        timestamp:     s.timestamp,
        cpuPct:        s.cpuPct,
        memRssBytes:   bn(s.memRssBytes),
        instanceCount: s.instanceCount,
      })),
    };
  }

  const table = tier === "hourly" ? "asset_process_samples_hourly" : "asset_process_samples_daily";
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sampleCount: number;
    avgCpuPct: number | null;
    minCpuPct: number | null;
    maxCpuPct: number | null;
    avgMemRssBytes: bigint | null;
    minMemRssBytes: bigint | null;
    maxMemRssBytes: bigint | null;
  }>>(
    `SELECT "bucketStart", "sampleCount", "avgCpuPct", "minCpuPct", "maxCpuPct",
            "avgMemRssBytes", "minMemRssBytes", "maxMemRssBytes"
     FROM "${table}"
     WHERE "assetId" = $1 AND "name" = $2 AND "bucketStart" >= $3 AND "bucketStart" <= $4
     ORDER BY "bucketStart" ASC`,
    assetId, name, queryFrom, until,
  );
  return {
    samples: rows.map((r) => ({
      timestamp:       r.bucketStart,
      cpuPct:          r.avgCpuPct,
      memRssBytes:     bn(r.avgMemRssBytes),
      sampleCount:     r.sampleCount,
      minCpuPct:       r.minCpuPct,
      maxCpuPct:       r.maxCpuPct,
      minMemRssBytes:  bn(r.minMemRssBytes),
      maxMemRssBytes:  bn(r.maxMemRssBytes),
    })),
  };
}

// ─── FortiAP radio history (per radio — two gauges: channel util %, clients) ──

export interface ApRadioHistoryRow {
  timestamp:          Date;
  /** Detail: the reading. Rollup: the bucket average. */
  channelUtilPct:     number | null;
  clientCount:        number | null;
  /** Rollup tiers only — the bucket's highest reading (the max line). */
  maxChannelUtilPct?: number | null;
  maxClientCount?:    number | null;
  sampleCount?:       number;
}

export interface ApRadioHistoryStats {
  count:             number;
  avgChannelUtilPct: number | null;
  minChannelUtilPct: number | null;
  maxChannelUtilPct: number | null;
  avgClientCount:    number | null;
  minClientCount:    number | null;
  maxClientCount:    number | null;
}

/** Running min / max / sample-weighted mean of one gauge. */
class GaugeAcc {
  private sum = 0;
  private weight = 0;
  min: number | null = null;
  max: number | null = null;
  add(avg: number | null, weight: number, lo: number | null = avg, hi: number | null = avg): void {
    if (avg != null) { this.sum += avg * weight; this.weight += weight; }
    if (lo != null) this.min = this.min == null ? lo : Math.min(this.min, lo);
    if (hi != null) this.max = this.max == null ? hi : Math.max(this.max, hi);
  }
  get avg(): number | null { return this.weight ? this.sum / this.weight : null; }
}

/**
 * One FortiAP radio's channel utilization and client count over a window
 * (AssetApRadioSample and its "apRadio" rollups). Gauge stream: detail rows
 * are anchored by one row before the lookback edge; rollup rows carry the
 * bucket average under the detail field names plus `max*` for the max line.
 * Stats cover `[since, until]` only — the overflow rows feed the line. On a
 * rollup tier the minimum is the lowest bucket AVERAGE (the rollups keep no
 * per-bucket minimum), and the maximum is the highest bucket max.
 */
export async function readApRadioHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  radioIndex: number,
  fetchSince?: Date,
): Promise<{ samples: ApRadioHistoryRow[]; stats: ApRadioHistoryStats }> {
  const queryFrom = fetchSince ?? since;
  const sinceMs = since.getTime();
  const util = new GaugeAcc();
  const clients = new GaugeAcc();
  let count = 0;

  let samples: ApRadioHistoryRow[];
  if (tier === "detail") {
    const rows = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_GAUGE, (timestamp, desc, take) =>
      prisma.assetApRadioSample.findMany({
        where: { assetId, radioIndex, timestamp },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
        select: { timestamp: true, channelUtilPct: true, clientCount: true },
      }));
    samples = rows.map((s) => {
      if (s.timestamp.getTime() >= sinceMs) {
        count += 1;
        util.add(s.channelUtilPct, 1);
        clients.add(s.clientCount, 1);
      }
      return { timestamp: s.timestamp, channelUtilPct: s.channelUtilPct, clientCount: s.clientCount };
    });
  } else {
    const query = {
      where: { assetId, radioIndex, bucketStart: { gte: queryFrom, lte: until } },
      orderBy: { bucketStart: "asc" as const },
      select: {
        bucketStart: true, sampleCount: true,
        avgChannelUtilPct: true, maxChannelUtilPct: true,
        avgClientCount: true, maxClientCount: true,
      },
    };
    const rows = tier === "hourly"
      ? await prisma.assetApRadioSampleHourly.findMany(query)
      : await prisma.assetApRadioSampleDaily.findMany(query);
    samples = rows.map((r) => {
      if (r.bucketStart.getTime() >= sinceMs) {
        count += r.sampleCount;
        util.add(r.avgChannelUtilPct, r.sampleCount, r.avgChannelUtilPct, r.maxChannelUtilPct);
        clients.add(r.avgClientCount, r.sampleCount, r.avgClientCount, r.maxClientCount);
      }
      return {
        timestamp:         r.bucketStart,
        channelUtilPct:    r.avgChannelUtilPct,
        clientCount:       r.avgClientCount,
        maxChannelUtilPct: r.maxChannelUtilPct,
        maxClientCount:    r.maxClientCount,
        sampleCount:       r.sampleCount,
      };
    });
  }

  return {
    samples,
    stats: {
      count,
      avgChannelUtilPct: util.avg,
      minChannelUtilPct: util.min,
      maxChannelUtilPct: util.max,
      avgClientCount:    clients.avg,
      minClientCount:    clients.min,
      maxClientCount:    clients.max,
    },
  };
}

// ─── Interface history (counter table) ───────────────────────────────────────

export interface InterfaceHistoryRow {
  timestamp:   Date;
  adminStatus: string | null;
  operStatus:  string | null;
  speedBps:    number | null;
  ipAddress:   string | null;
  /** Business rule 126; null on rows written before the column existed. */
  ipv6Address: string | null;
  macAddress:  string | null;
  // Detail-tier counter values (cumulative). Omitted on rollup tier.
  inOctets?:   number | null;
  outOctets?:  number | null;
  inErrors?:   number | null;
  outErrors?:  number | null;
  // Rollup-tier pre-computed rates (bytes/sec, errors/sec). Omitted on detail.
  inBytesPerSec?:  number | null;
  outBytesPerSec?: number | null;
  inErrorsPerSec?:  number | null;
  outErrorsPerSec?: number | null;
  // Rollup tier only: the highest per-poll rate inside the bucket (bytes/sec),
  // beside the bucket-average inBytesPerSec / outBytesPerSec. null when the
  // bucket held no usable consecutive pair, or predates the column.
  maxInBytesPerSec?:  number | null;
  maxOutBytesPerSec?: number | null;
  sampleCount?:    number;
  /** A fibre-channel port's cumulative counters (rule 159a). Detail tier; absent elsewhere and on non-FC ports. */
  fcErrors?: FcErrorCounters | null;
  /** Rollup tier: each FC counter's rate across the bucket, per SECOND (the chart scales it). */
  fcErrorsPerSec?: Partial<Record<keyof FcErrorCounters, number | null>> | null;
}

/** Per-counter rate between a bucket's first and last FC readings (rule 159a). */
function fcRates(first: unknown, last: unknown, startMs: number, lastMs: number): InterfaceHistoryRow["fcErrorsPerSec"] {
  const a = fcErrorsFrom(first), b = fcErrorsFrom(last);
  if (!a || !b) return null;
  const out: Partial<Record<keyof FcErrorCounters, number | null>> = {};
  for (const [field] of FC_ERROR_COLUMNS) out[field] = rate(a[field], b[field], startMs, lastMs);
  return out;
}

export interface InterfaceHistoryMeta {
  alias:                  string | null;
  description:            string | null;
  discoveredDescription:  string | null;
  overrideDescription:    string | null;
}

export async function readInterfaceHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  ifName: string,
  fetchSince?: Date,
): Promise<{ samples: InterfaceHistoryRow[]; meta: InterfaceHistoryMeta }> {
  const queryFrom = fetchSince ?? since;
  if (tier === "detail") {
    // Counters: the client draws a rate at the second row of each pair, so
    // the edge needs two rows behind it.
    const samples = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_RATE, (timestamp, desc, take) =>
      prisma.assetInterfaceSample.findMany({
        where: { assetId, ifName, timestamp },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
      }));
    const latest = samples.length > 0 ? samples[samples.length - 1] : null;
    return {
      samples: samples.map((s) => ({
        timestamp:   s.timestamp,
        adminStatus: s.adminStatus,
        operStatus:  s.operStatus,
        speedBps:    bn(s.speedBps),
        ipAddress:   s.ipAddress,
        ipv6Address: s.ipv6Address,
        macAddress:  s.macAddress,
        inOctets:    bn(s.inOctets),
        outOctets:   bn(s.outOctets),
        inErrors:    bn(s.inErrors),
        outErrors:   bn(s.outErrors),
        ...(s.fcErrors != null ? { fcErrors: fcErrorsFrom(s.fcErrors) } : {}),
      })),
      meta: {
        alias:                 latest?.alias       ?? null,
        description:           null, // resolved by caller with override merge
        discoveredDescription: latest?.description ?? null,
        overrideDescription:   null,
      },
    };
  }

  const table = tier === "hourly" ? "asset_interface_samples_hourly" : "asset_interface_samples_daily";
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sampleCount: number;
    firstInOctets: bigint | null; lastInOctets: bigint | null;
    firstOutOctets: bigint | null; lastOutOctets: bigint | null;
    firstInErrors: bigint | null; lastInErrors: bigint | null;
    firstOutErrors: bigint | null; lastOutErrors: bigint | null;
    maxSpeedBps: bigint | null;
    lastAdminStatus: string | null;
    lastOperStatus: string | null;
    lastIpAddress: string | null;
    lastIpv6Address: string | null;
    lastMacAddress: string | null;
    lastAlias: string | null;
    lastDescription: string | null;
    lastBucketSampleAt: Date;
    maxInBytesPerSec: number | null;
    maxOutBytesPerSec: number | null;
    firstFcErrors: unknown;
    lastFcErrors: unknown;
  }>>(
    `SELECT "bucketStart", "sampleCount",
            "firstInOctets", "lastInOctets",
            "firstOutOctets", "lastOutOctets",
            "firstInErrors", "lastInErrors",
            "firstOutErrors", "lastOutErrors",
            "firstFcErrors", "lastFcErrors",
            "maxSpeedBps",
            "lastAdminStatus", "lastOperStatus",
            "lastIpAddress", "lastIpv6Address", "lastMacAddress",
            "lastAlias", "lastDescription",
            "lastBucketSampleAt",
            "maxInBytesPerSec", "maxOutBytesPerSec"
     FROM "${table}"
     WHERE "assetId" = $1 AND "ifName" = $2 AND "bucketStart" >= $3 AND "bucketStart" <= $4
     ORDER BY "bucketStart" ASC`,
    assetId, ifName, queryFrom, until,
  );

  let latestAlias: string | null = null;
  let latestDesc:  string | null = null;
  const samples: InterfaceHistoryRow[] = rows.map((r) => {
    if (r.lastAlias       != null) latestAlias = r.lastAlias;
    if (r.lastDescription != null) latestDesc  = r.lastDescription;
    const startMs = r.bucketStart.getTime();
    const lastMs  = r.lastBucketSampleAt.getTime();
    return {
      timestamp:       r.bucketStart,
      adminStatus:     r.lastAdminStatus,
      operStatus:      r.lastOperStatus,
      speedBps:        bn(r.maxSpeedBps),
      ipAddress:       r.lastIpAddress,
      ipv6Address:     r.lastIpv6Address,
      macAddress:      r.lastMacAddress,
      inBytesPerSec:   rate(bn(r.firstInOctets),  bn(r.lastInOctets),  startMs, lastMs),
      outBytesPerSec:  rate(bn(r.firstOutOctets), bn(r.lastOutOctets), startMs, lastMs),
      inErrorsPerSec:  rate(bn(r.firstInErrors),  bn(r.lastInErrors),  startMs, lastMs),
      outErrorsPerSec: rate(bn(r.firstOutErrors), bn(r.lastOutErrors), startMs, lastMs),
      maxInBytesPerSec:  r.maxInBytesPerSec,
      maxOutBytesPerSec: r.maxOutBytesPerSec,
      sampleCount:     r.sampleCount,
      ...(r.lastFcErrors != null ? { fcErrorsPerSec: fcRates(r.firstFcErrors, r.lastFcErrors, startMs, lastMs) } : {}),
    };
  });
  return {
    samples,
    meta: {
      alias:                 latestAlias,
      description:           null,
      discoveredDescription: latestDesc,
      overrideDescription:   null,
    },
  };
}

// ─── IPsec history (counter table + status) ──────────────────────────────────

export interface IpsecHistoryRow {
  timestamp:     Date;
  status:        string; // "up" | "down" | "partial" | "dynamic" (detail value or dominant in bucket)
  remoteGateway: string | null;
  // Detail-only cumulative bytes:
  incomingBytes?: number | null;
  outgoingBytes?: number | null;
  // Rollup-only pre-computed rates + status counts:
  incomingBytesPerSec?: number | null;
  outgoingBytesPerSec?: number | null;
  statusUpCount?:      number;
  statusDownCount?:    number;
  statusPartialCount?: number;
  statusDynamicCount?: number;
  proxyIdCount:    number | null;
  sampleCount?:    number;
}

function dominantStatus(up: number, down: number, partial: number, dynamic: number): string {
  // Pick whichever status saw the most samples in the bucket. Ties go to
  // the worse status: down > partial > dynamic > up, so a flapping tunnel
  // never looks healthier than its worst observed state.
  const ranked: Array<[string, number]> = [
    ["down", down], ["partial", partial], ["dynamic", dynamic], ["up", up],
  ];
  ranked.sort((a, b) => b[1] - a[1]);
  return ranked[0][0];
}

export async function readIpsecHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  tunnelName: string,
  fetchSince?: Date,
): Promise<{ samples: IpsecHistoryRow[] }> {
  const queryFrom = fetchSince ?? since;
  if (tier === "detail") {
    const samples = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_RATE, (timestamp, desc, take) =>
      prisma.assetIpsecTunnelSample.findMany({
        where: { assetId, tunnelName, timestamp },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
      }));
    return {
      samples: samples.map((s) => ({
        timestamp:     s.timestamp,
        status:        s.status,
        remoteGateway: s.remoteGateway,
        incomingBytes: bn(s.incomingBytes),
        outgoingBytes: bn(s.outgoingBytes),
        proxyIdCount:  s.proxyIdCount,
      })),
    };
  }

  const table = tier === "hourly" ? "asset_ipsec_tunnel_samples_hourly" : "asset_ipsec_tunnel_samples_daily";
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sampleCount: number;
    statusUpCount: number; statusDownCount: number; statusPartialCount: number; statusDynamicCount: number;
    firstIncomingBytes: bigint | null; lastIncomingBytes: bigint | null;
    firstOutgoingBytes: bigint | null; lastOutgoingBytes: bigint | null;
    lastRemoteGateway: string | null;
    lastProxyIdCount: number | null;
    lastBucketSampleAt: Date;
  }>>(
    `SELECT "bucketStart", "sampleCount",
            "statusUpCount", "statusDownCount", "statusPartialCount", "statusDynamicCount",
            "firstIncomingBytes", "lastIncomingBytes",
            "firstOutgoingBytes", "lastOutgoingBytes",
            "lastRemoteGateway",
            "lastProxyIdCount",
            "lastBucketSampleAt"
     FROM "${table}"
     WHERE "assetId" = $1 AND "tunnelName" = $2 AND "bucketStart" >= $3 AND "bucketStart" <= $4
     ORDER BY "bucketStart" ASC`,
    assetId, tunnelName, queryFrom, until,
  );

  return {
    samples: rows.map((r) => {
      const startMs = r.bucketStart.getTime();
      const lastMs  = r.lastBucketSampleAt.getTime();
      return {
        timestamp:           r.bucketStart,
        status:              dominantStatus(r.statusUpCount, r.statusDownCount, r.statusPartialCount, r.statusDynamicCount),
        remoteGateway:       r.lastRemoteGateway,
        incomingBytesPerSec: rate(bn(r.firstIncomingBytes), bn(r.lastIncomingBytes), startMs, lastMs),
        outgoingBytesPerSec: rate(bn(r.firstOutgoingBytes), bn(r.lastOutgoingBytes), startMs, lastMs),
        statusUpCount:       r.statusUpCount,
        statusDownCount:     r.statusDownCount,
        statusPartialCount:  r.statusPartialCount,
        statusDynamicCount:  r.statusDynamicCount,
        proxyIdCount:        r.lastProxyIdCount,
        sampleCount:         r.sampleCount,
      };
    }),
  };
}

// ─── SD-WAN Performance SLA history (gauge per health-check member) ───────────

export interface PerfSlaHistoryRow {
  timestamp:  Date;
  state:      string; // "up" | "down" (detail value, or dominant in bucket)
  latencyMs:  number | null;
  jitterMs:   number | null;
  packetLoss: number | null;
  // Rollup-tier extras (bucket spread); omitted on detail tier.
  minLatencyMs?:  number | null;
  maxLatencyMs?:  number | null;
  minJitterMs?:   number | null;
  maxJitterMs?:   number | null;
  minPacketLoss?: number | null;
  maxPacketLoss?: number | null;
  stateUpCount?:   number;
  stateDownCount?: number;
  sampleCount?:    number;
}

export async function readPerfSlaHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  healthCheck: string,
  link: string,
  fetchSince?: Date,
): Promise<{ samples: PerfSlaHistoryRow[] }> {
  const queryFrom = fetchSince ?? since;
  if (tier === "detail") {
    const samples = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_GAUGE, (timestamp, desc, take) =>
      prisma.assetPerfSlaSample.findMany({
        where: { assetId, healthCheck, link, timestamp },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
      }));
    return {
      samples: samples.map((s) => ({
        timestamp:  s.timestamp,
        state:      s.state,
        latencyMs:  s.latencyMs,
        jitterMs:   s.jitterMs,
        packetLoss: s.packetLoss,
      })),
    };
  }

  const table = tier === "hourly" ? "asset_perf_sla_samples_hourly" : "asset_perf_sla_samples_daily";
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sampleCount: number;
    stateUpCount: number; stateDownCount: number;
    avgLatencyMs: number | null; minLatencyMs: number | null; maxLatencyMs: number | null;
    avgJitterMs: number | null; minJitterMs: number | null; maxJitterMs: number | null;
    avgPacketLoss: number | null; minPacketLoss: number | null; maxPacketLoss: number | null;
  }>>(
    `SELECT "bucketStart", "sampleCount", "stateUpCount", "stateDownCount",
            "avgLatencyMs", "minLatencyMs", "maxLatencyMs",
            "avgJitterMs", "minJitterMs", "maxJitterMs",
            "avgPacketLoss", "minPacketLoss", "maxPacketLoss"
     FROM "${table}"
     WHERE "assetId" = $1 AND "healthCheck" = $2 AND "link" = $3 AND "bucketStart" >= $4 AND "bucketStart" <= $5
     ORDER BY "bucketStart" ASC`,
    assetId, healthCheck, link, queryFrom, until,
  );

  return {
    samples: rows.map((r) => ({
      timestamp:      r.bucketStart,
      state:          r.stateDownCount > r.stateUpCount ? "down" : "up",
      latencyMs:      r.avgLatencyMs,
      jitterMs:       r.avgJitterMs,
      packetLoss:     r.avgPacketLoss,
      minLatencyMs:   r.minLatencyMs,
      maxLatencyMs:   r.maxLatencyMs,
      minJitterMs:    r.minJitterMs,
      maxJitterMs:    r.maxJitterMs,
      minPacketLoss:  r.minPacketLoss,
      maxPacketLoss:  r.maxPacketLoss,
      stateUpCount:   r.stateUpCount,
      stateDownCount: r.stateDownCount,
      sampleCount:    r.sampleCount,
    })),
  };
}

// ─── Agent-run path checks ───────────────────────────────────────────
//
// One (agent host, check) series. Detail rows carry the per-run verdict; rollup
// rows translate back to the SAME field names (latencyMs = the bucket average,
// ok = the bucket's majority verdict) plus the counts the availability chart
// and the status strip need: okCount / failCount / sampleCount.

export interface PathCheckHistoryRow {
  timestamp:  Date;
  ok:         boolean;
  latencyMs:  number | null;
  dnsMs:      number | null;
  connectMs:  number | null;
  tlsMs:      number | null;
  ttfbMs:     number | null;
  httpStatus: number | null;
  hopCount:   number | null;
  error?:     string | null;
  // Rollup-tier extras; omitted on the detail tier.
  minLatencyMs?: number | null;
  maxLatencyMs?: number | null;
  okCount?:      number;
  failCount?:    number;
  sampleCount?:  number;
}

export async function readPathCheckHistory(
  assetId: string,
  since: Date,
  until: Date,
  tier: SampleTier,
  checkId: string,
  fetchSince?: Date,
): Promise<{ samples: PathCheckHistoryRow[] }> {
  const queryFrom = fetchSince ?? since;
  if (tier === "detail") {
    const samples = await readDetailWithAnchor(since, until, fetchSince, ANCHOR_ROWS_GAUGE, (timestamp, desc, take) =>
      prisma.assetPathCheckSample.findMany({
        where: { assetId, checkId, timestamp },
        orderBy: { timestamp: desc ? "desc" : "asc" },
        take,
        select: {
          timestamp: true, ok: true, latencyMs: true, dnsMs: true, connectMs: true,
          tlsMs: true, ttfbMs: true, httpStatus: true, hopCount: true, error: true,
        },
      }));
    return { samples };
  }
  const table = tier === "hourly" ? "asset_path_check_samples_hourly" : "asset_path_check_samples_daily";
  const rows = await prisma.$queryRawUnsafe<Array<{
    bucketStart: Date;
    sampleCount: number; okCount: number; failCount: number;
    avgLatencyMs: number | null; minLatencyMs: number | null; maxLatencyMs: number | null;
    avgDnsMs: number | null; avgConnectMs: number | null; avgTlsMs: number | null; avgTtfbMs: number | null;
    avgHopCount: number | null; modeHttpStatus: number | null;
  }>>(
    `SELECT "bucketStart", "sampleCount", "okCount", "failCount",
            "avgLatencyMs", "minLatencyMs", "maxLatencyMs",
            "avgDnsMs", "avgConnectMs", "avgTlsMs", "avgTtfbMs",
            "avgHopCount", "modeHttpStatus"
     FROM "${table}"
     WHERE "assetId" = $1 AND "checkId" = $2 AND "bucketStart" >= $3 AND "bucketStart" <= $4
     ORDER BY "bucketStart" ASC`,
    assetId, checkId, queryFrom, until,
  );
  return {
    samples: rows.map((r) => ({
      timestamp:    r.bucketStart,
      ok:           r.okCount >= r.failCount,
      latencyMs:    r.avgLatencyMs,
      dnsMs:        r.avgDnsMs,
      connectMs:    r.avgConnectMs,
      tlsMs:        r.avgTlsMs,
      ttfbMs:       r.avgTtfbMs,
      httpStatus:   r.modeHttpStatus,
      hopCount:     r.avgHopCount === null ? null : Math.round(r.avgHopCount),
      minLatencyMs: r.minLatencyMs,
      maxLatencyMs: r.maxLatencyMs,
      okCount:      r.okCount,
      failCount:    r.failCount,
      sampleCount:  r.sampleCount,
    })),
  };
}

// ─── Polling-history summary (merge comparison) ──────────────────────────────
//
// "How much polling history does this asset have?" for the asset-merge
// comparison UI: the absorbed side's sample history is orphaned by a merge
// (no-FK hypertables — see assetMergeService's header), so the modal shows
// each side's history size and defaults the survivor to the longer one.
//
// Covers the two universal streams — monitor probes (response time / up-down)
// and cpu/mem telemetry — across all three retention tiers. The daily rollup
// holds the oldest history, detail the newest, so the span comes from the
// min/max over every tier. The sample count is STITCHED so overlapping
// coverage isn't double-counted: all of daily, plus hourly buckets past the
// last daily bucket's end, plus detail rows past the last hourly bucket's end.
// Rollup buckets are written on completed boundaries, so the stitch is exact
// up to the newest partial bucket — the UI presents the count as approximate.

interface StreamHistorySummary {
  oldestAt: Date | null;
  newestAt: Date | null;
  sampleCount: number;
}

export interface PollingHistorySummary {
  oldestAt: Date | null;
  newestAt: Date | null;
  /** Whole days between oldestAt and newestAt (0 when empty or sub-day). */
  spanDays: number;
  /** monitor + telemetry stitched counts combined. */
  sampleCount: number;
  monitor: StreamHistorySummary;
  telemetry: StreamHistorySummary;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type MinMaxCountRow = { mn: Date | null; mx: Date | null; cnt: bigint | number };

async function streamHistorySummary(
  assetId: string,
  detailTable: string,
  hourlyTable: string,
  dailyTable: string,
): Promise<StreamHistorySummary> {
  // Table names are module-level constants below — never caller input.
  const daily = (await prisma.$queryRawUnsafe<MinMaxCountRow[]>(
    `SELECT min("bucketStart") AS mn, max("bucketStart") AS mx,
            COALESCE(sum("sampleCount"), 0)::bigint AS cnt
     FROM "${dailyTable}" WHERE "assetId" = $1`,
    assetId,
  ))[0];

  // Hourly buckets already covered by a daily bucket ([bucketStart, +1d)) are
  // excluded from the count; min/max stay unconditional for the span.
  const hourlyFrom = daily?.mx ? new Date(daily.mx.getTime() + DAY_MS) : null;
  const hourly = (await prisma.$queryRawUnsafe<MinMaxCountRow[]>(
    `SELECT min("bucketStart") AS mn, max("bucketStart") AS mx,
            COALESCE(sum("sampleCount") FILTER (WHERE $2::timestamptz IS NULL OR "bucketStart" >= $2::timestamptz), 0)::bigint AS cnt
     FROM "${hourlyTable}" WHERE "assetId" = $1`,
    assetId, hourlyFrom,
  ))[0];

  const detailFrom = hourly?.mx
    ? new Date(hourly.mx.getTime() + HOUR_MS)
    : hourlyFrom;
  const detail = (await prisma.$queryRawUnsafe<MinMaxCountRow[]>(
    `SELECT min("timestamp") AS mn, max("timestamp") AS mx,
            COALESCE(count(*) FILTER (WHERE $2::timestamptz IS NULL OR "timestamp" >= $2::timestamptz), 0)::bigint AS cnt
     FROM "${detailTable}" WHERE "assetId" = $1`,
    assetId, detailFrom,
  ))[0];

  const mins = [daily?.mn, hourly?.mn, detail?.mn].filter((d): d is Date => d != null);
  const maxs = [daily?.mx, hourly?.mx, detail?.mx].filter((d): d is Date => d != null);
  return {
    oldestAt: mins.length ? new Date(Math.min(...mins.map((d) => d.getTime()))) : null,
    newestAt: maxs.length ? new Date(Math.max(...maxs.map((d) => d.getTime()))) : null,
    sampleCount: Number(daily?.cnt ?? 0) + Number(hourly?.cnt ?? 0) + Number(detail?.cnt ?? 0),
  };
}

export async function readPollingHistorySummary(assetId: string): Promise<PollingHistorySummary> {
  const monitor = await streamHistorySummary(
    assetId, "asset_monitor_samples", "asset_monitor_samples_hourly", "asset_monitor_samples_daily",
  );
  const telemetry = await streamHistorySummary(
    assetId, "asset_telemetry_samples", "asset_telemetry_samples_hourly", "asset_telemetry_samples_daily",
  );
  const mins = [monitor.oldestAt, telemetry.oldestAt].filter((d): d is Date => d != null);
  const maxs = [monitor.newestAt, telemetry.newestAt].filter((d): d is Date => d != null);
  const oldestAt = mins.length ? new Date(Math.min(...mins.map((d) => d.getTime()))) : null;
  const newestAt = maxs.length ? new Date(Math.max(...maxs.map((d) => d.getTime()))) : null;
  return {
    oldestAt,
    newestAt,
    spanDays: oldestAt && newestAt ? Math.floor((newestAt.getTime() - oldestAt.getTime()) / DAY_MS) : 0,
    sampleCount: monitor.sampleCount + telemetry.sampleCount,
    monitor,
    telemetry,
  };
}

// ─── SD-WAN members (per-interface health-check summary) ─────────────────────

/** How far back the SD-WAN Members table's Health Check Status strip reaches. */
export const SDWAN_STATUS_STRIP_MINUTES = 30;

/** How old a tunnel member's newest IPsec sample may be and still drive its
 *  Link column. Unpinned tunnels are only written on the full system-info
 *  pass, so this has to outlast that cadence; 24h matches the unpinned
 *  IPsec detail retention, past which there is no row to read anyway. */
export const SDWAN_TUNNEL_LINK_MAX_AGE_HOURS = 24;

const IPSEC_LINK_STATES = new Set(["up", "down", "partial", "dynamic"]);

/**
 * The SD-WAN Members table's Link state for one member. A member with a recent
 * IPsec sample is an overlay and reads that tunnel's status; a member whose
 * interface is typed `tunnel` but has no IPsec sample (an SNMP-only gate, a
 * GRE / VXLAN overlay) reads null — an interface operStatus on a tunnel is
 * not its state. Everything else reads its interface operStatus. Pure.
 */
export function sdwanMemberLinkState(
  iface: { ifType: string | null; operStatus: string | null } | null,
  ipsecStatus: string | undefined,
): { linkState: SdwanMemberRow["linkState"]; linkSource: SdwanMemberRow["linkSource"] } {
  if (ipsecStatus !== undefined) {
    const s = ipsecStatus.trim().toLowerCase();
    return IPSEC_LINK_STATES.has(s)
      ? { linkState: s as SdwanMemberRow["linkState"], linkSource: "ipsec" }
      : { linkState: null, linkSource: null };
  }
  if (!iface || iface.ifType === "tunnel") return { linkState: null, linkSource: null };
  if (iface.operStatus == null) return { linkState: null, linkSource: null };
  // Any reported state other than "up" (SNMP's lowerLayerDown, dormant…) is
  // down, as it always was here.
  return { linkState: iface.operStatus === "up" ? "up" : "down", linkSource: "interface" };
}

interface SdwanMemberHealthCheck {
  healthCheck: string;
  state:       string;        // "up" | "down"
  latencyMs:   number | null;
  jitterMs:    number | null;
  packetLoss:  number | null;
  /** The health check's own SLA targets at that scrape (null = none set). */
  latencyThresholdMs:  number | null;
  jitterThresholdMs:   number | null;
  packetLossThreshold: number | null;
  /** Alive, but a reading is over one of those targets (the pill turns yellow). */
  outOfSla:    boolean;
}
export interface SdwanMemberRow {
  link:         string;       // WAN member interface name
  zone:         string | null; // SD-WAN zone the member belongs to
  state:        string;       // aggregate latest: "up" iff up in every health-check it's in
  ip:           string | null;
  linkSpeedBps: number | null;
  linkUp:       boolean | null;
  /** The Link column's state. A physical / VLAN member reads its interface
   *  operStatus ("up" / "down"); a tunnel member (an IPsec overlay) reads its
   *  newest IPsec sample, so it can also be "partial" (some phase-2 selectors
   *  down) or "dynamic" (a dial-up hub template, which has no single state).
   *  Null = nothing trustworthy to show. */
  linkState:    "up" | "down" | "partial" | "dynamic" | null;
  /** Where linkState came from. */
  linkSource:   "interface" | "ipsec" | null;
  txBytes:      number | null; // interface outOctets (cumulative)
  rxBytes:      number | null; // interface inOctets (cumulative)
  healthChecks: SdwanMemberHealthCheck[];
  recent:       SdwanStripSegment[]; // recent per-scrape verdicts for the status strip
}

/** One scrape of one member on the Health Check Status strip. */
interface SdwanStripSegment {
  timestamp: Date;
  /** Alive in every health check it belongs to. */
  up:        boolean;
  /** Alive, but some health check read it over that check's own SLA target. */
  outOfSla:  boolean;
  /** Worst severity tier an SD-WAN automation would fire at on these readings
   *  (latency / jitter / loss); only for an alive, in-SLA scrape, else null. */
  severity:  string | null;
  /** Red (down or out of SLA), yet at least one health check read the member
   *  alive and in SLA — drawn split diagonally red / green on the strip. */
  partial:   boolean;
  /** Every health check's reading of the member at this scrape, with that
   *  check's own SLA targets — the strip's tooltip explains the colour from
   *  them (which check was down, which value broke which target). */
  checks:    SdwanStripSample[];
  /** With `severity`: the reading that crossed the worst automation tier. */
  severityCause?: SdwanSeverityCause;
}

/** The tier lookup readSdwanMembers colours the strip with — the route hands
 *  in notificationRuleService.getMetricSeverityTierResolver so this module
 *  takes no dependency on the automation layer. Absent = no severity shading. */
export type SdwanStripTiersFor = (metric: SdwanStripMetric, healthCheck: string, link: string) => SdwanStripTier[];

/**
 * Per-member SD-WAN health summary for the asset modal's "SD-WAN Members" table.
 * Aggregates the perfSla stream by WAN member (a member can appear in several
 * health-checks) and joins the latest interface sample for IP / link / byte
 * counters. `recent` powers the health-check status strip — one entry per
 * scrape over the last SDWAN_STATUS_STRIP_MINUTES (30), judged by
 * utils/sdwanDimensions → sdwanSegmentVerdict: `up` = up in every health-check
 * at that time, `outOfSla` = a reading over its health check's own SLA target,
 * `severity` = the worst tier `tiersFor` says an automation would fire at.
 * Reads the `perfSla` (+ `interfaces`) retention entities; current values come
 * from the latest rows, the strip from recent detail samples.
 *
 * `collectedAt` is the newest of those latest samples — one stamp for the whole
 * table, since a scrape writes every member at once. Null means never scraped.
 */
export async function readSdwanMembers(
  assetId: string,
  tiersFor?: SdwanStripTiersFor,
): Promise<{ members: SdwanMemberRow[]; collectedAt: Date | null }> {
  // A: latest sample per (member, health-check). `timestamp` comes back too:
  // the newest of these IS the SD-WAN scrape stamp, and the tab's freshness
  // strip reads it rather than the asset's lastSystemInfoAt — SD-WAN rides the
  // system-info pass but is one optional leg of it, so a pass whose SD-WAN call
  // failed advances lastSystemInfoAt while this table stands still. Reading the
  // pass stamp would report that stale table as current, which is the exact
  // misreading the strip exists to prevent.
  //
  // Only the NEWEST scrape counts: one SD-WAN pass stamps every row it writes
  // with the same `now`, so the rows at max(timestamp) are exactly the gate's
  // current member × health-check set. The old "latest row per pair over all
  // history" kept a member the operator had removed from the SD-WAN zone on the
  // table, frozen at its last reading, until retention aged its samples out.
  const latest = await prisma.$queryRawUnsafe<Array<{
    link: string; healthCheck: string; zone: string | null; state: string;
    latencyMs: number | null; jitterMs: number | null; packetLoss: number | null;
    latencyThresholdMs: number | null; jitterThresholdMs: number | null; packetLossThreshold: number | null;
    timestamp: Date;
  }>>(
    `SELECT DISTINCT ON ("link", "healthCheck")
            "link", "healthCheck", "zone", "state", "latencyMs", "jitterMs", "packetLoss",
            "latencyThresholdMs", "jitterThresholdMs", "packetLossThreshold", "timestamp"
     FROM "asset_perf_sla_samples"
     WHERE "assetId" = $1
       AND "timestamp" = (SELECT max("timestamp") FROM "asset_perf_sla_samples" WHERE "assetId" = $1)
     ORDER BY "link", "healthCheck", "timestamp" DESC`,
    assetId,
  );
  if (latest.length === 0) return { members: [], collectedAt: null };
  let collectedAt: Date | null = null;
  for (const r of latest) {
    if (r.timestamp && (!collectedAt || r.timestamp > collectedAt)) collectedAt = r.timestamp;
  }

  // B: recent per-(member, health check, scrape) readings for the status
  // strip, folded per (member, scrape) below. The window alone bounds the
  // strip: the SD-WAN cadence floors at 60s, so 30 minutes is at most ~30
  // scrapes (plus any Poll Now reads) × the gate's handful of pairs. It used to
  // be 90 minutes cut to the newest 48 readings — which, once SD-WAN moved to
  // its own 60s cadence, meant the strip spanned "the last 48 minutes", a
  // figure nobody chose. Raw rows rather than a bool_and: a segment is now
  // judged on its VALUES too (SLA targets, automation tiers), not liveness alone.
  // `timestamp` is naive UTC (Prisma DateTime), so the cutoff must be naive
  // UTC too. Bare now() is compared in the server's TimeZone: on a UTC-5
  // database the 30-minute strip reached 5h30m back and painted a recovered
  // morning outage red across a healthy member.
  const recentRows = await prisma.$queryRawUnsafe<Array<{
    link: string; healthCheck: string; timestamp: Date; state: string;
    latencyMs: number | null; jitterMs: number | null; packetLoss: number | null;
    latencyThresholdMs: number | null; jitterThresholdMs: number | null; packetLossThreshold: number | null;
  }>>(
    `SELECT "link", "healthCheck", "timestamp", "state", "latencyMs", "jitterMs", "packetLoss",
            "latencyThresholdMs", "jitterThresholdMs", "packetLossThreshold"
     FROM "asset_perf_sla_samples"
     WHERE "assetId" = $1 AND "timestamp" > (now() AT TIME ZONE 'UTC') - make_interval(mins => $2::int)
     ORDER BY "link", "timestamp" ASC`,
    assetId,
    SDWAN_STATUS_STRIP_MINUTES,
  );

  // C: current interface state per member ifName (IP / speed / link state /
  // bytes / type), from the CURRENT-STATE inventory. A WAN member is frequently NOT
  // pinned, so reading the pinned-only sample table here would silently blank
  // these columns for exactly the common case. The previous DISTINCT ON also
  // had no time bound at all, so it could return an arbitrarily old reading.
  const links = Array.from(new Set(latest.map((r) => r.link)));
  const ifaceRows = await prisma.assetInterface.findMany({
    where: { assetId, ifName: { in: links } },
    select: {
      ifName: true, ipAddress: true, speedBps: true, ifType: true,
      operStatus: true, inOctets: true, outOctets: true,
    },
  });
  const ifaceByName = new Map(ifaceRows.map((r) => [r.ifName, r]));

  // D: a tunnel member's real state is its IPsec SA, not an interface link.
  // An overlay has no carrier: the REST path stores its operStatus as null,
  // but SNMP ifOperStatus (and some monitor payloads' `link: false`) report a
  // healthy, SLA-green overlay as down — the Link column then read "▼ down"
  // beside an all-green health check. Newest IPsec sample per member name,
  // bounded to SDWAN_TUNNEL_LINK_MAX_AGE_HOURS so a stream that stopped never
  // keeps a tunnel green. A member with an IPsec sample is a tunnel even when
  // its interface row is missing or untyped. Naive-UTC cutoff, as in B.
  const ipsecRows = await prisma.$queryRawUnsafe<Array<{ tunnelName: string; status: string }>>(
    `SELECT DISTINCT ON ("tunnelName") "tunnelName", "status"
     FROM "asset_ipsec_tunnel_samples"
     WHERE "assetId" = $1 AND "tunnelName" = ANY($2::text[])
       AND "timestamp" > (now() AT TIME ZONE 'UTC') - make_interval(hours => $3::int)
     ORDER BY "tunnelName", "timestamp" DESC`,
    assetId,
    links,
    SDWAN_TUNNEL_LINK_MAX_AGE_HOURS,
  ) ?? [];
  const ipsecByName = new Map(ipsecRows.map((r) => [r.tunnelName, r.status]));
  // Fold per (member, scrape): rows arrive ordered by link then timestamp, so
  // each scrape's health checks are adjacent.
  const recentByLink = new Map<string, SdwanStripSegment[]>();
  const stripGroups: Array<{ link: string; timestamp: Date; samples: SdwanStripSample[] }> = [];
  for (const r of recentRows) {
    const last = stripGroups[stripGroups.length - 1];
    const sample: SdwanStripSample = {
      healthCheck: r.healthCheck, state: r.state,
      latencyMs: r.latencyMs, jitterMs: r.jitterMs, packetLoss: r.packetLoss,
      latencyThresholdMs: r.latencyThresholdMs, jitterThresholdMs: r.jitterThresholdMs, packetLossThreshold: r.packetLossThreshold,
    };
    if (last && last.link === r.link && last.timestamp.getTime() === r.timestamp.getTime()) last.samples.push(sample);
    else stripGroups.push({ link: r.link, timestamp: r.timestamp, samples: [sample] });
  }
  for (const g of stripGroups) {
    const v = sdwanSegmentVerdict(g.samples, (metric, hc) => (tiersFor ? tiersFor(metric, hc, g.link) : []), severityRank);
    if (!recentByLink.has(g.link)) recentByLink.set(g.link, []);
    recentByLink.get(g.link)!.push({
      timestamp: g.timestamp, up: v.up, outOfSla: v.outOfSla, severity: v.severity, partial: v.partial,
      checks: g.samples, ...(v.severityCause ? { severityCause: v.severityCause } : {}),
    });
  }

  const hcByLink = new Map<string, SdwanMemberHealthCheck[]>();
  const zoneByLink = new Map<string, string>();
  for (const r of latest) {
    if (!hcByLink.has(r.link)) hcByLink.set(r.link, []);
    hcByLink.get(r.link)!.push({
      healthCheck: r.healthCheck, state: r.state, latencyMs: r.latencyMs, jitterMs: r.jitterMs, packetLoss: r.packetLoss,
      latencyThresholdMs: r.latencyThresholdMs, jitterThresholdMs: r.jitterThresholdMs, packetLossThreshold: r.packetLossThreshold,
      // Alive but over this check's own SLA target — the strip's yellow, by
      // the same rule (sdwanSampleOutOfSla); a dead check is never "out of SLA".
      outOfSla: r.state === "up" && sdwanSampleOutOfSla(r),
    });
    if (r.zone && !zoneByLink.has(r.link)) zoneByLink.set(r.link, r.zone);
  }

  const members: SdwanMemberRow[] = links.map((link) => {
    const hcs = hcByLink.get(link) ?? [];
    const iface = ifaceByName.get(link) ?? null;
    const recent = recentByLink.get(link) ?? [];
    const { linkState, linkSource } = sdwanMemberLinkState(iface, ipsecByName.get(link));
    return {
      link,
      zone:         zoneByLink.get(link) ?? null,
      state:        hcs.length && hcs.every((h) => h.state === "up") ? "up" : "down",
      ip:           iface?.ipAddress ?? null,
      linkSpeedBps: iface?.speedBps != null ? Number(iface.speedBps) : null,
      // Kept for older clients: true / false only where the state is binary.
      linkUp:       linkState === "up" || linkState === "partial" ? true : linkState === "down" ? false : null,
      linkState,
      linkSource,
      txBytes:      iface?.outOctets != null ? Number(iface.outOctets) : null,
      rxBytes:      iface?.inOctets  != null ? Number(iface.inOctets)  : null,
      healthChecks: hcs,
      recent,
    };
  });
  // Sort: physical/WAN members first (those with an IP), then by name.
  members.sort((a, b) => (a.ip ? 0 : 1) - (b.ip ? 0 : 1) || a.link.localeCompare(b.link));
  return { members, collectedAt };
}
