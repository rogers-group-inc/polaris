/**
 * tests/unit/entityTableService.test.ts
 *
 * Business rule 202 — what one poll of a "table with history" widget writes,
 * given what was stored (the pure half of src/services/entityTableService.ts).
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));

import { planEntityRowWrites, sparkSlotsFor } from "../../src/services/entityTableService.js";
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

describe("sparkSlotsFor", () => {
  it("sums the named sparkline chart, else the first charted column's chart, else the first column", () => {
    expect(sparkSlotsFor({ ...cfg, sparkChart: "Connections" })).toEqual([4]);
    expect(sparkSlotsFor(cfg)).toEqual([2, 3]);
    const plain = normalizeEntityTableConfig({ columns: [{ label: "A", symbol: "a" }, { label: "B", symbol: "b" }] });
    expect(sparkSlotsFor(plain)).toEqual([1]);
    expect(sparkSlotsFor(normalizeEntityTableConfig({}))).toEqual([]);
  });
});
