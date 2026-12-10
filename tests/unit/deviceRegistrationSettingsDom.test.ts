/**
 * tests/unit/deviceRegistrationSettingsDom.test.ts — the Browser Registration
 * tab of Users › Settings (business rules 212(c) and 212(d)).
 *
 * The gate and its limits, Self-Registration (the list heading turns to
 * "Notify"), Auto-Registration with its three choices — RFC 1918, Discovered
 * networks (the shared condition builder + a live server count) and typed
 * Custom entries — .env-locked fields, the approver list (Save is held while
 * nobody on it has an email address), who may approve their own browsers
 * (rule 212(e)); a save never asks; a refused gate-on explains why.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(process.cwd(), "public", "js", "users-device-registration.js"), "utf-8");
const CB_SRC = readFileSync(join(process.cwd(), "public", "js", "condition-builder.js"), "utf-8");
const SUBNET_OPS = ["inCidr", "notInCidr", "inRange", "notInRange", "inSubnetNamed", "notInSubnetNamed"];
// The server's networkFilterMeta(), trimmed to what the builder reads.
const NET_META = {
  groupOps: ["and", "or", "none", "notAll"],
  groupOpLabels: { and: "All (AND)", or: "Any (OR)", none: "None", notAll: "Not all" },
  operatorLabels: { inCidr: "is within CIDR", notInCidr: "is not within CIDR", inRange: "is within range", notInRange: "is not within range", inSubnetNamed: "is in network named", notInSubnetNamed: "is not in network named" },
  operatorValueKinds: { inCidr: "cidr", notInCidr: "cidr", inRange: "ipRange", notInRange: "ipRange", inSubnetNamed: "subnetName", notInSubnetNamed: "subnetName" },
  fields: [{ field: "network", label: "Network", ops: SUBNET_OPS, optionsFrom: null }],
  maxDepth: 5,
  maxRules: 100,
  valuePlaceholders: { subnetName: "network name, * and ? wildcards (e.g. Plant-*)" },
};
const g = globalThis as any;
const wait = (ms = 260) => new Promise((r) => setTimeout(r, ms));

const SETTINGS = {
  settings: {
    enabled: false, lifetimeDays: 30, graceSeconds: 600, pendingMax: 3, enrollCodeMinutes: 15, maxActive: 5,
    selfRegistration: false, autoRegister: { enabled: false, scope: "rfc1918", cidrs: [] as string[], networkFilter: null as unknown },
    selfApproval: "off",
  },
  locked: [] as { field: string; envVar: string }[],
  retired: [],
  limits: { lifetimeDays: [1, 400], graceSeconds: [30, 86400], pendingMax: [1, 50], enrollCodeMinutes: [1, 1440], maxActive: [1, 100] },
  yourIp: "10.20.0.15",
  networkFilterMeta: NET_META,
};

const APPROVERS = {
  gate: true,
  config: { admins: true, roleIds: ["r-help"], tags: ["Service Desk"], userIds: ["u-2"] },
  summary: { approvers: 4, withoutEmail: 1, byEmail: 2, byPush: 1, unreachable: 1, pushOn: true },
  roles: [
    { id: "r-admin", name: "admin", color: null, members: 2, adminEquivalent: true, choosable: false },
    { id: "r-help", name: "helpdesk", color: null, members: 5, adminEquivalent: false, choosable: true },
    { id: "r-ro", name: "readonly", color: null, members: 12, adminEquivalent: false, choosable: false },
    { id: "r-ops", name: "operators", color: null, members: 3, adminEquivalent: false, choosable: true },
    { id: "r-bot", name: "ci-bot", color: null, members: 0, adminEquivalent: false, choosable: false },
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
let nextPreview: { approvers: number; withoutEmail: number; byEmail?: number; byPush?: number; unreachable?: number; pushOn?: boolean };
let validity: boolean[];
let netPreviews: any[];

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
  netPreviews = [];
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
      previewNetworks: vi.fn(async (body: any) => {
        netPreviews.push(clone(body));
        const all = [{ cidr: "10.20.0.0/16", name: "HQ" }, { cidr: "192.168.50.0/24", name: "Plant 12 guest Wi-Fi" }];
        const matched = body.networkFilter ? all.slice(0, 1) : all;
        return { count: matched.length, total: all.length, matched, ipInside: true };
      }),
      saveSettings: vi.fn(async (body: any) => {
        settingSaves.push(clone(body));
        const next = settingResponses.shift();
        return next ? next(body) : { ok: true };
      }),
    },
  };
  delete g.PolarisConditionBuilder;
  new Function(CB_SRC)();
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

  it("Auto-Registration offers three choices, private ranges by default; Custom starts empty (no network list is shipped)", () => {
    const tab = mount();
    const auto = tab.querySelector("#dr-auto") as HTMLInputElement;
    change(auto, () => { auto.checked = true; });
    const panel = tab.querySelector("#dr-auto-panel")!;
    const radios = Array.from(panel.querySelectorAll('input[name="dr-scope"]')).map((r) => (r as HTMLInputElement).value);
    expect(radios).toEqual(["rfc1918", "discovered", "custom"]);
    expect((panel.querySelector('input[value="rfc1918"]') as HTMLInputElement).checked).toBe(true);
    expect(panel.textContent).toContain("Polaris sees your address as 10.20.0.15 (inside these networks).");
    const custom = panel.querySelector('input[value="custom"]') as HTMLInputElement;
    change(custom, () => { custom.checked = true; });
    expect(tab.querySelectorAll(".ic-net")).toHaveLength(0);
    expect(tab.querySelector("#dr-ic-suggest")).toBeNull();
    expect(panel.textContent).toContain("(outside these networks)");
  });

  it("back on Private ranges, a save sends no Custom list (a leftover list never counts against the cap)", async () => {
    const many = Array.from({ length: 250 }, (_, i) => "10." + i + ".0.0/16");
    mount({ ...SETTINGS, settings: { ...SETTINGS.settings, autoRegister: { enabled: true, scope: "custom", cidrs: many, networkFilter: null } } });
    expect(document.querySelector("#dr-auto-panel")!.textContent).toContain("at most 200 can be saved");
    expect((document.querySelector("#dr-ic-q") as HTMLInputElement).disabled).toBe(true);
    const priv = document.querySelector('input[value="rfc1918"]') as HTMLInputElement;
    change(priv, () => { priv.checked = true; });
    await PDR.save();
    expect(settingSaves[0]).toMatchObject({ settings: { autoRegister: { enabled: true, scope: "rfc1918", cidrs: [], networkFilter: null } } });
  });

  it("Custom takes a typed CIDR, address or range (Enter or Add), refuses bad ones with a reason, and × removes", () => {
    const tab = mount({ ...SETTINGS, settings: { ...SETTINGS.settings, autoRegister: { enabled: true, scope: "custom", cidrs: ["10.20.0.0/16"], networkFilter: null } } });
    const type = (v: string, how: "enter" | "add" = "enter") => {
      const q = tab.querySelector("#dr-ic-q") as HTMLInputElement;
      q.value = v;
      if (how === "enter") q.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      else (tab.querySelector("#dr-ic-add") as HTMLElement).click();
    };
    type("192.168.50.0/24");
    type("10.60.4.25", "add");
    type("10.41.0.10-10.41.0.60");
    expect(Array.from(tab.querySelectorAll(".ic-net .mono")).map((r) => r.textContent)).toEqual(["10.20.0.0/16", "192.168.50.0/24", "10.60.4.25", "10.41.0.10-10.41.0.60"]);
    type("0.0.0.0/0");
    expect(tab.querySelector("#dr-ic-err")!.textContent).toContain("covers every address");
    expect((tab.querySelector("#dr-ic-q") as HTMLInputElement).value).toBe("0.0.0.0/0");
    type("Plant 7");
    expect(tab.querySelector("#dr-ic-err")!.textContent).toContain("Type a CIDR");
    type("10.41.0.60-10.41.0.10");
    expect(tab.querySelector("#dr-ic-err")!.textContent).toContain("first to last");
    expect(tab.querySelectorAll(".ic-net")).toHaveLength(4);
    (tab.querySelector('[data-dr-ic-remove="10.20.0.0/16"]') as HTMLElement).click();
    expect(Array.from(tab.querySelectorAll(".ic-net")).map((r) => r.textContent).join()).not.toContain("10.20.0.0/16");
    // "Inside" reads ranges too.
    expect(PDR._inEntry("10.41.0.30", "10.41.0.10-10.41.0.60")).toBe(true);
    expect(PDR._inEntry("10.41.0.61", "10.41.0.10-60")).toBe(false);
  });

  it("Discovered networks: all of them by default, counted by the server; unticked, a Which networks? builder that saves its tree", async () => {
    const tab = mount({ ...SETTINGS, settings: { ...SETTINGS.settings, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [], networkFilter: null } } });
    const disc = tab.querySelector('input[value="discovered"]') as HTMLInputElement;
    change(disc, () => { disc.checked = true; });
    expect((tab.querySelector("#dr-net-all") as HTMLInputElement).checked).toBe(true);
    await wait(0);
    expect(netPreviews.at(-1)).toEqual({ networkFilter: null });
    expect(tab.querySelector("#dr-net-preview")!.textContent).toContain("All 2 networks in IP management.");
    expect(tab.querySelectorAll("#dr-net-preview .ic-net")).toHaveLength(2);
    expect(tab.querySelector("#dr-auto-panel")!.textContent).toContain("(inside these networks)");

    const all = tab.querySelector("#dr-net-all") as HTMLInputElement;
    change(all, () => { all.checked = false; });
    const row = tab.querySelector("#dr-net-root .scr-row")!;
    expect(row).toBeTruthy();
    expect((row.querySelector(".scr-field") as HTMLSelectElement).value).toBe("network");
    const op = row.querySelector(".scr-op") as HTMLSelectElement;
    change(op, () => { op.value = "notInSubnetNamed"; });
    const val = row.querySelector(".scr-value") as HTMLInputElement;
    expect(val.placeholder).toContain("network name");
    val.value = "*guest*";
    val.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(400);
    expect(netPreviews.at(-1)).toEqual({ networkFilter: { op: "and", children: [{ field: "network", operator: "notInSubnetNamed", value: "*guest*" }] } });
    expect(tab.querySelector("#dr-net-preview")!.textContent).toContain("1 network of 2 in IP management match.");

    await PDR.save();
    expect(settingSaves[0].settings.autoRegister).toEqual({
      enabled: true, scope: "discovered", cidrs: [],
      networkFilter: { op: "and", children: [{ field: "network", operator: "notInSubnetNamed", value: "*guest*" }] },
    });
  });

  it("an empty Which networks? condition is caught before the server is asked", async () => {
    const tab = mount({ ...SETTINGS, settings: { ...SETTINGS.settings, autoRegister: { enabled: true, scope: "discovered", cidrs: [], networkFilter: { op: "and", children: [{ field: "network", operator: "inCidr", value: "10.0.0.0/8" }] } } } });
    expect((tab.querySelector("#dr-net-all") as HTMLInputElement).checked).toBe(false);
    const val = tab.querySelector("#dr-net-root .scr-value") as HTMLInputElement;
    expect(val.value).toBe("10.0.0.0/8");
    val.value = "";
    val.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(400);
    expect(tab.querySelector("#dr-net-preview")!.textContent).toContain("needs a value");
    await expect(PDR.save()).rejects.toThrow(/Which networks/);
    expect(settingSaves).toEqual([]);
  });

  it("Approving their own browsers: Nobody by default; a choice is saved and its hint explains it", async () => {
    const tab = mount();
    const off = tab.querySelector('input[name="dr-selfapp"][value="off"]') as HTMLInputElement;
    expect(off.checked).toBe(true);
    // Nobody needs no explanation: the hint is empty and hidden.
    expect(tab.querySelector("#dr-selfapp-hint")!.textContent).toBe("");
    expect((tab.querySelector("#dr-selfapp-hint") as HTMLElement).hidden).toBe(true);
    const admins = tab.querySelector('input[name="dr-selfapp"][value="admins"]') as HTMLInputElement;
    change(admins, () => { admins.checked = true; });
    expect(tab.querySelector("#dr-selfapp-hint")!.textContent).toContain("An administrator signing in on a new browser");
    expect(PDR.isDirty()).toBe(true);
    await PDR.save();
    expect(settingSaves[0].settings.selfApproval).toBe("admins");
  });
});

describe("Browser Registration tab — saving", () => {
  it("a change that lets more in saves at once, with no question", async () => {
    const tab = mount();
    const life = tab.querySelector('[data-dr-num="lifetimeDays"]') as HTMLInputElement;
    change(life, () => { life.value = "90"; });
    expect(await PDR.save()).toBe(true);
    expect(document.querySelector(".modal-overlay")).toBeNull();
    expect(settingSaves).toHaveLength(1);
    expect(settingSaves[0]).toEqual({ settings: expect.objectContaining({ lifetimeDays: 90 }) });
    expect(PDR.isDirty()).toBe(false);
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
  it("Administrators ticked, the chosen roles, tags and people as pills, the new wording, and how each is reached", () => {
    const tab = mount();
    expect((tab.querySelector("#dr-admins") as HTMLInputElement).checked).toBe(true);
    // No list of role checkboxes on the tab: roles are chosen in a dialog.
    expect(tab.querySelector("[data-dr-role]")).toBeNull();
    const chips = tab.querySelector("#dr-chips")!.textContent!;
    expect(chips).toContain("Role: helpdesk");
    expect(chips).toContain("Tag: Service Desk");
    expect(chips).toContain("rkhan (Rahul Khan)");
    expect(["#dr-choose-roles", "#dr-choose-tags", "#dr-choose-people"].map((id) => tab.querySelector(id)!.textContent))
      .toEqual(["Choose Roles", "Choose Tags", "Choose People"]);
    expect(tab.querySelector("#dr-appr-head")!.textContent).toContain("Select Browser Registration Approvers. At least one selection must be made.");
    expect(tab.querySelector("#dr-appr-head")!.textContent).toContain("email, push or both");
    expect(tab.querySelector("#dr-summary")!.textContent)
      .toBe("4 people (2 by email, 1 by push). 1 has no email address or push device, so they won't be notified.");
    expect(validity).toEqual([true]);
  });

  it("Choose Roles offers only the choosable roles, and the picks show as pills", () => {
    const tab = mount();
    (tab.querySelector("#dr-choose-roles") as HTMLElement).click();
    const ov = document.querySelector(".modal-overlay")!;
    expect([...ov.querySelectorAll("tr[data-dr-role-row]")].map((tr) => tr.getAttribute("data-dr-role-row"))).toEqual(["r-help", "r-ops"]);
    expect((ov.querySelector('tr[data-dr-role-row="r-help"] input') as HTMLInputElement).checked).toBe(true);
    (ov.querySelector('tr[data-dr-role-row="r-ops"] td:nth-child(2)') as HTMLElement).click();
    expect(ov.querySelector("#dr-role-count")!.textContent).toBe("2 selected");
    (ov.querySelector("[data-dr-ok]") as HTMLElement).click();
    expect(tab.querySelector("#dr-chips")!.textContent).toContain("Role: operators");
    (tab.querySelector('[data-dr-remove-role="r-help"]') as HTMLElement).click();
    expect(tab.querySelector("#dr-chips")!.textContent).not.toContain("Role: helpdesk");
    expect(PDR.isDirty()).toBe(true);
  });

  it("a stored role that may no longer be chosen is not shown and does not mark the tab changed", () => {
    APPROVERS.config.roleIds.push("r-bot");
    try {
      const tab = mount();
      expect(tab.querySelector("#dr-chips")!.textContent).not.toContain("ci-bot");
      expect(PDR.isDirty()).toBe(false);
    } finally {
      APPROVERS.config.roleIds.pop();
    }
  });

  it("deselecting Administrators is allowed; when nobody would be emailed, Save is held", async () => {
    const tab = mount();
    nextPreview = { approvers: 1, withoutEmail: 1, byEmail: 0, byPush: 0, unreachable: 1, pushOn: false };
    const admins = tab.querySelector("#dr-admins") as HTMLInputElement;
    change(admins, () => { admins.checked = false; });
    await wait();
    expect(previews.at(-1)).toMatchObject({ admins: false });
    expect(validity.at(-1)).toBe(false);
    expect(PDR.blocked()).toBe(true);
    const sum = tab.querySelector("#dr-summary")!;
    expect(sum.textContent).toMatch(/Nobody on this list can be notified/);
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
    expect(tab.querySelector("#dr-chips")!.textContent).toBe("");
    expect((tab.querySelector("#dr-admins") as HTMLInputElement).checked).toBe(true);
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
