/**
 * tests/unit/entityTable.test.ts
 *
 * Business rule 202 — the pure rules of a "table with history" widget
 * (src/utils/entityTable.ts): what a state reading means, when a value is past
 * a level, how the column walks join into named rows, and what a counter
 * becomes between two polls. The null cases come first in each block: they are
 * the ones that cause silent wrong alerting rather than a visible failure.
 */

import { describe, it, expect } from "vitest";
import { bareRowIndex as bri, decodeTextIndex as dti, joinEntityRows as jer, normalizeEntityTableConfig as nec } from "../../src/utils/entityTable.js";
import {
  normalizeEntityTableConfig, entityTableConfigProblem, classifyEntityState, columnLevel, rowLevel,
  joinEntityRows, deriveEntityValues, entityStateCode, entityStateFromCode, entityTableSymbols,
  DEFAULT_ENTITY_MAX_ROWS, HARD_ENTITY_MAX_ROWS, MAX_ENTITY_COLUMNS, MAX_RATE_GAP_SECONDS,
} from "../../src/utils/entityTable.js";

const RAW = {
  stateSymbol: "rowState",
  healthyValues: ["7"],
  idleValues: ["4"],
  addressSymbol: "rowAddress",
  portSymbol: "rowPort",
  columns: [
    { slot: 1, label: "Health", symbol: "rowHealth", reading: "raw", unit: "%", warning: { op: "below", value: 75 }, critical: { op: "below", value: 50 } },
    { slot: 2, label: "In", symbol: "rowInBytes", reading: "rate", unit: "bits/s", chart: "Traffic", scale: 8 },
    { slot: 3, label: "Out", symbol: "rowOutBytes", reading: "rate", unit: "bits/s", chart: "Traffic", scale: 8 },
  ],
  sparkChart: "Traffic",
};
const cfg = normalizeEntityTableConfig(RAW);

describe("normalizeEntityTableConfig", () => {
  it("never throws on junk and yields an empty usable definition", () => {
    for (const junk of [null, undefined, 7, "x", [], { columns: "no" }, { columns: [null, 3, {}] }]) {
      const c = normalizeEntityTableConfig(junk);
      expect(c.columns).toEqual([]);
      expect(c.maxRows).toBe(DEFAULT_ENTITY_MAX_ROWS);
      expect(c.stateSymbol).toBeNull();
    }
  });

  it("keeps declared slots, fills a missing or clashing one, and caps the column count", () => {
    const c = normalizeEntityTableConfig({ columns: [
      { slot: 3, label: "A", symbol: "a" }, { label: "B", symbol: "b" }, { slot: 3, label: "C", symbol: "c" },
    ] });
    expect(c.columns.map((x) => x.slot)).toEqual([3, 1, 2]);
    const many = normalizeEntityTableConfig({ columns: Array.from({ length: 12 }, (_, i) => ({ label: `c${i}`, symbol: `s${i}` })) });
    expect(many.columns).toHaveLength(MAX_ENTITY_COLUMNS);
  });

  it("clamps the row cap to the hard ceiling and defaults the scale to 1", () => {
    expect(normalizeEntityTableConfig({ maxRows: 99999 }).maxRows).toBe(HARD_ENTITY_MAX_ROWS);
    expect(normalizeEntityTableConfig({ maxRows: 0 }).maxRows).toBe(DEFAULT_ENTITY_MAX_ROWS);
    expect(normalizeEntityTableConfig({ columns: [{ label: "A", symbol: "a", scale: 0 }] }).columns[0].scale).toBe(1);
  });

  it("accepts healthy values as a list or a comma-separated string", () => {
    expect(normalizeEntityTableConfig({ healthyValues: "7, 8" }).healthyValues).toEqual(["7", "8"]);
    expect(normalizeEntityTableConfig({ healthyValues: [7, "up"] }).healthyValues).toEqual(["7", "up"]);
  });
});

describe("entityTableConfigProblem", () => {
  it("accepts the reference definition", () => {
    expect(entityTableConfigProblem(RAW)).toBeNull();
  });

  it("refuses a missing definition, too many columns, and duplicate labels or slots", () => {
    expect(entityTableConfigProblem(null)).toMatch(/column definition/);
    expect(entityTableConfigProblem({ columns: Array.from({ length: 9 }, (_, i) => ({ label: `c${i}`, symbol: "s" })) })).toMatch(/at most 8/);
    expect(entityTableConfigProblem({ columns: [{ label: "A", symbol: "a" }, { label: "a", symbol: "b" }] })).toMatch(/both labelled/);
    expect(entityTableConfigProblem({ columns: [{ slot: 1, label: "A", symbol: "a" }, { slot: 1, label: "B", symbol: "b" }] })).toMatch(/share slot/);
    expect(entityTableConfigProblem({ columns: [{ label: "A" }] })).toMatch(/needs a symbol/);
  });

  it("refuses a critical level that is not beyond the warning level", () => {
    const col = (warning: unknown, critical: unknown) => ({ columns: [{ label: "A", symbol: "a", warning, critical }] });
    expect(entityTableConfigProblem(col({ op: "below", value: 50 }, { op: "below", value: 75 }))).toMatch(/beyond the warning/);
    expect(entityTableConfigProblem(col({ op: "above", value: 90 }, { op: "above", value: 80 }))).toMatch(/beyond the warning/);
    expect(entityTableConfigProblem(col({ op: "above", value: 80 }, { op: "below", value: 10 }))).toMatch(/both be "above" or both "below"/);
    expect(entityTableConfigProblem(col({ op: "above", value: 80 }, { op: "above", value: 90 }))).toBeNull();
  });

  it("refuses a state column with no healthy value and an out-of-range row cap", () => {
    expect(entityTableConfigProblem({ stateSymbol: "s", healthyValues: [] })).toMatch(/healthy value/);
    expect(entityTableConfigProblem({ maxRows: 501 })).toMatch(/between 1 and 500/);
  });
});

describe("classifyEntityState", () => {
  it("is null — not ok, not problem — when unreadable or when there is no state column", () => {
    expect(classifyEntityState(null, cfg)).toBeNull();
    expect(classifyEntityState("  ", cfg)).toBeNull();
    expect(classifyEntityState("7", normalizeEntityTableConfig({}))).toBeNull();
    expect(entityStateCode(null)).toBeNull();
    expect(entityStateFromCode(undefined)).toBeNull();
  });

  it("maps healthy, idle and everything else", () => {
    expect(classifyEntityState("7", cfg)).toBe("ok");
    expect(classifyEntityState("7.0", cfg)).toBe("ok");
    expect(classifyEntityState("4", cfg)).toBe("idle");
    expect(classifyEntityState("1", cfg)).toBe("problem");
    const words = normalizeEntityTableConfig({ stateSymbol: "s", healthyValues: ["UP"] });
    expect(classifyEntityState("up", words)).toBe("ok");
  });

  it("round-trips its stored code", () => {
    for (const s of ["ok", "idle", "problem", "expected"] as const) expect(entityStateFromCode(entityStateCode(s))).toBe(s);
    expect(entityStateCode("expected")).toBe(3);
  });

  it("calls a not-up row down by design when its name matches the pattern, and only then", () => {
    const c = normalizeEntityTableConfig({ ...RAW, expectedPattern: "httpredir|_redirect$" });
    expect(c.stateLabels.expected).toBe("Down by design");
    expect(classifyEntityState("1", c, "vs_app_HTTPredir")).toBe("expected");
    expect(classifyEntityState("1", c, "vs_app_redirect")).toBe("expected");
    expect(classifyEntityState("1", c, "vs_app_https")).toBe("problem");
    // The pattern only excuses: a healthy or idle matching row keeps its state.
    expect(classifyEntityState("7", c, "vs_app_httpredir")).toBe("ok");
    expect(classifyEntityState("4", c, "vs_app_httpredir")).toBe("idle");
    // No name, or no pattern: nothing is excused.
    expect(classifyEntityState("1", c)).toBe("problem");
    expect(classifyEntityState("1", cfg, "vs_app_httpredir")).toBe("problem");
    // The pattern runs on the first 256 characters of a name only (CodeQL #147):
    // a device-supplied name cannot be made arbitrarily long to drive the regex.
    expect(classifyEntityState("1", c, "x".repeat(250) + "httpredir")).toBe("problem");
    expect(classifyEntityState("1", c, "x".repeat(240) + "httpredir")).toBe("expected");
  });

  it("drops a pattern that does not compile, and refuses to save one", () => {
    expect(normalizeEntityTableConfig({ ...RAW, expectedPattern: "(" }).expectedPattern).toBeNull();
    expect(entityTableConfigProblem({ ...RAW, expectedPattern: "(" })).toMatch(/not a valid regular expression/);
    expect(entityTableConfigProblem({ ...RAW, expectedPattern: "x".repeat(201) })).toMatch(/longer than 200/);
    expect(entityTableConfigProblem({ ...RAW, stateSymbol: null, expectedPattern: "redir" })).toMatch(/needs a state column/);
    expect(entityTableConfigProblem({ ...RAW, expectedPattern: "httpredir" })).toBeNull();
  });
});

describe("levels", () => {
  const health = cfg.columns[0];
  it("is none for a missing value or a column with no levels", () => {
    expect(columnLevel(null, health)).toBe("none");
    expect(columnLevel(NaN, health)).toBe("none");
    expect(columnLevel(5, cfg.columns[1])).toBe("none");
  });

  it("reads below-levels and above-levels on the right side", () => {
    expect(columnLevel(100, health)).toBe("none");
    expect(columnLevel(75, health)).toBe("warning");
    expect(columnLevel(50, health)).toBe("critical");
    const above = normalizeEntityTableConfig({ columns: [{ label: "C", symbol: "c", warning: { op: "above", value: 10 } }] }).columns[0];
    expect(columnLevel(9, above)).toBe("none");
    expect(columnLevel(10, above)).toBe("warning");
  });

  it("gives a row its worst column, and never marks an idle row", () => {
    expect(rowLevel({ "1": 60, "2": 5 }, cfg, "ok")).toBe("warning");
    expect(rowLevel({ "1": 0 }, cfg, "problem")).toBe("critical");
    expect(rowLevel({ "1": 0 }, cfg, "idle")).toBe("none");
    expect(rowLevel({ "1": 0 }, cfg, "expected")).toBe("none");
    expect(rowLevel({}, cfg, null)).toBe("none");
  });
});

describe("joinEntityRows", () => {
  const walks = () => ({
    names: new Map([[".1", "vs_web"], [".2", "vs_api"], [".3", "vs_web"], [".4", ""]]),
    state: new Map([[".1", "7"], [".2", "1"], [".3", "4"]]),
    address: new Map([[".1", "10.20.40.10"], [".2", "not-an-ip"]]),
    port: new Map([[".1", "443"], [".2", "0"], [".3", "70000"]]),
    columns: new Map([[1, new Map([[".1", 100], [".2", 50]])], [2, new Map([[".1", 1000]])]]),
  });

  it("keeps only the rows with an address, or only those without, when the widget says so", () => {
    const w = () => ({
      names: new Map([[".1", "vs_web"], [".2", "gslb_site"], [".3", "vs_api"], [".4", "gslb_blank"], [".5", "gslb_v6"]]),
      state: new Map<string, string>(),
      address: new Map([[".1", "10.20.40.10"], [".2", "0.0.0.0"], [".3", "10.20.40.11"], [".5", "::"]]),
      port: new Map<string, string>(),
      columns: new Map<number, Map<string, number>>(),
    });
    const withAddr = joinEntityRows(w(), normalizeEntityTableConfig({ ...RAW, addressRows: "with" }));
    expect(withAddr.rows.map((r) => r.rowKey)).toEqual(["vs_web", "vs_api"]);
    expect(withAddr.total).toBe(2);
    const without = joinEntityRows(w(), normalizeEntityTableConfig({ ...RAW, addressRows: "without" }));
    expect(without.rows.map((r) => r.rowKey)).toEqual(["gslb_site", "gslb_blank", "gslb_v6"]);
    expect(joinEntityRows(w(), cfg).total).toBe(5);
    // The cap is spent only on rows the widget keeps.
    const capped = joinEntityRows(w(), normalizeEntityTableConfig({ ...RAW, addressRows: "without", maxRows: 2 }));
    expect(capped.rows.map((r) => r.rowKey)).toEqual(["gslb_site", "gslb_blank"]);
    expect(capped.total).toBe(3);
  });

  it("includes every row by default, and refuses an address rule with no address column", () => {
    expect(cfg.addressRows).toBe("all");
    expect(normalizeEntityTableConfig({ ...RAW, addressRows: "junk" }).addressRows).toBe("all");
    expect(normalizeEntityTableConfig({ ...RAW, addressSymbol: null, addressRows: "with" }).addressRows).toBe("all");
    expect(entityTableConfigProblem({ ...RAW, addressRows: "without" })).toBeNull();
    expect(entityTableConfigProblem({ ...RAW, addressRows: "junk" })).toMatch(/all, with or without/);
    expect(entityTableConfigProblem({ ...RAW, addressSymbol: null, addressRows: "with" })).toMatch(/needs an address column/);
  });

  it("names rows, tells duplicates apart by index, and falls back to the index for a blank name", () => {
    const { rows, total } = joinEntityRows(walks(), cfg);
    expect(total).toBe(4);
    expect(rows.map((r) => r.rowKey)).toEqual(["vs_web", "vs_api", "vs_web (3)", "4"]);
    expect(rows.map((r) => r.label)).toEqual(["vs_web", "vs_api", "vs_web", "4"]);
  });

  it("carries state, a canonical address, a valid port and the raw readings", () => {
    const [web, api, dup, blank] = joinEntityRows(walks(), cfg).rows;
    expect(web).toMatchObject({ state: "ok", stateRaw: "7", address: "10.20.40.10", port: 443, raw: { "1": 100, "2": 1000, "3": null } });
    expect(api).toMatchObject({ state: "problem", address: null, port: null, raw: { "1": 50, "2": null } });
    expect(dup).toMatchObject({ state: "idle", port: null });
    expect(blank).toMatchObject({ state: null, stateRaw: null });
  });

  it("caps at maxRows and still reports what the device returned", () => {
    const capped = joinEntityRows(walks(), { ...cfg, maxRows: 2 });
    expect(capped.rows).toHaveLength(2);
    expect(capped.total).toBe(4);
  });

  it("builds rows from the other walks when the name walk returned nothing", () => {
    const w = walks();
    w.names = new Map();
    const { rows } = joinEntityRows(w, cfg);
    expect(rows.map((r) => r.rowKey)).toEqual(["1", "2", "3"]);
  });
});

describe("deriveEntityValues", () => {
  const t0 = new Date("2026-12-03T12:00:00Z");
  const t1 = new Date("2026-12-03T12:01:00Z");

  it("stores an as-read column at once, and no rate until a second poll", () => {
    expect(deriveEntityValues(cfg, { "1": 80, "2": 6000, "3": 12000 }, null, t0)).toEqual({ "1": 80, "2": null, "3": null });
  });

  it("turns a counter into a scaled per-second rate", () => {
    const out = deriveEntityValues(cfg, { "1": 80, "2": 6000, "3": 12000 }, { raw: { "2": 0, "3": 6000 }, at: t0 }, t1);
    expect(out["2"]).toBe(800); // 6000 bytes / 60 s * 8
    expect(out["3"]).toBe(800);
  });

  it("yields null, never a guess, for a reset, a missing reading, a zero or an over-long gap", () => {
    const prev = { raw: { "2": 9000, "3": null }, at: t0 };
    const out = deriveEntityValues(cfg, { "1": null, "2": 100, "3": 5 }, prev, t1);
    expect(out).toEqual({ "1": null, "2": null, "3": null });
    expect(deriveEntityValues(cfg, { "2": 10 }, { raw: { "2": 1 }, at: t1 }, t1)["2"]).toBeNull();
    const late = new Date(t0.getTime() + (MAX_RATE_GAP_SECONDS + 1) * 1000);
    expect(deriveEntityValues(cfg, { "2": 10 }, { raw: { "2": 1 }, at: t0 }, late)["2"]).toBeNull();
  });
});

describe("entityTableSymbols", () => {
  it("lists every symbol the definition reads", () => {
    expect(entityTableSymbols(cfg).sort()).toEqual(["rowAddress", "rowHealth", "rowInBytes", "rowOutBytes", "rowPort", "rowState"]);
  });
});

// Widgets as table columns (rule 202): another widget's rows are matched on the row's OID index.
describe("row index", () => {
  it("bares an OID index and reads a name out of one that encodes it", () => {
    expect(bri(".3.1")).toBe("3.1");
    expect(bri("")).toBe("0");
    expect(bri(null)).toBe("0");
    expect(dti(".6.116.115.99.116.115.116")).toBe("tsctst");
    expect(dti("7")).toBeNull();
    expect(dti("1.65")).toBeNull();
  });

  it("keeps each joined row's index beside its name", () => {
    const { rows } = jer({
      names: new Map([[".5", "vs_a"], [".9", "vs_b"]]), state: null, address: null, port: null, columns: new Map(),
    }, nec({}));
    expect(rows.map((r) => [r.rowKey, r.index])).toEqual([["vs_a", "5"], ["vs_b", "9"]]);
  });
});
