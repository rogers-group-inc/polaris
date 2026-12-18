/**
 * tests/unit/poeResetService.test.ts — services/poeResetService.ts (business
 * rule 225): power-cycling PoE on one port of a FortiLink-managed FortiSwitch.
 *
 * Pinned here: only the controlling gate's FortiManager / FortiGate
 * integration's `allowPoeReset` authorises it (the grant matrix shared with
 * reboot); a switch with no controller, no serial, an unmonitorable status, a
 * running flash or reboot is refused; the port must be one Polaris holds that
 * reports PoE; the switch is found on the gate by SERIAL and addressed by its
 * switch-id; every attempt writes one `asset.poe_reset` Event.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  state: {
    asset: null as Record<string, unknown> | null,
    gates: [] as Array<Record<string, unknown>>,
    integration: null as Record<string, unknown> | null,
    iface: null as Record<string, unknown> | null,
    flashRunning: false,
    rebootRunning: false,
  },
  gate: null as unknown,
}));

const fullAsset = (over: Record<string, unknown> = {}) => ({
  id: "sw-1", hostname: "S248-LAB", ipAddress: "172.30.37.161", dnsName: null, serialNumber: "S248EFTF20000000",
  manufacturer: "Fortinet", assetType: "switch", model: "S248EF", status: "active", monitored: true,
  fortinetTopology: { role: "fortiswitch", controllerFortigate: "HUB1-a", controllerSerial: "FGT61FTK20000000" },
  discoveredByIntegrationId: "int-1", lastRebootAt: null,
  monitorCredentialId: null, responseTimeCredentialId: null, cpuMemoryCredentialId: null, temperatureCredentialId: null,
  interfacesCredentialId: null, lldpCredentialId: null, customWidgetCredentialId: null, processesCredentialId: null, eventLogCredentialId: null,
  managedAgent: null,
  ...over,
});

const gateAsset = (over: Record<string, unknown> = {}) => fullAsset({
  id: "gate-1", hostname: "HUB1-a", serialNumber: "FGT61FTK20000000", assetType: "firewall", fortinetTopology: { role: "fortigate" }, ...over,
});

vi.mock("../../src/db.js", () => ({
  prisma: {
    asset: {
      findUnique: vi.fn(async () => h.state.asset),
      findMany: vi.fn(async () => h.state.gates),
    },
    integration: { findUnique: vi.fn(async () => h.state.integration) },
    assetInterface: { findUnique: vi.fn(async () => h.state.iface) },
    firmwareUpgradeRun: { findFirst: vi.fn(async () => (h.state.flashRunning ? { id: "fw-1" } : null)) },
    rebootRun: { findFirst: vi.fn(async () => (h.state.rebootRunning ? { id: "rb-1" } : null)) },
  },
}));
vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
vi.mock("../../src/services/reservationPushService.js", () => ({
  buildTransportForIntegration: vi.fn(async () => ({ kind: "direct-fortigate", fgConfig: { host: "172.30.128.101", port: 443, apiToken: "tok", verifySsl: false }, vdom: "root" })),
}));
vi.mock("../../src/services/rebootTransports.js", async (orig) => {
  const real = await orig<typeof import("../../src/services/rebootTransports.js")>();
  return { ...real, _rebootTransportSeams: { gateOps: () => h.gate, tcpUp: async () => false } };
});

import { getPoeResetAvailability, resetPoePort } from "../../src/services/poeResetService.js";
import { integrationActionGrant } from "../../src/services/rebootService.js";
import { RebootSendError } from "../../src/services/rebootTransports.js";

function fakeGate(over: Record<string, unknown> = {}) {
  const g = {
    label: "fake gate",
    managedSwitches: vi.fn(async () => [{ serial: "S248EFTF20000000", switchId: "LAB-SW1", status: "Connected", joinTime: 1 }]),
    poeReset: vi.fn(async () => ({})),
    close: vi.fn(async () => undefined),
    ...over,
  };
  h.gate = g;
  return g;
}

const FGT_INT = { id: "int-1", name: "lab-hub1", type: "fortigate", config: { host: "172.30.128.101", apiToken: "tok", allowPoeReset: true } };

beforeEach(() => {
  vi.clearAllMocks();
  resetEventLogStub();
  Object.assign(h.state, {
    asset: fullAsset(),
    gates: [gateAsset()],
    integration: { ...FGT_INT, config: { ...FGT_INT.config } },
    iface: { poeStatus: "delivering" },
    flashRunning: false,
    rebootRunning: false,
  });
  h.gate = null;
});

describe("integrationActionGrant (allowPoeReset)", () => {
  it("is off unless the integration carries the PoE flag — allowReboot alone does not grant it", () => {
    const r = integrationActionGrant({ ...FGT_INT, config: { host: "h", apiToken: "t", allowReboot: true } }, "HUB1-a", "allowPoeReset");
    expect(r).toEqual({ ok: false, why: '"Allow PoE resets" is off on the lab-hub1 integration' });
  });
  it("refuses a standalone FortiGate integration with no host or token", () => {
    const r = integrationActionGrant({ ...FGT_INT, config: { allowPoeReset: true } }, "HUB1-a", "allowPoeReset");
    expect(r.ok).toBe(false);
  });
  it("refuses FortiManager until the gate's device name is known, and in direct mode with no FortiGate token", () => {
    const fmg = { id: "int-2", name: "fmg", type: "fortimanager", config: { allowPoeReset: true } };
    expect(integrationActionGrant(fmg, null, "allowPoeReset").ok).toBe(false);
    expect(integrationActionGrant({ ...fmg, config: { allowPoeReset: true, useProxy: false } }, "HUB1-a", "allowPoeReset").ok).toBe(false);
    expect(integrationActionGrant(fmg, "HUB1-a", "allowPoeReset")).toEqual({ ok: true, label: "Integration API token (fmg)" });
  });
  it("refuses any other integration type", () => {
    expect(integrationActionGrant({ id: "x", name: "vc", type: "vcenter", config: { allowPoeReset: true } }, "HUB1-a", "allowPoeReset")).toEqual({ ok: false, why: "a vcenter integration cannot reset PoE on it" });
  });
});

describe("getPoeResetAvailability", () => {
  it("is available for a managed switch whose gate's integration allows it", async () => {
    expect(await getPoeResetAvailability("sw-1")).toEqual({
      state: "available", available: true, reason: null,
      via: { assetId: "gate-1", label: "HUB1-a" }, authority: "Integration API token (lab-hub1)",
    });
  });
  it("is unsupported for anything but a Fortinet switch", async () => {
    h.state.asset = fullAsset({ assetType: "access_point" });
    expect((await getPoeResetAvailability("sw-1")).state).toBe("unsupported");
    h.state.asset = fullAsset({ manufacturer: "Cisco" });
    expect((await getPoeResetAvailability("sw-1")).state).toBe("unsupported");
  });
  it("is not-managed when no controlling FortiGate is stamped", async () => {
    h.state.asset = fullAsset({ fortinetTopology: { role: "fortiswitch" } });
    expect((await getPoeResetAvailability("sw-1")).state).toBe("not-managed");
  });
  it("names the toggle when the integration does not allow it", async () => {
    h.state.integration = { ...FGT_INT, config: { host: "h", apiToken: "t" } };
    const r = await getPoeResetAvailability("sw-1");
    expect(r).toMatchObject({ state: "no-grant", available: false });
    expect(r.reason).toMatch(/Allow PoE resets/);
  });
  it("is blocked by a rule-10 status, a running flash or a running reboot", async () => {
    h.state.asset = fullAsset({ status: "decommissioned" });
    expect((await getPoeResetAvailability("sw-1")).state).toBe("blocked");
    h.state.asset = fullAsset();
    h.state.flashRunning = true;
    expect((await getPoeResetAvailability("sw-1")).reason).toMatch(/firmware upgrade/);
    h.state.flashRunning = false;
    h.state.rebootRunning = true;
    expect((await getPoeResetAvailability("sw-1")).reason).toMatch(/reboot/);
  });
});

describe("resetPoePort", () => {
  it("looks the switch up by serial, sends its switch-id and the port, and writes the Event", async () => {
    const g = fakeGate();
    const r = await resetPoePort({ assetId: "sw-1", port: "port5", actor: "alice" });
    expect(r).toEqual({ port: "port5", via: "HUB1-a", authority: "Integration API token (lab-hub1)", uncertain: null });
    expect(g.poeReset).toHaveBeenCalledWith("LAB-SW1", "port5");
    expect(g.close).toHaveBeenCalled();
    const ev = eventLog.logEvent.mock.calls.map((c) => c[0]);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ action: "asset.poe_reset", resourceId: "sw-1", actor: "alice", level: "warning", details: { port: "port5", switchId: "LAB-SW1", outcome: "sent" } });
  });
  it("refuses a port Polaris does not hold, or one that reports no PoE, before anything is sent", async () => {
    const g = fakeGate();
    h.state.iface = null;
    await expect(resetPoePort({ assetId: "sw-1", port: "port99", actor: "a" })).rejects.toMatchObject({ httpStatus: 400 });
    h.state.iface = { poeStatus: null };
    await expect(resetPoePort({ assetId: "sw-1", port: "port1", actor: "a" })).rejects.toThrow(/does not report PoE/);
    expect(g.poeReset).not.toHaveBeenCalled();
    expect(eventLog.logEvent).not.toHaveBeenCalled();
  });
  it("refuses with 409 when the integration does not allow it", async () => {
    h.state.integration = { ...FGT_INT, config: { host: "h", apiToken: "t" } };
    await expect(resetPoePort({ assetId: "sw-1", port: "port5", actor: "a" })).rejects.toMatchObject({ httpStatus: 409 });
  });
  it("fails, with an Event, when the gate does not list the switch's serial", async () => {
    const g = fakeGate({ managedSwitches: vi.fn(async () => [{ serial: "OTHER", switchId: "X", status: "Connected", joinTime: 1 }]) });
    await expect(resetPoePort({ assetId: "sw-1", port: "port5", actor: "a" })).rejects.toMatchObject({ httpStatus: 502 });
    expect(g.poeReset).not.toHaveBeenCalled();
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ action: "asset.poe_reset", details: { outcome: "failed" } });
  });
  it("passes a gate refusal back as 502 with its message", async () => {
    fakeGate({ poeReset: vi.fn(async () => { throw new RebootSendError("HTTP 403 permission denied"); }) });
    await expect(resetPoePort({ assetId: "sw-1", port: "port5", actor: "a" })).rejects.toThrow(/not sent: HTTP 403/);
  });
  it("reports a lost answer as uncertain rather than as a failure", async () => {
    fakeGate({ poeReset: vi.fn(async () => ({ uncertain: "socket hang up" })) });
    const r = await resetPoePort({ assetId: "sw-1", port: "port5", actor: "a" });
    expect(r.uncertain).toBe("socket hang up");
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ details: { outcome: "uncertain" } });
  });
});
