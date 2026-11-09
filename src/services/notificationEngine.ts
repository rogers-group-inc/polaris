/**
 * src/services/notificationEngine.ts
 *
 * The notification rule evaluator. Two paths, both driven by the
 * evaluateNotificationRules job:
 *
 *  1. Threshold / state path (asset_metric, asset_state, host_metric):
 *     batch-load in-scope assets + their latest sample readings, compare
 *     against the rule, and drive a per-(rule, asset, dimension) firing state
 *     machine (clear → pending → firing) with sustained-duration + debounce.
 *     Fires only on the clear→firing crossing; clears per the rule's
 *     clearBehavior (manual / auto / timed). Modeled on capacityWatch's
 *     transition guard — state writes happen only on transition, so the hot
 *     path is bounded by the number of *changes*, not the fleet size.
 *
 *  2. Event-tail path (event, change): consume new Event audit rows since a
 *     stored cursor and match them against event/change rules. Change rules
 *     are sugar over the change-Events the persist* functions emit.
 *
 * The engine WRITES notifications; notificationService is the read/lifecycle
 * side. previewRule() dry-runs a draft against current data with no writes
 * (the builder's Test button).
 */

import { compileGlob, type PatternMatcher } from "../utils/wildcard.js";
import { randomUUID } from "node:crypto";
import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { logEvent } from "./eventLogService.js";
import { loadPrimaryFirmwareImages, firmwareVsPrimary } from "./firmwareRepositoryService.js";
import { triggerSummary, triggerTokenParts, pathConditionPhrase, recoveredConditionSuffix } from "../utils/triggerSummary.js";
import { eventSubjectLabel } from "../utils/alertSubject.js";
import { sensorReadingDisplay, chartKeysForChangeEvent, chartTokensForAlert, chartTokenForMetric, CHART_TOKENS, type ChartToken } from "./alertChartService.js";
import { PATH_GRAPH_METRICS } from "./alertPathGraphService.js";
import { INTERFACE_DIMENSION_METRICS } from "./alertInterfaceService.js";
import { processRankingForMetric } from "./alertProcessService.js";
import { poeIsFault } from "../utils/poePorts.js";
import { resolveAssetCadenceSec } from "./notificationCadenceService.js";
import { REGION_TAG_PREFIX, rootCauseAckFor, sameAssetDownAckFor, inheritableRootCauseId, inheritedAckData, type InheritedAck } from "./notificationService.js";
import { POLARIS_SERVER_SUBJECT } from "./pathCheckIngestService.js";
import { pathCheckIdsInMaintenance } from "./maintenanceScheduleService.js";
import {
  isPathTrigger,
  isPathMetric,
  pathTriggerIncludesServer,
  eventMatchesPathServer,
  scopeForTrigger,
  PATH_SERVER_LABEL,
  type Trigger,
  type RuleScope,
  type PreviewRuleInput,
  type EmailComposition,
  type EscalationV2Config,
  type ResetConfig,
  type RepeatConfig,
  type AutomationAction,
  type RuleActionCarrier,
  expandResetActions,
  parseEscalationFired,
  type EscalatableAction,
  ruleHasAnyEscalation,
  allRuleActionRefs,
  type CompositeTrigger,
  type CompositeLeaf,
  type TriggerConditionGroup,
  type SeverityBand,
  type BandNotify,
  type Severity,
  severityForValue,
  severityRank,
  type ResolvedTier,
  resolveTierLadder,
  updateTierMetSince,
  sustainedSeverity,
  bandDescent,
  tierMetSinceChanged,
  // Grouped alerts (business rule 75) — the pure fold layer. Everything that
  // DECIDES lives there and is unit-tested; this file does the I/O.
  type AlertMember,
  type GroupChange,
  classifyGroupChanges,
  describeGroupChanges,
  ruleGroupsByAsset,
  alertScopeOf,
  groupKeyOf,
  subnetFoldTarget,
  automationFoldTarget,
  WHOLE_GROUP_FOLD_TARGET,
  wholeGroupSubject,
  countNoun,
  type SpanCounts,
  memberMatches,
  queueGroupChanges,
  refreshMemberContext,
  type PendingGroupChanges,
  mergeMembers,
  markMemberLeft,
  activeMembers,
  groupSeverity,
  primaryMember,
  renderMemberList,
  CHANGE_TYPE_ACTIONS,
  hwSensorFilterMatches,
  METRIC_META,
  FIELD_META,
  // What KIND of component a trigger reports about, and what to call it — the
  // reset tree's dimension-space test (business rule 32(b)) and the email's
  // component row.
  dimensionSpaceOf,
  dimensionNounOf,
  isTriggerLeaf,
  normalizeRuleToV2,
  normalizeEscalationToV2,
  followUpPolicy,
  scopeCidrOf,
  evaluateScopeCondition,
  triggerSignature,
  scopeRank,
  scopeRankLabel,
  numMeets,
  probeLossWindowSec,
  readingAtOrAboveCeiling,
  forecastDaysOf,
  forecastLevelsSourceId,
  linkForecastLevels,
  forecastLevelsOf,
  FORECAST_HORIZON_METRICS,
  type ForecastLevel,
  DEVICE_FILTER_DIMENSIONS,
  deviceFilterMatch,
  type DeviceFilterAsset,
  downRecoveryConsumesSustain,
  DOWN_ALERT_HOLDING_STATES,
  triggerHoldPolls,
  triggerWindowPolls,
  rollingAggregate,
  prepareResponseTimeWindow,
  resetSustainPolls,
  leadingRun,
  advanceRun,
  sustainedSeverityByRun,
  scopeIsUnconstrained,
  allRepeatsOf,
  ruleAlertsWhenDependencyDown,
  isDownDetectionTrigger,
  buildShadowIndex,
  isAssetShadowed,
  alertOwnerOf,
  parseMemberIpFilter,
  memberIpPasses,
  interfacePatternMatch,
  interfaceTagMatch,
  priorityTagSubjectOf,
  type DeliveryOwner,
  type ShadowIndex as ShadowIndexOf,
  eventFeedsAutomations,
} from "./notificationTypes.js";
import { scopeMatchesAsset, type ScopeAsset } from "./notificationRuleService.js";
// Business rule 78 — who silenced a dependency-suppressed device, for the
// alert a down automation raises about it anyway.
import { resolveDependencyBlame, newBlameLoadCache, type BlameLoadCache } from "./dependencyTreeService.js";
import { dependencyTriggerSummary } from "../utils/notificationTemplate.js";
import { decorateRelationLeafHits } from "./scopeRelationIndex.js";
import { ipInCidr, bareInterfaceIp, mostSpecificContaining } from "../utils/cidr.js";
import { sdwanDimensionTerms } from "../utils/sdwanDimensions.js";
import { PRIORITY_TAGS, prioritySeverityOf, type PrioritySeverity } from "../utils/priorityTags.js";
import { computeStorageForecast } from "./storageForecastService.js";
import { computeMemoryForecastDetail, computeMemoryProjection, forecastLevelReading } from "./memoryForecastService.js";
import { buildComposedEmail, scopeRegionTagsOf } from "./notificationRecipientService.js";
import { executeActions, type ActionExecContext } from "./automationActionService.js";
import { queryProbeLossRatios } from "./probeLossQuery.js";
import { logger } from "../utils/logger.js";
import { alarmStatusToFlag } from "../utils/hardwareSensors.js";
import { median } from "../utils/stats.js";
import { coreVector, coreConditionIsBelow, coreSeries, coresToName, formatCoreList } from "../utils/cpuCores.js";
import { sdwanDimensionMatch, sdwanChildrenYielding } from "../utils/sdwanDimensions.js";
import {
  buildTemplateContext,
  forecastCountdown,
  renderNotificationTemplate,
  templateNeedsAsset,
  setRecoverySentence,
  notificationsPageUrl,
  TEMPLATE_VARIABLES,
  type AssetTemplateDetail,
  type TemplateContextParts,
  type TemplateVariableScope,
} from "../utils/notificationTemplate.js";

const LAST_EVENT_SETTING_KEY = "notificationEngine.lastEventCursor";
const DEFAULT_LOOKBACK_MS = 15 * 60 * 1000; // window to find the "latest" sample
/** Most recent readings kept per (asset, dimension) for run counting. A hold is
 *  capped at 100 polls, so this covers the longest one with room to spare while
 *  bounding what a chatty dimension costs in memory on a 2000-asset tick. */
const SERIES_CAP = 200;
/**
 * How far back a trigger's samples must be fetched. Normally the 15-minute
 * "find the latest sample" window (or the aggregation's own window), but a
 * poll-counted hold has to SEE its N readings: `forDurationSec` is the
 * wall-clock mirror of that count (polls × the scope's cadence at authoring
 * time), so twice it covers N readings with room for jitter and a missed poll.
 * Capped at 6 hours — past that this stops being an interactive query, and a
 * hold that long is a wall-clock question anyway.
 */
const HOLD_LOOKBACK_CAP_MS = 6 * 60 * 60 * 1000;
/**
 * A COUNT window needs its readings to have HAPPENED, and a lossy device
 * produces them slower than the cadence suggests — the whole point of counting
 * measurements instead of minutes (business rule 66). The groups are DISJOINT,
 * so a hold of M groups needs groupSize x M readings behind it — the PRODUCT of
 * the two counts, not their sum — which is `windowSec` (the group's wall-clock
 * mirror) times the hold. Then doubled.
 *
 * TWO, not more, and the reason is fleet scale rather than correctness. Doubling
 * covers a device losing half its probes; past that the query would have to grow
 * without bound on the 60s tick, and at 2000 assets this fetch is already the
 * heaviest thing an automation does. A device worse than 50% simply produces too
 * few readings to fill the window, which `rollingAggregate` reports as NO
 * READING rather than as an average of whatever it happened to find — and that
 * is the right answer twice over: the operator asked for the last N responses
 * and there are not N of them, and a device at that loss rate is a packet-loss
 * and down-detection problem which those metrics already own (business rule 29,
 * business rule 36).
 *
 * A rule that states counts but NO wall-clock mirror gets the full cap. Only an
 * API-authored rule can be in that state — the builder always writes the mirror
 * — and guessing a cadence the trigger never stated would silently under-fetch
 * and hold an alert open forever waiting for readings the query excluded.
 */
const COUNT_WINDOW_LOOKBACK_FACTOR = 2;
type LookbackTrigger = {
  windowSec?: number; forDurationSec?: number; forPolls?: number | null;
  windowPolls?: number | null; aggregation?: string;
  /** Stamped by `withRecoveryLookback`, never stored: the reset's own span. */
  recoveryLookbackMs?: number;
};
export function lookbackMsFor(trigger: LookbackTrigger): number {
  return Math.max(fireLookbackMsFor(trigger), trigger.recoveryLookbackMs ?? 0);
}
/**
 * The FIRE side's lookback alone — the window a time-windowed aggregate is
 * taken over. Kept apart from `lookbackMsFor` because a reset that counts polls
 * may widen the fetch (so its run can see N readings), and an "avg over 15
 * minutes" must not quietly become an average over the wider span.
 */
export function fireLookbackMsFor(trigger: LookbackTrigger): number {
  const base = Math.max((trigger.windowSec ?? 0) * 1000, DEFAULT_LOOKBACK_MS);
  if (triggerWindowPolls(trigger)) {
    const groups = Math.max(1, triggerHoldPolls(trigger));
    const span = (trigger.windowSec ?? 0) * 1000 * groups;
    if (span <= 0) return HOLD_LOOKBACK_CAP_MS;
    return Math.max(base, Math.min(span * COUNT_WINDOW_LOOKBACK_FACTOR, HOLD_LOOKBACK_CAP_MS));
  }
  if (!triggerHoldPolls(trigger)) return base;
  return Math.max(base, Math.min((trigger.forDurationSec ?? 0) * 2000, HOLD_LOOKBACK_CAP_MS));
}

/**
 * A reset that clears after N consecutive recovered readings (`sustainPolls`)
 * counts them off the SAME fetched series the fire side reads — so the fetch
 * has to be wide enough to hold N of them. Sized from the trigger alone, it
 * was not: a 15-poll clear on a 900s window at a one-minute cadence fetched
 * ~15 samples, and whether all 15 landed inside the window depended on the
 * phase between the collector and the engine tick. A phase that left the
 * oldest a few seconds outside held the alert open indefinitely with the
 * condition long gone (an SD-WAN packet-loss alert on 2026-10-08 sat for
 * hours at 0% loss).
 *
 * Same sizing as a poll-counted hold: `sustainSec` is the wall-clock mirror
 * of `sustainPolls`, doubled for jitter and a missed poll, capped at 6 hours;
 * a count with no mirror (API-authored) gets the cap rather than a guess.
 * Returns the trigger unchanged when the reset counts nothing.
 */
export function withRecoveryLookback<T extends Trigger>(trigger: T, reset: ResetConfig | null | undefined): T {
  // engineSustainPolls' carve-out too: a down rule whose sustain the monitor
  // state machine consumed counts nothing here, so it fetches nothing extra.
  if (!reset || engineSustainPolls({ trigger, reset }) <= 0) return trigger;
  const sustainSec = (reset as { sustainSec?: unknown }).sustainSec;
  const mirror = typeof sustainSec === "number" && sustainSec > 0 ? sustainSec : 0;
  const recoveryLookbackMs = mirror > 0
    ? Math.min(mirror * 1000 * COUNT_WINDOW_LOOKBACK_FACTOR, HOLD_LOOKBACK_CAP_MS)
    : HOLD_LOOKBACK_CAP_MS;
  return { ...trigger, recoveryLookbackMs };
}

/**
 * The oldest sample a time-windowed aggregate may include: the fire side's
 * window, or no bound at all when the reset did not widen the fetch past it —
 * then everything fetched IS the window, exactly as before the widening existed.
 */
function aggregateSinceMs(trigger: LookbackTrigger, nowMs: number): number {
  const fire = fireLookbackMsFor(trigger);
  return lookbackMsFor(trigger) > fire ? nowMs - fire : -Infinity;
}

// probeLossPct is a windowed RATIO, so its window is the measurement rather than
// a lookback (business rule 29). The resolution (configured window floored at 5
// min, defaulted to 15) lives in notificationTypes as `probeLossWindowSec`,
// SHARED with the alert-email loss chart so the chart's window can never
// disagree with the window the alert was measured over.

// ─── A rule as loaded from the DB (normalized to shape v2) ──────────────────
interface DbRule {
  id: string;
  name: string;
  description: string | null;
  severity: string;
  trigger: Trigger;
  scope: RuleScope;
  /** v2 reset semantics (legacy clearBehavior/clearAfterSec normalized in). */
  reset: ResetConfig;
  /** v2 unified action list (legacy targets normalized in); actions may carry
   *  their own escalation chain (per-action escalation). */
  actions: EscalatableAction[];
  cooldownSec: number | null;
  messageTemplate: string | null;
  emailComposition: EmailComposition | null;
  /** Escalation as v2 tiers-of-actions (legacy tiers converted by the normalizer). */
  escalation: EscalationV2Config | null;
  /** Severity bands (numeric triggers only); null = single-severity. */
  severityBands: SeverityBand[] | null;
  /** Band-transition notify policy; null = defaults (increase + resolved/reuse). */
  bandNotify: BandNotify | null;
  /** Actions to run when the alert ENDS; null = nothing happens on reset. */
  resetActions: AutomationAction[] | null;
  /** Re-send while unhandled; null = never repeats. Read by ruleWantsContext —
   *  a repeat-only rule still needs its templateCtx snapshot. */
  repeat: RepeatConfig | null;
  /** Consolidate this rule's per-component alerts into one alert per device
   *  (business rule 75). Never read directly — go through `ruleGroupsByAsset`,
   *  which also checks the trigger actually reports per component. */
  groupByAsset: boolean;
  /** Business rule 136(e): severity follows the device's / port's Priority
   *  tag. Optional so a rule built without it reads as off. Read through
   *  `rulePrioritySubject`, which also checks the trigger qualifies. */
  severityFromPriorityTag?: boolean;
  /** The AlertGroup this rule delivers through, or null. Membership implies
   *  the per-component fold AND folds this rule's alerts together with every
   *  other member's on the same device. */
  alertGroupId: string | null;
  /** That group's fold axis — one of ALERT_GROUP_FOLD_BY. Null
   *  with no group. Optional so a rule built without it reads as "device". */
  alertGroupFoldBy?: string | null;
  /** That group's name — what a whole-group alert is named for. */
  alertGroupName?: string | null;
}

/** Best-effort action fan-out — never breaks rule evaluation. (executeActions
 *  is already best-effort per action; this guards the fan-out itself.) */
async function executeActionsSafe(notificationId: string, actions: AutomationAction[], ctx: Record<string, string>, exec: ActionExecContext): Promise<void> {
  if (!actions || actions.length === 0) return;
  try {
    await executeActions(notificationId, actions, ctx, exec);
  } catch (err) {
    await logEvent({
      action: "notification.delivery_expand_error",
      resourceType: "notification",
      resourceId: notificationId,
      actor: "system:notification-engine",
      level: "warning",
      message: "Failed to execute automation actions",
      details: { err: (err as Error)?.message },
    }).catch(() => {});
  }
}

// Extends ScopeAsset (which extends notificationTypes.ScopeConditionAsset), so
// the condition-tree fields (manufacturer/model/os — SCOPE_SELECT populates
// them; optional so the pseudo-host row can omit them) are inherited and the
// three layers can't drift.
interface ScopeAssetRow extends ScopeAsset {
  hostname: string | null;
  monitorStatus: string | null;
  status: string;
  consecutiveFailures: number;
  dependencySuppressed: boolean;
  quarantinedAt: Date | null;
  ipAddress: string | null;
  // Controller link state + when the controller last answered about this
  // device (business rule 59). The timestamp is the READING ANCHOR for the
  // field, not decoration — see the resolver.
  fortilinkStatus: string | null;
  fortilinkCheckedAt: Date | null;
  // Read by the firmwareVsPrimary resolver (business rule 87) alongside
  // manufacturer / model / assetType — the four facts the Repository matches
  // an image on.
  serialNumber?: string | null;
  osVersion?: string | null;
  // Read by the device-identifier dimension filters (applyDeviceFilters).
  macAddress?: string | null;
  // Read by every interface resolver — state trio AND counter metrics — for
  // the pinned-interface gate (interfaceIsPinned).
  monitoredInterfaces?: string[];
  // Read by both IPsec resolvers (ipsecStatus / ipsecThroughputBps) for the
  // pinned-tunnel gate (tunnelIsPinned).
  monitoredIpsecTunnels?: string[];
  // Read by all three storage resolvers (storageUsedBytes / storageUsedPct /
  // storageDaysUntilFull) for the pinned-mount gate (storageIsPinned).
  monitoredStorage?: string[];
  // Poll anchors for the current-state readings (see SCOPE_SELECT).
  lastMonitorAt?: Date | null;
  lastSystemInfoAt?: Date | null;
  // The two stream-failing fields (business rule 118): each stream's last
  // attempt (the reading anchor) and the start of its open failure run.
  lastTelemetryAttemptAt?: Date | null;
  telemetryFailingSince?: Date | null;
  lastSystemInfoAttemptAt?: Date | null;
  systemInfoFailingSince?: Date | null;
  // Read ONLY by the builder's device-list preview (optional so the pseudo-host
  // row can omit it). The engine never filters on it — see SCOPE_SELECT.
  monitored?: boolean;
}

/** A single evaluated reading for a (asset, dimension). */
interface Reading {
  assetId: string;
  hostname: string | null;
  tags: string[];
  dimKey: string;
  dimLabel: string;
  value: number | string | boolean | null;
  /**
   * The recent readings behind `value`, NEWEST FIRST — present only for a
   * SERIES source (every sample table, plus the Polaris host's own metrics).
   * A poll-counted hold is resolved from this statelessly (leadingRun), which
   * is what makes "3 polls" mean three readings whatever the engine's tick
   * spacing is, and what stops a device that has stopped reporting from
   * satisfying a hold with one stale sample re-read at every tick.
   */
  series?: (number | string | boolean | null)[];
  /**
   * The series the RECOVERY run is counted off, when it is not `series` — set
   * only by cpuCorePct (business rule 89), whose `series` is a per-core
   * envelope that counts one core's run and would read a single recovered poll
   * as a whole run of them. Newest first, like `series`.
   */
  clearSeries?: (number | string | boolean | null)[];
  /**
   * When this reading was taken: the newest sample's timestamp for a series
   * source, that stream's poll anchor on the Asset for a current-state one
   * (`lastMonitorAt` for the probe-backed fields; the SD-WAN rule readings
   * use the rule row's own `updatedAt`, written only by a successful read). The current-state path counts observations on the state row
   * and uses this to tell a NEW poll from the same one seen again.
   */
  readingAt?: Date | null;
  /**
   * Business rule 78 — this reading was SYNTHESIZED for a dependency-suppressed
   * device on a down automation that opted to speak for it: `value` is "down"
   * because the device's upstream is, not because its own probe said so (that
   * verdict is `ownMonitorStatus`). Everything downstream of the reading — the
   * fire, the message, the stored alert — carries the flavour, and a firing row
   * whose alert has the OTHER flavour is handed off rather than kept.
   */
  dependencyDown?: boolean;
  ownMonitorStatus?: string | null;
  /** A forecast reading's trend (memForecastPct): the newest day's memory in
   *  use and the fitted growth per day — what the message turns into "Days
   *  until Serious: 6" once the alert's severity names the level. */
  forecast?: { usedPct: number; slopePerDay: number };
}

// ─── Comparators ────────────────────────────────────────────────────────────
// Delegates to notificationTypes.numMeets — trigger evaluation and severity-
// band evaluation must share one comparator.

export const compareNum = numMeets;

export function compareValue(value: number | string | boolean | null, op: string, target: number | string | boolean): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "number" && typeof target === "number") return compareNum(value, op, target);
  // string / boolean: only equality comparisons are meaningful
  const a = String(value).toLowerCase();
  const b = String(target).toLowerCase();
  if (op === "==") return a === b;
  if (op === "!=") return a !== b;
  // allow numeric comparison if both coerce to numbers (e.g. consecutiveFailures)
  const na = Number(value);
  const nb = Number(target);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return compareNum(na, op, nb);
  return false;
}

// ─── Scope → assets ─────────────────────────────────────────────────────────

const SCOPE_SELECT = {
  id: true, hostname: true, assetType: true, tags: true, discoveredByIntegrationId: true,
  monitorStatus: true, status: true, consecutiveFailures: true, dependencySuppressed: true,
  quarantinedAt: true, ipAddress: true,
  // Business rule 59 — two small columns, and the only way the fortilinkStatus
  // state field can be read off the scope row like the other Asset-column
  // fields instead of needing a query of its own.
  fortilinkStatus: true, fortilinkCheckedAt: true,
  // Business rule 87 — the firmwareVsPrimary field compares off the scope row
  // too: serial prefix = platform, osVersion = what the device runs.
  serialNumber: true, osVersion: true,
  // condition-tree evaluation reads these (manufacturer/model/os); small
  // string columns, still a tight select at 2000 assets. macAddress feeds the
  // device-identifier dimension filters (applyDeviceFilters) alongside
  // hostname / ipAddress / manufacturer / model.
  manufacturer: true, model: true, os: true, macAddress: true,
  // Every interface reading is restricted to PINNED interfaces.
  monitoredInterfaces: true,
  // Every IPsec tunnel reading is restricted to PINNED tunnels (tunnelIsPinned).
  monitoredIpsecTunnels: true,
  // Every storage reading is restricted to PINNED mounts (storageIsPinned).
  monitoredStorage: true,
  // The poll anchors a CURRENT-STATE reading counts on: these fields have no
  // sample series, so "3 polls" can only mean three observations in which the
  // stream that produces them actually ran. lastMonitorAt is the probe (every
  // Asset-column field, plus the windowed-ratio metrics). The SD-WAN rule
  // readings anchor on the rule rows' own updatedAt instead (see the
  // sdwanRuleStatus case), which is written only by a successful SD-WAN read.
  lastMonitorAt: true, lastSystemInfoAt: true,
  // Business rule 118 — four timestamp columns, read off the scope row like
  // fortilinkStatus so the stream-failing fields cost no query of their own.
  lastTelemetryAttemptAt: true, telemetryFailingSince: true,
  lastSystemInfoAttemptAt: true, systemInfoFailingSince: true,
  // The gate every trigger path applies (assetCanTrigger): an automation only
  // ever fires about a device Polaris is actually polling. Kept in the select
  // as well as the WHERE because the event tail and the builder's device
  // preview read the flag per row rather than through scopeWhere.
  monitored: true,
} as const;

/**
 * Can this asset trigger an automation right now? ONE definition, applied by
 * every trigger path (threshold, composite, and the event/change tail), so a
 * device can't be alertable through one trigger type and not another.
 *
 * Two halves:
 *  - `monitored` — Polaris is polling it. An unmonitored device has no live
 *    readings, only whatever its columns froze at when polling stopped:
 *    `monitorStatus` is NOT cleared when monitoring is turned off, so before
 *    this gate a `monitorStatus == down` automation kept an alert firing
 *    forever about a device nobody had polled since the day it was shelved.
 *    The four lifecycle statuses that cannot be monitor-enabled at all
 *    (decommissioned / disabled / storage / quarantined —
 *    UNMONITORABLE_STATUSES) fold into this half rather than being retested.
 *  - not suppressed — in a maintenance window or dependency-suppressed behind
 *    a dark parent (business rule 16).
 *
 * A `monitored` that is absent (the host pseudo-asset) passes: a host_metric
 * or host-composite trigger has no device to poll.
 */
export function assetCanTrigger(a: { monitored?: boolean; status: string; dependencySuppressed: boolean }): boolean {
  if (a.monitored === false) return false;
  return !isSuppressedForNotifications(a);
}

/** Build a Prisma where from a scope, or null if the scope matches nothing.
 *  subnetCidrs can't be expressed in SQL (CIDR math over a string column) —
 *  it narrows to ipAddress-present here and match happens in loadScopeAssets. */
function scopeWhere(scope: RuleScope, monitoredOnly = false): Prisma.AssetWhereInput | null {
  const gate: Prisma.AssetWhereInput = monitoredOnly ? { monitored: true } : {};
  if (scope.allAssets) return gate;
  const and: Prisma.AssetWhereInput[] = [];
  if (scope.assetTypes?.length) and.push({ assetType: { in: scope.assetTypes } });
  if (scope.tags?.length) and.push({ tags: { hasSome: scope.tags } });
  if (scope.assetIds?.length) and.push({ id: { in: scope.assetIds } });
  if (scope.integrationIds?.length) and.push({ discoveredByIntegrationId: { in: scope.integrationIds } });
  // manufacturer / model: case-insensitive contains, OR within the list.
  if (scope.manufacturers?.length) {
    and.push({ OR: scope.manufacturers.map((m) => ({ manufacturer: { contains: m, mode: "insensitive" as const } })) });
  }
  if (scope.models?.length) {
    and.push({ OR: scope.models.map((m) => ({ model: { contains: m, mode: "insensitive" as const } })) });
  }
  if (scope.subnetCidrs?.length) and.push({ ipAddress: { not: null } });
  // A condition tree can't be expressed in SQL — it counts as a dimension
  // (so a condition-only scope loads all assets) and filters in memory below.
  if (scope.condition) and.push({});
  if (and.length === 0) return null; // no dimensions + not allAssets ⇒ nothing
  // Pushed in AFTER the dimension count so the gate can never make an
  // otherwise-empty scope look like it selected something.
  if (monitoredOnly) and.push(gate);
  return { AND: and };
}

/**
 * `monitoredOnly` is what every EVALUATION path passes — the engine tick and
 * the builder's metric/state dry-runs, which must agree with it. The raw
 * (unfiltered) form stays for the surfaces that are asking a different
 * question: the device-list preview (which reports the unmonitored remainder
 * rather than hiding it) and loadScopeAssetIds' callers — the dimension-value
 * picker and mass pinning, neither of which is about firing.
 */
/**
 * Per-TICK memo of resolved scopes, keyed on the scope itself + the monitored
 * gate. Cleared at the top of every engine pass alongside the asset-detail
 * cache (`clearAssetDetailCache`) — and ONLY populated while a pass owns it,
 * so the operator-triggered preview paths that also call loadScopeAssets keep
 * reading live.
 *
 * Every asset-scoped rule re-issued its own fleet read: the seeded baseline
 * set alone is ~30 rules, most of them `allAssets`, so one 60s tick did dozens
 * of identical `findMany`s over SCOPE_SELECT — which carries three array
 * columns (tags, monitoredInterfaces, monitoredIpsecTunnels) per row. Sharing
 * one snapshot per distinct scope also makes the rules in a pass agree with
 * each other about the fleet, where before a rule late in the loop could judge
 * a device on fresher state than an earlier one.
 */
const _scopeAssetCache = new Map<string, ScopeAssetRow[]>();
let _scopeCacheActive = false;

function clearScopeAssetCache(active: boolean): void {
  _scopeAssetCache.clear();
  _scopeCacheActive = active;
}

async function loadScopeAssets(scope: RuleScope, opts?: { monitoredOnly?: boolean }): Promise<ScopeAssetRow[]> {
  const monitoredOnly = opts?.monitoredOnly === true;
  const cacheKey = _scopeCacheActive ? JSON.stringify([scope ?? {}, monitoredOnly]) : null;
  if (cacheKey !== null) {
    const hit = _scopeAssetCache.get(cacheKey);
    // Returned as-is, not copied: callers filter and read but never mutate the
    // rows (the one decoration, decorateRelationLeafHits, is applied below
    // before the result is cached).
    if (hit) return hit;
  }
  const where = scopeWhere(scope, monitoredOnly);
  if (!where) return [];
  let rows: ScopeAssetRow[] = await prisma.asset.findMany({ where, select: SCOPE_SELECT });
  if (scope.subnetCidrs?.length) {
    const cidrs = scope.subnetCidrs.map(scopeCidrOf);
    rows = rows.filter((a) => a.ipAddress && cidrs.some((c) => {
      try { return ipInCidr(a.ipAddress!, c); } catch { return false; }
    }));
  }
  if (scope.condition) {
    // The one condition field backed by a relation. Resolved in SQL to per-asset
    // verdicts AFTER the cidr narrowing (so the leaf queries carry the smallest
    // id list) and never joined onto SCOPE_SELECT — at 2000 assets the interface
    // inventory is an order of magnitude larger than the fleet, and this runs
    // per rule per 60s tick. No interface leaf ⇒ no query.
    await decorateRelationLeafHits(rows, [scope.condition]);
    rows = rows.filter((a) => evaluateScopeCondition(scope.condition!, a));
  }
  if (cacheKey !== null) _scopeAssetCache.set(cacheKey, rows);
  return rows;
}

/** The asset ids a rule scope resolves to, for surfaces that need the scope's
 *  DEVICE SET without the reading machinery around it (the builder's
 *  dimension-value picker asks "what do these devices actually report?").
 *  Shares loadScopeAssets so the picker can't disagree with what the engine
 *  would evaluate.
 *
 *  `monitoredOnly` is the picker's answer to "can this value ever fire?" —
 *  since business rule 37 an unmonitored device triggers nothing, so offering
 *  a sensor / interface / mount that only unmonitored inventory reports is how
 *  an operator builds a filter, watches it match nothing, and stops trusting
 *  the picker. Mass pinning passes it OFF deliberately: pinning ports on a
 *  device before anyone monitors it is legitimate prep work. */
export async function loadScopeAssetIds(scope: RuleScope, opts?: { monitoredOnly?: boolean }): Promise<string[]> {
  return (await loadScopeAssets(scope, opts)).map((a) => a.id);
}

/** The distinct region snapshots (stripped, the form fire() writes to
 *  Notification.regionTags) carried by a scope's MONITORED devices — what
 *  recipientDeviceRegion routing could reach for this rule. Read by the
 *  all-quiet summary, which has no triggering device to route on. Devices
 *  with no region tag contribute nothing; each distinct set appears once, so
 *  2000 devices across 30 sites is 30 entries. */
export async function loadScopeRegionSnapshots(scope: RuleScope): Promise<string[][]> {
  const seen = new Map<string, string[]>();
  for (const a of await loadScopeAssets(scope, { monitoredOnly: true })) {
    const snap = regionSnapshot(a.tags ?? []);
    if (snap.length === 0) continue;
    const key = snap.map((s) => s.toLowerCase()).sort().join("\u0000");
    if (!seen.has(key)) seen.set(key, snap);
  }
  return Array.from(seen.values());
}

/**
 * Assets that must not trigger notifications right now:
 *  - status="maintenance" — inside a maintenance window (maintenanceScheduler);
 *    polling is paused so most readings would be stale anyway, and the window
 *    is announced downtime by definition.
 *  - dependencySuppressed — everything behind a down (or maintained) parent;
 *    silencing these keeps a switch's maintenance window from spraying "down"
 *    alerts for every device behind it.
 * Suppressed assets are dropped from rule evaluation and their `pending` state
 * rows reset to clear — a still-bad condition re-earns its full debounce after
 * the window. Their live ALERTS are frozen, not retired, when the cause is a
 * maintenance window (the asset's own, or a maintained parent's) — business
 * rule 16: an alert raised before the window stays live and recovers on its
 * own evidence — once polling resumes, or sooner on a reading taken during the
 * window (an agent push, a Probe Now; see frozenReadingIsFresh). Behind a parent that is genuinely DOWN
 * they are retired, by `clearSuppressedAlerts` (notificationService) rather
 * than here, because event/change alerts carry no state row at all and the
 * sweep has to run over Notification rows.
 */
export function isSuppressedForNotifications(a: { status: string; dependencySuppressed: boolean }): boolean {
  return String(a.status) === "maintenance" || a.dependencySuppressed === true;
}

/**
 * Business rule 78 stops at maintenance, upstream included: of these assets,
 * the dependency-suppressed ones whose blame chain runs through a maintenance
 * window. An opted-in down automation keeps those silent, exactly as every
 * other automation does — Dependency-Down Bypass is for an OUTAGE upstream.
 *
 * Walked through the tick's blame cache, so the fire that follows for the rest
 * re-reads nothing, and only for the suppressed handful. A failed walk claims
 * nothing (rule 78: the alert goes out unnamed rather than not at all).
 */
async function suppressionOwedToMaintenance(assets: ScopeAssetRow[]): Promise<Set<string>> {
  const out = new Set<string>();
  const candidates = assets.filter((a) => a.dependencySuppressed && String(a.status) !== "maintenance");
  if (candidates.length === 0) return out;
  const blames = await Promise.all(candidates.map((a) => resolveDependencyBlame(a.id, _blameCache)));
  candidates.forEach((a, i) => {
    if (blames[i]?.chain.some((n) => n.reason === "maintenance")) out.add(a.id);
  });
  return out;
}

/**
 * FROZEN, NOT DEAF (business rule 16). A suppressed asset's live alert is
 * frozen — it neither fires nor escalates — but it may still RECOVER on
 * evidence gathered during the suppression: a window stops server-driven
 * polling, not agent pushes or an operator's Probe Now, so a camera NVR that
 * powers back on before its overnight window ends is reporting `up` through
 * its agent while its Down alert sat frozen until the window closed.
 *
 * The danger is the opposite mistake — "recovering" on the last reading taken
 * BEFORE the window, re-read at every tick because nothing replaces it. So a
 * reading counts only when it was taken after the freeze began:
 *  - in maintenance: strictly after the earliest open window's `startedAt`.
 *    A maintenance status with no open window row (no start to compare
 *    against) never qualifies — the alert stays frozen, as before.
 *  - dependency-suppressed only: the asset is still probed (rule 38b), so any
 *    timestamped reading is current.
 * Pure, so the boundaries are testable without a database.
 */
export function frozenReadingIsFresh(
  readingAt: Date | null | undefined,
  inMaintenance: boolean,
  windowStartedAt: Date | null | undefined,
): boolean {
  if (!readingAt) return false;
  if (!inMaintenance) return true;
  if (!windowStartedAt) return false;
  return readingAt.getTime() > windowStartedAt.getTime();
}

/** Earliest open maintenance-window start per asset — when its polling stopped. */
async function openWindowStarts(assetIds: string[]): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  if (assetIds.length === 0) return out;
  const rows = await prisma.assetMaintenanceWindow.findMany({
    where: { assetId: { in: assetIds }, endedAt: null },
    select: { assetId: true, startedAt: true },
  });
  for (const r of rows) {
    const prev = out.get(r.assetId);
    if (!prev || r.startedAt.getTime() < prev.getTime()) out.set(r.assetId, r.startedAt);
  }
  return out;
}

/**
 * A frozenReadingIsFresh test bound to `candidates`' open windows. One window
 * query, and only for the in-window subset — callers have already narrowed to
 * assets holding a FIRING row, so this is a handful of ids however large the
 * fleet.
 */
async function frozenFreshnessFor(
  candidates: { id: string; status: string }[],
): Promise<(assetId: string, readingAt: Date | null | undefined) => boolean> {
  const inMaint = new Set(candidates.filter((a) => String(a.status) === "maintenance").map((a) => a.id));
  const starts = await openWindowStarts([...inMaint]);
  return (assetId, readingAt) => frozenReadingIsFresh(readingAt, inMaint.has(assetId), starts.get(assetId));
}

/**
 * Is the device currently ANSWERING us? — the gate on packet-loss alerting
 * (business rule 29). Reads the five-state monitor machine, which is driven by
 * consecutiveFailures/Successes against `failureThreshold` (default 3):
 *
 *   up         → answering. Alerts.
 *   warning    → answering, with 1..threshold-1 failures behind it. ALERTS, and
 *                deliberately so: intermittent loss on a device that still
 *                replies IS the thing packet loss is meant to catch, and it is
 *                the state a lossy-but-alive device sits in (an alternating
 *                pass/fail device never reaches `down`). Gating on `up` alone
 *                would silence the feature's whole reason for existing.
 *   down       → not answering. The outage is asset-down's alert, not a second
 *                one about the probes it swallowed.
 *   recovering → came back but hasn't held for threshold successes; asset-down
 *                is still live, so this is the tail of that same outage.
 *   unknown    → never probed (UI "Pending") — nothing measured yet.
 *   passive    → no down-detection automation covers the device, so Polaris
 *                renders no verdict about it. NOT answering, for the reason
 *                this gate exists: a dark passive device sits at 100% loss
 *                indefinitely and there is no asset-down alert to supersede
 *                the loss alert (that is precisely what is missing), so
 *                admitting it would park a permanently-firing, never-clearing
 *                alert on every device an operator just told Polaris to stop
 *                judging. "Stop judging these" must not quietly become "judge
 *                them by a different metric".
 *
 * A null status is treated as not answering: it means the same thing `unknown`
 * does on a row written before the column existed.
 */
export function assetIsAnsweringProbes(a: { monitorStatus: string | null }): boolean {
  return a.monitorStatus === "up" || a.monitorStatus === "warning";
}

/**
 * Metrics whose readings only mean something while the device answers, so a
 * non-answering device produces none. Just `probeLossPct` today: its INPUT is
 * failed probes, which is what makes it the one metric that can fire about an
 * outage the asset-down alert already owns. Every other metric is derived from
 * SUCCESSFUL polls, so a dark device simply stops producing readings and its
 * alerts freeze rather than newly firing.
 */
const ANSWERING_ONLY_METRICS = new Set<string>(["probeLossPct"]);

/** Does this trigger's metric need an answering device (see above)? */
function triggerNeedsAnsweringDevice(trigger: Trigger): boolean {
  return trigger.type === "asset_metric" && ANSWERING_ONLY_METRICS.has(trigger.metric);
}

/**
 * An outage hands off only the alerts whose INPUT is the outage (business rule
 * 29(i)). Packet loss and response time are measured from the very probes that
 * declare a device `down` — a missed response-time poll is the timeout it cost
 * (rule 67) — so while the device is dark they would only restate the
 * asset-down alert. A device that is `down` hands every such alert to
 * asset-down: cleared as superseded, no reset actions, no new fire while dark.
 * The two stream-failing fields (rule 118) count failed polls the same way, so
 * they would fire partway through every outage; they hand off too.
 *
 * Everything else FREEZES. A CPU, memory, interface, SD-WAN or forecast
 * reading is a fact the device reported before it went dark, and the outage
 * does not falsify it. Clearing it on `down` turned every flap of a WAN link
 * into a fresh alert when the device came back with the same condition — a
 * memory-forecast email resent on every bounce, about a 30-day trend the
 * outage cannot move.
 *
 * Gated on `down` alone, not "not answering": `passive` and `unknown` have no
 * asset-down alert to hand to (see assetIsAnsweringProbes), and `recovering`
 * is answering again — its readings are real.
 */
const DEVICE_DOWN_HANDOFF_METRICS = new Set<string>(["probeLossPct", "responseTimeMs"]);
const DEVICE_DOWN_HANDOFF_STATE_FIELDS = new Set<string>(["telemetryFailingMinutes", "systemInfoFailingMinutes"]);

function leafHandsOffWhenDeviceDown(leaf: { type: string; metric?: string; field?: string }): boolean {
  if (leaf.type === "asset_metric") return !!leaf.metric && DEVICE_DOWN_HANDOFF_METRICS.has(leaf.metric);
  if (leaf.type === "asset_state") return !!leaf.field && DEVICE_DOWN_HANDOFF_STATE_FIELDS.has(leaf.field);
  return false;
}

/** Does a live alert on this trigger hand off to asset-down when its device
 *  goes `down` (see above)? A composite does only when EVERY leaf would — one
 *  leaf about the outage or a held fact makes the tree about it too. */
export function triggerHandsOffWhenDeviceDown(trigger: Trigger): boolean {
  if (trigger.type === "composite") {
    return trigger.kind === "asset" && collectLeafRefs(trigger).every((r) => leafHandsOffWhenDeviceDown(r.leaf));
  }
  return leafHandsOffWhenDeviceDown(trigger);
}

/** Is the device in a confirmed outage — the state asset-down alerts on? */
export function assetIsDown(a: { monitorStatus: string | null }): boolean {
  return a.monitorStatus === "down";
}

/**
 * An interface alert only ever concerns a MONITORED interface — the pin set in
 * `Asset.monitoredInterfaces` (the same join the Down Interfaces widget uses).
 * A device reports every port it has, most of them idle or unplugged, so an
 * ungated interface rule turns one switch into a page of alerts about ports
 * nobody selected (business rule 57). The pin IS the operator's statement of which ports matter,
 * so it is the default and there is no opt-out: an interface an operator cares
 * about enough to alert on is one they pinned, and un-pinning is how alerting
 * stops (the vanished-state sweep then clears the alert).
 *
 * The interface STATE fields (ifOperStatus / ifAdminStatus / ifIpAddress /
 * poeStatus) have always gated here. The four COUNTER metrics did not: they read
 * `AssetInterfaceSample`, which became pinned-only in the 2026-08 cutover, so
 * they were gated incidentally by what the sampler writes rather than by any
 * rule of their own — which leaves the window between un-pinning an interface
 * and its last rows aging out (plus every pre-cutover row still inside the
 * lookback) able to fire an alert about a port that is no longer monitored.
 * Gating explicitly closes that and makes the rule one thing rather than a
 * property of a storage decision that could change again.
 */
export function interfaceIsPinned(asset: { monitoredInterfaces?: string[] } | undefined, ifName: string): boolean {
  return asset?.monitoredInterfaces?.includes(ifName) ?? false;
}

/**
 * The ONE carve-out from the pin gate (business rule 57): a PoE trigger that
 * names a FAULT value reads every PoE-capable port, pinned or not.
 *
 * Why this field and no other. The pin gate exists because a device reports
 * every port it has and most of them are idle, so an ungated `ifOperStatus ==
 * down` rule turns one switch into a page of alerts about ports nobody plugged
 * anything into. `poeStatus == fault` cannot do that: RFC 3621 gives an empty
 * port `searching` and an operator-disabled one `disabled`, so the only way to
 * read `fault` (or `otherFault`) is for the PSE to have detected a powered
 * device and FAILED to power it. That is the device's own alarm bit, which
 * business rule 24 says to prefer over a threshold we invented — and a port
 * faulting is exactly the event an operator cannot discover by other means,
 * because the AP or camera on the far end simply never comes up. Pinning every
 * port on every switch to catch it would defeat the pin gate everywhere else.
 *
 * Scoped to `==` deliberately. `!= delivering` also "covers" fault, but it
 * covers `searching` and `disabled` with it — every empty port in the fleet —
 * which is the alert storm the gate exists to stop. An operator who wants the
 * wider rule can still write it; it just stays pinned-only.
 *
 * Consequence, stated because rule 57 requires an un-gating to be announced
 * rather than discovered: an existing `poeStatus == fault` automation starts
 * covering unpinned ports on the next tick, with no edit. That is the intended
 * reading — "tell me when a port fails to power something" was never a
 * statement about the pin set — but it is a fleet-wide behaviour change.
 */
export function poeFaultCoversUnpinned(trigger: Trigger): boolean {
  return trigger.type === "asset_state"
    && trigger.field === "poeStatus"
    && trigger.operator === "=="
    && typeof trigger.value === "string"
    && poeIsFault(trigger.value);
}

/**
 * What an interface-dimensioned alert CALLS the port.
 *
 * The dimension KEY stays the stored `ifName` — it is the identity the state
 * row, the vanished-state sweep and `Notification.dimension` are all keyed on,
 * and none of them may drift for a caption. The LABEL is the only part a human
 * reads, and on a switch it has to name the PORT: an operator paged about
 * "Indoor AP" has to go and find which port that is before they can do
 * anything about it, and two ports described alike are indistinguishable in
 * the one line the alert gets. So the label states the interface name and
 * carries the operator's own label — SNMP `ifAlias`, the FortiOS CMDB alias —
 * beside it when the two differ, which is what makes the alert name the port
 * AND what is plugged into it instead of one or the other.
 *
 * Read off the sample row rather than joined from `AssetInterface`: the
 * resolvers already select the row, and an extra per-tick query for a caption
 * is the wrong trade at 2000 assets.
 */
export function interfaceDimLabel(ifName: string, alias?: string | null): string {
  const a = typeof alias === "string" ? alias.trim() : "";
  return a && a !== ifName ? `${ifName} (${a})` : ifName;
}

/**
 * The IPsec analogue of interfaceIsPinned: only tunnels the operator PINNED
 * (`Asset.monitoredIpsecTunnels`) may produce readings. Unlike interfaces,
 * whose sample table became pinned-only in the 2026-08 cutover, the IPsec
 * stream still writes every tunnel the gate reports on the full system-info
 * scrape (`cadence:"slow"`, 24h retention) — so without this gate an
 * `ipsecStatus`/`ipsecThroughputBps` rule fires on tunnels nobody selected
 * for monitoring, always, because those slow rows are refreshed every scrape
 * and never age past the engine's lookback. The pin is the operator's
 * statement of which tunnels may alert, same as ports. A tunnel that leaves
 * the pin set stops producing readings; the vanished-state sweep clears its
 * alert (`system:out-of-scope`).
 */
export function tunnelIsPinned(asset: { monitoredIpsecTunnels?: string[] } | undefined, tunnelName: string): boolean {
  return asset?.monitoredIpsecTunnels?.includes(tunnelName) ?? false;
}

/**
 * The storage analogue of interfaceIsPinned (business rule 57): only mounts the operator PINNED
 * (`Asset.monitoredStorage`) may produce readings, on all three storage
 * metrics (`storageUsedBytes` / `storageUsedPct` / `storageDaysUntilFull`).
 *
 * Storage is the case the IPsec gate describes, one step worse. The stream
 * walks EVERY mountpath the device reports and writes the unpinned ones
 * `cadence:"slow"` (24h retention, no rollups) — refreshed on every scrape, so
 * they are always inside the engine's lookback. Ungated, a fleet-wide
 * "disk over 90%" rule alerts on every removable volume, ISO mount, recovery
 * partition, mapped network drive and full-by-design archive share on every
 * workstation and server in the fleet, none of which anyone selected. The pin
 * IS the operator's statement of which filesystems matter (Assets → Mass
 * Pinning, the System tab, or an integration's Auto-Monitor Storage block),
 * so it is the default with no opt-out and un-pinning is how alerting stops.
 *
 * Consequence of turning this on (2026-09): a rule scoped to devices with NO
 * pinned mounts goes silent, and any alert it has firing is retired by the
 * vanished-state sweep as `system:out-of-scope` — the same cutover interfaces
 * and tunnels took. Pinning the mounts that should alert is the fix, and the
 * builder's mount-path picker has always listed exactly that set.
 */
export function storageIsPinned(asset: { monitoredStorage?: string[] } | undefined, mountPath: string): boolean {
  return asset?.monitoredStorage?.includes(mountPath) ?? false;
}

/**
 * The pin test for a trigger whose dimensions are PIN-gated (interfaces /
 * IPsec tunnels), or null when they aren't. The vanished-state sweep uses it
 * to tell a configuration edge from a collection gap: an unpinned dimension
 * produces no readings BY THE OPERATOR'S OWN HAND, so its firing row may
 * clear even on a tick where the asset reported nothing at all — without
 * this, unpinning a device's only alerting interface stranded the alert
 * forever, because the no-readings freeze (which exists for genuine scrape
 * gaps) also swallowed the unpin.
 *
 * Null for a PoE FAULT trigger (poeFaultCoversUnpinned), and it has to be: that
 * rule's readings no longer come from the pin set, so pin-testing its firing
 * rows would clear every alert about an unpinned port on the first sweep —
 * retiring the alert the carve-out exists to raise. Un-pinning therefore stops
 * a `== searching` rule and not a `== fault` one, which is the same statement
 * the resolver makes, made once more where the sweep can see it.
 */
function pinTestForTrigger(trigger: Trigger): ((asset: ScopeAssetRow, dimKey: string) => boolean) | null {
  if (poeFaultCoversUnpinned(trigger)) return null;
  if (trigger.type === "asset_metric") {
    if (trigger.metric === "ifInBps" || trigger.metric === "ifOutBps" || trigger.metric === "ifInErrorRate" || trigger.metric === "ifOutErrorRate") return interfaceIsPinned;
    if (trigger.metric === "ipsecThroughputBps") return tunnelIsPinned;
    if (trigger.metric === "storageUsedBytes" || trigger.metric === "storageUsedPct" || trigger.metric === "storageDaysUntilFull") return storageIsPinned;
  } else if (trigger.type === "asset_state") {
    if (trigger.field === "ifOperStatus" || trigger.field === "ifAdminStatus" || trigger.field === "ifIpAddress" || trigger.field === "poeStatus") return interfaceIsPinned;
    if (trigger.field === "ipsecStatus") return tunnelIsPinned;
  }
  return null;
}

function regionSnapshot(tags: string[]): string[] {
  return tags
    .filter((t) => t.toLowerCase().startsWith(REGION_TAG_PREFIX))
    .map((t) => t.slice(REGION_TAG_PREFIX.length))
    .filter(Boolean);
}

// ─── Reading resolvers ──────────────────────────────────────────────────────

function substringMatch(haystack: string | null, needle?: string): boolean {
  if (!needle) return true;
  return (haystack ?? "").toLowerCase().includes(needle.toLowerCase());
}

/**
 * The device-identifier dimensions (hostname / IP / MAC / manufacturer /
 * model — DEVICE_FILTER_DIMENSIONS): narrow the ASSET SET before any sample
 * query runs. Every asset_metric and asset_state trigger takes them — they
 * name the device rather than a sub-asset, and they exist so a composite tree
 * can mix device-specific branches in one automation. The predicate itself is
 * notificationTypes.deviceFilterMatch, shared with getMetricSeverityTiers so
 * chart shading can't disagree with what evaluates. No patterns set = no
 * filtering (skipped without allocating). Exported for unit tests.
 */
export function applyDeviceFilters<T extends DeviceFilterAsset>(
  assets: T[],
  df: Parameters<typeof deviceFilterMatch>[0],
): T[] {
  if (!df) return assets;
  const rec = df as Record<string, string | undefined>;
  if (!DEVICE_FILTER_DIMENSIONS.some((d) => rec[d])) return assets;
  return assets.filter((a) => deviceFilterMatch(df, a));
}

/**
 * Reduce sample rows to the latest per dimension key, or aggregate over window.
 *
 * `windowPolls` (business rule 66) switches the window from time to a COUNT of
 * readings: every row fetched is still a member of the series, but the value —
 * and the series the hold is counted off — become the ROLLING aggregate over the
 * last N valued readings, recomputed at each one.
 */
/**
 * The aggregation a reducer applies, and the oldest sample a TIME-windowed
 * aggregate may include. The fetch can reach further back than the window (a
 * poll-counted hold or clear needs its N readings in the series), so the
 * window is stated here rather than inferred from what was fetched.
 */
interface AggregationWindow { kind: string; sinceMs: number }

function reduceReadings(
  rows: Array<{ assetId: string; timestamp: Date }>,
  assetIndex: Map<string, ScopeAssetRow>,
  dimKeyFn: (row: any) => string,
  dimLabelFn: (row: any) => string,
  valueFn: (row: any) => number | null,
  agg: AggregationWindow,
  windowPolls = 0,
  /** COUNT-WINDOW ONLY. Given this group's series newest-first (each entry
   *  carrying its source row), return the values the window should be built
   *  from — the seam response time uses to fill misses with their timeout and
   *  to truncate at an outage (business rule 67). Every other metric passes
   *  none and its raw values are used as they are. */
  prepare?: (series: Array<{ ts: number; v: number | null; row: any }>) => Array<number | null>,
): Reading[] {
  const aggregation = agg.kind;
  // group by assetId|dimKey
  const groups = new Map<string, { asset: ScopeAssetRow; dimKey: string; dimLabel: string; values: number[]; series: Array<{ ts: number; v: number | null; row: any }>; latest: { ts: number; v: number | null } }>();
  for (const row of rows) {
    const asset = assetIndex.get(row.assetId);
    if (!asset) continue;
    const dimKey = dimKeyFn(row);
    const key = `${row.assetId}|${dimKey}`;
    const v = valueFn(row);
    let g = groups.get(key);
    if (!g) {
      g = { asset, dimKey, dimLabel: dimLabelFn(row), values: [], series: [], latest: { ts: -1, v: null } };
      groups.set(key, g);
    }
    const ts = row.timestamp.getTime();
    // Inside the trigger's own window only: older rows are fetched for the run
    // counts (the series below), never for the aggregate.
    if (v !== null && (agg.sinceMs === -Infinity || ts >= agg.sinceMs)) g.values.push(v);
    // Every sample, not just the newest: a poll-counted hold is the leading run
    // of qualifying readings, so their ORDER is the reading and a reduced value
    // cannot answer it. Sorted on the way out — rows arrive in whatever order
    // the query returned them.
    g.series.push({ ts, v, row });
    if (ts > g.latest.ts) g.latest = { ts, v };
  }
  const out: Reading[] = [];
  for (const g of groups.values()) {
    g.series.sort((a, b) => b.ts - a.ts);
    if (windowPolls > 0) {
      // COUNT WINDOW. The series handed on is the sequence of ROLLING
      // aggregates, newest-first, so a `forPolls` hold counts recalculations
      // of the window rather than raw samples over the line — the composition
      // the time-window branch below deliberately refuses. Empty when the
      // device has not yet produced N valued readings, which reads downstream
      // exactly like a device that has produced none: no reading, no fire.
      const prepared = prepare ? prepare(g.series) : g.series.map((x) => x.v);
      const rolled = rollingAggregate(prepared, windowPolls, aggregation);
      if (!rolled.length) continue;
      out.push({
        assetId: g.asset.id, hostname: g.asset.hostname, tags: g.asset.tags,
        dimKey: g.dimKey, dimLabel: g.dimLabel, value: rolled[0]!,
        series: rolled.slice(0, SERIES_CAP),
        readingAt: g.latest.ts >= 0 ? new Date(g.latest.ts) : null,
      });
      continue;
    }
    let value: number | null;
    if (aggregation === "avg") value = g.values.length ? g.values.reduce((a, b) => a + b, 0) / g.values.length : null;
    else if (aggregation === "median") value = median(g.values);
    else if (aggregation === "min") value = g.values.length ? Math.min(...g.values) : null;
    else if (aggregation === "max") value = g.values.length ? Math.max(...g.values) : null;
    else value = g.latest.v; // latest
    out.push({
      assetId: g.asset.id, hostname: g.asset.hostname, tags: g.asset.tags, dimKey: g.dimKey, dimLabel: g.dimLabel, value,
      // RAW readings, never the aggregate: a TIME-windowed trigger has no hold
      // to count (its window IS the period), and a `latest` one needs exactly
      // these values in exactly this order.
      series: g.series.slice(0, SERIES_CAP).map((x) => x.v),
      readingAt: g.latest.ts >= 0 ? new Date(g.latest.ts) : null,
    });
  }
  return out;
}

/**
 * `saturated` (optional, out-param): asset ids whose reading was DROPPED for
 * sitting at or above the trigger's `ignoreAtOrAbove` ceiling. The threshold
 * path passes one so it can CLEAR those assets' live alerts rather than let
 * them freeze — a dropped reading is indistinguishable from "stopped
 * reporting" to clearVanishedStates, and freezing an alert through an outage
 * is exactly what business rule 29 exists to prevent. Composite leaves and the
 * preview pass nothing: they only need the reading gone.
 */
/**
 * SD-WAN member IP address (business rule 98): keep only the member readings
 * whose member interface's CURRENT address passes `dimensionFilter.sdwanMemberIp`
 * ("!= 0.0.0.0" keeps a WAN with no address out of the condition). The member
 * is the `link` half of the `healthCheck|link` key, joined to its interface by
 * name — the SD-WAN tab's join.
 *
 * A dropped member produces NO reading, the same contract as an unpinned
 * interface: a live alert on it is retired by clearVanishedStates, and one is
 * never raised. A member whose address is unknown (no interface row, or a
 * gate whose scrape collected no address on ANY interface) is KEPT, and so is
 * every member when the read fails — the filter removes members it has
 * evidence about, never ones it could not check.
 *
 * Rule 98(a): since rule 126 every interface write stores an unaddressed
 * interface ("0.0.0.0", link-local) as a null address, so a null on a member
 * row is "unaddressed" whenever the same gate's scrape carried an address on
 * some interface — that is the evidence the collector reads addresses at all.
 * A member holding only an IPv6 address is addressed. Two reads on
 * AssetInterface narrowed to the gates in play (the member rows, and which
 * gates have any address), none at all when the filter is unset.
 */
/**
 * Business rule 133(g): the port test for `dimensionFilter.ifTag` — does this
 * (asset, interface) carry one of the named tags? Returns a pass-all predicate
 * with no query when the filter is unset. Otherwise ONE indexed read of
 * AssetInterfaceTag, narrowed in SQL to the scoped assets and the named tags
 * (manual and auto rows alike), so at 2000 assets it returns only the tagged
 * ports, never the whole tag table. A port that fails produces no reading —
 * the unpinned-interface contract: clearVanishedStates retires a live alert
 * once its port loses the tag. A failed read throws, like the sample query
 * beside it; failing open would raise a "critical" rule on every port.
 */
async function loadInterfaceTagFilter(
  df: { ifTag?: string } | undefined,
  ids: string[],
): Promise<(assetId: string, ifName: string) => boolean> {
  const terms = sdwanDimensionTerms(df?.ifTag);
  if (terms.length === 0) return () => true;
  if (ids.length === 0) return () => false;
  const rows = await prisma.assetInterfaceTag.findMany({
    where: { assetId: { in: ids }, OR: terms.map((t) => ({ tag: { equals: t, mode: "insensitive" as const } })) },
    select: { assetId: true, ifName: true, tag: true },
  });
  const byPort = new Map<string, string[]>();
  for (const r of rows) {
    const key = `${r.assetId}|${r.ifName}`;
    const list = byPort.get(key) ?? [];
    list.push(r.tag);
    byPort.set(key, list);
  }
  return (assetId, ifName) => interfaceTagMatch(byPort.get(`${assetId}|${ifName}`), df?.ifTag);
}

/**
 * Business rule 136(e): whose Priority tag this rule's severity follows —
 * "device" (monitor status is down), "interface" (interface oper status is
 * down) — or null when the rule takes its severity the ordinary way.
 */
function rulePrioritySubject(rule: Pick<DbRule, "severityFromPriorityTag" | "trigger">): "device" | "interface" | null {
  return rule.severityFromPriorityTag ? priorityTagSubjectOf(rule.trigger) : null;
}

/** Port → its Priority tags, for the ports of `ids`. ONE read narrowed in SQL
 *  to the five Priority names (case-insensitive), so at 2000 assets it returns
 *  the prioritised ports, not the tag table. */
async function loadPortPriorityTags(ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const rows = await prisma.assetInterfaceTag.findMany({
    where: { assetId: { in: ids }, OR: PRIORITY_TAGS.map((p) => ({ tag: { equals: p.name, mode: "insensitive" as const } })) },
    select: { assetId: true, ifName: true, tag: true },
  });
  for (const r of rows) {
    const key = `${r.assetId}|${r.ifName}`;
    const list = out.get(key) ?? [];
    list.push(r.tag);
    out.set(key, list);
  }
  return out;
}

/**
 * Business rule 136(e): the Priority severity of each reading, keyed
 * `assetId|dimKey`, with every reading whose device (or port) carries no
 * Priority tag DROPPED — an untagged subject is not this automation's to
 * alert on, and a live alert on one retires through clearVanishedStates
 * (its `tagGateGone` carve-out). The device's tags ride the scope row (no
 * query); a port's take one read (loadPortPriorityTags). A no-op returning
 * null for an ordinary rule.
 */
async function applyPrioritySeverity(
  rule: DbRule,
  readings: Reading[],
  assetIndex: Map<string, ScopeAssetRow>,
): Promise<{ readings: Reading[]; severityByKey: Map<string, PrioritySeverity> } | null> {
  const subject = rulePrioritySubject(rule);
  if (!subject) return null;
  const portTags = subject === "interface"
    ? await loadPortPriorityTags(Array.from(new Set(readings.map((r) => r.assetId).filter(Boolean))))
    : null;
  const severityByKey = new Map<string, PrioritySeverity>();
  const kept: Reading[] = [];
  for (const r of readings) {
    const sev = portTags
      ? prioritySeverityOf(portTags.get(`${r.assetId}|${r.dimKey}`))
      : prioritySeverityOf(assetIndex.get(r.assetId)?.tags);
    if (!sev) continue;
    severityByKey.set(`${r.assetId || ""}|${r.dimKey}`, sev);
    kept.push(r);
  }
  return { readings: kept, severityByKey };
}

/**
 * The tag half of clearVanishedStates' no-readings carve-out (business rules
 * 133(g) and 136(e)). A device that produced NO readings for a rule is frozen
 * there, because a collection gap is not recovery. But a reading dropped
 * because its port lost the filtered tag, or its device / port lost every
 * Priority tag, is a configuration edge, like an unpin: without this, the
 * alert on a switch's ONLY Critical port would fire forever once the tag came
 * off. Returns the state-row ids whose subject no longer passes the rule's
 * tag gates. Runs only over the frozen candidates, so the steady-state tick
 * pays nothing; at most one port-tag read.
 */
async function tagGateGone(
  rule: DbRule,
  rows: SweepStateRow[],
  assetIndex: Map<string, ScopeAssetRow>,
): Promise<Set<string>> {
  const gone = new Set<string>();
  if (rows.length === 0) return gone;
  const ifTag = (rule.trigger as { dimensionFilter?: { ifTag?: string } }).dimensionFilter?.ifTag;
  const subject = rulePrioritySubject(rule);
  const portRows = rows.filter((st) => st.dimensionKey && (ifTag || subject === "interface"));
  let portTags: Map<string, string[]> | null = null;
  if (portRows.length > 0) {
    portTags = new Map();
    const tagRows = await prisma.assetInterfaceTag.findMany({
      where: {
        OR: portRows.map((st) => ({ assetId: st.assetId as string, ifName: st.dimensionKey })),
      },
      select: { assetId: true, ifName: true, tag: true },
    });
    for (const r of tagRows) {
      const key = `${r.assetId}|${r.ifName}`;
      portTags.set(key, [...(portTags.get(key) ?? []), r.tag]);
    }
  }
  for (const st of rows) {
    const tagsOnPort = portTags?.get(`${st.assetId}|${st.dimensionKey}`);
    if (ifTag && st.dimensionKey && !interfaceTagMatch(tagsOnPort, ifTag)) gone.add(st.id);
    else if (subject === "interface" && st.dimensionKey && !prioritySeverityOf(tagsOnPort)) gone.add(st.id);
    else if (subject === "device" && !prioritySeverityOf(assetIndex.get(st.assetId as string)?.tags)) gone.add(st.id);
  }
  return gone;
}

async function filterByMemberIp(
  df: { sdwanMemberIp?: string } | undefined,
  readings: Reading[],
): Promise<Reading[]> {
  const filter = parseMemberIpFilter(df?.sdwanMemberIp);
  if (!filter || readings.length === 0) return readings;
  const assetIds = Array.from(new Set(readings.map((r) => r.assetId)));
  const names = Array.from(new Set(readings.map(sdwanMemberOf)));
  let rows: Array<{ assetId: string; ifName: string; ipAddress: string | null; ipv6Address: string | null }>;
  let addressed: Array<{ assetId: string }>;
  try {
    [rows, addressed] = await Promise.all([
      prisma.assetInterface.findMany({
        where: { assetId: { in: assetIds }, ifName: { in: names } },
        select: { assetId: true, ifName: true, ipAddress: true, ipv6Address: true },
      }),
      prisma.assetInterface.findMany({
        where: { assetId: { in: assetIds }, OR: [{ ipAddress: { not: null } }, { ipv6Address: { not: null } }] },
        select: { assetId: true },
        distinct: ["assetId"],
      }),
    ]);
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "SD-WAN member IP lookup failed — keeping every member");
    return readings;
  }
  const readsAddresses = new Set(addressed.map((a) => a.assetId));
  const ipOf = new Map(rows.map((r) => [
    `${r.assetId}|${r.ifName}`,
    r.ipAddress ?? r.ipv6Address ?? (readsAddresses.has(r.assetId) ? "0.0.0.0" : null),
  ]));
  return readings.filter((r) => memberIpPasses(filter, ipOf.get(`${r.assetId}|${sdwanMemberOf(r)}`) ?? null) !== false);
}

/**
 * cpuCorePct readings (business rule 89): ONE reading per device, whose hold is
 * counted PER CORE — "over 90% for 3 polls" means the same core on three
 * consecutive polls, which is what a single-threaded application pinning one
 * core looks like (three different cores each spiking once is ordinary load).
 *
 * `utils/cpuCores.coreSeries` does the work: `series` is an envelope whose
 * leading run under any threshold equals the longest single-core run, so the
 * ordinary hold, band and tier counting below needs no per-core knowledge;
 * `clearSeries` is the most extreme core of each poll, so recovery waits until
 * EVERY core has stayed back under the line. The label names the cores whose
 * own run reached the hold (coresToName). Dimension key "": the label changes
 * as cores heat and cool, and state is keyed per device.
 */
function reduceCoreReadings(
  rows: Array<{ assetId: string; timestamp: Date; cpuCorePcts: unknown }>,
  assetIndex: Map<string, ScopeAssetRow>,
  trigger: Extract<Trigger, { type: "asset_metric" }>,
  windowPolls: number,
): Reading[] {
  const byAsset = new Map<string, Array<{ ts: number; vec: number[] }>>();
  for (const r of rows) {
    const vec = coreVector(r.cpuCorePcts);
    if (!vec || !assetIndex.has(r.assetId)) continue;
    let list = byAsset.get(r.assetId);
    if (!list) byAsset.set(r.assetId, (list = []));
    list.push({ ts: r.timestamp.getTime(), vec });
  }
  const below = coreConditionIsBelow(trigger.operator);
  const holdPolls = triggerHoldPolls(trigger);
  const out: Reading[] = [];
  for (const [assetId, list] of byAsset) {
    list.sort((a, b) => b.ts - a.ts);
    const cs = coreSeries(list.map((x) => x.vec), { aggregation: trigger.aggregation, windowPolls, below }, rollingAggregate);
    if (!cs) continue;
    const asset = assetIndex.get(assetId)!;
    out.push({
      assetId, hostname: asset.hostname, tags: asset.tags, dimKey: "",
      dimLabel: formatCoreList(coresToName(cs, (v) => readingMeets(trigger, v), holdPolls, below)),
      value: cs.value,
      series: cs.series.slice(0, SERIES_CAP),
      clearSeries: cs.clearSeries.slice(0, SERIES_CAP),
      readingAt: new Date(list[0]!.ts),
    });
  }
  return out;
}

/** The SD-WAN member a `healthCheck|link` reading is about. FortiOS object
 *  names admit no `|`, so the first separator splits it. */
const sdwanMemberOf = (r: Reading): string => r.dimKey.slice(r.dimKey.indexOf("|") + 1);

/** How far back an IPsec tunnel sample may be to name the port the tunnel
 *  rides. The phase-1 `interface` is configuration, not state — it only moves
 *  when someone re-homes the tunnel — so a day-old full scrape is still true. */
const SDWAN_PARENT_LOOKBACK_HOURS = 48;

/**
 * Business rule 90 — the port each SD-WAN member rides, for the members
 * named: `${assetId}|${member}` → parent name. Two sources, both already
 * collected:
 *  - an overlay member IS an IPsec phase-1 interface, and its sample row
 *    carries the phase-1 `interface` (`AssetIpsecTunnelSample.parentInterface`
 *    — "Overlay-3" rides "wan2");
 *  - a VLAN sub-interface names its physical port (`AssetInterface.ifParent`
 *    on an `ifType = "vlan"` row), so a tunnel homed on "wan1.100" still
 *    reaches wan1. Only VLAN rows: the aggregate back-fill writes ifParent on
 *    a trunk's MEMBER ports pointing at the trunk, which is the opposite
 *    direction (the trunk rides the ports, not the other way round).
 * Called only for the gates that have a reading over the line this tick, so a
 * healthy fleet costs no query at all.
 */
async function loadSdwanParents(assetIds: string[], names: string[]): Promise<Map<string, string>> {
  const [tunnels, vlans] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ assetId: string; tunnelName: string; parentInterface: string }>>(
      `SELECT DISTINCT ON ("assetId", "tunnelName") "assetId", "tunnelName", "parentInterface"
         FROM "asset_ipsec_tunnel_samples"
        WHERE "assetId" = ANY($1::text[]) AND "tunnelName" = ANY($2::text[])
          AND "parentInterface" IS NOT NULL
          AND "timestamp" > now() - make_interval(hours => $3::int)
        ORDER BY "assetId", "tunnelName", "timestamp" DESC`,
      assetIds, names, SDWAN_PARENT_LOOKBACK_HOURS,
    ),
    prisma.assetInterface.findMany({
      where: { assetId: { in: assetIds }, ifType: "vlan", ifParent: { not: null } },
      select: { assetId: true, ifName: true, ifParent: true },
    }),
  ]);
  const out = new Map<string, string>();
  for (const v of vlans) if (v.ifParent) out.set(`${v.assetId}|${v.ifName}`, v.ifParent);
  // A tunnel's own phase-1 wins over anything an interface row says about it.
  for (const t of tunnels) out.set(`${t.assetId}|${t.tunnelName}`, t.parentInterface);
  return out;
}

/** Members carrying a LIVE alert on this condition (`target` = the metric or
 *  field the alert stamped), from ANY automation: `${assetId}|${member}`. The
 *  alert's dimension is the `healthCheck|link` key, so the member is its tail.
 *  Acknowledged still counts — acknowledging an alert does not end it. */
async function liveSdwanAlertMembers(assetIds: string[], target: string): Promise<Set<string>> {
  const rows = await prisma.notification.findMany({
    where: { assetId: { in: assetIds }, metric: target, cleared: false, testRun: false, ruleId: { not: null } },
    select: { assetId: true, dimension: true },
  });
  const out = new Set<string>();
  for (const r of rows) {
    if (!r.assetId || !r.dimension || r.dimension.indexOf("|") < 0) continue;
    out.add(`${r.assetId}|${r.dimension.slice(r.dimension.indexOf("|") + 1)}`);
  }
  return out;
}

/**
 * Business rule 90 — the parents that are DOWN outright, whatever the
 * automation's own filter or condition: `${assetId}|${name}` for every
 * ancestor named in `parentOf` whose port is operationally down
 * (`AssetInterface.operStatus`), or whose newest health-check read calls it
 * dead on ANY health check. A dead wan2 explains everything wrong with the
 * overlays riding it — the state, the loss, the latency — even when the
 * automation is narrowed to health checks wan2 is not a member of, or wan2 is
 * in no health check at all. Without this, an automation filtered to the
 * overlay health checks ("Northgate|Flexential") never sees the underlay and
 * pages once per overlay for one dead circuit.
 */
async function downSdwanParents(assetIds: string[], parentOf: Map<string, string>): Promise<Set<string>> {
  const names = Array.from(new Set(parentOf.values()));
  const out = new Set<string>();
  if (names.length === 0) return out;
  const since = new Date(Date.now() - SDWAN_PARENT_DOWN_LOOKBACK_MS);
  const [ports, sla] = await Promise.all([
    prisma.assetInterface.findMany({
      where: { assetId: { in: assetIds }, ifName: { in: names }, operStatus: "down" },
      select: { assetId: true, ifName: true },
    }),
    prisma.assetPerfSlaSample.findMany({
      where: { assetId: { in: assetIds }, link: { in: names }, timestamp: { gte: since } },
      orderBy: { timestamp: "desc" },
      select: { assetId: true, healthCheck: true, link: true, state: true },
    }),
  ]);
  for (const p of ports) out.add(`${p.assetId}|${p.ifName}`);
  // Newest read per (gate, health check, member) — dead on any one is down.
  const newest = new Set<string>();
  for (const r of sla) {
    const k = `${r.assetId}|${r.healthCheck}|${r.link}`;
    if (newest.has(k)) continue;
    newest.add(k);
    if (r.state === "down") out.add(`${r.assetId}|${r.link}`);
  }
  return out;
}

/** How far back a parent's health-check read may be to call it dead — a few
 *  SD-WAN scrapes; a member no longer reported says nothing either way. */
const SDWAN_PARENT_DOWN_LOOKBACK_MS = 15 * 60_000;

/**
 * Business rule 90 — a member riding a parent that is itself over the line
 * takes no reading: the parent's alert is the one that names the cause. A
 * lossy wan2 makes Overlay-3 and Overlay-4 lossy too; without this an operator
 * reads three alerts about one circuit.
 *
 * "Over the line" is the SAME condition (utils/sdwanDimensions →
 * sdwanChildrenYielding): a meeting reading on the parent in this automation
 * this tick, or an uncleared alert any automation raised on this metric/field
 * about the parent — or the parent is DOWN outright (downSdwanParents: an
 * oper-down port, or dead on any health check, whatever this automation's
 * filter). Only a reading that MEETS yields — a child that has come
 * back under the line keeps its reading and recovers normally.
 *
 * Applied ONLY when the caller passes `yielded` — the threshold path, which
 * collects `${assetId}|${dimKey}` → parent there and retires the child's live
 * alert as superseded rather than letting it read as "no longer reported".
 * Every other caller keeps every reading, and must: a reset leaf is the
 * trigger INVERTED, so "meets" there means recovered, and yielding a
 * recovered child to its recovered parent would strand the child's alert with
 * no reading to reset on; a composite leaf folds per device, where the parent
 * reading already carries the device. A failed lookup keeps every reading —
 * the rule removes readings it has evidence about, never ones it could not
 * check.
 */
async function yieldToSdwanParents(
  trigger: Trigger,
  target: string,
  readings: Reading[],
  yielded?: Map<string, string>,
): Promise<Reading[]> {
  if (!yielded) return readings;
  const meets = (r: Reading) => readingMeets(trigger, r.value);
  const hot = readings.filter(meets);
  if (hot.length === 0) return readings;
  const assetIds = Array.from(new Set(hot.map((r) => r.assetId)));
  const names = Array.from(new Set(hot.map(sdwanMemberOf)));
  let parentOf: Map<string, string>;
  let live: Set<string>;
  try {
    [parentOf, live] = await Promise.all([loadSdwanParents(assetIds, names), liveSdwanAlertMembers(assetIds, target)]);
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "SD-WAN parent lookup failed — keeping every member reading");
    return readings;
  }
  if (parentOf.size === 0) return readings;
  try {
    for (const k of await downSdwanParents(assetIds, parentOf)) live.add(k);
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "SD-WAN parent down lookup failed — yielding on same-condition evidence only");
  }
  const out = sdwanChildrenYielding(
    readings.map((r) => ({ assetId: r.assetId, member: sdwanMemberOf(r), dimKey: r.dimKey, meets: meets(r) })),
    parentOf,
    live,
  );
  if (out.size === 0) return readings;
  for (const [k, v] of out) yielded.set(k, v);
  return readings.filter((r) => !out.has(`${r.assetId}|${r.dimKey}`));
}

async function resolveAssetMetricReadings(
  trigger: Extract<Trigger, { type: "asset_metric" }>,
  assets: ScopeAssetRow[],
  saturated?: Set<string>,
  /** Business rule 90 out-param — see yieldToSdwanParents. */
  sdwanYielded?: Map<string, string>,
  /** memForecastPct only: the rule's levels (base + bands, `forecastLevelsOf`).
   *  Absent — a forecast leaf inside a multi-condition tree — means the
   *  trigger's own threshold is the one level. */
  forecastLevels?: ForecastLevel[],
): Promise<Reading[]> {
  const df = trigger.dimensionFilter ?? {};
  // The device-identifier dimensions narrow the ASSET set before any sample
  // query — every metric takes them (they name the device rather than a
  // sub-asset), which is what lets a composite tree mix device-specific branches.
  assets = applyDeviceFilters(assets, df);
  const ids = assets.map((a) => a.id);
  if (ids.length === 0) return [];
  const index = new Map(assets.map((a) => [a.id, a]));
  // Wide enough to SEE a poll-counted hold's N readings (lookbackMsFor).
  // …and a poll-counted CLEAR's (withRecoveryLookback). A time-windowed
  // aggregate is still taken over the fire side's window alone, so widening the
  // fetch for the reset's sake never changes the value the trigger compares.
  const nowMs = Date.now();
  const since = new Date(nowMs - lookbackMsFor(trigger));
  const agg: AggregationWindow = { kind: trigger.aggregation, sinceMs: aggregateSinceMs(trigger, nowMs) };
  // 0 unless this trigger states a COUNT window (business rule 66). Passed to
  // every reducer below rather than to the response-time one alone: an
  // operator smoothing interface errors or a temperature sensor is asking the
  // same question about the same kind of holed series.
  const winPolls = triggerWindowPolls(trigger);
  const num = (b: bigint | null | undefined): number | null => (b === null || b === undefined ? null : Number(b));

  switch (trigger.metric) {
    case "cpuPct": case "memPct": case "memUsedBytes": case "sessionCount": {
      const rows = await prisma.assetTelemetrySample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since } }, select: { assetId: true, timestamp: true, cpuPct: true, memPct: true, memUsedBytes: true, sessionCount: true } });
      const pick = (r: any) => trigger.metric === "memUsedBytes" ? num(r.memUsedBytes) : (r[trigger.metric] ?? null);
      return reduceReadings(rows, index, () => "", () => "", pick, agg, winPolls);
    }
    case "memDaysUntilFull": {
      // Forecast metric: the shared 30-day trend (memoryForecastService), the
      // memory twin of storageDaysUntilFull below. aggregation/windowSec don't
      // apply — the daily averages already smooth; an asset whose memory isn't
      // growing (or has <7 daily points) produces NO reading, so "days <= N"
      // rules stay silent for healthy hosts. One reading per device.
      // A host REBOOTED inside the lookback restarts its fit (the reboot
      // emptied memory) and, until it has a forecast again, reads null, so
      // a live alert on it ends instead of freezing at the pre-reboot count.
      const fc = await computeMemoryForecastDetail(ids);
      const readings: Reading[] = fc.rows.map((r) => {
        const a = index.get(r.assetId)!;
        return { assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey: "", dimLabel: "", value: r.daysUntilFull };
      });
      for (const id of fc.restartedWithoutForecast) {
        const a = index.get(id);
        if (a) readings.push({ assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey: "", dimLabel: "", value: null });
      }
      return readings;
    }
    case "memForecastPct": {
      // Forecast metric over the trigger's horizon (FORECAST_HORIZON_METRICS):
      // the base threshold and every severity band are LEVELS, and the alert
      // counts down to the next one the host has not reached — "Days until
      // Serious", then past serious "Days until Critical" — within
      // `forecastDays`. `forecastLevelReading` places the value so the ordinary
      // tier ladder lands on that level. Null (recovered — a live alert ends)
      // when memory is not growing, every level is passed, or the next is out
      // of reach; a host with <7 daily points reads nothing. One per device.
      const horizon = forecastDaysOf(trigger);
      const levels = forecastLevels ?? forecastLevelsOf(trigger, "warning", null);
      const proj = await computeMemoryProjection(ids, horizon);
      return proj.map((r) => {
        const a = index.get(r.assetId)!;
        return {
          assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey: "", dimLabel: "",
          value: forecastLevelReading(r.usedPct, r.slopePctPerDay, horizon, levels),
          forecast: { usedPct: r.usedPct, slopePerDay: r.slopePctPerDay },
        };
      });
    }
    case "cpuCorePct": {
      // One reading per DEVICE (dimension ""), valued at each sample's hottest
      // core, then labelled with the cores that are over the line — so a
      // 64-core host with three hot cores raises one alert naming three cores,
      // not three alerts. Only rows that carry a vector are read: every other
      // telemetry source leaves the column null, and a device with no per-core
      // data has no reading rather than a zero.
      const rows = await prisma.assetTelemetrySample.findMany({
        where: { assetId: { in: ids }, timestamp: { gte: since }, cpuCorePcts: { not: Prisma.DbNull } },
        select: { assetId: true, timestamp: true, cpuCorePcts: true },
      });
      return reduceCoreReadings(rows, index, trigger, winPolls);
    }
    case "responseTimeMs": case "uptimeSec": {
      // Response-time poll only (probeKind): the ICMP loss sampler writes a
      // NULL responseTimeMs and never reads uptime, so its rows would only add
      // scan cost — and an automation on response time must never see another
      // transport's timing.
      //
      // A COUNT-windowed response-time trigger needs two more columns — what a
      // miss cost and whether it was the outage — so it can fill and truncate
      // (business rule 67). Selected only for that case: at 2000 assets these
      // are two extra columns on the heaviest query an automation runs, and
      // every other trigger here has no use for them.
      const wantsProbeContext = trigger.metric === "responseTimeMs" && winPolls > 0;
      const rows = await prisma.assetMonitorSample.findMany({
        where: { assetId: { in: ids }, timestamp: { gte: since }, OR: [{ probeKind: null }, { probeKind: "primary" }] },
        select: {
          assetId: true, timestamp: true, responseTimeMs: true, uptimeSec: true,
          ...(wantsProbeContext ? { timeoutMs: true, assetDown: true } : {}),
        },
      });
      if (!wantsProbeContext) {
        return reduceReadings(rows, index, () => "", () => "", (r) => r[trigger.metric] ?? null, agg, winPolls);
      }
      // The raw value carried through reduceReadings is the RTT; `prepare`
      // re-reads the row for the fill and the reset, which is why it is handed
      // the rows rather than the values.
      return reduceReadings(
        rows, index, () => "", () => "",
        (r) => r.responseTimeMs ?? null, agg, winPolls,
        (series) => prepareResponseTimeWindow(series.map((x) => ({
          responseTimeMs: x.row.responseTimeMs ?? null,
          timeoutMs: (x.row as { timeoutMs?: number | null }).timeoutMs ?? null,
          assetDown: (x.row as { assetDown?: boolean | null }).assetDown === true,
        }))),
      );
    }
    case "probeLossPct": {
      // Probe-failure ratio over the window — the same shared query the
      // dashboard Packet Loss widget uses (probeLossQuery.queryProbeLossRatios;
      // the widget runs it in onlyLossy mode), so it works for ANY monitored
      // asset (switch/AP/server), not just SD-WAN. A windowed ratio:
      // `aggregation` doesn't apply (the window IS the measurement interval).
      // One grouped aggregate (1 row per asset), not a fetch-all — stays cheap
      // at 2000 assets on the 60s engine tick. The window is windowSec,
      // floored at DEFAULT_LOOKBACK (15m) — the widget's window.
      // ONLY devices that are currently answering (up / warning) produce a loss
      // reading — a down or recovering device's failures are its outage, and
      // asset-down alerts on that (business rule 29, assetIsAnsweringProbes).
      // Filtered here rather than at the caller so the composite-trigger path
      // gets the same gate from the same place; evaluateThresholdRule
      // separately clears any live loss alert on the assets this drops.
      const answering = assets.filter(assetIsAnsweringProbes).map((a) => a.id);
      if (answering.length === 0) return [];
      // `windowSec` IS the measurement period here (the wizard calls it History),
      // so the 15-minute DEFAULT_LOOKBACK floor every other metric needs — to be
      // sure a `latest` reading finds a recent sample — must NOT apply: it would
      // silently measure a 5-minute History over 15. Use the configured window
      // exactly, floored only at PROBE_LOSS_MIN_WINDOW_SEC so a ratio always has
      // a few probes behind it, and defaulted when the trigger carries none
      // (pre-History rules, where the minutes went to forDurationSec instead,
      // and hand-written ones).
      const lossWindowSec = probeLossWindowSec(trigger.windowSec);
      const sinceMinutes = lossWindowSec / 60;
      const rows = await queryProbeLossRatios({ sinceMinutes, assetIds: answering });
      // Emit the true ratio for every asset the query returns a row for,
      // INCLUDING 0% (no failures) so an auto-clear/hysteresis rule recovers.
      // The ratio covers the WHOLE window with one exclusion: probes taken
      // while the device was already `down` are the outage rather than the
      // link, so they are stamped `assetDown` at write time and stepped over
      // (business rule 29h, and see probeLossQuery's header). That is what
      // stops a device reading the outage back as loss for a whole window's
      // worth of ticks AFTER it recovered — the case the answering gate above
      // cannot see, because by then the device is answering again.
      return rows.map((r): Reading | null => {
        const a = index.get(r.assetId);
        if (!a) return null;
        const total = Number(r.total); const failed = Number(r.failed);
        const value = total > 0 ? Math.round((failed / total) * 1000) / 10 : null;
        // A windowed RATIO is recomputed from scratch every tick — there is no
        // series of ratios to count, so a poll-counted hold on one counts
        // observations against the probe's own anchor instead.
        // SATURATION CEILING (business rule 29). At or above it the number has
        // stopped describing a lossy link and started describing an outage —
        // which the down automation already owns — so it is not a reading at
        // all. Recorded rather than silently dropped so the caller can clear.
        if (readingAtOrAboveCeiling(trigger, value)) {
          saturated?.add(a.id);
          return null;
        }
        return { assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey: "", dimLabel: "", value, readingAt: a.lastMonitorAt ?? null };
      }).filter((r): r is Reading => r !== null);
    }
    case "hwSensorValue": {
      const rows = await prisma.assetHardwareSensorSample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since }, ...(df.sensorClass ? { sensorClass: df.sensorClass } : {}) }, select: { assetId: true, timestamp: true, sensorName: true, sensorClass: true, value: true } });
      // sensorNamePattern narrows to ONE named sensor (or a family of them) —
      // ANDed with the class filter above (already applied in SQL), substring-
      // matched like the other *Pattern dimensions. Uses the shared predicate so
      // the asset chart's tier lookup can't drift from what actually fires.
      const filtered = df.sensorNamePattern ? rows.filter((r) => hwSensorFilterMatches(df, r)) : rows;
      return reduceReadings(filtered, index, (r) => r.sensorName, (r) => `${r.sensorName} (${r.sensorClass})`, (r) => r.value ?? null, agg, winPolls);
    }
    case "hwSensorAlarm": {
      // The device's OWN alarm bit, read off the column the hardware-sensor
      // collectors already populate — no extra walk, no operator configuration,
      // and it works on every transport that fills it (FortiOS REST sensor-info
      // and the SNMP fgHwSensorTable alike). Same per-sensor dimension and the
      // same dimensionFilter predicate as hwSensorValue, so a rule can target one
      // named sensor or a whole class.
      const rows = await prisma.assetHardwareSensorSample.findMany({
        where: {
          assetId: { in: ids },
          timestamp: { gte: since },
          ...(df.sensorClass ? { sensorClass: df.sensorClass } : {}),
          // Sources that publish no alarm bit (ENTITY-SENSOR-MIB, the FortiAP
          // controller path) leave this NULL. Excluded in SQL so those sensors
          // produce no readings at all rather than being mapped to a value —
          // see alarmStatusToFlag's contract.
          alarmStatus: { not: null },
        },
        select: { assetId: true, timestamp: true, sensorName: true, sensorClass: true, alarmStatus: true },
      });
      const filtered = df.sensorNamePattern ? rows.filter((r) => hwSensorFilterMatches(df, r)) : rows;
      return reduceReadings(
        filtered,
        index,
        (r) => r.sensorName,
        (r) => `${r.sensorName} (${r.sensorClass})`,
        (r) => alarmStatusToFlag(r.alarmStatus),
        agg,
        winPolls,
      );
    }
    case "storageUsedBytes": case "storageUsedPct": {
      const rows = await prisma.assetStorageSample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since } }, select: { assetId: true, timestamp: true, mountPath: true, usedBytes: true, totalBytes: true } });
      // Pinned mounts only (storageIsPinned) — the sample table carries every
      // mountpath the device reports (unpinned rows ride cadence="slow", 24h,
      // rewritten every scrape so they never age out of the lookback), so the
      // gate has to live here, same as the interface and tunnel resolvers.
      const filtered = rows.filter((r) => storageIsPinned(index.get(r.assetId), r.mountPath) && substringMatch(r.mountPath, df.mountPathPattern));
      const valueFn = (r: any) => {
        if (trigger.metric === "storageUsedBytes") return num(r.usedBytes);
        const used = num(r.usedBytes); const total = num(r.totalBytes);
        return used !== null && total ? (used / total) * 100 : null;
      };
      return reduceReadings(filtered, index, (r) => r.mountPath, (r) => r.mountPath, valueFn, agg, winPolls);
    }
    case "storageDaysUntilFull": {
      // Forecast metric: the shared 30-day trend (storageForecastService).
      // aggregation/windowSec don't apply — the trend already smooths; a mount
      // that isn't growing (or has <7 daily points) produces NO reading, so
      // "days <= N" rules stay silent for healthy filesystems. Pin-gated like
      // the other two storage metrics (storageIsPinned) — the forecast service
      // is shared with the NOC dashboard, which asks a different question, so
      // the gate is applied HERE rather than inside it.
      const fc = await computeStorageForecast(ids);
      return fc
        .filter((r) => storageIsPinned(index.get(r.assetId), r.mountPath) && substringMatch(r.mountPath, df.mountPathPattern))
        .map((r) => {
          const a = index.get(r.assetId)!;
          return { assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey: r.mountPath, dimLabel: r.mountPath, value: r.daysUntilFull };
        });
    }
    case "sdwanLatencyMs": case "sdwanJitterMs": case "sdwanPacketLoss": {
      const col = trigger.metric === "sdwanLatencyMs" ? "latencyMs" : trigger.metric === "sdwanJitterMs" ? "jitterMs" : "packetLoss";
      const rows = await prisma.assetPerfSlaSample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since } }, select: { assetId: true, timestamp: true, healthCheck: true, link: true, latencyMs: true, jitterMs: true, packetLoss: true } });
      // Any-of over "|"-joined terms (utils/sdwanDimensions) — a single
      // pattern is one term and reads exactly as it always did.
      const filtered = rows.filter((r) => sdwanDimensionMatch(r.healthCheck, df.healthCheck) && sdwanDimensionMatch(r.link, df.link));
      // Business rule 98: narrowed by the member's current address.
      const kept = await filterByMemberIp(
        df,
        reduceReadings(filtered, index, (r) => `${r.healthCheck}|${r.link}`, (r) => `${r.healthCheck} / ${r.link}`, (r) => r[col] ?? null, agg, winPolls),
      );
      return yieldToSdwanParents(trigger, trigger.metric, kept, sdwanYielded);
    }
    case "customWidgetValue": {
      const rows = await prisma.assetCustomWidgetSample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since }, kind: "scalar", ...(df.widgetId ? { widgetId: df.widgetId } : {}) }, select: { assetId: true, timestamp: true, widgetId: true, value: true } });
      // `|| null` here would map a legitimate reading of 0 to "no reading",
      // which silently breaks both directions of any rule about zero: a
      // "== 0" / "<= 0" condition could never fire, and an auto-reset rule
      // could never clear because the recovery value is the one being dropped.
      // Only genuinely non-numeric JSON becomes null.
      return reduceReadings(rows, index, (r) => r.widgetId, (r) => r.widgetId, (r) => {
        const n = typeof r.value === "number" ? r.value : Number(r.value);
        return Number.isFinite(n) ? n : null;
      }, agg, winPolls);
    }
    case "customStateValue": {
      // 0/1 state-probe readings (utils/stateProbes). One dimension per probe
      // ROW, so every sensor / PSU / fan tray carries its own firing state and
      // its own alert — keyed on rowKey (the stable OID index) while the LABEL
      // is what the operator filters and reads, so renaming a row keeps its
      // alert. probeId is an exact match (a registry key), the row pattern is
      // substring-matched like every other *Pattern dimension.
      const rows = await prisma.assetStateSample.findMany({
        where: {
          assetId: { in: ids },
          timestamp: { gte: since },
          ...(df.stateProbeId ? { probeId: df.stateProbeId } : {}),
        },
        select: { assetId: true, timestamp: true, probeId: true, rowKey: true, rowLabel: true, value: true },
      });
      const filtered = df.stateRowPattern ? rows.filter((r) => substringMatch(r.rowLabel, df.stateRowPattern)) : rows;
      return reduceReadings(
        filtered,
        index,
        (r) => `${r.probeId}|${r.rowKey}`,
        (r) => r.rowLabel,
        (r) => (r.value === 0 || r.value === 1 ? r.value : null),
        agg,
        winPolls,
      );
    }
    case "ifInBps": case "ifOutBps": case "ifInErrorRate": case "ifOutErrorRate": {
      const col = trigger.metric === "ifInBps" ? "inOctets" : trigger.metric === "ifOutBps" ? "outOctets" : trigger.metric === "ifInErrorRate" ? "inErrors" : "outErrors";
      const mult = trigger.metric === "ifInBps" || trigger.metric === "ifOutBps" ? 8 : 1; // octets→bits
      const rows = await prisma.assetInterfaceSample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since } }, orderBy: { timestamp: "desc" }, select: { assetId: true, timestamp: true, ifName: true, alias: true, inOctets: true, outOctets: true, inErrors: true, outErrors: true } });
      // Pinned interfaces only (interfaceIsPinned) — the same default the
      // ifOperStatus/ifAdminStatus/ifIpAddress/poeStatus resolvers apply. See its header for
      // why the pinned-only sample table isn't a gate by itself.
      const tagged = await loadInterfaceTagFilter(df, ids);
      const filtered = rows.filter((r) => interfaceIsPinned(index.get(r.assetId), r.ifName) && interfacePatternMatch(r.ifName, r.alias, df.ifNamePattern) && tagged(r.assetId, r.ifName));
      return rateReadings(filtered, index, (r) => r.ifName, (r) => interfaceDimLabel(r.ifName, r.alias), (r) => num((r as any)[col]), mult);
    }
    case "ipsecThroughputBps": {
      const rows = await prisma.assetIpsecTunnelSample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since } }, orderBy: { timestamp: "desc" }, select: { assetId: true, timestamp: true, tunnelName: true, incomingBytes: true, outgoingBytes: true } });
      // Pinned tunnels only (tunnelIsPinned) — the sample table carries every
      // tunnel the gate reports (unpinned rows ride cadence="slow"), so the
      // gate has to live here, same as the interface resolvers.
      const filtered = rows.filter((r) => tunnelIsPinned(index.get(r.assetId), r.tunnelName) && substringMatch(r.tunnelName, df.tunnelName));
      return rateReadings(filtered, index, (r) => r.tunnelName, (r) => r.tunnelName, (r) => { const i = num(r.incomingBytes); const o = num(r.outgoingBytes); return i === null && o === null ? null : (i ?? 0) + (o ?? 0); }, 8);
    }
    // ── Agent-run path checks ──────────────────────────────────────
    // The asset is the AGENT HOST; the dimension is the check (key = id, label
    // = the check's name). A reading here is about a path from that host — it
    // never moves the host's monitorStatus, and the SLA the operator writes is
    // this trigger's threshold, not anything stored on the check.
    case "pathLatencyMs": case "pathHttpStatus": case "pathOk": case "pathTlsDaysLeft": {
      const rows = await prisma.assetPathCheckSample.findMany({
        where: { assetId: { in: ids }, timestamp: { gte: since }, ...(await pathCheckIdWhere(df.checkId)) },
        select: { assetId: true, timestamp: true, checkId: true, ok: true, latencyMs: true, httpStatus: true, tlsNotAfter: true },
      });
      const names = await pathCheckNames(rows.map((r) => r.checkId));
      const now = Date.now();
      const valueFn = (r: typeof rows[number]): number | null => {
        switch (trigger.metric) {
          // A failed run carries no latency (nothing connected, or it timed
          // out): no reading, not a zero — the failure is pathOk's to report.
          case "pathLatencyMs": return r.latencyMs ?? null;
          case "pathHttpStatus": return r.httpStatus ?? null;
          case "pathOk": return r.ok ? 1 : 0;
          // tcp / icmp checks and plain-http runs have no certificate: no reading.
          default: return r.tlsNotAfter ? Math.floor((r.tlsNotAfter.getTime() - now) / 86_400_000) : null;
        }
      };
      return reduceReadings(rows, index, (r) => r.checkId, (r) => names.get(r.checkId) ?? r.checkId, valueFn, agg, winPolls);
    }
    case "pathHopCount": {
      // Read off the traceroutes (every Nth run + each pass→fail), not the
      // per-run samples, which carry no hop count.
      const rows = await prisma.assetPathCheckTraceroute.findMany({
        where: { assetId: { in: ids }, timestamp: { gte: since }, ...(await pathCheckIdWhere(df.checkId)) },
        select: { assetId: true, timestamp: true, checkId: true, hopCount: true },
      });
      const names = await pathCheckNames(rows.map((r) => r.checkId));
      return reduceReadings(rows, index, (r) => r.checkId, (r) => names.get(r.checkId) ?? r.checkId, (r) => r.hopCount, agg, winPolls);
    }
    case "pathFailurePct": {
      // A windowed RATIO (failed runs / runs) like probeLossPct: the window is
      // the measurement, floored at 5 min and defaulted to 15 by the same
      // probeLossWindowSec. ONE grouped aggregate over (host, check, ok) — never
      // a fetch-all at 2000 hosts on the 60 s tick. Emits 0 % rows too so a
      // hysteresis reset recovers. NOT gated on the host answering probes (the
      // probeLossPct gate): these results are the agent's own report, and a
      // host that cannot report pushes nothing, so it is naturally silent.
      const windowSec = probeLossWindowSec(trigger.windowSec);
      const grouped = await prisma.assetPathCheckSample.groupBy({
        by: ["assetId", "checkId", "ok"],
        where: {
          assetId: { in: ids },
          timestamp: { gte: new Date(Date.now() - windowSec * 1000) },
          ...(await pathCheckIdWhere(df.checkId)),
        },
        _count: { _all: true },
        _max: { timestamp: true },
      });
      const cells = new Map<string, { assetId: string; checkId: string; total: number; failed: number; last: Date | null }>();
      for (const g of grouped) {
        const key = `${g.assetId}|${g.checkId}`;
        const c = cells.get(key) ?? { assetId: g.assetId, checkId: g.checkId, total: 0, failed: 0, last: null };
        c.total += g._count._all;
        if (!g.ok) c.failed += g._count._all;
        const m = g._max.timestamp;
        if (m && (!c.last || m > c.last)) c.last = m;
        cells.set(key, c);
      }
      const names = await pathCheckNames([...cells.values()].map((c) => c.checkId));
      const out: Reading[] = [];
      for (const c of cells.values()) {
        const a = index.get(c.assetId);
        if (!a || c.total === 0) continue;
        const value = Math.round((c.failed / c.total) * 1000) / 10;
        // No saturation ceiling here (business rule 85): 100% is every run
        // failing while the host reports — the case an operator wrote this rule
        // for — not an outage some other automation owns, as it is for loss.
        out.push({
          assetId: a.id, hostname: a.hostname, tags: a.tags,
          dimKey: c.checkId, dimLabel: names.get(c.checkId) ?? c.checkId,
          value, readingAt: c.last,
        });
      }
      return out;
    }
    default:
      return [];
  }
}

/**
 * The `checkId` clause every path-sample read applies: the automation's own
 * check filter, and NEVER a check in maintenance (business rule 135). Applied
 * at the read rather than to the readings so every caller — the single-trigger
 * loop, a composite, the frozen re-read, a reset tree — is blind to a paused
 * check alike: samples from before the window included, which would otherwise
 * keep a windowed metric (pathFailurePct) reading the outage the window was
 * declared for.
 */
async function pathCheckIdWhere(dfCheckId: string | undefined): Promise<{ checkId?: string | { in: string[] } | { notIn: string[] } }> {
  const held = await pathCheckIdsInMaintenance();
  if (dfCheckId) return held.has(dfCheckId) ? { checkId: { in: [] } } : { checkId: dfCheckId };
  return held.size > 0 ? { checkId: { notIn: [...held] } } : {};
}

/** id → name for the path checks a resolver's rows mention. One small
 *  query per resolver call (the table is capped at a few dozen rows). */
async function pathCheckNames(ids: readonly string[]): Promise<Map<string, string>> {
  const distinct = [...new Set(ids)];
  if (distinct.length === 0) return new Map();
  const rows = await prisma.pathCheck.findMany({ where: { id: { in: distinct } }, select: { id: true, name: true } });
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Compute a per-dimension rate (delta / dt) from the two latest counter samples. */
function rateReadings(
  rowsDesc: Array<{ assetId: string; timestamp: Date }>,
  assetIndex: Map<string, ScopeAssetRow>,
  dimKeyFn: (r: any) => string,
  dimLabelFn: (r: any) => string,
  counterFn: (r: any) => number | null,
  mult: number,
): Reading[] {
  const groups = new Map<string, any[]>();
  for (const row of rowsDesc) {
    const dimKey = dimKeyFn(row);
    const key = `${row.assetId}|${dimKey}`;
    const arr = groups.get(key) ?? [];
    if (arr.length < 2) { arr.push(row); groups.set(key, arr); }
  }
  const out: Reading[] = [];
  for (const arr of groups.values()) {
    if (arr.length < 2) continue;
    const [newer, older] = arr; // desc order
    const asset = assetIndex.get(newer.assetId);
    if (!asset) continue;
    const cN = counterFn(newer); const cO = counterFn(older);
    const dt = (newer.timestamp.getTime() - older.timestamp.getTime()) / 1000;
    let value: number | null = null;
    if (cN !== null && cO !== null && dt > 0 && cN >= cO) value = ((cN - cO) * mult) / dt;
    out.push({ assetId: asset.id, hostname: asset.hostname, tags: asset.tags, dimKey: dimKeyFn(newer), dimLabel: dimLabelFn(newer), value });
  }
  return out;
}

/**
 * Group timestamp-ordered rows (newest first WITHIN the query's order) into one
 * array per key, preserving that order — the run of readings a poll-counted
 * hold counts. Replaces the `distinct` the state resolvers used when the newest
 * row was the only one they needed.
 */
function groupSeries<T>(rows: T[], keyOf: (r: T) => string): T[][] {
  const byKey = new Map<string, T[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const g = byKey.get(k);
    if (g) g.push(r);
    else byKey.set(k, [r]);
  }
  return [...byKey.values()];
}

/** The `AssetInterfaceSample` column each interface STATE field reads. */
const INTERFACE_STATE_COLUMN = {
  ifOperStatus:  "operStatus",
  ifAdminStatus: "adminStatus",
  ifIpAddress:   "ipAddress",
  poeStatus:     "poeStatus",
} as const;

export type InterfaceStateField = keyof typeof INTERFACE_STATE_COLUMN;

/** The columns of one interface sample row the state fields read. */
export interface InterfaceStateRow {
  operStatus:  string | null;
  adminStatus: string | null;
  poeStatus:   string | null;
  ipAddress:   string | null;
}

/**
 * Does this sample row actually CARRY the field, or was it merely written by a
 * tick that failed to collect it?
 *
 * One row is written per port per tick with every interface column on it, so a
 * column can be null because the device has nothing to report there OR because
 * that column's own collection failed while the rest of the row succeeded. PoE
 * is the one most able to fail alone: it is a separate pair of walks
 * (`collectPoePortsSnmp`) that can time out while the IF-MIB walk feeding the
 * same row answers fine, and its ifIndex correlation is inference that drops
 * any port it cannot resolve unambiguously (`utils/poePorts.ts`).
 *
 * Null therefore means "no reading", exactly as it does for `hwSensorAlarm`
 * (business rule 24) — it is never mapped to a value. What it must NOT do is
 * decide the question on the newest row alone; see `interfaceStateSeries`.
 */
export function interfaceSampleCarries(field: InterfaceStateField, r: InterfaceStateRow): boolean {
  if (field === "poeStatus") return r.poeStatus != null;
  // ifOperStatus is gated on adminStatus === "up" downstream, so a row missing
  // THAT is no more usable here than one missing operStatus itself.
  if (field === "ifOperStatus") return r.operStatus != null && r.adminStatus != null;
  // A null ipAddress is "this tick collected no address for the port", never
  // "the port is unaddressed" — the device says the latter with 0.0.0.0, and
  // most L2 ports simply have no L3 address to report, so mapping null to a
  // value would make every access port on a switch satisfy `!= 0.0.0.0`.
  if (field === "ifIpAddress") return r.ipAddress != null;
  return r.adminStatus != null;
}

/**
 * One port's rows (newest first) reduced to the reading the engine evaluates
 * plus the run a poll-counted hold counts — skipping rows that carry no
 * reading for this field.
 *
 * THE READING IS THE NEWEST ROW THAT CARRIES THE FIELD, NOT THE NEWEST ROW.
 * Taking `group[0]` blindly made a single failed collection indistinguishable
 * from a port that has no PSE at all: the dimension vanished, and because the
 * switch was still reporting its OTHER pinned ports, `clearVanishedStates` took
 * the "dimension is gone" branch and retired the live alert — which the next
 * readable tick then raised again as a NEW alert, with a new delivery and a new
 * email. A duplicate alert per collection gap, on a port whose state never
 * changed. That is what a 30-minute `poeAbsentCache` entry written by a timed-out
 * walk used to guarantee (see `collectPoePortsSnmp`, fixed alongside this).
 *
 * "Newest non-null wins" is also exactly what the hourly rollup already applies
 * to these same columns (`sampleRollupService`'s `ARRAY_AGG(...) FILTER (WHERE
 * ... IS NOT NULL)`), so this is the engine agreeing with the rollup rather
 * than a new rule of its own.
 *
 * Returns null when NO row in the whole lookback window carries the field —
 * the case the null gate was written for (a port with no PSE, or one that
 * genuinely stopped reporting). Those still produce no reading, and their
 * alerts still clear.
 */
export function interfaceStateSeries<T extends InterfaceStateRow>(
  field: InterfaceStateField,
  group: readonly T[],
  cap: number = SERIES_CAP,
): { row: T; series: (string | null)[] } | null {
  const row = group.find((r) => interfaceSampleCarries(field, r));
  if (!row) return null;
  const col = INTERFACE_STATE_COLUMN[field];
  return {
    row,
    // Readable rows only, for the same reason: an unreadable tick is a GAP in
    // the series, not a reading — counting it would break a poll-counted hold
    // (business rule 19) on exactly the ticks that measured nothing.
    series: group.filter((r) => interfaceSampleCarries(field, r)).slice(0, cap).map((r) => r[col]),
  };
}

/**
 * Backstop age for a current-state interface row. `asset_interfaces` is
 * delete-replaced per scrape, so a port that goes away is REMOVED rather than
 * left stale — the row can only go stale when the whole device stops being
 * scraped, and then its `lastSeen` freezes at whatever the last pass saw.
 * Freezing is mostly right (a switch we cannot reach has not told us the fault
 * cleared, and the no-readings freeze is what the engine does with every other
 * collection gap), but it must not be forever, or a device left monitored and
 * permanently unreachable holds a PoE alert for good.
 *
 * 48h because `systemInfoIntervalSec` is validated at most 86400 (24h): the
 * slowest cadence an operator can legally configure still lands two refreshes
 * inside the window, so this can only ever catch a device that genuinely
 * stopped being scraped.
 */
const POE_INVENTORY_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/**
 * PoE readings for the ports the pin gate leaves out, for a fault trigger only
 * (business rule 57's carve-out — see poeFaultCoversUnpinned).
 *
 * Source is `asset_interfaces`, the current-state table, because
 * `asset_interface_samples` HAS no unpinned rows: the 2026-06 cutover stopped
 * writing them (they were never compressed, never rolled up, and their
 * row-level DELETE was behind two compressed-chunk bloat incidents). So this is
 * not a gate that could be lifted by deleting a line — the data for these ports
 * lives in exactly one place, and this is it.
 *
 * UNIONED with the pinned sample readings rather than replacing them. A pinned
 * port keeps its sample-backed reading, which carries a real series and a
 * fast-cadence timestamp; switching it to current-state would silently coarsen
 * every `poeStatus == fault` rule that works today. So a pinned port is read
 * exactly as before and an unpinned one is new, which is what makes this change
 * additive.
 *
 * What an unpinned reading gives up, and why it is still enough: no series
 * (this table keeps one row per port, not a history), so a `forPolls` hold
 * counts observations through the firing row's own counter, anchored on
 * `lastSeen` — the same shape `fortilinkStatus` uses, and the reason `readingAt`
 * exists. The hold therefore counts FULL SCRAPES (default 600s), not the 60s
 * fast pass: "sustained for 3 polls" on an unpinned port is half an hour, not
 * three minutes. A fault does not flicker, so this costs latency rather than
 * correctness — but it is why the builder says so on the field.
 *
 * Scale (100 vs 2000 assets): one indexed `findMany` per tick over
 * `(assetId IN …)`, narrowed in SQL by `poeStatus IS NOT NULL`, which is the
 * filter that matters — it drops every routed interface, VLAN, aggregate and
 * tunnel, and every port on every device with no PSE at all, so a fleet of
 * firewalls and servers reads back nothing. What remains is roughly the switch
 * ports, one small row each, with no series to carry.
 */
async function unpinnedPoeFaultReadings(
  index: Map<string, ScopeAssetRow>,
  ids: string[],
  df: { ifNamePattern?: string; ifTag?: string },
  mk: (a: ScopeAssetRow, dimKey: string, dimLabel: string, value: any) => Reading,
): Promise<Reading[]> {
  if (ids.length === 0) return [];
  const freshSince = new Date(Date.now() - POE_INVENTORY_MAX_AGE_MS);
  const [rows, tagged] = await Promise.all([
    prisma.assetInterface.findMany({
      where: { assetId: { in: ids }, poeStatus: { not: null }, lastSeen: { gte: freshSince } },
      select: { assetId: true, ifName: true, alias: true, poeStatus: true, lastSeen: true },
    }),
    loadInterfaceTagFilter(df, ids),
  ]);
  const out: Reading[] = [];
  for (const r of rows) {
    const a = index.get(r.assetId);
    if (!a) continue;
    // The pinned ports came from the sample table above — taking them again
    // here would hand the state machine two readings for one dimension key.
    if (interfaceIsPinned(a, r.ifName)) continue;
    // Same operator-choice gate the pinned path applies. Inert for a fault
    // trigger (a disabled port reports "disabled", never "fault"), kept so the
    // two paths can't drift into disagreeing about what a port reports.
    if (r.poeStatus === "disabled") continue;
    if (!interfacePatternMatch(r.ifName, r.alias, df.ifNamePattern)) continue;
    if (!tagged(r.assetId, r.ifName)) continue;
    out.push({
      ...mk(a, r.ifName, interfaceDimLabel(r.ifName, r.alias), r.poeStatus),
      readingAt: r.lastSeen,
    });
  }
  return out;
}

/**
 * Business rule 118 — the reading of a stream-failing field: whole minutes from
 * the first failed attempt of the open run to the LATEST attempt. Measured to
 * the attempt, not to now, so a stream that stops being attempted (the device
 * went down and the heavy cadences paused, the method was switched off) freezes
 * where it was instead of climbing into an alert about polls nobody sent.
 * 0 when the stream is healthy; null — no reading — when it was never attempted.
 */
export function streamFailingMinutes(lastAttemptAt: Date | null, failingSince: Date | null): number | null {
  if (!lastAttemptAt) return null;
  if (!failingSince) return 0;
  return Math.max(0, Math.floor((lastAttemptAt.getTime() - failingSince.getTime()) / 60_000));
}

async function resolveAssetStateReadings(
  trigger: Extract<Trigger, { type: "asset_state" }>,
  assets: ScopeAssetRow[],
  /** Read unpinned PoE ports even though THIS trigger doesn't qualify for rule
   *  57's carve-out on its own — set only for the reset leaves of an automation
   *  whose trigger does. The inverted leaf (`!= fault`) can never qualify by
   *  itself, and without this the tree is silent about the very port the alert
   *  is about. See resolveResetTruths. */
  opts?: {
    coverUnpinnedPoe?: boolean;
    /** Business rule 78: a dependency-suppressed asset reads `down` on the
     *  monitorStatus field, flagged as a dependency reading, instead of its own
     *  probe's verdict. Set only by a down automation that opted in — the gate
     *  loop keeps every other automation's suppressed assets out of `assets`. */
    dependencyDownReadsDown?: boolean;
    /** Business rule 90 out-param — see yieldToSdwanParents. */
    sdwanYielded?: Map<string, string>;
  },
): Promise<Reading[]> {
  const df = trigger.dimensionFilter ?? {};
  assets = applyDeviceFilters(assets, df); // same asset-set narrowing as the metric resolver
  const index = new Map(assets.map((a) => [a.id, a]));
  const ids = assets.map((a) => a.id);
  const mk = (a: ScopeAssetRow, dimKey: string, dimLabel: string, value: any): Reading => ({ assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey, dimLabel, value });

  // These five are Asset COLUMNS: current state, no series to count, so a
  // poll-counted hold counts observations gated on the probe's own anchor.
  const probeAt = (a: ScopeAssetRow): Date | null => a.lastMonitorAt ?? null;
  switch (trigger.field) {
    case "monitorStatus": return assets.map((a) =>
      opts?.dependencyDownReadsDown && a.dependencySuppressed
        // The upstream's confirmed verdict IS the evidence (rule 78): the
        // device turned Dep. Down, and that is the edge the operator asked to
        // hear about — not its own probe reaching the count some polls later.
        ? { ...mk(a, "", "", "down"), readingAt: probeAt(a), dependencyDown: true, ownMonitorStatus: a.monitorStatus }
        : { ...mk(a, "", "", a.monitorStatus), readingAt: probeAt(a) });
    case "status": return assets.map((a) => ({ ...mk(a, "", "", a.status), readingAt: probeAt(a) }));
    case "consecutiveFailures": return assets.map((a) => ({ ...mk(a, "", "", a.consecutiveFailures), readingAt: probeAt(a) }));
    case "dependencySuppressed": return assets.map((a) => ({ ...mk(a, "", "", a.dependencySuppressed), readingAt: probeAt(a) }));
    case "quarantined": return assets.map((a) => ({ ...mk(a, "", "", a.quarantinedAt !== null || a.status === "quarantined"), readingAt: probeAt(a) }));
    case "fortilinkStatus": {
      // Business rule 59. Two departures from the four columns above, both
      // because this field has a writer of its own on a cadence of its own.
      //
      // (1) An asset with no value produces NO READING, rather than a reading
      //     of null. null means "the sweep has never spoken about this device"
      //     — it isn't FortiGate-managed, or it is a pre-feature row awaiting
      //     its first tick. A null reading would make `!= up` true for every
      //     workstation, VM and printer in a fleet-wide scope, which is the
      //     inverse of what an operator writing that rule means. No reading
      //     also lets the vanished-state sweep clear a live alert on a device
      //     that stops being managed, the same way an unpinned interface
      //     clears.
      //
      // (2) The anchor is `fortilinkCheckedAt`, not `lastMonitorAt`. A
      //     `forPolls` hold has to count times the CONTROLLER answered; the
      //     monitor loop's clock says nothing about that, and on an
      //     ICMP-polled switch — the case this field exists for — it would
      //     advance every 60s while the controller had not been read since the
      //     token expired, satisfying a 3-poll hold on one real observation.
      return assets
        .filter((a) => a.fortilinkStatus != null)
        .map((a) => ({ ...mk(a, "", "", a.fortilinkStatus), readingAt: a.fortilinkCheckedAt ?? null }));
    }
    case "tag": {
      // The reading is the NAMED tag when the asset carries it and "" when it
      // does not, so the ordinary comparator answers both forms: `== prod` is
      // true only of a tagged device, `!= prod` only of an untagged one. Every
      // asset in scope gets a reading — an untagged device is a real answer
      // here, not an unknown one. Tags live on the scope row already, so there
      // is no query at any fleet size. Matched whole and case-insensitively,
      // the way the scope condition's `tag` field is.
      const want = String(trigger.value ?? "").trim().toLowerCase();
      if (!want) return [];
      return assets.map((a) => {
        const has = (a.tags ?? []).some((t) => t.toLowerCase() === want);
        return { ...mk(a, "", "", has ? String(trigger.value).trim() : ""), readingAt: probeAt(a) };
      });
    }
    case "firmwareVsPrimary": {
      // Business rule 87. Same posture as fortilinkStatus: a device the
      // Repository cannot place — not a switch / AP, no usable serial, no
      // readable version, no primary image for its platform — produces NO
      // READING, so `!= current` is true only of devices that really differ.
      //
      // Scale: ONE findMany over the image table (≤ 2 rows per platform under a model node)
      // per evaluation, then an in-memory comparison per asset — never a
      // query per asset. The anchor is the system-info pass, which is what
      // refreshes osVersion; the probe tick says nothing about firmware.
      const primaries = await loadPrimaryFirmwareImages();
      const out: Reading[] = [];
      for (const a of assets) {
        const v = firmwareVsPrimary(
          { assetType: a.assetType, manufacturer: a.manufacturer ?? null, model: a.model ?? null, serialNumber: a.serialNumber ?? null, osVersion: a.osVersion ?? null },
          primaries,
        );
        if (v) out.push({ ...mk(a, "", "", v), readingAt: a.lastSystemInfoAt ?? probeAt(a) });
      }
      return out;
    }
    case "telemetryFailingMinutes":
      return assets.flatMap((a) => {
        const v = streamFailingMinutes(a.lastTelemetryAttemptAt ?? null, a.telemetryFailingSince ?? null);
        return v === null ? [] : [{ ...mk(a, "", "", v), readingAt: a.lastTelemetryAttemptAt ?? null }];
      });
    case "systemInfoFailingMinutes":
      return assets.flatMap((a) => {
        const v = streamFailingMinutes(a.lastSystemInfoAttemptAt ?? null, a.systemInfoFailingSince ?? null);
        return v === null ? [] : [{ ...mk(a, "", "", v), readingAt: a.lastSystemInfoAttemptAt ?? null }];
      });
    case "ifOperStatus": case "ifAdminStatus": case "ifIpAddress": case "poeStatus": {
      const col = INTERFACE_STATE_COLUMN[trigger.field];
      const since = new Date(Date.now() - lookbackMsFor(trigger));
      // No `distinct` any more: a poll-counted hold needs the RUN of readings
      // per port, so the rows are grouped here (newest first).
      const rows = await prisma.assetInterfaceSample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since } }, orderBy: [{ assetId: "asc" }, { ifName: "asc" }, { timestamp: "desc" }], select: { assetId: true, ifName: true, alias: true, timestamp: true, operStatus: true, adminStatus: true, poeStatus: true, ipAddress: true } });
      // Only PINNED interfaces produce readings (Asset.monitoredInterfaces —
      // the same join the Down Interfaces widget uses): the interfaces stream
      // samples every port a device reports, and an unpinned port is usually
      // just unplugged — a 8-port switch must not raise 8 "interface down"
      // alerts. ifOperStatus additionally requires admin-up (an admin-downed
      // port is deliberately down, not an outage — the widget's adminStatus
      // gate). An interface that leaves the pin set (or gets admin-downed)
      // stops producing readings; the vanished-state sweep clears its alert.
      // The reading is the newest row that CARRIES the field, not the newest
      // row — see interfaceStateSeries for why, and for what a duplicate alert
      // email per collection gap used to look like.
      const byPort = groupSeries(rows, (r) => `${r.assetId}|${r.ifName}`);
      const tagged = await loadInterfaceTagFilter(df, ids);
      const out: Reading[] = [];
      for (const g of byPort) {
        const picked = interfaceStateSeries(trigger.field, g);
        if (!picked) continue;
        const { row: r, series } = picked;
        const a = index.get(r.assetId);
        if (!interfaceIsPinned(a, r.ifName)) continue;
        if (trigger.field === "ifOperStatus" && r.adminStatus !== "up") continue;
        // "disabled" is an operator's choice, the PoE analogue of the
        // admin-up gate above. Excluding it keeps a not-delivering rule from
        // alerting on ports PoE was deliberately turned off for. A fault rule
        // is unaffected: a disabled port reports "disabled", never "fault".
        if (trigger.field === "poeStatus" && r.poeStatus === "disabled") continue;
        if (!interfacePatternMatch(r.ifName, r.alias, df.ifNamePattern)) continue;
        if (!tagged(r.assetId, r.ifName)) continue;
        // An address is compared as its BARE form on both the reading and the
        // series, so the shape a transport happened to report it in ("0.0.0.0"
        // vs the CMDB pair "0.0.0.0 0.0.0.0") can't decide whether an operator's
        // `== 0.0.0.0` matches. Every other state column is passed through.
        const norm = trigger.field === "ifIpAddress"
          ? (v: string | null) => (v == null ? null : bareInterfaceIp(v))
          : (v: string | null) => v;
        out.push({ ...mk(a!, r.ifName, interfaceDimLabel(r.ifName, r.alias), norm(r[col])), series: series.map(norm), readingAt: r.timestamp });
      }
      // The pinned ports are done. A FAULT rule adds the rest of the PoE ports
      // from the current-state table — see unpinnedPoeFaultReadings for why the
      // two sources are unioned rather than one replacing the other. A reset
      // leaf of such a rule reads them too (`coverUnpinnedPoe`): it has to be
      // able to say the faulted port recovered, and `!= fault` never qualifies
      // for the carve-out on its own terms.
      if (trigger.field === "poeStatus" && (poeFaultCoversUnpinned(trigger) || opts?.coverUnpinnedPoe)) {
        out.push(...await unpinnedPoeFaultReadings(index, ids, df, mk));
      }
      return out;
    }
    case "ipsecStatus": {
      const since = new Date(Date.now() - lookbackMsFor(trigger));
      const rows = await prisma.assetIpsecTunnelSample.findMany({ where: { assetId: { in: ids }, timestamp: { gte: since } }, orderBy: [{ assetId: "asc" }, { tunnelName: "asc" }, { timestamp: "desc" }], select: { assetId: true, tunnelName: true, timestamp: true, status: true } });
      const byTunnel = groupSeries(rows, (r) => `${r.assetId}|${r.tunnelName}`);
      // Only PINNED tunnels produce readings (Asset.monitoredIpsecTunnels) —
      // the full system-info scrape samples every tunnel the gate reports, and
      // an unpinned tunnel is one nobody selected for monitoring, so a "tunnel
      // down" rule must not alert on it. See tunnelIsPinned.
      return byTunnel.filter((g) => tunnelIsPinned(index.get(g[0]!.assetId), g[0]!.tunnelName) && substringMatch(g[0]!.tunnelName, df.tunnelName)).map((g) => {
        const r = g[0]!;
        const a = index.get(r.assetId)!;
        return { ...mk(a, r.tunnelName, r.tunnelName, r.status), series: g.slice(0, SERIES_CAP).map((x) => x.status ?? null), readingAt: r.timestamp };
      });
    }
    case "sdwanMemberState": {
      // One reading per (health check, WAN member) off the SAME rows the SD-WAN
      // metrics read — `state` is the FortiGate's own verdict on whether the
      // member is alive, normalized to "up" | "down" at collection time
      // (monitoringService.normalizeSdwanState), so it is never null and every
      // sample carries it. That is the point of the field: a WAN port on a
      // cable modem stays oper-up through an ISP outage, and only the health
      // check knows the member is dead — whether it died on loss, latency or
      // jitter, which a threshold on any one of those three can't tell you.
      //
      // NO PIN GATE, unlike the interface and tunnel resolvers. Those exist
      // because a device reports every port it has and an 8-port switch must
      // not raise 8 alerts; a health-check member is an SLA object someone
      // configured, there are a handful per gate, and the collector already
      // samples only what `config system sdwan` declares. There is no pin set
      // to gate on either — AssetPerfSlaSample carries no pinned-subset
      // concept (its `cadence` is always "fast" for exactly that reason).
      //
      // A member that stops being reported (removed from the health check, or
      // the gate stopped answering) produces no reading rather than a stale
      // one, so clearVanishedStates retires its alert — the same contract as
      // an unpinned interface.
      const since = new Date(Date.now() - lookbackMsFor(trigger));
      const rows = await prisma.assetPerfSlaSample.findMany({
        where: { assetId: { in: ids }, timestamp: { gte: since } },
        orderBy: [{ assetId: "asc" }, { healthCheck: "asc" }, { link: "asc" }, { timestamp: "desc" }],
        select: { assetId: true, healthCheck: true, link: true, timestamp: true, state: true },
      });
      // Substring-matched on both dimensions, exactly as the sdwan* METRICS
      // filter them — an operator who narrowed a packet-loss rule to "Primary
      // WAN" must get the same set here or the two rules disagree about which
      // members they are about.
      const filtered = rows.filter((r) => sdwanDimensionMatch(r.healthCheck, df.healthCheck) && sdwanDimensionMatch(r.link, df.link));
      // dimKey matches the metrics' `healthCheck|link` so a member's state
      // alert and its loss alert name the same dimension.
      const memberReadings: Reading[] = groupSeries(filtered, (r) => `${r.assetId}|${r.healthCheck}|${r.link}`).map((g) => {
        const r = g[0]!;
        const a = index.get(r.assetId)!;
        return {
          ...mk(a, `${r.healthCheck}|${r.link}`, `${r.healthCheck} / ${r.link}`, r.state),
          series: g.slice(0, SERIES_CAP).map((x) => x.state),
          // The SD-WAN collector runs on its own cadence (the integration's
          // sdwanIntervalSeconds), not the monitor loop, so a forPolls hold
          // counts health-check reads — anchoring on lastMonitorAt would count
          // ICMP ticks during which nothing asked the gate about its SLA.
          readingAt: r.timestamp,
        };
      });
      // Business rule 98: a member with no address (a template's unplugged
      // wan2, down on every health check forever) is left out by "!= 0.0.0.0".
      const kept = await filterByMemberIp(df, memberReadings);
      // Business rule 90: a dead wan2 explains its dead overlays.
      return yieldToSdwanParents(trigger, trigger.field, kept, opts?.sdwanYielded);
    }
    case "sdwanRuleStatus": case "sdwanSelectedMember": {
      const rows = await prisma.assetSdwanRule.findMany({ where: { assetId: { in: ids } }, select: { assetId: true, ruleName: true, status: true, selectedMember: true, updatedAt: true } });
      const col = trigger.field === "sdwanRuleStatus" ? "status" : "selectedMember";
      // sdwanRulePattern narrows to the named rule(s) — without it every rule
      // on the gate is its own alerting dimension, which is the default.
      return rows.filter((r) => substringMatch(r.ruleName, df.sdwanRulePattern)).map((r) => {
        const a = index.get(r.assetId);
        if (!a) return null;
        // Delete-replaced per SUCCESSFUL SD-WAN read (runSdwanFor), so there is
        // no history to count: the row's own updatedAt is what says a NEW
        // reading happened. Not Asset.lastSdwanAt — that is stamped on failed
        // reads too, and a failed read re-observes nothing. (Until 2026-09 this
        // was lastSystemInfoAt, when the rules rode the system-info pass.)
        return { ...mk(a, r.ruleName, r.ruleName, (r as any)[col]), readingAt: r.updatedAt ?? null };
      }).filter(Boolean) as Reading[];
    }
    default: return [];
  }
}

async function resolveHostMetricReading(trigger: Extract<Trigger, { type: "host_metric" }>): Promise<Reading | null> {
  const nowMs = Date.now();
  const since = new Date(nowMs - lookbackMsFor(trigger));
  // The time-windowed aggregate's own window — narrower than the fetch when a
  // poll-counted clear widened it (withRecoveryLookback).
  const aggSinceMs = aggregateSinceMs(trigger, nowMs);
  // Only one of the sample's columns is ever read per rule (valueOf below), so
  // select just that pair rather than 2000 whole rows. An unrecognized metric
  // still fetches timestamps and reads NaN, exactly as valueOf's default did.
  const select: Record<string, true> = { timestamp: true };
  if (["cpuPct", "memUsedPct", "memUsedBytes", "loadAvg1", "loadAvg5", "loadAvg15", "procRssBytes"].includes(trigger.metric)) {
    select[trigger.metric] = true;
  }
  const rows = await prisma.hostMetricsSample.findMany({ where: { timestamp: { gte: since } }, orderBy: { timestamp: "desc" }, take: 2000, select: select as any });
  if (rows.length === 0) return null;
  const num = (b: bigint) => Number(b);
  const valueOf = (r: any): number => {
    switch (trigger.metric) {
      case "cpuPct": return r.cpuPct;
      case "memUsedPct": return r.memUsedPct;
      case "memUsedBytes": return num(r.memUsedBytes);
      case "loadAvg1": return r.loadAvg1;
      case "loadAvg5": return r.loadAvg5;
      case "loadAvg15": return r.loadAvg15;
      case "procRssBytes": return num(r.procRssBytes);
      default: return NaN;
    }
  };
  // A COUNT window (business rule 66) makes the reading — and the series a hold
  // is counted off — the ROLLING aggregate, exactly as it does for a device
  // metric. The host is the one source that never misses a poll, so here the
  // window is a plain last-N: it is offered for the smoothing, not for holes.
  const winPolls = triggerWindowPolls(trigger);
  if (winPolls > 0) {
    const rolled = rollingAggregate(rows.map(valueOf), winPolls, trigger.aggregation);
    if (!rolled.length) return null;
    return {
      assetId: "", hostname: "Polaris host", tags: [], dimKey: "", dimLabel: "", value: rolled[0]!,
      series: rolled.slice(0, SERIES_CAP),
      readingAt: rows[0]?.timestamp ?? null,
    };
  }
  // Nothing inside the window is no reading, exactly as an empty fetch was
  // before the fetch could reach past it.
  const inWindow = aggSinceMs === -Infinity ? rows : rows.filter((r: any) => r.timestamp.getTime() >= aggSinceMs);
  if (inWindow.length === 0) return null;
  let value: number;
  if (trigger.aggregation === "avg") value = inWindow.reduce((a, r) => a + valueOf(r), 0) / inWindow.length;
  else if (trigger.aggregation === "median") value = median(inWindow.map(valueOf)) ?? NaN;
  else if (trigger.aggregation === "min") value = Math.min(...inWindow.map(valueOf));
  else if (trigger.aggregation === "max") value = Math.max(...inWindow.map(valueOf));
  else value = valueOf(rows[0]); // latest
  // The host samples itself every 30s, so its readings ARE a series and a
  // poll-counted hold counts them the same way a device metric's is counted.
  return {
    assetId: "", hostname: "Polaris host", tags: [], dimKey: "", dimLabel: "", value,
    series: rows.slice(0, SERIES_CAP).map(valueOf),
    readingAt: rows[0]?.timestamp ?? null,
  };
}

export function readingMeets(trigger: Trigger, value: number | string | boolean | null): boolean {
  if (value === null || value === undefined) return false;
  if (trigger.type === "asset_metric" || trigger.type === "host_metric") {
    return typeof value === "number" && compareNum(value, trigger.operator, trigger.threshold);
  }
  if (trigger.type === "asset_state") {
    return compareValue(value, trigger.operator, trigger.value);
  }
  return false;
}

/**
 * The clear-sustain the ENGINE still owes, in seconds.
 *
 * Zero on a down automation whose sustain the monitor state machine already
 * served by holding the asset in `recovering` (business rule 36) — charging it
 * again would make "reset after 5 received polls" mean five polls of recovering
 * followed by five more minutes of a firing alert about a device that has been
 * green the whole time.
 */
function engineSustainSec(rule: { trigger: Trigger; reset: ResetConfig }): number {
  if (downRecoveryConsumesSustain(rule.trigger, rule.reset)) return 0;
  return rule.reset.sustainSec ?? 0;
}

/**
 * Has a FIRING condition recovered, honoring hysteresis? Without a
 * clearThreshold (or for non-numeric readings) recovery is simply !meets —
 * the legacy behavior. With one, recovery requires the value to cross the
 * CLEAR threshold: fire at `cpu >= 90` with clearThreshold 80 recovers only
 * below 80; between 80 and 90 is the dead band (neither meets nor recovered —
 * the alert stays firing so a value hovering at the line can't flap).
 * A null/absent reading counts as recovered (matches legacy: !meets).
 */
export function recoveredMeets(trigger: Trigger, reset: ResetConfig, value: number | string | boolean | null): boolean {
  const meets = readingMeets(trigger, value);
  // A down automation whose reset sustain was consumed by the monitor state
  // machine (business rule 36) recovers when the asset actually reads `up`, not
  // the instant it stops reading `down`. Without this the alert would clear on
  // the FIRST answered packet — `recovering` is not `down`, so plain `!meets`
  // is true there — which is sooner than it cleared before the count existed,
  // the exact opposite of what asking for a longer confirmation run means.
  if (downRecoveryConsumesSustain(trigger, reset)) {
    // An absent reading still counts as recovered, matching every other branch:
    // the asset stopped reporting a status at all, and the vanished-state sweep
    // owns that case.
    if (value === null || value === undefined) return true;
    return !DOWN_ALERT_HOLDING_STATES.includes(String(value).toLowerCase());
  }
  if (reset.mode !== "auto" || reset.clearThreshold == null) return !meets;
  if ((trigger.type !== "asset_metric" && trigger.type !== "host_metric") || typeof value !== "number") return !meets;
  return !compareNum(value, trigger.operator, reset.clearThreshold);
}

// ─── Message + email templating ─────────────────────────────────────────────
// All interpolation goes through renderNotificationTemplate (single-brace
// {token} vocabulary from src/utils/notificationTemplate.ts) so the in-app
// messageTemplate, the email composition, and escalation overrides share one
// vocabulary. The built context is snapshotted onto Notification.templateCtx
// (when the rule has emailComposition/escalation) so escalation emails render
// later with fire-time values.

/** Fire-time detail for a composite trigger: what the message/tokens render. */
interface CompositeFireInfo {
  /** Met-conditions summary with witness dims, e.g. "CPU utilization ≥ 90 (95) and Storage used ≥ 80 (/var = 94)". */
  summary: string;
  /** "k of n conditions met". */
  conditions: string;
}

/** The reading-derived template parts (sans assetDetail/message, added by callers). */
function readingContextParts(
  rule: DbRule,
  reading: Reading,
  now: Date,
  composite?: CompositeFireInfo,
  /** The contributions on a GROUPED alert (business rule 75). When present,
   *  {dimension} names the whole set rather than this one reading's component
   *  — the alert IS about all of them, and a sentence naming one of eight
   *  faulted ports would be the storm's problem in a single message. */
  members?: AlertMember[] | null,
  /** The alert's true size on a multi-device alert (spanCounts) — the members
   *  stop at MAX_GROUP_MEMBERS, so a count taken from them stops at 64. */
  counts?: SpanCounts | null,
): TemplateContextParts {
  const trigger = rule.trigger;
  // A subnet-folded alert is about the SUBNET; its members are the devices. An
  // automation-folded one spans devices with nothing else to name them by, so
  // {asset} counts them — "Monitor down on {asset}" reads "… on 5 devices".
  // One split per path check is about that CHECK, the way a subnet fold is
  // about its subnet, and its subject tag is the count rather than the hosts:
  // "[CRITICAL] Salesforce HTTPS · 3 devices — Path check down". A whole-group
  // alert counts both: "[CRITICAL] 3 path checks · 80 devices — <name>".
  const subnetLabel = members?.find((m) => m.subnet)?.subnet;
  const pathCheck = members?.find((m) => m.component)?.component;
  const group = members?.find((m) => m.group)?.group;
  const spansDevices = !!members?.some((m) => m.assetId);
  const deviceCount = counts?.devices ?? (spansDevices ? new Set(activeMembers(members!).map((m) => m.assetId)).size : 0);
  const devices = countNoun(deviceCount, "device");
  const whole = group && counts ? wholeGroupSubject(counts) : "";
  // What is wrong, said where {asset} names the check(s): "Truck Scale Central
  // is down · 1 device", "3 path checks are down · 80 devices". Only there —
  // after a host name ("BCHCRT-S2212 is down") it would claim the device is.
  const condition = pathCheck && spansDevices
    ? pathConditionPhrase(trigger as never)
    : whole && counts?.pathOnly && counts.condition
      ? (counts.checks === 1 ? counts.condition.one : counts.condition.many)
      : null;
  const base = {
    asset: subnetLabel || pathCheck || whole
      || (spansDevices ? devices : "")
      || reading.hostname || reading.assetId || "host",
    ...(pathCheck || whole ? { dimensionSuffix: ` · ${devices}` } : {}),
    ...(condition ? { conditionSuffix: ` ${condition}` } : {}),
    dimension: members?.length ? renderMemberList(members) : (reading.dimLabel || ""),
    // What that component IS, so the email can label it rather than leaving the
    // port name buried mid-sentence: "Interface — port12 (Indoor AP)". Blank on
    // a whole-device alert, where the row prunes itself away.
    //
    // A GROUPED alert names several components of the same KIND (they all came
    // from the same per-dimension trigger), so the noun still applies — and it
    // reads correctly in the plural position the list puts it in.
    dimensionNoun: spansDevices ? "Devices" : (members?.length || reading.dimLabel) ? dimensionNounOf(trigger) : "",
    severity: rule.severity,
    time: now,
    link: notificationsPageUrl(),
    // A whole-group alert spanning several automations is the GROUP's, so it
    // is named for the group; with one automation in it, for that automation.
    ruleName: group && counts && counts.automations > 1 ? group : rule.name,
    ruleDescription: rule.description,
    // "Response time (median over 5 minutes) is 760 ms" — the wizard's own
    // "When should it fire?" wording with the observed value in it, so the
    // alert email says what the number means instead of "responseTimeMs = 760".
    // A path alert about the CHECK leads with the check and says where it is
    // failing from — "Truck Scale Central is down from BCHCRT-S2212", "3 path
    // checks are down from 80 devices" — where the generic sentence put the
    // hosts in the component's place ("Path check result on BCHCRT-S2212 is
    // 0"). refreshMemberContext keeps both current as the alert changes.
    triggerSummary: condition && pathCheck
      ? `${pathCheck} ${condition} from ${renderMemberList(members)}`
      : condition && whole
        ? `${whole} ${condition} from ${devices}`
        : triggerSummary({
          trigger: trigger as never,
          value: reading.value,
          // On a grouped alert the sentence names every affected component, for
          // the same reason {dimension} does.
          dimensionLabel: members?.length ? renderMemberList(members) : (reading.dimLabel || null),
        }),
    // Grouped-alert tokens. Present on every alert so a template is never
    // broken by them, and "1" / the single component's own label on an
    // ungrouped one — which is exactly what they mean there.
    dimensionCount: String(members?.length ? activeMembers(members).length : (reading.dimLabel ? 1 : 0)),
    dimensionFirst: members?.length
      ? (primaryMember(members)?.label ?? "")
      : (reading.dimLabel || ""),
    dimensionList: members?.length ? renderMemberList(members, Number.MAX_SAFE_INTEGER) : (reading.dimLabel || ""),
  };
  if (trigger.type === "composite") {
    // No single metric/value/threshold exists — {metric} carries the
    // met-conditions summary, {conditions} the "k of n" count.
    return { ...base, metric: composite?.summary ?? "conditions met", value: "", threshold: "", conditions: composite?.conditions ?? "" };
  }
  const metric = trigger.type === "asset_metric" || trigger.type === "host_metric" ? trigger.metric
    : trigger.type === "asset_state" ? trigger.field : trigger.type;
  const threshold = trigger.type === "asset_metric" || trigger.type === "host_metric" ? String(trigger.threshold)
    : trigger.type === "asset_state" ? String(trigger.value) : "";
  const valueStr = reading.value === null ? "n/a" : typeof reading.value === "number" ? round2(reading.value) : String(reading.value);
  const readable = triggerTokenParts(trigger as never, reading.value);
  return {
    ...base, metric: String(metric), value: valueStr, threshold,
    metricLabel: readable.metricLabel, valueDisplay: readable.valueDisplay, thresholdDisplay: readable.thresholdDisplay,
    // A memory forecast counts down to a LEVEL; which one depends on the
    // severity the caller sets next, so the trend and the levels ride along
    // and buildTemplateContext resolves "Days until Serious: 6".
    ...(reading.forecast && trigger.type === "asset_metric"
      ? { forecast: { ...reading.forecast, levels: forecastLevelsOf(trigger, rule.severity, rule.severityBands) } }
      : {}),
  };
}

/**
 * The two "what happens if nobody acts" sentences, as context parts.
 *
 * A thin wrapper over the pure followUpPolicy so the three FIRE sites can't
 * drift — and so the boundary stays visible: recovery (fireResolved), reset
 * (fireReset) and the authoring preview deliberately DON'T call it. An alert
 * that has already ended has no follow-up left to describe, and a body that
 * still promised reminders under a green "resolved" header would be telling
 * the reader to expect messages that will never come.
 */
function followUpParts(rule: DbRule, severity: string): Pick<TemplateContextParts, "repeatPolicy" | "escalationPolicy"> {
  const p = followUpPolicy(rule, severity);
  return { repeatPolicy: p.repeat, escalationPolicy: p.escalation };
}

/** In-place form, for the sites that mutate a parts object they already built. */
function applyFollowUpPolicy(parts: TemplateContextParts, rule: DbRule, severity: string): void {
  Object.assign(parts, followUpParts(rule, severity));
}

/** A `{dimension.suffix}` carrying the device count (" · 80 devices") rather
 *  than a component list — set by readingContextParts on a path-check split
 *  and on a whole-group alert. */
const DEVICE_COUNT_TAG = /^ · \d+ devices?$/;

/** Render the in-app message from a built context (default string when no template). */
function renderMessage(
  rule: DbRule,
  reading: Reading,
  ctx: Record<string, string>,
  /** The contributions on a grouped alert — the default sentence then names
   *  the set and says how many, instead of naming one of them. */
  members?: AlertMember[] | null,
  /** The alert's true size on a multi-device alert (spanCounts). */
  counts?: SpanCounts | null,
): string {
  if (rule.messageTemplate && rule.messageTemplate.trim()) {
    const own = renderNotificationTemplate(rule.messageTemplate, ctx);
    // Business rule 78 — a custom template cannot have anticipated this alert,
    // so the notice is APPENDED rather than replacing the operator's words.
    // It has to reach the message and not just the email body: push, Slack,
    // Teams and Pushbullet all send `Notification.message` and nothing else,
    // so a template like "{asset} is down" would page the plant with the one
    // fact they already knew and none of the reason. Skipped when their own
    // template already renders the notice (it is a catalogued token).
    if (reading.dependencyDown && ctx["dependency.tag"] && !own.includes("DEPENDENCY DOWN")) {
      return `${own} — ${ctx["dependency.headline"] || "DEPENDENCY DOWN"}`;
    }
    return own;
  }
  if (members?.length && members.some((m) => m.subnet)) {
    // A subnet fold: the members are devices, so say how many and where, then
    // which. The dependency headline (rule 78) rides along when the leading
    // device is dependency-down — the usual reason a whole subnet goes at once.
    const active = activeMembers(members);
    const n = active.length;
    const dep = reading.dependencyDown && ctx["dependency.headline"] ? ` — ${ctx["dependency.headline"]}` : "";
    return `${rule.name}: ${n} device${n === 1 ? "" : "s"} in ${ctx["asset"]} — ${renderMemberList(members)}${dep}`;
  }
  if (members?.length && members.some((m) => m.assetId)) {
    // An automation fold: one automation across devices. {asset} already
    // reads "5 devices"; then which, and the same dependency headline.
    const dep = reading.dependencyDown && ctx["dependency.headline"] ? ` — ${ctx["dependency.headline"]}` : "";
    // A whole-group alert: "<name>: 3 path checks · 80 devices — <host — check>, …".
    // The count rides in {dimension.suffix} when {asset} names something else.
    const countTag = DEVICE_COUNT_TAG.test(ctx["dimension.suffix"] ?? "") ? ctx["dimension.suffix"]! : "";
    const list = renderMemberList(members);
    if (members.some((m) => m.group)) {
      // Every automation in it saying the same thing about its checks: say it —
      // "3 path checks are down from 80 devices — <host — check>, …".
      if (counts?.pathOnly && counts.condition && countTag) {
        return `${ctx["asset"]} ${counts.checks === 1 ? counts.condition.one : counts.condition.many} from ${countTag.slice(3)} — ${list}${dep}`;
      }
      return `${ctx["rule"]}: ${ctx["asset"]}${countTag} — ${list}${dep}`;
    }
    // Split per path check: the check is the subject, named once — and it is
    // {asset} there, so the count is the subject tag. The sentence says what
    // is wrong with it: "Salesforce HTTPS is down from 3 devices — …".
    const component = members.find((m) => m.component)?.component;
    const phrase = component ? pathConditionPhrase(rule.trigger as never) : null;
    if (component && phrase && countTag) return `${component} ${phrase} from ${countTag.slice(3)} — ${list}${dep}`;
    const devices = component ? countTag.slice(3) : ctx["asset"];
    return `${rule.name}${component ? ` — ${component}` : ""}: ${devices} — ${list}${dep}`;
  }
  if (members?.length) {
    const active = activeMembers(members);
    const noun = active.length === 1 ? "" : ` (${active.length})`;
    const list = renderMemberList(members);
    const where = list ? ` [${list}]${noun}` : "";
    return `${rule.name}: ${ctx["asset"]}${where} — ${ctx["metric"]} = ${ctx["value"]} (threshold ${ctx["threshold"]})`;
  }
  const dim = reading.dimLabel ? ` [${reading.dimLabel}]` : "";
  if (rule.trigger.type === "composite") {
    // {metric} holds the met-conditions summary — no "= (threshold )" artifacts.
    const count = ctx["conditions"] ? ` (${ctx["conditions"]})` : "";
    return `${rule.name}: ${ctx["asset"]} — ${ctx["metric"]}${count}`;
  }
  // Business rule 78 — the whole dependency sentence, which already names the
  // device and the upstream: "monitorStatus = down (threshold down)" would be
  // the one thing this alert is NOT saying. This is what the in-app card, push
  // and chat bodies show, so it carries the name on every surface.
  if (reading.dependencyDown && ctx["dependency.summary"]) {
    return `${rule.name}: ${ctx["dependency.summary"]}`;
  }
  // Per-core CPU (business rule 89): the label already prints each hot core
  // with its own reading, so "cpuCorePct = 6.6" would repeat one of them.
  if (reading.dimLabel && rule.trigger.type === "asset_metric" && rule.trigger.metric === "cpuCorePct") {
    return `${rule.name}: ${ctx["asset"]}${dim} (threshold ${ctx["threshold"]})`;
  }
  // A memory forecast says what it is counting down to: the device, then the
  // days until its next level — "SYCAMORE-61F-1 — Days until Serious: 6". The
  // projected percentage behind it is an engine detail, not the news.
  if (ctx["forecast.level"] && ctx["forecast.days"]) {
    return `${ctx["asset"]} — Days until ${ctx["forecast.level"]}: ${ctx["forecast.days"]}`;
  }
  return `${rule.name}: ${ctx["asset"]}${dim} — ${ctx["metric"]} = ${ctx["value"]} (threshold ${ctx["threshold"]})`;
}

function round2(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

/** Does this rule need the fire-time template context (composition/escalation/asset tokens)?
 *  ANY escalation chain counts — rule-level, per-action, band-level, or
 *  band-per-action — since the sweep renders from the templateCtx snapshot. */
function ruleWantsContext(rule: DbRule): boolean {
  // `repeat` is in here for a reason that is easy to miss: the sweep renders a
  // reminder from Notification.templateCtx, and without this a repeat-only
  // automation snapshots nothing — so every reminder would fall back to the
  // minimal context built from the row and silently lose {value}, {threshold},
  // {trigger.summary} and every {asset.*} token. The reminder would not look
  // like the email it is reminding you about.
  // allRepeatsOf, not `rule.repeat`: an automation that repeats ONLY at one
  // severity band has a null rule-level repeat and still needs the snapshot.
  return !!(rule.emailComposition || ruleHasAnyEscalation(rule) || allRepeatsOf(rule).length > 0);
}

/** A grouped alert's snapshot answers to its GROUP's delivery too (business
 *  rule 75): the group may escalate, remind or compose an email where its
 *  member would not, and the sweep renders those from `templateCtx`. Whether
 *  the group governs this device is only settled at delivery, so an automation
 *  in any group snapshots; the cost stays on grouped alerts. */
function groupWantsContext(rule: DbRule): boolean {
  return !!rule.alertGroupId || ruleWantsContext(rule);
}

/** Same reasoning for `{asset.*}`: the group's email layout may name them. */
function groupWantsAssetDetail(rule: DbRule): boolean {
  return !!rule.alertGroupId || ruleWantsAssetDetail(rule);
}

function ruleWantsAssetDetail(rule: DbRule): boolean {
  const comp = rule.emailComposition;
  // Action-level templates can reference {asset.*} too: per-action email
  // composition, api_call bodies, script args — walked over EVERY place
  // actions live (top-level + per-action tiers + rule tiers + band actions +
  // band tiers + resolved actions) via the canonical allRuleActionRefs.
  const templatesOf = (a: AutomationAction) =>
    a.type === "notify"
      ? [a.emailComposition?.subjectTemplate, a.emailComposition?.bodyTextTemplate, a.emailComposition?.bodyHtmlTemplate]
      : a.type === "api_call"
        ? [a.bodyTemplate]
        : a.type === "script"
          ? [a.argsTemplate]
          : []; // event, reboot — no templates of its own
  const refs = allRuleActionRefs(rule);
  const actionTemplates = refs.flatMap((r) => templatesOf(r.action));
  // Any notify action can end up on an email channel, and the DEFAULT alert
  // body quotes the device (IP, connected switch/AP, location, model) without
  // the operator typing a single {asset.*} token — so template-sniffing alone
  // would mail blank facts for every automation that never customized
  // anything. Channel types aren't visible here, so this deliberately
  // over-fetches for a push- or chat-only rule: the lookup is per FIRE (which
  // is transition-guarded and rare) and served from the per-tick cache.
  const hasNotify = refs.some((r) => r.action.type === "notify");
  return (
    hasNotify ||
    ruleWantsContext(rule) ||
    templateNeedsAsset([rule.messageTemplate, comp?.subjectTemplate, comp?.bodyTextTemplate, comp?.bodyHtmlTemplate, ...actionTemplates])
  );
}

// buildComposedEmail moved to notificationRecipientService (the action layer
// composes per-action emails and importing it from here would be circular);
// re-exported so the escalation sweep + tests keep their import path.
export { buildComposedEmail };

// ─── Specificity precedence / carve-out ─────────────────────────────────────
// A more-specific automation "carves" the assets it covers out of a
// less-specific one that watches the SAME trigger (triggerSignature): those
// assets drop their readings, any active alert on the general rule clears
// (superseded), and its pending debounce resets. Same-rank ties both fire.
// Built once per engine tick over the enabled rule set; only asset_metric /
// asset_state rules (non-null signature) participate.
//
// The index and the per-asset test live in notificationTypes so the asset
// Alerts tab's "automations that can trigger" lookup (notificationRuleService,
// which this module imports) applies the very same carve-out; re-exported here
// for the tests' import path.
export { buildShadowIndex, isAssetShadowed };
type ShadowIndex = ShadowIndexOf<DbRule>;

// ─── Threshold / state evaluation ───────────────────────────────────────────

/** The rule-state subset the vanished-state sweep needs. */
interface SweepStateRow {
  id: string;
  assetId: string | null;
  dimensionKey: string;
  state: string;
  notificationId: string | null;
}

/**
 * Clear firing/pending state rows the readings loop can no longer SEE — the
 * asset left the rule's scope (scope edit, tag drift, asset deleted or
 * unmonitored) or its dimension stopped being covered (interface unpinned or
 * admin-downed, mount/tunnel gone, dimensionFilter edit). Without this they
 * sit firing forever: the loop only re-evaluates keys that produce readings.
 * Two rows are deliberately left alone: suppressed assets (maintenance /
 * dependency — business rule 16; re-checked here for assets whose scope
 * condition drops them WHILE suppressed, e.g. a `status = active` condition,
 * so their alert is retired by the suppression sweep under its own reason
 * rather than mislabelled "left the scope") and in-scope assets that produced
 * no readings at all this tick (a collection gap is not evidence of
 * recovery). The no-readings freeze has one
 * carve-out: a PIN-gated dimension (interface / IPsec tunnel) whose pin is
 * gone clears anyway — the operator unpinning it is a configuration edge,
 * not a collection gap, and without the carve-out unpinning a device's ONLY
 * alerting interface left its alert firing forever (the asset then produces
 * zero readings for the rule, so the freeze swallowed the unpin). Zero extra
 * queries on the steady-state tick — the scope re-check only runs when
 * orphans exist.
 */
async function clearVanishedStates(
  rule: DbRule,
  states: SweepStateRow[],
  seenKeys: Set<string>,
  scopeIds: Set<string>,
  handledIds: Set<string>,
  assetsWithReadings: Set<string>,
  assetIndex: Map<string, ScopeAssetRow>,
  /** A Path Monitor rule's Polaris-server rows (subject ""): null for every
   *  other rule. `included` false = the operator turned the server off, so its
   *  rows have left the scope; true with readings = a check the server no
   *  longer reports has vanished, the same test an asset's dimension gets. */
  pathServer: { included: boolean; hasReadings: boolean } | null = null,
): Promise<void> {
  const pinTest = pinTestForTrigger(rule.trigger);
  const vanished: Array<{ st: SweepStateRow; reason: "scope" | "dimension" }> = [];
  const scopeChecks: SweepStateRow[] = [];
  const frozen: SweepStateRow[] = [];
  for (const st of states) {
    if (!st.assetId) {
      // host/global rows have no scope to leave — except the server's rows on
      // a Path Monitor rule, which can leave it.
      if (!pathServer || (st.state !== "firing" && st.state !== "pending")) continue;
      if (seenKeys.has(`|${st.dimensionKey}`)) continue;
      if (!pathServer.included) vanished.push({ st, reason: "scope" });
      else if (pathServer.hasReadings) vanished.push({ st, reason: "dimension" });
      continue;
    }
    if (st.state !== "firing" && st.state !== "pending") continue;
    if (seenKeys.has(`${st.assetId}|${st.dimensionKey}`)) continue;
    if (handledIds.has(st.assetId)) continue; // suppressed freeze / carve-out handoff own these
    if (scopeIds.has(st.assetId)) {
      const a = assetIndex.get(st.assetId);
      if (pinTest && st.dimensionKey && a && !pinTest(a, st.dimensionKey)) {
        vanished.push({ st, reason: "dimension" }); // unpinned — config edge, clear even with no readings
      } else if (assetsWithReadings.has(st.assetId)) {
        vanished.push({ st, reason: "dimension" });
      } else {
        // The asset reported nothing this tick — stay frozen, unless a tag
        // gate dropped it (tagGateGone, below).
        frozen.push(st);
      }
    } else {
      scopeChecks.push(st);
    }
  }
  if (frozen.length > 0) {
    const gone = await tagGateGone(rule, frozen, assetIndex);
    for (const st of frozen) if (gone.has(st.id)) vanished.push({ st, reason: "dimension" });
  }
  if (scopeChecks.length > 0) {
    const ids = Array.from(new Set(scopeChecks.map((s) => s.assetId as string)));
    const rows = await prisma.asset.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, dependencySuppressed: true } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const st of scopeChecks) {
      const a = byId.get(st.assetId as string);
      if (a && isSuppressedForNotifications(a)) continue; // rule 16: the suppression sweep owns these, not scope drift
      vanished.push({ st, reason: "scope" });
    }
  }
  for (const { st, reason } of vanished) {
    if (st.state === "firing") {
      // On a GROUPED alert (business rule 75) most departures are not clears:
      // one port of eight going out of scope leaves the alert standing. Ask
      // before logging, so the audit trail does not say "Cleared" about an
      // alert that is still up — the Event vocabulary is what an operator
      // reads back when working out why an alert did or did not end.
      const alsoFiring = await stillFiringElsewhere(st, rule);
      await clearActiveNotification(st, "system:out-of-scope", rule);
      await logEvent({
        action: alsoFiring ? "notification.member_left" : "notification.out_of_scope",
        resourceType: "notification",
        resourceId: st.notificationId ?? undefined,
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: alsoFiring
          ? `${rule.name}: ${st.dimensionKey || "a component"} is no longer reported or monitored — it left this alert`
          : reason === "scope"
            ? `Cleared: ${rule.name} — asset is no longer covered by this automation's scope`
            : `Cleared: ${rule.name} — ${st.dimensionKey || "the dimension"} is no longer reported or monitored`,
        details: { ruleId: rule.id, assetId: st.assetId, dimension: st.dimensionKey, reason },
      }).catch(() => {});
    }
    await prisma.notificationRuleState.update({
      where: { id: st.id },
      data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null },
    });
  }
}

/**
 * Business rule 89 — which of these assets carry a LIVE all-cores CPU alert
 * (an uncleared, real — not test — alert some automation raised on the
 * `cpuPct` asset metric). A per-core CPU automation hands those assets off:
 * the all-cores alert already says the device is busy, and a second alert
 * listing its cores says the same thing again. Acknowledged still counts —
 * acknowledging an alert does not end it. One indexed query per per-core
 * rule per tick, narrowed to the assets that rule is about to evaluate.
 */
async function assetsWithLiveAllCoresCpuAlert(assetIds: string[]): Promise<Set<string>> {
  const rows = await prisma.notification.findMany({
    where: { assetId: { in: assetIds }, metric: "cpuPct", cleared: false, testRun: false, ruleId: { not: null } },
    select: { assetId: true },
  });
  return new Set(rows.map((r) => r.assetId).filter((id): id is string => !!id));
}

/** Tick order: every rule before a per-core CPU rule, so the all-cores alert a
 *  per-core rule defers to (rule 89) is raised or cleared in the SAME tick it
 *  is read — otherwise a device crossing both lines at once would get both
 *  alerts for one tick before the handoff. Stable: nothing else reorders. */
export function evaluationOrder<T extends { trigger: unknown }>(rules: T[]): T[] {
  const late = (r: T) => {
    const t = r.trigger as { type?: string; metric?: string } | null;
    return t?.type === "asset_metric" && t.metric === "cpuCorePct" ? 1 : 0;
  };
  return rules.map((r, i) => ({ r, i })).sort((a, b) => late(a.r) - late(b.r) || a.i - b.i).map((x) => x.r);
}

async function evaluateThresholdRule(
  rule: DbRule,
  shadowIndex?: ShadowIndex,
  /** The TICK's pending sends (business rule 75). Owned by
   *  evaluateAllNotificationRules and drained once every rule has run, so a
   *  grouped alert sends once however many contributions arrived. */
  pendingSends: PendingSends = new Map(),
  /** The TICK's live-alert index (business rule 75). Only an AlertGroup member
   *  needs it: its alert may have been opened by a different automation. */
  tickIndex: TickAlertIndex | null = null,
): Promise<void> {
  // Widened for the FETCH when the reset clears on a count of readings, so the
  // series that count is taken off can hold them (withRecoveryLookback).
  const trigger = withRecoveryLookback(rule.trigger, rule.reset);
  let readings: Reading[] = [];
  // Assets silenced this tick (maintenance window / dependency-suppressed).
  const suppressedIds = new Set<string>();
  // Business rule 78: this down automation speaks for its dependency-
  // suppressed devices instead of dropping them.
  const speaksForSuppressed = ruleAlertsWhenDependencyDown(trigger);
  // Assets carved out this tick by a more-specific same-signature automation.
  const shadowedIds = new Set<string>();
  // Business rule 89 — a per-core CPU rule's assets that carry a live
  // all-cores CPU alert this tick. Handed off like a carve-out.
  const coreSupersededIds = new Set<string>();
  // Assets whose device isn't answering, on a rule whose metric needs it to be
  // (packet loss — business rule 29), or that is `down` on a rule whose input
  // is the outage itself (response time, stream failing — 29(i)). Handed off
  // to asset-down alerting.
  const notAnsweringIds = new Set<string>();
  // Assets whose reading sat at or above the trigger's saturation ceiling, so
  // there is no reading this tick. Handled like notAnswering: cleared, not
  // frozen (business rule 29).
  const saturatedIds = new Set<string>();
  // Business rule 90 — SD-WAN member readings that yielded to a parent member
  // over the same line: `${assetId}|${dimKey}` → the parent. Per DIMENSION,
  // unlike the per-asset handoffs above: wan1 keeps alerting on the same gate.
  const sdwanYielded = new Map<string, string>();
  // Every asset the scope resolved this tick (incl. suppressed/shadowed);
  // null for host rules, which have no asset scope to leave.
  let scopeIds: Set<string> | null = null;
  // The assets this tick actually evaluated (scope minus suppressed / carved
  // out / not-answering). Hoisted out of the branch below because a custom
  // reset condition resolves its own leaves against them.
  let activeAssets: ScopeAssetRow[] = [];
  // The rows behind suppressedIds — the frozen-recovery pass re-reads them.
  const suppressedAssets: ScopeAssetRow[] = [];
  const needsAnswering = triggerNeedsAnsweringDevice(trigger);
  const handsOffWhenDown = !needsAnswering && triggerHandsOffWhenDeviceDown(trigger);
  // Path Monitor: the Polaris server's readings, keyed to subject "" — kept
  // apart so the vanished sweep can tell the server's rows from a host rule's.
  let serverReadings: Reading[] | null = null;

  if (trigger.type === "host_metric") {
    const r = await resolveHostMetricReading(trigger);
    readings = r ? [r] : [];
    activeAssets = [HOST_PSEUDO_ASSET];
  } else if (trigger.type === "asset_metric" || trigger.type === "asset_state") {
    // A Path Monitor rule's pool is agent hosts only (scopeForTrigger).
    const assets = await loadScopeAssets(scopeForTrigger(rule.scope, trigger), { monitoredOnly: true });
    scopeIds = new Set(assets.map((a) => a.id));
    // Precedence: only worth checking when this rule isn't already the most
    // specific in its signature group (and the group has a higher-rank peer).
    const sig = shadowIndex ? triggerSignature(rule.trigger) : null;
    const rank = sig ? scopeRank(rule.scope) : 0;
    const shadowable = !!(sig && shadowIndex && (shadowIndex.maxRankBySig.get(sig) ?? 0) > rank);
    // A PEER's scope may ask about interfaces this rule's scope never mentions,
    // and peerCoversAsset reads the same decorated row. Resolve those leaves too
    // before the coverage test, or a peer scoped by interface would read as
    // covering nothing (positive operator) or everything (negative one) — and a
    // wrong answer here either duplicates an alert or silences one.
    if (shadowable) {
      await decorateRelationLeafHits(
        assets,
        (shadowIndex!.bySig.get(sig!) ?? []).map((m) => m.rule.scope?.condition),
      );
    }
    const active: ScopeAssetRow[] = [];
    const maintOwed = speaksForSuppressed ? await suppressionOwedToMaintenance(assets) : null;
    for (const a of assets) {
      // Business rule 78: a down automation that opted in keeps its
      // dependency-suppressed devices — it is about to speak for them. A
      // MAINTENANCE window still silences (rule 16 wins: announced downtime
      // is not an outage to report), so the carve-out is dependency-only —
      // and that holds for a window on an UPSTREAM device too: a PLC dark
      // behind a switch being upgraded is planned, not an outage.
      const spokenFor = speaksForSuppressed && a.dependencySuppressed && String(a.status) !== "maintenance" && !maintOwed?.has(a.id);
      if (isSuppressedForNotifications(a) && !spokenFor) { suppressedIds.add(a.id); suppressedAssets.push(a); }
      else if (shadowable && isAssetShadowed(shadowIndex!, rule, sig!, rank, a)) shadowedIds.add(a.id);
      else if (needsAnswering ? !assetIsAnsweringProbes(a) : handsOffWhenDown && assetIsDown(a)) notAnsweringIds.add(a.id);
      else active.push(a);
    }
    if (trigger.type === "asset_metric" && trigger.metric === "cpuCorePct" && active.length > 0) {
      for (const id of await assetsWithLiveAllCoresCpuAlert(active.map((a) => a.id))) coreSupersededIds.add(id);
    }
    activeAssets = coreSupersededIds.size ? active.filter((a) => !coreSupersededIds.has(a.id)) : active;
    readings = trigger.type === "asset_metric"
      ? await resolveAssetMetricReadings(trigger, activeAssets, saturatedIds, sdwanYielded, forecastLevelsOf(trigger, rule.severity, rule.severityBands))
      : await resolveAssetStateReadings(trigger, activeAssets, { dependencyDownReadsDown: speaksForSuppressed, sdwanYielded });
    if (trigger.type === "asset_metric" && pathTriggerIncludesServer(trigger)) {
      serverReadings = await serverPathReadings(trigger);
      readings = [...readings, ...serverReadings];
    }
  } else {
    return;
  }

  // Existing firing/pending state for this rule.
  const states = await prisma.notificationRuleState.findMany({ where: { ruleId: rule.id } });
  const stateMap = new Map(states.map((s) => [`${s.assetId ?? ""}|${s.dimensionKey}`, s]));
  const now = new Date();
  // FROZEN, NOT DEAF (business rule 16 — frozenReadingIsFresh). A suppressed
  // asset holding a FIRING row of this rule is re-read so the alert can recover
  // on evidence taken during the window. These readings only ever reach the
  // recovery half of the loop below: never a fire, a pending row or a band
  // change. Narrowed to firing rows first, so at 2000 assets this is the
  // handful currently frozen, not the whole suppressed set.
  let frozenReadings: Reading[] = [];
  const frozenFreshIds = new Set<string>();
  if (suppressedAssets.length > 0 && (trigger.type === "asset_metric" || trigger.type === "asset_state")) {
    const firingFrozen = new Set(
      states.filter((s) => s.state === "firing" && s.assetId && suppressedIds.has(s.assetId)).map((s) => s.assetId as string),
    );
    // A metric that needs an answering device has nothing to say about one
    // that isn't answering (business rule 29) — leave that alert frozen.
    const candidates = suppressedAssets.filter((a) => firingFrozen.has(a.id) && (!needsAnswering || assetIsAnsweringProbes(a)));
    if (candidates.length > 0) {
      const raw = trigger.type === "asset_metric"
        ? await resolveAssetMetricReadings(trigger, candidates, new Set(), new Map(), forecastLevelsOf(trigger, rule.severity, rule.severityBands))
        : await resolveAssetStateReadings(trigger, candidates, { dependencyDownReadsDown: speaksForSuppressed, sdwanYielded: new Map() });
      // Judged per READING, not per asset: one dimension refreshed during the
      // window says nothing about another that stopped reporting before it.
      const isFresh = await frozenFreshnessFor(candidates);
      frozenReadings = raw.filter((r) => isFresh(r.assetId, r.readingAt));
      for (const r of frozenReadings) frozenFreshIds.add(r.assetId);
    }
  }
  // Business rule 136(e): severity from the Priority tag. Untagged readings are
  // dropped here, before the loop, so they neither fire nor count as "the
  // asset reported" for the vanished-state sweep.
  let prioritySeverityByKey: Map<string, PrioritySeverity> | null = null;
  if (rulePrioritySubject(rule)) {
    const index = new Map([...activeAssets, ...suppressedAssets].map((a) => [a.id, a]));
    const live = await applyPrioritySeverity(rule, readings, index);
    const held = await applyPrioritySeverity(rule, frozenReadings, index);
    if (live && held) {
      readings = live.readings;
      frozenReadings = held.readings;
      prioritySeverityByKey = new Map([...live.severityByKey, ...held.severityByKey]);
    }
  }
  // Business rule 78 — which FLAVOUR each live alert of this rule was raised
  // in (plain Down, or dependency-down), so a firing row can be handed off when
  // the asset's suppression flag no longer agrees with its alert. Read only for
  // an opted-in rule and only for its firing rows: a handful of ids.
  //
  // A GROUPED alert (rule 75, `groupKey` set) has no flavour and is left out:
  // it folds several devices, some Dep. Down and some down in their own right,
  // and createGroupAlert never stamps `dependencyDown`. Comparing each device's
  // reading against that unstamped `false` handed every Dep. Down member off
  // and straight back in on every tick — "is in fault again after recovering
  // for 0m" on each paced update, and a re-open of any acknowledgement.
  const flavourByNotif = new Map<string, boolean>();
  if (speaksForSuppressed) {
    const firingIds = states.filter((s) => s.state === "firing" && s.notificationId).map((s) => s.notificationId as string);
    if (firingIds.length > 0) {
      const rows = await prisma.notification.findMany({ where: { id: { in: firingIds }, groupKey: null }, select: { id: true, dependencyDown: true } });
      for (const r of rows) flavourByNotif.set(r.id, r.dependencyDown);
    }
  }
  const seen = new Set<string>();
  const hasBands = ruleHasBands(rule);
  // Per-tier sustained durations: every severity (base + each band) carries its
  // own "sustained for", so the tier ladder + the state row's per-tier
  // met-since map — not one shared conditionMetSince — decide which severity
  // has actually earned its time. Null for non-banded rules (unchanged path).
  const tiers = hasBands ? tierLadderFor(rule) : null;
  // Custom reset conditions: while an alert is firing, this tree is the SOLE
  // recovery authority — the trigger going false does not clear it and the
  // trigger re-meeting does not cancel its sustain timer. Owned by the
  // dedicated pass after this loop, which is why the firing branches below
  // hand recovery off rather than acting on the trigger's own reading.
  const resetTree = rule.reset.mode === "condition" ? (rule.reset.condition ?? null) : null;
  // GROUPED ALERTS (business rule 75). When this rule consolidates per device,
  // fire() stops writing and starts BUFFERING: the eight ports a failing PSU
  // faults land in one `readings` loop, and a read-modify-write per reading
  // would be eight reads, eight updates and eight sends on precisely the tick
  // the feature exists to quieten. flushGroupFires (after the loop) turns each
  // asset's buffer into ONE alert.
  //
  // `liveByAsset` is seeded from the `states` snapshot already loaded above, so
  // finding the alert a contribution should join costs ZERO extra queries.
  const groupBuf: GroupBuffer | null = ruleGroupsByAsset(rule) ? new Map() : null;
  const liveByAsset = await liveAlertsByAsset(rule, states, tickIndex);
  /** Firing memory-forecast alerts whose countdown may have moved (refreshForecastCountdowns). */
  const forecastLive: Array<{ st: { id: string; notificationId: string | null; firingSeverity: string | null }; reading: Reading }> = [];

  for (const reading of frozenReadings.length ? [...readings, ...frozenReadings] : readings) {
    const key = `${reading.assetId || ""}|${reading.dimKey}`;
    seen.add(key);
    const lastValue = typeof reading.value === "number" ? reading.value : null;
    const st = stateMap.get(key);
    // Banded rules fire/clear by the resolved band severity (null = below tier
    // 0); non-banded rules use the single-threshold decision unchanged.
    const bandSev = hasBands ? bandSeverityFor(rule, lastValue) : null;
    const meets = hasBands ? bandSev !== null : readingMeets(trigger, reading.value);
    // Roll each tier's run forward, then resolve the most-severe tier whose OWN
    // duration has elapsed. null = nothing has sustained yet (stay pending, or
    // hold the firing alert's current severity).
    const prevMetSince = tiers ? metSinceOf(st) : null;
    const metSince = tiers ? updateTierMetSince(prevMetSince, tiers, meets ? lastValue : null, now.getTime()) : null;
    const metSinceChanged = !!tiers && tierMetSinceChanged(prevMetSince, metSince);
    // POLL-COUNTED HOLDS (FOR_POLLS_NOTE). A rule that states its hold or its
    // clear-sustain as a count of readings is decided by counting readings; one
    // that states seconds keeps the wall-clock path below, untouched. Both runs
    // are resolved once per reading and reused by the fire and the clear side.
    const holdPolls = triggerHoldPolls(trigger);
    const sustainPolls = engineSustainPolls(rule);
    const tierPolls = tiers ? tierRuns(reading, tiers) : null;
    const recoveredNow = recoveredMeets(trigger, rule.reset, reading.value);
    const runs = holdPolls > 0 || sustainPolls > 0 || (tiers && tierPolls)
      ? readingRuns(reading, st ?? undefined, trigger, rule.reset, meets, recoveredNow)
      : null;
    // A banded ladder counts readings only when its tiers carry counts AND the
    // source has a series to count (tierRuns is null for a windowed ratio).
    const sustainedSev = tiers
      ? (tierPolls && tiers.some((t) => t.forPolls != null)
        ? sustainedSeverityByRun(tierPolls, tiers)
        : sustainedSeverity(metSince, tiers, now.getTime()))
      : null;
    /** Business rule 19(a): may a FIRING banded alert ease from its current
     *  band down to `target` yet? Only once the value has stayed out of the
     *  current band for that band's own hold — else one reading under the line
     *  eases it and the next hold re-escalates it, re-notifying every time. */
    const descentTo = (target: string) => {
      const current = st?.firingSeverity ?? rule.severity;
      if (!tiers || severityRank(target) >= severityRank(current)) return { due: true, metSince: metSince ?? {} };
      return bandDescent({
        tiers, current, value: lastValue, series: reading.series,
        countsReadings: !!tierPolls, metSince, prevMetSince, nowMs: now.getTime(),
      });
    };
    // Business rule 136(e): the Priority tag's severity, when the rule follows
    // it. Never set beside bands (validatePrioritySeverity refuses the pair).
    const prioritySev = prioritySeverityByKey?.get(key) ?? null;
    const firedSev = sustainedSev ?? prioritySev;
    /** Persist the current-state counters, but only when this reading moved
     *  them — a series-backed rule stores nothing, having nothing to remember. */
    const runPatch = (): Prisma.NotificationRuleStateUpdateInput =>
      runs && runs.stateful && runs.advanced
        ? { metRun: runs.metRun, clearRun: runs.clearRun, lastReadingAt: reading.readingAt ?? now }
        : {};
    // The grouping buffer rides fireOpts so the six fire() sites below stay
    // untouched — every one of them already threads it.
    const fireOpts = firedSev || groupBuf
      ? {
        ...(firedSev ? { severity: firedSev, actions: tierForSeverity(rule, firedSev).actions } : {}),
        ...(groupBuf ? { group: groupBuf } : {}),
      }
      : undefined;

    // A FROZEN asset's reading (business rule 16 — only suppressed assets with
    // a fresh reading get here at all) may end a live alert and nothing else:
    // no fire, no pending row, no band move, no flavour handoff. A still-bad
    // reading just breaks any recovery run in progress.
    if (reading.assetId && suppressedIds.has(reading.assetId)) {
      if (!st || st.state !== "firing") continue;
      if (meets) {
        const data: Prisma.NotificationRuleStateUpdateInput = { ...(resetTree || !st.recoveredSince ? {} : { recoveredSince: null }), ...runPatch() };
        if (Object.keys(data).length) await prisma.notificationRuleState.update({ where: { id: st.id }, data });
        continue;
      }
      // Not met → the ordinary firing-row recovery branch below.
    }

    if (meets) {
      // Business rule 78 — the alert's flavour follows the asset's suppression
      // flag. A plain Down alert whose device has since turned Dep. Down (the
      // sweep normally retires it first; this catches a flag that flipped
      // between the sweep and this loop), or a dependency-down alert whose
      // upstream came back while the device stayed dark, is ENDED and raised
      // again in the other flavour — the operators hear "and it is the switch"
      // or "and now it is the PLC itself". No reset actions: nothing recovered.
      if (st && st.state === "firing" && speaksForSuppressed && st.notificationId) {
        const was = flavourByNotif.get(st.notificationId);
        const isDep = reading.dependencyDown === true;
        if (was !== undefined && was !== isDep) {
          await handoffDependencyFlavour(rule, st, isDep);
          await fire(rule, reading, lastValue, now, undefined, fireOpts);
          continue;
        }
      }
      if (!st || st.state === "clear") {
        if (hasBands) {
          // A tier whose sustain is 0 fires on the first reading; otherwise the
          // per-tier timer starts here and the row sits pending.
          if (sustainedSev) await fire(rule, reading, lastValue, now, undefined, fireOpts, metSince);
          else await upsertState(rule.id, reading, "pending", { conditionMetSince: now, lastValue, bandMetSince: metSince });
        } else if (holdPolls > 0) {
          // Counted in READINGS: this one is the first of the run, so it fires
          // only when the hold is a single poll. The run itself is stored only
          // for a current-state source; a series-backed one recomputes it.
          if (runs && runs.metRun >= holdPolls) await fire(rule, reading, lastValue, now, undefined, fireOpts);
          else await upsertState(rule.id, reading, "pending", {
            conditionMetSince: now, lastValue,
            ...(runs?.stateful ? { metRun: runs.metRun, clearRun: runs.clearRun, lastReadingAt: reading.readingAt ?? now } : {}),
          });
        } else if ((trigger as any).forDurationSec > 0) {
          // start the sustained-duration timer
          await upsertState(rule.id, reading, "pending", { conditionMetSince: now, lastValue });
        } else {
          await fire(rule, reading, lastValue, now, undefined, fireOpts);
        }
      } else if (st.state === "pending") {
        if (hasBands) {
          if (sustainedSev) await fire(rule, reading, lastValue, now, undefined, fireOpts, metSince);
          else if (metSinceChanged) {
            // A tier entered or dropped out while pending — persist the runs.
            await prisma.notificationRuleState.update({ where: { id: st.id }, data: { bandMetSince: metSinceJson(metSince), lastValue } });
          }
        } else if (holdPolls > 0) {
          if (runs && runs.metRun >= holdPolls) await fire(rule, reading, lastValue, now, undefined, fireOpts);
          else {
            const patch = runPatch();
            if (Object.keys(patch).length) await prisma.notificationRuleState.update({ where: { id: st.id }, data: { ...patch, lastValue } });
          }
        } else {
          const since = st.conditionMetSince ?? now;
          if (now.getTime() - since.getTime() >= (trigger as any).forDurationSec * 1000) {
            await fire(rule, reading, lastValue, now, undefined, fireOpts);
          }
          // else keep pending
        }
      } else if (st.state === "firing") {
        // A move DOWN the ladder waits out the band's hold (rule 19(a)); the
        // map it returns carries a wall-clock descent timer while one runs.
        const descent = hasBands && sustainedSev && sustainedSev !== (st.firingSeverity ?? rule.severity)
          ? descentTo(sustainedSev)
          : null;
        const bandMap = descent ? descent.metSince : metSince;
        const bandMapChanged = !!tiers && tierMetSinceChanged(prevMetSince, bandMap);
        if (hasBands && sustainedSev && descent?.due) {
          // Crossed into a band that has now held for its own duration —
          // escalate/de-escalate the live alert.
          await applyBandTransition(rule, reading, st, sustainedSev, now, bandMap);
        } else if (prioritySev && prioritySev !== (st.firingSeverity ?? rule.severity)) {
          // Business rule 136(e): the device's (or port's) Priority tag changed
          // while it was down — the live alert takes the new severity and
          // re-notifies per bandNotify, the way a band crossing does.
          await applyBandTransition(rule, reading, st, prioritySev, now);
        } else if (st.recoveredSince || bandMapChanged) {
          // Re-met mid-recovery: cancel the clear-sustain timer (transition-only
          // write — a steadily-firing condition costs nothing per tick). Also
          // where a climbing-but-not-yet-sustained tier's run is persisted, and
          // a pending descent's timer (rule 19(a)).
          // Under a custom reset condition `recoveredSince` is the RESET tree's
          // sustain timer, not this trigger's, so the trigger re-meeting must
          // not cancel it (parity with the composite path's same contract).
          const data: Prisma.NotificationRuleStateUpdateInput = resetTree ? {} : { recoveredSince: null };
          if (hasBands) data.bandMetSince = metSinceJson(bandMap);
          Object.assign(data, runPatch()); // the recovery run just broke
          if (Object.keys(data).length) await prisma.notificationRuleState.update({ where: { id: st.id }, data });
        } // same band / firing without a pending recovery → already active; suppress
        // A memory forecast's live alert COUNTS DOWN: "Days until Serious: 6"
        // must read 5 tomorrow, though nothing above changed. Queued here and
        // rewritten after the loop, only when the countdown moved.
        if (reading.forecast && st.notificationId && !groupBuf) forecastLive.push({ st, reading });
      }
    } else {
      // condition not met for this reading
      if (st && st.state === "pending") {
        // Zeroed with the timer: a run is CONSECUTIVE, so a reading under the
        // line ends it however long it was.
        await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, bandMetSince: Prisma.DbNull, metRun: 0, clearRun: 0, lastReadingAt: reading.readingAt ?? now } });
      } else if (st && st.state === "firing") {
        if (resetTree) {
          // The reset tree owns recovery — the trigger falling away is not
          // itself evidence the alert should clear. Handled after this loop.
        } else if (rule.reset.mode !== "auto") {
          // manual re-arms the state; timed waits for its sweep — same as ever.
          await recover(rule, st, reading, now);
        } else if (!recoveredMeets(trigger, rule.reset, reading.value)) {
          // Hysteresis dead band (below fire, above clear): stay firing — but
          // a BANDED alert eases to the base severity here. The value is out
          // of every band (only anti-flap keeps the alert active), and a CPU
          // that crashes from the critical band straight into the dead band
          // in one tick never passes through the lower bands — parked at the
          // old band it would read critical indefinitely.
          // Easing waits out the band's hold like any other descent (rule 19(a)).
          const descent = hasBands && (st.firingSeverity ?? rule.severity) !== rule.severity ? descentTo(rule.severity) : null;
          const bandMap = descent ? descent.metSince : metSince;
          if (descent?.due) {
            await applyBandTransition(rule, reading, st, rule.severity, now, bandMap);
          } else if (st.recoveredSince || (!!tiers && tierMetSinceChanged(prevMetSince, bandMap)) || Object.keys(runPatch()).length) {
            await prisma.notificationRuleState.update({
              where: { id: st.id },
              // A dead-band reading is neither met nor recovered, so it ends the
              // recovery run (advanceRun zeroes it) without starting a new one.
              data: { recoveredSince: null, ...(hasBands ? { bandMetSince: metSinceJson(bandMap) } : {}), ...runPatch() },
            });
          }
        } else if (sustainPolls > 0) {
          // "Must stay cleared for N polls": N consecutive RECOVERED readings,
          // counted the same way the fire side counts qualifying ones.
          if (runs && runs.clearRun >= sustainPolls) {
            if (hasBands) await fireResolved(rule, reading, st, now);
            await recover(rule, st, reading, now);
          } else {
            const patch = runPatch();
            if (Object.keys(patch).length) await prisma.notificationRuleState.update({ where: { id: st.id }, data: patch });
          }
        } else {
          const sustainSec = engineSustainSec(rule);
          if (sustainSec <= 0) {
            if (hasBands) await fireResolved(rule, reading, st, now);
            await recover(rule, st, reading, now);
          } else if (!st.recoveredSince) {
            // Recovery observed — start the clear-sustain timer.
            await prisma.notificationRuleState.update({ where: { id: st.id }, data: { recoveredSince: now } });
          } else if (now.getTime() - st.recoveredSince.getTime() >= sustainSec * 1000) {
            if (hasBands) await fireResolved(rule, reading, st, now);
            await recover(rule, st, reading, now);
          }
          // else: recovered but not sustained long enough yet — keep firing.
        }
      }
    }
  }

  // GROUPED ALERTS (business rule 75). Every contribution that crossed into
  // firing this tick is in the buffer; turn each asset's into ONE alert.
  //
  // Placed HERE, straight after the readings loop, for one hard reason: the
  // custom-reset pass further down re-reads firing rows from the database
  // rather than from the pre-loop snapshot, so these state rows have to exist
  // by then. The sweeps between the two (suppressed-pending, carve-out,
  // device-down, vanished-state) all read `states`, which is the snapshot —
  // they cannot see these rows and have no business with them: a contribution
  // that only just fired has not gone out of scope or been superseded.
  if (groupBuf?.size) await flushGroupFires(rule, groupBuf, liveByAsset, now, pendingSends, tickIndex);
  if (forecastLive.length) await refreshForecastCountdowns(rule, forecastLive, now);

  // Suppressed assets produced no fire-side readings this tick. Reset their
  // `pending` rows — the debounce restarts from scratch after the window, a
  // dropped reading being evidence of nothing. Their `firing` rows are left
  // alone here: frozen through a maintenance window (rule 16 — a window never
  // retires an alert, though fresh evidence may recover one in the loop above),
  // or retired by the suppression sweep (clearSuppressedAlerts, run ahead of
  // this tick) when the asset is dark behind a parent that is down.
  // One statement, not one per row (CQ-B050): every row gets the same data, and
  // a maintenance window opening on a large group resets them all at once.
  const suppressedPendingIds = states
    .filter((st) => st.state === "pending" && st.assetId && suppressedIds.has(st.assetId))
    .map((st) => st.id);
  if (suppressedPendingIds.length) {
    await prisma.notificationRuleState.updateMany({
      where: { id: { in: suppressedPendingIds } },
      data: { state: "clear", conditionMetSince: null },
    });
  }

  // Carved-out assets: a more-specific same-signature automation has taken them
  // over. Unlike maintenance suppression (which freezes firing rows), the
  // takeover is a real handoff — clear any active alert (superseded) and reset
  // pending debounce so the general rule no longer alerts for these assets.
  for (const st of states) {
    if (!st.assetId) continue;
    const allCores = coreSupersededIds.has(st.assetId);
    if (!allCores && !shadowedIds.has(st.assetId)) continue;
    if (st.state === "firing") {
      await clearActiveNotification(st, "system:superseded", rule);
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null },
      });
      await logEvent({
        action: "notification.superseded",
        resourceType: "notification",
        resourceId: st.notificationId ?? undefined,
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: allCores
          ? `Cleared: ${rule.name} superseded by the device's all-cores CPU utilization alert`
          : `Cleared: ${rule.name} superseded by a more-specific automation`,
        details: { ruleId: rule.id, assetId: st.assetId, ...(allCores ? { reason: "all-cores-cpu" } : {}) },
      }).catch(() => {});
    } else if (st.state === "pending") {
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null },
      });
    }
  }

  // TWO HANDOFFS TO ASSET-DOWN ALERTING. Like the carve-out and unlike
  // maintenance, the live alert CLEARS rather than freezing — freezing is what
  // used to leave a packet-loss alert sitting next to the asset-down alert for
  // a whole outage, which is the duplicate operators were seeing.
  //
  //   device-down       — packet loss: the device stopped answering, so it
  //                       produces no reading at all (assetIsAnsweringProbes).
  //                       Response time and the stream-failing fields: it
  //                       is `down` (triggerHandsOffWhenDeviceDown, 29(i)) —
  //                       their input is the outage itself. Every other
  //                       reading freezes through it.
  //   reading-saturated — it IS answering, but the ratio reached the rule's
  //                       own `ignoreAtOrAbove` ceiling, so the number has
  //                       stopped describing a lossy link. This is the case
  //                       the removed loss anchor used to hide: a device back
  //                       from a 55-minute outage really does read ~92% for
  //                       the rest of the window, and an operator who does not
  //                       want an alert trailing every outage sets the ceiling
  //                       below that (business rule 29). Packet loss only.
  //
  // Deliberately no reset actions (matching the carve-out): the alert isn't
  // recovering, and mailing "packet loss resolved" about a device that just went
  // dark would be worse than saying nothing. The Event is the audit trail.
  for (const st of states) {
    if (!st.assetId) continue;
    const handoff = notAnsweringIds.has(st.assetId)
      ? "device-down"
      : saturatedIds.has(st.assetId) ? "reading-saturated" : null;
    if (!handoff) continue;
    if (st.state === "firing") {
      await clearActiveNotification(st, `system:${handoff}`, rule);
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS },
      });
      await logEvent({
        action: "notification.superseded",
        resourceType: "notification",
        resourceId: st.notificationId ?? undefined,
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: handoff === "device-down"
          ? `Cleared: ${rule.name} — the device is no longer answering, so its outage is the asset-down alert`
          : `Cleared: ${rule.name} — the reading reached the automation's ignore-at-or-above ceiling, so it describes an outage rather than a lossy link`,
        details: { ruleId: rule.id, assetId: st.assetId, reason: handoff },
      }).catch(() => {});
      // The timed sweep below reads this snapshot; a row cleared here must not
      // then time out and run the reset actions this handoff withholds.
      st.state = "clear";
    } else if (st.state === "pending") {
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null, bandMetSince: Prisma.DbNull },
      });
    }
  }

  // Business rule 90 — a member whose parent is over the same line hands its
  // alert to the parent's. Same shape as the carve-out: the live alert CLEARS
  // as superseded, with no reset actions — the child has not recovered, and
  // mailing "packet loss resolved" about an overlay still dropping packets
  // would be a lie. Marked seen so the vanished sweep below does not also
  // retire it as "no longer reported".
  for (const st of states) {
    if (!st.assetId) continue;
    const key = `${st.assetId}|${st.dimensionKey}`;
    const parent = sdwanYielded.get(key);
    if (parent === undefined) continue;
    seen.add(key);
    if (st.state === "firing") {
      await clearActiveNotification(st, "system:superseded", rule);
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS },
      });
      const member = st.dimensionKey.slice(st.dimensionKey.indexOf("|") + 1);
      await logEvent({
        action: "notification.superseded",
        resourceType: "notification",
        resourceId: st.notificationId ?? undefined,
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: `Cleared: ${rule.name} on ${member} — it rides ${parent}, which is over the same line; ${parent}'s alert speaks for it`,
        details: { ruleId: rule.id, assetId: st.assetId, dimension: st.dimensionKey, reason: "sdwan-parent", parent },
      }).catch(() => {});
    } else if (st.state === "pending") {
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null, bandMetSince: Prisma.DbNull },
      });
    }
  }

  // Business rule 135 — a path check in maintenance is FROZEN on this rule, the
  // check-level twin of rule 16's asset freeze. Its samples were never read
  // (pathCheckIdWhere), so its firing rows are marked seen — otherwise a host
  // still reporting its OTHER checks would have them cleared as vanished — and
  // left to recover on their own evidence once runs resume; a pending row
  // restarts its debounce after the window, a missing reading being evidence
  // of nothing. Narrowed to this rule's rows for the held checks: a handful.
  const pathHeld = trigger.type === "asset_metric" && isPathMetric(trigger.metric)
    ? await pathCheckIdsInMaintenance()
    : null;
  if (pathHeld?.size) {
    const heldPendingIds: string[] = [];
    for (const st of states) {
      if (!pathHeld.has(st.dimensionKey)) continue;
      seen.add(`${st.assetId ?? ""}|${st.dimensionKey}`);
      if (st.state === "pending") heldPendingIds.push(st.id);
    }
    if (heldPendingIds.length) {
      await prisma.notificationRuleState.updateMany({
        where: { id: { in: heldPendingIds } },
        data: { state: "clear", conditionMetSince: null },
      });
    }
  }

  // Vanished states: assets that left the scope or dimensions that stopped
  // being reported — the readings loop never sees them, so clear them here
  // (suppressed assets stay frozen, in-scope assets with no readings at all
  // stay frozen; see clearVanishedStates).
  if (scopeIds) {
    const handled = new Set([...suppressedIds, ...shadowedIds, ...coreSupersededIds, ...notAnsweringIds, ...saturatedIds]);
    const assetsWithReadings = new Set(readings.map((r) => r.assetId).filter(Boolean));
    const pathServer = trigger.type === "asset_metric" && isPathTrigger(trigger)
      ? { included: serverReadings !== null, hasReadings: (serverReadings?.length ?? 0) > 0 }
      : null;
    // activeAssets suffices as the pin-test index: any state row that passes
    // the handled/scope checks belongs to an active asset by construction.
    await clearVanishedStates(rule, states, seen, scopeIds, handled, assetsWithReadings, new Map(activeAssets.map((a) => [a.id, a])), pathServer);
  }

  // ── Custom reset conditions ──────────────────────────────────────────────
  // Recovery for a condition-reset rule is decided HERE rather than in the
  // readings loop, because the reset tree is the sole authority and its leaves
  // need not be the trigger's metric at all: a firing alert whose trigger
  // stopped reporting entirely must still be able to clear.
  //
  // Firing rows are re-read from the DB rather than taken from `states`, which
  // is a pre-loop snapshot the sweeps above have since invalidated — a row this
  // tick cleared as superseded / out-of-scope must not then be "recovered", and
  // a row that only just fired must not be recovered in the same tick it fired.
  if (resetTree) {
    const firing = (await prisma.notificationRuleState.findMany({ where: { ruleId: rule.id, state: "firing" } }))
      // A suppressed asset (maintenance / dependency-down) is frozen — unless
      // its trigger reading was taken during the freeze, the same evidence
      // test the readings loop applies (business rule 16).
      .filter((st) => !(st.assetId && suppressedIds.has(st.assetId) && !frozenFreshIds.has(st.assetId)))
      // …and so is a path check in maintenance (business rule 135).
      .filter((st) => !pathHeld?.has(st.dimensionKey));
    // Resolve the tree against the FIRING assets only — usually a handful out of
    // the whole scope, and the leaves are separate queries per sample table, so
    // handing them 2000 asset ids to answer a question about three alerts is the
    // difference between a free pass and a fleet-wide scan every 60s. (Same
    // narrowing the composite path does.)
    const firingAssetIds = new Set(firing.map((st) => st.assetId ?? ""));
    const resetAssets = trigger.type === "host_metric"
      ? activeAssets // the host pseudo-asset; host leaf resolvers ignore the list anyway
      : [...activeAssets, ...suppressedAssets.filter((a) => frozenFreshIds.has(a.id))].filter((a) => firingAssetIds.has(a.id));
    if (firing.length > 0 && resetAssets.length > 0) {
      const resetLeaves = collectLeafRefs(resetTree);
      // The firing rows' own dimension vocabulary, and whether this automation
      // reads unpinned PoE ports — both are properties of the TRIGGER, and both
      // decide what its reset tree is allowed to answer (business rule 32(b)).
      const truthAt = await resolveResetTruths(
        resetLeaves,
        resetAssets,
        dimensionSpaceOf(trigger),
        poeFaultCoversUnpinned(trigger),
      );
      const readingByKey = new Map([...readings, ...frozenReadings].map((r) => [`${r.assetId || ""}|${r.dimKey}`, r]));
      for (const st of firing) {
        const assetId = st.assetId ?? "";
        const recovered = evalTriggerTree(resetTree, (leafId) => truthAt(leafId, assetId, st.dimensionKey));
        // The trigger's own reading when there is one (it carries hostname/tags
        // for the reset actions' template), else a reading rebuilt from the row.
        const reading = readingByKey.get(`${assetId}|${st.dimensionKey}`) ?? readingFromState(st);
        await applySustainedRecovery(rule, st, recovered, now, reading, { fireResolvedFirst: hasBands });
      }
    }
  }

  // Timed auto-clear: firing states past their timer, even without an explicit
  // recovery reading (e.g. the asset stopped reporting).
  if (rule.reset.mode === "timed" && rule.reset.afterSec) {
    const afterSec = rule.reset.afterSec;
    if (ruleGroupsByAsset(rule)) {
      // GROUPED ALERTS (business rule 75): a timed reset times the ALERT, not
      // each contribution.
      //
      // `firedAt` is per state row and contributions join on different ticks,
      // so timing them individually would expire the first-joined port while
      // seven were still faulted — the alert would shrink port by port instead
      // of ending, and each departure would mail its own reset. The alert's own
      // `triggeredAt` is the only clock that means "this alert has been up for
      // an hour", which is what the operator asked for.
      const byAlert = new Map<string, typeof states>();
      for (const st of states) {
        if (st.state !== "firing" || !st.notificationId) continue;
        const rows = byAlert.get(st.notificationId) ?? [];
        rows.push(st);
        byAlert.set(st.notificationId, rows);
      }
      if (byAlert.size) {
        const alerts = await prisma.notification.findMany({
          where: { id: { in: [...byAlert.keys()] }, cleared: false },
          select: { id: true, triggeredAt: true },
        });
        for (const a of alerts) {
          if (now.getTime() - a.triggeredAt.getTime() < afterSec * 1000) continue;
          const rows = byAlert.get(a.id) ?? [];
          if (!rows.length) continue;
          // One reset for the alert, from its lead contribution — not one per
          // component.
          await fireReset(rule, readingFromState(rows[0]!), rows[0]!, "alert timed out", now);
          await clearAlertRow(rows[0]!, "system:timed");
          await prisma.notificationRuleState.updateMany({
            where: { id: { in: rows.map((r) => r.id) } },
            data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS },
          });
        }
      }
    } else {
      for (const st of states) {
        if (st.state === "firing" && st.firedAt && now.getTime() - st.firedAt.getTime() >= afterSec * 1000) {
          // A timed clear may have no reading at all (the asset stopped
          // reporting), so the reset context is built from the state row.
          await fireReset(rule, readingFromState(st), st, "alert timed out", now);
          await clearActiveNotification(st, "system:timed", rule);
          await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS } });
        }
      }
    }
  }
}

// ─── Composite trigger evaluation ───────────────────────────────────────────
// Composite rules evaluate PER ASSET: every metric/state leaf resolves its
// readings through the UNCHANGED single-trigger resolvers (one query per
// DISTINCT leaf shape), a multi-dimension leaf counts as met when ANY of its
// dimensions meets, and the AND/OR tree folds leaf truths into one outcome
// per asset. The state machine runs at dimensionKey "" — one alert per
// device. A deliberately separate path from evaluateThresholdRule (sharing
// only the fire/recover/upsertState write layer) so the legacy per-dimension
// path stays byte-identical.

interface LeafRef {
  /** Tree-path id ("0", "1.2") — stable across trigger and preview so the
   *  wizard can highlight its builder rows. */
  leafId: string;
  leaf: CompositeLeaf;
}

function collectLeafRefs(node: { children: (TriggerConditionGroup | CompositeLeaf)[] }, prefix = ""): LeafRef[] {
  const out: LeafRef[] = [];
  node.children.forEach((c, i) => {
    const id = prefix ? `${prefix}.${i}` : String(i);
    if (isTriggerLeaf(c)) out.push({ leafId: id, leaf: c });
    else out.push(...collectLeafRefs(c, id));
  });
  return out;
}

interface LeafTruth {
  met: boolean;
  /** Newest reading time across this leaf's dimensions — the composite's own
   *  poll anchor (a tree has no series of its own to count, so its hold counts
   *  observations and this is what says a NEW one happened). */
  readingAt?: Date | null;
  /** The first meeting dimension — names the sensor/mount/interface in the alert. */
  witness: { dimLabel: string; value: number | string | boolean | null } | null;
  /** A representative reading regardless of met (preview shows current values). */
  sample: { dimLabel: string; value: number | string | boolean | null } | null;
  hasReading: boolean;
}

async function resolveOneLeafReadings(
  leaf: CompositeLeaf,
  assets: ScopeAssetRow[],
  /** A RESET leaf inherits the automation's trigger coverage — see
   *  resolveResetTruths. Absent on a composite trigger's own leaves, which
   *  qualify for the carve-out (or not) entirely on their own terms. */
  opts?: { coverUnpinnedPoe?: boolean },
): Promise<Reading[]> {
  if (leaf.type === "asset_metric") return resolveAssetMetricReadings({ ...leaf, forDurationSec: 0 }, assets);
  if (leaf.type === "asset_state") return resolveAssetStateReadings({ ...leaf, forDurationSec: 0 }, assets, opts);
  const r = await resolveHostMetricReading({ ...leaf, forDurationSec: 0 });
  return r ? [r] : [];
}

/** Resolve every leaf's readings (identical leaves share one query) and fold
 *  them to per-asset truths. Host leaves land on the pseudo-asset id "". */
async function resolveLeafTruths(leaves: LeafRef[], assets: ScopeAssetRow[]): Promise<Map<string, Map<string, LeafTruth>>> {
  const byResolverKey = new Map<string, Promise<Reading[]>>();
  const out = new Map<string, Map<string, LeafTruth>>();
  for (const { leafId, leaf } of leaves) {
    const key = JSON.stringify(leaf);
    let p = byResolverKey.get(key);
    if (!p) {
      p = resolveOneLeafReadings(leaf, assets);
      byResolverKey.set(key, p);
    }
    out.set(leafId, leafTruthByAsset(leaf, await p));
  }
  return out;
}

/** ANY-dimension fold: a leaf is met for an asset when any of its readings meets. */
function leafTruthByAsset(leaf: CompositeLeaf, readings: Reading[]): Map<string, LeafTruth> {
  const out = new Map<string, LeafTruth>();
  const leafTrigger = leaf as unknown as Trigger; // readingMeets reads type/operator/threshold|value only
  for (const r of readings) {
    const id = r.assetId || "";
    let t = out.get(id);
    if (!t) {
      t = { met: false, witness: null, sample: null, hasReading: true };
      out.set(id, t);
    }
    if (!t.sample) t.sample = { dimLabel: r.dimLabel, value: r.value };
    if (r.readingAt && (!t.readingAt || r.readingAt.getTime() > t.readingAt.getTime())) t.readingAt = r.readingAt;
    if (!t.met && readingMeets(leafTrigger, r.value)) {
      t.met = true;
      t.witness = { dimLabel: r.dimLabel, value: r.value };
    }
  }
  return out;
}

/** Per-(asset, dimension) truths — one entry per reading, no ANY fold. The
 *  dimension-aware half of a reset tree's lookup (see resolveResetTruths). */
function leafTruthByAssetDim(leaf: CompositeLeaf, readings: Reading[]): Map<string, LeafTruth> {
  const out = new Map<string, LeafTruth>();
  const leafTrigger = leaf as unknown as Trigger;
  for (const r of readings) {
    const key = `${r.assetId || ""}|${r.dimKey}`;
    if (out.has(key)) continue; // a resolver yields at most one reading per (asset, dimension)
    const met = readingMeets(leafTrigger, r.value);
    out.set(key, {
      met,
      witness: met ? { dimLabel: r.dimLabel, value: r.value } : null,
      sample: { dimLabel: r.dimLabel, value: r.value },
      hasReading: true,
    });
  }
  return out;
}

/**
 * A reset tree's truths, resolved DIMENSION-FIRST with a per-asset fallback.
 *
 * A composite trigger alerts once per device, so its leaves only ever need the
 * per-asset ANY fold. A reset tree can sit on a PER-DIMENSION single trigger,
 * where the firing alert belongs to one interface / sensor / mount — and the
 * seeded reset (the trigger inverted) is a leaf on that same dimension space.
 * Reading it per-asset would clear every pinned port on a switch the moment one
 * of them recovered, so the lookup tries the firing row's own dimension first.
 *
 * The fallback is what makes a MIXED tree work: a leaf on another dimension
 * space (CPU, whose dimKey is "") reports nothing at `assetId|port2`, so it
 * falls through to the ANY fold and contributes its device-wide truth. So
 * "clear port2 when port2's error rate drops AND the box's CPU is under 70"
 * evaluates each half where that half actually lives.
 *
 * And the fallback is EXACTLY as wrong for a leaf in the firing row's OWN
 * dimension space (business rule 32(b)). A leaf that is about interfaces and has
 * no reading for port2 has not said port2 recovered — it has said nothing
 * about port2 — and folding in "some other port on this switch is fine"
 * answered a question nobody asked. That is not hypothetical: a
 * `poeStatus == fault` automation covers UNPINNED ports (rule 57's carve-out)
 * while its seeded reset leaf, `poeStatus != fault`, does not qualify for the
 * carve-out, so the faulted port produced no reset reading at all — and every
 * healthy port on the switch stood in for it and cleared the alert. Hence
 * `sameSpace`: in the firing row's own vocabulary the answer is the component's
 * own reading or nothing, and nothing leaves the alert standing (a reset tree
 * never fires on absent evidence).
 *
 * `coverUnpinnedPoe` is the other half of that fix: a reset leaf inherits the
 * TRIGGER's port coverage, so the tree that has to end a carve-out alert can
 * see the same ports the trigger that raised it could. Without it the leaf is
 * silent about the one port that matters and the alert never clears at all.
 *
 * One query pass, folded twice — identical leaves still share their resolver.
 */
async function resolveResetTruths(
  leaves: LeafRef[],
  assets: ScopeAssetRow[],
  /** The dimension space of the trigger whose alerts this tree clears — what
   *  "the firing row's own vocabulary" means. Null for a whole-device trigger,
   *  where every lookup is a device lookup and the fallback is all there is. */
  triggerSpace: string | null,
  /** Does the automation's TRIGGER read unpinned PoE ports (rule 57's
   *  carve-out)? Then so must its reset leaves. */
  coverUnpinnedPoe: boolean,
): Promise<(leafId: string, assetId: string, dimKey: string) => LeafTruth | undefined> {
  const byResolverKey = new Map<string, Promise<Reading[]>>();
  const byAsset = new Map<string, Map<string, LeafTruth>>();
  const byAssetDim = new Map<string, Map<string, LeafTruth>>();
  /** Leaves that speak the firing row's own dimension vocabulary — no fallback. */
  const ownSpace = new Set<string>();
  for (const { leafId, leaf } of leaves) {
    const key = JSON.stringify(leaf);
    let p = byResolverKey.get(key);
    if (!p) {
      p = resolveOneLeafReadings(leaf, assets, { coverUnpinnedPoe });
      byResolverKey.set(key, p);
    }
    const readings = await p;
    byAsset.set(leafId, leafTruthByAsset(leaf, readings));
    byAssetDim.set(leafId, leafTruthByAssetDim(leaf, readings));
    if (triggerSpace && dimensionSpaceOf(leaf) === triggerSpace) ownSpace.add(leafId);
  }
  return (leafId, assetId, dimKey) => {
    const own = byAssetDim.get(leafId)?.get(`${assetId}|${dimKey}`);
    if (own) return own;
    // Same vocabulary, no reading for THIS component: say nothing rather than
    // letting a sibling component answer for it.
    if (dimKey && ownSpace.has(leafId)) return undefined;
    return byAsset.get(leafId)?.get(assetId);
  };
}

/** Where a tree walk gets each leaf's truth. Keyed by tree-path leafId so the
 *  same walker serves the per-asset fold (composite triggers) and the
 *  dimension-aware fold (a reset tree over a per-dimension single trigger). */
type LeafTruthLookup = (leafId: string) => LeafTruth | undefined;

function evalTriggerTree(
  node: { op: "and" | "or"; children: (TriggerConditionGroup | CompositeLeaf)[] },
  lookup: LeafTruthLookup,
  prefix = "",
): boolean {
  const results = node.children.map((c, i) => {
    const id = prefix ? `${prefix}.${i}` : String(i);
    if (isTriggerLeaf(c)) return lookup(id)?.met === true; // no reading ⇒ false (never fire on absent evidence)
    return evalTriggerTree(c as TriggerConditionGroup, lookup, id);
  });
  return node.op === "and" ? results.every(Boolean) : results.some(Boolean);
}

function evalTriggerTreeForAsset(
  node: { op: "and" | "or"; children: (TriggerConditionGroup | CompositeLeaf)[] },
  assetId: string,
  truths: Map<string, Map<string, LeafTruth>>,
  prefix = "",
): boolean {
  return evalTriggerTree(node, (leafId) => truths.get(leafId)?.get(assetId), prefix);
}

interface CompositeOutcome {
  meets: boolean;
  /** Newest reading time across every leaf — see LeafTruth.readingAt. */
  readingAt?: Date | null;
  /** False when NO leaf produced a reading for this asset — the asset is
   *  skipped entirely (state frozen), matching the per-reading path's
   *  no-reading behavior. */
  hasAnyReading: boolean;
  metLeaves: Array<{ leafId: string; leaf: CompositeLeaf; witness: LeafTruth["witness"] }>;
  totalLeaves: number;
}

function compositeOutcomeForAsset(
  tree: { op: "and" | "or"; children: (TriggerConditionGroup | CompositeLeaf)[] },
  assetId: string,
  leaves: LeafRef[],
  truths: Map<string, Map<string, LeafTruth>>,
): CompositeOutcome {
  const metLeaves: CompositeOutcome["metLeaves"] = [];
  let hasAnyReading = false;
  let readingAt: Date | null = null;
  for (const { leafId, leaf } of leaves) {
    const t = truths.get(leafId)?.get(assetId);
    if (t?.hasReading) hasAnyReading = true;
    // The NEWEST leaf reading is the tree's own: a poll on any leaf is a new
    // observation of the tree, and the alternative (the oldest) would stall the
    // count on the slowest-cadence leaf.
    if (t?.readingAt && (!readingAt || t.readingAt.getTime() > readingAt.getTime())) readingAt = t.readingAt;
    if (t?.met) metLeaves.push({ leafId, leaf, witness: t.witness });
  }
  return { meets: evalTriggerTreeForAsset(tree, assetId, truths), hasAnyReading, readingAt, metLeaves, totalLeaves: leaves.length };
}

/** Human label for a leaf condition ("CPU utilization >= 90"). */
function leafConditionLabel(leaf: CompositeLeaf): string {
  if (leaf.type === "asset_state") {
    return `${FIELD_META[leaf.field]?.label ?? leaf.field} ${leaf.operator} ${leaf.value}`;
  }
  return `${METRIC_META[leaf.metric]?.label ?? leaf.metric} ${leaf.operator} ${leaf.threshold}`;
}

function compositeFireInfo(outcome: CompositeOutcome): CompositeFireInfo {
  const parts = outcome.metLeaves.map(({ leaf, witness }) => {
    const base = leafConditionLabel(leaf);
    if (!witness) return base;
    const v = typeof witness.value === "number" ? round2(witness.value) : String(witness.value ?? "");
    return witness.dimLabel ? `${base} (${witness.dimLabel} = ${v})` : `${base} (${v})`;
  });
  return {
    summary: parts.join(" and ") || "conditions met",
    conditions: `${outcome.metLeaves.length} of ${outcome.totalLeaves} conditions met`,
  };
}

const HOST_PSEUDO_ASSET: ScopeAssetRow = {
  id: "", hostname: "Polaris host", assetType: null, tags: [], discoveredByIntegrationId: null,
  monitorStatus: null, status: "active", consecutiveFailures: 0, dependencySuppressed: false,
  quarantinedAt: null, ipAddress: null,
  // The Polaris host is not a FortiGate-managed device and never will be; null
  // is the correct reading and the resolver drops it rather than producing one.
  fortilinkStatus: null, fortilinkCheckedAt: null,
};

/**
 * The Polaris server as a Path Monitor source (business rule 85, 2026-10-05).
 * Its samples are stored under the reserved subject POLARIS_SERVER_SUBJECT, so
 * this row's id is what the path resolvers query by; the readings it yields are
 * then re-keyed to assetId "" (serverPathReadings) — the subject shape of a
 * Polaris-host alert, which every fire / clear / email path already handles
 * without an asset: no assetDetail, no maintenance or dependency suppression,
 * Notification.assetId null. Never put through the scope, suppression or
 * carve-out filters: it is not a device and no device condition describes it.
 */
const PATH_SERVER_PSEUDO_ASSET: ScopeAssetRow = { ...HOST_PSEUDO_ASSET, id: POLARIS_SERVER_SUBJECT, hostname: PATH_SERVER_LABEL };

/** Resolve a path metric for the Polaris server, re-keyed to the "" subject. */
async function serverPathReadings(trigger: Extract<Trigger, { type: "asset_metric" }>): Promise<Reading[]> {
  const raw = await resolveAssetMetricReadings(trigger, [PATH_SERVER_PSEUDO_ASSET], new Set(), new Map());
  return raw.map((r) => ({ ...r, assetId: "", hostname: PATH_SERVER_LABEL, tags: [] }));
}

/** The auto/condition clear-sustain ladder — shared by both recovery signals
 *  (auto: !triggerTree; condition: the reset tree). Mirrors the legacy
 *  per-reading sustain block exactly. */
async function applySustainedRecovery(
  rule: DbRule,
  st: { id: string; notificationId: string | null; recoveredSince: Date | null; firingSeverity?: string | null; clearRun?: number; metRun?: number; lastReadingAt?: Date | null },
  recovered: boolean,
  now: Date,
  /** Carried purely so the reset actions have a device to talk about. */
  reading?: Reading,
  /** `fireResolvedFirst`: run the severity-band resolved actions before the
   *  clear, exactly as the auto path does. Only meaningful on a banded rule
   *  (bands need a numeric single trigger, so composites never set it). */
  opts?: { fireResolvedFirst?: boolean },
): Promise<void> {
  if (!recovered && engineSustainPolls(rule) <= 0) {
    if (st.recoveredSince) {
      await prisma.notificationRuleState.update({ where: { id: st.id }, data: { recoveredSince: null } });
    }
    return;
  }
  const clear = async (): Promise<void> => {
    if (opts?.fireResolvedFirst && reading) {
      await fireResolved(rule, reading, { ...st, firingSeverity: st.firingSeverity ?? null }, now);
    }
    await recover(rule, st, reading, now);
  };
  // Counted in READINGS when the reset states a count: the recovery has to hold
  // across N consecutive observations, and an observation is one in which the
  // source actually produced a new reading (advanceRun). A non-recovered
  // reading lands here too — it is what ENDS the run.
  const sustainPolls = engineSustainPolls(rule);
  if (sustainPolls > 0) {
    const stepped = advanceRun(st.clearRun ?? 0, recovered, reading?.readingAt ?? null, st.lastReadingAt ?? null);
    if (recovered && stepped.run >= sustainPolls) {
      await clear();
      return;
    }
    if (stepped.advanced || st.recoveredSince) {
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { recoveredSince: null, clearRun: stepped.run, lastReadingAt: reading?.readingAt ?? now },
      });
    }
    return;
  }
  const sustainSec = engineSustainSec(rule);
  if (sustainSec <= 0) {
    await clear();
  } else if (!st.recoveredSince) {
    await prisma.notificationRuleState.update({ where: { id: st.id }, data: { recoveredSince: now } });
  } else if (now.getTime() - st.recoveredSince.getTime() >= sustainSec * 1000) {
    await clear();
  }
  // else: recovered but not sustained long enough yet — keep firing.
}

async function evaluateCompositeRule(
  rule: DbRule,
  /** The TICK's pending sends and live-alert index (business rule 75) — a
   *  composite may be a member of an AlertGroup. */
  pendingSends: PendingSends = new Map(),
  tickIndex: TickAlertIndex | null = null,
): Promise<void> {
  const trigger = rule.trigger as CompositeTrigger;
  const suppressedIds = new Set<string>();
  // Devices that are `down`, on a tree whose every leaf is read from the
  // outage itself — handed off to asset-down (business rule 29(i)).
  const deviceDownIds = new Set<string>();
  let scopeAssets: ScopeAssetRow[] = [];
  let activeAssets: ScopeAssetRow[];
  if (trigger.kind === "host") {
    activeAssets = [HOST_PSEUDO_ASSET];
  } else {
    scopeAssets = await loadScopeAssets(scopeForTrigger(rule.scope, trigger), { monitoredOnly: true });
    activeAssets = [];
    const handsOffWhenDown = triggerHandsOffWhenDeviceDown(trigger);
    for (const a of scopeAssets) {
      if (isSuppressedForNotifications(a)) suppressedIds.add(a.id);
      else if (handsOffWhenDown && assetIsDown(a)) deviceDownIds.add(a.id);
      else activeAssets.push(a);
    }
  }

  const leaves = collectLeafRefs(trigger);
  const truths = await resolveLeafTruths(leaves, activeAssets);

  const states = await prisma.notificationRuleState.findMany({ where: { ruleId: rule.id } });
  const now = new Date();

  // Orphan sweep: composite state lives at dimensionKey "" only. Rows at any
  // other key are stale BY CONSTRUCTION (a single→composite trigger edit that
  // bypassed the service cleanup — raw API, restored backup): clear their
  // notifications and delete the rows so they can't linger firing forever.
  for (const st of states) {
    if (st.dimensionKey !== "") {
      await clearActiveNotification(st, "system:rule-edited");
      await prisma.notificationRuleState.delete({ where: { id: st.id } });
    }
  }
  const stateMap = new Map(states.filter((s) => s.dimensionKey === "").map((s) => [s.assetId ?? "", s]));

  // FROZEN, NOT DEAF (business rule 16 — frozenReadingIsFresh): a suppressed
  // asset holding a firing row is evaluated for RECOVERY only, and only when
  // its tree's newest reading was taken during the freeze.
  let frozenAssets: ScopeAssetRow[] = [];
  let frozenTruths: Awaited<ReturnType<typeof resolveLeafTruths>> | null = null;
  const frozenCandidates = scopeAssets.filter((a) => suppressedIds.has(a.id) && stateMap.get(a.id)?.state === "firing");
  if (frozenCandidates.length > 0) {
    frozenTruths = await resolveLeafTruths(leaves, frozenCandidates);
    const isFresh = await frozenFreshnessFor(frozenCandidates);
    frozenAssets = frozenCandidates.filter((a) => isFresh(a.id, compositeOutcomeForAsset(trigger, a.id, leaves, frozenTruths!).readingAt));
  }

  // Condition-mode reset: resolve the reset tree ONLY against assets that are
  // actually firing — usually zero extra queries.
  const resetTree = rule.reset.mode === "condition" ? (rule.reset.condition ?? null) : null;
  let resetOutcomeFor: (assetId: string) => CompositeOutcome | null = () => null;
  if (resetTree) {
    const firingAssets = [...activeAssets, ...frozenAssets].filter((a) => stateMap.get(a.id)?.state === "firing");
    if (firingAssets.length > 0) {
      const resetLeaves = collectLeafRefs(resetTree);
      const resetTruths = await resolveLeafTruths(resetLeaves, firingAssets);
      resetOutcomeFor = (assetId) => compositeOutcomeForAsset(resetTree, assetId, resetLeaves, resetTruths);
    }
  }

  // GROUPED ALERTS (business rule 75). A composite is the natural whole-device
  // contribution to an AlertGroup — it already fires once per asset at
  // dimensionKey "", which is exactly one contribution. It can never group on
  // its OWN (the per-rule checkbox refuses it as redundant), so the buffer is
  // armed only for a group member.
  const groupBuf: GroupBuffer | null = rule.alertGroupId && ruleGroupsByAsset(rule) ? new Map() : null;
  const liveByAsset = await liveAlertsByAsset(rule, states, tickIndex);

  // Assets actually evaluated this tick (≥1 leaf reading) — the composite
  // analogue of the per-reading path's `seen` set, for the vanished sweep.
  const evaluatedIds = new Set<string>();

  for (const a of frozenAssets.length ? [...activeAssets, ...frozenAssets] : activeAssets) {
    const frozen = suppressedIds.has(a.id);
    const outcome = compositeOutcomeForAsset(trigger, a.id, leaves, frozen ? frozenTruths! : truths);
    if (!outcome.hasAnyReading) continue; // no evidence either way — state frozen (parity with the per-reading path)
    evaluatedIds.add(a.id);
    const st = stateMap.get(a.id);
    // Frozen assets were narrowed to firing rows, so they take the firing
    // branch below and `continue` — the fire half is unreachable for them.
    if (frozen && st?.state !== "firing") continue;
    // `readingAt` is the tree's own poll anchor (the newest leaf reading), which
    // is what a poll-counted hold or clear-sustain counts observations against.
    const reading: Reading = { assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey: "", dimLabel: "", value: null, readingAt: outcome.readingAt ?? null };
    const holdPolls = triggerHoldPolls(trigger);
    // A tree has no series of its own — its leaves' readings are of different
    // things — so the run lives on the state row.
    const stepped = holdPolls > 0
      ? advanceRun(st?.metRun ?? 0, outcome.meets, outcome.readingAt ?? null, st?.lastReadingAt ?? null)
      : null;

    if (st?.state === "firing") {
      if (rule.reset.mode === "condition") {
        // While firing, the reset tree is the SOLE recovery authority — the
        // trigger re-meeting does not independently cancel the sustain timer.
        // No reset reading ⇒ not recovered (never clear on absent evidence).
        const recovered = resetOutcomeFor(a.id)?.meets === true;
        await applySustainedRecovery(rule, st, recovered, now, reading);
      } else if (outcome.meets) {
        if (st.recoveredSince) {
          // Re-met mid-recovery under auto: cancel the clear-sustain timer.
          await prisma.notificationRuleState.update({ where: { id: st.id }, data: { recoveredSince: null } });
        }
      } else if (rule.reset.mode !== "auto") {
        await recover(rule, st, reading, now); // manual re-arms the state; timed waits for its sweep
      } else {
        // auto for composites = the tree is no longer true (no hysteresis
        // dead band — clearThreshold is rejected at save for composites).
        await applySustainedRecovery(rule, st, true, now, reading);
      }
      continue;
    }

    if (outcome.meets) {
      if (!st || st.state === "clear") {
        if (holdPolls > 0) {
          if (stepped && stepped.run >= holdPolls) await fire(rule, reading, null, now, compositeFireInfo(outcome), groupBuf ? { group: groupBuf } : undefined);
          else await upsertState(rule.id, reading, "pending", {
            conditionMetSince: now, lastValue: null,
            metRun: stepped?.run ?? 1, clearRun: 0, lastReadingAt: outcome.readingAt ?? now,
          });
        } else if (trigger.forDurationSec > 0) {
          await upsertState(rule.id, reading, "pending", { conditionMetSince: now, lastValue: null });
        } else {
          await fire(rule, reading, null, now, compositeFireInfo(outcome), groupBuf ? { group: groupBuf } : undefined);
        }
      } else if (st.state === "pending") {
        if (holdPolls > 0) {
          if (stepped && stepped.run >= holdPolls) await fire(rule, reading, null, now, compositeFireInfo(outcome), groupBuf ? { group: groupBuf } : undefined);
          else if (stepped?.advanced) {
            await prisma.notificationRuleState.update({
              where: { id: st.id },
              data: { metRun: stepped.run, clearRun: 0, lastReadingAt: outcome.readingAt ?? now },
            });
          }
        } else {
          const since = st.conditionMetSince ?? now;
          if (now.getTime() - since.getTime() >= trigger.forDurationSec * 1000) {
            await fire(rule, reading, null, now, compositeFireInfo(outcome), groupBuf ? { group: groupBuf } : undefined);
          }
          // else keep pending
        }
      }
    } else if (st?.state === "pending") {
      // Partial-missing under AND lands here too (missing leaf ⇒ false) — the
      // debounce restarts; accepted semantics (readings smooth over 15 min).
      // The counted run ends with it, for the same reason.
      await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, ...CLEARED_RUNS } });
    }
  }

  // Suppressed assets: reset pending rows (the debounce restarts after the
  // window). Firing rows belong to the suppression sweep — same contract as
  // the per-reading path.
  const compositeSuppressedIds = states
    .filter((st) => st.dimensionKey === "" && st.state === "pending" && st.assetId && suppressedIds.has(st.assetId))
    .map((st) => st.id);
  if (compositeSuppressedIds.length) {
    await prisma.notificationRuleState.updateMany({
      where: { id: { in: compositeSuppressedIds } },
      data: { state: "clear", conditionMetSince: null },
    });
  }

  // GROUPED ALERTS (business rule 75): land this composite's contributions
  // before the sweeps below, for the same reason the threshold path does —
  // a state row must never be left `firing` with no notification behind it.
  if (groupBuf?.size) await flushGroupFires(rule, groupBuf, liveByAsset, now, pendingSends, tickIndex);

  // Device-down handoff (business rule 29(i)) — same contract as the
  // per-reading path: the live alert CLEARS as superseded with no reset
  // actions, and a pending debounce restarts once the device is back.
  for (const st of states) {
    if (st.dimensionKey !== "" || !st.assetId || !deviceDownIds.has(st.assetId)) continue;
    if (st.state === "firing") {
      await clearActiveNotification(st, "system:device-down", rule);
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS },
      });
      await logEvent({
        action: "notification.superseded",
        resourceType: "notification",
        resourceId: st.notificationId ?? undefined,
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: `Cleared: ${rule.name} — the device is no longer answering, so its outage is the asset-down alert`,
        details: { ruleId: rule.id, assetId: st.assetId, reason: "device-down" },
      }).catch(() => {});
      st.state = "clear"; // the timed sweep below reads this snapshot
    } else if (st.state === "pending") {
      await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, ...CLEARED_RUNS } });
    }
  }

  // Vanished states: assets that left the rule's scope (composite state lives
  // at dimensionKey "", so only the scope reason applies here — an evaluated
  // asset is always `seen`). Same freeze contracts as the legacy path.
  if (trigger.kind !== "host") {
    await clearVanishedStates(
      rule,
      states.filter((s) => s.dimensionKey === ""),
      new Set(Array.from(evaluatedIds, (id) => `${id}|`)),
      new Set(scopeAssets.map((a) => a.id)),
      deviceDownIds.size ? new Set([...suppressedIds, ...deviceDownIds]) : suppressedIds,
      evaluatedIds,
      // Composite state has no dimensionKey, so the pin-test carve-out never
      // applies here (pinTestForTrigger is null for composite triggers anyway).
      new Map(scopeAssets.map((a) => [a.id, a])),
    );
  }

  // Timed auto-clear sweep (identical to the legacy path; orphan rows already
  // deleted above are excluded by the dimensionKey guard).
  if (rule.reset.mode === "timed" && rule.reset.afterSec) {
    const afterSec = rule.reset.afterSec;
    for (const st of states) {
      if (st.dimensionKey === "" && st.state === "firing" && st.firedAt && now.getTime() - st.firedAt.getTime() >= afterSec * 1000) {
        // A timed clear may have no reading at all (the asset stopped
        // reporting), so the reset context is built from the state row.
        await fireReset(rule, readingFromState(st), st, "alert timed out", now);
        await clearActiveNotification(st, "system:timed");
        await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS } });
      }
    }
  }
}

async function upsertState(
  ruleId: string,
  reading: Reading,
  state: string,
  extra: {
    conditionMetSince?: Date | null;
    firedAt?: Date | null;
    lastValue?: number | null;
    notificationId?: string | null;
    /** Per-tier met-since runs (banded rules only); undefined leaves it alone. */
    bandMetSince?: Record<string, number> | null;
    /** Poll-counted run state — current-state sources only (a series-backed
     *  trigger recomputes its runs and stores none). */
    metRun?: number;
    clearRun?: number;
    lastReadingAt?: Date | null;
  },
) {
  const { bandMetSince, ...rest } = extra;
  const data = { ...rest, ...(bandMetSince !== undefined ? { bandMetSince: metSinceJson(bandMetSince) } : {}) };
  await prisma.notificationRuleState.upsert({
    where: { ruleId_assetId_dimensionKey: { ruleId, assetId: reading.assetId, dimensionKey: reading.dimKey } },
    create: { ruleId, assetId: reading.assetId, dimensionKey: reading.dimKey, state, ...data },
    update: { state, ...data },
  });
}

// ─── Severity bands (value-driven severity escalation) ──────────────────────
// Tier 0 = rule.severity + trigger.threshold + rule.actions/escalation; bands
// stack higher tiers on top. The alert is ONE row per (rule,asset,dim); its
// severity climbs with the value (re-notifying per bandNotify) and clears below
// tier 0. See notificationTypes.severityForValue.

interface EffectiveTier {
  severity: string;
  actions: AutomationAction[];
  escalation: EscalationV2Config | null;
}

/** Whether this rule uses value-driven severity bands (numeric trigger only). */
function ruleHasBands(rule: DbRule): boolean {
  return !!(rule.severityBands && rule.severityBands.length) &&
    (rule.trigger.type === "asset_metric" || rule.trigger.type === "host_metric");
}

/** The band severity for a numeric reading (null = below tier 0 / not firing).
 *  INSTANTANEOUS — ignores per-tier sustain; used for the "is the rule firing
 *  at all" decision (tier 0 membership). The severity the alert actually takes
 *  comes from sustainedSeverity over the tier ladder. */
function bandSeverityFor(rule: DbRule, value: number | null): string | null {
  const t = rule.trigger;
  if (t.type !== "asset_metric" && t.type !== "host_metric") return null;
  return severityForValue(t.operator, t.threshold, rule.severity as Severity, rule.severityBands as SeverityBand[] | null, value);
}

/** The rule's effective tier ladder (base + bands), each tier's operator and
 *  sustained duration resolved. Built once per rule per tick. */
function tierLadderFor(rule: DbRule): ResolvedTier[] | null {
  const t = rule.trigger;
  if (t.type !== "asset_metric" && t.type !== "host_metric") return null;
  return resolveTierLadder(
    t.operator,
    t.threshold,
    rule.severity as Severity,
    t.forDurationSec ?? 0,
    rule.severityBands as SeverityBand[] | null,
    (t as { forPolls?: number }).forPolls ?? null,
  );
}

/**
 * How many consecutive READINGS, ending with this one, satisfied `meets` —
 * `null` when the source carries no series and the caller must count
 * observations on the state row instead (advanceRun).
 *
 * The predicate is applied to the raw readings in `series`, so it answers the
 * question the operator asked ("three polls over 90") rather than the question
 * wall-clock answered ("the newest sample has read over 90 at every tick for
 * three cadences, whether or not any new sample arrived").
 */
function seriesRun(reading: Reading, meets: (v: number | string | boolean | null) => boolean): number | null {
  if (!reading.series) return null;
  return leadingRun(reading.series, meets);
}

/**
 * Both runs behind one reading — how many consecutive readings have MET the
 * trigger, and how many have RECOVERED from it — resolved for either family of
 * source. `stateful` says the numbers came from the state row rather than from
 * a series, and `advanced` whether this reading moved them (a repeat of the
 * same poll does not, which is what keeps the hot path transition-write-only).
 */
interface ReadingRuns { metRun: number; clearRun: number; stateful: boolean; advanced: boolean }
function readingRuns(
  reading: Reading,
  st: { metRun?: number; clearRun?: number; lastReadingAt?: Date | null } | undefined,
  trigger: Trigger,
  reset: ResetConfig,
  meets: boolean,
  recovered: boolean,
): ReadingRuns {
  const met = seriesRun(reading, (v) => readingMeets(trigger, v));
  if (met !== null) {
    const clearOf = reading.clearSeries ? { ...reading, series: reading.clearSeries } : reading;
    const clear = seriesRun(clearOf, (v) => recoveredMeets(trigger, reset, v)) ?? 0;
    return { metRun: met, clearRun: clear, stateful: false, advanced: false };
  }
  const m = advanceRun(st?.metRun ?? 0, meets, reading.readingAt, st?.lastReadingAt);
  const c = advanceRun(st?.clearRun ?? 0, recovered, reading.readingAt, st?.lastReadingAt);
  return { metRun: m.run, clearRun: c.run, stateful: true, advanced: m.advanced };
}

/**
 * Per-tier runs for a banded rule: each tier tests its OWN threshold against
 * the same series, so a value climbing into critical starts critical's run at 1
 * while warning's keeps counting. Null when the source has no series — the
 * windowed-ratio metrics are the only banded triggers that can hit that, and
 * they keep the wall-clock ladder (there is no series of ratios to count).
 */
function tierRuns(reading: Reading, tiers: ResolvedTier[]): Record<string, number> | null {
  if (!reading.series) return null;
  const out: Record<string, number> = {};
  for (const tier of tiers) {
    out[tier.severity] = leadingRun(reading.series, (v) => typeof v === "number" && numMeets(v, tier.operator, tier.threshold));
  }
  return out;
}

/**
 * What a row returning to `clear` stores for its poll-counted runs. Zeroed
 * TOGETHER with the timers, and not optional: a stale `metRun` left behind by a
 * cleared alert would let the very next qualifying reading fire immediately,
 * skipping the hold entirely (advanceRun counts up from whatever it finds).
 */
const CLEARED_RUNS = { metRun: 0, clearRun: 0, lastReadingAt: null } as const;

/** The clear-sustain as a COUNT, with the same down-detection carve-out
 *  `engineSustainSec` applies to its wall-clock twin (business rule 36). */
function engineSustainPolls(rule: { trigger: Trigger; reset: ResetConfig }): number {
  if (downRecoveryConsumesSustain(rule.trigger, rule.reset)) return 0;
  return resetSustainPolls(rule.reset);
}

/** Per-tier met-since map → the Json column value (empty map stores as SQL
 *  NULL so a cleared row reads the same as a pre-feature one). */
function metSinceJson(map: Record<string, number> | null | undefined): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return map && Object.keys(map).length ? (map as Prisma.InputJsonValue) : Prisma.DbNull;
}

/** The stored per-tier met-since map on a state row (Json column). */
function metSinceOf(st: { bandMetSince?: unknown } | undefined | null): Record<string, number> | null {
  const raw = st?.bandMetSince;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** The actions + escalation for a resolved severity. A band uses its OWN
 *  actions/escalation when it carries any, else falls back to the base tier's
 *  (severity tiers usually carry none — the alert re-notifies with the base
 *  Actions-step actions + base escalation at the tier's severity). */
export function tierForSeverity(rule: DbRule, severity: string): EffectiveTier {
  if (severity !== rule.severity) {
    const band = (rule.severityBands ?? []).find((b) => b.severity === severity);
    if (band) {
      const bandEsc = normalizeEscalationToV2(band.escalation);
      return {
        severity,
        actions: band.actions && band.actions.length ? band.actions : rule.actions,
        escalation: bandEsc ?? rule.escalation,
      };
    }
    // A severity no band names: the Priority tag's (business rule 136(e)).
    // It keeps the severity it was asked for, with the base actions — every
    // priority shares the automation's own actions and escalation.
    if (rulePrioritySubject(rule)) return { severity, actions: rule.actions, escalation: rule.escalation };
  }
  return { severity: rule.severity, actions: rule.actions, escalation: rule.escalation };
}

/** Normalized band-notify policy with defaults. */
export function bandNotifyOf(rule: DbRule): { onIncrease: boolean; onDecrease: boolean; onResolved: boolean; resolvedMode: "reuse" | "dedicated"; resolvedActions: AutomationAction[] } {
  const b: BandNotify | null = rule.bandNotify;
  return {
    onIncrease: b?.onIncrease ?? true,
    onDecrease: b?.onDecrease ?? false,
    onResolved: b?.onResolved ?? true,
    resolvedMode: b?.resolvedMode ?? "reuse",
    resolvedActions: b?.resolvedActions ?? [],
  };
}

function severityLevel(severity: string): "error" | "warning" | "info" {
  return severity === "critical" || severity === "serious" ? "error" : severity === "warning" ? "warning" : "info";
}

/** Fan the alert's actions out to the delivery pipeline (shared by initial fire
 *  + band escalation/de-escalation + resolved). */
async function enqueueAlertActions(
  notifId: string,
  actions: AutomationAction[],
  ctx: Record<string, string>,
  rule: DbRule,
  reading: Reading,
  /** Set when this send UPDATES a grouped alert that gained a contribution
   *  (business rule 75) rather than opening one. */
  growth?: { growth: true; count: number; change?: string },
  /** The AlertGroup delivering this alert, when one governs it (business rule
   *  75). Supplies the email layout; the caller has already swapped in its
   *  actions. Provenance (ruleId, ruleName) stays the AUTOMATION's. */
  owner?: DeliveryOwner | null,
): Promise<void> {
  await executeActionsSafe(notifId, actions, ctx, {
    ...(growth ? { growth: { count: growth.count, ...(growth.change ? { change: growth.change } : {}) } } : {}),
    scopeRegionTags: scopeRegionTagsOf(rule.scope),
    // The triggering asset's own region tags (stripped) — recipientDeviceRegion
    // routing. Same snapshot fire() writes to Notification.regionTags.
    assetRegionTags: regionSnapshot(reading.tags),
    assetId: reading.assetId || null,
    ruleId: rule.id,
    ruleName: rule.name,
    ruleEmailComposition: owner ? owner.emailComposition : rule.emailComposition,
    actor: "system:notification-engine",
  });
}

/** What `alertOwnerOf` needs of an AlertGroup to answer for its delivery. */
const GROUP_OWNER_SELECT = {
  id: true, name: true, enabled: true, requireAckNote: true,
  actions: true, escalation: true, repeat: true, emailComposition: true, resetActions: true, messageTemplate: true,
} as const;

/**
 * The AlertGroup that DELIVERS these alerts, per alert, or nothing (business
 * rule 75: a group owns delivery, its members own detection).
 *
 * Asked of the ALERT, never of the automation: `alertGroupId` is stamped only
 * where the group governs the device, so a member firing on a device outside
 * the group's scope still delivers on its own — and a disabled group owns
 * nothing (`alertOwnerOf`). Zero queries for an automation in no group, which
 * is every automation in an install that has not made one; one query for a
 * whole drain pass otherwise.
 */
async function groupOwnersOf(notificationIds: string[]): Promise<Map<string, DeliveryOwner>> {
  const out = new Map<string, DeliveryOwner>();
  if (notificationIds.length === 0) return out;
  const rows = await prisma.notification.findMany({
    where: { id: { in: notificationIds }, alertGroupId: { not: null } },
    select: { id: true, severity: true, alertGroup: { select: GROUP_OWNER_SELECT } },
  });
  for (const r of rows) {
    const owner = alertOwnerOf({ severity: r.severity, alertGroup: r.alertGroup });
    if (owner?.kind === "group") out.set(r.id, owner);
  }
  return out;
}

async function groupOwnerOf(rule: DbRule, notificationId: string): Promise<DeliveryOwner | null> {
  if (!rule.alertGroupId) return null;
  return (await groupOwnersOf([notificationId])).get(notificationId) ?? null;
}

/** The owner's own actions, for a send it delivers. `EscalatableAction` is a
 *  superset of the plain action shape; the chains on it run from the sweep. */
function ownerActions(owner: DeliveryOwner): AutomationAction[] {
  return (owner.actions ?? []) as AutomationAction[];
}

// ─── Grouped alerts (business rule 75) ──────────────────────────────────────
//
// One alert may name many parts of one device, and it ends only when the last
// of them does. A CONTRIBUTION is (automation, component) on an asset.
//
// The state machine is UNCHANGED: NotificationRuleState stays keyed
// (rule, asset, dimension) and every hold, band, hysteresis, poll count and
// pin gate still runs per contribution. Only the Notification row is shared —
// many firing state rows point at one of them. That is what keeps this feature
// out of the hot path: the whole of it is behind `ruleGroupsByAsset`, false for
// every rule in an install that has not opted in.
//
// Two sources of truth, and the direction between them is load-bearing:
//   - the STATE ROWS are the live truth. "Was that the last contribution?" is
//     asked of them with a count, never of the members snapshot;
//   - `Notification.members` is a RENDER snapshot, because the email renders at
//     delivery time and the alert page renders after the clear.

/** One buffered contribution, waiting for the flush to write it. */
interface GroupFire {
  reading: Reading;
  lastValue: number | null;
  severity: string;
  actions: AutomationAction[];
  bandMetSince: Record<string, number> | null;
}

/** assetId → the contributions that crossed into firing on this tick. */
type GroupBuffer = Map<string, GroupFire[]>;

/** What one alert spans when it holds SEVERAL devices: the registry subnet
 *  they share (a SUBNET AlertGroup), the automation they all tripped (an
 *  AUTOMATION one) or the whole group (`deviceAutomation`). Its members are
 *  devices. */
interface FoldSpan {
  kind: "subnet" | "automation" | "group";
  id: string;
  /** "Bay A (10.1.0.0/24)", or the automation's name — what the alert names
   *  in place of a device. */
  label: string;
  /** Set when an automation fold is split per COMPONENT (a Path Monitor
   *  automation: one alert per path check) — the component every device on
   *  this alert shares. Its members then name only their host. */
  component?: { key: string; label: string };
}

/** One alert's worth of a flush: the contributions that share a groupKey. */
interface FoldBucket {
  /** The groupKey target — an asset id, or the fold's own target
   *  (subnetFoldTarget / automationFoldTarget / WHOLE_GROUP_FOLD_TARGET). */
  target: string;
  /** Whether the rule's group governs these devices (else the rule's own key). */
  governs: boolean;
  /** Set only when this bucket holds several devices (subnet / automation / group). */
  span: FoldSpan | null;
  fires: GroupFire[];
}

/** What the tick still owes an alert once every rule has been evaluated.
 *
 *  Sends are drained ONCE per tick rather than once per flush, so contributions
 *  that arrive in the same tick produce ONE message however many of them there
 *  are. In this phase that only matters within a rule; it is built this way
 *  because the moment alerts can be folded ACROSS automations, a PoE fault and
 *  a temperature alarm landing together must not become a fire plus a growth. */
interface PendingSend {
  kind: "fire" | "growth";
  notificationId: string;
  rule: DbRule;
  /** The contribution the message leads with (charts, LLDP block, {value}). */
  reading: Reading;
  ctx: Record<string, string>;
  actions: AutomationAction[];
  severity: string;
  /** How many contributions the alert names as of this send. */
  count: number;
  /** What joined or came back this tick — what a growth send says changed. */
  changes?: GroupChange[];
  /** Set when a join re-opened an acknowledged alert: who had acknowledged it. */
  reopenedFrom?: string;
}
type PendingSends = Map<string, PendingSend>;

/**
 * The TICK's index of live grouped alerts, keyed by `groupKey`.
 *
 * Only an AlertGroup needs it. A rule folding its own components can find its
 * alert in the state rows it has already loaded — a contribution and the alert
 * it belongs to are always the same automation's — but a GROUP's alert may have
 * been opened by a different member automation entirely, whose state rows this
 * rule's pass never sees.
 *
 * Built once per tick and mutated as alerts are created, so the cost is one
 * query bounded by LIVE ALERTS (tens to low thousands) rather than by fleet
 * size, and a group of five automations pays it once rather than five times.
 */
class TickAlertIndex {
  private loaded = false;
  private byKey = new Map<string, string>();

  async keysFor(): Promise<Map<string, string>> {
    if (!this.loaded) {
      const rows = await prisma.notification.findMany({
        where: { groupKey: { not: null }, cleared: false },
        select: { id: true, groupKey: true },
      });
      for (const r of rows) if (r.groupKey) this.byKey.set(r.groupKey, r.id);
      this.loaded = true;
    }
    return this.byKey;
  }

  /** Record an alert this tick just opened, so a later member joins it rather
   *  than racing the partial unique index for a second one. */
  remember(groupKey: string, notificationId: string): void {
    this.byKey.set(groupKey, notificationId);
  }

  // ── Which subnet each device folds into (a SUBNET AlertGroup) ──────────────
  //
  // The registry is read once per tick and only when a subnet group actually
  // has fires to place, so an install without one never pays the query. Asset
  // IPs are read for the devices being placed — the firing ones, which are
  // tens even in a storm, never the fleet.
  private subnets: { id: string; name: string; cidr: string }[] | null = null;
  private subnetOfAsset = new Map<string, FoldSpan | null>();

  async subnetsOf(assetIds: string[]): Promise<Map<string, FoldSpan | null>> {
    const missing = assetIds.filter((id) => id && !this.subnetOfAsset.has(id));
    if (missing.length) {
      if (!this.subnets) {
        this.subnets = await prisma.subnet.findMany({
          where: { status: { not: "deprecated" } },
          select: { id: true, name: true, cidr: true },
        });
      }
      const rows = await prisma.asset.findMany({ where: { id: { in: missing } }, select: { id: true, ipAddress: true } });
      const ipOf = new Map(rows.map((r) => [r.id, r.ipAddress]));
      for (const id of missing) {
        const ip = ipOf.get(id);
        const hit = ip ? mostSpecificContaining(this.subnets, `${ip}/32`) : null;
        this.subnetOfAsset.set(id, hit ? { kind: "subnet", id: hit.id, label: `${hit.name} (${hit.cidr})` } : null);
      }
    }
    return new Map(assetIds.map((id) => [id, this.subnetOfAsset.get(id) ?? null]));
  }

  // ── Which devices each AlertGroup GOVERNS ─────────────────────────────────
  //
  // A group may carry a scope of its own. It narrows where the FOLD applies —
  // never what a member watches — so on a device the group does not govern,
  // that member delivers on its own exactly as an ungrouped automation would.
  //
  // Resolved through `loadScopeAssetIds`, the documented server-side resolver,
  // rather than by matching rows in memory: it is the path that decorates
  // relation-backed leaves (`interfaceName`) before evaluating them, and an
  // undecorated row would silently read as "no interfaces". Cached per GROUP
  // per tick, so five member automations resolve it once between them.
  //
  // `null` means "governs everything" — no scope, or an unconstrained one —
  // which is what every group had before the column existed.
  private groupScopes = new Map<string, Set<string> | null>();

  async governedAssetIds(alertGroupId: string): Promise<Set<string> | null> {
    if (this.groupScopes.has(alertGroupId)) return this.groupScopes.get(alertGroupId)!;
    let governed: Set<string> | null = null;
    try {
      const g = await prisma.alertGroup.findUnique({ where: { id: alertGroupId }, select: { scope: true } });
      const scope = (g?.scope ?? null) as RuleScope | null;
      if (scope && !scopeIsUnconstrained(scope)) {
        // NOT monitoredOnly: the trigger gate (business rule 37) has already
        // decided what may fire. This asks only "does the group cover it".
        governed = new Set(await loadScopeAssetIds(scope));
      }
    } catch (err) {
      // A failed resolve must not silently un-group a fleet: fall back to
      // "governs everything" (the pre-scope behaviour) and SAY SO as an Event
      // rather than a log line. The alternative failure — treating it as
      // "governs nothing" — would scatter one folded alert back into one per
      // component and per automation, which reads as the feature breaking.
      governed = null;
      await logEvent({
        action: "notification.engine_error",
        actor: "system:notification-engine",
        level: "warning",
        message: "Alert group device filter could not be resolved — the group covered every device this tick",
        details: { alertGroupId, err: (err as Error)?.message },
      }).catch(() => {});
    }
    this.groupScopes.set(alertGroupId, governed);
    return governed;
  }
}

/** assetId → the live alert a contribution from this rule should join. */
async function liveAlertsByAsset(
  rule: DbRule,
  states: { state: string; assetId: string | null; notificationId: string | null }[],
  tickIndex: TickAlertIndex | null,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ruleGroupsByAsset(rule)) return out;
  if (!rule.alertGroupId) {
    // Its own alerts: free, off the snapshot the readings loop already loaded.
    for (const s of states) {
      if (s.state === "firing" && s.assetId && s.notificationId) out.set(s.assetId, s.notificationId);
    }
    return out;
  }
  // A group's alert may belong to another member automation, so the answer is
  // keyed by groupKey rather than by anything this rule can see.
  //
  // BOTH prefixes are collected: a member whose group does not govern a given
  // device keys that device's alert on itself, so the same automation can have
  // `grp:` alerts on some devices and `rule:` alerts on others at once.
  if (!tickIndex) return out;
  const byKey = await tickIndex.keysFor();
  const prefixes = [alertScopeOf(rule, true), alertScopeOf(rule, false)]
    .map((s) => `${s.scope}:${s.id}|`);
  for (const [key, id] of byKey) {
    for (const prefix of prefixes) {
      if (key.startsWith(prefix)) { out.set(key.slice(prefix.length), id); break; }
    }
  }
  return out;
}

/**
 * Does this rule's AlertGroup govern THIS device?
 *
 * True with no work at all when the rule has no group, or the group has no
 * scope — which is every group until someone narrows one, so the common path
 * costs nothing. False only when a scope exists and this device is outside it,
 * in which case the member delivers on its own.
 */
async function groupGovernsAsset(
  rule: DbRule,
  assetId: string,
  tickIndex: TickAlertIndex | null,
): Promise<boolean> {
  if (!rule.alertGroupId || !tickIndex) return true;
  const governed = await tickIndex.governedAssetIds(rule.alertGroupId);
  return governed === null || governed.has(assetId);
}

/** Turn an engine reading into the contribution stored on the alert. */
function memberOf(rule: DbRule, f: GroupFire, now: Date, span: FoldSpan | null = null): AlertMember {
  const r = f.reading;
  const own = r.dimLabel || r.dimKey;
  return {
    key: r.dimKey,
    // The LABEL, so the alert says "port12 (Indoor AP)" and nobody has to go
    // and look up which port that is. `dimension` on the row stays the KEY.
    //
    // On a subnet or automation fold the members are DEVICES, so the label
    // leads with the host — "plc-04", or "sw-02 — port12" for a per-component
    // trigger. An alert split per component names that component once, for
    // the whole alert, so its members are the bare host.
    label: span
      ? (own && !span.component ? `${r.hostname || r.assetId} — ${own}` : (r.hostname || r.assetId))
      : own,
    ruleId: rule.id,
    ruleName: rule.name,
    severity: f.severity,
    value: r.value === null || r.value === undefined
      ? undefined
      : typeof r.value === "number" ? round2(r.value) : String(r.value),
    joinedAt: now.toISOString(),
    ...(span
      ? {
        assetId: r.assetId,
        ...(span.kind === "subnet" ? { subnet: span.label } : {}),
        ...(span.kind === "group" ? { group: span.label } : {}),
        ...(span.component ? { component: span.component.label } : {}),
      }
      : {}),
  };
}

/**
 * The true size of a multi-device alert: its FIRING state rows plus this
 * tick's contributions, which are written to state only after the context is
 * built. Never the members snapshot, which stops at MAX_GROUP_MEMBERS.
 *
 * Two queries, both bounded by the alert's own contributions, and only on an
 * alert that spans devices — every other alert costs nothing.
 */
async function spanCounts(
  rule: DbRule,
  notificationId: string | null,
  fires: GroupFire[],
  /** A contribution releasing right now — still `firing` until the caller writes it. */
  excludeStateId?: string,
): Promise<SpanCounts> {
  const rows = notificationId
    ? await prisma.notificationRuleState.findMany({
      where: { notificationId, state: "firing", ...(excludeStateId ? { id: { not: excludeStateId } } : {}) },
      select: { ruleId: true, assetId: true, dimensionKey: true },
    })
    : [];
  return countSpan(rule, [
    ...rows.map((r) => ({ ruleId: r.ruleId, assetId: r.assetId, key: r.dimensionKey })),
    ...fires.map((f) => ({ ruleId: rule.id, assetId: f.reading.assetId, key: f.reading.dimKey })),
  ]);
}

/** spanCounts over an explicit list of contributions — the all-clear's, which
 *  are read off the members snapshot because no state row is firing by then. */
async function countSpan(
  rule: DbRule,
  all: { ruleId: string; assetId: string | null; key: string }[],
): Promise<SpanCounts> {
  const ruleIds = [...new Set(all.map((c) => c.ruleId))];
  const pathRules = new Set<string>(isPathMetric(ruleMetricOf(rule.trigger)) ? [rule.id] : []);
  // What each automation's condition says about a check — the default message
  // says it once when they all agree ("3 path checks are down").
  const phrases = new Set<string | null>(all.length ? [pathConditionPhrase(rule.trigger as never)] : []);
  const others = ruleIds.filter((id) => id !== rule.id);
  if (others.length) {
    const rs = await prisma.notificationRule.findMany({ where: { id: { in: others } }, select: { id: true, trigger: true } });
    for (const r of rs) {
      const t = r.trigger as unknown as Trigger;
      if (isPathMetric(ruleMetricOf(t))) pathRules.add(r.id);
      phrases.add(pathConditionPhrase(t as never));
    }
  }
  const path = all.filter((c) => pathRules.has(c.ruleId));
  const shared = phrases.size === 1 ? [...phrases][0] : null;
  return {
    devices: new Set(all.map((c) => c.assetId)).size,
    checks: new Set(path.map((c) => c.key)).size,
    automations: ruleIds.length,
    pathOnly: all.length > 0 && path.length === all.length,
    condition: shared ? { one: shared, many: pathConditionPhrase(rule.trigger as never, true)! } : null,
  };
}

/** The metric an asset_metric trigger watches, else null. */
function ruleMetricOf(trigger: Trigger | null | undefined): string | null {
  return trigger?.type === "asset_metric" ? trigger.metric : null;
}

/** The buffered contribution the primary member stands for — the reading the
 *  alert LEADS with ({value}, the email's charts). Matched on the device too
 *  when the member carries one, since a subnet fold's keys repeat per host. */
function leadFire(fires: GroupFire[], primary: AlertMember | null): GroupFire {
  return (primary && fires.find((f) => memberMatches(primary, primary.ruleId, f.reading.dimKey, f.reading.assetId)))
    ?? fires[0]!;
}

/**
 * Sort this tick's buffered contributions into the alerts they belong to.
 *
 * A device group (or an ungrouped rule) keeps one alert per device. A
 * DEVICE-AND-AUTOMATION group folds both ways at once: ONE alert for the whole
 * group, every device and every member automation in it. An
 * AUTOMATION group puts every device it governs into this automation's one
 * alert — one per PATH CHECK for a Path Monitor automation, whose components
 * are fleet-wide checks rather than parts of one device — and a SUBNET group
 * into the alert of the device's registry subnet. A device the group does not
 * govern, or (by subnet) one in no subnet, keeps its own.
 */
async function foldBuckets(rule: DbRule, buf: GroupBuffer, tickIndex: TickAlertIndex | null): Promise<FoldBucket[]> {
  const foldBy = rule.alertGroupId ? (rule.alertGroupFoldBy ?? "device") : "device";
  const bySubnet = foldBy === "subnet" && !!tickIndex;
  const subnets = bySubnet ? await tickIndex!.subnetsOf([...buf.keys()]) : null;
  const automation: FoldSpan | null = foldBy === "automation" ? { kind: "automation", id: rule.id, label: rule.name } : null;
  // Both folds at once: every device and every member automation in ONE alert,
  // the group's. Shared across automations through the group's key, as a
  // device group's per-device alert already is.
  const whole: FoldSpan | null = foldBy === "deviceAutomation" && rule.alertGroupId
    ? { kind: "group", id: rule.alertGroupId, label: rule.alertGroupName || rule.name }
    : null;
  // "This path check is failing from these hosts" is the alert a Path Monitor
  // automation watching every check means; one alert for ALL its checks would
  // fold unrelated outages together. A port, by contrast, is part of ONE
  // device — port2 on two switches is not one finding — so only path checks
  // split.
  const perComponent = !!automation && rule.trigger.type === "asset_metric" && isPathMetric(rule.trigger.metric);
  const out = new Map<string, FoldBucket>();
  for (const [assetId, fires] of buf) {
    if (!fires.length) continue;
    if (perComponent) {
      const governs = await groupGovernsAsset(rule, assetId, tickIndex);
      for (const f of fires) {
        const comp = { key: f.reading.dimKey, label: f.reading.dimLabel || f.reading.dimKey };
        const span: FoldSpan | null = governs ? { ...automation!, label: `${rule.name} — ${comp.label}`, component: comp } : null;
        const target = governs ? automationFoldTarget(rule.id, comp.key) : assetId;
        const k = `${governs ? "g" : "r"}|${target}`;
        const b = out.get(k);
        if (b) b.fires.push(f);
        else out.set(k, { target, governs, span, fires: [f] });
      }
      continue;
    }
    // Where this rule's grouped alerts live: its AlertGroup when it belongs to
    // one AND that group governs THIS device, else itself. The two scopes can
    // never collide in the partial unique index.
    //
    // The per-device test is what lets one set of automations serve several
    // groups — "Switch health — Ashfield" and "Switch health — Dock" over the
    // same checks, routed to different people. On a device no group governs,
    // the automation still folds its own components; it just does so alone.
    const governs = await groupGovernsAsset(rule, assetId, tickIndex);
    const span = !governs ? null : automation ?? whole ?? subnets?.get(assetId) ?? null;
    const target = !governs ? assetId
      : span?.kind === "subnet" ? subnetFoldTarget(span.id)
      : span?.kind === "automation" ? automationFoldTarget(rule.id)
      : span?.kind === "group" ? WHOLE_GROUP_FOLD_TARGET
      : assetId;
    const k = `${governs ? "g" : "r"}|${target}`;
    const b = out.get(k);
    if (b) b.fires.push(...fires);
    else out.set(k, { target, governs, span, fires: [...fires] });
  }
  return [...out.values()];
}

/**
 * Write this tick's buffered contributions: one alert per whatever the fold
 * makes it (foldBuckets), created or joined, with the sends recorded for the
 * end-of-tick drain.
 *
 * Ordering matters at the call site — this must land its state rows BEFORE the
 * custom-reset pass, which re-reads firing rows from the database rather than
 * from the pre-loop snapshot.
 */
async function flushGroupFires(
  rule: DbRule,
  buf: GroupBuffer,
  liveByAsset: Map<string, string>,
  now: Date,
  pending: PendingSends,
  tickIndex: TickAlertIndex | null,
): Promise<void> {
  for (const bucket of await foldBuckets(rule, buf, tickIndex)) {
    const live = liveByAsset.get(bucket.target);
    const joined = live ? await joinGroupAlert(rule, live, bucket.fires, now, pending, bucket.span) : false;
    if (!joined) await createGroupAlert(rule, bucket, now, pending, liveByAsset, tickIndex);
  }
}

/** Open a new grouped alert for one fold bucket. */
async function createGroupAlert(
  rule: DbRule,
  bucket: FoldBucket,
  now: Date,
  pending: PendingSends,
  liveByAsset: Map<string, string>,
  tickIndex: TickAlertIndex | null,
): Promise<void> {
  const { fires, governs, span, target } = bucket;
  const members = mergeMembers([], fires.map((f) => memberOf(rule, f, now, span)), now);
  const severity = groupSeverity(members, rule.severity);
  const primary = primaryMember(members);
  // The contribution the alert LEADS with — its reading is what {value} and
  // the email's charts are about. On a multi-device fold its device is the alert's
  // `assetId`: the alert has to point somewhere, and the device that leads it
  // is the one its charts already describe.
  const lead = leadFire(fires, primary);
  const assetId = lead.reading.assetId;
  const counts = span ? await spanCounts(rule, null, fires) : null;
  const ctx = await buildGroupContext(rule, lead, members, severity, now, counts);
  const scope = alertScopeOf(rule, governs);
  const groupKey = groupKeyOf(scope.scope, scope.id, target);
  // The first send waits one polling interval of the reading that opened the
  // alert, so whatever goes down with it is in the first email (rule 75).
  // The same interval then paces its updates (releaseDueGroupSends).
  const sendIntervalSec = await firstSendHoldSec(rule, lead.reading);
  const firstSendDueAt = new Date(now.getTime() + sendIntervalSec * 1000);

  let notif: { id: string };
  try {
    notif = await prisma.notification.create({
      data: {
        ruleId: rule.id,
        assetId: assetId || null,
        firstSendDueAt,
        sendIntervalSec,
        // A subnet (or automation) fold is about the subnet (or automation), so
        // that is what every alert list names it as; `assetId` still points at
        // the leading device.
        assetHostname: span ? span.label : lead.reading.hostname,
        severity,
        message: ctx["message"] ?? "",
        regionTags: regionSnapshot(lead.reading.tags),
        dimension: primary?.key || null,
        metric: rule.trigger.type === "asset_metric" || rule.trigger.type === "host_metric"
          ? rule.trigger.metric
          : rule.trigger.type === "asset_state" ? rule.trigger.field : null,
        groupKey,
        // The group owns this alert's DELIVERY from here on — its recipients,
        // escalation chain, reminder cadence and ack-note policy, resolved at
        // delivery time through alertOwnerOf. `ruleId` above stays set to the
        // automation that OPENED it regardless (the worst contribution is what
        // `dimension` follows; provenance that moved mid-life would be worse):
        // a null-ruleId alert cannot escalate, is invisible to the NOC's
        // relevance pills and has no name.
        //
        // Stamped ONLY when the group governs this device. An alert keyed
        // `rule:` because the group's scope excluded the device must not then
        // be DELIVERED by that group — it would fold alone and still page the
        // group's recipients, which is the half-applied version of the setting
        // and the one nobody would predict from the screen.
        alertGroupId: governs ? (rule.alertGroupId ?? null) : null,
        members: members as unknown as Prisma.InputJsonValue,
        dimensionCount: activeMembers(members).length,
        // Always stored here: the held first send is built from it.
        templateCtx: ctx as any,
      },
      select: { id: true },
    });
  } catch (err: any) {
    // The partial unique index refused a second LIVE row for this group key.
    // Something else opened the alert between our snapshot and this write — an
    // overlapping tick, a retried job. Join it rather than losing the fire.
    if (err?.code !== "P2002") throw err;
    const existing = await prisma.notification.findFirst({ where: { groupKey, cleared: false }, select: { id: true } });
    if (!existing) throw err;
    liveByAsset.set(target, existing.id);
    await joinGroupAlert(rule, existing.id, fires, now, pending, span);
    return;
  }

  liveByAsset.set(target, notif.id);
  // Remember it TICK-wide too, so a later member automation of the same group
  // joins this alert instead of racing the unique index for a second one.
  tickIndex?.remember(groupKey, notif.id);
  await upsertGroupStates(rule, fires, notif.id, now);
  // No send recorded: the alert is live in the app from now, and its first
  // message goes when the hold ends (releaseDueGroupSends), naming whatever
  // has joined by then.

  // Every fire is on the record (business rule 146) — no action gates it.
  {
    await logEvent({
      action: "notification.triggered",
      resourceType: "notification",
      resourceId: notif.id,
      resourceName: rule.name,
      actor: "system:notification-engine",
      level: severityLevel(severity),
      message: ctx["message"] ?? "",
      details: {
        ruleId: rule.id,
        assetId: assetId || null,
        dimension: primary?.key ?? null,
        severity,
        grouped: true,
        members: members.map((m) => (m.assetId ? m.label : m.key)),
        ...(span ? { [span.kind]: span.label } : {}),
      },
    });
  }
}

/**
 * Add contributions to an alert that is already up.
 *
 * Returns false when the alert turned out to be gone, which is not an edge
 * case: `clearNotifications` (an operator clicking Clear) deliberately does NOT
 * release the state rows, so the very first manual clear of a grouped alert
 * leaves this function looking at a cleared row. The caller then creates a new
 * alert, which is the honest answer — the operator ended that episode.
 */
async function joinGroupAlert(
  rule: DbRule,
  notificationId: string,
  fires: GroupFire[],
  now: Date,
  pending: PendingSends,
  /** Set when this alert holds several devices (a subnet or automation fold)
   *  — its members are devices. */
  span: FoldSpan | null = null,
): Promise<boolean> {
  const row = await prisma.notification.findFirst({
    where: { id: notificationId, cleared: false },
    select: {
      id: true, members: true, severity: true, acknowledged: true, acknowledgedBy: true, acknowledgeNote: true,
      firstSendDueAt: true, firstSentAt: true, sendIntervalSec: true, pendingChanges: true,
    },
  });
  if (!row) return false;
  const held = firstSendHeld(row);
  // Past its first send, an alert opened with a measured interval (every one
  // since the update cadence landed) collects its changes for the next paced
  // update instead of emailing now. One opened before keeps sending at once.
  const paced = !held && row.sendIntervalSec != null;

  const prev = (row.members ?? []) as unknown as AlertMember[];
  const joining = fires.map((f) => memberOf(rule, f, now, span));
  // Before the merge, which clears `leftAt` — the only trace of a component
  // that recovered and has now faulted again.
  const changes = classifyGroupChanges(prev, joining, now);
  const members = mergeMembers(prev, joining, now);
  const severity = groupSeverity(members, rule.severity);
  const primary = primaryMember(members);
  const lead = leadFire(fires, primary);
  const counts = span ? await spanCounts(rule, notificationId, fires) : null;
  const ctx = await buildGroupContext(rule, lead, members, severity, now, counts);

  // A contribution arriving after someone acknowledged RE-OPENS the alert:
  // acknowledging "3 ports faulted" is not acknowledging "now 9 ports". The
  // columns are cleared and the escalation/reminder clocks restart, which is
  // the whole point of re-opening; the acknowledgement itself is not lost,
  // because the Event below records who made it and what they said.
  const reopening = row.acknowledged;
  const queued = paced ? queueGroupChanges(row.pendingChanges, changes, reopening ? (row.acknowledgedBy ?? "") : undefined) : null;

  const res = await prisma.notification.updateMany({
    where: { id: notificationId, cleared: false },
    data: {
      members: members as unknown as Prisma.InputJsonValue,
      dimensionCount: activeMembers(members).length,
      severity,
      message: ctx["message"] ?? "",
      dimension: primary?.key || null,
      // Held or paced, the next email is built from this stored context.
      ...(groupWantsContext(rule) || held || paced ? { templateCtx: ctx as any } : {}),
      ...(queued ? { pendingChanges: queued as unknown as Prisma.InputJsonValue } : {}),
      ...(reopening
        ? { acknowledged: false, acknowledgedBy: null, acknowledgedAt: null, acknowledgeNote: null, acknowledgedVia: Prisma.DbNull, escalationState: Prisma.DbNull }
        : {}),
    },
  });
  // Lost a race with a clear between the read and the write — treat it as gone.
  if (res.count === 0) return false;

  await upsertGroupStates(rule, fires, notificationId, now);
  // One send per alert per tick: everything that joined folds into one message
  // naming the whole set. A "fire" already recorded for this alert stays a
  // fire — the contributions simply ride it, with no second message.
  //
  // An alert still HOLDING its first send owes nobody an update: the joiners
  // are simply in the first message when the hold ends (releaseDueGroupSends).
  // A PACED one has queued its changes above; the next update names them.
  const existing = pending.get(notificationId);
  if (!held && !paced) pending.set(notificationId, {
    kind: existing?.kind ?? "growth",
    notificationId,
    rule,
    reading: lead.reading,
    ctx,
    actions: lead.actions,
    severity,
    count: activeMembers(members).length,
    // Accumulated, so two member automations of one AlertGroup joining in the
    // same tick both make the one update's "what changed". A fire recorded
    // this tick needs none — the contributions simply ride it.
    changes: [...(existing?.changes ?? []), ...changes],
    reopenedFrom: reopening ? (row.acknowledgedBy ?? "") : existing?.reopenedFrom,
  });

  await logEvent({
    action: reopening ? "notification.reopened" : "notification.member_joined",
    resourceType: "notification",
    resourceId: notificationId,
    resourceName: rule.name,
    actor: "system:notification-engine",
    level: severityLevel(severity),
    message: reopening
      ? `${rule.name}: ${joining.map((m) => m.label).join(", ")} joined after ${row.acknowledgedBy ?? "someone"} acknowledged it`
      : `${rule.name}: ${joining.map((m) => m.label).join(", ")} joined this alert`,
    details: {
      ruleId: rule.id,
      assetId: lead.reading.assetId || null,
      joined: span ? joining.map((m) => m.label) : fires.map((f) => f.reading.dimKey),
      severity,
      ...(reopening
        ? { priorAcknowledgedBy: row.acknowledgedBy, priorAcknowledgeNote: row.acknowledgeNote }
        : {}),
    },
  });
  return true;
}

/** Point every buffered contribution's state row at the alert. */
async function upsertGroupStates(rule: DbRule, fires: GroupFire[], notificationId: string, now: Date): Promise<void> {
  for (const f of fires) {
    await prisma.notificationRuleState.upsert({
      where: { ruleId_assetId_dimensionKey: { ruleId: rule.id, assetId: f.reading.assetId, dimensionKey: f.reading.dimKey } },
      create: {
        ruleId: rule.id, assetId: f.reading.assetId, dimensionKey: f.reading.dimKey,
        state: "firing", firedAt: now, lastValue: f.lastValue, notificationId,
        firingSeverity: f.severity, bandMetSince: metSinceJson(f.bandMetSince),
      },
      update: {
        state: "firing", firedAt: now, lastValue: f.lastValue, notificationId,
        conditionMetSince: null, recoveredSince: null,
        firingSeverity: f.severity, bandMetSince: metSinceJson(f.bandMetSince),
      },
    });
  }
}

/** The template context for a grouped alert: the lead contribution's reading,
 *  with the member list folded over the dimension tokens. */
async function buildGroupContext(
  rule: DbRule,
  lead: GroupFire,
  members: AlertMember[],
  severity: string,
  now: Date,
  /** Set on an alert that spans devices (spanCounts). */
  counts: SpanCounts | null = null,
): Promise<Record<string, string>> {
  const detail = groupWantsAssetDetail(rule) && lead.reading.assetId ? await assetDetail(lead.reading.assetId) : null;
  const parts = readingContextParts(rule, lead.reading, now, undefined, members, counts);
  parts.severity = severity;
  applyFollowUpPolicy(parts, rule, severity);
  const ctx = buildTemplateContext({ ...parts, assetDetail: detail });
  await applySensorUnitToSummary(rule, lead.reading, ctx);
  ctx["message"] = renderMessage(rule, lead.reading, ctx, members, counts);
  return ctx;
}

/**
 * Drain the tick's sends — one fan-out per alert, with the final member set.
 *
 * Deliberately outside any transaction: executeActions does its own writes and
 * outbound work, and holding a pooled connection across the fan-out is how a
 * storm tick starves everything else.
 */
/** Did this alert end (or is it ending) without its first message ever going
 *  out? Asked on a clear, so one primary-key read per recovery. Read whether or
 *  not the row is already cleared: the clear may have been written first. */
async function neverAnnounced(notificationId: string): Promise<boolean> {
  const row = await prisma.notification.findUnique({
    where: { id: notificationId },
    select: { firstSendDueAt: true, firstSentAt: true },
  });
  return !!row && firstSendHeld(row);
}

/** Is this grouped alert still waiting to send its first message? */
function firstSendHeld(row: { firstSendDueAt?: Date | null; firstSentAt?: Date | null }): boolean {
  return !!row.firstSendDueAt && !row.firstSentAt;
}

/** The engine tick (evaluateNotificationRules) — the hold used when a
 *  reading's own cadence cannot be resolved. */
const FIRST_SEND_HOLD_FALLBACK_SEC = 60;

/**
 * How long a newly opened grouped alert holds its first send: ONE polling
 * interval of the reading that opened it (business rule 75), so another device
 * or automation failing on the next poll joins the first email instead of
 * arriving as an update a minute later. A path check's interval is the
 * check's own; everything else is the device's stream cadence.
 *
 * The hold is added on top of the automation's own "for N polls" — an
 * automation waiting 3 polls of a 5-minute check opens its alert at 15
 * minutes and sends at 20.
 */
async function firstSendHoldSec(rule: DbRule, reading: Reading): Promise<number> {
  const t = rule.trigger;
  const metric = t.type === "asset_metric" || t.type === "host_metric" ? t.metric
    : t.type === "asset_state" ? t.field
    : null;
  const sec = await resolveAssetCadenceSec(reading.assetId || null, metric, reading.dimKey || null);
  return sec && sec > 0 ? sec : FIRST_SEND_HOLD_FALLBACK_SEC;
}

/**
 * Send the first message of every grouped alert whose hold has ended.
 *
 * Runs once per engine pass, before the drain, so a release and this tick's
 * sends go out together. The message is built from the alert AS IT STANDS —
 * its stored template context, members, severity and message, all kept current
 * by every join while it was held — and the actions are the band of its
 * current severity, which is what a fire at this severity would have used.
 * The group (when one governs the alert) still swaps in its own actions at the
 * drain, as for any fire.
 *
 * THEN the paced updates (business rule 75): every alert past its first send
 * that has changes queued in `pendingChanges` — devices or components that
 * joined, recovered or came back — and whose `nextUpdateDueAt` has passed gets
 * ONE [UPDATED] send naming them all, and its next update moves a whole
 * interval on. So however many hosts come and go, the reader gets at most one
 * email per polling interval of the reading that opened the alert.
 *
 * Two indexed queries (the partial indexes on held and on due rows); nothing
 * to do on a tick where no grouped alert is due, which is almost every tick.
 */
async function releaseDueGroupSends(rulesById: Map<string, DbRule>, pending: PendingSends, now: Date): Promise<void> {
  const select = {
    id: true, ruleId: true, assetId: true, assetHostname: true, regionTags: true,
    dimension: true, severity: true, templateCtx: true, members: true,
    firstSendDueAt: true, firstSentAt: true, sendIntervalSec: true, pendingChanges: true, nextUpdateDueAt: true,
  } as const;
  const readingOf = (n: { assetId: string | null; assetHostname: string | null; regionTags: string[] | null; dimension: string | null }): Reading => ({
    assetId: n.assetId ?? "",
    hostname: n.assetHostname,
    // regionTags is the stripped snapshot; enqueueAlertActions strips again.
    tags: (n.regionTags ?? []).map((t) => REGION_TAG_PREFIX + t),
    dimKey: n.dimension ?? "",
    dimLabel: "",
    value: null,
  });
  const nextUpdate = (intervalSec: number | null) =>
    intervalSec != null ? new Date(now.getTime() + intervalSec * 1000) : null;

  const due = await prisma.notification.findMany({
    where: { cleared: false, firstSentAt: null, firstSendDueAt: { not: null, lte: now } },
    select,
  });
  for (const n of due) {
    if (!firstSendHeld(n) || n.firstSendDueAt!.getTime() > now.getTime()) continue;
    // Stamped first, and only if still held: an overlapping pass must not send
    // twice. The first update may follow one interval after this send.
    const claimed = await prisma.notification.updateMany({
      where: { id: n.id, cleared: false, firstSentAt: null },
      data: { firstSentAt: now, nextUpdateDueAt: nextUpdate(n.sendIntervalSec), pendingChanges: Prisma.DbNull },
    });
    if (claimed.count === 0) continue;
    const rule = n.ruleId ? rulesById.get(n.ruleId) : undefined;
    // The automation was disabled or deleted while the alert waited. Nothing
    // left to say it through; the alert itself stays as the record.
    if (!rule) continue;
    const ctx = (n.templateCtx ?? {}) as Record<string, string>;
    const members = (n.members ?? []) as unknown as AlertMember[];
    const reading = readingOf(n);
    pending.set(n.id, {
      kind: "fire",
      notificationId: n.id,
      rule,
      reading,
      ctx,
      actions: tierForSeverity(rule, n.severity).actions,
      severity: n.severity,
      count: activeMembers(members).length,
    });
    await logEvent({
      action: "notification.first_send_released",
      resourceType: "notification",
      resourceId: n.id,
      resourceName: rule.name,
      actor: "system:notification-engine",
      level: "info",
      message: `${rule.name}: first notification sent after the grouping hold — ${activeMembers(members).length} affected`,
      details: { ruleId: rule.id, members: activeMembers(members).map((m) => m.label) },
    });
  }

  const updates = await prisma.notification.findMany({
    where: {
      cleared: false,
      firstSentAt: { not: null },
      pendingChanges: { not: Prisma.DbNull },
      OR: [{ nextUpdateDueAt: null }, { nextUpdateDueAt: { lte: now } }],
    },
    select,
  });
  for (const n of updates) {
    // A send this pass already owns the alert (its first release just above).
    if (pending.has(n.id)) continue;
    const queued = n.pendingChanges as unknown as PendingGroupChanges | null;
    // Claimed by clearing the queue: an overlapping pass sees nothing to send.
    const claimed = await prisma.notification.updateMany({
      where: { id: n.id, cleared: false, pendingChanges: { not: Prisma.DbNull } },
      data: { pendingChanges: Prisma.DbNull, nextUpdateDueAt: nextUpdate(n.sendIntervalSec) },
    });
    if (claimed.count === 0) continue;
    const rule = n.ruleId ? rulesById.get(n.ruleId) : undefined;
    if (!rule || !queued?.changes?.length) continue;
    const members = (n.members ?? []) as unknown as AlertMember[];
    pending.set(n.id, {
      kind: "growth",
      notificationId: n.id,
      rule,
      reading: readingOf(n),
      ctx: (n.templateCtx ?? {}) as Record<string, string>,
      actions: tierForSeverity(rule, n.severity).actions,
      severity: n.severity,
      count: activeMembers(members).length,
      changes: queued.changes,
      ...(queued.reopenedFrom !== undefined ? { reopenedFrom: queued.reopenedFrom } : {}),
    });
  }
}

async function drainPendingSends(pending: PendingSends): Promise<void> {
  // Business rule 75: a governed alert FIRES through its group, exactly as it
  // later escalates, reminds and resets through it. Without this the first
  // message went out on the member automation's own actions — and a member
  // with no notify action of its own (the normal shape inside a group) sent
  // nothing at all. One lookup for the pass, over only the grouped rules' sends.
  const grouped = [...pending.values()].filter((s) => s.rule.alertGroupId).map((s) => s.notificationId);
  const owners = await groupOwnersOf(grouped);
  for (const s of pending.values()) {
    const owner = owners.get(s.notificationId) ?? null;
    // An update says what changed. Applied to a COPY: `s.ctx` is the object
    // joinGroupAlert stored as the alert's templateCtx, which reminders and
    // escalations replay, and they must not repeat this update as news.
    const change = s.kind === "growth"
      ? describeGroupChanges(s.changes ?? [], s.reopenedFrom !== undefined ? { reopenedFrom: s.reopenedFrom } : {})
      : null;
    const ctx = change ? { ...s.ctx, "alert.change": change.sentence } : s.ctx;
    await enqueueAlertActions(
      s.notificationId, owner ? ownerActions(owner) : s.actions, ctx, s.rule, s.reading,
      s.kind === "growth" ? { growth: true, count: s.count, ...(change ? { change: change.subjectTag } : {}) } : undefined,
      owner,
    );
  }
}

async function fire(
  rule: DbRule,
  reading: Reading,
  lastValue: number | null,
  now: Date,
  composite?: CompositeFireInfo,
  opts?: { severity?: string; actions?: AutomationAction[]; group?: GroupBuffer },
  /** Per-tier met-since runs to carry onto the firing row (banded rules). */
  bandMetSince?: Record<string, number> | null,
): Promise<void> {
  // Respect cooldown: if this (rule,asset,dim) fired within cooldownSec, skip.
  const existing = await prisma.notificationRuleState.findUnique({
    where: { ruleId_assetId_dimensionKey: { ruleId: rule.id, assetId: reading.assetId, dimensionKey: reading.dimKey } },
  });
  if (rule.cooldownSec && existing?.firedAt && now.getTime() - existing.firedAt.getTime() < rule.cooldownSec * 1000) {
    return;
  }
  // GROUPED (business rule 75): buffer the contribution and let
  // flushGroupFires do every write once it can see all of this tick's.
  //
  // The cooldown check above stays here deliberately — it is per (rule, asset,
  // dimension) suppression, i.e. about this one contribution, and remains
  // exactly as honest under grouping as it was before.
  //
  // Nothing is written here on purpose. Upserting the state row now would park
  // it `firing` with a null notificationId until the flush, and a row in that
  // shape is unreachable by every recovery path there is.
  if (opts?.group) {
    const forAsset = opts.group.get(reading.assetId) ?? [];
    forAsset.push({ reading, lastValue, severity: opts.severity ?? rule.severity, actions: opts.actions ?? rule.actions, bandMetSince: bandMetSince ?? null });
    opts.group.set(reading.assetId, forAsset);
    return;
  }
  const severity = opts?.severity ?? rule.severity;
  const actions = opts?.actions ?? rule.actions;
  // Fires are transition-guarded (rare), so the per-fire asset-detail lookup
  // is negligible even at 2000 assets — the hot evaluate path stays on the
  // tight SCOPE_SELECT.
  const detail = ruleWantsAssetDetail(rule) && reading.assetId ? await assetDetail(reading.assetId) : null;
  const parts = readingContextParts(rule, reading, now, composite);
  parts.severity = severity; // band-resolved severity for the {severity} token
  // What happens if nobody acts. Resolved for the BAND-RESOLVED severity
  // above, not rule.severity, because a band declares its own escalation
  // chain — a critical alert must not advertise the warning tier's.
  applyFollowUpPolicy(parts, rule, severity);
  // Business rule 78 — a dependency reading names who silenced the device.
  // The walk is bounded and memoized per tick; a failed read still lets the
  // alert out, worded without a name, because "your PLC is dependency down"
  // beats silence even when the switch cannot be named.
  let blame: Awaited<ReturnType<typeof resolveDependencyBlame>> = null;
  if (reading.dependencyDown && reading.assetId) {
    blame = await resolveDependencyBlame(reading.assetId, _blameCache);
    const rootIsUpstream = !blame || blame.rootCause.id === blame.upstream.id;
    parts.dependency = {
      upstream: blame?.upstream.hostname ?? blame?.upstream.id ?? null,
      rootCause: rootIsUpstream ? null : (blame!.rootCause.hostname ?? blame!.rootCause.id),
      reason: blame?.rootCause.reason ?? null,
    };
    // The headline is the dependency, not "Monitor status is down": the
    // device's own probe did not decide this alert.
    parts.triggerSummary = dependencyTriggerSummary(parts.dependency);
  }
  const ctx = buildTemplateContext({ ...parts, assetDetail: detail });
  // State a sensor reading in the install's display unit, so the sentence
  // agrees with the chart drawn underneath it in the email.
  await applySensorUnitToSummary(rule, reading, ctx);
  const message = renderMessage(rule, reading, ctx);
  ctx["message"] = message;
  // Business rule 78a — a dependency-down alert raised after its root cause's
  // own down alert was acknowledged is born acknowledged, with that note. It
  // still DELIVERS (the plant still needs telling); the acknowledgement is
  // what keeps its reminders and acknowledge-stopped escalation quiet.
  const rootCauseId = reading.dependencyDown ? inheritableRootCauseId(blame) : null;
  // Business rule 78b — a plain down alert on a device whose outage another
  // down automation's alert already acknowledged (a down automation created
  // mid-outage, one whose hold finished later) is born acknowledged too, so a
  // new automation never makes an owned outage read as unowned again. Like
  // 78a it still delivers; the acknowledgement keeps reminders and
  // acknowledge-stopped escalation quiet.
  const sameAssetDown = !reading.dependencyDown && !!reading.assetId && isDownDetectionTrigger(rule.trigger);
  const inheritedAck: InheritedAck | null = rootCauseId
    ? await rootCauseAckFor(rootCauseId)
    : sameAssetDown ? await sameAssetDownAckFor(reading.assetId, rule.id) : null;
  const notif = await prisma.notification.create({
    data: {
      ruleId: rule.id,
      assetId: reading.assetId || null,
      assetHostname: reading.hostname,
      severity,
      message,
      regionTags: regionSnapshot(reading.tags),
      // The dimension this alert is ABOUT — the same key the state row uses.
      // For a hardware-sensor automation that's the bare sensor name, which is
      // what lets the alert email chart THAT sensor at delivery time, long
      // after this reading is gone. "" for whole-device and composite fires.
      dimension: reading.dimKey || null,
      // Which metric fired — the email leads with the chart that explains THIS
      // alert (alertChartService.chartTokenForMetric).
      metric: rule.trigger.type === "asset_metric" || rule.trigger.type === "host_metric"
        ? rule.trigger.metric
        // A state alert fires on a FIELD; same column, same purpose — it is
        // what the email leads with (monitorStatus → the probe history).
        : rule.trigger.type === "asset_state" ? rule.trigger.field : null,
      ...(ruleWantsContext(rule) ? { templateCtx: ctx as any } : {}),
      // Business rule 78 — the flavour, and who silenced it, on the row itself
      // (the sweep, the handoff and the badge all read it; none can read text).
      ...(reading.dependencyDown ? {
        dependencyDown: true,
        dependencyBlame: {
          upstream: blame ? { id: blame.upstream.id, hostname: blame.upstream.hostname } : null,
          rootCause: blame ? { id: blame.rootCause.id, hostname: blame.rootCause.hostname, reason: blame.rootCause.reason } : null,
          // Every device between them, upstream first — what the email's
          // dependency-path diagram draws (alertDependencyPathService), so the
          // picture agrees with the sentence written here even hours later.
          chain: blame ? blame.chain.map((n) => ({ id: n.id, hostname: n.hostname, reason: n.reason })) : [],
          hops: blame?.hops ?? 0,
          truncated: blame?.truncated ?? false,
          ownStatus: reading.ownMonitorStatus ?? null,
        } as Prisma.InputJsonValue,
      } : {}),
      ...(inheritedAck ? inheritedAckData(inheritedAck, now) : {}),
    },
  });
  await prisma.notificationRuleState.upsert({
    where: { ruleId_assetId_dimensionKey: { ruleId: rule.id, assetId: reading.assetId, dimensionKey: reading.dimKey } },
    create: { ruleId: rule.id, assetId: reading.assetId, dimensionKey: reading.dimKey, state: "firing", firedAt: now, lastValue, notificationId: notif.id, firingSeverity: severity, bandMetSince: metSinceJson(bandMetSince) },
    update: { state: "firing", firedAt: now, lastValue, notificationId: notif.id, conditionMetSince: null, recoveredSince: null, firingSeverity: severity, bandMetSince: metSinceJson(bandMetSince) },
  });
  await enqueueAlertActions(notif.id, actions, ctx, rule, reading);
  // Every fire is on the record (business rule 146): the audit Event is the
  // engine's own, as the escalation and end Events are — no action gates it.
  // (An event/change automation's alerts come from the event tail, which
  // writes none: one would feed its own trigger.)
  {
    await logEvent({
      action: "notification.triggered",
      resourceType: "notification",
      resourceId: notif.id,
      resourceName: rule.name,
      actor: "system:notification-engine",
      level: severityLevel(severity),
      message: notif.message,
      details: {
        ruleId: rule.id, assetId: reading.assetId || null, dimension: reading.dimKey, severity,
        ...(reading.dependencyDown ? {
          dependencyDown: true,
          upstreamAssetId: blame?.upstream.id ?? null,
          rootCauseAssetId: blame?.rootCause.id ?? null,
        } : {}),
      },
    });
  }
  // An acknowledgement nobody typed on THIS row is still an acknowledgement on
  // the record — unconditionally, not as a removable action.
  if (inheritedAck) {
    await logEvent({
      action: "notification.acknowledged",
      resourceType: "notification",
      resourceId: notif.id,
      resourceName: rule.name,
      actor: "system:notification-engine",
      message: rootCauseId
        ? `${reading.hostname ?? "Device"}: dependency-down alert raised acknowledged — its root cause ${inheritedAck.hostname ?? inheritedAck.assetId} was already acknowledged${inheritedAck.acknowledgedBy ? ` by ${inheritedAck.acknowledgedBy}` : ""}`
        : `${reading.hostname ?? "Device"}: down alert raised acknowledged — this outage was already acknowledged${inheritedAck.acknowledgedBy ? ` by ${inheritedAck.acknowledgedBy}` : ""} on another automation's alert`,
      details: { ids: [notif.id], count: 1, hasNote: !!inheritedAck.acknowledgeNote, inheritedFrom: [inheritedAck.notificationId] },
    });
  }
}

/** A firing alert crossed into a different band. Update its severity + message,
 *  re-notify per policy (increase always if onIncrease; decrease if onDecrease),
 *  and reset the escalation timer so the new band's escalation starts fresh. */
async function applyBandTransition(
  rule: DbRule,
  reading: Reading,
  st: { id: string; notificationId: string | null; firingSeverity: string | null; dimensionKey?: string },
  newSeverity: string,
  now: Date,
  /** Per-tier met-since runs as of this tick (banded rules). */
  bandMetSince?: Record<string, number> | null,
): Promise<void> {
  const prevRank = severityRank(st.firingSeverity ?? rule.severity);
  const increased = severityRank(newSeverity) > prevRank;
  const policy = bandNotifyOf(rule);
  const tier = tierForSeverity(rule, newSeverity);

  // GROUPED ALERTS (business rule 75). A band change belongs to ONE
  // contribution; the alert carries the worst of all of them. So the member
  // half below always runs, and the alert is only rewritten — and only
  // re-notified, and its escalation clock only restarted — when the GROUP's
  // severity actually moved. Without the split, one port flapping between two
  // bands would restart the paging clock for the other seven every time.
  if (ruleGroupsByAsset(rule) && st.notificationId) {
    await prisma.notificationRuleState.update({
      where: { id: st.id },
      data: {
        firingSeverity: newSeverity,
        lastValue: typeof reading.value === "number" ? reading.value : null,
        recoveredSince: null,
        ...(bandMetSince !== undefined ? { bandMetSince: metSinceJson(bandMetSince) } : {}),
      },
    });
    await reconcileGroupSeverity(rule, reading, st.notificationId, st.dimensionKey ?? reading.dimKey, newSeverity, now, policy);
    return;
  }

  const detail = ruleWantsAssetDetail(rule) && reading.assetId ? await assetDetail(reading.assetId) : null;
  const parts = readingContextParts(rule, reading, now);
  parts.severity = newSeverity;
  applyFollowUpPolicy(parts, rule, newSeverity);
  const ctx = buildTemplateContext({ ...parts, assetDetail: detail });
  // State a sensor reading in the install's display unit, so the sentence
  // agrees with the chart drawn underneath it in the email.
  await applySensorUnitToSummary(rule, reading, ctx);
  const message = renderMessage(rule, reading, ctx);
  ctx["message"] = message;

  // Update the live alert in place (one alert per asset). Reset the escalation
  // progress and stamp bandSince so the new band's escalation timers restart
  // from band-entry (the sweep measures tier delays from bandSince ?? triggeredAt).
  if (st.notificationId) {
    await prisma.notification.updateMany({
      where: { id: st.notificationId, cleared: false },
      data: { severity: newSeverity, message, escalationState: { tiers: {}, bandSince: now.toISOString() } as any, ...(ruleWantsContext(rule) ? { templateCtx: ctx as any } : {}) },
    });
  }
  await prisma.notificationRuleState.update({
    where: { id: st.id },
    data: {
      firingSeverity: newSeverity,
      lastValue: typeof reading.value === "number" ? reading.value : null,
      recoveredSince: null,
      ...(bandMetSince !== undefined ? { bandMetSince: metSinceJson(bandMetSince) } : {}),
    },
  });

  if ((increased && policy.onIncrease) || (!increased && policy.onDecrease)) {
    if (st.notificationId) await enqueueAlertActions(st.notificationId, tier.actions, ctx, rule, reading);
    await logEvent({
      action: increased ? "notification.escalated" : "notification.deescalated",
      resourceType: "notification",
      resourceId: st.notificationId ?? undefined,
      resourceName: rule.name,
      actor: "system:notification-engine",
      level: severityLevel(newSeverity),
      message,
      details: { ruleId: rule.id, assetId: reading.assetId || null, dimension: reading.dimKey, severity: newSeverity, from: st.firingSeverity },
    }).catch(() => {});
  }
}

/**
 * Keep a live memory-forecast alert's countdown current. The alert fires once,
 * but "Days until Serious: 6" is a statement about TODAY — while the trend
 * holds, tomorrow it is 5, and a reminder, the in-app card and the alert list
 * must say so. Nothing else on a steadily-firing alert changes, so the engine's
 * ordinary "already active; suppress" path left the fire-time number in place
 * for the life of the alert.
 *
 * In place, like a band change, but QUIET: no re-notify, no escalation reset, no
 * Event (nothing about the alert changed state). One `findMany` over the
 * forecast rule's live alerts per tick, and a rebuild + write only for an
 * alert whose level or whole-day count actually moved, which is about once
 * a day per alert. Grouped alerts (business rule 75) are left to their own
 * member bookkeeping and keep the fire-time countdown.
 */
async function refreshForecastCountdowns(
  rule: DbRule,
  live: Array<{ st: { id: string; notificationId: string | null; firingSeverity: string | null }; reading: Reading }>,
  now: Date,
): Promise<void> {
  if (rule.trigger.type !== "asset_metric") return;
  const ids = live.map((l) => l.st.notificationId).filter((x): x is string => !!x);
  if (!ids.length) return;
  const rows = await prisma.notification.findMany({
    where: { id: { in: ids }, cleared: false, groupKey: null },
    select: { id: true, severity: true, message: true, templateCtx: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const levels = forecastLevelsOf(rule.trigger, rule.severity, rule.severityBands);
  for (const { st, reading } of live) {
    const notif = st.notificationId ? byId.get(st.notificationId) : undefined;
    if (!notif || !reading.forecast) continue;
    const stored = (notif.templateCtx ?? null) as Record<string, string> | null;
    if (!forecastCountdownMoved(stored, { ...reading.forecast, levels }, notif.severity)) continue;
    const detail = ruleWantsAssetDetail(rule) && reading.assetId ? await assetDetail(reading.assetId) : null;
    const parts = readingContextParts(rule, reading, now);
    parts.severity = notif.severity;
    applyFollowUpPolicy(parts, rule, notif.severity);
    const ctx = buildTemplateContext({ ...parts, assetDetail: detail });
    await applySensorUnitToSummary(rule, reading, ctx);
    const message = renderMessage(rule, reading, ctx);
    ctx["message"] = message;
    // The snapshot is ALWAYS written for a forecast, even on a rule that would
    // not otherwise keep one (ruleWantsContext): it is where the countdown
    // shown last is remembered, so the next tick's comparison costs no rebuild.
    await prisma.notification.updateMany({
      where: { id: notif.id, cleared: false },
      data: { message, templateCtx: ctx as any },
    });
  }
}

/**
 * Has a live forecast alert's countdown moved since it was last rendered? The
 * stored snapshot's `forecast.level` / `forecast.days` against what the trend
 * says now. A snapshot without them (an alert from before countdowns were kept
 * current, or a rule that stored none) counts as moved, once. Pure.
 */
export function forecastCountdownMoved(
  stored: Record<string, string> | null,
  forecast: { usedPct: number; slopePerDay: number; levels: ForecastLevel[] },
  severity: string,
): boolean {
  const now = forecastCountdown(forecast, severity);
  // No countdown to show (the trend stopped growing). The reading then goes
  // null and the ordinary recovery path ends the alert; nothing to rewrite.
  if (!now) return false;
  if (!stored || stored["forecast.days"] == null) return true;
  return stored["forecast.days"] !== now.days || stored["forecast.level"] !== now.level;
}

/**
 * Fold a contribution's new severity into its grouped alert.
 *
 * The alert's severity is the worst of what is still wrong, so a contribution
 * climbing raises it, one easing lowers it only if it held the top alone, and
 * a move that changes neither writes the member set and stops — keeping the
 * hot path transition-only, which is the property the whole engine is built on.
 */
async function reconcileGroupSeverity(
  rule: DbRule,
  reading: Reading,
  notificationId: string,
  dimensionKey: string,
  memberSeverity: string,
  now: Date,
  policy: ReturnType<typeof bandNotifyOf>,
): Promise<void> {
  const row = await prisma.notification.findFirst({
    where: { id: notificationId, cleared: false },
    select: { id: true, members: true, severity: true, firstSendDueAt: true, firstSentAt: true },
  });
  if (!row) return;
  const held = firstSendHeld(row);

  const members = ((row.members ?? []) as unknown as AlertMember[]).map((m) =>
    memberMatches(m, rule.id, dimensionKey, reading.assetId) && !m.leftAt ? { ...m, severity: memberSeverity } : m,
  );
  const groupSev = groupSeverity(members, rule.severity);
  const changed = groupSev !== row.severity;

  if (!changed) {
    // The alert is still as severe as it was — a worse contribution is holding
    // it there. Record the member's own band and say nothing.
    await prisma.notification.updateMany({
      where: { id: notificationId, cleared: false },
      data: { members: members as unknown as Prisma.InputJsonValue },
    });
    return;
  }

  const increased = severityRank(groupSev) > severityRank(row.severity);
  const tier = tierForSeverity(rule, groupSev);
  const detail = groupWantsAssetDetail(rule) && reading.assetId ? await assetDetail(reading.assetId) : null;
  // A multi-device alert's true size, as at fire (the members stop at 64).
  const counts = members.some((m) => m.assetId) ? await spanCounts(rule, notificationId, []) : null;
  const parts = readingContextParts(rule, reading, now, undefined, members, counts);
  parts.severity = groupSev;
  applyFollowUpPolicy(parts, rule, groupSev);
  const ctx = buildTemplateContext({ ...parts, assetDetail: detail });
  await applySensorUnitToSummary(rule, reading, ctx);
  const message = renderMessage(rule, reading, ctx, members, counts);
  ctx["message"] = message;

  await prisma.notification.updateMany({
    where: { id: notificationId, cleared: false },
    data: {
      members: members as unknown as Prisma.InputJsonValue,
      severity: groupSev,
      message,
      // The new band's escalation timers restart from band entry — but only
      // because the ALERT changed band, never because one component did.
      escalationState: { tiers: {}, bandSince: now.toISOString() } as any,
      ...(groupWantsContext(rule) || held ? { templateCtx: ctx as any } : {}),
    },
  });

  // Still holding its first send: the band change rides that first message
  // (it is built from the alert as it stands then), so saying it now would be
  // news about an alert nobody has been told of.
  if (held) return;

  if ((increased && policy.onIncrease) || (!increased && policy.onDecrease)) {
    // WHETHER to say so is the member's band policy; WHO hears it is the owner's.
    const owner = await groupOwnerOf(rule, notificationId);
    await enqueueAlertActions(notificationId, owner ? ownerActions(owner) : tier.actions, ctx, rule, reading, undefined, owner);
    await logEvent({
      action: increased ? "notification.escalated" : "notification.deescalated",
      resourceType: "notification",
      resourceId: notificationId,
      resourceName: rule.name,
      actor: "system:notification-engine",
      level: severityLevel(groupSev),
      message,
      details: { ruleId: rule.id, assetId: reading.assetId || null, dimension: dimensionKey, severity: groupSev, from: row.severity, grouped: true },
    }).catch(() => {});
  }
}

/** Resolved (below tier 0): optionally send an all-clear before recovering. */
async function fireResolved(
  rule: DbRule,
  reading: Reading,
  st: { id: string; notificationId: string | null; firingSeverity: string | null; ruleId?: string; dimensionKey?: string },
  now: Date,
): Promise<void> {
  const policy = bandNotifyOf(rule);
  if (!policy.onResolved || !st.notificationId) return;
  // GROUPED ALERTS (business rule 75): the banded twin of recover()'s guard.
  // "Resolved" is a statement about the ALERT, and on a grouped one a middle
  // contribution recovering resolves nothing — seven ports are still faulted.
  // Guarded here rather than at the four call sites so no future one can
  // forget; the extra count runs on a recovery transition, and only for a rule
  // that groups.
  if (await stillFiringElsewhere(st, rule)) return;
  // Never announced (still holding its first send): there is nothing to resolve.
  if (ruleGroupsByAsset(rule) && await neverAnnounced(st.notificationId)) return;
  // A group has no bands and no band policy of its own, so the member's policy
  // still decides whether "Resolved" is sent — but "reuse" means reuse the
  // alert's OWN recipients, and on a governed alert those are the group's.
  // "dedicated" names actions the operator wrote for exactly this and stays.
  const owner = policy.resolvedMode === "dedicated" ? null : await groupOwnerOf(rule, st.notificationId);
  const actions = policy.resolvedMode === "dedicated"
    ? policy.resolvedActions
    : owner ? ownerActions(owner) : tierForSeverity(rule, st.firingSeverity ?? rule.severity).actions;
  if (!actions.length) return;
  const detail = ruleWantsAssetDetail(rule) && reading.assetId ? await assetDetail(reading.assetId) : null;
  const view = await allClearView(rule, st.notificationId, reading);
  const parts = readingContextParts(rule, view.reading, now, undefined, view.members, view.counts);
  parts.severity = "resolved";
  parts.conditionSuffix = recoveredConditionSuffix(parts.conditionSuffix);
  const ctx = buildTemplateContext({ ...parts, assetDetail: detail });
  setRecoverySentence(ctx, `Resolved: ${ctx["rule"] || rule.name} — ${ctx["asset"] ?? view.reading.hostname ?? ""} recovered`);
  await enqueueAlertActions(st.notificationId, actions, ctx, rule, reading, undefined, owner);
}

/**
 * Run the automation's RESET actions — "the alert ended, tell someone".
 *
 * Called BEFORE the notification is cleared, exactly like fireResolved: the
 * actions attach to the still-live notification id, so their delivery rows
 * (and the acknowledge tokens minted for them) hang off the alert they are
 * about rather than orphaning.
 *
 * `reason` names how it ended — the recovery message says so, because "it's
 * back" and "someone gave up and cleared it" are different facts.
 */
/**
 * A minimal Reading for a reset that has no live reading behind it — a timed
 * clear fires precisely because the condition stopped being observed, and the
 * asset may have gone silent entirely. `lastValue` is the last thing we saw,
 * which is the honest value for a recovery message.
 */
function readingFromState(st: { assetId: string | null; dimensionKey: string; lastValue?: number | null }): Reading {
  return {
    assetId: st.assetId ?? "",
    hostname: null,
    tags: [],
    dimKey: st.dimensionKey,
    dimLabel: st.dimensionKey,
    value: st.lastValue ?? null,
  };
}

/**
 * The reset actions an alert's recovery actually runs (business rule 145) —
 * `expandResetActions` over the owner's list, reading the alert's fired tiers
 * only when some reset action asks for an escalation reset (one indexed read,
 * once per alert, never per tick).
 */
async function resetActionsToRun(
  carrier: RuleActionCarrier & { severity: string },
  notificationId: string,
): Promise<AutomationAction[]> {
  const wantsFired = (carrier.resetActions ?? []).some((a) => a.type === "notify" && !!a.resetEscalation);
  const fired = wantsFired
    ? parseEscalationFired((await prisma.notification.findUnique({ where: { id: notificationId }, select: { escalationFired: true } }))?.escalationFired)
    : [];
  return expandResetActions(carrier, fired);
}

async function fireReset(
  rule: DbRule,
  reading: Reading,
  st: { notificationId: string | null },
  reason: string,
  now: Date,
): Promise<void> {
  if (!st.notificationId) return;
  // A grouped alert that ended while still holding its first send was never
  // announced, so its reset actions — a "Resolved" email, a ticket closed —
  // would answer something nobody was told (business rule 75).
  if (ruleGroupsByAsset(rule) && await neverAnnounced(st.notificationId)) return;
  // A governed alert's reset actions are its GROUP's (business rule 75), the
  // same answer runResetActionsForCleared gives for an operator's Clear.
  const owner = await groupOwnerOf(rule, st.notificationId);
  if (!(owner ? owner.resetActions : rule.resetActions)?.length) return;
  // Matched rows follow their trigger action live, and an escalation reset
  // adds the tiers that sent for THIS alert (business rule 145).
  const actions = await resetActionsToRun(owner ?? rule, st.notificationId);
  if (!actions.length) return;
  const detail = ruleWantsAssetDetail(rule) && reading.assetId ? await assetDetail(reading.assetId) : null;
  const view = await allClearView(rule, st.notificationId, reading);
  const parts = readingContextParts(rule, view.reading, now, undefined, view.members, view.counts);
  // "resolved" is a pseudo-severity (not in SEVERITIES) that colours the email
  // green and reads correctly in a subject line — the same one fireResolved
  // uses for a severity-band recovery. The problem in the subject flips with
  // it: "Truck Scale Central is up · 1 device", not "… is down".
  parts.severity = "resolved";
  parts.conditionSuffix = recoveredConditionSuffix(parts.conditionSuffix);
  const ctx = buildTemplateContext({ ...parts, assetDetail: detail });
  setRecoverySentence(ctx, `Resolved: ${ctx["rule"] || rule.name} — ${ctx["asset"] || view.reading.hostname || "device"} ${reason}`);
  await enqueueAlertActions(st.notificationId, actions, ctx, rule, reading, undefined, owner);
}

/**
 * What an all-clear is ABOUT: the alert as it was announced, so the "Resolved"
 * subject reads as the same alert the fire did. Two shapes went wrong without
 * it:
 *  - a GROUPED alert built its subject from the one contribution whose recovery
 *    ended it — "[RESOLVED] BCHCRT-S2212 · CORPLink Auth — Path Monitor"
 *    answering "[WARNING] CORPLink Auth · 1 device — Path Monitor";
 *  - a reset with no live reading (a timed clear, `readingFromState`) has no
 *    hostname and only the raw dimension key, so {asset} fell back to the
 *    asset's id and {dimension} to "hc|link".
 *
 * On a grouped alert every member counts, departed or not: by now the last one
 * has been marked left (releaseGroupMember runs first), and the alert being
 * closed covered all of them. The counts come from the same snapshot because no
 * state row is firing any more. One indexed read per all-clear, which happens
 * once per alert, never per tick.
 */
async function allClearView(
  rule: DbRule,
  notificationId: string,
  reading: Reading,
): Promise<{ reading: Reading; members: AlertMember[] | null; counts: SpanCounts | null }> {
  // Best-effort: a failed read names the alert from the reading, as before,
  // rather than losing the all-clear.
  const row = await prisma.notification.findUnique({
    where: { id: notificationId },
    select: { members: true, assetHostname: true, templateCtx: true },
  }).catch((err: unknown) => {
    logger.debug({ err: (err as Error)?.message, notificationId }, "all-clear alert lookup failed — naming it from the reading");
    return null;
  });
  if (!row) return { reading, members: null, counts: null };
  // The fire's own component label, when it snapshotted one — the state row
  // only knows the key ("port12", not "port12 (AP-1)").
  const snap = row.templateCtx && typeof row.templateCtx === "object" ? row.templateCtx as Record<string, unknown> : null;
  const firedLabel = typeof snap?.["dimension"] === "string" ? snap["dimension"] as string : "";
  const fromState = !reading.hostname && reading.dimLabel === reading.dimKey;
  const view: Reading = {
    ...reading,
    hostname: reading.hostname || row.assetHostname,
    ...(fromState && firedLabel ? { dimLabel: firedLabel } : {}),
  };
  if (!ruleGroupsByAsset(rule)) return { reading: view, members: null, counts: null };
  const members = ((row.members ?? []) as unknown as AlertMember[]).map(({ leftAt: _left, ...m }) => m);
  if (!members.length) return { reading: view, members: null, counts: null };
  const counts = members.some((m) => m.assetId)
    ? await countSpan(rule, members.map((m) => ({ ruleId: m.ruleId, assetId: m.assetId ?? null, key: m.key })))
    : null;
  return { reading: view, members, counts };
}

/**
 * Re-render `{trigger.summary}` for a hardware-sensor reading with the sensor's
 * own unit, converted to the install's display unit. Sensor readings are the
 * one metric whose unit isn't knowable from the metric alone (a "hardware
 * sensor value" is °C on one row and RPM on the next), and the email states the
 * value right above a chart that already converts.
 *
 * Best-effort: any failure leaves the unit-less sentence the context already
 * has.
 */
async function applySensorUnitToSummary(
  rule: DbRule,
  reading: Reading,
  ctx: Record<string, string>,
): Promise<void> {
  const t = rule.trigger;
  if (t.type !== "asset_metric" || t.metric !== "hwSensorValue") return;
  if (!reading.assetId || !reading.dimKey) return;
  const shown = await sensorReadingDisplay(reading.assetId, reading.dimKey, reading.value);
  ctx["trigger.summary"] = triggerSummary({
    trigger: t as never,
    value: shown.value,
    dimensionLabel: reading.dimLabel || null,
    sensorUnit: shown.unit,
  });
  if (shown.value !== null && shown.value !== undefined) ctx["value"] = String(shown.value);
}

async function recover(
  rule: DbRule,
  st: ReleasableState,
  reading?: Reading,
  now?: Date,
): Promise<void> {
  // "condition" recovers like "auto": the reset tree (or trigger negation)
  // observed a real recovery, so clear the notification + stamp the event.
  if (rule.reset.mode === "auto" || rule.reset.mode === "condition") {
    // GROUPED ALERTS (business rule 75). Ask FIRST whether this contribution
    // was the last one, because everything below is about ending the alert —
    // and on a grouped alert a middle contribution recovering ends nothing.
    //
    // This ordering is the whole feature. `fireReset` runs before the clear so
    // its delivery rows can hang off a live notification id; left where it
    // was, the first of eight ports to come back would have mailed the alert's
    // "Resolved" while seven were still faulted.
    const { last } = await releaseGroupMember(st, rule, now ?? new Date());
    if (!last) {
      // Release this contribution's own row and leave the alert standing. Its
      // member list, count, severity and text have already been rewritten to
      // stop claiming this component is affected.
      await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS } });
      return;
    }
    // Reset actions run BEFORE the clear, while the notification id is still
    // live for their delivery rows to hang off. The manual/timed branch below
    // deliberately doesn't: manual leaves the alert standing for a human, and
    // timed fires its own reset from the sweep that actually clears it.
    if (reading && now) await fireReset(rule, reading, st, "recovered", now);
    await clearAlertRow(st, "system:auto-resolve");
    await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS } });
    await logEvent({
      action: "notification.auto_cleared",
      resourceType: "notification",
      resourceId: st.notificationId ?? undefined,
      resourceName: rule.name,
      actor: "system:notification-engine",
      message: `Auto-resolved: ${rule.name} condition recovered`,
      details: { ruleId: rule.id, assetId: st.assetId || reading?.assetId || null, dimension: st.dimensionKey ?? null },
    });
  } else {
    // manual / timed: re-arm the state but leave the notification for a human
    // (timed is swept by the timer pass; manual stays until cleared).
    if (rule.reset.mode === "manual") {
      // Still release the contribution: the alert stays up for a person to
      // deal with, but it must stop naming a component that has recovered.
      await releaseGroupMember(st, rule, now ?? new Date());
      await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS } });
    }
  }
}

/** The state-row fields a release needs: which contribution is letting go. */
type ReleasableState = {
  id: string;
  ruleId?: string;
  dimensionKey?: string;
  notificationId: string | null;
  /** Rides the clear / member-recovered Event so it lands on the asset's
   *  Events tab (Event.assetId). Every caller passes a full state row. */
  assetId?: string | null;
};

/**
 * End this contribution's part in its alert — and the alert itself, but ONLY if
 * nothing else is still firing against it.
 *
 * This is the one chokepoint every clear path goes through: auto-recovery, the
 * timed sweeps, the carve-out handoff, the device-down handoff and the
 * vanished-state sweep. That matters more than it looks: none of those read
 * `Notification.ruleId`, but every one of them used to carry the same 1:1
 * assumption through `NotificationRuleState.notificationId`, so under grouping
 * any one of eight ports recovering would have ended the alert for all eight.
 *
 * `rule` is what keeps this free for everyone else: an ungrouped rule
 * short-circuits with NO extra query and behaviour byte-identical to before.
 */
async function clearActiveNotification(
  st: ReleasableState,
  by: string,
  /** The rule this state row belongs to. Omitted only by a caller that has
   *  none, which by definition cannot be grouped. */
  rule?: DbRule,
): Promise<void> {
  if (!st.notificationId) return;
  const { last } = await releaseGroupMember(st, rule, new Date());
  // A contribution that was not the last one leaves the alert standing. The
  // alert's own text has already been rewritten to stop claiming this
  // component is still faulted.
  if (!last) return;
  await clearAlertRow(st, by);
}

/** Is any OTHER contribution still firing against this alert?
 *
 *  False with no query at all for an ungrouped rule — the contribution IS the
 *  alert there, so nothing else can be firing against it. */
async function stillFiringElsewhere(
  st: { id: string; notificationId: string | null },
  rule: DbRule,
): Promise<boolean> {
  if (!st.notificationId || !ruleGroupsByAsset(rule)) return false;
  const others = await prisma.notificationRuleState.count({
    where: { notificationId: st.notificationId, state: "firing", id: { not: st.id } },
  });
  return others > 0;
}

/** Soft-clear the alert row itself. Split out of clearActiveNotification so a
 *  caller that has ALREADY released its contribution (recover, which must know
 *  whether it was the last one before it decides to send an all-clear) can end
 *  the alert without releasing twice. */
async function clearAlertRow(st: { notificationId: string | null }, by: string): Promise<void> {
  if (!st.notificationId) return;
  await prisma.notification.updateMany({
    where: { id: st.notificationId, cleared: false },
    data: { cleared: true, clearedBy: by, clearedAt: new Date() },
  });
}

/**
 * Stamp this contribution as departed and answer whether it was the last one.
 *
 * The count is asked of the STATE ROWS, never of the members snapshot: the
 * snapshot is written for rendering and can lag, and a stale one would either
 * strand an alert nothing can clear or end one that is still firing. Note the
 * WHERE carries no ruleId — "is anything else still firing against this alert?"
 * is the right question whether the contributions came from one automation or
 * several.
 */
async function releaseGroupMember(
  st: ReleasableState,
  rule: DbRule | undefined,
  now: Date,
): Promise<{ last: boolean }> {
  // Not a grouped alert: the contribution IS the alert. Zero queries.
  if (!st.notificationId || !rule || !ruleGroupsByAsset(rule)) return { last: true };

  const others = await prisma.notificationRuleState.count({
    where: { notificationId: st.notificationId, state: "firing", id: { not: st.id } },
  });

  const row = await prisma.notification.findFirst({
    where: { id: st.notificationId, cleared: false },
    select: { id: true, members: true, firstSendDueAt: true, firstSentAt: true, sendIntervalSec: true, pendingChanges: true, templateCtx: true },
  });
  if (row) {
    const before = (row.members ?? []) as unknown as AlertMember[];
    const departing = before.find((m) => !m.leftAt && memberMatches(m, st.ruleId ?? rule.id, st.dimensionKey ?? "", st.assetId));
    const members = markMemberLeft(
      (row.members ?? []) as unknown as AlertMember[],
      st.ruleId ?? rule.id,
      st.dimensionKey ?? "",
      now,
      st.assetId,
    );
    const remaining = activeMembers(members);
    // On the LAST release we leave the text alone: the alert is about to be
    // cleared, and a message rewritten to name nothing at all would be the
    // last thing the history shows.
    if (others > 0) {
      const severity = groupSeverity(members, rule.severity);
      const primary = primaryMember(members);
      // A multi-device alert's true size, from the state rows (the members stop
      // at MAX_GROUP_MEMBERS). One indexed query, only on such an alert.
      const counts = members.some((m) => m.assetId) ? await spanCounts(rule, st.notificationId, [], st.id) : null;
      const message = regroupedMessage(rule, members, counts);
      // Paced (business rule 75): the recovery is news for the next update —
      // queued, and the stored context refreshed so that update names the
      // alert as it now stands. Held: the first send will simply not name it.
      const paced = !firstSendHeld(row) && row.sendIntervalSec != null;
      const queued = paced && departing
        ? queueGroupChanges(row.pendingChanges, [{ label: departing.label || departing.key, kind: "recovered" }])
        : null;
      const ctx = paced && row.templateCtx && typeof row.templateCtx === "object"
        ? refreshMemberContext(row.templateCtx as Record<string, string>, members, message, counts)
        : null;
      await prisma.notification.updateMany({
        where: { id: st.notificationId, cleared: false },
        data: {
          members: members as unknown as Prisma.InputJsonValue,
          dimensionCount: remaining.length,
          severity,
          dimension: primary?.key || null,
          ...(message === null ? {} : { message }),
          ...(queued ? { pendingChanges: queued as unknown as Prisma.InputJsonValue } : {}),
          ...(ctx ? { templateCtx: ctx as any } : {}),
        },
      });
      await logEvent({
        action: "notification.member_recovered",
        resourceType: "notification",
        resourceId: st.notificationId,
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: `${rule.name}: ${
          members.find((m) => m.assetId && memberMatches(m, st.ruleId ?? rule.id, st.dimensionKey ?? "", st.assetId))?.label
          || st.dimensionKey || "a component"
        } recovered — ${remaining.length} still affected`,
        details: { ruleId: rule.id, assetId: st.assetId || null, dimension: st.dimensionKey ?? null, remaining: remaining.length },
      }).catch(() => {});
    } else {
      // Last one out: keep the departure in the snapshot so the cleared alert
      // still renders everything it covered.
      await prisma.notification.updateMany({
        where: { id: st.notificationId, cleared: false },
        data: { members: members as unknown as Prisma.InputJsonValue, dimensionCount: 0 },
      });
    }
  }
  return { last: others === 0 };
}

/**
 * The message for a grouped alert whose membership just shrank, or null to
 * leave the existing one alone.
 *
 * Null for a CUSTOM template, deliberately. Re-rendering one here would mean
 * rebuilding a full template context from a recovery that carries no reading —
 * no {value}, no {threshold}, no {metric} — and a sentence the operator wrote
 * would come back with half its tokens blanked. The stale component list is
 * the smaller lie, and every other surface (the member list, the count, the
 * severity) is refreshed around it.
 */
function regroupedMessage(rule: DbRule, members: AlertMember[], counts: SpanCounts | null = null): string | null {
  if (rule.messageTemplate && rule.messageTemplate.trim()) return null;
  const active = activeMembers(members);
  const list = renderMemberList(members);
  if (!list) return null;
  const count = active.length === 1 ? "" : ` (${active.length})`;
  const subnet = members.find((m) => m.subnet)?.subnet;
  const component = members.find((m) => m.component)?.component;
  const group = members.find((m) => m.group)?.group;
  const devices = countNoun(counts?.devices ?? new Set(active.map((m) => m.assetId)).size, "device");
  if (group && counts) {
    // A whole-group alert names its true size, which the capped list cannot —
    // and says what is wrong when every automation in it agrees (renderMessage).
    const what = wholeGroupSubject(counts);
    if (counts.pathOnly && counts.condition) {
      return `${what} ${counts.checks === 1 ? counts.condition.one : counts.condition.many} from ${devices} — ${list}`;
    }
    const name = counts.automations > 1 ? group : rule.name;
    return `${name}: ${what ? `${what} · ` : ""}${countNoun(counts.devices, "device")} still affected — ${list}`;
  }
  const phrase = component && members.some((m) => m.assetId) ? pathConditionPhrase(rule.trigger as never) : null;
  if (component && phrase) return `${component} ${phrase} from ${devices} — ${list}`;
  const where = subnet ? `${subnet} — ` : component ? `${component} — ` : "";
  return `${rule.name}: ${where}${list}${count} still affected`;
}

/**
 * Business rule 78 — end a live alert whose flavour no longer matches its
 * asset's suppression flag, so the caller can raise the other flavour. Same
 * handoff contract as the carve-out and the packet-loss handoffs: soft-clear,
 * release the state row, audit it, run NO reset actions.
 */
async function handoffDependencyFlavour(
  rule: DbRule,
  st: ReleasableState & { assetId: string | null },
  toDependencyDown: boolean,
): Promise<void> {
  const reason = toDependencyDown ? "dependency-down" : "dependency-released";
  await clearActiveNotification(st, `system:${reason}`, rule);
  await prisma.notificationRuleState.update({
    where: { id: st.id },
    data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS },
  });
  await logEvent({
    action: "notification.superseded",
    resourceType: "notification",
    resourceId: st.notificationId ?? undefined,
    resourceName: rule.name,
    actor: "system:notification-engine",
    message: toDependencyDown
      ? `Cleared: ${rule.name} — the device turned dependency-down, so the alert is raised again naming the upstream device`
      : `Cleared: ${rule.name} — the upstream device is back and the device is still down, so the alert is raised again as its own outage`,
    details: { ruleId: rule.id, assetId: st.assetId, reason },
  }).catch(() => {});
}

// ─── Event-tail evaluation ──────────────────────────────────────────────────

/**
 * An event trigger's action pattern as an anchored, case-insensitive matcher —
 * `*` is the only wildcard. Linear (utils/wildcard.compileGlob), never a regex:
 * the old `*` → `.*` translation let a stored `****…x` backtrack
 * combinatorially on every Event.action in the tail (business rule 116). The
 * name is kept for its callers; the result has `.test` like a RegExp.
 */
export function globToRegExp(glob: string): PatternMatcher {
  return compileGlob(glob, { ignoreCase: true, questionMark: false });
}

const LEVEL_RANK: Record<string, number> = { info: 0, warning: 1, error: 2 };

/**
 * Timed reset for event/change rules. The two timed sweeps walk
 * NotificationRuleState rows, but the event tail never creates state rows —
 * so without this pass a timed event rule's notifications stayed uncleared
 * forever (and `timed` is the wizard DEFAULT for event triggers). One
 * updateMany per timed event rule per tick — independent of fleet size.
 */
export async function runEventRuleTimedClear(rules: DbRule[], now = new Date()): Promise<number> {
  const timedRules = rules.filter(
    (r) =>
      (r.trigger.type === "event" || r.trigger.type === "change") &&
      r.reset.mode === "timed" &&
      r.reset.afterSec != null,
  );
  let cleared = 0;
  for (const rule of timedRules) {
    const cutoff = new Date(now.getTime() - (rule.reset.afterSec as number) * 1000);
    // Reset actions need the alerts THEMSELVES, not a count — an action is
    // per-alert (its deliveries hang off a notification id). Select first when
    // the rule has any, then clear; without reset actions this stays the
    // single bulk update it always was.
    const doomed = rule.resetActions?.length
      ? await prisma.notification.findMany({
          where: { ruleId: rule.id, cleared: false, triggeredAt: { lte: cutoff } },
          select: { id: true, assetId: true, assetHostname: true },
          take: 500,
        })
      : [];
    for (const n of doomed) {
      await fireReset(
        rule,
        { assetId: n.assetId ?? "", hostname: n.assetHostname, tags: [], dimKey: "", dimLabel: "", value: null },
        { notificationId: n.id },
        "alert timed out",
        now,
      );
    }
    const res = await prisma.notification.updateMany({
      where: { ruleId: rule.id, cleared: false, triggeredAt: { lte: cutoff } },
      data: { cleared: true, clearedBy: "system:timed", clearedAt: now },
    });
    if (res.count > 0) {
      cleared += res.count;
      await logEvent({
        action: "notification.auto_cleared",
        resourceType: "notification",
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: `Timed reset: cleared ${res.count} alert(s) of "${rule.name}" older than ${rule.reset.afterSec}s`,
        details: { ruleId: rule.id, count: res.count, afterSec: rule.reset.afterSec },
      }).catch(() => {});
    }
  }
  return cleared;
}

/**
 * One matched clearing event → the alerts it closes.
 *
 * Scoped to the SAME subject the alert is about: `agent.connected` for one
 * asset says nothing about another asset's agent, so the clear is keyed on the
 * identity the notification already stores (assetId when the event names an
 * asset, else the resource label the alert was filed under). `triggeredAt <=`
 * the clearing event keeps a batch that contains disconnect → reconnect →
 * disconnect from clearing the SECOND outage with the FIRST reconnect.
 */
async function applyEventReset(
  rule: DbRule,
  hit: { assetId: string | null; subjectLabel: string; at: Date },
): Promise<void> {
  const where: Prisma.NotificationWhereInput = {
    ruleId: rule.id,
    cleared: false,
    triggeredAt: { lte: hit.at },
    ...(hit.assetId ? { assetId: hit.assetId } : { assetId: null, assetHostname: hit.subjectLabel || null }),
  };
  // Reset actions are per-alert (their delivery rows hang off a notification
  // id), so select first when the rule has any — otherwise this stays the one
  // bulk update it would be without them.
  const doomed = rule.resetActions?.length
    ? await prisma.notification.findMany({ where, select: { id: true, assetId: true, assetHostname: true }, take: 500 })
    : [];
  for (const n of doomed) {
    await fireReset(
      rule,
      { assetId: n.assetId ?? "", hostname: n.assetHostname, tags: [], dimKey: "", dimLabel: "", value: null },
      { notificationId: n.id },
      "recovered",
      hit.at,
    );
  }
  const res = await prisma.notification.updateMany({
    where,
    data: { cleared: true, clearedBy: "system:event-reset", clearedAt: new Date() },
  });
  if (res.count > 0) {
    await logEvent({
      action: "notification.auto_cleared",
      resourceType: "notification",
      resourceName: rule.name,
      actor: "system:notification-engine",
      message: `Event reset: cleared ${res.count} alert(s) of "${rule.name}" — ${rule.reset.resetEvent?.actionPattern} occurred for ${hit.subjectLabel || "the same resource"}`,
      details: { ruleId: rule.id, count: res.count, resetPattern: rule.reset.resetEvent?.actionPattern ?? null },
    }).catch(() => {});
  }
}

async function runEventTail(rules: DbRule[]): Promise<void> {
  const eventRules = rules.filter((r) => r.trigger.type === "event" || r.trigger.type === "change");
  if (eventRules.length === 0) return;

  const cursorRow = await prisma.setting.findUnique({ where: { key: LAST_EVENT_SETTING_KEY } });
  const cursorIso = (cursorRow?.value as any)?.lastTimestamp as string | undefined;
  const since = cursorIso ? new Date(cursorIso) : new Date(Date.now() - DEFAULT_LOOKBACK_MS);

  const events = await prisma.event.findMany({
    where: { timestamp: { gt: since } },
    orderBy: { timestamp: "asc" },
    take: 1000,
  });
  if (events.length === 0) return;

  // Cooldown pre-pass: the event tail has no per-(rule,asset) state rows, so
  // cooldownSec is enforced against the recent Notification rows themselves —
  // one query for all cooldown-bearing event rules, keyed by the same
  // (rule, assetId-or-resourceName) identity the notifications store. The map
  // updates in-loop so a single 1000-event batch also self-dedupes.
  const cooldownRules = eventRules.filter((r) => r.cooldownSec && r.cooldownSec > 0);
  const lastFired = new Map<string, number>();
  if (cooldownRules.length > 0) {
    const maxCooldownMs = Math.max(...cooldownRules.map((r) => (r.cooldownSec as number) * 1000));
    const recent = await prisma.notification.findMany({
      where: {
        ruleId: { in: cooldownRules.map((r) => r.id) },
        triggeredAt: { gte: new Date(Date.now() - maxCooldownMs) },
      },
      select: { ruleId: true, assetId: true, assetHostname: true, triggeredAt: true },
    });
    for (const n of recent) {
      const key = `${n.ruleId}|${n.assetId ?? n.assetHostname ?? ""}`;
      const t = n.triggeredAt.getTime();
      if ((lastFired.get(key) ?? 0) < t) lastFired.set(key, t);
    }
  }

  // Precompile matchers. flatMap so non-event/change rules (shouldn't appear,
  // but the filter predicate isn't a type guard) are dropped and TS narrows.
  type CompiledMatcher = {
    rule: DbRule;
    re: PatternMatcher;
    trigger: Extract<Trigger, { type: "event" }> | Extract<Trigger, { type: "change" }>;
    /** Does this rule's scope name devices? Precomputed per rule, not per
     *  event: a 1000-event batch would otherwise re-walk the same scope object
     *  a thousand times. See business rule 46. */
    scoped: boolean;
  };
  const compiled: CompiledMatcher[] = eventRules.flatMap((r): CompiledMatcher[] => {
    const scoped = !scopeIsUnconstrained(r.scope);
    if (r.trigger.type === "event") {
      return [{ rule: r, re: globToRegExp(r.trigger.actionPattern), trigger: r.trigger, scoped }];
    }
    if (r.trigger.type === "change") {
      const action = CHANGE_TYPE_ACTIONS[r.trigger.changeType];
      return [{ rule: r, re: globToRegExp(action), trigger: r.trigger, scoped }];
    }
    return [];
  });

  // Reset matchers: the counterpart event that says the thing came back. Kept
  // in the same pass as the trigger matchers because both read the same batch
  // and the same cursor — a second query would either re-read events or race
  // the cursor advance below.
  const resetMatchers = eventRules.flatMap((r) =>
    r.reset.mode === "event" && r.reset.resetEvent?.actionPattern
      ? [{ rule: r, re: globToRegExp(r.reset.resetEvent.actionPattern), resourceType: r.reset.resetEvent.resourceType ?? null }]
      : [],
  );
  const resetHits: { rule: DbRule; assetId: string | null; subjectLabel: string; at: Date }[] = [];

  const toCreate: Prisma.NotificationCreateManyInput[] = [];
  // Notifications from rules with actions get a client-generated id so we can
  // execute their actions after the batch insert (createMany returns no ids).
  // The fire-time template context rides along — api_call bodies render from it.
  const deliverAfter: { id: string; rule: DbRule; assetId: string | null; ctx: Record<string, string>; assetRegionTags: string[] }[] = [];
  // Warm the asset-detail cache for the whole batch up front — the loop below
  // reads it per matched event, and the miss-per-distinct-asset pattern is at
  // its worst exactly when a broad outage fills the batch with asset events.
  // Maintenance windows that were open at any point across this batch's span,
  // for the gate below. Loaded per batch rather than per event: see
  // loadMaintenanceSpansForEvents for why the live Asset row cannot answer
  // this question for an event that is up to a tick old.
  let maintenanceSpans = new Map<string, MaintenanceSpan[]>();
  if (compiled.length > 0) {
    const eventAssetIds = [...new Set(events.flatMap((ev) => (ev.resourceType === "asset" && ev.resourceId ? [ev.resourceId] : [])))];
    await primeAssetDetailCache(eventAssetIds);
    // `events` is ordered by timestamp asc, so the ends of the batch are the
    // ends of its span.
    maintenanceSpans = await loadMaintenanceSpansForEvents(
      eventAssetIds,
      events[0]!.timestamp,
      events[events.length - 1]!.timestamp,
    );
    // Relation-backed device-filter leaves (interface name, SSID, FortiGate
    // sighting) resolve in SQL for the whole batch — one query per DISTINCT
    // leaf, and no query at all when no filter asks for one — instead of
    // joining those relations onto every primed row. Same contract the
    // threshold path and downDetectionService use, for the same reason: at
    // 2000 assets the relations dwarf the rows they hang off.
    const scopedTrees = compiled.filter((c) => c.scoped).map((c) => scopeForTrigger(c.rule.scope, c.trigger)?.condition);
    if (scopedTrees.length > 0) {
      const rows = eventAssetIds.map((id) => _assetDetailCache.get(id)).filter((r): r is AssetDetailRow => !!r);
      await decorateRelationLeafHits(rows, scopedTrees);
    }
  }
  for (const ev of events) {
    // Business rule 106: the record that an alert email went out is never a
    // trigger or a reset. Skipped before BOTH matcher sets; the cursor still
    // advances past it with the rest of the batch.
    if (!eventFeedsAutomations(ev.action)) continue;
    // Which rules this same event FIRED — a rule whose trigger and reset globs
    // both match one event (`agent.*` on both sides) would otherwise clear the
    // alert it just raised, in the same tick, forever.
    const firedThisEvent = new Set<string>();
    const resetHitsBefore = resetHits.length;
    for (const m of resetMatchers) {
      if (!m.re.test(ev.action)) continue;
      if (m.resourceType && ev.resourceType !== m.resourceType) continue;
      resetHits.push({
        rule: m.rule,
        assetId: ev.resourceType === "asset" ? ev.resourceId ?? null : null,
        subjectLabel: eventSubjectLabel(ev.resourceType, ev.resourceName),
        at: ev.timestamp,
      });
    }
    for (const c of compiled) {
      if (!c.re.test(ev.action)) continue;
      if (c.trigger.type === "event") {
        if (c.trigger.resourceType && ev.resourceType !== c.trigger.resourceType) continue;
        if (c.trigger.minLevel && (LEVEL_RANK[ev.level] ?? 0) < (LEVEL_RANK[c.trigger.minLevel] ?? 0)) continue;
        if (c.trigger.detailsMatch && !detailsMatch(ev.details, c.trigger.detailsMatch)) continue;
      }
      const assetId = ev.resourceType === "asset" ? ev.resourceId ?? null : null;
      const detail = assetId ? await assetDetail(assetId) : null;
      // Device filter (business rule 46). Read BEFORE the fired stamp below,
      // not with the state gates further down: an automation whose filter
      // doesn't name this device isn't watching this event at all, so it must
      // not suppress its own reset either. An event that names no asset — an
      // integration, a user, the host — cannot satisfy a device filter and is
      // therefore not a match for a filtered automation; nor is one whose
      // asset row is already gone (`asset.deleted`), because there is nothing
      // left to test the filter against. Unfiltered automations (`{}` or
      // "All assets") take neither branch and behave exactly as before.
      // Path Monitor: the Polaris server's own route change names the CHECK,
      // not a host, so no device filter can match it — whether it counts is
      // the automation's includeServer (eventMatchesPathServer).
      const serverPath = eventMatchesPathServer(c.trigger, c.scoped, ev.resourceType);
      if (serverPath === false) continue;
      if (serverPath === null && c.scoped && (!detail || !scopeMatchesAsset(scopeForTrigger(c.rule.scope, c.trigger), detail))) continue;
      // Stamped as soon as the TRIGGER matches, ahead of the gate and the
      // cooldown: "this event raises this automation" is a property of the two
      // globs overlapping, and a cooldown-suppressed fire must block the reset
      // exactly the same way — otherwise a wide glob clears the alert the
      // cooldown was protecting.
      firedThisEvent.add(c.rule.id);
      // What this alert is ABOUT, as a label. A system-scoped Event (capacity,
      // backups, updates) names no resource because the resource IS this
      // install, so without the fallback the alert had no subject at all. Used
      // for every field that has to agree on it: {asset}, the stored
      // assetHostname, and the cooldown key below.
      const subjectLabel = eventSubjectLabel(ev.resourceType, ev.resourceName);
      // Event/change rules honor the SAME trigger gate as threshold rules
      // (assetCanTrigger): no notifications about an asset Polaris isn't
      // polling — unmonitored, or one of the four statuses that can't be
      // monitor-enabled — nor about one in a maintenance window or
      // dependency-suppressed behind a dark parent. Event and change triggers
      // used to be the deliberate exception to the monitored half; they no
      // longer are, so "an automation fires about it" and "Polaris watches it"
      // are one answer. (The event cursor still advances — skipped events are
      // skipped, not deferred.)
      //
      // A null detail is NOT a skip: the asset row is gone (an `asset.deleted`
      // event is the case that matters), and swallowing those would silence
      // the deletion audit trail. System-scoped events carry no assetId at
      // all and are unaffected.
      if (detail && !assetCanTrigger(detail)) continue;
      // ...and the same gate asked as of WHEN THE EVENT HAPPENED. The check
      // above reads the asset's status now; this one reads the maintenance
      // window history at ev.timestamp, which is the only way a window shorter
      // than this job's 60s interval can suppress anything at all (business
      // rule 80a — an agent upgrade's window is about two seconds wide). The
      // cursor still advances: a suppressed event is skipped, not deferred.
      if (suppressedAtEventTime(maintenanceSpans, assetId, ev.timestamp)) continue;
      // Cooldown: skip when this (rule, asset/resource) fired within
      // cooldownSec — and stamp the map so later events in this batch dedupe.
      if (c.rule.cooldownSec) {
        const cdKey = `${c.rule.id}|${assetId ?? subjectLabel}`;
        const last = lastFired.get(cdKey);
        const evT = ev.timestamp.getTime();
        if (last !== undefined && evT - last < c.rule.cooldownSec * 1000) continue;
        lastFired.set(cdKey, evT);
      }
      const tags = detail?.tags ?? [];
      // Event-path token mapping: {asset}=resourceName, {metric}=action,
      // {value}=event message; threshold/dimension are empty.
      const ctx = buildTemplateContext({
        asset: subjectLabel,
        metric: ev.action,
        value: ev.message,
        threshold: "",
        // A change trigger names its change type ("LLDP neighbor appeared"); an
        // audit-event one has no metric of its own, so this stays empty.
        metricLabel: triggerTokenParts(c.rule.trigger as never).metricLabel,
        dimension: "",
        severity: c.rule.severity,
        time: ev.timestamp,
        link: notificationsPageUrl(),
        ruleName: c.rule.name,
        ruleDescription: c.rule.description,
        assetDetail: detail,
        // The EVENT's own identity. Most event automations fire on things that
        // aren't assets at all (an integration, a user, the host), so the
        // device facts prune away and this is the only thing the email can say
        // about what happened. Composed at fire time — the Event row is in
        // hand here and gone by delivery.
        event: {
          action: ev.action,
          level: ev.level,
          resourceType: ev.resourceType,
          resourceName: ev.resourceName,
          actor: ev.actor,
          // Why it happened, as its own token: the email prints it as a facts
          // row, so the reason survives whatever the rule's messageTemplate
          // says (the 12 seeded event automations use "{value}" to surface
          // exactly this text, and the body no longer relies on that).
          message: ev.message,
        },
        triggerSummary: triggerSummary({
          trigger: c.rule.trigger as never,
          eventAction: ev.action,
          // "… on Polaris server" for a system-scoped event, where the bare
          // resourceType ("system") named nothing a reader recognizes.
          eventResource: subjectLabel || ev.resourceType || null,
        }),
        ...followUpParts(c.rule, c.rule.severity),
      });
      const tmpl = c.rule.messageTemplate;
      const message = tmpl && tmpl.trim()
        ? renderNotificationTemplate(tmpl, ctx)
        : `${c.rule.name}: ${ev.message}`;
      ctx["message"] = message;
      const hasActions = c.rule.actions.length > 0;
      const id = hasActions ? randomUUID() : undefined;
      if (hasActions && id) {
        deliverAfter.push({ id, rule: c.rule, assetId, ctx, assetRegionTags: regionSnapshot(tags) });
      }
      // Almost every event alert is chart-blind, and rightly so: nothing fired
      // as a metric, so metric/dimension stay null and the email's charts fall
      // through to the device's own story. A few change events ARE about one
      // sub-asset and know which — an SD-WAN failover names the service rule
      // and the member it left — and for those the columns are stamped so the
      // delivery-time charts can resolve the path (alertChartService). Null for
      // everything else, which leaves those alerts exactly as they were.
      const chartKeys = chartKeysForChangeEvent(ev.action, ev.details);
      toCreate.push({
        ...(id ? { id } : {}),
        ruleId: c.rule.id,
        assetId,
        // The in-app / mobile alert lists render this as the alert's subject —
        // blank for a system-scoped event before the label existed.
        assetHostname: subjectLabel || null,
        severity: c.rule.severity,
        message,
        regionTags: regionSnapshot(tags),
        ...(chartKeys ? { metric: chartKeys.metric, dimension: chartKeys.dimension } : {}),
        ...(ruleWantsContext(c.rule) ? { templateCtx: ctx } : {}),
      });
    }
    // Drop any reset hit THIS event also fired: an event cannot both raise and
    // clear the same automation's alert. Bounded to the hits this iteration
    // added, so an earlier event's hit for the same rule is untouched.
    if (firedThisEvent.size > 0) {
      for (let i = resetHits.length - 1; i >= resetHitsBefore; i--) {
        if (firedThisEvent.has(resetHits[i].rule.id)) resetHits.splice(i, 1);
      }
    }
  }

  if (toCreate.length > 0) {
    await prisma.notification.createMany({ data: toCreate });
  }
  for (const d of deliverAfter) {
    await executeActionsSafe(d.id, d.rule.actions, d.ctx, {
      scopeRegionTags: scopeRegionTagsOf(d.rule.scope),
      assetRegionTags: d.assetRegionTags,
      assetId: d.assetId,
      ruleId: d.rule.id,
      ruleName: d.rule.name,
      ruleEmailComposition: d.rule.emailComposition,
      actor: "system:notification-engine",
    });
  }

  // Applied AFTER the batch's own fires land: within one batch a disconnect
  // and its reconnect can both arrive, and the disconnect alert genuinely
  // happened — it is raised, delivered, then cleared, rather than swallowed.
  //
  // Deduped to the LAST hit per (rule, subject) first: a Polaris restart
  // reconnects the whole agent fleet at once, and without this a subject that
  // flapped twice inside one 1000-event batch would issue two updateManys for
  // the same (already cleared) alert. The later hit's `at` is the safe one to
  // keep — it can only ever clear MORE of what was already eligible.
  const dedupedHits = new Map<string, (typeof resetHits)[number]>();
  for (const hit of resetHits) dedupedHits.set(`${hit.rule.id}|${hit.assetId ?? hit.subjectLabel}`, hit);
  for (const hit of dedupedHits.values()) {
    try {
      await applyEventReset(hit.rule, hit);
    } catch (err) {
      await logEvent({ action: "notification.engine_error", actor: "system:notification-engine", level: "error", message: `Event reset for "${hit.rule.name}" failed`, details: { ruleId: hit.rule.id, err: (err as Error)?.message } }).catch(() => {});
    }
  }

  const newest = events[events.length - 1].timestamp.toISOString();
  await prisma.setting.upsert({
    where: { key: LAST_EVENT_SETTING_KEY },
    create: { key: LAST_EVENT_SETTING_KEY, value: { lastTimestamp: newest } },
    update: { value: { lastTimestamp: newest } },
  });
}

function detailsMatch(details: unknown, match: Record<string, string | number | boolean>): boolean {
  if (!details || typeof details !== "object") return false;
  const d = details as Record<string, unknown>;
  return Object.entries(match).every(([k, v]) => String(d[k]) === String(v));
}

// Per-tick asset-detail cache: fed by the per-fire lookups (composition /
// escalation / {asset.*} tokens) and the event-tail's tag reads, so a batch
// touching the same asset fetches once. Cleared each evaluate tick.
const ASSET_DETAIL_SELECT = {
  // `id` backs {asset.link}; lastSeenSwitch/lastSeenAp back
  // {asset.connectedSwitch}/{asset.connectedAp} — precomputed scalars on the
  // asset row (discovery + persistWirelessStations maintain them), so the
  // alert email can say WHERE the device hangs for the cost of nothing.
  id: true,
  hostname: true, ipAddress: true, macAddress: true, assetType: true, status: true,
  location: true, learnedLocation: true, description: true, manufacturer: true, model: true,
  serialNumber: true, os: true, osVersion: true, department: true, assignedTo: true,
  tags: true, dependencySuppressed: true, lastSeenSwitch: true, lastSeenAp: true,
  // The event/change tail's trigger gate (assetCanTrigger) reads it off this
  // same row rather than paying a second point read per matched event.
  monitored: true,
  // The last column scopeMatchesAsset needs that the template fields don't
  // already cover, so the event tail can test a device filter (business rule
  // 46) against the row it primed for the alert text.
  discoveredByIntegrationId: true,
  // {asset.managedBy} — the owning integration's type + name, and the
  // controller FortiGate a managed switch/AP is labelled with: one joined row
  // and one small JSON blob per asset, fetched with the rest of the detail
  // (and cached per tick with it).
  discoveredByIntegration: { select: { type: true, name: true } },
  fortinetTopology: true,
} as const;

/** Also a `ScopeAsset`: the event tail evaluates device filters against it, and
 *  `relationLeafHits` is where decorateRelationLeafHits stamps the SQL-resolved
 *  verdict for a relation-backed leaf. */
type AssetDetailRow = AssetTemplateDetail & {
  hostname: string | null; status: string; tags: string[]; dependencySuppressed: boolean; monitored: boolean;
  // Optional on AssetTemplateDetail (a template context may have no asset at
  // all); always selected here, and required by ScopeAsset/RelationDecoratable.
  id: string; assetType: string | null;
  discoveredByIntegrationId: string | null;
  relationLeafHits?: ReadonlyMap<string, boolean>;
};

const _assetDetailCache = new Map<string, AssetDetailRow | null>();
// Business rule 78 — the blame walk's per-tick cache: every dependency-down
// fire in one tick shares the switch/gate rows it loads. Renewed with the
// asset-detail cache; a stale chain would name a device that has since come
// back.
let _blameCache: BlameLoadCache = newBlameLoadCache();
export function clearAssetDetailCache(): void {
  _assetDetailCache.clear();
  _blameCache = newBlameLoadCache();
}
async function assetDetail(assetId: string): Promise<AssetDetailRow | null> {
  if (_assetDetailCache.has(assetId)) return _assetDetailCache.get(assetId)!;
  const a = await prisma.asset.findUnique({ where: { id: assetId }, select: ASSET_DETAIL_SELECT });
  const row = a ? { ...a, status: String(a.status) } : null;
  _assetDetailCache.set(assetId, row);
  return row;
}

/**
 * One maintenance window's span. `endedAt: null` = still open.
 */
export type MaintenanceSpan = { startedAt: Date; endedAt: Date | null };

/**
 * ─── Suppression at EVENT time, not tick time (business rule 80a) ───────────
 *
 * `assetCanTrigger` reads the live Asset row, which is the right question for
 * a threshold rule: a reading is current by definition, so "is this device
 * suppressed" and "was it suppressed when this was measured" are the same
 * question. The EVENT tail is different, and the difference is a real leak.
 *
 * Events are a backlog. `runEventTail` reads everything since a cursor and the
 * job runs once a MINUTE, so an event is routinely judged up to 60 seconds
 * after it happened — against whatever the asset's status is by then. Any
 * maintenance window shorter than that interval is therefore invisible to the
 * gate: it opened and closed entirely between two ticks, and the engine sees
 * an asset that is plainly `active`.
 *
 * That is not hypothetical. Business rule 80 holds an asset in maintenance for
 * the duration of an agent upgrade so the `agent.disconnected` the operator
 * asked for does not page anyone — and a 0.19.0 → 0.20.0 upgrade takes about
 * TWO SECONDS end to end:
 *
 *   10:30:47  agent.upgrade_kickoff
 *   10:30:47  maintenance.entered      ← hold taken, window opens
 *   10:30:49  agent.disconnected       ← written INSIDE the window
 *   10:30:49  agent.connected
 *   10:30:49  maintenance.exited       ← released on reattach, window closes
 *
 * Every part of rule 80 worked. The window was open at the instant the event
 * was written. But by the time the tail read that event the window had been
 * shut for most of a minute, so the gate passed it and the operator was paged
 * for exactly the work they had asked for — the thing rule 80 exists to stop.
 * The faster the upgrade, the more reliably it leaks, which is why it survived
 * the rule's own testing: a slow operation is still in its window when the
 * tick lands.
 *
 * So the tail asks the question the event's own timestamp asks, against the
 * window HISTORY (`AssetMaintenanceWindow` keeps `startedAt` / `endedAt` and is
 * indexed `[assetId, startedAt]`). This is general, not an agent carve-out: a
 * scheduled window that ends quickly, or an operator releasing maintenance
 * shortly after an event, leaked the same way.
 *
 * **The boundary is strict — no grace after `endedAt`, deliberately.** It is
 * tempting to extend the window by a few seconds to absorb the fact that
 * `Event.timestamp` is `@default(now())` (stamped by the DATABASE at insert)
 * while `detach()` writes its event without awaiting it, so a heavily loaded
 * host could in principle land the insert just after the window closed. A
 * grace would also swallow `agent.upgrade_failed`, which `failUpgrade` writes
 * IMMEDIATELY after dropping the hold — on purpose, so a dead agent still
 * alerts. Losing that is far worse than the rare race, which merely degrades
 * to the behaviour we have today (one late alert), so the strict test wins.
 *
 * Covers the maintenance half of the gate only. `dependencySuppressed` is a
 * live boolean on Asset with no history to consult, so a suppression that
 * clears within the tick still leaks — a separate problem, and not one any
 * table here can answer.
 */
async function loadMaintenanceSpansForEvents(
  assetIds: string[],
  from: Date,
  to: Date,
): Promise<Map<string, MaintenanceSpan[]>> {
  const byAsset = new Map<string, MaintenanceSpan[]>();
  if (assetIds.length === 0) return byAsset;
  const rows = await prisma.assetMaintenanceWindow.findMany({
    where: {
      assetId: { in: assetIds },
      // Overlaps the batch's span: started no later than its newest event, and
      // either still open or closed no earlier than its oldest. One query per
      // tick, bounded by the assets IN THE BATCH rather than by the fleet —
      // at 2000 assets a quiet minute still costs nothing.
      startedAt: { lte: to },
      OR: [{ endedAt: null }, { endedAt: { gte: from } }],
    },
    select: { assetId: true, startedAt: true, endedAt: true },
  });
  for (const r of rows) {
    const list = byAsset.get(r.assetId);
    if (list) list.push({ startedAt: r.startedAt, endedAt: r.endedAt });
    else byAsset.set(r.assetId, [{ startedAt: r.startedAt, endedAt: r.endedAt }]);
  }
  return byAsset;
}

/**
 * Was this asset inside a maintenance window at `at`? Pure, so the boundary
 * cases are testable without a database — and the boundaries are the whole
 * point of this function. Both ends are INCLUSIVE: an event stamped the same
 * millisecond a window opened or closed belongs to it, which is the common
 * case rather than an edge when a window lasts two seconds.
 */
export function suppressedAtEventTime(
  spans: Map<string, MaintenanceSpan[]>,
  assetId: string | null,
  at: Date,
): boolean {
  if (!assetId) return false;
  const list = spans.get(assetId);
  if (!list || list.length === 0) return false;
  const t = at.getTime();
  return list.some(
    (w) => w.startedAt.getTime() <= t && (w.endedAt === null || t <= w.endedAt.getTime()),
  );
}

/** Warm the per-tick cache for a known id set in ONE query. A site-wide
 *  outage writes one monitor Event per asset, so the event tail's per-event
 *  assetDetail miss serialized one findUnique per distinct asset — inside the
 *  very tick raising the alerts about that outage. Only rows actually found
 *  are cached: an id the findMany didn't return falls through to assetDetail's
 *  own findUnique, so a genuinely-deleted asset (rare) costs one lookup and
 *  the null-means-deleted contract stays decided by the same read it always
 *  was. */
async function primeAssetDetailCache(assetIds: Iterable<string>): Promise<void> {
  const missing = [...new Set(assetIds)].filter((id) => !_assetDetailCache.has(id));
  if (missing.length === 0) return;
  const rows = await prisma.asset.findMany({ where: { id: { in: missing } }, select: ASSET_DETAIL_SELECT });
  for (const a of rows) _assetDetailCache.set(a.id, { ...a, status: String(a.status) });
}

/**
 * A forecast that takes its levels from another automation
 * (`trigger.levelsFromRuleId`) evaluates with that automation's CURRENT
 * threshold, base severity and bands (`linkForecastLevels`), so editing the
 * memory-utilization automation's percentages moves the forecast with it.
 * Swapped in here, where the tick loads its rules, so every path downstream
 * (the tier ladder, recovery, the band severity) sees an ordinary banded rule.
 * The source is read whether or not it is enabled — a paused memory alert
 * still states the levels. ONE query, and none on an install with no linked
 * forecast. Mutates `rules` in place.
 */
async function applyLinkedForecastLevels(rules: Array<Pick<DbRule, "trigger" | "severity" | "severityBands">>): Promise<void> {
  const ids = [...new Set(rules.map((r) => forecastLevelsSourceId(r.trigger)).filter((x): x is string => !!x))];
  if (ids.length === 0) return;
  const sources = await prisma.notificationRule.findMany({
    where: { id: { in: ids } },
    select: { id: true, trigger: true, severity: true, severityBands: true },
  });
  const byId = new Map(sources.map((s) => [s.id, s]));
  for (const rule of rules) {
    const id = forecastLevelsSourceId(rule.trigger);
    const src = id ? byId.get(id) : undefined;
    if (!src) continue;
    const linked = linkForecastLevels(
      { trigger: rule.trigger, severity: rule.severity, severityBands: rule.severityBands },
      { trigger: src.trigger, severity: src.severity, severityBands: src.severityBands as unknown as SeverityBand[] | null },
    );
    rule.trigger = linked.trigger as Trigger;
    rule.severity = linked.severity;
    rule.severityBands = linked.severityBands ?? null;
  }
}

// ─── Entry point ────────────────────────────────────────────────────────────

export async function evaluateAllNotificationRules(): Promise<void> {
  const dbRules = await prisma.notificationRule.findMany({
    where: { enabled: true },
    include: { alertGroup: { select: { foldBy: true, name: true } } },
  });
  const rules: DbRule[] = dbRules.map((r) => {
    // Shape-v2 normalization: legacy rows (clearBehavior/targets) and v2 rows
    // (reset/actions) evaluate identically through the v2 view.
    const v2 = normalizeRuleToV2(r);
    return {
      id: r.id, name: r.name, description: r.description, severity: r.severity,
      trigger: r.trigger as unknown as Trigger,
      scope: (r.scope ?? {}) as RuleScope,
      reset: v2.reset,
      actions: v2.actions,
      cooldownSec: r.cooldownSec,
      messageTemplate: r.messageTemplate,
      emailComposition: (r.emailComposition ?? null) as EmailComposition | null,
      escalation: v2.escalation,
      severityBands: v2.severityBands,
      bandNotify: v2.bandNotify,
      resetActions: v2.resetActions,
      repeat: v2.repeat,
      // Not part of the v2 normalization — grouping is a real column on the
      // rule, deliberately not a key inside the trigger (a trigger key would
      // change triggerSignature and stop a grouped rule shadowing its
      // ungrouped sibling in the carve-out index, business rule 46).
      groupByAsset: r.groupByAsset === true,
      severityFromPriorityTag: r.severityFromPriorityTag === true,
      alertGroupId: r.alertGroupId ?? null,
      alertGroupFoldBy: r.alertGroup?.foldBy ?? null,
      alertGroupName: r.alertGroup?.name ?? null,
    };
  });
  await applyLinkedForecastLevels(rules);

  clearAssetDetailCache();
  // Arm the per-tick scope memo for the duration of this pass only. The
  // finally below disarms it even if the pass throws — left armed, an
  // operator's preview between ticks would answer from a stale snapshot.
  clearScopeAssetCache(true);
  try {

  // Precedence index: which asset_metric/asset_state rules can carve assets out
  // of which (same trigger signature, higher scope specificity). Built once.
  const shadowIndex = buildShadowIndex(rules);

  // Grouped alerts (business rule 75): the tick's sends, drained once every
  // rule has been evaluated rather than inside each rule's flush. A grouped
  // alert therefore sends ONCE per tick with the final member set, whatever
  // order its contributions arrived in.
  const pendingSends: PendingSends = new Map();
  // Live grouped alerts, keyed by groupKey. Loaded lazily and only when an
  // AlertGroup member actually needs it, so an install with no groups never
  // issues the query.
  const tickIndex = new TickAlertIndex();

  for (const rule of evaluationOrder(rules)) {
    try {
      if (rule.trigger.type === "composite") {
        await evaluateCompositeRule(rule, pendingSends, tickIndex);
      } else if (rule.trigger.type === "asset_metric" || rule.trigger.type === "asset_state" || rule.trigger.type === "host_metric") {
        await evaluateThresholdRule(rule, shadowIndex, pendingSends, tickIndex);
      }
    } catch (err) {
      await logEvent({ action: "notification.engine_error", actor: "system:notification-engine", level: "error", message: `Rule "${rule.name}" evaluation failed`, details: { ruleId: rule.id, err: (err as Error)?.message } }).catch(() => {});
    }
  }

  // After every rule, before the event tail: the alerts exist and their member
  // sets are final, so each one's message goes out exactly once. Best-effort,
  // like every other fan-out — a failed send must not cost the fleet a tick.
  try {
    // Grouped alerts whose first-send hold has ended join this drain. Only an
    // install with a grouping automation can hold one, so every other skips
    // the query.
    if (rules.some((r) => ruleGroupsByAsset(r))) {
      await releaseDueGroupSends(new Map(rules.map((r) => [r.id, r])), pendingSends, new Date());
    }
    await drainPendingSends(pendingSends);
  } catch (err) {
    await logEvent({ action: "notification.engine_error", actor: "system:notification-engine", level: "error", message: "Grouped-alert send drain failed", details: { err: (err as Error)?.message } }).catch(() => {});
  }

  try {
    await runEventTail(rules);
  } catch (err) {
    await logEvent({ action: "notification.engine_error", actor: "system:notification-engine", level: "error", message: "Event-tail evaluation failed", details: { err: (err as Error)?.message } }).catch(() => {});
  }

  try {
    await runEventRuleTimedClear(rules);
  } catch (err) {
    await logEvent({ action: "notification.engine_error", actor: "system:notification-engine", level: "error", message: "Event-rule timed clear failed", details: { err: (err as Error)?.message } }).catch(() => {});
  }

  } finally {
    clearScopeAssetCache(false);
  }
}

// ─── Preview (builder Test button) ──────────────────────────────────────────

export interface PreviewMatch {
  assetId: string | null;
  hostname: string | null;
  /** Display label, e.g. "CPU ON-DIE Temperature (temperature)". */
  dimension: string;
  /** The RAW dimension key the engine keys state on (a bare sensor name, an
   *  interface, a mount) — usable as a query argument without parsing the
   *  label apart. */
  dimensionKey?: string;
  value: number | string | boolean | null;
  meets: boolean;
  /** Hysteresis view (only when the draft has reset.mode=auto + clearThreshold):
   *  would a firing alert on this reading clear? A reading that neither meets
   *  nor clears sits in the dead band. */
  wouldClear?: boolean;
  inDeadBand?: boolean;
  /** Composite drafts only — per-condition breakdown, one row per asset.
   *  leafId is the trigger-tree path ("0", "1.2") so the wizard can highlight
   *  its builder rows; noData marks "false because absent", not measured. */
  leaves?: Array<{
    leafId: string;
    label: string;
    met: boolean;
    value: number | string | boolean | null;
    dimension: string;
    noData: boolean;
  }>;
  /** Composite drafts only — "k of n conditions met". */
  conditionsSummary?: string;
  /** Severity bands: the severity this value lands in (null = below tier 0). */
  severity?: string | null;
  /** Precedence: a more-specific same-trigger automation already covers this
   *  asset, so the draft won't alert on it. */
  excludedBy?: { ruleId: string; ruleName: string };
}

/** Precedence carve-out summary for a draft (both authoring directions). */
export interface CarveOutSummary {
  /** Direction 1 — assets carved OUT of this (more-general) draft by existing
   *  higher-rank same-trigger automations. */
  carvedOut?: { count: number; byRule: { ruleId: string; ruleName: string; count: number }[] };
  /** Direction 2 — existing lower-rank same-trigger automations this (more-
   *  specific) draft will remove assets FROM. */
  carvesFrom?: { ruleId: string; ruleName: string; count: number; sampleHostnames: string[] }[];
}

export interface PreviewResult {
  supported: boolean;
  note?: string;
  totalEvaluated: number;
  /** DISTINCT devices behind `totalEvaluated`. A per-dimension metric yields one
   *  reading per sensor / interface / mount, so a fleet of 8 firewalls with 6
   *  temperature sensors each evaluates 48 readings across 8 devices — the
   *  wizard must not report that as "48 devices". Absent for host-only drafts
   *  (no asset scope) and for the unsupported event/change note. */
  totalAssets?: number;
  /** Scope matches that are NOT monitored — counted, never listed. The filter
   *  still SELECTS those devices (a scope is a device filter, not a monitoring
   *  decision), but no trigger fires about them, so the count is stated rather
   *  than hidden. Only the device-list preview sets it; a metric preview has
   *  no readings for them either way. */
  unmonitoredCount?: number;
  /** Readings that meet the trigger right now, counted over EVERY evaluated
   *  reading rather than the capped `matches` window — the wizard's "N of M
   *  currently match" line reported the capped number before, which undercounts
   *  as soon as the fleet is bigger than the cap. */
  meetsCount: number;
  /** What is left after precedence carve-out — the readings / DISTINCT devices
   *  this draft will actually alert on. Present only when something was carved
   *  out (absent = nothing was, so `totalEvaluated` / `totalAssets` already are
   *  the covered counts). The wizard lists these, not the carved-out remainder:
   *  "who will this alert on" is the question the Devices step asks. */
  coveredEvaluated?: number;
  coveredAssets?: number;
  matches: PreviewMatch[];
  /** Rendered sample of the composed email (first match), when the draft has emailComposition. */
  emailPreview?: { subject: string; text: string; html?: string };
  /** Precedence carve-out (present only for asset_metric/asset_state drafts). */
  carveOut?: CarveOutSummary;
  /** Draft scope specificity (asset-scoped drafts) — drives the wizard's
   *  "Specificity" indicator + explains carve-out ranking. */
  specificity?: { rank: number; label: string };
}

/** A same-signature peer rule for carve-out computation. */
export interface CarveOutPeer {
  id: string;
  name: string;
  scope: RuleScope;
  rank: number;
  /** The peer trigger's device filter, when it has one. Coverage is scope AND
   *  filter — see peerCoversAsset. Optional so existing callers/tests that
   *  build unfiltered peers stay valid. */
  dimensionFilter?: Parameters<typeof deviceFilterMatch>[0];
}

/** Coverage test for a carve-out peer — the CarveOutPeer twin of
 *  peerCoversAsset, kept beside it so the preview and the engine agree. */
function carveOutPeerCovers(peer: CarveOutPeer, asset: ScopeAsset): boolean {
  if (!scopeMatchesAsset(peer.scope, asset)) return false;
  if (!peer.dimensionFilter) return true;
  const rec = peer.dimensionFilter as Record<string, string | undefined>;
  if (!DEVICE_FILTER_DIMENSIONS.some((d) => rec[d])) return true;
  return deviceFilterMatch(peer.dimensionFilter, asset);
}

/** Pure carve-out aggregation: given the draft's rank, the assets its scope
 *  matches, and the same-signature peer rules, compute per-asset excludedBy
 *  (direction 1) + the summary (dir 1 + dir 2). No DB access — unit-testable. */
export function carveOutAggregate(
  draftRank: number,
  scopeAssets: ScopeAsset[],
  peers: CarveOutPeer[],
): { excludedBy: Map<string, { ruleId: string; ruleName: string }>; summary: CarveOutSummary } {
  const excludedBy = new Map<string, { ruleId: string; ruleName: string }>();
  const higher = peers.filter((o) => o.rank > draftRank);
  const lower = peers.filter((o) => o.rank < draftRank);

  // Direction 1: assets a higher-rank same-signature rule already covers — the
  // draft won't alert on them. Attribute each to its highest-rank coverer.
  const byRule = new Map<string, { ruleName: string; count: number }>();
  for (const a of scopeAssets) {
    let best: CarveOutPeer | null = null;
    for (const o of higher) {
      if (carveOutPeerCovers(o, a) && (!best || o.rank > best.rank)) best = o;
    }
    if (best) {
      excludedBy.set(a.id, { ruleId: best.id, ruleName: best.name });
      const e = byRule.get(best.id) ?? { ruleName: best.name, count: 0 };
      e.count++;
      byRule.set(best.id, e);
    }
  }

  // Direction 2: lower-rank rules this (more-specific) draft will carve assets
  // from — the authoring warning "creating this removes N devices from X".
  const carvesFrom: NonNullable<CarveOutSummary["carvesFrom"]> = [];
  for (const o of lower) {
    const hit = scopeAssets.filter((a) => carveOutPeerCovers(o, a));
    if (hit.length) {
      carvesFrom.push({ ruleId: o.id, ruleName: o.name, count: hit.length, sampleHostnames: hit.slice(0, 5).map((a) => a.hostname ?? a.id) });
    }
  }

  const summary: CarveOutSummary = {};
  if (excludedBy.size) {
    summary.carvedOut = { count: excludedBy.size, byRule: Array.from(byRule.entries()).map(([ruleId, v]) => ({ ruleId, ruleName: v.ruleName, count: v.count })) };
  }
  if (carvesFrom.length) summary.carvesFrom = carvesFrom;
  return { excludedBy, summary };
}

/** Compute the precedence carve-out for a draft against the other enabled
 *  same-signature rules (both authoring directions): fetch peers, delegate to
 *  the pure carveOutAggregate. */
async function computeCarveOut(
  input: PreviewRuleInput,
  scopeAssets: ScopeAssetRow[],
): Promise<{ excludedBy: Map<string, { ruleId: string; ruleName: string }>; summary: CarveOutSummary }> {
  const sig = input.trigger ? triggerSignature(input.trigger) : null;
  if (!sig || scopeAssets.length === 0) return { excludedBy: new Map(), summary: {} };

  const others = await prisma.notificationRule.findMany({
    where: { enabled: true, ...(input.id ? { id: { not: input.id } } : {}) },
    select: { id: true, name: true, trigger: true, scope: true },
  });
  const peers: CarveOutPeer[] = others
    .filter((o) => triggerSignature(o.trigger as unknown as Trigger) === sig)
    .map((o) => ({
      id: o.id,
      name: o.name,
      scope: (o.scope ?? {}) as RuleScope,
      rank: scopeRank((o.scope ?? {}) as RuleScope),
      // A monitorStatus signature no longer pins the device filter, so peers in
      // this group may be filtered differently from the draft — carry it so
      // coverage is tested rather than assumed.
      dimensionFilter: (o.trigger as { dimensionFilter?: Parameters<typeof deviceFilterMatch>[0] } | null)?.dimensionFilter,
    }));
  if (peers.length === 0) return { excludedBy: new Map(), summary: {} };

  // Same reason as the engine tick: a peer may filter by interface even when the
  // draft does not, and carveOutPeerCovers reads the verdict off the row. The
  // rows arrive already decorated for the DRAFT's own leaves; this merges the
  // peers' on top.
  await decorateRelationLeafHits(scopeAssets, peers.map((p) => p.scope?.condition));

  return carveOutAggregate(scopeRank(input.scope), scopeAssets, peers);
}

/**
 * Stamp `excludedBy` on the carved-out matches, order them BEHIND the rest,
 * and count what is left. Sorts in place; returns the covered counts.
 *
 * The order matters because the caller caps the list at 200 rows and the
 * wizard's Devices step draws "the devices this automation will alert on" from
 * it. On an all-assets draft over a fleet already covered by per-type
 * automations the carved-out rows are the overwhelming majority (2254 of 2412
 * on the prod fleet), so a meets-only sort filled the entire window with
 * devices the draft can never fire about and the handful it does own never
 * appeared at all. Within each group the original meets-first order holds.
 */
export function applyCarveOutToMatches(
  matches: PreviewMatch[],
  excludedBy: Map<string, { ruleId: string; ruleName: string }>,
): { evaluated: number; assets: number } {
  for (const m of matches) {
    if (m.assetId && excludedBy.has(m.assetId)) m.excludedBy = excludedBy.get(m.assetId);
  }
  matches.sort((a, b) => Number(!!a.excludedBy) - Number(!!b.excludedBy) || Number(b.meets) - Number(a.meets));
  const keep = matches.filter((m) => !m.excludedBy);
  return { evaluated: keep.length, assets: new Set(keep.map((m) => m.assetId).filter(Boolean)).size };
}

/** A preview input with a linked forecast's levels swapped in, as the tick
 *  would evaluate it — a copy, the caller's input is untouched. */
async function previewInputWithLinkedLevels(input: PreviewRuleInput): Promise<PreviewRuleInput> {
  if (!input.trigger || !forecastLevelsSourceId(input.trigger)) return input;
  const copy = { ...input, severityBands: input.severityBands ?? null } as PreviewRuleInput & { severityBands: SeverityBand[] | null };
  await applyLinkedForecastLevels([copy as unknown as Pick<DbRule, "trigger" | "severity" | "severityBands">]);
  return copy;
}

/** Dry-run a draft rule against current data with NO writes. A draft without
 *  a trigger is a SCOPE-ONLY preview: list the devices the scope matches
 *  (the wizard's asset-filtering step). */
/** Draft DbRule assembled from a preview input — what both preview paths render templates against. */
function draftRuleForPreview(input: PreviewRuleInput, trigger: DbRule["trigger"]): DbRule {
  return {
    id: "", name: input.name, description: input.description ?? null, severity: input.severity,
    trigger, scope: input.scope, resetActions: input.resetActions ?? null, repeat: input.repeat ?? null,
    reset: input.reset, actions: input.actions, cooldownSec: input.cooldownSec ?? null,
    messageTemplate: input.messageTemplate ?? null,
    emailComposition: input.emailComposition, escalation: normalizeEscalationToV2(input.escalation),
    severityBands: input.severityBands, bandNotify: input.bandNotify,
    // A preview writes nothing, so grouping cannot change what it reports per
    // reading — but the draft still carries the operator's choice so the
    // preview's own grouped roll-up ("47 interfaces → 12 alerts") can count it.
    groupByAsset: input.groupByAsset === true,
    // A preview writes nothing and joins nothing, so it never resolves a group.
    alertGroupId: null,
  };
}

/**
 * Rendered composed-email sample for a preview — templates only, no recipient
 * resolution. Direct asset fetch (not the per-tick cache — preview runs in
 * the web process).
 */
async function renderPreviewEmail(
  draft: DbRule,
  composition: NonNullable<PreviewRuleInput["emailComposition"]>,
  sample: Reading,
  fireInfo?: CompositeFireInfo,
): Promise<NonNullable<PreviewResult["emailPreview"]>> {
  const detail = sample.assetId
    ? await prisma.asset.findUnique({ where: { id: sample.assetId }, select: ASSET_DETAIL_SELECT })
    : null;
  const ctx = buildTemplateContext({
    ...readingContextParts(draft, sample, new Date(), fireInfo),
    assetDetail: detail ? { ...detail, status: String(detail.status) } : null,
  });
  ctx["message"] = renderMessage(draft, sample, ctx);
  const composed = buildComposedEmail(composition, ctx);
  return { subject: composed.subject, text: composed.text, html: composed.html };
}

export async function previewRule(rawInput: PreviewRuleInput): Promise<PreviewResult> {
  const input = await previewInputWithLinkedLevels(rawInput);
  const trigger = input.trigger;
  let readings: Reading[] = [];

  if (!trigger) {
    // Device-list preview: MONITORED devices are what the operator is choosing
    // between, so they're what the list and the count report. The unmonitored
    // remainder is stated rather than hidden — the filter still selects those
    // devices, they just can't trigger anything (assetCanTrigger). Loaded
    // UNFILTERED for exactly that reason: the count is the point.
    const all = await loadScopeAssets(input.scope);
    const assets = all.filter((a) => a.monitored);
    const listed: PreviewMatch[] = assets.map((a) => ({
      assetId: a.id,
      hostname: a.hostname,
      dimension: "",
      value: null,
      meets: true,
    }));
    // Precedence carve-out (business rule 18): when the wizard passes the
    // draft's trigger, devices a more-specific same-trigger automation already
    // covers are stamped and ordered last, and the covered counts say how many
    // are left — the same computation the Test step and the engine use, so the
    // Devices step cannot disagree with who the automation will alert on.
    const carve = input.carveOutTrigger
      ? await computeCarveOut({ ...input, trigger: input.carveOutTrigger }, assets)
      : null;
    const covered = carve && carve.excludedBy.size ? applyCarveOutToMatches(listed, carve.excludedBy) : undefined;
    const sigTrigger = input.carveOutTrigger;
    return {
      supported: true,
      totalEvaluated: assets.length,
      totalAssets: assets.length,
      meetsCount: assets.length,
      unmonitoredCount: all.length - assets.length,
      ...(covered ? { coveredEvaluated: covered.evaluated, coveredAssets: covered.assets } : {}),
      matches: listed.slice(0, 200),
      ...(carve && (carve.summary.carvedOut || carve.summary.carvesFrom) ? { carveOut: carve.summary } : {}),
      ...(sigTrigger && (sigTrigger.type === "asset_metric" || sigTrigger.type === "asset_state")
        ? { specificity: { rank: scopeRank(input.scope), label: scopeRankLabel(scopeRank(input.scope)) } }
        : {}),
    };
  }

  if (trigger.type === "composite") {
    return previewCompositeRule(trigger, input);
  }

  let scopeAssets: ScopeAssetRow[] = [];
  if (trigger.type === "host_metric") {
    const r = await resolveHostMetricReading(trigger);
    readings = r ? [r] : [];
  } else if (trigger.type === "asset_metric") {
    scopeAssets = await loadScopeAssets(scopeForTrigger(input.scope, trigger), { monitoredOnly: true });
    readings = await resolveAssetMetricReadings(trigger, scopeAssets, undefined, undefined, forecastLevelsOf(trigger, input.severity, input.severityBands));
    if (pathTriggerIncludesServer(trigger)) readings = [...readings, ...(await serverPathReadings(trigger))];
  } else if (trigger.type === "asset_state") {
    scopeAssets = await loadScopeAssets(input.scope, { monitoredOnly: true });
    readings = await resolveAssetStateReadings(trigger, scopeAssets);
  } else {
    // Event / change drafts have nothing to evaluate against current data —
    // they fire on new audit events. What they DO have, once the operator
    // narrows them (business rule 46), is a device filter with a definite
    // membership right now, and that is the half the Devices step is asking
    // about. So: list it, and say plainly that the list is who it would fire
    // ABOUT rather than who is currently triggering it.
    const eventNote = "Event and change automations fire on new audit events, so there's nothing to evaluate against current data.";
    if (scopeIsUnconstrained(input.scope)) {
      return { supported: false, note: eventNote, totalEvaluated: 0, meetsCount: 0, matches: [] };
    }
    const listed = await previewRule({ ...input, trigger: undefined });
    return { ...listed, note: eventNote + " These are the devices the filter selects — the automation only fires about these." };
  }

  // Severity bands: the tier a value lands in (numeric triggers only).
  const banded = !!(input.severityBands && input.severityBands.length) && (trigger.type === "asset_metric" || trigger.type === "host_metric");
  const bandSevOf = (v: number | string | boolean | null): string | null =>
    banded && (trigger.type === "asset_metric" || trigger.type === "host_metric")
      ? severityForValue(trigger.operator, trigger.threshold, input.severity as Severity, input.severityBands as SeverityBand[], typeof v === "number" ? v : null)
      : null;

  const showHysteresis = input.reset.mode === "auto" && input.reset.clearThreshold != null;
  const matches: PreviewMatch[] = readings.map((r) => {
    const meets = readingMeets(trigger, r.value);
    const base: PreviewMatch = { assetId: r.assetId || null, hostname: r.hostname, dimension: r.dimLabel, dimensionKey: r.dimKey, value: r.value, meets };
    if (banded) base.severity = bandSevOf(r.value);
    if (showHysteresis) {
      const wouldClear = recoveredMeets(trigger, input.reset, r.value);
      base.wouldClear = wouldClear;
      base.inDeadBand = !meets && !wouldClear;
    }
    return base;
  });
  matches.sort((a, b) => Number(b.meets) - Number(a.meets));

  // Precedence carve-out (both authoring directions) for asset-scoped drafts.
  const { excludedBy, summary: carveOut } = await computeCarveOut(input, scopeAssets);
  const covered = excludedBy.size ? applyCarveOutToMatches(matches, excludedBy) : undefined;

  // Rendered sample of the composed email against the best reading (first
  // matching, else first evaluated) — templates only, no recipient resolution.
  let emailPreview: PreviewResult["emailPreview"];
  // Composition or not: every email notify action now renders through the
  // shared default template, so a draft that customized nothing still has a
  // real email worth previewing.
  if (readings.length > 0) {
    const draft = draftRuleForPreview(input, trigger);
    const sample = readings.find((r) => readingMeets(trigger, r.value)) ?? readings[0];
    emailPreview = await renderPreviewEmail(draft, input.emailComposition ?? {}, sample);
  }

  return {
    supported: true,
    totalEvaluated: readings.length,
    // Counted over every reading, not the capped window below — the cap now
    // orders by carve-out first, so a count taken from it would move with the
    // precedence picture rather than with the data.
    meetsCount: matches.filter((m) => m.meets).length,
    // Per-dimension metrics fan out to several readings per device; the device
    // count is what the wizard headlines. Host drafts have no asset scope.
    ...(trigger.type === "host_metric"
      ? {}
      : { totalAssets: new Set(readings.map((r) => r.assetId).filter(Boolean)).size }),
    ...(covered ? { coveredEvaluated: covered.evaluated, coveredAssets: covered.assets } : {}),
    matches: matches.slice(0, 200),
    emailPreview,
    ...(carveOut.carvedOut || carveOut.carvesFrom ? { carveOut } : {}),
    ...(trigger.type === "asset_metric" || trigger.type === "asset_state"
      ? { specificity: { rank: scopeRank(input.scope), label: scopeRankLabel(scopeRank(input.scope)) } }
      : {}),
  };
}

/** Composite dry-run: one PreviewMatch per asset with a per-leaf breakdown
 *  (met / measured-false / noData) in tree order. Suppression is NOT applied —
 *  preview answers "would this fire on current data", not "is it silenced". */
async function previewCompositeRule(trigger: CompositeTrigger, input: PreviewRuleInput): Promise<PreviewResult> {
  const assets = trigger.kind === "host" ? [HOST_PSEUDO_ASSET] : await loadScopeAssets(scopeForTrigger(input.scope, trigger), { monitoredOnly: true });
  const leaves = collectLeafRefs(trigger);
  const truths = await resolveLeafTruths(leaves, assets);

  const matches: PreviewMatch[] = [];
  let evaluated = 0;
  const outcomes = new Map<string, CompositeOutcome>();
  for (const a of assets) {
    const outcome = compositeOutcomeForAsset(trigger, a.id, leaves, truths);
    if (!outcome.hasAnyReading) continue; // nothing measured — not evaluated
    outcomes.set(a.id, outcome);
    evaluated++;
    matches.push({
      assetId: a.id || null,
      hostname: a.hostname,
      dimension: "",
      value: null,
      meets: outcome.meets,
      leaves: leaves.map(({ leafId, leaf }) => {
        const t = truths.get(leafId)?.get(a.id);
        const src = t?.witness ?? t?.sample ?? null;
        return {
          leafId,
          label: leafConditionLabel(leaf),
          met: t?.met === true,
          value: src?.value ?? null,
          dimension: src?.dimLabel ?? "",
          noData: !t?.hasReading,
        };
      }),
      conditionsSummary: `${outcome.metLeaves.length} of ${outcome.totalLeaves} conditions met`,
    });
  }
  matches.sort((a, b) => Number(b.meets) - Number(a.meets));

  let emailPreview: PreviewResult["emailPreview"];
  if (input.emailComposition && matches.length > 0) {
    const draft = draftRuleForPreview(input, trigger);
    const best = matches[0];
    const outcome = outcomes.get(best.assetId ?? "")!;
    const sample: Reading = { assetId: best.assetId ?? "", hostname: best.hostname, tags: [], dimKey: "", dimLabel: "", value: null };
    emailPreview = await renderPreviewEmail(draft, input.emailComposition, sample, compositeFireInfo(outcome));
  }

  // Composite drafts already evaluate ONE row per asset, so the two counts agree.
  return {
    supported: true,
    totalEvaluated: evaluated,
    meetsCount: matches.filter((m) => m.meets).length,
    ...(trigger.kind === "host" ? {} : { totalAssets: evaluated }),
    matches: matches.slice(0, 200),
    emailPreview,
  };
}

/** How many of the draft's devices the in-app example's picker offers. */
const MESSAGE_EXAMPLE_CANDIDATE_CAP = 200;

/**
 * Which catalogued tokens this trigger can ever give a value — the wizard's
 * variable list shows the rest folded away as "not used by this trigger".
 * Answers TemplateVariable.appliesTo from the same predicates the fire and
 * delivery paths gate on (dimensionNounOf, chartTokensForAlert,
 * INTERFACE_DIMENSION_METRICS, processRankingForMetric,
 * ruleAlertsWhenDependencyDown), so the list cannot offer a token the alert
 * will silently drop. A multiple-conditions trigger counts a token when ANY of
 * its leaves would — except the per-reading ones (component, interface,
 * processes, a scoped chart), which a composite alert never fills: it is one
 * alert per device with no single metric behind it.
 */
export function applicableTemplateTokens(trigger: Trigger | null | undefined): string[] {
  type Leafish = { type: string; metric?: string; field?: string; changeType?: string };
  const t = trigger as (Leafish & { kind?: string }) | null | undefined;
  const isHost = !!t && (t.type === "host_metric" || (t.type === "composite" && t.kind === "host"));
  const isComposite = t?.type === "composite";
  const isEvent = t?.type === "event" || t?.type === "change";
  const keyOf = (x: Leafish): string | null =>
    x.type === "asset_metric" || x.type === "host_metric" ? x.metric ?? null
      : x.type === "asset_state" ? x.field ?? null
        // An SD-WAN failover is the one change event charted as a metric.
        : x.type === "change" && x.changeType === "sdwan_failover" ? "sdwanSelectedMember"
          : null;
  const metricKey = t && !isComposite ? keyOf(t) : null;
  // A chart needs a device to read samples for; a host trigger has none. A
  // WAN port and a mount are taken as present — the list says what CAN render,
  // the email decides what does. The sensor chart is the exception: delivery
  // hands every alert's dimension over as a "sensor name", so only a sensor
  // trigger has one that names a real sensor.
  const charts: Set<ChartToken> = !t || isHost
    ? new Set()
    : chartTokensForAlert(CHART_TOKENS, metricKey, { port: true, sensor: chartTokenForMetric(metricKey) === "chart.sensor", mount: true });
  if (charts.size && !isComposite && chartTokenForMetric(metricKey)) charts.add("chart.trigger");
  const has: Record<TemplateVariableScope, boolean> = {
    device: !!t && !isHost,
    metric: !!t && !isComposite && t.type !== "event",
    threshold: !!t && (t.type === "asset_metric" || t.type === "asset_state" || t.type === "host_metric"),
    component: !!t && !isComposite && dimensionNounOf(t) !== "",
    composite: isComposite,
    event: isEvent,
    chart: charts.size > 0,
    interface: !!metricKey && t?.type !== "change" && INTERFACE_DIMENSION_METRICS.has(metricKey),
    processes: !isHost && !!metricKey && processRankingForMetric(metricKey) !== null,
    dependency: !!t && ruleAlertsWhenDependencyDown(t as Trigger),
    path: !!metricKey && PATH_GRAPH_METRICS.has(metricKey),
    forecast: !!metricKey && (FORECAST_HORIZON_METRICS as readonly string[]).includes(metricKey),
  };
  return TEMPLATE_VARIABLES
    .filter((v) => {
      if (!v.appliesTo) return true;
      if (v.appliesTo === "chart") return charts.has(v.token.slice(1, -1) as ChartToken);
      return has[v.appliesTo];
    })
    .map((v) => v.token);
}

export interface MessageExampleResult {
  /** The devices the example can be about — the draft's monitored scope, capped. */
  candidates: Array<{ id: string; hostname: string | null }>;
  /** More devices matched than `candidates` carries. */
  truncated: boolean;
  /** The device the example is about; null for a host trigger or an empty scope. */
  asset: { id: string; hostname: string | null } | null;
  /** The in-app alert text, rendered exactly the way a fire renders it. */
  message: string;
  severity: string;
  /** Token (no braces) → what it renders to for this device. Deferred tokens
   *  ({ack}, {chart.*} …) are absent: they are filled at delivery time. */
  values: Record<string, string>;
  /** The draft has no readings for this device right now — {value} is "n/a". */
  noReading: boolean;
  /** Tokens this trigger can give a value (applicableTemplateTokens). */
  applicable: string[];
}

/**
 * The wizard's In-app Alert example: the draft's message rendered against ONE
 * real device from its own scope — `assetId` when it is in scope, otherwise a
 * random pick — through the same context builder and `renderMessage` a fire
 * uses, so the example cannot word itself differently from the real alert.
 *
 * Read-only, like previewRule. The value is the device's CURRENT reading (the
 * first one that meets the trigger, else the first at all); an event/change
 * trigger has no reading to take, so its `{value}` is a stand-in that says so.
 */
export async function previewAlertMessage(rawInput: PreviewRuleInput, assetId?: string | null): Promise<MessageExampleResult> {
  const input = await previewInputWithLinkedLevels(rawInput);
  const trigger = input.trigger;
  const isHost = !!trigger && (trigger.type === "host_metric" || (trigger.type === "composite" && trigger.kind === "host"));
  const scopeAssets = isHost ? [] : await loadScopeAssets(scopeForTrigger(input.scope, trigger), { monitoredOnly: true });
  const candidates = scopeAssets
    .map((a) => ({ id: a.id, hostname: a.hostname }))
    .sort((a, b) => (a.hostname ?? a.id).localeCompare(b.hostname ?? b.id));
  const picked = isHost
    ? null
    : scopeAssets.find((a) => a.id === assetId) ?? (scopeAssets.length ? scopeAssets[Math.floor(Math.random() * scopeAssets.length)] : null);

  // The draft's trigger, or a stand-in state trigger for a draft that has none
  // yet — readingContextParts / renderMessage need SOME trigger to word from.
  const draftTrigger = (trigger ?? { type: "asset_state", field: "monitorStatus", operator: "==", value: "down" }) as DbRule["trigger"];
  const draft = draftRuleForPreview(input, draftTrigger);

  let reading: Reading = {
    assetId: picked?.id ?? "",
    hostname: picked?.hostname ?? (isHost ? "Polaris" : null),
    tags: [], dimKey: "", dimLabel: "", value: null,
  };
  let fireInfo: CompositeFireInfo | undefined;
  let noReading = false;
  if (trigger && trigger.type === "host_metric") {
    const r = await resolveHostMetricReading(trigger);
    if (r) reading = r; else noReading = true;
  } else if (picked && trigger && (trigger.type === "asset_metric" || trigger.type === "asset_state")) {
    const rs = trigger.type === "asset_metric"
      ? await resolveAssetMetricReadings(trigger, [picked], undefined, undefined, forecastLevelsOf(trigger, input.severity, input.severityBands))
      : await resolveAssetStateReadings(trigger, [picked]);
    const r = rs.find((x) => readingMeets(trigger, x.value)) ?? rs[0];
    if (r) reading = r; else noReading = true;
  } else if (trigger && trigger.type === "composite") {
    const assets = trigger.kind === "host" ? [HOST_PSEUDO_ASSET] : picked ? [picked] : [];
    if (assets.length) {
      const leaves = collectLeafRefs(trigger);
      const truths = await resolveLeafTruths(leaves, assets);
      const outcome = compositeOutcomeForAsset(trigger, assets[0].id, leaves, truths);
      if (outcome.hasAnyReading) fireInfo = compositeFireInfo(outcome); else noReading = true;
    }
  }

  const severity = (trigger && (trigger.type === "asset_metric" || trigger.type === "host_metric") && input.severityBands && input.severityBands.length && typeof reading.value === "number")
    ? severityForValue(trigger.operator, trigger.threshold, input.severity as Severity, input.severityBands as SeverityBand[], reading.value) ?? input.severity
    : input.severity;

  const detail = picked
    ? await prisma.asset.findUnique({ where: { id: picked.id }, select: ASSET_DETAIL_SELECT })
    : null;
  const isEvent = !!trigger && (trigger.type === "event" || trigger.type === "change");
  const eventStandIn = "(the source event’s own message)";
  const eventAction = trigger && trigger.type === "event" ? trigger.actionPattern ?? ""
    : trigger && trigger.type === "change" ? trigger.changeType ?? "" : "";
  const parts: TemplateContextParts = isEvent
    ? {
      asset: picked?.hostname ?? "",
      metric: eventAction,
      value: eventStandIn,
      threshold: "",
      metricLabel: triggerTokenParts(trigger as never).metricLabel,
      dimension: "",
      severity,
      time: new Date(),
      link: notificationsPageUrl(),
      ruleName: draft.name,
      ruleDescription: draft.description,
      event: { action: eventAction || null, message: eventStandIn, resourceName: picked?.hostname ?? null, resourceType: picked ? "asset" : null },
      triggerSummary: triggerSummary({ trigger: trigger as never, eventResource: picked?.hostname ?? null }),
    }
    : { ...readingContextParts(draft, reading, new Date(), fireInfo), severity };
  const ctx = buildTemplateContext({
    ...parts,
    assetDetail: detail ? { ...detail, status: String(detail.status) } : null,
  });
  let message: string;
  if (isEvent) {
    const tmpl = draft.messageTemplate;
    message = tmpl && tmpl.trim() ? renderNotificationTemplate(tmpl, ctx) : `${draft.name}: ${eventStandIn}`;
  } else {
    message = renderMessage(draft, reading, ctx);
  }
  ctx["message"] = message;

  return {
    candidates: candidates.slice(0, MESSAGE_EXAMPLE_CANDIDATE_CAP),
    truncated: candidates.length > MESSAGE_EXAMPLE_CANDIDATE_CAP,
    asset: picked ? { id: picked.id, hostname: picked.hostname } : null,
    message,
    severity,
    values: ctx,
    noReading,
    applicable: applicableTemplateTokens(trigger),
  };
}
