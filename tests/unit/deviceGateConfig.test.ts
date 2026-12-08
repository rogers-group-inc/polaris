/**
 * tests/unit/deviceGateConfig.test.ts — rule 212(b)'s environment settings:
 * off unless asked for, defaults as specified, and a typo stops the boot
 * instead of running with a setting nobody chose.
 */

import { describe, it, expect } from "vitest";
import { parseDeviceGateConfig } from "../../src/utils/deviceGateConfig.js";

const DAY = 86_400_000;

describe("parseDeviceGateConfig", () => {
  it("defaults: gate off, 90-day tokens, 10-minute grace, 3 pending, 15-minute codes, no exemption", () => {
    expect(parseDeviceGateConfig({})).toEqual({
      enabled: false,
      lifetimeMs: 90 * DAY,
      graceMs: 600_000,
      pendingMax: 3,
      enrollCodeMs: 15 * 60_000,
      internalExempt: false,
      internalCidrs: [],
    });
  });

  it("reads on/off and the numbers", () => {
    const c = parseDeviceGateConfig({
      POLARIS_DEVICE_GATE: "on",
      POLARIS_DEVICE_TOKEN_LIFETIME_DAYS: "30",
      POLARIS_DEVICE_TOKEN_GRACE_SECONDS: "120",
      POLARIS_DEVICE_PENDING_MAX: "5",
      POLARIS_DEVICE_ENROLL_CODE_MINUTES: "10",
    });
    expect(c).toMatchObject({ enabled: true, lifetimeMs: 30 * DAY, graceMs: 120_000, pendingMax: 5, enrollCodeMs: 600_000 });
  });

  it("refuses a value it does not understand", () => {
    expect(() => parseDeviceGateConfig({ POLARIS_DEVICE_GATE: "maybe" })).toThrow(/POLARIS_DEVICE_GATE/);
    expect(() => parseDeviceGateConfig({ POLARIS_DEVICE_TOKEN_LIFETIME_DAYS: "0" })).toThrow(/LIFETIME_DAYS/);
    expect(() => parseDeviceGateConfig({ POLARIS_DEVICE_TOKEN_GRACE_SECONDS: "1.5" })).toThrow(/GRACE_SECONDS/);
  });

  it("the internal exemption needs explicit addresses, and a bad one stops the boot", () => {
    expect(() => parseDeviceGateConfig({ POLARIS_DEVICE_GATE_INTERNAL_EXEMPT: "on" })).toThrow(/INTERNAL_CIDRS/);
    expect(() => parseDeviceGateConfig({ POLARIS_DEVICE_GATE_INTERNAL_CIDRS: "10.0.0.0/8, nonsense" })).toThrow(/nonsense/);
    const c = parseDeviceGateConfig({ POLARIS_DEVICE_GATE_INTERNAL_EXEMPT: "on", POLARIS_DEVICE_GATE_INTERNAL_CIDRS: "10.0.0.0/8, 192.168.1.5" });
    expect(c.internalCidrs).toEqual(["10.0.0.0/8", "192.168.1.5"]);
  });
});
