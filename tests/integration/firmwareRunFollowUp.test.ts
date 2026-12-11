/**
 * tests/integration/firmwareRunFollowUp.test.ts
 *
 * The Recent Upgrades row menu's Add notes, through the route, and business
 * rule 221's daily re-check, against real tables: the row locks are raw SQL
 * (`FOR UPDATE` on firmware_upgrade_runs / assets), so a unit test with a
 * mocked client cannot prove the table names or the transaction shape.
 */

import { it, expect, beforeAll, afterAll, vi } from "vitest";

// The boot sweep fails queued / running runs on import; nothing here is live,
// but keep it out so a cold DB never races a fixture.
vi.mock("../../src/jobs/failOrphanedFirmwareRuns.js", () => ({}));

import { app } from "../../src/app.js";
import { prisma } from "../../src/db.js";
import { authedAgent, dbReachable, dbDescribe, ensureTestUser } from "./_helpers.js";
import { recheckFirmwareRuns } from "../../src/services/firmwareRunFollowUpService.js";

const d = dbDescribe;
const HOST = "fwfollowup-sw1";
const DAY = 24 * 60 * 60 * 1000;
let assetId = "";
let username = "";

async function endedRun(status: "failed" | "unverified", toVersion: string, finishedAgoMs: number): Promise<string> {
  const finishedAt = new Date(Date.now() - finishedAgoMs);
  const run = await prisma.firmwareUpgradeRun.create({
    data: {
      assetId, platform: "S108FF", fromVersion: "7.2.7 build0000", toVersion, engine: "fortiswitch-https", status, result: status,
      startedBy: "ops-person", startedAt: new Date(finishedAt.getTime() - 10 * 60 * 1000), finishedAt,
      log: [{ t: finishedAt.toISOString(), level: "error", msg: "device did not come back in time" }],
    },
  });
  return run.id;
}

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
  username = (await ensureTestUser()).username;
  await prisma.asset.deleteMany({ where: { hostname: HOST } });
  const a = await prisma.asset.create({
    data: { hostname: HOST, assetType: "switch", manufacturer: "Fortinet", model: "FortiSwitch S108FF", serialNumber: "S108FFTF23009221", ipAddress: "192.0.2.221", osVersion: "7.2.7 build0000", notes: "Closet B", monitored: false },
  });
  assetId = a.id;
  await prisma.firmwareImage.deleteMany({ where: { platform: "S108FF", model: "FortiSwitch S108FF" } });
});

afterAll(async () => {
  if (!dbReachable) return;
  await prisma.firmwareImage.deleteMany({ where: { platform: "S108FF", model: "FortiSwitch S108FF" } });
  await prisma.asset.deleteMany({ where: { hostname: HOST } });
  await prisma.$disconnect();
});

d("Add notes", () => {
  it("appends a dated addendum naming the run to the asset's Notes and logs it on the run", async () => {
    const runId = await endedRun("failed", "7.4.10 build2800", 60 * 1000);
    const { agent, csrf } = await authedAgent(app);
    const res = await agent.post(`/api/v1/assets/${assetId}/firmware-upgrade/runs/${runId}/note`).set("X-CSRF-Token", csrf).send({ text: "Console showed the flash finished." });
    expect(res.status).toBe(200);
    const a = await prisma.asset.findUniqueOrThrow({ where: { id: assetId } });
    expect(a.notes).toMatch(new RegExp(`^Closet B\\n\\n\\[\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d · ${username}\\] Firmware upgrade 7\\.2\\.7 build0000 → 7\\.4\\.10 build2800 \\(failed, started `));
    expect(a.notes!.endsWith("\nConsole showed the flash finished.")).toBe(true);
    const run = await prisma.firmwareUpgradeRun.findUniqueOrThrow({ where: { id: runId } });
    expect((run.log as Array<{ msg: string }>).at(-1)!.msg).toBe(`note added to the asset's Notes by ${username}: Console showed the flash finished.`);
    const ev = await prisma.event.findFirst({ where: { action: "firmware.run_note_added", resourceId: assetId }, orderBy: { timestamp: "desc" } });
    expect(ev?.actor).toBe(username);
  });

  it("refuses an empty note and a run of another asset", async () => {
    const runId = await endedRun("failed", "7.4.10 build2800", 60 * 1000);
    const { agent, csrf } = await authedAgent(app);
    const empty = await agent.post(`/api/v1/assets/${assetId}/firmware-upgrade/runs/${runId}/note`).set("X-CSRF-Token", csrf).send({ text: "   " });
    expect(empty.status).toBe(400);
    const other = await prisma.asset.create({ data: { hostname: HOST, assetType: "switch", monitored: false } });
    const wrong = await agent.post(`/api/v1/assets/${other.id}/firmware-upgrade/runs/${runId}/note`).set("X-CSRF-Token", csrf).send({ text: "x" });
    expect(wrong.status).toBe(404);
  });
});

d("daily re-check (rule 221)", () => {
  it("logs a check that changes nothing, reverifies when the device reaches the target, and stops when the primary moves", async () => {
    await prisma.firmwareUpgradeRun.deleteMany({ where: { assetId } });
    await prisma.firmwareImage.create({
      data: { manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF", platform: "S108FF", versionMajor: 7, versionMinor: 4, versionPatch: 10, build: 2800, versionLabel: "7.4.10 build2800", parsedFrom: "header", role: "primary", filename: "fw.out", sizeBytes: 1, sha256: "f221".padEnd(64, "0"), storagePath: "fw-221.out", uploadedBy: "test" },
    });
    const runId = await endedRun("unverified", "7.4.10 build2800", 2 * DAY);

    const first = await recheckFirmwareRuns();
    expect(first.checked).toBeGreaterThanOrEqual(1);
    let run = await prisma.firmwareUpgradeRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("unverified");
    expect(run.recheckLastAt).not.toBeNull();
    expect((run.log as Array<{ msg: string }>).at(-1)!.msg).toBe("daily re-check: the device reports 7.2.7 build0000, not 7.4.10 build2800; checking again in 24 h");

    // The device finishes on its own; a day later the run is reverified.
    await prisma.asset.update({ where: { id: assetId }, data: { osVersion: "7.4.10 build2800" } });
    await recheckFirmwareRuns(new Date(Date.now() + DAY + 60 * 1000));
    run = await prisma.firmwareUpgradeRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run).toMatchObject({ status: "succeeded", result: "reverified", verifiedVersion: "7.4.10 build2800", recheckEndReason: "reverified", error: null });
    expect(await prisma.event.count({ where: { action: "firmware.upgrade_reverified", resourceId: assetId } })).toBeGreaterThanOrEqual(1);

    // Another failed run whose target is no longer the primary stops.
    await prisma.asset.update({ where: { id: assetId }, data: { osVersion: "7.2.7 build0000" } });
    const stale = await endedRun("failed", "7.4.9 build2700", 2 * DAY);
    await prisma.firmwareUpgradeRun.update({ where: { id: runId }, data: { startedAt: new Date(Date.now() - 5 * DAY) } }); // so `stale` is the later run
    await recheckFirmwareRuns();
    const s = await prisma.firmwareUpgradeRun.findUniqueOrThrow({ where: { id: stale } });
    expect(s).toMatchObject({ status: "failed", recheckEndReason: "primary-changed" });
    expect((s.log as Array<{ msg: string }>).at(-1)!.msg).toContain("is now 7.4.10 build2800, not 7.4.9 build2700");
  });
});
