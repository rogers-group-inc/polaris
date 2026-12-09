/**
 * tests/unit/deviceRegistrationSettingsDom.test.ts — the Browser Registration
 * tab of Users › Settings (business rules 212(c) and 212(d)).
 *
 * The gate and its limits, Self-Registration (the list heading turns to
 * "Notify"), Auto-Registration with its RFC 1918 / Custom ranges, .env-locked
 * fields, and the approver list: Save is held while nobody on the list has an
 * email address; a weakening save asks first; a refused gate-on explains why.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(process.cwd(), "public", "js", "users-device-registration.js"), "utf-8");
const g = globalThis as any;
const wait = (ms = 260) => new Promise((r) => setTimeout(r, ms));

const SETTINGS = {
  settings: {
    enabled: false, lifetimeDays: 30, graceSeconds: 600, pendingMax: 3, enrollCodeMinutes: 15, maxActive: 5,
    selfRegistration: false, autoRegister: { enabled: false, scope: "rfc1918", cidrs: [] as string[] },
  },
  locked: [] as { field: string; envVar: string }[],
  retired: [],
  limits: { lifetimeDays: [1, 400], graceSeconds: [30, 86400], pendingMax: [1, 50], enrollCodeMinutes: [1, 1440], maxActive: [1, 100] },
  yourIp: "10.20.0.15",
  networks: [
    { cidr: "10.20.0.0/16", name: "HQ" },
    { cidr: "10.70.0.0/16", name: "Plant 7" },
    { cidr: "172.16.4.0/24", name: "Lab" },
  ],
  rfc1918Prefill: [{ cidr: "10.20.0.0/16", name: "HQ" }, { cidr: "172.16.4.0/24", name: "Lab" }],
};

const APPROVERS = {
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
let settingSaves: any[];
let settingResponses: Array<(body: any) => any>;
let nextPreview: { approvers: number; withoutEmail: number };
let validity: boolean[];

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

function mount(settings: any = SETTINGS, approvers: any = APPROVERS) {
  document.body.innerHTML = '<div id="tab-browser-registration"></div>';
  document.getElementById("tab-browser-registration")!.innerHTML = PDR.tabHtml(clone(settings), clone(approvers));
  validity = [];
  PDR.wire((ok: boolean) => validity.push(ok));
  return document.getElementById("tab-browser-registration")!;
}

function change(el: Element, setter?: () => void) {
  if (setter) setter();
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function conflict(data: any) {
  const e: any = new Error(data.error || "conflict");
  e.status = 409;
  e.data = data;
  return e;
}

beforeEach(() => {
  previews = [];
  saves = [];
  settingSaves = [];
  settingResponses = [];
  nextPreview = { approvers: 4, withoutEmail: 1 };
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g._tagChipHTML = (name: string, _c: string, checked: boolean) =>
    `<label class="tag-picker-chip${checked ? " selected" : ""}"><input type="checkbox" name="f-tags-cb" value="${name}"${checked ? " checked" : ""}>${name}</label>`;
  g.buildOverlay = (_z: number, title: string, body: string, footer: string, onClose?: () => void) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal"><h3>${title}</h3><div class="modal-body">${body}</div><div class="modal-footer">${footer}</div></div>`;
    document.body.appendChild(overlay);
    return { overlay, dialog: overlay.firstChild, close: () => { overlay.remove(); if (onClose) onClose(); } };
  };
  g.permAtLeast = () => true;
  g.api = {
    serverSettings: { tagCatalog: vi.fn(async () => ({ tags: [{ name: "Service Desk", category: "Team" }, { name: "Network Operations", category: "Team" }] })) },
    devices: {
      previewApprovers: vi.fn(async (body: unknown) => { previews.push(body); return nextPreview; }),
      saveApprovers: vi.fn(async (body: any) => { saves.push(body); return { config: body, summary: nextPreview }; }),
      saveSettings: vi.fn(async (body: any) => {
        settingSaves.push(clone(body));
        const next = settingResponses.shift();
        return next ? next(body) : { ok: true };
      }),
    },
  };
  PDR = new Function(SRC + "\nreturn PolarisDeviceRegistrationSettings;")();
});

describe("Browser Registration tab — the gate's settings", () => {
  it("draws the gate toggle, the five numbers, and the two registration toggles; nothing is dirty", () => {
    const tab = mount();
    expect(tab.textContent).toContain("Require Browser Registration");
    expect(tab.textContent).toContain("Lifetimes and limits");
    expect((tab.querySelector('[data-dr-num="lifetimeDays"]') as HTMLInputElement).value).toBe("30");
    expect((tab.querySelector('[data-dr-num="maxActive"]') as HTMLInputElement).value).toBe("5");
    expect(tab.querySelector("#dr-self")).toBeTruthy();
    expect(tab.querySelector("#dr-auto")).toBeTruthy();
    // Auto-Registration off: no ranges panel.
    expect(tab.querySelector("#dr-auto-panel")!.textContent).toBe("");
    expect(tab.querySelector(".dr-info")).toBeNull();
    expect(PDR.isDirty()).toBe(false);
  });

  it("Self-Registration turns the Approvers heading into Notify", () => {
    const tab = mount();
    expect(tab.querySelector("#dr-appr-head")!.textContent).toContain("Approvers");
    const self = tab.querySelector("#dr-self") as HTMLInputElement;
    change(self, () => { self.checked = true; });
    expect(tab.querySelector("#dr-appr-head")!.textContent).toContain("Notify");
    expect(PDR.isDirty()).toBe(true);
  });

  it("a value set in .env is disabled and names its variable, under a banner", () => {
    const tab = mount({ ...SETTINGS, locked: [{ field: "lifetimeDays", envVar: "POLARIS_DEVICE_TOKEN_LIFETIME_DAYS" }, { field: "enabled", envVar: "POLARIS_DEVICE_GATE" }] });
    expect(tab.querySelector(".dr-info")!.textContent).toContain("goes back to its default");
    // Number fields use the same wording as the toggle, the variable included.
    const lifeLock = (tab.querySelector('[data-dr-num="lifetimeDays"]') as HTMLElement).parentElement!.querySelector(".dr-lock")!;
    expect(lifeLock.textContent).toBe("Set in the server's .env file (POLARIS_DEVICE_TOKEN_LIFETIME_DAYS)");
    expect((tab.querySelector('[data-dr-num="lifetimeDays"]') as HTMLInputElement).disabled).toBe(true);
    expect((tab.querySelector("#dr-enabled") as HTMLInputElement).disabled).toBe(true);
    expect(tab.textContent).toContain("POLARIS_DEVICE_TOKEN_LIFETIME_DAYS");
    expect((tab.querySelector('[data-dr-num="maxActive"]') as HTMLInputElement).disabled).toBe(false);
  });

  it("Auto-Registration: private ranges by default, Custom starts from IP management's private networks", () => {
    const tab = mount();
    const auto = tab.querySelector("#dr-auto") as HTMLInputElement;
    change(auto, () => { auto.checked = true; });
    const panel = tab.querySelector("#dr-auto-panel")!;
    expect((panel.querySelector('input[value="rfc1918"]') as HTMLInputElement).checked).toBe(true);
    expect(panel.textContent).toContain("Polaris sees your address as 10.20.0.15 (inside these ranges).");
    const custom = panel.querySelector('input[value="custom"]') as HTMLInputElement;
    change(custom, () => { custom.checked = true; });
    const rows = Array.from(tab.querySelectorAll(".ic-net")).map((r) => r.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("10.20.0.0/16");
    expect(rows[0]).toContain("IP management");
  });

  it("back on Private ranges, a save sends no Custom list (a leftover list never counts against the cap)", async () => {
    const many = Array.from({ length: 250 }, (_, i) => "10." + i + ".0.0/16");
    mount({ ...SETTINGS, rfc1918Prefill: many.map((cidr) => ({ cidr, name: "" })) });
    const tab = document.querySelector("#dr-auto") as HTMLInputElement;
    change(tab, () => { tab.checked = true; });
    const custom = document.querySelector('input[value="custom"]') as HTMLInputElement;
    change(custom, () => { custom.checked = true; });
    expect(document.querySelector("#dr-auto-panel")!.textContent).toContain("at most 200 can be saved");
    const priv = document.querySelector('input[value="rfc1918"]') as HTMLInputElement;
    change(priv, () => { priv.checked = true; });
    settingResponses.push(() => { throw conflict({ code: "confirm_weaken", changes: [] }); });
    const saving = PDR.save();
    await wait(0);
    (document.querySelector(".modal-overlay [data-dr-ok]") as HTMLElement).click();
    await saving;
    expect(settingSaves[0]).toMatchObject({ settings: { autoRegister: { enabled: true, scope: "rfc1918", cidrs: [] } } });
  });

  it("the Custom typeahead filters known networks, adds a typed range on Enter, and refuses one that covers everything", () => {
    const tab = mount({ ...SETTINGS, settings: { ...SETTINGS.settings, autoRegister: { enabled: true, scope: "custom", cidrs: ["10.20.0.0/16"] } } });
    let q = tab.querySelector("#dr-ic-q") as HTMLInputElement;
    q.value = "plant";
    q.dispatchEvent(new Event("input", { bubbles: true }));
    const items = Array.from(tab.querySelectorAll("#dr-ic-suggest .aw-suggest-item")).map((i) => i.textContent);
    expect(items).toEqual(["10.70.0.0/16 · Plant 7"]);
    // Choosing a suggestion adds it, named and sourced.
    tab.querySelector('[data-dr-ic-add="10.70.0.0/16"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(tab.querySelectorAll(".ic-net")).toHaveLength(2);
    // A range nobody knows is added as typed.
    q = tab.querySelector("#dr-ic-q") as HTMLInputElement;
    q.value = "192.168.50.0/24";
    q.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const typed = Array.from(tab.querySelectorAll(".ic-net")).find((r) => r.textContent!.includes("192.168.50.0/24"))!;
    expect(typed.textContent).toContain("typed");
    // 0.0.0.0/0 is never offered.
    q = tab.querySelector("#dr-ic-q") as HTMLInputElement;
    q.value = "0.0.0.0/0";
    q.dispatchEvent(new Event("input", { bubbles: true }));
    expect(tab.querySelector("#dr-ic-suggest")!.textContent).toContain("covers every address");
    expect(tab.querySelector('[data-dr-ic-add="0.0.0.0/0"]')).toBeNull();
    // × removes one.
    (tab.querySelector('[data-dr-ic-remove="10.20.0.0/16"]') as HTMLElement).click();
    expect(Array.from(tab.querySelectorAll(".ic-net")).map((r) => r.textContent).join()).not.toContain("10.20.0.0/16");
  });
});

describe("Browser Registration tab — saving", () => {
  it("a weakening change asks first, then saves again confirmed", async () => {
    const tab = mount();
    const life = tab.querySelector('[data-dr-num="lifetimeDays"]') as HTMLInputElement;
    change(life, () => { life.value = "90"; });
    settingResponses.push(() => { throw conflict({ code: "confirm_weaken", changes: [{ label: "Expire a browser not seen for (days)", from: "30", to: "90" }] }); });
    const saving = PDR.save();
    await wait(0);
    const ov = document.querySelector(".modal-overlay")!;
    expect(ov.querySelector("h3")!.textContent).toBe("Weaken browser registration?");
    expect(ov.querySelector(".cw-list")!.textContent).toContain("30 → 90");
    (ov.querySelector("[data-dr-ok]") as HTMLElement).click();
    expect(await saving).toBe(true);
    expect(settingSaves).toHaveLength(2);
    expect(settingSaves[1]).toMatchObject({ confirmed: true, settings: { lifetimeDays: 90 } });
    expect(PDR.isDirty()).toBe(false);
  });

  it("cancelling the weakening question saves nothing more and keeps the change", async () => {
    const tab = mount();
    const max = tab.querySelector('[data-dr-num="maxActive"]') as HTMLInputElement;
    change(max, () => { max.value = "10"; });
    settingResponses.push(() => { throw conflict({ code: "confirm_weaken", changes: [{ label: "Registered browsers per person", from: "5", to: "10" }] }); });
    const saving = PDR.save();
    await wait(0);
    (document.querySelector(".modal-overlay [data-dr-cancel]") as HTMLElement).click();
    expect(await saving).toBe("cancelled");
    expect(settingSaves).toHaveLength(1);
    expect(PDR.isDirty()).toBe(true);
  });

  it("turning the gate on when it would lock everyone out explains which check failed", async () => {
    const tab = mount();
    const on = tab.querySelector("#dr-enabled") as HTMLInputElement;
    change(on, () => { on.checked = true; });
    settingResponses.push(() => { throw conflict({ code: "gate_enable_refused", checks: { ok: false, thisBrowserRegistered: true, approvers: 9, approversWithBrowser: 0 } }); });
    const saving = PDR.save();
    await wait(0);
    const ov = document.querySelector(".modal-overlay")!;
    expect(ov.querySelector("h3")!.textContent).toBe("Can't turn the gate on yet");
    expect(ov.textContent).toContain("0 of 9 do.");
    expect(ov.querySelector(".tr-ok")).toBeTruthy();
    expect(ov.querySelector(".tr-no")).toBeTruthy();
    (ov.querySelector("[data-dr-ok]") as HTMLElement).click();
    expect(await saving).toBe("cancelled");
  });

  it("any other failure is thrown to the modal's Save handler", async () => {
    const tab = mount();
    const code = tab.querySelector('[data-dr-num="enrollCodeMinutes"]') as HTMLInputElement;
    change(code, () => { code.value = "20"; });
    settingResponses.push(() => { throw new Error("boom"); });
    await expect(PDR.save()).rejects.toThrow("boom");
  });
});

describe("Browser Registration tab — approvers", () => {
  it("offers Administrators and the non-admin roles, and shows the chosen tags and people", () => {
    const tab = mount();
    expect((tab.querySelector("#dr-admins") as HTMLInputElement).checked).toBe(true);
    expect(tab.querySelector('[data-dr-role="r-admin"]')).toBeNull();
    expect((tab.querySelector('[data-dr-role="r-help"]') as HTMLInputElement).checked).toBe(true);
    expect(tab.querySelector("#dr-chips")!.textContent).toContain("Tag: Service Desk");
    expect(tab.querySelector("#dr-chips")!.textContent).toContain("rkhan (Rahul Khan)");
    expect(tab.querySelector("#dr-summary")!.textContent).toBe("4 people. 1 has no email address, so they won't be emailed.");
    expect(validity).toEqual([true]);
  });

  it("deselecting Administrators is allowed; when nobody would be emailed, Save is held", async () => {
    const tab = mount();
    nextPreview = { approvers: 1, withoutEmail: 1 };
    const admins = tab.querySelector("#dr-admins") as HTMLInputElement;
    change(admins, () => { admins.checked = false; });
    await wait();
    expect(previews.at(-1)).toMatchObject({ admins: false });
    expect(validity.at(-1)).toBe(false);
    expect(PDR.blocked()).toBe(true);
    const sum = tab.querySelector("#dr-summary")!;
    expect(sum.textContent).toMatch(/Nobody on this list has an email address/);
    expect(sum.getAttribute("role")).toBe("alert");
  });

  it("removing a chip updates the list; Save writes only a changed list, and never the settings", async () => {
    const tab = mount();
    expect(await PDR.save()).toBe(false);
    (tab.querySelector('[data-dr-remove-tag="Service Desk"]') as HTMLElement).click();
    expect(PDR.isDirty()).toBe(true);
    expect(await PDR.save()).toBe(true);
    expect(saves).toEqual([{ admins: true, roleIds: ["r-help"], tags: [], userIds: ["u-2"] }]);
    expect(settingSaves).toEqual([]);
    expect(PDR.isDirty()).toBe(false);
  });

  it("Reset to default puts back Administrators alone", () => {
    const tab = mount();
    (tab.querySelector("#dr-reset-approvers") as HTMLElement).click();
    expect((tab.querySelector('[data-dr-role="r-help"]') as HTMLInputElement).checked).toBe(false);
    expect(tab.querySelector("#dr-chips")!.textContent).toBe("");
    expect(PDR.isDirty()).toBe(true);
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
    change(net, () => { net.checked = true; });
    expect(ov.querySelector("#dr-tag-count")!.textContent).toBe("2 tags selected");
    (ov.querySelector("[data-dr-ok]") as HTMLElement).click();
    expect(document.querySelector(".modal-overlay")).toBeNull();
    expect(tab.querySelector("#dr-chips")!.textContent).toContain("Network Operations");
  });

  it("Choose people lists accounts only, marks the ones without email, and adds on row click", () => {
    const tab = mount();
    (tab.querySelector("#dr-choose-people") as HTMLElement).click();
    const ov = document.querySelector(".modal-overlay")!;
    expect(ov.querySelectorAll("tr[data-dr-acct]")).toHaveLength(3);
    expect(ov.querySelector('tr[data-dr-acct="u-3"]')!.textContent).toContain("no email address");
    (ov.querySelector('tr[data-dr-acct="u-3"] td:nth-child(2)') as HTMLElement).click();
    expect(ov.querySelector("#dr-people-count")!.textContent).toBe("2 selected");
    (ov.querySelector("[data-dr-ok]") as HTMLElement).click();
    expect(tab.querySelector("#dr-chips")!.textContent).toContain("tward");
  });

  it("a failed load says so and holds nothing", () => {
    document.body.innerHTML = '<div id="tab-browser-registration"></div>';
    document.getElementById("tab-browser-registration")!.innerHTML = PDR.tabHtml(null, APPROVERS);
    PDR.wire(() => {});
    expect(document.body.textContent).toContain("Could not load the browser registration settings");
    expect(PDR.blocked()).toBe(false);
    expect(PDR.isDirty()).toBe(false);
  });

  it("is only for administrators (Full Read-Write on Users and Roles)", () => {
    g.permAtLeast = (key: string) => key === "users";
    expect(PDR.canSee()).toBe(false);
    g.permAtLeast = () => true;
    expect(PDR.canSee()).toBe(true);
  });
});
