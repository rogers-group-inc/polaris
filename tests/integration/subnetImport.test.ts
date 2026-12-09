/**
 * tests/integration/subnetImport.test.ts — POST /api/v1/subnets/import, IP
 * management's Import (networks + their IP assignments from one file).
 *
 * Pins, through the real route, multer and services: dryRun creates nothing
 * and returns the plan; the import creates the planned networks in their most
 * specific block and the assignments in them (manual reservations, the
 * importer as creator), adds assignments to a network that already exists
 * without changing it, skips what the plan refused, writes one
 * `subnet.imported` Event; a file with no Network column is a 400; a
 * subnets:write role without reservations:write may preview (canAssign false)
 * but is refused the import of a file listing addresses, and may import one
 * that lists none.
 */

import { it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/db.js";
import { hashPassword } from "../../src/utils/password.js";
import { FUNCTION_KEYS } from "../../src/api/middleware/permissions.js";
import { authedAgent, dbDescribe, dbReachable, ensureTestUser, waitForEventCount } from "./_helpers.js";

const d = dbDescribe;
const PFX = "netimport-test";
const PASSWORD = "netimport-password-not-real";

const CSV = [
  "Network,Name,VLAN,Description,Tags,IP Address,Hostname,MAC Address,Owner,Notes",
  "10.60.1.0/24,Office,10,Office LAN,,,,,,",
  "10.60.1.0/24,,,,,10.60.1.10,printer-01,00:11:22:33:44:55,jdoe,front desk",
  "10.60.1.0/24,,,,,10.60.1.11,printer-02,,,",
  "10.60.1.0/24,,,,,10.99.0.1,stray,,,",
  "10.60.2.0/24,Existing renamed,,,,10.60.2.5,cam-01,,,",
  "172.31.0.0/24,No block,,,,,,,,",
].join("\n");

function post(agent: ReturnType<typeof request.agent>, csrf: string, body: string, dryRun: boolean) {
  return agent
    .post("/api/v1/subnets/import" + (dryRun ? "?dryRun=true" : ""))
    .set("X-CSRF-Token", csrf)
    .attach("file", Buffer.from(body), { filename: "networks.csv", contentType: "text/csv" });
}

function matrix(base: string, overrides: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { key } of FUNCTION_KEYS) out[key] = overrides[key] ?? base;
  return out;
}

async function loginAs(username: string) {
  const agent = request.agent(app);
  await agent.get("/api/v1/auth/me");
  const resp = await agent.post("/api/v1/auth/login").send({ username, password: PASSWORD }).set("Content-Type", "application/json");
  if (resp.status !== 200) throw new Error(`login as ${username} failed (${resp.status})`);
  await agent.get("/api/v1/auth/me");
  const cookies = (agent.jar as any).getCookies({ domain: "127.0.0.1", path: "/", secure: false, script: false });
  const csrf = (cookies.find((c: any) => c.name === "polaris_csrf") || {}).value || "";
  return { agent, csrf };
}

let blockId = "";
let existingId = "";

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
  await ensureTestUser();
});

afterAll(async () => {
  if (!dbReachable) return;
  await prisma.user.deleteMany({ where: { username: { startsWith: PFX } } });
  await prisma.role.deleteMany({ where: { name: { startsWith: PFX } } });
  await prisma.$disconnect();
});

beforeEach(async () => {
  if (!dbReachable) return;
  await prisma.reservation.deleteMany();
  await prisma.subnet.deleteMany();
  await prisma.ipBlock.deleteMany();
  await prisma.event.deleteMany({ where: { action: "subnet.imported" } });
  await prisma.ipBlock.create({ data: { name: "Corp", cidr: "10.0.0.0/8", ipVersion: "v4" } });
  const site = await prisma.ipBlock.create({ data: { name: "Site", cidr: "10.60.0.0/16", ipVersion: "v4" } });
  blockId = site.id;
  const existing = await prisma.subnet.create({
    data: { blockId, cidr: "10.60.2.0/24", name: "Cameras", status: "available", tags: [] },
  });
  existingId = existing.id;
});

d("POST /api/v1/subnets/import", () => {
  it("dryRun returns the plan and creates nothing", async () => {
    const { agent, csrf } = await authedAgent(app);
    const resp = await post(agent, csrf, CSV, true);
    expect(resp.status).toBe(200);
    expect(resp.body.canAssign).toBe(true);
    expect(resp.body.summary).toEqual({
      networksToCreate: 1, networksExisting: 1, networksWithErrors: 1,
      assignmentsToCreate: 3, assignmentsWithErrors: 1, assignmentsToPush: 0,
    });
    const office = resp.body.networks.find((n: any) => n.cidr === "10.60.1.0/24");
    expect(office).toMatchObject({ action: "create", block: { id: blockId }, vlan: 10 });
    expect(await prisma.subnet.count()).toBe(1);
    expect(await prisma.reservation.count()).toBe(0);
  });

  it("imports the planned networks and assignments, and leaves an existing network as it is", async () => {
    const { agent, csrf } = await authedAgent(app);
    const resp = await post(agent, csrf, CSV, false);
    expect(resp.status).toBe(201);
    expect(resp.body).toMatchObject({ networksCreated: 1, assignmentsCreated: 3, failures: [] });

    const office = await prisma.subnet.findFirst({ where: { cidr: "10.60.1.0/24" } });
    expect(office).toMatchObject({ blockId, name: "Office", vlan: 10, purpose: "Office LAN" });
    const officeRes = await prisma.reservation.findMany({ where: { subnetId: office!.id }, orderBy: { ipAddress: "asc" } });
    expect(officeRes.map((r) => [r.ipAddress, r.hostname, r.sourceType, r.status])).toEqual([
      ["10.60.1.10", "printer-01", "manual", "active"],
      ["10.60.1.11", "printer-02", "manual", "active"],
    ]);
    expect(officeRes[0]).toMatchObject({ owner: "jdoe", notes: "front desk" });
    expect(officeRes[0].macAddress?.toLowerCase()).toBe("00:11:22:33:44:55");

    const existing = await prisma.subnet.findUnique({ where: { id: existingId } });
    expect(existing!.name).toBe("Cameras");
    expect(await prisma.reservation.count({ where: { subnetId: existingId, ipAddress: "10.60.2.5" } })).toBe(1);

    expect(await prisma.subnet.count({ where: { cidr: "172.31.0.0/24" } })).toBe(0);
    expect(await waitForEventCount("subnet.imported", 1)).toBe(1);
  });

  it("a second import of the same file creates nothing new and reports the held addresses", async () => {
    const { agent, csrf } = await authedAgent(app);
    await post(agent, csrf, CSV, false);
    const again = await post(agent, csrf, CSV, true);
    expect(again.body.summary.networksToCreate).toBe(0);
    expect(again.body.summary.networksExisting).toBe(2);
    expect(again.body.summary.assignmentsToCreate).toBe(0);
  });

  it("refuses a file with no Network column", async () => {
    const { agent, csrf } = await authedAgent(app);
    const resp = await post(agent, csrf, "Name,IP\nx,10.0.0.1\n", true);
    expect(resp.status).toBe(400);
    expect(resp.body.error ?? resp.body.message).toMatch(/no Network column/);
  });

  it("subnets:write without reservations:write previews, is refused addresses, and imports networks alone", async () => {
    const role = await prisma.role.create({
      data: { name: `${PFX}-role`, permissions: matrix("none", { subnets: "write", reservations: "read", ipBlocks: "read" }) },
    });
    const username = `${PFX}-user`;
    await prisma.user.deleteMany({ where: { username } });
    await prisma.user.create({ data: { username, passwordHash: await hashPassword(PASSWORD), roleId: role.id, authProvider: "local" } });
    const { agent, csrf } = await loginAs(username);

    const preview = await post(agent, csrf, CSV, true);
    expect(preview.status).toBe(200);
    expect(preview.body.canAssign).toBe(false);

    const refused = await post(agent, csrf, CSV, false);
    expect(refused.status).toBe(403);
    expect(await prisma.subnet.count()).toBe(1);

    const ok = await post(agent, csrf, "Network,Name\n10.60.7.0/24,Lab\n", false);
    expect(ok.status).toBe(201);
    expect(ok.body.networksCreated).toBe(1);
  });
});
