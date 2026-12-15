/**
 * tests/unit/alertApRadioChart.test.ts — the alert email's FortiAP radio
 * charts (business rule 204, `apChannelUtilPct`).
 *
 * Pinned:
 *  - a radio alert leads with `{chart.radioUtil}` through `{chart.trigger}`,
 *    follows it with `{chart.radioClients}`, and draws none of the device or
 *    sensor charts; the two tokens render away on every other alert, and a
 *    radio alert whose dimension names no radio keeps the device charts;
 *  - the dimension parses as the bare index a real alert stores, or as the
 *    "Radio N (...)" label a wizard test alert carries;
 *  - the threshold lines are the trigger's threshold and its severity bands,
 *    each in its severity's colour, "Threshold" when there is only one;
 *  - both charts are labelled with the radio, read one radio's samples, and
 *    the clients chart carries no threshold line;
 *  - the default body and the wizard's variable list ask for both.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  sampleFindMany: vi.fn(),
  radioFindFirst: vi.fn(),
  svgCalls: [] as Array<{ label: string; opts: Record<string, unknown> }>,
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    assetApRadioSample: { findMany: h.sampleFindMany },
    assetApRadio: { findFirst: h.radioFindFirst },
  },
}));

vi.mock("../../src/utils/sparklineSvg.js", async (orig) => {
  const real = await orig<typeof import("../../src/utils/sparklineSvg.js")>();
  return {
    ...real,
    sparklineSvg: (points: Parameters<typeof real.sparklineSvg>[0], opts: Parameters<typeof real.sparklineSvg>[1]) => {
      h.svgCalls.push({ label: opts.label, opts: opts as unknown as Record<string, unknown> });
      return real.sparklineSvg(points, opts);
    },
  };
});

import {
  CHART_TOKENS,
  apRadioSeriesFrom,
  apRadioThresholdLinesFromRule,
  buildAlertCharts,
  chartTokenForMetric,
  chartTokensForAlert,
  isApRadioScopedAlert,
  parseApRadioDimension,
  type ChartToken,
} from "../../src/services/alertChartService.js";
import { applicableTemplateTokens } from "../../src/services/notifications/preview.js";
import { DEFAULT_ALERT_HTML, DEFAULT_ALERT_TEXT } from "../../src/utils/alertEmailTemplate.js";
import { sampleDimensionFor } from "../../src/utils/sampleAlertDevice.js";
import { managedByLabel } from "../../src/utils/notificationTemplate.js";
import type { Trigger } from "../../src/services/notificationTypes.js";

const ALL = { port: true, sensor: true, mount: true, ratePort: true, widget: true };
const NOW = new Date(Date.UTC(2026, 11, 15, 14, 0));

beforeEach(() => {
  h.sampleFindMany.mockReset();
  h.radioFindFirst.mockReset();
  h.svgCalls.length = 0;
});

describe("which charts a radio alert draws", () => {
  it("leads with the radio's utilization and adds its clients, nothing else", () => {
    expect(chartTokenForMetric("apChannelUtilPct")).toBe("chart.radioUtil");
    expect(isApRadioScopedAlert("apChannelUtilPct")).toBe(true);
    // The sensor flag is true on a real radio alert: delivery hands the index over as a sensor name.
    expect([...chartTokensForAlert(CHART_TOKENS, "apChannelUtilPct", { ...ALL, radio: true })].sort())
      .toEqual(["chart.radioClients", "chart.radioUtil"]);
  });

  it("counts an absent radio flag as present (the wizard's list)", () => {
    expect([...chartTokensForAlert(CHART_TOKENS, "apChannelUtilPct", ALL)].sort())
      .toEqual(["chart.radioClients", "chart.radioUtil"]);
  });

  it("keeps the device charts when the alert names no radio", () => {
    const w = chartTokensForAlert(CHART_TOKENS, "apChannelUtilPct", { ...ALL, sensor: false, radio: false });
    expect(w.has("chart.cpu")).toBe(true);
    expect(w.has("chart.responseTime")).toBe(true);
    expect(w.has("chart.radioUtil")).toBe(false);
    expect(w.has("chart.radioClients")).toBe(false);
  });

  it("drops both radio tokens from every other alert", () => {
    for (const m of ["cpuPct", "responseTimeMs", "hwSensorValue", "sdwanLatencyMs", "ifInErrorRate", null]) {
      const w = chartTokensForAlert(CHART_TOKENS, m, ALL);
      expect(w.has("chart.radioUtil")).toBe(false);
      expect(w.has("chart.radioClients")).toBe(false);
    }
  });
});

describe("parseApRadioDimension", () => {
  it("reads the bare index a real alert stores", () => {
    expect(parseApRadioDimension("2")).toEqual({ radioIndex: 2, label: null });
    expect(parseApRadioDimension(" 0 ")).toEqual({ radioIndex: 0, label: null });
  });

  it("reads a label that starts with the radio, and keeps the label", () => {
    expect(parseApRadioDimension("Radio 2 (5 GHz, ch 36)")).toEqual({ radioIndex: 2, label: "Radio 2 (5 GHz, ch 36)" });
  });

  it("is null for anything else", () => {
    for (const d of [null, undefined, "", "port1", "Radio", "Radio x", "12345"]) expect(parseApRadioDimension(d)).toBeNull();
  });

  it("matches what a wizard test alert carries", () => {
    expect(parseApRadioDimension(sampleDimensionFor("apChannelUtilPct"))?.radioIndex).toBe(2);
  });
});

describe("apRadioThresholdLinesFromRule", () => {
  const trig = (extra: Record<string, unknown> = {}) => ({ type: "asset_metric", metric: "apChannelUtilPct", threshold: 70, ...extra });

  it("is the trigger's threshold at the rule's severity", () => {
    expect(apRadioThresholdLinesFromRule({ trigger: trig(), severity: "warning", severityBands: null }))
      .toEqual([{ value: 70, severity: "warning" }]);
  });

  it("adds each severity band, skipping a value already drawn", () => {
    const bands = [
      { threshold: 85, severity: "critical", actions: [] },
      { threshold: 70, severity: "serious", actions: [] },
    ] as never;
    expect(apRadioThresholdLinesFromRule({ trigger: trig(), severity: "warning", severityBands: bands }))
      .toEqual([{ value: 70, severity: "warning" }, { value: 85, severity: "critical" }]);
  });

  it("is empty for another metric, a composite, or no trigger", () => {
    expect(apRadioThresholdLinesFromRule({ trigger: trig({ metric: "cpuPct" }), severity: "warning", severityBands: null })).toEqual([]);
    expect(apRadioThresholdLinesFromRule({ trigger: { type: "composite" }, severity: "warning", severityBands: null })).toEqual([]);
    expect(apRadioThresholdLinesFromRule({ trigger: null, severity: "warning", severityBands: null })).toEqual([]);
  });
});

describe("apRadioSeriesFrom", () => {
  it("splits the rows into the two series, skipping missing readings per series", () => {
    const at = (m: number) => new Date(Date.UTC(2026, 11, 15, 13, m));
    const s = apRadioSeriesFrom([
      { timestamp: at(0), channelUtilPct: 30, clientCount: 4 },
      { timestamp: at(1), channelUtilPct: null, clientCount: 5 },
      { timestamp: at(2), channelUtilPct: 78, clientCount: null },
    ], "Radio 2 (5 GHz, ch 36)");
    expect(s.label).toBe("Radio 2 (5 GHz, ch 36)");
    expect(s.util.map((p) => p.v)).toEqual([30, 78]);
    expect(s.clients.map((p) => p.v)).toEqual([4, 5]);
  });
});

describe("buildAlertCharts on a radio alert", () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    timestamp: new Date(NOW.getTime() - (55 - i * 5) * 60_000),
    channelUtilPct: i < 10 ? 30 : 80,
    clientCount: 4 + i,
  }));

  it("reads one radio, labels both charts with it, and draws the threshold lines on utilization only", async () => {
    h.sampleFindMany.mockResolvedValue(rows);
    h.radioFindFirst.mockResolvedValue({ band: "5GHz", channel: 36 });
    const wanted: ChartToken[] = ["chart.trigger", "chart.radioUtil", "chart.radioClients", "chart.cpu", "chart.memory", "chart.responseTime", "chart.sensor"];
    const charts = await buildAlertCharts("ap-1", wanted, {
      now: NOW,
      metric: "apChannelUtilPct",
      sensorName: "2",
      dimension: "2",
      radioThresholds: [{ value: 70, severity: "warning" }],
    });

    expect([...charts.keys()].sort()).toEqual(["chart.radioClients", "chart.radioUtil", "chart.trigger"]);
    expect(charts.get("chart.trigger")!.cid).toBe(charts.get("chart.radioUtil")!.cid);
    expect(h.sampleFindMany).toHaveBeenCalled();
    for (const call of h.sampleFindMany.mock.calls) expect(call[0].where).toMatchObject({ assetId: "ap-1", radioIndex: 2 });
    expect(h.radioFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { assetId: "ap-1", radioIndex: 2 } }));

    const util = charts.get("chart.radioUtil")!;
    expect(util.hasData).toBe(true);
    expect(util.summary).toMatch(/^Channel utilization: Radio 2 \(5 GHz, ch 36\) \(last hour\): now 80%/);
    expect(charts.get("chart.radioClients")!.summary).toMatch(/^Connected clients: Radio 2 \(5 GHz, ch 36\) \(last hour\): now 15,/);

    const utilSvg = h.svgCalls.find((c) => c.label.startsWith("Channel utilization"))!;
    expect(utilSvg.opts.levels).toEqual([{ value: 70, color: "#d97706", legend: "Threshold" }]);
    expect(utilSvg.opts.yMax).toBe(100);
    const clientSvg = h.svgCalls.find((c) => c.label.startsWith("Connected clients"))!;
    expect(clientSvg.opts.levels).toBeUndefined();
    expect(clientSvg.opts.threshold).toBeUndefined();
    // No red or grey series.
    for (const c of h.svgCalls) expect(c.opts.color).toBe("#1565c0");
  });

  it("names each band when the automation has several", async () => {
    h.sampleFindMany.mockResolvedValue(rows);
    h.radioFindFirst.mockResolvedValue({ band: "5GHz", channel: 36 });
    await buildAlertCharts("ap-1", ["chart.radioUtil"], {
      now: NOW, metric: "apChannelUtilPct", dimension: "2",
      radioThresholds: [{ value: 70, severity: "warning" }, { value: 85, severity: "critical" }],
    });
    const levels = h.svgCalls[0]!.opts.levels as Array<{ legend: string }>;
    expect(levels.map((l) => l.legend)).toEqual(["Warning threshold", "Critical threshold"]);
  });

  it("renders away when the radio has no samples, and when the read fails", async () => {
    h.sampleFindMany.mockResolvedValue([]);
    h.radioFindFirst.mockResolvedValue(null);
    const empty = await buildAlertCharts("ap-1", ["chart.radioUtil", "chart.radioClients"], { now: NOW, metric: "apChannelUtilPct", dimension: "1" });
    expect(empty.get("chart.radioUtil")?.hasData).toBe(false);
    expect(empty.get("chart.radioClients")?.hasData).toBe(false);

    h.sampleFindMany.mockRejectedValue(new Error("boom"));
    const failed = await buildAlertCharts("ap-1", ["chart.radioUtil", "chart.radioClients"], { now: NOW, metric: "apChannelUtilPct", dimension: "1" });
    expect(failed.size).toBe(0);
  });

  it("draws a test alert from invented series, with no query", async () => {
    const charts = await buildAlertCharts(null, ["chart.trigger", "chart.radioUtil", "chart.radioClients", "chart.cpu"], {
      now: NOW, sampleData: true, metric: "apChannelUtilPct",
      dimension: sampleDimensionFor("apChannelUtilPct"), sensorName: sampleDimensionFor("apChannelUtilPct"),
      radioThresholds: [{ value: 70, severity: "warning" }],
    });
    expect([...charts.keys()].sort()).toEqual(["chart.radioClients", "chart.radioUtil", "chart.trigger"]);
    expect(charts.get("chart.radioUtil")!.summary).toMatch(/^Channel utilization: Radio 2 \(5 GHz, ch 36\)/);
    expect(h.sampleFindMany).not.toHaveBeenCalled();
    expect(h.radioFindFirst).not.toHaveBeenCalled();
  });
});

describe("the default email and the wizard ask for both", () => {
  it("has both tokens in both bodies, before the device charts", () => {
    for (const body of [DEFAULT_ALERT_TEXT, DEFAULT_ALERT_HTML]) {
      const u = body.indexOf("{chart.radioUtil}");
      const c = body.indexOf("{chart.radioClients}");
      expect(u).toBeGreaterThan(body.indexOf("{chart.trigger}"));
      expect(c).toBeGreaterThan(u);
      expect(body.indexOf("{chart.cpu}")).toBeGreaterThan(c);
    }
  });

  it("offers both on a channel utilization trigger, and neither elsewhere", () => {
    const radio = applicableTemplateTokens({ type: "asset_metric", metric: "apChannelUtilPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 70, forDurationSec: 0 } as unknown as Trigger);
    expect(radio).toEqual(expect.arrayContaining(["{chart.trigger}", "{chart.radioUtil}", "{chart.radioClients}"]));
    expect(radio).not.toContain("{chart.cpu}");
    const cpu = applicableTemplateTokens({ type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 90, forDurationSec: 0 } as unknown as Trigger);
    expect(cpu).not.toContain("{chart.radioUtil}");
    expect(cpu).not.toContain("{chart.radioClients}");
  });
});

describe("Managed by on an AP alert", () => {
  it("names the AP's controller FortiGate", () => {
    expect(managedByLabel({
      assetType: "access_point",
      discoveredByIntegration: { type: "fortimanager", name: "FMG-01" },
      fortinetTopology: { controllerFortigate: "FGT-SITE-01" },
    } as never)).toBe("FortiManager: FMG-01 → FGT-SITE-01");
    expect(managedByLabel({
      assetType: "access_point",
      discoveredByIntegration: { type: "fortigate", name: "FGT-SITE-01" },
      fortinetTopology: { controllerFortigate: "FGT-SITE-01" },
    } as never)).toBe("FortiGate: FGT-SITE-01");
  });
});
