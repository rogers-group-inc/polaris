/**
 * tests/unit/assetTelemetryService.test.ts — the write paths of the telemetry
 * family moved out of routes/assets/telemetry.ts (CQ-B062 slice 2): a CHANGED
 * process log glob needs Agent Deploy and a sane shape (rule 107) while a
 * resave of the current one does not, and an interface comment clears on an
 * empty string and upserts otherwise.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ sync: vi.fn(), eff: vi.fn(),
}));
vi.mock("../../src/services/assetDetailReadService.js", () => ({ getEffectiveMonitorSettings: m.eff }));
vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
beforeEach(() => resetEventLogStub());
vi.mock("../../src/services/descriptionSyncService.js", () => ({ syncDescriptionsOnSave: m.sync }));
const w = vi.hoisted(() => ({ publish: vi.fn(async (_id: string) => undefined) }));
vi.mock("../../src/services/agentCommandWake.js", () => ({ publishServiceLogCollect: w.publish }));
vi.mock("../../src/services/logFlagRuleService.js", () => ({ evaluateLogFlags: async (_a: string, _u: string, rows: unknown[]) => rows }));

import { setProcessLogConfig, setInterfaceComment, getCustomWidgetPolling, requestServiceLogCollect, getServiceLogs } from "../../src/services/assetTelemetryService.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

const db = {
  cfgFindUnique: stubbed(prisma.assetProcessConfig.findUnique),
  cfgUpsert: stubbed(prisma.assetProcessConfig.upsert),
  assetFindUnique: stubbed(prisma.asset.findUnique),
  ovDeleteMany: stubbed(prisma.assetInterfaceOverride.deleteMany),
  ovUpsert: stubbed(prisma.assetInterfaceOverride.upsert),
};

beforeEach(() => {
  resetDbStub();
  for (const f of Object.values(m)) f.mockReset();
  db.cfgUpsert.mockImplementation(async ({ update }: any) => ({ name: "nginx", detectedUnit: null, ...update }));
});

describe("requestServiceLogCollect", () => {
  const agentAsset = (version: string | null, units = ["sshd.service"]) =>
    ({ monitoredServices: units, managedAgent: { id: "ma-1", agentVersion: version } });
  beforeEach(() => w.publish.mockClear());

  it("nudges a 0.30.0+ agent for a monitored unit", async () => {
    db.assetFindUnique.mockResolvedValue(agentAsset("0.30.0"));
    await expect(requestServiceLogCollect("as-1", "sshd.service", 1_000_000)).resolves.toEqual({ requested: true });
    expect(w.publish).toHaveBeenCalledWith("ma-1");
  });
  it("refuses an unmonitored unit without nudging", async () => {
    db.assetFindUnique.mockResolvedValue(agentAsset("0.30.0"));
    await expect(requestServiceLogCollect("as-2", "crond.service", 1_000_000)).resolves.toEqual({ requested: false, reason: "not-monitored" });
    expect(w.publish).not.toHaveBeenCalled();
  });
  it("names an agent too old to answer, and a host with none", async () => {
    db.assetFindUnique.mockResolvedValue(agentAsset("0.29.3"));
    await expect(requestServiceLogCollect("as-3", "sshd.service", 1_000_000)).resolves.toEqual({ requested: false, reason: "agent-too-old", agentVersion: "0.29.3" });
    db.assetFindUnique.mockResolvedValue({ monitoredServices: ["sshd.service"], managedAgent: null });
    await expect(requestServiceLogCollect("as-3", "sshd.service", 1_000_000)).resolves.toEqual({ requested: false, reason: "no-agent" });
    expect(w.publish).not.toHaveBeenCalled();
  });
  it("holds a second press on the same asset for 5 s", async () => {
    db.assetFindUnique.mockResolvedValue(agentAsset("0.30.1"));
    await requestServiceLogCollect("as-4", "sshd.service", 2_000_000);
    await expect(requestServiceLogCollect("as-4", "sshd.service", 2_004_999)).resolves.toEqual({ requested: false, reason: "cooldown" });
    await expect(requestServiceLogCollect("as-4", "sshd.service", 2_005_000)).resolves.toEqual({ requested: true });
    expect(w.publish).toHaveBeenCalledTimes(2);
  });
  it("404s an unknown asset", async () => {
    db.assetFindUnique.mockResolvedValue(null);
    await expect(requestServiceLogCollect("nope", "sshd.service")).rejects.toMatchObject({ httpStatus: 404 });
  });
});

describe("getServiceLogs", () => {
  it("says whether the unit is monitored now", async () => {
    stubbed(prisma.assetServiceLogSample.findMany).mockResolvedValue([]);
    db.assetFindUnique.mockResolvedValue({ monitoredServices: ["sshd.service"] });
    await expect(getServiceLogs("a", "sshd.service", 10, null, false)).resolves.toMatchObject({ monitored: true, logs: [] });
    await expect(getServiceLogs("a", "crond.service", 10, null, false)).resolves.toMatchObject({ monitored: false });
  });
});

describe("setProcessLogConfig", () => {
  it("refuses a NEW glob without Agent Deploy", async () => {
    db.cfgFindUnique.mockResolvedValue({ logPathGlob: null });
    await expect(setProcessLogConfig("a", "nginx", { logPathGlob: "/var/log/nginx/*.log" }, false, "op")).rejects.toMatchObject({ httpStatus: 403 });
    expect(db.cfgUpsert).not.toHaveBeenCalled();
  });
  it("refuses a UNC / relative glob even with Agent Deploy", async () => {
    db.cfgFindUnique.mockResolvedValue({ logPathGlob: null });
    await expect(setProcessLogConfig("a", "nginx", { logPathGlob: "\\\\server\\share\\x.log" }, true, "op")).rejects.toMatchObject({ httpStatus: 400 });
  });
  it("lets an assets:write caller resave the glob as it stands", async () => {
    db.cfgFindUnique.mockResolvedValue({ logPathGlob: "/var/log/nginx/*.log" });
    const r = await setProcessLogConfig("a", "nginx", { logPathGlob: "/var/log/nginx/*.log", notes: "n" }, false, "op");
    expect(r.config).toMatchObject({ logPathGlob: "/var/log/nginx/*.log", notes: "n" });
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ action: "asset.process.log_config_set", actor: "op" });
  });
  it("clearing the glob needs no lookup and no grant", async () => {
    await setProcessLogConfig("a", "nginx", { logPathGlob: null }, false, "op");
    expect(db.cfgFindUnique).not.toHaveBeenCalled();
    expect(db.cfgUpsert).toHaveBeenCalled();
  });
});

describe("getCustomWidgetPolling", () => {
  const eff = (sec: number, tier: string) => ({ resolved: { temperatureIntervalSeconds: sec }, provenance: { temperatureIntervalSeconds: tier } });
  const snmp = (name: string) => ({ name, type: "snmp" });
  const base = { customWidgetPolling: null, customWidgetCredential: null, temperatureCredential: null, cpuMemoryCredential: null, monitorCredential: null, discoveredByIntegration: null };

  it("names the first SNMP credential in the collector's order, on the hardware-sensor interval", async () => {
    m.eff.mockResolvedValue(eff(300, "class"));
    db.assetFindUnique.mockResolvedValue({ ...base, temperatureCredential: { name: "ssh-ops", type: "ssh" }, cpuMemoryCredential: snmp("core-v3"), monitorCredential: snmp("fallback") });
    expect(await getCustomWidgetPolling("a")).toEqual({ method: "snmp", credentialName: "core-v3", credentialFrom: "asset", intervalSec: 300, tier: "class" });
    db.assetFindUnique.mockResolvedValue({ ...base, customWidgetCredential: snmp("widgets"), cpuMemoryCredential: snmp("core-v3") });
    expect((await getCustomWidgetPolling("a"))!.credentialName).toBe("widgets");
  });

  it("falls back to a Fortinet integration's SNMP settings, and to nothing elsewhere", async () => {
    m.eff.mockResolvedValue(eff(60, "integration"));
    db.assetFindUnique.mockResolvedValue({ ...base, discoveredByIntegration: { name: "FMG-East", type: "fortimanager" } });
    expect(await getCustomWidgetPolling("a")).toMatchObject({ credentialName: "FMG-East", credentialFrom: "integration" });
    db.assetFindUnique.mockResolvedValue({ ...base, discoveredByIntegration: { name: "vc", type: "vcenter" } });
    expect(await getCustomWidgetPolling("a")).toMatchObject({ credentialName: null, credentialFrom: null });
  });

  it("reports the legacy per-asset off switch, and nothing for an unknown asset", async () => {
    m.eff.mockResolvedValue(eff(60, "default"));
    db.assetFindUnique.mockResolvedValue({ ...base, customWidgetPolling: "disabled", monitorCredential: snmp("x") });
    expect((await getCustomWidgetPolling("a"))!.method).toBe("disabled");
    db.assetFindUnique.mockResolvedValue(null);
    expect(await getCustomWidgetPolling("nope")).toBeNull();
  });
});

describe("setInterfaceComment", () => {
  it("404s an unknown asset", async () => {
    db.assetFindUnique.mockResolvedValue(null);
    await expect(setInterfaceComment("x", "port1", "uplink", "op")).rejects.toMatchObject({ httpStatus: 404 });
  });
  it("an empty comment deletes the override and skips the device sync", async () => {
    db.assetFindUnique.mockResolvedValue({ id: "a", hostname: "sw1" });
    const r = await setInterfaceComment("a", "port1", "", "op");
    expect(db.ovDeleteMany).toHaveBeenCalledWith({ where: { assetId: "a", ifName: "port1" } });
    expect(m.sync).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: true, ifName: "port1", description: null });
  });
  it("a comment upserts the override and asks Description Sync", async () => {
    db.assetFindUnique.mockResolvedValue({ id: "a", hostname: "sw1" });
    m.sync.mockResolvedValue({ pushed: 1 });
    const r = await setInterfaceComment("a", "port1", "uplink", "op");
    expect(db.ovUpsert.mock.calls[0][0].create).toMatchObject({ assetId: "a", ifName: "port1", description: "uplink", updatedBy: "op" });
    expect(m.sync).toHaveBeenCalledWith({ assetId: "a", scope: "interface", ifName: "port1", actor: "op" });
    expect(r).toMatchObject({ description: "uplink", sync: { pushed: 1 } });
  });
});
