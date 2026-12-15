/**
 * tests/unit/assetStorageSectionDom.test.ts — the asset-details System tab's
 * Storage section gate (public/js/assets.js).
 *
 * A FortiSwitch collecting flash usage over SNMP had no Storage section at all.
 * Three things stacked up, and this file pins the two that were decided in the
 * browser:
 *
 *  - **The section is always in the DOM.** It used to be omitted whenever the
 *    interfaces stream *looked like* REST API, judged from the per-asset
 *    `interfacesPolling` column — null on almost every asset, in which case the
 *    old code guessed `rest_api` for anything an FMG or FortiGate discovered.
 *    So an integration- or class-tier SNMP override (the documented way to
 *    enable direct switch polling) still hid it, and there was no element for
 *    the effective-settings post-pass to correct once the real value landed.
 *  - **`storagePolling` is the sole authority, and the copy has to say so.**
 *    Every server path drops the rows the interfaces walk produced unless the
 *    STORAGE stream asked for that transport, so "switch Interfaces to SNMP" —
 *    the setting that reveals every other section of this tab — collects
 *    nothing. An empty state that sent an operator to the wrong control would
 *    be worse than the silent omission it replaced.
 *  - **"Nothing yet" and "nothing ever" are different states.** The first is a
 *    device that will report on its next scrape; the second is a stream that is
 *    switched off. Rendering both as "No storage data yet" reads as a device
 *    with no disks.
 *
 * assets.js is a ~20k-line browser script with no module boundary, so the
 * functions under test are sliced out by name and eval'd with the app-shell
 * globals stubbed — the approach of tests/unit/hwSensorTableScroll.test.ts.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach } from "vitest";
import { loadSharedModules } from "./_sharedModules.js";
import { assetsSource } from "./_assetsSource.js";

// assets.js / the mobile files read PolarisChartShared + PolarisAssetShared,
// which their pages load first (public/js/chart-shared.js, asset-shared.js).
loadSharedModules();

const g = globalThis as Record<string, any>;

const assetsSrc = assetsSource();
const assetsLines = assetsSrc.split(/\r?\n/);

/** Slice a top-level `function NAME(...) {` … `}` block out of assets.js. */
function fnSrc(name: string): string {
  const start = assetsLines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`assets.js: function ${name} not found`);
  const end = assetsLines.findIndex((l, i) => i > start && l === "}");
  if (end < 0) throw new Error(`assets.js: no end of function ${name}`);
  return assetsLines.slice(start, end + 1).join("\n");
}

/** The delivering-method list comes from the file so the test can't drift. */
function varSrc(name: string): string {
  const line = assetsLines.find((l) => l.startsWith(`var ${name} =`));
  if (!line) throw new Error(`assets.js: ${name} not found`);
  return line;
}

const FN_NAMES = [
  "_storageStreamDelivers", "_streamSwitchedOff", "_showSystemSection", "_renderStorageTable", "_storageDetailsFor", "_storageHealthCell", "_setStorageDetailsFromVirtualization",
  "_poolLayoutsHTML", "_poolMemberUnhealthy", "_poolScanText", "_isWorkloadPlatform",
  "_storageMonToggleHTML", "_storageMonSet", "_ifaceMonIsOn", "_rowMonToggleMenuItem",
];
const SRC = varSrc("_STORAGE_DELIVERING_METHODS") + "\n" +
  varSrc("_STORAGE_MON_TITLE_ON") + "\n" + varSrc("_STORAGE_MON_TITLE_OFF") + "\n" +
  varSrc("_assetStorageDetails") + "\n" +
  FN_NAMES.map(fnSrc).join("\n") + "\n" +
  "globalThis._STORAGE_DELIVERING_METHODS = _STORAGE_DELIVERING_METHODS;\n" +
  FN_NAMES.map((n) => `globalThis.${n} = ${n};`).join("\n");

/** Resolved per-stream methods, as /effective-monitor-settings would report. */
function withStreams(streams: Record<string, string | null>) {
  g._resolvedStreamPolling = (_asset: any, stream: string) => streams[stream] ?? null;
}

function render(storage: any[] | undefined, asset?: any) {
  document.body.innerHTML = '<div data-shot-section="storage" id="sec"><div id="storage"></div></div>';
  const el = document.getElementById("storage")!;
  g._renderStorageTable(el, { storage, monitoredStorage: [] }, asset || { id: "A1", assetType: "switch" });
  return el;
}

beforeEach(() => {
  g.escapeHtml = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  g.canManageAssets = () => true;
  g._fmtBytes = (n: number) => String(n);
  g._storagePctCell = (p: number | null) => `<span>${p == null ? "—" : Math.round(p)}</span>`;
  g._assetTableTypeKey = () => "asset-storage";
  g.timeAgo = () => "2 days ago";
  g.applyTableLayout = undefined;
  g._POLLING_LABELS = { snmp: "SNMP", rest_api: "REST API", disabled: "Disabled", agent: "Polaris Agent", vcenter: "vCenter" };
  g._notAvailableViaPollingHTML = (label: string, method: string, desc: string) =>
    `<div data-na="1" data-label="${label}" data-method="${method}">${desc}</div>`;
  eval(SRC);
});

describe("_storageStreamDelivers", () => {
  it("reads the STORAGE stream, not the interfaces stream", () => {
    // The trap: interfaces on SNMP is what reveals every other section of the
    // tab, and it collects storage rows the server then drops.
    withStreams({ storage: "disabled", interfaces: "snmp" });
    expect(g._storageStreamDelivers({ id: "A1" })).toBe(false);
    withStreams({ storage: "snmp", interfaces: "rest_api" });
    expect(g._storageStreamDelivers({ id: "A1" })).toBe(true);
  });

  it("accepts every transport that can carry storage", () => {
    for (const m of ["snmp", "ssh", "winrm", "agent", "vcenter"]) {
      withStreams({ storage: m });
      expect(g._storageStreamDelivers({ id: "A1" }), m).toBe(true);
    }
  });

  it("rejects the methods that carry no storage, and an unresolved stream", () => {
    for (const m of ["disabled", "icmp", "rest_api", "fortimanager"]) {
      withStreams({ storage: m });
      expect(g._storageStreamDelivers({ id: "A1" }), m).toBe(false);
    }
    withStreams({ storage: null });
    expect(g._storageStreamDelivers({ id: "A1" })).toBe(false);
  });
});

const sectionShown = () => document.getElementById("sec")!.style.display !== "none";

describe("_renderStorageTable empty states", () => {
  it("hides the section when the Storage stream is switched off and nothing was collected", () => {
    // A PDU with Interfaces on SNMP and Storage off drew an "is switched off"
    // card under a chip naming the Interfaces stream's method (2026-11-11).
    withStreams({ storage: "disabled", interfaces: "snmp" });
    const el = render([]);
    expect(sectionShown()).toBe(false);
    expect(el.innerHTML).toBe("");
  });

  it("hides it when no method resolves for Storage at all", () => {
    withStreams({ storage: null });
    render([]);
    expect(sectionShown()).toBe(false);
  });

  it("brings the section back when the effective-settings re-render resolves a method", () => {
    // The sync render sees only the per-asset column; a class- or
    // integration-tier SNMP arrives with the post-pass, into the same element.
    withStreams({ storage: "disabled" });
    const el = render([]);
    expect(sectionShown()).toBe(false);
    withStreams({ storage: "snmp" });
    g._renderStorageTable(el, { storage: [], monitoredStorage: [] }, { id: "A1", assetType: "switch" });
    expect(sectionShown()).toBe(true);
    expect(el.textContent).toContain("No storage data yet");
  });

  it("names a real-but-non-delivering method, pointing at the Storage stream", () => {
    // The description must point at Storage and must NOT tell the operator that
    // setting Interfaces to SNMP is enough — the bug the 2026-08 state replaced.
    withStreams({ storage: "rest_api", interfaces: "rest_api" });
    const box = render([]).querySelector("[data-na]")!;
    expect(sectionShown()).toBe(true);
    expect(box.getAttribute("data-label")).toBe("Storage");
    expect(box.getAttribute("data-method")).toBe("REST API");
    expect(box.innerHTML).toContain("<strong>Storage</strong>");
    expect(box.innerHTML).toContain("<strong>SNMP</strong>");
  });

  it("a delivering stream with no rows yet is pending, not unavailable", () => {
    withStreams({ storage: "snmp" });
    const el = render([]);
    expect(el.querySelector("[data-na]")).toBeNull();
    expect(el.textContent).toContain("No storage data yet");
  });

  it("renders the table once rows arrive, whatever the resolved method says", () => {
    withStreams({ storage: "disabled", interfaces: "rest_api" });
    const el = render([{ mountPath: "flash", usedBytes: 400, totalBytes: 1000 }]);
    expect(sectionShown()).toBe(true);
    expect(el.querySelector("[data-na]")).toBeNull();
    expect(el.querySelector("table")).not.toBeNull();
    expect(el.textContent).toContain("flash");
  });
});

describe("the Monitored / Unmonitored buttons", () => {
  function renderWith(monitoredStorage: string[]) {
    withStreams({ storage: "snmp" });
    document.body.innerHTML = '<div data-shot-section="storage" id="sec"><div id="storage"></div></div>';
    const el = document.getElementById("storage")!;
    const rows = [{ mountPath: "/", usedBytes: 1, totalBytes: 2 }, { mountPath: "/data", usedBytes: 1, totalBytes: 2 }];
    g._renderStorageTable(el, { storage: rows, monitoredStorage }, { id: "A1", assetType: "server" });
    return el;
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("draws a button per volume instead of a checkbox", () => {
    const el = renderWith(["/"]);
    expect(el.querySelector('input[type="checkbox"]')).toBeNull();
    const btns = Array.from(el.querySelectorAll(".asset-storage-toggle")) as HTMLButtonElement[];
    expect(btns.map((b) => b.textContent)).toEqual(["Monitored", "Unmonitored"]);
    expect(btns.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    expect(el.querySelector("#storage-poll-all")!.textContent).toBe("Monitor all");
  });

  it("a row button writes monitoredStorage and flips its label", async () => {
    const calls: any[] = [];
    g.api = { assets: { update: async (id: string, patch: any) => { calls.push([id, patch]); } } };
    g.showToast = () => {};
    const el = renderWith(["/"]);
    (el.querySelectorAll(".asset-storage-toggle")[1] as HTMLButtonElement).click();
    await tick();
    expect(calls).toEqual([["A1", { monitoredStorage: ["/", "/data"] }]]);
    expect(el.querySelectorAll(".asset-storage-toggle")[1].textContent).toBe("Monitored");
    expect(el.querySelector("#storage-poll-all")!.textContent).toBe("Unmonitor all");
  });

  it("the header button monitors every volume, then unmonitors them", async () => {
    const calls: any[] = [];
    g.api = { assets: { update: async (id: string, patch: any) => { calls.push(patch); } } };
    g.showToast = () => {};
    const el = renderWith([]);
    const all = el.querySelector("#storage-poll-all") as HTMLButtonElement;
    all.click();
    await tick();
    expect(calls[0]).toEqual({ monitoredStorage: ["/", "/data"] });
    expect(all.textContent).toBe("Unmonitor all");
    all.click();
    await tick();
    expect(calls[1]).toEqual({ monitoredStorage: [] });
    expect(Array.from(el.querySelectorAll(".asset-storage-toggle")).map((b) => b.textContent)).toEqual(["Unmonitored", "Unmonitored"]);
  });

  it("is read-only without asset write access", () => {
    g.canManageAssets = () => false;
    const el = renderWith(["/"]);
    expect((el.querySelector("#storage-poll-all") as HTMLButtonElement).disabled).toBe(true);
    expect(Array.from(el.querySelectorAll(".asset-storage-toggle")).every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });
});

// Row gestures (app-modals.js): a row marked data-row-menu-row replays a
// double click / right click on its [data-row-menu] name, whose handler hands
// showRowMenu an Open primary item plus Monitor / Unmonitor.
describe("the row menu", () => {
  let menuCalls: { anchor: Element; items: any[] }[];
  let opened: string | null;
  function renderWith(monitoredStorage: string[]) {
    withStreams({ storage: "snmp" });
    document.body.innerHTML = '<div data-shot-section="storage" id="sec"><div id="storage"></div></div>';
    const el = document.getElementById("storage")!;
    const rows = [{ mountPath: "/", usedBytes: 1, totalBytes: 2 }, { mountPath: "/data", usedBytes: 1, totalBytes: 2 }];
    g._renderStorageTable(el, { storage: rows, monitoredStorage }, { id: "A1", assetType: "server" });
    return el;
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));
  beforeEach(() => {
    menuCalls = [];
    opened = null;
    g.showRowMenu = (anchor: Element, items: any[]) => { menuCalls.push({ anchor, items }); };
    g.openStorageDetailPanel = (_a: any, mount: string) => { opened = mount; };
    g.showToast = () => {};
  });

  it("marks each row and its mount name for the row gestures", () => {
    const el = renderWith([]);
    const trs = Array.from(el.querySelectorAll("tbody tr"));
    expect(trs.every((tr) => tr.hasAttribute("data-row-menu-row"))).toBe(true);
    expect(trs.every((tr) => tr.querySelector(".asset-storage-link[data-row-menu]"))).toBe(true);
  });

  it("offers Open volume (primary) and the row's Monitor / Unmonitor", () => {
    const el = renderWith(["/"]);
    (el.querySelectorAll(".asset-storage-link")[0] as HTMLElement).click();
    (el.querySelectorAll(".asset-storage-link")[1] as HTMLElement).click();
    expect(menuCalls[0].items.map((i) => i.label)).toEqual(["Open volume", "Unmonitor"]);
    expect(menuCalls[0].items[0].primary).toBe(true);
    expect(menuCalls[1].items.map((i) => i.label)).toEqual(["Open volume", "Monitor"]);
    menuCalls[1].items[0].onSelect();
    expect(opened).toBe("/data");
  });

  it("Monitor presses the row's switch, which writes monitoredStorage", async () => {
    const calls: any[] = [];
    g.api = { assets: { update: async (_id: string, patch: any) => { calls.push(patch); } } };
    const el = renderWith([]);
    (el.querySelectorAll(".asset-storage-link")[1] as HTMLElement).click();
    menuCalls[0].items[1].onSelect();
    await tick();
    expect(calls).toEqual([{ monitoredStorage: ["/data"] }]);
    expect(el.querySelectorAll(".asset-storage-toggle")[1].textContent).toBe("Monitored");
  });

  it("greys Monitor out without asset write access", () => {
    g.canManageAssets = () => false;
    const el = renderWith([]);
    (el.querySelectorAll(".asset-storage-link")[0] as HTMLElement).click();
    expect(menuCalls[0].items[1].disabled).toBe(true);
  });
});

describe("a hypervisor's volumes", () => {
  const headers = (el: HTMLElement) => Array.from(el.querySelectorAll("th")).map((t) => t.textContent);

  it("adds a vCenter datastore's type, backing and provisioned size, and flags one inaccessible", () => {
    withStreams({ storage: "vcenter" });
    g._setStorageDetailsFromVirtualization("H1", {
      virtualization: { role: "host" },
      datastores: [{ name: "ds-1", dsType: "VMFS", backingLabel: "array-A", provisionedBytes: "900", accessible: false }],
    });
    const el = render([{ mountPath: "ds-1", usedBytes: 400, totalBytes: 1000 }], { id: "H1", assetType: "hypervisor" });
    expect(headers(el)).toEqual(["Monitor all", "Mount", "Type", "Backing", "Provisioned", "Used", "Total", "Used %"]);
    expect(el.textContent).toContain("VMFS");
    expect(el.textContent).toContain("array-A");
    expect(el.textContent).toContain("(inaccessible)");
  });

  it("adds an Unraid / TrueNAS pool's kind and health, and no column nobody filled", () => {
    withStreams({ storage: "truenas" });
    g._setStorageDetailsFromVirtualization("H2", {
      virtualization: { role: "host", platform: "truenas", pools: [{ name: "tank", kind: "zfs", health: "DEGRADED" }] },
    });
    const el = render([{ mountPath: "tank", usedBytes: 1, totalBytes: 2 }], { id: "H2", assetType: "hypervisor" });
    expect(headers(el)).toEqual(["Monitor all", "Mount", "Type", "Health", "Used", "Total", "Used %"]);
    expect(el.textContent).toContain("DEGRADED");
  });

  const disk = (name: string, over: Record<string, unknown> = {}) => ({
    name, device: null, serial: null, model: null, health: "ONLINE", sizeBytes: 100,
    readErrors: 0, writeErrors: 0, checksumErrors: 0, errors: null, temperatureC: 35, filesystem: null, mediaType: "HDD", smart: null, ...over,
  });

  it("lays a ZFS pool out by vdev, and opens it when a disk is erroring", () => {
    withStreams({ storage: "truenas" });
    g._setStorageDetailsFromVirtualization("H3", {
      virtualization: { role: "host", platform: "truenas", pools: [{
        name: "tank", kind: "zfs", health: "DEGRADED", filesystem: "zfs", healthDetail: "One or more devices has experienced an error",
        scan: { kind: "scrub", state: "finished", at: "2026-10-01T00:00:00Z", percent: null, errors: 0 },
        groups: [{ role: "data", layout: "raidz1", name: "raidz1-0", health: "DEGRADED", members: [disk("sda"), disk("sdb", { checksumErrors: 4, health: "DEGRADED" })] }],
      }] },
    });
    const el = render([{ mountPath: "tank", usedBytes: 1, totalBytes: 2 }], { id: "H3", assetType: "hypervisor" });
    const block = el.querySelector("details")!;
    expect(block.hasAttribute("open")).toBe(true);
    expect(block.textContent).toContain("Data · raidz1");
    expect(block.textContent).toContain("Scrub: finished 2 days ago, 0 errors");
    expect(block.textContent).toContain("0 / 0 / 4");
    expect(block.textContent).toContain("One or more devices");
  });

  it("lays Unraid's array out as parity + data with each disk's filesystem, closed when healthy", () => {
    withStreams({ storage: "unraid" });
    g._setStorageDetailsFromVirtualization("H4", {
      virtualization: { role: "host", platform: "unraid", pools: [{
        name: "array", kind: "array", health: "STARTED", filesystem: "unraid-array (xfs)",
        scan: { kind: "parity-check", state: "ok", at: "2026-10-01T00:00:00Z", percent: null, errors: 0 },
        groups: [
          { role: "parity", layout: null, name: null, health: null, members: [disk("parity", { health: "DISK_OK", readErrors: null, writeErrors: null, checksumErrors: null, errors: 0, smart: "OK" })] },
          { role: "data", layout: null, name: null, health: null, members: [disk("disk1", { health: "DISK_OK", readErrors: null, writeErrors: null, checksumErrors: null, errors: 0, filesystem: "xfs", smart: "OK" })] },
        ],
      }] },
    });
    const el = render([{ mountPath: "array", usedBytes: 1, totalBytes: 2 }], { id: "H4", assetType: "hypervisor" });
    const block = el.querySelector("details")!;
    expect(block.hasAttribute("open")).toBe(false);
    expect(Array.from(block.querySelectorAll("th")).map((t) => t.textContent)).toEqual(
      ["Group", "Device", "Health", "Errors", "SMART", "Filesystem", "Size", "Temp", "Model / Serial"],
    );
    expect(block.textContent).toContain("Unraid array (xfs)");
    expect(block.textContent).toContain("Parity check: ok");
  });

  it("never applies one host's details to another asset", () => {
    withStreams({ storage: "vcenter" });
    g._setStorageDetailsFromVirtualization("H1", { virtualization: { role: "host" }, datastores: [{ name: "ds-1", dsType: "VMFS" }] });
    const el = render([{ mountPath: "ds-1", usedBytes: 1, totalBytes: 2 }], { id: "OTHER", assetType: "hypervisor" });
    expect(headers(el)).toEqual(["Monitor all", "Mount", "Used", "Total", "Used %"]);
  });
});
