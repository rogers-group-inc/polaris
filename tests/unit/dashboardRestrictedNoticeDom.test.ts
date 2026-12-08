/**
 * tests/unit/dashboardRestrictedNoticeDom.test.ts — business rule 214 on the
 * desktop dashboard (public/js/dashboard.js → renderRestrictedNotice).
 *
 * An account on the built-in Restricted role reaches nothing, so the dashboard
 * must say so — and name who can fix it — instead of drawing an empty canvas
 * or a canvas of refused widgets. Its edit / refresh verbs go away, and no
 * widget is rendered or fetched. Any other role gets the normal dashboard.
 */

import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const SRC = readFileSync(resolve(__dirname, "../../public/js/dashboard.js"), "utf8");
const g = globalThis as Record<string, unknown>;

// The header + card markup of public/index.html, trimmed to what dashboard.js reads.
const PAGE_HTML =
  '<div class="table-head-row folder-head-card">' +
    '<div id="dashboard-tabs" class="dashboard-tabs" hidden></div>' +
    '<div class="table-head-controls">' +
      '<button id="dashboard-refresh">Refresh</button>' +
      '<button id="dashboard-customize">Customize Page</button>' +
      '<button id="dashboard-done" hidden>Done Editing</button>' +
    "</div>" +
  "</div>" +
  '<div id="dashboard-empty-state" class="dashboard-empty">Click the pencil to build your dashboard.</div>' +
  '<div id="dashboard-canvas" class="dashboard-canvas" hidden></div>';

function layout() {
  return {
    version: 3,
    activeId: "d1",
    dashboards: [{ id: "d1", name: "Depot", columns: [{ id: "c1", width: 6, widgets: [{ id: "w1", type: "statusSummary", height: 1, config: {} }] }] }],
  };
}

async function boot(role: string) {
  const win = new Window();
  const doc = win.document;
  const fetched: string[] = [];
  g.window = win;
  g.document = doc;
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  g.showToast = () => {};
  g.showConfirm = async () => true;
  g.openModal = () => {};
  g.closeModal = () => {};
  g.isAdmin = () => role === "admin";
  g.isRestrictedRole = () => role === "restricted";
  g.currentUsername = "newcomer<x>";
  g.userReady = Promise.resolve();
  g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.api = { me: { dashboard: { get: async () => layout(), put: async (l: unknown) => l } } };
  g.PolarisWidgets = {
    uuid: () => "u",
    getByType: (type: string) => ({ type, title: type, renderInstance: () => {}, fetchData: async () => { fetched.push(type); return null; } }),
    getAllowed: () => [],
    widgetTitle: () => "Widget",
  };
  g.WidgetLibrary = { open: () => {}, close: () => {}, isOpen: () => false };
  g.CSS = { escape: (s: string) => s };

  doc.body.innerHTML = PAGE_HTML;
  (0, eval)(SRC);
  doc.dispatchEvent(new win.Event("DOMContentLoaded", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  return { doc, fetched };
}

afterEach(async () => {
  // Drain dashboard.js's debounced save before the next case swaps the stubs.
  await new Promise((r) => setTimeout(r, 850));
});

describe("dashboard — Restricted role notice (rule 214)", () => {
  it("replaces the canvas with a contact-your-administrator notice and offers no verbs", async () => {
    const { doc, fetched } = await boot("restricted");
    const notice = doc.querySelector("#dashboard-empty-state .dashboard-restricted");
    expect(notice).not.toBeNull();
    expect(notice!.getAttribute("role")).toBe("status");
    expect(notice!.textContent).toContain("Restricted");
    expect(notice!.textContent).toContain("Contact your Polaris administrator");
    // The username is escaped, never injected.
    expect(notice!.innerHTML).toContain("newcomer&lt;x&gt;");
    expect(doc.getElementById("dashboard-empty-state")!.hasAttribute("hidden")).toBe(false);
    expect(doc.getElementById("dashboard-canvas")!.hasAttribute("hidden")).toBe(true);
    expect(doc.querySelector(".table-head-controls")!.hasAttribute("hidden")).toBe(true);
    expect(doc.querySelector("#dashboard-canvas .dashboard-widget")).toBeNull();
    expect(fetched).toEqual([]);
  });

  it("draws the normal dashboard for any other role", async () => {
    const { doc } = await boot("user");
    expect(doc.querySelector(".dashboard-restricted")).toBeNull();
    expect(doc.querySelector(".table-head-controls")!.hasAttribute("hidden")).toBe(false);
    expect(doc.querySelector("#dashboard-canvas .dashboard-widget")).not.toBeNull();
  });
});
