/**
 * tests/integration/entityTables.test.ts
 *
 * Business rule 202 — a "table with history" widget against a real database:
 *
 *   - a poll replaces the rows it reported and appends one sample per row,
 *     carrying firstSeen / stateSince and deriving a rate from the previous
 *     poll's counters;
 *   - a row the device stops reporting is kept, marked not current, and ages
 *     out on lastSeen;
 *   - the read returns problem rows first, current values only, the row count
 *     the device returned, and attaches a firewall VIP to the row whose address
 *     it maps to;
 *   - the two endpoints answer, and 404 for a widget that is not such a table.
 *
 * Skips cleanly when DATABASE_URL isn't reachable; see _helpers.ts.
 */

import { it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/db.js";
import {
  persistEntityTablePass, getAssetEntityTable, getAssetEntityRow, entityRowsByAddress, pruneStaleEntityRows,
} from "../../src/services/entityTableService.js";
import { normalizeEntityTableConfig, type EntityRowReading } from "../../src/utils/entityTable.js";
import { authedAgent, dbDescribe, dbReachable, ensureTestUser } from "./_helpers.js";

const d = dbDescribe;
const PFX = "entitytables-test";

const ENTITY = {
  stateSymbol: "rowState", healthyValues: ["7"], idleValues: ["4"], addressSymbol: "rowAddress", portSymbol: "rowPort",
  columns: [
    { slot: 1, label: "Health", symbol: "rowHealth", unit: "%", warning: { op: "below", value: 75 } },
    { slot: 2, label: "In", symbol: "rowIn", reading: "rate", unit: "bits/s", chart: "Traffic", scale: 8 },
    { slot: 3, label: "Out", symbol: "rowOut", reading: "rate", unit: "bits/s", chart: "Traffic", scale: 8 },
  ],
};
const cfg = normalizeEntityTableConfig(ENTITY);

let assetId = "";
let profileId = "";
let widgetId = "";
let gaugeId = "";

const row = (rowKey: string, over: Partial<EntityRowReading> = {}): EntityRowReading => ({
  rowKey, label: rowKey, address: null, port: 443, stateRaw: "7", state: "ok", raw: { "1": 100, "2": 0, "3": 0 }, ...over,
});

async function wipe() {
  await prisma.assetEntitySample.deleteMany({ where: { assetId } });
  await prisma.assetEntityRow.deleteMany({ where: { assetId } });
  await prisma.assetCustomWidgetSample.deleteMany({ where: { assetId } });
}

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
  await ensureTestUser();
  await prisma.asset.deleteMany({ where: { hostname: { startsWith: PFX } } });
  await prisma.manufacturerProfile.deleteMany({ where: { manufacturer: { startsWith: PFX } } });
  const asset = await prisma.asset.create({ data: { hostname: `${PFX}-adc`, assetType: "server", status: "active" } });
  assetId = asset.id;
  const profile = await prisma.manufacturerProfile.create({ data: { manufacturer: `${PFX}-vendor` } });
  profileId = profile.id;
  const widget = await prisma.manufacturerCustomWidget.create({
    data: { profileId, name: "Virtual Servers", symbol: "rowName", type: "table", widgetType: "entityTable", displayOptions: { entityTable: ENTITY } },
  });
  widgetId = widget.id;
  const gauge = await prisma.manufacturerCustomWidget.create({
    data: { profileId, name: "A gauge", symbol: "someScalar", type: "scalar", widgetType: "gauge" },
  });
  gaugeId = gauge.id;
});

afterAll(async () => {
  if (!dbReachable) return;
  await wipe();
  await prisma.asset.deleteMany({ where: { hostname: { startsWith: PFX } } });
  await prisma.manufacturerProfile.deleteMany({ where: { manufacturer: { startsWith: PFX } } });
});

beforeEach(async () => {
  if (!dbReachable) return;
  await wipe();
});

d("table with history (rule 202)", () => {
  it("replaces reported rows, appends samples, carries firstSeen and derives a rate", async () => {
    const t0 = new Date(Date.now() - 120_000);
    const t1 = new Date(Date.now() - 60_000);
    const pass = (rows: EntityRowReading[]) => ({ widgetId, cfg, rows, total: rows.length });
    await persistEntityTablePass(assetId, pass([
      row("vs_web", { address: "10.20.40.10", raw: { "1": 100, "2": 0, "3": 6000 } }),
      row("vs_api", { address: "10.20.40.12", raw: { "1": 100, "2": 0, "3": 0 } }),
    ]), t0);
    await persistEntityTablePass(assetId, pass([
      row("vs_web", { address: "10.20.40.10", raw: { "1": 100, "2": 6000, "3": 12000 } }),
      row("vs_api", { address: "10.20.40.12", stateRaw: "1", state: "problem", raw: { "1": 50, "2": 0, "3": 0 } }),
    ]), t1);

    const stored = await prisma.assetEntityRow.findMany({ where: { assetId, widgetId }, orderBy: { rowKey: "asc" } });
    expect(stored).toHaveLength(2);
    const [api, web] = stored;
    expect(web.firstSeen.getTime()).toBe(t0.getTime());
    expect(web.stateSince?.getTime()).toBe(t0.getTime());
    expect(web.lastSeen.getTime()).toBe(t1.getTime());
    expect(web.values).toMatchObject({ "1": 100, "2": 800, "3": 800 });
    expect(api.state).toBe(0);
    expect(api.stateSince?.getTime()).toBe(t1.getTime());
    expect(api.level).toBe("warning");
    expect(await prisma.assetEntitySample.count({ where: { assetId, widgetId } })).toBe(4);
    const lastWeb = await prisma.assetEntitySample.findFirst({ where: { assetId, widgetId, rowKey: "vs_web" }, orderBy: { timestamp: "desc" } });
    expect(lastWeb).toMatchObject({ state: 1, v1: 100, v2: 800, v3: 800, v4: null });
  });

  it("keeps a row the device stopped reporting, marks it not current, and ages it out", async () => {
    const t0 = new Date(Date.now() - 120_000);
    const t1 = new Date(Date.now() - 60_000);
    await persistEntityTablePass(assetId, { widgetId, cfg, rows: [row("vs_web"), row("vs_gone")], total: 2 }, t0);
    await persistEntityTablePass(assetId, { widgetId, cfg, rows: [row("vs_web")], total: 1 }, t1);
    const table = await getAssetEntityTable(assetId, widgetId, { vips: null });
    expect(table?.rows.map((r) => [r.rowKey, r.current])).toEqual([["vs_gone", false], ["vs_web", true]]);
    expect(await pruneStaleEntityRows(new Date(t0.getTime() + 1))).toBe(1);
    expect((await prisma.assetEntityRow.findMany({ where: { assetId } })).map((r) => r.rowKey)).toEqual(["vs_web"]);
  });

  it("reads problem rows first, with the device's row count, and VIPs on the matching address", async () => {
    const t0 = new Date(Date.now() - 120_000);
    const t1 = new Date(Date.now() - 60_000);
    const rows = (inBytes: number) => [
      row("vs_web", { address: "10.20.40.10", raw: { "1": 100, "2": inBytes, "3": inBytes } }),
      row("vs_down", { address: "10.20.40.15", stateRaw: "1", state: "problem" }),
      row("vs_off", { stateRaw: "4", state: "idle" }),
    ];
    await persistEntityTablePass(assetId, { widgetId, cfg, rows: rows(0), total: 3 }, t0);
    await persistEntityTablePass(assetId, { widgetId, cfg, rows: rows(6000), total: 3 }, t1);
    await prisma.assetCustomWidgetSample.create({ data: { assetId, widgetId, kind: "scalar", value: 240 } });

    const vips = [
      { ip: "10.20.40.10", name: "web_prod", extip: "203.0.113.10", device: "fw-edge-01", isVirtualServer: false, asset: null },
      { ip: "10.20.30.11", name: "mgmt_nat", extip: "203.0.113.40", device: "fw-edge-01", isVirtualServer: false, asset: null },
    ];
    const table = await getAssetEntityTable(assetId, widgetId, { vips });
    expect(table?.widget).toMatchObject({ id: widgetId, name: "Virtual Servers" });
    expect(table?.widget.config.columns.map((c) => c.label)).toEqual(["Health", "In", "Out"]);
    expect(table?.totalRows).toBe(240);
    expect(table?.rows.map((r) => r.rowKey)).toEqual(["vs_down", "vs_web", "vs_off"]);
    const web = table!.rows.find((r) => r.rowKey === "vs_web")!;
    expect(web.vips).toEqual([{ name: "web_prod", extip: "203.0.113.10", device: "fw-edge-01", isVirtualServer: false, asset: null }]);
    // The list carries current values only; a row's history is its page's.
    expect(web).not.toHaveProperty("spark");
    expect(table!.rows.find((r) => r.rowKey === "vs_down")!.vips).toEqual([]);

    const byAddr = await entityRowsByAddress(assetId);
    expect(byAddr.get("10.20.40.10")).toEqual([{ widgetId, rowKey: "vs_web", label: "vs_web" }]);
    expect(byAddr.has("10.20.30.11")).toBe(false);

    const page = await getAssetEntityRow(assetId, widgetId, "vs_web", { rangeSeconds: 3600, vips });
    expect(page?.row.label).toBe("vs_web");
    expect(page?.vips).toHaveLength(1);
    expect(page?.series.length).toBeGreaterThan(0);
    expect(await getAssetEntityRow(assetId, widgetId, "nope", { rangeSeconds: 3600, vips: null })).toBeNull();
  });

  it("serves both endpoints, and 404s a widget that is not a table with history", async () => {
    await persistEntityTablePass(assetId, { widgetId, cfg, rows: [row("vs web/1")], total: 1 }, new Date(Date.now() - 30_000));
    const { agent } = await authedAgent(app);
    const list = await agent.get(`/api/v1/assets/${assetId}/entity-tables/${widgetId}`);
    expect(list.status).toBe(200);
    expect(list.body.rows.map((r: { rowKey: string }) => r.rowKey)).toEqual(["vs web/1"]);
    const page = await agent.get(`/api/v1/assets/${assetId}/entity-tables/${widgetId}/row?range=1h&rowKey=${encodeURIComponent("vs web/1")}`);
    expect(page.status).toBe(200);
    expect(page.body.row.rowKey).toBe("vs web/1");
    // The page is told the row was in the latest poll, as the list is.
    expect(page.body.row.current).toBe(true);
    // How the row is polled, for the badge beside its charts: no credential on this asset.
    expect(page.body.polling).toMatchObject({ method: "snmp", credentialName: null, credentialFrom: null });
    expect(page.body.polling.intervalSec).toBeGreaterThan(0);
    expect((await agent.get(`/api/v1/assets/${assetId}/entity-tables/${widgetId}/row`)).status).toBe(400);
    expect((await agent.get(`/api/v1/assets/${assetId}/entity-tables/${gaugeId}`)).status).toBe(404);
  });
});
