/**
 * tests/integration/interfaceMacGhostMerge.test.ts
 *
 * The interface-MAC pass of the mergeDuplicateHostnameAssets job
 * (`mergeInterfaceMacGhosts`, business rule 213), against a real database so
 * the raw range-containment query runs. Prod 2026-12-04: a core switch
 * reporting eleven sequential interface MACs sat beside two endpoint assets
 * minted for two of its own ports, all three on one address.
 *
 * Skips cleanly when DATABASE_URL isn't reachable (tests/integration/_helpers).
 */

import { it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { mergeInterfaceMacGhosts } from "../../src/services/assetGhostMergeService.js";

const d = dbDescribe;
const SWITCH_NAME = "IMGM-CORE-SWITCH";
const RANGE_START = "1C:D1:1A:7E:90:34";
const RANGE_END = "1C:D1:1A:7E:90:3E";
const PORT_MAC = "1C:D1:1A:7E:90:35";
const OUTSIDE_MAC = "1C:D1:1A:7E:90:50";
const IP = "10.207.153.130";

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
});

afterAll(async () => {
  if (!dbReachable) return;
  await cleanup();
  await prisma.$disconnect();
});

beforeEach(async () => {
  if (!dbReachable) return;
  await cleanup();
});

async function cleanup(): Promise<void> {
  await prisma.asset.deleteMany({ where: { hostname: { startsWith: "IMGM-" } } });
}

async function seedSwitch(over: { status?: "active" | "decommissioned"; hostname?: string; range?: [string, string] } = {}): Promise<string> {
  const a = await prisma.asset.create({
    data: {
      hostname: over.hostname ?? SWITCH_NAME, assetType: "switch", status: over.status ?? "active",
      ipAddress: IP, macAddress: RANGE_START, monitored: true,
    },
  });
  const [start, end] = over.range ?? [RANGE_START, RANGE_END];
  await prisma.assetMacAddress.create({
    data: { assetId: a.id, mac: start, macEnd: end, source: "monitor-interface", lastSeen: new Date() },
  });
  return a.id;
}

async function seedGhost(mac: string, opts: { extraKind?: string; hostnameOverride?: string } = {}): Promise<string> {
  const a = await prisma.asset.create({
    data: {
      hostname: `IMGM-CORE-SWITCH-${mac.replace(/:/g, "").slice(-6)}`, macAddress: mac, ipAddress: IP,
      assetType: "other", status: "active",
      ...(opts.hostnameOverride ? { hostnameOverride: opts.hostnameOverride } : {}),
    },
  });
  await prisma.assetSource.create({
    data: { assetId: a.id, sourceKind: "fortigate-endpoint", externalId: `imgm-${mac}`, observed: {} },
  });
  await prisma.assetMacAddress.create({
    data: { assetId: a.id, mac, source: "dhcp-reservation", lastSeen: new Date() },
  });
  if (opts.extraKind) {
    await prisma.assetSource.create({
      data: { assetId: a.id, sourceKind: opts.extraKind, externalId: `${opts.extraKind}-${a.id}`, observed: {} },
    });
  }
  return a.id;
}

d("mergeInterfaceMacGhosts", () => {
  it("absorbs an endpoint asset whose MAC is one of the switch's own ports, keeping the MAC as an exact row", async () => {
    const switchId = await seedSwitch();
    const ghostId = await seedGhost(PORT_MAC);

    const stats = await mergeInterfaceMacGhosts();

    expect(stats.merged).toBe(1);
    expect(await prisma.asset.findUnique({ where: { id: ghostId } })).toBeNull();
    const sw = await prisma.asset.findUniqueOrThrow({ where: { id: switchId }, select: { hostname: true, macAddress: true, monitored: true } });
    expect(sw.hostname).toBe(SWITCH_NAME);
    expect(sw.macAddress).toBe(RANGE_START);
    expect(sw.monitored).toBe(true);
    const macs = await prisma.assetMacAddress.findMany({ where: { assetId: switchId }, select: { mac: true, macEnd: true } });
    expect(macs).toEqual(expect.arrayContaining([{ mac: PORT_MAC, macEnd: null }, { mac: RANGE_START, macEnd: RANGE_END }]));
    const kinds = (await prisma.assetSource.findMany({ where: { assetId: switchId }, select: { sourceKind: true } })).map((s) => s.sourceKind);
    expect(kinds).not.toContain("fortigate-endpoint");
    const ev = await prisma.event.findFirst({
      where: { action: "asset.duplicate_merged", resourceId: switchId },
      orderBy: { timestamp: "desc" },
    });
    expect(ev?.message).toContain(PORT_MAC);
    expect((ev?.details as Record<string, unknown>)?.matchedOn).toBe("interface-mac");
  });

  it("matches the range bounds themselves", async () => {
    await seedSwitch();
    const ghostId = await seedGhost(RANGE_END);
    expect((await mergeInterfaceMacGhosts()).merged).toBe(1);
    expect(await prisma.asset.findUnique({ where: { id: ghostId } })).toBeNull();
  });

  it("leaves a MAC outside the range alone", async () => {
    await seedSwitch();
    const ghostId = await seedGhost(OUTSIDE_MAC);
    expect((await mergeInterfaceMacGhosts()).merged).toBe(0);
    expect(await prisma.asset.findUnique({ where: { id: ghostId } })).not.toBeNull();
  });

  it("is idempotent — a second run finds nothing", async () => {
    await seedSwitch();
    await seedGhost(PORT_MAC);
    await mergeInterfaceMacGhosts();
    expect((await mergeInterfaceMacGhosts()).merged).toBe(0);
  });

  it("dry-run decides but writes nothing", async () => {
    await seedSwitch();
    const ghostId = await seedGhost(PORT_MAC);
    expect((await mergeInterfaceMacGhosts({ dryRun: true })).merged).toBe(0);
    expect(await prisma.asset.findUnique({ where: { id: ghostId } })).not.toBeNull();
  });

  it("leaves a ghost with an authoritative source of its own alone", async () => {
    await seedSwitch();
    const ghostId = await seedGhost(PORT_MAC, { extraKind: "intune" });
    expect((await mergeInterfaceMacGhosts()).merged).toBe(0);
    expect(await prisma.asset.findUnique({ where: { id: ghostId } })).not.toBeNull();
  });

  it("leaves a ghost whose hostname an operator pinned alone", async () => {
    await seedSwitch();
    const ghostId = await seedGhost(PORT_MAC, { hostnameOverride: "IMGM-PINNED" });
    expect((await mergeInterfaceMacGhosts()).merged).toBe(0);
    expect(await prisma.asset.findUnique({ where: { id: ghostId } })).not.toBeNull();
  });

  it("never merges into a decommissioned device", async () => {
    await seedSwitch({ status: "decommissioned" });
    const ghostId = await seedGhost(PORT_MAC);
    expect((await mergeInterfaceMacGhosts()).merged).toBe(0);
    expect(await prisma.asset.findUnique({ where: { id: ghostId } })).not.toBeNull();
  });

  it("refuses when two devices' ranges both hold the MAC", async () => {
    await seedSwitch();
    await seedSwitch({ hostname: "IMGM-OTHER-SWITCH", range: ["1C:D1:1A:7E:90:30", "1C:D1:1A:7E:90:36"] });
    const ghostId = await seedGhost(PORT_MAC);
    const stats = await mergeInterfaceMacGhosts();
    expect(stats.merged).toBe(0);
    expect(stats.skipped).toBe(1);
    expect(await prisma.asset.findUnique({ where: { id: ghostId } })).not.toBeNull();
  });
});
