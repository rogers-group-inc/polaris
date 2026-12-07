/**
 * tests/unit/assetsMaintenanceRuleLookups.test.ts — the Maintenance editor's
 * rule lookups against the REAL response shapes.
 *
 * GET /asset-types answers `{ types: [...] }`. The editor once called `.map`
 * straight on that object; the throw escaped the lookup loader before the
 * integrations fetch ran, and the Integration rule sat at "Loading
 * integrations…" forever. The other maintenance harnesses stub asset types as
 * a bare `[]`, which is why none of them caught it.
 *
 * Also: the Source rule offers the discovery-source vocabulary and saves a
 * single exact sourceKind.
 */

import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const g = globalThis as Record<string, unknown>;
let win: Window;
let openMaintenanceModal: () => Promise<void>;

function renderTabbedBody(prefix: string, tabs: { key: string; label: string; html: string }[]): string {
  return '<div class="page-tabs" id="' + prefix + '-tabs">' +
    tabs.map((t) => '<button type="button" class="page-tab" data-tab="' + t.key + '">' + t.label + "</button>").join("") +
    "</div>" + tabs.map((t) => '<div id="' + prefix + "-tab-" + t.key + '">' + t.html + "</div>").join("");
}

const tick = () => new Promise((r) => setTimeout(r, 10));

beforeAll(() => {
  win = new Window();
  g.window = win;
  g.document = win.document;
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  g.showToast = () => {};
  g.showConfirm = async () => false;
  g.closeModal = () => {};
  g.wireModalTabs = () => {};
  g.tabbedBodyHTML = renderTabbedBody;
  g._assetSourceLabels = { "unraid-container": "Unraid (container)", "ad": "Active Directory" };
  g.openModal = (_title: string, body: string, footer: string) => {
    win.document.body.innerHTML = body + footer;
  };
  g.api = {
    // The real shapes: an object wrapper on both.
    assetTypes: { list: async () => ({ types: [{ name: "container", label: "Container" }] }) },
    integrations: { list: async () => ({ integrations: [{ id: "int-tower", name: "Tower", type: "unraid" }] }) },
    assets: { list: async () => ({ assets: [] }) },
    maintenanceSchedules: {
      list: async () => ({ schedules: [] }),
      occurrences: async () => ({ occurrences: [] }),
      preview: async () => ({ total: 0, assets: [] }),
    },
  };
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/api.js"), "utf8").match(/function collectTagCriteria[\s\S]*?\n}\r?\n/)![0] +
    "\nglobalThis.collectTagCriteria = collectTagCriteria;");
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/recurrence-editor.js"), "utf8"));
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/assets-maintenance.js"), "utf8"));
  openMaintenanceModal = (win as unknown as { openMaintenanceModal: typeof openMaintenanceModal }).openMaintenanceModal;
});

function switchFirstRuleTo(field: string) {
  const sel = win.document.querySelector("#maint-rules .maint-rule .maint-rule-field") as unknown as
    { value: string; dispatchEvent: (e: unknown) => void };
  sel.value = field;
  sel.dispatchEvent(new win.Event("change", { bubbles: true }));
}

describe("Maintenance editor rule lookups", () => {
  it("the Integration rule lists the integrations once they load (asset types answer { types })", async () => {
    await openMaintenanceModal();
    switchFirstRuleTo("integration");
    await tick();
    const opts = Array.from(win.document.querySelectorAll("#maint-rules .maint-rule-integration option"))
      .map((o) => o.textContent);
    expect(opts).toEqual(["Tower (unraid)"]);
    // The asset-type datalist filled from the same wrapped response.
    expect(win.document.querySelector("#maint-assettype-list option")!.getAttribute("value")).toBe("container");
  });

  it("the Source rule offers the source vocabulary and saves one exact kind", async () => {
    await openMaintenanceModal();
    switchFirstRuleTo("source");
    const sel = win.document.querySelector("#maint-rules .maint-rule-input") as unknown as
      { value: string; tagName: string; options: ArrayLike<{ textContent: string }> };
    expect(sel.tagName).toBe("SELECT");
    expect(Array.from(sel.options).map((o) => o.textContent)).toEqual(["Pick a source", "Active Directory", "Unraid (container)"]);
    sel.value = "unraid-container";
    const criteria = (g.collectTagCriteria as (c: unknown) => unknown)({
      rowSelector: "#maint-rules .maint-rule", fieldSel: ".maint-rule-field",
      integrationSel: ".maint-rule-integration", opSel: ".maint-rule-op", inputSel: ".maint-rule-input",
    });
    expect(criteria).toEqual({ version: 1, match: "all", rules: [{ field: "source", op: "exact", values: ["unraid-container"] }] });
  });
});
