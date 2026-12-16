/**
 * tests/unit/agentUpgradeSkipDown.test.ts
 *
 * upgradeAllOutdated never attempts a host monitoring reads as DOWN: the
 * SSH/WinRM connect would only sit out its timeout while holding one of the
 * pool slots every reachable host is queued behind. The row is left untouched
 * for the next fan-out, and the deferral is recorded as its own Event action
 * (agent.upgrade_deferred) so an automation keyed on agent.upgrade_skipped —
 * "a host stranded on its old binary" — doesn't page about a host that is off.
 * An UNMONITORED asset's monitorStatus is stale, so it is still attempted.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  getInventory: vi.fn(),
}));

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
beforeEach(() => resetEventLogStub());
vi.mock("../../src/services/agentBuildService.js", () => ({
  getInventory: h.getInventory,
}));

const { upgradeAllOutdated } = await import("../../src/services/agentInstallService.js");

const row = (id: string, monitored: boolean, monitorStatus: string) => ({
  id, assetId: `asset-${id}`, agentVersion: "0.18.0",
  asset: { hostname: `HOST-${id}`, ipAddress: null, monitored, monitorStatus },
});

beforeEach(() => resetDbStub());

beforeEach(() => {
  vi.clearAllMocks();
  h.getInventory.mockResolvedValue({ manifest: { currentVersion: "0.19.0" } });
  // Every attempted row refuses at the first read — enough to tell an
  // attempted row (startUpgrade ran, agent.upgrade_skipped) from a deferred one.
  stubbed(prisma.managedAgent.findUnique).mockResolvedValue(null);
});

describe("upgradeAllOutdated — decommissioned hosts", () => {
  it("never selects an agent whose asset is decommissioned", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue([]);
    await upgradeAllOutdated("tester");
    const where = stubbed(prisma.managedAgent.findMany).mock.calls[0][0].where;
    expect(where.asset).toEqual({ status: { not: "decommissioned" } });
    // The fleet filter rides alongside the upgradeable/lagging filter, not instead of it.
    expect(where.installStatus).toEqual({ in: ["active", "upgrade_failed"] });
    expect(where.NOT).toEqual({ agentVersion: "0.19.0" });
  });
});

describe("upgradeAllOutdated — down hosts", () => {
  it("defers a monitored DOWN host without attempting it, and still attempts the rest", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue([
      row("down", true, "down"),
      row("up", true, "up"),
      row("stale", false, "down"),
    ]);

    const r = await upgradeAllOutdated("tester");

    expect(r.eligible).toBe(3);
    expect(r.deferredDown).toBe(1);
    const attempted = stubbed(prisma.managedAgent.findUnique).mock.calls.map((c: any[]) => c[0].where.id).sort();
    expect(attempted).toEqual(["stale", "up"]);

    const deferred = eventLog.logEventsBatch.mock.calls[0][0] as any[];
    expect(deferred).toHaveLength(1);
    expect(deferred[0]).toMatchObject({
      action: "agent.upgrade_deferred", resourceId: "asset-down", resourceName: "HOST-down", level: "info",
    });
    expect(r.perAsset.find((p) => p.managedAgentId === "down")).toMatchObject({ ok: false, error: "host is down" });

    // The skip Event belongs to rows that were attempted and refused, never
    // to the deferred one.
    const skippedFor = eventLog.logEvent.mock.calls
      .map((c: any[]) => c[0])
      .filter((e: any) => e.action === "agent.upgrade_skipped")
      .map((e: any) => e.resourceId);
    expect(skippedFor).not.toContain("asset-down");
  });

  it("writes no deferral when nothing is down", async () => {
    stubbed(prisma.managedAgent.findMany).mockResolvedValue([row("up", true, "up")]);
    const r = await upgradeAllOutdated("tester");
    expect(r.deferredDown).toBe(0);
    expect(eventLog.logEventsBatch).not.toHaveBeenCalled();
  });
});
