/**
 * tests/unit/assetWirelessTreeDom.test.ts — the Wireless table on the asset
 * slide-over: an AP's own Wireless tab (`_renderWirelessStationsCard`) and a
 * FortiGate's (`_loadAssetChildWireless`), both drawn by `_renderWirelessTree`
 * against the real TableSF.
 *
 * The tree, filter and sort rules are pinned on PolarisAssetShared in
 * tests/unit/wirelessTable.test.ts. What is pinned here is the drawing:
 *  - Access point → Radio → Client rows, SSID a column, the counts counted
 *    from the rows below (never the controller's tally, which disagrees
 *    mid-roam), power as each source reported it (the MIB's integers WITHOUT
 *    a unit), utilization an em dash rather than 0% when there is no reading;
 *  - an AP with no radio inventory still lists its clients, grouped under the
 *    radio each names, so the tab never reads empty while discovery fills in;
 *  - the header filters (TableSF) narrow the tree, keep parents as headings,
 *    open what they kept, and persist per user and per tab, restored before
 *    the first paint;
 *  - a radio name opens its graphs, a client name its asset, an AP heading the
 *    AP, through the standard row menu;
 *  - a FortiGate's tab starts with every AP collapsed.
 *
 * The assets page has no module boundary, so the functions under test are
 * sliced out by name and eval'd with the app-shell globals stubbed.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadSharedModules } from "./_sharedModules.js";
import { assetsSource } from "./_assetsSource.js";

loadSharedModules();

const g = globalThis as Record<string, any>;
const assetsLines = assetsSource().split(/\r?\n/);
const tableSfSrc = readFileSync(resolve(__dirname, "../../public/js/table-sf.js"), "utf8");

/** Slice a top-level `function NAME(...) {` … `}` block out of the assets page. */
function fnSrc(name: string): string {
  const start = assetsLines.findIndex((l) => l.startsWith(`function ${name}(`) || l.startsWith(`async function ${name}(`));
  if (start < 0) throw new Error(`assets page: function ${name} not found`);
  const end = assetsLines.findIndex((l, i) => i > start && l === "}");
  if (end < 0) throw new Error(`assets page: no end of function ${name}`);
  return assetsLines.slice(start, end + 1).join("\n");
}

/** Slice a top-level `var NAME = …;` statement (one or more lines). */
function varSrc(name: string): string {
  const start = assetsLines.findIndex((l) => l.startsWith(`var ${name} =`));
  if (start < 0) throw new Error(`assets page: var ${name} not found`);
  const end = assetsLines.findIndex((l, i) => i >= start && /;\s*$/.test(l));
  return assetsLines.slice(start, end + 1).join("\n");
}

const FN_NAMES = [
  "_getCollapsedIfaces",
  "_setCollapsedIfaces",
  "_radioBandLabel",
  "_wirelessChip",
  "_treeElbow",
  "_radioPowerCellHTML",
  "_radioChannelUtilHTML",
  "_wirelessHeadHTML",
  "_wirelessToggleHTML",
  "_wirelessApRow",
  "_wirelessRadioRow",
  "_wirelessStationRow",
  "_wlSignalHtml",
  "_wirelessRowsHTML",
  "_wirelessRowMenuItems",
  "_renderWirelessTree",
  "_wireWirelessBody",
  "_childFilterMatches",
  "_portVlansHTML",
  "_vlanPillHTML",
  "_vlanOptionLabel",
  "_renderWirelessStationsCard",
  "_loadAssetChildWireless",
  // The cadence · freshness · Poll strip every branch of the tab renders.
  "_formatPollingInterval",
  "_cadenceChipHTML",
  "_freshnessStampHTML",
  "_currentStateStripHTML",
  "_wirelessStripHTML",
  "_wirelessMeshRoleChipHTML",
];

let container: HTMLElement;
let opened: string[];
let radioPanels: any[][];
let menus: string[][];

beforeEach(() => {
  g.escapeHtml = (s: any) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.currentUsername = "wireless-tester";
  g._staleBannerHTML = () => "";
  g._streamFailureError = () => null;
  g.applyTableLayout = vi.fn();
  g._assetTableTypeKey = (k: string) => k + "-access_point";
  g._screenshotTableEl = vi.fn();
  g._assetMonitorStreamSource = () => ({ polling: "snmp" });
  opened = [];
  g.openViewModal = (id: string) => { opened.push(id); };
  radioPanels = [];
  g.openApRadioDetailPanel = (...args: any[]) => { radioPanels.push(args); };
  // showRowMenu's plain-click half: record the menu, run the primary item.
  menus = [];
  g.showRowMenu = (_anchor: unknown, items: { label?: string; primary?: boolean; onSelect?: () => void }[]) => {
    menus.push(items.filter((i) => i.label).map((i) => i.label!));
    const p = items.find((i) => i.primary);
    if (p && p.onSelect) p.onSelect();
  };
  g.copyTextToClipboard = vi.fn(async () => true);
  g.showToast = vi.fn();
  g._currentAssetForRefresh = null;
  // Strip dependencies that live outside this slice. The cadence is fixed at
  // 60 s so the amber threshold in the tests below is a known quantity.
  g._streamSourceBadgeHTML = () => '<span class="asset-stream-source-badge">SNMP · every 1m · Integration</span>';
  g._resolveStaleStreamSec = () => 60;
  g.timeAgo = (t: any) => {
    const mins = Math.round((Date.now() - new Date(t).getTime()) / 60000);
    return mins + "m ago";
  };
  g.formatDateTime = (v: any) => new Date(v).toISOString();
  g.canProbeAssets = () => true;
  g._wireCurrentStateRefresh = vi.fn();
  try { globalThis.localStorage.clear(); } catch { /* happy-dom always has one */ }

  (0, eval)(tableSfSrc);
  g.PolarisPrefs = (globalThis as any).window.PolarisPrefs;
  (0, eval)(["_WIRELESS_COLS", "_WIRELESS_COL_W", "_WL_DASH"].map(varSrc).join("\n"));
  (0, eval)(FN_NAMES.map(fnSrc).join("\n\n"));

  document.body.innerHTML = '<div id="mount"></div>';
  container = document.getElementById("mount")!;
});

/** Two radios, three SSIDs — the shape a real dual-band FortiAP reports. */
function makeRadios(): any[] {
  return [
    {
      radioIndex: 1, band: "2.4GHz", mode: "ap", radioType: "802.11n", channel: 6,
      bandwidthMhz: 20, txPowerPct: 70, txPowerOper: null, txPowerConfig: null,
      txPowerMax: null, txPowerMode: null, baseBssid: "AA:BB:CC:00:00:00",
      clientCount: 99, countryCode: "US", source: "fortios",
      vaps: [{ vapName: "corp-2g", ssid: "CORP", bssid: "AA:BB:CC:00:00:01", vlanId: 10, clientCount: null }],
    },
    {
      radioIndex: 2, band: "5GHz", mode: "ap", radioType: "802.11ax", channel: 149,
      bandwidthMhz: 80, txPowerPct: 100, txPowerOper: 17, txPowerConfig: 1,
      txPowerMax: 20, txPowerMode: "auto", baseBssid: "AA:BB:CC:00:00:10",
      clientCount: 99, countryCode: "US", source: "snmp",
      vaps: [
        { vapName: "corp-5g", ssid: "CORP", bssid: "AA:BB:CC:00:00:11", vlanId: 10, clientCount: null },
        { vapName: "guest-5g", ssid: "GUEST", bssid: "AA:BB:CC:00:00:12", vlanId: 20, clientCount: null },
      ],
    },
  ];
}

const STATIONS = [
  { staMacAddr: "11:11:11:11:11:11", bssid: "AA:BB:CC:00:00:11", ssid: "CORP", radioId: 2, staIpAddr: "10.0.0.5", signalStrength: -52 },
  { staMacAddr: "22:22:22:22:22:22", bssid: "AA:BB:CC:00:00:12", ssid: "GUEST", radioId: 2, staIpAddr: "10.0.9.7",
    matchedAsset: { id: "laptop-1", hostname: "LAPTOP-JD" } },
  { staMacAddr: "33:33:33:33:33:33", bssid: null, ssid: "CORP", radioId: 1 },
];

const ASSET = {
  id: "ap-1", hostname: "FAP-1", assetType: "access_point", monitored: true,
  fortinetTopology: { role: "fortiap", controllerFortigate: "FGT-1" },
};

const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const rows = () => Array.from(container.querySelectorAll("tbody tr")) as HTMLElement[];
const radioRows = () => rows().filter((tr) => tr.classList.contains("wl-radio-row"));
const clientRows = () => rows().filter((tr) => tr.classList.contains("wl-client-row"));
const headers = () => Array.from(container.querySelectorAll("thead th")).map((th) => th.getAttribute("data-sf-key"));
function cell(tr: HTMLElement, key: string): HTMLElement {
  return tr.querySelectorAll(":scope > td")[headers().indexOf(key)] as HTMLElement;
}
function renderAp(si: Record<string, any> = {}, asset: Record<string, any> = ASSET): void {
  g._renderWirelessStationsCard(container, { apRadios: makeRadios(), wirelessStations: STATIONS, ...si }, asset);
}
async function typeFilter(key: string, value: string): Promise<void> {
  const inp = container.querySelector(`th[data-sf-key="${key}"] input.sf-filter`) as HTMLInputElement;
  inp.value = value;
  inp.dispatchEvent(new Event("input", { bubbles: true }));
  await settle(260);
}

describe("an AP's Wireless tab", () => {
  it("draws a row per radio and per client, SSID a column", () => {
    renderAp();
    expect(headers()).toEqual(["name", "ssid", "vlan", "band", "channel", "util", "ip", "power"]);
    expect(container.querySelector("thead th")!.textContent).toContain("Name");
    expect(radioRows().map((tr) => tr.querySelector("button.wl-menu, strong")!.textContent)).toEqual(["Radio 1", "Radio 2"]);
    expect(clientRows()).toHaveLength(3);
    const r2 = radioRows()[1]!;
    expect(cell(r2, "band").textContent).toBe("5 GHz");
    expect(cell(r2, "channel").textContent).toBe("149 · 80 MHz");
    const c = clientRows().find((tr) => tr.textContent!.includes("11:11:11:11:11:11"))!;
    expect(cell(c, "ssid").textContent).toBe("CORP");
    expect(cell(c, "vlan").textContent).toBe("10");
    expect(cell(c, "band").textContent).toBe("5 GHz");
    expect(cell(c, "ip").textContent).toBe("10.0.0.5");
    expect(cell(c, "power").textContent).toBe("-52 dBm");
    expect(container.querySelector("#asset-wireless-counts")!.textContent).toBe("(3 clients on 2 radios)");
  });

  // The controller's own clientCount (99 in the fixture) disagrees with the
  // list while a client is roaming; the number next to a list must match it.
  it("counts clients from the rows below, not from the controller's tally", () => {
    renderAp();
    expect(radioRows()[1]!.textContent).toContain("2 clients");
    expect(radioRows()[0]!.textContent).toContain("1 client");
    expect(container.textContent).not.toContain("99 clients");
  });

  // Compact in the cell, the full form in its tooltip; never a unit the MIB
  // does not state.
  it("shows power as each source reported it, never converted", () => {
    renderAp();
    const p2 = cell(radioRows()[1]!, "power");
    expect(p2.textContent).toBe("17 · 100% auto");
    expect(p2.querySelector("[title]")!.getAttribute("title")).toContain("17 (cfg 1, max 20) · 100%");
    expect(container.textContent).not.toContain("17 dBm");
    expect(cell(radioRows()[0]!, "power").textContent).toBe("70%");
  });

  // A FortiGate's tab first paints only colspan AP headings, so a width
  // measured from the first paint caught IP and Power at their header widths.
  // Every column seeds from its declared width yet stays resizable.
  it("declares every column's width, every column resizable, VLAN off by default", () => {
    renderAp();
    const ths = Array.from(container.querySelectorAll("thead th")) as HTMLElement[];
    for (const th of ths) expect(parseFloat(th.style.width)).toBeGreaterThan(0);
    expect(ths.filter((th) => th.getAttribute("data-col-no-resize") === "true")).toEqual([]);
    for (const th of ths) expect(th.getAttribute("data-col-seed")).toBe("declared");
    expect(ths.filter((th) => th.getAttribute("data-col-default-hidden") === "true").map((th) => th.getAttribute("data-sf-key"))).toEqual(["vlan"]);
    const g2 = g as any;
    const sum = Object.entries(g2._WIRELESS_COL_W).filter(([k]) => k !== "vlan").reduce((n, [, v]) => n + (v as number), 0);
    // Fits the default slide-over's table wrapper (~669px).
    expect(sum).toBeLessThanOrEqual(669);
  });

  it("draws empty cells as a muted dash, and MACs in the mono face", () => {
    const radios = makeRadios();
    Object.assign(radios[0], { mode: "monitor", channel: null, bandwidthMhz: null, txPowerPct: null });
    renderAp({ apRadios: radios });
    for (const k of ["channel", "util", "power"]) {
      expect(cell(radioRows()[0]!, k).querySelector("span")!.getAttribute("style")).toContain("--color-text-tertiary");
    }
    expect(clientRows().some((tr) => tr.querySelector(".wl-menu.wl-mac-trigger"))).toBe(true);
    expect(clientRows().some((tr) => tr.querySelector(".wl-client-name .wl-mac"))).toBe(true);
  });

  it("colours a client's signal by its severity band, and leaves a good one plain", () => {
    const stations = STATIONS.map((s, i) => ({ ...s, signalStrength: [-52, -72, -85][i] }));
    renderAp({ wirelessStations: stations });
    const sig = (tr: HTMLElement) => cell(tr, "power").querySelector(".wl-signal") as HTMLElement | null;
    const bySev = clientRows().map((tr) => sig(tr)?.getAttribute("data-sev") ?? null).sort();
    expect(bySev).toEqual(["critical", "warning", null].sort());
    const crit = clientRows().map(sig).find((s) => s?.getAttribute("data-sev") === "critical")!;
    expect(crit.getAttribute("style")).toContain("var(--color-sev-critical)");
    expect(crit.textContent).toBe("-85 dBm");
  });

  // Business rule 204: a reading on the radio row, an em dash (never 0%)
  // where none is fresh, nothing on client rows.
  it("shows each radio's channel utilization, and a dash where there is no reading", () => {
    const radios = makeRadios();
    radios[1].channelUtilPct = 83.4;
    radios[1].channelUtilAt = new Date().toISOString();
    renderAp({ apRadios: radios });
    expect(cell(radioRows()[0]!, "util").textContent).toBe("—");
    expect(cell(radioRows()[1]!, "util").textContent).toContain("83%");
    expect(cell(clientRows()[0]!, "util").textContent).toBe("");
    // Every row has the same number of cells as the header.
    for (const tr of rows()) {
      const cells = Array.from(tr.querySelectorAll("td")).reduce((n, td) => n + Number(td.getAttribute("colspan") || 1), 0);
      expect(cells).toBe(8);
    }
  });

  it("lists a client that matches no radio under its own heading, last", () => {
    renderAp({ wirelessStations: [...STATIONS, { staMacAddr: "44:44:44:44:44:44", bssid: "DE:AD:BE:EF:00:01", ssid: "OLD", radioId: 9 }] });
    const last = radioRows()[radioRows().length - 1]!;
    expect(last.textContent).toContain("Not matched to a radio");
    // Not a radio: no graphs link, no utilization.
    expect(last.querySelector(".wl-menu")).toBeNull();
    expect(container.textContent).toContain("44:44:44:44:44:44");
    expect(container.querySelector("#asset-wireless-counts")!.textContent).toBe("(4 clients on 2 radios)");
  });

  // Discovery has not reached this AP yet — grouping the clients by the radio
  // they name is what keeps the tab from reading empty meanwhile.
  it("groups the clients under the radio each names when there is no radio inventory", () => {
    renderAp({ apRadios: [], wirelessStations: [{ staMacAddr: "11:11:11:11:11:11", ssid: "CORP", band: "5GHz", staIpAddr: "10.0.0.5" }] });
    expect(radioRows().map((tr) => tr.textContent)).toEqual([expect.stringContaining("5 GHz radio")]);
    expect(container.textContent).toContain("11:11:11:11:11:11");
    expect(cell(radioRows()[0]!, "util").textContent).toBe("—");
  });

  it("explains both sources when an AP reports neither radios nor clients", () => {
    g._renderWirelessStationsCard(container, { apRadios: [], wirelessStations: [] }, ASSET);
    const text = container.textContent || "";
    expect(text).toContain("discovery run");
    expect(text).toContain("fapStationTable");
  });

  it("names a known client with its MAC beneath, and a stranger by bare MAC", () => {
    renderAp();
    const known = clientRows().find((tr) => tr.textContent!.includes("LAPTOP-JD"))!;
    expect(known.querySelector(".wl-client-name .wl-menu")!.textContent).toBe("LAPTOP-JD");
    expect(known.querySelector(".wl-mac")!.textContent).toBe("22:22:22:22:22:22");
    const stranger = clientRows().find((tr) => tr.textContent!.includes("11:11:11:11:11:11"))!;
    expect(stranger.querySelector(".wl-menu")!.textContent).toBe("11:11:11:11:11:11");
    expect(stranger.querySelector(".wl-mac")).toBeNull();
  });
});

describe("row gestures", () => {
  it("opens a known client's asset from its name", () => {
    renderAp();
    const known = clientRows().find((tr) => tr.textContent!.includes("LAPTOP-JD"))!;
    (known.querySelector(".wl-menu") as HTMLElement).click();
    expect(opened).toEqual(["laptop-1"]);
    expect(menus[0]).toEqual(["Open device", "Copy MAC address", "Copy IP address"]);
  });

  it("offers a stranger's copy verbs, with nothing to open", () => {
    renderAp();
    const stranger = clientRows().find((tr) => tr.textContent!.includes("33:33:33:33:33:33"))!;
    (stranger.querySelector(".wl-menu") as HTMLElement).click();
    expect(opened).toEqual([]);
    expect(menus[0]).toEqual(["Copy MAC address"]);
  });

  it("opens a radio's graphs from its name, with what the panel heads itself with", () => {
    renderAp();
    (radioRows()[1]!.querySelector(".wl-menu") as HTMLElement).click();
    expect(radioPanels).toEqual([["ap-1", 2, {
      apName: "FAP-1", controllerName: "FGT-1", band: "5GHz", channel: 149, bandwidthMhz: 80, clientCount: 2,
    }]]);
  });

  // The panel is another agent's file; until it loads, the radio name is text.
  it("leaves the radio name unlinked when the radio panel is not loaded", () => {
    delete g.openApRadioDetailPanel;
    renderAp();
    expect(radioRows()[1]!.querySelector(".wl-menu")).toBeNull();
    expect(radioRows()[1]!.hasAttribute("data-row-menu-row")).toBe(false);
  });
});

describe("collapse", () => {
  it("collapses a radio's clients and remembers it per asset", () => {
    renderAp();
    const toggle = radioRows()[1]!.querySelector(".wireless-expand-toggle") as HTMLElement;
    expect(toggle.textContent).toBe("▼");
    toggle.click();
    // Rows under a collapsed radio are not drawn at all.
    expect(clientRows().map((tr) => tr.textContent).join(" ")).not.toContain("11:11:11:11:11:11");
    expect(clientRows()).toHaveLength(1);
    expect(Array.from(g._getCollapsedIfaces("ap-1", "wireless"))).toEqual(["radio-2"]);
    // Re-render: the collapsed radio comes back collapsed.
    renderAp();
    expect((radioRows()[1]!.querySelector(".wireless-expand-toggle") as HTMLElement).textContent).toBe("▶");
  });

  it("keeps its collapsed set apart from the System tab's interface tree", () => {
    g._setCollapsedIfaces("ap-1", new Set(["port9"]));
    g._setCollapsedIfaces("ap-1", new Set(["radio-2"]), "wireless");
    expect(Array.from(g._getCollapsedIfaces("ap-1"))).toEqual(["port9"]);
    expect(Array.from(g._getCollapsedIfaces("ap-1", "wireless"))).toEqual(["radio-2"]);
  });
});

describe("header filters and sort", () => {
  it("puts the SSIDs and bands the table holds in the drop-downs", () => {
    renderAp();
    const vals = (k: string) => Array.from(container.querySelectorAll(`th[data-sf-key="${k}"] input[type="checkbox"]`))
      .map((cb) => (cb as HTMLInputElement).value);
    expect(vals("ssid")).toEqual(["CORP", "GUEST"]);
    expect(vals("band")).toEqual(["2.4GHz", "5GHz"]);
    expect((container.querySelector('th[data-sf-key="util"] input.sf-filter') as HTMLInputElement).placeholder).toBe(">70");
  });

  it("narrows to a matching client, keeps its radio as a heading, and says how many", async () => {
    renderAp();
    await typeFilter("name", "laptop-jd");
    expect(clientRows()).toHaveLength(1);
    expect(clientRows()[0]!.textContent).toContain("22:22:22:22:22:22");
    expect(radioRows()).toHaveLength(1);
    expect(radioRows()[0]!.textContent).toContain("1 of 2 clients");
    // Everything kept is open, so the toggles are withheld.
    expect(container.querySelector(".wireless-expand-toggle")).toBeNull();
    expect(container.querySelector("#asset-wireless-counts")!.textContent).toBe("(1 of 3 clients match)");
  });

  it("shows a match under a collapsed radio", async () => {
    g._setCollapsedIfaces("ap-1", new Set(["radio-2"]), "wireless");
    renderAp();
    expect(clientRows().map((tr) => tr.textContent).join(" ")).not.toContain("10.0.9.7");
    await typeFilter("ip", "10.0.9.7");
    expect(clientRows()).toHaveLength(1);
    // The filter writes no collapse state.
    expect(Array.from(g._getCollapsedIfaces("ap-1", "wireless"))).toEqual(["radio-2"]);
  });

  it("says so when nothing matches", async () => {
    renderAp();
    await typeFilter("name", "nothing-here");
    expect(container.textContent).toContain("No radios or clients match the current filters.");
  });

  it("remembers the filter per user and restores it before the first paint", async () => {
    renderAp();
    await typeFilter("name", "laptop");
    expect(JSON.parse(localStorage.getItem("polaris-prefs-asset-wireless-wireless-tester")!).sfFilters).toEqual({ name: "laptop" });
    // A Poll re-renders the card: the filter comes back with it, applied.
    renderAp();
    expect((container.querySelector('th[data-sf-key="name"] input.sf-filter') as HTMLInputElement).value).toBe("laptop");
    expect(clientRows()).toHaveLength(1);
  });

  it("restores a saved sort, level by level", () => {
    g.PolarisPrefs.save("asset-wireless", "wireless-tester", { sortKey: "name", sortDir: "desc", sfFilters: {} });
    renderAp();
    expect(radioRows().map((tr) => tr.querySelector(".wl-menu")!.textContent)).toEqual(["Radio 2", "Radio 1"]);
  });

  // A saved pick this AP does not hold would filter everything out behind a
  // drop-down reading "All".
  it("drops a saved SSID pick this table does not offer", () => {
    g.PolarisPrefs.save("asset-wireless", "wireless-tester", { sortKey: null, sortDir: "asc", sfFilters: { ssid: ["GONE"] } });
    renderAp();
    expect(clientRows()).toHaveLength(3);
  });
});

// ─── A FortiGate's Wireless tab ────────────────────────────────────────────

describe("a FortiGate's Wireless tab", () => {
  const GATE = "gw-1";
  function payload(withRadios = true): Record<string, any> {
    return {
      accessPoints: [
        { id: "ap-a", hostname: "FAP-A", ipAddress: "10.1.1.1", model: "FAP431F", monitored: true,
          lastSystemInfoAt: new Date(Date.now() - 30_000).toISOString() },
        { id: "ap-b", hostname: "FAP-B", ipAddress: "10.1.1.2", model: "FAP231F", monitored: false, lastSystemInfoAt: null },
      ],
      radios: withRadios ? [
        { apAssetId: "ap-a", radioIndex: 1, band: "2.4GHz", mode: "ap", channel: 1, bandwidthMhz: 20, txPowerPct: 50,
          txPowerOper: null, clientCount: 0, channelUtilPct: 40, channelUtilAt: new Date().toISOString() },
        { apAssetId: "ap-a", radioIndex: 2, band: "5GHz", mode: "ap", channel: 36, bandwidthMhz: 40, txPowerPct: 100,
          txPowerOper: null, clientCount: 0, channelUtilPct: 75, channelUtilAt: new Date().toISOString() },
      ] : undefined,
      stations: [
        { apAssetId: "ap-a", staMacAddr: "01:00:00:00:00:01", radioId: 2, band: "5GHz", ssid: "CORP", vlanId: 10,
          matchedAsset: { id: "laptop-1", hostname: "LAPTOP-JD" } },
        { apAssetId: "ap-a", staMacAddr: "01:00:00:00:00:02", radioId: 2, band: "5GHz", ssid: "CORP" },
        { apAssetId: "ap-b", staMacAddr: "01:00:00:00:00:03", radioId: 1, band: "2.4GHz", ssid: "GUEST" },
      ],
    };
  }
  async function loadGate(data = payload()): Promise<void> {
    g.api = { assets: { childWireless: vi.fn(async () => data) } };
    g._currentAssetForRefresh = { id: GATE, hostname: "FGT-1" };
    container.innerHTML = `<div id="asset-childwireless-mount-${GATE}"></div>`;
    await g._loadAssetChildWireless(GATE);
  }
  const apRows = () => rows().filter((tr) => tr.classList.contains("wl-ap-row"));

  it("starts with every access point collapsed to its heading", async () => {
    await loadGate();
    expect(container.querySelector("thead th")!.getAttribute("title")).toBe("Access point, radio or client");
    expect(apRows().map((tr) => tr.querySelector(".wl-menu")!.textContent)).toEqual(["FAP-A", "FAP-B"]);
    expect(radioRows()).toHaveLength(0);
    expect(apRows()[0]!.textContent).toContain("2 clients");
    expect(apRows()[0]!.textContent).toContain("FAP431F");
    expect(apRows()[1]!.textContent).toContain("not monitored");
    expect(container.querySelector(`#childwireless-counts-${GATE}`)!.textContent).toBe("(3 clients on 2 access points)");
    // The newest AP poll, and no Poll button (nothing on the gate re-reads them).
    expect(container.textContent).toContain("updated");
    expect(container.querySelector("button#asset-wireless-refresh")).toBeNull();
  });

  it("opens an access point from its toggle and remembers it", async () => {
    await loadGate();
    (apRows()[0]!.querySelector(".wireless-expand-toggle") as HTMLElement).click();
    expect(radioRows()).toHaveLength(2);
    expect(clientRows()).toHaveLength(2);
    expect(Array.from(g._getCollapsedIfaces(GATE, "childwireless-open"))).toEqual(["ap:ap-a"]);
    await loadGate();
    expect(radioRows()).toHaveLength(2);
    // A radio collapsed there is kept apart, keyed by its AP.
    (radioRows()[1]!.querySelector(".wireless-expand-toggle") as HTMLElement).click();
    expect(Array.from(g._getCollapsedIfaces(GATE, "childwireless-radios"))).toEqual(["ap-a|radio-2"]);
    expect(clientRows()).toHaveLength(0);
  });

  it("opens the access point holding a filter's match", async () => {
    await loadGate();
    await typeFilter("name", "laptop");
    expect(apRows().map((tr) => tr.querySelector(".wl-menu")!.textContent)).toEqual(["FAP-A"]);
    expect(apRows()[0]!.textContent).toContain("1 of 2 clients");
    expect(clientRows()).toHaveLength(1);
    expect(container.querySelector(`#childwireless-counts-${GATE}`)!.textContent).toBe("(1 of 3 clients match)");
    expect(JSON.parse(localStorage.getItem("polaris-prefs-asset-childwireless-wireless-tester")!).sfFilters).toEqual({ name: "laptop" });
  });

  it("opens the AP from its heading and a radio's graphs from its name", async () => {
    await loadGate();
    (apRows()[0]!.querySelector(".wl-menu") as HTMLElement).click();
    expect(opened).toEqual(["ap-a"]);
    (apRows()[0]!.querySelector(".wireless-expand-toggle") as HTMLElement).click();
    (radioRows()[1]!.querySelector(".wl-menu") as HTMLElement).click();
    expect(menus[1]).toEqual(["Open radio graphs", "Open access point"]);
    expect(radioPanels).toEqual([["ap-a", 2, {
      apName: "FAP-A", controllerName: "FGT-1", band: "5GHz", channel: 36, bandwidthMhz: 40, clientCount: 2,
    }]]);
  });

  // The backend's `radios` is new; an older server answers without it.
  it("groups clients by the radio they name when the payload carries no radios", async () => {
    await loadGate(payload(false));
    (apRows()[0]!.querySelector(".wireless-expand-toggle") as HTMLElement).click();
    expect(radioRows().map((tr) => tr.querySelector(".wl-menu")!.textContent)).toEqual(["Radio 2"]);
    expect(cell(radioRows()[0]!, "util").textContent).toBe("—");
    expect(cell(radioRows()[0]!, "band").textContent).toBe("5 GHz");
  });

  it("says so when the gate controls no access points", async () => {
    await loadGate({ accessPoints: [], radios: [], stations: [] });
    expect(container.textContent).toContain("No access points.");
    expect(container.textContent).toContain("no access point polled yet");
  });
});

// ─── Cadence · freshness · Poll strip ──────────────────────────────────────
//
// The three snapshot tabs (Wireless here, MAC Table and ARP Table elsewhere)
// share this strip. What is pinned is the part a reader has no other way to
// check: that an OVERDUE reading is called out, and at ONE cadence rather than
// the three the stale banner waits for — the two are deliberately different
// thresholds, and collapsing them back together is the likely drift.

describe("_freshnessStampHTML", () => {
  const ago = (sec: number) => new Date(Date.now() - sec * 1000).toISOString();

  it("stays neutral while the reading is within one cadence", () => {
    const html = g._freshnessStampHTML(ago(30), 60);
    expect(html).not.toContain("color-warning");
    expect(html).not.toContain("&#9888;");
    expect(html).toContain("updated");
  });

  it("goes amber with a warning glyph once the reading is older than the cadence", () => {
    const html = g._freshnessStampHTML(ago(90), 60);
    expect(html).toContain("var(--color-warning)");
    expect(html).toContain("&#9888;");
  });

  // The stale banner's own threshold is 3x. A reading at 2x must be amber
  // here and still silent there, or the strip has been quietly rewired to the
  // banner's rule and stops answering "is this current".
  it("is amber at twice the cadence, where the 3x stale banner is still silent", () => {
    expect(g._freshnessStampHTML(ago(120), 60)).toContain("var(--color-warning)");
  });

  it("says so when there has never been a reading, rather than rendering nothing", () => {
    expect(g._freshnessStampHTML(null, 60, "no entries recorded yet")).toContain("no entries recorded yet");
  });

  // A device nothing refreshes (unmonitored, no discovery writer) has no
  // cadence to be late against — the age is still worth stating.
  it("never goes amber when there is no cadence to compare against", () => {
    const html = g._freshnessStampHTML(ago(86400), null);
    expect(html).toContain("updated");
    expect(html).not.toContain("var(--color-warning)");
  });
});

describe("_currentStateStripHTML", () => {
  it("offers Poll to an operator holding assetsProbe", () => {
    g.canProbeAssets = () => true;
    const html = g._currentStateStripHTML({ title: "Wireless", refreshId: "r1", lastAt: null, cadenceSec: 60 });
    expect(html).toContain('id="r1"');
    expect(html).toContain(">Poll</button>");
  });

  // The button dials the device, so it mirrors the route's assetsProbe gate —
  // rendering it for a reader who would get a 403 is the failure mode.
  it("omits Poll without that grant", () => {
    g.canProbeAssets = () => false;
    const html = g._currentStateStripHTML({ title: "Wireless", refreshId: "r1", lastAt: null, cadenceSec: 60 });
    expect(html).not.toContain('id="r1"');
    g.canProbeAssets = () => true;
  });
});

describe("Wireless tab strip", () => {
  const fresh = () => new Date(Date.now() - 10 * 1000).toISOString();
  const overdue = () => new Date(Date.now() - 600 * 1000).toISOString();

  it("carries the cadence, the age and Poll above the table", () => {
    renderAp({ wirelessStations: [], lastSystemInfoAt: fresh() });
    expect(container.textContent).toContain("every 1m");
    expect(container.textContent).toContain("updated");
    expect(container.querySelector("#asset-wireless-refresh")).not.toBeNull();
  });

  // An empty client list is exactly where the strip earns its place: without
  // it, "not polled since yesterday" and "nobody is connected" look identical.
  it("carries it on the empty state too, amber when the poll is overdue", () => {
    g._renderWirelessStationsCard(container, {
      apRadios: [], wirelessStations: [], lastSystemInfoAt: overdue(),
    }, ASSET);
    expect(container.innerHTML).toContain("var(--color-warning)");
    expect(container.querySelector("#asset-wireless-refresh")).not.toBeNull();
  });

  it("carries it when the clients are grouped without radio inventory", () => {
    renderAp({ apRadios: [], wirelessStations: [{ staMacAddr: "11:11:11:11:11:11", ssid: "CORP", band: "5GHz" }], lastSystemInfoAt: fresh() });
    expect(container.querySelector("#asset-wireless-refresh")).not.toBeNull();
  });

  // The AP profile decides these radios and SSIDs, so it sits between the
  // heading and the stream badge rather than only on the General tab.
  it("names the AP profile between the heading and the stream badge", () => {
    renderAp({ wirelessStations: [], lastSystemInfoAt: fresh() },
      { ...ASSET, fortinetTopology: { role: "fortiap", profile: "FAP231F-<lobby>" } });
    const html = container.innerHTML;
    expect(container.textContent).toContain("Profile: FAP231F-<lobby>");
    expect(html).toContain("FAP231F-&lt;lobby&gt;");
    expect(html.indexOf("Wireless</h4>")).toBeLessThan(html.indexOf("Profile:"));
    expect(html.indexOf("Profile:")).toBeLessThan(html.indexOf("asset-stream-source-badge"));
  });

  it("omits the profile until discovery has stamped one", () => {
    renderAp({ wirelessStations: [], lastSystemInfoAt: fresh() },
      { ...ASSET, fortinetTopology: { role: "fortiap", profile: null } });
    expect(container.textContent).not.toContain("Profile:");
  });
});

// ─── Mesh role chip ────────────────────────────────────────────────────────
//
// Root: another AP is associated to this one as a client. Leaf: the controller
// classifies the uplink as mesh. Neither: no chip — "ethernet" is the ordinary
// wired value and must not read as a mesh role.

describe("Wireless mesh role chip", () => {
  const LEAF_AP_STATION = {
    staMacAddr: "AA:AA:AA:AA:AA:01", ssid: "fmesh", radioId: 2,
    matchedAsset: { id: "ap-2", hostname: "FAP-LEAF-<2>", assetType: "access_point" },
  };
  const LAPTOP_STATION = {
    staMacAddr: "11:11:11:11:11:11", ssid: "CORP", radioId: 2,
    matchedAsset: { id: "laptop-1", hostname: "LAPTOP-JD", assetType: "workstation" },
  };

  it("calls an AP with another AP as a client a mesh root, naming the leaf", () => {
    const html = g._wirelessMeshRoleChipHTML(ASSET, { wirelessStations: [LEAF_AP_STATION, LAPTOP_STATION] });
    expect(html).toContain(">Mesh root<");
    expect(html).not.toContain("Mesh leaf");
    expect(html).toContain("FAP-LEAF-&lt;2&gt;");
    expect(html).not.toContain("LAPTOP-JD");
  });

  it("calls an AP whose uplink is mesh a mesh leaf, naming the parent serial", () => {
    const html = g._wirelessMeshRoleChipHTML(
      { ...ASSET, fortinetTopology: { meshUplink: "mesh", parentApSerial: "FP231FTF00000001" } },
      { wirelessStations: [LAPTOP_STATION] },
    );
    expect(html).toContain(">Mesh leaf<");
    expect(html).not.toContain("Mesh root");
    expect(html).toContain("FP231FTF00000001");
  });

  it("shows both on a mesh hop", () => {
    const html = g._wirelessMeshRoleChipHTML(
      { ...ASSET, fortinetTopology: { meshUplink: "mesh" } },
      { wirelessStations: [LEAF_AP_STATION] },
    );
    expect(html).toContain("Mesh root");
    expect(html).toContain("Mesh leaf");
  });

  it("shows nothing for a wired AP with no AP clients", () => {
    expect(g._wirelessMeshRoleChipHTML(
      { ...ASSET, fortinetTopology: { meshUplink: "ethernet" } },
      { wirelessStations: [LAPTOP_STATION] },
    )).toBe("");
    expect(g._wirelessMeshRoleChipHTML(ASSET, null)).toBe("");
  });

  it("rides the Wireless strip beside the heading", () => {
    renderAp({ wirelessStations: [LEAF_AP_STATION], lastSystemInfoAt: new Date().toISOString() });
    const html = container.innerHTML;
    expect(html.indexOf("Wireless</h4>")).toBeLessThan(html.indexOf("Mesh root"));
    expect(html.indexOf("Mesh root")).toBeLessThan(html.indexOf("asset-stream-source-badge"));
  });
});

// The partial-match rule every MAC / IP filter on the slide-over shares (the
// Wireless table's name column, the MAC Table and ARP Table tabs).
describe("_childFilterMatches", () => {
  const m = (text: string[], macs: string[], f: string) => g._childFilterMatches(text, macs, f);
  const MAC = "02:5A:BA:01:A0:12";

  it("matches middle fragments of an IP or a colon-separated MAC as typed", () => {
    expect(m(["10.41.30.105"], [], "41.30")).toBe(true);
    expect(m([], [MAC], "a0:12")).toBe(true);
  });

  it("matches a MAC fragment typed without separators, or with dashes / dots", () => {
    expect(m([], [MAC], "a012")).toBe(true);
    expect(m([], [MAC], "a0-12")).toBe(true);
    expect(m([], [MAC], "a0.12")).toBe(true);
    expect(m([], [MAC], "ba01a0")).toBe(true);
  });

  it("starts a separator-free match on an octet, never across one", () => {
    // "ba:01" compacts to "ba01", which contains "a0" one character in.
    expect(m([], ["02:5A:BA:01:00:00"], "a0")).toBe(false);
    expect(m([], ["02:5A:BA:01:00:00"], "a010")).toBe(false);
  });

  it("does not compact-match non-hex text or text fields", () => {
    expect(m(["port12"], [MAC], "zz")).toBe(false);
    expect(m(["10.41.30.105"], [], "4130")).toBe(false);
  });
});

// The MAC Table tabs' per-port line: what the port is CONFIGURED to carry.
describe("_portVlansHTML", () => {
  const h = (state: any) => {
    const div = document.createElement("div");
    div.innerHTML = g._portVlansHTML(state, { "30": "Users_VL30" });
    return div;
  };

  it("names the native VLAN and lists the tagged ones as pills", () => {
    const el = h({ nativeVlan: 30, taggedVlans: [40, 50], trunksAllVlans: false });
    expect(el.textContent).toContain("Native");
    expect(el.textContent).toContain("Users_VL30");
    expect(el.textContent).toContain("Tagged");
    expect(Array.from(el.querySelectorAll(".vlan-pill")).map((p) => p.textContent)).toEqual(["Users_VL30", "VLAN 40", "VLAN 50"]);
  });

  it("says Tagged all on a trunk-all port, and caps a long tagged list", () => {
    expect(h({ nativeVlan: 1, taggedVlans: [], trunksAllVlans: true }).textContent).toContain("all");
    const long = h({ nativeVlan: null, taggedVlans: [2, 3, 4, 5, 6, 7, 8, 9], trunksAllVlans: false });
    expect(long.querySelectorAll(".vlan-pill").length).toBe(6);
    expect(long.textContent).toContain("+2 more");
    expect(long.textContent).not.toContain("Native");
  });

  it("is empty for a port that states nothing", () => {
    expect(g._portVlansHTML(undefined, {})).toBe("");
    expect(g._portVlansHTML({ nativeVlan: null, taggedVlans: [], trunksAllVlans: false }, {})).toBe("");
  });
});
