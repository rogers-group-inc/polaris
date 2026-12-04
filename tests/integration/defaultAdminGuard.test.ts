/**
 * tests/integration/defaultAdminGuard.test.ts
 *
 * Business rule 207(a): the default administrator (`User.isDefaultAdmin`)
 * keeps its role and is never deleted — even by an admin-equivalent caller and
 * even while other admins exist. Disabling it (and enabling it again) is the
 * supported way to take it out of use, and stays open.
 *
 * Skips cleanly when DATABASE_URL isn't reachable; see _helpers.ts.
 */

import { it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { createToken } from "../../src/services/apiTokenService.js";
import { createRole, deleteRole } from "../../src/services/roleService.js";
import { hashPassword } from "../../src/utils/password.js";

const d = dbDescribe;

const ADMINLIKE_ROLE = "test-default-admin-adminlike";
const PLAIN_ROLE = "test-default-admin-plain";
const TOKEN_PREFIX = "test-default-admin-";
const DEFAULT_ADMIN = "test-default-admin-target";
// A second admin, so the last-admin-equivalent guard is not what refuses.
const OTHER_ADMIN = "test-default-admin-other";

let adminRoleId = "";
let adminLikeRoleId = "";
let plainRoleId = "";
let defaultAdminId = "";
let token = "";

const bearer = (raw: string) => ({ Authorization: `Bearer ${raw}` });

async function cleanup() {
  await prisma.apiToken.deleteMany({ where: { name: { startsWith: TOKEN_PREFIX } } });
  await prisma.user.deleteMany({ where: { username: { in: [DEFAULT_ADMIN, OTHER_ADMIN] } } });
  await prisma.role.deleteMany({ where: { name: { in: [ADMINLIKE_ROLE, PLAIN_ROLE] } } });
}

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
  await cleanup();
  const admin = await prisma.role.findFirst({ where: { name: "admin" } });
  if (!admin) throw new Error("built-in admin role missing");
  adminRoleId = admin.id;
  adminLikeRoleId = (await createRole({
    name: ADMINLIKE_ROLE,
    permissions: { users: "fullwrite", roles: "fullwrite", apiTokens: "write" },
  })).id;
  plainRoleId = (await createRole({ name: PLAIN_ROLE, permissions: { assets: "read" } })).id;
  const passwordHash = await hashPassword("Initial-Passphrase-Not-Used-1!");
  defaultAdminId = (await prisma.user.create({
    data: { username: DEFAULT_ADMIN, passwordHash, roleId: adminRoleId, authProvider: "local", isDefaultAdmin: true },
  })).id;
  await prisma.user.create({
    data: { username: OTHER_ADMIN, passwordHash, roleId: adminRoleId, authProvider: "local" },
  });
  token = (await createToken({ name: `${TOKEN_PREFIX}admin`, roleId: adminLikeRoleId, createdBy: "integration-test" })).rawToken;
});

afterAll(async () => {
  if (!dbReachable) return;
  await cleanup();
  await deleteRole(adminLikeRoleId).catch(() => {});
  await deleteRole(plainRoleId).catch(() => {});
  await prisma.$disconnect();
});

d("the default administrator (rule 207(a))", () => {
  it("is listed with isDefaultAdmin", async () => {
    const res = await request(app).get("/api/v1/users").set(bearer(token));
    expect(res.status).toBe(200);
    const rows = (Array.isArray(res.body) ? res.body : res.body.users) as { id: string; isDefaultAdmin: boolean }[];
    expect(rows.find((u) => u.id === defaultAdminId)?.isDefaultAdmin).toBe(true);
  });

  it("cannot be moved to another role", async () => {
    const res = await request(app)
      .put(`/api/v1/users/${defaultAdminId}/role`)
      .set(bearer(token))
      .send({ roleId: plainRoleId });
    expect(res.status).toBe(409);
    expect(res.body.error ?? res.body.message).toMatch(/default administrator/);
    expect((await prisma.user.findUnique({ where: { id: defaultAdminId } }))?.roleId).toBe(adminRoleId);
  });

  it("cannot be deleted", async () => {
    const res = await request(app).delete(`/api/v1/users/${defaultAdminId}`).set(bearer(token));
    expect(res.status).toBe(409);
    expect(await prisma.user.findUnique({ where: { id: defaultAdminId } })).not.toBeNull();
  });

  it("can be disabled and enabled again", async () => {
    const off = await request(app).post(`/api/v1/users/${defaultAdminId}/disable`).set(bearer(token));
    expect(off.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: defaultAdminId } }))?.disabledAt).not.toBeNull();
    const on = await request(app).post(`/api/v1/users/${defaultAdminId}/enable`).set(bearer(token));
    expect(on.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: defaultAdminId } }))?.disabledAt).toBeNull();
  });
});
