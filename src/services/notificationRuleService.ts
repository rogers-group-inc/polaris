/**
 * src/services/notificationRuleService.ts
 *
 * Notification RULE business logic: scope matching (which assets a rule
 * applies to), the "rules matching this asset" lookup behind the asset-details
 * Notifications tab, and (Stage 4) rule CRUD + the change-type subscription
 * cache. Scope matching is shared by the asset tab and the builder's preview
 * so they can't drift.
 */

import { restoreMaskedActionHeaders } from "../utils/actionHeaderMask.js";
import { prisma } from "../db.js";
import { decorateSubnetNameHits } from "./scopeRelationIndex.js";
import { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventLogService.js";
import { createTtlCache } from "../utils/ttlCache.js";
import type { RuleScope, Trigger, RuleInput, Severity, CompositeLeaf, TriggerConditionGroup } from "./notificationTypes.js";
import {
  isAssetScopedTrigger,
  isTriggerLeaf,
  resolveTierLadder,
  severityRank,
  hwSensorFilterMatches,
  pathCheckFilterMatches,
  deviceFilterMatch,
  interfacePatternMatch,
  interfaceTagMatch,
  CHANGE_TYPE_ACTIONS,
  legacyMirrorOfV2,
  normalizeRuleToV2,
  allRuleActionRefs,
  refreshMatchedResetSnapshots,
  type RuleActionRef,
  type RuleActionCarrier,
  notifyChannelIds,
  rebootActionHasTo,
  scriptEmailChannelIds,
  scriptEmailHasTo,
  buildShadowIndex,
  isAssetShadowed,
  triggerSignature,
  scopeRank,
  forecastLevelsSourceId,
  isForecastLevelSource,
  linkForecastLevels,
  type SeverityBand,
} from "./notificationTypes.js";
import { isBlockedOutboundHost } from "../utils/netGuard.js";
import { listRegions, REGION_TAG_CATEGORY } from "./mapRegionService.js";
import { regionLevelIndex } from "./regionHierarchyService.js";
import { invalidateDownDetectionCache } from "./downDetectionService.js";
import { bumpQuietTimeCache } from "./quietTimeHoldService.js";
import { scopeMatchesAsset, scopeForTrigger } from "./notificationTypes.js";
import { sdwanFilterSelects } from "../utils/sdwanDimensions.js";
import { METRIC_DIMENSIONS } from "./notificationTypes/dimensions.js";

/**
 * Scope membership (ScopeAsset + scopeMatchesAsset) now lives in
 * notificationTypes beside the condition evaluator it delegates to, so that
 * downDetectionService can reach it without importing this module — which
 * imports downDetectionService to invalidate its cache on every rule write.
 * Re-exported here because the engine, the routes and the tests have always
 * imported it from this path.
 */
export { scopeMatchesAsset, type ScopeAsset } from "./notificationTypes.js";

/**
 * Enabled, asset-scoped rules whose scope matches the given asset. Backs the
 * asset-details Alerts tab's "automations that can trigger for this asset"
 * table. One findMany + in-memory filter (rule counts are small).
 *
 * `carveOut` applies the engine's specificity precedence (business rule 18): a
 * rule a more-specific same-signature peer has taken this asset from never
 * evaluates for it, so it cannot trigger here — the Alerts tab listed
 * "High CPU utilization" (all assets) beside "Server High CPU utilization"
 * (servers) until this. Off by default because `getMetricSeverityTiers`
 * deliberately wants the superseded rules too.
 *
 * Rows go out through `withV2` like every other read path: clicking a name in
 * that table opens the SAME edit wizard the Automations page uses, and a
 * pre-v2 row handed over with NULL reset/actions would open with its actions
 * missing and save them away.
 *
 * Scope is matched through `scopeForTrigger` (business rule 85(f)), never the
 * raw stored scope: a Path Monitor automation saved as "All assets" can only
 * alert on an agent host, and listing it on every asset claimed otherwise.
 */
export async function findRulesMatchingAsset(assetId: string, opts: { carveOut?: boolean } = {}) {
  const { rules, shadowedIds } = await loadRulesMatchingAsset(assetId);
  return (opts.carveOut ? rules.filter((r) => !shadowedIds.has(r.id)) : rules).map(withV2);
}

/**
 * The scope-matching enabled asset rules for one asset, plus the ids among
 * them a more-specific same-signature peer has carved this asset out of
 * (business rule 18). One read serves both answers, so a caller that needs
 * the full list AND the precedence (getMetricSeverityTierResolver) reads once.
 */
async function loadRulesMatchingAsset(assetId: string) {
  const asset = await prisma.asset.findUnique({
    where: { id: assetId },
    // managedAgent: the `agentInstalled` condition field reads it on this
    // single-asset path (a 1:1 row, so joining it unconditionally is cheaper
    // than walking every rule's tree first).
    select: { id: true, assetType: true, tags: true, discoveredByIntegrationId: true, manufacturer: true, model: true, ipAddress: true, hostname: true, os: true, status: true, managedAgent: { select: { installStatus: true } } },
  });
  if (!asset) return { rules: [], shadowedIds: new Set<string>() };

  const all = await prisma.notificationRule.findMany({
    where: { enabled: true },
    orderBy: { name: "asc" },
  });

  const views = all.map((r) => ({ id: r.id, trigger: r.trigger as unknown as Trigger, scope: (r.scope ?? {}) as RuleScope }));
  // Subnet-NAME leaves read the registry; a no-op (no query) without one.
  await decorateSubnetNameHits([asset], views.map((v) => v.scope.condition));
  // Indexed over the whole enabled set, as the engine does — a peer need not
  // be listed to supersede. In-memory over a small rule set, so it is built
  // whether or not the caller asked for the carve-out.
  const shadowIndex = buildShadowIndex(views);
  const shadowedIds = new Set<string>();
  const rules = all.filter((_r, i) => {
    const v = views[i];
    if (!isAssetScopedTrigger(v.trigger)) return false;
    // The EFFECTIVE scope, as the engine evaluates it (business rule 85(f)):
    // a Path Monitor automation's pool is its scope AND "Polaris Agent
    // installed", so one stored as All assets lists on agent hosts only.
    if (!scopeMatchesAsset(scopeForTrigger(v.scope, v.trigger), asset)) return false;
    const sig = triggerSignature(v.trigger);
    if (sig && isAssetShadowed(shadowIndex, v, sig, scopeRank(v.scope), asset)) shadowedIds.add(v.id);
    return true;
  });
  return { rules, shadowedIds };
}

/** One severity threshold that applies to a charted metric on one asset. */
export interface MetricSeverityTier {
  severity: Severity;
  /** Ordered comparator — ">"/">=" color ABOVE the threshold, "<"/"<=" BELOW. */
  operator: ">" | ">=" | "<" | "<=";
  threshold: number;
  ruleId: string;
  ruleName: string;
}

/** Ordered comparators only: an `==`/`!=` trigger has no "worse in this
 *  direction" reading, so there is nothing to shade on a chart. */
function orderedOperator(op: string): MetricSeverityTier["operator"] | null {
  return op === ">" || op === ">=" || op === "<" || op === "<=" ? op : null;
}

/**
 * The severity thresholds that would fire on ONE asset's charted metric, so the
 * asset-detail chart can shade its line with the same numbers the engine
 * evaluates instead of a second copy of them.
 *
 * Sources, per enabled scope-matching automation (`findRulesMatchingAsset`):
 *  - a numeric single trigger on `metric` → its `resolveTierLadder` (tier 0 =
 *    the rule's own severity/threshold, plus every severity band on top);
 *  - a COMPOSITE trigger → each leaf on `metric` at the rule's severity (bands
 *    aren't valid on composites, so there's no ladder to resolve).
 *
 * `dimension` is the concrete thing being charted (a sensor's name + class);
 * a rule whose dimensionFilter doesn't select it is skipped — shading a fan's
 * chart with a temperature automation's 35 °C would be a lie. When two
 * automations set the same severity at different thresholds the MORE SENSITIVE
 * one wins (lowest for `>=`, highest for `<=`) — that's where that severity
 * first appears, which is what the shading is showing.
 *
 * Deliberately does NOT apply the rule-18 carve-out: precedence decides which
 * automation NOTIFIES, and a carved-out asset still crosses the same value. The
 * chart answers "what does this reading mean", not "which rule pages someone".
 * The exception is PRECEDENCE_METRICS (apChannelUtilPct): there the carve-out
 * IS applied, because per-model overrides are how those thresholds are set
 * and the radio chart must show the ones that alert.
 */
export async function getMetricSeverityTiers(
  assetId: string,
  metric: string,
  dimension?: MetricSeverityDimension,
): Promise<MetricSeverityTier[]> {
  return (await getMetricSeverityTierResolver(assetId))(metric, dimension);
}

/** The concrete thing a chart (or strip segment) draws — see getMetricSeverityTiers. */
export interface MetricSeverityDimension {
  sensorName?: string;
  sensorClass?: string;
  checkId?: string;
  /** SD-WAN pair (sdwan* metrics): a rule filtered to other health checks /
   *  members must not shade this one. */
  healthCheck?: string;
  link?: string;
  /** One interface (the interface error / throughput / FC charts, rule 159a):
   *  a rule whose name pattern or port-tag filter leaves this port out must
   *  not draw its bands on it. `alias` is matched as the engine does. */
  ifName?: string;
  alias?: string | null;
  /** One FortiAP radio's band (apChannelUtilPct): a rule filtered to another
   *  band must not shade this radio's chart. */
  radioBand?: string;
}

/**
 * Metrics whose chart shading DOES apply the rule-18 carve-out, unlike the
 * rest (see getMetricSeverityTiers). apChannelUtilPct: operators set per-model
 * utilization thresholds by scoping a more specific automation to a model, and
 * the radio chart must show the thresholds that will actually alert for that
 * radio — drawing the superseded fleet-wide rule's line beside the model's own
 * would show a threshold that never pages anyone on this AP.
 */
const PRECEDENCE_METRICS = new Set<string>(["apChannelUtilPct"]);

/**
 * getMetricSeverityTiers with the rule + asset reads hoisted: load once, then
 * ask for any number of (metric, dimension) pairs. The SD-WAN Members strip
 * asks for three metrics across every (health check, member) pair of a gate —
 * a dozen pairs — and one `findRulesMatchingAsset` per ask would be 36 reads
 * for one table.
 */
export async function getMetricSeverityTierResolver(
  assetId: string,
): Promise<(metric: string, dimension?: MetricSeverityDimension) => MetricSeverityTier[]> {
  const loaded = await loadRulesMatchingAsset(assetId);
  const rules = loaded.rules.map(withV2);
  // Metrics whose shading applies the rule-18 carve-out after all (see
  // PRECEDENCE_METRICS). Everything else keeps the superseded rules.
  const carvedOut = (metric: string, ruleId: string): boolean =>
    PRECEDENCE_METRICS.has(metric) && loaded.shadowedIds.has(ruleId);
  // A FortiAP radio chart is ONE radio on ONE band: a rule filtered to another
  // band never reads it (readings.ts narrows on `band` the same way).
  const radioBandSelects = (metric: string, df: unknown, dimension?: MetricSeverityDimension): boolean => {
    if (metric !== "apChannelUtilPct" || !dimension?.radioBand) return true;
    const want = (df as { radioBand?: string } | undefined)?.radioBand;
    return !want || want === dimension.radioBand;
  };
  // A trigger carrying device-identifier dimensions (hostname / IP / MAC /
  // manufacturer / model) only evaluates devices it matches — shading this
  // asset's chart with a rule that filters it out would paint thresholds that
  // can never fire here. Same predicate the engine narrows with
  // (deviceFilterMatch). Fetched once; rules is often empty but the extra
  // findUnique is one indexed row.
  const asset = rules.length
    ? await prisma.asset.findUnique({
        where: { id: assetId },
        select: { hostname: true, ipAddress: true, macAddress: true, manufacturer: true, model: true },
      })
    : null;
  const deviceFilterSelects = (df: Parameters<typeof deviceFilterMatch>[0]): boolean =>
    deviceFilterMatch(df, asset ?? {});
  // An SD-WAN chart / strip segment is ONE (health check, member) pair, and the
  // pair filter is any-of ("|"-joined terms, utils/sdwanDimensions).
  const sdwanSelects = (metric: string, df: unknown, dimension?: MetricSeverityDimension): boolean =>
    !metric.startsWith("sdwan") || !dimension?.healthCheck || !dimension.link
      || sdwanFilterSelects(df as { healthCheck?: string; link?: string } | undefined, { healthCheck: dimension.healthCheck, link: dimension.link });
  // An interface chart is ONE port: the engine's own name-pattern and port-tag
  // predicates decide whether a rule reads it. The asset's port tags are read
  // once, and only when some rule filters on a tag.
  const anyIfTag = rules.some((r) => JSON.stringify(r.trigger ?? {}).includes("\"ifTag\""));
  const preloadedTags = anyIfTag ? await prisma.assetInterfaceTag.findMany({ where: { assetId }, select: { ifName: true, tag: true } }) : [];
  const interfaceSelects = (metric: string, df: unknown, dimension?: MetricSeverityDimension): boolean => {
    if (!dimension?.ifName || !METRIC_DIMENSIONS[metric]?.includes("ifNamePattern")) return true;
    const f = (df ?? {}) as { ifNamePattern?: string; ifTag?: string };
    if (!interfacePatternMatch(dimension.ifName, dimension.alias ?? null, f.ifNamePattern)) return false;
    if (!f.ifTag) return true;
    return interfaceTagMatch(preloadedTags.filter((t) => t.ifName === dimension.ifName).map((t) => t.tag), f.ifTag);
  };

  return (metric, dimension) => {
    const collected: MetricSeverityTier[] = [];
    for (const row of rules) {
      const v2 = normalizeRuleToV2(row as Parameters<typeof normalizeRuleToV2>[0]);
      const trigger = row.trigger as unknown as Trigger;
      const ruleSeverity = String(row.severity) as Severity;
      const push = (op: string, threshold: unknown, severity: Severity) => {
        const operator = orderedOperator(op);
        if (!operator || typeof threshold !== "number" || !Number.isFinite(threshold)) return;
        collected.push({ severity, operator, threshold, ruleId: row.id, ruleName: row.name });
      };

      if (trigger.type === "asset_metric" && trigger.metric === metric) {
        if (carvedOut(metric, row.id)) continue;
        if (!deviceFilterSelects(trigger.dimensionFilter)) continue;
        if (!radioBandSelects(metric, trigger.dimensionFilter, dimension)) continue;
        if (metric === "hwSensorValue" && dimension && !hwSensorFilterMatches(trigger.dimensionFilter, dimension)) continue;
        // A path-check chart is ONE check's series: a rule filtered to another
        // check must not shade it.
        if (metric.startsWith("path") && dimension?.checkId && !pathCheckFilterMatches(trigger.dimensionFilter, dimension)) continue;
        if (!sdwanSelects(metric, trigger.dimensionFilter, dimension)) continue;
        if (!interfaceSelects(metric, trigger.dimensionFilter, dimension)) continue;
        for (const tier of resolveTierLadder(trigger.operator, trigger.threshold, ruleSeverity, trigger.forDurationSec ?? 0, v2.severityBands)) {
          push(tier.operator, tier.threshold, tier.severity as Severity);
        }
        continue;
      }

      if (trigger.type === "composite") {
        for (const leaf of collectCompositeMetricLeaves(trigger)) {
          if (leaf.type !== "asset_metric" || leaf.metric !== metric) continue;
          if (!deviceFilterSelects(leaf.dimensionFilter)) continue;
          if (!radioBandSelects(metric, leaf.dimensionFilter, dimension)) continue;
          if (metric === "hwSensorValue" && dimension && !hwSensorFilterMatches(leaf.dimensionFilter, dimension)) continue;
          if (metric.startsWith("path") && dimension?.checkId && !pathCheckFilterMatches(leaf.dimensionFilter, dimension)) continue;
          if (!sdwanSelects(metric, leaf.dimensionFilter, dimension)) continue;
          if (!interfaceSelects(metric, leaf.dimensionFilter, dimension)) continue;
          push(leaf.operator, leaf.threshold, ruleSeverity);
        }
      }
    }

    // One tier per severity: keep the most sensitive threshold in its direction.
    const bySeverity = new Map<string, MetricSeverityTier>();
    for (const t of collected) {
      const key = `${t.severity}|${t.operator === ">" || t.operator === ">=" ? "up" : "down"}`;
      const prev = bySeverity.get(key);
      if (!prev) { bySeverity.set(key, t); continue; }
      const moreSensitive = key.endsWith("up") ? t.threshold < prev.threshold : t.threshold > prev.threshold;
      if (moreSensitive) bySeverity.set(key, t);
    }
    return Array.from(bySeverity.values()).sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  };
}

/** Flatten a composite trigger's tree to its leaves (groups nest ≤3 deep).
 *  Starts from `children`, NOT the trigger itself: `isTriggerLeaf` is a
 *  `"type" in node` test and the composite root carries `type: "composite"`, so
 *  walking from the root would classify the whole tree as one leaf. */
function collectCompositeMetricLeaves(trigger: Extract<Trigger, { type: "composite" }>): CompositeLeaf[] {
  const out: CompositeLeaf[] = [];
  const walk = (node: TriggerConditionGroup | CompositeLeaf): void => {
    if (isTriggerLeaf(node)) { out.push(node); return; }
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of trigger.children ?? []) walk(child);
  return out;
}

/** How many distinct interface names the "Device interface" picker offers. A
 *  fleet reuses port names, so this is generous; the field accepts free text
 *  either way, so the cap bounds the payload and never the filter. */
const INTERFACE_NAME_OPTION_CAP = 500;

/** How many distinct VLAN-interface names one option label lists. */
const VLAN_OPTION_NAME_CAP = 3;

/**
 * The "Native VLAN" picker's options: every native VLAN a port of a matching
 * asset carries, numerically ordered, labelled with the names the fleet's VLAN
 * interfaces give that id. Different gates may name one id differently, so a
 * label lists up to VLAN_OPTION_NAME_CAP of them. Two grouped reads: the ids,
 * then the names for just those ids.
 */
async function listNativeVlanOptions(
  assetWhere: Prisma.AssetWhereInput,
): Promise<{ value: string; label: string }[]> {
  const idRows = await prisma.assetInterface.groupBy({
    by: ["nativeVlan"],
    where: { asset: assetWhere, nativeVlan: { not: null } },
  });
  const ids = idRows
    .map((r) => r.nativeVlan)
    .filter((n): n is number => n != null)
    .sort((a, b) => a - b);
  if (ids.length === 0) return [];
  const nameRows = await prisma.assetInterface.groupBy({
    by: ["vlanId", "ifName"],
    where: { ifType: "vlan", vlanId: { in: ids } },
    orderBy: [{ vlanId: "asc" }, { ifName: "asc" }],
  });
  const names = new Map<number, string[]>();
  for (const r of nameRows) {
    if (r.vlanId == null || !r.ifName) continue;
    const list = names.get(r.vlanId) ?? [];
    if (list.length < VLAN_OPTION_NAME_CAP) list.push(r.ifName);
    names.set(r.vlanId, list);
  }
  return ids.map((id) => {
    const named = names.get(id);
    return { value: String(id), label: named && named.length ? `${id} · ${named.join(" / ")}` : String(id) };
  });
}

/**
 * Option lists for the wizard's device-filtering pickers: distinct
 * manufacturers/models present in the inventory, the interface names the
 * monitored fleet reports + the defined (non-deprecated) IPAM subnets. Distinct
 * queries only — cheap at 2000 assets.
 */
export async function listScopeOptions(): Promise<{
  manufacturers: string[];
  models: string[];
  /** Distinct interface names the MONITORED fleet currently reports, for the
   *  condition builder's "Device interface" picker. Capped — see the query. */
  interfaceNames: string[];
  /** Distinct SSIDs the MONITORED fleet is currently broadcasting, for the
   *  "Broadcast SSID" picker. Same monitored-only rule: an SSID only
   *  unmonitored APs carry is a choice that cannot produce an alert. */
  ssids: string[];
  /** Distinct native VLANs the monitored fleet's ports carry, for the "Native
   *  VLAN" picker, each labelled with the names VLAN interfaces give it
   *  ("30 · Users_VL30"). A VLAN with no named interface reads as the bare id. */
  nativeVlans: { value: string; label: string }[];
  subnets: { id: string; name: string; cidr: string }[];
  /** The IPAM blocks, for the condition builder's "IP block" picker. Unfiltered
   *  by monitoring for the same reason `subnets` is — this is the address plan,
   *  not inventory — and there is no deprecated state on a block to exclude. */
  ipBlocks: { id: string; name: string; cidr: string }[];
  regions: string[];
  /** How deep region NESTING goes right now (1 = nothing is nested), plus the
   *  derived level of each region keyed by its LOWER-CASED name. The two
   *  recipient pickers read `maxLevel` to decide how many "Asset's L<n> Region
   *  Users" entries to offer; the address book's Regions list reads `byName`
   *  for its Level column. Both ride this payload for the same reason the
   *  region names do, since GET /map/regions is gated `mapRegions:read`.
   *  `byName` levels are the GLOBAL derived level — display only. Routing walks
   *  the containment edges instead (see regionHierarchyService), because a
   *  global level is asset-relative-wrong on an uneven tree. */
  regionLevels: { maxLevel: number; byName: Record<string, number> };
  roles: { id: string; name: string }[];
  /** The TAG REGISTRY, for the recipient pickers' Tags list — every operator
   *  tag an automation can route to, with the category it is filed under so the
   *  list groups the way the registry page does. Distinct from `tags` on the
   *  filter-schema payloads, which is the set of tags the INVENTORY currently
   *  carries: a tag can scope users without being on a single device, and
   *  routing to it still reaches them. Map Regions rows are excluded — they are
   *  the region catalogue under another name, already carried (with levels) by
   *  `regions`, and routing to a region matches region tags ONLY. */
  tagCatalog: { name: string; category: string }[];
}> {
  // MONITORED devices only. These lists exist to be picked from, and a
  // manufacturer or model that only unmonitored inventory reports is a choice
  // that can't produce a metric alert — offering it is how an operator builds a
  // filter, sees it match nothing, and distrusts the picker. Deliberately NOT
  // applied to matching: `scopeWhere` still selects unmonitored devices, because
  // event and change triggers fire on them. The subnet list is IPAM, not
  // inventory, so it is unfiltered by the same reasoning.
  const monitoredOnly = { monitored: true } as const;
  const [mfrRows, modelRows, ifNameRows, ssidRows, nativeVlans, subnets, ipBlocks, recipientCatalog] = await Promise.all([
    prisma.asset.findMany({
      select: { manufacturer: true },
      distinct: ["manufacturer"],
      where: { ...monitoredOnly, manufacturer: { not: null } },
      orderBy: { manufacturer: "asc" },
    }),
    prisma.asset.findMany({
      select: { model: true },
      distinct: ["model"],
      where: { ...monitoredOnly, model: { not: null } },
      orderBy: { model: "asc" },
    }),
    // Interface names for the "Device interface" condition field. A real GROUP
    // BY (not a client-side dedupe) because AssetInterface is the largest
    // current-state table in the schema — tens of thousands of rows at 2000
    // devices, collapsing to a couple of hundred distinct names, since a fleet
    // of switches names its ports the same way. Capped: past a few hundred the
    // combobox is a scroll rather than a picker, and free text still matches
    // whatever the cap left out.
    prisma.assetInterface.groupBy({
      by: ["ifName"],
      where: { asset: monitoredOnly },
      orderBy: { ifName: "asc" },
      take: INTERFACE_NAME_OPTION_CAP,
    }).catch(() => [] as { ifName: string }[]),
    // The SSIDs the monitored fleet is currently broadcasting, for the
    // "Broadcast SSID" condition field. Tiny next to the interface list — a
    // site runs a handful of SSIDs across hundreds of APs — but grouped in
    // the database for the same reason: the rows are per (AP, radio, VAP).
    prisma.assetApVap.groupBy({
      by: ["ssid"],
      where: { asset: monitoredOnly, ssid: { not: null } },
      orderBy: { ssid: "asc" },
      take: INTERFACE_NAME_OPTION_CAP,
    }).catch(() => [] as { ssid: string | null }[]),
    // The native VLANs for the "Native VLAN" condition field — at most 4094
    // ids, grouped in the database like the two lists above.
    listNativeVlanOptions(monitoredOnly).catch(() => [] as { value: string; label: string }[]),
    prisma.subnet.findMany({
      select: { id: true, name: true, cidr: true },
      where: { status: { not: "deprecated" } },
      orderBy: { cidr: "asc" },
    }),
    // The IP blocks those subnets hang off, for the "IP block" condition field.
    // Tens of rows on the largest install — this is the top of the IPAM tree,
    // not a per-device table — so it needs neither a cap nor a distinct pass.
    prisma.ipBlock.findMany({
      select: { id: true, name: true, cidr: true },
      orderBy: { cidr: "asc" },
    }),
    // The recipient catalogue (regions, their levels, roles, tags) — shared
    // with the firmware-upgrade / reboot dialogs' picker (listRecipientCatalog).
    listRecipientCatalog(),
  ]);
  return {
    manufacturers: mfrRows.map((r) => r.manufacturer).filter((m): m is string => !!m && m.trim() !== ""),
    models: modelRows.map((r) => r.model).filter((m): m is string => !!m && m.trim() !== ""),
    interfaceNames: ifNameRows.map((r) => r.ifName).filter((n) => !!n && n.trim() !== ""),
    ssids: ssidRows.map((r) => r.ssid).filter((n): n is string => !!n && n.trim() !== ""),
    nativeVlans,
    subnets,
    ipBlocks,
    ...recipientCatalog,
  };
}

/**
 * What a recipient picker needs to name non-address recipients: the map-region
 * catalogue (bare names) with each region's nesting level, the roles (by id),
 * and the tag registry minus the Map Regions category. Part of
 * `listScopeOptions` (the automations wizard), and on its own the catalogue the
 * firmware-upgrade and reboot dialogs' picker reads at `assets:write`
 * (operationNotifyService.notifyPickerCatalog) — the wizard's whole payload
 * would run the fleet-wide distinct queries for nothing.
 */
export async function listRecipientCatalog(): Promise<{
  regions: string[];
  regionLevels: { maxLevel: number; byName: Record<string, number> };
  roles: { id: string; name: string }[];
  tagCatalog: { name: string; category: string }[];
}> {
  const [regions, regionLevelsOut, roles, tagRows] = await Promise.all([
    // The map-region catalogue rides THIS payload rather than being fetched
    // from GET /map/regions, which is gated `mapRegions:read` — an operator who
    // can build an automation may not hold that key, and the region picker
    // would silently degrade to free text. This endpoint is already behind
    // automationManagement:read, which the wizard has by definition.
    listRegions().catch(() => []),
    // Nesting depth for the level-scoped recipient entries, and the per-region
    // level the address book displays. Falls back to a flat catalogue on
    // failure, which makes the pickers offer no level entries at all rather
    // than offering ones that resolve to nobody — and leaves the Level column
    // blank rather than claiming everything is L1.
    regionLevelIndex()
      .then((ix) => ({
        maxLevel: ix.maxLevel,
        // The index is already keyed by the normalized (bare, lower-cased)
        // name, so a caller looks a region up without re-deriving that.
        byName: Object.fromEntries(Array.from(ix.byName, ([k, e]) => [k, e.level])),
      }))
      .catch(() => ({ maxLevel: 1, byName: {} as Record<string, number> })),
    // Roles for the recipient picker's role tokens. Ids, not names: a rename
    // must never silently reroute an automation. Rides this payload for the
    // same reason regions do — GET /roles is gated `roles:read`, which an
    // automation editor may not hold.
    prisma.role.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }).catch(() => []),
    // The tag registry, for the same reason the region catalogue rides here:
    // GET /server-settings/tags is behind serverSettingsSystem:read, which
    // someone editing an automation or browsing the address book need not hold.
    // Tiny table — a few dozen rows on the largest install.
    prisma.tag
      .findMany({
        select: { name: true, category: true },
        where: { category: { not: REGION_TAG_CATEGORY } },
        orderBy: [{ category: "asc" }, { name: "asc" }],
      })
      .catch(() => [] as { name: string; category: string | null }[]),
  ]);
  return {
    // Bare names — how User/GroupMapping.regionTags store them. The
    // `region:` prefix exists only on ASSET tags.
    regions: regions.map((r) => r.name).filter((n) => !!n && n.trim() !== "").sort(),
    regionLevels: regionLevelsOut,
    roles,
    tagCatalog: tagRows
      .filter((t) => !!t.name && t.name.trim() !== "")
      .map((t) => ({ name: t.name, category: (t.category || "General").trim() || "General" })),
  };
}

// ─── Change-type subscription cache ─────────────────────────────────────────
// The persist* functions only diff + emit change-Events when at least one
// enabled `change` rule subscribes to that change type — zero overhead
// otherwise. Refreshed lazily (TTL) and on every rule write via
// bumpChangeSubscriptions().

// createTtlCache (2026-08 audit) replaces the hand-rolled value+timestamp
// pair — same TTL/invalidation semantics plus in-flight coalescing.
const SUBSCRIPTION_TTL_MS = 60_000;
const _subscriptionCache = createTtlCache<Set<string>>({ ttlMs: SUBSCRIPTION_TTL_MS, maxEntries: 1 });

function bumpChangeSubscriptions(): void {
  _subscriptionCache.invalidate();
}

function getSubscribedChangeActions(): Promise<Set<string>> {
  return _subscriptionCache.getOrCompute("", async () => {
    const rules = await prisma.notificationRule.findMany({
      where: { enabled: true },
      select: { trigger: true },
    });
    const actions = new Set<string>();
    for (const r of rules) {
      const t = r.trigger as unknown as Trigger;
      if (t.type === "change") {
        const action = CHANGE_TYPE_ACTIONS[t.changeType];
        if (action) actions.add(action);
      }
    }
    return actions;
  });
}

/** Is any enabled change-rule subscribed to this change action? */
export async function isChangeActionSubscribed(action: string): Promise<boolean> {
  const actions = await getSubscribedChangeActions();
  return actions.has(action);
}

// ─── Rule CRUD ──────────────────────────────────────────────────────────────

/**
 * Validate every reference a v2 rule's actions carry — TOP-LEVEL actions and
 * escalation-tier actions alike (tiers normalize through
 * normalizeEscalationToV2, so legacy email tiers validate as their converted
 * notify actions; the email-only tier restriction is gone — escalation v2
 * tiers take any action type):
 *   - notify.channelId must exist (any channel type),
 *   - api_call.url host must pass the outbound SSRF guard (friendly 400 at
 *     save beats a silent fire-time failure),
 *   - script.scriptId must resolve to an ENABLED registry script whose
 *     runTarget is compatible with the action's runOn.
 * (The automationScripts=write gate on rules carrying script actions is
 * enforced at the route layer — permissions are not a service concern.)
 */
/**
 * Business rule 145's shape checks. The linking fields mean something only on a
 * reset action — a trigger action that "matches" another would be a loop, and an
 * escalation tier has nothing to reset — and a link must name ONE trigger
 * Notify, so two firing Notify actions may not share an id.
 */
export function assertResetLinks(all: RuleActionRef[]): void {
  const firingIds = new Set<string>();
  for (const { action, label, where } of all) {
    if (action.type !== "notify") continue;
    if (where !== "reset" && (action.matchActionId || action.customized !== undefined || action.resetEscalation)) {
      throw new AppError(400, `${label}: only a reset action can match a trigger action or reset an escalation`);
    }
    if (where === "fire" && action.id) {
      if (firingIds.has(action.id)) throw new AppError(400, `${label}: two notify actions share the id "${action.id}"`);
      firingIds.add(action.id);
    }
    if (where === "reset" && action.resetEscalation && !action.matchActionId) {
      throw new AppError(400, `${label}: an escalation reset needs the trigger action it answers for`);
    }
  }
}

/** Keep each matched reset row's stored copy equal to its trigger action
 *  (business rule 145) — mutates `input.resetActions`. */
export function applyResetSnapshots(input: RuleActionCarrier): void {
  // Both lists must be in hand: an update that omits `actions` (an alert
  // group's partial PUT) would otherwise read every link as dangling.
  if (!Array.isArray(input.resetActions) || !Array.isArray(input.actions)) return;
  input.resetActions = refreshMatchedResetSnapshots(input).resetActions;
}

// Exported for the alert-group writers (business rule 114(a)): a group's
// actions / reset actions / escalation run through the same save-time checks.
export async function assertActionRefs(input: RuleActionCarrier): Promise<void> {
  // Canonical walk over EVERY place actions live — top-level (+ their
  // per-action escalation tiers), rule-level escalation tiers, severity-band
  // actions (+ their per-action tiers), band-level tiers, and the dedicated
  // resolved actions — so a new action location can't escape these checks.
  const all = allRuleActionRefs(input);
  assertResetLinks(all);

  const notifyRefs: { label: string; channelId: string; broadcast: boolean }[] = [];
  // One entry per ACTION (not per channel) for the checks that are about the
  // action as a whole — the broadcast modes and the channelId/channelIds
  // coherence rule.
  const notifyActions: { label: string; channelIds: string[]; broadcast: boolean }[] = [];
  const scriptRefs: { label: string; scriptId: string; runOn: string }[] = [];
  const scriptEmailRefs: { label: string; channelId: string }[] = [];
  for (const { action, label, where } of all) {
    if (action.type === "reboot") {
      // Business rule 115(c): a recovery is no reason to reboot anything.
      if (where === "reset" || where === "resolved") {
        throw new AppError(400, `${label}: a reboot cannot run when the alert recovers — put it on the alert's own actions, a severity band or an escalation tier`);
      }
      for (const e of action.notifyEmails ?? []) {
        const v = String(e ?? "").trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new AppError(400, `${label}: "${e}" is not an email address`);
      }
      // Someone always hears the outcome (the booking's own invariant), and a
      // Cc/Bcc-only list has no To to send it to.
      if (!rebootActionHasTo(action)) throw new AppError(400, `${label}: name at least one To recipient for the reboot's result`);
      continue;
    }
    if (action.type === "notify") {
      // channelId is the lossless single-channel mirror every pre-multi-channel
      // reader still uses, so the two views must agree. Refused rather than
      // repaired: a payload whose primary channel isn't its first channel is a
      // client bug, and picking one of the two answers is how an alert quietly
      // goes to the wrong destination.
      if (action.channelIds && action.channelIds[0] !== action.channelId) {
        throw new AppError(400, `${label}: channelId must be the first entry of channelIds`);
      }
      const chIds = notifyChannelIds(action);
      if (action.channelIds && new Set(action.channelIds).size !== action.channelIds.length) {
        throw new AppError(400, `${label}: the same delivery channel is listed twice`);
      }
      notifyActions.push({
        label,
        channelIds: chIds,
        // The two BROADCAST modes are Web-Push-only; flagged here so the
        // channel-type check below can reject them without a second walk.
        // `recipientRegions` is deliberately NOT in this set any more: naming
        // specific regions is now a recipient TOKEN the address-book picker
        // offers on every routed channel, so an email rule holding one is a
        // state the builder renders and can edit back out — which was the whole
        // reason for the restriction.
        broadcast: !!(action.recipientAllUsers || action.recipientAllRegions),
      });
      for (const channelId of chIds) {
        notifyRefs.push({ label, channelId, broadcast: false });
      }
    } else if (action.type === "api_call") {
      let host = "";
      try {
        host = new URL(action.url).hostname;
      } catch {
        throw new AppError(400, `${label}: api_call URL is not a valid URL`);
      }
      if (isBlockedOutboundHost(host)) {
        throw new AppError(400, `${label}: api_call host "${host}" is blocked (loopback/link-local/metadata addresses are not allowed)`);
      }
    } else if (action.type === "script") {
      scriptRefs.push({ label, scriptId: action.scriptId, runOn: action.runOn });
      // Business rule 190: the send pass is a server-run thing — an agent
      // script would have to carry the pass off the host to use it.
      if (action.email) {
        if (action.runOn !== "server") {
          throw new AppError(400, `${label}: only a script that runs on the Polaris server can send email through a Polaris channel`);
        }
        // Rule 190(a): the notify action's channel checklist and To/Cc/Bcc —
        // at least one channel, and someone in To (a Cc/Bcc-only list has no
        // To line to send to, the same reason the reboot action needs one).
        const chIds = scriptEmailChannelIds(action.email);
        if (chIds.length === 0) throw new AppError(400, `${label}: pick the email channel the script sends through`);
        if (!scriptEmailHasTo(action.email)) throw new AppError(400, `${label}: name at least one To recipient the script may email`);
        for (const channelId of chIds) scriptEmailRefs.push({ label, channelId });
      }
    }
    // `event` references nothing — no channel, script or URL to validate.
  }

  if (scriptRefs.length > 0) {
    const scripts = await prisma.automationScript.findMany({
      where: { id: { in: Array.from(new Set(scriptRefs.map((s) => s.scriptId))) } },
      select: { id: true, name: true, enabled: true, runTarget: true },
    });
    const scriptById = new Map(scripts.map((s) => [s.id, s]));
    for (const ref of scriptRefs) {
      const script = scriptById.get(ref.scriptId);
      if (!script) throw new AppError(400, `${ref.label}: references a script that no longer exists in the registry`);
      if (!script.enabled) throw new AppError(400, `${ref.label}: script "${script.name}" is disabled`);
      if (script.runTarget !== "either" && script.runTarget !== ref.runOn) {
        throw new AppError(400, `${ref.label}: script "${script.name}" only runs on ${script.runTarget}, but the action requests ${ref.runOn}`);
      }
    }
  }

  if (scriptEmailRefs.length > 0) {
    const rows = await prisma.notificationChannel.findMany({
      where: { id: { in: Array.from(new Set(scriptEmailRefs.map((r) => r.channelId))) } },
      select: { id: true, type: true },
    });
    const typeOf = new Map(rows.map((c) => [c.id, c.type]));
    for (const ref of scriptEmailRefs) {
      const t = typeOf.get(ref.channelId);
      if (!t) throw new AppError(400, `${ref.label}: the script's email channel no longer exists`);
      if (t !== "smtp" && t !== "oauth_m365") throw new AppError(400, `${ref.label}: the script's email channel must be an email channel (SMTP or Microsoft 365)`);
    }
  }

  const channelIds = Array.from(new Set(notifyRefs.map((r) => r.channelId)));
  if (channelIds.length === 0) return;
  const channels = await prisma.notificationChannel.findMany({
    where: { id: { in: channelIds } },
    select: { id: true, type: true },
  });
  const known = new Map(channels.map((c) => [c.id, c.type]));
  for (const ref of notifyRefs) {
    if (!known.has(ref.channelId)) {
      throw new AppError(400, `${ref.label}: references a delivery channel that no longer exists`);
    }
  }
  // Keep the stored shape renderable: the builder only offers the broadcast
  // modes on Web Push, so an action holding them with NO push channel at all
  // would be a state no UI can show or edit back out. A MIXED action (push +
  // email) keeps them — the builder renders the toggles as soon as one push
  // channel is selected, and expandDeliveries applies them to the push half
  // only, so the email half never silently inherits a fleet-wide broadcast.
  for (const ref of notifyActions) {
    if (ref.broadcast && !ref.channelIds.some((id) => known.get(id) === "web_push")) {
      throw new AppError(
        400,
        `${ref.label}: "all users" / "all regions" broadcast is only available on a Web Push channel — pick recipients (people, roles or named regions) explicitly for email and chat channels`,
      );
    }
  }
}

/** Attach the v2 view to a stored row: rows written before the v2 cutover
 *  (or restored from pre-upgrade backups) carry NULL reset/actions — fill
 *  them from the normalizer so API consumers always see the v2 shape. */
function withV2<T extends { reset: unknown; actions: unknown }>(row: T): T {
  if (row.reset && Array.isArray(row.actions)) return row;
  const v2 = normalizeRuleToV2(row as Parameters<typeof normalizeRuleToV2>[0]);
  return { ...row, reset: v2.reset, actions: v2.actions };
}

// The AlertGroup an automation delivers through (business rule 75). Joined on
// the read paths the builder uses, so the wizard's actions step can say "this
// is delivered by <group>" — editing recipients that no longer run, with no
// way to find that out, is the one failure mode the banner exists to prevent.
const ALERT_GROUP_INCLUDE = { alertGroup: { select: { id: true, name: true, enabled: true } } } as const;

export async function listRules() {
  const rows = await prisma.notificationRule.findMany({ orderBy: { createdAt: "desc" }, include: ALERT_GROUP_INCLUDE });
  return rows.map(withV2);
}

async function getRule(id: string) {
  const rule = await prisma.notificationRule.findUnique({ where: { id }, include: ALERT_GROUP_INCLUDE });
  if (!rule) throw new AppError(404, "Notification rule not found");
  return withV2(rule);
}

/**
 * A forecast that takes its levels from another automation
 * (`trigger.levelsFromRuleId`): refuse a source that cannot lend them, and
 * store the source's levels on the forecast now (`linkForecastLevels`). The
 * engine re-reads the source at every evaluation, so the stored copy only
 * matters if the source is later deleted — the forecast then keeps the levels
 * it last had rather than losing its threshold. Mutates `input`.
 */
async function applyForecastLevelLink(input: RuleInput, selfId: string | null): Promise<void> {
  const sourceId = forecastLevelsSourceId(input.trigger);
  if (!sourceId) return;
  if (sourceId === selfId) throw new AppError(400, "A forecast cannot take its levels from itself");
  const source = await prisma.notificationRule.findUnique({
    where: { id: sourceId },
    select: { trigger: true, severity: true, severityBands: true },
  });
  if (!source) throw new AppError(400, "The automation this forecast takes its levels from no longer exists");
  const metric = (input.trigger as { metric: string }).metric;
  if (!isForecastLevelSource(source.trigger, metric)) {
    throw new AppError(400, "A forecast can only take its levels from a single Memory utilization condition compared with > or >=");
  }
  const linked = linkForecastLevels(
    { trigger: input.trigger, severity: input.severity, severityBands: input.severityBands as SeverityBand[] | null | undefined },
    { trigger: source.trigger, severity: source.severity, severityBands: source.severityBands as unknown as SeverityBand[] | null },
  );
  input.trigger = linked.trigger as Trigger;
  input.severity = linked.severity as Severity;
  input.severityBands = linked.severityBands as RuleInput["severityBands"];
}

export async function createRule(input: RuleInput, actor?: string) {
  // A masked api_call header on a create has nothing to restore from (rule 114(h)).
  restoreMaskedActionHeaders(input, null);
  applyResetSnapshots(input as RuleActionCarrier);
  await assertActionRefs(input);
  await applyForecastLevelLink(input, null);
  const mirror = legacyMirrorOfV2(input.reset, input.actions);
  const rule = await prisma.notificationRule.create({
    data: {
      name: input.name,
      description: input.description ?? null,
      enabled: input.enabled,
      severity: input.severity,
      trigger: input.trigger as any,
      scope: input.scope as any,
      reset: input.reset as any,
      actions: input.actions as any,
      // Lossless legacy mirror — keeps the pre-wizard UI + pre-upgrade
      // backups coherent. Derived, never authoritative (readers prefer v2).
      clearBehavior: mirror.clearBehavior,
      clearAfterSec: mirror.clearAfterSec,
      targets: mirror.targets as any,
      cooldownSec: input.cooldownSec ?? null,
      messageTemplate: input.messageTemplate ?? null,
      requireAckNote: input.requireAckNote === true,
      groupByAsset: input.groupByAsset === true,
      severityFromPriorityTag: input.severityFromPriorityTag === true,
      channels: input.channels,
      emailComposition: (input.emailComposition ?? undefined) as any,
      escalation: (input.escalation ?? undefined) as any,
      severityBands: (input.severityBands ?? undefined) as any,
      bandNotify: (input.bandNotify ?? undefined) as any,
      resetActions: (input.resetActions ?? undefined) as any,
      repeat: (input.repeat ?? undefined) as any,
      quietTime: (input.quietTime ?? undefined) as any,
      createdBy: actor ?? null,
    },
  });
  bumpChangeSubscriptions();
  bumpQuietTimeCache();
  // Unconditional: an edit can turn a rule INTO or OUT OF a down-detection
  // rule, so gating on "was it one?" would miss half the transitions.
  invalidateDownDetectionCache();
  await logEvent({
    action: "notification_rule.created",
    resourceType: "notification-rule",
    resourceId: rule.id,
    resourceName: rule.name,
    actor,
    message: `Notification rule "${rule.name}" created (${input.trigger.type})`,
    details: { triggerType: input.trigger.type, severity: input.severity },
  });
  return rule;
}

/** What makes two triggers "the same condition" for state-row continuity.
 *  A changed identity (type/kind/metric/field/changeType) means the stored
 *  NotificationRuleState rows describe a DIFFERENT condition — left in place
 *  they linger firing forever (per-dimension rows under a now-composite rule,
 *  a cpu row under a now-temperature rule). Threshold/operator/tree edits keep
 *  the identity: the state keys stay meaningful and re-evaluate next tick. */
export function triggerIdentityOf(trigger: Trigger): string {
  switch (trigger.type) {
    case "asset_metric": case "host_metric": return `${trigger.type}:${trigger.metric}`;
    case "asset_state": return `asset_state:${trigger.field}`;
    case "composite": return `composite:${trigger.kind}`;
    case "change": return `change:${trigger.changeType}`;
    default: return trigger.type;
  }
}

export async function updateRule(id: string, input: RuleInput, actor?: string) {
  const existing = await getRule(id); // 404 if missing
  // The edit form echoes masked api_call headers; put the stored values back
  // (same url + header name only — rule 114(h)).
  restoreMaskedActionHeaders(input, existing);
  applyResetSnapshots(input as RuleActionCarrier);
  await assertActionRefs(input);
  await applyForecastLevelLink(input, id);
  const identityChanged =
    triggerIdentityOf(existing.trigger as unknown as Trigger) !== triggerIdentityOf(input.trigger);
  // GROUPED ALERTS (business rule 75). Turning the per-device fold on or off
  // changes the SHAPE of this automation's alerts — one per device instead of
  // one per component — and a live alert cannot be reshaped in place: the
  // firing branch is a no-op for a steadily-firing condition, so nothing would
  // change until every component recovered, and an operator who ticked the box
  // mid-storm would conclude it did not work.
  //
  // Deliberately NOT part of triggerIdentityOf: that string also feeds the
  // carve-out shadow index, and a grouped automation must keep shadowing its
  // ungrouped sibling (business rule 46).
  const regrouped = (existing.groupByAsset === true) !== (input.groupByAsset === true);
  const mirror = legacyMirrorOfV2(input.reset, input.actions);
  // Nullable-Json semantics: undefined (field absent) leaves the stored value
  // unchanged; explicit null clears it (Prisma.DbNull).
  const jsonOrClear = (v: unknown) => (v === undefined ? undefined : v === null ? Prisma.DbNull : (v as any));
  const rule = await prisma.notificationRule.update({
    where: { id },
    data: {
      name: input.name,
      description: input.description ?? null,
      enabled: input.enabled,
      severity: input.severity,
      trigger: input.trigger as any,
      scope: input.scope as any,
      reset: input.reset as any,
      actions: input.actions as any,
      clearBehavior: mirror.clearBehavior,
      clearAfterSec: mirror.clearAfterSec,
      targets: mirror.targets as any,
      cooldownSec: input.cooldownSec ?? null,
      messageTemplate: input.messageTemplate ?? null,
      requireAckNote: input.requireAckNote === true,
      groupByAsset: input.groupByAsset === true,
      severityFromPriorityTag: input.severityFromPriorityTag === true,
      channels: input.channels,
      emailComposition: jsonOrClear(input.emailComposition),
      escalation: jsonOrClear(input.escalation),
      severityBands: jsonOrClear(input.severityBands),
      bandNotify: jsonOrClear(input.bandNotify),
      resetActions: jsonOrClear(input.resetActions),
      repeat: jsonOrClear(input.repeat),
      quietTime: jsonOrClear(input.quietTime),
    },
  });
  bumpQuietTimeCache();
  // The trigger now describes a different condition — the old state rows (and
  // their active alerts) are about something that no longer exists. Clear the
  // alerts + drop the rows so nothing lingers firing under a stale key; the
  // next tick re-evaluates from scratch (cooldown restarts — an edited
  // trigger is a new condition). DISABLING gets the same cleanup: the engine
  // only evaluates enabled rules, so a disabled rule's active alerts would
  // otherwise sit uncleared forever (still counted by every widget). Clearing
  // by ruleId (not via state-row notificationIds) also catches stragglers.
  const disabling = existing.enabled && input.enabled === false;
  if (identityChanged || disabling || regrouped) {
    await prisma.notification.updateMany({
      where: { ruleId: id, cleared: false },
      data: {
        cleared: true,
        clearedBy: identityChanged ? "system:rule-edited" : disabling ? "system:rule-disabled" : "system:rule-regrouped",
        clearedAt: new Date(),
      },
    });
    await prisma.notificationRuleState.deleteMany({ where: { ruleId: id } });
  }
  bumpChangeSubscriptions();
  // Unconditional: an edit can turn a rule INTO or OUT OF a down-detection
  // rule, so gating on "was it one?" would miss half the transitions.
  invalidateDownDetectionCache();
  await logEvent({
    action: "notification_rule.updated",
    resourceType: "notification-rule",
    resourceId: rule.id,
    resourceName: rule.name,
    actor,
    message: `Notification rule "${rule.name}" updated`,
    details: { triggerType: input.trigger.type, enabled: input.enabled, ...(identityChanged ? { triggerIdentityChanged: true } : {}) },
  });
  return rule;
}

export async function deleteRule(id: string, actor?: string) {
  const rule = await getRule(id);
  // Clear the rule's ACTIVE alerts first: the cascade drops the state rows,
  // so nothing could ever auto-clear them after the delete — they'd sit in
  // every active-alert feed forever. Soft-clear keeps them as history.
  await prisma.notification.updateMany({
    where: { ruleId: id, cleared: false },
    data: { cleared: true, clearedBy: "system:rule-deleted", clearedAt: new Date() },
  });
  // Cascade drops NotificationRuleState; existing notifications keep ruleId
  // set to null (onDelete: SetNull) so history survives.
  await prisma.notificationRule.delete({ where: { id } });
  bumpChangeSubscriptions();
  bumpQuietTimeCache();
  // Unconditional: an edit can turn a rule INTO or OUT OF a down-detection
  // rule, so gating on "was it one?" would miss half the transitions.
  invalidateDownDetectionCache();
  await logEvent({
    action: "notification_rule.deleted",
    resourceType: "notification-rule",
    resourceId: id,
    resourceName: rule.name,
    actor,
    message: `Notification rule "${rule.name}" deleted`,
  });
}
