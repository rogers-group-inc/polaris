/**
 * src/utils/workloadSources.ts
 *
 * The vocabulary the workload integrations share: their AssetSource kinds per
 * role, and the predicates every guard, collector and sync pass uses to go
 * from one to the other. One place, so the polling PUT guard, the collectors'
 * integration lookup and the disappearance sweep cannot disagree about which
 * source rows belong to which platform.
 *
 * Two families ride the same sync and the same warm-cached monitor read:
 *
 *   compute  role      Unraid            TrueNAS SCALE    Proxmox VE      Asset.assetType
 *            host      unraid-host       truenas-host     proxmox-node    hypervisor
 *            vm        unraid-vm         truenas-vm       proxmox-qemu    server
 *            container unraid-container  truenas-app      proxmox-lxc     container
 *
 *   storage  role      Cohesity          Pure Storage                     Asset.assetType
 *            host      cohesity-node     pure-array                       storage
 *
 * A storage platform has hosts only — no VMs, no containers. A Cohesity
 * integration's hosts are the cluster itself (key "cluster") and each node; a
 * Pure Storage integration's hosts are its arrays (one, read directly, or
 * every array in the Pure1 organization).
 *
 * A TrueNAS "container" asset is an App (a compose project, possibly several
 * Docker containers) — the unit TrueNAS itself starts, stops and upgrades.
 * Proxmox and Cohesity are the clustered platforms: one integration, many hosts.
 */

import { ipInCidr, isLinkLocalIp, isLoopbackIp, isValidIpAddress } from "./cidr.js";

export type WorkloadPlatform = "unraid" | "truenas" | "proxmox" | "cohesity" | "pure";
export type WorkloadRole = "host" | "vm" | "container";
/** compute = hosts carrying VMs / containers; storage = storage systems (hosts only). */
type WorkloadFamily = "compute" | "storage";

const WORKLOAD_PLATFORMS: ReadonlyArray<WorkloadPlatform> = ["unraid", "truenas", "proxmox", "cohesity", "pure"];

type RoleKinds = { host: string; vm?: string; container?: string };

const KINDS: Readonly<Record<WorkloadPlatform, Readonly<RoleKinds>>> = {
  unraid:   { host: "unraid-host",  vm: "unraid-vm",  container: "unraid-container" },
  truenas:  { host: "truenas-host", vm: "truenas-vm", container: "truenas-app" },
  proxmox:  { host: "proxmox-node", vm: "proxmox-qemu", container: "proxmox-lxc" },
  cohesity: { host: "cohesity-node" },
  pure:     { host: "pure-array" },
};

const LABELS: Readonly<Record<WorkloadPlatform, string>> = {
  unraid: "Unraid",
  truenas: "TrueNAS SCALE",
  proxmox: "Proxmox VE",
  cohesity: "Cohesity",
  pure: "Pure Storage",
};

const FAMILY: Readonly<Record<WorkloadPlatform, WorkloadFamily>> = {
  unraid: "compute",
  truenas: "compute",
  proxmox: "compute",
  cohesity: "storage",
  pure: "storage",
};

export function isWorkloadPlatform(v: unknown): v is WorkloadPlatform {
  return typeof v === "string" && (WORKLOAD_PLATFORMS as readonly string[]).includes(v);
}

/** A storage platform (Cohesity, Pure Storage): hosts only, typed `storage`, no VM / container view. */
export function isStoragePlatform(v: unknown): v is WorkloadPlatform {
  return isWorkloadPlatform(v) && FAMILY[v] === "storage";
}

/** A compute platform (Unraid, TrueNAS SCALE, Proxmox VE): hosts carrying VMs and containers. */
export function isComputeWorkloadPlatform(v: unknown): v is WorkloadPlatform {
  return isWorkloadPlatform(v) && FAMILY[v] === "compute";
}

/** Whether the platform has the role at all (a storage platform has hosts only). */
export function workloadPlatformHasRole(platform: WorkloadPlatform, role: WorkloadRole): boolean {
  return KINDS[platform][role] !== undefined;
}

/**
 * The AssetSource.sourceKind for a platform + role. Throws for a role the
 * platform does not have — a storage platform asked for a VM kind is a bug,
 * never a row to write. Use workloadPlatformHasRole to ask first.
 */
export function workloadSourceKind(platform: WorkloadPlatform, role: WorkloadRole): string {
  const kind = KINDS[platform][role];
  if (kind === undefined) throw new Error(`${LABELS[platform]} has no ${role} role`);
  return kind;
}

/** Every source kind one platform writes, in role order host → vm → container. */
export function workloadSourceKindsFor(platform: WorkloadPlatform): string[] {
  const k = KINDS[platform];
  return [k.host, k.vm, k.container].filter((x): x is string => x !== undefined);
}

/** Every workload source kind across every platform. */
export const ALL_WORKLOAD_SOURCE_KINDS: ReadonlyArray<string> =
  WORKLOAD_PLATFORMS.flatMap((p) => workloadSourceKindsFor(p));

/** Parse a source kind back to its platform + role, or null for any other kind. */
export function parseWorkloadSourceKind(
  kind: string | null | undefined,
): { platform: WorkloadPlatform; role: WorkloadRole } | null {
  if (!kind) return null;
  for (const platform of WORKLOAD_PLATFORMS) {
    const k = KINDS[platform];
    if (kind === k.host) return { platform, role: "host" };
    if (k.vm !== undefined && kind === k.vm) return { platform, role: "vm" };
    if (k.container !== undefined && kind === k.container) return { platform, role: "container" };
  }
  return null;
}

/**
 * The asset type a discovered workload of `role` is created as. A compute
 * platform's host is a `hypervisor`; a storage platform's host (a Cohesity
 * node or cluster, a Pure Storage array) is `storage`.
 */
export function assetTypeForWorkloadRole(
  role: WorkloadRole,
  platform: WorkloadPlatform,
): "hypervisor" | "storage" | "server" | "container" {
  if (role === "host") return FAMILY[platform] === "storage" ? "storage" : "hypervisor";
  return role === "vm" ? "server" : "container";
}

/** Operator-facing platform name. */
export function workloadPlatformLabel(platform: WorkloadPlatform): string {
  return LABELS[platform];
}

/** What the platform calls its container role: a TrueNAS App is a compose project, not one container. */
export function workloadContainerNoun(platform: WorkloadPlatform): string {
  return platform === "truenas" ? "App" : "Container";
}

// ─── Identity + state (pure; shared by the sync, the services and the collectors) ─

/** running / stopped / paused / other — the four states the rest of Polaris reads. */
export type WorkloadState = "running" | "stopped" | "paused" | "other";

/** Map a platform's state word to the four states the rest of Polaris reads. */
export function normalizeWorkloadState(raw: string | null | undefined): WorkloadState {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "other";
  // Unraid: RUNNING / EXITED / PAUSED (containers), RUNNING / SHUTOFF / PAUSED /
  // PMSUSPENDED (VMs). TrueNAS: RUNNING / STOPPED / DEPLOYING / CRASHED (apps),
  // RUNNING / STOPPED / SUSPENDED (VMs).
  if (s === "running" || s === "started" || s === "up") return "running";
  if (s === "exited" || s === "stopped" || s === "shutoff" || s === "shutdown" || s === "crashed" || s === "dead" || s === "created")
    return "stopped";
  if (s === "paused" || s === "suspended" || s === "pmsuspended") return "paused";
  return "other";
}

const WORKLOAD_STATES: ReadonlySet<string> = new Set<WorkloadState>(["running", "stopped", "paused", "other"]);

/** The two automation state fields a workload answers (business rule 223). */
export type WorkloadAlertField = "workloadState" | "containerUpdateAvailable";

/**
 * The source kinds whose assets can answer `field`: VMs and containers for
 * `workloadState`, containers / Apps / LXCs alone for `containerUpdateAvailable`.
 * Never a host kind — a hypervisor's own state is its monitor status.
 */
export function workloadSourceKindsForField(field: WorkloadAlertField): string[] {
  return ALL_WORKLOAD_SOURCE_KINDS.filter((k) => {
    const role = parseWorkloadSourceKind(k)?.role;
    return field === "workloadState" ? role === "vm" || role === "container" : role === "container";
  });
}

/**
 * What a workload's stored `Asset.virtualization` blob says for one automation
 * state field, or null for NO READING (business rule 223). Null — never false
 * or "other" — whenever the blob cannot answer: not a VM / container blob, a
 * state word outside the four, or an update check the platform never answered
 * (`updateAvailable: null`, every Proxmox LXC). So `!= running` and `== false`
 * are true only of workloads that really said so.
 */
export function workloadFieldValue(field: WorkloadAlertField, virtualization: unknown): WorkloadState | boolean | null {
  if (!virtualization || typeof virtualization !== "object") return null;
  const v = virtualization as Record<string, unknown>;
  if (field === "workloadState") {
    if (v.role !== "vm" && v.role !== "container") return null;
    return typeof v.state === "string" && WORKLOAD_STATES.has(v.state) ? (v.state as WorkloadState) : null;
  }
  if (v.role !== "container") return null;
  return typeof v.updateAvailable === "boolean" ? v.updateAvailable : null;
}

/**
 * A host. A single-host platform (Unraid, TrueNAS) passes no key: its one host
 * is `${integrationId}:host`, as it always was. A clustered platform passes
 * the node's name, which is stable across the cluster's lifetime.
 */
export function workloadHostExternalId(integrationId: string, hostKey?: string | null): string {
  return hostKey ? `${integrationId}:node:${hostKey}` : `${integrationId}:host`;
}

/** The key a host's usage is filed under in a WorkloadSnapshot — "" for a single-host platform. */
export function workloadHostUsageKey(hostKey: string | null | undefined): string {
  return hostKey ?? "";
}

/** A VM: its UUID when the platform reports a real one, else integration + name. */
export function workloadVmExternalId(integrationId: string, vm: { uuid: string | null; name: string }): string {
  const uuid = (vm.uuid ?? "").trim().toLowerCase();
  // An all-zero UUID is a hypervisor placeholder, not an identity.
  if (uuid && !/^[0-]+$/.test(uuid)) return uuid;
  return `${integrationId}:vm:${vm.name}`;
}

/** A container / App: integration + NAME — never the container id, which changes on every recreate. */
export function workloadContainerExternalId(integrationId: string, name: string): string {
  return `${integrationId}:ctr:${name}`;
}

/**
 * The key a container's externalId is built from: its `identityKey` when the
 * platform sets one (a Proxmox LXC's VMID — LXC hostnames need not be unique
 * and a VMID survives a rename), else its name.
 */
export function workloadContainerKey(c: { name: string; identityKey?: string | null }): string {
  return c.identityKey ?? c.name;
}

/**
 * Interfaces whose address is private to the host's Docker / libvirt plumbing:
 * docker0 (172.17.0.1 on EVERY Docker host), user bridges (br-<id>), veth
 * pairs, libvirt's virbr / vnet, and the macvlan `shim-` interfaces that mirror
 * the host's own address. Their MAC still shows; their address is not
 * recorded — an interface IP becomes an associated IP (IP history, path-check
 * hop resolution, the application map, search), and one shared 172.17.0.1
 * would tie every NAS in the fleet to the same address. A plain bridge the
 * operator built (br0, the usual home of a TrueNAS / Unraid host's address)
 * is NOT plumbing and keeps its address.
 */
const HOST_INTERNAL_IFACE_RE = /^(docker\d+|br-[0-9a-f]+|veth|virbr\d+|vnet\d+|shim-|vhost|tunl\d+)/i;

/**
 * A workload host interface's address (IPv4 or IPv6) as worth recording, or
 * null: plumbing, not an address, loopback, link-local (fe80:: is on every
 * IPv6 interface and identifies nothing) or 0.0.0.0/8.
 */
export function reportableWorkloadIp(ifName: string, ip: string | null): string | null {
  if (!ip || HOST_INTERNAL_IFACE_RE.test(ifName)) return null;
  if (!isValidIpAddress(ip) || isLoopbackIp(ip) || isLinkLocalIp(ip) || ipInCidr(ip, "0.0.0.0/8")) return null;
  return ip;
}
