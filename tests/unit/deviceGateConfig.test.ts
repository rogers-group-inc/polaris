/**
 * tests/unit/deviceGateConfig.test.ts — rules 212(b) and 212(d): the browser
 * registration settings' environment overrides (a set variable wins and is
 * locked), the stored Setting's parser (never throws, defaults filled), the
 * merge, and the effective config.
 */

import { describe, it, expect } from "vitest";
import {
  DEVICE_GATE_DEFAULTS,
  autoRegisterCidrProblem,
  autoRegisterRanges,
  coversEverything,
  mergeDeviceGateSettings,
  parseDeviceGateEnv,
  parseStoredDeviceGateSettings,
  toDeviceGateConfig,
} from "../../src/utils/deviceGateConfig.js";

const DAY = 86_400_000;

describe("parseDeviceGateEnv", () => {
  it("with nothing set, overrides and locks nothing", () => {
    expect(parseDeviceGateEnv({})).toEqual({ overrides: {}, locked: [], retired: [] });
    expect(parseDeviceGateEnv({ POLARIS_DEVICE_GATE: "  " }).locked).toEqual([]);
  });

  it("reads on/off and the numbers, and locks each field it sets", () => {
    const r = parseDeviceGateEnv({
      POLARIS_DEVICE_GATE: "on",
      POLARIS_DEVICE_TOKEN_LIFETIME_DAYS: "90",
      POLARIS_DEVICE_TOKEN_GRACE_SECONDS: "120",
      POLARIS_DEVICE_PENDING_MAX: "5",
      POLARIS_DEVICE_ENROLL_CODE_MINUTES: "30",
    });
    expect(r.overrides).toEqual({ enabled: true, lifetimeDays: 90, graceSeconds: 120, pendingMax: 5, enrollCodeMinutes: 30 });
    expect(r.locked).toEqual(["enabled", "lifetimeDays", "graceSeconds", "pendingMax", "enrollCodeMinutes"]);
    expect(parseDeviceGateEnv({ POLARIS_DEVICE_GATE: "off" }).overrides.enabled).toBe(false);
  });

  it("refuses a value it does not understand (a typo stops the boot)", () => {
    expect(() => parseDeviceGateEnv({ POLARIS_DEVICE_GATE: "maybe" })).toThrow(/POLARIS_DEVICE_GATE/);
    expect(() => parseDeviceGateEnv({ POLARIS_DEVICE_TOKEN_LIFETIME_DAYS: "0" })).toThrow(/1 to 400/);
    expect(() => parseDeviceGateEnv({ POLARIS_DEVICE_TOKEN_LIFETIME_DAYS: "12.5" })).toThrow();
  });

  it("Auto-Registration: rfc1918 or a list; a range covering everything stops the boot", () => {
    expect(parseDeviceGateEnv({ POLARIS_DEVICE_GATE_AUTO_REGISTER: "on" }).overrides.autoRegister).toEqual({ enabled: true, scope: "rfc1918", cidrs: [], networkFilter: null });
    expect(parseDeviceGateEnv({ POLARIS_DEVICE_GATE_AUTO_REGISTER: "on", POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS: "rfc1918" }).overrides.autoRegister?.scope).toBe("rfc1918");
    const custom = parseDeviceGateEnv({ POLARIS_DEVICE_GATE_AUTO_REGISTER: "on", POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS: "10.20.0.0/16, 192.168.5.0/24" });
    expect(custom.overrides.autoRegister).toEqual({ enabled: true, scope: "custom", cidrs: ["10.20.0.0/16", "192.168.5.0/24"], networkFilter: null });
    expect(custom.locked).toEqual(["autoRegister"]);
    expect(() => parseDeviceGateEnv({ POLARIS_DEVICE_GATE_AUTO_REGISTER: "on", POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS: "0.0.0.0/0" })).toThrow(/every address/);
    expect(() => parseDeviceGateEnv({ POLARIS_DEVICE_GATE_AUTO_REGISTER: "on", POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS: "not-a-range" })).toThrow();
  });

  it("the retired internal-exemption variables are reported, not obeyed", () => {
    const r = parseDeviceGateEnv({ POLARIS_DEVICE_GATE_INTERNAL_EXEMPT: "on", POLARIS_DEVICE_GATE_INTERNAL_CIDRS: "10.0.0.0/8" });
    expect(r.retired).toEqual(["POLARIS_DEVICE_GATE_INTERNAL_EXEMPT", "POLARIS_DEVICE_GATE_INTERNAL_CIDRS"]);
    expect(r.overrides).toEqual({});
  });
});

describe("parseStoredDeviceGateSettings", () => {
  it("a missing row is the defaults: gate off, 30 days, 15-minute codes, 5 browsers each", () => {
    expect(parseStoredDeviceGateSettings(undefined)).toEqual(DEVICE_GATE_DEFAULTS);
    expect(DEVICE_GATE_DEFAULTS).toMatchObject({ enabled: false, lifetimeDays: 30, enrollCodeMinutes: 15, maxActive: 5, pendingMax: 3, graceSeconds: 600 });
  });

  it("never throws: out-of-range numbers fall back, bad ranges are dropped", () => {
    const s = parseStoredDeviceGateSettings({
      enabled: true,
      lifetimeDays: 9999,
      maxActive: 0,
      selfRegistration: "yes",
      autoRegister: { enabled: true, scope: "custom", cidrs: ["10.1.0.0/16", "::/0", 5, "junk"] },
    });
    expect(s).toMatchObject({ enabled: true, lifetimeDays: 30, maxActive: 5, selfRegistration: false });
    expect(s.autoRegister).toEqual({ enabled: true, scope: "custom", cidrs: ["10.1.0.0/16"], networkFilter: null });
    expect(() => parseStoredDeviceGateSettings("garbage")).not.toThrow();
  });
});

describe("merge and effective config", () => {
  it("the environment's values win", () => {
    const stored = { ...DEVICE_GATE_DEFAULTS, enabled: true, lifetimeDays: 10 };
    const merged = mergeDeviceGateSettings(stored, { overrides: { enabled: false } });
    expect(merged).toMatchObject({ enabled: false, lifetimeDays: 10 });
  });

  it("converts to milliseconds and expands the ranges", () => {
    const cfg = toDeviceGateConfig({ ...DEVICE_GATE_DEFAULTS, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [], networkFilter: null } });
    expect(cfg.lifetimeMs).toBe(30 * DAY);
    expect(cfg.enrollCodeMs).toBe(15 * 60_000);
    expect(cfg.autoRegister).toBe(true);
    expect(cfg.autoRegisterCidrs).toEqual(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]);
  });

  it("Custom with no ranges registers nobody", () => {
    const cfg = toDeviceGateConfig({ ...DEVICE_GATE_DEFAULTS, autoRegister: { enabled: true, scope: "custom", cidrs: [], networkFilter: null } });
    expect(cfg.autoRegister).toBe(false);
    expect(autoRegisterRanges({ enabled: true, scope: "custom", cidrs: ["10.5.0.0/16"], networkFilter: null })).toEqual(["10.5.0.0/16"]);
  });

  it("range checks", () => {
    expect(coversEverything("0.0.0.0/0")).toBe(true);
    expect(coversEverything("::/0")).toBe(true);
    expect(coversEverything("10.0.0.0/8")).toBe(false);
    expect(autoRegisterCidrProblem("10.0.0.0/8")).toBeNull();
    expect(autoRegisterCidrProblem("10.1.2.3")).toBeNull();
    expect(autoRegisterCidrProblem("")).toMatch(/empty/);
    expect(autoRegisterCidrProblem("10.1.2.10-10.1.2.50")).toBeNull();
    expect(autoRegisterCidrProblem("10.1.2.10-50")).toBeNull();
    expect(coversEverything("0.0.0.0-255.255.255.255")).toBe(true);
    expect(autoRegisterCidrProblem("10.1.2.50-10.1.2.10")).toMatch(/not a CIDR/);
  });

  it("Discovered: on with no ranges, the filter carried through", () => {
    const filter = { op: "and" as const, children: [{ field: "network", operator: "inCidr", value: "10.0.0.0/8" }] };
    const cfg = toDeviceGateConfig({ ...DEVICE_GATE_DEFAULTS, autoRegister: { enabled: true, scope: "discovered", cidrs: [], networkFilter: filter } });
    expect(cfg).toMatchObject({ autoRegister: true, autoRegisterScope: "discovered", autoRegisterCidrs: [], autoRegisterNetworkFilter: filter });
  });
});

describe("stored: Discovered networks and Self-approval (rules 212(d), 212(e))", () => {
  it("keeps a valid filter and the self-approval choice", () => {
    const filter = { op: "or", children: [{ field: "network", operator: "inSubnetNamed", value: "Plant-*" }] };
    const s = parseStoredDeviceGateSettings({ autoRegister: { enabled: true, scope: "discovered", networkFilter: filter }, selfApproval: "admins" });
    expect(s.autoRegister).toEqual({ enabled: true, scope: "discovered", cidrs: [], networkFilter: filter });
    expect(s.selfApproval).toBe("admins");
  });

  it("a corrupt filter selects nothing (never every network); an unknown self-approval value is Nobody", () => {
    const s = parseStoredDeviceGateSettings({ autoRegister: { enabled: true, scope: "discovered", networkFilter: { op: "and", children: [{ field: "x" }] } }, selfApproval: "everyone" });
    expect(s.autoRegister.networkFilter).toEqual({ op: "or", children: [] });
    expect(s.selfApproval).toBe("off");
  });

  it("defaults: Nobody, no filter", () => {
    expect(DEVICE_GATE_DEFAULTS.selfApproval).toBe("off");
    expect(parseStoredDeviceGateSettings({}).autoRegister.networkFilter).toBeNull();
  });

  it("the environment can choose Discovered (all networks)", () => {
    const env = parseDeviceGateEnv({ POLARIS_DEVICE_GATE_AUTO_REGISTER: "on", POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS: "discovered" });
    expect(env.overrides.autoRegister).toEqual({ enabled: true, scope: "discovered", cidrs: [], networkFilter: null });
  });
});
