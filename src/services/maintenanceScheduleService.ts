/**
 * src/services/maintenanceScheduleService.ts
 *
 * Maintenance schedules: operator-defined windows during which matched
 * monitored assets are put into maintenance mode — `Asset.status` is flipped
 * to "maintenance" (prior status parked in `maintenanceReturnStatus`, restored
 * on exit), which stops all server-driven polling (the monitor candidate
 * queries exclude it), makes the asset count as "down" for child dependency
 * suppression, and silences notifications.
 *
 * State model: one open `AssetMaintenanceWindow` row per (asset, schedule)
 * while that schedule holds the asset in maintenance. Open rows are the
 * source of truth — an asset is "in maintenance" iff it has ≥1 open row, it
 * enters when it gains its first and exits when it loses its last, and a
 * restart recovers for free (the first reconcile tick re-derives everything
 * from open rows + `maintenanceReturnStatus`). Closed rows are kept as
 * history for the chart maintenance bands.
 *
 * `reconcileMaintenance()` runs every 30s from src/jobs/maintenanceScheduler.ts
 * and inline after every schedule mutation (so an ad-hoc "enter maintenance
 * now" takes effect immediately). Targets = union(device-filter matches,
 * explicit assetIds) ∩ monitored=true. The filter is the shared condition tree
 * (`assetCondition`, resolved by deviceFilterService — the automation wizard's
 * Devices-step filter); a legacy flat `criteria` row still resolves through
 * the tagAssignmentService engine until migrateMaintenanceFilterShape folds it
 * forward (or forever, when it uses `integration` / `source`, which the tree
 * cannot express).
 *
 * Operator interplay: an operator PUT that moves status off "maintenance"
 * while windows are open goes through `operatorReleaseAsset()` (called from
 * the assets route BEFORE the write) — the operator wins, and the
 * `endReason: "operator"` rows suppress re-entry for the current occurrence
 * of each schedule. A SYSTEM writer that clobbers status mid-window (a
 * discovery path not yet guarded) is self-healed: the reconcile re-flips to
 * "maintenance" and absorbs the clobbered value into `maintenanceReturnStatus`
 * so exit restores what the system writer wanted.
 *
 * Deletion-at-source is the one system signal that OUTRANKS the window:
 * `releaseAssetsForDecommission()` (called by the discovery decommission
 * sweeps) force-closes the windows and decommissions the asset outright —
 * see its doc comment for why roster absence is not a reachability signal.
 *
 * HOLDS (business rule 80). A schedule is not the only thing that can hold an
 * asset in maintenance: `MaintenanceHold` rows say "Polaris is doing something
 * to this device right now" — today an agent upgrade / reinstall / uninstall,
 * each of which stops the agent service and would otherwise fire the
 * `agent.disconnected` automation about downtime the operator asked for. A
 * hold is a HOLDER, exactly like a schedule: `runReconcile` diffs open windows
 * against live holds the same way it diffs them against in-window schedules, so
 * a hold enters through the one path that parks the status, writes
 * `maintenance.entered` and sweeps live alerts. Two differences: a hold is
 * opened and released by code rather than by the clock (`openMaintenanceHold` /
 * `releaseMaintenanceHold`), and it carries `expiresAt` — a held asset is not
 * being watched, so a release that never runs must not be able to strand one.
 *
 * PATH CHECKS (business rule 135). A schedule may target path checks
 * (`pathCheckIds`) instead of assets — never both. Its windows live in
 * `PathCheckMaintenanceWindow`, diffed by `reconcilePathCheckWindows` in the
 * same tick and on the same rules (open rows are the truth, operator release
 * holds for the current occurrence, a spent ad-hoc deletes itself). A check in
 * maintenance is not shipped to agents (`pathCheckService.agentConfigChecks`)
 * nor run by the server (`serverCheckDefinitions`), and the engine freezes its
 * alerts — no asset status is touched, a path check has none.
 */

import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { logEvent, logEventsBatch } from "./eventLogService.js";
import { publishConfigRefresh } from "./agentCommandWake.js";
import {
  normalizeCriteria,
  normalizeTagCondition,
  resolveMatchingAssetIds,
  type TagCriteria,
} from "./tagAssignmentService.js";
import { resolveDeviceFilterAssetIds, resolveDeviceFilterAssetIdsMany } from "./deviceFilterService.js";
import {
  conditionFields,
  DEVICE_FILTER_FIELD_OPS,
  deviceFilterConditionSchema,
  scopeConditionStats,
  type ScopeConditionGroup,
} from "./notificationTypes/scopeConditions.js";
import { criteriaToCondition } from "../utils/criteriaToCondition.js";
import {
  validateScheduleShape,
  resolveStartNow,
  isInWindow,
  currentWindow,
  nextWindow,
  expandOccurrences,
  formatLocalIsoMinute,
  parseLocalDay,
  type MaintenanceScheduleShape,
} from "../utils/maintenanceRecurrence.js";

const SYSTEM_ACTOR = "system:maintenance";
const PREVIEW_CAP = 50;
/** Closed window rows older than this are pruned by the reconcile tick. */
const HISTORY_RETENTION_DAYS = 400;

// ─── Holds ───────────────────────────────────────────────────────────────────

/**
 * What Polaris can hold an asset in maintenance FOR — every operation Polaris
 * performs that takes the asset down. The agent kinds stop the agent service
 * on the host, which drops the WebSocket and writes `agent.disconnected`; the
 * firmware and workload kinds take the device itself down.
 *
 * A first install is deliberately absent: there is no agent yet to disconnect,
 * and a hold would only silence alerts that are still telling the truth about
 * the host while the install runs. So is a retry of a failed install, for the
 * same reason.
 */
export const MAINTENANCE_HOLD_KINDS = {
  "agent-upgrade":    "Polaris Agent upgrade",
  "agent-reinstall":  "Polaris Agent reinstall",
  "agent-uninstall":  "Polaris Agent uninstall",
  // A firmware flash on a switch or access point (business rule 87): the
  // device reboots, and everything behind a switch goes dark with it — a hold
  // window has no schedule row, so it suppresses dependents (rule 38).
  "firmware-upgrade": "Firmware upgrade",
  // An operator restarting or updating a VM / container on an Unraid or
  // TrueNAS host from Polaris (business rule 94). No agent is involved — the
  // workload itself goes dark for the length of the platform call.
  "workload-restart": "Workload restart",
  "workload-update":  "Workload update",
  // An operator rebooting a FortiGate, FortiSwitch, FortiAP or agent host from
  // Polaris (business rule 115): taken when the run starts, just before the reboot is sent (a booking takes
  // nothing until it fires), released once the device's own monitoring answers
  // again — or, for an agent host, when the agent reattaches.
  "device-reboot":    "Reboot",
} as const;

export type MaintenanceHoldKind = keyof typeof MAINTENANCE_HOLD_KINDS;

/**
 * How long a hold may keep an asset out of monitoring before the reconcile
 * closes it on its own.
 *
 * Sized against the operation, not against the alert: a Windows upgrade over
 * WinRM on a slow link is minutes, a reinstall re-pushes the binary and
 * re-enrolls. The cap exists for the paths where nothing releases the hold —
 * the process died between the update and the release, the host never came
 * back — and the cost of it being too generous is an alert that fires late,
 * while the cost of no cap at all is an asset nobody is watching and no trace
 * of why.
 */
const HOLD_TTL_MINUTES: Record<MaintenanceHoldKind, number> = {
  "agent-upgrade":    20,
  "agent-reinstall":  30,
  "agent-uninstall":  20,
  // A FortiSwitch flash is ~15 min (erase, write, verify) and the reboot up
  // to another 15 before the UI answers again; verify retries ride after.
  "firmware-upgrade": 45,
  // A restart is seconds to a minute; an image pull + recreate (or a TrueNAS
  // App upgrade with its own migrations) can run to many minutes.
  "workload-restart": 10,
  "workload-update":  30,
  // A FortiGate is back in 2–5 min, a Windows host applying updates on the way
  // down can take much longer; the run's own wait extends the hold while it
  // watches, so this is only the cap for a run nothing is watching any more.
  "device-reboot":    20,
};

/** Exposed for the tests that pin each kind's cap. */
export function holdTtlMinutes(kind: MaintenanceHoldKind): number {
  return HOLD_TTL_MINUTES[kind];
}

// ─── Input validation ────────────────────────────────────────────────────────

export interface MaintenanceScheduleInput {
  name: string;
  enabled?: boolean;
  /** The device filter: the shared condition tree. Wins over `criteria` when
   *  both are sent; null / an empty tree = no filter. */
  assetCondition?: unknown;
  /** LEGACY flat filter, still accepted from API callers — folded forward
   *  into the tree on write whenever the tree can express it. */
  criteria?: unknown;
  assetIds?: string[];
  /** Path checks to pause (business rule 135) — exclusive with the filter / assetIds. */
  pathCheckIds?: string[];
  // Optional at the type level (z.unknown() infers optional); normalizeInput
  // rejects a missing/invalid shape with a 400.
  schedule?: unknown;
  /** In-window assets count as DOWN for child dependency suppression. Default true. */
  suppressChildren?: boolean;
}

interface NormalizedInput {
  name: string;
  enabled: boolean;
  filter: MaintenanceFilter;
  assetIds: string[];
  pathCheckIds: string[];
  schedule: MaintenanceScheduleShape;
  suppressChildren: boolean;
}

// ─── Device filter ───────────────────────────────────────────────────────────

/**
 * A schedule's device filter in whichever shape its row carries. The tree
 * (`assetCondition`) is the live shape — the same nested AND/OR filter the
 * automation wizard's Devices step builds. `criteria` is set only on a row
 * whose legacy flat blob uses a rule the tree cannot express (`integration` /
 * `source`), which keeps matching through the flat predicate rather than
 * being silently widened or narrowed. A legacy blob the tree CAN express is
 * folded on read, so every reader answers identically before and after
 * migrateMaintenanceFilterShape persists the fold. `tagFilterOf` is the twin.
 */
export interface MaintenanceFilter {
  condition: ScopeConditionGroup | null;
  criteria: TagCriteria | null;
}

const NO_FILTER: MaintenanceFilter = { condition: null, criteria: null };

/**
 * Maintenance itself flips status, so a status rule would make membership
 * oscillate (asset enters → status becomes "maintenance" → rule stops
 * matching → asset exits → …). Refused in both shapes.
 */
const STATUS_FILTER_MESSAGE = "A maintenance filter cannot use status";

/** The maintenance builder's vocabulary: the DEVICE_FILTER fields (the
 *  address book's and the tag registry's) minus `status` — see above. Served
 *  by GET /maintenance-schedules/filter-schema so the builder never offers a
 *  field the save would refuse. */
export const MAINTENANCE_FILTER_FIELD_OPS: Record<string, readonly string[]> = Object.fromEntries(
  Object.entries(DEVICE_FILTER_FIELD_OPS).filter(([field]) => field !== "status"),
);

/** Re-validate a STORED tree on read: one that no longer validates (a
 *  vocabulary change since it was written) drops to "no filter" with a warning
 *  instead of throwing — one bad row must not wedge the reconcile tick. */
function storedCondition(raw: unknown): ScopeConditionGroup | null {
  if (raw == null) return null;
  const parsed = deviceFilterConditionSchema.safeParse(raw);
  if (!parsed.success) {
    logger.warn({ issue: parsed.error.issues[0]?.message }, "maintenance: stored device filter no longer validates — ignoring it");
    return null;
  }
  return scopeConditionStats(parsed.data).rules === 0 ? null : parsed.data;
}

export function maintenanceFilterOf(row: { assetCondition?: unknown; criteria?: unknown }): MaintenanceFilter {
  const stored = storedCondition(row.assetCondition);
  if (stored) return { condition: stored, criteria: null };
  let criteria: TagCriteria | null = null;
  try { criteria = normalizeCriteria(row.criteria ?? null); } catch { criteria = null; }
  if (!criteria) return NO_FILTER;
  const { condition, unconvertible } = criteriaToCondition(criteria);
  return unconvertible.length > 0
    ? { condition: null, criteria }
    : { condition: condition as ScopeConditionGroup | null, criteria: null };
}

/**
 * One schedule's filter as the builder reads it (the `tagFilterView` twin):
 * what to EDIT — the stored tree, else the fold of a legacy blob, so an
 * un-migrated schedule opens with its rules rather than looking unfiltered
 * (the next save would then clear a live filter) — and the legacy fields the
 * builder cannot show, non-empty only on a stuck row.
 */
export interface MaintenanceFilterView {
  assetConditionEffective: ScopeConditionGroup | null;
  assetFilterUnconvertible: string[];
}

export function maintenanceFilterView(row: { assetCondition?: unknown; criteria?: unknown }): MaintenanceFilterView {
  const f = maintenanceFilterOf(row);
  if (f.condition) return { assetConditionEffective: f.condition, assetFilterUnconvertible: [] };
  if (!f.criteria) return { assetConditionEffective: null, assetFilterUnconvertible: [] };
  return { assetConditionEffective: null, assetFilterUnconvertible: criteriaToCondition(f.criteria).unconvertible };
}

function hasFilter(f: MaintenanceFilter): boolean {
  return f.condition != null || f.criteria != null;
}

/**
 * A POSTED filter. `assetCondition` wins when present (an explicit null
 * clears the filter); otherwise a legacy `criteria` is folded forward, so a
 * new write stores the tree whenever the tree can say it. Empty trees collapse
 * to null — `and([])` would otherwise put the whole monitored fleet into
 * maintenance.
 */
function normalizeFilterInput(input: { assetCondition?: unknown; criteria?: unknown }): MaintenanceFilter {
  if (input.assetCondition !== undefined) {
    const cond = normalizeTagCondition(input.assetCondition);
    if (cond && conditionFields(cond).has("status")) throw new AppError(400, STATUS_FILTER_MESSAGE);
    return cond ? { condition: cond, criteria: null } : NO_FILTER;
  }
  const criteria = normalizeCriteria(input.criteria ?? null);
  if (criteria && criteria.rules.some((r) => r.field === "status")) throw new AppError(400, STATUS_FILTER_MESSAGE);
  return criteria ? maintenanceFilterOf({ criteria }) : NO_FILTER;
}

/** Only monitored assets can be in maintenance (business rule 16). */
const MAINTENANCE_ELIGIBLE = { monitored: true } as const;

/** Does the filter match this ONE asset (monitored or not)? A tree reads the
 *  single row; the legacy predicate has no single-asset form. */
async function filterMatchesAsset(f: MaintenanceFilter, assetId: string): Promise<boolean> {
  if (f.condition) return (await resolveDeviceFilterAssetIds(f.condition, { where: { id: assetId } })).has(assetId);
  if (f.criteria) return (await resolveMatchingAssetIds(f.criteria)).has(assetId);
  return false;
}

/** What a schedule pauses: assets, or path checks (business rule 135). */
export type MaintenanceTarget = "assets" | "pathChecks";

/** A stored schedule's target — a schedule never carries both. */
function scheduleTarget(row: { pathCheckIds?: string[] | null }): MaintenanceTarget {
  return (row.pathCheckIds ?? []).length > 0 ? "pathChecks" : "assets";
}

function normalizeInput(input: MaintenanceScheduleInput): NormalizedInput {
  const name = String(input.name ?? "").trim();
  if (!name) throw new AppError(400, "Schedule name is required");
  if (name.length > 200) throw new AppError(400, "Schedule name must be 200 characters or fewer");

  let schedule: MaintenanceScheduleShape;
  try {
    // startNow (the ad-hoc "enter maintenance now" path) resolves to a
    // SERVER-stamped startAt before validation — see resolveStartNow.
    schedule = validateScheduleShape(resolveStartNow(input.schedule));
  } catch (err: any) {
    const first = err?.issues?.[0];
    throw new AppError(400, `Invalid schedule: ${first?.message ?? "malformed recurrence shape"}`);
  }

  const filter = normalizeFilterInput(input);
  const filtered = hasFilter(filter);

  const assetIds = Array.from(
    new Set((input.assetIds ?? []).map((id) => String(id).trim()).filter((id) => id.length > 0)),
  );
  const pathCheckIds = Array.from(
    new Set((input.pathCheckIds ?? []).map((id) => String(id).trim()).filter((id) => id.length > 0)),
  );
  // One schedule pauses one kind of thing (business rule 135): the two
  // Maintenance modals each list only their own, and a mixed row would be
  // half-invisible from either.
  if (pathCheckIds.length > 0 && (filtered || assetIds.length > 0)) {
    throw new AppError(400, "A maintenance schedule targets assets or path checks, not both");
  }
  if (!filtered && assetIds.length === 0 && pathCheckIds.length === 0) {
    throw new AppError(400, "Schedule must target at least one asset (a device filter or explicit assets) or path check");
  }

  return {
    name,
    enabled: input.enabled !== false,
    filter,
    assetIds,
    pathCheckIds,
    schedule,
    suppressChildren: input.suppressChildren !== false,
  };
}

/** 400 naming any path check id that does not exist — a typo'd API call must
 *  not save a schedule that silently pauses nothing. */
async function assertPathChecksExist(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const found = await prisma.pathCheck.findMany({ where: { id: { in: ids } }, select: { id: true } });
  if (found.length === ids.length) return;
  const known = new Set(found.map((c) => c.id));
  const missing = ids.filter((id) => !known.has(id));
  throw new AppError(400, `Unknown path check id${missing.length === 1 ? "" : "s"}: ${missing.slice(0, 5).join(", ")}`);
}

/**
 * The ad-hoc shape: a one-shot schedule targeting exactly one explicit asset
 * with no criteria — what the status-pill / edit-modal "enter maintenance
 * until…" path creates. Such a schedule is single-purpose: once its window is
 * over (operator ended it early, or it ran to its end time) it can never fire
 * again, so it self-deletes instead of accumulating in the Schedules list.
 * Multi-asset / criteria-based / recurring schedules are never auto-deleted.
 * The path-check twin (business rule 135) is a one-shot naming exactly one
 * check — the Path Monitor row menu's "Enter maintenance".
 */
function isAdhocShape(
  row: { criteria: unknown; assetCondition?: unknown; assetIds: string[]; pathCheckIds?: string[] | null },
  shape: MaintenanceScheduleShape | null,
): boolean {
  if (!shape || shape.kind !== "oneshot" || row.criteria != null || row.assetCondition != null) return false;
  const checks = (row.pathCheckIds ?? []).length;
  return (row.assetIds.length === 1 && checks === 0) || (row.assetIds.length === 0 && checks === 1);
}

/** Parse a stored schedule blob defensively; null (+ warn) on mismatch. */
function parseStoredShape(row: { id: string; name: string; schedule: unknown }): MaintenanceScheduleShape | null {
  try {
    return validateScheduleShape(row.schedule);
  } catch {
    logger.warn({ scheduleId: row.id, name: row.name }, "maintenance schedule has invalid recurrence shape; skipping");
    return null;
  }
}

// ─── Target resolution ───────────────────────────────────────────────────────

const TARGET_SELECT = {
  id: true,
  hostname: true,
  ipAddress: true,
  model: true,
  manufacturer: true,
  status: true,
  maintenanceReturnStatus: true,
} as const;

type TargetAsset = {
  id: string;
  hostname: string | null;
  ipAddress: string | null;
  model: string | null;
  manufacturer: string | null;
  status: string;
  maintenanceReturnStatus: string | null;
};

/**
 * The MONITORED asset ids each (filter, explicit ids) pair targets right now:
 * union(filter matches, explicit ids) ∩ monitored=true. Only monitored assets
 * can be in maintenance — there is nothing to pause otherwise, and it keeps
 * the filter preview honest.
 *
 * Batched because the 30s reconcile asks for every active schedule at once:
 * all tree filters resolve over ONE fleet read of monitored assets
 * (`resolveDeviceFilterAssetIdsMany`); the tree has no sound SQL prefilter, so
 * one read per schedule would be N fleet reads per tick at 2000 assets. A
 * legacy flat filter (only rows the fold could not express) resolves on its
 * own, and every explicit id and legacy match is checked against `monitored`
 * in one more read.
 */
async function resolveTargetIdsMany(
  rows: ReadonlyArray<{ filter: MaintenanceFilter; assetIds: readonly string[] }>,
): Promise<Set<string>[]> {
  const treeAt: number[] = [];
  const conds: ScopeConditionGroup[] = [];
  rows.forEach((r, i) => {
    if (r.filter.condition) { treeAt.push(i); conds.push(r.filter.condition); }
  });
  const out = rows.map(() => new Set<string>());
  const treeHits = await resolveDeviceFilterAssetIdsMany(conds, undefined, { where: MAINTENANCE_ELIGIBLE });
  treeAt.forEach((i, k) => { for (const id of treeHits[k]!) out[i]!.add(id); });

  const legacy = await Promise.all(
    rows.map((r) => (r.filter.criteria ? resolveMatchingAssetIds(r.filter.criteria) : Promise.resolve(new Set<string>()))),
  );
  const unverified = rows.map((r, i) => new Set<string>([...r.assetIds, ...legacy[i]!]));
  const all = new Set<string>();
  for (const s of unverified) for (const id of s) all.add(id);
  if (all.size > 0) {
    const monitored = new Set(
      (await prisma.asset.findMany({ where: { id: { in: [...all] }, ...MAINTENANCE_ELIGIBLE }, select: { id: true } }))
        .map((a) => a.id),
    );
    unverified.forEach((s, i) => { for (const id of s) if (monitored.has(id)) out[i]!.add(id); });
  }
  return out;
}

export interface MaintenancePreview {
  total: number;
  /** Devices the filter or the explicit list names that are NOT monitored —
   *  stated beside the count, since maintenance never pauses them. */
  unmonitored: number;
  assets: Array<{
    id: string;
    hostname: string | null;
    ipAddress: string | null;
    model: string | null;
    manufacturer: string | null;
  }>;
}

/** Dry-run the target filter for the builder's live device-list preview. */
export async function previewTargets(input: {
  assetCondition?: unknown;
  criteria?: unknown;
  assetIds?: string[];
}): Promise<MaintenancePreview> {
  const filter = normalizeFilterInput(input);
  const assetIds = (input.assetIds ?? []).map((id) => String(id)).filter(Boolean);
  const [ids] = await resolveTargetIdsMany([{ filter, assetIds }]);
  const targets = ids!.size > 0
    ? await prisma.asset.findMany({ where: { id: { in: [...ids!] } }, select: TARGET_SELECT }) as TargetAsset[]
    : [];
  targets.sort((a, b) => (a.hostname ?? "").localeCompare(b.hostname ?? ""));

  // The unmonitored remainder: the tree over unmonitored rows only (one read
  // of that side of the fleet), a legacy filter's matches, and the explicit
  // ids — each minus what is already a target.
  const named = new Set<string>(assetIds);
  if (filter.condition) {
    for (const id of await resolveDeviceFilterAssetIds(filter.condition, { where: { monitored: false } })) named.add(id);
  } else if (filter.criteria) {
    for (const id of await resolveMatchingAssetIds(filter.criteria)) named.add(id);
  }
  let unmonitored = 0;
  if (named.size > 0) {
    unmonitored = await prisma.asset.count({ where: { id: { in: [...named] }, monitored: false } });
  }

  return {
    total: targets.length,
    unmonitored,
    assets: targets.slice(0, PREVIEW_CAP).map(({ id, hostname, ipAddress, model, manufacturer }) => ({
      id, hostname, ipAddress, model, manufacturer,
    })),
  };
}

/**
 * Rule 141 (h) — the Calendar's "My entries": which of these schedules target
 * at least one of `assetIds` — an explicit device, else a filter match
 * resolved now (the same monitored set `resolveTargetIdsMany` pauses). A
 * path-check schedule (rule 135) names no device and is never in the answer.
 *
 * Scale: one read of the schedules asked about; the filters are resolved only
 * for the windows the explicit list missed. Every tree filter is evaluated in
 * ONE read restricted to the asked-about assets (never the fleet); a legacy
 * flat filter resolves on its own, five at a time so a page of tens of windows
 * never holds more than five pool connections.
 */
export async function scheduleIdsTargetingAny(
  scheduleIds: readonly string[],
  assetIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (scheduleIds.length === 0 || assetIds.size === 0) return out;
  const rows = await prisma.maintenanceSchedule.findMany({
    where: { id: { in: [...new Set(scheduleIds)] } },
    select: { id: true, criteria: true, assetCondition: true, assetIds: true },
  });
  const viaTree: Array<{ id: string; condition: ScopeConditionGroup }> = [];
  const viaCriteria: Array<{ id: string; criteria: TagCriteria }> = [];
  for (const s of rows) {
    if ((s.assetIds ?? []).some((id) => assetIds.has(id))) { out.add(s.id); continue; }
    const f = maintenanceFilterOf(s);
    if (f.condition) viaTree.push({ id: s.id, condition: f.condition });
    else if (f.criteria) viaCriteria.push({ id: s.id, criteria: f.criteria });
  }
  if (viaTree.length > 0) {
    const hits = await resolveDeviceFilterAssetIdsMany(
      viaTree.map((t) => t.condition),
      undefined,
      { where: { id: { in: [...assetIds] }, ...MAINTENANCE_ELIGIBLE } },
    );
    viaTree.forEach((t, k) => { if (hits[k]!.size > 0) out.add(t.id); });
  }
  for (let i = 0; i < viaCriteria.length; i += 5) {
    const chunk = viaCriteria.slice(i, i + 5);
    const matched = await Promise.all(chunk.map((s) => resolveMatchingAssetIds(s.criteria)));
    chunk.forEach((s, j) => {
      for (const id of matched[j]!) if (assetIds.has(id)) { out.add(s.id); break; }
    });
  }
  return out;
}

// ─── Calendar occurrences ────────────────────────────────────────────────────

/** Widest range the calendar may ask for in one call (a year plus slack). */
const MAX_OCCURRENCE_RANGE_DAYS = 400;
/** Per-response occurrence cap — a daily all-day schedule over a year is 366. */
const MAX_OCCURRENCES = 2000;

export interface MaintenanceOccurrenceRow {
  scheduleId: string;
  name: string;
  enabled: boolean;
  kind: "oneshot" | "recurring";
  /** Single-asset one-shot with no criteria — the pill / edit-modal artifact. */
  adhoc: boolean;
  /** What the schedule pauses (business rule 135). */
  target: MaintenanceTarget;
  /** SERVER-LOCAL wall clock "YYYY-MM-DDTHH:MM" — never a UTC instant. */
  start: string;
  end: string;
}

/**
 * Expand every schedule's occurrences across [from, to] for the Maintenance
 * modal's calendar tab. `from`/`to` are local day strings ("YYYY-MM-DD"),
 * inclusive of `to` (the range end is `to` + 1 day at midnight).
 *
 * Times come back as local-ISO minute strings rather than instants: the
 * recurrence engine is server-local wall-clock, so handing the browser a UTC
 * Date would have it re-render windows in ITS timezone and paint them on the
 * wrong day for any operator not sitting in the server's zone.
 */
export async function listOccurrences(input: {
  from: string;
  to: string;
}): Promise<{ from: string; to: string; occurrences: MaintenanceOccurrenceRow[]; truncated: boolean }> {
  const rangeStart = parseLocalDay(input.from);
  const rangeEndDay = parseLocalDay(input.to);
  if (!Number.isFinite(rangeStart.getTime()) || !Number.isFinite(rangeEndDay.getTime())) {
    throw new AppError(400, "from and to must be local dates (YYYY-MM-DD)");
  }
  if (rangeEndDay.getTime() < rangeStart.getTime()) {
    throw new AppError(400, "to must not be before from");
  }
  const spanDays = Math.round((rangeEndDay.getTime() - rangeStart.getTime()) / 86_400_000);
  if (spanDays > MAX_OCCURRENCE_RANGE_DAYS) {
    throw new AppError(400, `Range too wide (max ${MAX_OCCURRENCE_RANGE_DAYS} days)`);
  }
  // Exclusive end = midnight after the last requested day.
  const rangeEnd = new Date(
    rangeEndDay.getFullYear(), rangeEndDay.getMonth(), rangeEndDay.getDate() + 1, 0, 0, 0, 0,
  );

  const schedules = await prisma.maintenanceSchedule.findMany({ orderBy: { name: "asc" } });
  const occurrences: MaintenanceOccurrenceRow[] = [];
  let truncated = false;
  for (const s of schedules) {
    const shape = parseStoredShape(s);
    if (!shape) continue;
    const remaining = MAX_OCCURRENCES - occurrences.length;
    if (remaining <= 0) { truncated = true; break; }
    const occs = expandOccurrences(shape, rangeStart, rangeEnd, remaining);
    for (const occ of occs) {
      occurrences.push({
        scheduleId: s.id,
        name: s.name,
        enabled: s.enabled,
        kind: shape.kind,
        adhoc: isAdhocShape(s, shape),
        target: scheduleTarget(s),
        start: formatLocalIsoMinute(occ.start),
        end: formatLocalIsoMinute(occ.end),
      });
    }
  }
  occurrences.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.name.localeCompare(b.name)));
  return { from: input.from, to: input.to, occurrences, truncated };
}

// ─── Active-window readout (dashboard widget feed) ───────────────────────────

export interface ActiveMaintenanceSchedule {
  id: string;
  name: string;
  /** Devices this schedule is holding in maintenance right now (open windows). */
  deviceCount: number;
  /** Per-assetType breakdown of those devices, largest first. */
  assetTypes: Array<{ assetType: string; count: number }>;
  /** True when the widget's asset filter matched only SOME of the devices. */
  filtered: boolean;
  /** Devices matching the caller's filter; equals deviceCount when unfiltered. */
  matchedCount: number;
  kind: "oneshot" | "recurring";
  /** Single-asset one-shot with no criteria — the status-pill / edit-modal artifact. */
  adhoc: boolean;
  suppressChildren: boolean;
  /** SERVER-LOCAL wall clock "YYYY-MM-DDTHH:MM" for display — never a UTC instant. */
  startedAt: string | null;
  endsAt: string | null;
  /**
   * The same window end as a true instant, for a browser-side countdown. The
   * pair is deliberate: `endsAt` is what the operator must SEE (the recurrence
   * engine runs on the server's wall clock, so re-rendering it in the viewer's
   * zone paints the window on the wrong hour), `endsAtUtc` is the only form
   * "ends in 40m" can be computed from without assuming the two clocks agree.
   */
  endsAtUtc: string | null;
}

/**
 * Every maintenance schedule currently IN EFFECT, for the Active Maintenance
 * dashboard widget (`/dashboard/noc-summary?feeds=maintenanceSchedules`).
 *
 * "In effect" = enabled AND (holding ≥1 open window OR inside an occurrence
 * right now). Open windows are the source of truth for which devices are
 * actually held (see the module header); the isInWindow arm additionally
 * catches a schedule whose occurrence has just opened but whose devices the
 * 30s reconcile has not entered yet, so the widget doesn't read empty for
 * half a minute at the top of every window.
 *
 * `assetIds` is the widget's shared NOC filter (region / asset type /
 * FortiGate), resolved by nocDashboardService.resolveFilteredAssetIds; null =
 * unfiltered. **A schedule matches when ANY of its devices does** (business
 * rule 73 — a scoped view narrows the LIST, never the window) — a window
 * covering switches, APs and servers is still the thing a switch-scoped
 * dashboard needs to know about, so it is listed WHOLE (every device counted,
 * every type named) with `matchedCount` recording how much of it the filter
 * actually claimed. Filtering it down to the matching devices would report a
 * smaller outage than the one the operator is looking at.
 *
 * Scale: one findMany over the (operator-sized) schedule table plus one
 * GROUP BY over open window rows — at most (#schedules x #assetTypes) rows
 * back, flat from 100 to 2000 assets. Nothing here iterates devices.
 */
export async function getActiveMaintenanceSchedules(
  limit: number | null = 50,
  assetIds: string[] | null = null,
): Promise<ActiveMaintenanceSchedule[]> {
  const now = new Date();
  const schedules = await prisma.maintenanceSchedule.findMany({ where: { enabled: true } });
  if (schedules.length === 0) return [];

  // Open windows grouped per (schedule, assetType). The filter is a second
  // aggregate over the same scan rather than a narrowing of it, so a filtered
  // call still knows each schedule's TRUE device count and type list. The id
  // set is bound as one array parameter (the nocDashboardService idiom), never
  // interpolated.
  const rows = await prisma.$queryRawUnsafe<
    Array<{ scheduleId: string; assetType: string; total: bigint; matched: bigint }>
  >(
    `SELECT w."scheduleId" AS "scheduleId",
            a."assetType"  AS "assetType",
            count(*)::bigint AS total,
            count(*) FILTER (WHERE a."id" = ANY($1::text[]))::bigint AS matched
     FROM "asset_maintenance_windows" w
     JOIN "assets" a ON a."id" = w."assetId"
     WHERE w."endedAt" IS NULL AND w."scheduleId" IS NOT NULL
     GROUP BY 1, 2`,
    assetIds ?? [],
  );

  const bySchedule = new Map<string, { types: Map<string, number>; total: number; matched: number }>();
  for (const r of rows) {
    let e = bySchedule.get(r.scheduleId);
    if (!e) { e = { types: new Map(), total: 0, matched: 0 }; bySchedule.set(r.scheduleId, e); }
    const n = Number(r.total);
    e.types.set(r.assetType, (e.types.get(r.assetType) ?? 0) + n);
    e.total += n;
    e.matched += Number(r.matched);
  }

  const out: ActiveMaintenanceSchedule[] = [];
  for (const s of schedules) {
    // A path-check schedule holds no devices (business rule 135) — the
    // isInWindow arm below would list it as an empty device window.
    if (scheduleTarget(s) === "pathChecks") continue;
    const shape = parseStoredShape(s);
    if (!shape) continue;
    const held = bySchedule.get(s.id);
    const occ = currentWindow(shape, now);
    // Holding devices, or inside an occurrence the reconcile hasn't acted on
    // yet. A schedule whose window has ended but whose rows are still open
    // (the up-to-30s closing lag) stays listed, with no end time to show.
    if (!held && !occ) continue;
    // With a filter on, a schedule none of whose devices matched is not this
    // dashboard's business. Unfiltered, a just-opened window with no devices
    // yet is still worth showing.
    if (assetIds !== null && (!held || held.matched === 0)) continue;
    out.push({
      id: s.id,
      name: s.name,
      deviceCount: held?.total ?? 0,
      assetTypes: [...(held?.types ?? new Map<string, number>())]
        .map(([assetType, count]) => ({ assetType, count }))
        .sort((a, b) => b.count - a.count || a.assetType.localeCompare(b.assetType)),
      matchedCount: assetIds === null ? (held?.total ?? 0) : (held?.matched ?? 0),
      filtered: assetIds !== null && !!held && held.matched < held.total,
      kind: shape.kind,
      adhoc: isAdhocShape(s, shape),
      suppressChildren: s.suppressChildren,
      startedAt: occ ? formatLocalIsoMinute(occ.start) : null,
      endsAt: occ ? formatLocalIsoMinute(occ.end) : null,
      endsAtUtc: occ ? occ.end.toISOString() : null,
    });
  }
  // Soonest to end first — the widget's question is "what comes back when?".
  // A schedule with no readable end (closing lag) sinks rather than sorting as
  // "ends first", the same posture as the widgets' own missing-value sorts.
  out.sort((a, b) => {
    if (a.endsAtUtc !== b.endsAtUtc) {
      if (!a.endsAtUtc) return 1;
      if (!b.endsAtUtc) return -1;
      return a.endsAtUtc < b.endsAtUtc ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });
  return limit == null ? out : out.slice(0, limit);
}

// ─── Schedule CRUD ───────────────────────────────────────────────────────────

/** Every schedule, or only those pausing one kind of target (business rule
 *  135) — each Maintenance modal lists its own. */
export async function listSchedules(target?: MaintenanceTarget) {
  const where = target === "pathChecks"
    ? { NOT: { pathCheckIds: { isEmpty: true } } }
    : target === "assets"
      ? { pathCheckIds: { isEmpty: true } }
      : {};
  return prisma.maintenanceSchedule.findMany({ where, orderBy: { createdAt: "desc" } });
}

async function getSchedule(id: string) {
  const row = await prisma.maintenanceSchedule.findUnique({ where: { id } });
  if (!row) throw new AppError(404, "Maintenance schedule not found");
  return row;
}

export async function createSchedule(input: MaintenanceScheduleInput, actor?: string) {
  const n = normalizeInput(input);
  await assertPathChecksExist(n.pathCheckIds);
  const row = await prisma.maintenanceSchedule.create({
    data: {
      name: n.name,
      enabled: n.enabled,
      criteria: (n.filter.criteria ?? undefined) as any,
      assetCondition: (n.filter.condition ?? undefined) as any,
      assetIds: n.assetIds,
      pathCheckIds: n.pathCheckIds,
      schedule: n.schedule as any,
      suppressChildren: n.suppressChildren,
      createdBy: actor ?? null,
    },
  });
  await logEvent({
    action: "maintenance_schedule.created",
    resourceType: "maintenance-schedule",
    resourceId: row.id,
    resourceName: row.name,
    actor,
    message: `Maintenance schedule "${row.name}" created (${n.schedule.kind})`,
    details: { kind: n.schedule.kind, enabled: n.enabled, target: scheduleTarget(n) },
  });
  await reconcileMaintenance();
  return row;
}

export async function updateSchedule(id: string, input: MaintenanceScheduleInput, actor?: string) {
  await getSchedule(id); // 404 if missing
  const n = normalizeInput(input);
  await assertPathChecksExist(n.pathCheckIds);
  const row = await prisma.maintenanceSchedule.update({
    where: { id },
    data: {
      name: n.name,
      enabled: n.enabled,
      // Exactly one shape is live per row: writing the tree nulls the legacy
      // blob (and a legacy blob the tree can't express nulls the tree).
      criteria: (n.filter.criteria ?? Prisma.DbNull) as any,
      assetCondition: (n.filter.condition ?? Prisma.DbNull) as any,
      assetIds: n.assetIds,
      pathCheckIds: n.pathCheckIds,
      schedule: n.schedule as any,
      suppressChildren: n.suppressChildren,
    },
  });
  await logEvent({
    action: "maintenance_schedule.updated",
    resourceType: "maintenance-schedule",
    resourceId: row.id,
    resourceName: row.name,
    actor,
    message: `Maintenance schedule "${row.name}" updated`,
    details: { kind: n.schedule.kind, enabled: n.enabled, target: scheduleTarget(n) },
  });
  await reconcileMaintenance();
  return row;
}

export async function deleteSchedule(id: string, actor?: string) {
  const row = await getSchedule(id);
  await prisma.maintenanceSchedule.delete({ where: { id } });
  await logEvent({
    action: "maintenance_schedule.deleted",
    resourceType: "maintenance-schedule",
    resourceId: id,
    resourceName: row.name,
    actor,
    message: `Maintenance schedule "${row.name}" deleted`,
  });
  // Open rows now have scheduleId=null (SetNull) — the reconcile closes them
  // ("deleted") and restores statuses.
  await reconcileMaintenance();
}

export interface RemoveAssetFromScheduleResult {
  /** The schedule was deleted outright because the asset was its last target. */
  scheduleDeleted: boolean;
  scheduleName: string;
  /** Explicit targets left on the schedule (0 when it was deleted). */
  remainingAssetIds: number;
}

/**
 * Drop ONE asset from a schedule's explicit target list — the Maintenance tab
 * of the asset edit modal, where an operator who sees "covered by schedule X"
 * wants this device out of X without hunting for X on the Maintenance page.
 *
 * Two refusals, both deliberate:
 *  - an asset the schedule's CRITERIA match is not removable one asset at a
 *    time. Dropping the explicit id would leave the filter matching it, the
 *    next reconcile would re-target it, and the operator would have been told
 *    "removed" about a device still heading into the window. Narrowing the
 *    filter is the real fix, and it belongs to the schedule builder.
 *  - an asset the schedule doesn't target at all is a 400, not a silent
 *    no-op, because the only way to ask is from a stale tab.
 *
 * When the asset is the schedule's LAST target the schedule is deleted rather
 * than updated: `normalizeInput` refuses a targetless schedule on every other
 * write path (it can never fire again), so leaving one behind would create a
 * row the builder itself would reject on the next save.
 *
 * Open windows are closed by the reconcile that follows, not here — falling
 * out of the target set is exactly the case it already handles (endReason
 * "criteria", or "deleted" when the schedule went with it), so the exit path,
 * the status restore and the entering/exiting events stay in one place.
 */
export async function removeAssetFromSchedule(
  scheduleId: string,
  assetId: string,
  actor?: string,
): Promise<RemoveAssetFromScheduleResult> {
  const row = await getSchedule(scheduleId); // 404 if missing
  const asset = await prisma.asset.findUnique({
    where: { id: assetId },
    select: { id: true, hostname: true },
  });
  if (!asset) throw new AppError(404, "Asset not found");
  const assetLabel = asset.hostname ?? assetId;

  const filter = maintenanceFilterOf(row);
  const filtered = hasFilter(filter);
  const byCriteria = filtered ? await filterMatchesAsset(filter, assetId) : false;
  const explicit = row.assetIds.includes(assetId);

  if (byCriteria) {
    throw new AppError(
      400,
      `"${row.name}" targets this asset through its filter, so taking it off the device list ` +
        "would not take it out of the window. Edit the schedule's filter under " +
        "Assets → Maintenance to exclude it.",
    );
  }
  if (!explicit) throw new AppError(400, `"${row.name}" does not target this asset`);

  const remaining = row.assetIds.filter((id) => id !== assetId);

  if (remaining.length === 0 && !filtered) {
    await prisma.maintenanceSchedule.delete({ where: { id: scheduleId } });
    await logEvent({
      action: "maintenance_schedule.deleted",
      resourceType: "maintenance-schedule",
      resourceId: scheduleId,
      resourceName: row.name,
      actor,
      message: `Maintenance schedule "${row.name}" deleted (last device ${assetLabel} removed)`,
      details: { reason: "last-asset-removed", assetId, assetName: assetLabel },
    });
    await reconcileMaintenance();
    return { scheduleDeleted: true, scheduleName: row.name, remainingAssetIds: 0 };
  }

  await prisma.maintenanceSchedule.update({
    where: { id: scheduleId },
    data: { assetIds: remaining },
  });
  await logEvent({
    action: "maintenance_schedule.updated",
    resourceType: "maintenance-schedule",
    resourceId: scheduleId,
    resourceName: row.name,
    actor,
    message: `${assetLabel} removed from maintenance schedule "${row.name}"`,
    details: { reason: "asset-removed", assetId, assetName: assetLabel, remaining: remaining.length },
  });
  await reconcileMaintenance();
  return { scheduleDeleted: false, scheduleName: row.name, remainingAssetIds: remaining.length };
}

// ─── Per-asset reads ─────────────────────────────────────────────────────────

/** Window rows overlapping [since, until] — powers the chart maintenance bands. */
export async function listAssetWindows(assetId: string, since: Date, until: Date) {
  return prisma.assetMaintenanceWindow.findMany({
    where: {
      assetId,
      startedAt: { lte: until },
      OR: [{ endedAt: null }, { endedAt: { gte: since } }],
    },
    orderBy: { startedAt: "asc" },
    select: { id: true, scheduleId: true, scheduleName: true, startedAt: true, endedAt: true, endReason: true },
  });
}

export interface AssetMaintenanceInfo {
  inMaintenance: boolean;
  /**
   * The asset's status as of THIS read. The edit modal's Status dropdown was
   * filled when the modal opened; an action on this tab can end a window and
   * move the status underneath it, and saving the stale "maintenance" would
   * re-park the device by hand — so the tab re-syncs the dropdown from here.
   */
  status: string;
  returnStatus: string | null;
  openWindows: Array<{
    id: string;
    scheduleId: string | null;
    scheduleName: string;
    startedAt: Date;
    /** Predicted end of the current occurrence (null when not derivable). */
    until: Date | null;
  }>;
  /** Schedules whose target filter currently includes this asset. */
  schedules: Array<{
    id: string;
    name: string;
    enabled: boolean;
    activeNow: boolean;
    nextStart: Date | null;
    nextEnd: Date | null;
    /** Asset is named on the schedule's explicit `assetIds` list. */
    explicit: boolean;
    /** Asset is matched by the schedule's criteria filter. */
    byCriteria: boolean;
    /**
     * A per-asset removal can actually drop this asset (explicit membership
     * and NOT also matched by the filter, which would re-target it the
     * instant the list changed — see removeAssetFromSchedule).
     */
    removable: boolean;
    /**
     * Removing this asset would leave the schedule with no targets at all, so
     * the removal deletes the schedule instead of leaving a dead row.
     */
    lastTarget: boolean;
  }>;
}

/**
 * The edit-modal / slide-over bundle: current windows + every schedule that
 * covers this asset. Evaluates each schedule's filter against the one asset —
 * fine at single-asset cost, schedule counts are notification-rule-sized.
 */
export async function getAssetMaintenanceInfo(assetId: string): Promise<AssetMaintenanceInfo> {
  const [asset, open, schedules, holds] = await Promise.all([
    prisma.asset.findUnique({
      where: { id: assetId },
      select: { id: true, status: true, maintenanceReturnStatus: true, monitored: true },
    }),
    prisma.assetMaintenanceWindow.findMany({
      where: { assetId, endedAt: null },
      orderBy: { startedAt: "asc" },
      select: { id: true, scheduleId: true, holdKind: true, scheduleName: true, startedAt: true },
    }),
    prisma.maintenanceSchedule.findMany({ orderBy: { name: "asc" } }),
    prisma.maintenanceHold.findMany({
      where:  { assetId },
      select: { kind: true, expiresAt: true },
    }),
  ]);
  if (!asset) throw new AppError(404, "Asset not found");
  const holdExpiryByKind = new Map(holds.map((h) => [h.kind, h.expiresAt]));

  const now = new Date();
  const shapeById = new Map<string, MaintenanceScheduleShape>();
  const covering: AssetMaintenanceInfo["schedules"] = [];

  for (const s of schedules) {
    const shape = parseStoredShape(s);
    if (!shape) continue;
    shapeById.set(s.id, shape);
    const explicit = s.assetIds.includes(assetId);
    // Both halves are evaluated even when the asset is explicitly listed: an
    // asset the filter ALSO matches is not removable one asset at a time, and
    // the Maintenance tab has to say so rather than offer a button that
    // re-targets the asset on the next reconcile.
    const filter = maintenanceFilterOf(s);
    const filtered = hasFilter(filter);
    // Only monitored assets are ever covered (below), so an unmonitored one
    // skips the filter read entirely; a tree filter reads just this asset.
    const byCriteria = filtered && asset.monitored ? await filterMatchesAsset(filter, assetId) : false;
    // Unmonitored assets can never be targeted (targets ∩ monitored=true),
    // so covering schedules are only reported for monitored assets.
    if ((!explicit && !byCriteria) || !asset.monitored) continue;
    const next = nextWindow(shape, now);
    covering.push({
      id: s.id,
      name: s.name,
      enabled: s.enabled,
      activeNow: s.enabled && isInWindow(shape, now),
      nextStart: next?.start ?? null,
      nextEnd: next?.end ?? null,
      explicit,
      byCriteria,
      removable: explicit && !byCriteria,
      lastTarget: explicit && !filtered && s.assetIds.length === 1,
    });
  }

  return {
    inMaintenance: open.length > 0,
    status: asset.status,
    returnStatus: asset.maintenanceReturnStatus,
    openWindows: open.map((w) => {
      const shape = w.scheduleId ? shapeById.get(w.scheduleId) : undefined;
      const occ = shape ? currentWindow(shape, now) : null;
      return {
        id: w.id,
        scheduleId: w.scheduleId,
        scheduleName: w.scheduleName,
        startedAt: w.startedAt,
        // A hold has no occurrence to end — what it has is the cap past which
        // the reconcile closes it regardless. That is the honest answer to
        // "until when", and the tab renders it the same way.
        until: (w.holdKind ? holdExpiryByKind.get(w.holdKind) : occ?.end) ?? null,
      };
    }),
    schedules: covering,
  };
}

/**
 * Operator ends maintenance on one asset (called from the assets PUT route
 * BEFORE applying an operator status write that moves off "maintenance").
 * Closes every open window (endReason "operator" — suppresses scheduler
 * re-entry for each schedule's current occurrence) and clears the parked
 * return status. Deliberately does NOT write status: the operator's own
 * incoming value wins.
 */
export async function operatorReleaseAsset(assetId: string, actor?: string): Promise<boolean> {
  const open = await prisma.assetMaintenanceWindow.findMany({
    where: { assetId, endedAt: null },
    select: { id: true, scheduleId: true, scheduleName: true },
  });
  if (open.length === 0) return false;
  const now = new Date();
  // Holds die with the windows they opened. Closing the window alone would let
  // the next 30s tick re-open it from the still-live hold, so the operator's
  // release would visibly undo itself — the operator outranks a hold exactly as
  // they outrank a schedule.
  const releasedKinds = await releaseAllHolds([assetId]);
  await prisma.$transaction([
    prisma.assetMaintenanceWindow.updateMany({
      where: { id: { in: open.map((w) => w.id) } },
      data: { endedAt: now, endReason: "operator" },
    }),
    prisma.asset.update({ where: { id: assetId }, data: { maintenanceReturnStatus: null } }),
  ]);
  const asset = await prisma.asset.findUnique({ where: { id: assetId }, select: { hostname: true } });
  await logEvent({
    action: "maintenance.exited",
    resourceType: "asset",
    resourceId: assetId,
    resourceName: asset?.hostname ?? assetId,
    actor,
    message: `Maintenance ended by operator (${open.map((w) => w.scheduleName).join(", ")})`,
    details: {
      reason: "operator",
      schedules: open.map((w) => w.scheduleName),
      ...(releasedKinds.length > 0 ? { releasedHolds: releasedKinds } : {}),
    },
  });

  // Spent ad-hoc cleanup: a released single-asset one-shot can never fire
  // again (release suppresses its only occurrence), so delete it rather than
  // leaving a dead row in the Schedules list. Closed window rows keep their
  // scheduleName snapshot for the chart bands (scheduleId goes SetNull).
  await deleteSpentAdhocSchedules(
    open.map((w) => w.scheduleId),
    actor,
    "maintenance ended by operator",
    "adhoc-spent-operator",
  );
  return true;
}

/**
 * Delete the single-asset ad-hoc one-shots among `scheduleIds` — the pill /
 * edit-modal "enter maintenance until…" artifacts, which are single-purpose
 * and can never usefully fire again once their window has been ended early.
 * Multi-asset / criteria-based / recurring schedules are never auto-deleted.
 */
async function deleteSpentAdhocSchedules(
  scheduleIds: Array<string | null>,
  actor: string | undefined,
  note: string,
  reasonCode: string,
): Promise<void> {
  const ids = Array.from(new Set(scheduleIds.filter((id): id is string => !!id)));
  if (ids.length === 0) return;
  const rows = await prisma.maintenanceSchedule.findMany({ where: { id: { in: ids } } });
  const spent = rows.filter((s) => isAdhocShape(s, parseStoredShape(s)));
  if (spent.length === 0) return;
  await prisma.maintenanceSchedule.deleteMany({ where: { id: { in: spent.map((s) => s.id) } } });
  await logEventsBatch(
    spent.map((s) => ({
      action: "maintenance_schedule.deleted",
      resourceType: "maintenance-schedule",
      resourceId: s.id,
      resourceName: s.name,
      actor: actor ?? SYSTEM_ACTOR,
      message: `Ad-hoc maintenance schedule "${s.name}" removed (${note})`,
      details: { reason: reasonCode },
    })),
  );
}

/**
 * Force-exit maintenance for assets a discovery sweep has just found GONE at
 * their source of truth (no longer in the FMG device roster / no longer in a
 * FortiGate controller's managed FortiSwitch-FortiAP inventory), and
 * decommission them.
 *
 * Deletion-at-source OUTRANKS the maintenance window. The window guard on the
 * decommission sweeps exists because maintenance makes a device deliberately
 * unreachable — but roster absence is CONFIG truth, not a reachability
 * signal (an offline/unreachable device stays in the roster and is never
 * flagged). Without this, a device deleted from FortiManager mid-window sat in
 * "maintenance" for the rest of the window and was then restored to its
 * parked status — usually "active" — so a deleted device came back as live
 * inventory and only aged out months later via decommissionStaleAssets.
 *
 * Closes every open window (`endReason: "decommissioned"`), clears the parked
 * return status, and writes `status: "decommissioned"` in ONE transaction, so
 * the 30s reconcile can never observe a half-state it would "fix": open rows
 * with a non-maintenance status get self-heal-reflipped, and closed rows on a
 * still-`monitored` asset get re-entered. The status write also clamps
 * `monitored=false` (business rule 10) via the Prisma extension in db.ts,
 * which is what keeps the asset out of the target set on later ticks.
 *
 * Returns the ids that were actually in maintenance (callers apply their own
 * status write to the rest of the sweep's batch).
 */
export async function releaseAssetsForDecommission(
  assetIds: string[],
  opts: { at?: Date; actor?: string; statusChangedBy?: string; reason?: string } = {},
): Promise<string[]> {
  if (assetIds.length === 0) return [];
  const open = await prisma.assetMaintenanceWindow.findMany({
    where: { assetId: { in: assetIds }, endedAt: null },
    select: { id: true, assetId: true, scheduleId: true, scheduleName: true },
  });
  if (open.length === 0) return [];

  const now = opts.at ?? new Date();
  const releasedIds = Array.from(new Set(open.map((w) => w.assetId)));
  // Same reason as the operator path: a live hold would re-open the window on
  // the next tick, and re-entering maintenance is not a thing a decommissioned
  // asset should be able to do. The agent operation that took the hold is
  // moot — the device it was upgrading is gone from its source.
  await releaseAllHolds(releasedIds);
  await prisma.$transaction([
    prisma.assetMaintenanceWindow.updateMany({
      where: { id: { in: open.map((w) => w.id) } },
      data: { endedAt: now, endReason: "decommissioned" },
    }),
    prisma.asset.updateMany({
      where: { id: { in: releasedIds } },
      data: {
        status: "decommissioned" as any,
        maintenanceReturnStatus: null,
        statusChangedAt: now,
        statusChangedBy: opts.statusChangedBy ?? SYSTEM_ACTOR,
      },
    }),
  ]);

  const rows = await prisma.asset.findMany({
    where: { id: { in: releasedIds } },
    select: { id: true, hostname: true },
  });
  const nameById = new Map(rows.map((r) => [r.id, r.hostname ?? r.id]));
  const schedNamesByAsset = new Map<string, string[]>();
  for (const w of open) {
    const list = schedNamesByAsset.get(w.assetId) ?? [];
    list.push(w.scheduleName);
    schedNamesByAsset.set(w.assetId, list);
  }
  await logEventsBatch(
    releasedIds.map((id) => ({
      action: "maintenance.exited",
      resourceType: "asset",
      resourceId: id,
      resourceName: nameById.get(id) ?? id,
      actor: opts.actor ?? SYSTEM_ACTOR,
      message: `Maintenance ended — asset decommissioned${opts.reason ? ` (${opts.reason})` : ""}`,
      details: {
        reason: "decommissioned",
        detail: opts.reason ?? null,
        schedules: schedNamesByAsset.get(id) ?? [],
      },
    })),
  );
  logger.info(
    { count: releasedIds.length, reason: opts.reason },
    "maintenance: force-exited asset(s) for decommission (deleted at source)",
  );

  // The ad-hoc one-shot that put a now-deleted device into maintenance is
  // spent — the asset is unmonitored, so it can never be a target again.
  await deleteSpentAdhocSchedules(
    open.map((w) => w.scheduleId),
    opts.actor,
    "asset decommissioned",
    "adhoc-spent-decommissioned",
  );
  return releasedIds;
}

// ─── Hold open / release ─────────────────────────────────────────────────────

/**
 * Hold `assetId` in maintenance while Polaris does something to it (business
 * rule 80). Idempotent per (asset, kind): a retried upgrade EXTENDS the hold
 * rather than stacking a second one, which is also what makes the expiry safe
 * to keep short.
 *
 * Returns false when the asset is not monitored — there is nothing to suppress
 * and the schedule path ignores unmonitored assets too, so a hold on one would
 * be a window nothing reads. The caller carries on with its operation either
 * way: a hold that could not be taken must never be a reason not to upgrade.
 *
 * Reconciles inline, so the status is parked and the live alerts swept BEFORE
 * this resolves — the caller's next step is stopping the agent service, and a
 * hold that lands 30s later would have let the disconnect through.
 */
export async function openMaintenanceHold(input: {
  assetId: string;
  kind: MaintenanceHoldKind;
  actor?: string;
}): Promise<boolean> {
  const label = MAINTENANCE_HOLD_KINDS[input.kind];
  if (!label) throw new AppError(400, `Unknown maintenance hold kind "${input.kind}"`);

  const asset = await prisma.asset.findUnique({
    where: { id: input.assetId },
    select: { id: true, monitored: true },
  });
  if (!asset || !asset.monitored) return false;

  const expiresAt = new Date(Date.now() + HOLD_TTL_MINUTES[input.kind] * 60_000);
  await prisma.maintenanceHold.upsert({
    where:  { assetId_kind: { assetId: input.assetId, kind: input.kind } },
    create: { assetId: input.assetId, kind: input.kind, label, expiresAt, createdBy: input.actor ?? null },
    // startedAt is NOT refreshed — the window it opened is still the same one,
    // and re-dating it would shorten the chart band the operator reads.
    update: { expiresAt, label },
  });
  await reconcileMaintenance();
  return true;
}

/**
 * End a hold. Safe to call when none is held — a failure path that runs before
 * the hold was taken, or after the expiry already closed it, must not throw on
 * top of whatever it was reporting.
 *
 * The window closes on the reconcile this triggers, with `endReason:
 * "released"`; the asset's parked status is restored there, by the same code
 * that restores it for a schedule.
 */
export async function releaseMaintenanceHold(input: {
  assetId: string;
  kind: MaintenanceHoldKind;
}): Promise<boolean> {
  const { count } = await prisma.maintenanceHold.deleteMany({
    where: { assetId: input.assetId, kind: input.kind },
  });
  if (count === 0) return false;
  await reconcileMaintenance();
  return true;
}

/**
 * Release every hold on an asset, whatever kind. For the paths that end
 * maintenance wholesale — an operator saying the device is not in maintenance,
 * a decommission — where leaving the holder alive would re-open the window on
 * the next tick and make the operator's action look ignored.
 *
 * Returns the kinds actually released, for the caller's event message.
 */
async function releaseAllHolds(assetIds: string[]): Promise<string[]> {
  if (assetIds.length === 0) return [];
  const held = await prisma.maintenanceHold.findMany({
    where:  { assetId: { in: assetIds } },
    select: { kind: true },
  });
  if (held.length === 0) return [];
  await prisma.maintenanceHold.deleteMany({ where: { assetId: { in: assetIds } } });
  return Array.from(new Set(held.map((h) => h.kind)));
}

// ─── Reconcile ───────────────────────────────────────────────────────────────

// ─── Path checks (business rule 135) ────────────────────────────────────────

type ScheduleRow = Awaited<ReturnType<typeof prisma.maintenanceSchedule.findMany>>[number];

/** Nudge every agent that runs one of these checks to refetch its config —
 *  a check entering maintenance leaves the shipped list, one leaving rejoins
 *  it, and the heartbeat ETag alone would take up to a heartbeat to notice. */
async function refreshPathCheckAgents(checkIds: string[]): Promise<void> {
  if (checkIds.length === 0) return;
  const members = await prisma.pathCheckSource.findMany({
    where: { checkId: { in: checkIds }, assetId: { not: null } },
    select: { asset: { select: { managedAgent: { select: { id: true } } } } },
  });
  const ids = Array.from(new Set(members.map((m) => m.asset?.managedAgent?.id ?? "").filter(Boolean)));
  await publishConfigRefresh(ids);
}

/** Path-check names for Events, one query. */
async function pathCheckNames(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.pathCheck.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * The path-check half of the reconcile: diff open `PathCheckMaintenanceWindow`
 * rows against every path-check schedule in window right now, with the asset
 * diff's rules — close reasons, operator release holding for the current
 * occurrence, a spent ad-hoc deleting itself. A check ENTERS on its first open
 * row and EXITS on its last; each transition is one Event and a config nudge to
 * the agents that run it. Two queries on a quiet tick (schedules are already
 * loaded): the check-id existence read and the open-row read.
 */
async function reconcilePathCheckWindows(
  schedules: ScheduleRow[],
  shapeById: Map<string, MaintenanceScheduleShape>,
  now: Date,
): Promise<void> {
  const scheduleById = new Map(schedules.map((s) => [s.id, s]));
  const named = new Set<string>();
  for (const s of schedules) for (const id of s.pathCheckIds ?? []) named.add(id);
  const existing = named.size > 0
    ? new Set((await prisma.pathCheck.findMany({ where: { id: { in: Array.from(named) } }, select: { id: true } })).map((c) => c.id))
    : new Set<string>();

  const desired = new Map<string, Set<string>>(); // scheduleId → checkIds
  for (const s of schedules) {
    if (scheduleTarget(s) !== "pathChecks") continue;
    const shape = shapeById.get(s.id);
    if (!shape || !s.enabled || !isInWindow(shape, now)) continue;
    desired.set(s.id, new Set(s.pathCheckIds.filter((id) => existing.has(id))));
  }

  const openRows = await prisma.pathCheckMaintenanceWindow.findMany({
    where: { endedAt: null },
    select: { id: true, pathCheckId: true, scheduleId: true },
  });
  if (desired.size === 0 && openRows.length === 0) return;

  const toClose: Array<{ id: string; pathCheckId: string; scheduleId: string | null; reason: string }> = [];
  const openPairs = new Set<string>();
  for (const row of openRows) {
    const sched = row.scheduleId ? scheduleById.get(row.scheduleId) : undefined;
    const reason = !sched ? "deleted"
      : !sched.enabled ? "disabled"
        : !desired.has(sched.id) ? "schedule"
          : !desired.get(sched.id)!.has(row.pathCheckId) ? "criteria"
            : null;
    if (reason) toClose.push({ ...row, reason });
    else openPairs.add(`${row.pathCheckId}|${row.scheduleId}`);
  }

  const candidates: Array<{ pathCheckId: string; scheduleId: string }> = [];
  for (const [scheduleId, ids] of desired) {
    for (const pathCheckId of ids) {
      if (!openPairs.has(`${pathCheckId}|${scheduleId}`)) candidates.push({ pathCheckId, scheduleId });
    }
  }
  // Operator release holds for the CURRENT occurrence, as for assets.
  let toOpen = candidates;
  if (candidates.length > 0) {
    const released = await prisma.pathCheckMaintenanceWindow.findMany({
      where: {
        endReason: "operator",
        pathCheckId: { in: Array.from(new Set(candidates.map((c) => c.pathCheckId))) },
        scheduleId: { in: Array.from(new Set(candidates.map((c) => c.scheduleId))) },
        endedAt: { not: null },
      },
      select: { pathCheckId: true, scheduleId: true, endedAt: true },
    });
    const latest = new Map<string, number>();
    for (const r of released) {
      const key = `${r.pathCheckId}|${r.scheduleId}`;
      latest.set(key, Math.max(latest.get(key) ?? 0, r.endedAt!.getTime()));
    }
    toOpen = candidates.filter((c) => {
      const releasedAt = latest.get(`${c.pathCheckId}|${c.scheduleId}`);
      if (releasedAt == null) return true;
      const occ = currentWindow(shapeById.get(c.scheduleId)!, now);
      return occ ? releasedAt < occ.start.getTime() : true;
    });
  }
  if (toClose.length === 0 && toOpen.length === 0) return;

  const before = new Map<string, number>();
  for (const r of openRows) before.set(r.pathCheckId, (before.get(r.pathCheckId) ?? 0) + 1);
  const after = new Map(before);
  for (const c of toClose) after.set(c.pathCheckId, (after.get(c.pathCheckId) ?? 0) - 1);
  for (const o of toOpen) after.set(o.pathCheckId, (after.get(o.pathCheckId) ?? 0) + 1);
  const entering = [...after].filter(([id, n]) => n > 0 && (before.get(id) ?? 0) === 0).map(([id]) => id);
  // A check deleted mid-window cascaded its rows away, so it never shows up
  // here — and has no agents left to tell.
  const exiting = [...after].filter(([id, n]) => n <= 0 && (before.get(id) ?? 0) > 0).map(([id]) => id);

  const closesByReason = new Map<string, string[]>();
  for (const c of toClose) closesByReason.set(c.reason, [...(closesByReason.get(c.reason) ?? []), c.id]);
  const writes: any[] = [...closesByReason].map(([reason, ids]) =>
    prisma.pathCheckMaintenanceWindow.updateMany({ where: { id: { in: ids } }, data: { endedAt: now, endReason: reason } }),
  );
  if (toOpen.length > 0) {
    writes.push(prisma.pathCheckMaintenanceWindow.createMany({
      data: toOpen.map((o) => ({
        pathCheckId: o.pathCheckId,
        scheduleId: o.scheduleId,
        scheduleName: scheduleById.get(o.scheduleId)?.name ?? "(unknown)",
        startedAt: now,
      })),
    }));
  }
  await prisma.$transaction(writes);

  const names = await pathCheckNames([...entering, ...exiting]);
  const openNames = new Map<string, string[]>();
  for (const o of toOpen) openNames.set(o.pathCheckId, [...(openNames.get(o.pathCheckId) ?? []), scheduleById.get(o.scheduleId)?.name ?? "(unknown)"]);
  const closeReasons = new Map<string, string>();
  for (const c of toClose) closeReasons.set(c.pathCheckId, c.reason);
  await logEventsBatch([
    ...entering.map((id) => ({
      action: "path_check.maintenance_entered",
      resourceType: "path-check",
      resourceId: id,
      resourceName: names.get(id) ?? id,
      actor: SYSTEM_ACTOR,
      message: `Path check "${names.get(id) ?? id}" entered maintenance (${(openNames.get(id) ?? []).join(", ") || "schedule"}) — runs paused, alerts frozen`,
      details: { schedules: openNames.get(id) ?? [] },
    })),
    ...exiting.map((id) => ({
      action: "path_check.maintenance_exited",
      resourceType: "path-check",
      resourceId: id,
      resourceName: names.get(id) ?? id,
      actor: SYSTEM_ACTOR,
      message: `Path check "${names.get(id) ?? id}" left maintenance — runs resume`,
      details: { reason: closeReasons.get(id) ?? "schedule" },
    })),
  ]);
  await refreshPathCheckAgents([...entering, ...exiting]);

  // Spent ad-hoc one-shots delete themselves, as the asset pill's do.
  const ended = Array.from(new Set(toClose.filter((c) => c.reason === "schedule" && c.scheduleId).map((c) => c.scheduleId as string)));
  const spent = ended
    .map((id) => scheduleById.get(id))
    .filter((s): s is ScheduleRow => !!s)
    .filter((s) => {
      const shape = shapeById.get(s.id) ?? null;
      return scheduleTarget(s) === "pathChecks" && isAdhocShape(s, shape) && shape != null && nextWindow(shape, now) == null;
    });
  if (spent.length > 0) {
    await prisma.maintenanceSchedule.deleteMany({ where: { id: { in: spent.map((s) => s.id) } } });
    await logEventsBatch(spent.map((s) => ({
      action: "maintenance_schedule.deleted",
      resourceType: "maintenance-schedule",
      resourceId: s.id,
      resourceName: s.name,
      actor: SYSTEM_ACTOR,
      message: `Ad-hoc maintenance schedule "${s.name}" removed (window ended)`,
      details: { reason: "adhoc-spent", target: "pathChecks" },
    })));
  }
}

/** Ids of every path check in maintenance right now — the engine's and the
 *  escalation sweep's gate (business rule 135). One read of the open rows,
 *  which are few (at most the checks × their covering schedules). */
export async function pathCheckIdsInMaintenance(): Promise<Set<string>> {
  const rows = await prisma.pathCheckMaintenanceWindow.findMany({
    // A disabled check is off, not held (rule 167(b)): its alerts are retired
    // rather than frozen through the window.
    where: { endedAt: null, pathCheck: { enabled: true } },
    select: { pathCheckId: true },
    distinct: ["pathCheckId"],
  });
  return new Set(rows.map((r) => r.pathCheckId));
}

export interface PathCheckMaintenanceState {
  inMaintenance: boolean;
  windows: Array<{
    scheduleId: string | null;
    scheduleName: string;
    startedAt: Date;
    /** End of the current occurrence, SERVER-LOCAL wall clock "YYYY-MM-DDTHH:MM" — the only form to display. */
    until: string | null;
    /** The same end as an instant, for a countdown. */
    untilUtc: string | null;
  }>;
}

/**
 * Open windows per check, with the current occurrence's end — the Path Monitor
 * list's Maintenance column and `GET /path-checks` rows. One read of open rows
 * plus one of their schedules; checks with no open row are absent.
 */
export async function getPathCheckMaintenanceStates(checkIds?: string[]): Promise<Map<string, PathCheckMaintenanceState>> {
  const rows = await prisma.pathCheckMaintenanceWindow.findMany({
    where: { endedAt: null, ...(checkIds ? { pathCheckId: { in: checkIds } } : {}) },
    orderBy: { startedAt: "asc" },
    select: { pathCheckId: true, scheduleId: true, scheduleName: true, startedAt: true },
  });
  const out = new Map<string, PathCheckMaintenanceState>();
  if (rows.length === 0) return out;
  const scheduleIds = Array.from(new Set(rows.map((r) => r.scheduleId).filter((id): id is string => !!id)));
  const schedules = await prisma.maintenanceSchedule.findMany({ where: { id: { in: scheduleIds } }, select: { id: true, name: true, schedule: true } });
  const now = new Date();
  const endById = new Map<string, Date | null>();
  for (const s of schedules) {
    const shape = parseStoredShape(s);
    endById.set(s.id, shape ? currentWindow(shape, now)?.end ?? null : null);
  }
  for (const r of rows) {
    const end = r.scheduleId ? endById.get(r.scheduleId) ?? null : null;
    const st = out.get(r.pathCheckId) ?? { inMaintenance: true, windows: [] };
    st.windows.push({
      scheduleId: r.scheduleId,
      scheduleName: r.scheduleName,
      startedAt: r.startedAt,
      until: end ? formatLocalIsoMinute(end) : null,
      untilUtc: end ? end.toISOString() : null,
    });
    out.set(r.pathCheckId, st);
  }
  return out;
}

export interface PathCheckMaintenanceInfo extends PathCheckMaintenanceState {
  /** Every schedule naming this check, in or out of window. */
  schedules: Array<{
    id: string;
    name: string;
    enabled: boolean;
    kind: "oneshot" | "recurring";
    activeNow: boolean;
    /** SERVER-LOCAL wall clock of the next occurrence, or null. */
    nextStart: string | null;
    nextEnd: string | null;
  }>;
}

/** One check's maintenance picture — `GET /maintenance-schedules/path-checks/:id`. */
export async function getPathCheckMaintenanceInfo(checkId: string): Promise<PathCheckMaintenanceInfo> {
  const check = await prisma.pathCheck.findUnique({ where: { id: checkId }, select: { id: true } });
  if (!check) throw new AppError(404, "Path check not found");
  const [states, schedules] = await Promise.all([
    getPathCheckMaintenanceStates([checkId]),
    prisma.maintenanceSchedule.findMany({ where: { pathCheckIds: { has: checkId } }, orderBy: { name: "asc" } }),
  ]);
  const now = new Date();
  const st = states.get(checkId) ?? { inMaintenance: false, windows: [] };
  return {
    ...st,
    schedules: schedules.flatMap((s) => {
      const shape = parseStoredShape(s);
      if (!shape) return [];
      const next = nextWindow(shape, now);
      return [{
        id: s.id,
        name: s.name,
        enabled: s.enabled,
        kind: shape.kind,
        activeNow: s.enabled && isInWindow(shape, now),
        nextStart: next ? formatLocalIsoMinute(next.start) : null,
        nextEnd: next ? formatLocalIsoMinute(next.end) : null,
      }];
    }),
  };
}

/**
 * End a check's maintenance NOW (the row menu's "End maintenance", `POST
 * /maintenance-schedules/path-checks/:id/release`). Closes every open window
 * `endReason: "operator"` — which the reconcile honours for the rest of the
 * current occurrence, so a recurring schedule takes the check again next time —
 * deletes an ad-hoc schedule it ended (it can never fire again), and resumes
 * the check on its agents straight away. False when nothing was open.
 */
export async function operatorReleasePathCheck(checkId: string, actor?: string): Promise<boolean> {
  const check = await prisma.pathCheck.findUnique({ where: { id: checkId }, select: { id: true, name: true } });
  if (!check) throw new AppError(404, "Path check not found");
  const open = await prisma.pathCheckMaintenanceWindow.findMany({
    where: { pathCheckId: checkId, endedAt: null },
    select: { id: true, scheduleId: true },
  });
  if (open.length === 0) return false;
  const now = new Date();
  await prisma.pathCheckMaintenanceWindow.updateMany({
    where: { id: { in: open.map((o) => o.id) } },
    data: { endedAt: now, endReason: "operator" },
  });
  const scheduleIds = Array.from(new Set(open.map((o) => o.scheduleId).filter((id): id is string => !!id)));
  const schedules = await prisma.maintenanceSchedule.findMany({ where: { id: { in: scheduleIds } } });
  const adhoc = schedules.filter((s) => isAdhocShape(s, parseStoredShape(s)) && scheduleTarget(s) === "pathChecks");
  if (adhoc.length > 0) {
    await prisma.maintenanceSchedule.deleteMany({ where: { id: { in: adhoc.map((s) => s.id) } } });
  }
  await logEvent({
    action: "path_check.maintenance_exited",
    resourceType: "path-check",
    resourceId: check.id,
    resourceName: check.name,
    actor,
    message: `Path check "${check.name}" taken out of maintenance by an operator — runs resume`,
    details: { reason: "operator", adhocDeleted: adhoc.map((s) => s.name) },
  });
  await refreshPathCheckAgents([checkId]);
  return true;
}

/**
 * A deleted check leaves every schedule naming it (called by
 * `pathCheckService.deleteCheck`). A schedule left naming no check is deleted
 * rather than saved targetless — `normalizeInput` would refuse that row on its
 * next edit, and it could never fire again (the asset side's
 * removeAssetFromSchedule makes the same call). Its windows cascaded with the
 * check.
 */
export async function dropPathCheckFromSchedules(checkId: string, actor?: string): Promise<void> {
  const rows = await prisma.maintenanceSchedule.findMany({ where: { pathCheckIds: { has: checkId } } });
  if (rows.length === 0) return;
  const emptied = rows.filter((r) => r.pathCheckIds.every((id) => id === checkId));
  const narrowed = rows.filter((r) => !emptied.includes(r));
  await prisma.$transaction([
    ...narrowed.map((r) => prisma.maintenanceSchedule.update({
      where: { id: r.id },
      data: { pathCheckIds: r.pathCheckIds.filter((id) => id !== checkId) },
    })),
    ...(emptied.length ? [prisma.maintenanceSchedule.deleteMany({ where: { id: { in: emptied.map((r) => r.id) } } })] : []),
  ]);
  await logEventsBatch(emptied.map((r) => ({
    action: "maintenance_schedule.deleted",
    resourceType: "maintenance-schedule",
    resourceId: r.id,
    resourceName: r.name,
    actor,
    message: `Maintenance schedule "${r.name}" deleted (its last path check was deleted)`,
    details: { reason: "last-path-check-deleted", pathCheckId: checkId },
  })));
}

// Serialized + coalesced: an in-flight run never overlaps another, and a call
// made during a run (a CRUD mutation racing the 30s tick) queues exactly one
// follow-up so the mutation is guaranteed to be reflected by a run that
// STARTED after it.
let inFlight: Promise<void> | null = null;
let followUp: Promise<void> | null = null;

export function reconcileMaintenance(): Promise<void> {
  if (inFlight) {
    if (!followUp) {
      followUp = inFlight
        .catch(() => {})
        .then(() => {
          followUp = null;
          return reconcileMaintenance();
        });
    }
    return followUp;
  }
  inFlight = runReconcile()
    .catch((err: any) => {
      logger.warn({ err: err?.message ?? String(err) }, "maintenance reconcile failed (non-fatal)");
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

async function runReconcile(): Promise<void> {
  const now = new Date();
  const schedules = await prisma.maintenanceSchedule.findMany();
  const scheduleById = new Map(schedules.map((s) => [s.id, s]));

  // Desired (asset, schedule) pairs for every schedule active RIGHT NOW.
  const desired = new Map<string, Set<string>>(); // scheduleId → assetIds
  const shapeById = new Map<string, MaintenanceScheduleShape>();
  const active: typeof schedules = [];
  for (const s of schedules) {
    const shape = parseStoredShape(s);
    if (!shape) continue;
    shapeById.set(s.id, shape);
    if (!s.enabled || !isInWindow(shape, now)) continue;
    active.push(s);
  }
  // Every active schedule's targets in one batch — one fleet read for all the
  // tree filters, however many windows are open (resolveTargetIdsMany).
  if (active.length > 0) {
    const targetSets = await resolveTargetIdsMany(
      active.map((s) => ({ filter: maintenanceFilterOf(s), assetIds: s.assetIds })),
    );
    active.forEach((s, i) => desired.set(s.id, targetSets[i]!));
  }

  // Path checks first (business rule 135): their diff is independent of the
  // asset one, which returns early on a quiet tick.
  await reconcilePathCheckWindows(schedules, shapeById, now);

  // Live holds — the other kind of holder (business rule 80). An expired one
  // is deleted HERE rather than by whoever forgot to release it: the whole
  // point of the cap is that it survives the release not running at all.
  const expiredHolds = await prisma.maintenanceHold.findMany({
    where:  { expiresAt: { lte: now } },
    select: { id: true, assetId: true, kind: true, label: true },
  });
  if (expiredHolds.length > 0) {
    await prisma.maintenanceHold.deleteMany({ where: { id: { in: expiredHolds.map((x) => x.id) } } });
    logger.warn(
      { count: expiredHolds.length, kinds: Array.from(new Set(expiredHolds.map((x) => x.kind))) },
      "maintenance holds expired before anything released them — the assets leave maintenance and resume alerting",
    );
  }
  const liveHolds = await prisma.maintenanceHold.findMany({
    where:  { expiresAt: { gt: now } },
    select: { assetId: true, kind: true, label: true },
  });
  // Same shape as `desired`, keyed by hold kind so the diff below can treat a
  // hold exactly like a schedule: "assetId|<holder>" either has an open window
  // or needs one.
  const heldByKind = new Map<string, Set<string>>();
  const holdLabelByKind = new Map<string, string>();
  for (const hold of liveHolds) {
    holdLabelByKind.set(hold.kind, hold.label);
    const set = heldByKind.get(hold.kind) ?? new Set<string>();
    set.add(hold.assetId);
    heldByKind.set(hold.kind, set);
  }

  const openRows = await prisma.assetMaintenanceWindow.findMany({
    where: { endedAt: null },
    select: { id: true, assetId: true, scheduleId: true, holdKind: true, scheduleName: true },
  });

  // ── Diff ──────────────────────────────────────────────────────────────────
  const toClose: Array<{ id: string; assetId: string; scheduleId: string | null; reason: string }> = [];
  const openPairs = new Set<string>(); // "assetId|scheduleId" for rows staying open
  const openHoldPairs = new Set<string>(); // "assetId|holdKind" for hold rows staying open
  for (const row of openRows) {
    // A hold's window answers to its hold, never to the schedule table — and
    // it has no scheduleId, so letting it fall through would close it as an
    // orphan on the very next tick after it opened.
    if (row.holdKind) {
      if (heldByKind.get(row.holdKind)?.has(row.assetId)) {
        openHoldPairs.add(`${row.assetId}|${row.holdKind}`);
      } else {
        // The hold was released, or it expired and was deleted above.
        const expired = expiredHolds.some((x) => x.assetId === row.assetId && x.kind === row.holdKind);
        toClose.push({
          id: row.id,
          assetId: row.assetId,
          scheduleId: null,
          reason: expired ? "expired" : "released",
        });
      }
      continue;
    }
    const sched = row.scheduleId ? scheduleById.get(row.scheduleId) : undefined;
    if (!sched) {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "deleted" });
    } else if (!sched.enabled) {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "disabled" });
    } else if (!desired.has(sched.id)) {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "schedule" });
    } else if (!desired.get(sched.id)!.has(row.assetId)) {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "criteria" });
    } else {
      openPairs.add(`${row.assetId}|${row.scheduleId}`);
    }
  }

  // Candidate opens = desired pairs without an open row.
  const candidateOpens: Array<{ assetId: string; scheduleId: string }> = [];
  for (const [scheduleId, assetIds] of desired) {
    for (const assetId of assetIds) {
      if (!openPairs.has(`${assetId}|${scheduleId}`)) candidateOpens.push({ assetId, scheduleId });
    }
  }

  // Operator-release suppression: skip a candidate pair when the operator
  // ended maintenance during THIS occurrence of that schedule.
  let toOpen = candidateOpens;
  if (candidateOpens.length > 0) {
    const released = await prisma.assetMaintenanceWindow.findMany({
      where: {
        endReason: "operator",
        assetId: { in: Array.from(new Set(candidateOpens.map((c) => c.assetId))) },
        scheduleId: { in: Array.from(new Set(candidateOpens.map((c) => c.scheduleId))) },
        endedAt: { not: null },
      },
      select: { assetId: true, scheduleId: true, endedAt: true },
    });
    const latestRelease = new Map<string, number>();
    for (const r of released) {
      const key = `${r.assetId}|${r.scheduleId}`;
      const t = r.endedAt!.getTime();
      if ((latestRelease.get(key) ?? 0) < t) latestRelease.set(key, t);
    }
    toOpen = candidateOpens.filter((c) => {
      const releasedAt = latestRelease.get(`${c.assetId}|${c.scheduleId}`);
      if (releasedAt == null) return true;
      const occ = currentWindow(shapeById.get(c.scheduleId)!, now);
      return occ ? releasedAt < occ.start.getTime() : true;
    });
  }

  // Hold opens. No operator-release suppression arm: a hold is minutes long and
  // has no recurrence to be inside of, so "this occurrence" has no meaning —
  // an operator who releases one has released it, and the code that took it
  // releases the holder on its way out (operatorReleaseAsset deletes holds).
  const holdOpens: Array<{ assetId: string; holdKind: string; label: string }> = [];
  for (const [kind, assetIds] of heldByKind) {
    for (const assetId of assetIds) {
      if (openHoldPairs.has(`${assetId}|${kind}`)) continue;
      holdOpens.push({ assetId, holdKind: kind, label: holdLabelByKind.get(kind) ?? kind });
    }
  }

  if (toClose.length === 0 && toOpen.length === 0 && holdOpens.length === 0) {
    await pruneOldWindows(now);
    return;
  }

  // Per-asset open-row accounting → who ENTERS (0 → >0) and who EXITS (>0 → 0).
  const beforeCount = new Map<string, number>();
  for (const row of openRows) beforeCount.set(row.assetId, (beforeCount.get(row.assetId) ?? 0) + 1);
  const afterCount = new Map<string, number>(beforeCount);
  for (const c of toClose) afterCount.set(c.assetId, (afterCount.get(c.assetId) ?? 0) - 1);
  for (const o of toOpen) afterCount.set(o.assetId, (afterCount.get(o.assetId) ?? 0) + 1);
  for (const o of holdOpens) afterCount.set(o.assetId, (afterCount.get(o.assetId) ?? 0) + 1);

  const entering = Array.from(afterCount.entries())
    .filter(([assetId, n]) => n > 0 && (beforeCount.get(assetId) ?? 0) === 0)
    .map(([assetId]) => assetId);
  const exiting = Array.from(afterCount.entries())
    .filter(([assetId, n]) => n <= 0 && (beforeCount.get(assetId) ?? 0) > 0)
    .map(([assetId]) => assetId);

  // ── Window-row writes (grouped) ───────────────────────────────────────────
  const closesByReason = new Map<string, string[]>();
  for (const c of toClose) {
    const list = closesByReason.get(c.reason) ?? [];
    list.push(c.id);
    closesByReason.set(c.reason, list);
  }
  const writes: any[] = [];
  for (const [reason, ids] of closesByReason) {
    writes.push(
      prisma.assetMaintenanceWindow.updateMany({
        where: { id: { in: ids } },
        data: { endedAt: now, endReason: reason },
      }),
    );
  }
  if (toOpen.length > 0) {
    writes.push(
      prisma.assetMaintenanceWindow.createMany({
        data: toOpen.map((o) => ({
          assetId: o.assetId,
          scheduleId: o.scheduleId,
          scheduleName: scheduleById.get(o.scheduleId)?.name ?? "(unknown)",
          startedAt: now,
        })),
      }),
    );
  }
  if (holdOpens.length > 0) {
    writes.push(
      prisma.assetMaintenanceWindow.createMany({
        // scheduleId stays null and the label lands in scheduleName — the chart
        // band and the asset's Maintenance tab read that column and neither
        // needs to know a schedule was never involved.
        data: holdOpens.map((o) => ({
          assetId: o.assetId,
          scheduleId: null,
          holdKind: o.holdKind,
          scheduleName: o.label,
          startedAt: now,
        })),
      }),
    );
  }
  await prisma.$transaction(writes);

  // ── Status flips (grouped updateMany per target status) ──────────────────
  // ENTERS: park the current status and flip to maintenance. An asset the
  // operator had ALREADY set to "maintenance" parks "maintenance" verbatim —
  // exit restores the operator's manual state, no loop.
  if (entering.length > 0) {
    const rows = await prisma.asset.findMany({
      where: { id: { in: entering } },
      select: { id: true, status: true, hostname: true },
    });
    const byStatus = new Map<string, string[]>();
    for (const r of rows) {
      const list = byStatus.get(r.status) ?? [];
      list.push(r.id);
      byStatus.set(r.status, list);
    }
    await prisma.$transaction(
      Array.from(byStatus.entries()).map(([status, ids]) =>
        prisma.asset.updateMany({
          where: { id: { in: ids } },
          data: {
            status: "maintenance" as any,
            maintenanceReturnStatus: status as any,
            statusChangedAt: now,
            statusChangedBy: SYSTEM_ACTOR,
          },
        }),
      ),
    );
    const nameById = new Map(rows.map((r) => [r.id, r.hostname ?? r.id]));
    const openNamesByAsset = new Map<string, string[]>();
    for (const o of toOpen) {
      const list = openNamesByAsset.get(o.assetId) ?? [];
      list.push(scheduleById.get(o.scheduleId)?.name ?? "(unknown)");
      openNamesByAsset.set(o.assetId, list);
    }
    for (const o of holdOpens) {
      const list = openNamesByAsset.get(o.assetId) ?? [];
      list.push(o.label);
      openNamesByAsset.set(o.assetId, list);
    }
    const schedNames = (assetId: string) => openNamesByAsset.get(assetId) ?? [];
    await logEventsBatch(
      entering.map((assetId) => ({
        action: "maintenance.entered",
        resourceType: "asset",
        resourceId: assetId,
        resourceName: nameById.get(assetId) ?? assetId,
        actor: SYSTEM_ACTOR,
        message: `Entered maintenance mode (${schedNames(assetId).join(", ") || "schedule"})`,
        details: { schedules: schedNames(assetId) },
      })),
    );
    // Deliberately NO alert sweep here: entering a window never retires a
    // live alert (business rule 16). It stays frozen through the window and
    // recovers, or doesn't, on its own evidence once polling resumes.
  }

  // EXITS: restore the parked status — but only when status is still
  // "maintenance" (an operator or guarded system writer that moved it since
  // is respected). The parked column is cleared for every exiting asset
  // either way (no longer scheduler-managed).
  if (exiting.length > 0) {
    const rows = await prisma.asset.findMany({
      where: { id: { in: exiting } },
      select: { id: true, status: true, maintenanceReturnStatus: true, hostname: true },
    });
    const restorable = rows.filter((r) => r.status === "maintenance");
    const byReturn = new Map<string, string[]>();
    for (const r of restorable) {
      const target = r.maintenanceReturnStatus ?? "active";
      const list = byReturn.get(target) ?? [];
      list.push(r.id);
      byReturn.set(target, list);
    }
    const others = rows.filter((r) => r.status !== "maintenance").map((r) => r.id);
    const txn: any[] = Array.from(byReturn.entries()).map(([status, ids]) =>
      prisma.asset.updateMany({
        where: { id: { in: ids } },
        data: {
          status: status as any,
          maintenanceReturnStatus: null,
          statusChangedAt: now,
          statusChangedBy: SYSTEM_ACTOR,
        },
      }),
    );
    if (others.length > 0) {
      txn.push(
        prisma.asset.updateMany({
          where: { id: { in: others } },
          data: { maintenanceReturnStatus: null },
        }),
      );
    }
    await prisma.$transaction(txn);
    await logEventsBatch(
      rows.map((r) => ({
        action: "maintenance.exited",
        resourceType: "asset",
        resourceId: r.id,
        resourceName: r.hostname ?? r.id,
        actor: SYSTEM_ACTOR,
        message:
          r.status === "maintenance"
            ? `Exited maintenance mode (status restored to ${r.maintenanceReturnStatus ?? "active"})`
            : "Exited maintenance mode (status left as-is — changed while in maintenance)",
        details: { restored: r.status === "maintenance", returnStatus: r.maintenanceReturnStatus },
      })),
    );
  }

  // ── Self-heal ─────────────────────────────────────────────────────────────
  // Assets that REMAIN in maintenance but whose status was clobbered by an
  // unguarded system writer: re-flip and absorb the clobbered value so exit
  // restores what that writer wanted. (Operator moves never land here — the
  // assets PUT route closes the windows synchronously first.)
  const enteringSet = new Set(entering);
  const staying = Array.from(afterCount.entries())
    .filter(([assetId, n]) => n > 0 && !enteringSet.has(assetId))
    .map(([assetId]) => assetId);
  await selfHealStatuses(staying, now);

  // ── Spent ad-hoc cleanup ──────────────────────────────────────────────────
  // Single-asset one-shots whose window just ended by SCHEDULE (occurrence
  // over) can never fire again — delete them so the pill's "enter maintenance
  // until…" artifacts don't accumulate in the Schedules list. Disabled-closes
  // are an operator choice and criteria/deleted reasons can't apply to the
  // ad-hoc shape, so only reason "schedule" qualifies; the nextWindow guard
  // keeps an edited-to-the-future one-shot alive.
  const endedScheduleIds = Array.from(new Set(
    toClose.filter((c) => c.reason === "schedule" && c.scheduleId).map((c) => c.scheduleId as string),
  ));
  const spentAdhoc = endedScheduleIds
    .map((id) => scheduleById.get(id))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .filter((s) => {
      const shape = shapeById.get(s.id) ?? null;
      return isAdhocShape(s, shape) && shape != null && nextWindow(shape, now) == null;
    });
  if (spentAdhoc.length > 0) {
    await prisma.maintenanceSchedule.deleteMany({ where: { id: { in: spentAdhoc.map((s) => s.id) } } });
    await logEventsBatch(
      spentAdhoc.map((s) => ({
        action: "maintenance_schedule.deleted",
        resourceType: "maintenance-schedule",
        resourceId: s.id,
        resourceName: s.name,
        actor: SYSTEM_ACTOR,
        message: `Ad-hoc maintenance schedule "${s.name}" removed (window ended)`,
        details: { reason: "adhoc-spent" },
      })),
    );
  }

  await pruneOldWindows(now);
}

/** Re-flip clobbered in-maintenance assets; absorb the clobbered status. */
async function selfHealStatuses(assetIds: string[], now: Date): Promise<void> {
  if (assetIds.length === 0) return;
  const clobbered = await prisma.asset.findMany({
    where: { id: { in: assetIds }, status: { not: "maintenance" as any } },
    select: { id: true, status: true, hostname: true },
  });
  if (clobbered.length === 0) return;
  const byStatus = new Map<string, string[]>();
  for (const r of clobbered) {
    const list = byStatus.get(r.status) ?? [];
    list.push(r.id);
    byStatus.set(r.status, list);
  }
  await prisma.$transaction(
    Array.from(byStatus.entries()).map(([status, ids]) =>
      prisma.asset.updateMany({
        where: { id: { in: ids } },
        data: {
          status: "maintenance" as any,
          maintenanceReturnStatus: status as any,
          statusChangedAt: now,
          statusChangedBy: SYSTEM_ACTOR,
        },
      }),
    ),
  );
  logger.info(
    { count: clobbered.length },
    "maintenance self-heal: re-flipped assets whose status was changed by a system writer mid-window",
  );
}

async function pruneOldWindows(now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  await prisma.assetMaintenanceWindow.deleteMany({ where: { endedAt: { lt: cutoff } } });
  await prisma.pathCheckMaintenanceWindow.deleteMany({ where: { endedAt: { lt: cutoff } } });
}
