/**
 * tests/unit/notificationDependencyDownAlert.test.ts
 *
 * Business rule 78 — a down automation that opts in (`trigger.alertWhenDependencyDown`)
 * still fires for a dependency-suppressed device, the moment it turns Dep. Down,
 * and the alert names who silenced it. Everything else keeps rule 37: an
 * automation without the toggle drops the asset, and a MAINTENANCE window
 * silences even an opted-in one.
 *
 * The alert's flavour follows the asset's flag: a plain Down alert on a device
 * that has since turned Dep. Down, or a dependency-down alert whose upstream
 * came back while the device stayed dark, is ENDED (no reset actions) and
 * raised again in the other flavour.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  blame: vi.fn(),
}));

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
beforeEach(() => resetEventLogStub());
vi.mock("../../src/services/notificationRecipientService.js", () => ({
  expandDeliveries: vi.fn(async () => {}),
  scopeRegionTagsOf: vi.fn(() => []),
}));
// The blame walk is DB-bound and has its own tests; here it answers by fixture.
vi.mock("../../src/services/dependencyTreeService.js", () => ({
  resolveDependencyBlame: h.blame,
  newBlameLoadCache: () => ({ states: new Map(), parents: new Map(), edgesLoaded: new Set() }),
}));

import { evaluateAllNotificationRules } from "../../src/services/notificationEngine.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

function scopeAsset(id: string, over: Partial<Record<string, unknown>> = {}) {
  return {
    id,
    hostname: id.toUpperCase(),
    assetType: "server",
    tags: [],
    discoveredByIntegrationId: null,
    monitorStatus: "up",
    status: "active",
    consecutiveFailures: 0,
    dependencySuppressed: false,
    quarantinedAt: null,
    ...over,
  };
}

const downRule = (over: Record<string, unknown> = {}, trigger: Record<string, unknown> = {}) => ({
  id: "r1",
  name: "PLC down",
  description: null,
  enabled: true,
  severity: "critical",
  trigger: { type: "asset_state", field: "monitorStatus", operator: "==", value: "down", forDurationSec: 0, missedPolls: 3, ...trigger },
  scope: { allAssets: true },
  clearBehavior: "manual",
  clearAfterSec: null,
  cooldownSec: null,
  messageTemplate: null,
  channels: ["in_app"],
  targets: [],
  emailComposition: null,
  escalation: null,
  ...over,
});
const OPTED_IN = downRule({}, { alertWhenDependencyDown: true });

const ONE_HOP = {
  upstream: { id: "sw", hostname: "SW-PLANT-3", reason: "down" },
  rootCause: { id: "sw", hostname: "SW-PLANT-3", reason: "down" },
  chain: [{ id: "sw", hostname: "SW-PLANT-3", reason: "down" }],
  hops: 1,
  truncated: false,
};
const TWO_HOPS = {
  upstream: { id: "sw", hostname: "SW-PLANT-3", reason: "suppressed" },
  rootCause: { id: "fg", hostname: "FG-PLANT", reason: "down" },
  chain: [{ id: "sw", hostname: "SW-PLANT-3", reason: "suppressed" }, { id: "fg", hostname: "FG-PLANT", reason: "down" }],
  hops: 2,
  truncated: false,
};

const firingRow = (assetId: string, notificationId: string) => ({
  id: `st-${assetId}`, ruleId: "r1", assetId, dimensionKey: "", state: "firing",
  conditionMetSince: null, recoveredSince: null, firedAt: new Date(Date.now() - 60_000), notificationId,
  firingSeverity: "critical", bandMetSince: null, metRun: 0, clearRun: 0, lastReadingAt: null, lastValue: null,
});

const created = () => stubbed(prisma.notification.create).mock.calls.map((c) => c[0].data);
const clearedBy = () => stubbed(prisma.notification.updateMany).mock.calls.map((c) => c[0].data?.clearedBy);
const triggeredEvents = () => eventLog.logEvent.mock.calls.map((c) => c[0] as any).filter((e) => e.action === "notification.triggered");

beforeEach(() => resetDbStub());

beforeEach(() => {
  vi.clearAllMocks();
  stubbed(prisma.notificationRule.findMany).mockResolvedValue([OPTED_IN]);
  stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([]);
  stubbed(prisma.notificationRuleState.findUnique).mockResolvedValue(null);
  stubbed(prisma.notification.create).mockResolvedValue({ id: "n-new" });
  stubbed(prisma.notification.findMany).mockResolvedValue([]);
  stubbed(prisma.notification.findFirst).mockResolvedValue(null);
  stubbed(prisma.setting.findUnique).mockResolvedValue(null);
  stubbed(prisma.event.findMany).mockResolvedValue([]);
  h.blame.mockResolvedValue(ONE_HOP);
});

describe("an automation WITHOUT the toggle keeps rule 37", () => {
  it("drops a dependency-suppressed device, whatever its own probe says", async () => {
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([downRule()]);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
    expect(h.blame).not.toHaveBeenCalled();
  });
});

describe("an opted-in automation speaks for its silenced devices", () => {
  it("fires the moment the device is Dep. Down — before its own probe has judged it", async () => {
    // Own status is still `warning`: the count has not been reached, and the
    // upstream's verdict is the evidence the operator asked to hear about.
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "warning" }),
    ]);
    await evaluateAllNotificationRules();

    expect(created()).toHaveLength(1);
    const data = created()[0];
    expect(data.assetId).toBe("plc");
    expect(data.dependencyDown).toBe(true);
    expect(data.dependencyBlame).toMatchObject({
      upstream: { id: "sw", hostname: "SW-PLANT-3" },
      rootCause: { id: "sw", hostname: "SW-PLANT-3", reason: "down" },
      hops: 1,
      ownStatus: "warning",
    });
    // The sentence says the state outright and names the switch — this is what
    // the in-app card, the push body and every chat post show.
    expect(data.message).toContain("DEPENDENCY DOWN");
    expect(data.message).toContain("PLC");
    expect(data.message).toContain("upstream device SW-PLANT-3 is down");
    // The audit Event carries the ids a script or SIEM can follow.
    expect(triggeredEvents()).toHaveLength(1);
    expect(triggeredEvents()[0].details).toMatchObject({ dependencyDown: true, upstreamAssetId: "sw", rootCauseAssetId: "sw" });
  });

  it("APPENDS the notice to an operator's own message template rather than replacing it", async () => {
    // The gap a live dev run found: the seeded "Asset down" automation carries
    // messageTemplate "{asset} is down", and push / Slack / Teams send nothing
    // but Notification.message — so the plant would have been paged with the
    // one fact they already knew and none of the reason.
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([
      downRule({ messageTemplate: "{asset} is down" }, { alertWhenDependencyDown: true }),
    ]);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    const msg = created()[0].message as string;
    expect(msg).toBe("PLC is down — DEPENDENCY DOWN — upstream SW-PLANT-3 is down");
    // Their words survive, first.
    expect(msg.startsWith("PLC is down")).toBe(true);
  });

  it("does not double up when the operator's template already renders the notice", async () => {
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([
      downRule({ messageTemplate: "{dependency.summary}" }, { alertWhenDependencyDown: true }),
    ]);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    const msg = created()[0].message as string;
    expect(msg.match(/DEPENDENCY DOWN/g)).toHaveLength(1);
  });

  it("leaves a custom template alone on a plain Down alert", async () => {
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([
      downRule({ messageTemplate: "{asset} is down" }, { alertWhenDependencyDown: true }),
    ]);
    stubbed(prisma.asset.findMany).mockResolvedValue([scopeAsset("srv", { monitorStatus: "down" })]);
    await evaluateAllNotificationRules();
    expect(created()[0].message).toBe("SRV is down");
  });

  it("names the root cause when the upstream device is itself dependency-down", async () => {
    h.blame.mockResolvedValue(TWO_HOPS);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    const data = created()[0];
    expect(data.message).toContain("upstream device SW-PLANT-3 sits behind FG-PLANT, which is down");
    expect(data.dependencyBlame).toMatchObject({ rootCause: { id: "fg", hostname: "FG-PLANT" }, hops: 2 });
    // The whole chain, upstream first — what the email's dependency-path
    // diagram draws (alertDependencyPathService).
    expect((data.dependencyBlame as { chain: unknown }).chain).toEqual(TWO_HOPS.chain);
    expect(triggeredEvents()[0].details).toMatchObject({ upstreamAssetId: "sw", rootCauseAssetId: "fg" });
  });

  it("still fires, unnamed, when the walk cannot say who", async () => {
    h.blame.mockResolvedValue(null);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    const data = created()[0];
    expect(data.dependencyDown).toBe(true);
    expect(data.message).toContain("DEPENDENCY DOWN");
    expect(data.message).toContain("a device above it is down");
  });

  it("a MAINTENANCE window still silences it — rule 16 wins", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, status: "maintenance", monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
  });

  it("an upstream maintenance window silences it too — the bypass is for an outage, not planned work", async () => {
    // The PLC is Dep. Down because the switch above it is in a window: rule 16
    // wins exactly as it does for the PLC's own window.
    const maint = { id: "sw", hostname: "SW-PLANT-3", reason: "maintenance" };
    h.blame.mockResolvedValue({ ...ONE_HOP, upstream: maint, rootCause: maint, chain: [maint], maintenance: maint });
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
  });

  it("…however far up the window is: a switch dark behind a maintained gate", async () => {
    h.blame.mockResolvedValue({
      ...TWO_HOPS,
      rootCause: { id: "fg", hostname: "FG-PLANT", reason: "maintenance" },
      chain: [TWO_HOPS.chain[0], { id: "fg", hostname: "FG-PLANT", reason: "maintenance" }],
      maintenance: { id: "fg", hostname: "FG-PLANT", reason: "maintenance" },
    });
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
  });

  it("…even when the chain stops short of the window: the walk's `maintenance` decides, not the chain", async () => {
    // Production 2026-11-23: a flapping plant switch read down in its own right
    // for one tick, so the chain ended at it and never reached the maintained
    // gate — and the opted-in automation re-fired mid-window.
    h.blame.mockResolvedValue({
      ...ONE_HOP,
      maintenance: { id: "fg", hostname: "FG-PLANT", reason: "maintenance" },
    });
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
  });

  it("a live dependency-down alert is frozen, not handed off, once its upstream enters a window", async () => {
    // The sweep retires it (rule 16(a)); the engine must not raise a plain
    // Down alert in its place on the way.
    const maint = { id: "sw", hostname: "SW-PLANT-3", reason: "maintenance" };
    h.blame.mockResolvedValue({ ...ONE_HOP, upstream: maint, rootCause: maint, chain: [maint], maintenance: maint });
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([firingRow("plc", "n-dep")]);
    stubbed(prisma.notification.findMany).mockResolvedValue([{ id: "n-dep", dependencyDown: true }]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
    expect(clearedBy()).not.toContain("system:dependency-released");
  });

  it("an un-suppressed device on the same automation fires as plain Down, with no dependency flavour", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("srv", { monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    const data = created()[0];
    expect(data.assetId).toBe("srv");
    expect(data.dependencyDown).toBeUndefined();
    expect(data.dependencyBlame).toBeUndefined();
    expect(data.message).not.toContain("DEPENDENCY DOWN");
    expect(h.blame).not.toHaveBeenCalled();
  });

  it("an up device that is merely suppressed-and-recovering does not fire twice", async () => {
    // Already firing as dependency-down and still Dep. Down: nothing to do.
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([firingRow("plc", "n-dep")]);
    stubbed(prisma.notification.findMany).mockResolvedValue([{ id: "n-dep", dependencyDown: true }]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
    expect(stubbed(prisma.notification.updateMany)).not.toHaveBeenCalled();
  });
});

describe("the alert's flavour follows the asset's suppression flag", () => {
  it("a live plain Down alert on a device that turned Dep. Down is ended and raised again naming the switch", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([firingRow("plc", "n-plain")]);
    stubbed(prisma.notification.findMany).mockResolvedValue([{ id: "n-plain", dependencyDown: false }]);

    await evaluateAllNotificationRules();

    expect(clearedBy()).toEqual(["system:dependency-down"]);
    expect(stubbed(prisma.notification.updateMany).mock.calls[0][0].where).toMatchObject({ id: "n-plain", cleared: false });
    // The state row let go before the new fire took it back.
    expect(stubbed(prisma.notificationRuleState.update)).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "st-plc" }, data: expect.objectContaining({ state: "clear", notificationId: null }) }),
    );
    expect(created()).toHaveLength(1);
    expect(created()[0].dependencyDown).toBe(true);
    expect(created()[0].message).toContain("SW-PLANT-3");
    // Audited as a handoff, never as a recovery.
    const handoff = eventLog.logEvent.mock.calls.map((c) => c[0] as any).find((e) => e.action === "notification.superseded");
    expect(handoff).toBeTruthy();
    expect(handoff.details).toMatchObject({ reason: "dependency-down", assetId: "plc" });
    expect(eventLog.logEvent.mock.calls.map((c) => (c[0] as any).action)).not.toContain("notification.auto_cleared");
  });

  it("a dependency-down alert whose upstream came back while the device stayed dark becomes its own outage", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: false, monitorStatus: "down" }),
    ]);
    stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([firingRow("plc", "n-dep")]);
    stubbed(prisma.notification.findMany).mockResolvedValue([{ id: "n-dep", dependencyDown: true }]);

    await evaluateAllNotificationRules();

    expect(clearedBy()).toEqual(["system:dependency-released"]);
    expect(created()).toHaveLength(1);
    expect(created()[0].dependencyDown).toBeUndefined();
    expect(created()[0].message).not.toContain("DEPENDENCY DOWN");
    const handoff = eventLog.logEvent.mock.calls.map((c) => c[0] as any).find((e) => e.action === "notification.superseded");
    expect(handoff.details).toMatchObject({ reason: "dependency-released" });
  });

  it("a dependency-down alert whose device came back UP simply recovers — no handoff, no second alert", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: false, monitorStatus: "up" }),
    ]);
    stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([firingRow("plc", "n-dep")]);
    stubbed(prisma.notification.findMany).mockResolvedValue([{ id: "n-dep", dependencyDown: true }]);

    await evaluateAllNotificationRules();

    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
    expect(clearedBy()).not.toContain("system:dependency-released");
    expect(clearedBy()).not.toContain("system:dependency-down");
  });

  it("never hands off a member of a GROUPED alert — the alert has no flavour to disagree with", async () => {
    // The production loop: a subnet-folded alert is created without
    // `dependencyDown`, so every Dep. Down member read as "flavour changed",
    // was handed off and fired straight back in — "in fault again after
    // recovering for 0m" on every paced update. The lookup now asks only for
    // ungrouped rows; the mock honours that filter like the database would.
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([firingRow("plc", "g-plant")]);
    const rows = [{ id: "g-plant", dependencyDown: false, groupKey: "rule:r1:subnet:s1" }];
    stubbed(prisma.notification.findMany).mockImplementation(async (args: any) =>
      rows.filter((r) => !(args?.where && "groupKey" in args.where && args.where.groupKey === null && r.groupKey !== null)));

    await evaluateAllNotificationRules();

    expect(stubbed(prisma.notification.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ["g-plant"] }, groupKey: null }) }),
    );
    expect(clearedBy()).not.toContain("system:dependency-down");
    expect(stubbed(prisma.notification.create)).not.toHaveBeenCalled();
    expect(eventLog.logEvent.mock.calls.map((c) => (c[0] as any).action)).not.toContain("notification.superseded");
  });

  it("looks the flavour up only for an opted-in automation's firing rows", async () => {
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([downRule()]);
    stubbed(prisma.asset.findMany).mockResolvedValue([scopeAsset("srv", { monitorStatus: "down" })]);
    stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([firingRow("srv", "n-x")]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.findMany)).not.toHaveBeenCalled();
  });
});

describe("a dependency-down alert inherits its root cause's acknowledgement (business rule 78a)", () => {
  const ROOT_ACK = {
    id: "n-root", assetId: "fg", assetHostname: "FG-PLANT",
    acknowledgedBy: "jsmith", acknowledgeNote: "ISP fibre cut, ticket 4411",
    acknowledgedAt: new Date("2026-12-01T08:00:00Z"),
  };

  it("is born acknowledged, with the root cause's note, when that alert was already acknowledged", async () => {
    h.blame.mockResolvedValue(TWO_HOPS);
    stubbed(prisma.notification.findFirst).mockResolvedValue(ROOT_ACK);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();

    // It asks about the ROOT CAUSE (the gate), not the suppressed switch above the PLC.
    const where = stubbed(prisma.notification.findFirst).mock.calls[0][0].where;
    expect(where).toMatchObject({ assetId: "fg", acknowledged: true, dependencyDown: false, metric: "monitorStatus", cleared: false });

    const data = created()[0];
    expect(data).toMatchObject({
      dependencyDown: true,
      acknowledged: true,
      acknowledgedBy: "jsmith",
      acknowledgeNote: "ISP fibre cut, ticket 4411",
      // The root's acknowledgement time, not this alert's fire time.
      acknowledgedAt: new Date("2026-12-01T08:00:00Z"),
      acknowledgedVia: { notificationId: "n-root", assetId: "fg", hostname: "FG-PLANT" },
    });
    const acks = eventLog.logEvent.mock.calls.map((c) => c[0] as any).filter((e) => e.action === "notification.acknowledged");
    expect(acks).toHaveLength(1);
    expect(acks[0].details).toMatchObject({ ids: ["n-new"], inheritedFrom: ["n-root"] });
  });

  it("is raised unacknowledged when the root cause's alert is not acknowledged", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.findFirst)).toHaveBeenCalledTimes(1);
    expect(created()[0].acknowledged).toBeUndefined();
  });

  it("does not look for one when the root cause is under a dependency test — it raises no down alert of its own", async () => {
    // (A maintenance root cause raises no dependency-down alert at all now —
    // see "an upstream maintenance window silences it too" above.)
    const testNode = { id: "sw", hostname: "SW-PLANT-3", reason: "dependency_test" };
    h.blame.mockResolvedValue({ ...ONE_HOP, upstream: testNode, rootCause: testNode, chain: [testNode] });
    stubbed(prisma.asset.findMany).mockResolvedValue([
      scopeAsset("plc", { dependencySuppressed: true, monitorStatus: "down" }),
    ]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.findFirst)).not.toHaveBeenCalled();
    expect(created()[0].acknowledged).toBeUndefined();
  });

  it("never touches a plain Down alert", async () => {
    stubbed(prisma.notification.findFirst).mockResolvedValue(ROOT_ACK);
    stubbed(prisma.asset.findMany).mockResolvedValue([scopeAsset("srv", { monitorStatus: "down" })]);
    await evaluateAllNotificationRules();
    expect(stubbed(prisma.notification.findFirst)).not.toHaveBeenCalled();
    expect(created()[0].acknowledged).toBeUndefined();
  });
});

describe("a down alert keeps the outage's acknowledgement across automations (business rule 78b)", () => {
  const DOWN_TRIGGER = { type: "asset_state", field: "monitorStatus", operator: "==", value: "down" };
  const SIBLING_ACK = {
    id: "n-old", assetId: "srv", assetHostname: "SRV",
    acknowledgedBy: "jsmith", acknowledgeNote: "Power work in the server room",
    acknowledgedAt: new Date("2026-12-01T08:00:00Z"),
    rule: { trigger: DOWN_TRIGGER },
  };
  const newRule = downRule({ id: "r-new", name: "Server down (new)" });
  const lookups = () => stubbed(prisma.notification.findMany).mock.calls.map((c) => c[0]).filter((a) => a?.where?.acknowledged === true);

  beforeEach(() => {
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([newRule]);
    stubbed(prisma.asset.findMany).mockResolvedValue([scopeAsset("srv", { monitorStatus: "down" })]);
  });

  it("a down automation created mid-outage raises its alert already acknowledged", async () => {
    stubbed(prisma.notification.findMany).mockResolvedValue([SIBLING_ACK]);
    await evaluateAllNotificationRules();

    // The lookup is the device's OWN live down alert from any OTHER automation.
    expect(lookups()).toHaveLength(1);
    expect(lookups()[0].where).toMatchObject({
      assetId: "srv", acknowledged: true, ruleId: { not: "r-new" },
      dependencyDown: false, metric: "monitorStatus", cleared: false, testRun: false,
    });
    expect(created()[0]).toMatchObject({
      acknowledged: true,
      acknowledgedBy: "jsmith",
      acknowledgeNote: "Power work in the server room",
      // A tag change that hands the outage to a more specific automation
      // keeps WHEN it was acknowledged, not the time of the handoff.
      acknowledgedAt: new Date("2026-12-01T08:00:00Z"),
      acknowledgedVia: { notificationId: "n-old", assetId: "srv", hostname: "SRV" },
    });
    const acks = eventLog.logEvent.mock.calls.map((c) => c[0] as any).filter((e) => e.action === "notification.acknowledged");
    expect(acks).toHaveLength(1);
    expect(acks[0].message).toContain("already acknowledged by jsmith");
    expect(acks[0].details).toMatchObject({ ids: ["n-new"], inheritedFrom: ["n-old"] });
    // It still delivers — the acknowledgement does not swallow the alert.
    expect(triggeredEvents()).toHaveLength(1);
  });

  it("stays unacknowledged when no other down alert on the device is acknowledged", async () => {
    await evaluateAllNotificationRules();
    expect(lookups()).toHaveLength(1);
    expect(created()[0].acknowledged).toBeUndefined();
  });

  it("ignores an acknowledged monitorStatus alert that is not a DOWN automation's (e.g. warning)", async () => {
    stubbed(prisma.notification.findMany).mockResolvedValue([
      { ...SIBLING_ACK, rule: { trigger: { ...DOWN_TRIGGER, value: "warning" } } },
    ]);
    await evaluateAllNotificationRules();
    expect(created()[0].acknowledged).toBeUndefined();
  });

  it("is not asked by an automation that is not down detection", async () => {
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([
      downRule({ id: "r-warn" }, { value: "warning" }),
    ]);
    stubbed(prisma.asset.findMany).mockResolvedValue([scopeAsset("srv", { monitorStatus: "warning" })]);
    stubbed(prisma.notification.findMany).mockResolvedValue([SIBLING_ACK]);
    await evaluateAllNotificationRules();
    expect(lookups()).toHaveLength(0);
    expect(created()[0].acknowledged).toBeUndefined();
  });
});
