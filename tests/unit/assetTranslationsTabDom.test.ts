/**
 * tests/unit/assetTranslationsTabDom.test.ts — the asset slide-over's
 * Translations tab (`_renderAssetTranslations` in public/js/assets-network.js,
 * business rule 215) against the real TableSF.
 *
 * Pins: the tab is drawn only for a gate with translations; a virtual
 * server's real servers nest under it and start collapsed; the toggle opens
 * them and remembers it; a mapped address no network holds reads "Not in IP
 * management"; Network is left out entirely without subnets:read; sorting
 * flattens the tree; the name's menu opens the device, then the network.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { loadSharedModules } from "./_sharedModules.js";
import { assetsSource } from "./_assetsSource.js";

loadSharedModules();

const g = globalThis as Record<string, any>;
const assetsLines = assetsSource().split(/\r?\n/);
const tableSfSrc = readFileSync(resolve(__dirname, "../../public/js/table-sf.js"), "utf8");

function fnSrc(name: string): string {
  const start = assetsLines.findIndex((l) => l.startsWith(`function ${name}(`) || l.startsWith(`async function ${name}(`));
  if (start < 0) throw new Error(`assets: function ${name} not found`);
  const end = assetsLines.findIndex((l, i) => i > start && l === "}");
  return assetsLines.slice(start, end + 1).join("\n");
}

const FNS = [
  "_translationsTabEligible", "_assetTranslationsTabHTML", "_translationTypeLabel", "_translationTypeDetail",
  "_translationEndpoint", "_translationRowMenuItems", "_renderAssetTranslations",
  "_treeElbow", "_distinctSorted", "_getCollapsedIfaces", "_setCollapsedIfaces",
];

const ASSET_ID = "FGT";
const net = { subnetId: "s-dmz", cidr: "10.0.0.0/24", name: "DMZ", vlan: null, gate: "FGT-A" };

function payload(withNetworks = true) {
  const n = (v: unknown) => (withNetworks ? v : undefined);
  return {
    collectedAt: new Date().toISOString(),
    networksIncluded: withNetworks,
    source: "fortimanager",
    translations: [
      { id: "t1", name: "web-nat", kind: "vip", vipType: "static-nat", vdom: "root", device: "FGT-A",
        extip: "203.0.113.10", extipRange: "203.0.113.10", extintf: "wan1", protocol: "tcp", portforward: true,
        extport: "443", mappedport: "8443", serverType: null, ldbMethod: null, comment: "portal",
        mapped: [{ range: "10.0.0.5", ip: "10.0.0.5", device: { id: "SRV", hostname: "web-srv" }, deviceCount: null, network: n(net) }],
        realservers: [], firstSeen: "", lastSeen: "" },
      { id: "t2", name: "cams", kind: "vip", vipType: "static-nat", vdom: "root", device: "FGT-A",
        extip: "203.0.113.20", extipRange: "203.0.113.20", extintf: "wan1", protocol: null, portforward: false,
        extport: null, mappedport: null, serverType: null, ldbMethod: null, comment: null,
        mapped: [{ range: "172.31.9.10", ip: "172.31.9.10", device: null, deviceCount: null, network: n(null) }],
        realservers: [], firstSeen: "", lastSeen: "" },
      { id: "t3", name: "app-lb", kind: "virtual-server", vipType: "server-load-balance", vdom: "root", device: "FGT-A",
        extip: "203.0.113.30", extipRange: "203.0.113.30", extintf: "wan2", protocol: null, portforward: false,
        extport: null, mappedport: null, serverType: "https", ldbMethod: "round-robin", comment: null,
        mapped: [],
        realservers: [
          { ip: "10.0.0.11", port: 443, status: "active", device: { id: "APP1", hostname: "app-01" }, deviceCount: null, network: n(net) },
          { ip: "10.0.0.12", port: 443, status: "disable", device: null, deviceCount: null, network: n(net) },
        ],
        firstSeen: "", lastSeen: "" },
    ],
  };
}

let win: Window;
let doc: Window["document"];
let openedAsset: string | null;
let openedNetwork: [string, any] | null;
let menuLabels: string[];

function setup(): void {
  win = new Window();
  doc = win.document;
  openedAsset = null;
  openedNetwork = null;
  g.window = win;
  g.document = doc;
  g.localStorage = (win as any).localStorage;
  g.MutationObserver = (win as any).MutationObserver;
  g.ResizeObserver = (win as any).ResizeObserver;
  g.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
  g.getComputedStyle = (el: Element) => (win as any).getComputedStyle(el);
  g.CSS = (win as any).CSS;
  g.currentUsername = "tester";
  g.escapeHtml = (s: unknown) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g._currentStateStripHTML = (o: { title: string; suffixHTML: string }) => `<div class="strip">${o.title} ${o.suffixHTML}</div>`;
  g._screenshotTableEl = () => {};
  g.applyTableLayout = undefined;
  g.openViewModal = (id: string) => { openedAsset = id; };
  g.PolarisPanels = { openNetwork: (id: string, o: unknown) => { openedNetwork = [id, o]; } };
  menuLabels = [];
  g.showRowMenu = (_a: unknown, items: { label: string; primary?: boolean; onSelect: () => void }[]) => {
    menuLabels = items.map((i) => i.label);
    const p = items.find((i) => i.primary);
    if (p) p.onSelect();
  };
  (0, eval)(tableSfSrc);
  g.PolarisPrefs = (win as any).PolarisPrefs;
  for (const f of FNS) (0, eval)(fnSrc(f));
}

function render(withNetworks = true): void {
  doc.body.innerHTML = g._assetTranslationsTabHTML(ASSET_ID);
  g._renderAssetTranslations(ASSET_ID, payload(withNetworks));
}

const rows = () => Array.from(doc.querySelectorAll(`#translations-tbody-${ASSET_ID} > tr`));
type Row = ReturnType<typeof rows>[number];
const visible = () => rows().filter((r: Row) => (r as any).style.display !== "none");
const nameOf = (tr: Row) => {
  const c = tr.querySelector("td")!.cloneNode(true) as Row;
  c.querySelectorAll("div, span[aria-hidden], button:not(.row-menu-trigger)").forEach((n) => n.remove());
  return c.textContent!.trim();
};
const click = (el: any) => el.dispatchEvent(new (win as any).Event("click", { bubbles: true, cancelable: true }));
const headers = () => Array.from(doc.querySelectorAll(`#translations-table-${ASSET_ID} th`)).map((th: any) => th.getAttribute("data-col-id"));

beforeEach(() => { setup(); });

describe("eligibility", () => {
  it("draws the tab only for a gate with translations", () => {
    expect(g._translationsTabEligible(null)).toBe(false);
    expect(g._translationsTabEligible({ translations: [] })).toBe(false);
    expect(g._translationsTabEligible(payload())).toBe(true);
  });
});

describe("default view", () => {
  beforeEach(() => render());

  it("counts VIPs and virtual servers in the strip", () => {
    expect(doc.querySelector(".strip")!.textContent).toContain("2 VIPs · 1 virtual server");
  });

  it("nests the real servers under their virtual server, collapsed", () => {
    expect(rows().map(nameOf)).toEqual(["web-nat", "cams", "app-lb", "10.0.0.11:443", "10.0.0.12:443"]);
    expect(visible().map(nameOf)).toEqual(["web-nat", "cams", "app-lb"]);
  });

  it("opens the pool on the toggle and remembers it", () => {
    click(doc.querySelector(".translation-expand-toggle"));
    expect(visible().map(nameOf)).toContain("10.0.0.12:443");
    render();
    expect(visible().map(nameOf)).toContain("10.0.0.11:443");
  });

  it("shows ports on a port forward and the type's second line", () => {
    const web = rows()[0];
    expect(web.textContent).toContain("203.0.113.10:443");
    expect(web.textContent).toContain("10.0.0.5:8443");
    expect(web.textContent).toContain("port forward");
    expect(rows()[1].textContent).toContain("static NAT");
    expect(rows()[2].textContent).toContain("https · round-robin");
  });

  it("marks an address no network holds", () => {
    expect(rows()[1].textContent).toContain("Not in IP management");
    expect(rows()[0].textContent).not.toContain("Not in IP management");
  });

  it("shows a disabled real server as disabled", () => {
    expect(rows()[4].textContent).toContain("disabled");
  });

  it("the name opens the device first, and lists the network too", () => {
    click(doc.querySelector('.asset-translation-menu[data-ti="0"]'));
    expect(menuLabels).toEqual(["Open device", "Open network 10.0.0.0/24"]);
    expect(openedAsset).toBe("SRV");
  });

  it("a real server with no device opens its network", () => {
    click(doc.querySelector('.asset-translation-menu[data-ti="2"][data-ri="1"]'));
    expect(openedNetwork).toEqual(["s-dmz", { focusIp: "10.0.0.12" }]);
  });

  it("a row with nothing to open has a plain-text name", () => {
    expect(rows()[1].querySelector(".asset-translation-menu")).toBeNull();
  });

  it("the network link opens the network at the address", () => {
    click(doc.querySelector(".translation-net-link"));
    expect(openedNetwork).toEqual(["s-dmz", { focusIp: "10.0.0.5" }]);
  });
});

describe("sorted", () => {
  it("flattens the tree, each real server naming its server", () => {
    render();
    click(doc.querySelector(`#translations-table-${ASSET_ID} th[data-sf-key="name"] .sf-header`));
    expect(visible()).toHaveLength(5);
    expect(rows().find((r) => nameOf(r) === "10.0.0.11:443")!.textContent).toContain("real server · app-lb");
  });
});

describe("without subnets:read", () => {
  it("leaves the Network column out entirely", () => {
    render(false);
    expect(headers()).not.toContain("network");
    expect(doc.body.textContent).not.toContain("Not in IP management");
  });
});
