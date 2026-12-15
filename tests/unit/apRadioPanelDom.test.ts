/**
 * tests/unit/apRadioPanelDom.test.ts — the per-radio AP slide-over
 * (`openApRadioDetailPanel` in public/js/assets-detail-panels.js): one FortiAP
 * radio's Channel utilization and Connected clients charts.
 *
 * Pins: the panel opens titled "Radio N: <band> · channel X" with the AP /
 * controller / width / clients subtitle; both charts render on the canonical
 * frame (y-axis title, "Time", five gridlines) each with its own stats line;
 * the utilization chart's severity ladder is fetched with the radio's band
 * (`metric=apChannelUtilPct`, `radioBand`) and shades the line; the hourly
 * tier draws the dashed max line + one "Max (hourly peak)" chip per chart
 * under the shared `assetApRadio:max` pref; an empty window shows the empty
 * text; the range is persisted under `assetApRadio`; and a missed poll dives
 * to the baseline from the payload's outages.
 *
 * The chart kit is the REAL code sliced out of the assets files by name; only
 * the app-shell globals and the helpers that measure / wire the DOM are stubbed.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadSharedModules } from "./_sharedModules.js";
import { assetsSource } from "./_assetsSource.js";
import { SLIDEOVER_BUILDER } from "./_appShellStubs.js";

loadSharedModules();

const g = globalThis as Record<string, any>;
const lines = assetsSource().split(/\r?\n/);
const SEVERITY_SRC = readFileSync(resolve(__dirname, "../../public/js/chart-severity.js"), "utf8");

function fnSrc(name: string): string {
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`) || l.startsWith(`async function ${name}(`));
  if (start < 0) throw new Error(`assets: function ${name} not found`);
  const end = lines.findIndex((l, i) => i > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}
function varSrc(name: string): string {
  const start = lines.findIndex((l) => l.startsWith(`var ${name} =`));
  if (start < 0) throw new Error(`assets: var ${name} not found`);
  const end = lines.findIndex((l, i) => i >= start && /;\s*$/.test(l));
  return lines.slice(start, end + 1).join("\n");
}

const PANEL_FNS = [
  "_ensureApRadioPanelDOM", "closeApRadioPanel", "_apRadioBandLabel", "_apRadioTitle", "_apRadioSubtitle",
  "openApRadioDetailPanel", "_apRadioIsCurrent", "_fmtApRadioCount", "_fmtApRadioPct",
  "_loadApRadioHistoryFor", "_renderApRadioStats", "_renderApRadioCharts", "_renderApRadioChart",
];
const KIT_FNS = [
  "_getChartRangePref", "_setChartRangePref", "_chartRangeBtnsHTML", "_chartRollupTier", "_getMaxLinePref",
  "_setMaxLinePref", "_maxLineChipHTML", "_maxLineLegendRowHTML", "_wireMaxLineChip", "_maxLineSVG",
  "_avgMaxText", "_inChartWindow", "_tierStatsPart", "_renderChartStats", "_loadMetricSeverityTiers",
  "_severityChartLayer", "_chartPointColor", "_failureAwareSeriesSVG", "_outageMarkers", "_outagePts",
  "_outageDotsSVG", "_outageHitsSVG", "_chartClipId", "_chartClipDefs", "_chartClipAttr",
  "_maintenanceBandLayer",
];
const VARS = [
  "_apRadioRefreshTimer", "_apRadioState", "_apRadioSevTiers", "_apRadioLastData",
  "_chartClipSeq", "_sevChartSeq", "_CHART_FAIL_COLOR", "_CHART_DEP_COLOR", "_maintWindowsCache",
];
const ALL = [...PANEL_FNS, ...KIT_FNS];
const SRC = [
  SLIDEOVER_BUILDER,
  ...VARS.map(varSrc),
  ...ALL.map(fnSrc),
  ...ALL.map((n) => `globalThis.${n} = ${n};`),
].join("\n");

const AP = "AP1";
const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);
const MIN = 60_000;
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(T0 + ms).toISOString();

let historyPayload: any;
let tiersReply: any[];
let calls: { history: any[]; thresholds: any[] };

function detailPayload() {
  return {
    range: "1h", radioIndex: 2, since: iso(0), until: iso(HOUR), tier: "detail", bucketSeconds: 0,
    radio: { radioIndex: 2, band: "5GHz", channel: 36, bandwidthMhz: 40, mode: "ap", clientCount: 14 },
    samples: [0, 10, 20, 30, 40, 50].map((m, i) => ({
      timestamp: iso(m * MIN), channelUtilPct: 20 + i * 12, clientCount: 3 + i,
    })),
    stats: {
      count: 6, avgChannelUtilPct: 50, minChannelUtilPct: 20, maxChannelUtilPct: 80,
      avgClientCount: 5.5, minClientCount: 3, maxClientCount: 8,
    },
    outages: [],
  };
}
function hourlyPayload() {
  return {
    range: "7d", radioIndex: 2, since: iso(0), until: iso(6 * HOUR), tier: "hourly", bucketSeconds: 3600,
    radio: { radioIndex: 2, band: "5GHz", channel: 36, bandwidthMhz: 40, mode: "ap", clientCount: 14 },
    samples: [0, 1, 2, 3, 4, 5].map((h) => ({
      timestamp: iso(h * HOUR), channelUtilPct: 30 + h, clientCount: 4 + h,
      maxChannelUtilPct: 60 + h, maxClientCount: 10 + h,
    })),
    stats: {
      count: 6, avgChannelUtilPct: 32.5, minChannelUtilPct: 30, maxChannelUtilPct: 35,
      avgClientCount: 6.5, minClientCount: 4, maxClientCount: 9,
    },
    outages: [],
  };
}

function installStubs() {
  document.body.innerHTML = "";
  try { localStorage.clear(); } catch { /* private mode */ }
  g.currentUsername = "tester";
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c: string) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
  g.showToast = () => {};
  g.formatDateTime = (v: unknown) => new Date(v as string).toISOString();
  (0, eval)(SEVERITY_SRC);
  g.PolarisChartSeverity = (window as any).PolarisChartSeverity;
  g.raiseSlideover = () => {};
  g.revealOverlay = (el: Element) => el.classList.add("open");
  g.wireSlideoverEscape = () => {};
  g.initSlideoverResize = () => {};
  g.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
  g._streamSourceBadgeHTML = (a: any, stream: string) =>
    `<span class="asset-stream-source-badge" data-asset-id="${a.id}" data-stream="${stream}">REST API · every 1m · integration</span>`;
  g._updateStreamSourceBadgesFromEffective = () => {};
  g._staleBannerHTML = () => '<div class="asset-stale-banner-slot"></div>';
  g._chartTimeBounds = (samples: any[], since?: string, until?: string) => ({
    t0: since ? +new Date(since) : +new Date(samples[0].timestamp),
    t1: until ? +new Date(until) : +new Date(samples[samples.length - 1].timestamp),
  });
  g._chartXScale = (padL: number, innerW: number, t0: number, t1: number) =>
    (t: string | number) => padL + ((+new Date(t) - t0) / Math.max(1, t1 - t0)) * innerW;
  g._chartYScale = (padT: number, innerH: number, yMin: number, yMax: number) =>
    (v: number) => padT + innerH - ((v - yMin) / Math.max(1e-9, yMax - yMin)) * innerH;
  g.__xTickOpts = [] as any[];
  g._chartXTicksSVG = (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, o: any) => {
    g.__xTickOpts.push(o);
    return '<g class="x-ticks"></g>';
  };
  g._dateChangeMarkers = () => "";
  g._stashChartGeometry = () => {};
  g.__tooltipFns = [] as Array<(t: Element) => string>;
  g._wireChartTooltip = (_c: Element, fn: (t: Element) => string) => { g.__tooltipFns.push(fn); };
  g.__shots = [] as any[];
  g._addChartScreenshotButton = (_c: Element, label: string, o: any) => { g.__shots.push({ label, o }); };
  g._observeChartResize = () => {};
  g._statsSummaryFrom = (id: string) => () => id;
  g._fmtTooltipTs = (ts: string) => String(ts);
  g._missTooltipHTML = () => "<div>Missed poll</div>";
  g._wireChartDragSelect = () => {};
  g._applyCustomRangeSelection = () => {};
  g._toLocalDatetimeInput = (d: Date) => d.toISOString().slice(0, 16);
  g._isOverlayOpen = (id: string) => !!document.getElementById(id)?.classList.contains("open");
  g._refreshIntervalMs = () => 60_000;
  g._monitorSettingsCache = null;
  g.CHART_TOOLTIP_HTML = '<div class="chart-tooltip"></div>';
  calls = { history: [], thresholds: [] };
  historyPayload = detailPayload();
  tiersReply = [];
  g.api = {
    assets: {
      get: vi.fn(async (id: string) => ({ id, hostname: "AP-BLDG2-01", cpuMemoryIntervalSec: 60, lastTelemetryAt: iso(HOUR) })),
      maintenanceWindows: vi.fn(async () => ({ windows: [] })),
      apRadioHistory: vi.fn(async (id: string, radioIndex: number, opts: any) => {
        calls.history.push({ id, radioIndex, opts });
        return JSON.parse(JSON.stringify(historyPayload));
      }),
      metricThresholds: vi.fn(async (id: string, params: any) => {
        calls.thresholds.push({ id, params });
        return { tiers: tiersReply };
      }),
    },
  };
}

beforeEach(() => {
  vi.useRealTimers();
  installStubs();
  (0, eval)(SRC);
});

const settle = () => new Promise((r) => setTimeout(r, 10));
const $ = (sel: string) => document.querySelector(sel) as HTMLElement;

async function open(opts: Record<string, unknown> = {}) {
  await g.openApRadioDetailPanel(AP, 2, {
    apName: "AP-BLDG2-01", controllerName: "FGT-SITE-01", band: "5GHz", channel: 36, bandwidthMhz: 40, clientCount: 14,
    ...opts,
  });
  await settle();
}

describe("openApRadioDetailPanel", () => {
  it("opens a nested slide-over titled by radio, band and channel, with the AP subtitle", async () => {
    await open();
    const ov = $("#ap-radio-panel-overlay");
    expect(ov).not.toBeNull();
    expect(ov.classList.contains("open")).toBe(true);
    expect(ov.classList.contains("slideover-nested")).toBe(true);
    expect($("#ap-radio-panel-title").textContent).toBe("Radio 2: 5 GHz · channel 36");
    expect($("#ap-radio-panel-meta").textContent).toBe("AP-BLDG2-01 · Controller FGT-SITE-01 · 40 MHz · 14 clients now");
    // The polling badge is the AP's CPU & memory (telemetry) stream's real pill.
    const badge = document.querySelector("#ap-radio-badge-slot .asset-stream-source-badge") as HTMLElement;
    expect(badge?.getAttribute("data-stream")).toBe("telemetry");
    // One range bar, persisted under assetApRadio.
    expect(document.querySelectorAll(".ap-radio-range-btn").length).toBe(6);
    expect(calls.history[0]).toMatchObject({ id: AP, radioIndex: 2, opts: { range: "1h" } });
  });

  it("the header follows the current radio row the history returns", async () => {
    historyPayload.radio = { radioIndex: 2, band: "6GHz", channel: 37, bandwidthMhz: 160, mode: "ap", clientCount: 1 };
    await open();
    expect($("#ap-radio-panel-title").textContent).toBe("Radio 2: 6 GHz · channel 37");
    expect($("#ap-radio-panel-meta").textContent).toContain("160 MHz · 1 client now");
  });

  it("renders both charts on the canonical frame, each with its own stats line", async () => {
    await open();
    const util = $("#ap-radio-util-chart");
    const cli = $("#ap-radio-clients-chart");
    expect(util.classList.contains("chart-box")).toBe(true);
    expect(cli.classList.contains("chart-box")).toBe(true);
    for (const [el, title] of [[util, "Channel utilization (%)"], [cli, "Connected clients"]] as const) {
      const titles = Array.from(el.querySelectorAll("text.chart-axis-title")).map((t) => t.textContent);
      expect(titles).toEqual([title, "Time"]);
      // Five gridlines.
      expect(el.querySelectorAll('line[stroke="rgba(127,127,127,0.15)"]').length).toBe(5);
      expect(el.querySelectorAll("circle.chart-hit").length).toBe(6);
    }
    // Utilization is a fixed 0–100 axis.
    const utilLabels = Array.from(util.querySelectorAll('text[text-anchor="end"]')).map((t) => t.textContent);
    expect(utilLabels).toEqual(["0", "25", "50", "75", "100"]);
    // Clients: whole-number quarters over the data (max 8 → 0..8).
    const cliLabels = Array.from(cli.querySelectorAll('text[text-anchor="end"]')).map((t) => t.textContent);
    expect(cliLabels).toEqual(["0", "2", "4", "6", "8"]);
    // Date under the first tick on a ≤24h window.
    expect(g.__xTickOpts[0]).toEqual({ dateLine: true });

    const us = $("#ap-radio-util-stats").textContent;
    expect(us).toContain("6 samples");
    expect(us).toContain("Avg: 50%");
    expect(us).toContain("Max: 80%");
    const cs = $("#ap-radio-clients-stats").textContent;
    expect(cs).toContain("Avg: 5.5");
    expect(cs).toContain("Min: 3");
    // Camera buttons carry each chart's own stats line.
    expect(g.__shots.map((s: any) => s.o.getStats())).toEqual(["ap-radio-util-stats", "ap-radio-clients-stats"]);
    // The utilization chart carries the section's one stale-banner slot.
    expect(util.querySelector(".asset-stale-banner-slot")).not.toBeNull();
    expect(cli.querySelector(".asset-stale-banner-slot")).toBeNull();
    // Range stamped on both containers for the silent refresh.
    expect(util.dataset.range).toBe("1h");
    expect(cli.dataset.range).toBe("1h");
  });

  it("asks for the utilization severity ladder with the radio's band and shades the line", async () => {
    tiersReply = [{ threshold: 70, operator: ">", severity: "warning", ruleName: "Busy channel" }];
    await open();
    await settle();
    expect(calls.thresholds).toHaveLength(1);
    expect(calls.thresholds[0]).toEqual({ id: AP, params: { metric: "apChannelUtilPct", radioBand: "5GHz" } });
    const util = $("#ap-radio-util-chart");
    // Severity gradient + the dashed threshold reference.
    expect(util.querySelector('linearGradient[id^="sevgrad-apRadio"]')).not.toBeNull();
    expect(util.querySelector('line[stroke-dasharray="4,4"]')).not.toBeNull();
    expect(util.querySelector('circle[fill^="url(#sevgrad-apRadio"]')).not.toBeNull();
    // Clients are never shaded.
    expect($("#ap-radio-clients-chart").querySelector('linearGradient[id^="sevgrad"]')).toBeNull();
    // A range change reuses the ladder — no second lookup.
    (document.querySelector('.ap-radio-range-btn[data-range="12h"]') as HTMLElement).click();
    await settle();
    expect(calls.thresholds).toHaveLength(1);
    expect(util.querySelector('linearGradient[id^="sevgrad-apRadio"]')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem("polaris-prefs-charts-tester") || "{}").assetApRadio).toBe("12h");
    expect(calls.history[1].opts).toEqual({ range: "12h" });
  });

  it("draws the max line and one Max chip per chart on the hourly tier, under the shared pref", async () => {
    historyPayload = hourlyPayload();
    await open();
    const util = $("#ap-radio-util-chart");
    const cli = $("#ap-radio-clients-chart");
    for (const el of [util, cli]) {
      const chip = el.querySelector(".chart-max-chip") as HTMLElement;
      expect(chip?.textContent).toBe("Max (hourly peak)");
      expect(chip.getAttribute("data-max-chart")).toBe("assetApRadio");
      expect(el.querySelector('.chart-max-line[stroke-dasharray="2 3"]')).not.toBeNull();
    }
    expect($("#ap-radio-util-stats").textContent).toContain("View: Hourly avg");
    // The clients axis grows to hold the peaks (max 15 → 0..16).
    const cliTop = () => Array.from(cli.querySelectorAll('text[text-anchor="end"]')).map((t) => t.textContent).pop();
    expect(cliTop()).toBe("16");
    // Tooltip names avg and max.
    const tipHit = cli.querySelector("circle.chart-hit") as Element;
    const tip = g.__tooltipFns[g.__tooltipFns.length - 1](tipHit);
    expect(tip).toContain("4 avg");
    expect(tip).toContain("10 max");
    // One click hides it on BOTH charts and is remembered.
    (util.querySelector(".chart-max-chip") as HTMLElement).click();
    expect(util.querySelector(".chart-max-line")).toBeNull();
    expect(cli.querySelector(".chart-max-line")).toBeNull();
    expect(JSON.parse(localStorage.getItem("polaris-prefs-charts-tester") || "{}")["assetApRadio:max"]).toBe("off");
    // Hidden, the count axis fits the averages (max 9 → 0..12).
    expect(cliTop()).toBe("12");
  });

  it("shows no Max chip on the detail tier", async () => {
    await open();
    expect(document.querySelector("#ap-radio-panel-body .chart-max-chip")).toBeNull();
    expect(document.querySelector("#ap-radio-panel-body .chart-max-line")).toBeNull();
  });

  it("an empty window renders the empty text and the stale banner, no svg", async () => {
    historyPayload.samples = [];
    historyPayload.stats = { count: 0 };
    await open();
    const util = $("#ap-radio-util-chart");
    const cli = $("#ap-radio-clients-chart");
    expect(util.querySelector("svg")).toBeNull();
    expect(util.textContent).toContain("No channel utilization samples in this range yet.");
    expect(util.querySelector(".asset-stale-banner-slot")).not.toBeNull();
    expect(cli.textContent).toContain("No client counts in this range yet.");
    expect($("#ap-radio-util-stats").textContent).toBe("No samples in this range yet.");
  });

  it("a missed poll dives to the baseline from the payload's outages", async () => {
    // Polls at 30 and 40 min never landed; the probe's record says why.
    historyPayload.samples = historyPayload.samples.filter((_s: unknown, i: number) => i !== 3 && i !== 4);
    historyPayload.outages = [{ from: iso(25 * MIN), to: iso(45 * MIN), kind: "outage" }];
    await open();
    const util = $("#ap-radio-util-chart");
    expect(util.querySelector('rect.chart-hit[data-miss="1"]')).not.toBeNull();
    expect(util.querySelector('circle[fill="#d32f2f"]')).not.toBeNull();
  });

  it("a monitor-mode radio's title has no channel", () => {
    expect(g._apRadioTitle(3, "6GHz", null)).toBe("Radio 3: 6 GHz");
    expect(g._apRadioTitle(1, "2.4GHz", 6)).toBe("Radio 1: 2.4 GHz · channel 6");
  });

  it("close cancels the refresh and forgets the radio", async () => {
    await open();
    g.closeApRadioPanel();
    expect($("#ap-radio-panel-overlay").classList.contains("open")).toBe(false);
    expect(g._apRadioIsCurrent(AP, 2)).toBe(false);
  });
});
