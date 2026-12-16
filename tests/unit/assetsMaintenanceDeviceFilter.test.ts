/**
 * tests/unit/assetsMaintenanceDeviceFilter.test.ts — the Maintenance editor's
 * "Which devices?" filter is the automation wizard's condition builder.
 *
 * Pins what the swap from the flat rule rows to the shared builder must keep:
 *   - the vocabulary comes from GET /maintenance-schedules/filter-schema and
 *     never offers `status` (maintenance flips it — the server refuses one),
 *     not even on the fallback catalog when that read fails;
 *   - a save posts the tree as `assetCondition` and no `criteria`;
 *   - a not-yet-migrated schedule opens with the server's fold of its legacy
 *     filter (`assetConditionEffective`) in the builder;
 *   - a legacy filter the tree cannot express (Integration / Source) is
 *     explained, and saving it untouched posts its `criteria` back as stored;
 *   - the enable toggle never sends `assetCondition: null` for a row without a
 *     tree (null clears the filter, which would wipe a legacy row's criteria).
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const g = globalThis as Record<string, unknown>;
let win: Window;
type Body = Record<string, unknown>;
const created: Body[] = [];
const updated: Array<{ id: string; body: Body }> = [];
const previews: Body[] = [];
let schedules: Body[] = [];
let schemaFails = false;

let openMaintenanceModal: (opts?: Record<string, unknown>) => Promise<void>;
let maintSetScheduleEnabled: (id: string, enabled: boolean, row: Body) => Promise<unknown>;

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const $ = (sel: string) => win.document.querySelector(sel) as any;
const $$ = (sel: string) => Array.from(win.document.querySelectorAll(sel)) as any[];

const LEGACY_STUCK = { version: 1, match: "all", rules: [{ field: "integration", op: "exact", values: ["int-1"] }] };

beforeAll(() => {
  win = new Window();
  g.window = win;
  g.document = win.document;
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  g.showToast = () => {};
  g.showConfirm = async () => false;
  g.closeModal = () => {};
  g.wireModalTabs = () => {};
  g.tabbedBodyHTML = (_p: string, tabs: { html: string }[]) => tabs.map((t) => t.html).join("");
  g.openModal = (_t: string, body: string, footer: string) => { win.document.body.innerHTML = body + footer; };

  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/recurrence-editor.js"), "utf8"));
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/condition-builder.js"), "utf8"));
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/scope-vocabulary.js"), "utf8"));

  // What the server sends: the device-filter catalog minus status. Built from
  // the module's own fallback so the test does not hand-copy the meta shape.
  const fallback = (win as any).PolarisScopeVocabulary.FALLBACK_META;
  const serverMeta = { ...fallback, fields: fallback.fields.filter((f: { field: string }) => f.field !== "status") };

  g.api = {
    maintenanceSchedules: {
      list: async () => ({ schedules }),
      occurrences: async () => ({ occurrences: [] }),
      filterSchema: async () => {
        if (schemaFails) throw new Error("nope");
        return { scopeCondition: serverMeta, options: { manufacturers: ["APC"], assetTypes: [], tags: [] } };
      },
      preview: async (b: Body) => { previews.push(b); return { total: 1, unmonitored: 2, assets: [{ id: "a1", hostname: "ups-1" }] }; },
      create: async (b: Body) => { created.push(b); return { schedule: { id: "new" } }; },
      update: async (id: string, b: Body) => { updated.push({ id, body: b }); return { schedule: { id } }; },
    },
  };
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/assets-maintenance.js"), "utf8"));
  openMaintenanceModal = (win as any).openMaintenanceModal;
  maintSetScheduleEnabled = (win as any).maintSetScheduleEnabled;
});

beforeEach(() => {
  created.length = 0;
  updated.length = 0;
  previews.length = 0;
  schedules = [];
  schemaFails = false;
  win.document.body.innerHTML = "";
});

function fieldOptions(): string[] {
  return $$("#maint-cond-root .scr-row .scr-field option").map((o) => o.value);
}

// ENVIRONMENT NOTE: happy-dom mis-applies `<option selected>` (it reports a
// neighbouring option), so a select's value is always SET here, never read
// from rendered markup — and a loaded row is checked through its [selected]
// attributes. Real browsers honour the markup; this is the test env only.
function pinRow(row: any, field: string, operator: string) {
  const sel = row.querySelector(".scr-field");
  sel.value = field;
  sel.dispatchEvent(new win.Event("change", { bubbles: true }));
  const op = row.querySelector(".scr-op");
  op.value = operator;
  op.dispatchEvent(new win.Event("change", { bubbles: true }));
}

function fillFirstRow(field: string, value: string) {
  const row = $("#maint-cond-root .scr-row");
  pinRow(row, field, "contains");
  const input = row.querySelector(".scr-value");
  input.value = value;
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
}

describe("Maintenance Devices filter — the shared condition builder", () => {
  it("renders the builder with one starter row and never offers status", async () => {
    await openMaintenanceModal();
    expect($$("#maint-cond-root .scg-group")).toHaveLength(1);
    expect($$("#maint-cond-root .scr-row")).toHaveLength(1);
    expect(fieldOptions()).toContain("manufacturer");
    expect(fieldOptions()).not.toContain("status");
    expect($("#maint-scope-preview").className).toContain("aw-preview-box");
  });

  it("still never offers status when the filter-schema read fails", async () => {
    schemaFails = true;
    // The schema is cached per page load once a read succeeds, and an earlier
    // test's did — clear the module's cache so this open fetches (and fails).
    (0, eval)("_maintFilterSchema = null");
    await openMaintenanceModal();
    expect(fieldOptions().length).toBeGreaterThan(0);
    expect(fieldOptions()).not.toContain("status");
  });

  it("previews and saves the tree as assetCondition, with no criteria", async () => {
    await openMaintenanceModal();
    fillFirstRow("manufacturer", "APC");
    await tick(500);
    expect(previews.at(-1)!.assetCondition).toEqual({
      op: "and", children: [{ field: "manufacturer", operator: "contains", value: "APC" }],
    });
    expect($("#maint-scope-preview").innerHTML).toContain("<strong>1</strong> monitored device(s) match this filter.");
    expect($("#maint-scope-preview").innerHTML).toContain("+2 unmonitored");

    $("#maint-name").value = "UPS firmware";
    $("#maint-save").click();
    await tick();
    expect(created).toHaveLength(1);
    expect(created[0].assetCondition).toEqual({
      op: "and", children: [{ field: "manufacturer", operator: "contains", value: "APC" }],
    });
    expect(created[0]).not.toHaveProperty("criteria");
  });

  it("refuses to save with neither a condition nor explicit devices", async () => {
    await openMaintenanceModal();
    $("#maint-name").value = "Nothing";
    $("#maint-save").click();
    await tick();
    expect(created).toHaveLength(0);
  });

  it("opens a not-yet-migrated schedule with the server's fold of its legacy filter", async () => {
    schedules = [{
      id: "s1", name: "Old", enabled: true, assetIds: [], pathCheckIds: [],
      schedule: { version: 1, kind: "oneshot", startAt: "2026-12-20T01:00", endAt: "2026-12-20T03:00" },
      criteria: { version: 1, match: "all", rules: [{ field: "hostname", op: "contains", values: ["sw"] }] },
      assetCondition: null,
      assetConditionEffective: { op: "and", children: [{ field: "hostname", operator: "contains", value: "sw" }] },
      assetFilterUnconvertible: [],
    }];
    await openMaintenanceModal({ scheduleId: "s1" });
    const row = $("#maint-cond-root .scr-row");
    expect(row.querySelector(".scr-field option[selected]").getAttribute("value")).toBe("hostname");
    expect(row.querySelector(".scr-op option[selected]").getAttribute("value")).toBe("contains");
    expect(row.querySelector(".scr-value").value).toBe("sw");
    expect($("#maint-filter-stuck").style.display).toBe("none");

    // Re-pin what the markup says (see the ENVIRONMENT NOTE), keeping the value.
    pinRow(row, "hostname", "contains");
    row.querySelector(".scr-value").value = "sw";
    $("#maint-save").click();
    await tick();
    expect(updated).toHaveLength(1);
    expect(updated[0].body.assetCondition).toEqual({ op: "and", children: [{ field: "hostname", operator: "contains", value: "sw" }] });
    expect(updated[0].body).not.toHaveProperty("criteria");
  });

  it("explains a legacy Integration filter and posts it back untouched when saved as is", async () => {
    schedules = [{
      id: "s2", name: "Tower", enabled: true, assetIds: [], pathCheckIds: [],
      schedule: { version: 1, kind: "oneshot", startAt: "2026-12-20T01:00", endAt: "2026-12-20T03:00" },
      criteria: LEGACY_STUCK, assetCondition: null,
      assetConditionEffective: null, assetFilterUnconvertible: ["integration"],
    }];
    await openMaintenanceModal({ scheduleId: "s2" });
    const note = $("#maint-filter-stuck");
    expect(note.style.display).toBe("");
    expect(note.textContent).toContain("Integration");

    $("#maint-save").click();
    await tick();
    expect(updated).toHaveLength(1);
    expect(updated[0].body.criteria).toEqual(LEGACY_STUCK);
    expect(updated[0].body).not.toHaveProperty("assetCondition");
  });

  it("the enable toggle passes the tree through, and omits it for a row without one", async () => {
    const base = {
      name: "x", assetIds: ["a1"], pathCheckIds: [], suppressChildren: true,
      schedule: { version: 1, kind: "oneshot", startAt: "2026-12-20T01:00", endAt: "2026-12-20T03:00" },
    };
    const tree = { op: "and", children: [{ field: "hostname", operator: "contains", value: "sw" }] };
    await maintSetScheduleEnabled("t1", false, { ...base, assetCondition: tree, criteria: null });
    await maintSetScheduleEnabled("t2", false, { ...base, assetCondition: null, criteria: LEGACY_STUCK });
    expect(updated[0].body.assetCondition).toEqual(tree);
    // JSON drops undefined, so the server sees no assetCondition key at all.
    expect(JSON.parse(JSON.stringify(updated[1].body))).not.toHaveProperty("assetCondition");
    expect(updated[1].body.criteria).toEqual(LEGACY_STUCK);
  });
});
