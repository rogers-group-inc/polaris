/**
 * tests/integration/interfaceMacSighting.test.ts
 *
 * Business rule 207 through the real `syncDhcpSubnets`. A switch Polaris
 * polls reports its interface MACs, and the interface-scrape fold stores a
 * sequential run as ONE range row. When the gate sees one of those ports as a
 * DHCP client (a reservation) or in its detected-device inventory, that is the
 * switch talking to its gate. Before this rule the asset index held only the
 * range's first MAC, so Phase 7 minted an endpoint asset per port (prod
 * 2026-12-04: one core switch, three assets on one address).
 *
 * Pins: no asset is minted for a port MAC; the switch's address, primary MAC
 * and MAC rows are untouched; a MAC just outside the range still becomes its
 * own asset.
 *
 * Skips cleanly when DATABASE_URL isn't reachable (tests/integration/_helpers).
 */

import { it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { syncDhcpSubnets } from "../../src/services/discovery/discoveryEngine.js";

const d = dbDescribe;
const HOST = "IMS-CORE-SWITCH";
const GATE = "IMS-GW";
const RANGE_START = "1C:D1:1A:8F:90:34";
const RANGE_END = "1C:D1:1A:8F:90:3E";
const PORT_A = "1C:D1:1A:8F:90:35";
const PORT_B = "1C:D1:1A:8F:90:3C";
const OUTSIDE = "1C:D1:1A:8F:90:60";
const IP = "10.207.53.130";
const IP_OUTSIDE = "10.207.53.160";
let integrationId = "";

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
  const macs = [RANGE_START, PORT_A, PORT_B, OUTSIDE];
  const owned = await prisma.assetMacAddress.findMany({ where: { mac: { in: macs } }, select: { assetId: true } });
  const named = await prisma.asset.findMany({
    where: { OR: [{ macAddress: { in: macs } }, { hostname: { startsWith: "IMS-" } }] },
    select: { id: true },
  });
  const ids = [...new Set([...owned.map((m) => m.assetId), ...named.map((a) => a.id)])];
  if (ids.length) await prisma.asset.deleteMany({ where: { id: { in: ids } } });
  const intgs = await prisma.integration.findMany({ where: { name: "ims-test" }, select: { id: true } });
  if (intgs.length) {
    await prisma.conflict.deleteMany({ where: { integrationId: { in: intgs.map((i) => i.id) } } });
    await prisma.integration.deleteMany({ where: { id: { in: intgs.map((i) => i.id) } } });
  }
}

beforeEach(async () => {
  if (!dbReachable) return;
  await cleanup();
  const intg = await prisma.integration.create({
    data: { type: "fortimanager", name: "ims-test", config: {}, enabled: true },
  });
  integrationId = intg.id;
});

async function seedSwitch(): Promise<string> {
  const seen = new Date(Date.now() - 600_000);
  const a = await prisma.asset.create({
    data: {
      hostname: HOST, assetType: "switch", status: "active", monitored: true,
      ipAddress: IP, macAddress: RANGE_START,
      macAddressRows: {
        create: [{ mac: RANGE_START, macEnd: RANGE_END, source: "monitor-interface", lastSeen: seen, firstSeen: seen }],
      },
    },
  });
  return a.id;
}

function reservation(mac: string, ip: string) {
  return {
    device: GATE, interfaceName: "internal", hostname: HOST, type: "dhcp-reservation" as const, seenLeased: true,
    macAddress: mac, ipAddress: ip,
  };
}

function inv(mac: string, ip: string) {
  return {
    device: GATE, hostname: HOST, os: "", osVersion: "", hardwareVendor: "", interfaceName: "internal",
    switchName: "", switchPort: "", apName: "", user: "", isOnline: true,
    lastSeen: new Date().toISOString(), macAddress: mac, ipAddress: ip,
  };
}

function resultWith(dhcpEntries: any[], deviceInventory: any[]) {
  return {
    subnets: [], devices: [], interfaceIps: [],
    dhcpEntries, deviceInventory,
    inventoryDevices: deviceInventory.length ? [GATE] : [],
    knownDeviceNames: [GATE], knownDeviceSerials: [],
    fortiSwitches: [], fortiAps: [], vips: [],
    switchMacTable: [], arpTable: [], arpQueriedDevices: [],
  } as any;
}

const run = (dhcpEntries: any[], deviceInventory: any[]) =>
  syncDhcpSubnets(integrationId, "ims-test", "fortimanager", resultWith(dhcpEntries, deviceInventory), "tester", "full");

const family = () =>
  prisma.asset.findMany({ where: { hostname: { startsWith: HOST } }, select: { id: true, hostname: true, macAddress: true } });

d("a device's own interface MAC is not a new endpoint (business rule 207)", () => {
  it("a reservation and an inventory row on two of the switch's ports mint nothing and change nothing", async () => {
    const id = await seedSwitch();
    await run([reservation(PORT_A, IP)], [inv(PORT_A, IP), inv(PORT_B, IP)]);

    const assets = await family();
    expect(assets.map((a) => a.id)).toEqual([id]);
    const sw = await prisma.asset.findUniqueOrThrow({
      where: { id },
      select: { hostname: true, ipAddress: true, macAddress: true, macAddressRows: { select: { mac: true, macEnd: true, source: true } } },
    });
    expect(sw.hostname).toBe(HOST);
    expect(sw.ipAddress).toBe(IP);
    expect(sw.macAddress).toBe(RANGE_START);
    expect(sw.macAddressRows).toEqual([{ mac: RANGE_START, macEnd: RANGE_END, source: "monitor-interface" }]);
  });

  it("a MAC just outside the range still becomes its own asset", async () => {
    const id = await seedSwitch();
    await run([], [inv(OUTSIDE, IP_OUTSIDE)]);
    const assets = await family();
    expect(assets).toHaveLength(2);
    const other = assets.find((a) => a.id !== id);
    expect(other?.macAddress).toBe(OUTSIDE);
  });
});
