/**
 * tests/unit/mobileWirelessPages.test.ts — the phone's Wireless pages and a
 * radio's graphs page (public/js/mobile/asset-detail.js, the "Wireless
 * pages" and "A radio's graphs" blocks), with the real Sort & filter sheet
 * (public/js/mobile/list-controls.js) and the real line chart
 * (public/js/mobile/charts.js).
 *
 * Pinned here:
 *
 *   • ONE TREE ON BOTH PAGES, the desktop's (PolarisAssetShared.
 *     buildWirelessTable): an AP's page starts at its radios ("Radio 2 ·
 *     5 GHz · ch 36 · 78% busy · 14 clients"), a client row is the endpoint's
 *     name (a link) or the bare MAC, then MAC · SSID · VLAN · IP · dBm; a
 *     FortiGate's page heads each AP with a link to it, collapsed until a
 *     filter matches.
 *
 *   • SORT & FILTER: SSID, Band and VLAN chip groups from the values present,
 *     then "Sort clients by" chips; a pick narrows by the desktop's column
 *     tests and is counted on the chip ("Sort & filter · 1").
 *
 *   • A RADIO'S NAME OPENS ITS GRAPHS, a page forward (not a stacked sheet):
 *     title "Radio 2 · 5 GHz · ch 36", the AP and controller under it, a
 *     1h-first range control, Channel utilization drawn with the severity
 *     lines of the automations for THIS band (metric-thresholds radioBand),
 *     Connected clients, a muted summary under each. Back returns to the
 *     table with its picks.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSharedModules } from "./_sharedModules.js";

loadSharedModules();

const read = (f: string) => readFileSync(join(process.cwd(), "public", "js", "mobile", f), "utf-8");
const DETAIL_SRC = read("asset-detail.js");
const LIST_SRC = read("list-controls.js");
const CHARTS_SRC = read("charts.js");

const g = globalThis as any;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };

const ASSETS: Record<string, any> = {
  fw: { id: "fw", hostname: "FGT-SITE-01", assetType: "firewall", monitored: true, status: "active", macAddresses: [] },
  ap: { id: "ap", hostname: "AP-BLDG2-01", assetType: "access_point", monitored: true, status: "active", macAddresses: [],
        fortinetTopology: { controllerFortigate: "FGT-SITE-01" } },
};

const RADIOS = [
  { radioIndex: 1, band: "2.4GHz", channel: 6, bandwidthMhz: 20, channelUtilPct: 12,
    vaps: [{ ssid: "Corp-WiFi", bssid: "aa:00:00:00:01:01", vlanId: 30 }] },
  { radioIndex: 2, band: "5GHz", channel: 36, bandwidthMhz: 80, channelUtilPct: 78.4,
    vaps: [{ ssid: "Corp-WiFi", bssid: "aa:00:00:00:02:01", vlanId: 30 }, { ssid: "Guest-WiFi", bssid: "aa:00:00:00:02:02", vlanId: 80 }] },
  { radioIndex: 3, band: "6GHz", mode: "monitor", channel: null, channelUtilPct: null, vaps: [] },
];
const STATIONS = [
  { staMacAddr: "a4:5d:36:7c:01:e2", staIpAddr: "10.30.1.80", bssid: "aa:00:00:00:01:01", ssid: "Corp-WiFi", radioId: 1, band: "2.4GHz", signalStrength: -61,
    matchedAsset: { id: "pr", hostname: "PRINTER-SHIP-01" } },
  { staMacAddr: "3c:22:fb:44:19:e0", staIpAddr: "10.30.1.52", bssid: "aa:00:00:00:02:01", ssid: "Corp-WiFi", radioId: 2, band: "5GHz", signalStrength: -49,
    matchedAsset: { id: "lt", hostname: "LT-SHIP-02" } },
  { staMacAddr: "8a:14:7e:22:31:09", staIpAddr: "172.16.8.20", bssid: "aa:00:00:00:02:02", ssid: "Guest-WiFi", radioId: 2, band: "5GHz", signalStrength: -67,
    matchedAsset: null },
];

const systemInfo = vi.fn(async () => ({
  interfaces: [], hardwareSensors: [], lastSystemInfoAt: new Date().toISOString(),
  apRadios: RADIOS, wirelessStations: STATIONS,
}));
const childWireless = vi.fn(async () => ({
  accessPoints: [
    { id: "ap", hostname: "AP-BLDG2-01", ipAddress: "10.90.2.48", model: "FortiAP-231G", monitored: true, lastSystemInfoAt: new Date().toISOString() },
    { id: "ap9", hostname: "AP-BLDG1-01", ipAddress: "10.90.2.62", model: "FortiAP-23JF", monitored: true, lastSystemInfoAt: null },
  ],
  radios: RADIOS.map((r) => ({ ...r, apAssetId: "ap" })),
  stations: STATIONS.map((s) => ({ ...s, apAssetId: "ap" })),
}));
const childCounts = vi.fn(async () => ({ accessPoints: 2, switches: 0 }));
const T = Date.now();
const apRadioHistory = vi.fn(async (_id: string, radioIndex: number, opts: any) => ({
  range: opts.range, radioIndex, since: new Date(T - 3600_000).toISOString(), until: new Date(T).toISOString(),
  tier: "raw", bucketSeconds: 0,
  radio: { radioIndex, band: "5GHz", channel: 40, bandwidthMhz: 80, mode: "ap", clientCount: 14 },
  samples: [0, 1, 2, 3].map((i) => ({ timestamp: new Date(T - (3 - i) * 600_000).toISOString(), channelUtilPct: 40 + i * 15, clientCount: 8 + i })),
  stats: { count: 4, avgChannelUtilPct: 62.5, minChannelUtilPct: 40, maxChannelUtilPct: 85, avgClientCount: 9.5, minClientCount: 8, maxClientCount: 11 },
  outages: [],
}));
const metricThresholds = vi.fn(async () => ({
  tiers: [{ severity: "warning", operator: ">", threshold: 70, ruleName: "Busy 5 GHz" }],
}));

function boot() {
  document.body.innerHTML = '<div id="app"></div>';
  localStorage.clear();
  g.escapeHtml = (s: any) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.PolarisTabs = { showSnackbar: vi.fn(), attachSwipeToDismiss: vi.fn() };
  g.PolarisMobile = { user: () => ({ permissions: { assets: "read" } }) };
  g.mobileFormatDate = (s: any) => String(s ?? "");
  g.timeAgo = () => "1m ago";
  const known: Record<string, any> = {
    get: async (id: string) => ASSETS[id],
    systemInfo, childWireless, childCounts, apRadioHistory, metricThresholds,
    maintenanceWindows: async () => ({ windows: [] }),
    effectiveMonitorSettings: async () => ({ resolved: { cpuMemoryPolling: "rest_api" } }),
  };
  g.api = { assets: new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : async () => ({})) }) };
  loadSharedModules();
  new Function(CHARTS_SRC)();
  g.window.PolarisCharts = g.PolarisCharts;
  new Function(LIST_SRC)();
  g.window.PolarisListControls = g.PolarisListControls;
  new Function(DETAIL_SRC)();
}

async function openPage(assetId: string, view: string) {
  g.PolarisAssetDetail.open(assetId);
  await flush();
  document.getElementById("asset-views-btn")!.click();
  (document.querySelector('#asset-views-sheet [data-view="' + view + '"]') as HTMLElement).click();
  await flush();
}

const page = () => document.querySelector("#asset-host .asset-page") as HTMLElement;
const text = (el: Element | null = page()) => (el?.textContent || "").replace(/\s+/g, " ").trim();
const groupHeads = () => Array.from(page().querySelectorAll(".wl-group-head")).map((h) => text(h));
const clientHeads = () => Array.from(page().querySelectorAll(".wl-client .headline")).map((h) => text(h));
async function typeFilter(id: string, value: string) {
  const box = document.getElementById(id) as HTMLInputElement;
  box.value = value;
  box.dispatchEvent(new Event("input"));
  await new Promise((r) => setTimeout(r, 200));
}
const sortSheet = () => document.getElementById("list-sort-sheet");
const chip = (filter: string, value: string) =>
  sortSheet()!.querySelector('[data-filter="' + filter + '"][data-value="' + value + '"]') as HTMLElement;

beforeEach(() => {
  [systemInfo, childWireless, childCounts, apRadioHistory, metricThresholds].forEach((f) => f.mockClear());
  delete g.PolarisAssetDetail;
  boot();
});

describe("an AP's Wireless page", () => {
  it("starts at the radios, each head naming band, channel, busy % and clients", async () => {
    await openPage("ap", "wireless");
    expect(groupHeads()).toEqual([
      "Radio 1 · 2.4 GHz · ch 6 · 12% busy · 1 client",
      "Radio 2 · 5 GHz · ch 36 · 78% busy · 2 clients",
      "Radio 3 · 6 GHz · Monitor · 0 clients",
    ]);
    // 78 % is past the desktop bar's red band.
    expect(page().querySelector(".wl-group-head span[style*='--md-sev-critical']")!.textContent).toBe("78% busy");
    // A radio with no clients starts shut; the others open.
    const bodies = Array.from(page().querySelectorAll(".wl-group > .tbl-group-body")) as HTMLElement[];
    expect(bodies.map((b) => b.hidden)).toEqual([false, false, true]);
    expect(text(page().querySelector("#table-sheet-meta"))).toBe("3 clients on 3 radios · read 1m ago");
  });

  it("a client is its endpoint's name (a link) over MAC · SSID · VLAN · IP · dBm, else the bare MAC", async () => {
    await openPage("ap", "wireless");
    const rows = Array.from(page().querySelectorAll(".wl-client")) as HTMLElement[];
    const lt = rows.find((r) => text(r).includes("LT-SHIP-02"))!;
    expect(lt.querySelector('[data-open-asset="lt"]')).not.toBeNull();
    expect(text(lt.querySelector(".supporting"))).toBe("3c:22:fb:44:19:e0 · Corp-WiFi · VLAN 30 · 10.30.1.52 · -49 dBm");
    const bare = rows.find((r) => text(r).includes("8a:14:7e:22:31:09"))!;
    expect(bare.querySelector("[data-open-asset]")).toBeNull();
    expect(text(bare.querySelector(".supporting"))).toBe("Guest-WiFi · VLAN 80 · 172.16.8.20 · -67 dBm");
  });

  it("colours a client's dBm by its severity band, and leaves -65 and better plain", async () => {
    const banded = STATIONS.map((s, i) => ({ ...s, signalStrength: [-72, -78, -85][i] }));
    systemInfo.mockResolvedValueOnce({ interfaces: [], hardwareSensors: [], lastSystemInfoAt: null, apRadios: RADIOS, wirelessStations: banded } as any);
    await openPage("ap", "wireless");
    const sevs = Array.from(page().querySelectorAll(".wl-client .wl-signal")).map((s) =>
      [s.getAttribute("data-sev"), (s.getAttribute("style") || "").includes("var(--md-sev-" + s.getAttribute("data-sev") + ")"), text(s)]);
    expect(sevs.sort()).toEqual([["critical", true, "-85 dBm"], ["serious", true, "-78 dBm"], ["warning", true, "-72 dBm"]]);
    // The default fixture's -49 / -61 are good and stay plain; -67 is past -65.
    systemInfo.mockClear();
    boot();
    await openPage("ap", "wireless");
    const coloured = Array.from(page().querySelectorAll(".wl-client .wl-signal")).map((s) => text(s));
    expect(coloured).toEqual(["-67 dBm"]);
  });

  it("a busy radio lists ten clients, the rest behind 'N more clients'", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      staMacAddr: "02:00:00:00:00:" + String(i).padStart(2, "0"), staIpAddr: null, bssid: "aa:00:00:00:02:01",
      ssid: "Corp-WiFi", radioId: 2, band: "5GHz", signalStrength: -50, matchedAsset: null,
    }));
    systemInfo.mockResolvedValueOnce({ interfaces: [], hardwareSensors: [], lastSystemInfoAt: null, apRadios: RADIOS, wirelessStations: many } as any);
    await openPage("ap", "wireless");
    expect(clientHeads()).toHaveLength(10);
    const more = page().querySelector("[data-wl-more]") as HTMLElement;
    expect(text(more)).toBe("2 more clients");
    more.click();
    expect(clientHeads()).toHaveLength(12);
    expect(page().querySelector("[data-wl-more]")).toBeNull();
  });

  it("the filter box keeps a match's radio as a heading counting 1 of N", async () => {
    await openPage("ap", "wireless");
    await typeFilter("wireless-filter", "172.16");
    expect(clientHeads()).toEqual(["8a:14:7e:22:31:09"]);
    expect(groupHeads()).toEqual(["Radio 2 · 5 GHz · ch 36 · 78% busy · 1 of 2 clients"]);
    expect(text(page().querySelector("#table-sheet-meta"))).toContain("1 of 3 clients");
  });
});

describe("Sort & filter on the Wireless page", () => {
  it("offers SSID, Band and VLAN from the values present, then Sort clients by", async () => {
    await openPage("ap", "wireless");
    const sortChip = document.getElementById("wireless-sort")!;
    expect(text(sortChip)).toBe("Sort & filter");
    expect(sortChip.querySelector("svg")).toBeNull();   // names the sheet, not a column
    sortChip.click();
    const heads = Array.from(sortSheet()!.querySelectorAll(".section-head")).map((h) => text(h));
    expect(heads).toEqual(["SSID", "Band", "VLAN", "Sort clients by"]);
    const values = (f: string) => Array.from(sortSheet()!.querySelectorAll('[data-filter="' + f + '"]')).map((c) => text(c));
    expect(values("ssid")).toEqual(["Corp-WiFi", "Guest-WiFi"]);
    expect(values("band")).toEqual(["2.4 GHz", "5 GHz", "6 GHz"]);
    expect(values("vlan")).toEqual(["30", "80"]);
    expect(Array.from(sortSheet()!.querySelectorAll(".sort-chips [data-sort]")).map((c) => text(c)))
      .toEqual(["Name", "Signal", "IP", "SSID"]);
    expect(sortSheet()!.querySelector("[data-dir]")).toBeNull();
  });

  it("a pick narrows the table and is counted on the chip; a band pick keeps that radio's clients", async () => {
    await openPage("ap", "wireless");
    document.getElementById("wireless-sort")!.click();
    chip("ssid", "Guest-WiFi").click();
    expect(clientHeads()).toEqual(["8a:14:7e:22:31:09"]);
    const sortChip = document.getElementById("wireless-sort")!;
    expect(text(sortChip)).toBe("Sort & filter · 1");
    expect(sortChip.classList.contains("selected")).toBe(true);
    chip("ssid", "Guest-WiFi").click();            // un-pick
    chip("band", "5GHz").click();
    // Sorted by Name (the default): a bare MAC is its own name.
    expect(clientHeads()).toEqual(["8a:14:7e:22:31:09", "LT-SHIP-02"]);
    expect(groupHeads()).toHaveLength(1);
    chip("band", "5GHz").click();
    chip("vlan", "30").click();
    expect(clientHeads()).toEqual(["PRINTER-SHIP-01", "LT-SHIP-02"]);
  });

  it("Sort clients by Signal orders the clients inside each radio, strongest first, and persists", async () => {
    await openPage("ap", "wireless");
    document.getElementById("wireless-sort")!.click();
    (sortSheet()!.querySelector('[data-sort="power"]') as HTMLElement).click();
    // Radios keep their order; inside Radio 2, -49 before -67.
    expect(groupHeads().map((h) => h.split(" ·")[0])).toEqual(["Radio 1", "Radio 2", "Radio 3"]);
    expect(clientHeads()).toEqual(["PRINTER-SHIP-01", "LT-SHIP-02", "8a:14:7e:22:31:09"]);
    expect(JSON.parse(localStorage.getItem("polaris-mobile-wireless-list")!)).toEqual({ sortKey: "power", sortDir: "desc" });
    // Tapping it again flips the direction.
    (sortSheet()!.querySelector('[data-sort="power"]') as HTMLElement).click();
    expect(clientHeads()).toEqual(["PRINTER-SHIP-01", "8a:14:7e:22:31:09", "LT-SHIP-02"]);
  });
});

describe("a FortiGate's Wireless page", () => {
  it("heads each AP with a link to it, collapsed until a filter matches", async () => {
    await openPage("fw", "childwireless");
    const apGroups = Array.from(page().querySelectorAll("#table-sheet-body > .wl-group")) as HTMLElement[];
    expect(apGroups.map((gr) => text(gr.querySelector(".wl-group-head")))).toEqual(["AP-BLDG2-01 · 3 clients", "AP-BLDG1-01 · 0 clients"]);
    expect(apGroups[0].querySelector('.wl-group-head [data-open-asset="ap"]')).not.toBeNull();
    expect(apGroups.map((gr) => (gr.querySelector(":scope > .tbl-group-body") as HTMLElement).hidden)).toEqual([true, true]);
    await typeFilter("childwireless-filter", "LT-SHIP");
    const open = Array.from(page().querySelectorAll("#table-sheet-body > .wl-group")) as HTMLElement[];
    expect(open).toHaveLength(1);
    expect((open[0].querySelector(":scope > .tbl-group-body") as HTMLElement).hidden).toBe(false);
    expect(text(open[0].querySelector(".wl-group-head"))).toBe("AP-BLDG2-01 · 1 of 3 clients");
  });
});

describe("a radio's graphs page", () => {
  it("opens a page forward from the radio's name, with the radio and its AP in the header", async () => {
    await openPage("ap", "wireless");
    (page().querySelector('[data-radio-page="1"]') as HTMLElement).click();   // Radio 2
    await flush();
    expect(page().dataset.page).toBe("apradio");
    expect(document.querySelectorAll("body > .sheet").length).toBe(1);        // a page, not a stacked sheet
    expect(apRadioHistory).toHaveBeenCalledWith("ap", 2, { range: "1h" });
    expect(metricThresholds).toHaveBeenCalledWith("ap", { metric: "apChannelUtilPct", radioBand: "5GHz" });
    // The history's current radio wins: channel 40, 14 clients.
    expect(document.getElementById("asset-sheet-page-title")!.textContent).toBe("Radio 2 · 5 GHz · ch 40");
    expect(document.getElementById("asset-sheet-page-sub")!.textContent).toBe("AP-BLDG2-01 · FGT-SITE-01 · 14 clients");
    expect(page().querySelector("#apradio-range-seg .seg-item.on")!.textContent).toBe("1h");
  });

  it("draws both charts, the utilization one with this band's severity line, and the summaries", async () => {
    await openPage("ap", "wireless");
    (page().querySelector('[data-radio-page="1"]') as HTMLElement).click();
    await flush();
    const util = document.getElementById("apradio-util-chart")!;
    const line = util.querySelector("line.tier-line")!;
    expect(line.getAttribute("stroke")).toBe("var(--md-sev-warning)");
    expect(line.getAttribute("stroke-dasharray")).toBe("4,4");
    expect(text(util.querySelector(".chart-tier-label"))).toBe("warning > 70%");
    expect(util.querySelector(".tier-shade polyline")!.getAttribute("stroke")).toBe("var(--md-sev-warning)");
    expect(text(document.getElementById("apradio-util-sub"))).toBe("avg 63% · max 85% · - - warning > 70%");
    expect(document.getElementById("apradio-clients-chart")!.querySelector("svg.chart-svg")).not.toBeNull();
    expect(document.getElementById("apradio-clients-chart")!.querySelector("line.tier-line")).toBeNull();
    expect(text(document.getElementById("apradio-clients-sub"))).toBe("avg 9.5 · max 11");
    expect(text(document.getElementById("apradio-clients-now"))).toBe("14 now");
    expect(text(document.getElementById("apradio-util-src"))).toBe("REST API");
  });

  it("a range tap re-reads that window; Back returns to the table with its picks", async () => {
    await openPage("ap", "wireless");
    document.getElementById("wireless-sort")!.click();
    chip("ssid", "Guest-WiFi").click();
    document.getElementById("list-sort-close")!.click();
    (page().querySelector('[data-radio-page="0"]') as HTMLElement).click();   // Radio 2 is the only radio left
    await flush();
    (page().querySelector('#apradio-range-seg [data-range="7d"]') as HTMLElement).click();
    await flush();
    expect(apRadioHistory).toHaveBeenLastCalledWith("ap", 2, { range: "7d" });
    (document.getElementById("asset-sheet-back") as HTMLButtonElement).click();
    await flush();
    expect(page().dataset.page).toBe("wireless");
    expect(text(document.getElementById("wireless-sort"))).toBe("Sort & filter · 1");
    expect(clientHeads()).toEqual(["8a:14:7e:22:31:09"]);
  });

  it("from a FortiGate's page the radio is the AP's, named with the AP and the gate", async () => {
    await openPage("fw", "childwireless");
    (page().querySelector('[data-radio-page="1"]') as HTMLElement).click();
    await flush();
    expect(apRadioHistory).toHaveBeenCalledWith("ap", 2, { range: "1h" });
    expect(document.getElementById("asset-sheet-page-sub")!.textContent).toBe("AP-BLDG2-01 · FGT-SITE-01 · 14 clients");
  });
});
