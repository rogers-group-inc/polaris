/**
 * tests/unit/entityTableSfDom.test.ts — the "table with history" list
 * (public/js/assets-entity-table.js, business rule 202) against the REAL
 * TableSF: clicking a column heading sorts, typing in a column's filter box
 * filters, and both survive the list being repainted with fresh data.
 *
 * entityTableUiDom.test.ts pins the markup; this pins the wiring, which only
 * fails in a browser otherwise.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { assetsFileSource } from "./_assetsSource.js";

const g = globalThis as Record<string, any>;
const lines = assetsFileSource("assets-entity-table.js").split(/\r?\n/);
const tableSfSrc = readFileSync(resolve(__dirname, "../../public/js/table-sf.js"), "utf8");

function fnSrc(name: string): string {
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`assets-entity-table.js: function ${name} not found`);
  const end = lines.findIndex((l, i) => i > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}

const FNS = [
  "_etFormat", "_etColLevel", "_etLevelCaption", "_etStateBadge", "_etSparkMean", "_etSparkSVG",
  "_etFilterRows", "_etSortValue", "_etSortRows", "_etCounts", "_etVipCellHTML", "_etAddressText",
  "_etShape", "_etSfRecord", "_etRowsShown", "_etHeadHTML", "_etBodyHTML", "_etTableHTML",
  "_etWireTable", "_etSummaryHTML", "_etRepaintTable",
];

const cfg = {
  stateSymbol: "st", healthyValues: ["7"], idleValues: ["4"],
  stateLabels: { ok: "Up", idle: "Out of service", problem: "Not up", expected: "Down by design" },
  expectedPattern: "httpredir",
  addressSymbol: "addr", portSymbol: "port", sparkChart: "Traffic", maxRows: 200,
  columns: [
    { slot: 1, label: "Health", symbol: "h", reading: "raw", unit: "%", chart: null, scale: 1, warning: null, critical: null, inList: true },
    { slot: 2, label: "Clients", symbol: "c", reading: "raw", unit: "", chart: null, scale: 1, warning: null, critical: null, inList: true },
  ],
};

const row = (label: string, state: string, clients: number, traffic: number) => ({
  rowKey: label, label, address: "10.20.40.10", port: 443, state, level: "none",
  values: { "1": state === "ok" ? 100 : 0, "2": clients }, current: true,
  spark: [{ t: 1, v: traffic }, { t: 2, v: traffic }], vips: [],
});

const ROWS = [
  row("vs_web", "ok", 40, 900),
  row("vs_api", "ok", 250, 500),
  row("vs_web_httpredir", "expected", 0, 0),
  row("vs_reports", "problem", 3, 10),
];

let win: Window;
let doc: Window["document"];
let section: any;
const WID = "w1";

const names = () => Array.from(doc.querySelectorAll(`#et-tbody-${WID} > tr a.et-open`)).map((a) => a.textContent);
const click = (el: any) => el.dispatchEvent(new (win as any).Event("click", { bubbles: true, cancelable: true }));
const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const sortBy = (key: string) => click(doc.querySelector(`#et-table-${WID} th[data-sf-key="${key}"] .sf-header`));
async function typeFilter(key: string, value: string): Promise<void> {
  const inp: any = doc.querySelector(`#et-table-${WID} th[data-sf-key="${key}"] input.sf-filter`);
  inp.value = value;
  inp.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
  await settle(260);
}

/** What `_etPaint` does to the list, without the header strip around it. */
function paint(): void {
  section.innerHTML = '<span class="et-summary"></span><div class="et-table-host">' + g._etTableHTML(WID) + "</div>";
  g._etWireTable(section, WID);
}

beforeEach(() => {
  win = new Window();
  doc = win.document;
  g.window = win;
  g.document = doc;
  g.localStorage = (win as any).localStorage;
  g.MutationObserver = (win as any).MutationObserver;
  g.ResizeObserver = (win as any).ResizeObserver;
  g.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
  g.getComputedStyle = (el: Element) => (win as any).getComputedStyle(el);
  g.CSS = (win as any).CSS;
  g.currentUsername = "tester";
  g.escapeHtml = (s: unknown) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.applyTableLayout = undefined;
  g._wireDependencyTreeLinks = undefined;
  g.ET_SI_UNITS = ["b/s"];
  (0, eval)(tableSfSrc);
  g.PolarisPrefs = (win as any).PolarisPrefs;
  g._et = { assetId: "a1", tables: { [WID]: { data: { widget: { id: WID, name: "Virtual Servers", config: cfg }, rows: ROWS }, range: "12h", filter: "", sf: null } } };
  for (const f of FNS) (0, eval)(fnSrc(f));
  doc.body.innerHTML = `<div class="entity-table-section" data-entity-widget="${WID}"></div>`;
  section = doc.querySelector(".entity-table-section");
  paint();
});

describe("the list on the real table kit", () => {
  it("opens busiest first, with a sort control and a filter box on the text columns", () => {
    expect(names()).toEqual(["vs_web", "vs_api", "vs_reports", "vs_web_httpredir"]);
    expect(doc.querySelector(`#et-table-${WID} th[data-sf-key="name"] .sf-header`)).not.toBeNull();
    expect(doc.querySelector(`#et-table-${WID} th[data-sf-key="state"] input.sf-filter`)).not.toBeNull();
    // A value column sorts but carries no filter box.
    expect(doc.querySelector(`#et-table-${WID} th[data-sf-key="v2"] .sf-header`)).not.toBeNull();
    expect(doc.querySelector(`#et-table-${WID} th[data-sf-key="v2"] input.sf-filter`)).toBeNull();
  });

  it("sorts by a clicked heading, and reverses on a second click", () => {
    sortBy("name");
    expect(names()).toEqual(["vs_api", "vs_reports", "vs_web", "vs_web_httpredir"]);
    sortBy("name");
    expect(names()).toEqual(["vs_web_httpredir", "vs_web", "vs_reports", "vs_api"]);
  });

  it("sorts a value column as numbers", () => {
    sortBy("v2");
    const asc = names();
    sortBy("v2");
    const desc = names();
    expect([asc, desc]).toContainEqual(["vs_web_httpredir", "vs_reports", "vs_web", "vs_api"]);
    expect([asc, desc]).toContainEqual(["vs_api", "vs_web", "vs_reports", "vs_web_httpredir"]);
  });

  it("filters on a column, by the state's label, and updates the count", async () => {
    await typeFilter("state", "down by");
    expect(names()).toEqual(["vs_web_httpredir"]);
    expect(section.querySelector(".et-summary").textContent).toContain("1 of 4");
    await typeFilter("state", "");
    expect(names().length).toBe(4);
    await typeFilter("name", "web");
    expect(names()).toEqual(["vs_web", "vs_web_httpredir"]);
  });

  it("keeps the sort when the list is painted again with fresh data", () => {
    sortBy("name");
    paint();
    expect(names()).toEqual(["vs_api", "vs_reports", "vs_web", "vs_web_httpredir"]);
  });
});
