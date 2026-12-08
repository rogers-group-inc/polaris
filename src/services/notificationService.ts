/**
 * src/services/notificationService.ts
 *
 * Read + lifecycle for triggered notifications (the View tab + asset-details
 * tab). Region-scoped listing, batch acknowledge/clear (no per-row awaits),
 * and the per-asset bundle. The engine writes notifications; this module is
 * the operator-facing read/lifecycle side.
 */

import { prisma } from "../db.js";
// A value import (not `import type`): the suppression sweep resets the per-tier
// band runs, a Json column, and that needs Prisma.DbNull at runtime.
import { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { logEvent, logEventsBatch } from "./eventLogService.js";
import { findRulesMatchingAsset } from "./notificationRuleService.js";
import { effectiveAckNoteForSeverity, parseSeverityBands, alertOwnerOf, isDownDetectionTrigger, ruleAlertsWhenDependencyDown, expandResetActions, parseEscalationFired, type Trigger } from "./notificationTypes.js";
import { higherAlertSeverity } from "../utils/alertSeverity.js";
import { recoveredConditionSuffix } from "../utils/triggerSummary.js";

// Both moved to utils/tagNormalize (a leaf) so regionHierarchyService can use
// them without closing an import cycle through this file. Re-exported here
// because several modules already import them from this path.
export { REGION_TAG_PREFIX, stripRegionPrefix } from "../utils/tagNormalize.js";

interface ListFilters {
  severity?: string[];
  acknowledged?: boolean;
  assetId?: string;
  region?: string[];
  search?: string;
  includeCleared?: boolean;
  // triggeredAt window — the assistant's correlation lookups ("what else
  // fired around 02:00?"). Either bound may be omitted.
  triggeredFrom?: Date;
  triggeredTo?: Date;
}

export interface ListParams {
  /** Viewer effective region tags. Empty = unrestricted (see everything). */
  viewerRegionTags: string[];
  filters?: ListFilters;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

const SORTABLE = new Set(["triggeredAt", "severity", "assetHostname", "acknowledged", "message"]);

/**
 * Build the region-scope `where` fragment. A viewer with no region tags is
 * unrestricted. Otherwise they see notifications whose snapshotted regionTags
 * intersect their tags, PLUS unscoped notifications (empty regionTags — system
 * alerts not tied to a region, which can't be region-filtered).
 */
function regionScopeWhere(viewerRegionTags: string[]): Prisma.NotificationWhereInput | undefined {
  if (!viewerRegionTags || viewerRegionTags.length === 0) return undefined;
  return {
    OR: [
      { regionTags: { isEmpty: true } },
      { regionTags: { hasSome: viewerRegionTags } },
    ],
  };
}

/**
 * Include + flatten for the automation's acknowledge-note policy.
 *
 * Every list surface has to know whether acknowledging a row needs a note
 * BEFORE the operator clicks (the modal marks the field required, the phone
 * opens a note sheet instead of one-tapping), so it rides each row as a plain
 * boolean rather than making the client fetch the automation. Rule-less rows
 * — test alerts, and rows whose automation was deleted (ruleId is SetNull) —
 * read false: there is no policy left to enforce, and refusing to let anyone
 * close them out would be worse than a missing note.
 */
const ACK_POLICY_INCLUDE = {
  // severity + severityBands ride along because the policy is per SEVERITY: a
  // band may demand a note the base severity does not (effectiveFollowUp-
  // ForSeverity resolves which). Two small columns on a page of rows, and the
  // alternative — asking the client to fetch the automation and work it out —
  // would put the same resolution in four places (Alerts tab, phone, ack page,
  // push action) and let them disagree.
  rule: { select: { id: true, name: true, requireAckNote: true, severity: true, severityBands: true } },
  // An alert delivered through an AlertGroup takes its note policy from the
  // GROUP (business rule 75) — the group owns delivery, and "does closing this
  // out need a note" is a delivery policy. `enabled` rides along because a
  // disabled group owns nothing: its members go back to delivering on their
  // own, and an alert that outlives the switch-off falls back to the rule
  // rather than silently losing the gate.
  alertGroup: { select: { id: true, name: true, enabled: true, requireAckNote: true } },
} as const;

type RulePolicyRow = { id?: string; name?: string; requireAckNote: boolean; severity: string; severityBands: unknown };
type GroupPolicyRow = { id: string; name: string; enabled: boolean; requireAckNote: boolean };
type RowWithRulePolicy = { severity: string; rule?: RulePolicyRow | null; alertGroup?: GroupPolicyRow | null };

/** The note policy in force for ONE alert, at the severity it is sitting at.
 *  Resolved from whoever OWNS the alert's delivery — its group, else its
 *  automation. Owner-less rows (test alerts, deleted automations) read false —
 *  see the ACK_POLICY_INCLUDE note. */
function ackNotePolicyOf(row: RowWithRulePolicy): boolean {
  const owner = alertOwnerOf({
    severity: row.severity,
    rule: row.rule ? { ...row.rule, severityBands: parseSeverityBands(row.rule.severityBands) } : null,
    alertGroup: row.alertGroup ?? null,
  });
  if (!owner) return false;
  return effectiveAckNoteForSeverity(owner, row.severity);
}

/** The owner's NAME, for the surfaces that say what raised this — the ack
 *  page's "Automation" row, the Active Alerts widget's title. A grouped alert
 *  is named by its group: that is the thing the operator configured and the
 *  thing one acknowledgement covers. */
function alertOwnerNameOf(row: RowWithRulePolicy): { name: string | null; kind: "rule" | "group" | null } {
  const owner = alertOwnerOf({ severity: row.severity, rule: row.rule ?? null, alertGroup: row.alertGroup ?? null });
  return owner ? { name: owner.name, kind: owner.kind } : { name: null, kind: null };
}

export function withAckPolicy<T extends RowWithRulePolicy>(row: T): Omit<T, "rule" | "alertGroup"> & { requireAckNote: boolean } {
  const requireAckNote = ackNotePolicyOf(row);
  const { rule, alertGroup, ...rest } = row;
  return { ...rest, requireAckNote };
}

/**
 * Does this batch need a note that wasn't supplied? Pure so the rule can be
 * tested without a database — the count comes from one indexed query.
 *
 * A batch is refused WHOLE rather than partially applied: the route takes one
 * shared note for every id, so "acknowledge the ones that don't need a note"
 * would silently leave the important half of a selection open while reporting
 * success.
 */
export function ackNoteProblem(needyCount: number, batchSize: number, note: string): string | null {
  if (note.trim().length > 0 || needyCount <= 0) return null;
  return needyCount === 1 && batchSize === 1
    ? "This alert's automation requires a note when acknowledging — say what the problem is and what the fix was."
    : `${needyCount} of these alerts come from automations that require a note when acknowledging.`;
}

export async function listNotifications(params: ListParams) {
  const { viewerRegionTags, filters = {}, sortBy = "triggeredAt", sortDir = "desc" } = params;
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);

  const and: Prisma.NotificationWhereInput[] = [];
  if (!filters.includeCleared) and.push({ cleared: false });
  if (filters.severity && filters.severity.length > 0) and.push({ severity: { in: filters.severity } });
  if (typeof filters.acknowledged === "boolean") and.push({ acknowledged: filters.acknowledged });
  if (filters.assetId) and.push({ assetId: filters.assetId });
  if (filters.region && filters.region.length > 0) and.push({ regionTags: { hasSome: filters.region } });
  if (filters.triggeredFrom || filters.triggeredTo) {
    and.push({
      triggeredAt: {
        ...(filters.triggeredFrom ? { gte: filters.triggeredFrom } : {}),
        ...(filters.triggeredTo ? { lte: filters.triggeredTo } : {}),
      },
    });
  }
  if (filters.search) {
    and.push({
      OR: [
        { message: { contains: filters.search, mode: "insensitive" } },
        { assetHostname: { contains: filters.search, mode: "insensitive" } },
      ],
    });
  }
  const region = regionScopeWhere(viewerRegionTags);
  if (region) and.push(region);

  const where: Prisma.NotificationWhereInput = and.length > 0 ? { AND: and } : {};
  const orderField = SORTABLE.has(sortBy) ? sortBy : "triggeredAt";

  const [rows, total] = await Promise.all([
    prisma.notification.findMany({
      where,
      orderBy: { [orderField]: sortDir === "asc" ? "asc" : "desc" },
      take: limit,
      skip: offset,
      include: ACK_POLICY_INCLUDE,
    }),
    prisma.notification.count({ where }),
  ]);

  return { notifications: rows.map(withAckPolicy), total, limit, offset };
}

/**
 * One alert, for the acknowledge page (public/alert-ack.html).
 *
 * Region-scoped through the SAME predicate the list uses — an operator scoped
 * to a region must not reach an alert by typing its id — and returns null
 * rather than throwing when it misses, so the page can say "this alert isn't
 * here any more" instead of rendering an error. `rule.name` rides along because
 * the page shows what fired, and `requireAckNote` because it decides whether
 * the note field is optional (business rule 25 keeps the ENFORCEMENT in
 * acknowledgeNotifications; this is only what the form asks for).
 */
export async function getNotificationForViewer(
  id: string,
  viewerRegionTags: string[],
): Promise<(Record<string, unknown> & { requireAckNote: boolean }) | null> {
  const region = regionScopeWhere(viewerRegionTags);
  const row = await prisma.notification.findFirst({
    where: region ? { AND: [{ id }, region] } : { id },
    select: {
      id: true,
      message: true,
      severity: true,
      assetId: true,
      assetHostname: true,
      dimension: true,
      metric: true,
      triggeredAt: true,
      testRun: true,
      acknowledged: true,
      acknowledgedBy: true,
      acknowledgedAt: true,
      acknowledgeNote: true,
      cleared: true,
      clearedAt: true,
      // Quiet time (business rule 92): the page says when nobody has been
      // told yet, so an acknowledger is not surprised that no email arrived.
      quietHeldAt: true,
      quietSummarizedAt: true,
      // Business rule 145: the page says when the alert has gone over the
      // reader's head, and how far.
      escalationTier: true,
      escalatedAt: true,
      // A rule-less alert (a test fire, or one whose automation was deleted —
      // ruleId is SetNull) has no note policy left to enforce.
      rule: { select: { id: true, name: true, requireAckNote: true, severity: true, severityBands: true } },
      // An alert delivered through an AlertGroup is NAMED by its group
      // (business rule 75): that is the thing the operator configured, the
      // thing one acknowledgement covers, and the thing whose note policy is
      // being enforced on this page.
      alertGroup: { select: { id: true, name: true, enabled: true, requireAckNote: true } },
      // Which automations actually contributed — the page says "Switch health"
      // and then lists what raised it, so a reader is not left guessing which
      // check fired. Read off the alert's own snapshot; no extra query.
      members: true,
      dimensionCount: true,
    },
  });
  if (!row) return null;
  const { rule, alertGroup, ...rest } = row;
  const owner = alertOwnerNameOf(row);
  return {
    ...rest,
    // Unchanged for every ungrouped alert: the automation's name.
    ruleName: owner.name ?? rule?.name ?? null,
    ownerKind: owner.kind,
    groupName: alertGroup?.name ?? null,
    contributingRules: contributingRuleNames(row.members),
    requireAckNote: ackNotePolicyOf(row),
  };
}

/** The distinct automations that contributed to a grouped alert, in the order
 *  they first appear — read off the members snapshot, so no extra query and it
 *  still answers after the alert is cleared. */
function contributingRuleNames(members: unknown): string[] {
  if (!Array.isArray(members)) return [];
  const out: string[] = [];
  for (const m of members as { ruleName?: unknown }[]) {
    if (typeof m?.ruleName === "string" && m.ruleName && !out.includes(m.ruleName)) out.push(m.ruleName);
  }
  return out;
}

/**
 * Run each alert's automation reset actions before an OPERATOR clear.
 *
 * Lives here rather than in the engine because the engine owns the paths where
 * a condition recovered; this is the human one. Only alerts that are still
 * open and whose rule actually defines reset actions do any work, so the
 * common case is one extra indexed read.
 */
async function runResetActionsForCleared(ids: string[], actor: string): Promise<void> {
  const rows = await prisma.notification.findMany({
    // An alert delivered through an AlertGroup has its OWN reset actions
    // (business rule 75) and may well carry no automation-level ones, so the
    // filter widens from "has a rule" to "has an owner".
    where: {
      id: { in: ids }, cleared: false, OR: [{ ruleId: { not: null } }, { alertGroupId: { not: null } }],
      // A grouped alert still holding its first send was never announced, so
      // clearing it by hand resolves nothing anyone heard of (business rule 75).
      NOT: { firstSendDueAt: { not: null }, firstSentAt: null },
    },
    select: {
      id: true, message: true, severity: true, assetId: true, assetHostname: true, dimension: true, templateCtx: true,
      // Business rule 145: matched reset rows resolve against the owner's
      // trigger actions, and an escalation reset reads the tiers that sent.
      escalationFired: true,
      rule: { select: { id: true, name: true, scope: true, emailComposition: true, resetActions: true, severity: true, actions: true, severityBands: true, escalation: true } },
      alertGroup: { select: { id: true, name: true, enabled: true, emailComposition: true, resetActions: true, actions: true, escalation: true } },
    },
    take: 200,
  });
  // Resolve the OWNER per alert: the group when it has one, else the
  // automation. "Tell someone it ended" is a delivery policy, and delivery is
  // exactly what a group owns.
  const withActions = rows
    .map((r) => ({ row: r, owner: alertOwnerOf({ severity: r.severity, rule: r.rule, alertGroup: r.alertGroup }) }))
    .filter((e) => e.owner && Array.isArray(e.owner.resetActions) && e.owner.resetActions.length > 0);
  if (withActions.length === 0) return;

  // Imported lazily: notificationService is imported BY the recipient service
  // (stripRegionPrefix), so a top-level import here would close the cycle.
  const [{ executeActions }, { buildTemplateContext, setRecoverySentence }, { scopeRegionTagsOf }] = await Promise.all([
    import("./automationActionService.js"),
    import("../utils/notificationTemplate.js"),
    import("./notificationRecipientService.js"),
  ]);

  for (const { row: n, owner } of withActions) {
    const o = owner!;
    // Name the alert the way its fire did, so the "Resolved" subject reads as
    // the same alert: the fire's own {asset} / {dimension} / {dimension.suffix}
    // / {rule} when it snapshotted them (a grouped alert always does — "CORPLink
    // Auth · 3 devices — Path Monitor", not the lead host and the group's
    // name), else the row's host + component and the owner's name.
    const snap = clearedSubjectParts(n.templateCtx);
    const ctx = buildTemplateContext({
      asset: snap.asset ?? n.assetHostname ?? "",
      dimension: snap.dimension ?? n.dimension ?? "",
      ...(snap.dimensionSuffix !== undefined ? { dimensionSuffix: snap.dimensionSuffix } : {}),
      conditionSuffix: recoveredConditionSuffix(snap.conditionSuffix),
      severity: "resolved",
      time: new Date(),
      ruleName: snap.ruleName ?? o.name,
    });
    // Headline AND {message}: this context has no reading behind it, so without
    // the headline the email would state the severity and the hostname and
    // nothing about what happened.
    setRecoverySentence(ctx, `Resolved: ${ctx["rule"] || o.name} — ${ctx["asset"] || "alert"} cleared by ${actor}`);
    await executeActions(n.id, expandResetActions(o, parseEscalationFired(n.escalationFired)) as never, ctx, {
      // A group has no scope of its own; its members' scopes chose the devices
      // at fire time, and recipientDeviceRegion routing reads the ALERT's own
      // snapshotted region tags either way.
      scopeRegionTags: scopeRegionTagsOf((n.rule?.scope ?? {}) as never),
      assetId: n.assetId,
      // PROVENANCE stays the automation's — which automation raised this — even
      // when a group supplied the actions.
      ruleId: n.rule?.id,
      ruleName: o.name,
      ruleEmailComposition: (o.emailComposition ?? null) as never,
      actor,
    }).catch(() => { /* one bad alert must not stop the rest of the batch */ });
  }
}

/** The subject-naming tokens out of an alert's fire-time `templateCtx`
 *  snapshot — each one only when the snapshot holds it as a string. Pure. */
export function clearedSubjectParts(templateCtx: unknown): { asset?: string; dimension?: string; dimensionSuffix?: string; conditionSuffix?: string; ruleName?: string } {
  const snap = templateCtx && typeof templateCtx === "object" ? templateCtx as Record<string, unknown> : {};
  const pick = (k: string) => (typeof snap[k] === "string" ? snap[k] as string : undefined);
  const asset = pick("asset");
  const rule = pick("rule");
  return {
    ...(asset ? { asset } : {}),
    ...(rule ? { ruleName: rule } : {}),
    ...(pick("dimension") !== undefined ? { dimension: pick("dimension") } : {}),
    ...(pick("dimension.suffix") !== undefined ? { dimensionSuffix: pick("dimension.suffix") } : {}),
    ...(pick("condition.suffix") ? { conditionSuffix: pick("condition.suffix") } : {}),
  };
}

/** How an acknowledgement reached us — audit detail only, never a gate. */
export type AckSource = "ui" | "ack_page" | "web_push_action";

/**
 * Acknowledge a batch of notifications, stamping a shared optional note.
 * Skips rows already acknowledged. One updateMany; one audit Event.
 *
 * `acknowledgedBy` stays the plain actor string the Alerts surfaces render;
 * provenance rides the Event's details instead, so an emailed one-click
 * acknowledgement is distinguishable in the audit log without changing what
 * every existing reader of the column sees.
 */
export async function acknowledgeNotifications(
  ids: string[],
  actor: string,
  note?: string,
  opts?: { source?: AckSource },
): Promise<number> {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new AppError(400, "No notification ids provided");
  }
  const trimmed = (note ?? "").trim();
  // The note policy lives on the automation, so it has to be enforced HERE
  // rather than in the modal: this one function backs the Alerts tab, the
  // mobile list, the emailed one-click link and the web-push action button,
  // and three of those four can acknowledge without ever rendering a form.
  // One query, and only when no note was given. It FETCHES rather than counts
  // because the policy is per severity now (ackNotePolicyOf): "does this rule
  // demand a note" is a JSON question about the band the alert is sitting in,
  // which no SQL predicate on the rule row can answer. Bounded by the ids the
  // operator selected — not by fleet size — and it reads three small columns.
  if (trimmed.length === 0) {
    const candidates = await prisma.notification.findMany({
      where: { id: { in: ids }, acknowledged: false },
      select: { severity: true, rule: { select: { requireAckNote: true, severity: true, severityBands: true } } },
    });
    const needy = candidates.filter(ackNotePolicyOf).length;
    const problem = ackNoteProblem(needy, ids.length, trimmed);
    if (problem) throw new AppError(400, problem);
  }
  // Business rule 78a — the down alerts in this batch whose acknowledgement
  // the dependency-down alerts below them inherit. Read BEFORE the write so
  // only rows this call actually acknowledges cascade; bounded by the ids
  // the operator selected.
  const roots = await prisma.notification.findMany({
    where: { id: { in: ids }, acknowledged: false, ...ROOT_DOWN_ALERT_WHERE },
    select: { id: true, assetId: true, assetHostname: true },
  });
  const res = await prisma.notification.updateMany({
    where: { id: { in: ids }, acknowledged: false },
    data: {
      acknowledged: true,
      acknowledgedBy: actor,
      acknowledgedAt: new Date(),
      acknowledgeNote: trimmed.length > 0 ? trimmed : null,
    },
  });
  await logEvent({
    action: "notification.acknowledged",
    resourceType: "notification",
    actor,
    message: `Acknowledged ${res.count} notification${res.count === 1 ? "" : "s"}`,
    details: { ids, count: res.count, hasNote: trimmed.length > 0, source: opts?.source ?? "ui" },
  });
  if (roots.length > 0) {
    // Best-effort: the operator's own acknowledgement has landed; a failed
    // cascade leaves the dependency alerts open, never the root one.
    await cascadeRootCauseAcks(roots, actor, trimmed.length > 0 ? trimmed : null).catch(() => 0);
  }
  return res.count;
}

// ─── Business rule 78a — a dependency-down alert inherits its root cause's ack ──

/**
 * The root cause's own down alert: live, about a device, raised by its probe
 * (`metric: "monitorStatus"`, what a down automation stamps) rather than a
 * dependency-flavoured alert or a wizard test. Shared by the cascade and the
 * fire-time lookup so the two can never disagree about which alert counts.
 */
const ROOT_DOWN_ALERT_WHERE = {
  cleared: false,
  dependencyDown: false,
  testRun: false,
  metric: "monitorStatus",
  assetId: { not: null },
} satisfies Prisma.NotificationWhereInput;

/** An acknowledgement a dependency-down alert takes from its root cause's alert. */
export interface InheritedAck {
  notificationId: string;
  assetId: string;
  hostname: string | null;
  acknowledgedBy: string | null;
  acknowledgeNote: string | null;
  /** When the source alert was acknowledged. Null = unknown (falls back to
   *  the write time). */
  acknowledgedAt: Date | null;
}

/**
 * The root-cause asset id a dependency-down alert would inherit an
 * acknowledgement from, read off its `dependencyBlame` snapshot. Null unless
 * the root cause is dark IN ITS OWN RIGHT (`reason: "down"`): a device in
 * maintenance or under a dependency test raises no down alert of its own, so
 * there is nothing to inherit. Pure.
 */
export function inheritableRootCauseId(blame: unknown): string | null {
  if (!blame || typeof blame !== "object") return null;
  const root = (blame as { rootCause?: { id?: unknown; reason?: unknown } | null }).rootCause;
  if (!root || root.reason !== "down" || typeof root.id !== "string" || root.id.length === 0) return null;
  return root.id;
}

/** The write that marks a dependency-down alert acknowledged by inheritance.
 *  `acknowledgedBy`, the note AND the time are the source alert's, so every
 *  surface that already prints them prints the right thing — an inherited
 *  acknowledgement is the original one carried over, not a new one made when
 *  this alert fired; `acknowledgedVia` says whose. `at` is only the fallback
 *  for a source with no recorded time. */
export function inheritedAckData(ack: InheritedAck, at: Date = new Date()) {
  return {
    acknowledged: true,
    acknowledgedBy: ack.acknowledgedBy,
    acknowledgedAt: ack.acknowledgedAt ?? at,
    acknowledgeNote: ack.acknowledgeNote,
    acknowledgedVia: { notificationId: ack.notificationId, assetId: ack.assetId, hostname: ack.hostname } as Prisma.InputJsonValue,
  };
}

/**
 * Fire time: a dependency-down alert raised AFTER its root cause's alert was
 * acknowledged is born acknowledged. The newest acknowledgement wins when the
 * root carries more than one live down alert. Never throws — a failed read
 * raises the alert unacknowledged, which is what it would have been anyway.
 */
export async function rootCauseAckFor(rootCauseAssetId: string): Promise<InheritedAck | null> {
  try {
    const row = await prisma.notification.findFirst({
      where: { ...ROOT_DOWN_ALERT_WHERE, assetId: rootCauseAssetId, acknowledged: true },
      orderBy: { acknowledgedAt: "desc" },
      select: { id: true, assetId: true, assetHostname: true, acknowledgedBy: true, acknowledgedAt: true, acknowledgeNote: true },
    });
    if (!row || !row.assetId) return null;
    return {
      notificationId: row.id,
      assetId: row.assetId,
      hostname: row.assetHostname ?? null,
      acknowledgedBy: row.acknowledgedBy ?? null,
      acknowledgeNote: row.acknowledgeNote ?? null,
      acknowledgedAt: row.acknowledgedAt ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Business rule 78b — fire time: a plain down alert raised on a device whose
 * OWN down alert from another automation is live and already acknowledged
 * (an automation created mid-outage, a second down automation whose hold
 * finished later) is born acknowledged with that acknowledgement. Same shape
 * as rule 78a's lookup, but on the alert's own asset, never its own rule, and
 * only from a down-detection automation (a `monitorStatus == warning` alert
 * acknowledged is not the outage acknowledged). Never throws.
 */
export async function sameAssetDownAckFor(assetId: string, ruleId: string): Promise<InheritedAck | null> {
  try {
    const rows = await prisma.notification.findMany({
      where: { ...ROOT_DOWN_ALERT_WHERE, assetId, acknowledged: true, ruleId: { not: ruleId } },
      orderBy: { acknowledgedAt: "desc" },
      take: 10,
      select: { id: true, assetId: true, assetHostname: true, acknowledgedBy: true, acknowledgedAt: true, acknowledgeNote: true, rule: { select: { trigger: true } } },
    });
    const row = rows.find((r) => r.rule && isDownDetectionTrigger(r.rule.trigger as unknown as Trigger));
    if (!row || !row.assetId) return null;
    return {
      notificationId: row.id,
      assetId: row.assetId,
      hostname: row.assetHostname ?? null,
      acknowledgedBy: row.acknowledgedBy ?? null,
      acknowledgeNote: row.acknowledgeNote ?? null,
      acknowledgedAt: row.acknowledgedAt ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Acknowledge time: every live, unacknowledged dependency-down alert whose
 * root cause is one of these just-acknowledged down alerts' devices takes the
 * same acknowledgement. One read (the JSON-path OR is bounded by the roots in
 * the batch, not by fleet size), one updateMany per root inside a single
 * transaction, one audit Event. The note policy is NOT re-asked of the
 * dependency alerts' automations: the acknowledgement was made, with whatever
 * note its own automation demanded, and it is that acknowledgement — note and
 * all — the dependency alert carries.
 */
async function cascadeRootCauseAcks(
  roots: { id: string; assetId: string | null; assetHostname: string | null }[],
  actor: string,
  note: string | null,
): Promise<number> {
  const rootByAsset = new Map<string, { id: string; assetId: string; assetHostname: string | null }>();
  for (const r of roots) if (r.assetId && !rootByAsset.has(r.assetId)) rootByAsset.set(r.assetId, { ...r, assetId: r.assetId });
  if (rootByAsset.size === 0) return 0;
  const children = await prisma.notification.findMany({
    where: {
      cleared: false,
      acknowledged: false,
      dependencyDown: true,
      OR: [...rootByAsset.keys()].map((id) => ({ dependencyBlame: { path: ["rootCause", "id"], equals: id } })),
    },
    select: { id: true, dependencyBlame: true },
  });
  const idsByRoot = new Map<string, string[]>();
  for (const c of children) {
    const rootId = inheritableRootCauseId(c.dependencyBlame);
    if (!rootId || !rootByAsset.has(rootId)) continue;
    const list = idsByRoot.get(rootId) ?? [];
    list.push(c.id);
    idsByRoot.set(rootId, list);
  }
  if (idsByRoot.size === 0) return 0;
  const at = new Date();
  const results = await prisma.$transaction(
    [...idsByRoot].map(([rootId, childIds]) => {
      const root = rootByAsset.get(rootId)!;
      return prisma.notification.updateMany({
        where: { id: { in: childIds }, acknowledged: false, cleared: false },
        data: inheritedAckData(
          { notificationId: root.id, assetId: root.assetId, hostname: root.assetHostname, acknowledgedBy: actor, acknowledgeNote: note, acknowledgedAt: at },
          at,
        ),
      });
    }),
  );
  const count = results.reduce((n, r) => n + r.count, 0);
  if (count > 0) {
    const childIds = [...idsByRoot.values()].flat();
    await logEvent({
      action: "notification.acknowledged",
      resourceType: "notification",
      actor,
      message: `Acknowledged ${count} dependency-down alert${count === 1 ? "" : "s"} with ${count === 1 ? "its" : "their"} root cause's alert`,
      details: {
        ids: childIds,
        count,
        hasNote: !!note,
        inheritedFrom: [...idsByRoot.keys()].map((rootId) => rootByAsset.get(rootId)!.id),
      },
    });
  }
  return count;
}

/**
 * What a NotificationRuleState row becomes when the alert behind it is ended
 * from outside the engine (an operator clear, the suppression sweep). Every
 * timer AND the poll-counted runs: a stale `metRun` would let the next
 * qualifying reading fire at once, skipping the hold the condition is meant to
 * re-earn (the engine's own CLEARED_RUNS, same reason).
 */
const RELEASED_RULE_STATE = {
  state: "clear",
  conditionMetSince: null,
  recoveredSince: null,
  notificationId: null,
  bandMetSince: Prisma.DbNull,
  metRun: 0,
  clearRun: 0,
  lastReadingAt: null,
} satisfies Prisma.NotificationRuleStateUpdateManyMutationInput;

/** Soft-clear a batch (cleared=true → filtered from the default list). */
export async function clearNotifications(ids: string[], actor: string): Promise<number> {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new AppError(400, "No notification ids provided");
  }
  // An operator clearing an alert IS the alert ending, so the automation's
  // reset actions run — the recovery message names who ended it, since "it
  // recovered" and "someone closed it out" are different facts. Best-effort
  // and before the write, so the actions' deliveries attach to a live
  // notification; a failure here must never block the clear.
  await runResetActionsForCleared(ids, actor).catch(() => {});
  // The state machine lets go too, the same handoff clearSuppressedAlerts
  // makes. Left `firing` behind a cleared alert, the key reads "already
  // raised" on every tick the condition still holds — a device cleared by hand
  // while still down would never alert again until it came back up. Released,
  // a still-bad condition re-earns its debounce and raises a NEW alert.
  // Unconditional on the ids (not just the ones this call flips), so clearing
  // an already-cleared alert also frees a row left stranded before this fix.
  const [res] = await prisma.$transaction([
    prisma.notification.updateMany({
      where: { id: { in: ids }, cleared: false },
      data: { cleared: true, clearedBy: actor, clearedAt: new Date() },
    }),
    prisma.notificationRuleState.updateMany({
      where: { notificationId: { in: ids } },
      data: RELEASED_RULE_STATE,
    }),
  ]);
  await logEvent({
    action: "notification.cleared",
    resourceType: "notification",
    actor,
    message: `Cleared ${res.count} notification${res.count === 1 ? "" : "s"}`,
    details: { ids, count: res.count },
  });
  return res.count;
}

/** Alerts retired by one suppression sweep. A broad upstream outage can only
 *  ever clear as many alerts as were already firing, so this is a runaway
 *  guard rather than a real bound; the remainder is picked up by the next 60s
 *  pass. */
const SUPPRESSION_SWEEP_CAP = 2000;

/** `clearedBy` on an alert retired because its device went dark behind a
 *  parent that is down (business rule 16). */
const DEPENDENCY_CLEARED_BY = "system:dependency-suppressed";

/** `clearedBy` on a DOWN alert retired because its device is in maintenance,
 *  or silenced behind a device that is (business rule 16(a)). */
const MAINTENANCE_CLEARED_BY = "system:maintenance";

/**
 * Retire every ACTIVE alert whose asset is dependency-suppressed behind a
 * parent that is genuinely DOWN, and every active DOWN alert whose asset is
 * silenced by a maintenance window (business rule 16 / 16(a)).
 *
 * A child's alerts usually land a probe or two ahead of its parent's (the
 * child's probe races the gate's), so a dark gate would otherwise leave a red
 * row on every device behind it that fired first — the exact spray dependency
 * suppression exists to stop. Entering that suppression therefore ends those
 * alerts instead of freezing them.
 *
 * A MAINTENANCE WINDOW FREEZES AN ALERT RATHER THAN RETIRING IT — on the asset
 * in the window (schedule or rule-80 agent hold) and on the children it
 * silences — with ONE exception: a down alert (an automation whose trigger is
 * `monitorStatus == down`, `isDownDetectionTrigger`). Being down is what
 * planned downtime looks like, so a frozen down alert is a red row announcing
 * the very thing the window announced; it is retired instead, and a device
 * still down when the window closes re-earns its debounce and fires anew.
 * Every other alert raised before the window opened stays live, frozen (the
 * engine refuses new fires and escalation pauses while the asset is
 * suppressed), and either recovers through its own automation or is cleared by
 * hand. "Owed to maintenance" means the asset is itself in a window, whatever
 * its dependency flag says, or the blame walk (`resolveDependencyBlameMany`)
 * finds a "maintenance" link anywhere in its chain.
 *
 * Handoff semantics, not recovery — the same contract the precedence carve-out
 * and the packet-loss/device-down handoff already use:
 *  - the alert is SOFT-cleared (history preserved, ack state intact);
 *  - its `NotificationRuleState` row is reset, so a condition still bad when
 *    the parent comes back re-earns its full debounce and fires as a NEW alert
 *    rather than resurrecting a stale one;
 *  - NO reset actions run. Nothing recovered, and mailing "resolved" about a
 *    device nobody can currently reach would be a lie.
 *
 * It is a sweep over Notification rows rather than a branch in the engine's
 * per-rule loops because **event and change alerts carry no state row at all**
 * (the event tail `createMany`s notifications directly), so a state-machine-side
 * clear would silently miss them. Run by the 60s evaluateNotificationRules tick
 * ahead of the rules — dependency suppression is owned by the dependency
 * reconciler and has no edge of its own here.
 */
export async function clearSuppressedAlerts(): Promise<number> {
  // The silenced devices first: on almost every tick there are none, and both
  // flags are indexed, so the sweep ends here instead of loading up to
  // SUPPRESSION_SWEEP_CAP open alerts and their automations' triggers only to
  // find nothing to clear (efficiency audit group 2).
  const silenced = await prisma.asset.findMany({
    where: { OR: [{ dependencySuppressed: true }, { status: "maintenance" }] },
    select: { id: true, hostname: true, status: true },
  });
  if (silenced.length === 0) return 0;

  const openRows = await prisma.notification.findMany({
    where: {
      cleared: false,
      // A system-scoped alert (capacity, backups) has no asset and can't be
      // suppressed by one — `in` excludes a null assetId.
      assetId: { in: silenced.map((a) => a.id) },
    },
    select: { id: true, assetId: true, groupKey: true, dependencyDown: true, rule: { select: { name: true, trigger: true } } },
    take: SUPPRESSION_SWEEP_CAP,
  });
  // A grouped alert (rule 75) never carries `dependencyDown` — it folds several
  // devices — so the flag cannot say whether one was raised by an opted-in down
  // automation. Its `assetId` is only the device that leads it; retiring the
  // whole alert because THAT device turned Dep. Down would end it for every
  // member and the engine would raise it again next tick. The engine owns it,
  // whatever the reason.
  const open = openRows.filter(
    (n) => !(n.groupKey && n.rule?.trigger && ruleAlertsWhenDependencyDown(n.rule.trigger as unknown as Trigger)),
  );
  if (open.length === 0) return 0;

  // Only the silenced devices that hold an alert need a reason (and a walk).
  const withAlert = new Set(open.map((n) => n.assetId as string));
  const candidates = silenced.filter((a) => withAlert.has(a.id));
  if (candidates.length === 0) return 0;

  // Why each candidate is silenced. An asset in its own window is owed to
  // maintenance whatever its dependency flag says; the rest need the blame
  // walk — one batched walk, a query per graph layer, not one walk per child.
  // Imported lazily: dependencyTreeService's import graph is wide, and this
  // file sits under half the services in the app.
  const reasonById = new Map<string, { hostname: string; reason: "maintenance" | "dependency" }>();
  const toWalk: string[] = [];
  for (const a of candidates) {
    if (a.status === "maintenance") reasonById.set(a.id, { hostname: a.hostname ?? a.id, reason: "maintenance" });
    else toWalk.push(a.id);
  }
  if (toWalk.length > 0) {
    const { resolveDependencyBlameMany } = await import("./dependencyTreeService.js");
    const blameById = await resolveDependencyBlameMany(toWalk);
    for (const a of candidates) {
      if (a.status === "maintenance") continue;
      const blame = blameById.get(a.id);
      // No blame (a flag the reconciler is about to release, or a failed walk)
      // is not evidence of an outage — leave the alert alone this tick.
      if (!blame) continue;
      const owedToMaintenance = !!blame.maintenance;
      reasonById.set(a.id, { hostname: a.hostname ?? a.id, reason: owedToMaintenance ? "maintenance" : "dependency" });
    }
  }
  if (reasonById.size === 0) return 0;

  const byReason = { dependency: [] as string[], maintenance: [] as string[] };
  const events: Parameters<typeof logEventsBatch>[0] = [];
  for (const n of open) {
    const hit = reasonById.get(n.assetId as string);
    if (!hit) continue;
    // Business rule 78 — an alert RAISED FOR a dependency-suppressed device (by
    // a down automation that opted in) is the one alert that is supposed to be
    // live behind an upstream OUTAGE. Retiring it for that would have the engine
    // re-raise it next tick, forever. Behind a maintenance window it is a down
    // alert like any other and rule 16(a) retires it: the bypass never reaches
    // planned work, and the engine will not raise it again while the window holds.
    if (n.dependencyDown && hit.reason !== "maintenance") continue;
    // Rule 16(a) — a window retires only DOWN alerts; everything else freezes.
    if (hit.reason === "maintenance" && !isDownDetectionTrigger(n.rule?.trigger as unknown as Trigger)) continue;
    byReason[hit.reason].push(n.id);
    const name = n.rule?.name ?? "alert";
    events.push({
      action: "notification.suppressed",
      resourceType: "notification",
      resourceId: n.id,
      resourceName: name,
      actor: "system:notification-engine",
      message: hit.reason === "maintenance"
        ? `Cleared: ${name} — ${hit.hostname} is in maintenance, so being down is planned`
        : `Cleared: ${name} — ${hit.hostname} is suppressed behind a parent that is down`,
      details: { assetId: n.assetId, reason: hit.reason },
    });
  }
  const cleared = [...byReason.dependency, ...byReason.maintenance];
  if (cleared.length === 0) return 0;

  const now = new Date();
  await prisma.$transaction([
    ...(Object.entries(byReason) as Array<[keyof typeof byReason, string[]]>)
      .filter(([, ids]) => ids.length > 0)
      .map(([reason, ids]) => prisma.notification.updateMany({
        where: { id: { in: ids }, cleared: false },
        data: { cleared: true, clearedBy: reason === "maintenance" ? MAINTENANCE_CLEARED_BY : DEPENDENCY_CLEARED_BY, clearedAt: now },
      })),
    // The state machine has to let go of the alert it just lost, or the key
    // sits `firing` with a dangling notificationId and can never fire again.
    prisma.notificationRuleState.updateMany({
      where: { notificationId: { in: cleared } },
      data: RELEASED_RULE_STATE,
    }),
  ]);
  await logEventsBatch(events);
  return cleared.length;
}

/** How long a wizard "Test delivery" alert stays on the board before it
 *  retires itself. An hour is long enough to open the email, follow its
 *  Acknowledge link and see the row it points at, and short enough that a
 *  test is gone by the next time anyone looks at the device. */
export const TEST_ALERT_TTL_MS = 60 * 60 * 1000;

/**
 * Retire wizard test alerts older than an hour.
 *
 * A test fire is a REAL Notification row — that is what makes the delivery
 * path, the email body and the acknowledge link testable at all — so it lands
 * on the asset-details Alerts tab, in the View list and in every active-alert
 * count exactly like a fire that meant something. But nothing can ever clear
 * it: it carries `ruleId: null` by design (automationTestService, safety
 * property 1), so it sits outside every recovery path Polaris has — no state
 * row for the engine to release, no rule for `runEventRuleTimedClear` to
 * sweep, no condition that could recover. Testing one automation therefore
 * left a permanent alert on whichever device the wizard happened to pick, and
 * the only way to remove it was for an operator to recognize it as a test and
 * clear it by hand.
 *
 * So the clear is a TTL rather than a reset: nothing recovered, so no reset
 * actions run (there is no rule to define any) and no state row is touched (a
 * test never wrote one). Soft-clear keeps the history and the ack state, so an
 * acknowledge link in an old test email still resolves — the page just reports
 * the alert as closed.
 *
 * One indexed `updateMany` per tick, independent of fleet size.
 */
export async function clearExpiredTestAlerts(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - TEST_ALERT_TTL_MS);
  const res = await prisma.notification.updateMany({
    where: { testRun: true, cleared: false, triggeredAt: { lte: cutoff } },
    data: { cleared: true, clearedBy: "system:test-expired", clearedAt: now },
  });
  if (res.count > 0) {
    // One summary line per sweep rather than one per row: the fire itself was
    // already audited as automation.test_delivery, and this is its bookend.
    await logEvent({
      action: "notification.auto_cleared",
      resourceType: "notification",
      actor: "system:notification-engine",
      message: `Cleared ${res.count} expired test alert${res.count === 1 ? "" : "s"}`,
      details: { count: res.count, reason: "test_expired", ttlMs: TEST_ALERT_TTL_MS },
    }).catch(() => {});
  }
  return res.count;
}

export interface AssetActiveAlertSummary {
  /** The most severe active alert's severity — what the indicator is coloured by. */
  severity: string;
  /** Every uncleared alert on the asset, acknowledged ones included. */
  count: number;
  /** How many of those nobody has taken yet. Zero = the indicator stops asking. */
  unacknowledged: number;
}

/**
 * "Does this device have an active alert, and how bad is the worst one?" for a
 * page of assets — the assets list's per-row indicator.
 *
 * ONE indexed findMany over the uncleared notifications for the ids on screen
 * (covered by @@index([assetId]) + [cleared, ...]), reduced in JS. Deliberately
 * not a per-row count: the list ships up to 10 000 rows on the export path, and
 * a query per row is the shape that makes a page of assets cost a page of
 * queries.
 *
 * Two things it deliberately does NOT do. It applies no automation-relevance
 * filter — unlike the NOC widgets, whose pills answer "is there an alert about
 * the thing THIS panel measures", the list's indicator answers "is anything
 * wrong with this device", so every uncleared alert counts. And it applies no
 * region scope: the assets list itself is unscoped, so scoping only the
 * indicator would mark a row quiet that the operator can open and find noisy.
 *
 * `unacknowledged` rides along because it decides whether the indicator strobes
 * or sits still. An acknowledged alert is still active and still shown — it has
 * simply stopped needing to catch an eye.
 */
export async function activeAlertSummaryByAsset(
  assetIds: string[],
): Promise<Map<string, AssetActiveAlertSummary>> {
  const out = new Map<string, AssetActiveAlertSummary>();
  if (assetIds.length === 0) return out;
  const rows = await prisma.notification.findMany({
    where: { assetId: { in: assetIds }, cleared: false },
    select: { assetId: true, severity: true, acknowledged: true },
  });
  for (const r of rows) {
    if (!r.assetId) continue;
    const cur = out.get(r.assetId);
    if (!cur) {
      out.set(r.assetId, {
        severity: r.severity,
        count: 1,
        unacknowledged: r.acknowledged ? 0 : 1,
      });
      continue;
    }
    cur.count += 1;
    if (!r.acknowledged) cur.unacknowledged += 1;
    cur.severity = higherAlertSeverity(cur.severity, r.severity) ?? cur.severity;
  }
  return out;
}

/**
 * The asset-details Notifications tab bundle: active (non-cleared)
 * notifications for the asset + the enabled rules that can trigger for it
 * (scope matches, and no more-specific same-signature automation supersedes).
 */
/**
 * Which of these assets have their alerts FROZEN for planned work (business
 * rule 16): "self" when the asset is in a maintenance window itself,
 * "upstream" when it is dependency-suppressed behind one. Assets with neither
 * are absent.
 *
 * "upstream" is read off the blame walk, never inferred from the flag alone.
 * It once was — `clearSuppressedAlerts` retires every live alert on a device
 * suppressed behind a plain outage, so anything still live looked owed to
 * maintenance — but rule 78 keeps a `dependencyDown` alert live on exactly
 * such a device, and every one of them wore MAINT for a window nobody opened.
 * A failed walk claims nothing. One query bounded to the ids handed in (a
 * feed's live alerts), plus one batched walk over the suppressed ones only;
 * none when empty.
 */
export async function maintenanceHoldsByAsset(assetIds: string[]): Promise<Map<string, "self" | "upstream">> {
  const out = new Map<string, "self" | "upstream">();
  const ids = Array.from(new Set(assetIds.filter(Boolean)));
  if (ids.length === 0) return out;
  const rows = await prisma.asset.findMany({
    where: { id: { in: ids }, OR: [{ status: "maintenance" }, { dependencySuppressed: true }] },
    select: { id: true, status: true },
  });
  const toWalk: string[] = [];
  for (const r of rows) {
    if (r.status === "maintenance") out.set(r.id, "self");
    else toWalk.push(r.id);
  }
  if (toWalk.length > 0) {
    // Lazy for the same reason as clearSuppressedAlerts' walk.
    const { resolveDependencyBlameMany } = await import("./dependencyTreeService.js");
    const blameById = await resolveDependencyBlameMany(toWalk);
    for (const id of toWalk) {
      if (blameById.get(id)?.maintenance) out.set(id, "upstream");
    }
  }
  return out;
}

/**
 * What an asset's Alerts tab may show of a matching automation to a caller
 * WITHOUT Automations read (business rule 114(b)): enough to say what watches
 * the device — name, trigger, severity ladder, scope — and nothing that
 * delivers: no actions, recipients, escalation, email composition, API-call
 * URLs or headers, scripts. Severity bands keep only their comparison fields.
 * Pure.
 */
export function summarizeMatchingRule(rule: Record<string, unknown>): Record<string, unknown> {
  const bands = Array.isArray(rule.severityBands)
    ? (rule.severityBands as Array<Record<string, unknown>>).map((b) => ({
        threshold: b.threshold,
        severity: b.severity,
        ...(b.operator !== undefined ? { operator: b.operator } : {}),
        ...(b.forDurationSec !== undefined ? { forDurationSec: b.forDurationSec } : {}),
      }))
    : null;
  return {
    id: rule.id,
    name: rule.name,
    description: rule.description ?? null,
    enabled: rule.enabled,
    severity: rule.severity,
    trigger: rule.trigger,
    scope: rule.scope,
    severityBands: bands,
  };
}

export async function getAssetNotifications(assetId: string, opts: { fullRules?: boolean } = {}) {
  const [active, matchingRules, holds] = await Promise.all([
    prisma.notification.findMany({
      where: { assetId, cleared: false },
      orderBy: { triggeredAt: "desc" },
      take: 200,
      include: ACK_POLICY_INCLUDE,
    }),
    findRulesMatchingAsset(assetId, { carveOut: true }),
    maintenanceHoldsByAsset([assetId]),
  ]);
  // Rule 16: every live alert on a held device is frozen, so the whole tab
  // shares one answer — the Alerts tab pills it MAINT.
  const maintenanceHold = holds.get(assetId) ?? null;
  return {
    active: active.map((row) => ({
      ...withAckPolicy(row),
      // Named for the Alerts tab's group dialog (business rule 75): a grouped
      // alert is named by its Alert Group when one delivers it, else by the
      // automation folding its own components. Read off the relations this
      // query already includes.
      ruleName: row.rule?.name ?? null,
      groupName: row.alertGroup?.name ?? null,
      maintenanceHold,
    })),
    // Full rows only for a caller who may read automations; everyone else
    // sees the summary (rule 114(b)).
    matchingRules: opts.fullRules === false
      ? (matchingRules as unknown as Array<Record<string, unknown>>).map(summarizeMatchingRule)
      : matchingRules,
  };
}
