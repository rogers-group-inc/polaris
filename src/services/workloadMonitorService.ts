/**
 * src/services/workloadMonitorService.ts
 *
 * The `unraid` / `truenas` polling methods: response time, CPU/memory,
 * interfaces, storage and hardware sensors for the host, its VMs and its
 * containers / Apps — all answered from ONE warm-cached snapshot per
 * integration per tick (the vCenter quickStats pattern). The asset itself is
 * never contacted, so no credential, no SNMP and no reachable guest address
 * are needed. monitoringService dispatches here before its IP guard.
 *
 * Response time is ICMP by default for any asset with an address
 * (defaultPollingForSource); this probe answers for the rest — a bridged
 * container, a VM with no published guest IP — and for an operator who picks
 * the method on purpose. It reports up/down only: its responseTimeMs is 0,
 * because the only latency it could report is the host-API round trip, which
 * says nothing about the workload and charted as a misleadingly high number.
 *
 * The reading model is vCenter's, and for vCenter's reason:
 *
 *   host / vm / container — the platform answered ABOUT this asset; its own
 *                           state decides up/down.
 *   absent      — the platform answered and this asset was not in it (deleted
 *                 at source, or the method set on an asset with no workload
 *                 source). A real finding: the probe FAILS.
 *   unreachable — Polaris could not ask (host API down, key revoked,
 *                 integration disabled). A fact about the host, not the
 *                 workload: the probe is SKIPPED, so one NAS reboot does not
 *                 declare sixty containers down. The HOST asset is the
 *                 exception — its own API being unreachable IS the finding
 *                 about it, so the host probe fails instead (and its children
 *                 are then dependency-suppressed by the placement edges).
 */

import { prisma } from "../db.js";
import { logger } from "../utils/logger.js";
import { createTtlCache } from "../utils/ttlCache.js";
import {
  ALL_WORKLOAD_SOURCE_KINDS,
  parseWorkloadSourceKind,
  workloadContainerExternalId,
  workloadContainerKey,
  workloadContainerNoun,
  workloadHostExternalId,
  workloadHostUsageKey,
  workloadPlatformLabel,
  workloadVmExternalId,
  type WorkloadPlatform,
} from "../utils/workloadSources.js";
import * as unraid from "./unraidService.js";
import * as truenas from "./truenasService.js";
import * as proxmox from "./proxmoxService.js";
import * as cohesity from "./cohesityService.js";
import * as pure from "./pureStorageService.js";
import type {
  WorkloadContainer,
  WorkloadHost,
  WorkloadHostUsage,
  WorkloadSnapshot,
  WorkloadUsage,
  WorkloadVm,
} from "./discovery/workloadSync.js";
import type {
  CollectionResult,
  HardwareSensorSample,
  InterfaceSample,
  ProbeResult,
  StorageSample,
  SystemInfoSample,
  TelemetrySample,
} from "./monitoringService.js";

/** Same TTL as the vCenter caches: every asset on one integration shares a read per tick. */
const WORKLOAD_SNAPSHOT_TTL_MS = 30_000;

interface CacheEntry {
  snap: WorkloadSnapshot;
  /** Keyed by host externalId — one entry on a single-host platform, one per node on a cluster. */
  hostsById: Map<string, WorkloadHost>;
  vmsById: Map<string, WorkloadVm>;
  containersById: Map<string, WorkloadContainer>;
}

// Promise-aware: concurrent callers share ONE in-flight fetch; a rejection is
// never cached, so the next tick retries.
const snapshotCache = createTtlCache<CacheEntry>({ ttlMs: WORKLOAD_SNAPSHOT_TTL_MS, maxEntries: 512 });

/** Drop an integration's cached snapshot — after an action, so the next probe sees the new state. */
export function invalidateWorkloadSnapshot(integrationId?: string): void {
  snapshotCache.invalidate(integrationId);
}

/** One platform's snapshot read — explicit per platform, never a fall-through to another platform's client. */
async function fetchPlatformSnapshot(platform: WorkloadPlatform, config: Record<string, unknown>): Promise<WorkloadSnapshot> {
  switch (platform) {
    case "unraid":  return unraid.fetchUnraidSnapshot(config as unknown as unraid.UnraidConfig);
    case "truenas": return truenas.fetchTrueNasSnapshot(config as unknown as truenas.TrueNasConfig);
    case "proxmox": return proxmox.fetchProxmoxSnapshot(config as unknown as proxmox.ProxmoxConfig);
    case "cohesity": return cohesity.fetchCohesitySnapshot(config as unknown as cohesity.CohesityConfig);
    case "pure": return pure.fetchPureSnapshot(config as unknown as pure.PureConfig);
  }
}

export async function fetchWorkloadSnapshotCached(integration: {
  id: string;
  type: WorkloadPlatform;
  config: Record<string, unknown>;
}): Promise<CacheEntry> {
  return snapshotCache.getOrCompute(integration.id, async () => {
    const snap = await fetchPlatformSnapshot(integration.type, integration.config);
    const hostsById = new Map<string, WorkloadHost>();
    for (const h of snap.inventory.hosts) hostsById.set(workloadHostExternalId(integration.id, h.key), h);
    const vmsById = new Map<string, WorkloadVm>();
    for (const vm of snap.inventory.vms) vmsById.set(workloadVmExternalId(integration.id, vm), vm);
    const containersById = new Map<string, WorkloadContainer>();
    for (const c of snap.inventory.containers) containersById.set(workloadContainerExternalId(integration.id, workloadContainerKey(c)), c);
    return { snap, hostsById, vmsById, containersById };
  });
}

type WorkloadReading =
  | { kind: "host"; platform: WorkloadPlatform; host: WorkloadHost; usage: WorkloadHostUsage | null; snap: WorkloadSnapshot }
  | { kind: "vm"; platform: WorkloadPlatform; vm: WorkloadVm; usage: WorkloadUsage | null; snap: WorkloadSnapshot }
  | { kind: "container"; platform: WorkloadPlatform; container: WorkloadContainer; usage: WorkloadUsage | null; snap: WorkloadSnapshot }
  | { kind: "absent"; error: string }
  | { kind: "unreachable"; error: string; role: "host" | "vm" | "container" | null };

/**
 * One asset's current reading, resolved through its workload AssetSource row —
 * NOT discoveredByIntegration, which keeps pointing at a directory integration
 * when an AD-found VM was later merged by an Unraid / TrueNAS sync.
 */
async function readWorkloadAsset(assetId: string): Promise<WorkloadReading> {
  const source = await prisma.assetSource.findFirst({
    where: { assetId, sourceKind: { in: [...ALL_WORKLOAD_SOURCE_KINDS] } },
    select: {
      externalId: true,
      sourceKind: true,
      integration: { select: { id: true, type: true, config: true, enabled: true } },
    },
  });
  const parsed = parseWorkloadSourceKind(source?.sourceKind);
  if (!source || !parsed) {
    return { kind: "absent", error: "This polling method requires an asset discovered by its integration (Unraid, TrueNAS SCALE, Proxmox VE, Cohesity or Pure Storage) — no such source on file" };
  }
  const label = workloadPlatformLabel(parsed.platform);
  if (!source.integration || source.integration.type !== parsed.platform) {
    return { kind: "absent", error: `The asset's ${label} source is not linked to a ${label} integration` };
  }
  if (source.integration.enabled === false) {
    return { kind: "unreachable", error: `The linked ${label} integration is disabled`, role: parsed.role };
  }
  let entry: CacheEntry;
  try {
    entry = await fetchWorkloadSnapshotCached({
      id: source.integration.id,
      type: parsed.platform,
      config: (source.integration.config ?? {}) as Record<string, unknown>,
    });
  } catch (err: any) {
    // An intermediary that could not be read (Pure1) says nothing about the
    // host it reports on: skip the host's probe too (role null) instead of
    // calling every array down while the cloud API is out.
    const role = err?.intermediary === true ? null : parsed.role;
    return { kind: "unreachable", error: err?.message || `${label} API read failed`, role };
  }
  const { snap } = entry;
  if (parsed.role === "host") {
    const host = entry.hostsById.get(source.externalId);
    if (!host) {
      return { kind: "absent", error: `This host is not one the ${label} integration reads (removed from the cluster?)` };
    }
    return { kind: "host", platform: parsed.platform, host, usage: snap.hosts.get(workloadHostUsageKey(host.key)) ?? null, snap };
  }
  if (parsed.role === "vm") {
    const vm = entry.vmsById.get(source.externalId);
    if (!vm) {
      // A VM list that failed to read this tick is not evidence of absence.
      if (!snap.inventory.inventoryComplete && snap.inventory.vms.length === 0) {
        return { kind: "unreachable", error: `${label} returned no VM list this tick`, role: "vm" };
      }
      return { kind: "absent", error: `VM not present on the ${label} host (removed or renamed?)` };
    }
    return { kind: "vm", platform: parsed.platform, vm, usage: snap.vmUsage.get(vm.platformId) ?? null, snap };
  }
  const container = entry.containersById.get(source.externalId);
  if (!container) {
    if (!snap.inventory.inventoryComplete && snap.inventory.containers.length === 0) {
      return { kind: "unreachable", error: `${label} returned no container list this tick (Docker / Apps service stopped?)`, role: "container" };
    }
    return { kind: "absent", error: `${workloadContainerNoun(parsed.platform)} not present on the ${label} host (removed or renamed?)` };
  }
  return { kind: "container", platform: parsed.platform, container, usage: snap.containerUsage.get(container.platformId) ?? null, snap };
}

// ─── Probe ────────────────────────────────────────────────────────────────────

/**
 * Up/down = the platform's own state. Response time is always 0 ms: a state
 * read carries no latency of the workload (operator decision 2026-10-07 —
 * the API round trip used to be charted here and read as a slow device).
 */
export async function probeWorkload(assetId: string, _start: number): Promise<ProbeResult> {
  const reading = await readWorkloadAsset(assetId);
  if (reading.kind === "unreachable") {
    if (reading.role === "host") {
      // The host's own API not answering is the finding about the host.
      return { success: false, responseTimeMs: 0, error: reading.error };
    }
    logger.debug({ assetId, reason: reading.error }, "workload probe skipped — could not read the host");
    return { success: false, responseTimeMs: 0, skipped: true, error: reading.error };
  }
  if (reading.kind === "absent") return { success: false, responseTimeMs: 0, error: reading.error };
  const rtt = 0;
  if (reading.kind === "host") {
    // A cluster node its peers report offline: the API answered (through a
    // peer), and what it said about this host is "down".
    if (reading.host.online === false) {
      return { success: false, responseTimeMs: 0, error: reading.host.offlineReason ?? `${workloadPlatformLabel(reading.platform)} reports this node offline` };
    }
    const ok: ProbeResult = { success: true, responseTimeMs: rtt };
    if (reading.host.uptimeSeconds !== null) ok.uptimeSec = reading.host.uptimeSeconds;
    return ok;
  }
  const state = reading.kind === "vm" ? reading.vm.state : reading.container.state;
  const raw = reading.kind === "vm" ? reading.vm.rawState : reading.container.rawState;
  if (state === "running") return { success: true, responseTimeMs: rtt };
  // "other" is a transition (DEPLOYING, STOPPING, NOSTATE): no verdict either way.
  if (state === "other") {
    return { success: false, responseTimeMs: 0, skipped: true, error: `In transition (${raw ?? "unknown state"})` };
  }
  const what = reading.kind === "vm" ? "VM" : workloadContainerNoun(reading.platform);
  return { success: false, responseTimeMs: rtt, error: `${what} is ${raw ?? state}` };
}

// ─── CPU / memory ─────────────────────────────────────────────────────────────

export async function collectTelemetryWorkload(assetId: string): Promise<CollectionResult<TelemetrySample>> {
  const reading = await readWorkloadAsset(assetId);
  if (reading.kind === "absent" || reading.kind === "unreachable") return { supported: true, error: reading.error };
  if (reading.kind === "host") {
    const h = reading.usage;
    if (!h || (h.cpuPct === null && h.memUsedBytes === null)) return { supported: true, error: "The host reported no CPU / memory usage this tick" };
    return {
      supported: true,
      data: {
        cpuPct: clampPct(h.cpuPct),
        memUsedBytes: h.memUsedBytes,
        memTotalBytes: h.memTotalBytes ?? reading.host.memTotalBytes,
        cpuCorePcts: h.perCorePct && h.perCorePct.length > 0 ? h.perCorePct.map((p) => clampPct(p) ?? 0) : null,
        // The agent's band set, when the platform splits memory (TrueNAS:
        // ARC as cached). Buffers are not reported, so that band stays null.
        ...(h.memCachedBytes != null ? { memCachedBytes: h.memCachedBytes, memFreeBytes: h.memFreeBytes ?? null } : {}),
      },
    };
  }
  const state = reading.kind === "vm" ? reading.vm.state : reading.container.state;
  if (state !== "running") return { supported: true, error: `Not running (${state})` };
  const usage = reading.usage;
  if (!usage) {
    // Unraid publishes no VM usage at all; a container that has not reported
    // inside the stats window this tick just carries no reading.
    return reading.kind === "vm" && reading.platform === "unraid"
      ? { supported: false }
      : { supported: true, error: "No usage reported for this workload this tick" };
  }
  const total = usage.memTotalBytes ?? (reading.kind === "vm" ? reading.vm.memoryBytes : null);
  return {
    supported: true,
    data: { cpuPct: clampPct(usage.cpuPct), memUsedBytes: usage.memUsedBytes, memTotalBytes: total },
  };
}

function clampPct(v: number | null | undefined): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  // A guard, not the normalization: each platform already reports a share of
  // the host (unraidService divides docker's per-core figure by the thread
  // count). Only a reading taken mid-update, or a host that did not report
  // its thread count, can land outside 0-100.
  return Math.min(100, Math.max(0, v));
}

// ─── Interfaces + storage ─────────────────────────────────────────────────────

function buildWorkloadSystemInfo(reading: WorkloadReading): SystemInfoSample {
  const interfaces: InterfaceSample[] = [];
  const storage: StorageSample[] = [];
  // A container / App: its own network's traffic, when it has a network of its
  // own. No storage — a container's disk is its host's pools.
  // A VM: its traffic where the platform reports it (Proxmox), else none.
  const rows = reading.kind === "host" || reading.kind === "container" || reading.kind === "vm"
    ? reading.usage?.interfaces ?? []
    : [];
  for (const i of rows) {
    interfaces.push({
      ifName: i.name,
      operStatus: i.operUp === null ? null : i.operUp ? "up" : "down",
      speedBps: i.speedMbps !== null ? i.speedMbps * 1_000_000 : null,
      ...(i.ipAddress != null ? { ipAddress: i.ipAddress } : {}),
      ...(i.ipv6Address != null ? { ipv6Address: i.ipv6Address } : {}),
      ...(i.macAddress != null ? { macAddress: i.macAddress } : {}),
      ...(i.vlanId != null ? { vlanId: i.vlanId } : {}),
      inOctets: i.rxBytes,
      outOctets: i.txBytes,
      inErrors: i.rxErrors,
      outErrors: i.txErrors,
    });
  }
  if (reading.kind !== "host") return { interfaces, storage };
  // A host's storage is its pools: the Unraid array + cache pools, the TrueNAS
  // ZFS pools. One row per pool, keyed by pool name.
  for (const p of reading.host.pools) {
    storage.push({ mountPath: p.name, totalBytes: p.totalBytes, usedBytes: p.usedBytes });
  }
  return { interfaces, storage };
}

export async function collectSystemInfoWorkload(
  assetId: string,
  effective: { interfacesPolling: string | null; storagePolling: string | null },
  pinned?: { interfaces: string[]; storage: string[] },
): Promise<CollectionResult<SystemInfoSample>> {
  const reading = await readWorkloadAsset(assetId);
  if (reading.kind === "absent" || reading.kind === "unreachable") return { supported: true, error: reading.error };
  // A VM publishes its network traffic only where the platform reports it
  // (Proxmox: `netin` / `netout`); Unraid and TrueNAS report none. A container
  // publishes its network traffic (no storage); one stopped, or on its host's
  // network stack, simply has no rows.
  if (reading.kind === "vm" && !reading.usage?.interfaces) return { supported: false };
  // Running but missing from this tick's stats window: no answer, rather than
  // an empty one that would read as "it has no interfaces".
  if (reading.kind === "container" && reading.container.state === "running" && !reading.usage) {
    return { supported: true, error: "No usage reported for this workload this tick" };
  }
  const data = buildWorkloadSystemInfo(reading);
  const method = reading.platform;
  if (effective.interfacesPolling !== method) data.interfaces = [];
  if (effective.storagePolling !== method) data.storage = [];
  if (pinned) {
    const wantIf = new Set(pinned.interfaces);
    const wantSt = new Set(pinned.storage);
    data.interfaces = data.interfaces.filter((i) => wantIf.has(i.ifName));
    data.storage = data.storage.filter((s) => wantSt.has(s.mountPath));
  }
  return { supported: true, data };
}

// ─── Hardware sensors (disk temperatures) ─────────────────────────────────────

export async function collectHardwareSensorsWorkload(assetId: string): Promise<CollectionResult<HardwareSensorSample[]>> {
  const reading = await readWorkloadAsset(assetId);
  if (reading.kind === "absent" || reading.kind === "unreachable") return { supported: true, error: reading.error };
  if (reading.kind !== "host") return { supported: false };
  // Platform readings first (a storage system's component health, performance
  // and open-alert counts), then each disk's temperature.
  const platformRows: HardwareSensorSample[] = (reading.host.sensors ?? []).map((s) => ({
    sensorName: s.name,
    sensorClass: s.sensorClass,
    value: s.value,
    unit: s.unit,
    alarmStatus: s.alarmStatus,
  }));
  const diskRows: HardwareSensorSample[] = reading.host.disks
    .filter((d) => d.temperatureC !== null)
    .map((d) => ({
      sensorName: d.pool ? `${d.name} (${d.pool})` : d.name,
      sensorClass: "disk",
      value: d.temperatureC,
      unit: "°C",
      alarmStatus: null,
    }));
  return { supported: true, data: [...platformRows, ...diskRows] };
}
