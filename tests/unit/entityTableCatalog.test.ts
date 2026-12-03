/**
 * tests/unit/entityTableCatalog.test.ts — business rule 202: the list of
 * "table with history" widgets an automation can name, and the two pickers
 * (which table, which row) the wizard fills from the current rows table.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/notificationEngine.js", () => ({ loadScopeAssetIds: vi.fn(async () => ["a1", "a2"]) }));
vi.mock("../../src/services/manufacturerProfileService.js", () => ({
  listStateProbes: () => [],
  listCachedProfiles: () => [
    {
      manufacturer: "Citrix",
      widgets: [
        {
          id: "w-vs", name: "Virtual Servers", widgetType: "entityTable",
          displayOptions: { entityTable: { stateSymbol: "vsvrState", healthyValues: ["7"], columns: [{ slot: 1, label: "Health", symbol: "vsvrHealth", warning: { op: "below", value: 75 } }] } },
        },
        { id: "w-cpu", name: "CPU", widgetType: "gauge" },
      ],
    },
    {
      manufacturer: "Acme",
      widgets: [
        { id: "w-bgp", name: "BGP Peers", widgetType: "entityTable", displayOptions: { entityTable: { stateSymbol: "peerState", columns: [{ slot: 1, label: "Prefixes", symbol: "peerPrefixes" }] } } },
        { id: "w-bare", name: "Bare", widgetType: "entityTable" },
      ],
    },
  ],
}));

import { listEntityTableCatalog, listDimensionValues, dimensionPickerMeta } from "../../src/services/notificationDimensionService.js";
import { METRIC_DIMENSIONS } from "../../src/services/notificationTypes/dimensions.js";
import { ASSET_METRICS, BOOLEAN_METRICS, BOOLEAN_METRIC_LABELS } from "../../src/services/notificationTypes/triggers.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

beforeEach(() => resetDbStub());

describe("listEntityTableCatalog", () => {
  it("lists only table-with-history widgets, by name, with the profile that defines each", () => {
    expect(listEntityTableCatalog().map((w) => [w.id, w.name, w.source, w.hasLevels])).toEqual([
      ["w-bare", "Bare", "Acme", false],
      ["w-bgp", "BGP Peers", "Acme", false],
      ["w-vs", "Virtual Servers", "Citrix", true],
    ]);
  });

  it("gives a usable definition for a widget stored with none", () => {
    const bare = listEntityTableCatalog().find((w) => w.id === "w-bare")!;
    expect(bare.config.columns).toEqual([]);
    expect(bare.config.stateSymbol).toBeNull();
  });
});

describe("the two conditions", () => {
  it("are asset metrics that take a table and a row filter", () => {
    for (const m of ["entityRowState", "entityRowLevel"] as const) {
      expect(ASSET_METRICS).toContain(m);
      expect(METRIC_DIMENSIONS[m]).toEqual(["entityWidgetId", "entityRowPattern"]);
    }
    expect(BOOLEAN_METRICS).toContain("entityRowState");
    expect(BOOLEAN_METRICS).not.toContain("entityRowLevel");
    expect(BOOLEAN_METRIC_LABELS.entityRowState).toEqual({ trueLabel: "Problem", falseLabel: "Healthy", trueIsProblem: true });
  });

  it("the table picker is strict and the row picker takes free text", () => {
    const meta = dimensionPickerMeta();
    expect(meta.entityWidgetId).toEqual({ strict: true, noun: "tables with history" });
    expect(meta.entityRowPattern).toEqual({ strict: false, noun: "table rows" });
  });
});

describe("listDimensionValues", () => {
  it("offers the tables that have rows on the devices in scope, named with their profile", async () => {
    stubbed(prisma.assetEntityRow.groupBy).mockResolvedValue([
      { widgetId: "w-vs", assetId: "a1" }, { widgetId: "w-vs", assetId: "a2" }, { widgetId: "w-gone", assetId: "a1" },
    ]);
    const res = await listDimensionValues("entityRowState", "entityWidgetId", { allAssets: true });
    expect(res.values).toEqual([
      { value: "w-vs", assetCount: 2, label: "Virtual Servers (Citrix)" },
      { value: "w-gone", assetCount: 1 },
    ]);
  });

  it("offers row names, narrowed to the table the condition already names", async () => {
    stubbed(prisma.assetEntityRow.findMany).mockResolvedValue([
      { label: "vs_web_prod_443", assetId: "a1" }, { label: "vs_web_prod_443", assetId: "a2" }, { label: "vs_reports_443", assetId: "a1" },
    ]);
    const res = await listDimensionValues("entityRowLevel", "entityRowPattern", { allAssets: true }, { entityWidgetId: "w-vs" });
    expect(stubbed(prisma.assetEntityRow.findMany).mock.calls[0]![0].where.widgetId).toBe("w-vs");
    expect(res.narrowLabel).toBe(" of Virtual Servers");
    expect(res.values).toEqual([
      { value: "vs_web_prod_443", assetCount: 2 },
      { value: "vs_reports_443", assetCount: 1 },
    ]);
  });
});
