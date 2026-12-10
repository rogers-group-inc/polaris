/**
 * tests/integration/rolePeopleTokenSplit.test.ts
 *
 * Business rule 220 through the real routes: a role is for people or for API
 * tokens, never both. A token may not bind a role a user holds or a group
 * mapping names; a user and a group mapping may not get a role a live token is
 * bound to; a revoked token frees its role; GET /roles flags a pre-rule mix.
 *
 * Skips cleanly when DATABASE_URL isn't reachable; see _helpers.ts.
 */

import { it, expect, beforeAll, afterAll } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/db.js";
import { hashPassword } from "../../src/utils/password.js";
import { authedAgent, dbDescribe, dbReachable, ensureTestUser } from "./_helpers.js";
import { createRole, deleteRole } from "../../src/services/roleService.js";

const d = dbDescribe;

const PEOPLE_ROLE = "test-r220-people";
const TOKEN_ROLE = "test-r220-token";
const MAPPED_ROLE = "test-r220-mapped";
const PREFIX = "test-r220-";
const USERNAME = "test-r220-user";
let peopleRoleId = "";
let tokenRoleId = "";
let mappedRoleId = "";
let userId = "";

async function cleanup() {
  await prisma.apiToken.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.groupMapping.deleteMany({ where: { groupKey: { startsWith: PREFIX } } });
  await prisma.user.deleteMany({ where: { username: { startsWith: PREFIX } } });
  await prisma.role.deleteMany({ where: { name: { in: [PEOPLE_ROLE, TOKEN_ROLE, MAPPED_ROLE] } } });
}

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
  await ensureTestUser();
  await cleanup();
  peopleRoleId = (await createRole({ name: PEOPLE_ROLE, permissions: { assets: "read" } })).id;
  tokenRoleId = (await createRole({ name: TOKEN_ROLE, permissions: { assets: "read" } })).id;
  mappedRoleId = (await createRole({ name: MAPPED_ROLE, permissions: { assets: "read" } })).id;
  userId = (await prisma.user.create({
    data: { username: USERNAME, passwordHash: await hashPassword("R220-Test-Passw0rd-2026!"), roleId: peopleRoleId, authProvider: "local" },
  })).id;
  await prisma.groupMapping.create({ data: { provider: "oidc", groupKey: PREFIX + "group", groupLabel: PREFIX + "group", roleId: mappedRoleId } });
});

afterAll(async () => {
  if (!dbReachable) return;
  await cleanup();
  for (const id of [peopleRoleId, tokenRoleId, mappedRoleId]) await deleteRole(id).catch(() => {});
  await prisma.$disconnect();
});

d("business rule 220 — a role is for people or for API tokens", () => {
  it("a token may not bind a role a user holds, or one a group mapping names", async () => {
    const { agent, csrf } = await authedAgent(app);
    const held = await agent.post("/api/v1/api-tokens").set("X-CSRF-Token", csrf).send({ name: PREFIX + "a", roleId: peopleRoleId });
    expect(held.status).toBe(409);
    expect(JSON.stringify(held.body)).toMatch(/held by 1 user/);
    const mapped = await agent.post("/api/v1/api-tokens").set("X-CSRF-Token", csrf).send({ name: PREFIX + "b", roleId: mappedRoleId });
    expect(mapped.status).toBe(409);
    expect(JSON.stringify(mapped.body)).toMatch(/group mapping/);
    expect(await prisma.apiToken.count({ where: { name: { startsWith: PREFIX } } })).toBe(0);
  });

  it("a token binds a role nobody holds; then no user or mapping may get it", async () => {
    const { agent, csrf } = await authedAgent(app);
    const ok = await agent.post("/api/v1/api-tokens").set("X-CSRF-Token", csrf).send({ name: PREFIX + "c", roleId: tokenRoleId });
    expect(ok.status).toBe(201);

    const move = await agent.put(`/api/v1/users/${userId}/role`).set("X-CSRF-Token", csrf).send({ roleId: tokenRoleId });
    expect(move.status).toBe(409);
    expect(JSON.stringify(move.body)).toMatch(/bound to 1 API token/);
    expect((await prisma.user.findUnique({ where: { id: userId } }))?.roleId).toBe(peopleRoleId);

    const create = await agent.post("/api/v1/users").set("X-CSRF-Token", csrf)
      .send({ username: PREFIX + "new", password: "R220-Test-Passw0rd-2026!", roleId: tokenRoleId });
    expect(create.status).toBe(409);

    const map = await agent.post("/api/v1/group-mappings").set("X-CSRF-Token", csrf)
      .send({ provider: "oidc", groupKey: PREFIX + "other", roleId: tokenRoleId });
    expect(map.status).toBe(409);
  });

  it("revoking the token frees its role for people", async () => {
    const { agent, csrf } = await authedAgent(app);
    const tok = await prisma.apiToken.findFirst({ where: { name: PREFIX + "c" } });
    const rev = await agent.post(`/api/v1/api-tokens/${tok!.id}/revoke`).set("X-CSRF-Token", csrf);
    expect([200, 204]).toContain(rev.status);
    const move = await agent.put(`/api/v1/users/${userId}/role`).set("X-CSRF-Token", csrf).send({ roleId: tokenRoleId });
    expect(move.status).toBe(200);
  });

  it("GET /roles flags a role that is already both (pre-rule data)", async () => {
    // Written straight to the DB: the routes can no longer make this state.
    await prisma.apiToken.create({
      data: { name: PREFIX + "legacy", tokenHash: "x", tokenPrefix: "polaris_legacy00", roleId: tokenRoleId, integrationIds: [], trustedHosts: [], createdBy: "integration-test" },
    });
    const { agent } = await authedAgent(app);
    const res = await agent.get("/api/v1/roles");
    const row = (res.body as Array<{ id: string; mixedUse: boolean; tokenCount: number; userCount: number }>).find(r => r.id === tokenRoleId);
    expect(row).toMatchObject({ mixedUse: true, tokenCount: 1, userCount: 1 });
  });
});
