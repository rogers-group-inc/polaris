/**
 * tests/unit/sdwanSlaState.test.ts
 *
 * Business rule 226 — the `sdwanSlaState` asset-state field: does a WAN member
 * meet ONE performance-SLA health check's own targets, as the FortiGate
 * judges them? `in-sla`, `out-of-sla` (alive, a latency / jitter / loss
 * reading ABOVE that check's configured threshold) or `down` (the check calls
 * it dead).
 *
 * Covered here: the three values off one sample row (and the "no target, no
 * breach" and "AT the target is in SLA" edges the strip's yellow uses); one
 * alert per (health check, member) named like member state's; the dimension
 * filters; newest sample wins; and the vocabulary the builder is handed.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { resetEventLogStub } from "./_eventLogStub.js";
beforeEach(() => resetEventLogStub());
vi.mock("../../src/services/notificationRecipientService.js", () => ({
  expandDeliveries: vi.fn(async () => {}),
  scopeRegionTagsOf: vi.fn(() => []),
}));

import { evaluateAllNotificationRules } from "../../src/services/notificationEngine.js";
import { isSdwanScopedAlert, chartTokenForMetric } from "../../src/services/alertChartService.js";
import { buildSchemaCatalog, triggerDimensionApplicable, ruleInputSchema } from "../../src/services/notificationTypes.js";
import { SDWAN_MEMBER_IP_TARGETS } from "../../src/services/notificationTypes/dimensions.js";
import { streamForMetric } from "../../src/services/notificationCadenceService.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

function gate(id: string) {
  return {
    id, hostname: id.toUpperCase(), assetType: "firewall", tags: [], discoveredByIntegrationId: null,
    monitorStatus: "up", status: "active", consecutiveFailures: 0, dependencySuppressed: false,
    quarantinedAt: null, ipAddress: null, manufacturer: null, model: null, os: null,
    monitoredInterfaces: [] as string[],
  };
}

/** An alive, in-SLA reading of wan1 on "Microsoft" unless overridden. */
function slaRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    assetId: "fw1", healthCheck: "Microsoft", link: "wan1", timestamp: new Date(), state: "up",
    latencyMs: 40, jitterMs: 2, packetLoss: 0,
    latencyThresholdMs: 150, jitterThresholdMs: 30, packetLossThreshold: 2,
    ...over,
  };
}

const RULE = {
  id: "r1", name: "SD-WAN out of SLA", description: null, enabled: true, severity: "warning",
  trigger: { type: "asset_state", field: "sdwanSlaState", operator: "==", value: "out-of-sla", forDurationSec: 0 },
  scope: { allAssets: true }, reset: { mode: "auto" }, actions: [], clearBehavior: "auto",
  clearAfterSec: null, cooldownSec: null, messageTemplate: null, channels: ["in_app"], targets: [],
  emailComposition: null, escalation: null, severityBands: null, bandNotify: null,
};

const created = () => stubbed(prisma.notification.create).mock.calls.map(([args]: any[]) => args.data);

beforeEach(() => resetDbStub());
beforeEach(() => {
  vi.clearAllMocks();
  stubbed(prisma.notificationRuleState.findMany).mockResolvedValue([]);
  stubbed(prisma.notification.create).mockResolvedValue({ id: "n-new" });
  stubbed(prisma.notification.updateMany).mockResolvedValue({ count: 1 });
  stubbed(prisma.setting.findUnique).mockResolvedValue(null);
  stubbed(prisma.event.findMany).mockResolvedValue([]);
  stubbed(prisma.asset.findMany).mockResolvedValue([gate("fw1")]);
  stubbed(prisma.assetTelemetrySample.findMany).mockResolvedValue([]);
  stubbed(prisma.assetInterfaceSample.findMany).mockResolvedValue([]);
  stubbed(prisma.assetIpsecTunnelSample.findMany).mockResolvedValue([]);
  stubbed(prisma.assetPerfSlaSample.findMany).mockResolvedValue([]);
});

async function alertsFor(rule: object, rows: object[]) {
  stubbed(prisma.notificationRule.findMany).mockResolvedValue([rule]);
  stubbed(prisma.assetPerfSlaSample.findMany).mockResolvedValue(rows);
  await evaluateAllNotificationRules();
  return created();
}

describe("sdwanSlaState readings (rule 226)", () => {
  it("alerts on a member over a health check's own target, once per (health check, member)", async () => {
    const rows = await alertsFor(RULE, [
      slaRow({ link: "wan1", latencyMs: 214 }),                    // latency over 150
      slaRow({ link: "wan2", packetLoss: 5 }),                     // loss over 2
      slaRow({ link: "wan3" }),                                    // in SLA
      slaRow({ link: "wan4", state: "down", latencyMs: null }),    // dead, not "out of SLA"
    ]);
    expect(rows.map((r: any) => r.dimension).sort()).toEqual(["Microsoft|wan1", "Microsoft|wan2"]);
    expect(rows.map((r: any) => r.message).join(" ")).toContain("Microsoft / wan1");
  });

  it("'is not in-sla' catches both the SLA miss and the dead member", async () => {
    const rows = await alertsFor({ ...RULE, trigger: { ...RULE.trigger, operator: "!=", value: "in-sla" } }, [
      slaRow({ link: "wan1", jitterMs: 31 }),
      slaRow({ link: "wan2", state: "down" }),
      slaRow({ link: "wan3" }),
    ]);
    expect(rows.map((r: any) => r.dimension).sort()).toEqual(["Microsoft|wan1", "Microsoft|wan2"]);
  });

  it("is in SLA AT the target, and on a metric the health check sets no target for", async () => {
    const rows = await alertsFor(RULE, [
      slaRow({ link: "wan1", latencyMs: 150 }),
      slaRow({ link: "wan2", latencyMs: 900, latencyThresholdMs: null }),
    ]);
    expect(rows).toHaveLength(0);
  });

  it("narrows by health check and member", async () => {
    const rows = await alertsFor({ ...RULE, trigger: { ...RULE.trigger, dimensionFilter: { healthCheck: "Primary WAN", link: "wan2" } } }, [
      slaRow({ healthCheck: "Microsoft", link: "wan2", latencyMs: 300 }),
      slaRow({ healthCheck: "Primary WAN", link: "wan1", latencyMs: 300 }),
      slaRow({ healthCheck: "Primary WAN", link: "wan2", latencyMs: 300 }),
    ]);
    expect(rows.map((r: any) => r.dimension)).toEqual(["Primary WAN|wan2"]);
  });

  it("reads the newest sample per member", async () => {
    const now = Date.now();
    const rows = await alertsFor(RULE, [
      slaRow({ link: "wan1", timestamp: new Date(now) }),
      slaRow({ link: "wan1", latencyMs: 400, timestamp: new Date(now - 60_000) }),
    ]);
    expect(rows).toHaveLength(0);
  });
});

describe("sdwanSlaState vocabulary (rule 226)", () => {
  it("offers a closed in-sla / out-of-sla / down picker on the health-check + member dimensions", () => {
    const cat = buildSchemaCatalog();
    const meta = (cat.fieldMeta as Record<string, any>).sdwanSlaState;
    expect(meta).toMatchObject({ label: "SD-WAN SLA status", kind: "enum", values: ["in-sla", "out-of-sla", "down"] });
    expect((cat.fieldDimensions as Record<string, string[]>).sdwanSlaState).toEqual(["healthCheck", "link"]);
    expect(triggerDimensionApplicable("sdwanSlaState", "healthCheck")).toBe(true);
    expect(triggerDimensionApplicable("sdwanSlaState", "link")).toBe(true);
    expect(triggerDimensionApplicable("sdwanSlaState", "ifNamePattern")).toBe(false);
    // Rule 98's member-IP filter applies, as to every per-member SD-WAN condition.
    expect(SDWAN_MEMBER_IP_TARGETS.has("sdwanSlaState")).toBe(true);
  });

  it("accepts a rule carrying both dimensions", () => {
    expect(() => ruleInputSchema.parse({
      name: "SD-WAN out of SLA", severity: "warning", scope: { allAssets: true }, messageTemplate: "{message}",
      trigger: { type: "asset_state", field: "sdwanSlaState", operator: "==", value: "out-of-sla", dimensionFilter: { healthCheck: "Microsoft", link: "wan1" } },
    })).not.toThrow();
  });

  it("counts holds on the SD-WAN stream and charts the health check", () => {
    expect(streamForMetric("sdwanSlaState")).toBe("sdwan");
    expect(isSdwanScopedAlert("sdwanSlaState")).toBe(true);
    expect(chartTokenForMetric("sdwanSlaState")).toBe("chart.sdwanLatency");
  });
});
