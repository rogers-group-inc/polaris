/**
 * tests/integration/hostnameGhostSourceRebind.test.ts
 *
 * Business rule 91(k): the duplicate-hostname merge re-binds the absorbed
 * record's sources onto the survivor instead of cascading them. Prod
 * 2026-12-08/09: an asset holding an Arc machine + a vCenter VM lost to a bare
 * AD record, its rows were deleted with it, and Arc (no MAC to re-find the
 * device by) raised the same hostname Conflict after every Accept. Pinned
 * against a real Postgres:
 *   - arc / vcenter-vm rows land on the canonical with their First seen kept;
 *   - the ghost's own `manual` placeholder does not follow;
 *   - the ghost row is gone.
 *
 * Skips cleanly when DATABASE_URL isn't reachable (tests/integration/_helpers).
 */

import { it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { mergeDuplicateHostnameGhost, type DuplicateHostnameAssetRow } from "../../src/services/assetGhostMergeService.js";

const d = dbDescribe;
const HOST = "ghost-rebind-t1.example.test";
const ARC_ID = "/subscriptions/x/resourcegroups/rg/providers/microsoft.hybridcompute/machines/ghost-rebind-t1";
const VM_ID = "500a7d2b-0000-0000-0000-ghostrebind01";
const AD_ID = "ad-guid-ghost-rebind-01";
const FIRST_SEEN = new Date("2026-11-01T00:00:00Z");

const SELECT = {
  id: true, hostname: true, ipAddress: true, macAddress: true, serialNumber: true, manufacturer: true,
  model: true, assetType: true, os: true, osVersion: true, assignedTo: true, notes: true,
  learnedLocation: true, acquiredAt: true, lastSeen: true, lastSeenSource: true, monitored: true,
  updatedAt: true, tags: true, sources: { select: { sourceKind: true } },
} as const;

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
});

afterAll(async () => {
  if (!dbReachable) return;
  await cleanup();
  await prisma.$disconnect();
});

async function cleanup(): Promise<void> {
  await prisma.assetSource.deleteMany({ where: { externalId: { in: [ARC_ID, VM_ID, AD_ID] } } });
  await prisma.asset.deleteMany({ where: { hostname: HOST } });
}

beforeEach(async () => {
  if (!dbReachable) return;
  await cleanup();
});

d("duplicate-hostname merge — sources are re-bound, not cascaded (rule 91(k))", () => {
  it("moves the ghost's arc and vcenter-vm rows onto the canonical and drops only its manual placeholder", async () => {
    const canonical = await prisma.asset.create({ data: { hostname: HOST, assetType: "server", status: "active" } });
    const ghost = await prisma.asset.create({
      data: { hostname: HOST, assetType: "server", status: "active", serialNumber: "VMware-42 0a a4 13 c5 43 29 1c-52 64 60 f3 9d 15 fb bb" },
    });
    await prisma.assetSource.createMany({
      data: [
        { assetId: canonical.id, sourceKind: "ad", externalId: AD_ID, observed: {}, firstSeen: FIRST_SEEN },
        { assetId: ghost.id, sourceKind: "arc", externalId: ARC_ID, observed: {}, firstSeen: FIRST_SEEN },
        { assetId: ghost.id, sourceKind: "vcenter-vm", externalId: VM_ID, observed: {}, firstSeen: FIRST_SEEN },
        { assetId: ghost.id, sourceKind: "manual", externalId: ghost.id, observed: {} },
      ],
      // asset.create's shadow-write (src/db.ts) upserts the ghost's manual
      // placeholder fire-and-forget; when it lands first, a plain createMany
      // collides on (sourceKind, externalId). Either order leaves one row.
      skipDuplicates: true,
    });

    const [c, g] = await Promise.all([
      prisma.asset.findUniqueOrThrow({ where: { id: canonical.id }, select: SELECT }),
      prisma.asset.findUniqueOrThrow({ where: { id: ghost.id }, select: SELECT }),
    ]);
    await mergeDuplicateHostnameGhost(c as DuplicateHostnameAssetRow, g as DuplicateHostnameAssetRow);

    expect(await prisma.asset.findUnique({ where: { id: ghost.id } })).toBeNull();
    const rows = await prisma.assetSource.findMany({
      where: { assetId: canonical.id },
      select: { sourceKind: true, externalId: true, firstSeen: true },
      orderBy: { sourceKind: "asc" },
    });
    // The survivor may hold its OWN manual placeholder (externalId = its id);
    // the ghost's (externalId = the ghost's id) must not have followed.
    const moved = rows.filter((r) => !(r.sourceKind === "manual" && r.externalId === canonical.id));
    expect(moved.map((r) => r.sourceKind)).toEqual(["ad", "arc", "vcenter-vm"]);
    for (const r of moved) expect(r.firstSeen?.toISOString()).toBe(FIRST_SEEN.toISOString());
    expect(await prisma.assetSource.count({ where: { sourceKind: "manual", externalId: ghost.id } })).toBe(0);
    // Null-fill still carries the serial Arc stamped on the absorbed row.
    const after = await prisma.asset.findUniqueOrThrow({ where: { id: canonical.id }, select: { serialNumber: true } });
    expect(after.serialNumber).toContain("VMware-42");
  });
});
