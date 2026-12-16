/**
 * tests/unit/notificationCadence.test.ts — the pure half of the poll-cadence
 * lookup the automations wizard converts its poll-counted holds through.
 *
 * `resolveScopeCadence` itself needs the DB (scope resolution + the
 * monitor-settings hierarchy) and is exercised through the route; what is
 * pinned here is the part that decides WHICH cadence a hold is counted in, and
 * the summary that decides which number the caption names.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { streamForMetric, summarizeIntervals, METRIC_STREAM } from "../../src/services/notificationCadenceService.js";

describe("streamForMetric", () => {
  it("maps each metric to the collector that produces it", () => {
    expect(streamForMetric("memPct")).toBe("cpuMemory");
    expect(streamForMetric("cpuPct")).toBe("cpuMemory");
    expect(streamForMetric("probeLossPct")).toBe("responseTime");
    expect(streamForMetric("responseTimeMs")).toBe("responseTime");
    expect(streamForMetric("hwSensorValue")).toBe("temperature");
    expect(streamForMetric("storageUsedPct")).toBe("storage");
    expect(streamForMetric("ifInBps")).toBe("systemInfo");
    // SD-WAN has its own cadence since 2026-09 — no longer the system-info pass.
    expect(streamForMetric("sdwanLatencyMs")).toBe("sdwan");
    expect(streamForMetric("sdwanRuleStatus")).toBe("sdwan");
  });

  it("maps the asset_state FIELDS too — a state trigger holds for polls like any other", () => {
    expect(streamForMetric("monitorStatus")).toBe("responseTime");
    expect(streamForMetric("consecutiveFailures")).toBe("responseTime");
    expect(streamForMetric("ifOperStatus")).toBe("systemInfo");
    expect(streamForMetric("poeStatus")).toBe("systemInfo");
  });

  it("falls back to the probe cadence for anything unmapped — every monitored asset has one", () => {
    expect(streamForMetric("somethingNewNobodyMappedYet")).toBe("responseTime");
    expect(streamForMetric(null)).toBe("responseTime");
    expect(streamForMetric("")).toBe("responseTime");
  });

  it("names only streams the settings resolver actually carries (plus the path checks' and discovery's own intervals)", () => {
    // `sdwan` is carried by the resolver's integration sidecar
    // (resolveSdwanIntervalSec) rather than a settings field, and `pathCheck`
    // does not resolve through the monitor-settings hierarchy at all —
    // resolveScopeCadence reads each check's intervalSec for it instead.
    // `discovery` (business rule 223) is the discovering integration's
    // pollInterval, read the same way.
    const allowed = new Set(["responseTime", "cpuMemory", "temperature", "systemInfo", "storage", "sdwan", "pathCheck", "discovery"]);
    for (const stream of Object.values(METRIC_STREAM)) expect(allowed.has(stream)).toBe(true);
  });

  it("maps every path* metric to the path-check stream (else holds convert at the probe cadence)", () => {
    for (const m of ["pathLatencyMs", "pathHttpStatus", "pathOk", "pathFailurePct", "pathHopCount", "pathTlsDaysLeft"]) {
      expect(streamForMetric(m)).toBe("pathCheck");
    }
  });

  // The wizard states the Polaris host's own sampling tick (no hierarchy, no
  // scope, no range) from a constant of its own; the tick itself is
  // hostMetricsCollector's INTERVAL_MS. Neither is exported, so hold the two
  // source texts to one figure — a retuned job must move the wizard's caption.
  it("the wizard's host-metric interval is hostMetricsCollector's real tick", () => {
    const job = readFileSync(resolve(__dirname, "../../src/jobs/hostMetricsCollector.ts"), "utf8");
    const wizard = readFileSync(resolve(__dirname, "../../public/js/automations-wizard.js"), "utf8");
    const jobSec = Number(/const INTERVAL_MS = (\d+) \* 1000;/.exec(job)?.[1]);
    const wizardSec = Number(/var HOST_METRIC_INTERVAL_SEC = (\d+);/.exec(wizard)?.[1]);
    expect(jobSec).toBeGreaterThan(0);
    expect(wizardSec).toBe(jobSec);
  });
});

describe("summarizeIntervals", () => {
  it("reports the most common interval plus the spread behind it", () => {
    expect(summarizeIntervals([60, 60, 60, 300])).toEqual({ mode: 60, min: 60, max: 300 });
  });

  it("breaks a tie toward the SHORTER interval, matching the resolver's own tiebreak", () => {
    expect(summarizeIntervals([30, 300])).toEqual({ mode: 30, min: 30, max: 300 });
  });

  it("ignores values that aren't a usable cadence rather than dragging the range", () => {
    expect(summarizeIntervals([0, -5, NaN, 120, 120])).toEqual({ mode: 120, min: 120, max: 120 });
  });

  it("answers null when nothing usable came back, so a caption can admit it", () => {
    expect(summarizeIntervals([])).toBeNull();
    expect(summarizeIntervals([0, NaN])).toBeNull();
  });
});
