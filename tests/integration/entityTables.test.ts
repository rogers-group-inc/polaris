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
 *   - the read returns problem rows first, current values only, and the row
 *     count the device returned;
 *   - Polaris's lookups (rule 202(a)) appear only when ticked: Published by
 *     from the gates' stored translations, port-aware; Network by name, only
 *     with subnets:read; another asset at the address; the stored DNS name,
 *     carried across polls while the address holds and dropped when it moves;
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
    const table = await getAssetEntityTable(assetId, widgetId, { networks: true });
    expect(table?.rows.map((r) => [r.rowKey, r.current])).toEqual([["vs_gone", false], ["vs_web", true]]);
    expect(await pruneStaleEntityRows(new Date(t0.getTime() + 1))).toBe(1);
    expect((await prisma.assetEntityRow.findMany({ where: { assetId } })).map((r) => r.rowKey)).toEqual(["vs_web"]);
  });

  it("reads problem rows first, with the device's row count, and no lookups unless ticked", async () => {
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

    const table = await getAssetEntityTable(assetId, widgetId, { networks: true });
    expect(table?.widget).toMatchObject({ id: widgetId, name: "Virtual Servers" });
    expect(table?.widget.config.columns.map((c) => c.label)).toEqual(["Health", "In", "Out"]);
    expect(table?.widget.config.lookups).toEqual({ dns: false, firewallVip: false, ipam: false, owningAsset: false });
    expect(table?.totalRows).toBe(240);
    expect(table?.rows.map((r) => r.rowKey)).toEqual(["vs_down", "vs_web", "vs_off"]);
    const web = table!.rows.find((r) => r.rowKey === "vs_web")!;
    expect(web.lookups).toEqual({});
    // The list carries current values only; a row's history is its page's.
    expect(web).not.toHaveProperty("spark");
    // Published by unticked: a VIP on the address stays on the General tab.
    expect((await entityRowsByAddress(assetId)).size).toBe(0);

    const page = await getAssetEntityRow(assetId, widgetId, "vs_web", { rangeSeconds: 3600, networks: true });
    expect(page?.row.label).toBe("vs_web");
    expect(page?.lookups).toEqual({});
    expect(page?.series.length).toBeGreaterThan(0);
    expect(await getAssetEntityRow(assetId, widgetId, "nope", { rangeSeconds: 3600, networks: true })).toBeNull();
  });

  it("looks up what is ticked: Published by (port-aware), Network by name, another asset, and the stored DNS name", async () => {
    const ticked = { ...ENTITY, lookups: { dns: true, firewallVip: true, ipam: true, owningAsset: true } };
    await prisma.manufacturerCustomWidget.update({ where: { id: widgetId }, data: { displayOptions: { entityTable: ticked } } });
    const tcfg = normalizeEntityTableConfig(ticked);
    const gate = await prisma.asset.create({ data: { hostname: `${PFX}-gate`, assetType: "firewall", status: "active" } });
    const other = await prisma.asset.create({ data: { hostname: `${PFX}-holder`, assetType: "server", status: "active", ipAddress: "10.20.40.15" } });
    const block = await prisma.ipBlock.create({ data: { name: PFX, cidr: "10.20.0.0/16", ipVersion: "v4" } as never });
    const named = await prisma.subnet.create({ data: { blockId: block.id, cidr: "10.20.40.0/24", name: "App tier" } as never, select: { id: true } });
    const base = { assetId: gate.id, integrationId: "int-1", device: "fw-edge-01", vdom: "root", extintf: "wan1" };
    await prisma.firewallTranslation.createMany({ data: [
      { ...base, name: "web_prod", kind: "vip", extip: "203.0.113.10", extipRange: "203.0.113.10", mappedRanges: ["10.20.40.10"], mappedIps: ["10.20.40.10"], extport: "443", mappedport: "443", portforward: true },
      // Same address, another port: a different service, not this row's.
      { ...base, name: "web_smtp", kind: "vip", extip: "203.0.113.11", extipRange: "203.0.113.11", mappedRanges: ["10.20.40.10"], mappedIps: ["10.20.40.10"], extport: "25", mappedport: "25", portforward: true },
      { ...base, name: "lb_pool", kind: "virtual-server", extip: "203.0.113.20", extipRange: "203.0.113.20", extport: "443",
        realservers: [{ ip: "10.20.40.15", port: 443, status: "active" }], realserverIps: ["10.20.40.15"] },
    ] });
    try {
      const t0 = new Date(Date.now() - 120_000);
      await persistEntityTablePass(assetId, { widgetId, cfg: tcfg, rows: [
        row("vs_web", { address: "10.20.40.10" }),
        row("vs_down", { address: "10.20.40.15", stateRaw: "1", state: "problem" }),
        row("vs_far", { address: "172.31.9.20" }),
      ], total: 3 }, t0);
      // The background pass stamped a name on vs_web's address.
      await prisma.assetEntityRow.updateMany({ where: { assetId, rowKey: "vs_web" }, data: { dnsName: "portal.example.local", dnsAddress: "10.20.40.10", dnsCheckedAt: t0 } });

      const table = await getAssetEntityTable(assetId, widgetId, { networks: true });
      const by = Object.fromEntries(table!.rows.map((r) => [r.rowKey, r.lookups]));
      expect(by.vs_web.dnsName).toBe("portal.example.local");
      expect(by.vs_web.publishedBy?.map((p) => [p.name, p.extip, p.extport, p.gate.hostname])).toEqual([["web_prod", "203.0.113.10", "443", `${PFX}-gate`]]);
      expect(by.vs_web.network).toEqual({ id: named.id, name: "App tier", cidr: "10.20.40.0/24" });
      expect(by.vs_web.assets).toEqual([]);
      expect(by.vs_down.publishedBy?.map((p) => [p.name, p.kind, p.port])).toEqual([["lb_pool", "virtual-server", "443"]]);
      expect(by.vs_down.assets).toEqual([{ id: other.id, hostname: `${PFX}-holder` }]);
      expect(by.vs_down.dnsName).toBeNull();
      expect(by.vs_far).toMatchObject({ publishedBy: [], network: null, assets: [] });

      // Without subnets:read, Network is left out entirely.
      const noNet = await getAssetEntityTable(assetId, widgetId, { networks: false });
      expect(noNet!.rows.every((r) => !("network" in r.lookups))).toBe(true);

      // Ticked: the VIP's address now belongs to the row, off the General tab.
      expect((await entityRowsByAddress(assetId)).get("10.20.40.10")).toEqual([{ widgetId, rowKey: "vs_web", label: "vs_web" }]);

      const page = await getAssetEntityRow(assetId, widgetId, "vs_web", { rangeSeconds: 3600, networks: true });
      expect(page?.lookups.dnsName).toBe("portal.example.local");
      expect(page?.lookups.publishedBy).toHaveLength(1);

      // The next poll carries the name; a moved address drops it.
      await persistEntityTablePass(assetId, { widgetId, cfg: tcfg, rows: [row("vs_web", { address: "10.20.40.10" })], total: 1 }, new Date(Date.now() - 60_000));
      expect((await prisma.assetEntityRow.findFirst({ where: { assetId, rowKey: "vs_web" } }))?.dnsName).toBe("portal.example.local");
      await persistEntityTablePass(assetId, { widgetId, cfg: tcfg, rows: [row("vs_web", { address: "10.20.40.11" })], total: 1 }, new Date(Date.now() - 30_000));
      expect(await prisma.assetEntityRow.findFirst({ where: { assetId, rowKey: "vs_web" }, select: { dnsName: true, dnsAddress: true } })).toEqual({ dnsName: null, dnsAddress: null });
    } finally {
      await prisma.manufacturerCustomWidget.update({ where: { id: widgetId }, data: { displayOptions: { entityTable: ENTITY } } });
      await prisma.firewallTranslation.deleteMany({ where: { assetId: gate.id } });
      await prisma.subnet.deleteMany({ where: { blockId: block.id } });
      await prisma.ipBlock.delete({ where: { id: block.id } });
      await prisma.asset.deleteMany({ where: { id: { in: [gate.id, other.id] } } });
    }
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

// Widgets shown as table columns: the profile's layout adds a plain table
// widget and a state probe to the table with history (matched on the row's OID
// index) and makes a second table of a widget alone.
d("widgets as table columns (rule 202)", () => {
  it("joins added widgets on the row index, and lists and charts a table made of widgets alone", async () => {
    const { refreshProfileCache, setWidgetLayout } = await import("../../src/services/manufacturerProfileService.js");
    await prisma.asset.update({ where: { id: assetId }, data: { manufacturer: `${PFX}-vendor` } });
    const mk = (name: string, symbol: string, widgetType: string, extra: Record<string, unknown> = {}) =>
      prisma.manufacturerCustomWidget.create({ data: { profileId, name, symbol, type: "table", widgetType, ...extra } });
    const num = await mk("Services up", "rowSvc", "table");
    const probe = await mk("Backup active", "rowBackup", "state", { stateMap: { mode: "equals", values: ["1"], trueLabel: "Yes", falseLabel: "No" } });
    const lone = await mk("Members", "grpMembers", "table");
    await prisma.assetCustomWidgetEnable.createMany({ data: [num, probe, lone].map((w) => ({ assetId, widgetId: w.id })) });
    await refreshProfileCache();
    try {
      const layout = await setWidgetLayout(profileId, { version: 1, columns: [], tables: [
        { id: "tbl-ent", name: "", entity: widgetId, widgets: [{ id: num.id, label: "Up" }, { id: probe.id }, { id: gaugeId }] },
        { id: "tbl-own", name: "Groups", entity: null, widgets: [{ id: lone.id }] },
      ] });
      // The gauge reads one value, so it is not a column.
      expect(layout?.tables?.map((t) => t.widgets.map((w) => w.id))).toEqual([[num.id, probe.id], [lone.id]]);

      const t1 = new Date(Date.now() - 60_000);
      await persistEntityTablePass(assetId, { widgetId, cfg, rows: [row("vs_web", { index: "5" }), row("vs_api", { index: "9" })], total: 2 }, t1);
      expect((await prisma.assetEntityRow.findMany({ where: { assetId, widgetId }, orderBy: { rowKey: "asc" } })).map((r) => r.rowIndex)).toEqual(["9", "5"]);
      await prisma.assetCustomWidgetSample.createMany({ data: [
        { assetId, widgetId: num.id, kind: "table", timestamp: t1, value: [{ index: ".5", value: 4 }, { index: ".9", value: 3 }] },
        { assetId, widgetId: lone.id, kind: "table", timestamp: t1, value: [{ index: ".6.115.103.95.119.101.98", value: 2 }, { index: ".2", value: 7 }] },
      ] });
      await prisma.assetStateSample.create({ data: { assetId, probeId: probe.id, rowKey: ".9", rowLabel: ".9", value: 1, rawValue: "1", timestamp: t1 } });

      const table = await getAssetEntityTable(assetId, widgetId, { networks: true });
      expect(table?.custom).toBe(false);
      expect(table?.extras.map((e) => [e.label, e.kind, e.enabled])).toEqual([["Up", "number", true], ["Backup active", "state", true]]);
      expect(table?.extras[1].stateMap).toMatchObject({ trueLabel: "Yes", falseLabel: "No" });
      expect(Object.fromEntries(table!.rows.map((r) => [r.rowKey, r.extra]))).toEqual({
        vs_web: { [num.id]: 4, [probe.id]: null },
        vs_api: { [num.id]: 3, [probe.id]: 1 },
      });
      const page = await getAssetEntityRow(assetId, widgetId, "vs_api", { rangeSeconds: 3600, networks: true });
      expect(page?.row.extra).toEqual({ [num.id]: 3, [probe.id]: 1 });
      expect(page?.extras.map((e) => e.series.map((p) => p.v))).toEqual([[3], [1]]);

      const own = await getAssetEntityTable(assetId, "tbl-own", { networks: true });
      expect(own).toMatchObject({ custom: true, widget: { id: "tbl-own", name: "Groups" } });
      expect(own!.rows.map((r) => [r.label, r.extra[lone.id]])).toEqual([["2", 7], ["sg_web", 2]]);
      const ownPage = await getAssetEntityRow(assetId, "tbl-own", "6.115.103.95.119.101.98", { rangeSeconds: 3600, networks: true });
      expect(ownPage?.row.label).toBe("sg_web");
      expect(ownPage?.extras[0].series.map((p) => p.v)).toEqual([2]);
      expect(await getAssetEntityTable(assetId, "tbl-nope", { networks: true })).toBeNull();

      const { agent } = await authedAgent(app);
      const res = await agent.get(`/api/v1/assets/${assetId}/entity-tables/tbl-own`);
      expect(res.status).toBe(200);
      expect(res.body.custom).toBe(true);
      const rowRes = await agent.get(`/api/v1/assets/${assetId}/entity-tables/tbl-own/row?range=1h&rowKey=2`);
      expect(rowRes.status).toBe(200);
      expect(rowRes.body.extras[0].series).toHaveLength(1);
    } finally {
      await prisma.assetStateSample.deleteMany({ where: { assetId } });
      await setWidgetLayout(profileId, null);
      await prisma.manufacturerCustomWidget.deleteMany({ where: { id: { in: [num.id, probe.id, lone.id] } } });
      await prisma.asset.update({ where: { id: assetId }, data: { manufacturer: null } });
      await refreshProfileCache();
    }
  });
});
