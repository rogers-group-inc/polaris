/**
 * tests/unit/userDeviceService.test.ts — business rule 212: recognising a
 * session's device, the new-device Event, and the Sign out / Remove verbs.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
const logEvent = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent }));
const networksForAddresses = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/subnetService.js", () => ({ networksForAddresses }));
vi.mock("../../src/utils/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

import {
  attachSessionDevice,
  hashDeviceToken,
  isWellFormedDeviceToken,
  newDeviceToken,
  listUserDevices,
  removeDevice,
  signOutDevice,
  signOutOtherDevices,
  deviceSummaryByUser,
  deviceThumbprint,
  pickDeviceAsset,
  resolveDeviceAssets,
} from "../../src/services/userDeviceService.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

const LIFETIME = 90 * 24 * 60 * 60 * 1000;
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function base(overrides: Partial<Parameters<typeof attachSessionDevice>[0]> = {}) {
  return { userId: "u1", username: "jsmith", sessionId: "sid-1", cookieToken: null, userAgent: CHROME, ip: "10.0.0.5", authProvider: "azure", ...overrides };
}

// removeDevice loads deviceGateService lazily (an import cycle). Load it here,
// with room to spare: paid inside the first Remove test, its module tree
// overran the 5 s test timeout under the full parallel suite.
beforeAll(async () => {
  await import("../../src/services/deviceGateService.js");
}, 60_000);

beforeEach(() => {
  resetDbStub();
  logEvent.mockReset();
  networksForAddresses.mockReset();
  stubbed(prisma.$executeRaw).mockResolvedValue(0);
});

describe("tokens", () => {
  it("mints 43-character base64url tokens and only accepts that shape", () => {
    const t = newDeviceToken();
    expect(isWellFormedDeviceToken(t)).toBe(true);
    expect(isWellFormedDeviceToken("short")).toBe(false);
    expect(isWellFormedDeviceToken(t + "x")).toBe(false);
    expect(isWellFormedDeviceToken(null)).toBe(false);
  });

  it("stores a hash, never the token", () => {
    const t = newDeviceToken();
    expect(hashDeviceToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashDeviceToken(t)).not.toContain(t);
  });

  it("shows the first eight hex digits of the hash as the thumbprint", () => {
    expect(deviceThumbprint("A3F91C22deadbeef")).toBe("a3f9-1c22");
    expect(deviceThumbprint("")).toBe("");
  });
});

describe("attachSessionDevice", () => {
  it("takes the per-user advisory lock inside the transaction", async () => {
    stubbed(prisma.userDevice.findFirst).mockResolvedValue({ id: "d1" });
    await attachSessionDevice(base(), LIFETIME);
    const [strings, ...values] = stubbed(prisma.$executeRaw).mock.calls[0];
    expect((strings as string[]).join("?")).toMatch(/pg_advisory_xact_lock\(hashtext\(\?\)\)/);
    expect(values).toEqual(["user-device:u1"]);
  });

  it("a parallel first request of the same session lands on the row already made (no new device, no Event)", async () => {
    stubbed(prisma.userDevice.findFirst).mockResolvedValue({ id: "d1", status: "active" });
    const r = await attachSessionDevice(base(), LIFETIME);
    expect(r).toEqual({ deviceId: "d1", status: "active", mintedToken: null, created: false, firstDeviceForAccount: false });
    // Only a live row is re-used (rule 212(b)): never a revoked or expired one.
    expect(stubbed(prisma.userDevice.findFirst).mock.calls[0][0].where).toMatchObject({ status: { in: ["active", "pending"] }, expiresAt: { gt: expect.any(Date) } });
    expect(prisma.userDevice.create).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("a known cookie re-attaches the device and refreshes it", async () => {
    const token = newDeviceToken();
    stubbed(prisma.userDevice.findFirst).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "d2", status: "active" });
    const r = await attachSessionDevice(base({ cookieToken: token }), LIFETIME);
    expect(r.deviceId).toBe("d2");
    expect(r.created).toBe(false);
    expect(stubbed(prisma.userDevice.findFirst).mock.calls[1][0].where).toMatchObject({
      userId: "u1",
      tokenHash: hashDeviceToken(token),
      status: { in: ["active", "pending"] },
    });
    expect(stubbed(prisma.userDevice.update).mock.calls[0][0].data.lastSessionId).toBe("sid-1");
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("no cookie: mints a token, creates the device and raises auth.device.new at warning", async () => {
    stubbed(prisma.userDevice.findFirst).mockResolvedValue(null);
    stubbed(prisma.userDevice.count).mockResolvedValue(2);
    stubbed(prisma.userDevice.create).mockResolvedValue({ id: "d3", label: "Chrome on Windows", thumbprint: "0123-4567" });
    const r = await attachSessionDevice(base(), LIFETIME);
    expect(r.created).toBe(true);
    expect(isWellFormedDeviceToken(r.mintedToken)).toBe(true);
    const data = stubbed(prisma.userDevice.create).mock.calls[0][0].data;
    expect(data.tokenHash).toBe(hashDeviceToken(r.mintedToken!));
    expect(data.label).toBe("Chrome on Windows");
    // Fixed at creation from the first token (rule 212(b): renewal must not change it).
    expect(data.thumbprint).toBe(deviceThumbprint(data.tokenHash));
    expect(logEvent).toHaveBeenCalledOnce();
    const ev = logEvent.mock.calls[0][0];
    expect(ev.action).toBe("auth.device.new");
    expect(ev.level).toBe("warning");
    expect(ev.resourceType).toBe("user");
    expect(ev.details).toMatchObject({ username: expect.any(String), deviceId: "d3", deviceThumbprint: "0123-4567", firstDeviceForAccount: false, authProvider: "azure", ip: "10.0.0.5" });
  });

  it("an account's first device is flagged and logged at info", async () => {
    stubbed(prisma.userDevice.findFirst).mockResolvedValue(null);
    stubbed(prisma.userDevice.count).mockResolvedValue(0);
    stubbed(prisma.userDevice.create).mockResolvedValue({ id: "d4", label: "Chrome on Windows" });
    const r = await attachSessionDevice(base(), LIFETIME);
    expect(r.firstDeviceForAccount).toBe(true);
    expect(logEvent.mock.calls[0][0]).toMatchObject({ level: "info", details: { firstDeviceForAccount: true } });
  });

  it("a browser whose token is unknown to THIS account (another's, revoked, expired) gets a NEW token: one device, one account (rule 212(b))", async () => {
    const token = newDeviceToken();
    stubbed(prisma.userDevice.findFirst).mockResolvedValue(null);
    stubbed(prisma.userDevice.count).mockResolvedValue(1);
    stubbed(prisma.userDevice.create).mockResolvedValue({ id: "d5", label: "x" });
    const r = await attachSessionDevice(base({ cookieToken: token }), LIFETIME);
    expect(r.created).toBe(true);
    expect(isWellFormedDeviceToken(r.mintedToken)).toBe(true);
    expect(r.mintedToken).not.toBe(token);
    const data = stubbed(prisma.userDevice.create).mock.calls[0][0].data;
    expect(data.tokenHash).toBe(hashDeviceToken(r.mintedToken!));
    expect(data.expiresAt.getTime() - data.tokenIssuedAt.getTime()).toBe(LIFETIME);
  });

  it("a malformed cookie is ignored and replaced", async () => {
    stubbed(prisma.userDevice.findFirst).mockResolvedValue(null);
    stubbed(prisma.userDevice.count).mockResolvedValue(1);
    stubbed(prisma.userDevice.create).mockResolvedValue({ id: "d6", label: "x" });
    const r = await attachSessionDevice(base({ cookieToken: "../../etc/passwd" }), LIFETIME);
    // Only the same-session lookup ran; the bad cookie was never looked up.
    expect(prisma.userDevice.findFirst).toHaveBeenCalledTimes(1);
    expect(isWellFormedDeviceToken(r.mintedToken)).toBe(true);
  });
});

describe("listUserDevices", () => {
  it("joins live session counts and marks the current device", async () => {
    const t = new Date("2026-12-07T10:00:00Z");
    stubbed(prisma.userDevice.findMany).mockResolvedValue([
      { id: "d1", label: "Chrome on Windows", name: null, userAgent: null, status: "active", authProvider: "azure", firstSeenAt: t, lastSeenAt: t, expiresAt: new Date(Date.now() + 86_400_000), lastIp: "10.0.0.5" },
      { id: "d2", label: "Safari on iPhone", name: "Work phone", userAgent: null, status: "active", authProvider: "azure", firstSeenAt: t, lastSeenAt: t, expiresAt: new Date(Date.now() + 86_400_000), lastIp: null },
    ]);
    stubbed(prisma.$queryRaw).mockResolvedValue([{ device_id: "d1", n: 2n }]);
    const out = await listUserDevices("u1", "d1");
    expect(out[0]).toMatchObject({ id: "d1", signedIn: true, sessionCount: 2, isCurrent: true, displayName: "Chrome on Windows" });
    expect(out[1]).toMatchObject({ id: "d2", signedIn: false, sessionCount: 0, isCurrent: false, displayName: "Work phone" });
    expect(out[0]).not.toHaveProperty("tokenHash");
    // Without withAssets there is no asset key at all, and no lookup.
    expect(out[0]).not.toHaveProperty("asset");
    expect(networksForAddresses).not.toHaveBeenCalled();
  });

  it("keeps an expired (lapsed) browser on the list with when it lapsed; other revoked rows stay off (rule 212(d))", async () => {
    const t = new Date("2026-12-07T10:00:00Z");
    stubbed(prisma.userDevice.findMany).mockResolvedValue([
      { id: "d7", label: "Firefox on Linux", name: null, userAgent: null, status: "revoked", revokeKind: "expired", revokedAt: t, authProvider: "local", firstSeenAt: t, lastSeenAt: t, expiresAt: t, lastIp: null },
      { id: "d8", label: "Edge on Windows", name: null, userAgent: null, status: "active", revokeKind: null, revokedAt: null, authProvider: "local", firstSeenAt: t, lastSeenAt: t, expiresAt: new Date(Date.now() + 1e9), lastIp: null },
    ]);
    stubbed(prisma.$queryRaw).mockResolvedValue([]);
    const out = await listUserDevices("u1");
    expect(stubbed(prisma.userDevice.findMany).mock.calls[0][0].where).toEqual({
      userId: "u1",
      OR: [{ status: { not: "revoked" } }, { status: "revoked", revokeKind: "expired" }],
    });
    expect(out[0]).toMatchObject({ id: "d7", lapsedAt: t });
    expect(out[1]).toMatchObject({ id: "d8", lapsedAt: null });
  });

  it("gives a thumbprint and, with withAssets, the asset holding a managed last address", async () => {
    const t = new Date("2026-12-07T10:00:00Z");
    stubbed(prisma.userDevice.findMany).mockResolvedValue([
      { id: "d1", thumbprint: "a3f9-1c22", label: "Chrome on Windows", name: null, userAgent: null, status: "active", authProvider: "local", firstSeenAt: t, lastSeenAt: t, expiresAt: new Date(Date.now() + 86_400_000), lastIp: "::ffff:10.0.0.5" },
      { id: "d2", thumbprint: "bbbb-cccc", label: "Edge on Windows", name: null, userAgent: null, status: "active", authProvider: "local", firstSeenAt: t, lastSeenAt: t, expiresAt: new Date(Date.now() + 86_400_000), lastIp: "203.0.113.9" },
      { id: "d3", thumbprint: "dddd-eeee", label: "Safari on iPhone", name: null, userAgent: null, status: "active", authProvider: "local", firstSeenAt: t, lastSeenAt: t, expiresAt: new Date(Date.now() + 86_400_000), lastIp: null },
    ]);
    stubbed(prisma.$queryRaw).mockResolvedValue([]);
    networksForAddresses.mockResolvedValue(new Map([
      ["10.0.0.5|", { subnetId: "s1", cidr: "10.0.0.0/24", name: "HQ Users", vlan: 20, gate: "fw1" }],
      ["203.0.113.9|", null],
    ]));
    stubbed(prisma.asset.findMany).mockResolvedValue([
      { id: "a1", hostname: "LT-0042", ipAddress: "10.0.0.5", learnedLocation: "fw1" },
    ]);
    stubbed(prisma.assetAssociatedIp.findMany).mockResolvedValue([]);
    const out = await listUserDevices("u1", undefined, { withAssets: true });
    // An IPv4-mapped address is unwrapped before both the lookup and display.
    expect(networksForAddresses).toHaveBeenCalledWith([{ ip: "10.0.0.5" }, { ip: "203.0.113.9" }]);
    // Only the managed address is looked up among assets, and decommissioned ones are skipped.
    const where = stubbed(prisma.asset.findMany).mock.calls[0][0].where;
    expect(where).toEqual({ status: { not: "decommissioned" }, ipAddress: { in: ["10.0.0.5"] } });
    expect(out[0]).toMatchObject({ lastIp: "10.0.0.5", thumbprint: "a3f9-1c22", asset: { id: "a1", name: "LT-0042" } });
    expect(out[1]).toMatchObject({ thumbprint: "bbbb-cccc", asset: null });
    expect(out[2]).toMatchObject({ lastIp: null, asset: null });
  });
});

describe("resolveDeviceAssets", () => {
  it("asks for no assets when no address is in a managed network", async () => {
    networksForAddresses.mockResolvedValue(new Map([["198.51.100.4|", null]]));
    expect((await resolveDeviceAssets(["198.51.100.4", "not-an-ip"])).size).toBe(0);
    expect(networksForAddresses).toHaveBeenCalledWith([{ ip: "198.51.100.4" }]);
    expect(prisma.asset.findMany).not.toHaveBeenCalled();
  });

  it("finds an asset through one of its listed addresses", async () => {
    networksForAddresses.mockResolvedValue(new Map([["10.1.1.9|", { subnetId: "s", cidr: "10.1.1.0/24", name: "n", vlan: null, gate: null }]]));
    stubbed(prisma.asset.findMany).mockResolvedValue([]);
    stubbed(prisma.assetAssociatedIp.findMany).mockResolvedValue([
      { ip: "10.1.1.9", asset: { id: "a7", hostname: null, ipAddress: "10.9.9.9", learnedLocation: null } },
    ]);
    const m = await resolveDeviceAssets(["10.1.1.9"]);
    // No hostname: the asset is named by its own address.
    expect(m.get("10.1.1.9")).toEqual({ id: "a7", name: "10.9.9.9" });
  });
});

describe("pickDeviceAsset", () => {
  const c = (id: string, primary: boolean, gate: string | null = null) => ({ id, name: id, primary, gate });

  it("takes the only asset holding the address", () => {
    expect(pickDeviceAsset([c("a", false)], null)).toEqual({ id: "a", name: "a" });
  });

  it("prefers the asset whose primary address it is over one that only lists it", () => {
    expect(pickDeviceAsset([c("listed", false), c("own", true)], null)).toEqual({ id: "own", name: "own" });
  });

  it("counts one asset once when it holds the address both ways", () => {
    expect(pickDeviceAsset([c("a", true), c("a", false)], null)).toEqual({ id: "a", name: "a" });
  });

  it("settles a tie by the network's gate, else names no one", () => {
    const tied = [c("hq", true, "fw-hq"), c("branch", true, "fw-br")];
    expect(pickDeviceAsset(tied, "fw-br")).toEqual({ id: "branch", name: "branch" });
    expect(pickDeviceAsset(tied, null)).toBeNull();
    expect(pickDeviceAsset(tied, "fw-other")).toBeNull();
    expect(pickDeviceAsset([], "fw-hq")).toBeNull();
  });
});

describe("deviceSummaryByUser", () => {
  it("totals per user from one group-by, and the online set from the same single session scan", async () => {
    stubbed(prisma.userDevice.groupBy).mockResolvedValue([{ userId: "u1", _count: { _all: 3 } }]);
    stubbed(prisma.$queryRaw).mockResolvedValue([{ user_id: "u1", n: 1n }, { user_id: "u3", n: 0n }, { user_id: null, n: 0n }]);
    const { devices, online } = await deviceSummaryByUser(["u1", "u2"]);
    expect(devices.get("u1")).toEqual({ total: 3, signedIn: 1 });
    expect(devices.has("u2")).toBe(false);
    // u3 is signed in through a session with no browser id: online, no browser counted.
    expect([...online].sort()).toEqual(["u1", "u3"]);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("a missing session table (first boot) gives totals alone", async () => {
    stubbed(prisma.userDevice.groupBy).mockResolvedValue([{ userId: "u1", _count: { _all: 2 } }]);
    stubbed(prisma.$queryRaw).mockRejectedValue(new Error('relation "session" does not exist'));
    const { devices, online } = await deviceSummaryByUser(["u1"]);
    expect(devices.get("u1")).toEqual({ total: 2, signedIn: 0 });
    expect(online.size).toBe(0);
  });

  it("asks no device count for an empty page", async () => {
    expect((await deviceSummaryByUser([])).devices.size).toBe(0);
    expect(prisma.userDevice.groupBy).not.toHaveBeenCalled();
  });
});

describe("Sign out and Remove", () => {
  beforeEach(() => {
    stubbed(prisma.userDevice.findFirst).mockResolvedValue({ id: "d1", label: "Safari on iPhone", name: null });
    stubbed(prisma.user.findUnique).mockResolvedValue({ username: "jsmith" });
  });

  it("Sign out ends that device's sessions only, keeps the row, and records who", async () => {
    stubbed(prisma.$executeRaw).mockResolvedValue(2);
    const r = await signOutDevice("u1", "d1", { actor: "admin", keepSid: "mine" });
    expect(r.sessionsEnded).toBe(2);
    const [strings, ...values] = stubbed(prisma.$executeRaw).mock.calls[0];
    expect((strings as string[]).join("?")).toMatch(/'deviceId' = \?/);
    expect(values).toEqual(["u1", "d1", "mine"]);
    expect(prisma.userDevice.delete).not.toHaveBeenCalled();
    expect(logEvent.mock.calls[0][0]).toMatchObject({ action: "user.device.signed_out", actor: "admin" });
  });

  it("Remove ends the sessions AND forgets the device: revoked, never deleted (rule 212(b))", async () => {
    stubbed(prisma.$executeRaw).mockResolvedValue(1);
    stubbed(prisma.userDevice.findUnique).mockResolvedValue({
      id: "d1", userId: "u1", status: "active", label: "Safari on iPhone", name: null, expiresAt: new Date(Date.now() + 1e9), user: { username: "jsmith" },
    });
    stubbed(prisma.userDevice.updateMany).mockResolvedValue({ count: 1 });
    // The first lookup asks whether it is a lapsed browser (rule 212(d)): no.
    stubbed(prisma.userDevice.findFirst).mockResolvedValueOnce(null);
    await removeDevice("u1", "d1", { actor: "admin" });
    expect(prisma.userDevice.delete).not.toHaveBeenCalled();
    expect(stubbed(prisma.userDevice.updateMany).mock.calls[0][0].data).toMatchObject({ status: "revoked", revokeKind: "removed", revokedBy: "admin" });
    expect(logEvent.mock.calls[0][0].action).toBe("user.device.removed");
  });

  it("Remove on an expired browser only takes it off the list (rule 212(d))", async () => {
    stubbed(prisma.userDevice.findFirst).mockResolvedValueOnce({ name: null, label: "Edge on Windows", user: { username: "jsmith" } });
    stubbed(prisma.userDevice.update).mockResolvedValue({});
    const out = await removeDevice("u1", "d9", { actor: "jsmith" });
    expect(out).toEqual({ sessionsEnded: 0 });
    expect(stubbed(prisma.userDevice.findFirst).mock.calls[0][0].where).toMatchObject({ id: "d9", userId: "u1", status: "revoked", revokeKind: "expired" });
    expect(stubbed(prisma.userDevice.update).mock.calls[0][0]).toMatchObject({ where: { id: "d9" }, data: { revokeKind: "removed" } });
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(logEvent.mock.calls[0][0]).toMatchObject({ action: "user.device.removed", details: { deviceId: "d9", lapsed: true } });
  });

  it("a device of another account is a 404, and nothing is ended", async () => {
    stubbed(prisma.userDevice.findFirst).mockResolvedValue(null);
    await expect(signOutDevice("u1", "dX", { actor: "admin" })).rejects.toMatchObject({ httpStatus: 404 });
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("sign out everywhere ends sessions with no device too", async () => {
    stubbed(prisma.$executeRaw).mockResolvedValue(5);
    await signOutOtherDevices("u1", { actor: "admin" });
    const sql = (stubbed(prisma.$executeRaw).mock.calls[0][0] as string[]).join("?");
    expect(sql).not.toMatch(/deviceId/);
  });

  it("sign out other devices keeps the named device", async () => {
    stubbed(prisma.$executeRaw).mockResolvedValue(3);
    await signOutOtherDevices("u1", { actor: "jsmith", keepSid: "mine", keepDeviceId: "d1" });
    const [strings, ...values] = stubbed(prisma.$executeRaw).mock.calls[0];
    expect((strings as string[]).join("?")).toMatch(/COALESCE\(\(sess::jsonb\)->>'deviceId', ''\) <> \?/);
    expect(values).toEqual(["u1", "mine", "d1"]);
  });
});
