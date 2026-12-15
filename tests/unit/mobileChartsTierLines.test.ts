/**
 * tests/unit/mobileChartsTierLines.test.ts — the opt-in severity bands on the
 * phone's line chart (public/js/mobile/charts.js lineChart `tiers`), first
 * used by a wireless radio's Channel utilization chart.
 *
 * Pinned: no `tiers`, no change; each UPWARD band is a dashed non-scaling
 * line in its --md-sev-* colour with an HTML caption; the series is
 * repainted in that colour above the line (clipped); an auto axis reaches the
 * lowest band; downward or zero bands draw nothing.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSharedModules } from "./_sharedModules.js";

const CHARTS_SRC = readFileSync(join(process.cwd(), "public", "js", "mobile", "charts.js"), "utf-8");
const g = globalThis as any;
const T0 = Date.UTC(2026, 11, 1, 0, 0);
const pts = [10, 20, 80, 30].map((v, i) => ({ ts: T0 + i * 60_000, v }));

function charts() {
  loadSharedModules();
  new Function(CHARTS_SRC)();
  return g.PolarisCharts;
}
function frag(html: string) { const d = document.createElement("div"); d.innerHTML = html; return d; }
const topTick = (d: HTMLElement) => d.querySelector('.chart-y-tick[style="top:0;"]')!.textContent;

describe("lineChart tiers", () => {
  it("draws nothing extra without tiers", () => {
    const d = frag(charts().lineChart({ series: [{ values: pts }], yMin: 0, yMax: 100, yUnit: "%" }));
    expect(d.querySelector("line.tier-line")).toBeNull();
    expect(d.querySelector(".tier-shade")).toBeNull();
    expect(d.querySelector(".chart-tier-label")).toBeNull();
  });

  it("a dashed line, caption and shading per upward band, in its severity colour", () => {
    const d = frag(charts().lineChart({
      series: [{ values: pts, color: "var(--md-primary)" }], yMin: 0, yMax: 100, yUnit: "%",
      tiers: [
        { severity: "warning", operator: ">", threshold: 70 },
        { severity: "critical", operator: ">=", threshold: 90 },
        { severity: "warning", operator: "<", threshold: 5 },     // downward: not drawn
      ],
    }));
    const lines = Array.from(d.querySelectorAll("line.tier-line"));
    expect(lines.map((l) => l.getAttribute("stroke"))).toEqual(["var(--md-sev-warning)", "var(--md-sev-critical)"]);
    expect(lines.every((l) => l.getAttribute("vector-effect") === "non-scaling-stroke")).toBe(true);
    expect(Array.from(d.querySelectorAll(".chart-tier-label")).map((s) => s.textContent)).toEqual(["warning > 70%", "critical > 90%"]);
    const shades = Array.from(d.querySelectorAll(".tier-shade"));
    expect(shades).toHaveLength(2);
    expect(shades[0].getAttribute("clip-path")).toMatch(/^url\(#pc-\d+-t0\)$/);
    expect(shades[0].querySelector("polyline")!.getAttribute("stroke")).toBe("var(--md-sev-warning)");
    // The series' own line is still drawn, under the shading.
    expect(d.querySelector('polyline[stroke="var(--md-primary)"]')).not.toBeNull();
  });

  it("an auto axis reaches the lowest band", () => {
    const quiet = [1, 2, 3].map((v, i) => ({ ts: T0 + i * 60_000, v }));
    const d = frag(charts().lineChart({ series: [{ values: quiet }], yMin: 0, tiers: [{ severity: "warning", operator: ">", threshold: 20 }] }));
    expect(Number(topTick(d))).toBeGreaterThanOrEqual(23);
    expect(d.querySelector("line.tier-line")).not.toBeNull();
  });
});
