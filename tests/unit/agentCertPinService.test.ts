/**
 * tests/unit/agentCertPinService.test.ts — services/agentCertPinService.ts, the
 * fleet's server-cert pin sets: stage, summarize (stored vs REPORTED), retire,
 * and the automatic rollover's "missed the change" mark.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ publishConfigRefresh: vi.fn(async (_ids: readonly string[]) => undefined) }));

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
vi.mock("../../src/services/agentCommandWake.js", () => ({ publishConfigRefresh: h.publishConfigRefresh }));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
import {
  getCertPinSummary, stageCertPin, retireCertPin, listAgentsMissingPin,
} from "../../src/services/agentCertPinService.js";

const OLD = "sha256:" + "a".repeat(64);
const NEW = "sha256:" + "b".repeat(64);

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  h.publishConfigRefresh.mockClear();
  stubbed(prisma.managedAgent.update).mockImplementation((args: unknown) => args);
});

describe("getCertPinSummary", () => {
  it("counts canonical, staged and reported separately, and who reports at all", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue([
      { serverCertFingerprint: OLD, additionalServerCertFingerprints: [NEW], reportedCertPins: [OLD, NEW], reportedCertPinsAt: new Date() },
      { serverCertFingerprint: OLD.toUpperCase(), additionalServerCertFingerprints: [NEW], reportedCertPins: [], reportedCertPinsAt: null },
    ]);
    const s = await getCertPinSummary();
    expect(s.totalActiveAgents).toBe(2);
    expect(s.reportingAgents).toBe(1);
    expect(s.pins).toEqual(expect.arrayContaining([
      { pin: OLD, canonical: 2, staged: 0, reported: 1 },
      { pin: NEW, canonical: 0, staged: 2, reported: 1 },
    ]));
  });
});

describe("stageCertPin", () => {
  it("adds the pin only where it is missing, in one transaction, and nudges those agents cross-process", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue([
      { id: "ma-1", serverCertFingerprint: OLD, additionalServerCertFingerprints: [] },
      { id: "ma-2", serverCertFingerprint: OLD, additionalServerCertFingerprints: [NEW.toUpperCase()] },
    ]);
    const r = await stageCertPin(NEW.toUpperCase(), "alice");
    expect(r).toEqual({ pin: NEW, added: 1, alreadyPresent: 1, totalActive: 2 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(stubbed(prisma.managedAgent.update).mock.calls).toEqual([
      [{ where: { id: "ma-1" }, data: { additionalServerCertFingerprints: { push: NEW } } }],
    ]);
    expect(h.publishConfigRefresh).toHaveBeenCalledWith(["ma-1"]);
    expect(eventLog.logEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "agent.cert_pin_staged_bulk", actor: "alice" }));
  });

  it("writes 2,000 agents in 10 chunked transactions, never one await per agent", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue(
      Array.from({ length: 2000 }, (_, i) => ({ id: `ma-${i}`, serverCertFingerprint: OLD, additionalServerCertFingerprints: [] })));
    await stageCertPin(NEW, "alice");
    expect(prisma.$transaction).toHaveBeenCalledTimes(10);
  });
});

describe("retireCertPin", () => {
  it("promotes the staged pin when the canonical one is retired and never strips an agent's last pin", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue([
      { id: "ma-1", serverCertFingerprint: OLD, additionalServerCertFingerprints: [NEW] },
      { id: "ma-2", serverCertFingerprint: OLD, additionalServerCertFingerprints: [] },
      { id: "ma-3", serverCertFingerprint: NEW, additionalServerCertFingerprints: [] },
    ]);
    const r = await retireCertPin(OLD, "alice");
    expect(r).toEqual({ pin: OLD, removed: 1, notPresent: 1, lastPinSkipped: 1, totalActive: 3, markedMissed: 0 });
    expect(stubbed(prisma.managedAgent.update).mock.calls).toEqual([
      [{ where: { id: "ma-1" }, data: { serverCertFingerprint: NEW, additionalServerCertFingerprints: [] } }],
    ]);
    expect(h.publishConfigRefresh).toHaveBeenCalledWith(["ma-1"]);
    expect(prisma.managedAgent.updateMany).not.toHaveBeenCalled();
  });

  it("an automatic rollover marks agents unseen since go-live that never reported the new pin, in one UPDATE", async () => {
    const liveAt = new Date("2026-12-18T09:14:00Z");
    stubbed(prisma.managedAgent.findMany)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "ma-9", assetId: "asset-9", asset: { hostname: "lab-box", ipAddress: "10.0.0.9" } },
      ]);
    const r = await retireCertPin(OLD, "acme", { rollover: { liveAt, livePin: NEW.toUpperCase() } });
    expect(r.markedMissed).toBe(1);
    expect(stubbed(prisma.managedAgent.findMany).mock.calls[1][0].where).toEqual({
      installStatus: "active",
      missedCertChangeAt: null,
      OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: liveAt } }],
      NOT: { reportedCertPins: { has: NEW } },
    });
    expect(prisma.managedAgent.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["ma-9"] } }, data: { missedCertChangeAt: expect.any(Date) },
    });
    expect(eventLog.logEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: "agent.cert_change_missed", level: "warning", message: expect.stringContaining("lab-box"),
    }));
  });

  it("a rollover nobody missed writes no mark and no warning", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue([]);
    const r = await retireCertPin(OLD, "acme", { rollover: { liveAt: new Date(), livePin: NEW } });
    expect(r.markedMissed).toBe(0);
    expect(prisma.managedAgent.updateMany).not.toHaveBeenCalled();
    expect(eventLog.logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "agent.cert_change_missed" }));
  });
});

describe("listAgentsMissingPin", () => {
  it("lists active agents that have not reported the pin, oldest-seen first, naming each and flagging non-reporters", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue([
      { id: "ma-1", assetId: "a1", agentVersion: "0.31.0", lastSeenAt: null, reportedCertPinsAt: null, asset: { hostname: null, ipAddress: "10.0.0.1" } },
      { id: "ma-2", assetId: "a2", agentVersion: "0.32.0", lastSeenAt: new Date(0), reportedCertPinsAt: new Date(0), asset: { hostname: "web-2", ipAddress: null } },
    ]);
    const rows = await listAgentsMissingPin(NEW.toUpperCase());
    expect(stubbed(prisma.managedAgent.findMany).mock.calls[0][0]).toEqual(expect.objectContaining({
      where: { installStatus: "active", NOT: { reportedCertPins: { has: NEW } } },
      orderBy: { lastSeenAt: "asc" },
      take: 500,
    }));
    expect(rows.map((r) => [r.assetName, r.reportsPins])).toEqual([["10.0.0.1", false], ["web-2", true]]);
  });
});
