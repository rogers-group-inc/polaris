/**
 * tests/integration/monitorPassIcmpOnly.test.ts — a cursor-mode monitor pass
 * whose only due work is BATCHED ICMP probes still probes.
 *
 * Batched ICMP status probes and the loss sweep are deliberately not work
 * items: runMonitorPass runs them after the per-asset workers. An early return
 * on an empty work list used to skip them, so a fleet whose light loop was all
 * ICMP — a fresh install (cursor is the default queue mode) with only
 * directory / hypervisor / workload integrations, e.g. a Proxmox VE cluster —
 * never had a single asset probed. Every one sat with no monitor status and
 * nothing was logged. Found testing the Proxmox integration on 2026-12-03.
 *
 * The pinger is mocked (the result is what matters, not the packets), the
 * database is real: the due decision reads the settings resolver and the
 * verdict lands through recordProbeResult + the probe patch buffer.
 */

import { it, expect, vi, beforeEach, afterAll } from "vitest";

const { pingTargetsMock } = vi.hoisted(() => ({ pingTargetsMock: vi.fn() }));
vi.mock("../../src/utils/burstPing.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/burstPing.js")>()),
  pingTargets: pingTargetsMock,
}));

import { dbDescribe, dbReachable } from "./_helpers.js";
import { prisma } from "../../src/db.js";
import { runMonitorPass } from "../../src/services/monitoringService.js";
import { flushProbePatchBuffer } from "../../src/services/probePatchBuffer.js";

const HOST = "icmp-only-pass-test";
const IP = "192.0.2.77"; // TEST-NET-1: never a real host

let assetId = "";

beforeEach(async () => {
  if (!dbReachable) return;
  pingTargetsMock.mockReset();
  pingTargetsMock.mockResolvedValue(new Map([[IP, { sent: 1, received: 1, avgRttMs: 0.8 }]]));
  await prisma.asset.deleteMany({ where: { hostname: HOST } });
  // Every OTHER monitored asset is parked in maintenance for the pass, so this
  // one is the whole fleet and the work list is guaranteed empty. Restored below.
  assetId = (await prisma.asset.create({
    data: {
      hostname: HOST, assetType: "server", status: "active",
      ipAddress: IP, monitored: true, responseTimePolling: "icmp",
    },
  })).id;
});

afterAll(async () => {
  if (!dbReachable) return;
  await prisma.asset.deleteMany({ where: { hostname: HOST } });
});

dbDescribe("runMonitorPass — ICMP-only fleet", () => {
  it("probes a batched ICMP asset when nothing else is due", async () => {
    const others = await prisma.asset.findMany({
      where: { monitored: true, status: { not: "maintenance" }, id: { not: assetId } },
      select: { id: true, status: true },
    });
    await prisma.asset.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { status: "maintenance" } });
    try {
      const stats = await runMonitorPass({ cadences: ["probe"] });
      expect(pingTargetsMock).toHaveBeenCalledTimes(1);
      expect(pingTargetsMock.mock.calls[0][0]).toEqual([expect.objectContaining({ target: IP })]);
      expect(stats.probed).toBe(1);

      await flushProbePatchBuffer();
      const row = await prisma.asset.findUniqueOrThrow({ where: { id: assetId }, select: { lastMonitorAt: true } });
      expect(row.lastMonitorAt).not.toBeNull();
    } finally {
      for (const o of others) {
        await prisma.asset.update({ where: { id: o.id }, data: { status: o.status } });
      }
    }
  });
});
