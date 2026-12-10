/**
 * tests/unit/deviceGate.test.ts — business rules 212(b) and 212(d), end to end in one
 * process: the REAL deviceGateService, the REAL registerSessionDevice and
 * requireRegisteredDevice middleware, and the REAL /auth/device* handlers'
 * service calls, over an in-memory stand-in for the two tables involved
 * (user_devices, device_enrollment_codes) and the session store.
 *
 * Pinned here:
 *   - pending, revoked, expired, wrong-owner, unknown and missing devices are
 *     ALL refused with the identical 403 device_not_registered body;
 *   - an active device passes; the allowlist works without one;
 *   - renewal: requests racing a renewal, and a renewal response that never
 *     reaches the browser, both leave the device working;
 *   - a device unused for its whole lifetime expires;
 *   - revoking ends the device's live sessions at once;
 *   - enrollment codes work once, for one account, for 15 minutes;
 *   - the pending cap;
 *   - 212(d): idle expiry (and a shortened setting applying at once), the
 *     per-person limit on codes, Self-Registration and approval (with the
 *     replace-one choice), Self-Registration codes, Auto-Registration from an
 *     internal address (never for App Proxy), and the expiry sweep;
 *   - no token or code ever appears in a log line, an Event or a response body.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";

// ─── In-memory store ─────────────────────────────────────────────────────────

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  devices: [] as Row[],
  codes: [] as Row[],
  sessions: new Map<string, Row>(),
  users: new Map<string, Row>(),
  seq: 0,
}));
const logLines = vi.hoisted(() => [] as unknown[]);
const events = vi.hoisted(() => [] as Row[]);

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent: async (e: Row) => void events.push(e) }));
vi.mock("../../src/utils/logger.js", () => {
  const rec = (...a: unknown[]) => void logLines.push(a);
  return { logger: { warn: rec, info: rec, debug: rec, error: rec, fatal: rec } };
});
vi.mock("../../src/services/subnetService.js", () => ({ networksForAddresses: async () => new Map() }));
const proxySources = vi.hoisted(() => new Set<string>());
// Rule 212(e): the accounts the Self-approval setting covers (the real check
// reads the approver list and roles; deviceApproverService has its own tests).
const selfOk = vi.hoisted(() => new Set<string>());
vi.mock("../../src/services/deviceApproverService.js", () => ({
  resolveDeviceApprovers: async () => [],
  mayApproveOwnBrowser: async (userId: string, mode: string) => mode !== "off" && selfOk.has(userId),
}));
vi.mock("../../src/services/entraProxyAuthService.js", () => ({ isTrustedEntraProxySource: async (ip: string) => proxySources.has(ip) }));
// Rule 212(c)'s emails are their own test (deviceRegistrationNotify.test.ts).
const notified = vi.hoisted(() => ({
  requested: [] as string[],
  approved: [] as Array<[string, string, string | null]>,
  rejected: [] as string[],
  replaced: [] as Array<[string, string]>,
  selfCodes: [] as Array<{ email: string; code: string }>,
  selfCodeError: null as string | null,
}));
vi.mock("../../src/services/deviceRegistrationNotifyService.js", () => ({
  notifyDeviceRequested: async (id: string) => void notified.requested.push(id),
  notifyDeviceRegistered: async (id: string, how: string, by: string | null) => void notified.approved.push([id, how, by]),
  notifyDeviceRejected: async (id: string) => void notified.rejected.push(id),
  notifyDeviceReplaced: async (old: string, neu: string) => void notified.replaced.push([old, neu]),
  sendSelfRegisterCode: async (i: { email: string; code: string }) => {
    if (notified.selfCodeError) return notified.selfCodeError;
    notified.selfCodes.push({ email: i.email, code: i.code });
    return null;
  },
  maskEmail: (e: string) => `${e[0]}***${e.slice(e.indexOf("@"))}`,
}));
const gateEnv = vi.hoisted(() => ({
  enabled: true,
  lifetimeMs: 90 * 86_400_000,
  graceMs: 600_000,
  pendingMax: 3,
  enrollCodeMs: 15 * 60_000,
  maxActive: 5,
  selfRegistration: false,
  autoRegister: false,
  autoRegisterScope: "custom" as "rfc1918" | "discovered" | "custom",
  autoRegisterCidrs: [] as string[],
  autoRegisterNetworkFilter: null,
  selfApproval: "off" as "off" | "admins" | "approvers",
}));
vi.mock("../../src/services/deviceGateSettingsService.js", () => ({
  deviceGateConfig: async () => ({ ...gateEnv, autoRegisterCidrs: [...gateEnv.autoRegisterCidrs] }),
}));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import {
  approveDevice,
  autoRegisterDevice,
  clearDeviceCacheForTests,
  emailSelfRegisterCode,
  expireIdleDevices,
  isIdleExpired,
  hashEnrollmentCode,
  issueEnrollmentCode,
  matchToken,
  planRenewal,
  redeemEnrollmentCode,
  requestRegistration,
  resolveDevice,
  revokeDevice,
  rotateTokenState,
  registrationOffer,
  selfApproveBrowser,
  logRegistrationNeeded,
} from "../../src/services/deviceGateService.js";
import { hashDeviceToken, newDeviceToken } from "../../src/services/userDeviceService.js";
import { resetDiscoveredNetworksForTests } from "../../src/services/deviceGateNetworkService.js";
import { registerSessionDevice } from "../../src/api/middleware/deviceRegistration.js";
import { DEVICE_NOT_REGISTERED, requireRegisteredDevice } from "../../src/api/middleware/deviceGate.js";

const DAY = 86_400_000;
const LIFETIME = 90 * DAY;
const CFG = {
  enabled: true, lifetimeMs: LIFETIME, graceMs: 600_000, pendingMax: 3, enrollCodeMs: 15 * 60_000,
  maxActive: 5, selfRegistration: false, autoRegister: false, autoRegisterScope: "custom" as const, autoRegisterCidrs: [] as string[],
  autoRegisterNetworkFilter: null, selfApproval: "off" as const,
};

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where)) {
    if (k === "OR") {
      if (!(cond as Row[]).some((w) => matches(row, w))) return false;
      continue;
    }
    const v = row[k];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("in" in cond && !(cond.in as unknown[]).includes(v)) return false;
      if ("not" in cond && v === cond.not) return false;
      if ("gt" in cond && !(v instanceof Date && v.getTime() > (cond.gt as Date).getTime())) return false;
      if ("lte" in cond && !(v instanceof Date && v.getTime() <= (cond.lte as Date).getTime())) return false;
    } else if (cond === null) {
      if (v !== null && v !== undefined) return false;
    } else if (v !== cond) return false;
  }
  return true;
}

let txChain: Promise<unknown> = Promise.resolve();
const tick = () => new Promise((r) => setImmediate(r));

function installStore(): void {
  const D = prisma.userDevice as any;
  stubbed(D.findMany).mockImplementation(async ({ where }: Row) => {
    await tick();
    return db.devices.filter((r) => matches(r, where)).map((r) => ({ ...r }));
  });
  stubbed(D.findFirst).mockImplementation(async ({ where }: Row) => {
    await tick();
    const r = db.devices.find((x) => matches(x, where));
    return r ? { ...r } : null;
  });
  stubbed(D.findUnique).mockImplementation(async ({ where }: Row) => {
    await tick();
    const r = db.devices.find((x) => x.id === where.id);
    return r ? { ...r, user: { username: db.users.get(r.userId)?.username, role: { permissions: {} } } } : null;
  });
  stubbed(D.count).mockImplementation(async ({ where }: Row) => db.devices.filter((r) => matches(r, where)).length);
  stubbed(D.create).mockImplementation(async ({ data }: Row) => {
    const row = { id: `d${++db.seq}`, previousTokenHashes: [], currentTokenSeenAt: null, approvedBy: null, revokedBy: null, name: null, ...data };
    db.devices.push(row);
    return { ...row };
  });
  stubbed(D.update).mockImplementation(async ({ where, data }: Row) => {
    await tick();
    const r = db.devices.find((x) => x.id === where.id)!;
    Object.assign(r, data);
    return { ...r };
  });
  stubbed(D.updateMany).mockImplementation(async ({ where, data }: Row) => {
    let count = 0;
    for (const r of db.devices) if (matches(r, where)) { Object.assign(r, data); count++; }
    return { count };
  });
  const C = prisma.deviceEnrollmentCode as any;
  stubbed(C.create).mockImplementation(async ({ data }: Row) => {
    const row = { id: `c${++db.seq}`, usedAt: null, usedDeviceId: null, ...data };
    db.codes.push(row);
    return { ...row };
  });
  stubbed(C.findUnique).mockImplementation(async ({ where }: Row) => {
    const r = db.codes.find((x) => x.codeHash === where.codeHash);
    return r ? { ...r } : null;
  });
  stubbed(C.updateMany).mockImplementation(async ({ where, data }: Row) => {
    let count = 0;
    for (const r of db.codes) if (matches(r, where)) { Object.assign(r, data); count++; }
    return { count };
  });
  stubbed(C.update).mockImplementation(async ({ where, data }: Row) => Object.assign(db.codes.find((x) => x.id === where.id)!, data));
  stubbed(prisma.user.findUnique).mockImplementation(async ({ where }: Row) =>
    where.id ? db.users.get(where.id) ?? null : [...db.users.values()].find((u) => u.username === where.username) ?? null);
  // A transaction holds a lock for its whole run, like the row lock it takes.
  stubbed(prisma.$transaction).mockImplementation(async (fn: (tx: unknown) => unknown) => {
    const run = txChain.then(() => fn(prisma));
    txChain = run.catch(() => undefined);
    return run;
  });
  stubbed(prisma.$queryRaw).mockResolvedValue([]);
  // The only $executeRaw calls: the advisory lock, and endDeviceSessions'
  // DELETE FROM session ... userId = ? AND deviceId = ? AND sid <> ?.
  stubbed(prisma.$executeRaw).mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    if (!sql.includes("DELETE FROM session")) return 0;
    if (sql.includes("ANY(")) {
      // expireIdleDevices: every session on any of these browsers.
      const ids = values[0] as string[];
      let n = 0;
      for (const [sid, s] of db.sessions) if (ids.includes(s.deviceId)) { db.sessions.delete(sid); n++; }
      return n;
    }
    const [userId, deviceId, keepSid] = values as string[];
    let n = 0;
    for (const [sid, s] of db.sessions) {
      if (s.userId === userId && s.deviceId === deviceId && sid !== keepSid) { db.sessions.delete(sid); n++; }
    }
    return n;
  });
}

function addDevice(overrides: Row = {}): { row: Row; token: string } {
  const token = newDeviceToken();
  const now = new Date();
  const row: Row = {
    id: `d${++db.seq}`,
    userId: "u1",
    tokenHash: hashDeviceToken(token),
    thumbprint: "a3f9-1c22",
    label: "Chrome on Windows",
    name: null,
    status: "active",
    previousTokenHashes: [],
    tokenIssuedAt: now,
    currentTokenSeenAt: now,
    expiresAt: new Date(now.getTime() + LIFETIME),
    lastSeenAt: now,
    ...overrides,
  };
  db.devices.push(row);
  return { row, token };
}

// ─── A tiny app: a session by header, then the real middleware ───────────────

function makeApp() {
  const app = express();
  app.set("trust proxy", true);
  app.use(express.json());
  app.use((req, _res, next) => {
    const sid = req.get("x-sid");
    const s = sid ? db.sessions.get(sid) : undefined;
    (req as any).session = s ?? {};
    (req as any).sessionID = sid ?? "anon";
    next();
  });
  const api = express.Router();
  api.use(registerSessionDevice);
  api.use(requireRegisteredDevice);
  // requireAuth stand-in: a session that was ended is a 401, as in the app.
  api.get("/auth/device", (req, res) => res.json({ state: (req as any).deviceState ?? "none" }));
  api.use((req, res, next) => ((req as any).session?.userId ? next() : res.status(401).json({ error: "Not signed in" })));
  api.get("/assets", (_req, res) => res.json({ assets: ["x"] }));
  api.get("/server-settings/database/backups/:id/download", (_req, res) => res.send("dump"));
  api.post("/assistant/conversations/:id/messages", (_req, res) => res.type("text/event-stream").send("data: hi\n\n"));
  app.use("/api/v1", api);
  return app;
}

function signIn(userId = "u1", sid = `sid-${userId}-${++db.seq}`): string {
  db.sessions.set(sid, { userId, username: db.users.get(userId)?.username ?? userId });
  return sid;
}

const HTTPS = { "x-forwarded-proto": "https" };

beforeEach(() => {
  resetDbStub();
  installStore();
  db.devices = [];
  db.codes = [];
  db.sessions.clear();
  db.users.clear();
  db.users.set("u1", { id: "u1", username: "alice", disabledAt: null, email: "alice@example.com" });
  db.users.set("u2", { id: "u2", username: "bob", disabledAt: null, email: null });
  logLines.length = 0;
  events.length = 0;
  txChain = Promise.resolve();
  Object.assign(gateEnv, { ...CFG, autoRegisterCidrs: [] });
  proxySources.clear();
  selfOk.clear();
  resetDiscoveredNetworksForTests();
  for (const k of ["requested", "approved", "rejected", "replaced", "selfCodes"] as const) (notified[k] as unknown[]).length = 0;
  notified.selfCodeError = null;
  clearDeviceCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── The gate ────────────────────────────────────────────────────────────────

describe("the gate refuses every kind of unregistered device the same way", () => {
  const app = () => makeApp();
  const DATA = ["/api/v1/assets", "/api/v1/server-settings/database/backups/b1/download"];

  async function refusedBody(cookie: string | null, sid: string) {
    const bodies: string[] = [];
    for (const url of DATA) {
      const r = await request(app()).get(url).set(HTTPS).set("x-sid", sid).set("cookie", cookie ?? "");
      expect(r.status).toBe(403);
      bodies.push(JSON.stringify(r.body));
    }
    const sse = await request(app()).post("/api/v1/assistant/conversations/c1/messages").set(HTTPS).set("x-sid", sid).set("cookie", cookie ?? "").send({});
    expect(sse.status).toBe(403);
    bodies.push(JSON.stringify(sse.body));
    return bodies;
  }

  it("missing, unknown, pending, revoked, expired and another account's device: identical 403 device_not_registered", async () => {
    const sid = signIn("u1");
    const pending = addDevice({ status: "pending" });
    const revoked = addDevice({ status: "revoked" });
    const expired = addDevice({ expiresAt: new Date(Date.now() - 1000) });
    const bobs = addDevice({ userId: "u2" });
    const cases: Record<string, string | null> = {
      missing: null,
      unknown: `__Host-polaris_device=${newDeviceToken()}`,
      pending: `__Host-polaris_device=${pending.token}`,
      revoked: `__Host-polaris_device=${revoked.token}`,
      expired: `__Host-polaris_device=${expired.token}`,
      wrongOwner: `__Host-polaris_device=${bobs.token}`,
      malformed: "__Host-polaris_device=../../etc",
    };
    const all = new Set<string>();
    for (const cookie of Object.values(cases)) for (const b of await refusedBody(cookie, sid)) all.add(b);
    expect([...all]).toEqual([JSON.stringify({ error: "This browser is not registered.", code: DEVICE_NOT_REGISTERED })]);
  });

  it("an active device of the signed-in account passes", async () => {
    const sid = signIn("u1");
    const { token } = addDevice();
    const r = await request(makeApp()).get("/api/v1/assets").set(HTTPS).set("x-sid", sid).set("cookie", `__Host-polaris_device=${token}`);
    expect(r.status).toBe(200);
  });

  it("the device screen's own route works without a device", async () => {
    const sid = signIn("u1");
    const r = await request(makeApp()).get("/api/v1/auth/device").set(HTTPS).set("x-sid", sid);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ state: "none" });
  });

  it("a registered device is still refused over plain HTTP (the __Host- cookie needs HTTPS)", async () => {
    const sid = signIn("u1");
    const { token } = addDevice();
    const r = await request(makeApp()).get("/api/v1/assets").set("x-sid", sid).set("cookie", `__Host-polaris_device=${token}`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe(DEVICE_NOT_REGISTERED);
  });

  it("with the gate off nothing is refused (rule 212 alone)", async () => {
    gateEnv.enabled = false;
    const sid = signIn("u1");
    const r = await request(makeApp()).get("/api/v1/assets").set("x-sid", sid);
    expect(r.status).toBe(200);
  });

  it("a request with no session is left to requireAuth (401), not the gate", async () => {
    const r = await request(makeApp()).get("/api/v1/assets").set(HTTPS);
    expect(r.status).toBe(401);
  });
});

describe("revoking a device ends its live sessions at once", () => {
  it("the next request on that session is signed out; the account's other device keeps working", async () => {
    const phone = addDevice();
    const laptop = addDevice();
    const s1 = signIn("u1");
    const s2 = signIn("u1");
    const app = makeApp();
    await request(app).get("/api/v1/assets").set(HTTPS).set("x-sid", s1).set("cookie", `__Host-polaris_device=${phone.token}`).expect(200);
    await request(app).get("/api/v1/assets").set(HTTPS).set("x-sid", s2).set("cookie", `__Host-polaris_device=${laptop.token}`).expect(200);
    expect(db.sessions.get(s1)!.deviceId).toBe(phone.row.id);

    const r = await revokeDevice(phone.row.id, "revoked", { actor: "admin" });
    expect(r.sessionsEnded).toBe(1);
    expect(db.sessions.has(s1)).toBe(false);
    expect(phone.row.status).toBe("revoked");
    expect(db.devices).toContain(phone.row); // kept, never deleted

    await request(app).get("/api/v1/assets").set(HTTPS).set("x-sid", s1).set("cookie", `__Host-polaris_device=${phone.token}`).expect(401);
    // Signing in again on the revoked browser gets nowhere.
    const s3 = signIn("u1");
    const again = await request(app).get("/api/v1/assets").set(HTTPS).set("x-sid", s3).set("cookie", `__Host-polaris_device=${phone.token}`);
    expect(again.status).toBe(403);
    await request(app).get("/api/v1/assets").set(HTTPS).set("x-sid", s2).set("cookie", `__Host-polaris_device=${laptop.token}`).expect(200);
    expect(events.map((e) => e.action)).toContain("user.device.revoked");
  });
});

// ─── Renewal ─────────────────────────────────────────────────────────────────

describe("renewal", () => {
  function dueForRenewal(): { row: Row; token: string } {
    // Issued 50 days ago of a 90-day life: older than half, so the next use renews.
    return addDevice({ expiresAt: new Date(Date.now() + 40 * DAY), tokenIssuedAt: new Date(Date.now() - 50 * DAY) });
  }

  it("a token younger than half the lifetime does not renew", async () => {
    const { token } = addDevice();
    const r = await resolveDevice("u1", token, CFG);
    expect(r).toMatchObject({ state: "active", newToken: null });
  });

  it("a token older than half the lifetime renews: new token, old one accepted for the grace period, expiry slides", async () => {
    const { row, token } = dueForRenewal();
    const r = await resolveDevice("u1", token, CFG);
    expect(r.state).toBe("active");
    expect(r.newToken).toBeTruthy();
    expect(row.tokenHash).toBe(hashDeviceToken(r.newToken!));
    expect(row.previousTokenHashes[0].hash).toBe(hashDeviceToken(token));
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 89 * DAY);
    // The thumbprint a person matches the browser by is fixed for the device's life.
    expect(row.thumbprint).toBe("a3f9-1c22");
    expect((await resolveDevice("u1", token, CFG)).state).toBe("active");
    expect((await resolveDevice("u1", r.newToken, CFG)).state).toBe("active");
  });

  it("PARALLEL: five requests racing the renewal all succeed and renew exactly once", async () => {
    const { row, token } = dueForRenewal();
    const results = await Promise.all(Array.from({ length: 5 }, () => resolveDevice("u1", token, CFG)));
    expect(results.every((r) => r.state === "active")).toBe(true);
    const minted = results.map((r) => r.newToken).filter(Boolean);
    expect(minted).toHaveLength(1);
    // The browser ends up with either cookie; both work.
    expect((await resolveDevice("u1", token, CFG)).state).toBe("active");
    expect((await resolveDevice("u1", minted[0]!, CFG)).state).toBe("active");
    expect(row.previousTokenHashes).toHaveLength(1);
  });

  it("PARALLEL through the middleware: concurrent HTTP requests all pass", async () => {
    const { token } = dueForRenewal();
    const sid = signIn("u1");
    const app = makeApp();
    const rs = await Promise.all(
      Array.from({ length: 4 }, () => request(app).get("/api/v1/assets").set(HTTPS).set("x-sid", sid).set("cookie", `__Host-polaris_device=${token}`)),
    );
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const setCookies = rs.flatMap((r) => (r.headers["set-cookie"] as unknown as string[] | undefined) ?? []);
    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]).toMatch(/^__Host-polaris_device=[A-Za-z0-9_-]{43}; Max-Age=34560000; Path=\/; Expires=.*; HttpOnly; Secure; SameSite=Lax$/);
  });

  it("LOST RESPONSE: the browser never receives the new token; the old one keeps working and is re-renewed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { row, token: t0 } = dueForRenewal();
    const first = await resolveDevice("u1", t0, CFG);
    expect(first.newToken).toBeTruthy(); // ...and this response is lost.

    // Moments later the browser still sends t0: accepted, not renewed again (could be a race).
    vi.setSystemTime(Date.now() + 5_000);
    expect(await resolveDevice("u1", t0, CFG)).toMatchObject({ state: "active", newToken: null });

    // Past the re-issue delay, t0 with the current token never seen: renew again.
    vi.setSystemTime(Date.now() + 30_000);
    const second = await resolveDevice("u1", t0, CFG);
    expect(second.state).toBe("active");
    expect(second.newToken).toBeTruthy();
    expect(row.tokenHash).toBe(hashDeviceToken(second.newToken!));

    // That response is lost too, again and again, for far longer than the
    // grace period: the device is never stranded, because each re-issue
    // re-extends the presented token's grace.
    let last = second.newToken!;
    for (let i = 0; i < 6; i++) {
      vi.setSystemTime(Date.now() + 9 * 60_000);
      const r = await resolveDevice("u1", t0, CFG);
      expect(r.state).toBe("active");
      if (r.newToken) last = r.newToken;
    }
    // Finally a response gets through: the new token works, is marked seen...
    vi.setSystemTime(Date.now() + 1_000);
    expect((await resolveDevice("u1", last, CFG)).state).toBe("active");
    expect(row.currentTokenSeenAt).not.toBeNull();
    expect(row.previousTokenHashes.length).toBeLessThanOrEqual(3);
    // ...and once the grace runs out the old token is refused.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect((await resolveDevice("u1", t0, CFG)).state).toBe("none");
    expect((await resolveDevice("u1", last, CFG)).state).toBe("active");
  });

  it("a device unused for its whole lifetime expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { token } = addDevice();
    vi.setSystemTime(Date.now() + LIFETIME + 1000);
    expect((await resolveDevice("u1", token, CFG)).state).toBe("none");
  });

  describe("the pure state machine", () => {
    const now = new Date("2026-12-08T12:00:00Z");
    const base = { tokenHash: "cur", previous: [], tokenIssuedAt: new Date(now.getTime() - 50 * DAY), currentTokenSeenAt: now, expiresAt: new Date(now.getTime() + 40 * DAY) };

    it("matches the current token, or a previous one only within its grace", () => {
      const s = { ...base, previous: [{ hash: "old", acceptUntil: new Date(now.getTime() + 1000).toISOString() }, { hash: "gone", acceptUntil: new Date(now.getTime() - 1).toISOString() }] };
      expect(matchToken(s, "cur", now)).toBe("current");
      expect(matchToken(s, "old", now)).toBe("previous");
      expect(matchToken(s, "gone", now)).toBeNull();
      expect(matchToken(s, "nope", now)).toBeNull();
    });

    it("keeps at most three previous tokens, newest first", () => {
      let s: any = base;
      for (let i = 0; i < 6; i++) s = rotateTokenState(s, s.tokenHash, `t${i}`, now, CFG);
      expect(s.previous.map((p: any) => p.hash)).toEqual(["t4", "t3", "t2"]);
      expect(planRenewal(s, "current", now, CFG)).toBe("stamp");
    });
  });
});

// ─── Registration and enrollment codes ───────────────────────────────────────

const who = { userId: "u1", username: "alice", sessionId: "s", userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/131.0", ip: "203.0.113.5", authProvider: "local" };

describe("requesting registration", () => {
  it("creates a pending device (which still sees nothing) and an Event; approval makes it active", async () => {
    const r = await requestRegistration({ ...who, label: "Home laptop", cookieToken: null }, CFG);
    expect(r.state).toBe("pending");
    expect(r.newToken).toBeTruthy();
    expect((await resolveDevice("u1", r.newToken, CFG)).state).toBe("pending");
    expect(events.at(-1)).toMatchObject({ action: "user.device.requested", actor: "alice" });
    // Rule 212(c): the approvers are emailed that a device is waiting…
    expect(notified.requested.at(-1)).toBe(r.deviceId);
    await approveDevice(r.deviceId, "admin", {}, CFG);
    expect((await resolveDevice("u1", r.newToken, CFG)).state).toBe("active");
    expect(events.at(-1)).toMatchObject({ action: "user.device.approved", actor: "admin" });
    // …and the owner and the other approvers that it was approved, and by whom.
    expect(notified.approved.at(-1)).toEqual([r.deviceId, "approved", "admin"]);
  });

  it("a rejected request is revoked, never deleted, and its token is dead", async () => {
    const r = await requestRegistration({ ...who, label: "x", cookieToken: null }, CFG);
    await revokeDevice(r.deviceId, "rejected", { actor: "admin" });
    expect(db.devices.find((d) => d.id === r.deviceId)).toMatchObject({ status: "revoked", revokeKind: "rejected", revokedBy: "admin" });
    // Rule 212(d): the person hears their request was turned down.
    expect(notified.rejected).toEqual([r.deviceId]);
    expect((await resolveDevice("u1", r.newToken, CFG)).state).toBe("none");
    await expect(approveDevice(r.deviceId, "admin", {}, CFG)).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("asking again from the same browser reports the existing request instead of queueing another", async () => {
    const a = await requestRegistration({ ...who, label: "x", cookieToken: null }, CFG);
    const b = await requestRegistration({ ...who, label: "x", cookieToken: a.newToken }, CFG);
    expect(b).toMatchObject({ state: "pending", deviceId: a.deviceId, newToken: null });
    expect(db.devices).toHaveLength(1);
  });

  it("caps pending requests per account (default 3)", async () => {
    for (let i = 0; i < 3; i++) await requestRegistration({ ...who, label: `x${i}`, cookieToken: null }, CFG);
    await expect(requestRegistration({ ...who, label: "x4", cookieToken: null }, CFG)).rejects.toMatchObject({ httpStatus: 409 });
  });
});

describe("enrollment codes", () => {
  it("work once, register the browser as ACTIVE, and store only a hash", async () => {
    const issued = await issueEnrollmentCode("u1", "admin", CFG);
    expect(issued.code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    expect(db.codes[0].codeHash).toBe(hashEnrollmentCode(issued.code));
    expect(JSON.stringify(db.codes)).not.toContain(issued.code.replace("-", ""));
    const r = await redeemEnrollmentCode({ ...who, cookieToken: null, code: issued.code.toLowerCase() }, CFG);
    expect((await resolveDevice("u1", r.newToken, CFG)).state).toBe("active");
    expect(db.devices[0]).toMatchObject({ status: "active", approvedBy: "code:admin" });
    // A redemption is an approval too: the email names the code's issuer.
    expect(notified.approved.at(-1)).toEqual([r.deviceId, "code", "admin"]);
    await expect(redeemEnrollmentCode({ ...who, cookieToken: null, code: issued.code }, CFG)).rejects.toMatchObject({ httpStatus: 400 });
    expect(events.map((e) => e.action)).toEqual(["user.device.enroll_code_issued", "user.device.enroll_code_used"]);
  });

  it("only for the account it names", async () => {
    const issued = await issueEnrollmentCode("u2", "admin", CFG);
    await expect(redeemEnrollmentCode({ ...who, cookieToken: null, code: issued.code }, CFG)).rejects.toMatchObject({ httpStatus: 400 });
  });

  it("expire after 15 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const issued = await issueEnrollmentCode("u1", "admin", CFG);
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1);
    await expect(redeemEnrollmentCode({ ...who, cookieToken: null, code: issued.code }, CFG)).rejects.toMatchObject({ httpStatus: 400 });
  });

  it("activate the browser's own pending request rather than making a second device", async () => {
    const p = await requestRegistration({ ...who, label: "x", cookieToken: null }, CFG);
    const issued = await issueEnrollmentCode("u1", "admin", CFG);
    const r = await redeemEnrollmentCode({ ...who, cookieToken: p.newToken, code: issued.code }, CFG);
    expect(r).toEqual({ deviceId: p.deviceId, newToken: null });
    expect(db.devices).toHaveLength(1);
    expect(db.devices[0].status).toBe("active");
  });
});

// ─── 212(d): idle expiry ─────────────────────────────────────────────────────

describe("idle expiry", () => {
  it("a browser not seen for the setting's days is refused, even with its expiry still ahead", async () => {
    const { token } = addDevice({ lastSeenAt: new Date(Date.now() - LIFETIME - 1000) });
    expect((await resolveDevice("u1", token, CFG)).state).toBe("none");
  });

  it("shortening the setting applies at once to browsers already registered", async () => {
    const { token } = addDevice({ lastSeenAt: new Date(Date.now() - 10 * DAY) });
    expect((await resolveDevice("u1", token, CFG)).state).toBe("active");
    expect((await resolveDevice("u1", token, { ...CFG, lifetimeMs: 7 * DAY })).state).toBe("none");
  });

  it("isIdleExpired: past expiresAt, or last seen longer ago than the setting", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    const row = (seenDaysAgo: number, expiresInDays: number) => ({
      lastSeenAt: new Date(now.getTime() - seenDaysAgo * DAY),
      expiresAt: new Date(now.getTime() + expiresInDays * DAY),
    });
    expect(isIdleExpired(row(29, 1), now, 30 * DAY)).toBe(false);
    expect(isIdleExpired(row(31, 5), now, 30 * DAY)).toBe(true);
    expect(isIdleExpired(row(1, -1), now, 30 * DAY)).toBe(true);
  });

  it("using a browser slides its expiry forward (the touch), so a browser in use never expires", async () => {
    const { row, token } = addDevice({ expiresAt: new Date(Date.now() + 2 * DAY), lastSeenAt: new Date(Date.now() - 20 * DAY) });
    const sid = signIn("u1");
    await request(makeApp()).get("/api/v1/assets").set(HTTPS).set("x-sid", sid).set("cookie", `__Host-polaris_device=${token}`).expect(200);
    await tick();
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + LIFETIME - 60_000);
    expect(row.lastSeenAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("the sweep marks idle browsers expired (kept, listed), ends their sessions, and leaves live ones alone", async () => {
    const idle = addDevice({ lastSeenAt: new Date(Date.now() - LIFETIME - DAY) });
    const live = addDevice();
    const pending = addDevice({ status: "pending", lastSeenAt: new Date(Date.now() - LIFETIME - DAY) });
    const sid = signIn("u1");
    db.sessions.get(sid)!.deviceId = idle.row.id;
    expect(await expireIdleDevices(CFG)).toBe(1);
    expect(idle.row).toMatchObject({ status: "revoked", revokeKind: "expired", revokedBy: "system" });
    expect(live.row.status).toBe("active");
    expect(pending.row.status).toBe("pending");
    expect(db.sessions.has(sid)).toBe(false);
    expect(db.devices).toContain(idle.row);
    expect(events.at(-1)).toMatchObject({ action: "user.device.expired" });
  });
});

// ─── 212(d): the per-person limit ────────────────────────────────────────────

describe("the per-person limit", () => {
  const LIMITED = { ...CFG, maxActive: 2 };

  it("refuses issuing and redeeming an enrollment code at the limit (the host CLI may still issue)", async () => {
    addDevice();
    addDevice();
    await expect(issueEnrollmentCode("u1", "admin", LIMITED)).rejects.toMatchObject({ httpStatus: 409 });
    const cli = await issueEnrollmentCode("u1", "cli", LIMITED);
    await expect(redeemEnrollmentCode({ ...who, cookieToken: null, code: cli.code }, LIMITED)).rejects.toMatchObject({ httpStatus: 409 });
    // The refused code was not spent: once there is room it still works.
    db.devices[0].status = "revoked";
    const r = await redeemEnrollmentCode({ ...who, cookieToken: null, code: cli.code }, LIMITED);
    expect((await resolveDevice("u1", r.newToken, LIMITED)).state).toBe("active");
  });

  it("an expired or idle browser does not count", async () => {
    addDevice({ lastSeenAt: new Date(Date.now() - LIFETIME - DAY) });
    addDevice({ expiresAt: new Date(Date.now() - 1000) });
    addDevice();
    await expect(issueEnrollmentCode("u1", "admin", LIMITED)).resolves.toBeTruthy();
  });

  it("approving at the limit needs a browser to de-register; the chosen one is signed out and the person told", async () => {
    const old = addDevice({ lastSeenAt: new Date(Date.now() - 5 * DAY) });
    addDevice();
    const sid = signIn("u1");
    db.sessions.get(sid)!.deviceId = old.row.id;
    const r = await requestRegistration({ ...who, label: "New laptop", cookieToken: null }, LIMITED);
    await expect(approveDevice(r.deviceId, "admin", {}, LIMITED)).rejects.toMatchObject({ httpStatus: 409 });
    expect(db.devices.find((d) => d.id === r.deviceId)!.status).toBe("pending");
    // Another account's browser is not a valid choice.
    const bobs = addDevice({ userId: "u2" });
    await expect(approveDevice(r.deviceId, "admin", { replaceDeviceId: bobs.row.id }, LIMITED)).rejects.toMatchObject({ httpStatus: 409 });

    const done = await approveDevice(r.deviceId, "admin", { replaceDeviceId: old.row.id }, LIMITED);
    expect(done.replaced).toBe(old.row.id);
    expect(old.row).toMatchObject({ status: "revoked", revokeKind: "replaced", revokedBy: "admin" });
    expect(db.sessions.has(sid)).toBe(false);
    expect(notified.replaced).toEqual([[old.row.id, r.deviceId]]);
    expect((await resolveDevice("u1", r.newToken, LIMITED)).state).toBe("active");
    expect(events.map((e) => e.action)).toContain("user.device.replaced");
  });

  it("lowering the limit never removes browsers already registered", async () => {
    const a = addDevice();
    const b = addDevice();
    const c = addDevice();
    const ONE = { ...CFG, maxActive: 1 };
    for (const d of [a, b, c]) expect((await resolveDevice("u1", d.token, ONE)).state).toBe("active");
  });
});

// ─── 212(e): approving one's own browser ─────────────────────────────────────

describe("Self-approval", () => {
  const ADMINS = { ...CFG, selfApproval: "admins" as const };

  it("at Nobody (the default) the screen offers nothing and the service refuses", async () => {
    selfOk.add("u1");
    expect((await registrationOffer("u1", CFG)).selfApprove).toBe(false);
    await expect(selfApproveBrowser({ ...who, label: "Laptop", cookieToken: null }, CFG)).rejects.toMatchObject({ httpStatus: 403 });
    expect(db.devices).toHaveLength(0);
  });

  it("a covered approver approves the browser they are on: active at once, a warning Event, every approver emailed — no 'waiting' email first", async () => {
    selfOk.add("u1");
    expect((await registrationOffer("u1", ADMINS)).selfApprove).toBe(true);
    const r = await selfApproveBrowser({ ...who, label: "Laptop", cookieToken: null }, ADMINS);
    expect(r.state).toBe("active");
    expect(r.newToken).toBeTruthy();
    expect((await resolveDevice("u1", r.newToken, ADMINS)).state).toBe("active");
    expect(db.devices[0]).toMatchObject({ status: "active", approvedBy: "alice", name: "Laptop" });
    expect(events.map((e) => e.action)).toEqual(["user.device.requested", "user.device.self_approved"]);
    expect(events.at(-1)).toMatchObject({ level: "warning", actor: "alice" });
    expect(notified.requested).toEqual([]);
    expect(notified.approved).toEqual([[r.deviceId, "selfApproved", "alice"]]);
  });

  it("a pending request of their own can be approved the same way", async () => {
    const p = await requestRegistration({ ...who, label: "Desk", cookieToken: null }, ADMINS);
    selfOk.add("u1");
    const r = await selfApproveBrowser({ ...who, label: "", cookieToken: p.newToken }, ADMINS);
    expect(r).toMatchObject({ state: "active", deviceId: p.deviceId });
    expect(db.devices).toHaveLength(1);
    expect(db.devices[0]).toMatchObject({ status: "active", name: "Desk" });
  });

  it("someone the setting does not cover is refused", async () => {
    await expect(selfApproveBrowser({ ...who, label: "Laptop", cookieToken: null }, ADMINS)).rejects.toMatchObject({ httpStatus: 403 });
  });

  it("at the limit it is refused until one is de-registered (nothing is created)", async () => {
    selfOk.add("u1");
    const ONE = { ...ADMINS, maxActive: 1 };
    addDevice();
    await expect(selfApproveBrowser({ ...who, label: "Laptop", cookieToken: null }, ONE)).rejects.toMatchObject({ httpStatus: 409, message: expect.stringMatching(/De-register one/) });
    expect(db.devices).toHaveLength(1);
  });
});

// ─── 212(d): Self-Registration ───────────────────────────────────────────────

describe("Self-Registration", () => {
  const SELF = { ...CFG, selfRegistration: true };
  const asks = { userId: "u1", username: "alice", userAgent: who.userAgent, ip: who.ip };

  it("emails a code to the account's own address only, and redeeming it registers the browser as 'self'", async () => {
    const sent = await emailSelfRegisterCode(asks, SELF);
    expect(sent.maskedEmail).toBe("a***@example.com");
    expect(notified.selfCodes).toHaveLength(1);
    expect(notified.selfCodes[0].email).toBe("alice@example.com");
    const code = notified.selfCodes[0].code;
    expect(db.codes[0]).toMatchObject({ createdBy: "self" });
    const r = await redeemEnrollmentCode({ ...who, cookieToken: null, code }, SELF);
    expect(db.devices.find((d) => d.id === r.deviceId)).toMatchObject({ status: "active", approvedBy: "code:self" });
    expect(notified.approved.at(-1)).toEqual([r.deviceId, "self", null]);
    expect(events.map((e) => e.action)).toContain("user.device.self_registered");
    // The code reaches the email and nowhere else.
    const haystack = JSON.stringify([events, logLines, db.codes, sent]);
    expect(haystack).not.toContain(code);
    expect(haystack).not.toContain(code.replace("-", ""));
  });

  it("a second request replaces the first code", async () => {
    await emailSelfRegisterCode(asks, SELF);
    await emailSelfRegisterCode(asks, SELF);
    const [first, second] = notified.selfCodes.map((c) => c.code);
    await expect(redeemEnrollmentCode({ ...who, cookieToken: null, code: first }, SELF)).rejects.toMatchObject({ httpStatus: 400 });
    await expect(redeemEnrollmentCode({ ...who, cookieToken: null, code: second }, SELF)).resolves.toBeTruthy();
  });

  it("refused when off, without an email address, or at the limit; a code from before it was turned off stops working", async () => {
    await expect(emailSelfRegisterCode(asks, CFG)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(emailSelfRegisterCode({ ...asks, userId: "u2", username: "bob" }, SELF)).rejects.toMatchObject({ httpStatus: 409 });
    addDevice();
    await expect(emailSelfRegisterCode(asks, { ...SELF, maxActive: 1 })).rejects.toMatchObject({ httpStatus: 409 });
    db.devices.length = 0;
    await emailSelfRegisterCode(asks, SELF);
    await expect(redeemEnrollmentCode({ ...who, cookieToken: null, code: notified.selfCodes[0].code }, CFG)).rejects.toMatchObject({ httpStatus: 400 });
  });

  it("a code that could not be emailed is not left redeemable", async () => {
    notified.selfCodeError = "no enabled email channel";
    await expect(emailSelfRegisterCode(asks, SELF)).rejects.toMatchObject({ httpStatus: 503 });
    expect(db.codes[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});

// ─── 212(d): Auto-Registration ───────────────────────────────────────────────

describe("Auto-Registration", () => {
  function enable(cidrs = ["10.0.0.0/8"]) {
    Object.assign(gateEnv, { autoRegister: true, autoRegisterScope: "custom", autoRegisterCidrs: cidrs, autoRegisterNetworkFilter: null });
  }
  const from = (ip: string) => ({ ...HTTPS, "x-forwarded-for": ip });

  it("Custom matches a typed range and a single address", async () => {
    enable(["10.41.0.10-10.41.0.60", "10.60.4.25"]);
    const app = makeApp();
    expect((await request(app).get("/api/v1/assets").set(from("10.41.0.61")).set("x-sid", signIn("u1"))).status).toBe(403);
    expect((await request(app).get("/api/v1/assets").set(from("10.41.0.30")).set("x-sid", signIn("u1"))).status).toBe(200);
    expect((await request(app).get("/api/v1/assets").set(from("10.60.4.25")).set("x-sid", signIn("u2"))).status).toBe(200);
  });

  it("Discovered networks: the networks in IP management, minus those the filter leaves out", async () => {
    stubbed(prisma.subnet.findMany).mockResolvedValue([
      { cidr: "10.20.0.0/16", name: "Plant 12 office" },
      { cidr: "192.168.50.0/24", name: "Plant 12 guest Wi-Fi" },
    ] as never);
    Object.assign(gateEnv, {
      autoRegister: true, autoRegisterScope: "discovered", autoRegisterCidrs: [],
      autoRegisterNetworkFilter: { op: "and", children: [{ field: "network", operator: "notInSubnetNamed", value: "*guest*" }] },
    });
    const app = makeApp();
    expect((await request(app).get("/api/v1/assets").set(from("192.168.50.7")).set("x-sid", signIn("u1"))).status).toBe(403);
    expect((await request(app).get("/api/v1/assets").set(from("10.99.0.1")).set("x-sid", signIn("u1"))).status).toBe(403);
    expect((await request(app).get("/api/v1/assets").set(from("10.20.4.17")).set("x-sid", signIn("u1"))).status).toBe(200);
    expect(db.devices).toHaveLength(1);
    // Deprecated networks are left out by the query itself.
    expect(stubbed(prisma.subnet.findMany).mock.calls[0]![0]).toMatchObject({ where: { status: { not: "deprecated" } } });
  });

  it("a browser signing in from an internal range is registered on the spot, then works from anywhere", async () => {
    enable();
    const sid = signIn("u1");
    const app = makeApp();
    const r = await request(app).get("/api/v1/assets").set(from("10.1.2.3")).set("x-sid", sid);
    expect(r.status).toBe(200);
    const cookie = ((r.headers["set-cookie"] as unknown as string[]) ?? []).find((c) => c.startsWith("__Host-polaris_device="))!;
    expect(cookie).toBeTruthy();
    expect(db.devices).toHaveLength(1);
    expect(db.devices[0]).toMatchObject({ status: "active", approvedBy: "auto" });
    expect(notified.approved.at(-1)).toEqual([db.devices[0].id, "auto", null]);
    expect(events.at(-1)).toMatchObject({ action: "user.device.auto_registered", level: "warning" });
    const token = cookie.split(";")[0].split("=")[1];
    const s2 = signIn("u1");
    await request(app).get("/api/v1/assets").set(from("198.51.100.7")).set("x-sid", s2).set("cookie", `__Host-polaris_device=${token}`).expect(200);
  });

  it("never from outside the ranges, never over plain HTTP, and not while it is off", async () => {
    enable();
    const app = makeApp();
    await request(app).get("/api/v1/assets").set(from("198.51.100.7")).set("x-sid", signIn("u1")).expect(403);
    await request(app).get("/api/v1/assets").set("x-forwarded-for", "10.1.2.3").set("x-sid", signIn("u1")).expect(403);
    gateEnv.autoRegister = false;
    await request(app).get("/api/v1/assets").set(from("10.1.2.3")).set("x-sid", signIn("u1")).expect(403);
    expect(db.devices).toHaveLength(0);
  });

  it("never for an Entra App Proxy session or from the App Proxy's trusted source addresses", async () => {
    enable();
    const app = makeApp();
    const sid = signIn("u1");
    db.sessions.get(sid)!.authProvider = "entra-proxy";
    await request(app).get("/api/v1/assets").set(from("10.1.2.3")).set("x-sid", sid).expect(403);
    proxySources.add("10.9.9.9");
    await request(app).get("/api/v1/assets").set(from("10.9.9.9")).set("x-sid", signIn("u1")).expect(403);
    expect(db.devices).toHaveLength(0);
  });

  it("refused at the per-person limit", async () => {
    enable();
    gateEnv.maxActive = 1;
    addDevice();
    await request(makeApp()).get("/api/v1/assets").set(from("10.1.2.3")).set("x-sid", signIn("u1")).expect(403);
    expect(db.devices).toHaveLength(1);
  });

  it("promotes this browser's own pending request instead of making a second row", async () => {
    const p = await requestRegistration({ ...who, label: "x", cookieToken: null }, CFG);
    const r = await autoRegisterDevice({ ...who, cookieToken: p.newToken }, { ...CFG, autoRegister: true, autoRegisterCidrs: ["10.0.0.0/8"] });
    expect(r).toEqual({ deviceId: p.deviceId, newToken: null });
    expect(db.devices).toHaveLength(1);
    expect(db.devices[0]).toMatchObject({ status: "active", approvedBy: "auto" });
  });
});

// ─── Secrecy ─────────────────────────────────────────────────────────────────

describe("no token or code leaks", () => {
  it("never in a log line, an Event, or a response body", async () => {
    const sid = signIn("u1");
    const app = makeApp();
    const pending = await requestRegistration({ ...who, label: "x", cookieToken: null }, CFG);
    const { token: due } = addDevice({ expiresAt: new Date(Date.now() + 40 * DAY) });
    const issued = await issueEnrollmentCode("u1", "admin", CFG);
    const enrolled = await redeemEnrollmentCode({ ...who, cookieToken: null, code: issued.code }, CFG);
    const secrets = [pending.newToken!, due, enrolled.newToken!, issued.code, issued.code.replace("-", "")];

    const bodies: string[] = [];
    for (const cookie of [due, pending.newToken!, enrolled.newToken!, "garbage"]) {
      for (const url of ["/api/v1/assets", "/api/v1/auth/device"]) {
        const r = await request(app).get(url).set(HTTPS).set("x-sid", sid).set("cookie", `__Host-polaris_device=${cookie}`);
        bodies.push(r.text);
      }
    }
    const haystack = [JSON.stringify(logLines), JSON.stringify(events), ...bodies].join("\n");
    for (const s of secrets) expect(haystack).not.toContain(s);
  });
});

describe("registration screen shown (rule 212(b))", () => {
  it("writes one warning Event naming the person, the browser and the address", async () => {
    events.length = 0;
    logRegistrationNeeded({
      userId: "u1", username: "alice", ip: "10.1.2.3", authProvider: "azure",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "user.device.registration_needed", level: "warning", actor: "alice", resourceId: "u1",
      details: { deviceLabel: "Chrome on Windows", ip: "10.1.2.3", authProvider: "azure" },
    });
    expect(events[0].message).toBe("alice signed in on a browser that is not registered (Chrome on Windows from 10.1.2.3) and was shown the registration screen");
  });
});
