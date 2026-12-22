/**
 * tests/unit/sdwanMembersShotDom.test.ts — the SD-WAN Members table's up/down
 * signals have to survive the table screenshot (public/js/assets.js).
 *
 * The per-table camera button rasterizes the live table now
 * (tests/unit/tableShotCaptureDom.test.ts), but it still falls back to a CANVAS
 * RE-DRAW of each cell's flattened text (_shotCellText) painted in one resolved
 * color (_shotCellColor) when html-to-image didn't load or its rasterization
 * failed. In that composer a cell whose entire meaning is a color with no text
 * in it comes out BLANK while looking correct on screen, which is exactly what
 * happened here: the member status dot and the whole Health Check Status strip
 * vanished from every screenshot of this table. This file pins the stand-ins
 * that keep the fallback honest.
 *
 * What's pinned:
 *  - every column that means "up or down" flattens to a glyph, so the state
 *    reads without color (a screenshot gets pasted into tickets and printed);
 *  - the strip states the summary its 48 segments add up to, rather than nothing;
 *  - the Health Checks cell declares NO cell color — its chips disagree with
 *    each other, and one color for the cell would assert one of them fleet-wide.
 *
 * assets.js has no module boundary, so the functions under test are sliced out
 * by name and eval'd into a happy-dom Window — the harness of
 * tests/unit/assetInterfacesTableDom.test.ts.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Window } from "happy-dom";
import { assetsSource } from "./_assetsSource.js";

const g = globalThis as Record<string, any>;
const assetsLines = assetsSource().split(/\r?\n/);

/** Slice a top-level `function NAME(...) {` … `}` block out of assets.js. */
function fnSrc(name: string): string {
  const start = assetsLines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`assets.js: function ${name} not found`);
  const end = assetsLines.findIndex((l, i) => i > start && l === "}");
  if (end < 0) throw new Error(`assets.js: no end of function ${name}`);
  return assetsLines.slice(start, end + 1).join("\n");
}

const FN_NAMES = [
  "_sdwanStripSegment",
  "_sdwanMemberHealth",
  "_sdwanSegmentWhy",
  "_sdwanSegmentTitle",
  "_sdwanStatusStripHTML",
  "_sdwanMemberLinkHTML",
  "_sdwanMembersTableHTML",
  "_shotCellText",
  "_shotCellColor",
  "_shotVisible",
];

const UP = "#2a9d8f";
const DOWN = "#d32f2f";

/** Two members: wan1 up in both health-checks, wan2 down in one of them. */
function makeMembers() {
  const ts = "2026-08-20T12:00:00.000Z";
  return [
    {
      link: "wan1", zone: "Underlay", state: "up", ip: "63.135.181.113",
      linkSpeedBps: 1e9, linkUp: true, txBytes: 1200000, rxBytes: 112900,
      healthChecks: [
        { healthCheck: "Microsoft", state: "up", latencyMs: 56.321, jitterMs: 0.1, packetLoss: 0 },
        { healthCheck: "Primary WAN", state: "up", latencyMs: 28.49, jitterMs: 0.2, packetLoss: 0 },
      ],
      recent: [{ timestamp: ts, up: true }, { timestamp: ts, up: true }, { timestamp: ts, up: true }],
    },
    {
      link: "Overlay-1", zone: "Overlay", state: "down", ip: null,
      linkSpeedBps: null, linkUp: null, txBytes: null, rxBytes: null,
      healthChecks: [
        { healthCheck: "Northgate", state: "down", latencyMs: null, jitterMs: null, packetLoss: null },
        { healthCheck: "Microsoft", state: "up", latencyMs: 71.53, jitterMs: 0.3, packetLoss: 1 },
      ],
      recent: [{ timestamp: ts, up: false }, { timestamp: ts, up: true }, { timestamp: ts, up: true },
               { timestamp: ts, up: true }],
    },
  ];
}

let win: Window;
let doc: Window["document"];

beforeEach(() => {
  win = new Window();
  doc = win.document;
  g.window = win;
  g.document = doc;
  g.getComputedStyle = (el: Element) => (win as any).getComputedStyle(el);
  g.escapeHtml = (s: unknown) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.MONITOR_STATE_COLORS = { up: UP, down: DOWN, warning: "#f4a261" };
  g._fmtTooltipTs = (t: unknown) => String(t);
  g._fmtBytes = (b: number) => `${b}B`;
  g._fmtBitsPerSec = (b: number) => `${b}bps`;
  // The out-of-SLA yellow the strip and the pills share — a top-level var, not
  // a function, so it is lifted out of the source on its own.
  (0, eval)(assetsLines.find((l) => l.startsWith("var _SDWAN_SLA_YELLOW"))!);
  for (const name of FN_NAMES) (0, eval)(fnSrc(name));

  doc.body.innerHTML = g._sdwanMembersTableHTML(makeMembers());
});

/** Data rows only — the zone grouping headers span all six columns. */
const dataRows = () =>
  Array.from(doc.querySelectorAll("#sdwan-members-table tbody > tr")).filter(
    (tr) => tr.querySelectorAll(":scope > td").length > 1,
  );
const rowFor = (link: string) =>
  dataRows().find((tr) => (tr.textContent || "").includes(link))!;
const cell = (link: string, colId: string) =>
  rowFor(link).querySelector(`td[data-col-id="${colId}"]`)!;
const shotText = (link: string, colId: string) => g._shotCellText(cell(link, colId));
const shotColor = (link: string, colId: string) =>
  g._shotCellColor(cell(link, colId), win as any, "rgb(0, 0, 0)");

describe("SD-WAN Members table — screenshot legibility", () => {
  it("flattens the member's status dot to an up / degraded / down glyph", () => {
    expect(shotText("wan1", "member")).toContain("▲");
    expect(shotText("wan1", "member")).toContain("wan1");
    // Overlay-1: Northgate down, Microsoft up → degraded, not down.
    expect(shotText("Overlay-1", "member")).toContain("◆");
  });

  it("paints the member cell in its state color", () => {
    expect(shotColor("wan1", "member")).toBe(UP);
    expect(shotColor("Overlay-1", "member")).toBe("#f5c400");
  });

  it("paints a member red only when every health check is down, yellow when one is out of SLA", () => {
    const m = makeMembers();
    m[1]!.healthChecks[1]!.state = "down";
    (m[0]!.healthChecks[0] as Record<string, unknown>).outOfSla = true;
    doc.body.innerHTML = g._sdwanMembersTableHTML(m);
    expect(shotText("Overlay-1", "member")).toContain("▼");
    expect(shotColor("Overlay-1", "member")).toBe(DOWN);
    expect(shotText("wan1", "member")).toContain("◆");
    expect(shotColor("wan1", "member")).toBe("#f5c400");
    expect(cell("wan1", "member").querySelector("span[title]")!.getAttribute("title")).toBe("out of SLA in 1 of 2 health checks");
  });

  it("falls back to the member's state when it carries no health checks", () => {
    expect(g._sdwanMemberHealth({ state: "up", healthChecks: [] }).level).toBe("up");
    expect(g._sdwanMemberHealth({ state: "down" }).level).toBe("down");
  });

  it("replaces the color-only status strip with the summary it adds up to", () => {
    // Was empty: 48 background-colored spans hold no text at all.
    expect(shotText("wan1", "hcstatus")).toBe("▲ 3/3 up");
    expect(shotText("Overlay-1", "hcstatus")).toBe("▼ 3/4 up");
    expect(shotColor("wan1", "hcstatus")).toBe(UP);
    expect(shotColor("Overlay-1", "hcstatus")).toBe(DOWN);
  });

  it("paints an out-of-SLA scrape yellow and an automation-tiered one in its severity", () => {
    (win as any).PolarisChartSeverity = {
      SEV_ORDER: ["notice", "informational", "warning", "serious", "critical"],
      downColorOf: (s: string) => ({ warning: "#f9a825", serious: "#e65100" } as Record<string, string>)[s] ?? "#d32f2f",
    };
    const ts = "2026-08-20T12:00:00.000Z";
    const span = doc.createElement("div");
    span.innerHTML = g._sdwanStatusStripHTML([
      { timestamp: ts, up: true, outOfSla: false, severity: null },
      { timestamp: ts, up: true, outOfSla: true, severity: null },
      { timestamp: ts, up: true, outOfSla: false, severity: "warning" },
      { timestamp: ts, up: true, outOfSla: false, severity: "serious" },
    ]);
    const segs = Array.from(span.querySelectorAll("span[title]"));
    expect(segs.map((s) => s.getAttribute("style")!.match(/background:([^;"]+)/)![1])).toEqual(["#2ecc40", "#f5c400", "#f9a825", "#e65100"]);
    expect(segs[1]!.getAttribute("title")).toContain("out of SLA");
    // Out of SLA is not "up" for the count; the tiered ones still are, and
    // the summary names the worst severity beside it.
    expect(g._shotCellText(span)).toBe("▼ 3/4 up · serious");
  });

  it("splits a partial red scrape diagonally red / green and counts it as not up", () => {
    const ts = "2026-08-20T12:00:00.000Z";
    const span = doc.createElement("div");
    span.innerHTML = g._sdwanStatusStripHTML([
      { timestamp: ts, up: false, outOfSla: false, severity: null, partial: true },
      { timestamp: ts, up: true, outOfSla: true, severity: null, partial: true },
      { timestamp: ts, up: false, outOfSla: false, severity: null, partial: false },
    ]);
    const segs = Array.from(span.querySelectorAll("span[title]"));
    const bg = segs.map((s) => s.getAttribute("style")!.match(/background:([^"]+)/)![1]);
    expect(bg[0]).toBe("linear-gradient(to bottom right, #e02020 50%, #2ecc40 50%)");
    // An SLA miss splits yellow / green, not red.
    expect(bg[1]).toBe("linear-gradient(to bottom right, #f5c400 50%, #2ecc40 50%)");
    expect(bg[2]).toBe("#e02020");
    expect(segs[0]!.getAttribute("title")).toContain("down in some health checks");
    expect(g._shotCellText(span)).toBe("▼ 0/3 up");
    expect(g._shotCellColor(span)).toBe(DOWN);
  });

  it("explains each segment's colour per health check in its tooltip", () => {
    const ts = "2026-08-20T12:00:00.000Z";
    const hc = (over: Record<string, unknown>) => ({
      healthCheck: "Microsoft", state: "up", latencyMs: 30, jitterMs: 1, packetLoss: 0,
      latencyThresholdMs: 150, jitterThresholdMs: 30, packetLossThreshold: 2, ...over,
    });
    const span = doc.createElement("div");
    span.innerHTML = g._sdwanStatusStripHTML([
      { timestamp: ts, up: false, outOfSla: false, severity: null, partial: true,
        checks: [hc({ healthCheck: "Northgate", state: "down" }), hc({})] },
      { timestamp: ts, up: true, outOfSla: true, severity: null, partial: false,
        checks: [hc({ latencyMs: 214.03 })] },
      { timestamp: ts, up: true, outOfSla: false, severity: "warning", partial: false,
        checks: [hc({ packetLoss: 6, packetLossThreshold: null })],
        severityCause: { healthCheck: "Microsoft", metric: "sdwanPacketLoss", value: 6, operator: ">=", threshold: 5 } },
      { timestamp: ts, up: true, outOfSla: false, severity: null, partial: false,
        checks: [hc({ latencyThresholdMs: null, jitterThresholdMs: null, packetLossThreshold: null })] },
    ]);
    const titles = Array.from(span.querySelectorAll("span[title]")).map((s) => s.getAttribute("title")!.split("\n"));
    expect(titles[0]!.slice(1)).toEqual([
      "✕ Northgate: down, the health check gets no answer over this member",
      "✓ Microsoft: in SLA, latency 30ms / SLA 150ms, jitter 1ms / SLA 30ms, loss 0% / SLA 2%",
    ]);
    expect(titles[1]![1]).toBe("▲ Microsoft: out of SLA, latency 214.03ms / SLA 150ms over target; jitter 1ms / SLA 30ms, loss 0% / SLA 2%");
    expect(titles[2]![2]).toBe("● warning automation tier: Microsoft loss 6% >= 5%");
    expect(titles[3]![1]).toBe("✓ Microsoft: up, no SLA target set, latency 30ms, jitter 1ms, loss 0%");
  });

  it("keeps a header-only tooltip for a segment from an older server with no checks", () => {
    const span = doc.createElement("div");
    span.innerHTML = g._sdwanStatusStripHTML([{ timestamp: "2026-08-20T12:00:00.000Z", up: true, outOfSla: false, severity: null }]);
    expect(span.querySelector("span[title]")!.getAttribute("title")!.split("\n")).toHaveLength(1);
  });

  it("summarises a strip whose only misses are SLA misses in yellow, not red", () => {
    const ts = "2026-08-20T12:00:00.000Z";
    const span = doc.createElement("div");
    span.innerHTML = g._sdwanStatusStripHTML([
      { timestamp: ts, up: true, outOfSla: true, severity: null, partial: false },
      { timestamp: ts, up: true, outOfSla: false, severity: null, partial: false },
    ]);
    expect(g._shotCellText(span)).toBe("▼ 1/2 up");
    expect(g._shotCellColor(span)).toBe("#f5c400");
  });

  it("turns an out-of-SLA health-check pill yellow and gives each reading against its target", () => {
    const m = makeMembers();
    m[0]!.healthChecks[0] = {
      healthCheck: "Microsoft", state: "up", latencyMs: 214.03, jitterMs: 1, packetLoss: 0,
      latencyThresholdMs: 150, jitterThresholdMs: 30, packetLossThreshold: 2, outOfSla: true,
    } as never;
    doc.body.innerHTML = g._sdwanMembersTableHTML(m);
    const pills = Array.from(cell("wan1", "checks").querySelectorAll(".sdwan-hc-pill"));
    expect(pills[0]!.getAttribute("style")).toContain("--hue:#f5c400");
    expect(pills[0]!.getAttribute("title")).toContain("out of SLA");
    expect(pills[0]!.getAttribute("title")).toContain("latency 214.03ms / SLA 150ms");
    expect(pills[0]!.getAttribute("data-hc")).toBe("Microsoft");
    expect(pills[0]!.getAttribute("data-link")).toBe("wan1");
    // The in-SLA pill beside it keeps the neutral hue.
    expect(pills[1]!.getAttribute("style")).toContain("--hue:var(--color-text-tertiary)");
  });

  it("colours an all-up strip's summary by the worst severity it carries", () => {
    (win as any).PolarisChartSeverity = { SEV_ORDER: ["warning", "serious"], downColorOf: () => "#f9a825" };
    const ts = "2026-08-20T12:00:00.000Z";
    const span = doc.createElement("div");
    span.innerHTML = g._sdwanStatusStripHTML([
      { timestamp: ts, up: true, outOfSla: false, severity: null },
      { timestamp: ts, up: true, outOfSla: false, severity: "warning" },
    ]);
    expect(g._shotCellText(span)).toBe("▲ 2/2 up · warning");
    expect(g._shotCellColor(span)).toBe("#f9a825");
  });

  it("keeps the '—' fallback when no scrapes are in the window", () => {
    const span = doc.createElement("div");
    span.innerHTML = g._sdwanStatusStripHTML([]);
    expect(g._shotCellText(span)).toBe("—");
  });

  it("gives each health-check chip its own state glyph", () => {
    const mixed = shotText("Overlay-1", "checks");
    expect(mixed).toContain("▼ Northgate");
    expect(mixed).toContain("▲ Microsoft 71.53ms");
    expect(shotText("wan1", "checks")).toContain("▲ Microsoft 56.32ms");
  });

  it("declares no single color for a Health Checks cell whose chips disagree", () => {
    // One resolved color per cell, so an up chip and a down chip in the same
    // cell must not let either state speak for the other.
    expect(cell("Overlay-1", "checks").querySelector("[data-shot-color]")).toBeNull();
  });

  it("still carries the link state, which was already textual", () => {
    expect(shotText("wan1", "link")).toContain("▲ 1000000000bps");
    expect(shotText("Overlay-1", "link")).toBe("—");
  });

  it("labels an overlay's link by its IPsec tunnel status, not an interface carrier", () => {
    const html = (m: Record<string, unknown>) => {
      const span = doc.createElement("span");
      span.innerHTML = g._sdwanMemberLinkHTML(m);
      return span.textContent;
    };
    // linkUp:false is what an SNMP-polled tunnel interface used to produce.
    expect(html({ linkState: "up", linkSource: "ipsec", linkUp: false })).toBe("▲ tunnel up");
    expect(html({ linkState: "down", linkSource: "ipsec" })).toBe("▼ tunnel down");
    expect(html({ linkState: "partial", linkSource: "ipsec" })).toBe("◆ partial");
    expect(html({ linkState: "dynamic", linkSource: "ipsec" })).toBe("dial-up");
    expect(html({ linkState: null, linkSource: null, linkUp: null })).toBe("—");
    expect(html({ linkState: "down", linkSource: "interface" })).toBe("▼ down");
  });
});
