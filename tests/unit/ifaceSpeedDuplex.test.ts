/**
 * tests/unit/ifaceSpeedDuplex.test.ts — the Interfaces table's Speed cell
 * (public/js/assets-system.js → _ifaceSpeedDuplexHTML) and the System tab's
 * Interfaces Poll button gate.
 *
 * Duplex is "full" | "half" | null on the /system-info interface row; null (a
 * down link, a source that can't say) leaves the speed alone, and half is
 * drawn in the warning colour because on a modern link it is almost always a
 * negotiation mismatch.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const g = globalThis as Record<string, any>;
const src = readFileSync(resolve(__dirname, "../../public/js/assets-system.js"), "utf8");
const lines = src.split(/\r?\n/);

function fnSrc(name: string): string {
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`${name} not found`);
  const end = lines.findIndex((l, i) => i > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}

g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
g._fmtSpeed = (bps: number) => (bps >= 1e9 ? bps / 1e9 + " Gbps" : bps / 1e6 + " Mbps");
(0, eval)(fnSrc("_ifaceSpeedDuplexHTML") + "\nglobalThis._ifaceSpeedDuplexHTML = _ifaceSpeedDuplexHTML;");

describe("_ifaceSpeedDuplexHTML", () => {
  it("adds full duplex after the speed, muted", () => {
    const html = g._ifaceSpeedDuplexHTML({ speedBps: 1e9, duplex: "full" });
    expect(html).toContain("1 Gbps");
    expect(html).toContain("· full");
    expect(html).not.toContain("--color-warning");
  });

  it("draws half duplex in the warning colour", () => {
    const html = g._ifaceSpeedDuplexHTML({ speedBps: 1e8, duplex: "half" });
    expect(html).toContain("100 Mbps");
    expect(html).toContain("· half");
    expect(html).toContain("--color-warning");
  });

  it("leaves the speed alone when duplex is null or unrecognised", () => {
    expect(g._ifaceSpeedDuplexHTML({ speedBps: 1e9, duplex: null })).toBe("1 Gbps");
    expect(g._ifaceSpeedDuplexHTML({ speedBps: 1e9, duplex: "<b>auto" })).toBe("1 Gbps");
  });

  it("shows a dash with no speed", () => {
    expect(g._ifaceSpeedDuplexHTML({ speedBps: null, duplex: null })).toBe("—");
  });
});

describe("Interfaces Poll button", () => {
  it("is gated on canProbeAssets and guarded for harnesses without it", () => {
    expect(src).toContain('id="asset-system-ifaces-refresh"');
    expect(src).toMatch(/typeof canProbeAssets === "function" && canProbeAssets\(\)\)\s*\?\s*'<button[^']*asset-system-ifaces-refresh/);
  });
});
