/**
 * src/services/firmwareUpgradeService.ts — one asset, one flash (business
 * rule 87). The orchestration half: what may start, the run row, the
 * maintenance hold, the Events, the result. The protocol half is an ENGINE
 * under ./firmwareEngines/, handed a host, a login and an image on disk.
 *
 * Copies the shape of `agentInstallService.startUpgrade`: every refusal is
 * SYNCHRONOUS and answered to the click; then the run row exists, the kickoff
 * Event is written, the hold is taken, and the runner is scheduled on this
 * web process with `setImmediate`. There is no queue — the image is on this
 * host's disk (uploads land here), and pg-boss is optional anyway.
 *
 * The gates, in order, each an AppError:
 *   404  asset
 *   400  no engine for this manufacturer / type / serial; no address
 *   400  serial names no platform (rule 84 placeholder, too short)
 *   409  nothing to offer (current, no images, platform unmatched)
 *   400  the approved imageId is not the offered primary or its eligible backup
 *   409  health: down / warning / recovering / dependency-suppressed /
 *        unmonitorable status (rule 10). `maintenance` is allowed — a window
 *        is exactly when you flash. Unmonitored is allowed (the hold then
 *        no-ops, as it does for an agent upgrade).
 *   400  no device-admin login bound at any of the three scopes
 *   409  a live run on this asset, on an ancestor or descendant on its
 *        connection path, or on its MCLAG peer (fortiupgrade's ordering rule
 *        reduced to one device); then the partial unique index answers the
 *        race.
 *
 * What it never does: write `Asset.osVersion`. Projection owns that (the
 * Fortinet-infra `os`/`osVersion` rule in asset-source-projection). A
 * successful run records what the device reported on `verifiedVersion` and
 * asks for a scoped rediscover, which is what makes the asset record — and
 * the firmware-changed Event — say the new version.
 */

import { stat } from "node:fs/promises";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { normalizeOperationNote } from "../utils/operationNote.js";
import { logger } from "../utils/logger.js";
import { UNMONITORABLE_STATUSES } from "../utils/assetInvariants.js";
import { platformFromSerial, formatFirmwareVersion, parseFirmwareVersion, compareFirmwareVersions } from "../utils/firmwareVersion.js";
import { logEvent } from "./eventLogService.js";
import { recordCredentialUse, type CredentialUseActor } from "./credentialUseAuditService.js";
import { openMaintenanceHold, releaseMaintenanceHold } from "./maintenanceScheduleService.js";
import { holdUntilMonitorAnswers } from "./holdRecoveryWait.js";
import { resolveConnectionPath } from "./connectionPathService.js";
import { engineFor, engineByKind } from "./firmwareEngines/index.js";
import { DEFAULT_FIRMWARE_TIMEOUTS, HA_CLUSTER_TIMEOUT_OVERRIDES, type FirmwareEngineContext, type FirmwareEngineTimeouts, type FirmwareProgress, type FirmwareRunStage } from "./firmwareEngines/types.js";
import {
  findUpgradeCandidates,
  firmwareVsPrimary,
  loadPrimaryFirmwareImages,
  primaryImageForAsset,
  type FirmwareVsPrimary,
  resolveFirmwareCredential,
  resolveImagePath,
  type EffectiveBinding,
  type FirmwareImageRow,
  type ResolvedFirmwareCredential,
  type UpgradeCandidates,
} from "./firmwareRepositoryService.js";

const HOLD_KIND = "firmware-upgrade" as const;
const ACTIVE_STATUSES = ["queued", "running"] as const;
const LOG_CAP = 500;
const WRITE_THROTTLE_MS = 5_000;

/**
 * Business rule 138: the runs THIS process is driving, by run id — what an
 * Abort reaches. Registered in `startFirmwareUpgrade` before the runner is
 * scheduled, so an abort that lands between the 202 and the `setImmediate`
 * still finds it; removed when the runner settles. A run in the table that
 * is not in here has no runner (a restart orphaned it) and is closed directly.
 */
interface LiveRun {
  controller: AbortController;
  abort: { actor: string; reason: string | null } | null;
  done: Promise<void>;
}
const liveRuns = new Map<string, LiveRun>();

/** How long an Abort waits for the runner to write its terminal row before answering. */
const ABORT_SETTLE_MS = 30_000;

/**
 * Stages after which the device has been told to flash and goes on doing so
 * whatever Polaris does. A FortiGate / FortiAP is told by the upload itself,
 * so for those `staging` counts once the whole image was sent.
 */
const DEVICE_FLASHING_STAGES = new Set<string>(["deploying", "rebooting", "verifying", "recovering"]);

type UpgradeAvailabilityState =
  | "unsupported"       // no engine for this manufacturer / type / serial
  | "no-serial"
  | "no-version"
  | "no-image"
  | "no-credential"
  | "up-to-date"
  | "pending-discovery" // last run flashed this version; the asset record has not caught up
  | "blocked"           // an image is offered but a gate refuses right now
  | "running"
  | "cluster-member"    // an HA secondary: the cluster is upgraded from its primary (rule 129)
  | "available";

/** An HA cluster as the primary's card shows it (rule 129): who the run reboots. */
interface ClusterInfo {
  mode: string;
  /** Every member, the primary first; `assetId` null for a member Polaris holds no record of. */
  members: Array<{ serial: string; assetId: string | null; hostname: string | null; role: "primary" | "secondary" }>;
}

export interface RunSummary {
  id: string;
  assetId: string;
  imageId: string | null;
  platform: string;
  fromVersion: string | null;
  toVersion: string;
  engine: string;
  status: string;
  stage: string | null;
  progress: FirmwareProgress | null;
  result: string | null;
  error: string | null;
  verifiedVersion: string | null;
  startedBy: string;
  startedAt: Date;
  finishedAt: Date | null;
  heartbeatAt: Date | null;
}

export interface UpgradeAvailability {
  state: UpgradeAvailabilityState;
  available: boolean;
  /** Operator-facing sentence for every non-available state. */
  reason: string | null;
  engine: string | null;
  platform: string | null;
  current: string | null;
  image: FirmwareImageRow | null;
  backupImage: FirmwareImageRow | null;
  credential: EffectiveBinding | null;
  blockers: string[];
  activeRun: RunSummary | null;
  lastRun: RunSummary | null;
  /**
   * On `up-to-date` only: how the running firmware stands against the
   * Repository's primary image for this device's platform — `"current"` when
   * it runs exactly the active image, `"newer"` when it is past it, null when
   * no primary names its platform. The `firmwareVsPrimary` automation field's
   * comparison, so the phone's "Up to date" and an automation agree.
   */
  vsPrimary: FirmwareVsPrimary | null;
  /** The primary image's version label when `vsPrimary` is set. */
  primaryVersion: string | null;
  /** HA primary: the cluster a run upgrades as one device. Null on a standalone device. */
  cluster?: ClusterInfo | null;
  /** HA secondary (`cluster-member`): the primary whose card upgrades the cluster. */
  clusterPrimary?: { assetId: string; hostname: string | null } | null;
}

export const FIRMWARE_ASSET_SELECT = {
  id: true, hostname: true, ipAddress: true, dnsName: true, serialNumber: true, manufacturer: true, assetType: true,
  model: true, osVersion: true, status: true, monitored: true, monitorStatus: true, dependencySuppressed: true,
  discoveredByIntegrationId: true, fortinetTopology: true,
} as const;
const ASSET_SELECT = FIRMWARE_ASSET_SELECT;
export type FirmwareAssetRow = AssetRow;
type AssetRow = {
  id: string; hostname: string | null; ipAddress: string | null; dnsName: string | null; serialNumber: string | null;
  manufacturer: string | null; assetType: string; model: string | null; osVersion: string | null; status: string;
  monitored: boolean; monitorStatus: string | null; dependencySuppressed: boolean;
  discoveredByIntegrationId: string | null; fortinetTopology: unknown;
};

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Why no login resolved — a FortiGate's binding may also be a token, and an integration-token binding needs its integration to hold one. */
function noLoginPhrase(a: AssetRow): string {
  return a.assetType === "firewall"
    ? `no device admin login or API token is bound for ${a.manufacturer} firewalls at the model, device-type or manufacturer level, or the bound integration API token is missing (the gate's discovering FortiGate / FortiManager integration has none)`
    : `no device admin login is bound for ${a.manufacturer} at the model, device-type or manufacturer level`;
}

function typeWord(assetType: string): string {
  return assetType === "access_point" ? "access points" : assetType === "firewall" ? "firewalls" : "switches";
}

/** The HA cluster modes a cluster upgrade has been proven on (rule 129). */
const HA_UPGRADABLE_MODES = new Set(["a-p"]);

interface HaMembership { mode: string | null; role: string | null; peerSerial: string | null }

/**
 * A FortiGate discovery recorded as an HA cluster member (`fortinetTopology`
 * haMode / haRole / haPeerSerial), or null for a standalone device.
 */
function haMemberOf(a: AssetRow): HaMembership | null {
  if (a.assetType !== "firewall") return null;
  const t = (a.fortinetTopology && typeof a.fortinetTopology === "object" ? a.fortinetTopology : {}) as Record<string, unknown>;
  const mode = typeof t.haMode === "string" ? t.haMode : null;
  const role = typeof t.haRole === "string" ? t.haRole : null;
  if (!mode && !role) return null;
  const peerSerial = typeof t.haPeerSerial === "string" && t.haPeerSerial ? t.haPeerSerial.toUpperCase() : null;
  return { mode, role, peerSerial };
}

/**
 * Rule 129: why THIS member cannot start a cluster upgrade, or null when it can.
 * A cluster is upgraded as one device from its primary; a secondary points
 * there, and only proven modes are offered. The engine re-checks all of it
 * against the gate's own answers.
 */
function haRefusal(ha: HaMembership | null): string | null {
  if (!ha) return null;
  if (ha.role !== "primary") return "the FortiGate is an HA cluster's secondary — the cluster is upgraded from its primary";
  if (!ha.mode || !HA_UPGRADABLE_MODES.has(ha.mode)) return `the FortiGate's HA cluster runs mode ${ha.mode ?? "unknown"} — Polaris upgrades active-passive (a-p) clusters only so far`;
  return null;
}

/**
 * The other members of a primary's cluster, and a secondary's primary: every
 * live firewall asset naming this one as its HA peer, plus the one this one
 * names. One indexed query on serials; a cluster is two members in practice.
 */
async function clusterPeersOf(a: AssetRow, ha: HaMembership): Promise<Array<{ id: string; hostname: string | null; serialNumber: string | null; fortinetTopology: unknown }>> {
  const self = (a.serialNumber ?? "").toUpperCase();
  const rows = await prisma.asset.findMany({
    where: {
      assetType: "firewall",
      status: { not: "decommissioned" },
      id: { not: a.id },
      OR: [
        ...(ha.peerSerial ? [{ serialNumber: { equals: ha.peerSerial, mode: "insensitive" as const } }] : []),
        ...(self ? [{ fortinetTopology: { path: ["haPeerSerial"], equals: self } }] : []),
      ],
    },
    select: { id: true, hostname: true, serialNumber: true, fortinetTopology: true },
  });
  return rows;
}

function clusterInfo(a: AssetRow, ha: HaMembership, peers: Awaited<ReturnType<typeof clusterPeersOf>>): ClusterInfo {
  const members: ClusterInfo["members"] = [{ serial: (a.serialNumber ?? "").toUpperCase(), assetId: a.id, hostname: a.hostname, role: "primary" }];
  for (const p of peers) {
    const serial = (p.serialNumber ?? "").toUpperCase();
    if (!serial || members.some((m) => m.serial === serial)) continue;
    members.push({ serial, assetId: p.id, hostname: p.hostname, role: "secondary" });
  }
  if (ha.peerSerial && !members.some((m) => m.serial === ha.peerSerial)) {
    members.push({ serial: ha.peerSerial, assetId: null, hostname: null, role: "secondary" });
  }
  return { mode: ha.mode ?? "unknown", members };
}

function summarize(r: {
  id: string; assetId: string; imageId: string | null; platform: string; fromVersion: string | null; toVersion: string; engine: string;
  status: string; stage: string | null; progress: unknown; result: string | null; error: string | null; verifiedVersion: string | null;
  startedBy: string; startedAt: Date; finishedAt: Date | null; heartbeatAt: Date | null;
}): RunSummary {
  return {
    id: r.id, assetId: r.assetId, imageId: r.imageId, platform: r.platform, fromVersion: r.fromVersion, toVersion: r.toVersion,
    engine: r.engine, status: r.status, stage: r.stage, progress: (r.progress as FirmwareProgress | null) ?? null, result: r.result,
    error: r.error, verifiedVersion: r.verifiedVersion, startedBy: r.startedBy, startedAt: r.startedAt, finishedAt: r.finishedAt,
    heartbeatAt: r.heartbeatAt,
  };
}

function assetLabel(a: { hostname: string | null; ipAddress: string | null }): string | undefined {
  return a.hostname || a.ipAddress || undefined;
}

/** The gates that read the asset's STATE (not its images). Empty = clear to flash. */
export function healthBlockers(a: AssetRow): string[] {
  const out: string[] = [];
  if ((UNMONITORABLE_STATUSES as readonly string[]).includes(a.status)) out.push(`the asset is ${a.status}`);
  if (a.monitored && a.monitorStatus && ["down", "warning", "recovering"].includes(a.monitorStatus)) {
    out.push(`the device is ${a.monitorStatus} — an upgrade needs a device that is answering`);
  }
  if (a.dependencySuppressed) out.push("the device is behind a parent that is down (dependency-suppressed)");
  if (!a.ipAddress && !a.dnsName) out.push("the asset has no IP address to reach the web UI at");
  return out;
}

async function activeRunFor(assetId: string) {
  return prisma.firmwareUpgradeRun.findFirst({ where: { assetId, status: { in: [...ACTIVE_STATUSES] } }, orderBy: { startedAt: "desc" } });
}

async function lastRunFor(assetId: string) {
  return prisma.firmwareUpgradeRun.findFirst({ where: { assetId, status: { notIn: [...ACTIVE_STATUSES] } }, orderBy: { startedAt: "desc" } });
}

function reasonFor(c: UpgradeCandidates, a: AssetRow): { state: UpgradeAvailabilityState; reason: string } {
  switch (c.reason) {
    case "no-engine":
      return { state: "unsupported", reason: `No upgrade engine for ${a.manufacturer ?? "this manufacturer"} ${typeWord(a.assetType)} — images can be stored in the Repository but Polaris cannot apply them.` };
    case "no-serial":
      return { state: "no-serial", reason: "The asset has no usable serial number, so no image can be matched to its platform." };
    case "no-version":
      return { state: "no-version", reason: "The asset's firmware version is unknown; an upgrade is offered only forward from a known version." };
    case "no-images":
      return { state: "no-image", reason: `No firmware is in the Repository for ${a.manufacturer} ${typeWord(a.assetType)}.` };
    case "platform-unmatched":
      return { state: "no-image", reason: `The Repository holds ${a.manufacturer} images, but none for platform ${c.platform} (the first six characters of this device's serial).` };
    case "current":
      return { state: "up-to-date", reason: `No Repository image is newer than ${c.current ? formatFirmwareVersion(c.current) : a.osVersion}.` };
    default:
      return { state: "available", reason: "" };
  }
}

/**
 * Everything the asset card needs in one read: 3–4 indexed point queries, and
 * ZERO image queries when no engine exists for the device.
 */
export async function getUpgradeAvailability(assetId: string): Promise<UpgradeAvailability> {
  const a = await prisma.asset.findUnique({ where: { id: assetId }, select: ASSET_SELECT }) as AssetRow | null;
  if (!a) throw new AppError(404, "Asset not found");
  const candidates = await findUpgradeCandidates(a);
  const [active, last] = await Promise.all([activeRunFor(a.id), lastRunFor(a.id)]);
  const base: UpgradeAvailability = {
    state: "available",
    available: false,
    reason: null,
    engine: candidates.engine,
    platform: candidates.platform,
    current: a.osVersion,
    image: null,
    backupImage: null,
    credential: null,
    blockers: [],
    activeRun: active ? summarize(active) : null,
    lastRun: last ? summarize(last) : null,
    vsPrimary: null,
    primaryVersion: null,
  };
  // Rule 129: an HA cluster is one device to upgrade, started from its primary.
  const ha = haMemberOf(a);
  if (ha && ha.role === "secondary") {
    const peers = await clusterPeersOf(a, ha);
    const primary = peers.find((p) => (p.fortinetTopology as Record<string, unknown> | null)?.haRole === "primary") ?? null;
    const primaryRun = primary ? await activeRunFor(primary.id) : null;
    return {
      ...base,
      state: "cluster-member",
      reason: `This FortiGate is the secondary of an HA cluster, which is upgraded as one device from its primary${primary?.hostname ? ` (${primary.hostname})` : ""}. Both members reboot, this one first.`,
      clusterPrimary: primary ? { assetId: primary.id, hostname: primary.hostname } : null,
      activeRun: primaryRun ? summarize(primaryRun) : null,
    };
  }
  if (active) return { ...base, state: "running", reason: "A firmware upgrade is running on this device." };
  const haWhy = haRefusal(ha);
  if (haWhy) return { ...base, state: "unsupported", reason: `${capitalize(haWhy)}.` };
  if (ha) base.cluster = clusterInfo(a, ha, await clusterPeersOf(a, ha));
  if (candidates.reason !== "ok") {
    const r = reasonFor(candidates, a);
    if (r.state === "up-to-date") {
      // Nothing newer is offered — say whether that is because the device runs
      // the active image or is past it. One small read: primaries are at most
      // one per platform under a model node.
      const primaries = await loadPrimaryFirmwareImages();
      const vsPrimary = firmwareVsPrimary(a, primaries);
      const primary = vsPrimary ? primaryImageForAsset(a, primaries) : null;
      return { ...base, state: r.state, reason: r.reason, vsPrimary, primaryVersion: primary?.versionLabel ?? null };
    }
    return { ...base, state: r.state, reason: r.reason };
  }
  const primary = candidates.primary!;
  // The last run flashed exactly this version and succeeded, but discovery
  // has not rewritten osVersion yet — do not re-offer a flash that already
  // happened.
  if (last && last.status === "succeeded" && last.verifiedVersion && last.imageId === primary.id) {
    return { ...base, state: "pending-discovery", image: primary, reason: `The last run flashed ${primary.versionLabel} and the device confirmed it; the asset record catches up on its next poll (within about a minute for a FortiSwitch or FortiAP), or at the next discovery.` };
  }
  const credential = (await resolveFirmwareCredential(a, { revealSecrets: false })) as EffectiveBinding | null;
  const blockers = healthBlockers(a);
  if (!credential) {
    return { ...base, state: "no-credential", image: primary, backupImage: candidates.backup, blockers, reason: `${primary.versionLabel} is available, but ${noLoginPhrase(a)} (Server Settings → Repository).` };
  }
  if (blockers.length > 0) {
    return { ...base, state: "blocked", image: primary, backupImage: candidates.backup, credential, blockers, reason: `${primary.versionLabel} is available, but ${blockers[0]}.` };
  }
  return { ...base, state: "available", available: true, image: primary, backupImage: candidates.backup, credential, blockers };
}

/**
 * Live runs that must hold this device back: its own, any on a device above or
 * below it on the connection path, and any on its MCLAG peer. Active runs are
 * a tiny set (partial index), so this is one small read plus one path walk per
 * active run.
 */
async function topologyConflicts(a: AssetRow): Promise<string[]> {
  const others = await prisma.firmwareUpgradeRun.findMany({
    where: { status: { in: [...ACTIVE_STATUSES] }, assetId: { not: a.id } },
    select: { assetId: true, asset: { select: { hostname: true, ipAddress: true } } },
  });
  if (others.length === 0) return [];
  const otherIds = new Set(others.map((o) => o.assetId));
  const related = new Set<string>();
  const mine = await resolveConnectionPath(a.id).catch(() => null);
  for (const hop of mine?.hops ?? []) if (otherIds.has(hop.id)) related.add(hop.id);
  for (const o of others) {
    if (related.has(o.assetId)) continue;
    const theirs = await resolveConnectionPath(o.assetId).catch(() => null);
    if (theirs?.hops.some((h) => h.id === a.id)) related.add(o.assetId);
  }
  const peers = await prisma.assetMclagPeer.findMany({ where: { assetId: a.id, matchedAssetId: { not: null } }, select: { matchedAssetId: true } });
  for (const p of peers) if (p.matchedAssetId && otherIds.has(p.matchedAssetId)) related.add(p.matchedAssetId);
  return others.filter((o) => related.has(o.assetId)).map((o) => o.asset.hostname || o.asset.ipAddress || o.assetId);
}

/**
 * A 409 that will clear on its own: a live run on this device, or on one
 * above, below or paired with it. A click is answered with it like any other
 * refusal; a BOOKING that meets it waits and retries (business rule 93).
 */
export class FirmwareRunConflictError extends AppError {
  constructor(message: string) {
    super(409, message);
    this.name = "FirmwareRunConflictError";
  }
}

export interface StartUpgradeInput {
  assetId: string;
  /** The image the operator APPROVED by name — required. */
  imageId: string;
  actor: string;
  /**
   * The booking this start fires (business rule 93). Linked to the run before
   * the runner is scheduled, and its recipients are emailed when the run ends.
   */
  scheduleId?: string;
  /**
   * The group-upgrade member this start flashes (rule 122). Linked to the run
   * before the runner is scheduled; when the run ends the group executor is
   * told, so the next device starts without waiting for the job's tick.
   */
  groupMemberId?: string;
  /**
   * Who hears that this flash started (rule 93) — the card's "Email me" box
   * on a flash now, or a booking's recipients when the job fires it. Already
   * normalized by the caller. A click-to-run run's recipients also get its
   * outcome when it ends; a booked run's outcome is the booking's email.
   */
  notifyEmails?: string[];
  /**
   * The picker's spec behind `notifyEmails` and the email channels it goes out
   * on (operationNotifyService, 2026-11-09) — resolved again at each send.
   * Absent = `notifyEmails` alone, on the default channel.
   */
  notifyRecipients?: object | null;
  notifyChannelIds?: string[];
  /**
   * The operator's optional note (rule 93, 2026-12-11) — the dialog's Notes, or
   * the booking's when the job fires it. Normalized here; lands in the
   * firmware.upgrade_started Event.
   */
  note?: string | null;
  /** Tests: a fake device and short clocks. */
  overrides?: { scheme?: "https" | "http"; port?: number; timeouts?: Partial<FirmwareEngineTimeouts> };
}

/**
 * The gates that read the device and the Repository, but not the device's
 * live STATE: engine → address → platform → candidates → the approved image
 * must be the offered primary or its eligible backup. Shared by a start and by
 * a booking (rule 93), which takes these when it is made and all of
 * startFirmwareUpgrade's when it fires.
 */
async function approvedImageFor(a: AssetRow, imageId: string | undefined | null): Promise<{ engine: NonNullable<ReturnType<typeof engineFor>>; platform: string; approved: FirmwareImageRow }> {
  const engine = engineFor(a.manufacturer, a.assetType, a.serialNumber);
  if (!engine) throw new AppError(400, `No upgrade engine for ${a.manufacturer ?? "this manufacturer"} ${a.assetType} devices`);
  const haWhy = haRefusal(haMemberOf(a));
  if (haWhy) throw new AppError(400, `Cannot upgrade: ${haWhy}`);
  if (!a.ipAddress && !a.dnsName) throw new AppError(400, "The asset has no IP address to reach the web UI at");
  const platform = platformFromSerial(a.serialNumber);
  if (!platform) throw new AppError(400, "The asset has no usable serial number, so no image can be matched to its platform");

  const candidates = await findUpgradeCandidates(a);
  if (candidates.reason !== "ok" || !candidates.primary) {
    const r = reasonFor(candidates, a);
    throw new AppError(409, r.reason);
  }
  if (!imageId) throw new AppError(400, "imageId is required — approve the image to push");
  const approved = imageId === candidates.primary.id ? candidates.primary
    : candidates.backup && imageId === candidates.backup.id ? candidates.backup
    : null;
  if (!approved) {
    throw new AppError(400, `Image ${imageId} is not offered for this device — only the model's primary image (${candidates.primary.versionLabel})${candidates.backup ? ` or its backup (${candidates.backup.versionLabel})` : ""} can be pushed, and never a downgrade`);
  }
  return { engine, platform, approved };
}

/**
 * What a BOOKING checks when it is made (business rule 93): the image gates
 * and that a login is bound. Health and topology are deliberately not checked
 * — the device may be down now and fine at the booked time — they are taken
 * when the booking fires. Returned as `warnings` so the modal can say so.
 */
export async function checkSchedulableUpgrade(assetId: string, imageId: string): Promise<{ approved: FirmwareImageRow; fromVersion: string | null; warnings: string[] }> {
  const a = await prisma.asset.findUnique({ where: { id: assetId }, select: ASSET_SELECT }) as AssetRow | null;
  if (!a) throw new AppError(404, "Asset not found");
  const { approved } = await approvedImageFor(a, imageId);
  const credential = await resolveFirmwareCredential(a, { revealSecrets: false });
  if (!credential) throw new AppError(400, `${capitalize(noLoginPhrase(a))} — bind one under Server Settings → Repository`);
  return { approved, fromVersion: a.osVersion, warnings: healthBlockers(a) };
}

/** Why a device a group upgrade selected will not be flashed (rule 122). */
export type GroupDropKind = "current" | "no-image" | "unsupported" | "no-serial" | "no-version" | "ha-member" | "no-address" | "no-credential";

export type GroupCandidateAssessment =
  | { ok: true; image: FirmwareImageRow; fromVersion: string | null; warnings: string[] }
  | { ok: false; kind: GroupDropKind; reason: string };

/**
 * What a GROUP upgrade (rule 122) asks of each selected device, at booking and
 * again just before its flash: the booking gates (`checkSchedulableUpgrade`)
 * without throwing, targeting the model's PRIMARY image only — a group never
 * offers the backup. Health is a warning here; the executor takes it live.
 */
export async function assessGroupCandidate(a: AssetRow): Promise<GroupCandidateAssessment> {
  const engine = engineFor(a.manufacturer, a.assetType, a.serialNumber);
  if (!engine) return { ok: false, kind: "unsupported", reason: `No upgrade engine for ${a.manufacturer ?? "this manufacturer"} ${typeWord(a.assetType)}` };
  // Rule 129 upgrades a cluster on its own, from the primary's card; a group
  // (rule 122) does not take one yet (operator decision, 2026-10-23).
  if (haMemberOf(a)) return { ok: false, kind: "ha-member", reason: "The FortiGate is an HA cluster member — upgrade the cluster from its primary's Firmware card, not in a group" };
  if (!a.ipAddress && !a.dnsName) return { ok: false, kind: "no-address", reason: "The asset has no IP address to reach the web UI at" };
  const candidates = await findUpgradeCandidates(a);
  if (candidates.reason !== "ok" || !candidates.primary) {
    const r = reasonFor(candidates, a);
    const kind: GroupDropKind = r.state === "up-to-date" ? "current"
      : r.state === "no-serial" ? "no-serial"
      : r.state === "no-version" ? "no-version"
      : r.state === "unsupported" ? "unsupported"
      : "no-image";
    return { ok: false, kind, reason: r.reason };
  }
  const credential = await resolveFirmwareCredential(a, { revealSecrets: false });
  if (!credential) return { ok: false, kind: "no-credential", reason: `${capitalize(noLoginPhrase(a))} — bind one under Server Settings → Repository` };
  return { ok: true, image: candidates.primary, fromVersion: a.osVersion, warnings: healthBlockers(a) };
}

/**
 * Rule 112: record the device login a flash on this asset signs in with,
 * aimed at the asset's address — for a flash started now ("firmware.flash")
 * or booked for later (recorded when booked, by the person who booked it).
 * Nothing is recorded for the integration-token binding, which is not a
 * stored credential. Never throws.
 */
export async function recordFirmwareCredentialUse(assetId: string, actor: CredentialUseActor): Promise<void> {
  try {
    const a = await prisma.asset.findUnique({ where: { id: assetId }, select: ASSET_SELECT }) as AssetRow | null;
    if (!a) return;
    const cred = await resolveFirmwareCredential(a, { revealSecrets: false });
    if (!cred?.credentialId) return;
    await recordCredentialUse(actor, "firmware.flash", [{
      credentialId: cred.credentialId,
      destination: a.ipAddress || a.dnsName || a.hostname || "(no address)",
      assetId: a.id,
      assetName: assetLabel(a) ?? null,
    }]);
  } catch (err) {
    logger.warn({ err, assetId }, "firmware upgrade: could not record the credential use (rule 112)");
  }
}

export async function startFirmwareUpgrade(input: StartUpgradeInput): Promise<RunSummary> {
  // First, so a bad note is a 400 before anything is looked up or flashed.
  const note = normalizeOperationNote(input.note, "upgrade note");
  const a = await prisma.asset.findUnique({ where: { id: input.assetId }, select: ASSET_SELECT }) as AssetRow | null;
  if (!a) throw new AppError(404, "Asset not found");

  const { engine, platform, approved } = await approvedImageFor(a, input.imageId);
  // Rule 129: a primary that passed approvedImageFor upgrades its whole cluster.
  const ha = haMemberOf(a);
  const cluster = ha ? clusterInfo(a, ha, await clusterPeersOf(a, ha)) : null;

  const blockers = healthBlockers(a);
  if (blockers.length > 0) throw new AppError(409, `Cannot start: ${blockers.join("; ")}`);

  const cred = (await resolveFirmwareCredential(a, { revealSecrets: true })) as ResolvedFirmwareCredential | null;
  if (!cred) throw new AppError(400, `${capitalize(noLoginPhrase(a))} — bind one under Server Settings → Repository`);

  // Rule 122: while this device's group upgrade is running, only the group
  // flashes it — a click or a single-device booking would race its ordering.
  if (!input.groupMemberId) {
    const inGroup = await prisma.firmwareGroupMember.findFirst({
      where: { assetId: a.id, state: { in: ["planned", "waiting", "running"] }, group: { status: "running" } },
      select: { group: { select: { scheduledFor: true } } },
    });
    if (inGroup) throw new AppError(409, `This device is in a group firmware upgrade that is running now (scheduled for ${inGroup.group.scheduledFor.toISOString()}) — the group flashes it`);
  }

  if (await activeRunFor(a.id)) throw new FirmwareRunConflictError("A firmware upgrade is already running on this device");
  const conflicts = await topologyConflicts(a);
  if (conflicts.length > 0) {
    throw new FirmwareRunConflictError(`A firmware upgrade is running on ${conflicts.join(", ")}, which is above, below or paired with this device — wait for it to finish`);
  }

  const imagePath = resolveImagePath(`${approved.id}.out`);
  let size: number;
  try {
    size = (await stat(imagePath)).size;
  } catch {
    throw new AppError(409, `The image file for ${approved.versionLabel} is missing from disk — upload it again`);
  }

  let run;
  try {
    run = await prisma.firmwareUpgradeRun.create({
      data: {
        assetId: a.id,
        imageId: approved.id,
        platform,
        fromVersion: a.osVersion,
        toVersion: approved.versionLabel,
        engine: engine.kind,
        status: "queued",
        startedBy: input.actor,
        heartbeatAt: new Date(),
        notifyEmails: input.notifyEmails ?? [],
        ...(input.notifyRecipients ? { notifyRecipients: input.notifyRecipients } : {}),
        notifyChannelIds: input.notifyChannelIds ?? [],
        note,
      },
    });
  } catch (err: any) {
    if (err?.code === "P2002") throw new FirmwareRunConflictError("A firmware upgrade is already running on this device");
    throw err;
  }

  if (input.scheduleId) {
    await prisma.firmwareUpgradeSchedule.update({ where: { id: input.scheduleId }, data: { runId: run.id } })
      .catch((err) => logger.warn({ err, runId: run.id, scheduleId: input.scheduleId }, "firmware upgrade: could not link the run to its booking"));
  }
  if (input.groupMemberId) {
    await prisma.firmwareGroupMember.update({ where: { id: input.groupMemberId }, data: { runId: run.id, state: "running", startedAt: new Date(), detail: null } })
      .catch((err) => logger.warn({ err, runId: run.id, groupMemberId: input.groupMemberId }, "firmware upgrade: could not link the run to its group member"));
  }

  await logEvent({
    action: "firmware.upgrade_started",
    resourceType: "asset",
    resourceId: a.id,
    resourceName: assetLabel(a),
    actor: input.actor,
    level: "info",
    message: `${input.groupMemberId ? "Group firmware upgrade" : input.scheduleId ? "Scheduled firmware upgrade" : "Firmware upgrade"} started: ${a.osVersion ?? "unknown"} → ${approved.versionLabel} (${approved.role} image for ${approved.model}) via ${engine.label}, signing in with "${cred.credentialName}" (${cred.scope} binding)`
      + (cluster ? `. HA cluster (${cluster.mode}): every member reboots — ${cluster.members.map((m) => m.hostname ?? m.serial).join(", ")}` : "")
      + (note ? `. Note: ${note}` : ""),
    details: { runId: run.id, imageId: approved.id, platform, fromVersion: a.osVersion, toVersion: approved.versionLabel, engine: engine.kind, credentialId: cred.credentialId, credentialScope: cred.scope, imageRole: approved.role, scheduleId: input.scheduleId ?? null, groupMemberId: input.groupMemberId ?? null, cluster: cluster ?? null, note },
  });

  // Best-effort, like takeAgentHold: a hold failure must never be the reason a
  // flash does not run. The window it opens suppresses everything behind a
  // switch (rule 38), which is exactly what a reboot is about to do to them.
  // A cluster upgrade reboots EVERY member (rule 129), so each one Polaris
  // holds a record of is held for the whole run, not just the primary.
  const heldIds = [a.id, ...(cluster?.members ?? []).map((m) => m.assetId).filter((id): id is string => !!id && id !== a.id)];
  for (const assetId of heldIds) {
    try {
      await openMaintenanceHold({ assetId, kind: HOLD_KIND, actor: input.actor });
    } catch (err) {
      logger.warn({ err, assetId }, "Could not hold the asset in maintenance for the firmware upgrade");
    }
  }

  // Rule 93: "the upgrade has begun" — beside the runner, never in its way.
  const emailed = (input.notifyEmails?.length ?? 0) > 0;
  if (emailed) void notifyRunEmail("started", run.id);

  const live: LiveRun = { controller: new AbortController(), abort: null, done: Promise.resolve() };
  liveRuns.set(run.id, live);
  live.done = new Promise<void>((settled) => {
    setImmediate(() => {
      runUpgrade(run.id, a, approved, cred, imagePath, size, input.overrides, cluster, live)
        .catch((err) => {
          logger.error({ err, runId: run.id }, "Firmware upgrade runner crashed unexpectedly");
        })
        // A booked flash reports its outcome to the booking's recipients (rule
        // 93) — after the terminal row and Event are written, whatever they say.
        .finally(() => {
          liveRuns.delete(run.id);
          settled();
          if (input.scheduleId) void notifyScheduledRun(run.id);
          else if (emailed) void notifyRunEmail("finished", run.id);
          if (input.groupMemberId) void advanceGroupAfterRun(run.id);
        });
    });
  });
  return summarize(run);
}

/** Lazy for the same reason: the group service imports this one. */
async function advanceGroupAfterRun(runId: string): Promise<void> {
  try {
    const { advanceGroupForRun } = await import("./firmwareGroupService.js");
    await advanceGroupForRun(runId);
  } catch (err) {
    logger.warn({ err, runId }, "firmware upgrade: the group upgrade could not be advanced after the run (the next job tick will)");
  }
}

/** Lazy, like requestRediscover: the schedule service imports this one. */
async function notifyScheduledRun(runId: string): Promise<void> {
  try {
    const { notifyScheduledRunFinished } = await import("./firmwareScheduleService.js");
    await notifyScheduledRunFinished(runId);
  } catch (err) {
    logger.warn({ err, runId }, "firmware upgrade: the scheduled-run results email could not be sent");
  }
}

/** Lazy, like notifyScheduledRun: the run's own recipients (rule 93). */
async function notifyRunEmail(which: "started" | "finished", runId: string): Promise<void> {
  try {
    const svc = await import("./firmwareEmailService.js");
    await (which === "started" ? svc.notifyRunStarted(runId) : svc.notifyRunFinished(runId));
  } catch (err) {
    logger.warn({ err, runId, which }, "firmware upgrade: the run's email could not be sent");
  }
}

/** How long after a Polaris-run upgrade reboots a device its changed certificate is re-pinned automatically (rule 113(g)). */
const FIRMWARE_REPIN_WINDOW_MIN = 45;

/**
 * The stall watchdog's two limits, from the run's OWN timeouts: the whole
 * run's worst case (every phase back to back), and the longest a healthy run
 * goes without reporting anything (the longest single wait — the FortiSwitch
 * flash budget, a reboot, an upload). Each carries a margin of 5 min, or the
 * longest wait when that is shorter, so a run cut short by its own overrides
 * is judged on the same proportions.
 */
function stallLimits(t: FirmwareEngineTimeouts): { totalMs: number; quietMs: number; checkMs: number } {
  const upload = t.probeMs + t.transferMs + t.uploadAnswerMs + 4 * t.commandMs;
  const flashAndReboot = Math.max(t.switchUpgradeMs, t.rebootDownMs + t.rebootUpMs);
  const verify = t.verifyRetries * (t.verifyRetryDelayMs + t.commandMs) + t.clusterSettleMs;
  const recovery = t.recoveryWaitMs + t.recoveryPollMs;
  const longestWait = Math.max(t.transferMs, t.uploadAnswerMs, flashAndReboot, verify, recovery);
  const margin = Math.min(5 * 60_000, longestWait);
  const quietMs = longestWait + margin;
  return { totalMs: upload + flashAndReboot + verify + recovery + margin, quietMs, checkMs: Math.max(10, Math.min(30_000, Math.floor(quietMs / 4))) };
}

/** The most a terminal step waits on a database call before writing anyway. */
const TERMINAL_WAIT_MS = 10_000;

const STALLED = Symbol("stalled");

function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>((r) => { setTimeout(() => r(fallback), ms).unref?.(); })]);
}

async function runUpgrade(
  runId: string,
  a: AssetRow,
  image: FirmwareImageRow,
  cred: ResolvedFirmwareCredential,
  imagePath: string,
  imageSize: number,
  overrides?: StartUpgradeInput["overrides"],
  cluster?: ClusterInfo | null,
  live?: LiveRun,
): Promise<void> {
  const engine = engineByKind((await prisma.firmwareUpgradeRun.findUnique({ where: { id: runId }, select: { engine: true } }))?.engine ?? "");
  // The run's abort: an operator's (rule 138, via `live`) or the stall
  // watchdog's below — told apart by `stall`, never by the signal.
  const controller = live?.controller ?? new AbortController();
  const signal = controller.signal;
  const timeouts: FirmwareEngineTimeouts = { ...DEFAULT_FIRMWARE_TIMEOUTS, ...(cluster ? HA_CLUSTER_TIMEOUT_OVERRIDES : {}), ...(overrides?.timeouts ?? {}) };
  // Rule 113-adjacent: every wait in the engines is bounded now, but a run
  // that still stops reporting (a hung database write, a wait nobody bounded)
  // must not hold its device in maintenance forever. A restart is covered by
  // the boot sweep (failOrphanedFirmwareRuns); this covers a LIVE process.
  const limits = stallLimits(timeouts);
  let lastActivity = Date.now();
  let stall: { reason: string } | null = null;
  let resolveStall!: (v: typeof STALLED) => void;
  const stalled = new Promise<typeof STALLED>((r) => { resolveStall = r; });
  // Rule 129: every member's hold opened at start is released with the primary's.
  const memberIds = (cluster?.members ?? []).map((m) => m.assetId).filter((id): id is string => !!id && id !== a.id);
  const dropHolds = async () => {
    await dropHold(a.id);
    for (const id of memberIds) await dropHold(id);
  };
  const startedAt = Date.now();
  const log: Array<{ t: string; level: string; msg: string }> = [];
  let stage: FirmwareRunStage | null = null;
  let progress: FirmwareProgress | null = null;
  let dirty = false;
  let lastWrite = 0;
  let writing: Promise<void> | null = null;
  // The last "upload N%" the engine logged — on a FortiGate / FortiAP the
  // upload is the trigger, so 100 means the device has the image (rule 138).
  let uploadPct = 0;

  const push = (level: "info" | "warn" | "error", msg: string) => {
    const pct = /^upload(?: \(base64\))? (\d+)%$/.exec(msg);
    if (pct) uploadPct = Number(pct[1]);
    lastActivity = Date.now();
    log.push({ t: new Date().toISOString(), level, msg });
    if (log.length > LOG_CAP) log.splice(0, log.length - LOG_CAP);
    dirty = true;
  };
  const flush = async (force = false) => {
    if (!dirty && !force) return;
    if (!force && Date.now() - lastWrite < WRITE_THROTTLE_MS) return;
    if (writing) return;
    dirty = false;
    lastWrite = Date.now();
    writing = prisma.firmwareUpgradeRun.update({
      where: { id: runId },
      data: { status: "running", stage, progress: progress as object | undefined, log: log as object[], heartbeatAt: new Date() },
    }).then(() => undefined).catch((err) => logger.warn({ err, runId }, "firmware run progress write failed")).finally(() => { writing = null; });
    await writing;
  };
  const ticker = setInterval(() => { void flush(); }, WRITE_THROTTLE_MS);
  const watchdog = setInterval(() => {
    if (stall) return;
    const now = Date.now();
    const min = (ms: number) => Math.round(ms / 60_000);
    if (now - startedAt > limits.totalMs) {
      stall = { reason: `no result ${min(now - startedAt)} min after it started (its own budget is ${min(limits.totalMs)} min)` };
    } else if (now - lastActivity > limits.quietMs) {
      stall = { reason: `nothing reported for ${min(now - lastActivity)} min during ${stage ?? "start"}` };
    } else {
      return;
    }
    clearInterval(watchdog);
    controller.abort(); // tears down the engine's wait or request in flight
    resolveStall(STALLED);
  }, limits.checkMs);
  watchdog.unref?.();

  const finish = async (status: "succeeded" | "failed" | "unverified", result: string, extra: { error?: string; verifiedVersion?: string }) => {
    clearInterval(ticker);
    clearInterval(watchdog);
    // A progress write that never returned must not also swallow the terminal one.
    if (writing) await within(writing, TERMINAL_WAIT_MS, undefined);
    await prisma.firmwareUpgradeRun.update({
      where: { id: runId },
      data: { status, result, stage, progress: progress as object | undefined, log: log as object[], error: extra.error ?? null, verifiedVersion: extra.verifiedVersion ?? null, finishedAt: new Date(), heartbeatAt: new Date() },
    }).catch((err) => logger.error({ err, runId }, "firmware run terminal write failed"));
  };

  // Business rule 138: an Abort ends the run as `failed` / result `aborted`,
  // names who aborted it in the log, the error and its own Event, and
  // releases the hold at once — the operator asked Polaris to stop. When the
  // device had already been told to flash, every one of those says so.
  const finishAborted = async () => {
    const by = live?.abort?.actor ?? "unknown";
    const why = live?.abort?.reason ?? null;
    const at = stage ?? "start";
    const deviceFlashing = (stage !== null && DEVICE_FLASHING_STAGES.has(stage))
      || (stage === "staging" && engine?.kind !== "fortiswitch-https" && uploadPct >= 100);
    push("warn", `aborted by ${by} during ${at}${why ? ` — ${why}` : ""}`);
    if (deviceFlashing) push("warn", "the device had already been told to flash and carries on by itself — verify its version by hand");
    else push("info", "the device was not told to flash; it still runs its old firmware");
    await dropHolds();
    await finish("failed", "aborted", {
      error: `Aborted by ${by} during ${at}${why ? ` (${why})` : ""}${deviceFlashing ? " — the device may still be flashing; verify its version by hand" : ""}`,
    });
    await logEvent({
      action: "firmware.upgrade_aborted",
      resourceType: "asset",
      resourceId: a.id,
      resourceName: assetLabel(a),
      actor: by,
      level: "warning",
      message: `Firmware upgrade to ${image.versionLabel} aborted by ${by} during ${at}${why ? ` (${why})` : ""}`
        + (deviceFlashing ? " — the device had already been told to flash and may still be flashing" : " — the device was not flashed"),
      details: { runId, imageId: image.id, stage, abortedBy: by, reason: why, deviceMayBeFlashing: deviceFlashing, durationMs: Date.now() - startedAt },
    });
  };

  // The stall watchdog fired. The engine can no longer say how it went, so
  // the device's POLLED version decides: discovery / monitoring reading the
  // version this run was flashing (and not the one it started from) is the
  // device saying it took. Anything else fails, asking for a check by hand.
  // Prod 2026-12-17: a FortiSwitch upgraded while its run sat at "Writing
  // image 87%" for an hour, the General tab already reading 7.6.8.
  const finishStalled = async () => {
    const why = stall?.reason ?? "it stopped reporting";
    push("warn", `the run stopped: ${why} — Polaris stopped waiting on it`);
    const polled = await within(
      prisma.asset.findUnique({ where: { id: a.id }, select: { osVersion: true } }).then((r) => r?.osVersion ?? null).catch(() => null),
      TERMINAL_WAIT_MS,
      null,
    );
    const target = image.version;
    const v = parseFirmwareVersion(polled);
    const from = parseFirmwareVersion(a.osVersion);
    // compareFirmwareVersions skips a component either side lacks, so a bare
    // "7" would match anything — demand a patch or build, and a real change.
    const confirmed = !!v && !!target && (v.patch !== undefined || v.build !== undefined)
      && compareFirmwareVersions(v, target) === 0
      && !(from && compareFirmwareVersions(from, target) === 0);
    const durationMs = Date.now() - startedAt;
    await dropHolds();
    if (confirmed) {
      push("info", `monitoring reads ${polled}, the version this run was flashing — recorded as upgraded`);
      await finish("succeeded", "upgraded", { verifiedVersion: polled! });
      await logEvent({
        action: "firmware.upgrade_succeeded",
        resourceType: "asset",
        resourceId: a.id,
        resourceName: assetLabel(a),
        actor: "system:firmware",
        level: "info",
        message: `Firmware upgrade finished: the run stopped reporting (${why}), and monitoring reads ${polled} (was ${a.osVersion ?? "unknown"})`,
        details: { runId, imageId: image.id, result: "upgraded", verifiedVersion: polled, verifiedBy: "monitoring", stalled: true, lastStage: stage, durationMs },
      });
      return;
    }
    const error = `The run stopped (${why}); monitoring reads ${polled ?? "no version"}, not ${image.versionLabel} — verify the device by hand`;
    push("error", error);
    await finish("failed", "failed", { error });
    await logEvent({
      action: "firmware.upgrade_failed",
      resourceType: "asset",
      resourceId: a.id,
      resourceName: assetLabel(a),
      actor: "system:firmware",
      level: "warning",
      message: `Firmware upgrade failed at ${stage ?? "start"}: ${error}`,
      details: { runId, imageId: image.id, stage, error, polledVersion: polled, stalled: true, durationMs },
    });
  };

  try {
    push("info", `run started on ${a.hostname ?? a.ipAddress ?? a.id}: ${a.osVersion ?? "unknown"} → ${image.versionLabel} (${image.filename}, ${imageSize} bytes)`);
    await flush(true);
    if (!engine) throw new AppError(500, "engine vanished");
    const ctx: FirmwareEngineContext = {
      host: a.ipAddress || a.dnsName!,
      port: overrides?.port ?? cred.port,
      scheme: overrides?.scheme ?? "https",
      credential: { username: cred.username, password: cred.password },
      // A FortiGate token binding (rule 87): never logged, never in an Event.
      ...(cred.bearerToken ? { bearerToken: cred.bearerToken } : {}),
      verifyTls: cred.verifyTls === true,
      imagePath,
      imageSize,
      image: { platform: image.platform ?? "", versionLabel: image.versionLabel, version: image.version ?? { major: 0 } },
      expectedSerial: a.serialNumber,
      ...(cluster ? { cluster: { mode: cluster.mode, memberSerials: cluster.members.map((m) => m.serial).filter(Boolean) } } : {}),
      timeouts,
      onStage: (s) => {
        stage = s;
        push("info", `stage: ${s}`);
        // Rule 113(g): a firmware upgrade may regenerate the device's
        // certificate. From the reboot on, every changed certificate it
        // presents inside the window — to this engine's own verification, or
        // to the monitoring and REST polls after — is re-pinned on its pins
        // (the web UI port and FortiOS REST on 443); a gate may present more
        // than one while it boots. Only Polaris's
        // own upgrade opens this window; any other certificate change still
        // needs a person.
        if (s === "rebooting") {
          const host = a.ipAddress || a.dnsName;
          if (host) {
            const ports = [...new Set([Number(overrides?.port ?? cred.port) || 443, 443])];
            void import("./tlsCertPinService.js")
              .then(({ allowRepin }) => allowRepin(host, ports, FIRMWARE_REPIN_WINDOW_MIN, "system:firmware-upgrade"))
              .catch((err) => logger.warn({ err, runId }, "could not open the TLS re-pin window for the upgraded device"));
          }
        }
      },
      onProgress: (p) => { progress = p; dirty = true; lastActivity = Date.now(); },
      onLog: push,
      signal,
    };
    // Raced with the watchdog: an engine parked in a wait that ignores the
    // abort must not keep the run open. Its late settle is swallowed.
    const engineRun = engine.run(ctx);
    engineRun.catch(() => undefined);
    const res = await Promise.race([engineRun, stalled]);
    if (res === STALLED || stall) {
      await finishStalled();
      return;
    }
    if (signal.aborted) {
      await finishAborted();
      return;
    }

    // The engine proved the device back over its WEB UI; Polaris monitors it
    // over SNMP / ICMP / its own collectors, which routinely come up minutes
    // later (a FortiAP's HTTPS answered while its SNMP agent was still silent,
    // and the misses landed just outside the window). So a run that reached
    // the reboot keeps the hold open until the device's own monitoring probe
    // answers — bounded, so a device that never does is not silenced forever.
    // A FAILED run releases at once: a flash that went wrong is an incident.
    if (res.outcome === "upgraded" || res.outcome === "unverified") {
      const waited = holdUntilMonitorAnswers(a.id, HOLD_KIND, ctx.timeouts, {
        onWaiting: () => { stage = "recovering"; },
        push,
        flush,
        signal,
      });
      waited.catch(() => undefined);
      await Promise.race([waited, stalled]);
      if (stall) {
        await finishStalled();
        return;
      }
      if (signal.aborted) {
        await finishAborted();
        return;
      }
    }
    const durationMs = Date.now() - startedAt;

    // Release BEFORE the terminal Event so a covering automation can see the
    // failure (the rule-80a ordering agentInstallService.failUpgrade uses).
    await dropHolds();

    if (res.outcome === "upgraded" || res.outcome === "already-current") {
      push("info", res.outcome === "upgraded" ? `upgraded; device reports ${res.verifiedVersion}` : `already current (${res.verifiedVersion})`);
      await finish("succeeded", res.outcome, { verifiedVersion: res.verifiedVersion });
      await logEvent({
        action: "firmware.upgrade_succeeded",
        resourceType: "asset",
        resourceId: a.id,
        resourceName: assetLabel(a),
        actor: "system:firmware",
        level: "info",
        message: res.outcome === "upgraded"
          ? `Firmware upgrade finished: the device reports ${res.verifiedVersion} (was ${a.osVersion ?? "unknown"}, ${Math.round(durationMs / 1000)} s)`
          : `Firmware upgrade skipped: the device already runs ${res.verifiedVersion}`,
        details: { runId, imageId: image.id, result: res.outcome, verifiedVersion: res.verifiedVersion, durationMs },
      });
      if (res.outcome === "upgraded") void requestRediscover(a.id);
      return;
    }
    if (res.outcome === "unverified") {
      push("warn", res.error ?? "unverified");
      await finish("unverified", "unverified", { error: res.error, verifiedVersion: res.verifiedVersion });
      await logEvent({
        action: "firmware.upgrade_unverified",
        resourceType: "asset",
        resourceId: a.id,
        resourceName: assetLabel(a),
        actor: "system:firmware",
        level: "warning",
        message: `Firmware upgrade unverified: ${res.error ?? "the device came back but its version could not be confirmed"} — check the device`,
        details: { runId, imageId: image.id, lastStage: stage, verifiedVersion: res.verifiedVersion ?? null, durationMs },
      });
      return;
    }
    push("error", res.error ?? "failed");
    await finish("failed", "failed", { error: res.error });
    await logEvent({
      action: "firmware.upgrade_failed",
      resourceType: "asset",
      resourceId: a.id,
      resourceName: assetLabel(a),
      actor: "system:firmware",
      level: "warning",
      message: `Firmware upgrade failed at ${stage ?? "start"}: ${res.error ?? "unknown error"}`,
      details: { runId, imageId: image.id, stage, error: res.error ?? null, durationMs },
    });
  } catch (err) {
    if (stall) {
      await finishStalled();
      return;
    }
    if (signal.aborted) {
      await finishAborted();
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    push("error", `runner error: ${msg}`);
    await dropHolds();
    await finish("failed", "failed", { error: msg });
    await logEvent({
      action: "firmware.upgrade_failed",
      resourceType: "asset",
      resourceId: a.id,
      resourceName: assetLabel(a),
      actor: "system:firmware",
      level: "warning",
      message: `Firmware upgrade failed at ${stage ?? "start"}: ${msg}`,
      details: { runId, imageId: image.id, stage, error: msg },
    });
  }
}

// The recovery wait (keep the hold until Polaris's own monitoring answers) is
// shared with the reboot runner — services/holdRecoveryWait.ts.

async function dropHold(assetId: string): Promise<void> {
  try {
    await releaseMaintenanceHold({ assetId, kind: HOLD_KIND });
  } catch (err) {
    logger.warn({ err, assetId }, "Could not release the firmware maintenance hold (it will expire on its own)");
  }
}

/**
 * Ask discovery to re-read the device so projection records the new version
 * and `logDiscoveryAssetUpdated` emits the firmware-changed Event. Best
 * effort: a device that no discovery owns simply keeps its old osVersion
 * until something else reads it, and the run row says what the device said.
 */
async function requestRediscover(assetId: string): Promise<void> {
  try {
    const { resolveDiscoveryScopeForAsset } = await import("./discovery/assetDiscoveryScope.js");
    const { triggerDiscovery } = await import("./discovery/discoveryEngine.js");
    const resolution = await resolveDiscoveryScopeForAsset(assetId);
    if (!resolution.ok) {
      logger.info({ assetId, reason: resolution.reason }, "firmware upgrade: no discovery to refresh the asset's version with");
      return;
    }
    const { integration, scope, deviceName } = resolution.resolved;
    const started = scope
      ? await triggerDiscovery(integration.id, "system:firmware", { scope, scopeLabel: deviceName })
      : await triggerDiscovery(integration.id, "system:firmware");
    if (!started) logger.info({ assetId }, "firmware upgrade: a discovery is already running; the version will land when it does");
  } catch (err) {
    logger.warn({ err, assetId }, "firmware upgrade: scoped rediscover could not be started");
  }
}

// ─── Reads ────────────────────────────────────────────────────────────────────

export async function getRun(id: string): Promise<RunSummary & { log: Array<{ t: string; level: string; msg: string }>; asset: { hostname: string | null; ipAddress: string | null; model: string | null } }> {
  const r = await prisma.firmwareUpgradeRun.findUnique({ where: { id }, include: { asset: { select: { hostname: true, ipAddress: true, model: true } } } });
  if (!r) throw new AppError(404, "Firmware upgrade run not found");
  return { ...summarize(r), log: (r.log as Array<{ t: string; level: string; msg: string }>) ?? [], asset: r.asset };
}

/**
 * One run, only if it belongs to `assetId` — the asset card's read, gated at
 * `assets:read`. A run of another asset answers the same 404 as a missing one,
 * so the id is not a way to read runs the caller was not shown.
 */
export async function getRunForAsset(assetId: string, runId: string): ReturnType<typeof getRun> {
  const run = await getRun(runId);
  if (run.assetId !== assetId) throw new AppError(404, "Firmware upgrade run not found");
  return run;
}

export async function listRunsForAsset(assetId: string, limit = 20): Promise<RunSummary[]> {
  const rows = await prisma.firmwareUpgradeRun.findMany({ where: { assetId }, orderBy: { startedAt: "desc" }, take: Math.min(Math.max(limit, 1), 100) });
  return rows.map(summarize);
}

/** A live run as the nav bar's operations panel shows it (rule 138). */
export interface ActiveFirmwareRun {
  id: string;
  assetId: string;
  assetName: string;
  toVersion: string;
  stage: string | null;
  /** The flash's own percent, when the device reports one (FortiSwitch). */
  progress: FirmwareProgress | null;
  startedBy: string;
  startedAt: Date;
  /** Set once an Abort has been asked for and the runner has not yet settled. */
  abortRequestedBy: string | null;
}

/**
 * Every queued / running flash, oldest first — the nav bar polls this beside
 * the running discoveries. Indexed on `status`; a fleet of 2000 has a
 * handful of live runs at most, and `log` (up to 500 lines) is never read.
 */
export async function listActiveFirmwareRuns(): Promise<ActiveFirmwareRun[]> {
  const rows = await prisma.firmwareUpgradeRun.findMany({
    where: { status: { in: [...ACTIVE_STATUSES] } },
    orderBy: { startedAt: "asc" },
    select: { id: true, assetId: true, toVersion: true, stage: true, progress: true, startedBy: true, startedAt: true, asset: { select: { hostname: true, ipAddress: true } } },
  });
  return rows.map((r) => ({
    id: r.id,
    assetId: r.assetId,
    assetName: assetLabel(r.asset) ?? r.assetId,
    toVersion: r.toVersion,
    stage: r.stage,
    progress: (r.progress as FirmwareProgress | null) ?? null,
    startedBy: r.startedBy,
    startedAt: r.startedAt,
    abortRequestedBy: liveRuns.get(r.id)?.abort?.actor ?? null,
  }));
}

/**
 * Business rule 138: stop a live flash. Fires the runner's abort — which
 * ends the engine's wait or tears down its request in flight — and waits (up
 * to ABORT_SETTLE_MS) for the runner to write the terminal row, so the caller
 * — the nav bar, or the updater about to restart Polaris — answers with the
 * run as it ended. A run with no runner in this process (a restart orphaned
 * it) is closed here with the same wording. `assetId`, when given, must own
 * the run (404 otherwise, as `getRunForAsset`).
 */
export async function abortFirmwareRun(runId: string, actor: string, opts: { assetId?: string; reason?: string } = {}): Promise<RunSummary> {
  const row = await prisma.firmwareUpgradeRun.findUnique({ where: { id: runId }, include: { asset: { select: { hostname: true, ipAddress: true } } } });
  if (!row || (opts.assetId && row.assetId !== opts.assetId)) throw new AppError(404, "Firmware upgrade run not found");
  if (!(ACTIVE_STATUSES as readonly string[]).includes(row.status)) throw new AppError(409, `This firmware upgrade has already ended (${row.status})`);
  const reason = opts.reason?.trim() || null;

  const live = liveRuns.get(runId);
  if (live) {
    if (!live.abort) {
      live.abort = { actor, reason };
      live.controller.abort();
    }
    const settledInTime = await Promise.race([
      live.done.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), ABORT_SETTLE_MS).unref()),
    ]);
    if (!settledInTime) logger.warn({ runId }, "firmware abort: the runner had not settled when the abort answered");
    return summarize(await prisma.firmwareUpgradeRun.findUniqueOrThrow({ where: { id: runId } }));
  }

  // No runner here: nothing to stop, only a row to close.
  const at = row.stage ?? "start";
  const line = { t: new Date().toISOString(), level: "warn", msg: `aborted by ${actor} during ${at}${reason ? ` — ${reason}` : ""} (no runner was driving this run)` };
  const msg = `Aborted by ${actor} during ${at}${reason ? ` (${reason})` : ""} — no runner was driving this run; verify the device's version by hand`;
  const log = [...((row.log as unknown[]) ?? []), line].slice(-LOG_CAP);
  const updated = await prisma.firmwareUpgradeRun.update({
    where: { id: runId },
    data: { status: "failed", result: "aborted", error: msg, log: log as object[], finishedAt: new Date() },
  });
  await dropHold(row.assetId);
  await logEvent({
    action: "firmware.upgrade_aborted",
    resourceType: "asset",
    resourceId: row.assetId,
    resourceName: assetLabel(row.asset),
    actor,
    level: "warning",
    message: `Firmware upgrade to ${row.toVersion} aborted by ${actor} during ${at}${reason ? ` (${reason})` : ""} — no runner was driving it`,
    details: { runId, stage: row.stage, abortedBy: actor, reason, orphaned: true },
  });
  await notifyScheduledRun(runId);
  return summarize(updated);
}

/**
 * Abort every live flash — what the in-app updater and Restart do when the
 * operator chose "abort and continue" (rule 138). Parallel: each abort waits
 * for its own runner, and the restart that follows should not wait for them
 * one at a time. Returns what was aborted.
 */
export async function abortAllFirmwareRuns(actor: string, reason: string): Promise<RunSummary[]> {
  const active = await prisma.firmwareUpgradeRun.findMany({ where: { status: { in: [...ACTIVE_STATUSES] } }, select: { id: true } });
  const results = await Promise.allSettled(active.map((r) => abortFirmwareRun(r.id, actor, { reason })));
  return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}

/**
 * At web-process boot: a run this process was driving when it died can never
 * finish. Mark it failed and release its hold; the device may still be
 * flashing, and the message says to verify by hand.
 */
export async function failOrphanedFirmwareRuns(): Promise<number> {
  const orphans = await prisma.firmwareUpgradeRun.findMany({ where: { status: { in: [...ACTIVE_STATUSES] } }, select: { id: true, assetId: true, toVersion: true, asset: { select: { hostname: true, ipAddress: true } } } });
  for (const o of orphans) {
    const msg = "Polaris restarted during the upgrade; the device may still be flashing — verify its version by hand";
    await prisma.firmwareUpgradeRun.update({ where: { id: o.id }, data: { status: "failed", result: "failed", error: msg, finishedAt: new Date() } }).catch(() => undefined);
    await dropHold(o.assetId);
    await logEvent({
      action: "firmware.upgrade_failed",
      resourceType: "asset",
      resourceId: o.assetId,
      resourceName: assetLabel(o.asset),
      actor: "system:firmware",
      level: "warning",
      message: `Firmware upgrade to ${o.toVersion} orphaned: ${msg}`,
      details: { runId: o.id, orphaned: true },
    });
    // A booked run's recipients hear about the orphan too (rule 93); a run
    // nobody booked has no booking and this is a no-op.
    await notifyScheduledRun(o.id);
    // …and a flash started now with recipients hears it too (a no-op otherwise).
    await notifyRunEmail("finished", o.id);
  }
  return orphans.length;
}
