/**
 * tests/unit/firmwareSplitBookingDom.test.ts — the Repository device list's
 * "Upgrade now" / "Schedule upgrade" dialog (public/js/firmware-split-booking.js,
 * business rule 122(i)): one group upgrade per controlling FortiGate.
 *
 * Pinned: the title counts devices and FortiGates; a bookable gate is a
 * collapsible order table, a gate with a group already booked is left out
 * with "Open it", a device no gate can be named for is listed with "Open";
 * the install's always-notify list (rule 217) is shown read-only and the
 * picker refuses anyone on it; with that list and nobody of its own the
 * booking still goes (the server fills it from the policy); a gate whose
 * single-device bookings the operator has not agreed to cancel is not sent;
 * the result dialog has a row per FortiGate.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const g = globalThis as Record<string, any>;
const pickerSrc = readFileSync(resolve(__dirname, "../../public/js/recipient-picker.js"), "utf8");
const src = readFileSync(resolve(__dirname, "../../public/js/firmware-split-booking.js"), "utf8");

const NOW_ISO = "2026-12-10T15:00:00.000Z";

function member(id: string, extra: Record<string, unknown> = {}) {
  return { assetId: id, name: id, assetType: "switch", model: "FS-148F", depth: 2, ancestorIds: [], mclagPeerIds: [], fromVersion: "7.4.2", toVersion: "7.6.1", imageId: "img", warnings: [], ...extra };
}

function plan(gateId: string, gateName: string, extra: Record<string, unknown> = {}) {
  return {
    gate: { assetId: gateId, name: gateName, integrationId: "i1", integrationName: "FMG Prod" },
    included: [member(gateId === "G" ? "S1" : "S2")],
    dropped: [],
    individualBookings: [],
    existingGroup: null,
    otherGroups: [],
    ...extra,
  };
}

let preview: any;
let booked: any[];
let modals: Array<{ title: string }>;

function notifyDefaults(policy: unknown) {
  return {
    users: [{ id: "u1", displayName: "Dana Whitfield", username: "dana", email: "dana@example.com" }],
    channels: [{ id: "c1", name: "Corporate SMTP", type: "smtp" }],
    catalog: { roles: [{ id: "r1", name: "Network Admins" }] },
    notify: { to: {}, cc: null, bcc: null, channelIds: [] },
    policy,
    maxRecipients: 50,
  };
}

const POLICY = { required: true, recipients: { to: { addresses: ["netops@example.com"], recipientRoles: ["r1"] }, cc: { recipientUserIds: ["u1"] } } };

beforeEach(() => {
  document.body.innerHTML = "";
  booked = [];
  modals = [];
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.showToast = vi.fn();
  g.permAtLeast = () => true;
  g._fwWhenText = (d: string) => `WHEN(${d})`;
  g._fwLocalInputValue = () => "2026-12-11T02:00";
  g._fwBrowserZone = () => "UTC";
  g.PolarisPanels = { ensure: async () => {}, openAsset: vi.fn() };
  g.openModal = (title: string, body: string, footer: string) => {
    modals.push({ title });
    document.getElementById("modal-overlay")?.remove();
    const el = document.createElement("div");
    el.id = "modal-overlay";
    el.innerHTML = `<h3 id="modal-title">${title}</h3><div class="modal-body">${body}</div><div class="modal-footer">${footer}</div>`;
    document.body.appendChild(el);
  };
  g.closeModal = vi.fn();
  preview = {
    gates: [
      { gate: plan("G", "gate-a").gate, assetIds: ["S1"], plan: plan("G", "gate-a"), error: null },
      { gate: plan("G2", "gate-b").gate, assetIds: ["S2"], plan: plan("G2", "gate-b", { existingGroup: { id: "g-old", scheduledFor: NOW_ISO, status: "pending" } }), error: null },
    ],
    unresolved: [{ assetId: "AX", name: "ap-lab-01", reason: "Polaris cannot tell which FortiGate controls it" }],
    unsupported: [],
    notify: notifyDefaults(POLICY),
    maxConcurrency: 10,
  };
  g.api = {
    contacts: { search: async () => ({ entries: [] }) },
    assets: {
      firmwareGroupSplitPreview: vi.fn(async () => preview),
      createFirmwareGroupSplit: vi.fn(async (body: any) => {
        booked.push(body);
        return {
          outcomes: [{ gate: preview.gates[0].gate, assetIds: ["S1"], group: { id: "grp-1", scheduledFor: NOW_ISO }, includedAssetIds: ["S1"], error: null }],
          unresolved: preview.unresolved,
          unsupported: [],
        };
      }),
    },
  };
  (0, eval)(pickerSrc);
  (0, eval)(src);
});

const $ = (sel: string) => document.querySelector(sel) as HTMLElement;
const submit = () => $("#fws-submit") as HTMLButtonElement;
function tick(el: HTMLInputElement, on = true) {
  el.checked = on;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("the split booking dialog", () => {
  it("lays out a bookable gate, a left-out gate and an unplaced device, titled with the counts", async () => {
    await g.PolarisFirmwareSplit.open(["S1", "S2", "AX"], { when: "now" });
    expect($("#modal-title").textContent).toBe("Upgrade firmware — 3 devices on 2 FortiGates");
    const a = $('details[data-fws-gate="G"]');
    expect(a.hasAttribute("open")).toBe(true);
    expect(a.textContent).toContain("1 to upgrade");
    expect(a.textContent).toContain("7.4.2 → 7.6.1");
    const b = $('div[data-fws-gate="G2"]');
    expect(b.textContent).toMatch(/already scheduled for WHEN\(2026-12-10T15:00:00.000Z\)/);
    expect(b.querySelector('[data-fws-open-group="g-old"]')!.textContent).toBe("Open it");
    expect($('[data-fws-open-asset="AX"]').closest(".fws-card")!.textContent).toContain("ap-lab-01");
    $('[data-fws-open-asset="AX"]').click();
    expect(g.PolarisPanels.openAsset).toHaveBeenCalledWith("AX");
    // Now: the time box is off, the button starts one group.
    expect(($("#fws-at") as HTMLInputElement).disabled).toBe(true);
    expect(submit().textContent).toBe("Start 1 group upgrade");
    expect(submit().disabled).toBe(true);
  });

  it("shows the always-notify list read-only, and books with it alone when nobody else is added", async () => {
    await g.PolarisFirmwareSplit.open(["S1", "S2", "AX"], { when: "now" });
    const pol = $("[data-fws-policy]");
    expect(pol.textContent).toContain("Required by Assets › Settings · cannot be changed here");
    expect(pol.textContent).toContain("netops@example.com");
    expect(pol.textContent).toContain("Network Admins");
    expect(pol.textContent).toContain("Dana Whitfield");
    expect(pol.querySelector(".tag-chip-delete")).toBeNull();
    tick($("#fws-ack") as HTMLInputElement);
    expect(submit().disabled).toBe(false);
    submit().click();
    await flush();
    expect(booked).toEqual([{ assetIds: ["S1"], startNow: true, concurrency: 1, cancelIndividualGateIds: [], notifyEmails: [] }]);
    // The result: a row per FortiGate.
    expect(modals.at(-1)!.title).toBe("Group upgrades — 1 started, 1 left out");
    const rows = Array.from(document.querySelectorAll("#modal-overlay tbody tr")).map((r) => r.textContent);
    expect(rows[0]).toMatch(/gate-a.*Started/);
    expect(rows[1]).toMatch(/gate-b.*Left out/);
  });

  it("the picker refuses anyone the policy already notifies", async () => {
    const ex = g.PolarisFirmwareSplit._policyExcluder(preview.notify, g.PolarisFirmwareSplit._policyPills(preview.notify));
    expect(ex({ kind: "address", value: "NETOPS@example.com" })).toMatch(/already notified/);
    expect(ex({ kind: "role", value: "r1" })).toMatch(/already notified/);
    expect(ex({ kind: "user", value: "u1" })).toMatch(/already notified/);
    // Dana is on the list as an account: her address typed by hand is the same person.
    expect(ex({ kind: "address", value: "dana@example.com" })).toMatch(/already notified/);
    expect(ex({ kind: "address", value: "jlee@example.com" })).toBeNull();
  });

  it("without the policy, the To box is required", async () => {
    preview.notify = notifyDefaults({ required: false, recipients: null });
    await g.PolarisFirmwareSplit.open(["S1"], { when: "now" });
    expect($("[data-fws-policy]")).toBeNull();
    tick($("#fws-ack") as HTMLInputElement);
    expect(submit().disabled).toBe(true);
  });

  it("a gate's superseded single-device bookings need the operator's agreement, or that gate is not sent", async () => {
    preview.gates[0].plan.individualBookings = [{ scheduleId: "sch-1", assetId: "S1", name: "S1", scheduledFor: NOW_ISO, toVersion: "7.6.1" }];
    await g.PolarisFirmwareSplit.open(["S1", "S2"], { when: "at" });
    expect(($("#fws-at") as HTMLInputElement).disabled).toBe(false);
    tick($("#fws-ack") as HTMLInputElement);
    expect(submit().textContent).toBe("Schedule 0 group upgrades");
    expect(submit().disabled).toBe(true);
    tick($('[data-fws-cancel="G"]') as HTMLInputElement);
    expect(submit().textContent).toBe("Schedule 1 group upgrade");
    submit().click();
    await flush();
    expect(booked[0]).toMatchObject({ assetIds: ["S1"], startNow: false, cancelIndividualGateIds: ["G"] });
    expect(typeof booked[0].scheduledFor).toBe("string");
  });

  it("a refused gate's result row offers Try again with that gate's devices", async () => {
    g.api.assets.createFirmwareGroupSplit = vi.fn(async () => ({
      outcomes: [{ gate: preview.gates[0].gate, assetIds: ["S1"], group: null, includedAssetIds: [], error: { status: 409, message: "A group upgrade was just booked on gate-a" } }],
      unresolved: [], unsupported: [],
    }));
    await g.PolarisFirmwareSplit.open(["S1", "S2"], { when: "now" });
    tick($("#fws-ack") as HTMLInputElement);
    submit().click();
    await flush();
    expect(modals.at(-1)!.title).toBe("Group upgrades — 1 refused, 1 left out");
    const btn = document.querySelector('#modal-overlay [data-fws-result="0"]') as HTMLElement;
    expect(btn.textContent).toBe("Try again");
    btn.click();
    await flush();
    expect(g.api.assets.firmwareGroupSplitPreview).toHaveBeenLastCalledWith(["S1"]);
  });
});
