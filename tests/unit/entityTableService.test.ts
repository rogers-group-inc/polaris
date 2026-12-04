/**
 * tests/unit/entityTableService.test.ts
 *
 * Business rule 202 — what one poll of a "table with history" widget writes,
 * given what was stored (the pure half of src/services/entityTableService.ts).
 */

import { describe, it, expect, vi } from "vitest";
import { buildWidgetTableRows, type EntityExtraColumn } from "../../src/services/entityTableService.js";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));

import { planEntityRowWrites } from "../../src/services/entityTableService.js";
import { normalizeEntityTableConfig, type EntityRowReading } from "../../src/utils/entityTable.js";

const cfg = normalizeEntityTableConfig({
  stateSymbol: "s", healthyValues: ["7"], idleValues: ["4"],
  columns: [
    { slot: 1, label: "Health", symbol: "h", warning: { op: "below", value: 75 } },
    { slot: 2, label: "In", symbol: "i", reading: "rate", chart: "Traffic", scale: 8 },
    { slot: 3, label: "Out", symbol: "o", reading: "rate", chart: "Traffic", scale: 8 },
    { slot: 4, label: "Clients", symbol: "c", chart: "Connections" },
  ],
});
const t0 = new Date("2026-12-03T12:00:00Z");
const t1 = new Date("2026-12-03T12:01:00Z");
const reading = (over: Partial<EntityRowReading> = {}): EntityRowReading => ({
  rowKey: "vs_web", label: "vs_web", address: "10.20.40.10", port: 443, stateRaw: "7", state: "ok",
  raw: { "1": 100, "2": 6000, "3": 12000, "4": 12 }, ...over,
});

describe("planEntityRowWrites", () => {
  it("a first sighting starts firstSeen and stateSince now and has no rate yet", () => {
    const [w] = planEntityRowWrites([], [reading()], cfg, t0);
    expect(w).toMatchObject({ rowKey: "vs_web", state: 1, level: "none", firstSeen: t0, stateSince: t0 });
    expect(w.values).toEqual({ "1": 100, "2": null, "3": null, "4": 12 });
    expect(w.raw).toEqual({ "1": 100, "2": 6000, "3": 12000, "4": 12 });
  });

  it("carries firstSeen and stateSince while the state holds, and derives the rate", () => {
    const existing = [{ rowKey: "vs_web", raw: { "2": 0, "3": 6000 }, rawAt: t0, state: 1, stateSince: t0, firstSeen: t0 }];
    const [w] = planEntityRowWrites(existing, [reading()], cfg, t1);
    expect(w.firstSeen).toBe(t0);
    expect(w.stateSince).toBe(t0);
    expect(w.values["2"]).toBe(800);
    expect(w.values["3"]).toBe(800);
  });

  it("moves stateSince only when the state changes, and marks a value past its level", () => {
    const existing = [{ rowKey: "vs_web", raw: {}, rawAt: t0, state: 1, stateSince: t0, firstSeen: t0 }];
    const [down] = planEntityRowWrites(existing, [reading({ stateRaw: "1", state: "problem", raw: { "1": 50 } })], cfg, t1);
    expect(down).toMatchObject({ state: 0, stateSince: t1, level: "warning", firstSeen: t0 });
  });

  it("treats junk stored counters as no previous reading", () => {
    const existing = [{ rowKey: "vs_web", raw: "corrupt", rawAt: t0, state: null, stateSince: null, firstSeen: t0 }];
    const [w] = planEntityRowWrites(existing, [reading({ state: null, stateRaw: null })], cfg, t1);
    expect(w.values["2"]).toBeNull();
    expect(w.state).toBeNull();
    expect(w.stateSince).toBe(t1);
  });
});


// Widgets as table columns (rule 202).
describe("widgets as table columns", () => {
  it("carries a reading's row index into the write, null when the reading has none", () => {
    expect(planEntityRowWrites([], [reading({ index: "7" })], cfg, t0)[0].rowIndex).toBe("7");
    expect(planEntityRowWrites([], [reading({ index: undefined })], cfg, t0)[0].rowIndex).toBeNull();
  });

  it("builds a table of widgets from every index its members reported, named by a probe's row label", () => {
    const at = new Date("2026-12-04T10:00:00Z");
    const extras: EntityExtraColumn[] = [
      { id: "n", label: "Members", kind: "number", unit: null, stateMap: null, enabled: true },
      { id: "s", label: "Group state", kind: "state", unit: null, stateMap: { trueLabel: "Disabled", falseLabel: "Enabled", trueIsProblem: true }, enabled: true },
    ];
    type Readings = Parameters<typeof buildWidgetTableRows>[1];
    type ByIndex = Readings extends Map<string, infer I> ? I : never;
    const readings: Readings = new Map<string, ByIndex>();
    readings.set("n", new Map([["2", { v: 4, label: null, at }], ["10", { v: 3, label: null, at }]]));
    readings.set("s", new Map([["2", { v: 0, label: "sg_web", at }], ["11", { v: 1, label: "sg_old", at: new Date(at.getTime() - 60_000) }]]));
    const rows = buildWidgetTableRows(extras, readings);
    expect(rows.map((r) => [r.rowKey, r.label, r.extra, r.current])).toEqual([
      ["10", "10", { n: 3, s: null }, true],
      ["11", "sg_old", { n: null, s: 1 }, false],
      ["2", "sg_web", { n: 4, s: 0 }, true],
    ]);
    expect(rows.every((r) => r.state === null && r.rowIndex === r.rowKey)).toBe(true);
    expect(buildWidgetTableRows(extras, new Map())).toEqual([]);
  });
});
