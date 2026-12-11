/**
 * tests/unit/subnetIpsPage.test.ts — how getSubnetIps reads a page's rows.
 *
 * The network slide-over now loads up to 16 384 addresses at once so its table
 * can sort and filter the whole network in the browser, and the export asks for
 * every address of the network. An `IN` list that long is a slow plan, and past
 * 65 535 entries a bind-parameter error, so a big page reads the subnet's
 * reservations by subnetId and asks for assets in slices. A small page keeps
 * the one `IN` query. Prisma is mocked; the shapes are what the panel reads.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const prisma = {
  subnet: { findUnique: vi.fn() },
  reservation: { findMany: vi.fn(), count: vi.fn(async () => 0) },
  asset: { findMany: vi.fn(async () => []) },
  assetMacAddress: { findMany: vi.fn(async () => []) },
};
vi.mock("../../src/db.js", () => ({ prisma }));

const { getSubnetIps } = await import("../../src/services/subnetService.js");

beforeEach(() => {
  vi.clearAllMocks();
  prisma.reservation.count.mockResolvedValue(0);
  prisma.asset.findMany.mockResolvedValue([]);
  prisma.assetMacAddress.findMany.mockResolvedValue([]);
});

function net(cidr: string) {
  prisma.subnet.findUnique.mockResolvedValue({
    id: "s1", name: "lan", cidr, status: "available", vlan: null, purpose: null,
    integration: null, fortigateDevice: null, lastDiscoveredAt: null,
  });
}
const res = (ipAddress: string, over: Record<string, unknown> = {}) => ({
  id: "r-" + ipAddress, ipAddress, status: "active", sourceType: "manual", hostname: null, owner: null,
  macAddress: null, dhcpBinding: null, vipInfo: null, pushStatus: null, pushQueuedAt: null,
  pushAttempts: 0, pushError: null, notes: null, expiresAt: null, leaseExpiresAt: null,
  createdBy: null, conflictMessage: null, ...over,
});

describe("getSubnetIps page reads", () => {
  it("a /24 page asks for its addresses with one IN query", async () => {
    net("10.0.0.0/24");
    prisma.reservation.findMany.mockResolvedValue([res("10.0.0.5")]);
    const out = await getSubnetIps("s1", 1, 16384);
    const where = prisma.reservation.findMany.mock.calls[0][0].where;
    expect(where.ipAddress.in).toHaveLength(256);
    expect(prisma.asset.findMany).toHaveBeenCalledTimes(1);
    expect(out.ips).toHaveLength(256);
    const five = (out.ips as Array<{ address: string; reservation: { id: string } | null }>).find((i) => i.address === "10.0.0.5");
    expect(five?.reservation?.id).toBe("r-10.0.0.5");
  });

  it("a /18 page reads reservations by subnet and keeps only the page's", async () => {
    net("10.0.0.0/18");
    prisma.reservation.findMany.mockResolvedValue([
      res("10.0.0.5"),
      res("10.0.63.254"),
      // Outside the page's addresses (a stray row) — dropped, never shown.
      res("10.9.9.9"),
      // A released row beside the active one on the same address — active wins.
      res("10.0.0.5", { id: "old", status: "released" }),
    ]);
    const out = await getSubnetIps("s1", 1, 16384);
    const where = prisma.reservation.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ subnetId: "s1" });
    // 16 384 addresses in slices of 4 096 — four asset queries, none over the limit.
    expect(prisma.asset.findMany).toHaveBeenCalledTimes(4);
    const assetCalls = prisma.asset.findMany.mock.calls as unknown as Array<[{ where: { ipAddress: { in: string[] } } }]>;
    for (const call of assetCalls) {
      expect(call[0].where.ipAddress.in.length).toBeLessThanOrEqual(4096);
    }
    expect(out.ips).toHaveLength(16384);
    const withRes = (out.ips as Array<{ address: string; reservation: { id: string } | null }>).filter((i) => i.reservation);
    expect(withRes.map((i) => i.address)).toEqual(["10.0.0.5", "10.0.63.254"]);
    expect(withRes[0]?.reservation?.id).toBe("r-10.0.0.5");
  });
});
