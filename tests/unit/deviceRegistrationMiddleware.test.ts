/**
 * tests/unit/deviceRegistrationMiddleware.test.ts — business rule 212: a
 * session is tied to its device on its first authenticated request, the cookie
 * is set only when one was minted, and nothing here can lock anyone out.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const attachSessionDevice = vi.hoisted(() => vi.fn());
const touchDevice = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/userDeviceService.js", () => ({
  DEVICE_COOKIE: "polaris_device",
  DEVICE_COOKIE_MAX_AGE_MS: 1000,
  DEVICE_TOUCH_MS: 5 * 60 * 1000,
  attachSessionDevice,
  touchDevice,
}));
vi.mock("../../src/utils/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

import { registerSessionDevice } from "../../src/api/middleware/deviceRegistration.js";

function makeReq(session: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) {
  const headers: Record<string, string> = { "user-agent": "UA", cookie: "polaris_device=abc; other=1", ...(extra.headers as Record<string, string> | undefined) };
  return {
    session,
    sessionID: "sid-1",
    ip: "10.0.0.9",
    secure: false,
    apiToken: extra.apiToken,
    get: (h: string) => headers[h.toLowerCase()],
  } as any;
}
function makeRes() {
  return { cookie: vi.fn() } as any;
}

beforeEach(() => {
  attachSessionDevice.mockReset();
  touchDevice.mockReset();
});

describe("registerSessionDevice", () => {
  it("does nothing without a signed-in session", async () => {
    const next = vi.fn();
    await registerSessionDevice(makeReq({}), makeRes(), next);
    await registerSessionDevice(makeReq(undefined), makeRes(), next);
    expect(attachSessionDevice).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(2);
  });

  it("never treats a bearer-token caller as a device", async () => {
    const next = vi.fn();
    await registerSessionDevice(makeReq({ userId: "u1" }, { apiToken: { id: "t" } }), makeRes(), next);
    expect(attachSessionDevice).not.toHaveBeenCalled();
  });

  it("attaches on the first request, reading the cookie and stamping the session", async () => {
    attachSessionDevice.mockResolvedValue({ deviceId: "d1", mintedToken: null, created: false, firstDeviceForAccount: false });
    const session: Record<string, unknown> = { userId: "u1", username: "jsmith", authProvider: "azure" };
    const res = makeRes();
    const next = vi.fn();
    await registerSessionDevice(makeReq(session), res, next);
    expect(attachSessionDevice).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", sessionId: "sid-1", cookieToken: "abc", authProvider: "azure" }));
    expect(session.deviceId).toBe("d1");
    expect(res.cookie).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it("sets an httpOnly Lax cookie only when a token was minted, Secure only on HTTPS", async () => {
    attachSessionDevice.mockResolvedValue({ deviceId: "d1", mintedToken: "TOKEN", created: true, firstDeviceForAccount: true });
    const res = makeRes();
    await registerSessionDevice(makeReq({ userId: "u1" }), res, vi.fn());
    expect(res.cookie).toHaveBeenCalledWith("polaris_device", "TOKEN", expect.objectContaining({ httpOnly: true, sameSite: "lax", secure: false, path: "/" }));
  });

  it("an attached session only refreshes last-seen every five minutes", async () => {
    const now = Date.now();
    const fresh = { userId: "u1", deviceId: "d1", deviceSeenAt: now - 1000 };
    await registerSessionDevice(makeReq(fresh), makeRes(), vi.fn());
    expect(touchDevice).not.toHaveBeenCalled();
    const stale: Record<string, unknown> = { userId: "u1", deviceId: "d1", deviceSeenAt: now - 6 * 60 * 1000 };
    await registerSessionDevice(makeReq(stale), makeRes(), vi.fn());
    expect(touchDevice).toHaveBeenCalledWith("d1", "10.0.0.9");
    expect(attachSessionDevice).not.toHaveBeenCalled();
  });

  it("fails open: a database error still lets the request through", async () => {
    attachSessionDevice.mockRejectedValue(new Error("db down"));
    const next = vi.fn();
    await registerSessionDevice(makeReq({ userId: "u1" }), makeRes(), next);
    expect(next).toHaveBeenCalledWith();
  });
});
