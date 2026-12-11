/**
 * tests/unit/firmwareRepositoryAssetListFlow.test.ts — Server Settings →
 * Repository: clicking a node's asset count opens the device-list slide-in,
 * and clicking a device opens its asset details (business rule 87).
 *
 * Driven through the tab's own wiring, not the pure renderers: the count sits
 * INSIDE the node header, so what is pinned is that the click reaches the list
 * without folding the node, that each node level asks the server for exactly
 * its own scope — the "(no model)" node included, which an empty `model` would
 * silently widen to the whole device type — and that a row hands off to
 * PolarisPanels.openAsset with the asset's id.
 *
 * The list is a standard table (2026-12-10): TableSF column filters, a pager,
 * hidden cb-col selection, and a row menu — Open, plus Upgrade now / Schedule
 * upgrade over the row or, on a right click inside a selection, over all of
 * it (business rule 122(i), firmware-split-booking.js).
 *
 * @vitest-environment node
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { SLIDEOVER_BUILDER } from "./_appShellStubs.js";

const eff = { credentialName: "FortiSwitch HTTP", scope: "assetType" };
function tree() {
  return { manufacturers: [{ name: "Fortinet", assetCount: 5, binding: null, effectiveBinding: null, assetTypes: [
    { assetType: "switch", label: "Switch", engine: "fortiswitch-https", assetCount: 5, binding: null, effectiveBinding: eff, models: [
      { model: "", assetCount: 2, orphaned: false, images: [], binding: null, effectiveBinding: eff },
      { model: "FortiSwitch S108FF", assetCount: 3, orphaned: false, images: [], binding: null, effectiveBinding: eff },
    ] },
  ] }] };
}

const assets = {
  total: 2, limit: 2000,
  assets: [
    { id: "a1", hostname: "SW-1", ipAddress: "10.0.0.1", assetType: "switch", model: "FortiSwitch S108FF", serialNumber: "S108FFTF1", osVersion: "7.4.3 build0542", status: "active", monitored: true, monitorStatus: "up", firmwareVsPrimary: "older", gateName: "FG-BNA" },
    { id: "a2", hostname: "SW-2", ipAddress: "10.0.0.2", assetType: "switch", model: "FortiSwitch S108FF", serialNumber: "S108FFTF2", osVersion: "7.6.8 build1164", status: "active", monitored: false, monitorStatus: null, firmwareVsPrimary: "current", gateName: null },
  ],
};

type MenuItem = { label?: string; heading?: string; separator?: boolean; primary?: boolean; onSelect?: () => void };

async function boot(opts: { canWrite?: boolean; runs?: Array<Record<string, unknown>> } = {}) {
  const runs = opts.runs ?? [];
  const win = new Window({ url: "https://polaris.test/server-settings.html" });
  const calls: Array<Record<string, string>> = [];
  const opened: string[] = [];
  const menus: MenuItem[][] = [];
  const split: Array<{ ids: string[]; when: string }> = [];
  const pager: Array<{ total: number; size: number; page: number }> = [];
  // showRowMenu's contract, small: a plain click runs the primary item, a
  // right click (rowMenuGesture non-null) shows the menu — recorded here.
  const gesture = { at: null as null | { x: number; y: number } };
  Object.assign(win as unknown as Record<string, unknown>, {
    formatBytes: (n: number) => n + " B",
    timeAgo: () => "2 days ago",
    escapeHtml: (x: unknown) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string)),
    showToast: () => {},
    calloutHTML: () => "",
    permAtLeast: (key: string, level: string) => !(key === "assets" && level === "write" && opts.canWrite === false),
    isAdmin: () => true,
    requestAnimationFrame: (fn: () => void) => fn(),
    PolarisPanels: { openAsset: (id: string) => opened.push(id) },
    PolarisFirmwareSplit: { open: (ids: string[], o: { when: string }) => split.push({ ids, when: o.when }) },
    rowMenuGesture: () => gesture.at,
    showRowMenu: (_a: unknown, items: MenuItem[]) => {
      menus.push(items);
      if (!gesture.at) { const p = items.find((i) => i.primary); if (p && p.onSelect) p.onSelect(); }
    },
    renderPageControls: (_id: string, total: number, size: number, page: number) => pager.push({ total, size, page }),
    api: { serverSettings: {
      getFirmwareTree: async () => tree(),
      listFirmwareRuns: async () => ({ runs }),
      listFirmwareNodeAssets: async (p: Record<string, string>) => { calls.push(p); return assets; },
    } },
  });
  win.document.body.innerHTML = '<div id="tab-firmware"></div>';
  (win as unknown as { eval: (s: string) => void }).eval(SLIDEOVER_BUILDER + "\n" +
    readFileSync(resolve(__dirname, "../../public/js/table-sf.js"), "utf8") + "\nwindow.TableSF = TableSF;\n" +
    readFileSync(resolve(__dirname, "../../public/js/server-settings-firmware.js"), "utf8"));
  const tab = (win as unknown as { PolarisFirmwareTab: { load: () => Promise<void>; nodeKey: (...p: string[]) => string; _setState: (s: unknown) => void } }).PolarisFirmwareTab;
  await tab.load();
  const doc = win.document as unknown as Document;
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const countOf = (key: string) => doc.querySelector(`.fw-node[data-fw-key="${key}"] > .fw-node-header .fw-asset-count`) as HTMLElement;
  const rowIds = () => Array.from(doc.querySelectorAll("#fw-assets-body tr[data-asset-id]")).map((r) => r.getAttribute("data-asset-id"));
  const select = (id: string) => {
    const cb = doc.querySelector(`#fw-assets-body .fw-asset-sel[data-id="${id}"]`) as HTMLInputElement;
    cb.checked = true;
    cb.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event("change", { bubbles: true }));
  };
  const nameOf = (id: string) => doc.querySelector(`#fw-assets-body .fw-asset-open[data-id="${id}"]`) as HTMLElement;
  return { win, tab, doc, calls, opened, settle, countOf, menus, split, pager, gesture, rowIds, select, nameOf };
}

describe("asset count → device list → asset details", () => {
  it("asks each node for its own scope, and the (no model) node with noModel, never an empty model", async () => {
    const { tab, calls, settle, countOf } = await boot();
    countOf(tab.nodeKey("Fortinet")).click();
    await settle();
    countOf(tab.nodeKey("Fortinet", "switch")).click();
    await settle();
    countOf(tab.nodeKey("Fortinet", "switch", "FortiSwitch S108FF")).click();
    await settle();
    countOf(tab.nodeKey("Fortinet", "switch", "")).click();
    await settle();
    expect(calls).toEqual([
      { manufacturer: "Fortinet" },
      { manufacturer: "Fortinet", assetType: "switch" },
      { manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF" },
      { manufacturer: "Fortinet", assetType: "switch", noModel: "1" },
    ]);
  });

  it("opens the slide-in without folding the node, titled with the scope, listing the devices with their standing and FortiGate", async () => {
    const { tab, doc, settle, countOf, rowIds } = await boot();
    const typeKey = tab.nodeKey("Fortinet", "switch");
    const caretBefore = doc.querySelector(`.fw-node[data-fw-key="${typeKey}"] > .fw-node-header .fw-node-caret`)!.textContent;
    countOf(typeKey).click();
    await settle();
    expect(doc.querySelector(`.fw-node[data-fw-key="${typeKey}"] > .fw-node-header .fw-node-caret`)!.textContent).toBe(caretBefore);
    expect(doc.getElementById("fw-assets-overlay")!.classList.contains("open")).toBe(true);
    expect(doc.getElementById("fw-assets-title")!.textContent).toBe("Fortinet › Switch");
    expect(doc.getElementById("fw-assets-meta")!.textContent).toBe("2 devices · 1 behind the primary image");
    expect(rowIds()).toEqual(["a1", "a2"]);
    const rows = Array.from(doc.querySelectorAll("#fw-assets-body tr[data-asset-id]"));
    expect(rows[0]!.hasAttribute("data-row-menu-row")).toBe(true);
    expect(rows[0]!.textContent).toContain("Behind primary");
    expect(rows[0]!.textContent).toContain("FG-BNA");
    expect(rows[1]!.textContent).toContain("Current");
    expect(rows[1]!.textContent).toContain("not monitored");
    // No filter box and no selection bar: the columns filter, the row menu acts.
    expect(doc.getElementById("fw-assets-filter")).toBeNull();
    expect(doc.querySelector("#fw-assets-panel .bulk-bar")).toBeNull();
    expect(doc.querySelector("#fw-assets-bar .sf-clear-btn")!.textContent).toBe("Clear Filters");
  });

  it("a click on a device's name opens its details through PolarisPanels", async () => {
    const { tab, opened, settle, countOf, nameOf } = await boot();
    countOf(tab.nodeKey("Fortinet", "switch", "FortiSwitch S108FF")).click();
    await settle();
    nameOf("a2").click();
    nameOf("a1").click();
    expect(opened).toEqual(["a2", "a1"]);
  });

  it("the row menu is Open, then Upgrade now / Schedule upgrade for that row", async () => {
    const { tab, settle, countOf, nameOf, menus, split, gesture, opened } = await boot();
    countOf(tab.nodeKey("Fortinet", "switch")).click();
    await settle();
    gesture.at = { x: 5, y: 5 };
    nameOf("a1").click();
    const items = menus[0]!;
    expect(items.map((i) => i.label ?? (i.separator ? "—" : i.heading))).toEqual(["Open", "—", "Upgrade now", "Schedule upgrade"]);
    expect(items[0]!.primary).toBe(true);
    items[2]!.onSelect!();
    items[3]!.onSelect!();
    items[0]!.onSelect!();
    expect(split).toEqual([{ ids: ["a1"], when: "now" }, { ids: ["a1"], when: "at" }]);
    expect(opened).toEqual(["a1"]);
  });

  it("a right click inside a selection is the selection's menu, and the selection survives a redraw", async () => {
    const { win, tab, settle, countOf, nameOf, menus, split, gesture, select, pager, doc, rowIds } = await boot();
    (win as unknown as { localStorage: Storage }).localStorage.setItem("polaris.fwassets.pageSize", "15");
    countOf(tab.nodeKey("Fortinet", "switch")).click();
    await settle();
    select("a1");
    select("a2");
    gesture.at = { x: 5, y: 5 };
    nameOf("a2").click();
    const items = menus[0]!;
    expect(items.map((i) => i.label ?? (i.separator ? "—" : i.heading))).toEqual(["2 selected", "Open SW-2", "—", "Upgrade now", "Schedule upgrade"]);
    items[3]!.onSelect!();
    expect(split).toEqual([{ ids: ["a1", "a2"], when: "now" }]);
    // A redraw (here: a new page size) keeps the picks, box and row class both.
    const size = doc.getElementById("fw-assets-size") as HTMLSelectElement;
    size.value = "25";
    size.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event("change", { bubbles: true }));
    expect(pager.at(-1)).toEqual({ total: 2, size: 25, page: 1 });
    expect(rowIds()).toEqual(["a1", "a2"]);
    expect(doc.querySelectorAll("#fw-assets-body .fw-asset-sel:checked").length).toBe(2);
    expect(doc.querySelectorAll("#fw-assets-body tr.selected").length).toBe(2);
  });

  it("without assets:write the menu is Open alone", async () => {
    const { tab, settle, countOf, nameOf, menus, gesture } = await boot({ canWrite: false });
    countOf(tab.nodeKey("Fortinet", "switch")).click();
    await settle();
    gesture.at = { x: 5, y: 5 };
    nameOf("a1").click();
    expect(menus[0]!.map((i) => i.label)).toEqual(["Open"]);
  });

  it("the page size is the stored one, and pages the rows", async () => {
    const { win, tab, settle, countOf, pager, rowIds } = await boot();
    (win as unknown as { localStorage: Storage }).localStorage.setItem("polaris.fwassets.pageSize", "15");
    countOf(tab.nodeKey("Fortinet", "switch")).click();
    await settle();
    expect((win.document.getElementById("fw-assets-size") as unknown as HTMLSelectElement).value).toBe("15");
    expect(pager.at(-1)).toEqual({ total: 2, size: 15, page: 1 });
    expect(rowIds()).toEqual(["a1", "a2"]);
  });

  it("a failed load shows the server's message as text", async () => {
    const { tab, doc, settle, countOf, win } = await boot();
    (win as unknown as { api: { serverSettings: Record<string, unknown> } }).api.serverSettings.listFirmwareNodeAssets = async () => { throw new Error('<b id="inj">nope</b>'); };
    countOf(tab.nodeKey("Fortinet", "switch")).click();
    await settle();
    const body = doc.getElementById("fw-assets-body")!;
    expect(body.querySelector("#inj")).toBeNull();
    expect(body.querySelector(".empty-state")!.textContent).toBe('<b id="inj">nope</b>');
  });

  it("a column filter narrows the rows, and Clear Filters brings them back", async () => {
    const { win, tab, doc, settle, countOf, rowIds } = await boot();
    countOf(tab.nodeKey("Fortinet", "switch")).click();
    await settle();
    const th = doc.querySelector('#fw-assets-table th[data-sf-key="ipAddress"]')!;
    const f = th.querySelector("input.sf-filter") as HTMLInputElement;
    f.value = "10.0.0.2";
    f.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 260));
    expect(rowIds()).toEqual(["a2"]);
    const clear = doc.querySelector("#fw-assets-bar .sf-clear-btn") as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
    clear.click();
    expect(rowIds()).toEqual(["a1", "a2"]);
  });
});

describe("Recent Upgrades → row gestures", () => {
  const run = { id: "r1", assetId: "a1", asset: { hostname: "SW-1" }, fromVersion: "7.4.3", toVersion: "7.6.8", status: "succeeded", stage: null, startedBy: "admin", startedAt: "2026-12-01T00:00:00Z", error: null };

  it("marks the row for the standard gestures and has no View log button", async () => {
    const { doc } = await boot({ runs: [run] });
    expect(doc.body.textContent).toContain("Recent Upgrades");
    const row = doc.querySelector("tr[data-row-menu-row][data-run-id=\"r1\"]") as HTMLElement;
    expect(row).not.toBeNull();
    expect((row.querySelector(".row-menu-trigger.fw-run-open") as HTMLElement).textContent).toBe("SW-1");
    expect(doc.querySelector(".fw-run-view")).toBeNull();
  });

  it("a right click shows only View log, Open asset and Add notes", async () => {
    const { doc, menus, gesture, opened } = await boot({ runs: [run] });
    const name = doc.querySelector(".fw-run-open") as HTMLElement;
    gesture.at = { x: 5, y: 5 };
    name.click();
    gesture.at = null;
    const items = menus[menus.length - 1];
    expect(items.map((i) => i.label)).toEqual(["View log", "Open asset", "Add notes"]);
    expect(items[0].primary).toBe(true);
    items[1].onSelect!();
    expect(opened).toEqual(["a1"]);
  });

  it("drops Open asset and Add notes for a run with no asset, and Add notes without assets:write", async () => {
    const { tab } = await boot();
    const menu = (tab as unknown as { runRowMenuItems: (r: unknown, open: boolean, note: boolean) => MenuItem[] }).runRowMenuItems;
    expect(menu({ id: "r2", assetId: null }, true, true).map((i) => i.label)).toEqual(["View log"]);
    expect(menu({ id: "r1", assetId: "a1" }, true, false).map((i) => i.label)).toEqual(["View log", "Open asset"]);
  });

  it("Add notes asks for the text and posts it for the run's asset", async () => {
    const { win, doc, menus, gesture } = await boot({ runs: [run] });
    const posted: unknown[] = [];
    Object.assign(win as unknown as Record<string, unknown>, { showPrompt: async () => "Bench-tested OK." });
    ((win as unknown as { api: { assets?: unknown } }).api).assets = { addFirmwareRunNote: async (...a: unknown[]) => { posted.push(a); return { notes: "" }; } };
    gesture.at = { x: 5, y: 5 };
    (doc.querySelector(".fw-run-open") as HTMLElement).click();
    gesture.at = null;
    menus[menus.length - 1].find((i) => i.label === "Add notes")!.onSelect!();
    await new Promise((r) => setTimeout(r, 0));
    expect(posted).toEqual([["a1", "r1", "Bench-tested OK."]]);
  });

  it("says a failed or unverified run is still re-checked daily (rule 221)", async () => {
    const { doc } = await boot({ runs: [
      { ...run, id: "r3", status: "failed", recheckEndedAt: null },
      { ...run, id: "r4", status: "unverified", recheckEndedAt: "2026-12-05T00:00:00Z" },
      run,
    ] });
    const cell = (id: string) => (doc.querySelector(`tr[data-run-id="${id}"]`) as HTMLElement).textContent;
    expect(cell("r3")).toContain("re-checked daily");
    expect(cell("r4")).not.toContain("re-checked daily");
    expect(cell("r1")).not.toContain("re-checked daily");
  });
});
