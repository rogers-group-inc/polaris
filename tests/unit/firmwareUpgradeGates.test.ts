/**
 * tests/unit/firmwareUpgradeGates.test.ts
 *
 * What may start a firmware upgrade, and in which order the refusals come
 * (business rule 87). Every gate here is a reason a real device would have
 * been flashed wrongly: the wrong image, a device that is already dark, one
 * whose parent is mid-flash, no login to sign in with. The engine is mocked
 * out — this file is about the SYNCHRONOUS half of startFirmwareUpgrade and
 * the credential precedence it leans on.
 *
 * Also pinned: the hold is taken before the runner is scheduled (the same
 * ordering agentInstallMaintenanceHold.test.ts pins), and the runner never
 * writes Asset.osVersion.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => {
  const asset = {
    id: "asset-1", hostname: "lab-sw1", ipAddress: "10.0.0.5", dnsName: null, serialNumber: "S108FFTF23001234",
    manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF", osVersion: "7.4.3 build0542",
    status: "active", monitored: true, monitorStatus: "up", dependencySuppressed: false,
  };
  const primary = {
    id: "img-primary", manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF", platform: "S108FF",
    versionMajor: 7, versionMinor: 6, versionPatch: 8, build: 1164, versionLabel: "7.6.8 build1164", parsedFrom: "header",
    role: "primary", filename: "a.out", sizeBytes: 100, sha256: "aa", storagePath: "img-primary.out", notes: null, uploadedBy: null,
    uploadedAt: new Date("2026-09-20T00:00:00Z"),
  };
  const backup = { ...primary, id: "img-backup", role: "backup", versionMajor: 7, versionMinor: 6, versionPatch: 5, build: 1105, versionLabel: "7.6.5 build1105", sha256: "bb", storagePath: "img-backup.out", uploadedAt: new Date("2026-09-10T00:00:00Z") };
  const stale = { ...primary, id: "img-old", role: "backup", versionMajor: 7, versionMinor: 4, versionPatch: 0, build: 500, versionLabel: "7.4.0 build500", sha256: "cc" };
  const state = {
    asset: { ...asset } as Record<string, unknown>,
    images: [primary, backup] as Array<Record<string, unknown>>,
    bindings: [] as Array<Record<string, unknown>>,
    credentialConfig: { authMode: "form", username: "admin", password: "pw" } as Record<string, unknown>,
    activeRuns: [] as Array<{ assetId: string; asset: { hostname: string | null; ipAddress: string | null } }>,
    paths: new Map<string, string[]>(),
    mclag: [] as Array<{ matchedAssetId: string | null }>,
    created: [] as Array<Record<string, unknown>>,
    assetUpdates: [] as unknown[],
    engineOutcome: { outcome: "upgraded", verifiedVersion: "7.6.8 build1164" } as Record<string, unknown>,
    // The firmware hold as the runner re-reads it after the engine; null = the
    // device was unmonitored, so openMaintenanceHold took none.
    hold: null as { expiresAt: Date } | null,
    holdUpdates: [] as unknown[],
    // Monitoring answers on this poll (1-based); 0 = never.
    answerOnPoll: 0,
    monitorPolls: 0,
    order: [] as string[],
  };
  return {
    state, primary, backup, stale,
    openMaintenanceHold: vi.fn(async () => true),
    releaseMaintenanceHold: vi.fn(async () => true),
    resolveConnectionPath: vi.fn(async (id: string) => ({ hops: (state.paths.get(id) ?? []).map((hid) => ({ id: hid })) })),
    engineRun: vi.fn(async () => state.engineOutcome),
    stat: vi.fn(async () => ({ size: 100 })),
  };
});

vi.mock("../../src/db.js", () => ({
  prisma: {
    asset: {
      findUnique: vi.fn(async () => h.state.asset),
      findMany: vi.fn(async () => []),
      update: vi.fn(async (args: unknown) => { h.state.assetUpdates.push(args); return {}; }),
    },
    firmwareImage: {
      findMany: vi.fn(async (args: { where: { platform?: string } }) => h.state.images.filter((i) => !args.where.platform || i.platform === args.where.platform)),
      count: vi.fn(async () => h.state.images.length),
    },
    firmwareCredentialBinding: { findMany: vi.fn(async () => h.state.bindings) },
    // Rule 122: a click is refused while the device's group runs — no group here.
    firmwareGroupMember: { findFirst: vi.fn(async () => null), update: vi.fn(async () => ({})) },
    credential: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, name: "cred", type: "http", config: h.state.credentialConfig, createdBy: null, createdAt: new Date(), updatedAt: new Date() })) },
    firmwareUpgradeRun: {
      findFirst: vi.fn(async (args: { where: { status?: { in?: string[]; notIn?: string[] } } }) => (args.where.status?.in ? null : null)),
      findMany: vi.fn(async () => h.state.activeRuns),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { const row = { id: "run-1", ...data, stage: null, progress: null, result: null, error: null, verifiedVersion: null, startedAt: new Date(), finishedAt: null }; h.state.created.push(row); return row; }),
      update: vi.fn(async () => ({})),
      findUnique: vi.fn(async () => ({ engine: "fortiswitch-https" })),
      findUniqueOrThrow: vi.fn(async () => ({ id: "run-1", assetId: "asset-1", status: "failed", result: "aborted", startedAt: new Date() })),
    },
    assetMclagPeer: { findMany: vi.fn(async () => h.state.mclag) },
    maintenanceHold: {
      findUnique: vi.fn(async () => h.state.hold),
      update: vi.fn(async (args: unknown) => { h.state.holdUpdates.push(args); return {}; }),
    },
    assetMonitorSample: {
      findFirst: vi.fn(async () => {
        h.state.monitorPolls += 1;
        h.state.order.push("poll");
        return h.state.answerOnPoll > 0 && h.state.monitorPolls >= h.state.answerOnPoll ? { timestamp: new Date() } : null;
      }),
    },
  },
}));
vi.mock("../../src/services/maintenanceScheduleService.js", () => ({
  openMaintenanceHold: h.openMaintenanceHold,
  releaseMaintenanceHold: h.releaseMaintenanceHold,
}));
vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
beforeEach(() => resetEventLogStub());
// The recovery wait probes the held device itself; here it never answers, so
// the sample table (answerOnPoll) stays the only signal these cases steer.
vi.mock("../../src/services/monitoringService.js", () => ({
  probeAsset: vi.fn(async () => ({ success: false, responseTimeMs: 0 })),
  recordProbeResult: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/connectionPathService.js", () => ({ resolveConnectionPath: h.resolveConnectionPath }));
vi.mock("../../src/services/firmwareEngines/index.js", () => ({
  engineFor: (m: string | null, t: string, s: string | null) => (m === "Fortinet" && t === "switch" && /^S/.test(s ?? "") ? { kind: "fortiswitch-https", label: "FortiSwitch (HTTPS)", run: h.engineRun } : null),
  engineByKind: (kind: string) => ({ kind: kind || "fortiswitch-https", label: "FortiSwitch (HTTPS)", run: h.engineRun }),
  engineKindForType: () => "fortiswitch-https",
}));
vi.mock("node:fs/promises", async (orig) => ({ ...(await orig<typeof import("node:fs/promises")>()), stat: h.stat }));
vi.mock("../../src/services/discovery/assetDiscoveryScope.js", () => ({ resolveDiscoveryScopeForAsset: vi.fn(async () => ({ ok: false, reason: "no source" })) }));
vi.mock("../../src/services/discovery/discoveryEngine.js", () => ({ triggerDiscovery: vi.fn(async () => true) }));
// An orphaned run's abort emails its booking's recipients (rule 93) — no booking here.
vi.mock("../../src/services/firmwareScheduleService.js", () => ({ notifyScheduledRunFinished: vi.fn(async () => undefined) }));

import { startFirmwareUpgrade, getUpgradeAvailability, FirmwareRunConflictError, abortFirmwareRun, listActiveFirmwareRuns } from "../../src/services/firmwareUpgradeService.js";
import { resolveFirmwareCredential } from "../../src/services/firmwareRepositoryService.js";

const bind = (scope: "manufacturer" | "assetType" | "model", credentialId: string | null, name = "cred") => ({
  id: `b-${scope}`, manufacturer: "Fortinet",
  assetType: scope === "manufacturer" ? null : "switch",
  model: scope === "model" ? "FortiSwitch S108FF" : null,
  credentialId, credential: credentialId ? { id: credentialId, name } : null,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.state.asset = { id: "asset-1", hostname: "lab-sw1", ipAddress: "10.0.0.5", dnsName: null, serialNumber: "S108FFTF23001234", manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF", osVersion: "7.4.3 build0542", status: "active", monitored: true, monitorStatus: "up", dependencySuppressed: false };
  h.state.images = [h.primary, h.backup];
  h.state.bindings = [bind("manufacturer", "cred-m", "mfr login")];
  h.state.credentialConfig = { authMode: "form", username: "admin", password: "pw" };
  h.state.activeRuns = [];
  h.state.paths = new Map();
  h.state.mclag = [];
  h.state.created = [];
  h.state.assetUpdates = [];
  h.state.engineOutcome = { outcome: "upgraded", verifiedVersion: "7.6.8 build1164" };
  h.state.hold = null;
  h.state.holdUpdates = [];
  h.state.answerOnPoll = 0;
  h.state.monitorPolls = 0;
  h.state.order = [];
});

const start = (imageId = "img-primary") => startFirmwareUpgrade({ assetId: "asset-1", imageId, actor: "tester" });
const flushRunner = () => new Promise((r) => setTimeout(r, 30));

describe("credential precedence — model › device type › manufacturer, live rows only", () => {
  const asset = { manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF" };
  it("the manufacturer binding is the fallback", async () => {
    expect(await resolveFirmwareCredential(asset, { revealSecrets: false })).toEqual({ source: "credential", credentialId: "cred-m", credentialName: "mfr login", scope: "manufacturer" });
  });
  it("a device-type binding beats it, and a model binding beats both", async () => {
    h.state.bindings = [bind("manufacturer", "cred-m"), bind("assetType", "cred-t", "type login")];
    expect((await resolveFirmwareCredential(asset, { revealSecrets: false }))?.credentialId).toBe("cred-t");
    h.state.bindings.push(bind("model", "cred-x", "model login"));
    expect((await resolveFirmwareCredential(asset, { revealSecrets: false }))?.credentialId).toBe("cred-x");
  });
  it("a binding whose credential was deleted falls through instead of shadowing the wider one", async () => {
    h.state.bindings = [bind("manufacturer", "cred-m"), bind("model", null)];
    expect((await resolveFirmwareCredential(asset, { revealSecrets: false }))?.credentialId).toBe("cred-m");
  });
  it("reveals the username and password only when asked, and only for a form credential", async () => {
    const full = await resolveFirmwareCredential(asset, { revealSecrets: true });
    expect(full).toMatchObject({ credentialId: "cred-m", username: "admin", password: "pw" });
    h.state.credentialConfig = { authMode: "basic", username: "admin", password: "pw" };
    expect(await resolveFirmwareCredential(asset, { revealSecrets: true })).toBeNull();
  });
  it("is null with no binding at any scope", async () => {
    h.state.bindings = [];
    expect(await resolveFirmwareCredential(asset, { revealSecrets: false })).toBeNull();
  });
});

describe("startFirmwareUpgrade — the gates, in order", () => {
  it("starts on a clean device: run row, kickoff Event, hold, runner", async () => {
    const run = await start();
    expect(run.status).toBe("queued");
    expect(run.toVersion).toBe("7.6.8 build1164");
    expect(eventLog.logEvent.mock.calls.map((c) => (c[0] as { action: string }).action)).toContain("firmware.upgrade_started");
    expect(h.openMaintenanceHold).toHaveBeenCalledWith(expect.objectContaining({ assetId: "asset-1", kind: "firmware-upgrade" }));
    await flushRunner();
    expect(h.engineRun).toHaveBeenCalledTimes(1);
  });

  it("the operator's note (rule 93) lands in the kickoff Event, folded; a bad one is a 400 before anything starts", async () => {
    await startFirmwareUpgrade({ assetId: "asset-1", imageId: "img-primary", actor: "tester", note: "CHG-77\r\nper TAC" });
    const ev = eventLog.logEvent.mock.calls.map((c) => c[0] as { action: string; message: string; details: Record<string, unknown> })
      .find((e) => e.action === "firmware.upgrade_started")!;
    expect(ev.message).toMatch(/\. Note: CHG-77 per TAC$/);
    expect(ev.details.note).toBe("CHG-77 per TAC");
    await flushRunner();
    await expect(startFirmwareUpgrade({ assetId: "asset-1", imageId: "img-primary", actor: "tester", note: "x".repeat(501) }))
      .rejects.toMatchObject({ httpStatus: 400 });
  });

  it("takes the hold BEFORE the runner is scheduled", async () => {
    let heldBeforeReturn = false;
    h.openMaintenanceHold.mockImplementation(async () => { heldBeforeReturn = true; return true; });
    await start();
    expect(heldBeforeReturn).toBe(true);
    expect(h.engineRun).not.toHaveBeenCalled(); // setImmediate has not fired yet
  });

  it("refuses a click while the device's group upgrade is running; the group's own start passes and is linked (rule 122)", async () => {
    const { prisma } = await import("../../src/db.js");
    const gm = (prisma as unknown as { firmwareGroupMember: { findFirst: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> } }).firmwareGroupMember;
    gm.findFirst.mockResolvedValueOnce({ group: { scheduledFor: new Date("2026-10-17T02:00:00Z") } });
    await expect(start()).rejects.toThrow(/group firmware upgrade that is running now/);
    expect(h.state.created).toHaveLength(0);
    // The group's own start skips that read entirely.
    const run = await startFirmwareUpgrade({ assetId: "asset-1", imageId: "img-primary", actor: "alice", groupMemberId: "member-1" });
    expect(run.status).toBe("queued");
    expect(gm.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "member-1" }, data: expect.objectContaining({ runId: run.id, state: "running" }) }));
  });

  it("refuses a manufacturer / type / serial no engine covers", async () => {
    h.state.asset.manufacturer = "Aruba";
    await expect(start()).rejects.toThrow(/No upgrade engine/);
  });

  it("refuses a device with no address", async () => {
    h.state.asset.ipAddress = null;
    await expect(start()).rejects.toThrow(/no IP address/);
  });

  it("refuses a placeholder serial (rule 84) before looking at any image", async () => {
    h.state.asset.serialNumber = "N/A";
    await expect(start()).rejects.toThrow(/No upgrade engine|serial/);
  });

  it("answers 409 with the reason when nothing is newer", async () => {
    h.state.asset.osVersion = "7.6.8 build1164";
    await expect(start()).rejects.toMatchObject({ httpStatus: 409, message: expect.stringMatching(/No Repository image is newer/) });
  });

  it("requires the approved imageId to be the primary or the eligible backup — never a downgrade", async () => {
    await expect(startFirmwareUpgrade({ assetId: "asset-1", imageId: "", actor: "t" })).rejects.toThrow(/imageId is required/);
    await expect(start("img-nope")).rejects.toThrow(/not offered for this device/);
    // The backup is strictly newer than 7.4.3 → allowed by name.
    const run = await start("img-backup");
    expect(run.toVersion).toBe("7.6.5 build1105");
    // A backup that is NOT newer is not offered even by name.
    h.state.images = [h.primary, h.stale];
    await expect(start("img-old")).rejects.toThrow(/not offered for this device/);
  });

  it.each([
    ["down", { monitorStatus: "down" }, /the device is down/],
    ["warning", { monitorStatus: "warning" }, /the device is warning/],
    ["recovering", { monitorStatus: "recovering" }, /the device is recovering/],
    ["dependency-suppressed", { dependencySuppressed: true }, /behind a parent that is down/],
    ["decommissioned", { status: "decommissioned" }, /the asset is decommissioned/],
    ["quarantined", { status: "quarantined" }, /the asset is quarantined/],
  ])("refuses a device that is %s", async (_label, patch, re) => {
    Object.assign(h.state.asset, patch);
    await expect(start()).rejects.toMatchObject({ httpStatus: 409, message: expect.stringMatching(re) });
    expect(h.state.created).toHaveLength(0);
  });

  it("allows a device in maintenance and an unmonitored one", async () => {
    h.state.asset.status = "maintenance";
    await expect(start()).resolves.toBeTruthy();
    h.state.asset.status = "active"; h.state.asset.monitored = false; h.state.asset.monitorStatus = "down";
    await expect(start()).resolves.toBeTruthy();
  });

  it("refuses with no login bound at any scope, naming the three scopes", async () => {
    h.state.bindings = [];
    await expect(start()).rejects.toThrow(/model, device-type or manufacturer level/);
  });

  it("refuses while a run is live on a device above it on the connection path", async () => {
    h.state.activeRuns = [{ assetId: "sw-core", asset: { hostname: "core-1", ipAddress: null } }];
    h.state.paths.set("asset-1", ["sw-core", "fw-1"]);
    await expect(start()).rejects.toThrow(/running on core-1, which is above, below or paired/);
    // A conflict clears on its own, so a booking waits on it instead of being refused (rule 93).
    await expect(start()).rejects.toBeInstanceOf(FirmwareRunConflictError);
  });

  it("refuses while a run is live on a device BELOW it", async () => {
    h.state.activeRuns = [{ assetId: "sw-edge", asset: { hostname: "edge-9", ipAddress: null } }];
    h.state.paths.set("sw-edge", ["asset-1"]);
    await expect(start()).rejects.toThrow(/edge-9/);
  });

  it("refuses while its MCLAG peer is mid-flash, and ignores an unrelated run", async () => {
    h.state.activeRuns = [{ assetId: "sw-peer", asset: { hostname: "peer", ipAddress: null } }];
    h.state.mclag = [{ matchedAssetId: "sw-peer" }];
    await expect(start()).rejects.toThrow(/peer/);
    h.state.mclag = [];
    await expect(start()).resolves.toBeTruthy();
  });

  it("refuses when the image file is missing from disk", async () => {
    h.stat.mockRejectedValueOnce(new Error("ENOENT"));
    await expect(start()).rejects.toThrow(/missing from disk/);
  });
});

describe("the runner", () => {
  it("never writes Asset.osVersion; records the device's answer on the run and releases the hold before the terminal Event", async () => {
    const order: string[] = [];
    h.releaseMaintenanceHold.mockImplementation(async () => { order.push("release"); return true; });
    eventLog.logEvent.mockImplementation(async (e: { action: string }) => { order.push(e.action); });
    await start();
    await flushRunner();
    expect(h.state.assetUpdates).toHaveLength(0);
    expect(order.indexOf("release")).toBeLessThan(order.indexOf("firmware.upgrade_succeeded"));
    expect(order.indexOf("release")).toBeGreaterThan(order.indexOf("firmware.upgrade_started"));
  });

  it("writes upgrade_failed on a failed outcome and unverified on an unverified one", async () => {
    h.state.engineOutcome = { outcome: "failed", error: "boom" };
    await start();
    await flushRunner();
    expect(eventLog.logEvent.mock.calls.map((c) => (c[0] as { action: string }).action)).toContain("firmware.upgrade_failed");
    h.state.engineOutcome = { outcome: "unverified", error: "no answer" };
    await start();
    await flushRunner();
    expect(eventLog.logEvent.mock.calls.map((c) => (c[0] as { action: string }).action)).toContain("firmware.upgrade_unverified");
    expect(h.releaseMaintenanceHold).toHaveBeenCalledTimes(2);
  });
});

// Real timers on purpose (the recovery wait IS the behaviour under test). The
// cases used to sleep a fixed 600–700 ms and then assert, which a loaded
// full-suite run could not meet (a 400 ms cap + the setImmediate runner + 10 ms
// polls): five assertion failures 10-28 … 11-06, every one passing alone. They
// now wait for the run's terminal Event — the runner's LAST step, after the
// hold is released and the run log is written — so load only makes them slower.
describe("the runner keeps the maintenance window open until monitoring answers", { timeout: 20_000 }, () => {
  // A FortiAP's web UI answered the engine while its SNMP agent was still
  // silent, so the hold ended and the misses landed just outside it. The run
  // now waits for the first SUCCESSFUL monitor sample after the engine is done.
  const fast = { timeouts: { recoveryWaitMs: 400, recoveryPollMs: 10 } };
  const startFast = () => startFirmwareUpgrade({ assetId: "asset-1", imageId: "img-primary", actor: "tester", overrides: fast });
  const TERMINAL = new Set(["firmware.upgrade_succeeded", "firmware.upgrade_unverified", "firmware.upgrade_failed"]);
  const terminalEvents = () => eventLog.logEvent.mock.calls.filter((c) => TERMINAL.has((c[0] as { action: string }).action)).length;
  const settle = (runs = 1) => vi.waitFor(() => expect(terminalEvents()).toBe(runs), { timeout: 15_000, interval: 10 });

  it("holds until the first successful sample, then releases before the success Event", async () => {
    h.state.hold = { expiresAt: new Date(Date.now() + 60_000) };
    h.state.answerOnPoll = 3;
    const order = h.state.order;
    const { prisma } = await import("../../src/db.js");
    h.releaseMaintenanceHold.mockImplementation(async () => { order.push("release"); return true; });
    eventLog.logEvent.mockImplementation(async (e: { action: string }) => { order.push(e.action); });
    await startFast();
    await settle();
    // Three polls, the third answered, THEN the window closed, THEN the Event.
    expect(order.filter((x) => x === "poll")).toHaveLength(3);
    expect(order.indexOf("release")).toBeGreaterThan(order.lastIndexOf("poll"));
    expect(order.indexOf("release")).toBeLessThan(order.indexOf("firmware.upgrade_succeeded"));
    // The hold's own expiry was pushed past the wait, so it cannot lapse mid-wait.
    expect(h.state.holdUpdates).toHaveLength(1);
    // The card saw the stage.
    const stages = vi.mocked(prisma.firmwareUpgradeRun.update).mock.calls.map((c) => (c[0] as { data: { stage?: string } }).data.stage);
    expect(stages).toContain("recovering");
    const log = (vi.mocked(prisma.firmwareUpgradeRun.update).mock.calls.at(-1)![0] as { data: { log: Array<{ msg: string }> } }).data.log.map((l) => l.msg);
    expect(log.some((m) => /monitoring answered .* ending the maintenance window/.test(m))).toBe(true);
  });

  it("ends the window at the cap when monitoring never answers, and says so", async () => {
    h.state.hold = { expiresAt: new Date(Date.now() + 60_000) };
    h.state.answerOnPoll = 0;
    const { prisma } = await import("../../src/db.js");
    const t0 = Date.now();
    await startFast();
    await settle();
    expect(h.releaseMaintenanceHold).toHaveBeenCalledTimes(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400);
    expect(h.state.monitorPolls).toBeGreaterThan(3);
    const log = (vi.mocked(prisma.firmwareUpgradeRun.update).mock.calls.at(-1)![0] as { data: { log: Array<{ msg: string }> } }).data.log.map((l) => l.msg);
    expect(log.some((m) => /did not answer its monitoring probe within .* ending the maintenance window anyway/.test(m))).toBe(true);
    // Still a success: the device reported the new version to the engine.
    expect(eventLog.logEvent.mock.calls.map((c) => (c[0] as { action: string }).action)).toContain("firmware.upgrade_succeeded");
  });

  it("waits on an unverified run too, but a FAILED run releases at once", async () => {
    h.state.hold = { expiresAt: new Date(Date.now() + 60_000) };
    h.state.answerOnPoll = 1;
    h.state.engineOutcome = { outcome: "unverified", error: "no answer" };
    await startFast();
    await settle();
    expect(h.state.monitorPolls).toBe(1);
    h.state.monitorPolls = 0;
    h.state.engineOutcome = { outcome: "failed", error: "boom" };
    await startFast();
    await settle(2);
    expect(h.state.monitorPolls).toBe(0);
    expect(h.releaseMaintenanceHold).toHaveBeenCalledTimes(2);
  });

  it("does not wait when there is no hold (an unmonitored device — nothing polls it)", async () => {
    h.state.hold = null;
    h.state.answerOnPoll = 0;
    await startFast();
    await settle();
    expect(h.state.monitorPolls).toBe(0);
    expect(eventLog.logEvent.mock.calls.map((c) => (c[0] as { action: string }).action)).toContain("firmware.upgrade_succeeded");
  });
});

describe("Abort (business rule 138)", () => {
  type EngineCtx = { onStage: (s: string) => void; onLog: (l: string, m: string) => void; signal?: AbortSignal };
  // An engine parked at `stage` until the run's abort fires — what the real
  // engines do now that sleep and the HTTP client honour the signal.
  const parkAt = (stage: string, before: string[] = []) => h.engineRun.mockImplementation(((c: EngineCtx) => new Promise((resolve) => {
    for (const s of before) c.onStage(s);
    c.onStage(stage);
    c.signal!.addEventListener("abort", () => resolve({ outcome: "failed", error: "cancelled" }), { once: true });
  })) as never);
  const runRow = (over: Record<string, unknown> = {}) => ({
    id: "run-1", assetId: "asset-1", status: "running", stage: "deploying", toVersion: "7.6.8 build1164", log: [],
    asset: { hostname: "lab-sw1", ipAddress: "10.0.0.5" }, ...over,
  });
  const rowLookup = async (row: Record<string, unknown>) => {
    const { prisma } = await import("../../src/db.js");
    vi.mocked(prisma.firmwareUpgradeRun.findUnique).mockImplementation((async (args: { select?: { engine?: boolean } }) => (args.select?.engine ? { engine: "fortiswitch-https" } : row)) as never);
    return prisma;
  };
  const lastWrite = (prisma: Awaited<ReturnType<typeof rowLookup>>) => vi.mocked(prisma.firmwareUpgradeRun.update).mock.calls.at(-1)![0] as { data: { status: string; result: string; error: string; log: Array<{ msg: string }> } };
  const actions = () => eventLog.logEvent.mock.calls.map((c) => c[0] as { action: string; actor?: string; message: string; details: Record<string, unknown> });
  // clearAllMocks keeps implementations; put back the defaults these cases replace.
  afterEach(async () => {
    const { prisma } = await import("../../src/db.js");
    h.engineRun.mockImplementation(async () => h.state.engineOutcome);
    vi.mocked(prisma.firmwareUpgradeRun.findUnique).mockImplementation((async () => ({ engine: "fortiswitch-https" })) as never);
    vi.mocked(prisma.firmwareUpgradeRun.update).mockImplementation((async () => ({})) as never);
  });

  it("mid-flash: ends failed / aborted in the aborter's name, says the device may still be flashing, and releases the hold before its Event", async () => {
    const order: string[] = [];
    h.releaseMaintenanceHold.mockImplementation(async () => { order.push("release"); return true; });
    eventLog.logEvent.mockImplementation(async (e: { action: string }) => { order.push(e.action); });
    parkAt("deploying", ["preflight", "staging", "compat"]);
    const prisma = await rowLookup(runRow());
    await start();
    await flushRunner();
    await abortFirmwareRun("run-1", "alice", { assetId: "asset-1", reason: "to apply an in-app update" });

    const w = lastWrite(prisma);
    expect(w.data).toMatchObject({ status: "failed", result: "aborted" });
    expect(w.data.error).toMatch(/^Aborted by alice during deploying \(to apply an in-app update\) — the device may still be flashing/);
    const log = w.data.log.map((l) => l.msg);
    expect(log).toContain("aborted by alice during deploying — to apply an in-app update");
    expect(log.some((m) => /already been told to flash/.test(m))).toBe(true);
    const ev = actions().find((e) => e.action === "firmware.upgrade_aborted")!;
    expect(ev.actor).toBe("alice");
    expect(ev.details).toMatchObject({ abortedBy: "alice", reason: "to apply an in-app update", deviceMayBeFlashing: true });
    expect(actions().map((e) => e.action)).not.toContain("firmware.upgrade_failed");
    expect(order.indexOf("release")).toBeLessThan(order.indexOf("firmware.upgrade_aborted"));
  });

  it("before deploy: says the device was not flashed", async () => {
    parkAt("preflight");
    const prisma = await rowLookup(runRow({ stage: "preflight" }));
    await start();
    await flushRunner();
    await abortFirmwareRun("run-1", "bob");
    const w = lastWrite(prisma);
    expect(w.data.error).toBe("Aborted by bob during preflight");
    expect(w.data.log.map((l) => l.msg)).toContain("the device was not told to flash; it still runs its old firmware");
    expect(actions().find((e) => e.action === "firmware.upgrade_aborted")!.details).toMatchObject({ deviceMayBeFlashing: false });
  });

  it("a FortiGate / FortiAP upload that reached 100% counts as flashing", async () => {
    h.engineRun.mockImplementation(((c: EngineCtx) => new Promise((resolve) => {
      c.onStage("staging");
      c.onLog("info", "upload 100%");
      c.signal!.addEventListener("abort", () => resolve({ outcome: "failed", error: "cancelled" }), { once: true });
    })) as never);
    const { prisma } = await import("../../src/db.js");
    vi.mocked(prisma.firmwareUpgradeRun.findUnique).mockImplementation((async (args: { select?: { engine?: boolean } }) => (args.select?.engine ? { engine: "fortigate-https" } : runRow({ stage: "staging" }))) as never);
    await start();
    await flushRunner();
    await abortFirmwareRun("run-1", "carol");
    expect(actions().find((e) => e.action === "firmware.upgrade_aborted")!.details).toMatchObject({ deviceMayBeFlashing: true });
  });

  it("a run no runner is driving is closed directly, with the aborter and the log line", async () => {
    const prisma = await rowLookup(runRow({ id: "run-orphan", log: [{ t: "x", level: "info", msg: "earlier" }] }));
    vi.mocked(prisma.firmwareUpgradeRun.update).mockImplementation((async (args: { data: Record<string, unknown> }) => ({ id: "run-orphan", assetId: "asset-1", startedAt: new Date(), ...args.data })) as never);
    const run = await abortFirmwareRun("run-orphan", "dave");
    expect(run).toMatchObject({ status: "failed", result: "aborted" });
    const w = lastWrite(prisma);
    expect(w.data.error).toMatch(/^Aborted by dave during deploying — no runner was driving this run/);
    expect(w.data.log.map((l) => l.msg)).toEqual(["earlier", "aborted by dave during deploying (no runner was driving this run)"]);
    expect(h.releaseMaintenanceHold).toHaveBeenCalledTimes(1);
    expect(actions().find((e) => e.action === "firmware.upgrade_aborted")).toMatchObject({ actor: "dave", details: { orphaned: true } });
  });

  it("answers 409 for a run that already ended and 404 for another asset's run", async () => {
    await rowLookup(runRow({ status: "succeeded" }));
    await expect(abortFirmwareRun("run-1", "erin")).rejects.toMatchObject({ httpStatus: 409 });
    await rowLookup(runRow({ assetId: "asset-2" }));
    await expect(abortFirmwareRun("run-1", "erin", { assetId: "asset-1" })).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("listActiveFirmwareRuns names the asset, who started it and the stage", async () => {
    const { prisma } = await import("../../src/db.js");
    const startedAt = new Date();
    vi.mocked(prisma.firmwareUpgradeRun.findMany).mockResolvedValueOnce([
      { id: "run-9", assetId: "asset-1", toVersion: "7.6.8 build1164", stage: "staging", progress: null, startedBy: "jsmith", startedAt, asset: { hostname: "41A-124E-1", ipAddress: "10.0.0.9" } },
    ] as never);
    expect(await listActiveFirmwareRuns()).toEqual([
      { id: "run-9", assetId: "asset-1", assetName: "41A-124E-1", toVersion: "7.6.8 build1164", stage: "staging", progress: null, startedBy: "jsmith", startedAt, abortRequestedBy: null },
    ]);
  });
});

describe("getUpgradeAvailability", () => {
  it("offers the primary, names the eligible backup, and carries the credential's scope", async () => {
    const a = await getUpgradeAvailability("asset-1");
    expect(a.state).toBe("available");
    expect(a.available).toBe(true);
    expect(a.image?.id).toBe("img-primary");
    expect(a.backupImage?.id).toBe("img-backup");
    expect(a.credential).toEqual({ source: "credential", credentialId: "cred-m", credentialName: "mfr login", scope: "manufacturer" });
  });
  it("is unsupported for another manufacturer without touching the images", async () => {
    h.state.asset.manufacturer = "Aruba";
    const a = await getUpgradeAvailability("asset-1");
    expect(a.state).toBe("unsupported");
    expect(a.reason).toMatch(/No upgrade engine for Aruba switches/);
  });
  it("is no-credential with the image still shown, and blocked when a gate refuses", async () => {
    h.state.bindings = [];
    let a = await getUpgradeAvailability("asset-1");
    expect(a.state).toBe("no-credential");
    expect(a.image?.id).toBe("img-primary");
    h.state.bindings = [bind("manufacturer", "cred-m")];
    h.state.asset.monitorStatus = "down";
    a = await getUpgradeAvailability("asset-1");
    expect(a.state).toBe("blocked");
    expect(a.blockers[0]).toMatch(/the device is down/);
  });
  it("is up-to-date when nothing is newer, and no-image when the platform has none", async () => {
    h.state.asset.osVersion = "7.6.8 build1164";
    expect((await getUpgradeAvailability("asset-1")).state).toBe("up-to-date");
    h.state.asset.osVersion = "7.4.3";
    h.state.asset.serialNumber = "S548DFTF19000001";
    const a = await getUpgradeAvailability("asset-1");
    expect(a.state).toBe("no-image");
    expect(a.reason).toMatch(/none for platform S548DF/);
  });
});

// Prod 2026-12-17: a FortiSwitch upgraded while its run sat at "Writing image
// 87%" for an hour — the engine parked in a request with no deadline, the hold
// still open, the General tab already reading 7.6.8. The watchdog ends a run
// that stops reporting; the POLLED version decides how. Real timers, with
// every budget cut to milliseconds (quiet limit 60 ms, total 150 ms).
describe("the stall watchdog", { timeout: 20_000 }, () => {
  type EngineCtx = { onStage: (s: string) => void; onLog: (l: string, m: string) => void; signal?: AbortSignal };
  const tiny = {
    timeouts: {
      commandMs: 5, transferMs: 20, rebootDownMs: 10, rebootUpMs: 10, verifyRetries: 1, verifyRetryDelayMs: 5,
      recoveryWaitMs: 10, recoveryPollMs: 5, switchUpgradeMs: 30, probeMs: 5, uploadIdleMs: 10, uploadAnswerMs: 10,
      clusterSettleMs: 10, heartbeatMs: 5,
    },
  };
  const startTiny = () => startFirmwareUpgrade({ assetId: "asset-1", imageId: "img-primary", actor: "tester", overrides: tiny });
  const TERMINAL = new Set(["firmware.upgrade_succeeded", "firmware.upgrade_failed", "firmware.upgrade_aborted"]);
  const terminal = () => eventLog.logEvent.mock.calls.map((c) => c[0] as { action: string; message: string; details: Record<string, unknown> }).filter((e) => TERMINAL.has(e.action));
  const settle = () => vi.waitFor(() => expect(terminal()).toHaveLength(1), { timeout: 15_000, interval: 10 });
  const lastWrite = async () => {
    const { prisma } = await import("../../src/db.js");
    return vi.mocked(prisma.firmwareUpgradeRun.update).mock.calls.at(-1)![0] as { data: { status: string; result: string; error: string | null; verifiedVersion: string | null; log: Array<{ msg: string }> } };
  };
  // Parked at deploying for good, deaf to the abort; `polled` is what discovery reads meanwhile.
  const hangAtDeploy = (polled: string | null, chatter = false) => h.engineRun.mockImplementation(((c: EngineCtx) => {
    c.onStage("deploying");
    h.state.asset = { ...h.state.asset, osVersion: polled };
    if (chatter) {
      const t = setInterval(() => c.onLog("info", "still flashing"), 10);
      c.signal!.addEventListener("abort", () => clearInterval(t), { once: true });
    }
    return new Promise(() => { /* never settles */ });
  }) as never);
  afterEach(() => { h.engineRun.mockImplementation(async () => h.state.engineOutcome); });

  it("a silent run whose device now reads the target version ends succeeded, verified by monitoring, hold released", async () => {
    hangAtDeploy("S108FF-v7.6.8-build1164,260709 (GA)");
    await startTiny();
    await settle();
    const w = await lastWrite();
    expect(w.data).toMatchObject({ status: "succeeded", result: "upgraded", verifiedVersion: "S108FF-v7.6.8-build1164,260709 (GA)" });
    const log = w.data.log.map((l) => l.msg);
    // Either limit may trip first at millisecond budgets on a loaded box.
    expect(log.some((m) => /^the run stopped: (nothing reported for \d+ min during deploying|no result \d+ min after it started)/.test(m))).toBe(true);
    expect(log.some((m) => /monitoring reads .*recorded as upgraded/.test(m))).toBe(true);
    const ev = terminal()[0]!;
    expect(ev.action).toBe("firmware.upgrade_succeeded");
    expect(ev.details).toMatchObject({ verifiedBy: "monitoring", stalled: true, lastStage: "deploying" });
    expect(h.releaseMaintenanceHold).toHaveBeenCalledTimes(1);
  });

  it("a silent run whose device still reads the old version fails, asking for a check by hand", async () => {
    hangAtDeploy("7.4.3 build0542");
    await startTiny();
    await settle();
    const w = await lastWrite();
    expect(w.data).toMatchObject({ status: "failed", result: "failed" });
    expect(w.data.error).toMatch(/^The run stopped \((nothing reported|no result) .*\); monitoring reads 7\.4\.3 build0542, not 7\.6\.8 build1164 — verify the device by hand$/);
    expect(terminal()[0]!.action).toBe("firmware.upgrade_failed");
    expect(h.releaseMaintenanceHold).toHaveBeenCalledTimes(1);
  });

  it("a bare major is not proof, and no version is not proof", async () => {
    hangAtDeploy("7");
    await startTiny();
    await settle();
    expect((await lastWrite()).data.status).toBe("failed");
  });

  it("a run that keeps talking but never finishes is ended by its total budget", async () => {
    hangAtDeploy("7.4.3 build0542", true);
    await startTiny();
    await settle();
    const w = await lastWrite();
    expect(w.data.status).toBe("failed");
    expect(w.data.error).toMatch(/no result \d+ min after it started \(its own budget is \d+ min\)/);
  });

  it("never fires on a run that finishes inside its limits", async () => {
    await startTiny();
    await settle();
    expect(terminal()[0]!.action).toBe("firmware.upgrade_succeeded");
    expect(terminal()[0]!.details.stalled).toBeUndefined();
    await new Promise((r) => setTimeout(r, 250));
    expect(terminal()).toHaveLength(1);
  });
});
