/**
 * tests/integration/entityRowReservations.test.ts
 *
 * Business rule 218 against a real database: a table-with-history widget that
 * ticks reserveAddresses puts its rows' addresses into IP management.
 *
 *   - a free address becomes a virtual_server reservation in the most specific
 *     network, named after the row's stored DNS name; an HA pair shares it;
 *   - a manual holder gets an "address in use" card; Accept through the API
 *     releases the holder and reserves the address for the virtual server;
 *   - an interface address gets a card that Accept refuses;
 *   - a second run changes nothing;
 *   - a row the table stops reporting is released, but a table whose newest
 *     row is over an hour old releases nothing;
 *   - a virtual_server row cannot be edited by hand.
 *
 * Skips cleanly when DATABASE_URL isn't reachable; see _helpers.ts.
 */

import { it, expect, beforeAll, afterAll } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/db.js";
import { runEntityRowReservations } from "../../src/services/entityRowReservationService.js";
import { authedAgent, dbDescribe, dbReachable, ensureTestUser } from "./_helpers.js";

const d = dbDescribe;
const PFX = "vsreserve-test";
const ENTITY = { addressSymbol: "addr", portSymbol: "port", columns: [], reserveAddresses: true };

let ns1 = "", ns2 = "", sql = "", widgetId = "", blockId = "", wide = "", narrow = "";

async function cleanup() {
  await prisma.asset.deleteMany({ where: { hostname: { startsWith: PFX } } });
  await prisma.manufacturerProfile.deleteMany({ where: { manufacturer: { startsWith: PFX } } });
  await prisma.ipBlock.deleteMany({ where: { name: PFX } });
}

const entityRow = (assetId: string, rowKey: string, address: string, lastSeen: Date, dnsName: string | null = null) =>
  prisma.assetEntityRow.create({
    data: { assetId, widgetId, rowKey, label: rowKey, address, port: 443, lastSeen, dnsName, dnsAddress: dnsName ? address : null } as never,
  });

const active = (ip: string) => prisma.reservation.findFirst({ where: { ipAddress: ip, status: "active", subnet: { blockId } } });

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
  await ensureTestUser();
  await cleanup();
  ns1 = (await prisma.asset.create({ data: { hostname: `${PFX}-ns1`, assetType: "server", status: "active" } })).id;
  ns2 = (await prisma.asset.create({ data: { hostname: `${PFX}-ns2`, assetType: "server", status: "active" } })).id;
  sql = (await prisma.asset.create({ data: { hostname: `${PFX}-sql`, assetType: "server", status: "active" } })).id;
  const profile = await prisma.manufacturerProfile.create({ data: { manufacturer: `${PFX}-vendor` } });
  widgetId = (await prisma.manufacturerCustomWidget.create({
    data: { profileId: profile.id, name: "Virtual Servers", symbol: "name", type: "table", widgetType: "entityTable", displayOptions: { entityTable: ENTITY } },
  })).id;
  blockId = (await prisma.ipBlock.create({ data: { name: PFX, cidr: "10.218.0.0/16", ipVersion: "v4" } as never })).id;
  wide = (await prisma.subnet.create({ data: { blockId, cidr: "10.218.0.0/20", name: "Site" } as never })).id;
  narrow = (await prisma.subnet.create({ data: { blockId, cidr: "10.218.40.0/24", name: "App tier" } as never })).id;
});

afterAll(async () => {
  if (!dbReachable) return;
  await cleanup();
});

d("virtual server reservations (rule 218)", () => {
  it("reserves, raises cards, accepts through the API, holds still, and releases", async () => {
    const now = new Date();
    const fresh = new Date(now.getTime() - 60_000);
    await entityRow(ns1, "vs_web", "10.218.40.10", fresh, "portal.example.local");
    await entityRow(ns2, "vs_web", "10.218.40.10", fresh);
    await entityRow(ns1, "vs_reports", "10.218.40.15", fresh);
    await entityRow(ns1, "vs_mail", "10.218.40.21", fresh);
    await entityRow(ns1, "vs_outside", "192.0.2.50", fresh);
    await prisma.reservation.create({ data: { subnetId: narrow, ipAddress: "10.218.40.15", hostname: "reports-old", sourceType: "manual", status: "active" } });
    await prisma.reservation.create({ data: { subnetId: narrow, ipAddress: "10.218.40.21", hostname: `${PFX}-sql`, sourceType: "interface_ip", status: "active" } });

    const first = await runEntityRowReservations(now);
    expect([first.create, first.raise]).toEqual([1, 2]);

    // One reservation for the HA pair, in the narrowest network, named after the DNS name.
    const web = await active("10.218.40.10");
    expect(web).toMatchObject({ subnetId: narrow, sourceType: "virtual_server", hostname: "portal.example.local" });
    expect(web!.owner).toBe(`${PFX}-ns1, ${PFX}-ns2`);
    expect(((web!.serverInfo as { holders: unknown[] }).holders).length).toBe(2);
    expect(await prisma.reservation.count({ where: { ipAddress: "192.0.2.50" } })).toBe(0);

    // Nothing changes on a second pass.
    const again = await runEntityRowReservations(now);
    expect(Object.values(again).every((n) => n === 0)).toBe(true);

    // An edit by hand is refused: the widget's pass owns the row.
    const { agent, csrf } = await authedAgent(app);
    const edit = await agent.put(`/api/v1/reservations/${web!.id}`).set("X-CSRF-Token", csrf).send({ hostname: "mine" });
    expect(edit.status).toBe(409);
    expect(edit.body.error || edit.body.message).toMatch(/virtual server/);

    const cards = await prisma.conflict.findMany({ where: { proposedSourceType: "virtual_server", status: "pending", reservation: { subnet: { blockId } } }, include: { reservation: true } });
    const manualCard = cards.find((c) => c.reservation?.sourceType === "manual")!;
    const ifaceCard = cards.find((c) => c.reservation?.sourceType === "interface_ip")!;
    expect((manualCard.addressClaim as { canTake: boolean }).canTake).toBe(true);
    expect((ifaceCard.addressClaim as { canTake: boolean }).canTake).toBe(false);

    // The interface card has no Accept.
    expect((await agent.post(`/api/v1/conflicts/${ifaceCard.id}/accept`).set("X-CSRF-Token", csrf)).status).toBe(409);
    // Accept on the manual one releases the holder and reserves the address for the virtual server.
    expect((await agent.post(`/api/v1/conflicts/${manualCard.id}/accept`).set("X-CSRF-Token", csrf)).status).toBe(200);
    expect(await prisma.reservation.findUnique({ where: { id: manualCard.reservationId! }, select: { status: true } })).toEqual({ status: "released" });
    expect(await active("10.218.40.15")).toMatchObject({ sourceType: "virtual_server", hostname: "vs_reports" });
    // Dismiss (reject) the interface card: it is not raised again.
    expect((await agent.post(`/api/v1/conflicts/${ifaceCard.id}/reject`).set("X-CSRF-Token", csrf)).status).toBe(200);
    expect((await runEntityRowReservations(now)).raise).toBe(0);

    // ns-01's table goes quiet for two hours: the load balancer may be down, so nothing is released.
    const later = new Date(now.getTime() + 2 * 3_600_000);
    await prisma.assetEntityRow.updateMany({ where: { assetId: ns2 }, data: { lastSeen: later } });
    const quiet = await runEntityRowReservations(later);
    expect(quiet.release).toBe(0);
    expect(await active("10.218.40.15")).not.toBeNull();
    // ns-01 answers again without vs_reports: that one is released, the rest stay.
    await prisma.assetEntityRow.updateMany({ where: { assetId: ns1, rowKey: { not: "vs_reports" } }, data: { lastSeen: later } });
    const after = await runEntityRowReservations(later);
    expect(after.release).toBe(1);
    expect(await active("10.218.40.15")).toBeNull();
    expect(await active("10.218.40.10")).not.toBeNull();

    // Unticking the widget releases everything it reserved.
    await prisma.manufacturerCustomWidget.update({ where: { id: widgetId }, data: { displayOptions: { entityTable: { ...ENTITY, reserveAddresses: false } } } });
    await runEntityRowReservations(later);
    expect(await active("10.218.40.10")).toBeNull();
    void wide; void sql;
  });
});
