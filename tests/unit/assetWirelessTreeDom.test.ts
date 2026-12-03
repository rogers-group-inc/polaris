/**
 * tests/unit/assetWirelessTreeDom.test.ts — the asset-details Wireless tab's
 * radio → SSID → client tree (public/js/assets.js).
 *
 * The tab used to be a flat list of connected clients, which answered "who is
 * connected" and nothing about the radio they are connected to. What's pinned
 * here is the part that would rot silently:
 *  - a client is filed under the SSID it actually joined, BSSID first, with
 *    (radio, SSID-name) as the fallback — file it wrong and the tree reads as
 *    confidently as when it is right;
 *  - a client that matches nothing is SHOWN rather than dropped, or the tree
 *    quietly disagrees with the client count;
 *  - the per-radio client count is counted from the rows below it rather than
 *    taken from the controller's own tally, which disagrees mid-roam;
 *  - transmit power is rendered as the sources reported it — a percentage
 *    from the controller, and the MIB's bare integers WITHOUT a unit, since
 *    that module publishes no UNITS clause and appending "dBm" to a number
 *    nobody called dBm would read as a measurement;
 *  - an AP with no radio inventory yet still gets the old flat table, so the
 *    tab never regresses to empty while discovery fills it in.
 *
 * assets.js is a ~17k-line browser script with no module boundary, so the
 * functions under test are sliced out by name and eval'd with the app-shell
 * globals stubbed — the approach of tests/unit/assetAlertsTabDom.test.ts.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { loadSharedModules } from "./_sharedModules.js";
import { assetsSource } from "./_assetsSource.js";

// assets.js / the mobile files read PolarisChartShared + PolarisAssetShared,
// which their pages load first (public/js/chart-shared.js, asset-shared.js).
loadSharedModules();

const g = globalThis as Record<string, any>;

const assetsLines = assetsSource().split(/\r?\n/);

/** Slice a top-level `function NAME(...) {` … `}` block out of assets.js. */
function fnSrc(name: string): string {
  const start = assetsLines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`assets.js: function ${name} not found`);
  const end = assetsLines.findIndex((l, i) => i > start && l === "}");
  if (end < 0) throw new Error(`assets.js: no end of function ${name}`);
  return assetsLines.slice(start, end + 1).join("\n");
}

const FN_NAMES = [
  "_getCollapsedIfaces",
  "_setCollapsedIfaces",
  "_radioBandLabel",
  "_wirelessChip",
  "_treeElbow",
  "_radioPowerLabel",
  "_radioChannelUtilHTML",
  "_buildWirelessTree",
  "_stationEndpointHTML",
  "_wirelessStationRow",
  "_wirelessRadioRow",
  "_wirelessVapRow",
  "_wirelessHaystackHas",
  "_wirelessStationMatches",
  "_childFilterMatches",
  "_portVlansHTML",
  "_vlanPillHTML",
  "_vlanOptionLabel",
  "_filterWirelessTree",
  "_renderWirelessTree",
  "_wirelessBandLabel",
  "_renderWirelessStationsCard",
  "_renderWirelessFlatTable",
  // The body's delegated toggle / endpoint-link listener (CQ-F042).
  "_wireWirelessBody",
  // The cadence · freshness · Poll strip every branch of the tab renders.
  "_formatPollingInterval",
  "_cadenceChipHTML",
  "_freshnessStampHTML",
  "_currentStateStripHTML",
  "_wirelessStripHTML",
  "_wirelessMeshRoleChipHTML",
];

let container: HTMLElement;

beforeEach(() => {
  g.escapeHtml = (s: any) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.currentUsername = "wireless-tester";
  g._staleBannerHTML = () => "";
  g._streamFailureError = () => null;
  g.applyTableLayout = vi.fn();
  g._assetTableTypeKey = () => "asset-wireless";
  g._screenshotTableEl = vi.fn();
  g._assetMonitorStreamSource = () => ({ polling: "snmp" });
  g.openViewModal = vi.fn();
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
  g._assetWirelessFilter = {};
  // Synchronous here so a typed filter re-renders before the assertion.
  g.debounce = (fn: (...a: any[]) => void) => fn;
  try { globalThis.localStorage.clear(); } catch { /* happy-dom always has one */ }

  (0, eval)(FN_NAMES.map(fnSrc).join("\n\n"));

  document.body.innerHTML = '<div id="mount"></div>';
  container = document.getElementById("mount")!;
});

/** Two radios, three SSIDs — the shape a real dual-band FortiAP reports. */
function makeRadios() {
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

const ASSET = { id: "ap-1", assetType: "access_point", monitored: true };

describe("_buildWirelessTree", () => {
  it("files a client under the SSID whose BSSID it reported", () => {
    const tree = g._buildWirelessTree(makeRadios(), [
      { staMacAddr: "11:11:11:11:11:11", bssid: "AA:BB:CC:00:00:12", ssid: "GUEST", radioId: 2 },
    ]);
    expect(tree.radios[1].vaps[1].stations.map((s: any) => s.staMacAddr)).toEqual(["11:11:11:11:11:11"]);
    expect(tree.unplaced).toEqual([]);
  });

  // One SSID on two radios is the normal case, so a name-only match has to be
  // scoped by radio or every 5 GHz client lands under the 2.4 GHz VAP.
  it("falls back to (radio, SSID) when no BSSID was reported, scoped to that radio", () => {
    const tree = g._buildWirelessTree(makeRadios(), [
      { staMacAddr: "22:22:22:22:22:22", bssid: null, ssid: "CORP", radioId: 2 },
    ]);
    expect(tree.radios[0].vaps[0].stations).toEqual([]);
    expect(tree.radios[1].vaps[0].stations.map((s: any) => s.staMacAddr)).toEqual(["22:22:22:22:22:22"]);
  });

  it("prefers the BSSID over the SSID name when the two disagree", () => {
    const tree = g._buildWirelessTree(makeRadios(), [
      // Says CORP on radio 1, but the BSSID is the 5 GHz GUEST VAP's.
      { staMacAddr: "33:33:33:33:33:33", bssid: "AA:BB:CC:00:00:12", ssid: "CORP", radioId: 1 },
    ]);
    expect(tree.radios[1].vaps[1].stations.map((s: any) => s.staMacAddr)).toEqual(["33:33:33:33:33:33"]);
    expect(tree.radios[0].vaps[0].stations).toEqual([]);
  });

  it("keeps a client that matches nothing instead of dropping it", () => {
    const tree = g._buildWirelessTree(makeRadios(), [
      { staMacAddr: "44:44:44:44:44:44", bssid: "DE:AD:BE:EF:00:01", ssid: "OLD-SSID", radioId: 9 },
    ]);
    expect(tree.unplaced.map((s: any) => s.staMacAddr)).toEqual(["44:44:44:44:44:44"]);
  });
});

describe("_renderWirelessTree", () => {
  it("renders a row per radio, per SSID and per client", () => {
    g._renderWirelessTree(container, makeRadios(), [
      { staMacAddr: "11:11:11:11:11:11", bssid: "AA:BB:CC:00:00:11", ssid: "CORP", radioId: 2, staIpAddr: "10.0.0.5", band: "5GHz", signalStrength: -52 },
    ], ASSET, null);
    const text = container.textContent || "";
    expect(text).toContain("Radio 1");
    expect(text).toContain("2.4 GHz");
    expect(text).toContain("Radio 2");
    expect(text).toContain("CORP");
    expect(text).toContain("GUEST");
    expect(text).toContain("11:11:11:11:11:11");
    expect(text).toContain("10.0.0.5");
    expect(text).toContain("-52 dBm");
    // Channel + width ride the radio row.
    expect(text).toContain("ch 149");
    expect(text).toContain("80 MHz");
  });

  // The controller's own clientCount (99 in the fixture) disagrees with the
  // list while a client is roaming; the number next to a list must match it.
  it("counts clients from the rows below, not from the controller's tally", () => {
    g._renderWirelessTree(container, makeRadios(), [
      { staMacAddr: "11:11:11:11:11:11", bssid: "AA:BB:CC:00:00:11", ssid: "CORP", radioId: 2 },
      { staMacAddr: "22:22:22:22:22:22", bssid: "AA:BB:CC:00:00:11", ssid: "CORP", radioId: 2 },
    ], ASSET, null);
    const text = container.textContent || "";
    expect(text).toContain("2 clients");
    expect(text).toContain("0 clients");
    expect(text).not.toContain("99 clients");
  });

  it("shows power as each source reported it, never converted", () => {
    g._renderWirelessTree(container, makeRadios(), [], ASSET, null);
    const text = container.textContent || "";
    // Radio 2 has both: the MIB's trio, unit-less because the module states
    // no unit, and the controller's percentage, labelled as one.
    expect(text).toContain("17 (cfg 1, max 20)");
    expect(text).toContain("100%");
    // Never invent a unit for the MIB's integers.
    expect(text).not.toContain("17 dBm");
    // Radio 1 has only the controller's percentage.
    expect(text).toContain("70%");
  });

  // Business rule 204: the Channel utilization column — a reading on the radio
  // row, an em dash (never 0%) where none is fresh, nothing on SSID / client rows.
  it("shows each radio's channel utilization, and a dash where there is no reading", () => {
    const radios = makeRadios() as Array<Record<string, unknown>>;
    radios[1]!.channelUtilPct = 83.4;
    radios[1]!.channelUtilAt = new Date().toISOString();
    g._renderWirelessTree(container, radios, [], ASSET, null);
    const headers = Array.from(container.querySelectorAll("thead th")).map((th) => th.textContent);
    expect(headers).toContain("Channel utilization");
    const col = headers.indexOf("Channel utilization");
    const radioRows = Array.from(container.querySelectorAll("tbody tr")).filter((tr) => /Radio \d/.test(tr.textContent || ""));
    expect(radioRows).toHaveLength(2);
    expect(radioRows[0]!.querySelectorAll("td")[col]!.textContent).toBe("—");
    expect(radioRows[1]!.querySelectorAll("td")[col]!.textContent).toContain("83%");
    // Every row has the same number of cells as the header.
    for (const tr of Array.from(container.querySelectorAll("tbody tr"))) {
      const cells = Array.from(tr.querySelectorAll("td")).reduce((n, td) => n + Number(td.getAttribute("colspan") || 1), 0);
      expect(cells).toBe(headers.length);
    }
  });

  it("lists unmatched clients under their own heading with a count", () => {
    g._renderWirelessTree(container, makeRadios(), [
      { staMacAddr: "44:44:44:44:44:44", bssid: "DE:AD:BE:EF:00:01", ssid: "OLD", radioId: 9 },
    ], ASSET, null);
    const text = container.textContent || "";
    expect(text).toContain("Not matched to a broadcast SSID");
    expect(text).toContain("1 of 1");
    expect(text).toContain("44:44:44:44:44:44");
  });

  it("says so when a radio broadcasts nothing", () => {
    const radios = makeRadios();
    radios[0].vaps = [];
    g._renderWirelessTree(container, radios, [], ASSET, null);
    expect(container.textContent).toContain("No SSIDs reported for this radio");
  });

  it("collapses a radio's subtree and remembers it per asset", () => {
    g._renderWirelessTree(container, makeRadios(), [
      { staMacAddr: "11:11:11:11:11:11", bssid: "AA:BB:CC:00:00:11", ssid: "CORP", radioId: 2 },
    ], ASSET, null);
    const toggle = container.querySelectorAll(".wireless-expand-toggle")[1] as HTMLElement;
    expect(toggle.textContent).toBe("▼");
    toggle.click();

    const hidden = Array.from(container.querySelectorAll('.wireless-child[data-parent="radio-2"]'));
    expect(hidden.length).toBeGreaterThan(0);
    hidden.forEach((row) => expect((row as HTMLElement).style.display).toBe("none"));
    // Radio 1's subtree is untouched — one toggle collapses one radio.
    const other = container.querySelector('.wireless-child[data-parent="radio-1"]') as HTMLElement;
    expect(other.style.display).not.toBe("none");

    // Re-render: the collapsed radio comes back collapsed.
    g._renderWirelessTree(container, makeRadios(), [], ASSET, null);
    const again = container.querySelectorAll(".wireless-expand-toggle")[1] as HTMLElement;
    expect(again.textContent).toBe("▶");
  });

  it("keeps its collapsed set apart from the System tab's interface tree", () => {
    g._setCollapsedIfaces("ap-1", new Set(["port9"]));
    g._setCollapsedIfaces("ap-1", new Set(["radio-2"]), "wireless");
    expect(Array.from(g._getCollapsedIfaces("ap-1"))).toEqual(["port9"]);
    expect(Array.from(g._getCollapsedIfaces("ap-1", "wireless"))).toEqual(["radio-2"]);
  });
});

describe("_renderWirelessStationsCard dispatch", () => {
  it("renders the tree when the AP has radio inventory", () => {
    g._renderWirelessStationsCard(container, { apRadios: makeRadios(), wirelessStations: [] }, ASSET);
    expect(container.textContent).toContain("Radio 1");
    expect(container.querySelector("th")?.textContent).toContain("Radio / SSID / Client");
  });

  // Discovery has not reached this AP yet — the flat list is what keeps the
  // tab from reading as empty while the radio inventory fills in.
  it("falls back to the flat station table when there is no radio inventory", () => {
    g._renderWirelessStationsCard(container, {
      apRadios: [],
      wirelessStations: [{ staMacAddr: "11:11:11:11:11:11", ssid: "CORP", band: "5GHz", staIpAddr: "10.0.0.5" }],
    }, ASSET);
    const text = container.textContent || "";
    expect(text).toContain("11:11:11:11:11:11");
    expect(text).not.toContain("Radio 1");
    expect(container.querySelector("th")?.textContent).toContain("SSID");
  });

  it("explains both sources when an AP reports neither radios nor clients", () => {
    g._renderWirelessStationsCard(container, { apRadios: [], wirelessStations: [] }, ASSET);
    const text = container.textContent || "";
    expect(text).toContain("discovery run");
    expect(text).toContain("fapStationTable");
  });
});

// ─── Filter box ────────────────────────────────────────────────────────────
//
// The ARP Table tab's box, on the Wireless tab. Pinned: a filter applies to
// the tree built from EVERY client (so a client is still filed under the SSID
// it joined), an SSID that matches keeps its whole subtree, a match under a
// collapsed radio is shown, and typing re-renders the table without
// rebuilding the box.

describe("Wireless filter box", () => {
  const STATIONS = [
    { staMacAddr: "11:11:11:11:11:11", bssid: "AA:BB:CC:00:00:11", ssid: "CORP", radioId: 2, staIpAddr: "10.0.0.5" },
    { staMacAddr: "22:22:22:22:22:22", bssid: "AA:BB:CC:00:00:12", ssid: "GUEST", radioId: 2, staIpAddr: "10.0.9.7",
      matchedAsset: { id: "laptop-1", hostname: "LAPTOP-JD" } },
  ];
  const type = (value: string) => {
    const box = container.querySelector("#asset-wireless-filter") as HTMLInputElement;
    box.value = value;
    box.dispatchEvent(new Event("input"));
    return box;
  };

  it("narrows the tree to a matching client and keeps its radio and SSID rows", () => {
    g._renderWirelessStationsCard(container, { apRadios: makeRadios(), wirelessStations: STATIONS }, ASSET);
    type("laptop-jd");
    const text = container.textContent || "";
    expect(text).toContain("22:22:22:22:22:22");
    expect(text).not.toContain("11:11:11:11:11:11");
    expect(text).toContain("Radio 2");
    expect(text).toContain("GUEST");
    expect(text).not.toContain("Radio 1");
    expect(text).toContain("1 of 2 clients match");
  });

  it("keeps an SSID's whole subtree when the SSID itself matches", () => {
    g._renderWirelessStationsCard(container, { apRadios: makeRadios(), wirelessStations: STATIONS }, ASSET);
    type("corp");
    const text = container.textContent || "";
    // CORP is broadcast on both radios; the 5 GHz one carries client 11.
    expect(text).toContain("Radio 1");
    expect(text).toContain("11:11:11:11:11:11");
    expect(text).not.toContain("22:22:22:22:22:22");
  });

  it("shows a match under a collapsed radio", () => {
    g._setCollapsedIfaces("ap-1", new Set(["radio-2"]), "wireless");
    g._renderWirelessStationsCard(container, { apRadios: makeRadios(), wirelessStations: STATIONS }, ASSET);
    type("10.0.9.7");
    const row = Array.from(container.querySelectorAll(".wireless-child"))
      .find((r) => (r.textContent || "").includes("22:22:22:22:22:22")) as HTMLElement;
    expect(row.style.display).not.toBe("none");
  });

  it("re-renders the table without rebuilding the box, and remembers the filter per asset", () => {
    g._renderWirelessStationsCard(container, { apRadios: makeRadios(), wirelessStations: STATIONS }, ASSET);
    const box = type("nothing-here");
    expect(container.querySelector("#asset-wireless-filter")).toBe(box);
    expect(container.textContent).toContain("No radios, SSIDs or clients match that filter.");
    // A Poll re-renders the card: the filter comes back with it.
    g._renderWirelessStationsCard(container, { apRadios: makeRadios(), wirelessStations: STATIONS }, ASSET);
    expect((container.querySelector("#asset-wireless-filter") as HTMLInputElement).value).toBe("nothing-here");
  });

  it("filters the flat fallback table too", () => {
    g._renderWirelessStationsCard(container, { apRadios: [], wirelessStations: STATIONS }, ASSET);
    type("10.0.0.5");
    const text = container.textContent || "";
    expect(text).toContain("11:11:11:11:11:11");
    expect(text).not.toContain("22:22:22:22:22:22");
    type("zzz");
    expect(container.textContent).toContain("No clients match that filter.");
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

  it("carries the cadence, the age and Poll on the radio tree", () => {
    g._renderWirelessStationsCard(container, {
      apRadios: makeRadios(), wirelessStations: [], lastSystemInfoAt: fresh(),
    }, ASSET);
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

  it("carries it on the flat fallback table", () => {
    g._renderWirelessStationsCard(container, {
      apRadios: [],
      wirelessStations: [{ staMacAddr: "11:11:11:11:11:11", ssid: "CORP", band: "5GHz" }],
      lastSystemInfoAt: fresh(),
    }, ASSET);
    expect(container.querySelector("#asset-wireless-refresh")).not.toBeNull();
  });

  // The AP profile decides these radios and SSIDs, so it sits between the
  // heading and the stream badge rather than only on the General tab.
  it("names the AP profile between the heading and the stream badge", () => {
    g._renderWirelessStationsCard(container, {
      apRadios: makeRadios(), wirelessStations: [], lastSystemInfoAt: fresh(),
    }, { ...ASSET, fortinetTopology: { role: "fortiap", profile: "FAP231F-<lobby>" } });
    const html = container.innerHTML;
    expect(container.textContent).toContain("Profile: FAP231F-<lobby>");
    expect(html).toContain("FAP231F-&lt;lobby&gt;");
    expect(html.indexOf("Wireless</h4>")).toBeLessThan(html.indexOf("Profile:"));
    expect(html.indexOf("Profile:")).toBeLessThan(html.indexOf("asset-stream-source-badge"));
  });

  it("omits the profile until discovery has stamped one", () => {
    g._renderWirelessStationsCard(container, {
      apRadios: makeRadios(), wirelessStations: [], lastSystemInfoAt: fresh(),
    }, { ...ASSET, fortinetTopology: { role: "fortiap", profile: null } });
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
    g._renderWirelessStationsCard(container, {
      apRadios: makeRadios(), wirelessStations: [LEAF_AP_STATION],
      lastSystemInfoAt: new Date().toISOString(),
    }, ASSET);
    const html = container.innerHTML;
    expect(html.indexOf("Wireless</h4>")).toBeLessThan(html.indexOf("Mesh root"));
    expect(html.indexOf("Mesh root")).toBeLessThan(html.indexOf("asset-stream-source-badge"));
  });
});

// The partial-match rule every MAC / IP filter box on the slide-over shares
// (the Wireless, MAC Table and ARP Table tabs, a FortiGate's included).
describe("_childFilterMatches", () => {
  const m = (text: string[], macs: string[], f: string) => (globalThis as any)._childFilterMatches(text, macs, f);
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
    div.innerHTML = (globalThis as any)._portVlansHTML(state, { "30": "Users_VL30" });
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
    expect((globalThis as any)._portVlansHTML(undefined, {})).toBe("");
    expect((globalThis as any)._portVlansHTML({ nativeVlan: null, taggedVlans: [], trunksAllVlans: false }, {})).toBe("");
  });
});
