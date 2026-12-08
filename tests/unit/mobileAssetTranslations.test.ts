/**
 * tests/unit/mobileAssetTranslations.test.ts — the asset sheet's Translations
 * page (business rule 215).
 *
 *   • A Views row only on a Fortinet firewall whose read returned a VIP or a
 *     virtual server, summarised "N VIPs · M virtual servers"; never on a
 *     switch, and gone when the gate has none.
 *   • The page lists each translation with its external address, the mapped
 *     address and the device / network Polaris looked up; an address no
 *     network holds reads "Not in IP management".
 *   • A virtual server's real servers sit behind a toggle, closed at first.
 *   • The filter box narrows the list and opens a matched pool.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSharedModules } from "./_sharedModules.js";

loadSharedModules();

const SRC = readFileSync(join(process.cwd(), "public", "js", "mobile", "asset-detail.js"), "utf-8");
const g = globalThis as any;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };

const FMG = { type: "fortimanager" };
const ASSETS: Record<string, any> = {
  fw: { id: "fw", hostname: "EDGE-1", assetType: "firewall", monitored: true, status: "active", macAddresses: [],
    discoveredByIntegration: FMG, monitoredInterfaces: [] },
  fw2: { id: "fw2", hostname: "EDGE-2", assetType: "firewall", monitored: true, status: "active", macAddresses: [],
    discoveredByIntegration: FMG, monitoredInterfaces: [] },
  sw: { id: "sw", hostname: "IDF-1", assetType: "switch", monitored: true, status: "active", macAddresses: [], monitoredInterfaces: [] },
};
const net = { subnetId: "s1", cidr: "10.0.0.0/24", name: "DMZ", vlan: null, gate: "EDGE-1" };
const DATA = {
  collectedAt: new Date().toISOString(),
  networksIncluded: true,
  source: "fortimanager",
  translations: [
    { id: "t1", name: "web-nat", kind: "vip", vdom: "root", extip: "203.0.113.10", extipRange: "203.0.113.10", extintf: "wan1",
      protocol: "tcp", portforward: true, extport: "443", mappedport: "8443", comment: "portal",
      mapped: [{ range: "10.0.0.5", ip: "10.0.0.5", device: { id: "sw", hostname: "web-srv" }, deviceCount: null, network: net }],
      realservers: [] },
    { id: "t2", name: "cams", kind: "vip", vdom: "root", extip: "203.0.113.20", extipRange: "203.0.113.20", extintf: "wan1",
      protocol: null, portforward: false, extport: null, mappedport: null, comment: null,
      mapped: [{ range: "172.31.9.10", ip: "172.31.9.10", device: null, deviceCount: null, network: null }],
      realservers: [] },
    { id: "t3", name: "app-lb", kind: "virtual-server", vdom: "root", extip: "203.0.113.30", extipRange: "203.0.113.30", extintf: "wan2",
      protocol: null, portforward: false, extport: null, mappedport: null, serverType: "https", ldbMethod: "round-robin", comment: null,
      mapped: [],
      realservers: [
        { ip: "10.0.0.11", port: 443, status: "active", device: null, deviceCount: null, network: net },
        { ip: "10.0.0.12", port: 443, status: "disable", device: null, deviceCount: null, network: net },
      ] },
  ],
};

const translations = vi.fn(async (id: string) => (id === "fw" ? DATA : { translations: [] }));

beforeEach(() => {
  translations.mockClear();
  delete g.PolarisAssetDetail;
  document.body.innerHTML = '<div id="app"></div>';
  g.escapeHtml = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.formatBytes = (n: number) => n + " B";
  g.PolarisTabs = { showSnackbar: vi.fn(), attachSwipeToDismiss: vi.fn() };
  g.PolarisCharts = { lineChart: () => "<svg></svg>" };
  g.PolarisMobile = { user: () => ({ permissions: {} }) };
  g.mobileFormatDate = (s: any) => String(s ?? "");
  g.timeAgo = () => "12m ago";
  const known: Record<string, any> = {
    get: async (id: string) => ASSETS[id],
    systemInfo: async () => ({ hardwareSensors: [], interfaces: [] }),
    translations,
  };
  g.api = { assets: new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : async () => ({})) }) };
  loadSharedModules();
  new Function(SRC)();
});

const pageEl = () => document.querySelector("#asset-host .asset-page") as HTMLElement;
const text = () => (pageEl()?.textContent || "").replace(/\s+/g, " ");
async function open(id: string) { g.PolarisAssetDetail.open(id); await flush(); }
const viewsSheet = () => document.getElementById("asset-views-sheet");
const viewKeys = () => Array.from(viewsSheet()!.querySelectorAll("[data-view]")).map((b) => b.getAttribute("data-view"));
const realRows = () => Array.from(pageEl().querySelectorAll(".translation-real")) as HTMLElement[];
async function openPage() {
  await open("fw");
  document.getElementById("asset-views-btn")!.click();
  (viewsSheet()!.querySelector('[data-view="translations"]') as HTMLButtonElement).click();
  await flush();
}

describe("Translations in the Views menu", () => {
  it("is a row on a Fortinet firewall with translations, summarised", async () => {
    await open("fw");
    document.getElementById("asset-views-btn")!.click();
    expect(viewKeys()).toContain("translations");
    expect(viewsSheet()!.querySelector('[data-view="translations"]')!.textContent).toContain("2 VIPs · 1 virtual server");
  });

  it("is not a row when the gate has none, and never asked for on a switch", async () => {
    await open("fw2");
    document.getElementById("asset-views-btn")!.click();
    expect(viewKeys()).not.toContain("translations");
    await open("sw");
    expect(translations).not.toHaveBeenCalledWith("sw");
  });
});

describe("the Translations page", () => {
  it("draws each translation with its addresses and lookups, from the gate's copy", async () => {
    await openPage();
    expect(pageEl().dataset.page).toBe("translations");
    expect(translations).toHaveBeenCalledTimes(1);
    const t = text();
    expect(t).toContain("203.0.113.10:443");
    expect(t).toContain("10.0.0.5:8443");
    expect(t).toContain("VIP · port forward · TCP");
    expect(t).toContain("web-srv");
    expect(t).toContain("10.0.0.0/24");
    expect(t).toContain("Not in IP management");
    expect(t).toContain("Virtual server · https · round-robin");
    expect(t).toContain("from FortiManager");
  });

  it("keeps the real servers behind a toggle, closed at first", async () => {
    await openPage();
    expect(realRows().every((r) => r.style.display === "none")).toBe(true);
    (pageEl().querySelector(".translation-toggle") as HTMLButtonElement).click();
    expect(realRows().every((r) => r.style.display === "")).toBe(true);
    expect(text()).toContain("disabled");
  });

  it("filters, and opens a pool the filter matched", async () => {
    await openPage();
    const box = pageEl().querySelector("#translations-filter") as HTMLInputElement;
    box.value = "10.0.0.12";
    box.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 200));
    expect(text()).not.toContain("web-nat");
    expect(text()).toContain("app-lb");
    expect(realRows().every((r) => r.style.display === "")).toBe(true);
  });
});
