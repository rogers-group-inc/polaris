/**
 * tests/unit/entityRowReadings.test.ts — business rule 202: the
 * `entityRowState` and `entityRowLevel` conditions read one value per ROW of a
 * "table with history" widget, so each virtual server / outlet / peer holds its
 * own alert. State is 1 for a problem row and 0 for a healthy or idle one, and
 * a poll that could not read the state reads nothing. Level is 0 / 1 / 2 from
 * the value columns' own levels, read only for widgets that define one.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { normalizeEntityTableConfig } from "../../src/utils/entityTable.js";

const cfgWithLevels = normalizeEntityTableConfig({
  stateSymbol: "vsvrState", healthyValues: ["7"], idleValues: ["4"],
  columns: [
    { slot: 1, label: "Health", symbol: "vsvrHealth", unit: "%", warning: { op: "below", value: 75 }, critical: { op: "below", value: 25 } },
    { slot: 2, label: "Clients", symbol: "vsvrCurClntConnections" },
  ],
});
const cfgNoLevels = normalizeEntityTableConfig({
  stateSymbol: "peerState", healthyValues: ["6"],
  columns: [{ slot: 1, label: "Prefixes", symbol: "peerPrefixes" }],
});
const cfgNoState = normalizeEntityTableConfig({
  columns: [{ slot: 1, label: "Load", symbol: "outletLoad", critical: { op: "above", value: 12 } }],
});

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/notificationDimensionService.js", () => ({
  listEntityTableCatalog: vi.fn(() => [
    { id: "w-vs", name: "Virtual Servers", source: "Citrix", config: cfgWithLevels, hasLevels: true },
    { id: "w-bgp", name: "BGP Peers", source: "Acme", config: cfgNoLevels, hasLevels: false },
    { id: "w-outlet", name: "Outlets", source: "Acme", config: cfgNoState, hasLevels: true },
  ]),
}));

import { resolveAssetMetricReadings } from "../../src/services/notifications/readings.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { triggerSummary, triggerTokenParts } from "../../src/utils/triggerSummary.js";

const samples = stubbed(prisma.assetEntitySample.findMany);
const names = stubbed(prisma.assetEntityRow.findMany);
const asset = { id: "adc", hostname: "adc-01", tags: [] } as never;
const trigger = (metric: string, df: Record<string, string> = {}) =>
  ({ type: "asset_metric", metric, operator: metric === "entityRowState" ? "==" : ">=", threshold: 1, dimensionFilter: df }) as never;
const s = (widgetId: string, rowKey: string, state: number | null, v1: number | null = null) =>
  ({ assetId: "adc", timestamp: new Date(), widgetId, rowKey, state, v1, v2: null, v3: null, v4: null, v5: null, v6: null, v7: null, v8: null });
const n = (widgetId: string, rowKey: string, label: string) => ({ assetId: "adc", widgetId, rowKey, label });

beforeEach(() => {
  resetDbStub();
  samples.mockResolvedValue([]);
  names.mockResolvedValue([]);
});

describe("entityRowState readings", () => {
  it("reads one value per row: 1 for a problem, 0 for healthy or idle, keyed by widget and row, labelled by name", async () => {
    samples.mockResolvedValue([s("w-vs", "k-web", 1), s("w-vs", "k-reports", 0), s("w-vs", "k-legacy", 2)]);
    names.mockResolvedValue([n("w-vs", "k-web", "vs_web_prod_443"), n("w-vs", "k-reports", "vs_reports_443"), n("w-vs", "k-legacy", "vs_legacy_app_8080")]);
    const readings = await resolveAssetMetricReadings(trigger("entityRowState"), [asset]);
    const byKey = Object.fromEntries(readings.map((r) => [r.dimKey, r]));
    expect(byKey["w-vs|k-web"]).toMatchObject({ dimLabel: "vs_web_prod_443", value: 0 });
    expect(byKey["w-vs|k-reports"]).toMatchObject({ dimLabel: "vs_reports_443", value: 1 });
    expect(byKey["w-vs|k-legacy"]).toMatchObject({ dimLabel: "vs_legacy_app_8080", value: 0 });
  });

  it("a poll that could not read the state is no reading, never a healthy one", async () => {
    samples.mockResolvedValue([s("w-vs", "k-web", null)]);
    const readings = await resolveAssetMetricReadings(trigger("entityRowState"), [asset]);
    expect(readings.filter((r) => r.value !== null && r.value !== undefined)).toEqual([]);
  });

  it("only asks for widgets that read a state, and narrows to the one the condition names", async () => {
    await resolveAssetMetricReadings(trigger("entityRowState"), [asset]);
    expect(samples.mock.calls[0]![0].where.widgetId).toEqual({ in: ["w-vs", "w-bgp"] });
    samples.mockClear();
    await resolveAssetMetricReadings(trigger("entityRowState", { entityWidgetId: "w-bgp" }), [asset]);
    expect(samples.mock.calls[0]![0].where.widgetId).toEqual({ in: ["w-bgp"] });
    samples.mockClear();
    expect(await resolveAssetMetricReadings(trigger("entityRowState", { entityWidgetId: "w-outlet" }), [asset])).toEqual([]);
    expect(await resolveAssetMetricReadings(trigger("entityRowState", { entityWidgetId: "w-deleted" }), [asset])).toEqual([]);
    expect(samples).not.toHaveBeenCalled();
  });

  it("filters rows by name, and falls back to the row key for a row with no name on file", async () => {
    samples.mockResolvedValue([s("w-vs", "k-web", 0), s("w-vs", "k-reports", 0), s("w-vs", "orphan_web", 0)]);
    names.mockResolvedValue([n("w-vs", "k-web", "vs_web_prod_443"), n("w-vs", "k-reports", "vs_reports_443")]);
    const readings = await resolveAssetMetricReadings(trigger("entityRowState", { entityRowPattern: "WEB" }), [asset]);
    expect(readings.map((r) => r.dimLabel).sort()).toEqual(["orphan_web", "vs_web_prod_443"]);
  });
});

describe("entityRowLevel readings", () => {
  it("reads each row against its columns' own levels, and never marks an idle row", async () => {
    samples.mockResolvedValue([s("w-vs", "k-a", 1, 100), s("w-vs", "k-b", 1, 60), s("w-vs", "k-c", 0, 0), s("w-vs", "k-d", 2, 0), s("w-outlet", "k-o", null, 13)]);
    const readings = await resolveAssetMetricReadings(trigger("entityRowLevel"), [asset]);
    const byKey = Object.fromEntries(readings.map((r) => [r.dimKey, r.value]));
    expect(byKey).toEqual({ "w-vs|k-a": 0, "w-vs|k-b": 1, "w-vs|k-c": 2, "w-vs|k-d": 0, "w-outlet|k-o": 2 });
  });

  it("never asks for a widget whose columns define no level", async () => {
    await resolveAssetMetricReadings(trigger("entityRowLevel"), [asset]);
    expect(samples.mock.calls[0]![0].where.widgetId).toEqual({ in: ["w-vs", "w-outlet"] });
  });
});

describe("the sentence", () => {
  it("names the row and its state, never the number", () => {
    expect(triggerSummary({ trigger: trigger("entityRowState"), value: 1, dimensionLabel: "vs_reports_443" })).toBe("vs_reports_443 is in a problem state");
    expect(triggerSummary({ trigger: trigger("entityRowState"), value: 0, dimensionLabel: "vs_reports_443" })).toBe("vs_reports_443 is healthy again");
    expect(triggerSummary({ trigger: trigger("entityRowLevel"), value: 2, dimensionLabel: "vs_api_gateway_443" })).toBe("vs_api_gateway_443 is in critical state");
    expect(triggerSummary({ trigger: trigger("entityRowLevel"), value: 0, dimensionLabel: "vs_api_gateway_443" })).toBe("vs_api_gateway_443 is back to normal");
  });

  it("the {value} / {threshold} tokens read as words", () => {
    expect(triggerTokenParts(trigger("entityRowState"), 1)).toEqual({ metricLabel: "Table row state", valueDisplay: "Problem", thresholdDisplay: "" });
    expect(triggerTokenParts(trigger("entityRowLevel"), 1)).toEqual({ metricLabel: "Table row level", valueDisplay: "warning", thresholdDisplay: "warning or worse" });
  });
});
