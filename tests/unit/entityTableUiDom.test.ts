/**
 * tests/unit/entityTableUiDom.test.ts — the desktop screens of a "table with
 * history" profile widget (business rule 202):
 *
 *   - the list on the asset's Manufacturer Profile tab (public/js/assets-entity-table.js)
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
  "_etFormat", "_etLevelCaption", "_etStateText", "_etStateOptions", "_etStateBadge", "_etPageSize", "_etSetPageSize",
  "_etFilterRows", "_etCounts", "_etDim", "_etLookupText", "_etPublishedText", "_etPublishedByCellHTML", "_etNetworkCellHTML", "_etAssetsCellHTML", "_etDnsCellHTML", "_etLookupColumns", "_etBandRowHTML", "_etPaintBands", "_etRowLookupsHTML", "_etAddressText",
  "_etSectionsHTML", "_etShape", "_etSfRecord", "_etRowsShown", "_etPageRows", "_etHeadHTML", "_etBodyHTML", "_etTableHTML", "_etExtraText", "_etExtraCellHTML", "_etRowCharts", "_etColFormat", "_etChartGroups", "_etSeriesStats", "_etChartWidth", "_etAxisTitle", "_etChartSVG", "_etPollingBadgeHTML", "_etRowWindow", "_etRowBodyHTML", "_etRangeMs",
  "_decodeTextIndex",
  "_splitMovedVips", "assetVipMovedRowHTML", "_assetHistoryOpen", "_assetHistoryOpenEntity", "_assetHistoryEntryName",
];

type G = Record<string, (...a: unknown[]) => any> & { _et: { tables: Record<string, unknown> }; saved: Record<string, unknown> };

const g = new Function(
  "var _et = { assetId: 'a1', tables: {} };\n" +
  "var ASSET_HISTORY_MAX = 50;\n" +
  // Rows per page: the choice is kept per user (PolarisPrefs), read once.
  "var ET_PAGE_SIZES = [15, 25, 50, 100], _etPageSizeCache = null, currentUsername = 'op', saved = {};\n" +
  "var PolarisPrefs = { load: function (k) { return saved[k] || null; }, save: function (k, u, v) { saved[k] = v; } };\n" +
  // The row page's chart helpers live in other files; stand-ins are enough to read its markup.
  "var ET_ROW_RANGES = [{ value: '1h', label: '1h' }], CHART_TOOLTIP_HTML = '', ET_SERIES_COLORS = ['#4fc3f7', '#66bb6a'];\n" +
  "function _cwNiceScale(lo, hi) { return { lo: lo, hi: hi || 1, ticks: [lo, hi || 1] }; }\n" +
  "function _chartXTicksSVG() { return ''; }\n" +
  "var ET_CHART = { H: 240, padL: 64, padR: 14, padT: 12, padB: 46 };\n" +
  "function _chartClipId(p) { return p + '-clip'; }\n" +
  "function _chartClipDefs(id) { return '<defs><clipPath id=\"' + id + '\"></clipPath></defs>'; }\n" +
  "function _chartClipAttr(id) { return 'clip-path=\"url(#' + id + ')\"'; }\n" +
  "var _POLLING_LABELS = { snmp: 'SNMP', disabled: 'Disabled' }, _TIER_LABELS = { asset: 'Asset override', class: 'Class override', integration: 'Integration', manual: 'Manual', default: 'Source default' };\n" +
  "function _formatPollingInterval(s) { return s % 60 === 0 ? (s / 60) + 'm' : s + 's'; }\n" +
  "function timeAgo() { return 'just now'; }\n" +
  "function _fmtTooltipTs(t) { return new Date(t).toISOString(); }\n" +
  "var ET_SI_UNITS = ['b/s', 'bps', 'B/s', 'b', 'B', 'Hz', 'pps'];\n" +
  "function escapeHtml(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/\"/g,'&quot;'); }\n" +
  ASSET_FNS.map(assetFn).join("\n") +
  "\nreturn { _et: _et, saved: saved, " + ASSET_FNS.map((n) => `${n}: ${n}`).join(", ") + " };",
)() as G;

const cfg = {
  stateSymbol: "st", healthyValues: ["7"], idleValues: ["4"],
  stateLabels: { ok: "Up", idle: "Out of service", problem: "Not up", expected: "Down by design" },
  addressSymbol: "addr", portSymbol: "port", maxRows: 200,
  columns: [
    { slot: 1, label: "Health", symbol: "h", reading: "raw", unit: "%", chart: null, scale: 1, warning: { op: "below", value: 75 }, critical: { op: "below", value: 25 }, inList: true },
    { slot: 2, label: "In", symbol: "rx", reading: "rate", unit: "b/s", chart: "Traffic", scale: 8, warning: null, critical: null, inList: true },
    { slot: 3, label: "Out", symbol: "tx", reading: "rate", unit: "b/s", chart: "Traffic", scale: 8, warning: null, critical: null, inList: false },
  ],
};

// The same definition with three of Polaris's lookups ticked (rule 202(a)).
const lookCfg = { ...cfg, lookups: { dns: true, firewallVip: true, ipam: true, owningAsset: false } };

const row = (label: string, over: Record<string, unknown> = {}) => ({
  rowKey: label, label, address: "10.20.40.10", port: 443, state: "ok", stateRaw: "7", stateSince: null, level: "none",
  values: { "1": 100, "2": 38_200_000, "3": 96_400_000 }, firstSeen: "x", lastSeen: "x", current: true,
  lookups: {}, ...over,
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

describe("the list", () => {
  const rows = [
    row("vs_web", { lookups: {
      dnsName: "portal.example.local",
      publishedBy: [{ gate: { id: "fw1", hostname: "fw-edge-01" }, device: "fw-edge-01", name: "web_prod", kind: "vip", extip: "203.0.113.10", extport: "443", port: "443" }],
      network: { id: "n1", name: "App tier", cidr: "10.20.40.0/24" },
      assets: [],
    } }),
    row("vs_reports", { state: "problem", values: { "1": 0, "2": 0, "3": 0 }, level: "critical", lookups: { dnsName: null, publishedBy: [], network: null, assets: [] } }),
    row("vs_legacy", { state: "idle", values: { "1": 0, "2": null, "3": null }, address: "10.20.40.16", port: 8080 }),
  ];

  it("filters on name, state label, address and Polaris's lookups", () => {
    expect(g._etFilterRows(rows, cfg, "").length).toBe(3);
    expect(g._etFilterRows(rows, cfg, "not up").map((r: any) => r.label)).toEqual(["vs_reports"]);
    expect(g._etFilterRows(rows, cfg, "fw-edge").map((r: any) => r.label)).toEqual(["vs_web"]);
    expect(g._etFilterRows(rows, cfg, "app tier").map((r: any) => r.label)).toEqual(["vs_web"]);
    expect(g._etFilterRows(rows, cfg, "portal.example").map((r: any) => r.label)).toEqual(["vs_web"]);
    expect(g._etFilterRows(rows, cfg, "8080").map((r: any) => r.label)).toEqual(["vs_legacy"]);
    expect(g._etFilterRows(rows, cfg, "vs_ nothing").length).toBe(0);
  });

  it("shows one page of the list, 15 rows unless the user chose another size", () => {
    const many = Array.from({ length: 40 }, (_, i) => row("vs_" + String(i + 1).padStart(2, "0")));
    g._et.tables.wp = { data: { widget: { id: "wp", name: "x", config: cfg }, rows: many }, filter: "", page: 1 };
    expect(g._etPageSize()).toBe(15);
    expect(g._etPageRows("wp")).toMatchObject({ total: 40, page: 1, size: 15 });
    expect(g._etPageRows("wp").rows.map((r: any) => r.label)).toEqual(many.slice(0, 15).map((r) => r.label));
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("wp");
    expect(host.querySelectorAll("tbody tr").length).toBe(15);
    (g._et.tables.wp as any).page = 3;
    expect(g._etPageRows("wp").rows.map((r: any) => r.label)).toEqual(many.slice(30).map((r) => r.label));
    // A filter that shortens the list leaves no page 3: the last page that exists is shown.
    (g._et.tables.wp as any).filter = "vs_0";
    expect(g._etPageRows("wp")).toMatchObject({ total: 9, page: 1 });
    expect((g._et.tables.wp as any).page).toBe(1);
    // The size is one choice for every list, kept for the user; anything off the menu is the default.
    (g._et.tables.wp as any).filter = "";
    g._etSetPageSize(50);
    expect(g.saved["asset-entity-table-page"]).toEqual({ pageSize: 50 });
    expect(g._etPageRows("wp").rows.length).toBe(40);
    g._etSetPageSize(7);
    expect(g._etPageSize()).toBe(15);
  });

  it("counts rows by state and by level", () => {
    expect(g._etCounts(rows)).toEqual({ ok: 1, problem: 1, idle: 1, expected: 0, warning: 0, critical: 1 });
  });

  it("draws the columns the definition asks for, Polaris's lookups under their own band, and leaves every value plain", () => {
    g._et.tables.w1 = { data: { widget: { id: "w1", name: "Virtual Servers", config: lookCfg }, rows }, filter: "" };
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("w1");
    const band = host.querySelector("thead tr[data-band-row]")!;
    expect(Array.from(band.children).map((th) => [th.textContent, th.getAttribute("colspan")])).toEqual([
      ["From the device", "5"], ["Looked up by Polaris", "3"],
    ]);
    const heads = Array.from(host.querySelectorAll("thead tr:not([data-band-row]) th")).map((th) => (th.textContent || "").replace(/ [▲▼]$/, ""));
    expect(heads).toEqual(["Name", "State", "Address", "Health", "In", "DNS name", "Published by", "Network"]);
    expect(Array.from(host.querySelectorAll("thead tr:not([data-band-row]) th.et-lookup")).length).toBe(3);
    const trs = host.querySelectorAll("tbody tr");
    expect(trs.length).toBe(3);
    expect(trs[0].querySelector("a.et-open")!.getAttribute("data-row-key")).toBe("vs_web");
    expect(trs[0].querySelector("a.dep-tree-link")!.getAttribute("data-asset-id")).toBe("fw1");
    expect(trs[0].textContent).toContain("203.0.113.10:443");
    expect(trs[0].textContent).toContain("38.2 Mb/s");
    expect(trs[0].textContent).toContain("portal.example.local");
    // The network by its IP management name, the range on hover.
    const net = trs[0].querySelector("a.et-net-link")!;
    expect([net.textContent, net.getAttribute("title"), net.getAttribute("data-subnet-id")]).toEqual(["App tier", "10.20.40.0/24", "n1"]);
    // A row with nothing found says so in words.
    expect(trs[1].textContent).toContain("no DNS name");
    expect(trs[1].textContent).toContain("not published");
    expect(trs[1].textContent).toContain("Not in IP management");
    // The problem row's 0 % health is past its critical level, and still plain text:
    // colour on a value is an automation's severity, never the column's level.
    expect(trs[1].querySelector(".widget-pill")).toBeNull();
    expect(trs[1].textContent).toContain("0%");
    expect(trs[2].querySelector(".widget-pill")).toBeNull();
    expect(trs[2].textContent).toContain("Out of service");
  });

  it("marks every column for the table kit: a sort key, a type, and a column id the gear can hide", () => {
    g._et.tables.wk = { data: { widget: { id: "wk", name: "Virtual Servers", config: cfg }, rows }, filter: "" };
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("wk");
    expect(host.querySelector("table")!.id).toBe("et-table-wk");
    expect(host.querySelector("tbody")!.id).toBe("et-tbody-wk");
    const ths = Array.from(host.querySelectorAll("th"));
    expect(ths.map((th) => th.getAttribute("data-sf-key"))).toEqual(["name", "state", "address", "v1", "v2"]);
    expect(ths.map((th) => th.getAttribute("data-col-id"))).toEqual(["name", "state", "address", "v1", "v2"]);
    expect(ths.map((th) => th.getAttribute("data-sf-type"))).toEqual(["natural", "string", "string", "number", "number"]);
    // No lookup ticked: no band row and no lookup column, VIPs or not.
    expect(host.querySelector("tr[data-band-row]")).toBeNull();
    // The name is the row's identity: the gear cannot hide it.
    expect(ths[0]!.getAttribute("data-col-required")).toBe("true");
    expect(ths.slice(1).every((th) => !th.hasAttribute("data-col-required"))).toBe(true);
  });

  it("hands the table kit one flat record per row, state by its label", () => {
    const rec = g._etSfRecord(rows[1], cfg);
    expect(rec).toMatchObject({ name: "vs_reports", state: "Not up", address: "10.20.40.10:443", v1: 0, v2: 0 });
    expect(rec._row).toBe(rows[1]);
  });

  it("applies the kit's column sort and filters after the text box, and keeps the server's order when no column is sorted", () => {
    const fakeSf = (sortKey: string | null, keep: (r: any) => boolean) => ({
      getPrefs: () => ({ sortKey, sortDir: "asc", sfFilters: {} }),
      apply: (recs: any[]) => recs.filter(keep).sort((a, b) => (sortKey ? String(a[sortKey]).localeCompare(String(b[sortKey])) : 0)),
    });
    g._et.tables.ws = { data: { widget: { id: "ws", name: "x", config: cfg }, rows }, filter: "", sf: fakeSf("name", () => true) };
    expect(g._etRowsShown("ws").map((r: any) => r.label)).toEqual(["vs_legacy", "vs_reports", "vs_web"]);
    // No column sorted: the kit keeps the order it is given, which is the server's (problem rows first).
    (g._et.tables.ws as any).sf = fakeSf(null, (r) => r.state !== "Out of service");
    expect(g._etRowsShown("ws").map((r: any) => r.label)).toEqual(["vs_web", "vs_reports"]);
    (g._et.tables.ws as any).filter = "reports";
    expect(g._etRowsShown("ws").map((r: any) => r.label)).toEqual(["vs_reports"]);
  });

  it("shows a down-by-design row as that, unmarked and counted apart from the problems", () => {
    const withRedirect = [...rows, row("vs_httpredir", { state: "expected", values: { "1": 0, "2": 0, "3": 0 } })];
    expect(g._etCounts(withRedirect)).toMatchObject({ problem: 1, expected: 1 });
    g._et.tables.we = { data: { widget: { id: "we", name: "x", config: cfg }, rows: withRedirect }, filter: "httpredir" };
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("we");
    const tr = host.querySelector("tbody tr")!;
    expect(tr.textContent).toContain("Down by design");
    expect(tr.querySelector(".badge-level-error")).toBeNull();
    // Its 0 % health is past the critical level, and is not marked.
    expect(tr.querySelector(".widget-pill")).toBeNull();
    expect(g._etFilterRows(withRedirect, cfg, "down by design").map((r: any) => r.label)).toEqual(["vs_httpredir"]);
  });

  it("redraws the band over the columns as they stand: moved and hidden ones change its spans", () => {
    expect(g._etBandRowHTML([{ band: "device" }, { band: "device" }])).toBe("");
    const html = g._etBandRowHTML([{ band: "device" }, { band: "polaris" }, { band: "device" }, { band: "polaris" }, { band: "polaris" }]);
    const tr = document.createElement("tr");
    tr.innerHTML = html;
    expect(Array.from(tr.children).map((th) => [th.textContent, th.getAttribute("colspan")])).toEqual([
      ["From the device", "1"], ["Looked up by Polaris", "1"], ["From the device", "1"], ["Looked up by Polaris", "2"],
    ]);
  });

  it("leaves Network out for a user who may not read networks, and every lookup out when none is ticked", () => {
    const noNet = rows.map((r: any) => ({ ...r, lookups: { dnsName: null, publishedBy: [] } }));
    g._et.tables.wn = { data: { widget: { id: "wn", name: "x", config: lookCfg }, rows: noNet }, filter: "" };
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("wn");
    const heads = Array.from(host.querySelectorAll("thead tr:not([data-band-row]) th")).map((th) => th.textContent || "");
    expect(heads.slice(-2)).toEqual(["DNS name", "Published by"]);
  });

  it("leaves the Published by column out when the lookup is not ticked", () => {
    g._et.tables.w2 = { data: { widget: { id: "w2", name: "Outlets", config: { ...cfg, addressSymbol: null } }, rows: [row("a")] }, filter: "" };
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("w2");
    const heads = Array.from(host.querySelectorAll("th")).map((th) => th.textContent || "");
    expect(heads.some((h) => h.startsWith("Published by"))).toBe(false);
    expect(heads.some((h) => h.startsWith("Address"))).toBe(false);
  });

  it("wires a row's asset links once: the repaint does it, the first paint does not again", () => {
    // _etPaint → _etWireTable → _etRepaintTable. A second wiring in _etPaint gave
    // each Published by / asset link two listeners, so one click opened the asset
    // twice and the overlapping opens stacked two tab bars in the panel header.
    const count = (src: string) => (src.match(/_wireDependencyTreeLinks\(/g) || []).length;
    expect(count(assetFn("_etRepaintTable"))).toBe(1);
    expect(count(assetFn("_etPaint"))).toBe(0);
    expect(count(assetFn("_etWireTable"))).toBe(0);
    expect(assetFn("_etWireTable")).toMatch(/_etRepaintTable\(section, widgetId\);\s*\n[\s\S]*\}$/);
  });

  it("says why an empty list is empty", () => {
    g._et.tables.w3 = { data: { widget: { id: "w3", name: "x", config: cfg }, rows: [] }, filter: "" };
    expect(g._etTableHTML("w3")).toContain("arrive with the next poll");
    g._et.tables.w3 = { data: { widget: { id: "w3", name: "x", config: cfg }, rows }, filter: "zzz" };
    expect(g._etTableHTML("w3")).toContain("No row matches the filter");
  });

  it("reads a name out of a text-encoded row index, and leaves a numeric index alone", () => {
    expect(g._decodeTextIndex("6.116.115.99.116.115.116")).toBe("tsctst");
    expect(g._decodeTextIndex(".2.66.73")).toBe("BI");
    // The length does not match, a character is not printable, or it is one character.
    expect(g._decodeTextIndex("3.66.73")).toBeNull();
    expect(g._decodeTextIndex("2.66.7")).toBeNull();
    expect(g._decodeTextIndex("1.65")).toBeNull();
    expect(g._decodeTextIndex("12")).toBeNull();
    expect(g._decodeTextIndex("1.3.6.1")).toBeNull();
    expect(g._decodeTextIndex(null)).toBeNull();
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

  it("draws a chart one unit per pixel at the box's width and a fixed height", () => {
    const series = [{ t: 1000, v: { "2": 10 } }, { t: 2000, v: { "2": 30 } }];
    const wide = g._etChartSVG(series, [cfg.columns[1]], 0, 3000, 1300);
    expect(wide).toContain('width="1300" height="240" viewBox="0 0 1300 240"');
    // A stretched fixed viewBox is what scaled the chart and its text with the panel.
    expect(wide).not.toContain('width="100%"');
    expect(g._etChartSVG(series, [cfg.columns[1]], 0, 3000, 0)).toContain('viewBox="0 0 760 240"');
    expect(g._etChartSVG(series, [cfg.columns[1]], 0, 3000, 90)).toContain('viewBox="0 0 320 240"');
  });

  it("titles both axes and clips the lines to the plot, as every other chart in the panel does", () => {
    const series = [{ t: 1000, v: { "2": 10 } }, { t: 2000, v: { "2": 30 } }];
    const host = document.createElement("div");
    host.innerHTML = g._etChartSVG(series, [cfg.columns[1], cfg.columns[2]], 0, 3000, 800, "Traffic");
    const titles = Array.from(host.querySelectorAll("text.chart-axis-title")).map((t) => t.textContent);
    expect(titles).toEqual(["Traffic (" + cfg.columns[1].unit + ")", "Time"]);
    expect(host.querySelector("clipPath")).not.toBeNull();
    expect(host.querySelector("g[clip-path] polyline")).not.toBeNull();
    expect(host.querySelectorAll("g[clip-path] .chart-hit").length).toBe(2);
    // No unit: the chart's name alone.
    expect(g._etAxisTitle("Sessions", [{ unit: "" }])).toBe("Sessions");
  });

  it("says how the row is polled beside each chart: method, credential, interval, where it is set", () => {
    const badge = (p: unknown) => { const h = document.createElement("div"); h.innerHTML = g._etPollingBadgeHTML(p); return h.textContent; };
    expect(badge({ method: "snmp", credentialName: "core-v3", credentialFrom: "asset", intervalSec: 300, tier: "class" }))
      .toBe("SNMP (core-v3) \u00b7 every 5m \u00b7 Class override");
    expect(badge({ method: "snmp", credentialName: "FMG-East", credentialFrom: "integration", intervalSec: 90, tier: "integration-class" }))
      .toBe("SNMP (FMG-East integration) \u00b7 every 90s \u00b7 Integration");
    expect(badge({ method: "snmp", credentialName: null, credentialFrom: null, intervalSec: 60, tier: "default" }))
      .toBe("SNMP (no SNMP credential) \u00b7 every 1m \u00b7 Source default");
    expect(badge(null)).toBe("");
    const d = { widget: { config: cfg }, row: row("vs_web"), series: [{ t: Date.now() - 1000, v: { "2": 10, "3": 5 } }],
      polling: { method: "snmp", credentialName: "core-v3", credentialFrom: "asset", intervalSec: 300, tier: "manual" } };
    const host = document.createElement("div");
    host.innerHTML = g._etRowBodyHTML(d, "1h", 800);
    expect(host.querySelector(".et-polling-badge")!.textContent).toBe("SNMP (core-v3) \u00b7 every 5m \u00b7 Manual");
    expect(host.querySelector('.chart-box[data-et-chart="0"]')).not.toBeNull();
    expect(host.querySelector("#et-row-stats-0")).not.toBeNull();
  });

  it("draws a dragged window in place of the preset range, with no range button marked", () => {
    const custom = { from: "2026-12-01T10:00:00.000Z", to: "2026-12-01T11:00:00.000Z" };
    expect(g._etRowWindow({ series: [] }, "1h", custom)).toEqual({ since: Date.parse(custom.from), until: Date.parse(custom.to) });
    const d = { widget: { config: cfg }, row: row("vs_web"), series: [] };
    const host = document.createElement("div");
    host.innerHTML = g._etRowBodyHTML(d, "1h", 800, custom);
    expect(host.textContent).toContain("Custom window:");
    expect(host.querySelector(".et-row-range-btn.btn-primary")).toBeNull();
    host.innerHTML = g._etRowBodyHTML(d, "1h", 800);
    expect(host.textContent).not.toContain("Custom window:");
    expect(host.querySelector(".et-row-range-btn.btn-primary")!.getAttribute("data-range")).toBe("1h");
  });

  it("says a row was not in the last poll only when the server says so", () => {
    const d = (current: unknown) => ({ widget: { config: cfg }, row: { ...row("vs_web"), current }, series: [] });
    expect(g._etRowBodyHTML(d(false), "1h", 800)).toContain("Not reported at the last poll");
    expect(g._etRowBodyHTML(d(true), "1h", 800)).not.toContain("Not reported at the last poll");
    expect(g._etRowBodyHTML(d(undefined), "1h", 800)).not.toContain("Not reported at the last poll");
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
  const FNS = ["_widgetFormField", "_mfgEtColumnRowHTML", "_mfgEtLookupDefs", "_mfgEtLookupsHTML", "_mfgEtReserveHTML", "_readMfgEtLookups", "_widgetEntityTableForm", "_mfgEtSyncRows", "_readWidgetEntityTable", "_entityTableSummary"];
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
      stateLabels: { ok: "Up", idle: "Out of service", problem: "Not up", expected: "Down by design" },
      expectedPattern: null,
      addressSymbol: "addr", portSymbol: "port", addressRows: "all", maxRows: 200,
      columns: cfg.columns,
      lookups: { dns: false, firewallVip: false, ipam: false, owningAsset: false }, reserveAddresses: false,
    });
  });

  it("round-trips the Polaris lookups, unticked by default and greyed out with no address column (rule 202(a))", () => {
    const ticked = mount({ ...cfg, lookups: { dns: true, firewallVip: true, ipam: false, owningAsset: true } });
    expect(Array.from(ticked.querySelectorAll(".mfg-et-lookup")).map((b) => (b as HTMLInputElement).checked)).toEqual([true, true, false, true]);
    expect(p._readWidgetEntityTable(ticked).lookups).toEqual({ dns: true, firewallVip: true, ipam: false, owningAsset: true });
    const noAddr = mount({ ...cfg, addressSymbol: null, lookups: { dns: true } });
    expect(Array.from(noAddr.querySelectorAll(".mfg-et-lookup")).every((b) => (b as HTMLInputElement).disabled)).toBe(true);
    expect(p._readWidgetEntityTable(noAddr).lookups).toEqual({ dns: false, firewallVip: false, ipam: false, owningAsset: false });
    expect(p._entityTableSummary({ ...cfg, lookups: { dns: true, ipam: true } })).toContain("looks up DNS name, Network");
  });

  it("round-trips Reserve each row's address, off by default and greyed out with no address column (rule 218)", () => {
    const box = (s: HTMLElement) => s.querySelector(".mfg-et-reserve") as HTMLInputElement;
    expect(box(mount(cfg)).checked).toBe(false);
    expect(p._readWidgetEntityTable(mount(cfg)).reserveAddresses).toBe(false);
    const on = mount({ ...cfg, reserveAddresses: true });
    expect(box(on).checked).toBe(true);
    expect(p._readWidgetEntityTable(on).reserveAddresses).toBe(true);
    const noAddr = mount({ ...cfg, addressSymbol: null, reserveAddresses: true });
    expect(box(noAddr).disabled).toBe(true);
    expect(p._readWidgetEntityTable(noAddr).reserveAddresses).toBe(false);
    expect(p._entityTableSummary({ ...cfg, reserveAddresses: true })).toContain("reserves its addresses");
  });

  it("round-trips the down-by-design name pattern and its label", () => {
    const out = p._readWidgetEntityTable(mount({
      ...cfg, expectedPattern: "httpredir|_redirect$",
      stateLabels: { ...cfg.stateLabels, expected: "Redirect" },
    }));
    expect(out.expectedPattern).toBe("httpredir|_redirect$");
    expect(p._readWidgetEntityTable(mount({ ...cfg, addressRows: "without" })).addressRows).toBe("without");
    // No address column: the rule has nothing to read, so it is every row.
    expect(p._readWidgetEntityTable(mount({ ...cfg, addressSymbol: null, addressRows: "without" })).addressRows).toBe("all");
    expect(out.stateLabels.expected).toBe("Redirect");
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

// Rule 202: a widget the layout shows as a column arrives as `extras`, its readings in `row.extra`.
describe("columns other widgets add", () => {
  const extras = [
    { id: "w1", label: "Services up", kind: "number", unit: "", stateMap: null, enabled: true },
    { id: "w2", label: "Backup active", kind: "state", unit: null, stateMap: { trueLabel: "Yes", falseLabel: "No", trueIsProblem: true }, enabled: false },
  ];
  const rows = [row("vs_a", { extra: { w1: 4, w2: 0 } }), row("vs_b", { extra: { w1: null, w2: 1 } }), row("vs_c")];

  it("draws them after the table's own columns, each with a sort key and a place in the gear", () => {
    g._et.tables.wx = { data: { widget: { id: "wx", name: "VS", config: cfg }, rows, extras }, filter: "", sf: null, page: 1 };
    const host = document.createElement("div");
    host.innerHTML = g._etTableHTML("wx");
    const ths = Array.from(host.querySelectorAll("th")).slice(-2);
    expect(ths.map((th) => [th.getAttribute("data-col-id"), th.getAttribute("data-sf-key"), th.getAttribute("data-sf-type"), th.textContent]))
      .toEqual([["x-w1", "x_w1", "number", "Services up"], ["x-w2", "x_w2", "string", "Backup active"]]);
    // Switched off on this asset: the column stays, and says why it is blank.
    expect(ths[1]!.getAttribute("title")).toContain("Polling is off");
    const cells = Array.from(host.querySelectorAll("tbody tr")).map((tr) => Array.from(tr.querySelectorAll("td")).slice(-2).map((td) => td.textContent));
    expect(cells).toEqual([["4", "No"], ["—", "Yes"], ["—", "—"]]);
    // The probe's problem side is the red pill.
    expect(host.querySelector("tbody tr:nth-child(2) td:last-child .badge-level-error")).not.toBeNull();
    expect(host.querySelector("tbody tr:nth-child(1) td:last-child .badge-active")).not.toBeNull();
  });

  it("sorts and filters on them: a state by its word, a number as a number", () => {
    expect(g._etSfRecord(rows[1], cfg, extras)).toMatchObject({ x_w1: null, x_w2: "Yes" });
    expect(g._etSfRecord(rows[0], cfg, extras)).toMatchObject({ x_w1: 4, x_w2: "No" });
    expect(g._etFilterRows(rows, cfg, "yes", extras).map((r: any) => r.label)).toEqual(["vs_b"]);
  });

  it("gives each one a card and a chart on the row's page, after the table's own", () => {
    const d = {
      widget: { config: cfg }, row: row("vs_a", { extra: { w1: 4, w2: 0 } }), series: [],
      extras: [{ ...extras[0], series: [{ t: Date.now() - 1000, v: 4 }] }, { ...extras[1], series: [] }],
    };
    expect(g._etRowCharts(d).map((c: any) => c.name)).toEqual(["Traffic", "Services up", "Backup active"]);
    const host = document.createElement("div");
    host.innerHTML = g._etRowBodyHTML(d, "1h", 800);
    expect(Array.from(host.querySelectorAll(".kpi-label")).map((k) => k.textContent).slice(-2)).toEqual(["Services up", "Backup active"]);
    expect(host.querySelectorAll(".chart-box[data-et-chart]").length).toBe(3);
    expect(host.querySelector('.chart-box[data-et-chart="1"] svg')).not.toBeNull();
    expect(host.querySelector('.chart-box[data-et-chart="1"] text.chart-axis-title')!.textContent).toBe("Services up");
  });

  it("lists a table made of widgets alone while one of its members polls here", () => {
    const html = g._etSectionsHTML({
      widgets: [{ id: "m1", enabled: true, widgetType: "table" }, { id: "m2", enabled: false, widgetType: "table" }],
      widgetLayout: { tables: [
        { id: "tbl-1", name: "Groups", entity: null, widgets: [{ id: "m1" }] },
        { id: "tbl-2", name: "Off", entity: null, widgets: [{ id: "m2" }] },
        { id: "tbl-3", name: "", entity: "e1", widgets: [{ id: "m1" }] },
      ] },
    });
    expect(html).toContain('data-entity-widget="tbl-1"');
    expect(html).toContain("Groups");
    expect(html).not.toContain("tbl-2");
    expect(html).not.toContain("tbl-3");
  });
});
