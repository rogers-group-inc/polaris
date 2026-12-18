/**
 * src/services/notificationCadenceService.ts — how often the devices a draft
 * automation covers actually take the reading that automation watches.
 *
 * The wizard counts its hold and window fields in POLLS rather than minutes: a
 * threshold can only be tested when a reading arrives, so "sustained for 3"
 * means three readings, and a value in minutes was only ever a wall-clock
 * spelling of that — one that silently meant a different number of readings on
 * a device polled every 5 minutes than on one polled every 30 seconds. The
 * STORED shape is unchanged (seconds, on the trigger and on the reset), so this
 * service answers the one question the browser cannot: at what cadence do the
 * matched devices take this particular reading, so the wizard can convert and
 * SAY which number it converted at.
 *
 * Two facts carry it:
 *  - The cadence is per STREAM, not per device: memory rides the cpuMemory
 *    interval, an interface counter the systemInfo one, packet loss the probe
 *    interval. So the metric selects the field, via METRIC_STREAM.
 *  - The cadence is per ASSET (it resolves through the monitor-settings
 *    hierarchy), so a scope spanning two integrations has a RANGE. The wizard
 *    converts at the modal value and reports the range, the same shape the
 *    down-detection caption already renders — never one invented number
 *    presented as the fleet's.
 *
 * Cost: resolveMonitorSettings memoizes on (integrationId, assetType), so the
 * DB reads are per distinct CLASS, not per asset (the seedBaselineAutomations
 * V3 precedent). At 2000 monitored assets this is one findMany with a tight
 * select plus a handful of settings reads.
 */

import { prisma } from "../db.js";
import { resolveMonitorSettings, resolveSdwanIntervalSec, sdwanShouldQueue, type ResolvedMonitorSettings } from "./monitoringService.js";
import { loadScopeAssetIds } from "./notificationEngine.js";
import type { RuleScope } from "./notificationTypes.js";

/** The eight cadences a metric can ride. Three do NOT resolve through the
 *  monitor-settings hierarchy: `pathCheck` is the intervalSec of the path
 *  checks the matched agent hosts run (resolveScopeCadence returns early for
 *  it), `sdwan` is per INTEGRATION (below), and `discovery` is the discovering
 *  integration's `pollInterval` (hours) — the workload fields of business rule
 *  223 are written by discovery alone. */
export type CadenceStream = "responseTime" | "cpuMemory" | "temperature" | "systemInfo" | "storage" | "sdwan" | "pathCheck" | "discovery";

/**
 * Which resolved settings fields carry each stream's cadence + collector
 * timeout. `sdwan` has no settings-hierarchy interval — it is per INTEGRATION
 * (config.sdwanIntervalSeconds) and read from the resolver's sidecar in
 * resolveScopeCadence — so `interval` is null there; its collector shares the
 * system-info timeout. `pathCheck` has no entry at all: its cadence and timeout
 * are the checks' own.
 */
const STREAM_FIELDS: Record<Exclude<CadenceStream, "pathCheck" | "discovery">, { interval: keyof ResolvedMonitorSettings | null; timeout: keyof ResolvedMonitorSettings }> = {
  responseTime: { interval: "intervalSeconds",            timeout: "probeTimeoutMs" },
  cpuMemory:    { interval: "cpuMemoryIntervalSeconds",   timeout: "cpuMemoryTimeoutMs" },
  temperature:  { interval: "temperatureIntervalSeconds", timeout: "temperatureTimeoutMs" },
  systemInfo:   { interval: "systemInfoIntervalSeconds",  timeout: "systemInfoTimeoutMs" },
  storage:      { interval: "storageIntervalSeconds",     timeout: "storageTimeoutMs" },
  sdwan:        { interval: null,                         timeout: "systemInfoTimeoutMs" },
};

/**
 * Metric / state field → the collector whose cadence produces it. Mirrors the
 * metric dispatch in `resolveAssetMetricReadings` (which table each reading is
 * read from), because the table and the cadence are two halves of one fact: the
 * telemetry sample table is written by the cpuMemory pass, the interface
 * tables by the systemInfo pass, the SD-WAN tables by the SD-WAN pass, and so on. A metric absent from this
 * map falls back to the probe cadence, which is the one every monitored asset
 * has.
 */
export const METRIC_STREAM: Record<string, CadenceStream> = {
  // Probe loop (assetMonitorSample + the Asset columns the probe stamps).
  responseTimeMs: "responseTime",
  uptimeSec: "responseTime",
  probeLossPct: "responseTime",
  monitorStatus: "responseTime",
  consecutiveFailures: "responseTime",
  dependencySuppressed: "responseTime",
  quarantined: "responseTime",
  status: "responseTime",
  tag: "responseTime",
  // Telemetry pass (assetTelemetrySample).
  cpuPct: "cpuMemory",
  cpuCorePct: "cpuMemory",
  memPct: "cpuMemory",
  memUsedBytes: "cpuMemory",
  // A 30-day forecast off the telemetry rollups — same stream, though like
  // storageDaysUntilFull it moves about once a day.
  memDaysUntilFull: "cpuMemory",
  memForecastPct: "cpuMemory",
  sessionCount: "cpuMemory",
  // FortiAP radio channel utilization (business rule 204) — written by the
  // FortiAP's CPU & memory poll off the same controller row.
  apChannelUtilPct: "cpuMemory",
  // Hardware-sensor pass (assetHardwareSensorSample).
  hwSensorValue: "temperature",
  hwSensorAlarm: "temperature",
  // Storage pass (assetStorageSample). storageDaysUntilFull is a 30-day
  // forecast recomputed off those samples — same cadence, though a hold counted
  // in polls means little on a metric that moves once a day.
  storageUsedPct: "storage",
  storageUsedBytes: "storage",
  storageDaysUntilFull: "storage",
  // System-info pass — interfaces, SD-WAN, IPsec, custom widgets and state
  // probes all ride it.
  ifInBps: "systemInfo",
  ifOutBps: "systemInfo",
  ifInErrorRate: "systemInfo",
  ifOutErrorRate: "systemInfo",
  fcCrcErrorRate: "systemInfo",
  fcLinkFailureRate: "systemInfo",
  fcSyncLossRate: "systemInfo",
  fcSignalLossRate: "systemInfo",
  fcInvalidTxWordRate: "systemInfo",
  ifOperStatus: "systemInfo",
  ifAdminStatus: "systemInfo",
  ifIpAddress: "systemInfo",
  poeStatus: "systemInfo",
  // The controller's view of its FortiLink session / CAPWAP tunnel — read on
  // the device's interface interval since 2026-11-16 (business rule 59(a)):
  // the session is a virtual interface to the device.
  fortilinkStatus: "systemInfo",
  // A workload's state and update flag (business rule 223) — written by the
  // Unraid / TrueNAS / Proxmox discovery run, never by a monitor pass, so a
  // hold counted in polls counts discovery runs (the resolver anchors on the
  // source row's syncedAt).
  workloadState: "discovery",
  containerUpdateAvailable: "discovery",
  // SD-WAN pass — its own cadence since 2026-09 (runSdwanFor, the integration's
  // sdwanIntervalSeconds, default 60s); it rode system-info before that.
  sdwanLatencyMs: "sdwan",
  sdwanJitterMs: "sdwan",
  sdwanPacketLoss: "sdwan",
  sdwanRuleStatus: "sdwan",
  sdwanSelectedMember: "sdwan",
  sdwanMemberState: "sdwan",
  sdwanSlaState: "sdwan",
  ipsecThroughputBps: "systemInfo",
  ipsecStatus: "systemInfo",
  customWidgetValue: "systemInfo",
  customWidgetLevel: "systemInfo",
  customStateValue: "systemInfo",
  entityRowState: "systemInfo",
  entityRowLevel: "systemInfo",
  // Agent-run path checks — each check's own intervalSec. Without
  // these entries a `forPolls` hold would be converted at the probe cadence.
  pathLatencyMs: "pathCheck",
  pathHttpStatus: "pathCheck",
  pathOk: "pathCheck",
  pathFailurePct: "pathCheck",
  pathTlsDaysLeft: "pathCheck",
  // Traceroutes run every Nth check run, so a hold counted in polls over this
  // metric counts traceroutes; the caption still reports the check interval.
  pathHopCount: "pathCheck",
  // Firmware vs the Repository primary (business rule 87): osVersion is refreshed by
  // discovery and the system-info pass, never by the probe tick.
  firmwareVsPrimary: "systemInfo",
  // Business rule 118(b) — each reads its own stream's attempt stamp, so a hold
  // counted in polls counts that stream's attempts. Hardware sensors are
  // collected in the CPU / memory pass, on its cadence.
  telemetryFailedPolls: "cpuMemory",
  systemInfoFailedPolls: "systemInfo",
  sensorFailedPolls: "cpuMemory",
  storageFailedPolls: "storage",
};

/**
 * An integration's discovery interval in seconds — `Integration.pollInterval`
 * is hours (1–24) — or null when there is no usable value (business rule 223).
 */
export function discoveryIntervalSec(pollIntervalHours: number | null | undefined): number | null {
  return typeof pollIntervalHours === "number" && Number.isFinite(pollIntervalHours) && pollIntervalHours > 0
    ? Math.round(pollIntervalHours * 3600)
    : null;
}

export function streamForMetric(metric: string | null | undefined): CadenceStream {
  return (metric && METRIC_STREAM[metric]) || "responseTime";
}

export interface ScopeCadence {
  /** Which collector's cadence this is. */
  stream: CadenceStream;
  /** Most common interval across the matched devices — what the wizard converts at. */
  mode: number;
  min: number;
  max: number;
  /** Modal probe/collector timeout (ms) — the down-detection caption needs it. */
  timeoutMs: number;
  /** How many monitored devices the scope matched (0 = nothing to report). */
  assetCount: number;
}

/**
 * Pure: modal / min / max of a list of intervals. Ties on the mode go to the
 * SMALLER interval, matching the resolver's own tiebreak — and erring toward
 * the shorter wall-clock time for a given number of polls, i.e. toward the
 * operator being told the alert fires sooner than it might.
 */
export function summarizeIntervals(values: number[]): { mode: number; min: number; max: number } | null {
  const nums = values.filter((v) => Number.isFinite(v) && v > 0);
  if (!nums.length) return null;
  const counts = new Map<number, number>();
  for (const v of nums) counts.set(v, (counts.get(v) ?? 0) + 1);
  let mode = nums[0]!;
  let best = -1;
  for (const [v, c] of counts) {
    if (c > best || (c === best && v < mode)) { mode = v; best = c; }
  }
  return { mode, min: Math.min(...nums), max: Math.max(...nums) };
}

/** Same, for the timeout — reported as the modal value only. */
function modalOf(values: number[]): number | null {
  const s = summarizeIntervals(values);
  return s ? s.mode : null;
}

/** The Asset columns the settings resolver needs to answer for a cadence. */
const CADENCE_ASSET_SELECT = {
  id: true, assetType: true, discoveredByIntegrationId: true,
  discoveredByIntegration: { select: { type: true } },
  monitorIntervalSec: true, probeTimeoutMs: true,
  cpuMemoryIntervalSec: true, cpuMemoryTimeoutMs: true,
  temperatureIntervalSec: true, temperatureTimeoutMs: true,
  systemInfoIntervalSec: true, systemInfoTimeoutMs: true,
  storageIntervalSec: true,
  responseTimePolling: true,
} as const;

/**
 * How often ONE device takes the reading `metric` names, in seconds — or null
 * when that cannot be resolved (no such device, settings that will not
 * resolve, an SD-WAN gate the pass does not poll).
 *
 * The per-alert twin of resolveScopeCadence, asked at RUN time rather than at
 * authoring time: a grouped alert holds its first send for one polling
 * interval of the reading that opened it (business rule 75). A path-check
 * reading's interval is the CHECK's own, so `checkId` (the reading's dimension
 * key) is what decides it; the device is the agent host, or none for a check
 * Polaris runs itself.
 */
export async function resolveAssetCadenceSec(
  assetId: string | null | undefined,
  metric: string | null | undefined,
  checkId?: string | null,
): Promise<number | null> {
  const stream = streamForMetric(metric);
  if (stream === "pathCheck") {
    if (!checkId) return null;
    const check = await prisma.pathCheck.findUnique({ where: { id: checkId }, select: { intervalSec: true } });
    return check && check.intervalSec > 0 ? check.intervalSec : null;
  }
  if (!assetId) return null;
  if (stream === "discovery") {
    const d = await prisma.asset.findUnique({ where: { id: assetId }, select: { discoveredByIntegration: { select: { pollInterval: true } } } });
    return discoveryIntervalSec(d?.discoveredByIntegration?.pollInterval);
  }
  const a = await prisma.asset.findUnique({ where: { id: assetId }, select: CADENCE_ASSET_SELECT });
  if (!a) return null;
  try {
    const eff = await resolveMonitorSettings({
      ...a,
      discoveredByIntegrationType: a.discoveredByIntegration?.type ?? null,
    } as Parameters<typeof resolveMonitorSettings>[0]);
    const field = STREAM_FIELDS[stream].interval;
    const iv = field ? eff[field] : resolveSdwanIntervalSec(a);
    return typeof iv === "number" && iv > 0 ? iv : null;
  } catch {
    return null;
  }
}

/**
 * The cadence at which the devices in `scope` take the reading `metric` names.
 * Monitored-only, like every other question the builder asks about a scope
 * (business rule 37): a device nothing polls has no cadence to report, and its
 * interval would drag the range somewhere no alert can happen.
 */
export async function resolveScopeCadence(scope: RuleScope, metric: string | null | undefined): Promise<ScopeCadence> {
  const stream = streamForMetric(metric);
  const ids = await loadScopeAssetIds(scope, { monitoredOnly: true });
  if (!ids.length) {
    return { stream, mode: 0, min: 0, max: 0, timeoutMs: 0, assetCount: 0 };
  }
  if (stream === "pathCheck") {
    // One interval per (host, enabled check) pair the scope covers, so a check
    // run from 400 hosts outweighs one run from 3 — the same "modal across the
    // matched devices" the monitor streams report.
    const pairs = await prisma.pathCheckSource.findMany({
      where: { assetId: { in: ids }, check: { enabled: true } },
      select: { assetId: true, check: { select: { intervalSec: true, timeoutMs: true } } },
    });
    const s = summarizeIntervals(pairs.map((p) => p.check.intervalSec));
    return {
      stream,
      mode: s?.mode ?? 0,
      min: s?.min ?? 0,
      max: s?.max ?? 0,
      timeoutMs: modalOf(pairs.map((p) => p.check.timeoutMs)) ?? 0,
      assetCount: new Set(pairs.map((p) => p.assetId)).size,
    };
  }
  if (stream === "discovery") {
    // Business rule 223: the reading is refreshed by the integration that
    // discovered the device, every `pollInterval` hours. A device no
    // integration discovered has no such cadence and is not counted.
    const rows = await prisma.asset.findMany({
      where: { id: { in: ids } },
      select: { discoveredByIntegration: { select: { pollInterval: true } } },
    });
    const secs = rows.map((r) => discoveryIntervalSec(r.discoveredByIntegration?.pollInterval)).filter((v): v is number => v !== null);
    const s = summarizeIntervals(secs);
    return { stream, mode: s?.mode ?? 0, min: s?.min ?? 0, max: s?.max ?? 0, timeoutMs: 0, assetCount: secs.length };
  }
  const fields = STREAM_FIELDS[stream];
  const assets = await prisma.asset.findMany({
    where: { id: { in: ids } },
    select: CADENCE_ASSET_SELECT,
  });

  const intervals: number[] = [];
  let sdwanPolled = 0;
  let resolved = 0;
  const timeouts: number[] = [];
  for (const a of assets) {
    try {
      const eff = await resolveMonitorSettings({
        ...a,
        discoveredByIntegrationType: a.discoveredByIntegration?.type ?? null,
      } as Parameters<typeof resolveMonitorSettings>[0]);
      let iv: unknown;
      if (fields.interval) {
        resolved++;
        iv = eff[fields.interval];
      } else {
        // SD-WAN: the interval lives in the sidecar the resolve above warmed,
        // and a device the SD-WAN pass never polls (toggle off, not on REST)
        // has no cadence to report — the same exclusion the scheduler applies.
        const sdwanSec = resolveSdwanIntervalSec(a);
        if (!sdwanShouldQueue(a, eff, sdwanSec)) continue;
        sdwanPolled++;
        iv = sdwanSec;
      }
      const to = eff[fields.timeout];
      if (typeof iv === "number" && iv > 0) intervals.push(iv);
      if (typeof to === "number" && to > 0) timeouts.push(to);
    } catch {
      // A device whose settings won't resolve contributes nothing rather than a
      // guess — the caption says how many devices it is speaking for.
    }
  }
  const s = summarizeIntervals(intervals);
  return {
    stream,
    mode: s?.mode ?? 0,
    min: s?.min ?? 0,
    max: s?.max ?? 0,
    timeoutMs: modalOf(timeouts) ?? 0,
    // Only the devices the interval speaks for: those whose settings resolved
    // (until 2026-11-14 a resolver failure was still counted), and for SD-WAN
    // only the gates the SD-WAN pass actually polls.
    assetCount: fields.interval ? resolved : sdwanPolled,
  };
}
