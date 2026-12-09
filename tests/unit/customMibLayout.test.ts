/**
 * tests/unit/customMibLayout.test.ts — the Manufacturer Profile tab's per-profile widget
 * layout (the dashboard's column model, edited with the tab's pencil).
 *
 * Server half: `sanitizeWidgetLayout` is what makes a stored layout safe to
 * render for THIS profile — a stale editor must not keep a deleted widget or
 * carry in another profile's, and an off-grid width or height must fall back
 * rather than break the grid. Client half: the tab must still show a widget
 * created after the layout was saved (`_cmibCompleteLayout`), and a drag must
 * land a card exactly where the marker said (`_cmibMoveWidget`), dropping the
 * column it emptied.
 *
 * assets.js is a browser script with no module boundary, so the client
 * functions are sliced out by name and eval'd, as in assetAlertsTabDom.test.ts.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { sanitizeWidgetLayout } from "../../src/services/manufacturerProfileService.js";
import { layoutWidgetKinds } from "../../src/services/manufacturerProfileService.js";
import { assetsSource } from "./_assetsSource.js";

const lines = assetsSource().split(/\r?\n/);

function fnSrc(name: string): string {
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`function ${name} not found in assets.js`);
  const end = lines.findIndex((l, i) => i > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}

const g = globalThis as Record<string, any>;
new Function(
  "g",
  "var CMIB_WIDTHS = [3, 4, 6, 12];\n" +
  [fnSrc("_cmibIsMfr"), fnSrc("_cmibCanTable"), fnSrc("_cmibCleanTables"), fnSrc("_cmibCompleteLayout")].join("\n") +
  "\ng._cmibCompleteLayout = _cmibCompleteLayout;",
)(g);
// _cmibMoveWidget / _cmibFindCol read the module-level `_cmib`; bind a fresh
// one per test.
const bound = new Function("state", `var _cmib = state;\n${fnSrc("_cmibFindCol")}\n${fnSrc("_cmibMoveWidget")}\nreturn _cmibMoveWidget;`);

const W = (id: string, enabled: boolean | null = false) => ({ id, enabled });

describe("sanitizeWidgetLayout (server)", () => {
  const ids = new Set(["a", "b", "c"]);

  it("keeps a valid layout as is", () => {
    const layout = { version: 1, columns: [{ id: "c1", width: 6, widgets: [{ id: "a", height: 2 }, { id: "b", height: 1 }] }] };
    expect(sanitizeWidgetLayout(layout, ids)).toEqual(layout);
  });

  it("drops unknown and repeated widgets, then the columns they emptied", () => {
    const out = sanitizeWidgetLayout({ version: 1, columns: [
      { id: "c1", width: 3, widgets: [{ id: "gone", height: 1 }] },
      { id: "c2", width: 4, widgets: [{ id: "a", height: 1 }, { id: "a", height: 3 }, { id: "other-profile", height: 1 }] },
    ] }, ids);
    expect(out).toEqual({ version: 1, columns: [{ id: "c2", width: 4, widgets: [{ id: "a", height: 1 }] }] });
  });

  it("falls back on an off-grid width or height instead of failing", () => {
    const out = sanitizeWidgetLayout({ columns: [{ id: "c1", width: 7, widgets: [{ id: "a", height: 9 }] }] }, ids);
    expect(out).toEqual({ version: 1, columns: [{ id: "c1", width: 3, widgets: [{ id: "a", height: 1 }] }] });
  });

  it("is null for nothing usable, so the tab shows its default grid", () => {
    expect(sanitizeWidgetLayout(null, ids)).toBeNull();
    expect(sanitizeWidgetLayout({ columns: "x" }, ids)).toBeNull();
    expect(sanitizeWidgetLayout({ columns: [{ id: "c", width: 3, widgets: [{ id: "zzz", height: 1 }] }] }, ids)).toBeNull();
  });
});

describe("_cmibCompleteLayout (client)", () => {
  it("appends a widget the saved layout does not mention, and ignores Generic API widgets", () => {
    const saved = { version: 1, columns: [{ id: "c1", width: 6, widgets: [{ id: "a", height: 2 }, { id: "deleted", height: 1 }] }] };
    const out = g._cmibCompleteLayout(saved, [W("a"), W("new"), W("feed", null)]);
    expect(out.columns).toEqual([
      { id: "c1", width: 6, widgets: [{ id: "a", height: 2 }] },
      { id: "col-new", width: 3, widgets: [{ id: "new", height: 1 }] },
    ]);
  });

  it("with nothing saved gives every widget its own 3-wide column", () => {
    const out = g._cmibCompleteLayout(null, [W("a"), W("b")]);
    expect(out.columns.map((c: { width: number; widgets: unknown[] }) => [c.width, c.widgets.length])).toEqual([[3, 1], [3, 1]]);
  });
});

describe("value display (client: _cwDisplay / _formatDuration)", () => {
  // A stand-in for PolarisTempUnit's two-way helpers; the real module is
  // pinned in tempUnit.test.ts. `fahrenheit` is the install's unit.
  function tu(fahrenheit: boolean) {
    const isC = (u: unknown) => typeof u === "string" && /^\s*(?:°\s*)?c\s*$/i.test(u);
    const isF = (u: unknown) => typeof u === "string" && /^\s*(?:°\s*)?f\s*$/i.test(u);
    return {
      isTemperatureUnit: (u: unknown) => isC(u) || isF(u),
      displayUnitAny: () => (fahrenheit ? "°F" : "°C"),
      toDisplay: (v: number, u: unknown) =>
        isC(u) ? (fahrenheit ? v * 9 / 5 + 32 : v) : isF(u) ? (fahrenheit ? v : (v - 32) * 5 / 9) : v,
    };
  }
  function load(fahrenheit: boolean) {
    return new Function(
      "window",
      `${fnSrc("_formatNumber")}\n${fnSrc("_formatDuration")}\n${fnSrc("_cwDisplay")}\nreturn { display: _cwDisplay, duration: _formatDuration };`,
    )({ PolarisTempUnit: tu(fahrenheit) });
  }
  const show = (lib: any, w: any, n: number) => { const f = lib.display(w); return f.text(f.conv(n)); };

  it("shows a °C widget in °F on a Fahrenheit install, and a °F widget in °C on a Celsius one", () => {
    expect(show(load(true), { displayOptions: { unit: "°C" } }, 25)).toBe("77.0 °F");
    expect(show(load(false), { displayOptions: { unit: "°F" } }, 212)).toBe("100.0 °C");
    // Matching units: no conversion.
    expect(show(load(false), { displayOptions: { unit: "C" } }, 24)).toBe("24.0 °C");
  });

  it("reads a duration from seconds or TimeTicks as the two largest units", () => {
    const lib = load(false);
    expect(show(lib, { displayOptions: { format: "duration_s" } }, 4980)).toBe("1 h 23 m");
    // APC upsAdvBatteryRunTimeRemaining: 162000 TimeTicks = 1620 s.
    expect(show(lib, { displayOptions: { format: "duration_ticks" } }, 162000)).toBe("27 m 0 s");
    expect(lib.duration(42)).toBe("42 s");
    expect(lib.duration(2 * 86400 + 3 * 3600 + 59)).toBe("2 d 3 h");
  });

  it("leaves a plain number with its own unit alone", () => {
    expect(show(load(true), { displayOptions: { unit: "%" } }, 42)).toBe("42.0 %");
  });
});

describe("display-type picker (client)", () => {
  const picker = new Function(
    "escapeHtml",
    `${lines.find((l) => l.startsWith("var CMIB_DISPLAY_TYPES"))}\n${fnSrc("_cmibCanSwitchType")}\n${fnSrc("_cmibTypePickerHTML")}\nreturn { can: _cmibCanSwitchType, html: _cmibTypePickerHTML };`,
  )((x: unknown) => String(x ?? ""));

  it("is offered for a scalar gauge, line or value widget", () => {
    for (const widgetType of ["gauge", "line", "value"]) {
      expect(picker.can({ type: "scalar", widgetType })).toBe(true);
    }
  });

  it("is offered for a table widget pointed at a scalar, with Table kept as an option", () => {
    // The "Last Fail Cause" case: a scalar symbol shown as a Table reads
    // "No rows."; the picker is how it becomes a Value.
    expect(picker.can({ type: "scalar", widgetType: "table" })).toBe(true);
    expect(picker.html({ id: "w", type: "scalar", widgetType: "table" })).toContain('value="table" selected');
  });

  it("is not offered for a state probe, an HTTP check or a real table walk", () => {
    expect(picker.can({ type: "scalar", widgetType: "state" })).toBe(false);
    expect(picker.can({ type: "scalar", widgetType: "http" })).toBe(false);
    expect(picker.can({ type: "table", widgetType: "table" })).toBe(false);
    expect(picker.html({ id: "w", type: "table", widgetType: "line" })).toBe("");
  });
});

describe("_cmibMoveWidget (client)", () => {
  let state: { working: { version: 1; columns: Array<{ id: string; width: number; widgets: Array<{ id: string; height: number }> }> } };
  let move: (id: string, col: string | null, index: number) => void;

  beforeEach(() => {
    state = { working: { version: 1, columns: [
      { id: "c1", width: 6, widgets: [{ id: "a", height: 1 }, { id: "b", height: 2 }, { id: "c", height: 1 }] },
      { id: "c2", width: 3, widgets: [{ id: "d", height: 1 }] },
    ] } };
    move = bound(state);
  });

  const order = () => state.working.columns.map((c) => [c.id, c.widgets.map((w) => w.id).join("")]);

  it("reorders within a column, landing where the marker was", () => {
    move("a", "c1", 2); // dropped between b and c
    expect(order()).toEqual([["c1", "bac"], ["c2", "d"]]);
  });

  it("moves to another column and keeps the card's height", () => {
    move("b", "c2", 0);
    expect(order()).toEqual([["c1", "ac"], ["c2", "bd"]]);
    expect(state.working.columns[1].widgets[0]).toEqual({ id: "b", height: 2 });
  });

  it("starts a new column, and drops the column it emptied", () => {
    move("d", null, 0);
    expect(order().map((x) => x[1])).toEqual(["abc", "d"]);
    expect(state.working.columns).toHaveLength(2);
    expect(state.working.columns[1].id).not.toBe("c2");
  });
});

// Widgets shown as table columns (rule 202) ride on the same layout.
describe("sanitizeWidgetLayout tables (server)", () => {
  const ids = new Set(["t1", "t2", "s1", "g1", "e1"]);
  const kinds = layoutWidgetKinds([
    { id: "t1", type: "table", widgetType: "table" }, { id: "t2", type: "table", widgetType: "table" },
    { id: "s1", type: "table", widgetType: "state" }, { id: "g1", type: "scalar", widgetType: "gauge" },
    { id: "e1", type: "table", widgetType: "entityTable" },
  ]);

  it("keeps tables, even with no card column, trimming names and empty headings", () => {
    const out = sanitizeWidgetLayout({ version: 1, columns: [], tables: [
      { id: "tbl-a", name: "ignored", entity: "e1", widgets: [{ id: "t1", label: "Hits" }] },
      { id: "tbl-b", name: " Groups ", entity: null, widgets: [{ id: "s1" }, { id: "t2", label: "  " }] },
    ] }, ids, kinds);
    expect(out).toEqual({ version: 1, columns: [], tables: [
      { id: "tbl-a", name: "", entity: "e1", widgets: [{ id: "t1", label: "Hits" }] },
      { id: "tbl-b", name: "Groups", entity: null, widgets: [{ id: "s1", label: null }, { id: "t2", label: null }] },
    ] });
  });

  it("drops a single-value member, a widget's second table, an unnamed table, an unknown or repeated table with history", () => {
    const out = sanitizeWidgetLayout({ version: 1, columns: [], tables: [
      { id: "a", name: "", entity: "e1", widgets: [{ id: "g1" }, { id: "t1" }] },
      { id: "b", name: "X", entity: null, widgets: [{ id: "t1" }] },
      { id: "c", name: "", entity: null, widgets: [{ id: "t2" }] },
      { id: "d", name: "", entity: "nope", widgets: [{ id: "t2" }] },
      { id: "e", name: "", entity: "e1", widgets: [{ id: "s1" }] },
    ] }, ids, kinds);
    expect(out?.tables).toEqual([{ id: "a", name: "", entity: "e1", widgets: [{ id: "t1", label: null }] }]);
  });

  it("caps a table at eight widgets and never reuses a widget's id as a table's", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, type: "table", widgetType: "table" }));
    const out = sanitizeWidgetLayout(
      { columns: [], tables: [{ id: "m0", name: "Big", entity: null, widgets: many.map((m) => ({ id: m.id })) }] },
      new Set(many.map((m) => m.id)), layoutWidgetKinds(many),
    );
    expect(out?.tables?.[0].widgets).toHaveLength(8);
    expect(out?.tables?.[0].id).not.toBe("m0");
  });

  it("drops tables when the caller does not say which widgets read rows", () => {
    expect(sanitizeWidgetLayout({ columns: [], tables: [{ id: "a", name: "T", entity: null, widgets: [{ id: "t1" }] }] }, ids)).toBeNull();
  });
});

describe("_cmibCompleteLayout tables (client)", () => {
  it("carries the saved tables, without widgets the profile no longer has", () => {
    const widgets = [{ id: "a", enabled: true, type: "table", widgetType: "table" }, { id: "g", enabled: true, type: "scalar", widgetType: "gauge" }];
    const out = g._cmibCompleteLayout({ columns: [], tables: [
      { id: "x", name: "T", entity: null, widgets: [{ id: "a" }, { id: "gone" }, { id: "g" }] },
      { id: "y", name: "Empty", entity: null, widgets: [{ id: "gone" }] },
    ] }, widgets);
    expect(out.tables).toEqual([{ id: "x", name: "T", entity: null, widgets: [{ id: "a", label: null }] }]);
    expect(g._cmibCompleteLayout(null, widgets).tables).toBeUndefined();
  });
});
