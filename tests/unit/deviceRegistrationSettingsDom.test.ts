/**
 * tests/unit/deviceRegistrationSettingsDom.test.ts — the Device Registration
 * tab of Users › Settings (business rule 212(c)): the approver list's editor.
 *
 * Save is held while nobody on the list has an email address; the summary is
 * the server's preview; the choosers stack over the modal; the list is saved
 * only when it changed; administrators are an ordinary, deselectable entry.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(process.cwd(), "public", "js", "users-device-registration.js"), "utf-8");
const g = globalThis as any;
const wait = (ms = 260) => new Promise((r) => setTimeout(r, ms));

const DATA = {
  gate: true,
  config: { admins: true, roleIds: ["r-help"], tags: ["Service Desk"], userIds: ["u-2"] },
  summary: { approvers: 4, withoutEmail: 1 },
  roles: [
    { id: "r-admin", name: "admin", color: null, members: 2, adminEquivalent: true },
    { id: "r-help", name: "helpdesk", color: null, members: 5, adminEquivalent: false },
    { id: "r-ro", name: "readonly", color: null, members: 12, adminEquivalent: false },
  ],
  accounts: [
    { id: "u-1", username: "jsmith", displayName: "Jane Smith", email: "j@example.com", role: "user" },
    { id: "u-2", username: "rkhan", displayName: "Rahul Khan", email: "r@example.com", role: "user" },
    { id: "u-3", username: "tward", displayName: null, email: null, role: "readonly" },
  ],
};

let PDR: any;
let previews: any[];
let saves: any[];
let nextPreview: { approvers: number; withoutEmail: number };
let validity: boolean[];

function mount(data: any = DATA, canWrite = true) {
  document.body.innerHTML = '<div id="tab-device-registration"></div>';
  document.getElementById("tab-device-registration")!.innerHTML = PDR.tabHtml(JSON.parse(JSON.stringify(data)), canWrite);
  validity = [];
  PDR.wire((ok: boolean) => validity.push(ok));
  return document.getElementById("tab-device-registration")!;
}

beforeEach(() => {
  previews = [];
  saves = [];
  nextPreview = { approvers: 4, withoutEmail: 1 };
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g._tagChipHTML = (name: string, _c: string, checked: boolean) =>
    `<label class="tag-picker-chip${checked ? " selected" : ""}"><input type="checkbox" name="f-tags-cb" value="${name}"${checked ? " checked" : ""}>${name}</label>`;
  g.buildOverlay = (_z: number, title: string, body: string, footer: string) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal"><h3>${title}</h3><div class="modal-body">${body}</div><div class="modal-footer">${footer}</div></div>`;
    document.body.appendChild(overlay);
    return { overlay, dialog: overlay.firstChild, close: () => overlay.remove() };
  };
  g.api = {
    serverSettings: { tagCatalog: vi.fn(async () => ({ tags: [{ name: "Service Desk", category: "Team" }, { name: "Network Operations", category: "Team" }] })) },
    devices: {
      previewApprovers: vi.fn(async (body: unknown) => { previews.push(body); return nextPreview; }),
      saveApprovers: vi.fn(async (body: any) => { saves.push(body); return { config: body, summary: nextPreview }; }),
    },
  };
  PDR = new Function(SRC + "\nreturn PolarisDeviceRegistrationSettings;")();
});

describe("Device Registration tab", () => {
  it("reports the gate, offers Administrators and the non-admin roles, and shows the chosen tags and people", () => {
    const tab = mount();
    expect(tab.textContent).toContain("The registered-device gate is on");
    expect(tab.textContent).toContain("POLARIS_DEVICE_GATE");
    expect((tab.querySelector("#dr-admins") as HTMLInputElement).checked).toBe(true);
    expect(tab.querySelector('[data-dr-role="r-admin"]')).toBeNull();
    expect((tab.querySelector('[data-dr-role="r-help"]') as HTMLInputElement).checked).toBe(true);
    expect((tab.querySelector('[data-dr-role="r-ro"]') as HTMLInputElement).checked).toBe(false);
    expect(tab.querySelector("#dr-tag-chips")!.textContent).toContain("Service Desk");
    expect(tab.querySelector("#dr-user-chips")!.textContent).toContain("rkhan (Rahul Khan)");
    expect(tab.querySelector("#dr-summary")!.textContent).toBe("4 approvers. 1 has no email address, so they can approve but won't be emailed.");
    expect(validity).toEqual([true]);
    expect(PDR.isDirty()).toBe(false);
  });

  it("deselecting Administrators is allowed; when nobody would be emailed, Save is held", async () => {
    const tab = mount();
    nextPreview = { approvers: 1, withoutEmail: 1 };
    const admins = tab.querySelector("#dr-admins") as HTMLInputElement;
    admins.checked = false;
    admins.dispatchEvent(new Event("change", { bubbles: true }));
    await wait();
    expect(previews.at(-1)).toMatchObject({ admins: false });
    expect(validity.at(-1)).toBe(false);
    expect(PDR.blocked()).toBe(true);
    const sum = tab.querySelector("#dr-summary")!;
    expect(sum.textContent).toMatch(/Nobody would be emailed/);
    expect(sum.getAttribute("role")).toBe("alert");
  });

  it("removing a chip updates the list; Save writes only a changed list", async () => {
    const tab = mount();
    expect(await PDR.save()).toBe(false);
    (tab.querySelector('[data-dr-remove-tag="Service Desk"]') as HTMLElement).click();
    expect(tab.querySelector("#dr-tag-chips")!.textContent).toBe("No tags");
    expect(PDR.isDirty()).toBe(true);
    expect(await PDR.save()).toBe(true);
    expect(saves).toEqual([{ admins: true, roleIds: ["r-help"], tags: [], userIds: ["u-2"] }]);
    expect(PDR.isDirty()).toBe(false);
  });

  it("Choose tags stacks a chooser over the modal and replaces the tags on OK", async () => {
    const tab = mount();
    (tab.querySelector("#dr-choose-tags") as HTMLElement).click();
    await wait(0);
    const ov = document.querySelector(".modal-overlay")!;
    expect(ov.querySelectorAll(".tag-picker-chip")).toHaveLength(2);
    // Renamed so getTagFieldValue's document-wide read never sees these.
    expect(ov.querySelector('input[name="f-tags-cb"]')).toBeNull();
    const net = ov.querySelector('input[value="Network Operations"]') as HTMLInputElement;
    net.checked = true;
    net.dispatchEvent(new Event("change", { bubbles: true }));
    expect(ov.querySelector("#dr-tag-count")!.textContent).toBe("2 tags selected");
    (ov.querySelector("[data-dr-ok]") as HTMLElement).click();
    expect(document.querySelector(".modal-overlay")).toBeNull();
    expect(tab.querySelector("#dr-tag-chips")!.textContent).toContain("Network Operations");
  });

  it("Choose people lists accounts only, marks the ones without email, and adds on row click", async () => {
    const tab = mount();
    (tab.querySelector("#dr-choose-people") as HTMLElement).click();
    const ov = document.querySelector(".modal-overlay")!;
    expect(ov.querySelectorAll("tr[data-dr-acct]")).toHaveLength(3);
    expect(ov.querySelector('tr[data-dr-acct="u-3"]')!.textContent).toContain("no email address");
    expect(ov.querySelector('tr[data-dr-acct="u-2"]')!.classList.contains("selected")).toBe(true);
    (ov.querySelector('tr[data-dr-acct="u-3"] td:nth-child(2)') as HTMLElement).click();
    expect(ov.querySelector("#dr-people-count")!.textContent).toBe("2 selected");
    const search = ov.querySelector("#dr-people-search") as HTMLInputElement;
    search.value = "jane";
    search.dispatchEvent(new Event("input"));
    expect((ov.querySelector('tr[data-dr-acct="u-2"]') as HTMLElement).style.display).toBe("none");
    (ov.querySelector("[data-dr-ok]") as HTMLElement).click();
    expect(tab.querySelector("#dr-user-chips")!.textContent).toContain("tward");
    expect(PDR.isDirty()).toBe(true);
  });

  it("read-only (authentication:read) shows the list with no way to change it", () => {
    const tab = mount(DATA, false);
    expect((tab.querySelector("#dr-admins") as HTMLInputElement).disabled).toBe(true);
    expect(tab.querySelector("#dr-choose-tags")).toBeNull();
    expect(tab.querySelector("#dr-choose-people")).toBeNull();
    expect(tab.querySelector("[data-dr-remove-tag]")).toBeNull();
    expect(PDR.isDirty()).toBe(false);
  });

  it("a failed load says so and holds nothing", () => {
    document.body.innerHTML = '<div id="tab-device-registration"></div>';
    document.getElementById("tab-device-registration")!.innerHTML = PDR.tabHtml(null, true);
    PDR.wire(() => {});
    expect(document.body.textContent).toContain("Could not load the device approvers");
    expect(PDR.blocked()).toBe(false);
    expect(PDR.isDirty()).toBe(false);
  });
});
