/**
 * tests/unit/mobileAssetIpsecDepTree.test.ts — the asset sheet's IPsec and
 * Dependency Tree pages.
 *
 *   • Both open from the hero's one Views button (a bottom-sheet list).
 *   • Dependency Tree is the Views sheet's first row on every asset; its page
 *     lists upstream / this device / downstream, and every other device's
 *     name is a link that opens it a page forward.
 *   • IPsec is a row only on a Fortinet firewall whose read returned tunnels
 *     or peers ("Checking" until it answers, gone if it found none). Its page
 *     lists tunnels with a dial-up template's peers collapsed under it, then
 *     the remote-access users.
 *   • The Interfaces list no longer repeats an IPsec tunnel's interface twin;
 *     a line points at the IPsec page instead. A tunnel interface with no
 *     IPsec twin stays.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSharedModules } from "./_sharedModules.js";

// assets.js / the mobile files read PolarisChartShared + PolarisAssetShared,
// which their pages load first (public/js/chart-shared.js, asset-shared.js).
loadSharedModules();

const SRC = readFileSync(join(process.cwd(), "public", "js", "mobile", "asset-detail.js"), "utf-8");
const g = globalThis as any;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };

const FMG = { type: "fortimanager" };
const ASSETS: Record<string, any> = {
  fw: { id: "fw", hostname: "HUB-1", assetType: "firewall", monitored: true, status: "active", macAddresses: [],
    discoveredByIntegration: FMG, monitoredInterfaces: [] },
  sw: { id: "sw", hostname: "IDF-1", assetType: "switch", monitored: true, status: "active", macAddresses: [], monitoredInterfaces: [] },
  pc: { id: "pc", hostname: "PC-9", assetType: "workstation", monitored: true, status: "active", macAddresses: [] },
};
const INFO: Record<string, any> = {
  fw: {
    hardwareSensors: [],
    interfaces: [
      { ifName: "port1", operStatus: "up", ifType: "physical" },
      { ifName: "advpn", operStatus: "up", ifType: "tunnel" },
      { ifName: "to-dc", operStatus: "up", ifType: "tunnel" },
      { ifName: "gre1", operStatus: "up", ifType: "tunnel" },
    ],
    ipsecTunnels: [{ tunnelName: "advpn" }, { tunnelName: "to-dc" }],
  },
  sw: { hardwareSensors: [], interfaces: [] },
  pc: { hardwareSensors: [], interfaces: [] },
};
const IPSEC = {
  pollIntervalSec: 600,
  tunnels: [
    { tunnelName: "advpn", status: "dynamic", parentInterface: "port1", remoteGateway: "0.0.0.0", incomingBytes: 10, outgoingBytes: 20 },
    { tunnelName: "to-dc", status: "down", parentInterface: "port1", remoteGateway: "203.0.113.9", matchedAsset: { id: "sw", hostname: "DC-GATE" } },
  ],
  connections: [
    { name: "advpn_0", kind: "advpn-spoke", status: "up", parentTunnel: "advpn", remoteGateway: "198.51.100.4",
      matchedAsset: { id: "sw", hostname: "SPOKE-7" }, connectedSince: new Date(Date.now() - 2 * 3600e3).toISOString() },
    { name: "fct_0", kind: "remote-access", status: "up", parentTunnel: "advpn", userName: "jdoe", tunnelIp: "10.9.0.2" },
  ],
};
const DEPS: Record<string, any> = {
  sw: {
    asset: { id: "sw", hostname: "IDF-1", assetType: "switch", dependencyLayer: 2, monitored: true, monitorStatus: "up" },
    effectiveParents: [{ parent: { id: "fw", hostname: "HUB-1", assetType: "firewall", dependencyLayer: 1, monitored: true, monitorStatus: "down" }, source: "auto", detectedVia: "controller" }],
    children: [{ id: "ap", hostname: "AP-1", assetType: "access_point", dependencyLayer: 3, monitored: true, monitorStatus: "up",
      childCount: 3, grandchildren: [{ id: "ap2", hostname: "AP-2", assetType: "access_point", dependencyLayer: 4, monitored: false }] }],
  },
  pc: { asset: { id: "pc", hostname: "PC-9", assetType: "workstation" }, effectiveParents: [], children: [] },
};

const ipsec = vi.fn(async () => IPSEC);
const getDependencies = vi.fn(async (id: string) => DEPS[id]);

beforeEach(() => {
  ipsec.mockClear();
  getDependencies.mockClear();
  delete g.PolarisAssetDetail;
  document.body.innerHTML = '<div id="app"></div>';
  g.escapeHtml = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.formatBytes = (n: number) => n + " B";
  g.PolarisTabs = { showSnackbar: vi.fn(), attachSwipeToDismiss: vi.fn() };
  g.PolarisCharts = { lineChart: () => "<svg></svg>" };
  g.PolarisMobile = { user: () => ({ permissions: {} }) };
  g.mobileFormatDate = (s: any) => String(s ?? "");
  g.timeAgo = () => "3d ago";
  const known: Record<string, any> = {
    get: async (id: string) => ASSETS[id],
    systemInfo: async (id: string) => INFO[id],
    ipsec,
    getDependencies,
  };
  g.api = { assets: new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : async () => ({})) }) };
  loadSharedModules();
  new Function(SRC)();
});

const pageEl = () => document.querySelector("#asset-host .asset-page") as HTMLElement;
const text = () => (pageEl()?.textContent || "").replace(/\s+/g, " ");
async function open(id: string) { g.PolarisAssetDetail.open(id); await flush(); }

const viewsSheet = () => document.getElementById("asset-views-sheet");
const viewRow = (key: string) => viewsSheet()?.querySelector('[data-view="' + key + '"]') as HTMLButtonElement | null;
async function openView(key: string) {
  document.getElementById("asset-views-btn")!.click();
  viewRow(key)!.click();
  await flush();
}

describe("Dependency Tree in the Views menu", () => {
  it("is the Views sheet's first row, on every asset", async () => {
    await open("pc");
    document.getElementById("asset-views-btn")!.click();
    const rows = Array.from(viewsSheet()!.querySelectorAll("[data-view]")).map((b) => b.getAttribute("data-view"));
    expect(rows[0]).toBe("deptree");
    expect(rows).toEqual(["deptree"]);
  });

  it("opens a page of upstream, this device and downstream, each other device a link", async () => {
    await open("sw");
    await openView("deptree");
    expect(viewsSheet()).toBeNull();
    expect(pageEl().dataset.page).toBe("deptree");
    expect(getDependencies).toHaveBeenCalledWith("sw");
    const t = text();
    expect(t).toContain("Level 2 · directly under HUB-1");
    expect(t.indexOf("Upstream")).toBeLessThan(t.indexOf("This device"));
    expect(t.indexOf("This device")).toBeLessThan(t.indexOf("Downstream"));
    expect(t).toContain("+2 more below");
    const links = Array.from(pageEl().querySelectorAll("[data-open-asset]")).map((a) => a.getAttribute("data-open-asset"));
    expect(links).toEqual(["fw", "ap", "ap2"]);
    // The parent is down, the unmonitored grandchild reads unknown.
    const dots = Array.from(pageEl().querySelectorAll(".leading .dot")).map((d) => d.className);
    expect(dots).toEqual(["dot down", "dot up", "dot up", "dot unk"]);
  });

  it("a tapped name opens that asset a page forward", async () => {
    await open("sw");
    await openView("deptree");
    (pageEl().querySelector('[data-open-asset="fw"]') as HTMLElement).click();
    await flush();
    expect(document.getElementById("asset-sheet-name")!.textContent).toBe("HUB-1");
  });

  it("says why an endpoint has no tree", async () => {
    await open("pc");
    await openView("deptree");
    expect(text()).toContain("No upstream device identified");
  });
});

describe("IPsec in the Views menu", () => {
  it("is a row on a Fortinet firewall with tunnels, with a summary, and counts on the button", async () => {
    await open("fw");
    document.getElementById("asset-views-btn")!.click();
    const row = viewRow("ipsec")!;
    expect(row.disabled).toBe(false);
    expect(row.querySelector(".supporting")!.textContent).toBe("2 tunnels · 1 down · 1 peer · 1 user");
    // No separate IPsec button any more.
    expect(document.getElementById("asset-ipsec-btn")).toBeNull();
    expect(Number(document.getElementById("asset-views-count")!.textContent)).toBeGreaterThan(1);
  });

  it("is never asked for on a non-firewall", async () => {
    await open("sw");
    expect(ipsec).not.toHaveBeenCalled();
    document.getElementById("asset-views-btn")!.click();
    expect(viewRow("ipsec")).toBeNull();
  });

  it("shows Checking until the read answers, then the row", async () => {
    let release: (v: any) => void = () => {};
    ipsec.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    await open("fw");
    document.getElementById("asset-views-btn")!.click();
    expect(viewRow("ipsec")!.disabled).toBe(true);
    expect(viewRow("ipsec")!.textContent).toContain("Checking");
    release(IPSEC);
    await flush();
    expect(viewRow("ipsec")!.disabled).toBe(false);
  });

  it("leaves the menu when the gate has no tunnels", async () => {
    ipsec.mockImplementationOnce(async () => ({ pollIntervalSec: 600, tunnels: [], connections: [] }));
    await open("fw");
    document.getElementById("asset-views-btn")!.click();
    expect(viewRow("ipsec")).toBeNull();
  });

  it("opens tunnels with the template's peers collapsed, then remote access", async () => {
    await open("fw");
    await openView("ipsec");
    expect(pageEl().dataset.page).toBe("ipsec");
    const t = text();
    expect(t).toContain("Dial-up template · 2 connected");
    expect(t).toContain("Remote access");
    expect(t).toContain("jdoe");
    expect(t).toContain("re-read every 10 min");
    const peer = pageEl().querySelector('.ipsec-peer[data-parent="advpn"]') as HTMLElement;
    expect(peer.style.display).toBe("none");
    (pageEl().querySelector('.ipsec-toggle[data-parent="advpn"]') as HTMLElement).click();
    expect(peer.style.display).toBe("");
    expect(peer.querySelector('[data-open-asset="sw"]')!.textContent).toBe("SPOKE-7");
    // Drawn from the gate's read — no second request.
    expect(ipsec).toHaveBeenCalledTimes(1);
  });
});

describe("the Interfaces list on a firewall with IPsec", () => {
  it("drops IPsec tunnel twins, keeps other tunnels, and points at the IPsec page", async () => {
    await open("fw");
    (document.getElementById("iface-show-all-btn") as HTMLButtonElement).click();
    const host = document.getElementById("asset-interfaces-host")!;
    const names = Array.from(host.querySelectorAll(".iface-row .headline")).map((h) => h.textContent);
    expect(names).toEqual(["gre1", "port1"]);
    expect(host.textContent).toContain("2 IPsec tunnels are on the IPsec page");
    (document.getElementById("iface-ipsec-link") as HTMLElement).click();
    await flush();
    expect(pageEl().dataset.page).toBe("ipsec");
  });
});
