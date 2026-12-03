/**
 * tests/unit/entityTableUiDom.test.ts — the desktop screens of a "table with
 * history" profile widget (business rule 202):
 *
 *   - the list on the asset's Custom MIB tab (public/js/assets-entity-table.js)
 *   - the row page's entry in the asset panel history (assets-panel.js)
 *   - the firewall VIPs that move from the General tab onto their rows
 *   - the definition form on the manufacturer profile
 *     (server-settings-profiles.js)
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect } from "vitest";
import { assetsSource, assetsFileSource } from "./_assetsSource.js";
import { serverSettingsFileSource } from "./_serverSettingsSource.js";

function extractor(src: string) {
  const lines = src.split(/\r?\n/);
  return (name: string): string => {
    const start = lines.findIndex((l) => l.startsWith(`function ${name}(`));
    if (start < 0) throw new Error(`function ${name} not found`);
    const end = lines.findIndex((l, i) => i > start && l === "}");
    return lines.slice(start, end + 1).join("\n");
  };
}

// assets-entity-table.js is not one of the files the original assets.js was split
// into (ASSETS_FILES is that frozen inventory), so it is read on its own.
const assetFn = extractor(assetsSource() + "\n" + assetsFileSource("assets-entity-table.js"));
const profileFn = extractor(serverSettingsFileSource("server-settings-profiles.js"));

const ASSET_FNS = [
  "_etFormat", "_etColLevel", "_etLevelCaption", "_etStateBadge", "_etSparkMean", "_etSparkSVG",
  "_etFilterRows", "_etSortValue", "_etSortRows", "_etCounts", "_etVipCellHTML", "_etAddressText",
  "_etSectionsHTML", "_etTableHTML", "_etChartGroups", "_etSeriesStats",
  "_splitMovedVips", "assetVipMovedRowHTML", "_assetHistoryOpen", "_assetHistoryOpenEntity", "_assetHistoryEntryName",
];

type G = Record<string, (...a: unknown[]) => any> & { _et: { tables: Record<string, unknown> } };

const g = new Function(
  "var _et = { assetId: 'a1', tables: {} };\n" +
  "var ASSET_HISTORY_MAX = 50;\n" +
  "var ET_SI_UNITS = ['b/s', 'bps', 'B/s', 'b', 'B', 'Hz', 'pps'];\n" +
  "function escapeHtml(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/\"/g,'&quot;'); }\n" +
  ASSET_FNS.map(assetFn).join("\n") +
  "\nreturn { _et: _et, " + ASSET_FNS.map((n) => `${n}: ${n}`).join(", ") + " };",
)() as G;

const cfg = {
  stateSymbol: "st", healthyValues: ["7"], idleValues: ["4"],
  stateLabels: { ok: "Up", idle: "Out of service", problem: "Not up" },
  addressSymbol: "addr", portSymbol: "port", sparkChart: "Traffic", maxRows: 200,
  columns: [
    { slot: 1, label: "Health", symbol: "h", reading: "raw", unit: "%", chart: null, scale: 1, warning: { op: "below", value: 75 }, critical: { op: "below", value: 25 }, inList: true },
    { slot: 2, label: "In", symbol: "rx", reading: "rate", unit: "b/s", chart: "Traffic", scale: 8, warning: null, critical: null, inList: true },
    { slot: 3, label: "Out", symbol: "tx", reading: "rate", unit: "b/s", chart: "Traffic", scale: 8, warning: null, critical: null, inList: false },
  ],
};

const row = (label: string, over: Record<string, unknown> = {}) => ({
  rowKey: label, label, address: "10.20.40.10", port: 443, state: "ok", stateRaw: "7", stateSince: null, level: "none",
  values: { "1": 100, "2": 38_200_000, "3": 96_400_000 }, firstSeen: "x", lastSeen: "x", current: true,
  spark: [{ t: 1, v: 10 }, { t: 2, v: 30 }], vips: [], ...over,
});

describe("_etFormat", () => {
  it("steps a bit rate in thousands and leaves other numbers whole", () => {
    expect(g._etFormat(38_200_000, "b/s")).toBe("38.2 Mb/s");
    expect(g._etFormat(310_000, "b/s")).toBe("310 kb/s");
    expect(g._etFormat(0, "b/s")).toBe("0 b/s");
    expect(g._etFormat(75, "%")).toBe("75%");
    expect(g._etFormat(12, "")).toBe("12");
  });

  it("shows a missing reading as a dash, never as zero", () => {
    expect(g._etFormat(null, "b/s")).toBe("—");
    expect(g._etFormat(undefined, "%")).toBe("—");
  });
});

describe("_etColLevel", () => {
  it("marks a value at or past its level, critical first", () => {
    expect(g._etColLevel(cfg.columns[0], 100)).toBe("none");
    expect(g._etColLevel(cfg.columns[0], 75)).toBe("warning");
    expect(g._etColLevel(cfg.columns[0], 10)).toBe("critical");
    expect(g._etColLevel(cfg.columns[0], null)).toBe("none");
    expect(g._etColLevel(cfg.columns[1], 9e9)).toBe("none");
  });
});

describe("the list", () => {
  const rows = [
    row("vs_web", { vips: [{ name: "web_prod", extip: "203.0.113.10", device: "fw-edge-01", isVirtualServer: false, asset: { id: "fw1", hostname: "fw-edge-01" } }] }),
    row("vs_reports", { state: "problem", values: { "1": 0, "2": 0, "3": 0 }, spark: [{ t: 1, v: 0 }, { t: 2, v: 0 }], level: "critical" }),
    row("vs_legacy", { state: "idle", values: { "1": 0, "2": null, "3": null }, spark: [], address: "10.20.40.16", port: 8080 }),
  ];

  it("filters on name, state label, address and firewall", () => {
    expect(g._etFilterRows(rows, cfg, "").length).toBe(3);
    expect(g._etFilterRows(rows, cfg, "not up").map((r: any) => r.label)).toEqual(["vs_reports"]);
    expect(g._etFilterRows(rows, cfg, "fw-edge").map((r: any) => r.label)).toEqual(["vs_web"]);
    expect(g._etFilterRows(rows, cfg, "8080").map((r: any) => r.label)).toEqual(["vs_legacy"]);
    expect(g._etFilterRows(rows, cfg, "vs_ nothing").length).toBe(0);
  });

  it("sorts by the sparkline by default and puts rows with no reading last", () => {
    expect(g._etSortRows(rows, { key: "spark", dir: "desc" }).map((r: any) => r.label)).toEqual(["vs_web", "vs_reports", "vs_legacy"]);
    expect(g._etSortRows(rows, { key: "spark", dir: "asc" }).map((r: any) => r.label)).toEqual(["vs_reports", "vs_web", "vs_legacy"]);
    expect(g._etSortRows(rows, { key: "state", dir: "asc" }).map((r: any) => r.label)).toEqual(["vs_reports", "vs_web", "vs_legacy"]);
    expect(g._etSortRows(rows, { key: "name", dir: "asc" }).map((r: any) => r.label)).toEqual(["vs_legacy", "vs_reports", "vs_web"]);
  });

  it("counts rows by state and by level", () => {
    expect(g._etCounts(rows)).toEqual({ ok: 1, problem: 1, idle: 1, warning: 0, critical: 1 });
  });

  it("draws the columns the definition asks for, the publishing firewall, and marks a breached value", () => {
    g._et.tables.w1 = { data: { widget: { id: "w1", name: "Virtual Servers", config: cfg }, rows }, range: "12h", sort: { key: "spark", dir: "desc" }, filter: "" };
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("w1");
    const heads = Array.from(host.querySelectorAll("th")).map((th) => (th.textContent || "").replace(/ [▲▼]$/, ""));
    expect(heads).toEqual(["Name", "State", "Address", "Published by", "Health", "In", "Traffic · 12h"]);
    const trs = host.querySelectorAll("tbody tr");
    expect(trs.length).toBe(3);
    expect(trs[0].querySelector("a.et-open")!.getAttribute("data-row-key")).toBe("vs_web");
    expect(trs[0].querySelector("a.dep-tree-link")!.getAttribute("data-asset-id")).toBe("fw1");
    expect(trs[0].textContent).toContain("203.0.113.10");
    expect(trs[0].textContent).toContain("38.2 Mb/s");
    // The problem row's 0 % health is past its critical level.
    expect(trs[1].querySelector(".widget-pill-red")!.textContent).toBe("0%");
    // An idle row is off on purpose: its 0 % is not marked.
    expect(trs[2].querySelector(".widget-pill")).toBeNull();
    expect(trs[2].textContent).toContain("Out of service");
  });

  it("leaves the Published by column out when no row has a VIP", () => {
    g._et.tables.w2 = { data: { widget: { id: "w2", name: "Outlets", config: { ...cfg, addressSymbol: null } }, rows: [row("a")] }, range: "1h", sort: { key: "name", dir: "asc" }, filter: "" };
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("w2");
    const heads = Array.from(host.querySelectorAll("th")).map((th) => th.textContent || "");
    expect(heads.some((h) => h.startsWith("Published by"))).toBe(false);
    expect(heads.some((h) => h.startsWith("Address"))).toBe(false);
  });

  it("says why an empty list is empty", () => {
    g._et.tables.w3 = { data: { widget: { id: "w3", name: "x", config: cfg }, rows: [] }, range: "1h", sort: { key: "spark", dir: "desc" }, filter: "" };
    expect(g._etTableHTML("w3")).toContain("arrive with the next poll");
    g._et.tables.w3 = { data: { widget: { id: "w3", name: "x", config: cfg }, rows }, range: "1h", sort: { key: "spark", dir: "desc" }, filter: "zzz" };
    expect(g._etTableHTML("w3")).toContain("No row matches the filter");
  });

  it("draws a placeholder only for a widget switched on for the asset", () => {
    const html = g._etSectionsHTML({ widgets: [
      { id: "on", name: "Virtual Servers", symbol: "n", widgetType: "entityTable", enabled: true },
      { id: "off", name: "Services", symbol: "n", widgetType: "entityTable", enabled: false },
      { id: "g", name: "CPU", symbol: "c", widgetType: "gauge", enabled: true },
    ] });
    const host = document.createElement("div");
    host.innerHTML = html;
    expect(Array.from(host.querySelectorAll("[data-entity-widget]")).map((e) => e.getAttribute("data-entity-widget"))).toEqual(["on"]);
  });
});

describe("the row page's charts", () => {
  it("groups columns by chart name and skips a column with none", () => {
    expect(g._etChartGroups(cfg)).toEqual([{ name: "Traffic", cols: [cfg.columns[1], cfg.columns[2]] }]);
  });

  it("averages only the polls that had a reading", () => {
    const s = g._etSeriesStats([{ t: 1, v: { "2": 10 } }, { t: 2, v: { "2": null } }, { t: 3, v: { "2": 30 } }], 2);
    expect(s).toEqual({ n: 2, avg: 20, max: 30 });
    expect(g._etSeriesStats([], 2)).toEqual({ n: 0, avg: null, max: null });
  });
});

describe("panel history", () => {
  it("pushes a row page as its own entry and treats re-opening it as a refresh", () => {
    const start = { entries: [{ id: "A", label: "adc" }], idx: 0 };
    const s = g._assetHistoryOpenEntity(start, "A", { widgetId: "w1", rowKey: "vs_web", label: "vs_web" });
    expect(s.idx).toBe(1);
    expect(s.entries[1]).toEqual({ id: "A", label: "adc", entity: { widgetId: "w1", rowKey: "vs_web", label: "vs_web" } });
    expect(g._assetHistoryOpenEntity(s, "A", { widgetId: "w1", rowKey: "vs_web", label: "vs_web" })).toBe(s);
    expect(g._assetHistoryOpenEntity(s, "A", { widgetId: "w1", rowKey: "vs_api", label: "vs_api" }).entries.length).toBe(3);
    expect(g._assetHistoryEntryName(s.entries[1])).toBe("vs_web on adc");
  });

  it("opening the asset from its own row page is a visit, not a refresh", () => {
    const s = { entries: [{ id: "A", label: "adc" }, { id: "A", label: "adc", entity: { widgetId: "w1", rowKey: "r", label: "r" } }], idx: 1 };
    expect(g._assetHistoryOpen(s, "A", false).entries.length).toBe(3);
  });
});

describe("firewall VIPs on the General tab", () => {
  const vip = (ip: string, entityRows: unknown[]) => ({ ip, name: "v" + ip, extip: "203.0.113.1", device: "fw", entityRows });
  const payload = { widgets: [
    { id: "w1", name: "Virtual Servers", widgetType: "entityTable", enabled: true },
    { id: "w2", name: "Services", widgetType: "entityTable", enabled: false },
  ] };

  it("moves a VIP only onto a row of a widget switched on for the asset", () => {
    const vips = [
      vip("1", [{ widgetId: "w1", rowKey: "a", label: "a" }]),
      vip("2", []),
      vip("3", [{ widgetId: "w2", rowKey: "b", label: "b" }]),
    ];
    const out = g._splitMovedVips(vips, payload);
    expect(out.moved.map((v: any) => v.ip)).toEqual(["1"]);
    expect(out.kept.map((v: any) => v.ip)).toEqual(["2", "3"]);
    expect(out.names).toEqual(["Virtual Servers"]);
  });

  it("moves nothing when the asset has no widget payload, or the server sent no rows", () => {
    const vips = [vip("1", [{ widgetId: "w1", rowKey: "a", label: "a" }]), { ip: "2", name: "old-server" }];
    expect(g._splitMovedVips(vips, null).moved.length).toBe(0);
    expect(g._splitMovedVips(vips, payload).kept.map((v: any) => v.ip)).toEqual(["2"]);
  });

  it("draws one row that names where they went, and none when nothing moved", () => {
    expect(g.assetVipMovedRowHTML([], [])).toBe("");
    const html = g.assetVipMovedRowHTML([{}, {}], ["Virtual Servers"]);
    expect(html).toContain("2 shown on their rows under");
    expect(html).toContain('class="asset-vip-moved-link"');
    expect(html).toContain("Virtual Servers");
  });
});

describe("the definition form on the profile", () => {
  const FNS = ["_widgetFormField", "_mfgEtColumnRowHTML", "_widgetEntityTableForm", "_mfgEtSyncRows", "_readWidgetEntityTable", "_entityTableSummary"];
  const toasts: string[] = [];
  const p = new Function(
    "toasts",
    "var MFG_ET_MAX_COLUMNS = 8;\n" +
    "var MFG_ET_GRID = 'display:grid';\n" +
    "function escapeHtml(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/\"/g,'&quot;'); }\n" +
    "function showToast(m) { toasts.push(m); }\n" +
    FNS.map(profileFn).join("\n") +
    "\nreturn { " + FNS.map((n) => `${n}: ${n}`).join(", ") + " };",
  )(toasts) as Record<string, (...a: unknown[]) => any>;

  // ENVIRONMENT NOTE: happy-dom mis-reads `<option selected>` (a select whose
  // selected option is not the first reports the one after it), so each select
  // is pinned to the option the markup marked. A browser needs no such help.
  function mount(et: unknown): HTMLElement {
    const html = p._widgetEntityTableForm(et) as string;
    const scope = document.createElement("div");
    scope.innerHTML = html;
    const marked = [...html.matchAll(/<select class="([^"]+)"[^>]*>(.*?)<\/select>/g)];
    for (const m of marked) {
      const sel = /<option value="([^"]*)" selected>/.exec(m[2]);
      if (sel) (scope.querySelector("." + m[1]) as HTMLSelectElement).value = sel[1];
    }
    return scope;
  }

  it("reads back the definition it was drawn from", () => {
    const out = p._readWidgetEntityTable(mount(cfg));
    expect(out).toEqual({
      stateSymbol: "st", healthyValues: ["7"], idleValues: ["4"],
      stateLabels: { ok: "Up", idle: "Out of service", problem: "Not up" },
      addressSymbol: "addr", portSymbol: "port", sparkChart: "Traffic", maxRows: 200,
      columns: cfg.columns,
    });
  });

  it("shows one row per stored column and one blank row on a new widget", () => {
    const shown = (s: HTMLElement) => Array.from(s.querySelectorAll<HTMLElement>(".mfg-et-col-row")).filter((r) => r.style.display !== "none").length;
    expect(shown(mount(cfg))).toBe(3);
    expect(shown(mount(undefined))).toBe(1);
    expect(mount(undefined).querySelectorAll(".mfg-et-col-row").length).toBe(8);
  });

  it("gives a new column the lowest free slot and keeps a stored one", () => {
    const scope = mount({ ...cfg, columns: [cfg.columns[1]] });
    (scope.querySelector(".mfg-et-c1-symbol") as HTMLInputElement).value = "newCol";
    const out = p._readWidgetEntityTable(scope);
    expect(out.columns.map((c: any) => [c.symbol, c.slot])).toEqual([["rx", 2], ["newCol", 1]]);
    expect(out.columns[1].label).toBe("newCol");
  });

  it("drops a column whose name was cleared", () => {
    const scope = mount(cfg);
    (scope.querySelector(".mfg-et-c0-symbol") as HTMLInputElement).value = "";
    expect(p._readWidgetEntityTable(scope).columns.map((c: any) => c.symbol)).toEqual(["rx", "tx"]);
  });

  it("refuses a state column with no healthy value, and a critical level on the wrong side of warning", () => {
    toasts.length = 0;
    const a = mount(cfg);
    (a.querySelector(".mfg-et-healthy") as HTMLInputElement).value = " ";
    expect(p._readWidgetEntityTable(a)).toBeNull();
    const b = mount(cfg);
    (b.querySelector(".mfg-et-c0-crit") as HTMLInputElement).value = "90";
    expect(p._readWidgetEntityTable(b)).toBeNull();
    expect(toasts.length).toBe(2);
  });

  it("un-hides a row that holds a name after a re-render restored it", () => {
    const scope = mount(undefined);
    const hidden = scope.querySelector<HTMLElement>('.mfg-et-col-row[data-et-row="3"]')!;
    expect(hidden.style.display).toBe("none");
    (scope.querySelector(".mfg-et-c3-symbol") as HTMLInputElement).value = "late";
    p._mfgEtSyncRows(scope);
    expect(hidden.style.display).toBe("grid");
  });

  it("summarises the definition for the widget card", () => {
    expect(p._entityTableSummary(cfg)).toBe("state by st · address by addr · 3 value columns (Health, In, Out) · 1 with levels · 200 rows kept");
    expect(p._entityTableSummary(null)).toBe("0 value columns · 200 rows kept");
  });
});
