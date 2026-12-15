/**
 * tests/integration/deviceGate.test.ts — business rule 212(b) against the real
 * app and a real database: the session table, the row lock renewal takes, the
 * real CSRF and login path.
 *
 *   - signed in with no device: data routes 403 device_not_registered; the
 *     device status route answers;
 *   - an enrollment code registers the browser (an HttpOnly Secure __Host-
 *     cookie), after which data loads;
 *   - parallel requests racing a renewal all succeed and renew exactly once;
 *   - approval is the approver LIST's (rule 212(c)): an account off it gets
 *     403 from the approver routes; on it, it sees the pending counts and the
 *     approval page's GET /devices/:id;
 *   - the list and the settings are ADMIN-EQUIVALENT only (rule 212(d)): an
 *     account reading every key is refused both;
 *   - rule 212(e): at Nobody (the default) an approver cannot approve their
 *     own request or issue themselves a code; at Any approver their pending
 *     browser approves itself (a warning Event);
 *   - an approver of ANY role approves and rejects an administrator's browser;
 *     revoking it, or issuing it a code, still needs an admin (rule 48);
 *   - revoking the device deletes its session rows, so the next request is
 *     signed out.
 *
 * POLARIS_DEVICE_GATE and TRUST_PROXY are set before the app loads (vitest
 * runs each file in its own process), and every request says it arrived over
 * HTTPS through the proxy. Cookies are carried by hand: supertest's jar will
 * not replay a Secure cookie over plain HTTP.
 *
 * Skips cleanly when DATABASE_URL isn't reachable; see _helpers.ts.
 */

import { it, expect, beforeAll, afterAll, vi } from "vitest";

vi.hoisted(() => {
  process.env.POLARIS_DEVICE_GATE = "on";
  process.env.TRUST_PROXY = "1";
});

import request from "supertest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/db.js";
import { hashPassword } from "../../src/utils/password.js";
import { FUNCTION_KEYS } from "../../src/api/middleware/permissions.js";
import { clearDeviceCacheForTests, issueEnrollmentCode, revokeDevice } from "../../src/services/deviceGateService.js";
import { DEVICE_APPROVERS_SETTING_KEY, invalidateDeviceApproverCache } from "../../src/services/deviceApproverService.js";
import { resetDeviceGateSettingsForTests } from "../../src/services/deviceGateSettingsService.js";

const GATE_SETTING_KEY = "deviceGate";
let savedGate: unknown = undefined;
let secondBrowser: Map<string, string> | null = null;
// The main browser's device, recorded when it enrolls (it is then the user's
// only one). Later tests give the same user a second active browser, so a
// bare "first active device" lookup is ambiguous — Postgres returns either
// row, and the revoke test once hit the second laptop about one run in five.
let mainDeviceId = "";
import { dbDescribe, dbReachable } from "./_helpers.js";

const d = dbDescribe;
const PFX = "devgate-test";
const PASSWORD = "devgate-password-not-real";
let userId = "";

const jar = new Map<string, string>();
function absorb(res: request.Response): string[] {
  const set = (res.headers["set-cookie"] as unknown as string[] | undefined) ?? [];
  for (const c of set) {
    const [pair] = c.split(";");
    const eq = pair.indexOf("=");
    jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return set;
}
const cookieHeader = (names?: string[]) =>
  [...jar].filter(([k]) => !names || names.includes(k)).map(([k, v]) => `${k}=${v}`).join("; ");

function get(path: string, cookies = cookieHeader()) {
  return request(app).get(path).set("X-Forwarded-Proto", "https").set("Cookie", cookies);
}
function post(path: string, body: unknown) {
  return request(app)
    .post(path)
    .set("X-Forwarded-Proto", "https")
    .set("Cookie", cookieHeader())
    .set("X-CSRF-Token", jar.get("polaris_csrf") ?? "")
    .set("Content-Type", "application/json")
    .send(body as object);
}

async function cleanup() {
  const users = await prisma.user.findMany({ where: { username: { startsWith: PFX } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.deviceEnrollmentCode.deleteMany({ where: { userId: { in: ids } } });
  await prisma.userDevice.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.role.deleteMany({ where: { name: { startsWith: PFX } } });
}

let savedApprovers: unknown = undefined;
async function setApprovers(value: unknown) {
  await prisma.setting.upsert({
    where: { key: DEVICE_APPROVERS_SETTING_KEY },
    create: { key: DEVICE_APPROVERS_SETTING_KEY, value: value as object },
    update: { value: value as object },
  });
  invalidateDeviceApproverCache();
}

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
  await cleanup();
  savedApprovers = (await prisma.setting.findUnique({ where: { key: DEVICE_APPROVERS_SETTING_KEY } }))?.value ?? null;
  savedGate = (await prisma.setting.findUnique({ where: { key: GATE_SETTING_KEY } }))?.value ?? null;
  const permissions: Record<string, string> = {};
  for (const { key } of FUNCTION_KEYS) permissions[key] = "read";
  const role = await prisma.role.create({ data: { name: `${PFX}-role`, permissions } });
  const user = await prisma.user.create({
    data: { username: `${PFX}-user`, passwordHash: await hashPassword(PASSWORD), roleId: role.id, authProvider: "local" },
  });
  userId = user.id;
  absorb(await get("/api/v1/auth/me"));
  const login = await post("/api/v1/auth/login", { username: `${PFX}-user`, password: PASSWORD });
  absorb(login);
  if (login.status !== 200) throw new Error(`login failed (${login.status}): ${JSON.stringify(login.body)}`);
  // Login regenerates the session; the next request mints its CSRF token.
  absorb(await get("/api/v1/auth/device"));
});

afterAll(async () => {
  if (!dbReachable) return;
  if (savedApprovers === null) await prisma.setting.deleteMany({ where: { key: DEVICE_APPROVERS_SETTING_KEY } });
  else if (savedApprovers !== undefined) await setApprovers(savedApprovers);
  if (savedGate === null) await prisma.setting.deleteMany({ where: { key: GATE_SETTING_KEY } });
  else if (savedGate !== undefined) await prisma.setting.update({ where: { key: GATE_SETTING_KEY }, data: { value: savedGate as object } });
  await cleanup();
  await prisma.$disconnect();
});

d("registered-device gate (rule 212(b)) against the real app", () => {
  it("signed in with no device: data is refused, the status route answers", async () => {
    const r = await get("/api/v1/assets");
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "This browser is not registered.", code: "device_not_registered" });
    const me = await get("/api/v1/auth/me");
    expect(me.status).toBe(403);
    const status = await get("/api/v1/auth/device");
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ gate: true, signedIn: true, https: true, state: "unregistered" });
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
    expect((await get("/api/v1/auth/device").set("User-Agent", iphone)).body.suggestedName).toBe("Safari on iPhone");
    // The screen read the status twice (setup + here): one Event for the session.
    let n = 0;
    for (let i = 0; i < 50 && n === 0; i++) {
      n = await prisma.event.count({ where: { action: "user.device.registration_needed", resourceId: userId } });
      if (n === 0) await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(await prisma.event.count({ where: { action: "user.device.registration_needed", resourceId: userId } })).toBe(1);
  });

  it("an enrollment code registers this browser with a __Host- HttpOnly Secure cookie; data then loads", async () => {
    const issued = await issueEnrollmentCode(userId, "integration-test");
    const r = await post("/api/v1/auth/device/enroll", { code: issued.code });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toMatch(/[A-Za-z0-9_-]{43}/);
    const set = absorb(r);
    const device = set.find((c) => c.startsWith("__Host-polaris_device="));
    expect(device).toMatch(/; Path=\/; .*HttpOnly; Secure; SameSite=Lax/);
    expect(device).not.toMatch(/Domain=/i);
    expect((await get("/api/v1/assets")).status).toBe(200);
    const active = await prisma.userDevice.findMany({ where: { userId, status: "active" }, select: { id: true } });
    expect(active).toHaveLength(1);
    mainDeviceId = active[0].id;
    // The code is spent.
    expect((await post("/api/v1/auth/device/enroll", { code: issued.code })).status).toBe(400);
  });

  it("parallel requests racing a renewal all succeed and renew exactly once (real row lock)", async () => {
    await prisma.userDevice.updateMany({
      where: { userId, status: "active" },
      data: { expiresAt: new Date(Date.now() + 40 * 86_400_000), tokenIssuedAt: new Date(Date.now() - 50 * 86_400_000) },
    });
    // An "active" answer is cached per session for 15 s; renewal waits for the
    // next real lookup. Start this race from one.
    clearDeviceCacheForTests();
    const cookies = cookieHeader();
    const rs = await Promise.all(Array.from({ length: 5 }, () => get("/api/v1/assets", cookies)));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const renewed = rs.flatMap((r) => absorb(r)).filter((c) => c.startsWith("__Host-polaris_device="));
    expect(renewed).toHaveLength(1);
    const row = await prisma.userDevice.findFirstOrThrow({ where: { userId, status: "active" } });
    expect(row.previousTokenHashes as unknown[]).toHaveLength(1);
    // Old token (in grace) and new token both work.
    expect((await get("/api/v1/assets", cookies)).status).toBe(200);
    expect((await get("/api/v1/assets")).status).toBe(200);
  });

  it("a second browser's request is pending: its own screen shows it, and the approver's counts and slide-over see it", async () => {
    // A second browser: no device cookie, its own session.
    const saved = new Map(jar);
    jar.clear();
    absorb(await get("/api/v1/auth/me"));
    absorb(await post("/api/v1/auth/login", { username: `${PFX}-user`, password: PASSWORD }));
    absorb(await get("/api/v1/auth/device"));
    const asked = await post("/api/v1/auth/device/request", { label: "Second laptop" });
    expect(asked.status).toBe(201);
    absorb(asked);
    const status = await get("/api/v1/auth/device");
    expect(status.body).toMatchObject({ state: "pending", request: { displayName: "Second laptop" } });
    expect(status.body.request.thumbprint).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}$/);
    // Still nothing else.
    expect((await get("/api/v1/assets")).status).toBe(403);
    secondBrowser = new Map(jar);
    jar.clear();
    for (const [k, v] of saved) jar.set(k, v);

    // Off the approver list (it holds every key at read, and is no
    // administrator): the approver routes refuse it, and no pending count.
    await setApprovers({ admins: true, roleIds: [], tags: [], userIds: [] });
    const pendingId = (await prisma.userDevice.findFirstOrThrow({ where: { userId, status: "pending" } })).id;
    expect((await get("/api/v1/devices/pending-count")).status).toBe(403);
    expect((await get(`/api/v1/devices/${pendingId}`)).status).toBe(403);
    expect((await get("/api/v1/auth/me")).body.deviceApprover).toBe(false);
    // Rule 212(d): the list and the settings are Users › Settings › Browser
    // Registration, for admin-equivalent accounts only — reading every key is
    // not enough.
    expect((await get("/api/v1/devices/approvers")).status).toBe(403);
    expect((await get("/api/v1/devices/settings")).status).toBe(403);
    expect((await post("/api/v1/devices/settings/network-preview", { networkFilter: null })).status).toBe(403);
    expect((await request(app).put("/api/v1/devices/settings")
      .set("X-Forwarded-Proto", "https").set("Cookie", cookieHeader()).set("X-CSRF-Token", jar.get("polaris_csrf") ?? "")
      .send({ settings: {} })).status).toBe(403);
    expect((await request(app).put("/api/v1/devices/approvers")
      .set("X-Forwarded-Proto", "https").set("Cookie", cookieHeader()).set("X-CSRF-Token", jar.get("polaris_csrf") ?? "")
      .send({ admins: true, roleIds: [], tags: [], userIds: [userId] })).status).toBe(403);

    // Named on the list: it approves.
    await setApprovers({ admins: true, roleIds: [], tags: [], userIds: [userId] });
    expect((await get("/api/v1/auth/me")).body.deviceApprover).toBe(true);
    const one = await get(`/api/v1/devices/${pendingId}`);
    expect(one.status).toBe(200);
    expect(one.body.device).toMatchObject({ id: pendingId, status: "pending", displayName: "Second laptop", expired: false });
    const count = await get("/api/v1/devices/pending-count");
    expect(count.body).toEqual({ gate: true, count: 1 });
    const users = await get("/api/v1/users");
    expect(users.body.find((u: { username: string }) => u.username === `${PFX}-user`)).toMatchObject({ pendingDeviceCount: 1 });
    const devices = await get(`/api/v1/users/${userId}/devices`);
    expect(devices.body.gate).toBe(true);
    expect(devices.body.devices.find((d: { status: string }) => d.status === "pending")).toMatchObject({
      displayName: "Second laptop", expired: false, thumbprint: status.body.request.thumbprint,
    });
    // Rule 212(e): it is their OWN request. At Nobody (the default) another
    // approver must approve it, and a code for themselves is refused too.
    const own = await post(`/api/v1/devices/${pendingId}/approve`, {});
    expect(own.status).toBe(403);
    expect(own.body.error).toMatch(/cannot approve your own browser/);
    expect((await post("/api/v1/devices/enrollment-codes", { userId })).status).toBe(403);
    expect((await prisma.userDevice.findUniqueOrThrow({ where: { id: pendingId } })).status).toBe("pending");
  });

  it("with Any approver, the pending browser approves itself; a warning Event is written", async () => {
    await prisma.setting.upsert({
      where: { key: GATE_SETTING_KEY },
      create: { key: GATE_SETTING_KEY, value: { selfApproval: "approvers" } },
      update: { value: { ...((savedGate as object | null) ?? {}), selfApproval: "approvers" } },
    });
    resetDeviceGateSettingsForTests();
    const saved = new Map(jar);
    jar.clear();
    for (const [k, v] of secondBrowser!) jar.set(k, v);
    try {
      expect((await get("/api/v1/auth/device")).body).toMatchObject({ state: "pending", selfApprove: true });
      const r = await post("/api/v1/auth/device/self-approve", {});
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ state: "active" });
      expect((await get("/api/v1/assets")).status).toBe(200);
      // logEvent is fire-and-forget: give it a moment to land.
      let ev = null;
      for (let i = 0; i < 20 && !ev; i++) {
        ev = await prisma.event.findFirst({ where: { action: "user.device.self_approved", resourceId: userId }, orderBy: { timestamp: "desc" } });
        if (!ev) await new Promise((r) => setTimeout(r, 100));
      }
      expect(ev).toMatchObject({ level: "warning" });
    } finally {
      jar.clear();
      for (const [k, v] of saved) jar.set(k, v);
      if (savedGate === null) await prisma.setting.deleteMany({ where: { key: GATE_SETTING_KEY } });
      else await prisma.setting.update({ where: { key: GATE_SETTING_KEY }, data: { value: savedGate as object } });
      resetDeviceGateSettingsForTests();
    }
  });

  it("an approver approves and rejects an ADMINISTRATOR's browser whatever its own role; revoking one still needs an admin", async () => {
    // The approver (every key at read, named on the list) is far below an
    // administrator. The approval email goes to the list, so the list decides.
    await setApprovers({ admins: true, roleIds: [], tags: [], userIds: [userId] });
    const full: Record<string, string> = {};
    for (const { key } of FUNCTION_KEYS) full[key] = "fullwrite";
    const adminRole = await prisma.role.create({ data: { name: `${PFX}-admin-role`, permissions: full } });
    const admin = await prisma.user.create({
      data: { username: `${PFX}-admin`, passwordHash: await hashPassword(PASSWORD), roleId: adminRole.id, authProvider: "local" },
    });
    const row = (n: number, status: string) => ({
      userId: admin.id, tokenHash: `${PFX}-hash-${n}`, label: `Browser ${n}`, status,
      thumbprint: `000${n}-0000`, expiresAt: new Date(Date.now() + 30 * 86_400_000),
    });
    const toApprove = await prisma.userDevice.create({ data: row(1, "pending") });
    const toReject = await prisma.userDevice.create({ data: row(2, "pending") });
    const toRevoke = await prisma.userDevice.create({ data: row(3, "active") });

    const ok = await post(`/api/v1/devices/${toApprove.id}/approve`, {});
    expect(ok.status).toBe(200);
    expect((await prisma.userDevice.findUniqueOrThrow({ where: { id: toApprove.id } })).status).toBe("active");

    const rej = await post(`/api/v1/devices/${toReject.id}/reject`, {});
    expect(rej.status).toBe(200);
    expect(await prisma.userDevice.findUniqueOrThrow({ where: { id: toReject.id } })).toMatchObject({ status: "revoked", revokeKind: "rejected" });

    // Rule 48 still guards revoke and enrollment codes.
    expect((await post(`/api/v1/devices/${toRevoke.id}/revoke`, {})).status).toBe(403);
    expect((await prisma.userDevice.findUniqueOrThrow({ where: { id: toRevoke.id } })).status).toBe("active");
    expect((await post("/api/v1/devices/enrollment-codes", { userId: admin.id })).status).toBe(403);
  });

  it("revoking the device ends its sessions at once", async () => {
    // The main browser's own device — the session the requests below carry.
    const row = await prisma.userDevice.findUniqueOrThrow({ where: { id: mainDeviceId } });
    expect(row.status).toBe("active");
    const before = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM session WHERE (sess::jsonb)->>'deviceId' = ${row.id}`;
    expect(Number(before[0].n)).toBeGreaterThan(0);
    const { sessionsEnded } = await revokeDevice(row.id, "revoked", { actor: "integration-test" });
    expect(sessionsEnded).toBeGreaterThan(0);
    expect((await get("/api/v1/assets")).status).toBe(401);
    expect(await prisma.userDevice.findUnique({ where: { id: row.id } })).toMatchObject({ status: "revoked", revokedBy: "integration-test" });
  });
});
