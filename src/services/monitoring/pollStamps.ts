/**
 * src/services/monitoring/pollStamps.ts — attempt vs success stamps (business rule 118; CQ-B061, moved verbatim from
 * monitoringService.ts): the failure text and the per-stream last-attempt / last-success
 * stamps a poll writes whether or not it read anything.
 */

import { prisma } from "../../db.js";
import { enqueueTelemetrySample, enqueueHardwareSensorSamples, enqueueApRadioSamples } from "../sampleWriteBuffer.js";
import { type TelemetrySample, type HardwareSensorSample, type CollectionResult } from "./types.js";

// ─── Persisting telemetry / system info ─────────────────────────────────────

/** Byte figure → BigInt, keeping null as null (a band nobody measured). */
function bytesOrNull(v: number | null | undefined): bigint | null {
  return v != null && Number.isFinite(v) ? BigInt(Math.max(0, Math.round(v))) : null;
}

/** Percentage figure, keeping null as null; a NaN / Infinity is not a reading. */
function finiteOrNull(v: number | null | undefined): number | null {
  return v != null && Number.isFinite(v) ? v : null;
}

/** Count figure → non-negative integer, keeping null as null. */
function countOrNull(v: number | null | undefined): number | null {
  return v != null && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null;
}

// ─── Attempt vs success stamps (business rule 118) ──────────────────────────
//
// Each heavy stream keeps the last ATTEMPT (the scheduler's due anchor) apart
// from the last SUCCESS (what "updated X ago", the stale banner and the system
// info anchor read). One stamp used to do both jobs, and the two streams had
// settled the conflict in opposite directions: telemetry stamped every attempt,
// so a device whose REST pull failed forever read "updated 1m ago" over an
// empty chart; system info stamped only successes, so the UI was honest but a
// failing device was re-walked on every heavy tick.

/** Cap on a stored failure message — a collector error is one line, but a
 *  thrown HTML body or a stack must not land in an Asset column whole. */
export const POLL_ERROR_MAX_LEN = 500;

/** The message a failed collection leaves behind: its own error, or a plain
 *  statement that the device answered with nothing usable. */
export function pollFailureText(error: string | null | undefined, fallback: string): string {
  const text = (error ?? "").trim() || fallback;
  return text.length > POLL_ERROR_MAX_LEN ? text.slice(0, POLL_ERROR_MAX_LEN - 1) + "…" : text;
}

/** The columns a SUCCESSFUL poll of a stream writes: success and attempt
 *  together, and the failure run closed. Every success writer spreads this —
 *  the agent push routes included — because a success that left the attempt
 *  stamp behind would leave the stream due on every tick. */
export function telemetrySuccessStamps(at: Date) {
  return { lastTelemetryAt: at, lastTelemetryAttemptAt: at, telemetryFailingSince: null, telemetryLastError: null, telemetryFailedPolls: 0 };
}

export function systemInfoSuccessStamps(at: Date) {
  return { lastSystemInfoAt: at, lastSystemInfoAttemptAt: at, systemInfoFailingSince: null, systemInfoLastError: null, systemInfoFailedPolls: 0 };
}

/** A FAILED poll: stamp the attempt, open the failure run if none is open
 *  (COALESCE — the run starts at its FIRST failure, which a read-then-write
 *  would race), count the failed poll (rule 118(b), incremented in SQL for the
 *  same reason), record the message. The success stamp is untouched. One
 *  statement, and only on the failure path. */
export async function recordStreamFailure(stream: "telemetry" | "systemInfo", assetId: string, at: Date, message: string): Promise<void> {
  if (stream === "telemetry") {
    await prisma.$executeRaw`UPDATE assets SET "lastTelemetryAttemptAt" = ${at}, "telemetryFailingSince" = COALESCE("telemetryFailingSince", ${at}), "telemetryFailedPolls" = "telemetryFailedPolls" + 1, "telemetryLastError" = ${message} WHERE id = ${assetId}`;
  } else {
    await prisma.$executeRaw`UPDATE assets SET "lastSystemInfoAttemptAt" = ${at}, "systemInfoFailingSince" = COALESCE("systemInfoFailingSince", ${at}), "systemInfoFailedPolls" = "systemInfoFailedPolls" + 1, "systemInfoLastError" = ${message} WHERE id = ${assetId}`;
  }
}

/** Business rule 118(b) — the columns one hardware-sensor attempt writes, or
 *  null when the stream is not collected on this transport (nothing is
 *  stamped, so it has no reading). An answer with an EMPTY sensor list is a
 *  success: a device that publishes no sensors is not failing. */
export function sensorAttemptStamps(result: CollectionResult<HardwareSensorSample[]>, at: Date) {
  if (!result.supported) return null;
  if (Array.isArray(result.data)) {
    return { lastSensorAttemptAt: at, sensorFailedPolls: 0, sensorLastError: null as string | null };
  }
  return {
    lastSensorAttemptAt: at,
    sensorFailedPolls: { increment: 1 },
    sensorLastError: pollFailureText(result.error, "The device returned no hardware sensor data") as string | null,
  };
}

type SensorStamps = NonNullable<ReturnType<typeof sensorAttemptStamps>>;

/**
 * One telemetry pass — CPU / memory and hardware sensors collected together —
 * recorded with ONE Asset update on the common path. The sensor half's stamps
 * (rule 118(b)) ride the telemetry success update instead of costing a write
 * of their own: at 2000 assets on the 60 s default that second write would be
 * ~33 updates a second for nothing.
 */
export async function recordTelemetryPass(
  assetId: string,
  telemetry: CollectionResult<TelemetrySample>,
  sensors: CollectionResult<HardwareSensorSample[]>,
): Promise<void> {
  const sensorStamps = sensorAttemptStamps(sensors, new Date());
  await Promise.all([
    recordTelemetryResult(assetId, telemetry, sensorStamps),
    recordHardwareSensorResult(assetId, sensors),
  ]);
}

export async function recordTelemetryResult(
  assetId: string,
  result: CollectionResult<TelemetrySample>,
  sensorStamps: SensorStamps | null = null,
): Promise<void> {
  const now = new Date();
  if (!result.supported || !result.data) {
    if (result.supported) {
      await recordStreamFailure("telemetry", assetId, now, pollFailureText(result.error, "The device returned no CPU / memory data"));
    }
    // Telemetry wrote no Prisma update for the sensor stamps to ride.
    if (sensorStamps) await prisma.asset.update({ where: { id: assetId }, data: sensorStamps });
    return;
  }
  const d = result.data;
  enqueueTelemetrySample({
    assetId,
    timestamp: now,
    cpuPct:        finiteOrNull(d.cpuPct),
    memPct:        finiteOrNull(d.memPct),
    // bytesOrNull like the band figures: a NaN / Infinity is null, not a
    // RangeError that lost the whole sample (until 2026-11-14).
    memUsedBytes:  bytesOrNull(d.memUsedBytes),
    memTotalBytes: bytesOrNull(d.memTotalBytes),
    // Per-core CPU reaches this function from the vCenter collector and the
    // Unraid / TrueNAS host snapshot (workloadMonitorService);
    // the agent's copy arrives on its own push path (routes/agents.ts),
    // which writes this buffer directly. FortiOS REST, SNMP, WinRM and SSH
    // expose no per-core figure at all and leave it null.
    cpuCorePcts:     d.cpuCorePcts ?? null,
    // The agent's band set (used + buffers + cached + free = total). One
    // server-side collector fills it — a TrueNAS host, whose ZFS ARC is the
    // `cached` band (workloadMonitorService) and which reconciles the sum
    // itself. Everything else leaves it null.
    memBuffersBytes: bytesOrNull(d.memBuffersBytes),
    memCachedBytes:  bytesOrNull(d.memCachedBytes),
    memFreeBytes:    bytesOrNull(d.memFreeBytes),
    swapUsedBytes:   null,
    swapTotalBytes:  null,
    // The vCenter band set, disjoint from the one above. Null everywhere
    // else, and the two are never populated on the same row.
    memPrivateBytes:    bytesOrNull(d.memPrivateBytes),
    memSharedBytes:     bytesOrNull(d.memSharedBytes),
    memBalloonedBytes:  bytesOrNull(d.memBalloonedBytes),
    memSwappedBytes:    bytesOrNull(d.memSwappedBytes),
    memCompressedBytes: bytesOrNull(d.memCompressedBytes),
    memConsumedBytes:   bytesOrNull(d.memConsumedBytes),
    sessionCount:  d.sessionCount ?? null,
  });
  // Business rule 204: a FortiAP's per-radio channel utilization, read off the
  // same controller row as its CPU / memory, keeps the telemetry timestamp.
  if (d.apRadioUtilization?.length) {
    enqueueApRadioSamples(d.apRadioUtilization.map((r) => ({
      assetId,
      timestamp:      now,
      radioIndex:     r.radioIndex,
      band:           r.band,
      channel:        r.channel,
      channelUtilPct: finiteOrNull(r.channelUtilPct),
      // A count: a negative or fractional figure is not one, so it is
      // rounded and floored rather than stored as reported.
      clientCount:    countOrNull(r.clientCount),
    })));
  }
  await prisma.asset.update({ where: { id: assetId }, data: { ...telemetrySuccessStamps(now), ...(sensorStamps ?? {}) } });
}

/** Rule 118(b) — the storage pass's outcome. runStorageFor stamps the attempt
 *  before it dials (118(a)); this closes or extends the failure run. */
export function storageSuccessStamps() {
  return { storageFailedPolls: 0, storageLastError: null };
}

export async function recordStorageFailure(assetId: string, message: string): Promise<void> {
  await prisma.asset.update({
    where: { id: assetId },
    data: { storageFailedPolls: { increment: 1 }, storageLastError: pollFailureText(message, "The device returned no storage data") },
  });
}

/**
 * Persist a hardware-sensor collection result. Unlike telemetry there is no
 * Asset.lastHardwareSensorAt column — the System tab derives the last-sample
 * timestamp from the latest AssetHardwareSensorSample row. If no samples were
 * written (device exposes no sensors, or the scrape failed), the System tab
 * keeps showing the prior timestamp and surfaces an amber "last successful
 * update X ago" badge once it falls behind the resolved cadence.
 */
export async function recordHardwareSensorResult(assetId: string, result: CollectionResult<HardwareSensorSample[]>): Promise<void> {
  if (!result.supported) return;
  if (Array.isArray(result.data) && result.data.length > 0) {
    // Sanity-filter ONLY temperature-class rows to a plausible operating range
    // — covers misinterpreted ENTITY-SENSOR-MIB scale/precision on some agents
    // (we've seen FortiSwitch sensors report 52000 / 34937). Other classes
    // (fan RPM, voltage, presence) have unbounded/different ranges and pass
    // through. Null value is preserved as the "couldn't read" signal.
    const filtered = result.data.filter(
      (s) =>
        s.sensorClass !== "temperature" ||
        s.value == null ||
        (Number.isFinite(s.value) && s.value >= -40 && s.value <= 200),
    );
    if (filtered.length === 0) return;
    const now = new Date();
    enqueueHardwareSensorSamples(
      filtered.map((s) => ({
        assetId,
        timestamp:   now,
        sensorName:  s.sensorName,
        sensorClass: s.sensorClass,
        value:       s.value,
        unit:        s.unit,
        alarmStatus: s.alarmStatus,
        ifName:      s.ifName ?? null,
      })),
    );
  }
}
