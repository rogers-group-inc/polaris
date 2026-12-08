/**
 * tests/unit/mobileAssetStorage.test.ts — the asset sheet's Storage section,
 * and the rule that Hardware Sensors, Interfaces and Storage show only when
 * the device has some.
 *
 * Storage is a collapsible section between Interfaces and Discovery sources
 * (it was a "View Storage" button and a page of its own). Pinned here:
 *
 *   • ITS PLACE and its header summary ("2 arrays · 3 drives · 1 volume ·
 *     1 degraded"), painted from the asset row's pools and the storage
 *     stream's volumes.
 *   • A SERVER shows its volumes (the storage stream) with the desktop's
 *     75 / 90 % tones and a Poll 1m mark.
 *   • A HYPERVISOR (Unraid / TrueNAS / Proxmox host) shows its pools as
 *     arrays — a degraded one open, a healthy one collapsed — with each
 *     group's member drives; a pool's own storage row is not repeated as a
 *     volume.
 *   • A DRIVE opens its page (errors split R / W / C); a VOLUME its usage
 *     chart from storage-history. Back returns to the asset page exactly as
 *     it was left — nothing re-read.
 *   • NO DATA hides all three sections; a FAILED read shows all three, each
 *     saying so; a read that lands after the page was left still fills it.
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

const GB = 1024 ** 3;

const TANK = {
  name: "tank", kind: "zfs", filesystem: "zfs", health: "DEGRADED", totalBytes: 40 * GB, usedBytes: 28 * GB,
  healthDetail: "One or more devices are faulted.", scan: { kind: "scrub", state: "finished", at: "2026-10-24T00:00:00Z", percent: null, errors: 0 },
  groups: [{
    role: "data", layout: "raidz2", name: "raidz2-0", health: "DEGRADED",
    members: [
      { name: "sda", device: null, serial: "S1", model: "WD80", health: "ONLINE", sizeBytes: 8 * GB, readErrors: 0, writeErrors: 0, checksumErrors: 0, errors: null, temperatureC: 34, filesystem: null, mediaType: "HDD", smart: "OK" },
      { name: "sdc", device: null, serial: "S3", model: "WD80", health: "FAULTED", sizeBytes: 8 * GB, readErrors: 0, writeErrors: 14, checksumErrors: 3, errors: null, temperatureC: 41, filesystem: null, mediaType: "HDD", smart: "OK" },
    ],
  }],
};
const BOOT = {
  name: "boot-pool", kind: "zfs", filesystem: "zfs", health: "ONLINE", totalBytes: 232 * GB, usedBytes: 20 * GB,
  groups: [{ role: "data", layout: "mirror", name: "mirror-0", health: "ONLINE",
    members: [{ name: "nvme0n1", device: null, serial: "N1", model: "SSD", health: "ONLINE", sizeBytes: 250 * GB, readErrors: 0, writeErrors: 0, checksumErrors: 0, errors: null, temperatureC: 40, filesystem: null, mediaType: "NVMe", smart: null }] }],
};

const ASSETS: Record<string, any> = {
  srv: { id: "srv", hostname: "SQL-2", assetType: "server", monitored: true, status: "active", macAddresses: [], monitoredStorage: ["C:\\"] },
  nas: { id: "nas", hostname: "NAS-1", assetType: "server", monitored: true, status: "active", macAddresses: [],
    virtualization: { role: "host", platform: "truenas", pools: [TANK, BOOT] } },
  cam: { id: "cam", hostname: "CAM-1", assetType: "camera", monitored: true, status: "active", macAddresses: [] },
  sw: { id: "sw", hostname: "SW-1", assetType: "switch", monitored: true, status: "active", macAddresses: [] },
};
const INFO: Record<string, any> = {
  srv: { interfaces: [], hardwareSensors: [], monitoredStorage: ["C:\\"], storage: [
    { mountPath: "C:\\", usedBytes: 92 * GB, totalBytes: 100 * GB },
    { mountPath: "D:\\", usedBytes: 41 * GB, totalBytes: 100 * GB },
  ] },
  nas: { interfaces: [], hardwareSensors: [], storage: [
    { mountPath: "tank", usedBytes: 28 * GB, totalBytes: 40 * GB },
    { mountPath: "boot-pool", usedBytes: 20 * GB, totalBytes: 232 * GB },
    { mountPath: "/mnt/scratch", usedBytes: 1 * GB, totalBytes: 10 * GB },
  ] },
  cam: { interfaces: [], hardwareSensors: [], storage: [] },
  sw: {
    interfaces: [
      { ifName: "port1", operStatus: "up", ifType: "ethernet" },
      { ifName: "port2", operStatus: "down", ifType: "ethernet" },
    ],
    hardwareSensors: [{ name: "CPU", value: 41, unit: "°C" }],
    storage: [],
  },
};

const storageHistory = vi.fn(async () => ({
  since: "2026-10-26T12:00:00Z",
  samples: [
    { timestamp: "2026-10-26T13:00:00Z", usedBytes: 90 * GB, totalBytes: 100 * GB },
    { timestamp: "2026-10-27T11:00:00Z", usedBytes: 92 * GB, totalBytes: 100 * GB },
  ],
}));
const getAsset = vi.fn(async (id: string) => ASSETS[id]);
const systemInfo = vi.fn(async (id: string) => INFO[id]);
let charts: any[] = [];

beforeEach(() => {
  storageHistory.mockClear();
  getAsset.mockClear();
  systemInfo.mockReset();
  systemInfo.mockImplementation(async (id: string) => INFO[id]);
  charts = [];
  delete g.PolarisAssetDetail;
  document.body.innerHTML = '<div id="app"></div>';
  g.escapeHtml = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.formatBytes = (n: number) => (n / GB).toFixed(1) + " GB";
  g.PolarisTabs = { showSnackbar: vi.fn(), attachSwipeToDismiss: vi.fn() };
  g.PolarisCharts = { lineChart: (o: any) => { charts.push(o); return "<svg></svg>"; } };
  g.PolarisMobile = { user: () => ({ permissions: {} }) };
  g.mobileFormatDate = (s: any) => String(s ?? "");
  g.timeAgo = () => "3d ago";
  const known: Record<string, any> = {
    get: getAsset,
    systemInfo,
    virtualization: async (id: string) => ({ virtualization: ASSETS[id].virtualization }),
    storageHistory,
  };
  g.api = { assets: new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : async () => ({})) }) };
  loadSharedModules();
  new Function(SRC)();
});

async function openAsset(id: string) {
  g.PolarisAssetDetail.open(id);
  await flush();
}
const assetPage = () => document.querySelector("#asset-host .asset-main") as HTMLElement;
const storageHost = () => document.getElementById("asset-storage-host") as HTMLElement;
const group = (key: string) => document.querySelector('.asset-sect-group[data-group="' + key + '"]') as HTMLElement;
const pageEl = () => document.querySelector("#asset-host .asset-page") as HTMLElement;
const pageText = () => (pageEl()?.textContent || "").replace(/\s+/g, " ");
const storageText = () => (storageHost()?.textContent || "").replace(/\s+/g, " ");
const back = async () => {
  (document.getElementById("asset-sheet-back") as HTMLButtonElement).click();
  await flush();
};

describe("the Storage section", () => {
  it("sits between Interfaces and Discovery sources, with no View Storage button", async () => {
    await openAsset("srv");
    const ifaces = group("interfaces");
    const storage = group("storage");
    const sources = document.querySelector('.asset-sect-header[data-key="sources"]')!;
    expect(storage.hidden).toBe(false);
    expect(ifaces.compareDocumentPosition(storage) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(storage.compareDocumentPosition(sources) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.getElementById("asset-storage-btn")).toBeNull();
  });

  it("summarises arrays, drives, volumes and the degraded count in its header", async () => {
    await openAsset("nas");
    const sub = document.getElementById("asset-storage-sub")!;
    expect(sub.textContent).toBe("2 arrays · 3 drives · 1 volume · 1 degraded");
    expect(sub.classList.contains("bad")).toBe(true);
  });

  it("starts collapsed and opens on a tap of its header", async () => {
    await openAsset("srv");
    const body = document.querySelector('.sect-body[data-sect="storage"]') as HTMLElement;
    expect(body.hidden).toBe(true);
    (document.querySelector('.asset-sect-header[data-key="storage"]') as HTMLElement).click();
    expect(body.hidden).toBe(false);
  });
});

describe("a server's Storage section", () => {
  it("lists its volumes with the desktop's tones and the Poll 1m mark", async () => {
    await openAsset("srv");
    const fills = Array.from(storageHost().querySelectorAll(".storage-bar-fill")).map((e) => e.className);
    expect(fills).toEqual(["storage-bar-fill crit", "storage-bar-fill"]);
    expect(storageText()).toContain("Poll 1m");
    expect(storageText()).toContain("8.0 GB free");
    expect(storageText()).toContain("Tap a volume for its usage over time.");
    expect(storageHost().querySelector(".pool-card")).toBeNull();
  });

  it("a volume opens its usage chart; Back returns without re-reading", async () => {
    await openAsset("srv");
    const gets = getAsset.mock.calls.length;
    const infos = systemInfo.mock.calls.length;
    (storageHost().querySelector(".storage-vol") as HTMLElement).click();
    await flush();
    expect(pageEl().dataset.page).toBe("volume");
    expect(document.getElementById("asset-sheet-page-title")!.textContent).toBe("C:\\");
    expect(storageHistory).toHaveBeenCalledWith("srv", "C:\\", { range: "24h" });
    expect(charts.at(-1).series[0].values.map((v: any) => v.v)).toEqual([90, 92]);
    expect(document.getElementById("vol-chart-sub")!.textContent).toBe("now 92% · peak 92%");

    await back();
    expect(pageEl()).toBeNull();
    expect(assetPage().hidden).toBe(false);
    expect(document.getElementById("asset-sheet-name")!.textContent).toBe("SQL-2");
    expect(getAsset.mock.calls.length).toBe(gets);
    expect(systemInfo.mock.calls.length).toBe(infos);
    expect(storageHost().querySelectorAll(".storage-vol").length).toBe(2);
  });
});

describe("a hypervisor's Storage section", () => {
  it("shows a degraded array open and a healthy one collapsed; pool rows are not volumes", async () => {
    await openAsset("nas");
    const cards = Array.from(storageHost().querySelectorAll(".pool-card"));
    expect(cards.length).toBe(2);
    expect(cards[0].querySelector(".pool-head")!.getAttribute("aria-expanded")).toBe("true");
    expect(cards[1].querySelector(".pool-head")!.getAttribute("aria-expanded")).toBe("false");
    expect(cards[0].querySelectorAll(".pool-drive").length).toBe(2);
    expect(cards[1].querySelectorAll(".pool-drive").length).toBe(0);
    expect(storageText()).toContain("Data · raidz2");
    expect(storageText()).toContain("errors 0/14/3");
    expect(storageText()).toContain("One or more devices are faulted.");
    const vols = Array.from(storageHost().querySelectorAll(".storage-vol-name")).map((e) => e.textContent);
    expect(vols).toEqual(["/mnt/scratch"]);
  });

  it("a tap opens and closes an array", async () => {
    await openAsset("nas");
    (storageHost().querySelectorAll(".pool-head")[1] as HTMLElement).click();
    expect(storageHost().querySelectorAll(".pool-card")[1].querySelectorAll(".pool-drive").length).toBe(1);
  });

  it("a drive opens its page; Back returns to the asset page with the arrays as left", async () => {
    await openAsset("nas");
    // Open the healthy array too, so Back has something to keep.
    (storageHost().querySelectorAll(".pool-head")[1] as HTMLElement).click();
    const bad = Array.from(storageHost().querySelectorAll(".pool-drive")).find((b) => b.textContent!.includes("sdc")) as HTMLElement;
    expect(bad.classList.contains("bad")).toBe(true);
    bad.click();
    await flush();
    expect(pageEl().dataset.page).toBe("drive");
    expect(document.getElementById("asset-sheet-page-title")!.textContent).toBe("sdc");
    expect(document.getElementById("asset-sheet-page-sub")!.textContent).toBe("NAS-1 · tank · raidz2-0");
    expect(pageText()).toContain("Write errors14");
    expect(pageText()).toContain("Checksum errors3");
    expect(pageEl().querySelector(".kv-row .v.bad")).not.toBeNull();

    await back();
    expect(pageEl()).toBeNull();
    const heads = storageHost().querySelectorAll(".pool-head");
    expect(heads[0].getAttribute("aria-expanded")).toBe("true");
    expect(heads[1].getAttribute("aria-expanded")).toBe("true");
  });
});

describe("Hardware Sensors, Interfaces and Storage show only with data", () => {
  it("all three stay hidden on a device that reports none", async () => {
    await openAsset("cam");
    expect(group("temperatures").hidden).toBe(true);
    expect(group("interfaces").hidden).toBe(true);
    expect(group("storage").hidden).toBe(true);
    expect(assetPage().textContent).not.toContain("No sensors reported");
  });

  it("each shows with its summary when the device has some", async () => {
    await openAsset("sw");
    expect(group("temperatures").hidden).toBe(false);
    expect(document.getElementById("asset-temperatures-sub")!.textContent).toBe("1 sensor");
    expect(group("interfaces").hidden).toBe(false);
    expect(document.getElementById("asset-interfaces-sub")!.textContent).toBe("1 up of 2");
    expect(group("storage").hidden).toBe(true);
  });

  it("a failed read shows all three, each saying so", async () => {
    systemInfo.mockImplementation(async () => { throw new Error("timed out"); });
    await openAsset("cam");
    for (const key of ["temperatures", "interfaces", "storage"]) {
      expect(group(key).hidden).toBe(false);
      expect(group(key).querySelector(".sect-sub")!.textContent).toBe("Couldn’t load");
    }
    expect(storageText()).toContain("Couldn’t load storage: timed out");
  });

  it("a read that lands after the page was left still fills it", async () => {
    let release: (v: any) => void = () => {};
    systemInfo.mockImplementation(() => new Promise((r) => { release = r; }));
    await openAsset("nas");
    expect(storageHost().querySelector(".loading-screen")).not.toBeNull();
    // Leave for a sub-page while the read is still out.
    document.getElementById("asset-views-btn")!.click();
    (document.querySelector('#asset-views-sheet [data-view="deptree"]') as HTMLElement).click();
    await flush();
    expect(pageEl().dataset.page).toBe("deptree");
    release(INFO.nas);
    await flush();
    await back();
    expect(pageEl()).toBeNull();
    expect(storageHost().querySelector(".loading-screen")).toBeNull();
    expect(storageHost().querySelectorAll(".pool-card").length).toBe(2);
    expect(systemInfo).toHaveBeenCalledTimes(1);
  });
});
