/**
 * tests/unit/automationsWizardDom.test.ts — DOM render smoke for the 7-step
 * automation wizard (public/js/automations-wizard.js).
 *
 * The wizard is a plain browser script (no module exports), so this test
 * loads it via eval into a happy-dom Window with the app-shell globals
 * stubbed (openModal/escapeHtml/permAtLeast/api/…) and the REAL schema
 * catalog from buildSchemaCatalog — then drives openAutomationWizard through
 * the first two steps. This is the regression net for the class of bug where
 * a helper is referenced during the modal-body assembly before its `var`
 * assignment has run (the wizard silently fails to open — nothing renders,
 * no toast — exactly what shipped when the condition builder's scMeta was
 * initialized after the body build).
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { installAppOverlay } from "../fixtures/appOverlay.js";
import { buildSchemaCatalog, ruleInputSchema } from "../../src/services/notificationTypes.js";
import { dimensionPickerMeta } from "../../src/services/notificationDimensionService.js";
import { fixSelects } from "../fixtures/happyDomSelects.js";
import { appSource } from "./_appSource.js";
import { wizardSource } from "./_automationsWizardSource.js";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const g = globalThis as Record<string, unknown>;
// Typed as the lib.dom Document (happy-dom implements it) so the test can use
// the standard HTMLInputElement / HTMLSelectElement casts.
let doc: Document;
let toastErrors: string[];
const savedPayloads: Record<string, unknown>[] = [];
/** Export writes through downloadJson; captured rather than downloaded. */
const downloads: { obj: unknown; filename: string }[] = [];
/** What POST /automations/preview answers — mutable so a test can hand the
 *  Devices step a carve-out picture without re-standing the whole harness. */
const DEFAULT_PREVIEW: Record<string, unknown> = { supported: true, totalEvaluated: 3, meetsCount: 0, matches: [] };
let previewResponse: Record<string, unknown> = DEFAULT_PREVIEW;
/** How many times POST /automations/preview was asked — view mode never asks. */
let previewCallCount = 0;
/** Every POST /automations/preview body, in order. */
const previewBodies: Record<string, unknown>[] = [];
/** The global capacity alert hold (rule 105) the event step reads and writes. */
let capHold: Record<string, unknown> = {
  holdMinutes: 30, intervalMinutes: 10, pending: null,
  recorded: { severity: "warning", recordedAt: "2026-10-13T22:16:49Z" },
};
const capHoldPuts: number[] = [];

beforeAll(() => {
  const win = new Window();
  doc = win.document as unknown as Document;
  g.window = win;
  g.document = doc;
  toastErrors = [];
  g.escapeHtml = (s: unknown) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.showToast = (msg: string, kind: string) => { if (kind === "error") toastErrors.push(msg); };
  g.showConfirm = async () => false;
  g.formatDate = (s: string) => String(s);
  g.permAtLeast = () => true;
  g.closeModal = () => {};
  // Mirror production: openModal creates ONE #modal-overlay and REUSES it,
  // replacing .modal-body / .modal-footer on every call. A stub that appends a
  // fresh overlay instead leaves two #aw-name / #aw-save in the document after a
  // reopen (which is what the import flow does), and getElementById returns the
  // FIRST — so the test would silently read the stale wizard and disagree with
  // the browser.
  g.openModal = (title: string, body: string, footer: string, options?: { readOnly?: boolean }) => {
    (g as { _lastModalOptions?: unknown })._lastModalOptions = options;
    // The real view-only lock (sliced out of app.js below), torn down and
    // re-applied exactly as openModal does, so the read-only tests exercise
    // the observer the browser runs rather than a stand-in.
    const ro = g as { _roTeardown?: (() => void) | null; _lockModalReadOnly?: (m: unknown) => () => void };
    if (ro._roTeardown) { ro._roTeardown(); ro._roTeardown = null; }
    let overlay = doc.getElementById("modal-overlay");
    if (!overlay) {
      overlay = doc.createElement("div");
      overlay.id = "modal-overlay";
      overlay.innerHTML =
        '<div class="modal"><div class="modal-header"><h3></h3></div>' +
        '<div class="modal-body"></div><div class="modal-footer"></div></div>';
      doc.body.appendChild(overlay);
    }
    overlay.querySelector(".modal-header h3")!.textContent = title;
    overlay.querySelector(".modal-body")!.innerHTML = body;
    overlay.querySelector(".modal-footer")!.innerHTML = footer;
    if (options && options.readOnly) ro._roTeardown = ro._lockModalReadOnly!(overlay.querySelector(".modal"));
  };
  g.MutationObserver = win.MutationObserver;
  {
    const appSrc = appSource();
    const start = appSrc.indexOf("function _lockModalReadOnly(");
    if (start === -1) throw new Error("_lockModalReadOnly not found in public/js/app.js");
    let depth = 0;
    let end = -1;
    for (let i = appSrc.indexOf("{", start); i < appSrc.length; i++) {
      if (appSrc[i] === "{") depth++;
      else if (appSrc[i] === "}" && --depth === 0) { end = i + 1; break; }
    }
    (0, eval)(appSrc.slice(start, end));
  }
  g.api = {
    automations: {
      update: async (_id: string, payload: unknown) => { savedPayloads.push(payload as Record<string, unknown>); return { rule: {} }; },
      create: async (payload: unknown) => { savedPayloads.push(payload as Record<string, unknown>); return { rule: {} }; },
      capacityAlertHold: async () => ({ ...capHold }),
      setCapacityAlertHold: async (minutes: number) => {
        capHoldPuts.push(minutes);
        capHold = { ...capHold, holdMinutes: minutes };
        return { ...capHold };
      },
      // Exactly what GET /automations/schema answers — dimensionPickers is
      // merged in at the route, not by buildSchemaCatalog, and without it every
      // dimension control falls back to a plain text box.
      schema: async () => ({ ...buildSchemaCatalog(), dimensionPickers: dimensionPickerMeta() }),
      // The memory forecast's level sources: one memory-utilization automation
      // with two levels, and a CPU one the picker must not offer.
      list: async () => ([
        { id: "r-mem-levels", name: "High memory", severity: "serious",
          trigger: { type: "asset_metric", metric: "memPct", operator: ">=", threshold: 85 },
          severityBands: [{ threshold: 90, severity: "critical", actions: [] }] },
        { id: "r-cpu", name: "High CPU", severity: "warning",
          trigger: { type: "asset_metric", metric: "cpuPct", operator: ">=", threshold: 90 }, severityBands: null },
      ]),
      // pushDevices is what the push branch's warning line and the address-book
      // picker's device column read; "op" has one browser enrolled, "quiet" none.
      recipientUsers: async () => ({ users: [
        { id: "u1", username: "op", displayName: "Op", email: "op@x.com", pushDevices: 1 },
        { id: "u2", username: "quiet", displayName: "Quiet", email: "quiet@x.com", pushDevices: 0 },
      ] }),
      scopeOptions: async () => ({
        manufacturers: ["Fortinet Inc."],
        models: ["FGT-60F"],
        subnets: [{ id: "s1", name: "Mgmt", cidr: "10.20.0.0/24" }],
      }),
      preview: async (body: Record<string, unknown>) => { previewCallCount++; previewBodies.push(body); return previewResponse; },
      // The cadence the poll-counted hold + window fields convert through.
      // 120s with a spread, so a caption that quietly assumed 60 is visible.
      pollCadence: async () => ({ stream: "cpuMemory", mode: 120, min: 60, max: 300, timeoutMs: 5000, assetCount: 7 }),
      dimensionValues: async (body: { dimension: string }) => ({
        values: body.dimension === "sensorClass"
          ? [{ value: "temperature", assetCount: 2 }, { value: "fan", assetCount: 2 }]
          : [
              { value: "CPU ON-DIE Temperature", assetCount: 2 },
              { value: "CPU Fan", assetCount: 2 },
              { value: "DTS CPU0", assetCount: 1 },
            ],
        noun: body.dimension === "sensorClass" ? "hardware sensor classes" : "hardware sensors",
        narrowLabel: "",
        scopedAssets: 2,
        sampledAssets: 2,
        assetsWithData: 2,
        windowHours: 3,
      }),
    },
    // The recipient typeahead calls this on every keystroke once the caller
    // holds contacts:read (permAtLeast is stubbed true), 250ms after the local
    // matches are already on screen.
    contacts: { search: async () => ({ entries: [] }) },
    assets: { tags: async () => ({ tags: ["region:Atlanta", "prod"] }) },
    assetTypes: { list: async () => ({ types: [{ name: "server", label: "Server" }, { name: "switch", label: "Switch" }] }) },
    deliveryChannels: { list: async () => ({ channels: [
      { id: "c1", name: "NOC email", type: "smtp", enabled: true },
      { id: "c2", name: "Browser push", type: "web_push", enabled: true },
    ] }) },
    automationScripts: { list: async () => ({ scripts: [{ id: "sc1", name: "restart-svc", interpreter: "bash", runTarget: "either", timeoutSec: 60 }] }) },
  };
  // Module-scope caches normally owned by automations.js (loaded first on the page).
  g._ruleSchema = null;
  g._ruleTagList = null;
  g._ruleAssetTypes = null;
  g._ruleChannels = null;
  g._ruleRecipientUsers = null;
  g._looksLikeDeviceId = () => false;

  // Export writes through api.js's downloadJson; capture instead of downloading.
  // The wizard calls window.downloadJson, so it has to be on the happy-dom
  // window — setting it on globalThis alone leaves the call undefined.
  const captureDownload = (obj: unknown, filename: string) => { downloads.push({ obj, filename }); };
  g.downloadJson = captureDownload;
  (win as unknown as Record<string, unknown>).downloadJson = captureDownload;
  // openCodeModal stacks a dialog via app.js's buildOverlay. Load the REAL one
  // (sliced out of app.js) so the code editor is exercised against the overlay
  // it actually gets in a browser.
  g._trapFocus = () => () => {};
  g._focusFirstIn = () => {};
  // buildOverlay ends with requestAnimationFrame, which Node does not define —
  // without this it throws AFTER appending the dialog but BEFORE the click
  // handlers are attached, so the dialog renders and every button is inert.
  g.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
  installAppOverlay();

  // The devices-step tree builder lives in its own script, loaded BEFORE the
  // wizard on every page that carries it — the wizard reads
  // window.PolarisConditionBuilder while assembling the modal body, so a
  // missing module here reproduces the "wizard silently fails to open" bug.
  const cbSrc = readFileSync(resolve(__dirname, "../../public/js/condition-builder.js"), "utf8");
  (0, eval)(cbSrc);
  // The shared device-selection vocabulary — the Devices step's catalog and
  // its value suggestions, which the Alert Groups editor uses too. The wizard
  // reads it while assembling the modal body, so a missing module here
  // reproduces the same silent "wizard does not open" a forgotten script tag
  // would cause.
  const svSrc = readFileSync(resolve(__dirname, "../../public/js/scope-vocabulary.js"), "utf8");
  (0, eval)(svSrc);
  // The address book, loaded before the wizard on every page that carries it.
  // It owns the dynamic-recipient catalogue ("Asset's Region Users" and
  // friends) that the wizard's recipient typeahead offers, so a missing module
  // here reproduces a typeahead that silently knows about nobody.
  const abSrc = readFileSync(resolve(__dirname, "../../public/js/automations-address-book.js"), "utf8");
  (0, eval)(abSrc);
  // The shared recurrence editor, also loaded before the wizard on every page
  // that carries it. Quiet time's day/hour rows are built from it WHILE the
  // Actions step is assembled, so without it that step throws mid-render and
  // every step-5 assertion here fails on a null panel — which is exactly what
  // a page that forgot the script tag would do.
  const recSrc = readFileSync(resolve(__dirname, "../../public/js/recurrence-editor.js"), "utf8");
  (0, eval)(recSrc);
  // The quiet-time policy editor (business rule 92), loaded after the
  // recurrence editor it builds on and before the wizard whose step 6 renders
  // it — the same order the pages' script tags keep.
  const qteSrc = readFileSync(resolve(__dirname, "../../public/js/quiet-time-editor.js"), "utf8");
  (0, eval)(qteSrc);
  // The recipient picker the wizard binds (lifted out 2026-11-09), before the wizard as on the pages.
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/recipient-picker.js"), "utf8"));
  const src = wizardSource();
  (0, eval)(src);
  // Export / import / view-code. Loaded on every page that loads the wizard.
  const portSrc = readFileSync(resolve(__dirname, "../../public/js/automations-portability.js"), "utf8");
  (0, eval)(portSrc);
});

describe("automation wizard DOM render", () => {
  it("openAutomationWizard(null) renders the modal, stepper, and step 1", async () => {
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(null);
    expect(toastErrors).toEqual([]);
    expect(doc.querySelector(".modal")).toBeTruthy();
    expect(doc.querySelectorAll("#aw-stepper .stepper-step").length).toBe(7);
    // Seven steps need ~800px of row; .modal-stepper (880px) keeps them on one.
    expect((g as { _lastModalOptions?: Record<string, unknown> })._lastModalOptions).toMatchObject({ wide: true, stepper: true });
    expect(doc.querySelector("#aw-step-1.visible")).toBeTruthy();
    // Severity + Enabled were removed from the name step (severity moved to the
    // trigger step; enabled is managed from the list toggle).
    expect(doc.querySelector("#aw-severity")).toBeFalsy();
    expect(doc.querySelector("#aw-enabled")).toBeFalsy();
  });

  it("Next reaches step 2; All assets is checked by default and hides the builder", async () => {
    (doc.querySelector("#aw-name") as unknown as { value: string }).value = "smoke";
    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(doc.querySelector("#aw-step-2.visible")).toBeTruthy();
    const allCb = doc.querySelector("#aw-all-assets") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    expect(allCb).toBeTruthy();
    expect(allCb.checked).toBe(true);
    expect((doc.querySelector("#aw-cond-wrap") as unknown as { style: { display: string } }).style.display).toBe("none");
  });

  it("unchecking All assets reveals the builder with a starter row; add-rule/add-group work", async () => {
    const win = g.window as InstanceType<typeof Window>;
    const allCb = doc.querySelector("#aw-all-assets") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    allCb.checked = false;
    allCb.dispatchEvent(new win.Event("change", { bubbles: true }));
    expect((doc.querySelector("#aw-cond-wrap") as unknown as { style: { display: string } }).style.display).toBe("block");
    expect(doc.querySelector("#aw-cond-root .scg-group")).toBeTruthy();
    expect(doc.querySelectorAll("#aw-cond-root .scr-row").length).toBe(1); // seeded starter row
    // Rows carry a draggable grip for the tree drag-and-drop.
    expect(doc.querySelector("#aw-cond-root .scr-row .aw-grip[draggable='true']")).toBeTruthy();

    (doc.querySelector("#aw-cond-root .scg-add-rule") as unknown as { click: () => void }).click();
    expect(doc.querySelectorAll("#aw-cond-root .scr-row").length).toBe(2);
    (doc.querySelector("#aw-cond-root .scg-add-group") as unknown as { click: () => void }).click();
    expect(doc.querySelectorAll("#aw-cond-root .scg-group").length).toBe(2);
    // Sub-groups get a grip too (root group does not).
    expect(doc.querySelectorAll("#aw-cond-root .scg-group .aw-grip").length).toBeGreaterThan(0);
    expect(toastErrors).toEqual([]);
  });

  it("value combobox opens existing values on click and filters as you type", async () => {
    const row = doc.querySelector("#aw-cond-root .scr-row")!;
    const fieldSel = row.querySelector(".scr-field") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    const win = g.window as InstanceType<typeof Window>;
    // Switch the row's field to Model, then click into the value input.
    fieldSel.value = "model";
    fieldSel.dispatchEvent(new win.Event("change", { bubbles: true }));
    const input = row.querySelector(".scr-value") as unknown as { value: string; click: () => void; dispatchEvent: (e: unknown) => void };
    input.click();
    let items = row.querySelectorAll(".aw-suggest.open .aw-suggest-item");
    expect(items.length).toBe(1); // the stubbed inventory has one model
    expect(items[0]!.textContent).toBe("FGT-60F");
    // Typing filters — a non-matching query shows the empty hint instead.
    input.value = "zzz";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    expect(row.querySelectorAll(".aw-suggest.open .aw-suggest-item").length).toBe(0);
    expect(row.querySelector(".aw-suggest.open .aw-suggest-empty")).toBeTruthy();
    // A matching query brings the value back; clicking it fills the input.
    input.value = "fgt";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    items = row.querySelectorAll(".aw-suggest.open .aw-suggest-item");
    expect(items.length).toBe(1);
    items[0]!.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true }) as unknown as Event);
    expect(input.value).toBe("FGT-60F");
    expect(row.querySelector(".aw-suggest.open")).toBeFalsy(); // closed after pick
    expect(toastErrors).toEqual([]);
  });

  it("step 3 renders the trigger condition tree with a starter leaf", async () => {
    const win = g.window as InstanceType<typeof Window>;
    // Re-check All assets so step 2 validates (the builder has unfinished rows).
    const allCb = doc.querySelector("#aw-all-assets") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    allCb.checked = true;
    allCb.dispatchEvent(new win.Event("change", { bubbles: true }));
    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(toastErrors).toEqual([]);
    expect(doc.querySelector("#aw-step-3.visible")).toBeTruthy();
    // Severity leads the trigger step (single mode default): standalone
    // dropdown shown, multi-severity checkbox present + off, bands hidden.
    expect(doc.querySelector("#aw-trigger-severity.sev-select")).toBeTruthy();
    expect(doc.querySelectorAll("#aw-trigger-severity option.sev-critical").length).toBe(1);
    const multiCb = doc.querySelector("#aw-multi-sev") as unknown as { checked: boolean; disabled: boolean; dispatchEvent: (e: unknown) => void };
    expect(multiCb).toBeTruthy();
    expect(multiCb.checked).toBe(false);
    expect((doc.querySelector("#aw-bands-host") as unknown as { style: { display: string } }).style.display).toBe("none");
    // Category select (device/host/event/change) + the tree with one leaf row.
    const cat = doc.querySelector("#aw-trigger-type") as unknown as { value: string };
    expect(cat.value).toBe("device");
    // The message template moved to the Actions step (mandatory in-app card).
    expect(doc.querySelector("#aw-step-3 #aw-msg")).toBeFalsy();
    expect(doc.querySelector("#aw-trig-root .scg-group")).toBeTruthy();
    expect(doc.querySelectorAll("#aw-trig-root .scr-row").length).toBe(1);
    expect(doc.querySelector("#aw-trig-root .tgl-what")).toBeTruthy();
    expect(doc.querySelector("#aw-trig-root .tgl-threshold")).toBeTruthy();
    expect(doc.querySelector("#aw-trig-root .scr-row .aw-grip[draggable='true']")).toBeTruthy();

    // Enable multi-severity → single dropdown hides; the base severity select +
    // a "+ Severity" button are injected INTO the condition group header/buttons.
    multiCb.checked = true;
    multiCb.dispatchEvent(new win.Event("change", { bubbles: true }));
    expect((doc.querySelector("#aw-single-sev-wrap") as unknown as { style: { display: string } }).style.display).toBe("none");
    expect(doc.querySelector("#aw-trig-root .scg-group .scg-sev")).toBeTruthy();   // base severity in the group header
    const addSev = doc.querySelector("#aw-trig-root .scg-group .scg-add-sev");
    expect(addSev).toBeTruthy();                                                   // + Severity next to +Condition/+Group
    expect((doc.querySelector("#aw-band-notify") as unknown as { style: { display: string } }).style.display).toBe("none");

    // Clicking + Severity adds a tier GROUP block: severity header + a condition
    // row (locked metric, editable operator/value) + its own + Severity.
    (addSev as unknown as { click: () => void }).click();
    const band = doc.querySelector("#aw-bands .aw-band")!;
    expect(band).toBeTruthy();
    expect(band.querySelector(".band-severity")).toBeTruthy();
    expect(band.querySelector(".band-add-sev")).toBeTruthy();                      // per-tier + Severity
    expect((band.querySelector(".band-cond .tgl-what") as unknown as { disabled: boolean }).disabled).toBe(true); // metric locked
    (band.querySelector(".band-cond .tgl-threshold") as unknown as { value: string }).value = "95"; // editable value
    (band.querySelector(".band-severity") as unknown as { value: string }).value = "critical";
    expect((doc.querySelector("#aw-band-notify") as unknown as { style: { display: string } }).style.display).toBe("block");
    expect((doc.querySelector("#aw-bn-increase") as unknown as { checked: boolean }).checked).toBe(true);
    expect((doc.querySelector("#aw-bn-decrease") as unknown as { checked: boolean }).checked).toBe(false);

    // ONE hold for the whole trigger (2026-08-28): no tier carries an editable
    // one. It lives INSIDE the base severity block (2026-08-31) — between the
    // tiers it read as the first tier's — and every added tier shows it again as
    // a disabled mirror, so the ladder states it in each tier rather than once,
    // ambiguously, between two of them.
    expect(band.querySelector(".band-duration")).toBeNull();
    expect(doc.querySelector("#aw-trig-root .scg-group > .aw-dur #tf-duration-min")).toBeTruthy();
    const mirror = band.querySelector(".aw-band-dur .aw-band-dur-input") as unknown as { disabled: boolean };
    expect(mirror).toBeTruthy();
    expect(mirror.disabled).toBe(true);
    // The loss-only sustain field stays hidden on a CPU automation even though it
    // now folds with the base severity group: it is marked `.aw-collapse-part`,
    // and expanding that group sets `display: ""` on every part — which is how a
    // CPU automation once rendered a second "Sustained for" captioned about
    // packet loss. `data-hold-off` is what keeps a switched-off part off.
    expect((doc.querySelector(".aw-ratio-sustain") as unknown as { style: { display: string } }).style.display).toBe("none");
    expect(doc.querySelectorAll("#aw-step-3 .aw-poll-input").length).toBe(2); // the hold + the hidden ratio sustain

    // A stated hold reaches every tier's mirror, value and all. Nothing about
    // what is SAVED changes — the mirror is disabled and carries no
    // `.aw-poll-input`, so neither collection nor the cadence repaint sees it.
    const durInput = doc.querySelector("#tf-duration-min") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    durInput.value = "3";
    durInput.dispatchEvent(new win.Event("input", { bubbles: true }));
    const mirrorWrap = band.querySelector(".aw-band-dur") as unknown as { style: { display: string } };
    expect(mirrorWrap.style.display).toBe("");
    expect((band.querySelector(".aw-band-dur-input") as unknown as { value: string }).value).toBe("3");
    expect(doc.querySelectorAll("#aw-step-3 .aw-poll-input").length).toBe(2);

    // Folding the base severity takes the hold down with it — and must NOT take
    // the mirrors: the tiers below still wait it out whether or not the block
    // stating it is open.
    const chev = doc.querySelector('#aw-trig-root .scg-group [data-collapse="t3:base"]') as unknown as { click: () => void };
    expect(chev).toBeTruthy();
    const durWrap = doc.querySelector("#aw-trig-root .scg-group > .aw-dur") as unknown as { style: { display: string } };
    chev.click();
    expect(durWrap.style.display).toBe("none");
    expect(mirrorWrap.style.display).toBe("");
    chev.click();
    expect(durWrap.style.display).toBe("");
    // Unfolding re-offers the parts it hid — but not one the trigger switched
    // off, which is what `data-hold-off` on the loss-only sustain field pins.
    expect((doc.querySelector(".aw-ratio-sustain") as unknown as { style: { display: string } }).style.display).toBe("none");
  });

  it("step 4 shows the default-checked 'trigger no longer true' checkbox; step 6 lists affected devices", async () => {
    // Fill the leaf threshold so step 3 validates.
    (doc.querySelector("#aw-trig-root .tgl-threshold") as unknown as { value: string }).value = "90";
    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(toastErrors).toEqual([]);
    expect(doc.querySelector("#aw-step-4.visible")).toBeTruthy();
    const autoCb = doc.querySelector("#aw-reset-auto") as unknown as { checked: boolean };
    expect(autoCb).toBeTruthy();
    expect(autoCb.checked).toBe(true);
    // Single-condition trigger → hysteresis extras available under the checkbox.
    expect(doc.querySelector("#aw-hyst-enable")).toBeTruthy();

    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(doc.querySelector("#aw-step-5.visible")).toBeTruthy();
    expect(doc.querySelector("#aw-summary")).toBeFalsy(); // summary moved to step 6

    // The mandatory in-app card leads the Actions step: not an .aw-action row
    // (so it can't be collected/removed) and carries the moved message
    // template. It covers the ALERT only — every delivery row, the escalation
    // sweep and acknowledge/clear key on Notification.id, so it genuinely
    // can't be removed. Its audit Event is the engine's own (business rule
    // 146) — there is no "Create an Event" action any more.
    const inapp = doc.querySelector("#aw-step-5 #aw-inapp-card")!;
    expect(inapp).toBeTruthy();
    expect(inapp.classList.contains("aw-action")).toBe(false);
    expect(inapp.querySelector("#aw-msg")).toBeTruthy();
    expect(inapp.textContent).toContain("In-app Alert");
    expect(inapp.textContent).not.toContain("event + in-app alert");
    expect(inapp.querySelector(".aw-action-remove")).toBeFalsy();

    // ...and no "Create an Event" row, nor any way to add one: the card says
    // the Event happens on its own.
    const typeOpts = Array.from(doc.querySelectorAll("#aw-step-5 .aw-action .aw-action-type option")).map((o) => (o as HTMLOptionElement).value);
    expect(typeOpts).not.toContain("event");
    expect(inapp.textContent).toContain("audit Event");

    // Escalation is PER SEVERITY: the base actions section hosts the rule-level
    // chain, each band section its own. NOT the in-app card (it isn't about the
    // alert record) and NOT an action row ("if this alert stays unhandled" is a
    // fact about the alert at this severity, not about one email). The old bottom
    // escalation box is gone entirely.
    expect(doc.querySelector("#aw-esc-enable")).toBeFalsy();
    expect(doc.querySelector("#aw-esc-add")).toBeFalsy();
    expect(doc.querySelector("#aw-esc-tiers")).toBeFalsy();
    expect(doc.querySelector("#aw-inapp-card .aw-esc-sec")).toBeFalsy();
    expect(doc.querySelector("#aw-step-5 .aw-action > .aw-esc-sec")).toBeFalsy();
    const cardEsc = doc.querySelector("#aw-actions")!.closest(".form-group")!.querySelector(".aw-esc-sec")!;
    expect(cardEsc).toBeTruthy();
    expect(cardEsc.querySelector(".aesc-add")!.textContent).toContain("Escalation Action");
    expect((cardEsc.querySelector(".aesc-config") as unknown as { style: { display: string } }).style.display).toBe("none");
    (cardEsc.querySelector(".aesc-add") as unknown as { click: () => void }).click();
    const tier = cardEsc.querySelector(".aesc-tiers .aw-tier")!;
    expect(tier.querySelector(".tier-after")).toBeTruthy(); // minutes-before field
    expect(tier.querySelector(".tier-actions .aw-action")).toBeTruthy(); // seeded notify action
    expect(tier.querySelector(".na-chan")).toBeTruthy(); // channel checklist → recipients render from it
    // Recipient sources on an EMAIL channel are all pills in the To field —
    // device-region and asset-contacts became recipients you can see rather than
    // checkboxes beside the field (the checkbox survives only on Web Push, which
    // has no token field to hold a pill). Legacy scope-region renders only on
    // actions that already carry it.
    expect(tier.querySelector(".na-device-region")).toBeFalsy();
    expect(tier.querySelector(".na-asset-contacts")).toBeFalsy();
    expect(tier.querySelector(".na-scope-region")).toBeFalsy();
    expect(tier.querySelector('.na-recip-box[data-field="to"]')).toBeTruthy();
    // No chains inside chains: the tier-hosted action row has no footer.
    expect(tier.querySelector(".tier-actions .aw-action .aw-esc-sec")).toBeFalsy();
    expect((cardEsc.querySelector(".aesc-config") as unknown as { style: { display: string } }).style.display).toBe("block");
    (tier.querySelector(".tier-remove") as unknown as { click: () => void }).click();
    expect(cardEsc.querySelector(".aesc-tiers .aw-tier")).toBeFalsy();
    expect((cardEsc.querySelector(".aesc-config") as unknown as { style: { display: string } }).style.display).toBe("none");
    // Band editor is NOT on step 5 (it moved to step 3, with the trigger).
    expect(doc.querySelector("#aw-step-5 #aw-bands-section")).toBeFalsy();

    // Per-severity actions are OPT-IN, mirroring the trigger step's
    // multi-severity checkbox: off by default, so one action list runs at every
    // severity and the per-tier sections stay out of the way.
    const win5 = g.window as InstanceType<typeof Window>;
    const perSevCb = doc.querySelector("#aw-band-actions-multi") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    expect(perSevCb).toBeTruthy();
    expect(perSevCb.checked).toBe(false);
    expect((doc.querySelector("#aw-step-5 .aw-band-actions") as unknown as { style: { display: string } }).style.display).toBe("none");
    perSevCb.checked = true;
    perSevCb.dispatchEvent(new win5.Event("change", { bubbles: true }));
    expect((doc.querySelector("#aw-step-5 .aw-band-actions") as unknown as { style: { display: string } }).style.display).toBe("");

    // Multi-severity carries into Actions: a per-severity section per band, and
    // the SECTION owns the escalation chain — its action rows carry none.
    const bandSec = doc.querySelector("#aw-step-5 .aw-band-actions")!;
    expect(bandSec).toBeTruthy();
    expect(bandSec.textContent).toContain("critical");
    expect(bandSec.textContent).toContain("base actions"); // empty-band fallback note
    expect(bandSec.querySelector(".aw-esc-sec .aesc-add")).toBeTruthy(); // the BAND's chain
    (bandSec.querySelector(".ba-add") as unknown as { click: () => void }).click();
    const bandAction = bandSec.querySelector(".ba-actions .aw-action")!;
    expect(bandAction).toBeTruthy();
    expect(bandAction.querySelector(":scope > .aw-esc-sec")).toBeFalsy(); // not per action
    // Same for a top-level row: the base SECTION carries the chain.
    (doc.querySelector("#aw-add-action") as unknown as { click: () => void }).click();
    const baseRows = doc.querySelectorAll("#aw-actions .aw-action");
    const baseAction = baseRows[baseRows.length - 1]!;
    expect(baseAction.querySelector(":scope > .aw-esc-sec")).toBeFalsy();
    // Remove both again so step-5 validation (notify needs a recipient) passes.
    (bandAction.querySelector(".aw-action-remove") as unknown as { click: () => void }).click();
    (baseAction.querySelector(".aw-action-remove") as unknown as { click: () => void }).click();

    // "When this resets" — the list that makes a recovery expressible at all.
    // A reset Notify MATCHES a trigger Notify by default (business rule 145),
    // so telling the same people it came back costs nothing — but the list
    // only grows from its own + Add Action.
    const resetCard = doc.querySelector("#aw-step-5 #aw-reset-card")!;
    expect(resetCard).toBeTruthy();
    // A header and an Add action button, with the list always visible — the
    // enable checkbox was retired (2026-09-21) because the list already IS the
    // state: empty means no reset behaviour, which is what saves as null.
    expect(resetCard.querySelector(".aw5-head-title")!.textContent).toContain("Reset Action");
    expect(resetCard.querySelector("#aw-reset-actions-on")).toBeNull();
    expect(resetCard.querySelector("#aw-reset-add")).toBeTruthy();
    (doc.querySelector("#aw-add-action") as unknown as { click: () => void }).click();
    const newNotify = Array.from(doc.querySelectorAll("#aw-actions .aw-action")).pop()!;
    // A channel is a CHECKBOX now — an action may deliver through several.
    const chanBox = newNotify.querySelector('.na-chan[value="c1"]') as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    chanBox.checked = true;
    chanBox.dispatchEvent(new win5.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    // Adding a trigger Notify adds nothing to the reset list on its own.
    const resetNotifies = () => Array.from(doc.querySelectorAll("#aw-reset-actions > .aw-action"))
      .filter((r) => (r.querySelector(".aw-action-type") as unknown as { value: string }).value === "notify");
    expect(resetNotifies()).toHaveLength(0);
    // + Add Action on the reset card: a Notify that MATCHES it — no channel or
    // recipient fields shown, Customize off, the trigger action named.
    (resetCard.querySelector("#aw-reset-add") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const linked = resetNotifies()[0]!;
    expect(linked).toBeTruthy();
    expect(linked.querySelector(":scope > .aw-reset-link")).toBeTruthy();
    expect((linked.querySelector(".rl-customize") as unknown as { checked: boolean }).checked).toBe(false);
    expect((linked.querySelector(":scope > .aw-action-fields") as unknown as { style: { display: string } }).style.display).toBe("none");
    expect(linked.querySelector(".rl-one")!.textContent).toContain("Notify via");
    // Clean up so step-5 validation (a notify needs a recipient) still passes.
    (linked.querySelector(".aw-action-remove") as unknown as { click: () => void }).click();
    (newNotify.querySelector(".aw-action-remove") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));

    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    // Step 6 is the automation's own quiet time (business rule 92): a three-way
    // choice — Off / Ignore Global Quiet Time / Override Global Quiet Time —
    // Off by default, the editor rendered (hidden) through the shared module,
    // and Next passes with it off.
    expect(doc.querySelector("#aw-step-6.visible")).toBeTruthy();
    expect(doc.querySelectorAll('input[name="aw-quiet-mode"]')).toHaveLength(3);
    expect((doc.querySelector("#aw-quiet-off") as unknown as { checked: boolean }).checked).toBe(true);
    expect((doc.querySelector("#aw-quiet-ignore") as unknown as { checked: boolean }).checked).toBe(false);
    expect((doc.querySelector("#aw-quiet-fields") as unknown as { hidden: boolean }).hidden).toBe(true);
    expect(doc.querySelector("#aw-quiet-fields .qte")).toBeTruthy();
    // "What goes quiet" lists only the severities this automation can fire at
    // — its own and the step-3 band's — not all five.
    const sevRows = Array.from(doc.querySelectorAll("#aw-quiet-fields .qte-sevrow")).map((r) => r.getAttribute("data-sev"));
    expect(sevRows).toHaveLength(2);
    expect(sevRows).toContain("critical");
    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(doc.querySelector("#aw-step-7.visible")).toBeTruthy();
    expect(doc.querySelector("#aw-summary")).toBeTruthy();
    expect(doc.querySelector("#aw-summary")!.textContent).toContain("critical"); // band (added on step 3) in summary
    const affected = doc.querySelector("#aw-affected")!;
    expect(affected.textContent).toContain("3"); // stubbed preview totalEvaluated
    expect(toastErrors).toEqual([]);
  });

  it("step 6 lists the devices this automation WILL cover, never the carved-out ones", async () => {
    // The prod shape this exists for: an all-assets draft over a fleet whose
    // per-type automations already cover nearly all of it. Listing the
    // carved-out rows filled the window with devices the draft can never fire
    // about; the covered handful — the answer to "who does this alert on" —
    // was nowhere on screen.
    previewResponse = {
      supported: true,
      totalEvaluated: 4,
      totalAssets: 4,
      meetsCount: 0,
      coveredEvaluated: 1,
      coveredAssets: 1,
      specificity: { rank: 0, label: "All assets" },
      carveOut: { carvedOut: { count: 3, byRule: [{ ruleId: "ap", ruleName: "FortiAP Asset down", count: 3 }] } },
      matches: [
        { assetId: "k1", hostname: "kept-switch", dimension: "", value: null, meets: false },
        { assetId: "c1", hostname: "carved-ap-1", dimension: "", value: null, meets: false, excludedBy: { ruleId: "ap", ruleName: "FortiAP Asset down" } },
        { assetId: "c2", hostname: "carved-ap-2", dimension: "", value: null, meets: false, excludedBy: { ruleId: "ap", ruleName: "FortiAP Asset down" } },
        { assetId: "c3", hostname: "carved-ap-3", dimension: "", value: null, meets: false, excludedBy: { ruleId: "ap", ruleName: "FortiAP Asset down" } },
      ],
    };
    // Re-enter step 6 so renderAffectedDevices runs against the new answer.
    (doc.querySelector("#aw-back") as unknown as { click: () => void }).click();
    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));

    const affected = doc.querySelector("#aw-affected")!;
    const rows = Array.from(affected.querySelectorAll("tbody tr")).map((tr) => tr.textContent);
    expect(rows).toEqual(["kept-switch"]);
    // The carved-out devices are COUNTED (that part the operator liked) and
    // named by rule, but never listed row by row.
    expect(affected.textContent).toContain("4 device(s) match the filter");
    expect(affected.textContent).toContain("3 matched device(s) are already covered");
    expect(affected.textContent).toContain("will alert on the remaining 1 device(s)");
    expect(affected.textContent).not.toContain("carved-ap-1");
    expect(rows.join(" ")).not.toContain("covered by"); // the per-row annotation is gone with the rows

    previewResponse = DEFAULT_PREVIEW;
  });

  it("step 6 offers one send-to-me test per delivery, with no way to reach real recipients", async () => {
    const block = doc.querySelector("#aw-test-delivery")!;
    expect(block).toBeTruthy();

    // There is no recipient mode to mis-aim: the radios and the real-recipient
    // warning are GONE, so every button on this step delivers to the operator
    // who pressed it.
    expect(doc.querySelector('input[name="aw-test-to"]')).toBeNull();
    expect(doc.querySelector("#aw-test-real-warn")).toBeNull();
    // This draft has no Notify, so there is nothing to send — and no "Write a
    // Test Event" button either: the audit Event is no longer an action
    // (business rule 146). api_call/script are never offered (the server
    // refuses to run them from a button, so a button would be a lie).
    expect(block.textContent).toContain("Add a Notify action");
    const labels = Array.from(doc.querySelectorAll(".awtd-btn")).map((b) => b.textContent);
    expect(labels).not.toContain("Write a Test Event");
    expect(labels.join(" ")).not.toMatch(/script|API/i);
  });

  it("edit-mode round-trip: per-action escalation, band actions, device-region and the moved template survive save", async () => {
    // Fresh document — the previous wizard's modal would duplicate every id.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const chain = { stopOn: "clear", tiers: [{ afterMin: 20, actions: [{ type: "api_call", method: "POST", url: "https://pager.example.com/x", timeoutSec: 15 }] }] };
    const rule = {
      id: "r-edit",
      name: "Hot CPU",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto", clearThreshold: 75 },
      cooldownSec: null,
      messageTemplate: "{asset} cpu {value}",
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true, escalation: chain }],
      escalation: { stopOn: "acknowledge", tiers: [{ afterMin: 15, actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }] }] },
      severityBands: [{ threshold: 95, severity: "critical", actions: [{ type: "api_call", method: "POST", url: "https://x.example.com/crit", timeoutSec: 15 }] }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    };
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(rule);
    expect(toastErrors).toEqual([]);
    // Save straight from step 1 (edit mode): steps 4-6 were never rendered, so
    // the payload comes from the hydrated draft — the exact data-loss surface
    // this test pins.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect(savedPayloads).toHaveLength(1);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.messageTemplate).toBe("{asset} cpu {value}");
    expect(p.actions).toHaveLength(1);
    expect(p.actions[0].recipientDeviceRegion).toBe(true);
    // Escalation is per SEVERITY now, so a stored per-ACTION chain is hoisted and
    // MERGED into the rule-level one rather than dropped: both ladders existed for
    // the base severity, and each tier carries its own actions, so one ladder in
    // time order delivers exactly what two did.
    expect(p.actions[0].escalation).toBeUndefined();
    expect(p.escalation.stopOn).toBe("acknowledge"); // the LEVEL's answer wins
    expect(p.escalation.tiers.map((t: { afterMin: number }) => t.afterMin)).toEqual([15, 20]);
    expect(p.escalation.tiers[1].actions[0]).toMatchObject({ type: "api_call", url: "https://pager.example.com/x" });
    expect(p.severityBands).toHaveLength(1);
    expect(p.severityBands[0].actions).toEqual(rule.severityBands[0].actions);
    // bandNotify does NOT round-trip verbatim any more: the band-level resolved
    // policy is retired on load (recovery is announced once, by the reset
    // actions), and what it announced is adopted into them.
    expect(p.bandNotify).toEqual({ onIncrease: true, onDecrease: false, onResolved: false });
    expect(p.resetActions).toHaveLength(1);
    // And the payload passes the real server-side schema.
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  // ── The recipient guard ────────────────────────────────────────────────
  //
  // "Choose at least one recipient" is the wizard's own check — the server has
  // no equivalent refusal for a v2 notify action — so a source missing from it
  // is a recipient the picker offers and the wizard then refuses to save. These
  // pin the whole To vocabulary against usersForTarget, one source per rule.
  const RECIP_BASE = {
    id: "r-recip",
    name: "Hot CPU",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
    scope: { allAssets: true },
    reset: { mode: "auto", clearThreshold: 75 },
    cooldownSec: null,
    messageTemplate: "{asset} cpu {value}",
  };
  /** Open in edit mode with one notify action and save straight from step 1. */
  async function saveWithNotifyAction(action: Record<string, unknown>): Promise<Record<string, any> | null> {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({ ...RECIP_BASE, actions: [action] });
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    return (savedPayloads[0] as Record<string, any>) ?? null;
  }

  it.each([
    ["an L-level region dynamic group", { recipientDeviceRegionLevels: [2] }],
    ["the asset's own region users", { recipientDeviceRegion: true }],
    ["a registry tag", { recipientTags: ["oncall"] }],
    ["a map region", { recipientRegions: ["Atlanta"] }],
    ["the asset's responsible contacts", { recipientAssetContacts: true }],
  ])("routes an email by %s alone without demanding another recipient", async (_what, recip) => {
    const p = await saveWithNotifyAction({ type: "notify", channelId: "c1", ...recip });
    expect(toastErrors).toEqual([]);
    expect(p).not.toBeNull();
    expect(p!.actions[0]).toMatchObject(recip);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("still refuses a notify action that names nobody at all", async () => {
    const p = await saveWithNotifyAction({ type: "notify", channelId: "c1" });
    expect(p).toBeNull();
    expect(toastErrors.join(" ")).toContain("choose at least one recipient");
  });

  it("counts an L-level group as the To a Cc/Bcc-only email is missing", async () => {
    // expandDeliveries drops a target whose To resolves empty, so a Cc-only
    // action delivers nothing — but a level group IS a To, and the guard used
    // to see only the three it had been told about.
    const cc = { emailComposition: { cc: { addresses: ["audit@example.com"] } } };
    const ok = await saveWithNotifyAction({ type: "notify", channelId: "c1", recipientDeviceRegionLevels: [1], ...cc });
    expect(toastErrors).toEqual([]);
    expect(ok).not.toBeNull();
    expect(ok!.actions[0].emailComposition.cc).toEqual({ addresses: ["audit@example.com"] });
  });

  it("repeat control: hydrates from a stored rule and round-trips through save", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-rep",
      name: "Repeating alert",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      repeat: { everyMin: 20, stopOn: "clear", stopAfterHours: 8 },
    });
    expect(toastErrors).toEqual([]);

    // Step 5 renders the control checked, with the stored values.
    // Edit mode unlocks every step, so jump via the stepper.
    (doc.querySelectorAll("#aw-stepper .stepper-step")[4] as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const on = doc.querySelector("#aw-step-5 .aw-repeat .aw-repeat-on") as unknown as { checked: boolean } | null;
    const every = doc.querySelector("#aw-step-5 .aw-repeat .aw-repeat-every") as unknown as { value: string } | null;
    const stopOn = doc.querySelector("#aw-step-5 .aw-repeat .aw-repeat-stopon") as unknown as { value: string } | null;
    const after = doc.querySelector("#aw-step-5 .aw-repeat .aw-repeat-stopafter") as unknown as { value: string } | null;
    expect(on?.checked).toBe(true);
    expect(every?.value).toBe("20");
    expect(stopOn?.value).toBe("clear");
    expect(after?.value).toBe("8");

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const payload = savedPayloads[0]! as Record<string, any>;
    // MIGRATE-ON-EDIT: a rule-level clock renders on the notify row that
    // inherits it, and saving from this step writes it onto the action and
    // retires the column. Same behaviour, stated where it now belongs.
    expect(payload.actions[0].repeat).toEqual({ everyMin: 20, stopOn: "clear", stopAfterHours: 8 });
    expect(payload.repeat).toBeNull();
    expect(() => ruleInputSchema.parse(payload)).not.toThrow();
  });

  it("script action email (rules 190 + 190(a)): legacy shape hydrates into the Notify picker, email channels only, gates on Run on, round-trips", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-sc-mail", name: "Cert renewed", description: null, enabled: true, severity: "informational",
      trigger: { type: "event", actionPattern: "path_check.tls_cert_changed" },
      scope: { allAssets: true }, reset: { mode: "timed", afterSec: 86400 }, cooldownSec: null, messageTemplate: null,
      actions: [{ type: "script", scriptId: "sc1", runOn: "server", email: { channelId: "c1", addresses: ["certs@example.com", "sec@example.com"] } }],
    });
    (doc.querySelectorAll("#aw-stepper .stepper-step")[4] as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const box = doc.querySelector("#aw-step-5 .aw-action")!;
    const on = box.querySelector(".sa-email-on") as unknown as { checked: boolean; disabled: boolean; dispatchEvent: (e: unknown) => void };
    const fields = box.querySelector(".sa-email-fields") as unknown as { hidden: boolean };
    expect(on.checked).toBe(true);
    expect(fields.hidden).toBe(false);
    // The Notify action's channel checklist, email channels only — the
    // web_push channel cannot carry a script's email. The legacy single
    // channelId loads ticked.
    const chans = Array.from(box.querySelectorAll(".sa-email-chan")) as unknown as Array<{ value: string; checked: boolean }>;
    expect(chans.map((c) => c.value)).toEqual(["c1"]);
    expect(chans[0]!.checked).toBe(true);
    // The legacy typed addresses load as address pills in To, beside a Cc and
    // a Bcc box and the To box's address book.
    const toBox = box.querySelector('.sa-email-recips .na-recip-box[data-field="to"]')!;
    expect(Array.from(toBox.querySelectorAll('.tag-chip[data-kind="address"]')).map((c) => c.getAttribute("data-value")))
      .toEqual(["certs@example.com", "sec@example.com"]);
    expect(box.querySelector('.sa-email-recips .na-recip-box[data-field="cc"]')).toBeTruthy();
    expect(box.querySelector('.sa-email-recips .na-recip-box[data-field="bcc"]')).toBeTruthy();
    expect(box.querySelectorAll(".sa-email-recips .na-book")).toHaveLength(1);
    // A Cc typed into the picker rides along.
    const ccInput = box.querySelector('.sa-email-recips .na-recip-box[data-field="cc"] .na-recip-input') as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    ccInput.value = "audit@example.com";
    ccInput.dispatchEvent(new (g.window as any).KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    // An agent run cannot hold the pass: the block greys out and says why.
    const agentRadio = box.querySelector(".sa-runon-agent") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    agentRadio.checked = true;
    agentRadio.dispatchEvent(new (g.window as any).Event("change", { bubbles: true }));
    expect(on.disabled).toBe(true);
    expect(fields.hidden).toBe(true);
    expect(box.querySelector(".sa-email-why")!.textContent).toMatch(/Polaris server/);
    const serverRadio = box.querySelector(".sa-runon") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    serverRadio.checked = true;
    serverRadio.dispatchEvent(new (g.window as any).Event("change", { bubbles: true }));
    expect(fields.hidden).toBe(false);

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const payload = savedPayloads[0]! as Record<string, any>;
    const sa = payload.actions.find((a: { type: string }) => a.type === "script");
    // Written back in the 190(a) shape: channelIds, never the legacy channelId.
    expect(sa.email).toEqual({
      channelIds: ["c1"],
      addresses: ["certs@example.com", "sec@example.com"],
      cc: { addresses: ["audit@example.com"] },
    });
    expect(() => ruleInputSchema.parse(payload)).not.toThrow();
  });

  it("script action email (rule 190(a)): refuses a block with no To recipient", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-sc-mail2", name: "Cert renewed", description: null, enabled: true, severity: "informational",
      trigger: { type: "event", actionPattern: "path_check.tls_cert_changed" },
      scope: { allAssets: true }, reset: { mode: "timed", afterSec: 86400 }, cooldownSec: null, messageTemplate: null,
      actions: [{ type: "script", scriptId: "sc1", runOn: "server", email: { channelIds: ["c1"], cc: { addresses: ["audit@example.com"] } } }],
    });
    (doc.querySelectorAll("#aw-stepper .stepper-step")[4] as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(savedPayloads).toHaveLength(0);
    expect(toastErrors.join(" ")).toMatch(/To recipient the script may email/);
    toastErrors.length = 0; // later tests assert a clean toast list
  });

  it("repeat control: omits stopAfterHours when blank, which is the unbounded default", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-rep2",
      name: "Unbounded",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      repeat: { everyMin: 15, stopOn: "acknowledge" },
    });
    // Edit mode unlocks every step, so jump via the stepper.
    (doc.querySelectorAll("#aw-stepper .stepper-step")[4] as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const after = doc.querySelector("#aw-step-5 .aw-repeat .aw-repeat-stopafter") as unknown as { value: string } | null;
    expect(after?.value).toBe("");

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    const payload = savedPayloads[0]! as Record<string, any>;
    expect(payload.actions[0].repeat).toEqual({ everyMin: 15, stopOn: "acknowledge" });
    expect(payload.actions[0].repeat).not.toHaveProperty("stopAfterHours");
  });

  it("repeat control: an action that does not repeat saves repeat: null", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-norep",
      name: "No reminders",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
    });
    // Edit mode unlocks every step, so jump via the stepper.
    (doc.querySelectorAll("#aw-stepper .stepper-step")[4] as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const on = doc.querySelector("#aw-step-5 .aw-repeat .aw-repeat-on") as unknown as { checked: boolean } | null;
    expect(on?.checked).toBe(false);
    // The fields stay hidden until it is turned on.
    const fields = doc.querySelector("#aw-step-5 .aw-repeat .aw-repeat-fields") as unknown as { hidden: boolean } | null;
    expect(fields?.hidden).toBe(true);

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    const p = savedPayloads[0] as Record<string, any>;
    // Explicit null on the action, not an absent key: the operator has seen the
    // control and said no, which is what stops it inheriting a rule-level clock
    // an API caller might set later.
    expect(p.actions[0].repeat).toBeNull();
    expect(p.repeat).toBeNull();
  });

  it("action rows fold to their summary, closed by default — and a row you ADD opens", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-fold5",
      name: "Folded actions",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80, forDurationSec: 300 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [
        { type: "event" },
        { type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] },
      ],
      severityBands: [{ threshold: 95, severity: "critical", actions: [{ type: "notify", channelId: "c1", addresses: ["oncall@example.invalid"] }] }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: false },
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();

    const rows = Array.from(doc.querySelectorAll("#aw-step-5 .aw-action"));
    expect(rows.length).toBeGreaterThan(1);
    // Every stored row lands folded: a per-severity ladder is several action
    // lists deep, each with a channel picker, recipients, an email body and an
    // escalation footer.
    rows.forEach((r) => {
      expect(r.querySelector(":scope > .aw-collapse")).toBeFalsy();      // it's in the header
      expect(r.querySelector(":scope > div > .aw-collapse")).toBeTruthy();
      const fields = r.querySelector(":scope > .aw-action-fields") as unknown as { style: { display: string } };
      expect(fields.style.display).toBe("none");
    });
    // The summary is what a folded row shows, so it has to say something.
    const notifyRow = rows.find((r) =>
      (r.querySelector(".aw-action-type") as HTMLSelectElement | null)?.value === "notify")!;
    expect((notifyRow.querySelector(".aw-action-summary") as unknown as { textContent: string }).textContent!.length)
      .toBeGreaterThan(0);

    // The chevron opens it.
    (notifyRow.querySelector(":scope > div > .aw-collapse") as unknown as { dispatchEvent: (e: unknown) => void })
      .dispatchEvent(new w.Event("click", { bubbles: true }));
    expect((notifyRow.querySelector(":scope > .aw-action-fields") as unknown as { style: { display: string } }).style.display)
      .not.toBe("none");

    // A row the operator ADDS opens — you don't create an action to read its summary.
    const before = doc.querySelectorAll("#aw-step-5 #aw-actions .aw-action").length;
    (doc.querySelector("#aw-add-action") as unknown as { click: () => void }).click();
    const added = Array.from(doc.querySelectorAll("#aw-step-5 #aw-actions .aw-action"));
    expect(added.length).toBe(before + 1);
    const fresh = added[added.length - 1]!;
    expect((fresh.querySelector(":scope > .aw-action-fields") as unknown as { style: { display: string } }).style.display)
      .not.toBe("none");
    // Drop it again: an empty notify has no recipients, so saving with it would
    // (correctly) fail validation — and toastErrors is module-scoped in this
    // suite, so a deliberate error here leaks into every later test.
    (fresh.querySelector(".aw-action-remove") as unknown as { click: () => void }).click();

    // Folding is presentation only — the payload is unchanged.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.actions.map((a: { type: string }) => a.type)).toContain("notify");
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("retires the band 'Resolved' notify and moves what it announced into the reset actions", async () => {
    // Recovery is announced ONCE, by the reset actions. The band-level resolved
    // policy was a second mechanism for the same event and the engine ran both
    // (fireResolved, then fireReset from recover()), so a banded automation with
    // reset actions told people twice. Removing the control must not make a
    // stored rule that relied on it go silent — hence the adoption.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-res",
      name: "Banded",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80, forDurationSec: 300 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }],
      severityBands: [{ threshold: 95, severity: "critical", actions: [] }],
      // The retired policy: announce recovery by reusing the alert's actions,
      // with no reset actions of its own.
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
      resetActions: null,
    });
    // The control is gone from the notify policy...
    (doc.querySelector('.stepper-step[data-step="3"]') as unknown as { click: () => void }).click();
    expect(doc.querySelector("#aw-bn-resolved")).toBeFalsy();
    expect(doc.querySelector("#aw-bn-resolved-mode")).toBeFalsy();
    // ...and the two that remain are untouched. Nothing replaces it: this list is
    // what to notify on as the severity MOVES, and pointing at another step from
    // here would be a note explaining a control that is no longer there.
    expect(doc.querySelector("#aw-bn-increase")).toBeTruthy();
    expect(doc.querySelector("#aw-bn-decrease")).toBeTruthy();
    expect((doc.querySelector("#aw-band-notify") as unknown as { textContent: string }).textContent)
      .not.toMatch(/resolved|when this resets/i);

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    // Written FALSE, not omitted: the server defaults it true, so omitting it
    // would keep the duplicate.
    expect(p.bandNotify.onResolved).toBe(false);
    expect(p.bandNotify.resolvedActions).toBeUndefined();
    // What "reuse the alert's actions" announced now rides the reset actions.
    expect(p.resetActions).toHaveLength(1);
    expect(p.resetActions[0]).toMatchObject({ type: "notify", channelId: "c1" });
    // An escalation would be meaningless on a recovery (and the server rejects it).
    expect(p.resetActions[0].escalation).toBeUndefined();
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("leaves reset actions the operator already wrote alone", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-res2",
      name: "Banded2",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80, forDurationSec: 300 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }],
      severityBands: [{ threshold: 95, severity: "critical", actions: [] }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "dedicated", resolvedActions: [{ type: "event" }] },
      // The operator has already said what recovery does — adoption must not
      // overwrite it.
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["ops@example.invalid"] }],
    });
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.resetActions).toHaveLength(1);
    expect(p.resetActions[0].addresses).toEqual(["ops@example.invalid"]);
    expect(p.bandNotify.onResolved).toBe(false);
  });

  // A stored automation comes back with its mirror marks stripped, so every
  // reset row used to read as operator-authored — and the first change on the
  // trigger list mirrored each Notify in AGAIN. Saved, then compounded by the
  // next edit: one more "When it clears" notification per edit.
  const openStoredWithReset = async (resetActions: unknown[]) => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors = [];
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-mirror",
      name: "Mirror",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80, forDurationSec: 300 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "event" }, { type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }],
      resetActions,
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    // Any change on the trigger's action list re-runs the mirror.
    doc.querySelector("#aw-actions")!.dispatchEvent(new (doc.defaultView as any).Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    return savedPayloads[0]! as Record<string, any>;
  };

  it("re-opening a saved automation never mirrors a trigger Notify into the reset list twice", async () => {
    const p = await openStoredWithReset([
      { type: "event" },
      { type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] },
    ]);
    // The retired Event action is dropped on the way (business rule 146).
    expect(p.resetActions).toHaveLength(1);
    expect(p.resetActions.filter((a: any) => a.type === "notify")).toHaveLength(1);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("a saved reset Notify the operator edited is theirs — no mirrored copy appears beside it", async () => {
    const p = await openStoredWithReset([{ type: "notify", channelId: "c1", addresses: ["ops@example.invalid"] }]);
    expect(p.resetActions).toHaveLength(1);
    expect(p.resetActions[0].addresses).toEqual(["ops@example.invalid"]);
  });

  it("a saved automation with no reset actions stays that way through a trigger change", async () => {
    const p = await openStoredWithReset(null as unknown as unknown[]);
    expect(p.resetActions).toBeNull();
  });

  // ── Business rule 145: reset Notify actions that match a trigger action ──
  it("a stored reset copy of a trigger Notify re-opens as a MATCH and saves as a link to it", async () => {
    const p = await openStoredWithReset([{ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }]);
    const trig = p.actions.find((a: any) => a.type === "notify");
    expect(typeof trig.id).toBe("string");
    expect(p.resetActions).toHaveLength(1);
    expect(p.resetActions[0]).toMatchObject({ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"], matchActionId: trig.id });
    expect(p.resetActions[0].customized).toBeUndefined();
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("an edited stored reset Notify stays the operator's: customized, linked for its escalation only", async () => {
    const p = await openStoredWithReset([{ type: "notify", channelId: "c1", addresses: ["ops@example.invalid"] }]);
    expect(p.resetActions[0]).toMatchObject({ addresses: ["ops@example.invalid"], customized: true });
    expect(p.resetActions[0].matchActionId).toBe(p.actions.find((a: any) => a.type === "notify").id);
  });

  const openStoredRule = async (over: Record<string, unknown>) => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors = [];
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-link",
      name: "Link",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80, forDurationSec: 300 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      ...over,
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
  };
  const saveIt = async () => {
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    return savedPayloads[0]! as Record<string, any>;
  };
  const tick = (el: Element | null, on = true) => {
    const cb = el as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    cb.checked = on;
    cb.dispatchEvent(new (doc.defaultView as any).Event("change", { bubbles: true }));
  };

  it("with several trigger Notify actions the reset row asks which one it resets, defaulting to one not yet answered for", async () => {
    await openStoredRule({
      actions: [
        { type: "notify", id: "n1", channelId: "c1", addresses: ["a@example.invalid"] },
        { type: "notify", id: "n2", channelId: "c1", addresses: ["b@example.invalid"] },
      ],
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["a@example.invalid"], matchActionId: "n1" }],
    });
    (doc.querySelector("#aw-reset-add") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const rows = Array.from(doc.querySelectorAll("#aw-reset-actions > .aw-action"));
    expect(rows).toHaveLength(2);
    const sel = rows[1]!.querySelector(".rl-target") as unknown as { value: string; options: ArrayLike<unknown> };
    expect(sel).toBeTruthy();
    expect(sel.options.length).toBe(2);
    expect(sel.value).toBe("n2");
    const p = await saveIt();
    expect(p.resetActions.map((a: any) => a.matchActionId)).toEqual(["n1", "n2"]);
    expect(p.resetActions[1].addresses).toEqual(["b@example.invalid"]);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("Customize shows the fields, pre-filled from the trigger action, and saves them as the row's own", async () => {
    await openStoredRule({
      actions: [{ type: "notify", id: "n1", channelId: "c1", addresses: ["a@example.invalid"] }],
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["a@example.invalid"], matchActionId: "n1" }],
    });
    const row = doc.querySelector("#aw-reset-actions > .aw-action")!;
    // Stored rows open folded; the link block is read with the row expanded.
    (row.querySelector(".aw-collapse") as unknown as { click: () => void }).click();
    tick(row.querySelector(".rl-customize"));
    await new Promise((r) => setTimeout(r, 10));
    expect((row.querySelector(":scope > .aw-action-fields") as unknown as { style: { display: string } }).style.display).not.toBe("none");
    expect(row.querySelector(".rl-note")).toBeFalsy();
    const p = await saveIt();
    expect(p.resetActions[0]).toMatchObject({ matchActionId: "n1", customized: true, addresses: ["a@example.invalid"] });
  });

  it("offers the escalation reset only when the action's severity escalates, and keys a customized tier by severity:tier", async () => {
    await openStoredRule({
      actions: [{ type: "notify", id: "n1", channelId: "c1", addresses: ["a@example.invalid"] }],
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["a@example.invalid"], matchActionId: "n1" }],
    });
    const row = () => doc.querySelector("#aw-reset-actions > .aw-action")!;
    expect(row().querySelector(".rl-esc-on")).toBeFalsy();

    await openStoredRule({
      actions: [{ type: "notify", id: "n1", channelId: "c1", addresses: ["a@example.invalid"] }],
      escalation: { stopOn: "acknowledge", tiers: [{ afterMin: 15, actions: [{ type: "notify", channelId: "c1", addresses: ["lead@example.invalid"] }] }] },
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["a@example.invalid"], matchActionId: "n1" }],
    });
    tick(row().querySelector(".rl-esc-on"));
    await new Promise((r) => setTimeout(r, 10));
    // Keyed by the severity whose chain it is — the rule's base severity
    // (expandResetActions / levelChainOwner read the same key).
    const tier = row().querySelector(".rl-tier")!;
    expect(tier).toBeTruthy();
    expect(tier.textContent).toContain("Tier 1");
    const key = tier.getAttribute("data-key")!;
    // Default: the tier's own Notify actions — saved as an empty override map.
    let p = await saveIt();
    expect(key).toBe(p.severity + ":0");
    expect(p.resetActions[0].resetEscalation).toEqual({});
    expect(() => ruleInputSchema.parse(p)).not.toThrow();

    // Re-opened with the escalation reset stored: still on. Customizing a tier
    // pre-fills it from the tier's Notify and saves it under its key.
    await openStoredRule({
      actions: [{ type: "notify", id: "n1", channelId: "c1", addresses: ["a@example.invalid"] }],
      escalation: { stopOn: "acknowledge", tiers: [{ afterMin: 15, actions: [{ type: "notify", channelId: "c1", addresses: ["lead@example.invalid"] }] }] },
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["a@example.invalid"], matchActionId: "n1", resetEscalation: {} }],
    });
    expect((row().querySelector(".rl-esc-on") as unknown as { checked: boolean }).checked).toBe(true);
    tick(row().querySelector(".rl-tier .rl-tier-cust"));
    await new Promise((r) => setTimeout(r, 10));
    expect(row().querySelectorAll(".rl-tier .rl-tier-actions > .aw-action")).toHaveLength(1);
    p = await saveIt();
    expect(p.resetActions[0].resetEscalation.custom[key]).toEqual([
      expect.objectContaining({ type: "notify", channelId: "c1", addresses: ["lead@example.invalid"] }),
    ]);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("a customized escalation tier emptied of every Notify is refused at save, not saved as 'tell nobody'", async () => {
    await openStoredRule({
      actions: [{ type: "notify", id: "n1", channelId: "c1", addresses: ["a@example.invalid"] }],
      escalation: { stopOn: "acknowledge", tiers: [{ afterMin: 15, actions: [{ type: "notify", channelId: "c1", addresses: ["lead@example.invalid"] }] }] },
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["a@example.invalid"], matchActionId: "n1", resetEscalation: {} }],
    });
    const row = doc.querySelector("#aw-reset-actions > .aw-action")!;
    tick(row.querySelector(".rl-tier .rl-tier-cust"));
    await new Promise((r) => setTimeout(r, 10));
    (row.querySelector(".rl-tier .rl-tier-actions > .aw-action .aw-action-remove") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(savedPayloads).toHaveLength(0);
    expect(toastErrors.join(" ")).toContain("escalation tier 1 has no Notify");
  });

  it("a matched reset row whose trigger action is removed keeps what it last sent, as a customized copy", async () => {
    await openStoredRule({
      actions: [
        { type: "notify", id: "n1", channelId: "c1", addresses: ["a@example.invalid"] },
        { type: "notify", id: "n2", channelId: "c1", addresses: ["b@example.invalid"] },
      ],
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["a@example.invalid"], matchActionId: "n1" }],
    });
    const first = doc.querySelectorAll("#aw-actions > .aw-action")[0]!;
    (first.querySelector(".aw-action-remove") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    const p = await saveIt();
    expect(p.resetActions[0]).toMatchObject({ addresses: ["a@example.invalid"], customized: true, matchActionId: "n2" });
  });

  it("a new automation seeds an audit Event on BOTH halves, and emptying the reset list saves as null", async () => {
    // The fire actions have carried a default "Create an Event" row since the
    // Event became an action; the reset list now does too, so a recovery is
    // recorded the way the firing is. Emptying the list IS "no reset
    // behaviour": it saves as null, with no second control to contradict it —
    // the enable checkbox that could sit ticked over an empty list was retired
    // for exactly that reason.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors = [];
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(null);
    (doc.querySelector("#aw-name") as unknown as { value: string }).value = "reset-default";
    const next = () => (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    next(); await new Promise((r) => setTimeout(r, 20));   // → devices
    next(); await new Promise((r) => setTimeout(r, 20));   // → trigger
    (doc.querySelector("#aw-trig-root .tgl-threshold") as unknown as { value: string }).value = "90";
    next(); await new Promise((r) => setTimeout(r, 20));   // → reset
    next(); await new Promise((r) => setTimeout(r, 20));   // → actions
    expect(doc.querySelector("#aw-step-5.visible")).toBeTruthy();
    expect(toastErrors).toEqual([]);

    const typeOf = (row: Element) => (row.querySelector(".aw-action-type") as HTMLSelectElement | null)?.value;
    // Both lists start EMPTY: the audit Event is the engine's own (rule 146).
    expect(Array.from(doc.querySelectorAll("#aw-actions > .aw-action")).map(typeOf)).toEqual([]);
    expect(doc.querySelector("#aw-reset-actions > .aw-action")).toBeFalsy();
    expect(doc.querySelector("#aw-reset-mirror-note")!.textContent).toContain("Nothing happens when this alert ends");

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.resetActions).toBeNull();
    expect(p.actions).toEqual([]);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("words a tier's condition identically on the trigger and actions steps", async () => {
    // The two severity surfaces used to phrase the same tier differently: step 3
    // said "is at or above 95 for 1 min" while step 5 said "(value is at or above
    // 95)" and dropped the hold entirely, so the same tier read as two different
    // conditions depending on which step you were on. One shared builder now
    // produces both, and this pins that they agree — including the per-tier hold
    // override, which step 5 did not show at all.
    doc.body.innerHTML = "";
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-phrase",
      name: "Phrase",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 70, forDurationSec: 300 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }],
      severityBands: [
        { threshold: 85, severity: "serious", actions: [] },
        // Its OWN hold, shorter than the base — the case step 5 was silent about.
        { threshold: 95, severity: "critical", forDurationSec: 60, actions: [{ type: "event" }] },
      ],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });

    // Step 3: fold each tier so it states its own condition.
    (doc.querySelector('.stepper-step[data-step="3"]') as unknown as { click: () => void }).click();
    const phraseFor = (el: Element): string => {
      (el.querySelector("[data-collapse]") as unknown as { dispatchEvent: (e: unknown) => void })
        .dispatchEvent(new w.Event("click", { bubbles: true }));
      const txt = (el.querySelector(".aw-collapse-summary") as unknown as { textContent: string }).textContent.trim();
      (el.querySelector("[data-collapse]") as unknown as { dispatchEvent: (e: unknown) => void })
        .dispatchEvent(new w.Event("click", { bubbles: true }));
      return txt;
    };
    const trigBase = phraseFor(doc.querySelector("#aw-trig-root > .scg-group")!);
    const trigTiers = Array.from(doc.querySelectorAll("#aw-step-3 .aw-band")).map(phraseFor);
    // The base states the 5 minutes its own duration field holds. No tier shows
    // a hold: an AGGREGATED trigger's period is its measurement WINDOW, not a
    // hold (rule 19: tiers share the sampling), and since 2026-08-28 a tier
    // cannot carry one of its own either — `critical` arrived with 60s and the
    // step-3 round trip drops it, which is exactly why step 5 has to agree.
    // What matters for this test is that both steps say the SAME three things.
    // "5 minutes", not "5 min": both steps read the hold through the shared
    // holdPhrase/humanDuration pair now, which is what keeps them identical.
    expect(trigBase).toBe("is at or above 70 for 5 minutes");
    expect(trigTiers).toEqual(["is at or above 85", "is at or above 95"]);

    // Step 5: the same phrases, from the draft rather than the DOM controls, and
    // visible without folding (there are no controls there to read them off).
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    const multi = doc.querySelector("#aw-band-actions-multi") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    if (!multi.checked) {
      multi.checked = true;
      multi.dispatchEvent(new w.Event("change", { bubbles: true }));
    }
    const actionPhrases = Array.from(doc.querySelectorAll("#aw-step-5 [data-collapse-key]"))
      .map((sec) => {
        const el = sec.querySelector(".aw-tier-cond") as unknown as { textContent: string } | null;
        return el ? el.textContent.trim() : "";
      });
    expect(actionPhrases).toEqual([trigBase, trigTiers[0], trigTiers[1]]);

    // The old wording is gone from the actions step: no parenthesised "value"
    // restatement competing with the shared phrase.
    expect((doc.querySelector("#aw-step-5") as unknown as { textContent: string }).textContent)
      .not.toMatch(/\(value is at or above/);
  });

  it("severity blocks fold, and the fold survives a re-render", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-fold",
      name: "Fold",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80, forDurationSec: 300 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      severityBands: [
        { threshold: 90, severity: "serious", actions: [] },
        { threshold: 95, severity: "critical", actions: [{ type: "event" }] },
      ],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });

    // ── Step 3: each tier folds ──
    (doc.querySelector('.stepper-step[data-step="3"]') as unknown as { click: () => void }).click();
    // The BASE block folds too — it was the one severity block without a
    // chevron, which made it read as a different kind of thing.
    const base = doc.querySelector("#aw-trig-root > .scg-group")!;
    expect(base.getAttribute("data-collapse-key")).toBe("t3:base");
    expect(base.querySelector(":scope > div > .aw-collapse")).toBeTruthy();
    const baseParts = Array.from(base.querySelectorAll(":scope > .aw-collapse-part"));
    expect(baseParts.length).toBeGreaterThan(0);
    (base.querySelector("[data-collapse]") as unknown as { dispatchEvent: (e: unknown) => void })
      .dispatchEvent(new w.Event("click", { bubbles: true }));
    // Its parts hide in place rather than being moved into a wrapper — moving
    // .scg-children would break tgCollectGroup.
    baseParts.forEach((p) => {
      expect((p as unknown as { style: { display: string } }).style.display).toBe("none");
    });
    expect((base.querySelector(".aw-collapse-summary") as unknown as { textContent: string }).textContent)
      .toContain("80");
    (base.querySelector("[data-collapse]") as unknown as { dispatchEvent: (e: unknown) => void })
      .dispatchEvent(new w.Event("click", { bubbles: true }));

    const tiers = Array.from(doc.querySelectorAll("#aw-step-3 .aw-band"));
    expect(tiers.length).toBe(2);
    // Keyed by SEVERITY, not index — removing a tier must not slide another
    // tier's fold state onto it.
    expect(tiers.map((t) => t.getAttribute("data-collapse-key"))).toEqual(["t3:serious", "t3:critical"]);

    const tier = tiers[1]!;
    const body = tier.querySelector(".aw-collapse-body") as unknown as { style: { display: string } };
    const summary = tier.querySelector(".aw-collapse-summary") as unknown as
      { style: { display: string }; textContent: string };
    expect(body.style.display).not.toBe("none");
    // The summary describes the tier from its own controls, so a folded block
    // still says what it does.
    expect(summary.textContent).toContain("95");

    (tier.querySelector("[data-collapse]") as unknown as { dispatchEvent: (e: unknown) => void })
      .dispatchEvent(new w.Event("click", { bubbles: true }));
    expect(body.style.display).toBe("none");
    expect(summary.style.display).not.toBe("none");
    // The base tier is untouched by folding a band.
    expect((tiers[0]!.querySelector(".aw-collapse-body") as unknown as { style: { display: string } }).style.display)
      .not.toBe("none");

    // ── Step 5: per-severity action sections fold, and step 3's fold survived
    // the panel renders in between (the state is keyed, not held on the node) ──
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    const multi = doc.querySelector("#aw-band-actions-multi") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    if (!multi.checked) {
      multi.checked = true;
      multi.dispatchEvent(new w.Event("change", { bubbles: true }));
    }
    const sections = Array.from(doc.querySelectorAll("#aw-step-5 [data-collapse-key]"));
    expect(sections.map((x) => x.getAttribute("data-collapse-key")))
      .toEqual(["t5:base", "t5:serious", "t5:critical"]);
    // Folded on arrival: with a ladder this step is three action lists, and each
    // header's summary says enough to choose between them. (Step 3's tiers stay
    // open — their content is the condition being edited.)
    sections.forEach((sec) => {
      expect(sec.getAttribute("data-collapse-default")).toBe("closed");
      expect((sec.querySelector(".aw-collapse-body") as unknown as { style: { display: string } }).style.display)
        .toBe("none");
    });
    // A band with no actions of its own says so while folded — that's the state
    // that falls back to the base actions.
    const serious = sections[1]!;
    expect((serious.querySelector(".aw-collapse-summary") as unknown as { textContent: string }).textContent)
      .toMatch(/no actions of its own/i);

    (doc.querySelector('.stepper-step[data-step="3"]') as unknown as { click: () => void }).click();
    const criticalAgain = Array.from(doc.querySelectorAll("#aw-step-3 .aw-band"))
      .find((t) => t.getAttribute("data-collapse-key") === "t3:critical")!;
    expect((criticalAgain.querySelector(".aw-collapse-body") as unknown as { style: { display: string } }).style.display)
      .toBe("none");

    // Folding changes nothing about what saves.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.severityBands).toHaveLength(2);
    expect(p.severityBands.map((b: { severity: string }) => b.severity)).toEqual(["serious", "critical"]);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("requiring a note to acknowledge rides the in-app alert card, and survives a save", async () => {
    // The flag belongs to the ALERT record, so it lives on the mandatory in-app
    // card beside the message template — not on a Notify row, where it would
    // read as being about one email while it governs every acknowledge path.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-acknote",
      name: "Loss",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "event" }],
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();

    const box = doc.querySelector("#aw-step-5 .aw-followup .aw-require-ack-note") as unknown as
      { checked: boolean };
    expect(box).toBeTruthy();
    // Off for every automation that predates the feature.
    expect(box.checked).toBe(false);
    box.checked = true;

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.requireAckNote).toBe(true);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("carries a stored requireAckNote through a save from step 1 (never visiting the Actions step)", async () => {
    // The wizard saves from the hydrated draft, so a field only collected on
    // step 5 is exactly the kind that silently reverts to its default when an
    // operator edits the name and saves.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-acknote2",
      name: "Loss",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      requireAckNote: true,
      actions: [{ type: "event" }],
    });
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect((savedPayloads[0]! as Record<string, any>).requireAckNote).toBe(true);
  });

  it("saves the 'one alert per device' box ticked on the Actions step (rule 75)", async () => {
    // It rendered and collected, but buildPayload never sent it — so every
    // save stored false and the box came back unticked on the next edit.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-group",
      name: "Port down",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_state", field: "ifOperStatus", operator: "==", value: "down", forDurationSec: 0 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "event" }],
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();

    const box = doc.querySelector("#aw-group-by-asset") as unknown as { checked: boolean };
    expect(box).toBeTruthy();
    expect(box.checked).toBe(false);
    box.checked = true;

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.groupByAsset).toBe(true);
    expect(ruleInputSchema.parse(p).groupByAsset).toBe(true);
  });

  it("carries a stored groupByAsset through a save from step 1 (never visiting the Actions step)", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-group2",
      name: "Port down",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_state", field: "ifOperStatus", operator: "==", value: "down", forDurationSec: 0 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      groupByAsset: true,
      actions: [{ type: "event" }],
    });
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect((savedPayloads[0]! as Record<string, any>).groupByAsset).toBe(true);
  });

  it("the Require Acknowledgement row leads each severity section, above its actions and its escalation", async () => {
    // It used to sit on the in-app-alert card at the top of the step, where it
    // read as one answer for the whole automation. What closing an alert out
    // costs is per severity, so it lives in each severity's section — and since
    // the 2026-09-21 card layout, at the TOP of it: it is a fact about the
    // alert being raised, not about what is sent, and it must stay outside the
    // folding Trigger Action card so a folded severity still states it.
    // (Reminders were here too, briefly; they belong to the notify ACTION and
    // live on its row.)
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-fu-place",
      name: "Placement",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      escalation: { stopOn: "acknowledge", tiers: [{ afterMin: 30, actions: [{ type: "notify", channelId: "c1", addresses: ["boss@example.com"] }] }] },
      severityBands: [{ threshold: 95, severity: "critical", actions: [] }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));

    // Gone from the mandatory in-app card.
    expect(doc.querySelector("#aw-inapp-card .aw-require-ack-note")).toBeNull();
    expect(doc.querySelector("#aw-inapp-card .aw-repeat-on")).toBeNull();

    // The base section's block is the FIRST child of the section, ahead of the
    // Trigger Action card whose folding body holds the action list — so a
    // folded section still shows it.
    const baseSec = (doc.querySelector("#aw-actions") as unknown as { closest: (s: string) => Element }).closest(".form-group");
    const baseBlock = baseSec.querySelector(":scope > .aw-followup");
    expect(baseBlock).toBeTruthy();
    expect(baseSec.firstElementChild).toBe(baseBlock);
    expect(baseBlock!.textContent).toContain("Require Acknowledgement");
    // …and the escalation editor is inside the Trigger Action card below it.
    expect(baseSec.querySelector(".aw5-card .aw-esc-sec")).toBeTruthy();

    // Turning the per-severity toggle on gives every band one of its own.
    const multi = doc.querySelector("#aw-band-actions-multi") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    multi.checked = true;
    multi.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(doc.querySelectorAll("#aw-step-5 .aw-followup").length).toBe(2);
    const bandSec = doc.querySelector("#aw-step-5 .aw-band-actions")!;
    expect(bandSec.firstElementChild!.classList.contains("aw-followup")).toBe(true);
  });

  it("a band's ack-note answer saves onto the band", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-fu-save",
      name: "Per-severity follow-up",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      severityBands: [{ threshold: 95, severity: "critical", actions: [] }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const multi = doc.querySelector("#aw-band-actions-multi") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    multi.checked = true;
    multi.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    // Critical demands a note; the base does not. One answer per severity is
    // the whole point.
    const bandBlock = doc.querySelector("#aw-step-5 .aw-band-actions .aw-followup")!;
    const tick = (el: Element) => {
      (el as unknown as { checked: boolean }).checked = true;
      (el as unknown as { dispatchEvent: (e: unknown) => void }).dispatchEvent(new w.Event("change", { bubbles: true }));
    };
    tick(bandBlock.querySelector(".aw-require-ack-note")!);
    await new Promise((r) => setTimeout(r, 10));

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.requireAckNote).toBe(false);
    expect(p.severityBands[0].followUp).toEqual({ requireAckNote: true });
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("unticking per-severity actions strips the bands' follow-up with their actions", async () => {
    // The same on/off contract band ACTIONS have: toggle off and the rule's
    // single answer governs every severity again.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-fu-strip",
      name: "Strip",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      severityBands: [{
        threshold: 95, severity: "critical", actions: [],
        followUp: { requireAckNote: true },
      }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const multi = doc.querySelector("#aw-band-actions-multi") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    expect(multi.checked).toBe(true);
    multi.checked = false;
    multi.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect((savedPayloads[0]! as Record<string, any>).severityBands[0].followUp).toBeUndefined();
  });

  it("a band section seeds from the base as it is NOW, not as it was at the last render", async () => {
    // While the toggle is off the band blocks show a seed of the rule's answer.
    // Collecting that seed onto the band would freeze whatever the base said
    // when the step last rendered — so an operator who turns the note
    // requirement on and THEN asks for per-severity actions would find the
    // critical section quietly disagreeing with it.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-fu-seed",
      name: "Seed",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      severityBands: [{ threshold: 95, severity: "critical", actions: [] }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));

    // Base: require a note. The toggle is still off, so the band block on
    // screen is a seed rendered before this click.
    const baseBlock = doc.querySelector("#aw-step-5 .aw-followup")!;
    const on = baseBlock.querySelector(".aw-require-ack-note") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    on.checked = true;
    on.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    // Now ask for per-severity actions: the critical section shows the base as
    // it stands, not the unticked default it was seeded with at first render.
    const multi = doc.querySelector("#aw-band-actions-multi") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    multi.checked = true;
    multi.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    const bandAck = doc.querySelector("#aw-step-5 .aw-band-actions .aw-followup .aw-require-ack-note") as unknown as
      { checked: boolean };
    expect(bandAck.checked).toBe(true);
  });

  it("two notify actions carry two independent reminder clocks", async () => {
    // The reason the control moved onto the row: "page the on-call every five
    // minutes, and mail the digest once" is one automation with two honest
    // answers, and a single per-automation cadence could not say it.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-two-clocks",
      name: "Two clocks",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [
        { type: "notify", channelId: "c1", addresses: ["oncall@example.com"], repeat: { everyMin: 5, stopOn: "acknowledge" } },
        { type: "notify", channelId: "c1", addresses: ["digest@example.com"] },
      ],
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));

    // Each notify row has its own block, and they disagree: the first states
    // five minutes, the second inherits nothing (the rule has no repeat).
    const blocks = Array.from(doc.querySelectorAll("#aw-actions > .aw-action .aw-repeat"));
    expect(blocks.length).toBe(2);
    expect((blocks[0]!.querySelector(".aw-repeat-on") as unknown as { checked: boolean }).checked).toBe(true);
    expect((blocks[0]!.querySelector(".aw-repeat-every") as unknown as { value: string }).value).toBe("5");
    expect((blocks[1]!.querySelector(".aw-repeat-on") as unknown as { checked: boolean }).checked).toBe(false);

    // Turn the digest on at an hour; the page's five minutes must not move.
    const on = blocks[1]!.querySelector(".aw-repeat-on") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    on.checked = true;
    on.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    const every = blocks[1]!.querySelector(".aw-repeat-every") as unknown as
      { value: string; dispatchEvent: (e: unknown) => void };
    every.value = "60";
    every.dispatchEvent(new w.Event("input", { bubbles: true }));

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.actions[0].repeat.everyMin).toBe(5);
    expect(p.actions[1].repeat.everyMin).toBe(60);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("offers no reminder control on a reset action or an escalation tier's action", async () => {
    // Neither has anything to chase: a reset announces a recovery, and a tier
    // already carries its own repeatEveryMin. The server schema agrees — a
    // `repeat` key on either fails .strict() parsing — so the control must not
    // be reachable there at all.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-no-rep-here",
      name: "No repeat here",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      escalation: { stopOn: "acknowledge", tiers: [{ afterMin: 30, actions: [{ type: "notify", channelId: "c1", addresses: ["boss@example.com"] }] }] },
      resetActions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    expect(doc.querySelectorAll("#aw-reset-actions .aw-repeat").length).toBe(0);
    expect(doc.querySelectorAll("#aw-step-5 .aw-tier .aw-repeat").length).toBe(0);
    // …and exactly one on the firing list's single notify row.
    expect(doc.querySelectorAll("#aw-actions > .aw-action .aw-repeat").length).toBe(1);
  });

  it("a band's follow-up survives a round trip through the trigger step", async () => {
    // collectBands rebuilds severityBands from the step-3 rows, so anything
    // edited on step 5 has to ride the row stash back — the trap that already
    // ate band actions and band escalation once each.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const w = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-fu-trip",
      name: "Round trip",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 80 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
      severityBands: [{
        threshold: 95, severity: "critical", actions: [],
        followUp: { requireAckNote: true },
      }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });
    // A stored followUp is enough to re-open with the per-severity sections on,
    // even though this band has no actions of its own.
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    expect((doc.querySelector("#aw-band-actions-multi") as unknown as { checked: boolean }).checked).toBe(true);
    const bandBlock = doc.querySelector("#aw-step-5 .aw-band-actions .aw-followup")!;
    expect((bandBlock.querySelector(".aw-require-ack-note") as unknown as { checked: boolean }).checked).toBe(true);

    // Out to step 3 and back, then save.
    (doc.querySelector('.stepper-step[data-step="3"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    void w;
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect((savedPayloads[0]! as Record<string, any>).severityBands[0].followUp).toEqual({ requireAckNote: true });
  });

  it("email customization is a checkbox: unchecked stores NO templates", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-mail",
      name: "Mail",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }],
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();

    const comp = doc.querySelector("#aw-step-5 .na-comp")!;
    const enable = comp.querySelector(".na-comp-enable") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    // A stored action carrying no templates opens UNCHECKED — it follows the
    // shared default rather than owning a frozen copy of it.
    expect(enable.checked).toBe(false);
    expect((comp.querySelector(".na-comp-body") as unknown as { style: { display: string } }).style.display)
      .toBe("none");
    // The old disclosure is gone.
    expect(doc.querySelector("#aw-step-5 details.na-comp")).toBeFalsy();
    // ...but the fields ARE prefilled from the default, so ticking shows real text.
    expect(((comp.querySelector(".na-subject") as unknown as { value: string }).value || "").length)
      .toBeGreaterThan(0);

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    const comp0 = p.actions[0].emailComposition;
    // No templates collected while unchecked (cc/bcc would still ride here).
    expect(comp0?.subjectTemplate).toBeUndefined();
    expect(comp0?.bodyTextTemplate).toBeUndefined();
    expect(comp0?.bodyHtmlTemplate).toBeUndefined();
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("checked, it stores BOTH bodies; the Plain/HTML control is a view switch", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-mail2",
      name: "Mail2",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      // Carries its own subject → the box opens checked.
      actions: [{
        type: "notify",
        channelId: "c1",
        addresses: ["noc@example.com"],
        emailComposition: { subjectTemplate: "MINE {asset}" },
      }],
    });
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();

    const comp = doc.querySelector("#aw-step-5 .na-comp")!;
    expect((comp.querySelector(".na-comp-enable") as unknown as { checked: boolean }).checked).toBe(true);
    expect((comp.querySelector(".na-comp-body") as unknown as { style: { display: string } }).style.display)
      .not.toBe("none");
    // The "Send an HTML body" checkbox is gone — it never controlled whether
    // HTML was sent (a blank template already fell back to the default HTML).
    expect(comp.querySelector(".na-html-enable")).toBeFalsy();

    const text = comp.querySelector('[data-body-mode="text"]') as unknown as
      { style: { display: string }; value: string };
    const html = comp.querySelector('[data-body-mode="html"]') as unknown as
      { style: { display: string }; value: string };
    expect(text.style.display).not.toBe("none");
    expect(html.style.display).toBe("none");
    // Variables are visible in both modes rather than hidden behind a second
    // disclosure — the palette sits above the editor.
    expect(comp.querySelectorAll(".tpl-token").length).toBeGreaterThan(0);

    const w = g.window as InstanceType<typeof Window>;
    const modes = Array.from(comp.querySelectorAll(".na-mode"));
    (modes[1] as unknown as { dispatchEvent: (e: unknown) => void })
      .dispatchEvent(new w.Event("click", { bubbles: true }));
    expect(text.style.display).toBe("none");
    expect(html.style.display).not.toBe("none");
    // A view switch touches no value.
    text.value = "PLAIN {asset}";
    html.value = "<p>HTML {asset}</p>";

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const c = (savedPayloads[0]! as Record<string, any>).actions[0].emailComposition;
    // BOTH bodies stored: the toggle chose which one was on screen, not which
    // one gets sent.
    expect(c.bodyTextTemplate).toBe("PLAIN {asset}");
    expect(c.bodyHtmlTemplate).toBe("<p>HTML {asset}</p>");
    expect(() => ruleInputSchema.parse(savedPayloads[0])).not.toThrow();
  });

  it("the trigger's single hold saves and per-tier holds are dropped; unticking per-severity actions strips them", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    const rule = {
      id: "r-sustain",
      // cpuPct, not packet loss: the hold is the thing under test, and a
      // windowed-ratio metric measures over a window instead (business rule 29).
      name: "High CPU",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 5, forDurationSec: 1800 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: [
        { threshold: 15, severity: "serious", forDurationSec: 900, actions: [{ type: "api_call", method: "POST", url: "https://x.example.com/s", timeoutSec: 15 }] },
        { threshold: 25, severity: "critical", forDurationSec: 0, actions: [] },
      ],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    };
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(rule);
    for (let i = 0; i < 4; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(toastErrors).toEqual([]);
    expect(doc.querySelector("#aw-step-5.visible")).toBeTruthy();
    // No tier has a hold field to keep: there is one, on the trigger, counted in
    // POLLS — 1800s at the stubbed 120s cadence reads as 15 polls.
    expect(doc.querySelector("#aw-bands .band-duration")).toBeNull();
    expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("15");
    // The stored rule carries per-band actions, so the toggle opens ON.
    const perSevCb = doc.querySelector("#aw-band-actions-multi") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
    expect(perSevCb.checked).toBe(true);
    perSevCb.checked = false;
    perSevCb.dispatchEvent(new win.Event("change", { bubbles: true }));

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.trigger.forDurationSec).toBe(1800);
    // The tiers' own holds are gone rather than flattened to a number the
    // builder never showed: each band inherits the trigger's (resolveTierLadder).
    expect(p.severityBands.map((b: any) => b.forDurationSec)).toEqual([undefined, undefined]);
    // Toggle off ⇒ bands save bare and the server runs the base actions at
    // every severity.
    expect(p.severityBands[0].actions).toEqual([]);
    expect(p.severity).toBe("warning");
    expect(p.severityBands.map((b: any) => b.severity)).toEqual(["serious", "critical"]);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("changing the base condition's sampling re-mirrors onto every existing severity tier", async () => {
    // Tiers SHARE the base's metric / aggregation / dimension filters (business
    // rule 19) — collectBands takes only their operator + threshold. A tier left
    // displaying the sampling it was created with told the operator the change
    // hadn't applied, and deleting + re-adding every tier was the only way to
    // make the display agree with what would actually be saved.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-resample",
      name: "Packet loss",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "probeLossPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 5, forDurationSec: 300 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: [
        { threshold: 15, severity: "serious", forDurationSec: 300, actions: [] },
        { threshold: 25, severity: "critical", operator: ">=", forDurationSec: 60, actions: [] },
      ],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(doc.querySelector("#aw-step-3.visible")).toBeTruthy();
    const bandAggs = () =>
      Array.from(doc.querySelectorAll("#aw-bands .band-cond .tgl-agg")).map((el) => (el as unknown as { value: string }).value);
    expect(bandAggs()).toEqual(["latest", "latest"]);

    // Base latest → median: every tier follows, and each keeps its own value +
    // its own operator override (only the SAMPLING is shared).
    const agg = doc.querySelector("#aw-trig-root .tgl-agg") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    agg.value = "median";
    agg.dispatchEvent(new win.Event("change", { bubbles: true }));
    expect(bandAggs()).toEqual(["median", "median"]);
    expect(Array.from(doc.querySelectorAll("#aw-bands .band-cond .tgl-threshold")).map((el) => (el as unknown as { value: string }).value))
      .toEqual(["15", "25"]);
    expect(Array.from(doc.querySelectorAll("#aw-bands .band-cond .tgl-op")).map((el) => (el as unknown as { value: string }).value))
      .toEqual([">", ">="]);
    // Still locked after the re-render — a tier's sampling isn't editable.
    expect((doc.querySelector("#aw-bands .band-cond .tgl-agg") as unknown as { disabled: boolean }).disabled).toBe(true);
    expect((doc.querySelector("#aw-bands .band-cond .tgl-what") as unknown as { disabled: boolean }).disabled).toBe(true);

    // The metric follows too (the same lie, one control over).
    const what = doc.querySelector("#aw-trig-root .tgl-what") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    what.value = "m:cpuPct";
    what.dispatchEvent(new win.Event("change", { bubbles: true }));
    expect(Array.from(doc.querySelectorAll("#aw-bands .band-cond .tgl-what")).map((el) => (el as unknown as { value: string }).value))
      .toEqual(["m:cpuPct", "m:cpuPct"]);
    // Re-rendering a row from a metric swap resets the base's own aggregation to
    // `latest`; the tiers mirror that too rather than keeping a stale median.
    expect(bandAggs()).toEqual(["latest", "latest"]);
    expect(toastErrors).toEqual([]);
  });

  // ── Storage used: one condition, a unit select ───────────────────────────
  //
  // storageUsedPct and storageUsedBytes both carry the label "Storage used", so
  // listing them separately put the same words in the picker twice. The row now
  // offers ONE entry and a unit select: % is the percent metric, a size is the
  // bytes metric with the threshold stored in bytes.
  const GiB = 1073741824;
  const STORAGE_RULE = {
    id: "r-storage",
    name: "Disk filling",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "storageUsedBytes", aggregation: "latest", windowSec: 0, operator: ">", threshold: 500 * GiB },
    scope: { allAssets: true },
    reset: { mode: "auto", clearThreshold: 450 * GiB },
    cooldownSec: null,
    messageTemplate: null,
    actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
    escalation: null,
    severityBands: [{ threshold: 600 * GiB, severity: "critical", actions: [] }],
    bandNotify: { onIncrease: true, onDecrease: false, onResolved: false },
  };
  /** Click Next until step n is the visible one. */
  async function toStep(n: number): Promise<void> {
    toastErrors.length = 0;
    for (let i = 0; i < 6 && !doc.querySelector("#aw-step-" + n + ".visible"); i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(toastErrors).toEqual([]);
    expect(doc.querySelector("#aw-step-" + n + ".visible")).toBeTruthy();
  }
  type Ctl = { value: string; dispatchEvent: (e: unknown) => void; options?: ArrayLike<{ value: string; textContent: string }> };
  const ctl = (sel: string) => doc.querySelector(sel) as unknown as Ctl;
  const fire = (el: Ctl, type: string) => el.dispatchEvent(new (g.window as InstanceType<typeof Window>).Event(type, { bubbles: true }));

  it("lists Storage used once, and a stored byte rule reads back in GB on the row, its tier and its clear threshold", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(STORAGE_RULE);
    await toStep(3);
    const what = ctl("#aw-trig-root .tgl-what");
    const labels = Array.from(what.options!).map((o) => o.textContent);
    expect(labels.filter((l) => l === "Storage used")).toHaveLength(1);
    expect(Array.from(what.options!).map((o) => o.value)).not.toContain("m:storageUsedBytes");
    expect(what.value).toBe("m:storageUsedPct");
    expect(ctl("#aw-trig-root .tgl-bunit").value).toBe("GB");
    expect(ctl("#aw-trig-root .tgl-threshold").value).toBe("500");
    expect(Array.from(ctl("#aw-trig-root .tgl-bunit").options!).map((o) => o.value)).toEqual(["%", "KB", "MB", "GB", "TB"]);
    // The tier shares the base's metric (rule 19): sizes only, no "%".
    expect(Array.from(ctl("#aw-bands .band-cond .tgl-bunit").options!).map((o) => o.value)).toEqual(["KB", "MB", "GB", "TB"]);
    expect(ctl("#aw-bands .band-cond .tgl-threshold").value).toBe("600");
    // The sentence states the size, not 536870912000 bytes.
    expect(doc.querySelector("#aw-step-3")!.textContent).toContain("500 GB");
    expect(doc.querySelector("#aw-step-3")!.textContent).not.toContain("536870912000");
  }, 15000);

  it("saves a size as the bytes metric in bytes, and % as the percent metric", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(STORAGE_RULE);
    await toStep(3);
    const unit = ctl("#aw-trig-root .tgl-bunit");
    unit.value = "TB";
    fire(unit, "change");
    const thr = ctl("#aw-trig-root .tgl-threshold");
    thr.value = "1";
    fire(thr, "input");
    await toStep(4);
    expect(ctl("#aw-clear-threshold").value).toBe("0.439"); // 450 GB stated in the fire threshold's unit (TB)
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.trigger).toMatchObject({ metric: "storageUsedBytes", threshold: 1024 * GiB });
    expect(p.severityBands[0].threshold).toBe(600 * GiB);
    // 0.439 TB, re-multiplied — the box rounds to three places.
    expect(Math.abs(p.reset.clearThreshold - 450 * GiB)).toBeLessThan(0.001 * 1024 * GiB);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  }, 15000);

  it("switching the base to % makes it the percent metric and clears the tier's size rather than reading it as a percent", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(STORAGE_RULE);
    await toStep(3);
    const unit = ctl("#aw-trig-root .tgl-bunit");
    unit.value = "%";
    fire(unit, "change");
    // The tier follows the base onto % — a plain chip, no size select — and its
    // 600 (GB) is not carried over as 600 %.
    expect(doc.querySelector("#aw-bands .band-cond .tgl-bunit")).toBeNull();
    expect(doc.querySelector("#aw-bands .band-cond .tgl-unit")!.textContent).toBe("%");
    expect(ctl("#aw-bands .band-cond .tgl-threshold").value).toBe("");
    const thr = ctl("#aw-trig-root .tgl-threshold");
    thr.value = "85";
    fire(thr, "input");
    const bthr = ctl("#aw-bands .band-cond .tgl-threshold");
    bthr.value = "95";
    fire(bthr, "input");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.trigger).toMatchObject({ metric: "storageUsedPct", threshold: 85 });
    expect(p.severityBands[0].threshold).toBe(95);
  }, 15000);

  // ── A message template written for another condition ─────────────────────
  //
  // The seeded disk rule's template says "disk at {value}% used (fires above
  // {threshold}%)". Retargeting that rule at days-until-full left alerts reading
  // "disk at n/a% used (fires above 7%)". The template is the operator's text,
  // so the wizard flags the mismatch and offers the default rather than
  // rewriting it.
  const DISK_RULE = {
    ...STORAGE_RULE,
    id: "r-disk",
    trigger: { type: "asset_metric", metric: "storageUsedPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 90 },
    reset: { mode: "auto", clearThreshold: 75 },
    severityBands: null,
    bandNotify: null,
    messageTemplate: "{asset} disk at {value}% used (fires above {threshold}%)",
  };
  const staleNote = () => doc.querySelector("#aw-msg-stale") as unknown as { style: { display: string }; textContent: string };

  it("says nothing about a template while the trigger is the one it was written for", async () => {
    doc.body.innerHTML = "";
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(DISK_RULE);
    await toStep(5);
    expect(staleNote().style.display).toBe("none");
  }, 15000);

  /** Open the disk rule, retarget it at days-until-full, land on Actions. */
  async function retargetDiskRule(): Promise<void> {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(DISK_RULE);
    await toStep(3);
    const what = ctl("#aw-trig-root .tgl-what");
    what.value = "m:storageDaysUntilFull";
    fire(what, "change");
    const thr = ctl("#aw-trig-root .tgl-threshold");
    thr.value = "7";
    fire(thr, "input");
    await toStep(4);
    // A "clear below 75" stated in % means nothing in days, so it went with
    // the metric.
    expect(ctl("#aw-clear-threshold").value).toBe("");
    await toStep(5);
  }

  it("flags a template once the trigger checks something else, and Use the default message clears it", async () => {
    await retargetDiskRule();
    expect(staleNote().style.display).toBe("");
    expect(staleNote().textContent).toContain("Days until storage full");
    (doc.querySelector("#aw-msg-use-default") as unknown as { click: () => void }).click();
    expect(ctl("#aw-msg").value).toBe("");
    expect(staleNote().style.display).toBe("none");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect((savedPayloads[0] as Record<string, unknown>).messageTemplate).toBeNull();
  }, 15000);

  it("typing in the template accepts it for the new trigger", async () => {
    await retargetDiskRule();
    expect(staleNote().style.display).toBe("");
    const msg = ctl("#aw-msg");
    msg.value = "{asset} storage full in {value} days";
    fire(msg, "input");
    expect(staleNote().style.display).toBe("none");
  }, 15000);

  it("a mismatch already in the stored record is not flagged — only a change made in the wizard", async () => {
    doc.body.innerHTML = "";
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...DISK_RULE,
      trigger: { ...DISK_RULE.trigger, metric: "storageDaysUntilFull", operator: "<", threshold: 7 },
      reset: { mode: "auto" },
    });
    // The wizard can't know what a template was written for before it opened;
    // it judges against the trigger as stored.
    await toStep(5);
    expect(staleNote().style.display).toBe("none");
  }, 15000);

  it("sensor-name filter is a picker: offers the fleet's own sensor names, filters as you type, and flags one nothing reports", async () => {
    // A sensor name ("CPU ON-DIE Temperature") is not guessable, and the
    // dimension is a substring PATTERN the server can't reject — so a typo used
    // to save cleanly and then never match a reading. The control has to both
    // offer what the scoped devices report and say whether what's typed hits.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-sensor",
      name: "Hot sensor",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: {
        type: "asset_metric", metric: "hwSensorValue", aggregation: "latest", windowSec: 0,
        operator: ">=", threshold: 70, dimensionFilter: { sensorClass: "temperature" },
      },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(doc.querySelector("#aw-step-3.visible")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 30)); // dimension-values fetch settles

    // Sensor CLASS is a closed enum → a select of what's reported, device counts
    // included. Sensor NAME is the pattern → a combobox, not a bare text box.
    const cls = doc.querySelector('#aw-trig-root select.tgl-dim[data-dim="sensorClass"]') as unknown as { value: string; textContent: string };
    expect(cls.value).toBe("temperature");
    expect(cls.textContent).toContain("temperature (2)");
    const combo = doc.querySelector("#aw-trig-root .aw-combo-dim")!;
    const input = combo.querySelector('input.tgl-dim[data-dim="sensorNamePattern"]') as unknown as
      { value: string; click: () => void; dispatchEvent: (e: unknown) => void };
    expect(input).toBeTruthy();
    const cue = () => (combo.nextElementSibling as unknown as { textContent: string }).textContent;
    const items = () => Array.from(combo.querySelectorAll(".aw-suggest.open .aw-suggest-item"));

    // Click opens the full list of sensors the selected devices actually report.
    input.click();
    expect(items().map((i) => i.textContent!.trim())).toEqual([
      "CPU ON-DIE Temperature (2)", "CPU Fan (2)", "DTS CPU0 (1)",
    ]);

    // Typing filters by SUBSTRING (mid-string "fan" — a datalist's prefix match
    // showed nothing) and the cue says how much it selects.
    input.value = "fan";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    expect(items().map((i) => i.textContent!.trim())).toEqual(["CPU Fan (2)"]);
    expect(cue()).toBe("✓ matches 1 of 3 reported hardware sensors");

    // A plausible-but-wrong name is called out rather than silently accepted.
    input.value = "CPU ON DIE";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    expect(items()).toHaveLength(0);
    expect(combo.querySelector(".aw-suggest.open .aw-suggest-empty")!.textContent).toContain("None of the 3 reported hardware sensors");
    expect(cue()).toContain("never fire");

    // Picking a suggestion fills the input exactly and confirms the pick.
    input.value = "on-die";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    items()[0]!.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true }) as unknown as Event);
    expect(input.value).toBe("CPU ON-DIE Temperature");
    expect(combo.querySelector(".aw-suggest.open")).toBeFalsy(); // closed after pick
    expect(cue()).toBe("✓ exact match");
    expect(toastErrors).toEqual([]);

    // Keyboard: ArrowDown highlights, Enter picks, Escape closes without
    // touching the value (and must not bubble out and close the modal).
    input.value = "cpu";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(combo.querySelector(".aw-suggest-item.active")!.getAttribute("data-val")).toBe("CPU Fan");
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(input.value).toBe("CPU Fan");
    expect(combo.querySelector(".aw-suggest.open")).toBeFalsy();
    input.click();
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(combo.querySelector(".aw-suggest.open")).toBeFalsy();
    expect(input.value).toBe("CPU Fan");
    expect(doc.querySelector(".modal")).toBeTruthy();

    // Back to the exact sensor for the save assertion below.
    input.value = "CPU ON-DIE Temperature";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // …and the picked value is what saves.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    const p = savedPayloads[0]! as Record<string, any>;
    expect(p.trigger.dimensionFilter).toEqual({ sensorClass: "temperature", sensorNamePattern: "CPU ON-DIE Temperature" });
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("the condition row has no window box: 'Sustained for' IS the aggregation window, mandatory and starred", async () => {
    // Two time inputs meaning almost the same thing ("avg over 300 sec" +
    // "sustained for N minutes") is what this collapses. The duration field is
    // the trigger's one time knob: the measurement window for avg/median/min/max
    // (so no sustain on top), the sustain clock for `latest`.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-window",
      name: "Hot CPU",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(doc.querySelector("#aw-step-3.visible")).toBeTruthy();

    // The per-condition window control is gone; the aggregation select remains.
    expect(doc.querySelector("#aw-trig-root .tgl-window")).toBeFalsy();
    expect(doc.querySelector("#aw-trig-root .tgl-agg")).toBeTruthy();
    // median joined the vocabulary.
    const agg = doc.querySelector("#aw-trig-root .tgl-agg") as unknown as { value: string; textContent: string; dispatchEvent: (e: unknown) => void };
    expect(agg.value).toBe("avg");
    expect(agg.textContent).toContain("median");

    // A stored aggregation window renders in MINUTES — 300s is 5 minutes at any
    // cadence, where counting it in polls made it "3" only because this fleet
    // happens to poll every 120s — and the field is marked required.
    const dur = doc.querySelector("#tf-duration-min") as unknown as { value: string; placeholder: string; dispatchEvent: (e: unknown) => void };
    expect(dur.value).toBe("5");
    expect((doc.querySelector(".aw-dur label") as unknown as { textContent: string }).textContent).toContain("Measured over");
    const star = () => (doc.querySelector(".aw-dur .aw-dur-req") as unknown as { style: { display: string } }).style.display;
    expect(star()).not.toBe("none");

    // Switch to median + 10 minutes: the window is what was typed, times 60 —
    // no cadence in it — and no sustain clock is stacked on top of it.
    agg.value = "median";
    agg.dispatchEvent(new win.Event("change", { bubbles: true }));
    dur.value = "10";
    dur.dispatchEvent(new win.Event("input", { bubbles: true }));
    expect(star()).not.toBe("none");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect(savedPayloads).toHaveLength(1);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.aggregation).toBe("median");
    expect(saved.trigger.windowSec).toBe(600);
    expect(saved.trigger.forDurationSec).toBe(0);
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();

    // Back on `latest` the same field is the optional sustain again — no
    // asterisk, and the polls land on forDurationSec instead of the window.
    agg.value = "latest";
    agg.dispatchEvent(new win.Event("change", { bubbles: true }));
    expect(star()).toBe("none");
    expect(dur.placeholder).toContain("0 = fire as soon as");
    // And it RE-DENOMINATES rather than reinterpreting: the 10 minutes the
    // operator typed is 5 readings at the stubbed 120s cadence, so the box says
    // 5. Leaving a bare "10" there would silently double the hold.
    expect((doc.querySelector(".aw-dur label") as unknown as { textContent: string }).textContent).toContain("Sustained for (polls)");
    expect(dur.value).toBe("5");
  });

  it("a window field is minutes and a hold field is polls, in the same trigger", async () => {
    // The two units side by side, which is the whole point of the split: the
    // History box states wall-clock (windowSec is seconds) while the sustain box
    // below it states readings (forPolls is a count the engine counts).
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-units", name: "High packet loss",
      trigger: { type: "asset_metric", metric: "probeLossPct", aggregation: "latest", windowSec: 1800, operator: ">", threshold: 5, forDurationSec: 360, forPolls: 3 },
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const labelOf = (sel: string) =>
      (doc.querySelector(sel) as unknown as { textContent: string }).textContent;
    expect(labelOf(".aw-dur label")).toContain("History (minutes)");
    expect(labelOf(".aw-ratio-sustain label")).toContain("Sustained for (polls)");
    // 1800s of History is 30 minutes; the hold states 3 readings and keeps them.
    expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("30");
    expect((doc.querySelector("#tf-sustain-min") as unknown as { value: string }).value).toBe("3");
    // Each caption names the half its box can't: polls under the window, wall
    // clock under the hold.
    expect((doc.querySelector(".aw-dur .aw-poll-note") as unknown as { textContent: string }).textContent).toContain("15 polls");
    expect((doc.querySelector(".aw-ratio-sustain .aw-poll-note") as unknown as { textContent: string }).textContent).toContain("6m");
    // Saved untouched, both halves exactly as stored.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.windowSec).toBe(1800);
    expect(saved.trigger.forDurationSec).toBe(360);
    expect(saved.trigger.forPolls).toBe(3);
  });

  // ── Count windows (business rule 66) ──────────────────────────────────────

  it("switches an aggregate's window from minutes to a COUNT of readings, and back", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-count-window", name: "Slow response time", description: null, enabled: true, severity: "warning",
      trigger: { type: "asset_metric", metric: "responseTimeMs", aggregation: "avg", windowSec: 600, operator: ">", threshold: 500 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const unit = doc.querySelector("#tf-window-unit") as unknown as { value: string; style: { display: string }; dispatchEvent: (e: unknown) => void };
    const dur = doc.querySelector("#tf-duration-min") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    // A stored TIME window opens in minutes, and the picker is offered.
    expect(unit.value).toBe("min");
    expect(unit.style.display).not.toBe("none");
    expect(dur.value).toBe("10"); // 600s
    // The hold field is absent for a time window: there the window IS the period.
    expect((doc.querySelector(".aw-ratio-sustain") as unknown as { style: { display: string } }).style.display).toBe("none");

    // Switch to readings. The 10 minutes RE-DENOMINATE at the stubbed 120s
    // cadence into 5 readings rather than staying a bare 10.
    unit.value = "polls";
    unit.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(dur.value).toBe("5");
    // ...the field renames itself to the job it is now doing...
    expect((doc.querySelector(".aw-dur label") as unknown as { textContent: string }).textContent)
      .toContain("Poll Group Size");
    // ...and the sustain appears beside it, counting GROUPS rather than polls.
    const sustainWrap = doc.querySelector(".aw-ratio-sustain") as unknown as { style: { display: string } };
    expect(sustainWrap.style.display).not.toBe("none");
    expect((doc.querySelector(".aw-ratio-sustain label") as unknown as { textContent: string }).textContent)
      .toContain("Sustained for (poll groups)");

    // Groups of 10, sustained for 3 groups.
    dur.value = "10";
    dur.dispatchEvent(new win.Event("input", { bubbles: true }));
    const sus = doc.querySelector("#tf-sustain-min") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    sus.value = "3";
    sus.dispatchEvent(new win.Event("input", { bubbles: true }));
    // The caption does the arithmetic the operator would otherwise do in their
    // head: 3 groups of 10 is 30 polls, which at the stubbed 120s cadence is 1h.
    expect((doc.querySelector(".aw-ratio-sustain .aw-poll-note") as unknown as { textContent: string }).textContent)
      .toContain("3 groups of 10 ≈ 30 polls");

    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.windowPolls).toBe(10);
    expect(saved.trigger.forPolls).toBe(3);
    // Both counts keep their wall-clock mirrors. The hold's is the time an
    // operator actually waits — groups x groupSize x cadence — because the
    // groups do not overlap.
    expect(saved.trigger.windowSec).toBe(1200);     // 10 polls x the stubbed 120s
    expect(saved.trigger.forDurationSec).toBe(3600); // 3 x 10 x 120s = 1h
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("STRIPS the count when the operator switches back to minutes", async () => {
    // The strip half of the stamp. A leftover windowPolls would keep the engine
    // measuring in readings while the field, the sentence and the formula all
    // said minutes — the rule doing something nothing on screen states.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-count-strip", name: "Slow response time", description: null, enabled: true, severity: "warning",
      trigger: { type: "asset_metric", metric: "responseTimeMs", aggregation: "avg", windowSec: 1200, windowPolls: 10, operator: ">", threshold: 500, forDurationSec: 1800, forPolls: 15 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    // A stored count window opens in readings, showing the COUNT it states
    // rather than its seconds mirror divided by anything.
    const unit = doc.querySelector("#tf-window-unit") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    expect(unit.value).toBe("polls");
    expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("10");
    expect((doc.querySelector("#tf-sustain-min") as unknown as { value: string }).value).toBe("15");

    unit.value = "min";
    unit.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.windowPolls).toBeUndefined();
    expect(saved.trigger.windowSec).toBe(1200);
    // The hold goes with it: a time-windowed aggregate has no second axis.
    // (`forPolls` drops out of the payload entirely at 0 rather than being
    // written as a zero — either spelling reads as "no hold" to the engine.)
    expect(saved.trigger.forPolls).toBeFalsy();
    expect(saved.trigger.forDurationSec).toBe(0);
  });

  it("says readings, not minutes, in the sentence and the formula", async () => {
    doc.body.innerHTML = "";
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-count-prose", name: "Slow response time", description: null, enabled: true, severity: "warning",
      trigger: { type: "asset_metric", metric: "responseTimeMs", aggregation: "avg", windowSec: 1200, windowPolls: 10, operator: ">", threshold: 500 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const sentence = (doc.querySelector("#aw-trigger-sentence") as unknown as { textContent: string }).textContent;
    expect(sentence).toContain("the last 10 readings");
    expect(sentence).not.toContain("20 minutes");
    const formula = (doc.querySelector("#aw-trigger-formula") as unknown as { textContent: string }).textContent;
    expect(formula).toContain("10p");
    expect(formula).not.toContain("20m");
  });

  it("keeps a window whose seconds aren't a whole number of minutes until it's edited", async () => {
    // The same round-trip guard the poll fields carry, against a constant. A
    // 90-second window shows "2" and STAYS 90 through a save that never touched
    // it — opening the wizard must not quietly re-round somebody's rule.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-odd-window", name: "Hot CPU", description: null, enabled: true, severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 90, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("2");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect((savedPayloads[0]! as Record<string, any>).trigger.windowSec).toBe(90);

    // Typing the same number it was already showing IS a statement of it, and
    // from there the rule says what the box says. (A fresh wizard: saving closes
    // the one above.)
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-odd-window-2", name: "Hot CPU", description: null, enabled: true, severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 90, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const dur = doc.querySelector("#tf-duration-min") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    dur.value = "2";
    dur.dispatchEvent(new win.Event("input", { bubbles: true }));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect((savedPayloads[0]! as Record<string, any>).trigger.windowSec).toBe(120);
  });

  it("a `latest` condition's minutes stay the sustain clock, not a window", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-sustain-only",
      // Again cpuPct: `latest` keeps its sustain clock, but packet loss is always
      // a window and is covered by its own tests below.
      name: "High CPU",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 5, forDurationSec: 600 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    // 600s at the stubbed 120s cadence = 5 readings.
    expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("5");
    expect((doc.querySelector(".aw-dur .aw-dur-req") as unknown as { style: { display: string } }).style.display).toBe("none");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.windowSec).toBe(0);
    expect(saved.trigger.forDurationSec).toBe(600);
  });

  it("counts the hold in polls, says which cadence it converted at, and stores that many polls' worth of seconds", async () => {
    // The whole point of counting readings: the field is the number of polls,
    // the caption is the wall clock, and what gets stored is still seconds.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-polls",
      name: "High memory",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "memPct", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 88, forDurationSec: 600 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const label = doc.querySelector(".aw-dur label") as unknown as { textContent: string };
    expect(label.textContent).toContain("polls");
    expect(label.textContent).not.toContain("minutes");
    const dur = doc.querySelector("#tf-duration-min") as unknown as
      { value: string; dispatchEvent: (e: unknown) => void };
    expect(dur.value).toBe("5");
    // The caption names the wall clock, the cadence it used, WHICH cadence it is,
    // and the spread behind it — none of which the count can say by itself.
    const note = () => (doc.querySelector(".aw-dur .aw-poll-note") as unknown as { textContent: string }).textContent;
    expect(note()).toContain("10m");
    expect(note()).toContain("120s");
    expect(note()).toContain("CPU/memory");
    expect(note()).toContain("60s to 300s");

    // Typing a different count re-reads immediately and saves as seconds.
    dur.value = "3";
    dur.dispatchEvent(new win.Event("input", { bubbles: true }));
    expect(note()).toContain("6m");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    // BOTH spellings: the count is what the engine counts, the seconds are its
    // wall-clock mirror (3 × the stubbed 120s cadence) and what sizes the
    // sample window the engine fetches to see three readings.
    expect(saved.trigger.forPolls).toBe(3);
    expect(saved.trigger.forDurationSec).toBe(360);
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("shows a STORED count verbatim, whatever the fleet's cadence has since become", async () => {
    // The count is what the rule states, so a rule authored at a 60s cadence
    // still reads "3 polls" on a fleet now polling every 120s — re-dividing its
    // seconds would show 2 and quietly halve the hold on the next save.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-stored-polls",
      name: "High memory",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "memPct", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 88, forDurationSec: 180, forPolls: 3 },
      scope: { allAssets: true },
      reset: { mode: "auto", sustainSec: 120, sustainPolls: 2 },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    // 180s ÷ the stubbed 120s cadence would round to 2; the stored count says 3.
    expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("3");
    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    expect((doc.querySelector("#aw-sustain-min") as unknown as { value: string }).value).toBe("2");
  });

  it("counts the auto-reset hold in polls too — recovery is judged on readings as well", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-reset-polls",
      name: "High memory",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "memPct", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 88, forDurationSec: 0 },
      scope: { allAssets: true },
      reset: { mode: "auto", sustainSec: 360 },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 3; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(doc.querySelector("#aw-step-4.visible")).toBeTruthy();
    const sm = doc.querySelector("#aw-sustain-min") as unknown as
      { value: string; dispatchEvent: (e: unknown) => void };
    // 360s at the stubbed 120s cadence = 3 readings back under the line.
    expect(sm.value).toBe("3");
    sm.value = "6";
    sm.dispatchEvent(new win.Event("input", { bubbles: true }));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.reset.sustainPolls).toBe(6);
    expect(saved.reset.sustainSec).toBe(720);
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("an aggregation with the period left at 0 is refused, not measured over a default lookback", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-no-window",
      name: "Hot CPU",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const dur = doc.querySelector("#tf-duration-min") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    dur.value = "0";
    dur.dispatchEvent(new win.Event("input", { bubbles: true }));
    toastErrors.length = 0;
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(savedPayloads).toHaveLength(0);
    expect(toastErrors.join(" ")).toContain("Measured over");
  });

  it("the formula block under the sentence moves the minutes when the aggregation changes", async () => {
    doc.body.innerHTML = "";
    const win = g.window as InstanceType<typeof Window>;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r-formula",
      name: "CPU hot",
      description: null,
      enabled: true,
      severity: "warning",
      // A plain numeric metric, deliberately NOT a windowed ratio: a ratio row
      // hides its aggregation control and always renders `loss(probes, …)`, so
      // the latest↔aggregated axis this test exercises doesn't exist there.
      // (It used probeLossPct before pinTreeSelects existed, and only passed
      // because happy-dom misreported the stored metric select as a non-ratio
      // neighbor — see the ENVIRONMENT NOTE below.)
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 5, forDurationSec: 600 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
      escalation: null,
      severityBands: null,
      bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const box = doc.querySelector("#aw-trigger-formula") as unknown as { style: { display: string }; textContent: string };
    // `latest`: the period is the hold, outside the term, and there's no window
    // argument at all — nothing for the sampling floor to qualify. It prints as
    // "5p" rather than "10m" because the wizard counts holds in READINGS: the
    // stored 600s reads as 5 polls at the stubbed 120s cadence, and saving from
    // here stores that count (which is what the engine then counts).
    expect(box.style.display).not.toBe("none");
    expect(box.textContent).toContain("latest(");
    expect(box.textContent).toContain("held 5p");
    expect(box.textContent).not.toContain("floor");
    // The formula and the sentence are twins of one draft, so they must name the
    // same severity — asserted against each other rather than against a literal.
    const sentence = (doc.querySelector("#aw-trigger-sentence") as unknown as { textContent: string }).textContent;
    const sev = (box.textContent.split("⇒ ")[1] || "").trim();
    expect(sev).toBeTruthy();
    expect(sentence).toContain(sev);

    // Switching to an aggregation moves the same minutes INSIDE the term, and
    // 10 minutes is under the engine's 15-minute floor, so the note appears.
    const agg = doc.querySelector(".scr-row .tgl-agg") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    agg.value = "median";
    agg.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(box.textContent).toContain("median(");
    expect(box.textContent).toContain("10m)");
    expect(box.textContent).not.toContain("held");
    expect(box.textContent).toContain("floor");

    // An event trigger computes no value — the block hides rather than showing
    // an empty formula.
    const type = doc.querySelector("#aw-trigger-type") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    type.value = "event";
    type.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect((doc.querySelector("#aw-trigger-formula") as unknown as { style: { display: string } }).style.display).toBe("none");
  });
  // -- Packet loss: History + a separate optional sustain (rule 29) -----------
  // probeLossPct is a ratio over its window, so the wizard's base time field IS
  // the measurement period ("History"). Before that rename, `latest` + 60
  // minutes stored a 60-minute HOLD while the engine measured over its 15-minute
  // floor -- the automation said one thing and did another. 2026-08-20 added the
  // second axis back as its own field: an optional "Sustained for" hold
  // (#tf-sustain-min → forDurationSec) on top of the History window, with
  // severity tiers keeping their own hold boxes like any other numeric metric.
  //
  // ENVIRONMENT NOTE: happy-dom mis-parses `<option selected>` -- a select whose
  // selected option isn't the first reports the option AFTER it -- so a stored
  // metric doesn't survive into `select.value` the way it does in a browser
  // (which is why renderBandCond assigns select values instead of trusting the
  // markup). These tests therefore PICK the metric the way an operator would,
  // with a change event, and assert from there.
  async function pickMetric(metric: string) {
    const win = g.window as InstanceType<typeof Window>;
    const sel = doc.querySelector("#aw-trig-root .tgl-what") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    sel.value = "m:" + metric;
    sel.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    // The change handler re-renders the row from the model, which re-introduces
    // the happy-dom parse bug on the freshly-written markup — so re-pin the new
    // select (no event this time; the row is already built for this metric).
    const after = doc.querySelector("#aw-trig-root .tgl-what") as unknown as { value: string };
    after.value = "m:" + metric;
    const agg = doc.querySelector("#aw-trig-root .tgl-agg") as unknown as { value: string } | null;
    if (agg) agg.value = "latest";
    // Switching metric deliberately clears the threshold (a value for one metric
    // rarely means anything for another), so re-enter it — and let THAT event be
    // what re-runs the panel-level syncs, now that the metric select is pinned.
    const thr = doc.querySelector("#aw-trig-root .tgl-threshold") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    thr.value = "10";
    thr.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
  }

  const LOSS_BASE = {
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 10, forDurationSec: 0 },
    scope: { allAssets: true },
    cooldownSec: null,
    messageTemplate: null,
    actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
    escalation: null,
  };

  it("relabels the time field as History for packet loss and stamps it as the window", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-loss-history", name: "High packet loss",
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    await pickMetric("probeLossPct");

    // The field renames itself and becomes mandatory...
    const label = doc.querySelector(".aw-dur label") as unknown as { textContent: string };
    expect(label.textContent).toContain("History");
    expect(label.textContent).not.toContain("Sustained");
    expect((doc.querySelector(".aw-dur .aw-dur-req") as unknown as { style: { display: string } }).style.display).toBe("");
    // ...defaults rather than leaving a window the engine has to invent (the
    // 15-minute default, which stated in minutes is just 15)...
    expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("15");
    // ...and the aggregation control is hidden, since a ratio has nothing to aggregate.
    expect((doc.querySelector('#aw-trig-root .tgl-agg[data-ratio="1"]') as unknown as { style: { display: string } }).style.display).toBe("none");
    // The ratio-only sustain field surfaces beside it (hidden for other metrics).
    expect((doc.querySelector(".aw-ratio-sustain") as unknown as { style: { display: string } }).style.display).toBe("");

    // An operator-typed 60 MINUTES saves as the WINDOW (60 × 60 = 3600s,
    // whatever this fleet polls at); the untouched sustain stays 0.
    (doc.querySelector("#tf-duration-min") as unknown as { value: string }).value = "60";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.metric).toBe("probeLossPct");
    expect(saved.trigger.windowSec).toBe(3600);
    expect(saved.trigger.forDurationSec).toBe(0);
  });

  it("collects the ratio sustain field as the hold on top of the History window", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-loss-sustain", name: "High packet loss",
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    // The sustain field starts hidden for a non-ratio metric...
    expect((doc.querySelector(".aw-ratio-sustain") as unknown as { style: { display: string } }).style.display).toBe("none");
    await pickMetric("probeLossPct");
    // ...and appears with the History relabel.
    expect((doc.querySelector(".aw-ratio-sustain") as unknown as { style: { display: string } }).style.display).toBe("");

    // Two units, one trigger: 60 MINUTES of History (× 60 = 3600s) and a hold
    // of 5 READINGS (× the stubbed 120s cadence = 600s).
    (doc.querySelector("#tf-duration-min") as unknown as { value: string }).value = "60";
    (doc.querySelector("#tf-sustain-min") as unknown as { value: string }).value = "5";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.windowSec).toBe(3600);
    expect(saved.trigger.forDurationSec).toBe(600);
  });

  it("a legacy loss rule's stored period reads back as History alone, never doubled into sustain", async () => {
    // Pre-History loss rules stored their minutes on forDurationSec (windowSec
    // 0). triggerDurationSec reads those back as the History the operator
    // meant; the sustain field must NOT show the same period again, or one save
    // would turn "measured over 10 minutes" into "measured over 10, then held 10".
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-loss-legacy",
      name: "High packet loss",
      trigger: { type: "asset_metric", metric: "probeLossPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 5, forDurationSec: 600 },
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    // The stored rule renders from the model, so the fields prefill without a
    // metric re-pick (data-ratio rides the row markup).
    // 600s of History is 10 minutes, and there is no hold.
    expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("10");
    expect((doc.querySelector("#tf-sustain-min") as unknown as { value: string }).value).toBe("0");
  });

  it("refuses a History shorter than the engine's minimum window", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-loss-short", name: "High packet loss",
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    await pickMetric("probeLossPct");
    (doc.querySelector("#tf-duration-min") as unknown as { value: string }).value = "2";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    // Refused rather than quietly measured over the engine's floor.
    expect(savedPayloads.length).toBe(0);
    expect(toastErrors.join(" ")).toContain("History");
  });

  it("packet-loss severity tiers carry no hold of their own — the trigger's History and sustain are shared", async () => {
    // "10% for 30 min = warning, 25% for 5 min = critical" is one automation:
    // tiers share the base's History window (the sampling) but each holds its
    // own sustain. The hold boxes were hidden while a ratio trigger had no
    // sustain axis at all; with the dedicated sustain field they behave like
    // every other numeric metric's.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-loss-bands", name: "High packet loss",
      reset: { mode: "auto", clearThreshold: 5 },
      severityBands: [
        { threshold: 20, severity: "serious", actions: [] },
        { threshold: 30, severity: "critical", actions: [] },
      ],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    // No tier carries a duration field at all — before or after the switch to a
    // windowed-ratio metric.
    expect(doc.querySelectorAll("#aw-bands .band-duration").length).toBe(0);
    await pickMetric("probeLossPct");
    expect(doc.querySelectorAll("#aw-bands .band-duration").length).toBe(0);
    // Tiers share the History window AND the sustain: 20 minutes of History is
    // the 1200s window every tier is measured over.
    // (15 would round-trip to the default 900s it already stands for — the field
    // keeps the exact stored seconds while the minutes still represent them.)
    (doc.querySelector("#tf-duration-min") as unknown as { value: string }).value = "20";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.severityBands.map((b: any) => [b.threshold, b.severity])).toEqual([[20, "serious"], [30, "critical"]]);
    expect(saved.trigger.windowSec).toBe(1200);
    expect(saved.severityBands.map((b: any) => b.forDurationSec)).toEqual([undefined, undefined]);
  });

  it("typing a multi-digit History with severity tiers keeps the field focused — '3' of '30' is not clamped to 5", async () => {
    // Every keystroke re-anchors the hold fields inside the base tier; moving a
    // node that is already in place blurred it, and the blurred "3" then
    // clamped to the 5-minute floor before the "0" could be typed.
    const win = g.window as InstanceType<typeof Window>;
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-loss-typing", name: "High packet loss",
      reset: { mode: "auto", clearThreshold: 5 },
      severityBands: [{ threshold: 20, severity: "serious", actions: [] }],
      bandNotify: { onIncrease: true, onDecrease: false, onResolved: true, resolvedMode: "reuse" },
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    await pickMetric("probeLossPct");
    type Field = { value: string; focus: () => void; dispatchEvent: (e: unknown) => void };
    for (const id of ["#tf-duration-min", "#tf-sustain-min"]) {
      const field = doc.querySelector(id) as unknown as Field;
      field.focus();
      for (const typed of ["3", "30"]) {
        field.value = typed;
        field.dispatchEvent(new win.Event("input", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 0));
        expect(doc.activeElement).toBe(field);
        expect(field.value).toBe(typed);
      }
    }
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect((savedPayloads[0]! as Record<string, any>).trigger.windowSec).toBe(1800);
  });

  it("offers the saturation ceiling on packet loss but not on a path check's failure rate", async () => {
    // Both are windowed ratios, but only loss has an outage owner at 100% (rule
    // 29). A path check failing every run is the alert itself (rule 85), so the
    // box must not be offered — and a ceiling left over from a loss condition
    // must not ride along onto the path metric.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-path-ceiling", name: "Path failures",
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const ceiling = () => doc.querySelector(".aw-ratio-ceiling") as unknown as { style: { display: string } };
    await pickMetric("probeLossPct");
    expect(ceiling().style.display).toBe("");
    (doc.querySelector("#tf-ratio-ceiling") as unknown as { value: string }).value = "90";
    // The path failure rate is no longer a device condition — it lives under
    // the Path Monitor trigger type, whose dropdown offers nothing else.
    const whatOpts = () =>
      Array.from(doc.querySelectorAll("#aw-trig-root .tgl-what option")).map((o) => (o as unknown as { value: string }).value);
    expect(whatOpts()).not.toContain("m:pathFailurePct");
    const win = g.window as InstanceType<typeof Window>;
    const typeSel = doc.querySelector("#aw-trigger-type") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    typeSel.value = "path";
    typeSel.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(whatOpts()).toContain("m:pathFailurePct");
    expect(whatOpts()).not.toContain("m:probeLossPct");
    expect(whatOpts().every((v) => v.startsWith("m:path"))).toBe(true);
    await pickMetric("pathFailurePct");
    expect(ceiling().style.display).toBe("none");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.metric).toBe("pathFailurePct");
    expect(saved.trigger.ignoreAtOrAbove).toBeUndefined();
    // A new Path Monitor condition watches the Polaris server's runs too.
    expect(saved.trigger.includeServer).toBe(true);
  });

  it("gives the memory forecast a 'within N days' box that saves as forecastDays, and drops it off any other metric", async () => {
    // memForecastPct: the threshold (and each severity level's) is a TARGET
    // memory level, reached within the condition's horizon. The box replaces
    // the aggregation — and, as a field the collector rebuilds the leaf from,
    // it must be read back or the horizon is silently deleted on save.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-mem-forecast", name: "Memory forecast",
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(doc.querySelector("#aw-trig-root .tgl-horizon")).toBeNull();
    await pickMetric("memForecastPct");
    const box = doc.querySelector("#aw-trig-root .tgl-horizon") as unknown as { value: string } | null;
    expect(box).not.toBeNull();
    expect(box!.value).toBe("14");
    expect((doc.querySelector("#aw-trig-root .tgl-agg") as unknown as { style: { display: string } }).style.display).toBe("none");
    box!.value = "21";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.metric).toBe("memForecastPct");
    expect(saved.trigger.forecastDays).toBe(21);
    expect(saved.trigger.aggregation).toBe("latest");

    // Back to plain memory utilization: no box, nothing left behind.
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-mem-forecast-2", name: "Memory forecast",
      trigger: { ...LOSS_BASE.trigger, metric: "memForecastPct", operator: ">=", threshold: 80, forecastDays: 21 },
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    await pickMetric("memPct");
    expect(doc.querySelector("#aw-trig-root .tgl-horizon")).toBeNull();
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    expect((savedPayloads[0]! as Record<string, any>).trigger.forecastDays).toBeUndefined();
  });

  it("takes a memory forecast's levels from a memory utilization automation, and hands it the severity controls", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-mem-linked", name: "Memory forecast",
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    await pickMetric("memForecastPct");
    await new Promise((r) => setTimeout(r, 30)); // the level-source list arrives
    const win = g.window as InstanceType<typeof Window>;
    const pick = doc.querySelector("#aw-trig-root .tgl-levels-from") as unknown as { value: string; dispatchEvent: (e: unknown) => void; querySelectorAll: (q: string) => ArrayLike<{ value: string }> };
    // Only the memory-utilization automation is offered, beside "its own levels".
    expect(Array.from(pick.querySelectorAll("option")).map((o) => o.value)).toEqual(["", "r-mem-levels"]);
    pick.value = "r-mem-levels";
    pick.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    // Its own threshold is hidden, the note lists the linked levels, and the
    // severity controls are handed over.
    expect((doc.querySelector("#aw-trig-root .tgl-threshold") as unknown as { style: { display: string } }).style.display).toBe("none");
    expect((doc.querySelector("#aw-trig-root .tgl-levels-note") as unknown as { textContent: string }).textContent)
      .toContain("Serious ≥ 85 %, Critical ≥ 90 %");
    expect((doc.querySelector("#aw-multi-sev") as unknown as { disabled: boolean }).disabled).toBe(true);
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.levelsFromRuleId).toBe("r-mem-levels");
    expect(saved.trigger.threshold).toBe(85);
    expect(saved.trigger.operator).toBe(">=");
  });

  it("fills the path-check picker while the server box is ticked (fetch and lookup share one key)", async () => {
    // Regression: the fetch added includeServer to the cache key, the painter
    // did not, so the picker stayed on "(any)" / "Checking…" with the box
    // ticked — the default for a Path Monitor automation.
    const automations = (g.api as { automations: Record<string, any> }).automations;
    const orig = automations.dimensionValues;
    const asked: Array<Record<string, any>> = [];
    automations.dimensionValues = async (body: Record<string, any>) => {
      asked.push(body);
      if (body.dimension !== "checkId") return orig(body);
      return {
        values: [{ value: "chk-intranet", label: "Intranet (HTTPS)", assetCount: 1 }],
        noun: "path checks", narrowLabel: "", strict: true,
        scopedAssets: 0, sampledAssets: 0, assetsWithData: 1, windowHours: 24,
      };
    };
    try {
      doc.body.innerHTML = "";
      savedPayloads.length = 0;
      toastErrors.length = 0;
      await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
        ...LOSS_BASE, id: "r-path-picker", name: "Intranet cert expiring",
        trigger: { type: "asset_metric", metric: "pathTlsDaysLeft", aggregation: "latest", windowSec: 0, operator: "<", threshold: 7,
          forDurationSec: 0, includeServer: true, dimensionFilter: { checkId: "chk-intranet" } },
        reset: { mode: "auto" }, severityBands: null, bandNotify: null,
      });
      for (let i = 0; i < 2; i++) {
        (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 30));
      expect((doc.querySelector("#tf-path-server") as unknown as { checked: boolean }).checked).toBe(true);
      expect(asked.some((b) => b.dimension === "checkId" && b.narrow && b.narrow.includeServer === true)).toBe(true);
      const sel = doc.querySelector('.tgl-dim[data-dim="checkId"]') as unknown as { value: string; innerHTML: string };
      expect(sel.innerHTML).toContain("Intranet (HTTPS)");
      expect(sel.value).toBe("chk-intranet");
      const note = doc.querySelector("#aw-trig-root .tgl-dim-note") as unknown as { textContent: string };
      expect(note.textContent).not.toMatch(/Checking/);
    } finally {
      automations.dimensionValues = orig;
    }
  });

  it("opens a stored path automation under Path Monitor, keeping its server choice", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...LOSS_BASE, id: "r-path-stored", name: "ERP unreachable",
      trigger: { type: "asset_metric", metric: "pathOk", aggregation: "latest", windowSec: 0, operator: "==", threshold: 0, forDurationSec: 0 },
      reset: { mode: "auto" }, severityBands: null, bandNotify: null,
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((doc.querySelector("#aw-trigger-type") as unknown as { value: string }).value).toBe("path");
    // Stored before the flag existed: it never watched the server, so it opens unticked.
    expect((doc.querySelector("#tf-path-server") as unknown as { checked: boolean }).checked).toBe(false);
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.metric).toBe("pathOk");
    expect(saved.trigger.includeServer).toBe(false);
  });

  it("opens a stored certificate-change automation in its own mode and saves each change mode's type (rule 85(c))", async () => {
    const open = async () => {
      doc.body.innerHTML = "";
      savedPayloads.length = 0;
      toastErrors.length = 0;
      await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
        ...LOSS_BASE, id: "r-path-cert", name: "Cert renewed",
        trigger: { type: "change", changeType: "path_check_tls_cert_changed", includeServer: true },
        reset: null, severityBands: null, bandNotify: null,
      });
      for (let i = 0; i < 2; i++) {
        (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    const save = async () => {
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(toastErrors).toEqual([]);
      return savedPayloads[0]! as Record<string, any>;
    };
    await open();
    expect((doc.querySelector("#aw-trigger-type") as unknown as { value: string }).value).toBe("path");
    expect((doc.querySelector("#tf-path-mode") as unknown as { value: string }).value).toBe("cert");
    expect(doc.querySelector("#tf-path-cert-note")!.hasAttribute("hidden")).toBe(false);
    expect(doc.querySelector("#aw-trig-root")).toBeNull();
    expect((await save()).trigger).toMatchObject({ type: "change", changeType: "path_check_tls_cert_changed", includeServer: true });

    await open();
    const mode = doc.querySelector("#tf-path-mode") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    mode.value = "route";
    mode.dispatchEvent(new (g.window as any).Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect((await save()).trigger.changeType).toBe("path_check_path_changed");
  });
});

// ── Trigger filter rows (device identifiers / component names), 2026-08 ─────
// "+ Condition" offers Hostname / IP / MAC / Manufacturer / Model (device
// identifiers) and Interface name / IPsec tunnel / Storage mount (component
// names) as FILTER ROWS: "<what> matches <value>". The stored trigger never
// carries them — tgFilterCompile folds each into its group's condition leaves
// as dimensionFilter at save, and tgFilterLift re-derives the rows on edit.
// These drive the DOM end of that round trip; the pure halves are pinned in
// automationTriggerFilters.test.ts.
describe("trigger filter rows", () => {
  const BASE = {
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 10, forDurationSec: 0 },
    scope: { allAssets: true },
    cooldownSec: null,
    messageTemplate: null,
    actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
    escalation: null,
    reset: { mode: "auto" },
    severityBands: null,
    bandNotify: null,
  };

  async function openAtStep3(id: string) {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({ ...BASE, id, name: "filter rows" });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(doc.querySelector("#aw-step-3.visible")).toBeTruthy();
  }

  /** Re-pin a row's what select after the change re-render (the same happy-dom
   *  `<option selected>` dance as pickMetric above). */
  async function pickWhat(row: Element, what: string) {
    const win = g.window as InstanceType<typeof Window>;
    const sel = row.querySelector(".tgl-what") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    sel.value = what;
    sel.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    const rows = Array.from(doc.querySelectorAll("#aw-trig-root .scr-row"));
    const after = rows[rows.length - 1]!.querySelector(".tgl-what") as unknown as { value: string };
    after.value = what;
  }

  async function addRow(): Promise<Element> {
    (doc.querySelector("#aw-trig-root .scg-add-rule") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    const rows = doc.querySelectorAll("#aw-trig-root .scr-row");
    return rows[rows.length - 1] as unknown as Element;
  }

  function lastRow(): Element {
    const rows = doc.querySelectorAll("#aw-trig-root .scr-row");
    return rows[rows.length - 1] as unknown as Element;
  }

  it("offers identifier + component-name groups in the condition select, and no inline identifier boxes", async () => {
    await openAtStep3("r-filter-offer");
    const what = doc.querySelector("#aw-trig-root .tgl-what") as unknown as { innerHTML: string };
    expect(what.innerHTML).toContain('label="Device identifier');
    expect(what.innerHTML).toContain('label="Component name');
    for (const d of ["hostnamePattern", "ipPattern", "macPattern", "manufacturerPattern", "modelPattern", "ifNamePattern", "tunnelName", "mountPathPattern"]) {
      expect(what.innerHTML).toContain('value="d:' + d + '"');
    }
    // The clutter this UX replaced: a condition row renders NO always-visible
    // identifier/name inputs (they appear only as unlifted-leftover fallbacks).
    expect(doc.querySelector("#aw-trig-root .scr-row:not([data-filter-row]) .tgl-dim")).toBeFalsy();
  });

  it("folds a hostname filter row into the condition and saves the shipped wire shape", async () => {
    await openAtStep3("r-filter-hostname");
    (doc.querySelector("#aw-trig-root .tgl-threshold") as unknown as { value: string }).value = "90";
    const row = await addRow();
    await pickWhat(row, "d:hostnamePattern");
    const frow = lastRow();
    expect((frow as unknown as { getAttribute: (a: string) => string | null }).getAttribute("data-filter-row")).toBe("1");
    (frow.querySelector(".tgl-dim") as unknown as { value: string }).value = "CORE-SW";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    // One condition + one filter collapses to the legacy single trigger, the
    // filter riding as the dimensionFilter the engine already evaluates.
    expect(saved.trigger.type).toBe("asset_metric");
    expect(saved.trigger.metric).toBe("cpuPct");
    expect(saved.trigger.dimensionFilter).toEqual({ hostnamePattern: "CORE-SW" });
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("fills the list of a row re-rendered while its values were still loading", async () => {
    // The operator's report: the interface list sat on "Checking…" while they
    // typed and only appeared after they left the field. A response used to be
    // painted only onto the inputs that existed when the request went out, so a
    // row re-rendered in between kept its open list on "Checking…" until the
    // next `change` (leaving the field) re-asked.
    const win = g.window as InstanceType<typeof Window>;
    const automations = (g.api as { automations: Record<string, any> }).automations;
    const orig = automations.dimensionValues;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    automations.dimensionValues = async (body: unknown) => { calls++; await gate; return orig(body); };
    try {
      doc.body.innerHTML = "";
      savedPayloads.length = 0;
      toastErrors.length = 0;
      // A scope no other test uses, so the picker cache can't already hold it.
      await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
        ...BASE, id: "r-filter-loading", name: "loading",
        scope: { condition: { op: "and", children: [{ field: "assetType", operator: "equals", value: "firewall" }] } },
        trigger: { type: "asset_state", field: "ifOperStatus", operator: "==", value: "down", forDurationSec: 0, dimensionFilter: { ifNamePattern: "ATT EPLS" } },
      });
      for (let i = 0; i < 2; i++) {
        (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(calls).toBeGreaterThan(0);
      // The interface is the condition's integral dimension, so its box is on
      // the condition row itself. Re-render that row while the request is out.
      const before = doc.querySelector("#aw-trig-root .tgl-dim[data-dim='ifNamePattern']") as unknown as { closest: (s: string) => Element };
      expect(before).toBeTruthy();
      await pickWhat(before.closest(".scr-row"), "f:ifOperStatus");
      const input = Array.from(doc.querySelectorAll("#aw-trig-root .tgl-dim[data-dim='ifNamePattern']")).pop() as unknown as
        { value: string; dispatchEvent: (e: unknown) => void; closest: (s: string) => Element };
      input.dispatchEvent(new win.Event("focusin", { bubbles: true }));
      const combo = input.closest(".aw-combo");
      expect(combo.querySelector(".aw-suggest.open .aw-suggest-empty")!.textContent).toContain("Checking");
      release();
      await new Promise((r) => setTimeout(r, 20));
      expect(combo.querySelectorAll(".aw-suggest.open .aw-suggest-item").length).toBeGreaterThan(0);
      expect(toastErrors).toEqual([]);
    } finally {
      release();
      automations.dimensionValues = orig;
    }
  });

  it("folds interface-name + hostname rows into a state condition", async () => {
    await openAtStep3("r-filter-state");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:ifOperStatus");
    (doc.querySelector("#aw-trig-root .tgl-value") as unknown as { value: string }).value = "down";
    const r1 = await addRow();
    await pickWhat(r1, "d:ifNamePattern");
    (lastRow().querySelector(".tgl-dim") as unknown as { value: string }).value = "wan";
    const r2 = await addRow();
    await pickWhat(r2, "d:hostnamePattern");
    (lastRow().querySelector(".tgl-dim") as unknown as { value: string }).value = "CORE";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.type).toBe("asset_state");
    expect(saved.trigger.field).toBe("ifOperStatus");
    expect(saved.trigger.dimensionFilter).toEqual({ ifNamePattern: "wan", hostnamePattern: "CORE" });
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("offers the interface IP address as an equality-only condition with an address hint", async () => {
    // The SD-WAN case this field exists for: the loss condition is gated on the
    // overlay's underlay port actually having an address. An ordered comparator
    // over an address can only read false (compareValue), and "e.g. up / down"
    // is the wrong hint, so both come from the field's own fieldMeta.
    await openAtStep3("r-filter-ifip");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:ifIpAddress");
    const ops = Array.from(doc.querySelectorAll("#aw-trig-root .tgl-op option"))
      .map((el) => (el as unknown as { value: string }).value);
    expect(ops).toEqual(["==", "!="]);
    const box = doc.querySelector("#aw-trig-root .tgl-value") as unknown as { value: string; getAttribute: (a: string) => string | null };
    expect(box.getAttribute("placeholder")).toBe("e.g. 0.0.0.0");
    (doc.querySelector("#aw-trig-root .tgl-op") as unknown as { value: string }).value = "!=";
    box.value = "0.0.0.0";
    const r1 = await addRow();
    await pickWhat(r1, "d:ifNamePattern");
    (lastRow().querySelector(".tgl-dim") as unknown as { value: string }).value = "wan1";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.type).toBe("asset_state");
    expect(saved.trigger.field).toBe("ifIpAddress");
    expect(saved.trigger.operator).toBe("!=");
    expect(saved.trigger.value).toBe("0.0.0.0");
    expect(saved.trigger.dimensionFilter).toEqual({ ifNamePattern: "wan1" });
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("keeps the interface picker ON the Interface IP address row and saves what it names", async () => {
    // The interface is INTEGRAL to this field (fieldMeta.integralDimension):
    // the row compares ONE port's address, so the control that names the port
    // belongs on it. It shipped with the interface reachable only as a group
    // filter row, which left the condition row with nothing saying which
    // interface it meant.
    await openAtStep3("r-ifip-inline");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:ifIpAddress");
    const row = doc.querySelector("#aw-trig-root .scr-row:not([data-filter-row])") as unknown as Element;
    const ifBox = row.querySelector('.tgl-dim[data-dim="ifNamePattern"]') as unknown as
      { value: string; getAttribute: (a: string) => string | null };
    expect(ifBox).toBeTruthy();
    // Its hint asks which port rather than describing an optional narrowing.
    expect(ifBox.getAttribute("placeholder")).toContain("which interface");
    await openAtStep3("r-ifip-inline-save");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:ifIpAddress");
    (doc.querySelector("#aw-trig-root .tgl-op") as unknown as { value: string }).value = "!=";
    (doc.querySelector("#aw-trig-root .tgl-value") as unknown as { value: string }).value = "0.0.0.0";
    (doc.querySelector('#aw-trig-root .scr-row:not([data-filter-row]) .tgl-dim[data-dim="ifNamePattern"]') as unknown as { value: string }).value = "wan2";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.field).toBe("ifIpAddress");
    expect(saved.trigger.dimensionFilter).toEqual({ ifNamePattern: "wan2" });
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("puts the interface picker on the oper/admin/PoE status rows too, and leaves it optional", async () => {
    // The ask this shipped for: "Interface oper status == down" gave the
    // operator nowhere on the row to say WHICH interface — the only path was
    // "+ Condition → Component name → Interface name", two menu levels away
    // from the comparison it qualifies. Blank still means every monitored
    // interface, one alert each, so the box is a narrowing and never a
    // requirement.
    for (const field of ["ifOperStatus", "ifAdminStatus", "poeStatus"]) {
      await openAtStep3("r-" + field + "-inline");
      await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:" + field);
      const ifBox = doc.querySelector('#aw-trig-root .scr-row:not([data-filter-row]) .tgl-dim[data-dim="ifNamePattern"]') as unknown as
        { getAttribute: (a: string) => string | null };
      expect(ifBox, field).toBeTruthy();
      expect(ifBox.getAttribute("placeholder")).toContain("which interface");
    }

    // Naming one saves it as the leaf's own dimensionFilter — the same shape a
    // filter row compiles to, so stored rules of either origin stay readable.
    await openAtStep3("r-ifoper-inline-save");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:ifOperStatus");
    (doc.querySelector("#aw-trig-root .tgl-value") as unknown as { value: string }).value = "down";
    (doc.querySelector('#aw-trig-root .scr-row:not([data-filter-row]) .tgl-dim[data-dim="ifNamePattern"]') as unknown as { value: string }).value = "port3";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.field).toBe("ifOperStatus");
    expect(saved.trigger.dimensionFilter).toEqual({ ifNamePattern: "port3" });
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();

    // Left blank it saves nothing at all — not an empty pattern that would read
    // as a filter matching nothing.
    await openAtStep3("r-ifoper-blank-save");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:ifOperStatus");
    (doc.querySelector("#aw-trig-root .tgl-value") as unknown as { value: string }).value = "down";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const blank = savedPayloads[0]! as Record<string, any>;
    expect(blank.trigger.dimensionFilter?.ifNamePattern).toBeFalsy();
    expect(() => ruleInputSchema.parse(blank)).not.toThrow();
  });

  it("re-opens a stored Interface IP address rule with the interface on the row, not as a filter", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...BASE, id: "r-ifip-reopen", name: "stored ifIpAddress",
      trigger: { type: "asset_state", field: "ifIpAddress", operator: "!=", value: "0.0.0.0", forDurationSec: 0, dimensionFilter: { ifNamePattern: "wan1", hostnamePattern: "GATE-A" } },
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    // The integral dimension is invisible to the lift: the hostname rises into a
    // filter row, the interface stays where it was authored.
    const filterDims = Array.from(doc.querySelectorAll("#aw-trig-root .scr-row[data-filter-row] .tgl-dim"))
      .map((el) => (el as unknown as { getAttribute: (a: string) => string | null }).getAttribute("data-dim"));
    expect(filterDims).toEqual(["hostnamePattern"]);
    const inline = doc.querySelector('#aw-trig-root .scr-row:not([data-filter-row]) .tgl-dim[data-dim="ifNamePattern"]') as unknown as { value: string };
    expect(inline.value).toBe("wan1");
    // And an untouched save round-trips the stored shape either way.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.dimensionFilter).toEqual({ ifNamePattern: "wan1", hostnamePattern: "GATE-A" });
  });

  it("keeps the tunnel picker ON the IPsec tunnel status row and saves what it names", async () => {
    // A tunnel name is a phase-1 name, not a guessable port name, so "IPsec
    // tunnel status is down" shipped with no way to say WHICH tunnel from the
    // row — the only path was "+ Condition → Component name → IPsec tunnel
    // name". fieldMeta.integralDimension puts the scoped gates' own tunnel
    // names on the condition itself.
    await openAtStep3("r-ipsec-inline");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:ipsecStatus");
    const row = doc.querySelector("#aw-trig-root .scr-row:not([data-filter-row])") as unknown as Element;
    const tBox = row.querySelector('.tgl-dim[data-dim="tunnelName"]') as unknown as
      { value: string; getAttribute: (a: string) => string | null };
    expect(tBox).toBeTruthy();
    // The hint asks which tunnel and says what blank does, rather than
    // describing an optional narrowing the way the filter row's own does.
    expect(tBox.getAttribute("placeholder")).toContain("which IPsec tunnel");
    // It is a picker, not a bare text box: the values come from the draft's own
    // devices (DIM_PICKERS → POST /automations/dimension-values).
    expect(row.querySelector(".aw-combo-dim")).toBeTruthy();

    (doc.querySelector("#aw-trig-root .tgl-value") as unknown as { value: string }).value = "down";
    tBox.value = "to-hq";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.type).toBe("asset_state");
    expect(saved.trigger.field).toBe("ipsecStatus");
    expect(saved.trigger.dimensionFilter).toEqual({ tunnelName: "to-hq" });
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("saves an IPsec tunnel status rule with no tunnel named — blank is every pinned tunnel", async () => {
    // Blank must stay legal: the engine folds one reading per pinned tunnel, so
    // an unnamed rule is "any tunnel on these gates", one alert each. Making the
    // picker mandatory would break the rules already authored that way.
    await openAtStep3("r-ipsec-blank");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:ipsecStatus");
    (doc.querySelector("#aw-trig-root .tgl-value") as unknown as { value: string }).value = "down";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.field).toBe("ipsecStatus");
    expect(saved.trigger.dimensionFilter).toBeUndefined();
  });

  it("re-opens a stored IPsec tunnel status rule with the tunnel on the row, not as a filter", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...BASE, id: "r-ipsec-reopen", name: "stored ipsecStatus",
      trigger: { type: "asset_state", field: "ipsecStatus", operator: "==", value: "down", forDurationSec: 0, dimensionFilter: { tunnelName: "to-hq", hostnamePattern: "GATE-A" } },
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    // The integral dimension is invisible to the lift — including for a rule
    // authored through a filter row before this existed, which re-opens with the
    // tunnel on its condition instead of vanishing from the row.
    const filterDims = Array.from(doc.querySelectorAll("#aw-trig-root .scr-row[data-filter-row] .tgl-dim"))
      .map((el) => (el as unknown as { getAttribute: (a: string) => string | null }).getAttribute("data-dim"));
    expect(filterDims).toEqual(["hostnamePattern"]);
    const inline = doc.querySelector('#aw-trig-root .scr-row:not([data-filter-row]) .tgl-dim[data-dim="tunnelName"]') as unknown as { value: string };
    expect(inline.value).toBe("to-hq");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.dimensionFilter).toEqual({ tunnelName: "to-hq", hostnamePattern: "GATE-A" });
  });

  it("folds an SD-WAN rule-name row into the sdwan state condition", async () => {
    await openAtStep3("r-filter-sdwan");
    await pickWhat(doc.querySelector("#aw-trig-root .scr-row") as unknown as Element, "f:sdwanRuleStatus");
    (doc.querySelector("#aw-trig-root .tgl-value") as unknown as { value: string }).value = "down";
    const r1 = await addRow();
    await pickWhat(r1, "d:sdwanRulePattern");
    (lastRow().querySelector(".tgl-dim") as unknown as { value: string }).value = "Internet-Traffic";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.type).toBe("asset_state");
    expect(saved.trigger.field).toBe("sdwanRuleStatus");
    expect(saved.trigger.dimensionFilter).toEqual({ sdwanRulePattern: "Internet-Traffic" });
    expect(() => ruleInputSchema.parse(saved)).not.toThrow();
  });

  it("refuses an empty filter and a filter no condition in the group can take", async () => {
    await openAtStep3("r-filter-invalid");
    (doc.querySelector("#aw-trig-root .tgl-threshold") as unknown as { value: string }).value = "90";
    const row = await addRow();
    await pickWhat(row, "d:tunnelName");
    // Empty value first.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(savedPayloads).toHaveLength(0);
    expect(toastErrors.join(" ")).toContain("give it a value");
    // A value, but no condition that takes tunnelName (cpuPct doesn't).
    toastErrors.length = 0;
    (lastRow().querySelector(".tgl-dim") as unknown as { value: string }).value = "to-hq";
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(savedPayloads).toHaveLength(0);
    expect(toastErrors.join(" ")).toContain("no condition in its group can take it");
  });

  it("a stored trigger with a uniform dimensionFilter re-opens as filter rows", async () => {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      ...BASE, id: "r-filter-reopen", name: "stored filters",
      trigger: { type: "asset_state", field: "ifOperStatus", operator: "==", value: "down", forDurationSec: 0, dimensionFilter: { ifNamePattern: "port1", hostnamePattern: "SW-A" } },
    });
    for (let i = 0; i < 2; i++) {
      (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const filterRows = Array.from(doc.querySelectorAll("#aw-trig-root .scr-row[data-filter-row]"));
    // Only the hostname lifts. The interface is the leaf's INTEGRAL dimension
    // (fieldMeta.integralDimension), which the lift is blind to, so it renders
    // on the condition row where it says which port the comparison is about —
    // including on a rule authored as a filter row before the picker existed.
    expect(filterRows.length).toBe(1);
    const byDim = new Map(filterRows.map((r) => [
      (r.querySelector(".tgl-dim") as unknown as { getAttribute: (a: string) => string }).getAttribute("data-dim"),
      (r.querySelector(".tgl-dim") as unknown as { value: string }).value,
    ]));
    expect(byDim.get("hostnamePattern")).toBe("SW-A");
    const inlineIf = doc.querySelector('#aw-trig-root .scr-row:not([data-filter-row]) .tgl-dim[data-dim="ifNamePattern"]') as unknown as { value: string };
    expect(inlineIf.value).toBe("port1");
    // And an untouched save round-trips the exact stored shape.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const saved = savedPayloads[0]! as Record<string, any>;
    expect(saved.trigger.dimensionFilter).toEqual({ ifNamePattern: "port1", hostnamePattern: "SW-A" });
  });

  // ── Step 4: custom reset conditions on a single trigger ──────────────────
  // Unchecking "reset when the trigger is no longer true" used to leave only
  // timed/manual on a single-condition automation — the custom-condition builder
  // was composite-only. It is now offered everywhere a trigger has a continuous
  // condition, and SEEDED with the trigger inverted so the operator edits a real
  // starting position instead of filling in a blank row.
  describe("reset conditions", () => {
    /** The option the RENDERED markup marks selected — what a real browser would
     *  report as the select's value. happy-dom reports a neighbouring option, so
     *  reading `.value` here tests the DOM engine rather than the wizard. */
    const selectedOpt = (sel: string) =>
      (doc.querySelector(sel + " option[selected]") as unknown as { value: string } | null)?.value;

    /** Open the wizard on a stored rule and land on step 4 with the stored
     *  trigger intact.
     *
     *  The `fixSelects` call in the middle is load-bearing. Step 3 renders during
     *  open and its delegated handlers collect it, so the `<option selected>` bug
     *  rewrites the draft's TRIGGER before any assertion runs — a storageUsedPct
     *  rule arrives at step 4 as memPct — which is exactly the input the reset
     *  step branches on. The MARKUP is correct (built from the stored rule), so
     *  repairing step 3's selects and letting one input event re-run the panel's
     *  own collect restores the draft. */
    async function openOnStep4(rule: Record<string, unknown>): Promise<void> {
      const win = g.window as InstanceType<typeof Window>;
      doc.body.innerHTML = "";
      savedPayloads.length = 0;
      await (g.openAutomationWizard as (r: unknown) => Promise<void>)(rule);
      fixSelects(doc.querySelector("#aw-step-3")!);
      const anyInput = doc.querySelector("#aw-step-3 input") as unknown as { dispatchEvent: (e: unknown) => void } | null;
      if (anyInput) anyInput.dispatchEvent(new win.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      (doc.querySelector('.stepper-step[data-step="4"]') as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    }
    const metricRule = (extra: Record<string, unknown> = {}) => ({
      id: "r-reset",
      name: "CPU",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 90, forDurationSec: 0 },
      scope: { allAssets: true },
      reset: { mode: "auto" },
      cooldownSec: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }],
      ...extra,
    });
    const uncheckAuto = () => {
      const win = g.window as InstanceType<typeof Window>;
      const cb = doc.querySelector("#aw-reset-auto") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void };
      cb.checked = false;
      cb.dispatchEvent(new win.Event("change", { bubbles: true }));
    };

    it("offers custom conditions on a SINGLE metric trigger, seeded with the trigger inverted", async () => {
      await openOnStep4(metricRule());
      expect(toastErrors).toEqual([]);
      // The radio exists even while auto is checked (the whole custom block is
      // rendered hidden), and "condition" leads — so unchecking lands on it.
      const modes = Array.from(doc.querySelectorAll('#aw-reset-custom input[name="aw-reset-mode"]'))
        .map((r) => (r as unknown as { value: string }).value);
      expect(modes).toEqual(["condition", "timed", "manual"]);
      const condRadio = doc.querySelector('#aw-reset-custom input[name="aw-reset-mode"][value="condition"]') as unknown as { checked: boolean };
      expect(condRadio.checked).toBe(true);

      // The seed: ONE leaf, the trigger's own metric, comparator flipped, and the
      // same aggregation/window (a reset measured differently from the trigger
      // would be a different question).
      const leaves = doc.querySelectorAll("#aw-reset-root .scr-row");
      expect(leaves).toHaveLength(1);
      expect(selectedOpt("#aw-reset-root .tgl-what")).toBe("m:cpuPct");
      expect(selectedOpt("#aw-reset-root .tgl-op")).toBe("<"); // >= flipped
      expect((doc.querySelector("#aw-reset-root .tgl-threshold") as unknown as { value: string }).value).toBe("90");
      expect(selectedOpt("#aw-reset-root .tgl-agg")).toBe("avg");
      // The group operator flips too — De Morgan, so the one-leaf AND becomes OR.
      expect(selectedOpt("#aw-reset-root > .scg-group > div > .scg-op")).toBe("or");
    });

    it("saves the seeded tree as reset.mode=condition once auto is unchecked", async () => {
      await openOnStep4(metricRule());
      fixSelects(doc.querySelector("#aw-reset-root")!); // happy-dom select bug; the markup is correct
      uncheckAuto();
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(toastErrors).toEqual([]);
      const p = savedPayloads[0]! as Record<string, any>;
      expect(p.reset.mode).toBe("condition");
      expect(p.reset.condition.op).toBe("or"); // De Morgan on the one-leaf AND
      expect(p.reset.condition.children).toHaveLength(1);
      expect(p.reset.condition.children[0]).toMatchObject({ type: "asset_metric", metric: "cpuPct", operator: "<", threshold: 90 });
      // The reset leaf inherits the TRIGGER's measurement window — the reset step
      // has no window control, and an aggregated leaf with windowSec 0 used to be
      // refused with a message naming a field that isn't on the step.
      expect(p.reset.condition.children[0].aggregation).toBe("avg");
      expect(p.reset.condition.children[0].windowSec).toBe(300);
      // Round-trips through the real server schema — the composite-only refusal
      // is gone, and a single trigger's reset tree now validates.
      expect(() => ruleInputSchema.parse(p)).not.toThrow();
    });

    it("a stored reset condition is kept verbatim, not re-seeded from the trigger", async () => {
      // The seed is a starting position. Once the operator has edited it, a
      // re-render must not quietly put the trigger's own clause back.
      await openOnStep4(metricRule({
        reset: {
          mode: "condition",
          condition: { op: "and", children: [{ type: "asset_metric", metric: "cpuPct", operator: "<", threshold: 60, aggregation: "avg", windowSec: 300 }] },
          sustainSec: 600,
        },
      }));
      expect((doc.querySelector("#aw-reset-root .tgl-threshold") as unknown as { value: string }).value).toBe("60");
      // Counted in readings too: 600s at the stubbed 120s cadence = 5.
      expect((doc.querySelector("#aw-crs-sustain-min") as unknown as { value: string }).value).toBe("5");
      expect((doc.querySelector("#aw-reset-auto") as unknown as { checked: boolean }).checked).toBe(false);
    });

    it("says whether a reset condition clears one alert or the whole device's", async () => {
      // A per-mount automation raises one alert per mount, and the reset tree
      // resolves dimension-first — a condition on the same kind of component
      // clears that component's alert alone, one on anything device-wide clears
      // them together — so which an operator gets depends on what they put in
      // the tree. Said out loud, because nothing on the step shows it. This note
      // is also the promise business rule 32(b) had to make true in the engine.
      await openOnStep4(metricRule({
        trigger: { type: "asset_metric", metric: "storageUsedPct", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 80, forDurationSec: 0 },
      }));
      const cond = doc.querySelector('#aw-reset-custom .aw-reset-extra[data-mode="condition"]')!;
      expect(cond.textContent).toContain("alerts per storage mount");
      // A device-wide trigger has no such note to make.
      await openOnStep4(metricRule());
      const cond2 = doc.querySelector('#aw-reset-custom .aw-reset-extra[data-mode="condition"]')!;
      expect(cond2.textContent).not.toContain("alerts per");
    });

    it("an event trigger gets the counterpart-event reset plus timed/manual — never the condition builder", async () => {
      // Built by DRIVING the trigger step to "event" rather than by opening a
      // stored event rule: the option-before bug means step 3 renders its fields
      // for the wrong category during open, so `#tf-action` doesn't exist and the
      // panel's own collect throws instead of producing an event trigger. Picking
      // the category here re-renders the fields, which is the path a real
      // operator takes anyway.
      const win = g.window as InstanceType<typeof Window>;
      doc.body.innerHTML = "";
      savedPayloads.length = 0;
      await (g.openAutomationWizard as (r: unknown) => Promise<void>)(metricRule());
      const typeSel = doc.querySelector("#aw-trigger-type") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
      typeSel.value = "event";
      typeSel.dispatchEvent(new win.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      typeSel.value = "event"; // the re-render re-introduces the parse bug
      const action = doc.querySelector("#tf-action") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
      action.value = "integration.discover.*";
      action.dispatchEvent(new win.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      (doc.querySelector('.stepper-step[data-step="4"]') as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));

      // No "reset when the trigger is no longer true" checkbox at all, and no
      // condition builder — an instant has no condition to recover from. It
      // does get the counterpart EVENT, which is the recovery it has.
      expect(doc.querySelector("#aw-reset-auto")).toBeFalsy();
      expect(doc.querySelector("#aw-reset-root")).toBeFalsy();
      const modes = Array.from(doc.querySelectorAll('input[name="aw-reset-mode"]'))
        .map((r) => (r as unknown as { value: string }).value);
      expect(modes).toEqual(["event", "timed", "manual"]);
      expect(doc.querySelector("#aw-reset-ev-action")).toBeTruthy();
      // Re-notify cooldown is gone from the builder entirely (2026-08).
      expect(doc.querySelector("#aw-cooldown-min")).toBeFalsy();
    });

    it("offers no re-notify cooldown on any step, and clears a stored one on save", async () => {
      // The control was retired in 2026-08 and clearNotificationCooldowns
      // empties the column. A rule that somehow still carries one (an API
      // caller, or a restore from before the migration) must not keep it
      // invisibly: an edit through the builder writes null, so what governs
      // this automation is only ever what the wizard actually showed.
      await openOnStep4(metricRule({ cooldownSec: 900 }));
      expect(doc.querySelector("#aw-step-4 #aw-cooldown-min")).toBeFalsy();
      (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(doc.querySelector("#aw-step-5 #aw-cooldown-min")).toBeFalsy();
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(toastErrors).toEqual([]);
      expect((savedPayloads[0] as Record<string, any>).cooldownSec).toBeNull();
    });

    it("labels the repeat checkbox for what it repeats, without restating the fields below", async () => {
      // Two edits to this label, both removing a wrong answer. "until it's
      // handled" duplicated — less precisely — the "until Acknowledged /
      // Cleared only" select the checkbox reveals; "this notification" named
      // the alert, when what repeats is the notify ACTION the checkbox sits on.
      await openOnStep4(metricRule({}));
      (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
      const box = doc.querySelector("#aw-step-5 .aw-repeat .aw-repeat-on");
      expect(box).toBeTruthy();
      const label = (box as unknown as { parentElement: { textContent: string } }).parentElement.textContent.trim();
      expect(label).toBe("Repeat this action");
    });

    it("a NEW event automation whose action has a known counterpart starts on the event reset", async () => {
      // agent.disconnected → agent.connected: the reset an operator would have
      // to know Polaris's own verb to write. A four-hour timer was the old
      // default, and it cleared the alert whether or not the agent came back.
      const win = g.window as InstanceType<typeof Window>;
      doc.body.innerHTML = "";
      savedPayloads.length = 0;
      await (g.openAutomationWizard as (r?: unknown) => Promise<void>)();
      const nameEl = doc.querySelector("#aw-name") as unknown as { value: string; dispatchEvent: (e: unknown) => void } | null;
      if (nameEl) {
        nameEl.value = "Agent disconnected";
        nameEl.dispatchEvent(new win.Event("input", { bubbles: true }));
      }
      const typeSel = doc.querySelector("#aw-trigger-type") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
      typeSel.value = "event";
      typeSel.dispatchEvent(new win.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      const action = doc.querySelector("#tf-action") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
      action.value = "agent.disconnected";
      action.dispatchEvent(new win.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      // A new draft walks the stepper one step at a time (later steps are locked
      // until the ones before them validate), so this is Next, not a jump.
      const next = doc.querySelector("#aw-next") as unknown as { click: () => void };
      for (let i = 0; i < 3; i++) {
        next.click();
        await new Promise((r) => setTimeout(r, 20));
      }

      const picked = doc.querySelector('input[name="aw-reset-mode"][value="event"]') as unknown as { checked: boolean };
      expect(picked.checked).toBe(true);
      expect((doc.querySelector("#aw-reset-ev-action") as unknown as { value: string }).value).toBe("agent.connected");
      expect((doc.querySelector("#aw-reset-sentence") as unknown as { textContent: string }).textContent)
        .toContain("agent.connected");
    });
  });

  describe("down detection", () => {
    const downRule = (over: Record<string, unknown> = {}) => ({
      id: "r-down", name: "Asset down", description: null, enabled: true, severity: "critical",
      trigger: { type: "asset_state", field: "monitorStatus", operator: "==", value: "down", missedPolls: 3, forDurationSec: 0 },
      scope: { allAssets: true }, reset: { mode: "auto" }, cooldownSec: null, messageTemplate: "{asset} is down",
      actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }], escalation: null, severityBands: null, bandNotify: null,
      ...over,
    });

    async function openOnTrigger(rule: unknown) {
      doc.body.innerHTML = "";
      savedPayloads.length = 0;
      await (g.openAutomationWizard as (r: unknown) => Promise<void>)(rule);
      for (let i = 0; i < 2; i++) {
        (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
        await new Promise((r) => setTimeout(r, 20));
      }
    }

    /** The trigger's one time field — which on a sole down condition IS the
     *  missed-poll count (business rule 36), not a hold on top of it. */
    const durField = () => doc.querySelector("#tf-duration-min") as unknown as {
      value: string; getAttribute: (k: string) => string | null; dispatchEvent: (e: unknown) => void;
    };
    const durLabel = () => (doc.querySelector(".aw-dur label") as unknown as { textContent: string }).textContent;
    const typeInto = async (el: { value: string; dispatchEvent: (e: unknown) => void }, v: string) => {
      const w = g.window as InstanceType<typeof Window>;
      el.value = v;
      el.dispatchEvent(new w.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    };

    it("states the count ONCE — on the Sustained-for field, not on the condition row", async () => {
      await openOnTrigger(downRule());
      // The row's own box is gone: two boxes for one number is what this
      // replaced, and the second one was collected by nothing.
      expect(doc.querySelector(".tgl-misses")).toBeNull();
      const dur = durField();
      expect(dur.value).toBe("3");
      expect(dur.getAttribute("data-down-threshold")).toBe("1");
      expect(durLabel()).toContain("Sustained for (polls)");
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(savedPayloads).toHaveLength(1);
      expect((savedPayloads[0] as { trigger: { missedPolls: number } }).trigger.missedPolls).toBe(3);
      expect(() => ruleInputSchema.parse(savedPayloads[0])).not.toThrow();
    });

    it("never renders the poll-GROUP sustain box beside it", async () => {
      // The ratio/count-window hold used to leak onto a down automation: the
      // all-down branch returned before the code that hides it, so an inert
      // "Sustained for (poll groups)" box sat under the tree collecting a number
      // collectStep3 has never read. Poll groups belong to a windowed metric.
      await openOnTrigger(downRule());
      const sustain = doc.querySelector(".aw-ratio-sustain") as unknown as { style: { display: string } } | null;
      if (sustain) expect(sustain.style.display).toBe("none");
      const ceiling = doc.querySelector(".aw-ratio-ceiling") as unknown as { style: { display: string } } | null;
      if (ceiling) expect(ceiling.style.display).toBe("none");
      expect(doc.body.innerHTML).not.toContain("poll groups");
    });

    it("saves an edited count as the definition of down, with no hold stacked on top", async () => {
      await openOnTrigger(downRule());
      await typeInto(durField(), "7");
      // The PHRASING is pinned deterministically in automationSentences.test.ts
      // against the factory directly; here we only care that the edited number
      // reaches the payload — as the count, and only as the count.
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      const t = (savedPayloads[0] as { trigger: { missedPolls: number; forPolls?: number; forDurationSec?: number } }).trigger;
      expect(t.missedPolls).toBe(7);
      // A hold beside the count would wait out a state the count just defined —
      // the operator's 7 would quietly mean 14.
      expect(t.forPolls ?? 0).toBe(0);
      expect(t.forDurationSec ?? 0).toBe(0);
      expect(() => ruleInputSchema.parse(savedPayloads[0])).not.toThrow();
    });

    it("refuses to save a blank count rather than silently governing at the default", async () => {
      await openOnTrigger(downRule());
      await typeInto(durField(), "");
      toastErrors.length = 0;
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(savedPayloads).toHaveLength(0);
      expect(toastErrors.join(" ")).toMatch(/consecutive missed polls/i);
    });

    it("takes the job on the keystroke that makes the condition `down`", async () => {
      // Switching the value select is a `change`, which the panel's delegated
      // `input` listener never sees — so the tree's own onChange has to re-dress
      // the field. Before it did, the automation stated no count until the
      // operator happened to type somewhere else on the step.
      await openOnTrigger(downRule({
        trigger: { type: "asset_state", field: "monitorStatus", operator: "==", value: "warning", forDurationSec: 0 },
      }));
      expect(durField().getAttribute("data-down-threshold")).toBeNull();
      const w = g.window as InstanceType<typeof Window>;
      const val = doc.querySelector(".tgl-value") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
      val.value = "down";
      val.dispatchEvent(new w.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      const dur = durField();
      expect(dur.getAttribute("data-down-threshold")).toBe("1");
      expect(dur.value).toBe("3");
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      expect((savedPayloads[0] as { trigger: { missedPolls: number } }).trigger.missedPolls).toBe(3);
    });

    it("opens a stored count at the number the rule states, not at the default", async () => {
      await openOnTrigger(downRule({
        trigger: { type: "asset_state", field: "monitorStatus", operator: "==", value: "down", missedPolls: 10, forDurationSec: 0 },
      }));
      expect(durField().value).toBe("10");
    });

    it("gives the field back its ordinary hold job on a MULTI-condition trigger", async () => {
      // Authority lives on a bare trigger only — the probe loop cannot evaluate
      // a CPU reading on the way to deciding down, and the server rejects a
      // count inside a composite. So beside a second condition the same field is
      // a plain hold again, and the row says why.
      await openOnTrigger(downRule({
        trigger: {
          type: "composite", kind: "asset", op: "and", forDurationSec: 0,
          children: [
            { type: "asset_state", field: "monitorStatus", operator: "==", value: "down" },
            { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 90 },
          ],
        },
      }));
      expect(durField().getAttribute("data-down-threshold")).toBeNull();
      const why = doc.querySelector(".tgl-dd-multi") as unknown as { style: { display: string }; textContent: string } | null;
      expect(why).toBeTruthy();
      expect(why!.style.display).not.toBe("none");
      expect(why!.textContent).toMatch(/only condition/i);
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(savedPayloads).toHaveLength(1);
      const p = savedPayloads[0] as { trigger: { type: string; children?: { missedPolls?: number }[] } };
      expect(p.trigger.type).toBe("composite");
      (p.trigger.children || []).forEach((c) => expect(c.missedPolls).toBeUndefined());
      expect(() => ruleInputSchema.parse(p)).not.toThrow();
    });

    // ── Alerting while dependency-down (business rule 78) ────────────────
    // The "Dependency-Down Bypass" row lives on the Actions step, under the
    // In-app Alert card beside "Require Acknowledgement". It was offered on the
    // Trigger step too while the placement was undecided; the operator chose
    // the Actions step (2026-09-21), and the Trigger step must offer nothing.
    const depAw = () => doc.querySelector("#aw-dep-down") as unknown as { checked: boolean; dispatchEvent: (e: unknown) => void } | null;
    const tick = async (el: { checked: boolean; dispatchEvent: (e: unknown) => void }, on: boolean) => {
      const w = g.window as InstanceType<typeof Window>;
      el.checked = on;
      el.dispatchEvent(new w.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    };
    const gotoStep = async (n: number) => {
      (doc.querySelector('.stepper-step[data-step="' + n + '"]') as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    };
    const save = async () => {
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
    };
    type DepPayload = { trigger: { alertWhenDependencyDown?: boolean; type: string; children?: Record<string, unknown>[] } };

    it("offers the Dependency-Down Bypass row on the Actions step only, off by default", async () => {
      await openOnTrigger(downRule());
      // Nothing on the Trigger step.
      expect(doc.querySelector("#aw-step-3 .aw-dep-down")).toBeNull();
      expect(doc.querySelector("#tf-dep-down")).toBeNull();
      await gotoStep(5);
      const aw = depAw();
      expect(aw).toBeTruthy();
      expect(aw!.checked).toBe(false);
      const row = doc.querySelector("#aw-step-5 .aw-dep-down")!;
      expect(row.textContent).toContain("Dependency-Down Bypass");
      // It sits in the base severity section, right after the ack row and
      // before the Trigger Action card.
      const baseSec = (doc.querySelector("#aw-actions") as unknown as { closest: (s: string) => Element }).closest(".form-group");
      const kids = Array.from(baseSec.children).map((c) => c.className);
      expect(kids[0]).toContain("aw-followup");
      expect(kids[1]).toContain("aw-dep-down");
      expect(kids[2]).toContain("aw5-card");
      // Off posts NO key — an untouched automation's payload is byte-identical.
      await save();
      expect((savedPayloads[0] as DepPayload).trigger.alertWhenDependencyDown).toBeUndefined();
    });

    it("ticking the row saves the key, and the trigger sentence and review say so", async () => {
      await openOnTrigger(downRule());
      toastErrors.length = 0; // an earlier case in this block leaves its refusal toast behind
      await gotoStep(5);
      await tick(depAw()!, true);
      await gotoStep(7);
      expect(doc.querySelector("#aw-step-7")!.innerHTML).toContain("dependency-down");
      expect(doc.querySelector("#aw-step-7")!.innerHTML).toContain("naming the upstream device");
      await save();
      expect(toastErrors).toEqual([]);
      const p = savedPayloads[0] as DepPayload;
      expect(p.trigger.alertWhenDependencyDown).toBe(true);
      expect(() => ruleInputSchema.parse(p)).not.toThrow();
    });

    it("opens a stored toggle checked, and keeps it through a save from step 1", async () => {
      await openOnTrigger(downRule({
        trigger: { type: "asset_state", field: "monitorStatus", operator: "==", value: "down", missedPolls: 3, forDurationSec: 0, alertWhenDependencyDown: true },
      }));
      await gotoStep(5);
      expect(depAw()!.checked).toBe(true);
      await gotoStep(1);
      await save();
      expect((savedPayloads[0] as DepPayload).trigger.alertWhenDependencyDown).toBe(true);
    });

    it("un-ticking a stored toggle strips the key", async () => {
      await openOnTrigger(downRule({
        trigger: { type: "asset_state", field: "monitorStatus", operator: "==", value: "down", missedPolls: 3, forDurationSec: 0, alertWhenDependencyDown: true },
      }));
      await gotoStep(5);
      await tick(depAw()!, false);
      await save();
      expect((savedPayloads[0] as DepPayload).trigger.alertWhenDependencyDown).toBeUndefined();
    });

    it("a multi-condition trigger has no row, and a stored key is stripped from the composite", async () => {
      await openOnTrigger(downRule({
        trigger: {
          type: "composite", kind: "asset", op: "and", forDurationSec: 0,
          children: [
            { type: "asset_state", field: "monitorStatus", operator: "==", value: "down", alertWhenDependencyDown: true },
            { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">", threshold: 90 },
          ],
        },
      }));
      await gotoStep(5);
      expect(depAw()).toBeNull();
      await save();
      const p = savedPayloads[0] as DepPayload;
      expect(p.trigger.type).toBe("composite");
      (p.trigger.children || []).forEach((c) => expect(c.alertWhenDependencyDown).toBeUndefined());
      expect(() => ruleInputSchema.parse(p)).not.toThrow();
    });

    it("renders no row for an automation that is not about being down", async () => {
      await openOnTrigger(downRule({
        trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90 },
      }));
      await gotoStep(5);
      expect(depAw()).toBeNull();
      expect(doc.querySelector("#aw-step-5 .aw-dep-down")).toBeNull();
    });
  });
});


// ─── Export / import / view code ────────────────────────────────────────────

describe("automation export / import / view code", () => {
  /** A complete stored automation. Opening in EDIT mode unlocks every step
   *  (visited = 6), which is what makes the Summary step reachable in one jump —
   *  a from-scratch draft has to be walked through Next, and exporting an
   *  automation that already exists is the realistic case anyway. */
  function storedRule(over?: Record<string, unknown>) {
    return {
      id: "r-export",
      name: "Exportable",
      description: null,
      enabled: true,
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 80, forDurationSec: 0 },
      scope: { allAssets: true },
      reset: { mode: "manual" },
      actions: [{ type: "event" }, { type: "notify", channelId: "c1", recipientUserIds: ["u1"] }],
      cooldownSec: null,
      messageTemplate: null,
      requireAckNote: false,
      ...(over || {}),
    };
  }

  /** Open on the Summary step. */
  async function openToSummary(existing?: unknown, opts?: unknown) {
    await (g.openAutomationWizard as (r: unknown, o?: unknown) => Promise<void>)(existing || storedRule(), opts);
    (doc.querySelector('.stepper-step[data-step="7"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 60));
  }

  beforeEach(() => {
    downloads.length = 0;
    savedPayloads.length = 0;
    // toastErrors accumulates across the whole file; these tests assert on it.
    toastErrors.length = 0;
    // buildOverlay removes its node on transitionend with a 400 ms fallback, so
    // a dialog closed by the previous test is still in the document — and a
    // plain querySelector would find that stale one instead of the live dialog.
    doc.querySelectorAll(".modal-overlay").forEach((n) => n.remove());
  });

  /** The live stacked dialog: always the LAST overlay in the document. */
  function inCode(sel: string): unknown {
    const all = doc.querySelectorAll(".modal-overlay " + sel);
    return all.length ? all[all.length - 1] : null;
  }

  it("step 1 offers Import when creating, and never when editing", async () => {
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(null);
    expect(toastErrors).toEqual([]);
    expect(doc.querySelector("#aw-import-btn")).toBeTruthy();
    expect(doc.querySelector("#aw-import-input")).toBeTruthy();

    // Editing an existing automation must NOT offer to replace it wholesale.
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)({
      id: "r1",
      name: "Existing",
      severity: "warning",
      trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 80, forDurationSec: 0 },
      scope: { allAssets: true },
      reset: { mode: "manual" },
      actions: [{ type: "event" }],
    });
    expect(doc.querySelector("#aw-import-btn")).toBeFalsy();
  });

  it("step 6 offers Export and View code", async () => {
    await openToSummary();
    expect(toastErrors).toEqual([]);
    expect(doc.querySelector("#aw-export")).toBeTruthy();
    expect(doc.querySelector("#aw-view-code")).toBeTruthy();
  });

  it("Export downloads a dependency-led file named after the automation, carrying no channel id", async () => {
    await openToSummary();
    (doc.querySelector("#aw-export") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));

    expect(downloads.length).toBe(1);
    expect(downloads[0]!.filename).toBe("Exportable.automation.json");
    const file = downloads[0]!.obj as Record<string, unknown>;
    // Dependencies come FIRST so they are what a human sees on opening the file.
    expect(Object.keys(file).indexOf("dependencies")).toBeLessThan(Object.keys(file).indexOf("rule"));
    expect(file.polarisAutomation).toBe(1);
    const rule = file.rule as Record<string, unknown>;
    expect(rule.name).toBe("Exportable");
    // No delivery wiring; an explicit empty list (rule 146: no Event action).
    expect(rule.actions).toEqual([]);
    expect(rule.enabled).toBeUndefined();
    expect(JSON.stringify(file)).not.toContain('"c1"'); // the harness's channel id
  });

  it("View code shows the full stored body and can save it back through the one save path", async () => {
    await openToSummary();
    (doc.querySelector("#aw-view-code") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));

    const ta = inCode("#aw-code-text") as unknown as { value: string } | null;
    expect(ta).toBeTruthy();
    const shown = JSON.parse(ta!.value) as Record<string, unknown>;
    // Full fidelity, unlike the export: `enabled` is present ...
    expect(shown.enabled).toBe(true);
    // ... and the legacy mirror is NOT, or deleting `actions` here would let the
    // server silently rebuild them from `targets`.
    expect(shown.targets).toBeUndefined();
    expect(shown.clearBehavior).toBeUndefined();

    // An edit that removes nothing destructive saves straight through. It must
    // NOT be treated as "no change" just because the destructive-field diff is
    // empty — that would silently discard the operator's edit.
    ta!.value = JSON.stringify({ ...shown, messageTemplate: "edited" });
    (inCode("#aw-code-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 40));
    expect(savedPayloads.length).toBe(1);
    expect(savedPayloads[0]!.messageTemplate).toBe("edited");
    // Editing an existing automation keeps its delivery wiring — the code view
    // is full fidelity, unlike an export.
    expect(JSON.stringify(savedPayloads[0]!.actions)).toContain("c1");
  });

  it("View code offers Export, and it writes the PORTABLE file, not what is on screen", async () => {
    await openToSummary();
    (doc.querySelector("#aw-view-code") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));

    const ta = inCode("#aw-code-text") as unknown as { value: string };
    // The code view is full fidelity, so the channel id IS on screen ...
    expect(ta.value).toContain("c1");

    (inCode("#aw-code-export") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));

    expect(downloads.length).toBe(1);
    expect(downloads[0]!.filename).toBe("Exportable.automation.json");
    const file = downloads[0]!.obj as Record<string, unknown>;
    expect(file.polarisAutomation).toBe(1);
    // ... and the file it wrote is stripped anyway, or an export taken from here
    // would carry delivery wiring into a ticket.
    expect(JSON.stringify(file)).not.toContain('"c1"');
    // Saving is a separate button: exporting must not touch the automation.
    expect(savedPayloads.length).toBe(0);
    expect(toastErrors).toEqual([]);
  });

  it("Export carries the operator's unsaved edit, and refuses invalid JSON in place", async () => {
    await openToSummary();
    (doc.querySelector("#aw-view-code") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));

    const ta = inCode("#aw-code-text") as unknown as { value: string };
    const shown = JSON.parse(ta.value) as Record<string, unknown>;
    ta.value = JSON.stringify({ ...shown, name: "Renamed in the editor" });
    (inCode("#aw-code-export") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));

    expect(downloads.length).toBe(1);
    expect(downloads[0]!.filename).toBe("Renamed in the editor.automation.json");
    expect(((downloads[0]!.obj as Record<string, unknown>).rule as Record<string, unknown>).name)
      .toBe("Renamed in the editor");

    // An unparseable edit exports nothing: a file built off the last good body
    // would be indistinguishable from one built off the edit.
    ta.value = "{ not json";
    (inCode("#aw-code-export") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(downloads.length).toBe(1);
    const err = inCode("#aw-code-err") as unknown as { textContent: string; style: { display: string } };
    expect(err.style.display).toBe("");
    expect(err.textContent).toMatch(/Invalid JSON/);
  });

  it("saving an unchanged body just closes, and a destructive edit needs a confirm", async () => {
    await openToSummary();
    (doc.querySelector("#aw-view-code") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    const ta = inCode("#aw-code-text") as unknown as { value: string };
    const shown = JSON.parse(ta.value) as Record<string, unknown>;

    // Untouched: nothing to save.
    (inCode("#aw-code-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(savedPayloads.length).toBe(0);

    // Deleting the action list is destructive, so it must be confirmed —
    // showConfirm is stubbed false here, so nothing saves.
    (doc.querySelector("#aw-view-code") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    const gutted: Record<string, unknown> = { ...shown };
    delete gutted.actions;
    (inCode("#aw-code-text") as { value: string }).value = JSON.stringify(gutted);
    (inCode("#aw-code-save") as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 40));
    expect(savedPayloads.length).toBe(0);
  });

  it("View code refuses invalid JSON in place instead of losing the edit", async () => {
    await openToSummary();
    (doc.querySelector("#aw-view-code") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    const ta = inCode("#aw-code-text") as unknown as { value: string };
    ta.value = "{ not json";
    (inCode("#aw-code-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));

    const err = inCode("#aw-code-err") as unknown as { textContent: string; style: { display: string } };
    expect(err.style.display).toBe("");
    expect(err.textContent).toMatch(/Invalid JSON/);
    // The textarea still holds the operator's text.
    expect((inCode("#aw-code-text") as unknown as { value: string }).value).toBe("{ not json");
    expect(savedPayloads.length).toBe(0);
  });

  it("an imported automation opens in import mode: name from the filename, created disabled", async () => {
    const P = (g.window as unknown as { PolarisAutomationPortability: Record<string, unknown> }).PolarisAutomationPortability;
    const parse = P.parseImportFile as (t: string, f: string, tt?: string[]) => Record<string, unknown>;
    const fileText = JSON.stringify({
      polarisAutomation: 1,
      dependencies: [
        { kind: "deliveryChannel", name: "NOC email" },     // the harness HAS this one
        { kind: "deliveryChannel", name: "Teams NetOps" },  // and not this one
      ],
      rule: {
        name: "name in the body is ignored",
        severity: "serious",
        trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 77, forDurationSec: 0 },
        scope: { allAssets: true },
        reset: { mode: "manual" },
        actions: [{ type: "event" }],
      },
    });
    const parsed = parse(fileText, "Imported rule.automation.json", ["asset_metric", "event"]);

    await (g.openAutomationWizard as (r: unknown, o?: unknown) => Promise<void>)(parsed.rule, {
      import: true,
      name: parsed.name,
      importInfo: {
        dependencies: parsed.dependencies,
        needsDevices: parsed.needsDevices,
        blankedDimensions: parsed.blankedDimensions,
        problems: parsed.problems,
      },
    });
    expect(toastErrors).toEqual([]);

    // The filename wins over the name in the body.
    expect((doc.querySelector("#aw-name") as unknown as { value: string }).value).toBe("Imported rule");
    // The banner says it lands disabled, and splits present from missing.
    const note = doc.querySelector("#aw-step-1 .aw-clone-note") as unknown as { textContent: string };
    expect(note).toBeTruthy();
    expect(note.textContent).toMatch(/disabled/);
    expect(note.textContent).toMatch(/NOC email/);
    expect(note.textContent).toMatch(/not in this install/);
    expect(note.textContent).toMatch(/Teams NetOps/);
    // Actions always needs review — an import never carries delivery wiring.
    expect(note.textContent).toMatch(/Actions/);

    // It saves as a CREATE, disabled, whatever the file said.
    (doc.querySelector('.stepper-step[data-step="7"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 40));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 40));
    expect(savedPayloads.length).toBe(1);
    expect(savedPayloads[0]!.enabled).toBe(false);
    expect(savedPayloads[0]!.name).toBe("Imported rule");
  });

  it("refuses to save a state-probe trigger whose probe was blanked (it would watch every probe)", async () => {
    await (g.openAutomationWizard as (r: unknown, o?: unknown) => Promise<void>)(
      {
        name: "Probe rule",
        severity: "warning",
        trigger: {
          type: "asset_metric",
          metric: "customStateValue",
          aggregation: "latest",
          windowSec: 0,
          operator: "==",
          threshold: 1,
          forDurationSec: 0,
          dimensionFilter: {}, // the probe id did not survive the export
        },
        scope: { allAssets: true },
        reset: { mode: "manual" },
        actions: [{ type: "event" }],
      },
      { import: true, name: "Probe rule", importInfo: { dependencies: [], blankedDimensions: ["stateProbeId"] } },
    );
    toastErrors.length = 0;
    (doc.querySelector('.stepper-step[data-step="7"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 40));
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 40));

    expect(savedPayloads.length).toBe(0);
    expect(toastErrors.join(" ")).toMatch(/state probe/i);
  });
});

describe("dynamic recipient typeahead", () => {
  const notifyRule = {
    id: "r-recip",
    name: "CPU",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 90, forDurationSec: 0 },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    cooldownSec: null,
    actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }],
  };

  /** Open on the stored rule and land on the actions step. */
  async function openOnStep5(): Promise<void> {
    doc.body.innerHTML = "";
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(JSON.parse(JSON.stringify(notifyRule)));
    await new Promise((r) => setTimeout(r, 20));
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
  }

  /** Type into one recipient box and read back what it offered. */
  function suggestionsFor(field: string, typed: string): string[] {
    const win = g.window as InstanceType<typeof Window>;
    const box = doc.querySelector('#aw-step-5 .na-recip-box[data-field="' + field + '"]')!;
    const input = box.querySelector(".na-recip-input") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    input.value = typed;
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    return Array.from(box.querySelectorAll(".aw-suggest.open .aw-suggest-item")).map((el) => el.textContent || "");
  }

  it("offers the dynamic recipients for a straight-apostrophe \"asset's\"", async () => {
    await openOnStep5();
    expect(toastErrors).toEqual([]);
    // The entries are written with a typographic apostrophe; nobody types one,
    // so this is the fold that decides whether the feature is findable at all.
    const hits = suggestionsFor("to", "asset's");
    expect(hits.join(" | ")).toContain("Asset’s Responsible Contacts");
    expect(hits.join(" | ")).toContain("Asset’s Region Users");
    // Badged as what they are, not as their raw source name.
    expect(hits.every((h) => h.includes("dynamic"))).toBe(true);
    // No level entries: the stubbed catalogue reports no nesting, and on a flat
    // one "L1 Region Users" is a synonym for the entry above it.
    expect(hits.join(" | ")).not.toContain("L1 Region Users");
  });

  it("picking one adds the same pill the address-book picker would", async () => {
    await openOnStep5();
    suggestionsFor("to", "responsible");
    const box = doc.querySelector('#aw-step-5 .na-recip-box[data-field="to"]')!;
    const item = box.querySelector(".aw-suggest.open .aw-suggest-item") as unknown as { getAttribute: (a: string) => string };
    expect(item).toBeTruthy();
    // mousedown is what commits — the click never lands, since blur closes the list.
    const win = g.window as InstanceType<typeof Window>;
    (item as unknown as { dispatchEvent: (e: unknown) => void })
      .dispatchEvent(new win.Event("mousedown", { bubbles: true }));
    const pill = box.querySelector('.tag-chip[data-kind="assetContacts"]')!;
    expect(pill).toBeTruthy();
    expect(pill.getAttribute("data-value")).toBe("1");
    expect(pill.getAttribute("data-label")).toBe("Asset’s Responsible Contacts");
  });

  it("does not offer them in Cc, where they would send to nobody", async () => {
    await openOnStep5();
    expect(suggestionsFor("cc", "asset's")).toEqual([]);
    expect(doc.querySelector('#aw-step-5 .na-recip-box[data-field="cc"] .aw-suggest-empty')).toBeTruthy();
  });
});

describe("web push recipients", () => {
  const pushRule = {
    id: "r-push",
    name: "CPU",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 90, forDurationSec: 0 },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    cooldownSec: null,
    // A STORED action, so the two broadcast toggles reflect what was saved
    // rather than defaulting to checked the way a new one does.
    actions: [{ type: "notify", channelId: "c2", recipientUserIds: ["u1", "u2"], recipientDeviceRegion: true }],
  };

  async function openPushStep5(): Promise<Element> {
    doc.body.innerHTML = "";
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(JSON.parse(JSON.stringify(pushRule)));
    await new Promise((r) => setTimeout(r, 20));
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    return doc.querySelector("#aw-step-5 .aw-action .aw-action-fields")!;
  }

  it("mirrors the email field: one To box of pills, no Cc/Bcc, no account multi-select", async () => {
    const fields = await openPushStep5();
    expect(toastErrors).toEqual([]);
    expect(fields.querySelector('.na-recip-box[data-field="to"]')).toBeTruthy();
    expect(fields.querySelector('.na-recip-box[data-field="cc"]')).toBeFalsy();
    expect(fields.querySelector('.na-recip-box[data-field="bcc"]')).toBeFalsy();
    // The controls the pill field replaced are gone, including the separate
    // device-region checkbox — it is a pill now, like everywhere else.
    expect(fields.querySelector(".na-users")).toBeFalsy();
    expect(fields.querySelector(".na-role-picker")).toBeFalsy();
    expect(fields.querySelector(".na-region-picker")).toBeFalsy();
    expect(fields.querySelector(".na-device-region")).toBeFalsy();
    // Stored recipients round-trip into pills, dynamic entry included.
    const box = fields.querySelector('.na-recip-box[data-field="to"]')!;
    expect(box.getAttribute("data-mode")).toBe("push");
    const kinds = Array.from(box.querySelectorAll(":scope > .tag-chip")).map((el) => el.getAttribute("data-kind"));
    expect(kinds).toEqual(["deviceRegion", "user", "user"]);
    // ...and the Address book button comes with it: the picker is where the
    // per-user device counts live.
    expect(fields.querySelector(".na-book")).toBeTruthy();
    // The broadcast toggles survive — they are capabilities no pill can express.
    expect(fields.querySelector(".na-all-users")).toBeTruthy();
    expect(fields.querySelector(".na-all-regions")).toBeTruthy();
  });

  it("names the users who would receive nothing", async () => {
    const fields = await openPushStep5();
    // u2 has no enrolled browser; picking them is not the same as reaching them.
    expect(fields.querySelector(".na-push-warn")!.textContent).toContain("Quiet");
    expect(fields.querySelector(".na-push-warn")!.textContent).toContain("1 of 2");
  });

  it("refuses a typed address — push reaches an account, not a mailbox", async () => {
    const fields = await openPushStep5();
    const win = g.window as InstanceType<typeof Window>;
    const box = fields.querySelector('.na-recip-box[data-field="to"]')!;
    const input = box.querySelector(".na-recip-input") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    input.value = "someone@example.invalid";
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(box.querySelector('.tag-chip[data-kind="address"]')).toBeFalsy();
    expect(toastErrors.join(" ")).toMatch(/Polaris account/i);
  });

  it("hands the address book the action's pills and takes off the ones it unticks", async () => {
    const fields = await openPushStep5();
    const w = g.window as unknown as Record<string, unknown>;
    const prior = w.PolarisAddressBook;
    let seen: { current?: { kind: string; value: string; field: string }[] } | null = null;
    w.PolarisAddressBook = {
      openPicker: async (o: typeof seen) => {
        seen = o;
        return { field: "to", entries: [], removed: [{ kind: "user", value: "u2", label: "", field: "to" }] };
      },
    };
    try {
      (fields.querySelector(".na-book") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      w.PolarisAddressBook = prior;
    }
    expect(seen!.current!.map((p) => p.kind + ":" + p.value + "@" + p.field))
      .toEqual(["deviceRegion:1@to", "user:u1@to", "user:u2@to"]);
    const box = fields.querySelector('.na-recip-box[data-field="to"]')!;
    const left = Array.from(box.querySelectorAll(":scope > .tag-chip")).map((el) => el.getAttribute("data-value"));
    expect(left).toEqual(["1", "u1"]);
  });

  it("offers no Responsible Contacts entry, which has no subscription behind it", async () => {
    const fields = await openPushStep5();
    const win = g.window as InstanceType<typeof Window>;
    const box = fields.querySelector('.na-recip-box[data-field="to"]')!;
    const input = box.querySelector(".na-recip-input") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    input.value = "asset's";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    const hits = Array.from(box.querySelectorAll(".aw-suggest.open .aw-suggest-item")).map((el) => el.textContent || "");
    expect(hits.join(" | ")).toContain("Asset’s Region Users");
    expect(hits.join(" | ")).not.toContain("Responsible Contacts");
  });
});

describe("multi-channel notify + the user-preference filter", () => {
  // The stub catalogue carries exactly one of each method: c1 (smtp) and
  // c2 (web_push) — which is what makes "does this group offer both?"
  // testable by ticking one box.
  const rule = {
    id: "r-multi",
    name: "CPU",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 90, forDurationSec: 0 },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    cooldownSec: null,
    actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }],
  };

  async function openStep5(): Promise<Element> {
    doc.body.innerHTML = "";
    toastErrors.length = 0;
    savedPayloads.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(JSON.parse(JSON.stringify(rule)));
    await new Promise((r) => setTimeout(r, 20));
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
    return doc.querySelector("#aw-step-5 .aw-action .aw-action-fields")!;
  }

  function tick(fields: Element, id: string, on: boolean) {
    const win = g.window as InstanceType<typeof Window>;
    const cb = fields.querySelector(`.na-chan[value="${id}"]`) as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    cb.checked = on;
    cb.dispatchEvent(new win.Event("change", { bubbles: true }));
  }

  it("offers channels as a checklist, with the stored one ticked", async () => {
    const fields = await openStep5();
    expect(toastErrors).toEqual([]);
    // The single-select is gone — an action delivers through a SET of channels.
    expect(fields.querySelector(".na-channel")).toBeFalsy();
    const boxes = Array.from(fields.querySelectorAll(".na-chan")) as unknown as { value: string; checked: boolean }[];
    expect(boxes.map((b) => b.value)).toEqual(["c1", "c2"]);
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
  });

  it("grays the preference checkbox while the group offers only one method", async () => {
    const fields = await openStep5();
    // Email alone: honouring a push-preferring recipient's choice here would
    // remove them from the alert rather than route it (business rule 39).
    const cb = fields.querySelector(".na-pref-enable") as unknown as { disabled: boolean };
    expect(cb.disabled).toBe(true);
    expect(fields.querySelector(".na-pref-hint")!.textContent)
      .toMatch(/once this list offers both an email and a push channel/i);
  });

  it("enables it the moment the same action picks up a push channel", async () => {
    const fields = await openStep5();
    tick(fields, "c2", true);
    await new Promise((r) => setTimeout(r, 10));
    const cb = fields.querySelector(".na-pref-enable") as unknown as { disabled: boolean };
    expect(cb.disabled).toBe(false);
    // A mixed action renders the union: email's Cc/Bcc AND push's broadcast
    // toggles, off one shared To list.
    expect(fields.querySelector('.na-recip-box[data-field="cc"]')).toBeTruthy();
    expect(fields.querySelector('.na-recip-box[data-field="bcc"]')).toBeTruthy();
    expect(fields.querySelector(".na-all-users")).toBeTruthy();
    // The To box stays permissive: an email channel can still carry an address.
    expect(fields.querySelector('.na-recip-box[data-field="to"]')!.getAttribute("data-mode")).toBe("email");
  });

  it("saves channelIds with the primary first, and the flag once it is enabled", async () => {
    const fields = await openStep5();
    tick(fields, "c2", true);
    await new Promise((r) => setTimeout(r, 10));
    const win = g.window as InstanceType<typeof Window>;
    const pref = fields.querySelector(".na-pref-enable") as unknown as
      { checked: boolean; dispatchEvent: (e: unknown) => void };
    pref.checked = true;
    pref.dispatchEvent(new win.Event("change", { bubbles: true }));
    // "All Users" defaults on for a NEW push action; this one is stored, so it
    // is off and the To list still answers for both halves.
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const p = savedPayloads[0]! as Record<string, any>;
    const a = p.actions[0];
    expect(a.channelIds).toEqual(["c1", "c2"]);
    // channelId is the lossless single-channel mirror — the server refuses a
    // payload where it is not channelIds[0].
    expect(a.channelId).toBe("c1");
    expect(a.respectUserPreference).toBe(true);
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("never saves the flag from a disabled checkbox", async () => {
    const fields = await openStep5();
    tick(fields, "c2", true);
    await new Promise((r) => setTimeout(r, 10));
    const win = g.window as InstanceType<typeof Window>;
    const pref = fields.querySelector(".na-pref-enable") as unknown as
      { checked: boolean; disabled: boolean; dispatchEvent: (e: unknown) => void };
    pref.checked = true;
    pref.dispatchEvent(new win.Event("change", { bubbles: true }));
    // Take the push channel away again: the group is single-method once more,
    // so the ticked-but-inert box must not persist — it would resurface on the
    // next edit as a setting that does nothing.
    tick(fields, "c2", false);
    await new Promise((r) => setTimeout(r, 10));
    expect(pref.disabled).toBe(true);
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    expect(toastErrors).toEqual([]);
    const a = (savedPayloads[0]! as Record<string, any>).actions[0];
    expect(a.respectUserPreference).toBeUndefined();
    expect(a.channelIds).toBeUndefined();
    expect(a.channelId).toBe("c1");
  });
});

/**
 * The event trigger's detail conditions — the `detailsMatch` rows that make an
 * automation directional.
 *
 * The seeded capacity and platform-lifecycle rules fire on `direction =
 * escalated` so a recovery doesn't raise a second alert. That condition was
 * stored, and matched by the engine, and rendered by nothing: the trigger step
 * neither showed it nor collected it, so visiting step 3 on one of those rules
 * and saving silently dropped it — and the rule started alerting on the way
 * back down as well as the way up.
 */
describe("event trigger: detail conditions", () => {
  const eventRule = (detailsMatch?: Record<string, unknown>) => ({
    id: "r-cap",
    name: "Capacity severity escalated",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "event", actionPattern: "capacity.severity_changed", ...(detailsMatch ? { detailsMatch } : {}) },
    scope: {},
    reset: { mode: "event", resetEvent: { actionPattern: "capacity.severity_recovered", resourceType: null } },
    cooldownSec: 600,
    messageTemplate: "{value}",
  });

  /** Open in edit mode and land on the trigger step, where the fields render. */
  async function openStep3(rule: Record<string, unknown>): Promise<void> {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(rule);
    (doc.querySelector('.stepper-step[data-step="3"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
  }
  const save = async (): Promise<Record<string, any>> => {
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    return savedPayloads[0] as Record<string, any>;
  };

  it("renders a stored condition as an editable row and survives a save", async () => {
    await openStep3(eventRule({ direction: "escalated" }));
    expect(toastErrors).toEqual([]);
    const rows = doc.querySelectorAll("#aw-step-3 .tf-drow");
    expect(rows.length).toBe(1);
    expect((rows[0]!.querySelector(".tf-dkey") as unknown as { value: string }).value).toBe("direction");
    expect((rows[0]!.querySelector(".tf-dval") as unknown as { value: string }).value).toBe("escalated");
    const p = await save();
    expect(toastErrors).toEqual([]);
    expect(p.trigger.detailsMatch).toEqual({ direction: "escalated" });
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("adds a condition, and removing the last one clears the field entirely", async () => {
    await openStep3(eventRule());
    expect(doc.querySelectorAll("#aw-step-3 .tf-drow").length).toBe(0);
    (doc.querySelector("#aw-step-3 .tf-add-detail") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const win = g.window as InstanceType<typeof Window>;
    const row = doc.querySelector("#aw-step-3 .tf-drow")!;
    const key = row.querySelector(".tf-dkey") as unknown as { value: string };
    const val = row.querySelector(".tf-dval") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    key.value = "to";
    val.value = "critical";
    val.dispatchEvent(new win.Event("input", { bubbles: true }));
    expect((await save()).trigger.detailsMatch).toEqual({ to: "critical" });

    await openStep3(eventRule({ to: "critical" }));
    (doc.querySelector("#aw-step-3 .tf-dremove") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const p = await save();
    // Absent, not an empty object: the schema's field is optional, and {} would
    // read as a condition the operator never wrote.
    expect(p.trigger.detailsMatch).toBeUndefined();
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("the new-device preset fills the event fields (business rule 212)", async () => {
    await openStep3(eventRule());
    const win = g.window as InstanceType<typeof Window>;
    const sel = doc.querySelector("#aw-step-3 #tf-event-preset") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    expect(sel).toBeTruthy();
    sel.value = "device-new";
    sel.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    const p = await save();
    expect(toastErrors).toEqual([]);
    expect(p.trigger).toMatchObject({ type: "event", actionPattern: "auth.device.new", resourceType: "user", detailsMatch: { firstDeviceForAccount: "false" } });
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("a row with no field name is dropped, so a half-typed condition can't silence the rule", async () => {
    await openStep3(eventRule({ direction: "escalated" }));
    (doc.querySelector("#aw-step-3 .tf-add-detail") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const rows = doc.querySelectorAll("#aw-step-3 .tf-drow");
    expect(rows.length).toBe(2);
    (rows[1]!.querySelector(".tf-dval") as unknown as { value: string }).value = "orphan";
    expect((await save()).trigger.detailsMatch).toEqual({ direction: "escalated" });
  });
});

/**
 * The capacity alert hold (business rule 105) lives on the event trigger step:
 * shown while the pattern reaches a capacity severity event, saved straight to
 * the global setting on change, and never collected into the rule.
 */
describe("event trigger: capacity alert hold", () => {
  const rule = (actionPattern: string) => ({
    id: "r-cap-hold",
    name: "Capacity severity escalated",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "event", actionPattern, detailsMatch: { direction: "escalated" } },
    scope: {},
    reset: { mode: "event", resetEvent: { actionPattern: "capacity.severity_recovered", resourceType: null } },
    cooldownSec: 600,
    messageTemplate: "{value}",
  });
  async function openStep3(r: Record<string, unknown>): Promise<void> {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(r);
    (doc.querySelector('.stepper-step[data-step="3"]') as unknown as { click: () => void }).click();
    await new Promise((res) => setTimeout(res, 20));
  }
  const hostEl = () => doc.querySelector("#aw-step-3 #tf-cap-hold") as unknown as { hidden: boolean } | null;

  it("shows the stored hold and the recorded severity on a capacity automation", async () => {
    await openStep3(rule("capacity.severity_changed"));
    expect(hostEl()!.hidden).toBe(false);
    expect((doc.querySelector("#tf-cap-hold-sel") as unknown as { value: string }).value).toBe("30");
    expect(doc.querySelector("#tf-cap-hold-status")!.textContent)
      .toBe("Alerting last recorded Action recommended at 2026-10-13T22:16:49Z.");
  });

  it("matches a glob that reaches a capacity event, and hides on any other pattern", async () => {
    await openStep3(rule("capacity.*"));
    expect(hostEl()!.hidden).toBe(false);
    await openStep3(rule("monitor.status_changed"));
    expect(hostEl()!.hidden).toBe(true);
    const win = g.window as InstanceType<typeof Window>;
    const act = doc.querySelector("#tf-action") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    act.value = "capacity.severity_recovered";
    act.dispatchEvent(new win.Event("input", { bubbles: true }));
    await new Promise((res) => setTimeout(res, 10));
    expect(hostEl()!.hidden).toBe(false);
  });

  it("reads the glob as the engine does: only * is a wildcard, case ignored", async () => {
    // A dot is literal: as a regex `.` this second dot would match the `_` of
    // capacity.severity_changed.
    await openStep3(rule("capacity.severity.changed"));
    expect(hostEl()!.hidden).toBe(true);
    await openStep3(rule("capacity?severity_changed"));
    expect(hostEl()!.hidden).toBe(true);
    await openStep3(rule("CAPACITY.*"));
    expect(hostEl()!.hidden).toBe(false);
  });

  it("saves a change at once to the global setting and leaves it out of the rule", async () => {
    capHoldPuts.length = 0;
    await openStep3(rule("capacity.severity_changed"));
    const win = g.window as InstanceType<typeof Window>;
    const sel = doc.querySelector("#tf-cap-hold-sel") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    sel.value = "60";
    sel.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise((res) => setTimeout(res, 10));
    expect(capHoldPuts).toEqual([60]);
    expect(toastErrors).toEqual([]);
    expect((doc.querySelector("#tf-cap-hold-sel") as unknown as { value: string }).value).toBe("60");
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((res) => setTimeout(res, 30));
    const p = savedPayloads[0] as Record<string, any>;
    expect(JSON.stringify(p)).not.toContain("holdMinutes");
    expect(p.trigger).toEqual({ type: "event", actionPattern: "capacity.severity_changed", detailsMatch: { direction: "escalated" } });
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });
});

// Business rule 115(c): the Reboot action — a memory threshold that books a
// reboot of the device. The wizard must round-trip it, never offer it on the
// reset list, and never give it an escalation footer.
describe("reboot action", () => {
  const memRule = (actions: unknown[]) => ({
    id: "r-mem",
    name: "Memory over 90%",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "memPct", aggregation: "avg", windowSec: 300, operator: ">", threshold: 90, forDurationSec: 900 },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    cooldownSec: null,
    actions,
    resetActions: null,
  });
  async function openStep5(rule: Record<string, unknown>): Promise<void> {
    doc.body.innerHTML = "";
    savedPayloads.length = 0;
    toastErrors.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(rule);
    (doc.querySelector('.stepper-step[data-step="5"]') as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 20));
  }
  const save = async (): Promise<Record<string, any>> => {
    (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 30));
    return savedPayloads[0] as Record<string, any>;
  };
  const typeRecipient = (box: Element, text: string): void => {
    const win = g.window as InstanceType<typeof Window>;
    const input = box.querySelector(".na-recip-input") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    input.value = text;
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  };
  const rebootRow = () => Array.from(doc.querySelectorAll("#aw-actions > .aw-action"))
    .find((r) => (r.querySelector(".aw-action-type") as HTMLSelectElement).value === "reboot")!;

  it("round-trips a stored reboot action, edits included, into a payload the server accepts", async () => {
    await openStep5(memRule([{ type: "event" }, { type: "reboot", when: "at", at: "03:15", notifyEmails: ["noc@example.invalid"], minGapHours: 48 }]));
    const row = rebootRow();
    expect(row).toBeTruthy();
    expect(row.querySelector(".aw-esc-sec")).toBeNull();
    expect((row.querySelector(".rb-at") as HTMLInputElement).value).toBe("03:15");
    expect(row.querySelector(".aw-action-summary")!.textContent).toMatch(/03:15 server time/);
    // The pre-picker notifyEmails loads as an address pill in To and is
    // written back as `addresses`, never as notifyEmails.
    const to = row.querySelector('.rb-recips .na-recip-box[data-field="to"]')!;
    expect(to.querySelector('.tag-chip[data-kind="address"]')!.getAttribute("data-value")).toBe("noc@example.invalid");
    typeRecipient(to, "oncall@example.invalid");
    typeRecipient(row.querySelector('.rb-recips .na-recip-box[data-field="cc"]')!, "boss@example.invalid");
    const p = await save();
    expect(toastErrors).toEqual([]);
    const a = p.actions.find((x: { type: string }) => x.type === "reboot");
    expect(a).toEqual({
      type: "reboot", when: "at", at: "03:15", minGapHours: 48,
      addresses: ["noc@example.invalid", "oncall@example.invalid"], cc: { addresses: ["boss@example.invalid"] },
    });
    expect(() => ruleInputSchema.parse(p)).not.toThrow();
  });

  it("round-trips the Asset's L1 Region Users pill, with an address book on To", async () => {
    await openStep5(memRule([{ type: "reboot", when: "at", at: "02:00", recipientDeviceRegionLevels: [1], bcc: { recipientUserIds: ["u1"] }, minGapHours: 24 }]));
    const row = rebootRow();
    const to = row.querySelector('.rb-recips .na-recip-box[data-field="to"]')!;
    expect(to.querySelector('.tag-chip[data-kind="deviceRegionLevel"]')!.getAttribute("data-label")).toBe("Asset’s L1 Region Users");
    expect(row.querySelector('.rb-recips .na-recip-box[data-field="bcc"] .tag-chip[data-kind="user"]')).toBeTruthy();
    expect(row.querySelectorAll(".rb-recips .na-book")).toHaveLength(1);
    const a = (await save()).actions.find((x: { type: string }) => x.type === "reboot");
    expect(a).toMatchObject({ recipientDeviceRegionLevels: [1], bcc: { recipientUserIds: ["u1"] } });
    expect(a.notifyEmails).toBeUndefined();
  });

  it("'right away' saves when: now and disables the time field", async () => {
    await openStep5(memRule([{ type: "reboot", when: "now", at: "02:00", notifyEmails: ["noc@example.invalid"], minGapHours: 24 }]));
    const row = rebootRow();
    expect((row.querySelector(".rb-at") as HTMLInputElement).disabled).toBe(true);
    expect((await save()).actions.find((x: { type: string }) => x.type === "reboot").when).toBe("now");
  });

  it("refuses to save without a results recipient", async () => {
    await openStep5(memRule([{ type: "reboot", when: "at", at: "02:00", notifyEmails: ["noc@example.invalid"], minGapHours: 24 }]));
    // Moved to Cc: a Cc-only list has no To to send the result to.
    const row = rebootRow();
    row.querySelector('.rb-recips .na-recip-box[data-field="to"] .tag-chip')!.remove();
    typeRecipient(row.querySelector('.rb-recips .na-recip-box[data-field="cc"]')!, "noc@example.invalid");
    await save();
    expect(savedPayloads).toHaveLength(0);
    expect(toastErrors.join(" ")).toMatch(/add a To recipient for the reboot's result/);
  });

  it("is offered on the trigger's actions but never on the reset list", async () => {
    await openStep5(memRule([]));
    (doc.querySelector("#aw-add-action") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const fireOpts = Array.from(doc.querySelectorAll("#aw-actions > .aw-action .aw-action-type option")).map((o) => (o as HTMLOptionElement).value);
    expect(fireOpts).toContain("reboot");
    (doc.querySelector("#aw-reset-add") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 10));
    const resetOpts = Array.from(doc.querySelectorAll("#aw-reset-actions > .aw-action .aw-action-type option")).map((o) => (o as HTMLOptionElement).value);
    expect(resetOpts.length).toBeGreaterThan(0);
    expect(resetOpts).not.toContain("reboot");
  });
});

describe("view mode (automationManagement:read without write)", () => {
  const rule = {
    id: "r-view",
    name: "CPU high",
    description: "Pages the NOC",
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_metric", metric: "cpuPct", aggregation: "avg", windowSec: 300, operator: ">=", threshold: 90, forDurationSec: 0 },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    cooldownSec: null,
    actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.invalid"] }],
  };
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const click = (sel: string) => (doc.querySelector(sel) as unknown as { click: () => void }).click();

  async function openView(): Promise<void> {
    doc.body.innerHTML = "";
    toastErrors.length = 0;
    savedPayloads.length = 0;
    previewCallCount = 0;
    await (g.openAutomationWizard as (r: unknown, o: unknown) => Promise<void>)(JSON.parse(JSON.stringify(rule)), { readOnly: true });
    await tick();
  }

  it("opens as View automation with the stored values, Close in place of Cancel, and no Save", async () => {
    await openView();
    expect(doc.querySelector(".modal-header h3")!.textContent).toBe("View automation");
    expect(doc.querySelector(".modal")!.classList.contains("modal-readonly")).toBe(true);
    expect((doc.querySelector("#aw-name") as HTMLInputElement).value).toBe("CPU high");
    expect(doc.querySelector("#aw-cancel")!.textContent).toBe("Close");
    expect((doc.querySelector("#aw-save") as HTMLElement).style.display).toBe("none");
    expect(doc.querySelector(".modal-body")!.textContent).toContain("View only");
  });

  it("disables every field on every step, including steps rendered on entry", async () => {
    await openView();
    for (let n = 2; n <= 7; n++) {
      click('.stepper-step[data-step="' + n + '"]');
      await tick();
      // The Save stays hidden on every step, even where edit mode shows it.
      expect((doc.querySelector("#aw-save") as HTMLElement).style.display).toBe("none");
    }
    const live = Array.from(doc.querySelectorAll(".modal-body input, .modal-body select, .modal-body textarea"))
      .filter((el) => !(el as HTMLInputElement).disabled && !el.hasAttribute("data-ro-keep"));
    expect(live.map((el) => el.id || el.className)).toEqual([]);
    expect(doc.querySelectorAll('.modal-body [draggable="true"]').length).toBe(0);
    expect(savedPayloads).toHaveLength(0);
  });

  it("Next walks the steps without validating, and the previews are never asked", async () => {
    await openView();
    for (let n = 1; n < 7; n++) { click("#aw-next"); await tick(); }
    expect(doc.querySelector("#aw-step-7.visible")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 450)); // past the scope preview's debounce
    expect(previewCallCount).toBe(0);
    expect(toastErrors).toEqual([]);
    // The summary's read-level verbs stay; the view-only lock keeps them.
    expect(doc.querySelector("#aw-view-code")!.hasAttribute("data-ro-keep")).toBe(true);
    expect(doc.querySelector("#aw-export")!.hasAttribute("data-ro-keep")).toBe(true);
  });

  it("the lock is torn down when the shared modal is reused for an edit", async () => {
    await openView();
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(JSON.parse(JSON.stringify(rule)));
    await tick();
    expect(doc.querySelector(".modal")!.classList.contains("modal-readonly")).toBe(false);
    expect((doc.querySelector("#aw-name") as HTMLInputElement).disabled).toBe(false);
    expect(doc.querySelector(".modal-header h3")!.textContent).toBe("Edit automation");
  });
});

// Business rule 18 on the Devices step: an existing metric/state automation
// sends its trigger with the device-list preview so the list leaves out the
// devices a more-specific same-trigger automation already owns.
describe("Devices step precedence carve-out", () => {
  const DOWN = {
    id: "r-all-down",
    name: "All down",
    description: null,
    enabled: true,
    severity: "warning",
    trigger: { type: "asset_state", field: "monitorStatus", operator: "==", value: "down", forDurationSec: 0 },
    scope: { condition: { op: "AND", children: [{ field: "model", operator: "not_contains", value: "FortiSwitch" }] } },
    cooldownSec: null,
    messageTemplate: null,
    actions: [{ type: "notify", channelId: "c1", recipientDeviceRegion: true }],
    escalation: null,
    reset: { mode: "manual" },
    severityBands: null,
    bandNotify: null,
  };

  async function openOnDevices(rule: Record<string, unknown>) {
    doc.body.innerHTML = "";
    previewBodies.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(rule);
    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 500));
    expect(doc.querySelector("#aw-step-2.visible")).toBeTruthy();
  }

  it("sends the trigger + own id and lists only the devices this automation keeps", async () => {
    previewResponse = {
      supported: true,
      totalEvaluated: 3,
      totalAssets: 3,
      meetsCount: 3,
      coveredEvaluated: 1,
      coveredAssets: 1,
      carveOut: {
        carvedOut: { count: 2, byRule: [{ ruleId: "r-ap", ruleName: "FortiAP down", count: 2 }] },
        carvesFrom: [{ ruleId: "r-x", ruleName: "Everything down", count: 3, sampleHostnames: [] }],
      },
      matches: [
        { assetId: "k1", hostname: "kept-fw", dimension: "", value: null, meets: true },
        { assetId: "c1", hostname: "carved-ap-1", dimension: "", value: null, meets: true, excludedBy: { ruleId: "r-ap", ruleName: "FortiAP down" } },
        { assetId: "c2", hostname: "carved-ap-2", dimension: "", value: null, meets: true, excludedBy: { ruleId: "r-ap", ruleName: "FortiAP down" } },
      ],
    };
    try {
      await openOnDevices(DOWN);
      const sent = previewBodies[previewBodies.length - 1]!;
      expect(sent.carveOutTrigger).toMatchObject({ type: "asset_state", field: "monitorStatus" });
      expect(sent.id).toBe("r-all-down");
      expect(sent.trigger).toBeUndefined(); // still a device list, not an evaluation
      const box = doc.querySelector("#aw-scope-preview")!;
      const rows = Array.from(box.querySelectorAll("tbody tr")).map((tr) => tr.textContent);
      expect(rows).toEqual(["kept-fw"]);
      expect(box.textContent).toContain("3 monitored device(s) match this filter.");
      // The count line stays the filter's own; the carve-out is its own note.
      expect(box.querySelector(".aw-preview-head")!.textContent).not.toContain("not included");
      const note = box.querySelector(".aw-carve-note")!;
      expect(note.textContent).toContain("2 device(s) not included — a more-specific automation already covers them");
      expect(note.textContent).toContain("“FortiAP down” (2)");
      expect(note.textContent).toContain("remaining 1.");
      expect(note.textContent).toContain("less-specific automations: “Everything down” (3)");
    } finally {
      previewResponse = DEFAULT_PREVIEW;
    }
  });

  it("keeps the plain device list for a composite trigger (exempt from rule 18)", async () => {
    await openOnDevices({
      ...DOWN,
      id: "r-comp",
      trigger: {
        type: "composite",
        op: "AND",
        children: [
          { type: "asset_metric", metric: "cpuPct", operator: ">", threshold: 90, aggregation: "latest", windowSec: 0, forDurationSec: 0 },
          { type: "asset_metric", metric: "memPct", operator: ">", threshold: 90, aggregation: "latest", windowSec: 0, forDurationSec: 0 },
        ],
      },
    });
    expect(previewBodies.length).toBeGreaterThan(0);
    for (const b of previewBodies) expect(b.carveOutTrigger).toBeUndefined();
    expect(doc.querySelector("#aw-scope-preview .aw-carve-note")).toBeNull();
  });

  it("a new automation says the count waits on its trigger, and sends only the placeholder-free scope", async () => {
    doc.body.innerHTML = "";
    previewBodies.length = 0;
    await (g.openAutomationWizard as (r: unknown) => Promise<void>)(null);
    (doc.querySelector("#aw-name") as unknown as { value: string }).value = "new one";
    (doc.querySelector("#aw-next") as unknown as { click: () => void }).click();
    await new Promise((r) => setTimeout(r, 500));
    expect(doc.querySelector("#aw-step-2.visible")).toBeTruthy();
    expect(previewBodies.length).toBeGreaterThan(0);
    for (const b of previewBodies) expect(b.carveOutTrigger).toBeUndefined();
    expect(doc.querySelector("#aw-scope-preview .aw-carve-note")!.textContent)
      .toContain("shown once this automation's trigger is set");
  });
  describe("failed polls in a row (rule 118(b)): the Sustained box is the count", () => {
    const FP_BASE = {
      description: null, enabled: true, severity: "warning",
      scope: { allAssets: true }, reset: { mode: "auto" }, cooldownSec: null, messageTemplate: null,
      actions: [{ type: "notify", channelId: "c1", addresses: ["noc@example.com"] }], escalation: null,
    };
    const openStep3 = async (trigger: Record<string, unknown>) => {
      doc.body.innerHTML = "";
      savedPayloads.length = 0;
      toastErrors.length = 0;
      await (g.openAutomationWizard as (r: unknown) => Promise<void>)({ ...FP_BASE, id: "r-fp", name: "REST stopped", trigger });
      (doc.querySelectorAll("#aw-stepper .stepper-step")[2] as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 20));
    };
    const save = async () => {
      (doc.querySelector("#aw-save") as unknown as { click: () => void }).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(toastErrors).toEqual([]);
      return savedPayloads[0]! as Record<string, any>;
    };

    it("the row has no operator or value box, the box shows the stored count, and a new count saves onto the condition with no hold", async () => {
      await openStep3({ type: "asset_state", field: "telemetryFailedPolls", operator: ">=", value: 5, forDurationSec: 0 });
      const row = doc.querySelector("#aw-trig-root .scr-row")!;
      expect(row.querySelector("select.tgl-op")).toBeNull();
      expect(row.querySelector("input.tgl-op[type=hidden]")).toBeTruthy();
      expect(row.querySelector("input.tgl-value[type=hidden]")).toBeTruthy();
      expect(row.querySelector("input.tgl-value[type=number]")).toBeNull();
      expect(row.textContent).toContain("set by Sustained for (polls)");
      const dur = doc.querySelector("#tf-duration-min") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
      expect(dur.value).toBe("5");
      dur.value = "7";
      dur.dispatchEvent(new (g.window as InstanceType<typeof Window>).Event("input", { bubbles: true }));
      const saved = await save();
      expect(saved.trigger).toMatchObject({ type: "asset_state", field: "telemetryFailedPolls", operator: ">=", value: 7 });
      expect(saved.trigger.forPolls || 0).toBe(0);
      expect(saved.trigger.forDurationSec || 0).toBe(0);
      expect(() => ruleInputSchema.parse(saved)).not.toThrow();
    });

    it("a legacy rule with a hold stacked on the count opens with the HOLD in the box and saves it as the count", async () => {
      await openStep3({ type: "asset_state", field: "telemetryFailedPolls", operator: ">=", value: 50, forDurationSec: 600, forPolls: 5 });
      expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("5");
      const saved = await save();
      expect(saved.trigger).toMatchObject({ field: "telemetryFailedPolls", operator: ">=", value: 5 });
      expect(saved.trigger.forPolls || 0).toBe(0);
    });

    it("an OR of several streams stamps the one count onto every failed-polls condition", async () => {
      await openStep3({
        type: "composite", kind: "asset", op: "or", forDurationSec: 0,
        children: [
          { type: "asset_state", field: "telemetryFailedPolls", operator: ">=", value: 3 },
          { type: "asset_state", field: "sensorFailedPolls", operator: ">=", value: 3 },
        ],
      });
      expect((doc.querySelector("#tf-duration-min") as unknown as { value: string }).value).toBe("3");
      const saved = await save();
      expect(saved.trigger.children.map((c: Record<string, unknown>) => c.value)).toEqual([3, 3]);
      expect(saved.trigger.forPolls || 0).toBe(0);
    });
  });
});
