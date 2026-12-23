/**
 * tests/unit/assistantToolService.test.ts
 *
 * Rule 95(a)–(c) at the tool layer, without a database:
 *   - every data tool checks the CALLER's role first and answers "Not
 *     permitted" without querying when the role lacks the key;
 *   - model-supplied arguments are validated (bad JSON, bad values, unknown
 *     tools come back as tool errors, never exceptions);
 *   - create_report re-runs the list tool server-side with the report cap and
 *     hands the client rows from the database, projected to the chosen columns;
 *   - list_reservations never selects the subnet's integration config.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  tier: vi.fn(async (..._args: unknown[]) => ({ tier: "detail", bucketSeconds: 0 })),
  listNotifications: vi.fn(),
  searchAll: vi.fn(),
  tagScopes: vi.fn(async () => ({ regions: [] as string[], tags: [] as string[] })),
}));

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/notificationService.js", () => ({ listNotifications: h.listNotifications }));
vi.mock("../../src/services/searchService.js", () => ({ searchAll: h.searchAll }));
vi.mock("../../src/services/regionScopeService.js", () => ({ getEffectiveRegionTags: async () => [], getEffectiveTagScopes: h.tagScopes }));
vi.mock("../../src/services/eventLogService.js", () => ({ queryEventsPage: vi.fn(async () => ({ events: [], total: 0 })) }));
vi.mock("../../src/services/dependencyTreeService.js", () => ({ resolveDependencyBlame: vi.fn(async () => null), BLAME_MAX_HOPS: 16, newBlameLoadCache: () => ({ states: new Map(), parents: new Map(), edgesLoaded: new Set() }) }));
vi.mock("../../src/services/sampleQueryRouter.js", () => ({ pickSampleTierForAsset: h.tier }));
vi.mock("../../src/services/eventArchiveService.js", () => ({ getRetentionSettings: async () => ({ retentionDays: 7 }) }));

import { runAssistantTool, assistantToolDefs, dedupeRows, REPORT_ROW_CAP, REPORT_COLUMN_HINT_SOURCES } from "../../src/services/assistantToolService.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

function reqWith(perms: Record<string, string>) {
  return { session: { userId: "u1", roleSnapshot: { permissions: perms } } } as any;
}

beforeEach(() => {
  resetDbStub();
  stubbed(prisma.tag.findMany).mockImplementation(async (_args: any) => [] as Array<{ name: string }>);
  stubbed(prisma.assetIpHistory.findMany).mockImplementation(async (_args: any) => [] as Array<Record<string, unknown>>);
  stubbed(prisma.$queryRawUnsafe).mockImplementation(async (..._args: unknown[]) => [] as Array<Record<string, unknown>>);
  stubbed(prisma.asset.groupBy).mockImplementation(async (_args: any) => [] as never);
});

beforeEach(() => vi.clearAllMocks());

describe("permission gate", () => {
  const none = reqWith({});
  it.each([
    ["list_assets", "{}"],
    ["count_assets", JSON.stringify({ groupBy: ["region"] })],
    ["get_asset", '{"hostname":"fw1"}'],
    ["list_alerts", "{}"],
    ["list_events", "{}"],
    ["list_networks", "{}"],
    ["list_reservations", "{}"],
    ["fleet_summary", "{}"],
    ["telemetry_summary", "{}"],
    ["list_services", "{}"],
    ["path_check_summary", "{}"],
    ["interface_summary", "{}"],
    ["find_endpoint", JSON.stringify({ mac: "0A:11:22:33:44:55" })],
    ["get_dependencies", "{\"hostname\":\"fw1\"}"],
    ["asset_details", JSON.stringify({ hostname: "fw1", sections: ["hardware"] })],
    ["get_network", JSON.stringify({ cidr: "10.0.0.0/24" })],
    ["list_ipsec_connections", JSON.stringify({ hostname: "fw1", kind: ["advpn-spoke"] })],
  ])("%s refuses a role without the key and queries nothing", async (name, args) => {
    const r = await runAssistantTool(name, args, { req: none, maxRows: 50 });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r.data)).toMatch(/Not permitted/);
    expect(stubbed(prisma.asset.findMany)).not.toHaveBeenCalled();
    expect(stubbed(prisma.asset.findFirst)).not.toHaveBeenCalled();
    expect(h.listNotifications).not.toHaveBeenCalled();
    expect(stubbed(prisma.reservation.findMany)).not.toHaveBeenCalled();
    expect(stubbed(prisma.subnet.findMany)).not.toHaveBeenCalled();
    expect(stubbed(prisma.$queryRawUnsafe)).not.toHaveBeenCalled();
  });

  it("search asks searchAll only for the groups the role can read", async () => {
    h.searchAll.mockResolvedValue({ assets: [], subnets: [] });
    await runAssistantTool("search", '{"query":"fw1"}', { req: reqWith({ assets: "read" }), maxRows: 50 });
    expect(h.searchAll).toHaveBeenCalledWith("fw1", { blocks: false, subnets: false, reservations: false, assets: true, sites: false, ipsec: true, pins: false });
  });
});

describe("argument handling", () => {
  const req = reqWith({ assets: "read" });
  it("answers bad JSON, bad values and unknown tools as tool errors", async () => {
    expect((await runAssistantTool("list_assets", "{not json", { req, maxRows: 5 })).data).toEqual({ error: "Tool arguments were not valid JSON" });
    expect(JSON.stringify((await runAssistantTool("list_assets", '{"status":"exploded"}', { req, maxRows: 5 })).data)).toMatch(/Invalid arguments/);
    expect(JSON.stringify((await runAssistantTool("drop_tables", "{}", { req, maxRows: 5 })).data)).toMatch(/Unknown tool/);
  });

  it("caps an ordinary lookup at maxRows and reports truncation", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([{ hostname: "a", lastSeen: new Date("2026-10-01T00:00:00Z"), tags: ["x", "y"] }]);
    stubbed(prisma.asset.count).mockResolvedValue(300);
    const r = await runAssistantTool("list_assets", '{"monitorStatus":"down"}', { req, maxRows: 25 });
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].take).toBe(25);
    expect(r.data).toMatchObject({ total: 300, returned: 1, truncated: true, rows: [{ hostname: "a", lastSeen: "2026-10-01T00:00:00.000Z", tags: "x, y" }] });
  });

  it("takes one type, a list, or a comma-separated string (\"every switch and firewall\")", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([]);
    stubbed(prisma.asset.count).mockResolvedValue(0);
    for (const assetType of [["switch", "firewall"], "switch, firewall"]) {
      stubbed(prisma.asset.findMany).mockClear();
      await runAssistantTool("list_assets", JSON.stringify({ assetType }), { req, maxRows: 50 });
      const where = stubbed(prisma.asset.findMany).mock.calls[0][0].where;
      expect(where.AND).toContainEqual({ assetType: { in: ["switch", "firewall"] } });
    }
    stubbed(prisma.asset.findMany).mockClear();
    await runAssistantTool("list_assets", '{"assetType":"switch","monitorStatus":"down"}', { req, maxRows: 50 });
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].where.AND).toEqual(
      expect.arrayContaining([{ assetType: { in: ["switch"] } }, { monitorStatus: { in: ["down"] }, monitored: true }]),
    );
  });

  it("a subnet filter matches by CIDR containment, not by string", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      { hostname: "in", ipAddress: "10.20.3.4" },
      { hostname: "out", ipAddress: "10.21.0.1" },
      { hostname: "lookalike", ipAddress: "110.20.3.4" },
    ]);
    const r = await runAssistantTool("list_assets", '{"network":"10.20.0.0/16"}', { req, maxRows: 50 });
    expect((r.data as any).rows.map((x: any) => x.hostname)).toEqual(["in"]);
  });
});

describe("count_assets (rule 95(o))", () => {
  const req = reqWith({ assets: "read" });

  it("counts a plain field in the database, largest first, with the list_assets filters", async () => {
    stubbed(prisma.asset.groupBy).mockResolvedValue([
      { model: "FGT-61F", _count: { _all: 12 } },
      { model: "FGT-100F", _count: { _all: 40 } },
      { model: null, _count: { _all: 3 } },
    ] as never);
    const r = await runAssistantTool("count_assets", JSON.stringify({ assetType: "firewall", groupBy: "model" }), { req, maxRows: 50 });
    const call = stubbed(prisma.asset.groupBy).mock.calls[0][0] as any;
    expect(call.by).toEqual(["model"]);
    expect(call.where.AND).toContainEqual({ assetType: { in: ["firewall"] } });
    expect(call.where.AND).toContainEqual({ status: { not: "decommissioned" } });
    expect(r.data).toMatchObject({ matchingAssets: 55, total: 3, rows: [{ model: "FGT-100F", count: 40 }, { model: "FGT-61F", count: 12 }, { model: "(none)", count: 3 }] });
    expect(r.data).not.toHaveProperty("reportColumns");
  });

  it("counts regions from the region tags, an asset under each it carries", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      { ipAddress: "10.0.0.1", tags: ["region:Middle Tennessee", "core"] },
      { ipAddress: "10.0.0.2", tags: ["Region:Middle Tennessee", "region:Alabama"] },
      { ipAddress: "10.0.0.3", tags: [] },
    ]);
    const r = (await runAssistantTool("count_assets", JSON.stringify({ groupBy: ["region"] }), { req, maxRows: 50 })).data as any;
    expect(stubbed(prisma.asset.groupBy)).not.toHaveBeenCalled();
    expect(r.matchingAssets).toBe(3);
    expect(r.rows).toEqual([{ region: "Middle Tennessee", count: 2 }, { region: "Alabama", count: 1 }, { region: "(no region)", count: 1 }]);
    expect(r.countingNote).toMatch(/counted under each/);
  });

  it("matches a network by CIDR containment before counting", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      { ipAddress: "10.20.3.4", tags: [], assetType: "switch" },
      { ipAddress: "110.20.3.4", tags: [], assetType: "switch" },
    ]);
    const r = (await runAssistantTool("count_assets", JSON.stringify({ network: "10.20.0.0/16", groupBy: "assetType" }), { req, maxRows: 50 })).data as any;
    expect(r.rows).toEqual([{ assetType: "switch", count: 1 }]);
    const plain = (await runAssistantTool("count_assets", JSON.stringify({ network: "10.20.0.0/16" }), { req, maxRows: 50 })).data as any;
    expect(plain.rows).toEqual([{ count: 1 }]);
  });

  it("folds the groups past top into otherCount", async () => {
    stubbed(prisma.asset.groupBy).mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ location: `site-${i}`, _count: { _all: 10 - i } })) as never);
    const r = (await runAssistantTool("count_assets", JSON.stringify({ groupBy: "location", top: 2 }), { req, maxRows: 50 })).data as any;
    expect(r.rows.map((x: any) => x.location)).toEqual(["site-0", "site-1"]);
    expect(r).toMatchObject({ otherGroups: 3, otherCount: 8 + 7 + 6, truncated: true });
  });

  it("counts monitor status over monitored assets only", async () => {
    stubbed(prisma.asset.groupBy).mockResolvedValue([] as never);
    const r = (await runAssistantTool("count_assets", JSON.stringify({ groupBy: "monitorStatus" }), { req, maxRows: 50 })).data as any;
    expect((stubbed(prisma.asset.groupBy).mock.calls[0][0] as any).where.AND).toContainEqual({ monitored: true });
    expect(r.monitoredOnly).toBeTruthy();
  });

  it("is a report source whose columns are the groupBy fields and the count", async () => {
    stubbed(prisma.asset.groupBy).mockResolvedValue([{ osVersion: "7.4.5", _count: { _all: 9 } }] as never);
    const onReport = vi.fn();
    await runAssistantTool("create_report", JSON.stringify({ title: "Firmware", source: "count_assets", args: { groupBy: ["osVersion"] } }), { req, maxRows: 10, onReport });
    const report = onReport.mock.calls[0][0];
    expect(report.columns.map((c: any) => c.key)).toEqual(["osVersion", "count"]);
    expect(report.rows).toEqual([{ osVersion: "7.4.5", count: 9 }]);
  });
});

describe("list_assets — acquired date and warranty", () => {
  const req = reqWith({ assets: "read" });
  beforeEach(() => { stubbed(prisma.asset.findMany).mockResolvedValue([]); stubbed(prisma.asset.count).mockResolvedValue(0); });

  it("returns the Acquired date, warranty expiry and PO on every row", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([{ hostname: "sw1", acquiredAt: new Date("2019-03-01T00:00:00Z"), warrantyExpiry: null, purchaseOrder: "PO-7" }]);
    stubbed(prisma.asset.count).mockResolvedValue(1);
    const r = await runAssistantTool("list_assets", JSON.stringify({ fields: ["acquiredAt", "purchaseOrder"] }), { req, maxRows: 10 });
    const select = stubbed(prisma.asset.findMany).mock.calls[0][0].select;
    expect(select).toMatchObject({ acquiredAt: true, warrantyExpiry: true, purchaseOrder: true });
    expect((r.data as any).rows[0]).toMatchObject({ acquiredAt: "2019-03-01T00:00:00.000Z", purchaseOrder: "PO-7" });
  });

  it("sends the model a lean row unless it asks for more fields (rule 95(o))", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([{ id: "a1", hostname: "sw1", serialNumber: "S1", purchaseOrder: "PO-7", warrantyExpiry: new Date("2027-01-01T00:00:00Z") }]);
    stubbed(prisma.asset.count).mockResolvedValue(1);
    const lean = (await runAssistantTool("list_assets", "{}", { req, maxRows: 10 })).data as any;
    expect(lean.rows[0]).toMatchObject({ id: "a1", hostname: "sw1" });
    expect(lean.rows[0]).not.toHaveProperty("serialNumber");
    expect(lean.rows[0]).not.toHaveProperty("purchaseOrder");
    const asked = (await runAssistantTool("list_assets", JSON.stringify({ fields: ["serialNumber"], sortBy: "warrantyExpiry" }), { req, maxRows: 10 })).data as any;
    expect(asked.rows[0]).toMatchObject({ serialNumber: "S1", warrantyExpiry: "2027-01-01T00:00:00.000Z" });
    expect(asked).not.toHaveProperty("ignoredArgs");
  });

  it("a long list carries the whole set's breakdown; a report never asks for it", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([{ id: "a1", hostname: "sw1" }]);
    stubbed(prisma.asset.count).mockResolvedValue(400);
    stubbed(prisma.asset.groupBy).mockImplementation(async (args: any) => (args.by[0] === "assetType"
      ? [{ assetType: "switch", _count: { _all: 150 } }, { assetType: "access_point", _count: { _all: 250 } }]
      : [{ monitorStatus: "up", _count: { _all: 390 } }, { monitorStatus: "down", _count: { _all: 10 } }]) as never);
    const r = (await runAssistantTool("list_assets", "{}", { req, maxRows: 10 })).data as any;
    expect(r.breakdown).toEqual({ byType: { access_point: 250, switch: 150 }, monitoredByStatus: { up: 390, down: 10 } });
    expect(Object.keys(r.breakdown.byType)).toEqual(["access_point", "switch"]); // largest first
    stubbed(prisma.asset.groupBy).mockClear();
    await runAssistantTool("create_report", JSON.stringify({ title: "x", source: "list_assets" }), { req, maxRows: 10, onReport: vi.fn() });
    expect(stubbed(prisma.asset.groupBy)).not.toHaveBeenCalled();
  });

  it("filters on the Acquired date the page shows (entered, else first seen) and on warranty", async () => {
    await runAssistantTool("list_assets", JSON.stringify({ acquiredBefore: "2022-01-01", warrantyExpiresAfter: "2026-01-01" }), { req, maxRows: 10 });
    const call = stubbed(prisma.asset.findMany).mock.calls[0][0];
    expect(call.where.AND).toEqual(expect.arrayContaining([
      { OR: [{ acquiredAt: { lt: new Date("2022-01-01") } }, { acquiredAt: null, createdAt: { lt: new Date("2022-01-01") } }] },
      { warrantyExpiry: { gte: new Date("2026-01-01") } },
    ]));
  });

  it("sorts by that Acquired date, an entered date and a first-seen one interleaved", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([
      { hostname: "c", acquiredAt: null, createdAt: new Date("2024-06-01T00:00:00Z") },
      { hostname: "a", acquiredAt: new Date("2019-01-01T00:00:00Z"), createdAt: new Date("2025-01-01T00:00:00Z") },
      { hostname: "b", acquiredAt: null, createdAt: new Date("2021-01-01T00:00:00Z") },
    ]);
    const r = await runAssistantTool("list_assets", JSON.stringify({ sortBy: "acquiredAt", order: "asc", limit: 2 }), { req, maxRows: 10 });
    const rows = (r.data as any).rows;
    expect(rows.map((x: any) => x.hostname)).toEqual(["a", "b"]);
    expect(rows.map((x: any) => x.acquiredFrom)).toEqual(["entered", "first seen by Polaris"]);
    expect((r.data as any).total).toBe(3);
  });

  it("carries uptime as the System tab shows it and ranks by it, unreported last", async () => {
    // A recent poll, so the carried-forward figure stays in the same order.
    const polled = new Date(Date.now() - 60_000);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      { hostname: "icmp-only", lastUptimeSec: null, lastMonitorAt: polled },
      { hostname: "fgt-short", lastUptimeSec: 3_600, lastMonitorAt: polled, monitorStatus: "up" },
      { hostname: "fgt-long", lastUptimeSec: 90 * 86_400, lastMonitorAt: polled, monitorStatus: "up" },
    ]);
    const r = await runAssistantTool("list_assets", JSON.stringify({ assetType: "firewall", sortBy: "uptime" }), { req, maxRows: 10 });
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].select).toMatchObject({ lastUptimeSec: true, lastMonitorAt: true, lastRebootAt: true });
    const rows = (r.data as any).rows;
    expect(rows.map((x: any) => x.hostname)).toEqual(["fgt-long", "fgt-short", "icmp-only"]);
    expect(rows[0].uptime).toBe("90d");
    // The raw reading is the uptime at the last poll, never handed over as current.
    expect(rows[0]).not.toHaveProperty("lastUptimeSec");
    expect(rows[2].uptime ?? null).toBeNull();

    const asc = await runAssistantTool("list_assets", JSON.stringify({ sortBy: "uptime", order: "asc" }), { req, maxRows: 10 });
    expect((asc.data as any).rows.map((x: any) => x.hostname)).toEqual(["fgt-short", "fgt-long", "icmp-only"]);
  });

  it("refuses a date it cannot read", async () => {
    const r = await runAssistantTool("list_assets", JSON.stringify({ acquiredBefore: "last spring" }), { req, maxRows: 10 });
    expect(r.ok).toBe(false);
    expect(stubbed(prisma.asset.findMany)).not.toHaveBeenCalled();
  });
});

describe("create_report", () => {
  it("re-runs the source tool with the report cap and projects the chosen columns", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([{ hostname: "sw1", ipAddress: "10.0.0.2", model: "FS-148", serialNumber: "S1" }]);
    stubbed(prisma.asset.count).mockResolvedValue(1);
    const onReport = vi.fn();
    const r = await runAssistantTool(
      "create_report",
      JSON.stringify({ title: "Switches", source: "list_assets", args: { assetType: "switch" }, columns: ["hostname", "model"] }),
      { req: reqWith({ assets: "read" }), maxRows: 10, onReport },
    );
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].take).toBe(REPORT_ROW_CAP);
    expect(onReport).toHaveBeenCalledWith({
      title: "Switches",
      columns: [{ key: "hostname", label: "Hostname" }, { key: "model", label: "Model" }],
      rows: [{ hostname: "sw1", model: "FS-148" }],
      rowCount: 1,
      truncated: false,
    });
    expect(r.data).toMatchObject({ created: true, rowCount: 1 });
  });

  it("offers only the formats asked for — the user's own words over the model's argument", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([{ hostname: "sw1" }]);
    stubbed(prisma.asset.count).mockResolvedValue(1);
    const req = reqWith({ assets: "read" });
    const onReport = vi.fn();
    const r = await runAssistantTool("create_report", JSON.stringify({ title: "x", source: "list_assets", formats: ["Markdown", "pdf"] }), { req, maxRows: 10, onReport });
    expect(onReport.mock.calls[0][0].formats).toEqual(["md", "pdf"]);
    expect(r.data).toMatchObject({ downloads: ["Markdown", "PDF"] });

    onReport.mockClear();
    await runAssistantTool("create_report", JSON.stringify({ title: "x", source: "list_assets", formats: ["csv"] }), { req, maxRows: 10, onReport, reportFormats: ["pdf"] });
    expect(onReport.mock.calls[0][0].formats).toEqual(["pdf"]);

    onReport.mockClear();
    await runAssistantTool("create_report", JSON.stringify({ title: "x", source: "list_assets" }), { req, maxRows: 10, onReport });
    expect(onReport.mock.calls[0][0]).not.toHaveProperty("formats");

    expect((await runAssistantTool("create_report", JSON.stringify({ title: "x", source: "list_assets", formats: ["docx"] }), { req, maxRows: 10, onReport })).ok).toBe(false);
  });

  it("refuses a report over data the caller cannot read", async () => {
    const onReport = vi.fn();
    const r = await runAssistantTool("create_report", JSON.stringify({ title: "x", source: "list_alerts" }), { req: reqWith({ assets: "read" }), maxRows: 10, onReport });
    expect(r.ok).toBe(false);
    expect(onReport).not.toHaveBeenCalled();
  });
});

describe("telemetry_summary — CPU / memory figures come from the database (seen live 2026-10-26)", () => {
  const req = reqWith({ assets: "read" });
  const fleet = [
    { id: "a1", hostname: "fw-a", ipAddress: "10.0.0.1", model: "FortiGate-61F", location: "Nashville" },
    { id: "a2", hostname: "fw-b", ipAddress: "10.0.0.2", model: "FortiGate-61F", location: "Medford" },
    { id: "a3", hostname: "fw-c", ipAddress: "10.0.0.3", model: "FortiGate-61F", location: null },
  ];
  const aggs = [
    { assetId: "a1", samples: 288, avgCpu: 12.34, maxCpu: 40, avgMem: 55.55, maxMem: 61 },
    { assetId: "a2", samples: 288, avgCpu: 30, maxCpu: 95, avgMem: 72.04, maxMem: 74 },
  ];

  it("filters devices like list_assets, aggregates once for all of them, and ranks by average memory", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue(fleet);
    stubbed(prisma.$queryRawUnsafe).mockResolvedValue(aggs);
    const r = await runAssistantTool("telemetry_summary", '{"model":"61F","assetType":"firewall"}', { req, maxRows: 50 });
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].where.AND).toEqual(
      expect.arrayContaining([{ model: { contains: "61F", mode: "insensitive" } }, { assetType: { in: ["firewall"] } }]),
    );
    expect(stubbed(prisma.$queryRawUnsafe)).toHaveBeenCalledTimes(1);
    const [sql, ids, from, to] = stubbed(prisma.$queryRawUnsafe).mock.calls[0];
    expect(sql).toMatch(/FROM "asset_telemetry_samples"/);
    expect(ids).toEqual(["a1", "a2", "a3"]);
    expect((to as Date).getTime() - (from as Date).getTime()).toBe(24 * 3_600_000);
    const data = r.data as any;
    expect(data.rows.map((x: any) => x.hostname)).toEqual(["fw-b", "fw-a"]);
    expect(data.rows[0]).toMatchObject({ avgMemPct: 72, maxMemPct: 74, avgCpuPct: 30, maxCpuPct: 95, samples: 288 });
    expect(data.rows[0]).not.toHaveProperty("window");
    expect(data).toMatchObject({ total: 2, matchedDevices: 3, noData: 1, rankedBy: "avg memory" });
    expect(data.window).toMatch(/–/);
  });

  it("ranks by peak CPU, lowest first, when asked", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue(fleet);
    stubbed(prisma.$queryRawUnsafe).mockResolvedValue(aggs);
    const r = await runAssistantTool("telemetry_summary", '{"metric":"cpu","sortBy":"max","order":"lowest"}', { req, maxRows: 50 });
    expect((r.data as any).rows.map((x: any) => x.hostname)).toEqual(["fw-a", "fw-b"]);
  });

  it("reads the rollup the chart would read for an older window, weighting each bucket by its samples", async () => {
    h.tier.mockResolvedValueOnce({ tier: "hourly", bucketSeconds: 3600 });
    stubbed(prisma.asset.findMany).mockResolvedValue(fleet);
    stubbed(prisma.$queryRawUnsafe).mockResolvedValue([]);
    await runAssistantTool("telemetry_summary", '{"hours":720}', { req, maxRows: 50 });
    expect(h.tier.mock.calls[0][1]).toBe("cpuMem");
    const sql = stubbed(prisma.$queryRawUnsafe).mock.calls[0][0] as string;
    expect(sql).toMatch(/FROM "asset_telemetry_samples_hourly"/);
    expect(sql).toMatch(/sum\(am \* n\)/);
  });

  it("queries no samples when no device matches", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([]);
    const r = await runAssistantTool("telemetry_summary", '{"model":"nothing"}', { req, maxRows: 50 });
    expect(stubbed(prisma.$queryRawUnsafe)).not.toHaveBeenCalled();
    expect(r.data).toMatchObject({ total: 0, matchedDevices: 0, noData: 0 });
  });

  it("is a create_report source, and the report carries the window on every row", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue(fleet);
    stubbed(prisma.$queryRawUnsafe).mockResolvedValue(aggs);
    const onReport = vi.fn();
    await runAssistantTool(
      "create_report",
      JSON.stringify({ title: "61F memory", source: "telemetry_summary", args: { model: "61F" }, columns: ["hostname", "avgMemPct", "window"] }),
      { req, maxRows: 10, onReport },
    );
    const report = onReport.mock.calls[0][0];
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]).toMatchObject({ hostname: "fw-b", avgMemPct: 72 });
    expect(report.rows[0].window).toMatch(/–/);
  });
});

// "Firewalls sorted by uptime, with memory" had no source that held both
// (seen live 2026-10-28): telemetry_summary now carries the asset page's uptime.
describe("telemetry_summary — uptime beside memory", () => {
  const req = reqWith({ assets: "read" });
  const seen = new Date(Date.now() - 60_000);
  const DAY = 86_400;
  const fleet = [
    { id: "a1", hostname: "fw-a", ipAddress: "10.0.0.1", model: "FortiGate-61F", location: null, lastUptimeSec: 10 * DAY, lastMonitorAt: seen, lastRebootAt: null, monitorStatus: "up" },
    { id: "a2", hostname: "fw-b", ipAddress: "10.0.0.2", model: "FortiGate-61F", location: null, lastUptimeSec: 130 * DAY, lastMonitorAt: seen, lastRebootAt: null, monitorStatus: "up" },
    // Uptime, but no CPU / memory in the window.
    { id: "a3", hostname: "fw-c", ipAddress: "10.0.0.3", model: "FortiGate-61F", location: null, lastUptimeSec: 50 * DAY, lastMonitorAt: seen, lastRebootAt: null, monitorStatus: "up" },
    // Neither.
    { id: "a4", hostname: "fw-d", ipAddress: "10.0.0.4", model: "FortiGate-61F", location: null, lastUptimeSec: null, lastMonitorAt: null, lastRebootAt: null, monitorStatus: "unknown" },
  ];
  const aggs = [
    { assetId: "a1", samples: 288, avgCpu: 10, maxCpu: 20, avgMem: 80, maxMem: 84 },
    { assetId: "a2", samples: 288, avgCpu: 10, maxCpu: 20, avgMem: 60, maxMem: 62 },
  ];

  it("carries uptime and upSince on every row of a memory ranking", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue(fleet);
    stubbed(prisma.$queryRawUnsafe).mockResolvedValue(aggs);
    const data = (await runAssistantTool("telemetry_summary", "{}", { req, maxRows: 50 })).data as any;
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].select).toMatchObject({ lastUptimeSec: true, lastMonitorAt: true, lastRebootAt: true, monitorStatus: true });
    expect(data.rows.map((r: any) => r.hostname)).toEqual(["fw-a", "fw-b"]);
    expect(data.rows[0]).toMatchObject({ uptime: "10d", avgMemPct: 80 });
    expect(data.rows[0].upSince).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(data.rows[0]).not.toHaveProperty("uptimeSec");
  });

  it("sortBy uptime ranks longest-up first, keeps a device with no reading, and leaves out one with neither", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue(fleet);
    stubbed(prisma.$queryRawUnsafe).mockResolvedValue(aggs);
    const data = (await runAssistantTool("telemetry_summary", '{"sortBy":"uptime"}', { req, maxRows: 50 })).data as any;
    expect(data.rows.map((r: any) => r.hostname)).toEqual(["fw-b", "fw-c", "fw-a"]);
    expect(data.rows[1]).toMatchObject({ uptime: "50d", avgMemPct: null, samples: 0 });
    expect(data).toMatchObject({ total: 3, noData: 1, rankedBy: "uptime" });

    const asc = (await runAssistantTool("telemetry_summary", '{"sortBy":"uptime","order":"lowest"}', { req, maxRows: 50 })).data as any;
    expect(asc.rows.map((r: any) => r.hostname)).toEqual(["fw-a", "fw-c", "fw-b"]);
  });

  it("builds one report holding uptime and memory", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue(fleet);
    stubbed(prisma.$queryRawUnsafe).mockResolvedValue(aggs);
    const onReport = vi.fn();
    const r = await runAssistantTool(
      "create_report",
      JSON.stringify({ title: "Firewalls by uptime", source: "telemetry_summary", args: { assetType: "firewall", sortBy: "uptime" }, columns: ["hostname", "uptime", "upSince", "avgMemPct", "maxMemPct"] }),
      { req, maxRows: 10, onReport },
    );
    const report = onReport.mock.calls[0][0];
    expect(report.columns.map((c: any) => c.label)).toEqual(["Hostname", "Uptime", "Up since", "Avg memory %", "Peak memory %"]);
    expect(report.rows[0]).toMatchObject({ hostname: "fw-b", uptime: "130d", avgMemPct: 60 });
    expect(r.data).not.toHaveProperty("ignoredArgs");
    expect(r.data).not.toHaveProperty("unknownColumns");
  });
});

describe("hostname filter and dropped arguments (seen live 2026-10-28: a 15-firewall report held 1,964 devices)", () => {
  const req = reqWith({ assets: "read" });

  it("narrows to exact hostnames, any case, in list_assets and telemetry_summary", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([]);
    stubbed(prisma.asset.count).mockResolvedValue(0);
    await runAssistantTool("list_assets", '{"hostname":["ELMSMA-91G-1","decatur-61f-1"]}', { req, maxRows: 50 });
    const want = { OR: [
      { hostname: { equals: "ELMSMA-91G-1", mode: "insensitive" } },
      { hostname: { equals: "decatur-61f-1", mode: "insensitive" } },
    ] };
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].where.AND).toContainEqual(want);
    await runAssistantTool("telemetry_summary", '{"hostname":"ELMSMA-91G-1, decatur-61f-1"}', { req, maxRows: 50 });
    expect(stubbed(prisma.asset.findMany).mock.calls[1][0].where.AND).toContainEqual(want);
  });

  it("takes up to 200 names — enough for a fleet-sized earlier answer", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([]);
    stubbed(prisma.asset.count).mockResolvedValue(0);
    const names = Array.from({ length: 200 }, (_, i) => `fw-${i}`);
    expect((await runAssistantTool("list_assets", JSON.stringify({ hostname: names }), { req, maxRows: 50 })).ok).toBe(true);
    expect((await runAssistantTool("list_assets", JSON.stringify({ hostname: [...names, "one-more"] }), { req, maxRows: 50 })).ok).toBe(false);
  });

  it("says which arguments a lookup ignored instead of dropping them silently", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([{ hostname: "sw1" }]);
    stubbed(prisma.asset.count).mockResolvedValue(1);
    const r = await runAssistantTool("list_assets", '{"hostnames":["fw-a"],"assetType":"firewall"}', { req, maxRows: 50 });
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({ ignoredArgs: ["hostnames"], total: 1 });
    expect((r.data as any).ignoredArgsNote).toMatch(/NOT narrowed/);

    const clean = await runAssistantTool("list_assets", '{"assetType":"firewall"}', { req, maxRows: 50 });
    expect(clean.data).not.toHaveProperty("ignoredArgs");
  });

  it("a report says which filters and columns it could not apply", async () => {
    stubbed(prisma.asset.findMany).mockResolvedValue([{ hostname: "sw1" }]);
    stubbed(prisma.asset.count).mockResolvedValue(1);
    const r = await runAssistantTool(
      "create_report",
      JSON.stringify({ title: "x", source: "list_assets", args: { hostnames: ["fw-a"] }, columns: ["hostname", "memory"] }),
      { req, maxRows: 10, onReport: vi.fn() },
    );
    expect(r.data).toMatchObject({ ignoredArgs: ["hostnames"], unknownColumns: ["memory"], created: true });
  });
});

describe("create_report's column hint is read from the sources (seen live 2026-10-28: uptime was missing from it)", () => {
  it("names every column each hinted source really has", () => {
    const report = assistantToolDefs().find((d) => d.function.name === "create_report")!;
    const hint = (report.function.parameters as any).properties.columns.description as string;
    for (const src of REPORT_COLUMN_HINT_SOURCES) {
      const tool = assistantToolDefs().find((d) => d.function.name === src);
      expect(tool, src).toBeTruthy();
    }
    expect(hint).toMatch(/list_assets: [^.]*\buptime\b[^.]*\bupSince\b/);
    expect(hint).toMatch(/telemetry_summary: [^.]*\buptime\b[^.]*\bavgMemPct\b/);
  });
});

describe("list_reservations", () => {
  it("never selects the subnet's integration (which carries secrets)", async () => {
    stubbed(prisma.reservation.findMany).mockResolvedValue([]);
    stubbed(prisma.reservation.count).mockResolvedValue(0);
    await runAssistantTool("list_reservations", "{}", { req: reqWith({ reservations: "read" }), maxRows: 10 });
    const sel = JSON.stringify(stubbed(prisma.reservation.findMany).mock.calls[0][0].select);
    expect(sel).not.toMatch(/integration|config/);
  });
});

describe("assistantToolDefs", () => {
  it("offers only read tools", () => {
    const names = assistantToolDefs().map((t) => t.function.name);
    expect(names).toContain("search_help");
    expect(names).toContain("create_report");
    for (const n of names) expect(n).not.toMatch(/^(create|update|delete|ack|push|clear|set)_(?!report)/);
  });
});

describe("list_assets — regions (the person's own, or named)", () => {
  const req = reqWith({ assets: "read" });
  beforeEach(() => { stubbed(prisma.asset.findMany).mockResolvedValue([]); stubbed(prisma.asset.count).mockResolvedValue(0); });

  it("myRegions narrows to the region tags assigned to the person asking", async () => {
    h.tagScopes.mockResolvedValueOnce({ regions: ["Middle Tennessee", "Alabama"], tags: [] });
    await runAssistantTool("list_assets", '{"monitorStatus":"down","myRegions":true}', { req, maxRows: 50 });
    expect(h.tagScopes).toHaveBeenCalledWith("u1");
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].where.AND).toContainEqual({ tags: { hasSome: ["region:Middle Tennessee", "Middle Tennessee", "region:Alabama", "Alabama"] } });
  });

  it("a named region matches its region: tag and its bare form", async () => {
    await runAssistantTool("list_assets", '{"region":"Southern Division"}', { req, maxRows: 50 });
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].where.AND).toContainEqual({ tags: { hasSome: ["region:Southern Division", "Southern Division"] } });
  });

  it("a region typed in another case, or with the prefix, resolves to the registered tag (seen live: Middle Tennessee reported absent)", async () => {
    stubbed(prisma.tag.findMany).mockResolvedValueOnce([{ name: "region:Middle Tennessee" }]);
    await runAssistantTool("list_assets", '{"region":["REGION:middle tennessee"]}', { req, maxRows: 50 });
    const tags = stubbed(prisma.asset.findMany).mock.calls[0][0].where.AND.find((c: any) => c.tags)?.tags.hasSome;
    expect(tags).toContain("region:Middle Tennessee");
    expect(tags).toContain("region:middle tennessee");
    expect(stubbed(prisma.tag.findMany).mock.calls[0][0].where.OR).toContainEqual({ name: { equals: "region:middle tennessee", mode: "insensitive" } });
  });

  it("myRegions with no region assigned asks instead of returning the whole install", async () => {
    const r = await runAssistantTool("list_assets", '{"myRegions":true}', { req, maxRows: 50 });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r.data)).toMatch(/No region is assigned/);
    expect(stubbed(prisma.asset.findMany)).not.toHaveBeenCalled();
  });
});

describe("decommissioned assets and retired networks stay out unless asked for", () => {
  const req = reqWith({ assets: "read", subnets: "read" });
  beforeEach(() => {
    stubbed(prisma.asset.findMany).mockResolvedValue([]); stubbed(prisma.asset.count).mockResolvedValue(0);
    stubbed(prisma.subnet.findMany).mockResolvedValue([]); stubbed(prisma.subnet.count).mockResolvedValue(0);
    stubbed(prisma.asset.groupBy).mockResolvedValue([]);
  });

  it("list_assets leaves decommissioned out by default, and includes it when the status asks", async () => {
    await runAssistantTool("list_assets", '{"monitorStatus":"down"}', { req, maxRows: 50 });
    expect(stubbed(prisma.asset.findMany).mock.calls[0][0].where.AND).toContainEqual({ status: { not: "decommissioned" } });
    stubbed(prisma.asset.findMany).mockClear();
    await runAssistantTool("list_assets", '{"status":["decommissioned"]}', { req, maxRows: 50 });
    const and = stubbed(prisma.asset.findMany).mock.calls[0][0].where.AND;
    expect(and).toContainEqual({ status: { in: ["decommissioned"] } });
    expect(and).not.toContainEqual({ status: { not: "decommissioned" } });
  });

  it("list_networks leaves deprecated networks out by default, and lists them when asked", async () => {
    await runAssistantTool("list_networks", "{}", { req, maxRows: 50 });
    expect(stubbed(prisma.subnet.findMany).mock.calls[0][0].where.status).toEqual({ not: "deprecated" });
    stubbed(prisma.subnet.findMany).mockClear();
    await runAssistantTool("list_networks", '{"status":"deprecated"}', { req, maxRows: 50 });
    expect(stubbed(prisma.subnet.findMany).mock.calls[0][0].where.status).toBe("deprecated");
  });

  it("fleet_summary counts no decommissioned assets", async () => {
    await runAssistantTool("fleet_summary", "{}", { req, maxRows: 50 });
    for (const call of stubbed(prisma.asset.groupBy).mock.calls.filter((c: any[]) => c[0].by[0] !== "monitorStatus")) {
      expect(call[0].where).toEqual({ status: { not: "decommissioned" } });
    }
  });
});

describe("an address a device HELD is a hit, and says so (seen live 2026-10-09)", () => {
  const req = reqWith({ assets: "read", subnets: "read", alerts: "read", events: "read" });

  it("search marks an asset hit matchedOn ipHistory with when it held the address, and ipAddress for a primary-IP hit", async () => {
    h.searchAll.mockResolvedValue({ assets: [
      { id: "a1", hostname: "REDWOODCON-61F-1", ipAddress: "10.255.250.178" },
      { id: "a2", hostname: "other", ipAddress: "203.0.113.25" },
    ], subnets: [] });
    stubbed(prisma.assetIpHistory.findMany).mockResolvedValueOnce([
      { assetId: "a1", ip: "203.0.113.25", source: "monitor-system-info", firstSeen: new Date("2026-06-10T00:00:00Z"), lastSeen: new Date("2026-09-04T00:00:00Z") },
    ]);
    const r = await runAssistantTool("search", '{"query":"203.0.113.25"}', { req, maxRows: 25 });
    const assets = (r.data as any).assets;
    expect(assets[0]).toMatchObject({ hostname: "REDWOODCON-61F-1", matchedOn: "ipHistory", heldThisAddress: { ip: "203.0.113.25", source: "monitor-system-info", lastSeen: "2026-09-04T00:00:00.000Z" } });
    expect(assets[1]).toMatchObject({ hostname: "other", matchedOn: "ipAddress" });
    expect(stubbed(prisma.assetIpHistory.findMany).mock.calls[0][0].where).toEqual({ ip: "203.0.113.25", assetId: { in: ["a1", "a2"] } });
  });

  it("a non-address query is left alone", async () => {
    h.searchAll.mockResolvedValue({ assets: [{ id: "a1", hostname: "sw-1", ipAddress: "10.0.0.1" }] });
    const r = await runAssistantTool("search", '{"query":"sw-1"}', { req, maxRows: 25 });
    expect((r.data as any).assets[0]).not.toHaveProperty("matchedOn");
    expect(stubbed(prisma.assetIpHistory.findMany)).not.toHaveBeenCalled();
  });

  it("get_asset returns the device's IP history, newest last-seen first", async () => {
    stubbed(prisma.asset.findFirst).mockResolvedValueOnce({
      id: "a1", hostname: "REDWOODCON-61F-1", ipAddress: "10.255.250.178", tags: [],
      discoveredByIntegration: null,
      ipHistory: [{ ip: "203.0.113.25", source: "monitor-system-info", firstSeen: new Date("2026-06-10T00:00:00Z"), lastSeen: new Date("2026-09-04T00:00:00Z") }],
    });
    h.listNotifications.mockResolvedValueOnce({ notifications: [], total: 0 });
    const r = await runAssistantTool("get_asset", '{"hostname":"REDWOODCON-61F-1"}', { req, maxRows: 25 });
    expect((r.data as any).ipHistory).toEqual([{ ip: "203.0.113.25", source: "monitor-system-info", firstSeen: "2026-06-10T00:00:00.000Z", lastSeen: "2026-09-04T00:00:00.000Z" }]);
    expect(stubbed(prisma.asset.findFirst).mock.calls[0][0].select.ipHistory).toMatchObject({ orderBy: { lastSeen: "desc" }, take: 30 });
  });

  it("get_asset returns the acquired date, warranty expiry and purchase order", async () => {
    stubbed(prisma.asset.findFirst).mockResolvedValueOnce({
      id: "a1", hostname: "BEECHCOURT-61F-1", tags: [], discoveredByIntegration: null, ipHistory: [],
      acquiredAt: new Date("2022-11-15T00:00:00Z"), warrantyExpiry: null, purchaseOrder: null,
    });
    h.listNotifications.mockResolvedValueOnce({ notifications: [], total: 0 });
    const r = await runAssistantTool("get_asset", '{"hostname":"BEECHCOURT-61F-1"}', { req, maxRows: 25 });
    const select = stubbed(prisma.asset.findFirst).mock.calls[0][0].select;
    expect(select).toMatchObject({ acquiredAt: true, warrantyExpiry: true, purchaseOrder: true });
    expect((r.data as any).acquiredAt).toBe("2022-11-15T00:00:00.000Z");
    expect((r.data as any).acquiredFrom).toBe("entered");
  });

  it("get_asset with no entered date reports the Acquired the page shows — first seen — and says so (seen live 2026-10-27)", async () => {
    stubbed(prisma.asset.findFirst).mockResolvedValueOnce({
      id: "a1", hostname: "BALSAM-61F-1", tags: [], discoveredByIntegration: null, ipHistory: [],
      acquiredAt: null, createdAt: new Date("2025-01-22T15:00:00Z"), warrantyExpiry: null, purchaseOrder: null,
    });
    h.listNotifications.mockResolvedValueOnce({ notifications: [], total: 0 });
    const r = await runAssistantTool("get_asset", '{"hostname":"BALSAM-61F-1"}', { req, maxRows: 25 });
    expect((r.data as any).acquiredAt).toBe("2025-01-22T15:00:00.000Z");
    expect((r.data as any).acquiredFrom).toBe("first seen by Polaris");
  });
});

describe("dedupeRows", () => {
  it("keeps the first row per key, in order, folding case and whitespace, and counts what each absorbed", () => {
    const { rows, removed } = dedupeRows([
      { ip: "1.1.1.1", h: "A" }, { ip: "2.2.2.2", h: "B" }, { ip: " 1.1.1.1 ", h: "C" }, { ip: "1.1.1.1", h: "D" },
    ], ["ip"]);
    expect(removed).toBe(2);
    expect(rows).toEqual([{ ip: "1.1.1.1", h: "A", duplicatesRemoved: 2 }, { ip: "2.2.2.2", h: "B", duplicatesRemoved: 0 }]);
    expect(dedupeRows([{ h: "Sw" }, { h: "sw" }], ["h"]).removed).toBe(1);
  });

  it("dedupes on the combination of several keys", () => {
    const { rows } = dedupeRows([{ a: 1, b: "x" }, { a: 1, b: "y" }, { a: 1, b: "x" }], ["a", "b"]);
    expect(rows.map((r) => r.b)).toEqual(["x", "y"]);
  });

  it("never treats rows with every key empty as duplicates of each other", () => {
    const { rows, removed } = dedupeRows([{ ip: null }, { ip: "" }, { ip: undefined }], ["ip"]);
    expect(removed).toBe(0);
    expect(rows).toHaveLength(3);
  });
});