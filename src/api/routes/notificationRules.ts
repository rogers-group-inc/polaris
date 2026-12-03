/**
 * src/api/routes/notificationRules.ts — notification RULE CRUD (Manage tab).
 *
 * Mounted at /api/v1/notification-rules.
 *   GET  /         automationManagement:read       (list)
 *   GET  /schema   automationManagement:read       (builder vocabulary)
 *   POST /dimension-values  automationManagement:read  (values the draft's
 *        devices report for a metric dimension — the sensor-class picker)
 *   POST /poll-cadence      automationManagement:read  (how often those devices
 *        take the reading — the wizard counts its holds in polls)
 *   POST /preview  automationManagement:write  (dry-run a draft)
 *   POST /message-example  automationManagement:write  (the In-app Alert
 *        card's example: the draft's message rendered for one of its devices)
 *   GET / PUT /capacity-alert-hold  automationManagement:read / write  (the
 *        global capacity alert hold, business rule 105 — set from the event
 *        trigger step of a capacity.* automation)
 *   POST / PUT/:id / DELETE/:id   automationManagement:write  (CRUD)
 *   GET  /:id/removal-impact  automationManagement:read  (down-detection impact)
 *   POST /test-delivery  automationManagement:write, session callers only
 *
 * Validation via ruleInputSchema (notificationTypes); business logic in
 * notificationRuleService; preview/dry-run in notificationEngine.
 */

import { withBrokenReferences } from "../../services/actionReferenceService.js";
import { maskActionHeaders } from "../../utils/actionHeaderMask.js";
import { Router } from "express";
import type { Request } from "express";
import { z } from "zod";
import { requirePermission, hasPermission } from "../middleware/permissions.js";
import { AppError } from "../../utils/errors.js";
import { ruleInputSchema, previewInputSchema, buildSchemaCatalog, allRuleActionRefs, scopeSchema, type RuleActionCarrier } from "../../services/notificationTypes.js";
import { listRules, createRule, updateRule, deleteRule, listScopeOptions } from "../../services/notificationRuleService.js";
import { previewDownDetectionRemoval } from "../../services/downDetectionService.js";
import { previewRule, previewAlertMessage } from "../../services/notificationEngine.js";
import { listDimensionValues, dimensionPickerMeta, listCustomWidgetCatalog, listEntityTableCatalog } from "../../services/notificationDimensionService.js";
import { resolveScopeCadence } from "../../services/notificationCadenceService.js";
import { listRecipientUsers } from "../../services/notificationRecipientService.js";
import { listStateProbes } from "../../services/manufacturerProfileService.js";
import { listCheckCatalog } from "../../services/pathCheckService.js";
import { runTestDelivery } from "../../services/automationTestService.js";
import {
  getCapacityTransitionState,
  setCapacityAlertHoldMinutes,
  CAPACITY_ALERT_HOLD_MAX_MINUTES,
} from "../../services/capacityService.js";
import { logEvent } from "./events.js";

const notificationRulesRouter = Router();

notificationRulesRouter.get("/", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    // api_call headers are secrets: masked in every response (rule 114(h)).
    // Rule 177: each row says what it names that no longer exists.
    res.json({ rules: maskActionHeaders(await withBrokenReferences(await listRules())) });
  } catch (err) { next(err); }
});

// Static path BEFORE any "/:id" so it isn't captured as an id.
// `dimensionPickers` is merged in here rather than inside buildSchemaCatalog so
// notificationTypes doesn't have to import the dimension service (which imports
// the engine, which imports notificationTypes — a cycle).
// `stateProbes` rides along for the same reason: the builder needs each state
// probe's NAME (its dimension value is a registry UUID) and its two state LABELS
// ("Alarm" / "OK"), so the 0/1 value control and the trigger sentence read in the
// operator's own words instead of "== 1". Sourced from the profile cache.
notificationRulesRouter.get("/schema", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    res.json({
      ...buildSchemaCatalog(),
      dimensionPickers: dimensionPickerMeta(),
      stateProbes: listStateProbes(),
      // Same reason as stateProbes: a path* condition's `checkId` is an id, and
      // the builder's sentences must name the check, never the id.
      pathChecks: await listCheckCatalog(),
      // And a customWidgetValue condition's `widgetId` — a UUID or `ga:` key.
      customWidgets: await listCustomWidgetCatalog(),
      // And an entityRowState / entityRowLevel condition's `entityWidgetId`.
      entityTables: listEntityTableCatalog().map((w) => ({ id: w.id, name: w.name, source: w.source, hasLevels: w.hasLevels })),
    });
  } catch (err) { next(err); }
});

// Scope-picker option lists for the wizard's device-filtering step: distinct
// manufacturers/models actually present in the inventory + the defined IPAM
// subnets (name + cidr, non-deprecated). Types come from /asset-types.
notificationRulesRouter.get("/scope-options", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    res.json(await listScopeOptions());
  } catch (err) { next(err); }
});

// Users for the rule-builder recipient picker (individual-account targets).
// Gated by automationManagement (a rule editor needs it) rather than
// users:read, since those are distinct permissions.
notificationRulesRouter.get("/recipient-users", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    res.json({ users: await listRecipientUsers() });
  } catch (err) { next(err); }
});

// How long a capacity severity change must hold before the capacityWatch job
// writes it as an Event (business rule 105). One global setting — it decides
// when the capacity.* Event exists at all — but it is set from the wizard's
// event trigger step, beside the automations that fire on it. GET carries the
// recorded severity and any change being waited out, for the status line.
const capacityAlertHoldSchema = z
  .object({ minutes: z.number().int().min(0).max(CAPACITY_ALERT_HOLD_MAX_MINUTES) })
  .strict();

notificationRulesRouter.get("/capacity-alert-hold", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    res.json(await getCapacityTransitionState());
  } catch (err) { next(err); }
});

notificationRulesRouter.put("/capacity-alert-hold", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const { minutes } = capacityAlertHoldSchema.parse(req.body ?? {});
    const before = (await getCapacityTransitionState()).holdMinutes;
    await setCapacityAlertHoldMinutes(minutes);
    await logEvent({
      level: "info",
      action: "capacity.alert_hold_updated",
      resourceType: "setting",
      resourceName: "capacity.alertHold",
      actor: req.session?.username,
      message: minutes === 0
        ? "Capacity severity changes now alert on the first reading"
        : `Capacity severity changes must now hold for ${minutes} min before alerting`,
      details: { from: before, to: minutes },
    });
    res.json(await getCapacityTransitionState());
  } catch (err) { next(err); }
});

// Preview accepts partial drafts: `{scope}`-only (wizard Step 2 device list)
// and `{trigger, scope}` (Step 3 current-values check) — name is defaulted.
notificationRulesRouter.post("/preview", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const input = previewInputSchema.parse(req.body);
    res.json(await previewRule(input));
  } catch (err) { next(err); }
});

// The In-app Alert card's example: the draft's message rendered against ONE of
// its own devices (`assetId`, or a random pick when absent / out of scope), plus
// every token's value for that device so the variable chips can show it on
// hover. Same gate as /preview — it is the same dry run, read-only.
const messageExampleSchema = z.object({
  rule: previewInputSchema,
  assetId: z.string().max(100).nullish(),
});

notificationRulesRouter.post("/message-example", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const body = messageExampleSchema.parse(req.body);
    res.json(await previewAlertMessage(body.rule, body.assetId ?? null));
  } catch (err) { next(err); }
});

/**
 * Fire ONE action of a draft for real, so an operator can see the delivery
 * work before saving. Creates a genuine (test-flagged) alert and dispatches
 * immediately — see automationTestService for the three safety properties
 * (ruleId always null, notify-only, recipients rewritten to the caller).
 *
 * Session callers only: the delivery resolves the CALLER and nobody else, and a
 * bearer token has no user to be. There is no recipient mode to choose: the old
 * `mode: "self" | "recipients"` field is gone rather than defaulted, so a stale
 * browser tab posting `"recipients"` has it STRIPPED by this non-strict object
 * and still reaches only the sender.
 */
const testDeliverySchema = z.object({
  rule: previewInputSchema,
  // channelId picks WHICH of a multi-channel notify action's channels to test;
  // omitted = its primary, i.e. every pre-multi-channel client.
  path: z.object({ index: z.number().int().min(0).max(199), channelId: z.string().max(100).optional() }),
  target: z.enum(["delivery", "event"]).default("delivery"),
  // No `assetId`. A test alert is about an INVENTED device
  // (`utils/sampleAlertDevice`), never a real one, so there is no asset left to
  // name — and this non-strict object strips the field from a stale client
  // rather than 400ing it.
});

notificationRulesRouter.post("/test-delivery", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const userId = req.session?.userId;
    const username = req.session?.username;
    if (!userId || !username) throw new AppError(401, "Sign in to send a test");
    const body = testDeliverySchema.parse(req.body);
    res.json(await runTestDelivery({
      rule: body.rule,
      path: body.path,
      target: body.target,
      actorUserId: userId,
      actorUsername: username,
    }));
  } catch (err) { next(err); }
});

/**
 * Values the draft's OWN devices currently report for one metric dimension, so
 * the builder can offer a picker instead of a free-text box an operator has to
 * spell exactly (sensorClass is a closed enum server-side — a typo 400s; the
 * pattern dimensions silently match nothing, which is worse). Read-level like
 * /scope-options: it's an option list for the same surface.
 *
 * POST (not GET) because the body carries the draft's whole scope — including a
 * condition tree — which doesn't belong in a query string.
 */
const dimensionValuesSchema = z.object({
  metric: z.string().min(1).max(100),
  dimension: z.string().min(1).max(100),
  scope: scopeSchema.default({}),
  // Sibling dimension values already set on the same condition row — narrows the
  // list (sensor NAMES for the chosen class, WAN members for the chosen
  // health-check) so the picker can't offer a value that matches nothing.
  narrow: z.object({
    sensorClass: z.string().max(100).optional(),
    healthCheck: z.string().max(1000).optional(), // "|"-joined any-of, like the dimensionFilter
    // State-probe rows belong to one probe (the row list for "PSU alarm" is not
    // the row list for "fan tray OK").
    stateProbeId: z.string().max(200).optional(),
    // A table-with-history widget's rows belong to that widget.
    entityWidgetId: z.string().max(200).optional(),
    // Not a sibling dimension: the row's own comparison. `poeStatus == fault`
    // is the one condition that reads unpinned ports (business rule 57), so its
    // interface list differs from every other PoE comparison's.
    stateOperator: z.string().max(10).optional(),
    stateValue: z.string().max(200).optional(),
    // Path Monitor: offer the checks the Polaris server runs too (checkId).
    includeServer: z.boolean().optional(),
  }).optional(),
});

notificationRulesRouter.post("/dimension-values", requirePermission("automationManagement", "read"), async (req, res, next) => {
  try {
    const { metric, dimension, scope, narrow } = dimensionValuesSchema.parse(req.body);
    res.json(await listDimensionValues(metric, dimension, scope, narrow ?? {}));
  } catch (err) { next(err); }
});

/**
 * How often the draft's OWN devices take the reading it watches. The wizard
 * counts its hold and window fields in POLLS, so it needs the cadence to
 * convert to the seconds that are actually stored — and to SAY which cadence it
 * converted at, since a scope spanning two integrations has a range rather than
 * a number. Same read-level gate and same POST-carries-the-scope shape as
 * /dimension-values; the down-detection caption reads it too.
 */
const pollCadenceSchema = z.object({
  // Absent for a device-status trigger built before a metric is chosen — the
  // service falls back to the probe cadence, which every monitored asset has.
  metric: z.string().min(1).max(100).optional(),
  scope: scopeSchema.default({}),
});

notificationRulesRouter.post("/poll-cadence", requirePermission("automationManagement", "read"), async (req, res, next) => {
  try {
    const { metric, scope } = pollCadenceSchema.parse(req.body);
    res.json(await resolveScopeCadence(scope, metric ?? null));
  } catch (err) { next(err); }
});

/**
 * Script actions are RCE-equivalent, so saving a rule that carries any
 * (top-level or in an escalation tier) requires automationScripts=write
 * ON TOP of automationManagement=write. Editing a rule without script
 * actions never needs the key — including edits that REMOVE script actions.
 * Both keys top out at write (their fourth rung was never routed); the
 * protection is that automationScripts is granted to almost nobody, not
 * that its top rung is spelled differently from every other key's.
 */
export function assertScriptActionPermission(req: Request, input: RuleActionCarrier): void {
  // allRuleActionRefs is the canonical walk over every place actions live —
  // top-level (+ per-action escalation tiers), rule-level escalation tiers,
  // severity-band actions (+ their tiers), band-level tiers, resolved actions.
  const hasScript = allRuleActionRefs(input).some((r) => r.action.type === "script");
  if (hasScript && !hasPermission(req, "automationScripts", "write")) {
    throw new AppError(403, "Attaching script actions requires Read-Write on Automation Scripts (automationScripts)");
  }
  // Business rule 115(c) + 48: a reboot action reboots devices on the saver's
  // behalf later, so saving one needs the grant that reboots a device by hand
  // (assets:write — the Status row's Reboot). Same shape as the script gate:
  // removing one never needs it.
  const hasReboot = allRuleActionRefs(input).some((r) => r.action.type === "reboot");
  // Full Read-Write, not write: the rule reboots whatever devices it matches,
  // now and later, so there is no record for a scoped caller to be "in"
  // (business rule 141 (e)).
  if (hasReboot && !hasPermission(req, "assets", "fullwrite")) {
    throw new AppError(403, "Attaching a reboot action requires Full Read-Write on Assets — it reboots every device the automation matches");
  }
}

// What removing this automation would do to down detection. Backs the
// delete/disable confirmation: taking away the last automation covering a
// device makes it PASSIVE — still polled, never declared down again — and that
// is the one change nothing else can warn about, because the thing that would
// normally alert about a blind fleet IS the automation being deleted.
//
// Declared before "/:id" so the literal path isn't captured by it. Read-level
// gate: it only counts devices, and the operator seeing it is already looking
// at the automation.
notificationRulesRouter.get("/:id/removal-impact", requirePermission("automationManagement", "read"), async (req, res, next) => {
  try {
    res.json(await previewDownDetectionRemoval(req.params.id as string));
  } catch (err) {
    next(err);
  }
});

notificationRulesRouter.post("/", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const input = ruleInputSchema.parse(req.body);
    assertScriptActionPermission(req, input);
    const rule = await createRule(input, req.session?.username);
    res.status(201).json({ rule: maskActionHeaders(rule) });
  } catch (err) { next(err); }
});

notificationRulesRouter.put("/:id", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const input = ruleInputSchema.parse(req.body);
    assertScriptActionPermission(req, input);
    const rule = await updateRule(req.params.id as string, input, req.session?.username);
    res.json({ rule: maskActionHeaders(rule) });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2025") return next(new AppError(404, "Notification rule not found"));
    next(err);
  }
});

notificationRulesRouter.delete("/:id", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    await deleteRule(req.params.id as string, req.session?.username);
    res.status(204).end();
  } catch (err) {
    if ((err as { code?: string })?.code === "P2025") return next(new AppError(404, "Notification rule not found"));
    next(err);
  }
});

export default notificationRulesRouter;
