/**
 * tests/unit/entityTableSfDom.test.ts — the "table with history" list
 * (public/js/assets-entity-table.js, business rule 202) against the REAL
 * TableSF: clicking a column heading sorts, typing in a column's filter box
 * filters, State filters by a checkbox list of its states, and both survive the list being repainted with fresh data; the
 * list shows one page, and Clear Filters sits beside the rows-per-page select.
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
  "_etFormat", "_etLevelCaption", "_etStateText", "_etStateOptions", "_etStateBadge", "_etPageSize", "_etSetPageSize",
  "_etFilterRows", "_etCounts", "_etDim", "_etLookupText", "_etPublishedText", "_etPublishedByCellHTML", "_etNetworkCellHTML", "_etAssetsCellHTML", "_etDnsCellHTML", "_etLookupColumns", "_etBandRowHTML", "_etPaintBands", "_etRowLookupsHTML", "_etAddressText",
  "_etShape", "_etSfRecord", "_etRowsShown", "_etPageRows", "_etHeadHTML", "_etBodyHTML", "_etTableHTML",
  "_etWireTable", "_etSummaryHTML", "_etRenderPages", "_etRepaintTable",
];

const cfg = {
  stateSymbol: "st", healthyValues: ["7"], idleValues: ["4"],
  stateLabels: { ok: "Up", idle: "Out of service", problem: "Not up", expected: "Down by design" },
  expectedPattern: "httpredir",
  addressSymbol: "addr", portSymbol: "port", maxRows: 200,
  columns: [
    { slot: 1, label: "Health", symbol: "h", reading: "raw", unit: "%", chart: null, scale: 1, warning: null, critical: null, inList: true },
    { slot: 2, label: "Clients", symbol: "c", reading: "raw", unit: "", chart: null, scale: 1, warning: null, critical: null, inList: true },
  ],
};

const row = (label: string, state: string, clients: number) => ({
  rowKey: label, label, address: "10.20.40.10", port: 443, state, level: "none",
  values: { "1": state === "ok" ? 100 : 0, "2": clients }, current: true, lookups: {},
});

const ROWS = [
  row("vs_web", "ok", 40),
  row("vs_api", "ok", 250),
  row("vs_web_httpredir", "expected", 0),
  row("vs_reports", "problem", 3),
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

/** The pager's last call: what `renderPageControls` was asked to draw. */
let pager: { total: number; size: number; page: number; go: (p: number) => void } | null = null;

/** What `_etPaint` does to the list: the right cluster, the table and the page navigation's place. */
function paint(): void {
  section.innerHTML = '<div class="et-toolbar-right"><select class="et-page-size"><option value="15">15</option><option value="25">25</option></select></div>' +
    '<span class="et-summary"></span><div class="et-table-host">' + g._etTableHTML(WID) + '</div><div id="et-pages-' + WID + '"></div>';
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
  g.ET_PAGE_SIZES = [15, 25, 50, 100];
  g._etPageSizeCache = null;
  pager = null;
  g.renderPageControls = (_id: string, total: number, size: number, page: number, go: (p: number) => void) => { pager = { total, size, page, go }; };
  g.clearPageControls = () => { pager = null; };
  (0, eval)(tableSfSrc);
  g.PolarisPrefs = (win as any).PolarisPrefs;
  g._et = { assetId: "a1", tables: { [WID]: { data: { widget: { id: WID, name: "Virtual Servers", config: cfg }, rows: ROWS }, filter: "", page: 1, sf: null } } };
  for (const f of FNS) (0, eval)(fnSrc(f));
  doc.body.innerHTML = `<div class="entity-table-section" data-entity-widget="${WID}"></div>`;
  section = doc.querySelector(".entity-table-section");
  paint();
});

describe("the list on the real table kit", () => {
  it("opens in the order the server sent, with a sort control and a filter box on the text columns", () => {
    expect(names()).toEqual(["vs_web", "vs_api", "vs_web_httpredir", "vs_reports"]);
    expect(doc.querySelector(`#et-table-${WID} th[data-sf-key="name"] .sf-header`)).not.toBeNull();
    // State is a checkbox list of its states, not a text box.
    expect(doc.querySelector(`#et-table-${WID} th[data-sf-key="state"] input.sf-filter`)).toBeNull();
    expect(doc.querySelector(`#et-table-${WID} th[data-sf-key="state"] .sf-multi-button`)).not.toBeNull();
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

  it("filters State by ticked states, in the badges' words, and updates the count", async () => {
    const th = doc.querySelector(`#et-table-${WID} th[data-sf-key="state"]`) as any;
    const boxes = Array.from(th.querySelectorAll(".sf-multi-popover input[type=checkbox]")) as any[];
    expect(boxes.map((b) => b.value)).toEqual(["Up", "Not up", "Out of service", "Down by design"]);
    const tick = (value: string, on: boolean) => {
      const b = boxes.find((x) => x.value === value);
      b.checked = on;
      b.dispatchEvent(new (win as any).Event("change", { bubbles: true }));
    };
    tick("Down by design", true);
    expect(names()).toEqual(["vs_web_httpredir"]);
    expect(section.querySelector(".et-summary").textContent).toContain("1 of 4");
    tick("Not up", true);
    expect(names()).toEqual(["vs_web_httpredir", "vs_reports"]);
    tick("Down by design", false);
    tick("Not up", false);
    expect(names().length).toBe(4);
  });

  it("filters on a text column", async () => {
    await typeFilter("name", "web");
    expect(names()).toEqual(["vs_web", "vs_web_httpredir"]);
  });

  it("puts Clear Filters before the rows-per-page select, and draws no page navigation for a short list", () => {
    const right = section.querySelector(".et-toolbar-right");
    expect(Array.from(right.children).map((el: any) => el.className)).toEqual(["btn btn-sm btn-secondary sf-clear-btn", "et-page-size"]);
    expect(right.querySelector(".et-page-size").value).toBe("15");
    expect(pager).toBeNull();
  });

  it("shows one page of a long list, moves between pages, and returns to the first on a new filter or sort", async () => {
    const many = Array.from({ length: 40 }, (_, i) => row("vs_" + String(i + 1).padStart(2, "0"), "ok", i));
    g._et.tables[WID].data.rows = many;
    paint();
    expect(names()).toEqual(many.slice(0, 15).map((r) => r.label));
    expect(pager).toMatchObject({ total: 40, size: 15, page: 1 });
    pager!.go(3);
    expect(names()).toEqual(many.slice(30).map((r) => r.label));
    expect(pager).toMatchObject({ page: 3 });
    expect(section.querySelector(".et-summary").textContent).toContain("40 of 40");
    sortBy("name");
    expect(pager).toMatchObject({ page: 1 });
    pager!.go(2);
    await typeFilter("name", "vs_0");
    expect(names().length).toBe(9);
    // Nine rows fit on one page: no navigation.
    expect(pager).toBeNull();
    expect(g._et.tables[WID].page).toBe(1);
  });

  it("keeps the sort when the list is painted again with fresh data", () => {
    sortBy("name");
    paint();
    expect(names()).toEqual(["vs_api", "vs_reports", "vs_web", "vs_web_httpredir"]);
  });
});
