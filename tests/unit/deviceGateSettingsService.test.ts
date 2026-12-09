/**
 * tests/unit/deviceGateSettingsService.test.ts — rule 212(d): the Browser
 * Registration tab's save. Which changes weaken the gate (and so need
 * confirming, email every approver and write a warning Event); that turning
 * the gate on is refused unless this browser and an approver are registered;
 * that a field the environment sets keeps its value; Custom ranges
 * validation; Discovered networks and its "Which networks?" filter; the
 * Self-approval setting (rule 212(e)); and that an unreadable settings row
 * fails closed.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  stored: undefined as unknown,
  readFails: false,
  saved: [] as unknown[],
  events: [] as Array<Record<string, unknown>>,
  weakened: [] as unknown[],
  env: {} as Record<string, string>,
  myBrowser: 1,
  approvers: [{ id: "a1" }],
  approversWithBrowser: 1,
  subnets: [] as Array<{ cidr: string; name: string }>,
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: async () => {
        if (h.readFails) throw new Error("db down");
        return h.stored === undefined ? null : { value: h.stored };
      },
      upsert: async ({ create }: { create: { value: unknown } }) => {
        h.saved.push(create.value);
        h.stored = create.value;
      },
    },
    userDevice: { count: async () => h.myBrowser },
    user: { count: async () => h.approversWithBrowser },
    subnet: { findMany: async () => h.subnets },
  },
}));
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent: async (e: Record<string, unknown>) => void h.events.push(e) }));
vi.mock("../../src/services/deviceApproverService.js", () => ({ resolveDeviceApprovers: async () => h.approvers }));
vi.mock("../../src/services/deviceRegistrationNotifyService.js", () => ({
  notifyGateWeakened: async (changes: unknown) => void h.weakened.push(changes),
}));

import { DEVICE_GATE_DEFAULTS, resetDeviceGateEnvForTests, type DeviceGateSettings } from "../../src/utils/deviceGateConfig.js";
import { resetDiscoveredNetworksForTests } from "../../src/services/deviceGateNetworkService.js";
import type { ScopeConditionGroup } from "../../src/services/notificationTypes/scopeConditions.js";
import {
  GateEnableRefused,
  WeakenNeedsConfirm,
  deviceGateConfig,
  getDeviceGateSettingsView,
  resetDeviceGateSettingsForTests,
  rangesWithin,
  resetEnvLockedStoredFields,
  saveDeviceGateSettings,
  validateDeviceGateInput,
  weakeningChanges,
  withEnvFieldsDefaulted,
} from "../../src/services/deviceGateSettingsService.js";

const ON: DeviceGateSettings = { ...DEVICE_GATE_DEFAULTS, enabled: true };
const ctx = { actor: "admin", userId: "u1", sessionDeviceId: "d1", ip: "10.0.0.5" };
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("POLARIS_DEVICE_")) delete process.env[k];
  resetDeviceGateEnvForTests();
  resetDeviceGateSettingsForTests();
  resetDiscoveredNetworksForTests();
  Object.assign(h, { stored: undefined, readFails: false, saved: [], events: [], weakened: [], myBrowser: 1, approvers: [{ id: "a1" }], approversWithBrowser: 1, subnets: [] });
});

describe("weakeningChanges", () => {
  it("turning the gate off, Self-Registration on, a longer expiry and a higher limit weaken", () => {
    const after = { ...ON, enabled: false, selfRegistration: true, lifetimeDays: 60, maxActive: 8 };
    expect(weakeningChanges(ON, after).map((c) => c.label)).toEqual([
      "Require Browser Registration", "Self-Registration", "Expire a browser not seen for", "Registered browsers per person",
    ]);
    expect(weakeningChanges(ON, after)[2]).toEqual({ label: "Expire a browser not seen for", from: "30 days", to: "60 days" });
  });

  it("tightening is not weakening", () => {
    expect(weakeningChanges({ ...ON, selfRegistration: true, lifetimeDays: 60, maxActive: 8 }, ON)).toEqual([]);
    expect(weakeningChanges({ ...ON, enabled: false }, ON)).toEqual([]);
  });

  it("Auto-Registration: on, Custom → RFC 1918, or an added range weakens; a removed or narrower range does not", () => {
    const custom = (cidrs: string[]) => ({ ...ON, autoRegister: { enabled: true, scope: "custom" as const, cidrs, networkFilter: null } });
    expect(weakeningChanges(ON, { ...ON, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [], networkFilter: null } })).toHaveLength(1);
    expect(weakeningChanges(custom(["10.1.0.0/16"]), { ...ON, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [], networkFilter: null } })).toHaveLength(1);
    expect(weakeningChanges(custom(["10.1.0.0/16"]), custom(["10.1.0.0/16", "10.2.0.0/16"]))).toHaveLength(1);
    expect(weakeningChanges(custom(["10.1.0.0/16", "10.2.0.0/16"]), custom(["10.1.0.0/16"]))).toEqual([]);
    expect(weakeningChanges(custom(["10.0.0.0/8"]), custom(["10.1.0.0/16"]))).toEqual([]);
    expect(weakeningChanges({ ...ON, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [], networkFilter: null } }, custom(["10.1.0.0/16"]))).toEqual([]);
  });
});

describe("validateDeviceGateInput", () => {
  it("refuses a range covering everything, or Custom with nothing listed; drops duplicates", () => {
    const bad = (cidrs: string[]) => ({ ...ON, autoRegister: { enabled: true, scope: "custom" as const, cidrs, networkFilter: null } });
    expect(() => validateDeviceGateInput(bad(["0.0.0.0/0"]))).toThrow(/every address/);
    expect(() => validateDeviceGateInput(bad(["::/0"]))).toThrow(/every address/);
    expect(() => validateDeviceGateInput(bad([]))).toThrow(/no range/);
    expect(validateDeviceGateInput(bad(["10.1.0.0/16", " 10.1.0.0/16 ", "10.2.0.0/16"])).autoRegister.cidrs).toEqual(["10.1.0.0/16", "10.2.0.0/16"]);
  });

  it("Private ranges keeps no Custom list, so a leftover one never trips the cap or a range check", () => {
    const leftover = Array.from({ length: 300 }, (_, i) => "10." + (i % 256) + "." + Math.floor(i / 256) + ".0/24").concat(["0.0.0.0/0"]);
    const out = validateDeviceGateInput({ ...ON, autoRegister: { enabled: true, scope: "rfc1918", cidrs: leftover, networkFilter: null } });
    expect(out.autoRegister).toEqual({ enabled: true, scope: "rfc1918", cidrs: [], networkFilter: null });
  });

  it("Custom takes single addresses and IPv4 ranges; a range covering everything is refused", () => {
    const custom = (cidrs: string[]) => ({ ...ON, autoRegister: { enabled: true, scope: "custom" as const, cidrs, networkFilter: null } });
    expect(validateDeviceGateInput(custom(["10.60.4.25", "10.41.0.10-10.41.0.60", "10.42.0.10-60"])).autoRegister.cidrs)
      .toEqual(["10.60.4.25", "10.41.0.10-10.41.0.60", "10.42.0.10-60"]);
    expect(() => validateDeviceGateInput(custom(["0.0.0.0-255.255.255.255"]))).toThrow(/every address/);
    expect(() => validateDeviceGateInput(custom(["10.0.0.9-10.0.0.1"]))).toThrow(/not a CIDR/);
    expect(() => validateDeviceGateInput(custom(["plant"]))).toThrow(/not a CIDR/);
  });

  it("Discovered keeps a valid filter, refuses a bad one, and drops what other choices left behind", () => {
    const filter = { op: "and" as const, children: [{ field: "network", operator: "notInSubnetNamed", value: "*guest*" }] };
    const disc = (networkFilter: unknown, cidrs: string[] = []) =>
      ({ ...ON, autoRegister: { enabled: true, scope: "discovered" as const, cidrs, networkFilter } }) as DeviceGateSettings;
    expect(validateDeviceGateInput(disc(filter, ["10.0.0.0/8"])).autoRegister).toEqual({ enabled: true, scope: "discovered", cidrs: [], networkFilter: filter });
    expect(validateDeviceGateInput(disc(null)).autoRegister.networkFilter).toBeNull();
    expect(() => validateDeviceGateInput(disc({ op: "and", children: [] }))).toThrow(/no conditions/);
    expect(() => validateDeviceGateInput(disc({ op: "and", children: [{ field: "network", operator: "inRange", value: "nope" }] }))).toThrow(/Which networks/);
    // A filter sent with another choice is not stored.
    const rfc = { ...ON, autoRegister: { enabled: true, scope: "rfc1918" as const, cidrs: [], networkFilter: filter } };
    expect(validateDeviceGateInput(rfc).autoRegister.networkFilter).toBeNull();
  });
});

describe("rangesWithin", () => {
  it("compares CIDRs, addresses and ranges by the addresses they cover", () => {
    expect(rangesWithin(["10.1.0.10-10.1.0.20"], ["10.1.0.0/24"])).toBe(true);
    expect(rangesWithin(["10.1.0.0/24"], ["10.1.0.0-10.1.0.127", "10.1.0.128-10.1.0.255"])).toBe(true);
    expect(rangesWithin(["10.1.0.0/23"], ["10.1.0.0/24"])).toBe(false);
    expect(rangesWithin(["10.9.9.9"], ["10.0.0.0/8"])).toBe(true);
  });
});

describe("weakening: Discovered networks and Self-approval", () => {
  const filter = { op: "and" as const, children: [{ field: "network", operator: "notInSubnetNamed", value: "*guest*" }] };
  const disc = (networkFilter: ScopeConditionGroup | null) => ({ ...ON, autoRegister: { enabled: true, scope: "discovered" as const, cidrs: [], networkFilter } });
  const custom = { ...ON, autoRegister: { enabled: true, scope: "custom" as const, cidrs: ["10.0.0.0/8"], networkFilter: null } };

  it("moving to Discovered from a fixed list always weakens (it follows IP management)", () => {
    expect(weakeningChanges(custom, disc(filter), { after: ["10.1.0.0/24"] }).map((c) => c.label)).toEqual(["Auto-Registration"]);
  });

  it("dropping the filter weakens; an unchanged filter does not; a narrower one does not", () => {
    expect(weakeningChanges(disc(filter), disc(null), { before: ["10.1.0.0/24"], after: ["10.1.0.0/24", "192.168.50.0/24"] })).toHaveLength(1);
    expect(weakeningChanges(disc(filter), disc(filter), { before: ["10.1.0.0/24"], after: ["10.1.0.0/24"] })).toEqual([]);
    const narrower = { op: "and" as const, children: [...filter.children, { field: "network", operator: "notInCidr", value: "10.2.0.0/16" }] };
    expect(weakeningChanges(disc(filter), disc(narrower), { before: ["10.1.0.0/24", "10.2.0.0/24"], after: ["10.1.0.0/24"] })).toEqual([]);
    const wider = { op: "or" as const, children: filter.children };
    expect(weakeningChanges(disc(filter), disc(wider), { before: ["10.1.0.0/24"], after: ["10.1.0.0/24", "10.2.0.0/24"] })).toHaveLength(1);
  });

  it("leaving Discovered for a list inside what it selected is not weakening", () => {
    const into = { ...ON, autoRegister: { enabled: true, scope: "custom" as const, cidrs: ["10.1.0.5"], networkFilter: null } };
    expect(weakeningChanges(disc(filter), into, { before: ["10.1.0.0/24"] })).toEqual([]);
  });

  it("allowing more people to approve their own browsers weakens; fewer does not", () => {
    expect(weakeningChanges(ON, { ...ON, selfApproval: "admins" })).toEqual([{ label: "Approving their own browsers", from: "Nobody", to: "Administrators" }]);
    expect(weakeningChanges({ ...ON, selfApproval: "admins" }, { ...ON, selfApproval: "approvers" })).toHaveLength(1);
    expect(weakeningChanges({ ...ON, selfApproval: "approvers" }, ON)).toEqual([]);
  });

  it("saving reads the networks IP management holds for the check", async () => {
    h.stored = disc(filter);
    h.subnets = [{ cidr: "10.1.0.0/24", name: "Plant 12" }, { cidr: "192.168.50.0/24", name: "Plant 12 guest" }];
    await expect(saveDeviceGateSettings(disc(null), ctx)).rejects.toBeInstanceOf(WeakenNeedsConfirm);
    const narrower = { op: "and" as const, children: [...filter.children, { field: "network", operator: "notInCidr", value: "10.1.0.0/24" }] };
    const r = await saveDeviceGateSettings(disc(narrower), ctx);
    expect(r.weakened).toEqual([]);
  });
});

describe("saveDeviceGateSettings", () => {
  it("a weakening change is refused until confirmed; confirmed, it saves, warns in Events and emails the approvers", async () => {
    h.stored = ON;
    const after = { ...ON, selfRegistration: true };
    await expect(saveDeviceGateSettings(after, ctx)).rejects.toBeInstanceOf(WeakenNeedsConfirm);
    expect(h.saved).toEqual([]);
    const r = await saveDeviceGateSettings(after, ctx, { confirmed: true });
    await flush();
    expect(r.weakened).toEqual([{ label: "Self-Registration", from: "Off", to: "On" }]);
    expect(h.saved).toHaveLength(1);
    expect(h.events.at(-1)).toMatchObject({ action: "settings.device_gate.updated", level: "warning", actor: "admin" });
    expect(h.weakened).toHaveLength(1);
  });

  it("a tightening change needs no confirmation, logs info and emails nobody", async () => {
    h.stored = { ...ON, lifetimeDays: 60 };
    await saveDeviceGateSettings(ON, ctx);
    await flush();
    expect(h.events.at(-1)).toMatchObject({ level: "info" });
    expect(h.weakened).toEqual([]);
  });

  it("turning the gate on is refused unless this browser and at least one approver are registered", async () => {
    h.myBrowser = 0;
    const e = await saveDeviceGateSettings(ON, ctx).catch((x) => x);
    expect(e).toBeInstanceOf(GateEnableRefused);
    expect(e.checks).toMatchObject({ ok: false, thisBrowserRegistered: false, approversWithBrowser: 1 });
    h.myBrowser = 1;
    h.approversWithBrowser = 0;
    await expect(saveDeviceGateSettings(ON, ctx)).rejects.toBeInstanceOf(GateEnableRefused);
    h.approversWithBrowser = 1;
    await expect(saveDeviceGateSettings(ON, ctx)).resolves.toBeTruthy();
    expect((await deviceGateConfig()).enabled).toBe(true);
  });

  it("a field the environment sets keeps the environment's value and is reported locked", async () => {
    process.env.POLARIS_DEVICE_TOKEN_LIFETIME_DAYS = "90";
    resetDeviceGateEnvForTests();
    h.stored = { ...DEVICE_GATE_DEFAULTS, lifetimeDays: 20 };
    await saveDeviceGateSettings({ ...DEVICE_GATE_DEFAULTS, lifetimeDays: 10 }, ctx);
    // The stored row holds the DEFAULT for the locked field (not 20, not 10)…
    expect((h.saved[0] as DeviceGateSettings).lifetimeDays).toBe(DEVICE_GATE_DEFAULTS.lifetimeDays);
    // …and the effective value is the environment's.
    const view = await getDeviceGateSettingsView();
    expect(view.settings.lifetimeDays).toBe(90);
    expect(view.locked).toEqual([{ field: "lifetimeDays", envVar: "POLARIS_DEVICE_TOKEN_LIFETIME_DAYS" }]);
  });

  it("removing every .env line puts each setting back to its default: the gate off, never a value stored earlier", async () => {
    process.env.POLARIS_DEVICE_GATE = "on";
    process.env.POLARIS_DEVICE_TOKEN_LIFETIME_DAYS = "90";
    resetDeviceGateEnvForTests();
    // A row saved before the .env took these over: gate on, 45 days.
    h.stored = { ...DEVICE_GATE_DEFAULTS, enabled: true, lifetimeDays: 45, maxActive: 8 };
    // Boot clears the stored values the .env now sets; others stay.
    expect((await resetEnvLockedStoredFields()).sort()).toEqual(["enabled", "lifetimeDays"]);
    expect(h.stored).toMatchObject({ enabled: false, lifetimeDays: DEVICE_GATE_DEFAULTS.lifetimeDays, maxActive: 8 });
    // A second boot writes nothing.
    h.saved = [];
    expect(await resetEnvLockedStoredFields()).toEqual([]);
    expect(h.saved).toEqual([]);
    // Lines removed, restart: defaults, gate off.
    for (const k of Object.keys(process.env)) if (k.startsWith("POLARIS_DEVICE_")) delete process.env[k];
    resetDeviceGateEnvForTests();
    resetDeviceGateSettingsForTests();
    const view = await getDeviceGateSettingsView();
    expect(view.locked).toEqual([]);
    expect(view.settings.enabled).toBe(false);
    expect(view.settings.lifetimeDays).toBe(DEVICE_GATE_DEFAULTS.lifetimeDays);
    expect(view.settings.maxActive).toBe(8);
  });

  it("boot never replaces an unreadable row (the fail-closed fallback is not saved)", async () => {
    process.env.POLARIS_DEVICE_GATE = "on";
    resetDeviceGateEnvForTests();
    h.readFails = true;
    expect(await resetEnvLockedStoredFields()).toEqual([]);
    expect(h.saved).toEqual([]);
  });

  it("withEnvFieldsDefaulted resets only the locked fields, Auto-Registration included", () => {
    const s: DeviceGateSettings = { ...DEVICE_GATE_DEFAULTS, enabled: true, maxActive: 9, autoRegister: { enabled: true, scope: "custom", cidrs: ["10.1.0.0/16"], networkFilter: null } };
    const out = withEnvFieldsDefaulted(s, ["enabled", "autoRegister"]);
    expect(out).toMatchObject({ enabled: false, maxActive: 9, autoRegister: { enabled: false, scope: "rfc1918", cidrs: [], networkFilter: null } });
    expect(s.autoRegister.cidrs).toEqual(["10.1.0.0/16"]); // the input is untouched
  });
});

describe("reading", () => {
  it("an unreadable settings row fails closed (gate on), unless the environment says otherwise", async () => {
    h.readFails = true;
    expect((await deviceGateConfig()).enabled).toBe(true);
    process.env.POLARIS_DEVICE_GATE = "off";
    resetDeviceGateEnvForTests();
    resetDeviceGateSettingsForTests();
    expect((await deviceGateConfig()).enabled).toBe(false);
  });

  it("an unreadable row after a good read keeps the last good value", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      h.stored = { ...DEVICE_GATE_DEFAULTS, enabled: false, lifetimeDays: 12 };
      expect((await deviceGateConfig()).lifetimeMs).toBe(12 * 86_400_000);
      // Past the cache, the row cannot be read: the last good value stands.
      vi.setSystemTime(Date.now() + 11_000);
      h.readFails = true;
      const cfg = await deviceGateConfig();
      expect(cfg.enabled).toBe(false);
      expect(cfg.lifetimeMs).toBe(12 * 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
