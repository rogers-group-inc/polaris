/**
 * tests/integration/arcVmwareSerialMatch.test.ts
 *
 * Business rule 91(k), the Arc half: a VMware guest's serial spells out its
 * BIOS UUID, so the Arc sync finds an asset by that serial when the asset's
 * vcenter-vm row is not there to index (re-attached a pass later, or still in
 * its own review card). Prod 2026-12-08/09: one VM raised the same Arc
 * hostname Conflict four times in a day. Pinned against a real Postgres:
 *   1. an asset carrying the serial is adopted — Arc source attached, no Conflict.
 *   2. two assets spelling the same UUID (a cloned template) adopt nothing:
 *      the hostname step raises the Conflict as before.
 *
 * Skips cleanly when DATABASE_URL isn't reachable (tests/integration/_helpers).
 */

import { it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { syncArcDevices } from "../../src/services/discovery/discoveryEngine.js";
import { normalizeArcMachine } from "../../src/services/azureArcService.js";

const d = dbDescribe;
const HOST = "arc-vmserial-t1";
const FQDN = `${HOST}.example.test`;
const SUB = "22222222-2222-2222-2222-222222222222";
const ARM_ID = `/subscriptions/${SUB}/resourceGroups/rg-test/providers/Microsoft.HybridCompute/machines/${FQDN}`;
const INTEGRATION = "arc-vmserial-test";
// The prod pair: vCenter's biosUuid 420aa413-…, Arc's vmUuid its byte swap.
const SERIAL = "VMware-42 0a a4 13 c5 43 29 1c-52 64 60 f3 9d 15 fb bb";
const ARC_VM_UUID = "13a40a42-43c5-1c29-5264-60f39d15fbbb";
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
  await prisma.assetSource.deleteMany({ where: { externalId: ARM_ID.toLowerCase() } });
  const intgs = await prisma.integration.findMany({ where: { name: INTEGRATION }, select: { id: true } });
  if (intgs.length) {
    await prisma.conflict.deleteMany({ where: { integrationId: { in: intgs.map((i) => i.id) } } });
    await prisma.integration.deleteMany({ where: { id: { in: intgs.map((i) => i.id) } } });
  }
  await prisma.asset.deleteMany({ where: { hostname: { contains: HOST, mode: "insensitive" } } });
}

beforeEach(async () => {
  if (!dbReachable) return;
  await cleanup();
  const intg = await prisma.integration.create({
    data: { type: "azurearc", name: INTEGRATION, config: {}, enabled: true },
  });
  integrationId = intg.id;
});

function result() {
  const m = normalizeArcMachine({
    id: ARM_ID,
    name: FQDN,
    type: "Microsoft.HybridCompute/machines",
    location: "eastus",
    subscriptionId: SUB,
    resourceGroup: "rg-test",
    properties: {
      status: "Connected",
      displayName: FQDN,
      dnsFqdn: FQDN,
      osType: "linux",
      osName: "linux",
      vmUuid: ARC_VM_UUID,
    },
  });
  return { machines: [m!], clusters: [], subscriptionsQueried: 1, usedFallback: false };
}

d("Arc sync — a VMware serial on the asset is the VM's BIOS UUID (rule 91(k))", () => {
  it("adopts the asset carrying the serial: Arc source attached, no Conflict", async () => {
    const asset = await prisma.asset.create({
      data: { hostname: FQDN, assetType: "server", status: "active", serialNumber: SERIAL },
    });

    const r = await syncArcDevices(integrationId, INTEGRATION, {}, result() as any);

    expect(r.skipped).toEqual([]);
    const src = await prisma.assetSource.findFirst({
      where: { sourceKind: "arc", externalId: ARM_ID.toLowerCase() },
      select: { assetId: true },
    });
    expect(src?.assetId).toBe(asset.id);
    expect(await prisma.conflict.count({ where: { integrationId } })).toBe(0);
  });

  it("two assets spelling one UUID (a cloned template) adopt nothing — the hostname Conflict stands", async () => {
    await prisma.asset.create({ data: { hostname: FQDN, assetType: "server", status: "active", serialNumber: SERIAL } });
    await prisma.asset.create({ data: { hostname: `${HOST}-clone`, assetType: "server", status: "active", serialNumber: SERIAL } });

    await syncArcDevices(integrationId, INTEGRATION, {}, result() as any);

    expect(await prisma.assetSource.count({ where: { sourceKind: "arc", externalId: ARM_ID.toLowerCase() } })).toBe(0);
    expect(await prisma.conflict.count({ where: { integrationId } })).toBe(1);
  });
});
