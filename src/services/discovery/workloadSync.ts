/**
 * src/services/discovery/workloadSync.ts
 *
 * The asset sync shared by the two workload integrations — Unraid and
 * TrueNAS SCALE. Each integration's service reads its own API (Unraid GraphQL,
 * TrueNAS JSON-RPC) and normalizes it to one `WorkloadDiscoveryResult`; this
 * file turns that into assets, exactly once, so identity, placement, the
 * disappearance sweep and their guards cannot drift between the two.
 *
 * It is `syncVcenterDevices` with three classes instead of two:
 *
 *   role       asset type    layer  identity (AssetSource.externalId)
 *   host       hypervisor    1      `${integrationId}:host`   (one host per integration)
 *   vm         server        2      the VM's UUID when the platform reports one,
 *                                   else `${integrationId}:vm:${name}`
 *   container  container     2      `${integrationId}:ctr:${name}` — never the
 *                                   container ID, which changes on every
 *                                   recreate / image update
 *
 * Passes: A host → B VMs → C containers → D placement edges → E stale sweep.
 * Storage pools are not a pass of their own: a pool belongs to exactly one
 * host (unlike a vCenter datastore, shared across a cluster), so the current
 * pool list rides the host's `Asset.virtualization` blob and its history is
 * the storage stream (`AssetStorageSample`, `mountPath = pool name`).
 *
 * Matching (rule 91 — a hostname is not an identity): source row by
 * externalId → (VMs only) vNIC MAC → hostname collision → pending Conflict →
 * create. Containers are NEVER MAC-matched: Docker's generated `02:42:…`
 * bridge MACs repeat across hosts and across recreates.
 *
 * A container's LAN-attached (macvlan) MAC is still RECORDED on its asset,
 * re-read every sync because Docker randomizes it on each recreate. After the
 * asset is matched, a FortiGate endpoint placeholder already holding one of
 * the workload's current MACs is absorbed into it (`absorbMacGhosts`) — the
 * gate saw the new MAC before this sync recorded it.
 */

import { appendMissingTags } from "../../utils/tagNormalize.js";
import type { HardwareSensorClass } from "../../utils/hardwareSensors.js";
import { lookup as systemLookup } from "node:dns/promises";
import { prisma } from "../../db.js";
import { isValidIpAddress } from "../../utils/cidr.js";
import { getConfiguredResolver } from "../dnsService.js";
import { logEvent, logDiscoveryAssetCreated, logDiscoveryAssetUpdated, snapshotMaterialAssetFields } from "../eventLogService.js";
import { projectAssetFromSources, copyProjectedFields } from "../../utils/assetProjection.js";
import { bumpLastSeen, clampAcquiredToLastSeen } from "../../utils/assetInvariants.js";
import { buildMonitoredSweep, getAddAsMonitoredFromConfig } from "../monitorOverrideService.js";
import { reconcileMacAddresses } from "../macAddressService.js";
import { isMergeableEndpointGhost, mergeEndpointGhostIntoAsset } from "../assetGhostMergeService.js";
import {
  MAC_ROW_SELECT,
  buildMacRowsForCreate,
  shapeMacRows,
  type MacJsonEntry,
  mergeObservedMacs,
} from "../../utils/macAddresses.js";
import { matchesWildcard } from "../../utils/integrationFilter.js";
import { absenceExceedsGuard } from "../../utils/directoryAbsence.js";
import {
  assetTypeForWorkloadRole,
  workloadPlatformHasRole,
  workloadContainerExternalId,
  workloadContainerKey,
  workloadContainerNoun,
  workloadHostExternalId,
  workloadHostUsageKey,
  workloadPlatformLabel,
  workloadSourceKind,
  workloadSourceKindsFor,
  workloadVmExternalId,
  type WorkloadPlatform,
  type WorkloadRole,
  type WorkloadState,
} from "../../utils/workloadSources.js";
import { indexHostname, lookupHostname, normalizeMacKey, upsertAssetConflict } from "./discoveryEngine.js";
import { makeSyncLog } from "./syncLog.js";
import { loadAssetsForSync, decommissionUnclaimedAssets, observedUnchanged, bumpSourcesSeen } from "./syncSteps.js";
import { retireSourceRows } from "../assetSourceAbsenceService.js";
import { pruneUnchangedAssetFields } from "../../utils/assetWritePrune.js";
import { refreshIpHistoryLastSeen } from "../assetIpHistoryService.js";

// ─── The normalized shape both services return ────────────────────────────────

export interface WorkloadPool {
  name: string;
  /** "array" / "cache" / "pool" (Unraid) or "zfs" (TrueNAS). */
  kind: string;
  totalBytes: number | null;
  usedBytes: number | null;
  /** The platform's own word ("ONLINE", "DEGRADED", "STARTED", …), or null. */
  health: string | null;
  /**
   * The rest is the pool's LAYOUT, in a vocabulary no one filesystem owns, so
   * a ZFS vdev tree, Unraid's parity array (XFS / btrfs / ZFS data disks
   * behind dedicated parity) and a btrfs pool all fit it. Absent when the
   * platform did not publish it — never an empty list standing in for "no
   * disks".
   */
  /** "zfs" / "btrfs" / "xfs" / "unraid-array" …, when known. */
  filesystem?: string | null;
  /** The platform's longer explanation of a non-healthy state. */
  healthDetail?: string | null;
  /** The last (or running) integrity pass — a ZFS scrub / resilver, an Unraid parity check. */
  scan?: WorkloadPoolScan | null;
  /** Device groups: ZFS vdevs by role, Unraid's parity + data sets, a btrfs pool's members. */
  groups?: WorkloadPoolGroup[];
}

export interface WorkloadPoolScan {
  /** "scrub" / "resilver" / "parity-check". */
  kind: string | null;
  /** "finished" / "running" / "canceled" / "paused" / the platform's word. */
  state: string | null;
  /** ISO time it finished (or started, while running). */
  at: string | null;
  /** 0-100 while running. */
  percent: number | null;
  /** Errors the pass found (ZFS: repaired / unrecoverable; Unraid: sync errors). */
  errors: number | null;
}

export interface WorkloadPoolGroup {
  /** What the group does: data / parity / log / cache / spare / special / dedup. */
  role: string;
  /** Its redundancy: "mirror" / "raidz1" / "raidz2" / "raidz3" / "draid…" / "stripe", or null (Unraid's array). */
  layout: string | null;
  /** The platform's name for the group (a ZFS vdev's "raidz1-0"), when it has one. */
  name: string | null;
  health: string | null;
  members: WorkloadPoolMember[];
}

export interface WorkloadPoolMember {
  /** The slot / device name an operator recognizes ("disk3", "sda"). */
  name: string;
  /** The block device ("sdc", "nvme0n1"), when distinct from the name. */
  device: string | null;
  serial: string | null;
  model: string | null;
  /** The platform's word: ZFS ONLINE / DEGRADED / FAULTED…, Unraid DISK_OK / DISK_DSBL…. */
  health: string | null;
  sizeBytes: number | null;
  /** ZFS's three counters; null where the platform keeps one total instead. */
  readErrors: number | null;
  writeErrors: number | null;
  checksumErrors: number | null;
  /** A single error total (Unraid), when the platform does not split them. */
  errors: number | null;
  temperatureC: number | null;
  /** The member's own filesystem when it has one (an Unraid array disk: xfs / btrfs / zfs). */
  filesystem: string | null;
  /** "HDD" / "SSD" / "NVMe", when known. */
  mediaType: string | null;
  /** SMART overall verdict as the platform reports it ("OK" / "UNKNOWN" / "FAILED"), when it does. */
  smart: string | null;
}

export interface WorkloadDisk {
  name: string;
  /** Serial / identifier, for the Hardware Sensors label. */
  serial: string | null;
  temperatureC: number | null;
  /** The pool it belongs to, when known. */
  pool: string | null;
}

export interface WorkloadHost {
  /**
   * Which host this is, on a platform with more than one per integration (a
   * Proxmox cluster node's name). Absent / null on a single-host platform —
   * the host keeps the `${integrationId}:host` identity it always had.
   */
  key?: string | null;
  /**
   * false when the platform reports the host down while still answering for
   * it (a cluster node a peer says is offline). Absent / null = the host
   * answered its own API, which IS presence.
   */
  online?: boolean | null;
  /**
   * Why the host reads offline, when the platform says more than "a peer
   * reports it down" (a Pure1 array that has stopped phoning home). Becomes
   * the failed probe's reason.
   */
  offlineReason?: string | null;
  /** The host's configured hostname. */
  hostname: string | null;
  /** "Unraid" / "TrueNAS SCALE". */
  os: string;
  osVersion: string | null;
  /** The host's management address — normally the integration's own `host`. */
  ip: string | null;
  serial: string | null;
  manufacturer: string | null;
  model: string | null;
  cpuCount: number | null;
  memTotalBytes: number | null;
  uptimeSeconds: number | null;
  pools: WorkloadPool[];
  disks: WorkloadDisk[];
  /**
   * Readings beyond disk temperatures, for the hardware-sensor stream: a
   * storage system's component health (a controller, a power supply, an
   * offline-disk count), its performance (IOPS, latency, throughput) and its
   * open-alert counts. Absent on the compute platforms.
   */
  sensors?: WorkloadSensor[];
  /**
   * A storage system's summary (product, capacity, data reduction, controllers,
   * open alerts), kept on the asset's virtualization blob under `storage` for
   * the asset panel. Absent on the compute platforms.
   */
  detail?: Record<string, unknown> | null;
}

/** One hardware-sensor row a platform reports about a host (HardwareSensorSample's shape). */
export interface WorkloadSensor {
  name: string;
  /**
   * A HardwareSensorClass (closed: automations filter on it). Storage
   * performance, health and alert-count rows are "other", told apart by name.
   */
  sensorClass: HardwareSensorClass;
  value: number | null;
  unit: string | null;
  /** "ok" / "alarm", or null when the platform states no health for it. */
  alarmStatus: "ok" | "alarm" | null;
}

export interface WorkloadVm {
  /** The platform's handle for actions (Unraid libvirt id / domain name; TrueNAS numeric id). */
  platformId: string;
  name: string;
  /** SMBIOS / libvirt UUID when the platform reports one. */
  uuid: string | null;
  state: WorkloadState;
  /** The platform's raw state word, kept for the Sources tab. */
  rawState: string | null;
  cpuCount: number | null;
  memoryBytes: number | null;
  ip: string | null;
  macs: string[];
  autostart: boolean | null;
  /** The WorkloadHost.key it runs on now; absent / null = the integration's single host. */
  hostKey?: string | null;
}

export interface WorkloadContainer {
  /** The platform's handle for actions (Unraid container id; TrueNAS app name). */
  platformId: string;
  name: string;
  image: string | null;
  state: WorkloadState;
  rawState: string | null;
  /** Its own address (macvlan / ipvlan / br0) — null when it shares the host's. */
  ip: string | null;
  /**
   * The MAC on that same LAN-attached network, when the platform reports it
   * (Unraid). Absent / empty for a container on the host's or a NATed stack.
   */
  macs?: string[];
  /**
   * The network it is attached to, as the platform names it: Unraid's Docker
   * network mode (`host`, `bridge`, `br0`, a user network, `container:<x>`);
   * a TrueNAS App's Docker network names, comma-joined. Null when unreported.
   */
  networkMode: string | null;
  /** true / false when the platform answered, null when it could not say. */
  updateAvailable: boolean | null;
  /** App / image version and the one an update would bring (TrueNAS). */
  version: string | null;
  latestVersion: string | null;
  /** Containers in a TrueNAS App (1 on Unraid). */
  memberCount: number | null;
  ports: string[];
  autostart: boolean | null;
  /** The WorkloadHost.key it runs on now; absent / null = the integration's single host. */
  hostKey?: string | null;
  /** What its identity is built from when the name is not unique (see workloadContainerKey). */
  identityKey?: string | null;
}

export interface WorkloadDiscoveryResult {
  platform: WorkloadPlatform;
  /** One entry on a single-host platform; every cluster node (online or not) otherwise. */
  hosts: WorkloadHost[];
  vms: WorkloadVm[];
  containers: WorkloadContainer[];
  /**
   * False when any part of the read failed (the VM list, the container list):
   * the disappearance sweep refuses to read a partial answer as deletions.
   */
  inventoryComplete: boolean;
  /** Pre-filter names — a VM / container dropped by a name filter still exists. */
  presentVmNames: string[];
  presentContainerNames: string[];
  /**
   * Pre-filter host keys, for a platform that filters its hosts by name (a
   * Pure1 organization's arrays): a host dropped by the filter still exists,
   * so the sweep keeps its identity. Absent = hosts are never filtered.
   */
  presentHostKeys?: string[];
}

/** Live usage for one workload (or the host), as one monitor tick reads it. */
export interface WorkloadUsage {
  /**
   * 0-100 of the capacity the workload can actually use — never docker's
   * per-core figure (where 100 % is one core): each platform normalizes before
   * it lands here. For an unconfined Docker container / App (Unraid, TrueNAS)
   * that capacity is the WHOLE host; for a guest with its own vCPU allotment
   * (a Proxmox VM or LXC) it is that allotment — the figure the guest itself
   * would report. A host's is its own threads.
   */
  cpuPct: number | null;
  /** Per-core load, host only. */
  perCorePct?: number[] | null;
  memUsedBytes: number | null;
  memTotalBytes: number | null;
  /**
   * A host's reclaimable cache (TrueNAS: the ZFS ARC) and its free memory,
   * when the platform splits them out; used + cached + free = total. Absent
   * = memUsedBytes is the only figure.
   */
  memCachedBytes?: number | null;
  memFreeBytes?: number | null;
  /**
   * A container's / App's network traffic as CUMULATIVE byte counters, one row
   * per network. Absent for a workload that shares the host's network stack
   * (its traffic is the host's, and docker reports zero for it).
   */
  interfaces?: WorkloadInterfaceReading[];
}

export type WorkloadHostUsage = WorkloadUsage & { interfaces: WorkloadInterfaceReading[] };

export interface WorkloadInterfaceReading {
  name: string;
  operUp: boolean | null;
  rxBytes: number | null;
  txBytes: number | null;
  rxErrors: number | null;
  txErrors: number | null;
  rxDrops: number | null;
  txDrops: number | null;
  speedMbps: number | null;
  /** First IPv4, bare (no prefix) — the shape every other collector writes. */
  ipAddress?: string | null;
  /** First reportable IPv6, bare (business rule 126). */
  ipv6Address?: string | null;
  /** Upper-case, colon-separated. */
  macAddress?: string | null;
  vlanId?: number | null;
}

/**
 * Everything one monitor tick needs about one integration, from ONE read of
 * the host's API: the inventory (states, pools, disk temperatures) plus live
 * usage. Warm-cached per integration in monitoringService, the vCenter
 * quickStats pattern — never fetched per asset.
 */
export interface WorkloadSnapshot {
  fetchedAt: number;
  /** The round trip, reported as the response time of every asset it answers. */
  durationMs: number;
  inventory: WorkloadDiscoveryResult;
  /** Keyed by workloadHostUsageKey(host.key) — "" for a single-host platform. A host with no entry reported no usage. */
  hosts: Map<string, WorkloadHostUsage>;
  /** Keyed by WorkloadVm.platformId. Absent = the platform reports no VM usage. */
  vmUsage: Map<string, WorkloadUsage>;
  /** Keyed by WorkloadContainer.platformId. */
  containerUsage: Map<string, WorkloadUsage>;
}

// ─── Filters (the post-hoc twin is utils/integrationFilter.ts) ───────────────

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
}

/** Include wins over exclude; empty lists keep everything. */
export function passesNameFilter(name: string, include: string[], exclude: string[]): boolean {
  if (include.length > 0) return include.some((p) => matchesWildcard(p, name));
  if (exclude.length > 0) return !exclude.some((p) => matchesWildcard(p, name));
  return true;
}

/**
 * Apply the integration's name filters. Returns a copy; the `present*Names`
 * lists stay the raw pre-filter inventory, which is what lets the sweep keep a
 * filtered-out workload's identity instead of reading it as deleted.
 */
export function applyWorkloadFilters(
  result: WorkloadDiscoveryResult,
  config: Record<string, unknown> | null,
): WorkloadDiscoveryResult {
  const cfg = config ?? {};
  const vmInc = asStringArray(cfg.vmInclude);
  const vmExc = asStringArray(cfg.vmExclude);
  const ctrInc = asStringArray(cfg.containerInclude);
  const ctrExc = asStringArray(cfg.containerExclude);
  return {
    ...result,
    vms: result.vms.filter((v) => passesNameFilter(v.name, vmInc, vmExc)),
    containers: result.containers.filter((c) => passesNameFilter(c.name, ctrInc, ctrExc)),
  };
}

/**
 * Why the disappearance sweep must not run on this result, or null when it may.
 * Scoped runs, incomplete reads and an empty read (zero VMs AND zero containers
 * against a fleet that had some — a permissions answer far more often than an
 * emptied host; rule 35(c)) all refuse.
 */
export function workloadSweepBlockedReason(
  result: WorkloadDiscoveryResult,
  mode: WorkloadSyncMode,
  priorWorkloadCount: number,
): string | null {
  if (mode === "scoped") return "the run was scoped to a single device";
  if (!result.inventoryComplete) return "part of the inventory could not be read this run";
  if (result.presentVmNames.length === 0 && result.presentContainerNames.length === 0 && priorWorkloadCount > 0) {
    return "the host reported no VMs and no containers at all";
  }
  return null;
}

/** Placement edges: every VM and container → its host. */
export function buildWorkloadDependencyEdges(
  childAssetIds: readonly string[],
  hostAssetId: string | null,
): Array<{ assetId: string; parentAssetId: string }> {
  if (!hostAssetId) return [];
  return [...new Set(childAssetIds)]
    .filter((id) => id !== hostAssetId)
    .map((assetId) => ({ assetId, parentAssetId: hostAssetId }));
}

/**
 * The addresses a container that now reports NONE of its own (host / bridge
 * networking) must not keep: its host's address, and the address this
 * platform last reported for it (it moved off br0 / macvlan). Anything else —
 * an address an operator typed — is theirs, and stays.
 */
export function staleContainerIps(
  hostIp: string | null,
  priorSources: ReadonlyArray<{ sourceKind: string; observed: Record<string, unknown> | null }> | undefined,
  containerKind: string,
): string[] {
  const out = new Set<string>();
  if (hostIp) out.add(hostIp);
  const prior = priorSources?.find((s) => s.sourceKind === containerKind)?.observed?.ip;
  if (typeof prior === "string" && prior.trim() !== "") out.add(prior.trim());
  return [...out];
}

// ─── Host address ─────────────────────────────────────────────────────────────

export interface WorkloadHostAddress {
  ip: string | null;
  dnsName: string | null;
}

/**
 * The host's `ip` is the integration's configured host, which an operator may
 * have entered as a name (`tower.lan`) rather than an address. A name is never
 * written to Asset.ipAddress: it is resolved — the configured resolver first,
 * then the system resolver (getaddrinfo: /etc/hosts and the container's DNS,
 * which is what the integration's own connection used) — and kept as dnsName.
 * An unresolvable name yields ip null, so the asset keeps whatever it had.
 */
export async function resolveWorkloadHostAddress(
  host: string | null,
  deps: {
    configured?: () => Promise<{ lookup(hostname: string): Promise<Array<{ address: string }>> }>;
    system?: (hostname: string) => Promise<{ address: string }>;
  } = {},
): Promise<WorkloadHostAddress> {
  const value = (host ?? "").trim().replace(/^\[(.*)\]$/, "$1");
  if (!value) return { ip: null, dnsName: null };
  if (isValidIpAddress(value)) return { ip: value, dnsName: null };
  const dnsName = value.toLowerCase().replace(/\.$/, "");
  try {
    const resolver = await (deps.configured ?? getConfiguredResolver)();
    const hit = (await resolver.lookup(dnsName)).find((r) => isValidIpAddress(r.address));
    if (hit) return { ip: hit.address, dnsName };
  } catch { /* fall through to the system resolver */ }
  try {
    const { address } = await (deps.system ?? ((n: string) => systemLookup(n)))(dnsName);
    if (isValidIpAddress(address)) return { ip: address, dnsName };
  } catch { /* unresolvable */ }
  return { ip: null, dnsName };
}

// ─── Observed blobs (one shape, read by assetProjection's workloadRule) ───────

function hostObserved(platform: WorkloadPlatform, h: WorkloadHost, syncedAt: Date): Record<string, unknown> {
  return {
    kind: workloadSourceKind(platform, "host"),
    role: "host",
    syncedAt: syncedAt.toISOString(),
    name: h.hostname,
    hostname: h.hostname,
    os: h.os,
    osVersion: h.osVersion,
    ip: h.ip,
    serial: h.serial,
    manufacturer: h.manufacturer,
    model: h.model,
    cpuCount: h.cpuCount,
    memTotalBytes: h.memTotalBytes,
    ...(h.key ? { hostKey: h.key, online: h.online !== false } : {}),
  };
}

function vmObserved(platform: WorkloadPlatform, vm: WorkloadVm, hostName: string | null, syncedAt: Date): Record<string, unknown> {
  return {
    kind: workloadSourceKind(platform, "vm"),
    role: "vm",
    syncedAt: syncedAt.toISOString(),
    platformId: vm.platformId,
    name: vm.name,
    uuid: vm.uuid,
    state: vm.state,
    rawState: vm.rawState,
    ip: vm.ip,
    cpuCount: vm.cpuCount,
    memoryBytes: vm.memoryBytes,
    autostart: vm.autostart,
    hostName,
  };
}

function containerObserved(
  platform: WorkloadPlatform,
  c: WorkloadContainer,
  hostName: string | null,
  syncedAt: Date,
): Record<string, unknown> {
  return {
    kind: workloadSourceKind(platform, "container"),
    role: "container",
    syncedAt: syncedAt.toISOString(),
    platformId: c.platformId,
    name: c.name,
    image: c.image,
    state: c.state,
    rawState: c.rawState,
    ip: c.ip,
    networkMode: c.networkMode,
    updateAvailable: c.updateAvailable,
    version: c.version,
    latestVersion: c.latestVersion,
    memberCount: c.memberCount,
    ports: c.ports,
    autostart: c.autostart,
    hostName,
    ...(c.identityKey ? { identityKey: c.identityKey } : {}),
  };
}

// ─── The sync ─────────────────────────────────────────────────────────────────

export type WorkloadSyncMode = "full" | "scoped";

interface SourceEntry {
  sourceKind: string;
  externalId: string;
  inferred: boolean;
  observed: Record<string, unknown> | null;
  lastSeen: Date | null;
  integrationId?: string | null;
}

export interface WorkloadSyncSummary {
  created: string[];
  updated: string[];
  skipped: string[];
  decommissioned: string[];
}

/** Tags this sync owns on an asset (stripped and re-added each run). */
function isWorkloadManagedTag(platform: WorkloadPlatform, t: string): boolean {
  return t === platform || t === "auto-discovered";
}

export async function syncWorkloadDevices(
  integrationId: string,
  integrationName: string,
  integrationConfig: Record<string, unknown> | null,
  rawResult: WorkloadDiscoveryResult,
  actor?: string,
  mode: WorkloadSyncMode = "full",
): Promise<WorkloadSyncSummary> {
  const platform = rawResult.platform;
  const label = workloadPlatformLabel(platform);
  const syncLog = makeSyncLog(integrationId, integrationName, actor);
  const result = applyWorkloadFilters(rawResult, integrationConfig);
  const created: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];
  const now = new Date();

  // A storage platform has hosts only: its vm / container kinds are never
  // asked for (its result carries no VMs or containers), so they read "".
  const kinds = {
    host: workloadSourceKind(platform, "host"),
    vm: workloadPlatformHasRole(platform, "vm") ? workloadSourceKind(platform, "vm") : "",
    container: workloadPlatformHasRole(platform, "container") ? workloadSourceKind(platform, "container") : "",
  } as const;
  const addAs: Record<WorkloadRole, boolean | null> = {
    host: getAddAsMonitoredFromConfig(platform, integrationConfig, assetTypeForWorkloadRole("host", platform)),
    vm: getAddAsMonitoredFromConfig(platform, integrationConfig, "server"),
    container: getAddAsMonitoredFromConfig(platform, integrationConfig, "container"),
  };

  // Preload — tight selects, once (2000-asset scale: no per-device reads).
  const { allAssets, assetById } = await loadAssetsForSync({
    learnedAddress: true, dependencyLayer: true, virtualization: true,
    // The pin columns, so an unchanged IP can be left out of the write
    // (utils/assetWritePrune.ts treats a row without them as pinned).
    ipOverride: true, ipBlankPinned: true, primaryAddressIp: true, ipSource: true,
  });

  const allSources = await prisma.assetSource.findMany({
    select: { assetId: true, sourceKind: true, externalId: true, integrationId: true, inferred: true, observed: true, lastSeen: true },
  });
  const platformKinds = new Set(workloadSourceKindsFor(platform));
  const assetByExternalId = new Map<string, any>(); // key: `${kind}|${externalId}`
  const assetIdsWithPlatformSource = new Set<string>();
  const sourcesByAssetId = new Map<string, SourceEntry[]>();
  const priorChildAssetIds = new Set<string>();
  let priorWorkloadCount = 0;
  let priorHostCount = 0;
  for (const src of allSources) {
    const entry: SourceEntry = {
      sourceKind: src.sourceKind, externalId: src.externalId, inferred: src.inferred,
      observed: (src.observed as Record<string, unknown> | null) || {}, lastSeen: src.lastSeen,
      integrationId: src.integrationId,
    };
    const list = sourcesByAssetId.get(src.assetId);
    if (list) list.push(entry); else sourcesByAssetId.set(src.assetId, [entry]);
    if (!platformKinds.has(src.sourceKind)) continue;
    assetIdsWithPlatformSource.add(src.assetId);
    const a = assetById.get(src.assetId);
    if (a) assetByExternalId.set(`${src.sourceKind}|${src.externalId}`, a);
    if (src.integrationId === integrationId && src.sourceKind !== kinds.host) {
      priorChildAssetIds.add(src.assetId);
      priorWorkloadCount++;
    } else if (src.integrationId === integrationId) {
      priorHostCount++;
    }
  }

  const assetByHostnameUnclaimed = new Map<string, any>();
  const assetByMac = new Map<string, any>();
  for (const a of allAssets) {
    if (a.hostname && !assetIdsWithPlatformSource.has(a.id)) indexHostname(assetByHostnameUnclaimed, a.hostname, a);
    const keys = [normalizeMacKey(a.macAddress), ...((a.macAddresses as any[]) ?? []).map((m) => normalizeMacKey(m?.mac))];
    for (const k of keys) if (k && !assetByMac.has(k)) assetByMac.set(k, a);
  }

  const staleHint = (assetId: string, kind: string, externalId: string): boolean =>
    (sourcesByAssetId.get(assetId) ?? []).some((s) => s.sourceKind === kind && s.externalId !== externalId);

  const unchangedSources: Array<{ sourceKind: string; externalId: string; lastSeen: Date }> = [];
  const prunedThisPass = new Set<string>();
  const ipHistoryRefreshRows: Array<{ assetId: string; ip: string; source: string }> = [];
  const upsertSource = async (
    assetId: string, kind: string, externalId: string, observed: Record<string, unknown>, seen: Date,
  ): Promise<void> => {
    const hasStale = staleHint(assetId, kind, externalId);
    const priorRow = (sourcesByAssetId.get(assetId) ?? []).find((s) => s.sourceKind === kind && s.externalId === externalId);
    if (!hasStale && priorRow && priorRow.integrationId === integrationId && priorRow.inferred === false && observedUnchanged(priorRow.observed, observed)) {
      // Unchanged but for syncedAt: freshness bumped in one statement after
      // the pass (efficiency audit), not an upsert per workload.
      unchangedSources.push({ sourceKind: kind, externalId, lastSeen: seen });
      const list = (sourcesByAssetId.get(assetId) ?? []).filter((s) => !(s.sourceKind === kind));
      list.push({ sourceKind: kind, externalId, inferred: false, observed, lastSeen: seen, integrationId });
      sourcesByAssetId.set(assetId, list);
      return;
    }
    await prisma.assetSource.upsert({
      where: { sourceKind_externalId: { sourceKind: kind, externalId } },
      create: { assetId, sourceKind: kind, externalId, integrationId, observed: observed as any, inferred: false, syncedAt: now, firstSeen: seen, lastSeen: seen },
      update: { assetId, integrationId, observed: observed as any, inferred: false, syncedAt: now, lastSeen: seen },
    });
    if (hasStale) {
      await prisma.assetSource.deleteMany({ where: { assetId, sourceKind: kind, externalId: { not: externalId } } });
    }
    // Mirror into the preloaded map (the projection input).
    const list = (sourcesByAssetId.get(assetId) ?? []).filter((s) => !(s.sourceKind === kind));
    list.push({ sourceKind: kind, externalId, inferred: false, observed, lastSeen: seen, integrationId });
    sourcesByAssetId.set(assetId, list);
  };

  const freshTags = [platform, "auto-discovered"];
  const mergeTags = (existing: any): string[] => {
    const preserved = ((existing?.tags as string[]) || []).filter((t) => !isWorkloadManagedTag(platform, t));
    return appendMissingTags(preserved, freshTags);
  };

  /**
   * A FortiGate endpoint placeholder can hold a MAC this workload reports: a
   * recreated container comes back with a new random macvlan MAC, and the
   * gate's ARP / DHCP / switch-table pass can see it before this sync records
   * it, minting a second asset at the container's address. The platform's own
   * report of the MAC is positive identity, so absorb the placeholder — only
   * when it is a pure endpoint ghost (the Intune Ethernet-MAC absorb's
   * eligibility), never a hand-made or independently discovered asset.
   * Best-effort: a failed merge never fails the workload sync.
   */
  const absorbMacGhosts = async (canonical: any, macs: string[], displayName: string): Promise<void> => {
    let absorbed = false;
    for (const mac of macs) {
      const key = normalizeMacKey(mac);
      const ghost = key ? assetByMac.get(key) : undefined;
      if (!ghost || ghost.id === canonical.id || assetIdsWithPlatformSource.has(ghost.id)) continue;
      try {
        if (!(await isMergeableEndpointGhost(ghost.id))) continue;
        const res = await mergeEndpointGhostIntoAsset(canonical.id, ghost.id);
        absorbed = true;
        for (const [k, a] of assetByMac) if (a.id === ghost.id) assetByMac.set(k, canonical);
        for (const [k, a] of assetByHostnameUnclaimed) if (a?.id === ghost.id) assetByHostnameUnclaimed.delete(k);
        assetById.delete(ghost.id);
        sourcesByAssetId.delete(ghost.id);
        syncLog("info", `Merged duplicate endpoint asset ${ghost.hostname || ghost.id} into "${displayName}" — it held the MAC ${mac} that ${label} reports for it.`);
        logEvent({
          action: "asset.duplicate_merged",
          resourceType: "asset",
          resourceId: canonical.id,
          resourceName: canonical.hostname ?? displayName,
          actor,
          level: "info",
          message: `Discovery merged duplicate endpoint asset ${ghost.hostname || ghost.id} into ${displayName} (${label} MAC ${mac})`,
          details: {
            integrationId,
            integrationName,
            ghostId: ghost.id,
            ghostHostname: ghost.hostname ?? null,
            matchedMac: mac,
            transferredMonitored: res.transferredMonitored,
          },
        });
      } catch (err: any) {
        syncLog("error", `Failed to merge duplicate endpoint asset ${ghost.hostname || ghost.id} into "${displayName}": ${err?.message || "Unknown error"}`);
      }
    }
    // The merge moved the ghost's MAC rows onto the canonical; reload them so
    // this pass's reconcileMacAddresses (a full replace) keeps them.
    if (absorbed) {
      const rows = await prisma.assetMacAddress.findMany({ where: { assetId: canonical.id }, select: MAC_ROW_SELECT });
      canonical.macAddresses = shapeMacRows(rows as any);
    }
  };

  /**
   * One workload through the cascade. Shared by all three roles; `macs` is
   * non-empty for VMs and for LAN-attached containers.
   */
  const syncOne = async (args: {
    role: WorkloadRole;
    externalId: string;
    displayName: string;
    observed: Record<string, unknown>;
    virtualization: Record<string, unknown>;
    present: boolean;
    macs: string[];
    /** The name the operator reached the host by; fills a blank dnsName only. */
    dnsName?: string | null;
    /** Addresses that, if the asset still holds one, are cleared (see staleContainerIps). */
    staleIps?: string[];
    collisionFields: Record<string, unknown>;
  }): Promise<string | null> => {
    const { role, externalId, displayName, observed, virtualization, present, macs } = args;
    const kind = kinds[role];
    const assetType = assetTypeForWorkloadRole(role, platform);
    const layer = role === "host" ? 1 : 2;
    const nowIso = now.toISOString();
    const macEntries = macs.map((mac) => ({ mac, source: role === "container" ? `${platform}-container` : `${platform}-vnic` }));
    const mergeMacs = (existingMacs: unknown) => mergeObservedMacs(existingMacs, macEntries, nowIso);

    let existing: any = assetByExternalId.get(`${kind}|${externalId}`) ?? null;
    if (!existing && role === "vm") {
      for (const e of macEntries) {
        const hit = assetByMac.get(normalizeMacKey(e.mac));
        if (hit) {
          existing = hit;
          syncLog("info", `MAC cross-link: ${label} VM "${displayName}" vNIC MAC ${e.mac} matched existing asset ${hit.hostname || hit.id}${assetIdsWithPlatformSource.has(hit.id) ? "" : " (taking over)"}.`);
          break;
        }
      }
    }

    const conflictFields = {
      sourceType: platform,
      workloadRole: role,
      deviceId: externalId,
      hostname: displayName,
      assetType,
      workloadObserved: observed,
      collisionReason: "untagged-collision",
      ...args.collisionFields,
    };

    if (existing) {
      const seen = present ? now : (existing.lastSeen ?? now);
      try {
        await upsertSource(existing.id, kind, externalId, observed, seen);
      } catch (err: any) {
        syncLog("warning", `Failed to upsert ${kind} AssetSource row for ${displayName}: ${err.message || "Unknown error"}`);
      }
      if (macs.length > 0) await absorbMacGhosts(existing, macs, displayName);
      try {
        const { projected } = projectAssetFromSources(sourcesByAssetId.get(existing.id) ?? []);
        const before = snapshotMaterialAssetFields(existing);
        // A Polaris stop paused this asset's monitoring until a Polaris start
        // (rule 94) — the flag lives on the blob this pass rewrites, so carry it.
        const priorBlob = (existing.virtualization ?? null) as Record<string, unknown> | null;
        if (priorBlob?.monitoringPausedByStop === true) virtualization.monitoringPausedByStop = true;
        const updateData: Record<string, unknown> = { virtualization: virtualization as any };
        copyProjectedFields(
          updateData, projected, ["hostname", "os", "osVersion", "manufacturer", "model", "serialNumber"],
          { fillOnly: { serialNumber: existing.serialNumber } },
        );
        if (projected.ipAddress !== null) updateData.ipAddress = projected.ipAddress;
        // A host first synced before its name was resolved carries the name in
        // ipAddress; clear it when this pass could not resolve a real address.
        else if (args.dnsName && existing.ipAddress && !isValidIpAddress(existing.ipAddress)) updateData.ipAddress = null;
        // A container that moved onto the host's network stack keeps no
        // address of its own; leaving the old one would keep ICMP aimed at it.
        else if (existing.ipAddress && args.staleIps?.includes(existing.ipAddress)) updateData.ipAddress = null;
        if (args.dnsName && !existing.dnsName) updateData.dnsName = args.dnsName;
        // Retype only from the unclassified default; a directory-typed asset
        // keeps its class (the vCenter rule).
        if (existing.assetType === "other") updateData.assetType = assetType;
        const classed =
          ((updateData.assetType as string) ?? existing.assetType) === assetType &&
          (existing.discoveredByIntegrationId === integrationId || updateData.assetType === assetType);
        if (classed) updateData.dependencyLayer = layer;
        let mergedMacs: MacJsonEntry[] | null = null;
        if (macEntries.length > 0) {
          const { primary, merged } = mergeMacs(existing.macAddresses as any[]);
          mergedMacs = merged as MacJsonEntry[];
          if (primary) updateData.macAddress = primary;
        }
        if (present) bumpLastSeen(updateData, existing, now, platform);
        Object.assign(updateData, buildMonitoredSweep(classed ? addAs[role] : null, existing));
        updateData.tags = mergeTags(existing);
        clampAcquiredToLastSeen(updateData, existing);
        // Drop what the row already holds — the asset's first write this pass
        // only, since `existing` is not refreshed after writing.
        if (!prunedThisPass.has(existing.id)) {
          prunedThisPass.add(existing.id);
          const { ipHistoryRefresh } = pruneUnchangedAssetFields(existing, updateData);
          if (ipHistoryRefresh) ipHistoryRefreshRows.push({ assetId: existing.id, ...ipHistoryRefresh });
        }
        if (Object.keys(updateData).length > 0) await prisma.asset.update({ where: { id: existing.id }, data: updateData });
        logDiscoveryAssetUpdated(before, updateData, existing.id, displayName, { integrationName, integrationId, sourceKind: kind, actor });
        if (mergedMacs) await reconcileMacAddresses(existing.id, mergedMacs);
        assetByExternalId.set(`${kind}|${externalId}`, existing);
        assetIdsWithPlatformSource.add(existing.id);
        updated.push(displayName);
      } catch (err: any) {
        syncLog("error", `Failed to update asset for ${label} ${role} ${displayName}: ${err.message || "Unknown error"}`);
        return null;
      }
      // Sibling collision: this workload has its own asset, and a second,
      // unlinked asset shares its name — offer the merge (bothAssetsExist).
      const sibling = lookupHostname(assetByHostnameUnclaimed, displayName, { assetType });
      if (sibling && sibling.asset.id !== existing.id && !assetIdsWithPlatformSource.has(sibling.asset.id)) {
        try {
          await upsertAssetConflict({
            collisionAssetId: sibling.asset.id,
            integrationId,
            proposedDeviceId: externalId,
            proposedAssetFields: { ...conflictFields, matchedVia: sibling.via, bothAssetsExist: true },
            existingAsset: sibling.asset,
          });
          syncLog("warning", `Sibling hostname collision queued for review — ${label} ${role} "${displayName}" has its own asset but asset ${sibling.asset.hostname || sibling.asset.id} shares the name. Accept in Conflicts to merge them.`);
        } catch (err: any) {
          syncLog("error", `Failed to queue sibling hostname-collision conflict for "${displayName}": ${err.message || "Unknown error"}`);
        }
      }
      return existing.id;
    }

    // Unlinked asset with the same name → pending Conflict, never an auto-merge.
    const collision = lookupHostname(assetByHostnameUnclaimed, displayName, { assetType });
    if (collision) {
      try {
        await upsertAssetConflict({
          collisionAssetId: collision.asset.id,
          integrationId,
          proposedDeviceId: externalId,
          proposedAssetFields: { ...conflictFields, matchedVia: collision.via },
          existingAsset: collision.asset,
        });
        syncLog("warning", `Hostname collision queued for review — ${label} ${role} "${displayName}" matches existing asset ${collision.asset.id}${collision.via === "netbios" ? " (NetBIOS-truncated match)" : ""}.`);
      } catch (err: any) {
        syncLog("error", `Failed to queue hostname-collision conflict for "${displayName}": ${err.message || "Unknown error"}`);
      }
      skipped.push(`${displayName} (hostname collision — pending review)`);
      return null;
    }

    try {
      const { projected } = projectAssetFromSources([{ sourceKind: kind, inferred: false, observed }]);
      const seeded = mergeMacs([]);
      const createData: Record<string, unknown> = {
        hostname: projected.hostname ?? displayName,
        macAddress: seeded.primary,
        ...(seeded.merged.length > 0 ? { macAddressRows: { create: buildMacRowsForCreate(seeded.merged as MacJsonEntry[]) } } : {}),
        ipAddress: projected.ipAddress,
        dnsName: args.dnsName ?? null,
        os: projected.os,
        osVersion: projected.osVersion,
        serialNumber: projected.serialNumber ?? null,
        manufacturer: projected.manufacturer,
        model: projected.model,
        assetType,
        status: "active",
        statusChangedAt: now,
        statusChangedBy: integrationName,
        notes: `Auto-discovered from ${label} integration "${integrationName}"`,
        tags: freshTags,
        virtualization: virtualization as any,
        dependencyLayer: layer,
        discoveredByIntegrationId: integrationId,
      };
      if (present) bumpLastSeen(createData, null, now, platform);
      Object.assign(createData, buildMonitoredSweep(addAs[role], { monitored: false, monitorOverride: false }));
      clampAcquiredToLastSeen(createData);
      const newAsset = await prisma.asset.create({ data: createData as any });
      try {
        await upsertSource(newAsset.id, kind, externalId, observed, now);
      } catch (err: any) {
        syncLog("warning", `Created asset for ${displayName} but failed to upsert AssetSource row: ${err.message || "Unknown error"}`);
      }
      logDiscoveryAssetCreated(newAsset.id, displayName, { integrationName, integrationId, sourceKind: kind, actor });
      assetById.set(newAsset.id, newAsset);
      assetByExternalId.set(`${kind}|${externalId}`, newAsset);
      assetIdsWithPlatformSource.add(newAsset.id);
      if (macs.length > 0) await absorbMacGhosts(newAsset, macs, displayName);
      for (const e of macEntries) {
        const k = normalizeMacKey(e.mac);
        if (k && !assetByMac.has(k)) assetByMac.set(k, newAsset);
      }
      created.push(displayName);
      return newAsset.id;
    } catch (err: any) {
      syncLog("error", `Failed to create asset for ${label} ${role} ${displayName}: ${err.message || "Unknown error"}`);
      return null;
    }
  };

  // ── Pass A — the host(s) ───────────────────────────────────────────────────
  // One on Unraid / TrueNAS; every cluster node on Proxmox. Each workload is
  // placed on the host its `hostKey` names (absent = the single host).
  const placementByKey = new Map<string, { assetId: string | null; name: string | null; ip: string | null }>();
  const currentHostIds: string[] = [];
  for (const rawHost of result.hosts) {
    const hostAddr = await resolveWorkloadHostAddress(rawHost.ip);
    if (hostAddr.dnsName && !hostAddr.ip) {
      syncLog("warning", `${label} host "${hostAddr.dnsName}" did not resolve to an IP address — the host asset's IP was left unchanged.`);
    }
    const h = { ...rawHost, ip: hostAddr.ip };
    const hostKey = h.key ?? null;
    const onHost = (w: { hostKey?: string | null }) => (w.hostKey ?? null) === hostKey;
    const hostExternalId = workloadHostExternalId(integrationId, hostKey);
    currentHostIds.push(hostExternalId);
    // An offline cluster node cannot be asked about its storage, so it reports
    // none — keep the last pools it did report rather than blank the layout
    // for exactly the time an operator is looking at it.
    if (h.online === false && h.pools.length === 0) {
      const prior = assetByExternalId.get(`${kinds.host}|${hostExternalId}`)?.virtualization as Record<string, unknown> | null | undefined;
      if (Array.isArray(prior?.pools)) h.pools = prior.pools as WorkloadPool[];
    }
    const hostAssetId = await syncOne({
      role: "host",
      externalId: hostExternalId,
      displayName: h.hostname || h.ip || (hostKey ?? label),
      observed: hostObserved(platform, h, now),
      virtualization: {
        role: "host",
        platform,
        integrationId,
        ...(hostKey ? { hostKey, online: h.online !== false } : {}),
        os: h.os,
        osVersion: h.osVersion,
        cpuCount: h.cpuCount,
        memTotalBytes: h.memTotalBytes,
        uptimeSeconds: h.uptimeSeconds,
        pools: h.pools,
        vmCount: result.vms.filter(onHost).length,
        containerCount: result.containers.filter(onHost).length,
        ...(h.detail ? { storage: h.detail } : {}),
        syncedAt: now.toISOString(),
      },
      // A host that answered its own API is present; a cluster node its peers
      // report offline is not (its lastSeen stays where it was).
      present: h.online !== false,
      macs: [],
      dnsName: hostAddr.dnsName,
      collisionFields: { os: h.os, osVersion: h.osVersion, ipAddress: h.ip, serialNumber: h.serial },
    });
    placementByKey.set(workloadHostUsageKey(hostKey), { assetId: hostAssetId, name: h.hostname, ip: h.ip });
  }
  const placementOf = (w: { hostKey?: string | null }) =>
    placementByKey.get(workloadHostUsageKey(w.hostKey)) ?? { assetId: null, name: null, ip: null };

  // A workload whose host changed since the last sync moved (a live migration,
  // or an HA restart on a peer) — worth an Event, because the dependency edge
  // and therefore its alert suppression move with it.
  const noteMove = (
    assetId: string, role: WorkloadRole, name: string,
    prior: Record<string, unknown> | null, toHostAssetId: string | null, toHostName: string | null,
  ) => {
    const fromId = typeof prior?.hostAssetId === "string" ? prior.hostAssetId : null;
    if (!fromId || !toHostAssetId || fromId === toHostAssetId) return;
    const from = typeof prior?.hostName === "string" ? prior.hostName : fromId;
    logEvent({
      action: `asset.${platform}.moved`,
      resourceType: "asset",
      resourceId: assetId,
      resourceName: name,
      actor,
      message: `${role === "vm" ? "VM" : workloadContainerNoun(platform)} "${name}" moved from ${label} host ${from} to ${toHostName ?? toHostAssetId}`,
      details: { integrationId, integrationName, fromHostAssetId: fromId, toHostAssetId },
    });
  };

  // ── Pass B — VMs ──────────────────────────────────────────────────────────
  const childAssetIds: string[] = [];
  const edges: Array<{ assetId: string; parentAssetId: string }> = [];
  const currentVmIds: string[] = [];
  for (const vm of result.vms) {
    const externalId = workloadVmExternalId(integrationId, vm);
    currentVmIds.push(externalId);
    const { assetId: hostAssetId, name: hostName } = placementOf(vm);
    const priorVirt = (assetByExternalId.get(`${kinds.vm}|${externalId}`)?.virtualization ?? null) as Record<string, unknown> | null;
    const id = await syncOne({
      role: "vm",
      externalId,
      displayName: vm.name,
      observed: vmObserved(platform, vm, hostName, now),
      virtualization: {
        role: "vm",
        platform,
        integrationId,
        hostAssetId,
        hostName,
        platformId: vm.platformId,
        uuid: vm.uuid,
        state: vm.state,
        rawState: vm.rawState,
        cpuCount: vm.cpuCount,
        memoryBytes: vm.memoryBytes,
        autostart: vm.autostart,
      },
      present: vm.state === "running",
      macs: vm.macs,
      collisionFields: { ipAddress: vm.ip, macAddress: vm.macs[0] ?? null },
    });
    if (id) {
      childAssetIds.push(id);
      edges.push(...buildWorkloadDependencyEdges([id], hostAssetId));
      noteMove(id, "vm", vm.name, priorVirt, hostAssetId, hostName);
    }
  }

  // ── Pass C — containers / Apps ─────────────────────────────────────────────
  const currentContainerIds: string[] = [];
  for (const c of result.containers) {
    const externalId = workloadContainerExternalId(integrationId, workloadContainerKey(c));
    currentContainerIds.push(externalId);
    const { assetId: hostAssetId, name: hostName, ip: hostIp } = placementOf(c);
    const prior = assetByExternalId.get(`${kinds.container}|${externalId}`);
    const priorVirt = (prior?.virtualization ?? null) as Record<string, unknown> | null;
    // An update check the platform could not answer this run keeps the last
    // answer rather than flapping the badge off.
    const updateAvailable = c.updateAvailable ?? (priorVirt?.updateAvailable as boolean | null | undefined) ?? null;
    const id = await syncOne({
      role: "container",
      externalId,
      displayName: c.name,
      observed: containerObserved(platform, { ...c, updateAvailable }, hostName, now),
      virtualization: {
        role: "container",
        platform,
        integrationId,
        hostAssetId,
        hostName,
        platformId: c.platformId,
        image: c.image,
        state: c.state,
        rawState: c.rawState,
        updateAvailable,
        updateCheckedAt: c.updateAvailable === null ? (priorVirt?.updateCheckedAt ?? null) : now.toISOString(),
        version: c.version,
        latestVersion: c.latestVersion,
        memberCount: c.memberCount,
        ports: c.ports,
        autostart: c.autostart,
        networkMode: c.networkMode,
        // Its own reachable address, or null when it answers on the host's.
        ip: c.ip,
      },
      present: c.state === "running",
      macs: c.macs ?? [],
      staleIps: c.ip === null ? staleContainerIps(hostIp, prior ? sourcesByAssetId.get(prior.id) : undefined, kinds.container) : [],
      collisionFields: { ipAddress: c.ip, os: c.image },
    });
    if (id) {
      childAssetIds.push(id);
      edges.push(...buildWorkloadDependencyEdges([id], hostAssetId));
      noteMove(id, "container", c.name, priorVirt, hostAssetId, hostName);
    }
  }

  // Freshness for the source rows no pass rewrote, and the IP history of
  // addresses no write re-staged — each one statement (per 1000) here,
  // before Pass E reads the source rows.
  if (unchangedSources.length > 0) {
    try {
      await bumpSourcesSeen(unchangedSources, now);
    } catch (err: any) {
      syncLog("error", `Source freshness refresh failed: ${err?.message || "Unknown error"}`);
    }
  }
  if (ipHistoryRefreshRows.length > 0) await refreshIpHistoryLastSeen(ipHistoryRefreshRows);

  // ── Pass D — placement edges (VM / container → its host) ──────────────────
  // Delete-replace scoped to this integration's workloads (prior + current)
  // and this platform's edge source. Skipped on a scoped run, for vCenter's
  // reason: the prior set is the whole fleet, the current set one device.
  if (mode === "full") try {
    const scopeIds = [...new Set([...priorChildAssetIds, ...childAssetIds])];
    await prisma.$transaction([
      ...(scopeIds.length > 0
        ? [prisma.assetDependencyParent.deleteMany({ where: { source: platform, assetId: { in: scopeIds } } })]
        : []),
      ...(edges.length > 0
        ? [prisma.assetDependencyParent.createMany({
            data: edges.map((e) => ({ assetId: e.assetId, parentAssetId: e.parentAssetId, source: platform, detectedVia: "hypervisor" })),
            skipDuplicates: true,
          })]
        : []),
    ]);
  } catch (err: any) {
    syncLog("error", `Failed to refresh workload→host dependency edges: ${err.message || "Unknown error"}`);
  }

  // ── Pass E — stale sources + the assets that lose their last one ───────────
  // vCenter's Pass E plus rule 70's shrink guard: containers churn, and a
  // read that suddenly lost most of the fleet is an API answer, not a purge.
  const decommissioned: string[] = [];
  try {
    const blocked = workloadSweepBlockedReason(rawResult, mode, priorWorkloadCount);
    if (blocked) {
      if (priorWorkloadCount > 0) {
        syncLog("warning", `Stale-source sweep skipped — ${blocked}. ${priorWorkloadCount} existing ${label} source row(s) left untouched.`);
      }
    } else {
      const staleRows = await prisma.assetSource.findMany({
        where: {
          integrationId,
          OR: [
            { sourceKind: kinds.vm, externalId: { notIn: currentVmIds } },
            { sourceKind: kinds.container, externalId: { notIn: currentContainerIds } },
            // A cluster node removed from the cluster. A single-host platform's
            // `:host` row is always current, so this never touches it.
            ...(currentHostIds.length > 0 ? [{ sourceKind: kinds.host, externalId: { notIn: currentHostIds } }] : []),
          ],
        },
        select: { id: true, assetId: true, sourceKind: true, observed: true },
      });
      // A filtered-out workload still exists: keep its identity. Hosts are
      // never name-filtered, so a host row here is simply gone.
      const presentVm = new Set(rawResult.presentVmNames);
      const presentCtr = new Set(rawResult.presentContainerNames);
      const presentKeys = new Set(rawResult.containers.map((c) => workloadContainerKey(c)));
      // A host a name filter dropped (a Pure1 array outside arrayInclude) still
      // exists when the platform lists its key in presentHostKeys.
      const presentHostKeys = new Set(rawResult.presentHostKeys ?? []);
      const gone = staleRows.filter((r) => {
        const observed = (r.observed as Record<string, unknown> | null) ?? {};
        if (r.sourceKind === kinds.host) {
          const key = typeof observed.hostKey === "string" ? observed.hostKey : null;
          return !(key && presentHostKeys.has(key));
        }
        const name = String(observed.name ?? "");
        if (r.sourceKind === kinds.vm) return !presentVm.has(name);
        // An identityKey'd container (Proxmox LXC) is present by key, not name.
        const key = typeof observed.identityKey === "string" ? observed.identityKey : null;
        return key ? !presentKeys.has(key) : !presentCtr.has(name);
      });
      const goneHosts = gone.filter((r) => r.sourceKind === kinds.host).length;
      if (gone.length > 0 && (absenceExceedsGuard(gone.length - goneHosts, priorWorkloadCount) || absenceExceedsGuard(goneHosts, priorHostCount))) {
        syncLog("warning", `Stale-source sweep refused — ${gone.length - goneHosts} of ${priorWorkloadCount} workload(s) and ${goneHosts} of ${priorHostCount} host(s) vanished in one read, which is more than the guard allows. Nothing was removed; if this is real, the next runs will keep reporting it.`);
      } else if (gone.length > 0) {
        // Rule 200: the row leaves a last-known copy for the Sources tab.
        await retireSourceRows(gone.map((r) => r.id), now);
        syncLog("info", `Swept ${gone.length} stale ${label} source row(s) no longer present on the host.`);
        const swept = await decommissionUnclaimedAssets(gone.map((r) => r.assetId), {
          now, actor, integrationId, integrationName,
          action: `asset.${platform}.decommissioned`, reason: `missing-from-${platform}-inventory`,
          noun: (t) => (t === "container" ? workloadContainerNoun(platform) : t === "hypervisor" ? "Host" : t === "storage" ? "Storage system" : "VM"),
        });
        decommissioned.push(...swept.decommissioned);
      }
    }
  } catch (err: any) {
    syncLog("error", `Failed to sweep stale ${label} source rows: ${err.message || "Unknown error"}`);
  }

  syncLog("info", `${label} sync: ${created.length} created, ${updated.length} updated, ${skipped.length} skipped, ${decommissioned.length} decommissioned (${result.hosts.length > 1 ? `${result.hosts.length} host(s), ` : ""}${result.vms.length} VM(s), ${result.containers.length} container(s), ${result.hosts.reduce((n, h) => n + h.pools.length, 0)} pool(s))`);
  return { created, updated, skipped, decommissioned };
}
