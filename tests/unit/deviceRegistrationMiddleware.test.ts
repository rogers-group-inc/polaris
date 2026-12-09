/**
 * tests/unit/deviceRegistrationMiddleware.test.ts — rules 212 and 212(b): a
 * session is tied to its device, the request's device state is resolved
 * (renewing the token when due), rule 212's auto-registration runs only with
 * the gate off, and the cookie is the __Host- one on HTTPS.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const attachSessionDevice = vi.hoisted(() => vi.fn());
const touchDevice = vi.hoisted(() => vi.fn());
const resolveDevice = vi.hoisted(() => vi.fn());
const gate = vi.hoisted(() => ({ enabled: false }));
vi.mock("../../src/services/userDeviceService.js", async () => {
  const { createHash } = await import("node:crypto");
  return {
    DEVICE_TOUCH_MS: 5 * 60 * 1000,
    attachSessionDevice,
    touchDevice,
    hashDeviceToken: (t: string) => createHash("sha256").update(t).digest("hex"),
    isWellFormedDeviceToken: (t: unknown) => typeof t === "string" && /^[A-Za-z0-9_-]{43}$/.test(t),
  };
});
vi.mock("../../src/services/deviceGateService.js", async () => {
  const cache = new Map<string, string>();
  return {
    resolveDevice,
    cachedActiveDevice: (k: string) => cache.get(k) ?? null,
    rememberActiveDevice: (k: string, id: string) => void cache.set(k, id),
    autoRegisterDevice: vi.fn(),
    __clear: () => cache.clear(),
  };
});
vi.mock("../../src/services/deviceGateSettingsService.js", () => ({
  deviceGateConfig: async () => ({
    enabled: gate.enabled, lifetimeMs: 90 * 86_400_000, graceMs: 600_000, pendingMax: 3, enrollCodeMs: 900_000,
    maxActive: 5, selfRegistration: false, autoRegister: false, autoRegisterCidrs: [],
  }),
}));
vi.mock("../../src/services/entraProxyAuthService.js", () => ({ isTrustedEntraProxySource: async () => false }));
vi.mock("../../src/utils/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

import { registerSessionDevice, resolveSessionDevice } from "../../src/api/middleware/deviceRegistration.js";
import * as gateService from "../../src/services/deviceGateService.js";

const TOKEN = "A".repeat(43);
const NEW_TOKEN = "B".repeat(43);

function makeReq(session: Record<string, unknown> | undefined, extra: { cookie?: string; secure?: boolean; apiToken?: unknown } = {}) {
  const headers: Record<string, string> = { "user-agent": "UA", cookie: extra.cookie ?? `__Host-polaris_device=${TOKEN}; other=1` };
  return {
    session,
    sessionID: "sid-1",
    ip: "10.0.0.9",
    secure: extra.secure ?? true,
    apiToken: extra.apiToken,
    get: (h: string) => headers[h.toLowerCase()],
  } as any;
}
function makeRes() {
  return { cookie: vi.fn(), clearCookie: vi.fn() } as any;
}

beforeEach(() => {
  attachSessionDevice.mockReset();
  touchDevice.mockReset();
  resolveDevice.mockReset();
  (gateService as any).__clear();
  gate.enabled = false;
});

describe("registerSessionDevice", () => {
  it("does nothing without a signed-in session, or for a bearer token", async () => {
    const next = vi.fn();
    await registerSessionDevice(makeReq({}), makeRes(), next);
    await registerSessionDevice(makeReq(undefined), makeRes(), next);
    await registerSessionDevice(makeReq({ userId: "u1" }, { apiToken: { id: "t" } }), makeRes(), next);
    expect(resolveDevice).not.toHaveBeenCalled();
    expect(attachSessionDevice).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(3);
  });

  it("resolves the cookie's device, stamps the session and sets req.deviceState", async () => {
    resolveDevice.mockResolvedValue({ state: "active", deviceId: "d1", newToken: null });
    const session: Record<string, unknown> = { userId: "u1" };
    const req = makeReq(session);
    await registerSessionDevice(req, makeRes(), vi.fn());
    expect(resolveDevice).toHaveBeenCalledWith("u1", TOKEN, expect.anything());
    expect(session.deviceId).toBe("d1");
    expect(req.deviceState).toBe("active");
  });

  it("an active answer is cached for the session: the next request does not ask the database", async () => {
    resolveDevice.mockResolvedValue({ state: "active", deviceId: "d1", newToken: null });
    await resolveSessionDevice(makeReq({ userId: "u1" }), makeRes());
    await resolveSessionDevice(makeReq({ userId: "u1" }), makeRes());
    expect(resolveDevice).toHaveBeenCalledTimes(1);
  });

  it("a pending or unknown answer is never cached", async () => {
    resolveDevice.mockResolvedValue({ state: "pending", deviceId: "d1", newToken: null });
    gate.enabled = true;
    await resolveSessionDevice(makeReq({ userId: "u1" }), makeRes());
    await resolveSessionDevice(makeReq({ userId: "u1" }), makeRes());
    expect(resolveDevice).toHaveBeenCalledTimes(2);
  });

  it("a renewed token goes back as the __Host- cookie: HttpOnly, Secure, Lax, Path=/", async () => {
    resolveDevice.mockResolvedValue({ state: "active", deviceId: "d1", newToken: NEW_TOKEN });
    const res = makeRes();
    await registerSessionDevice(makeReq({ userId: "u1" }), res, vi.fn());
    expect(res.cookie).toHaveBeenCalledWith(
      "__Host-polaris_device",
      NEW_TOKEN,
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 400 * 86_400_000 }),
    );
    expect(res.cookie.mock.calls[0][2]).not.toHaveProperty("domain");
  });

  it("a legacy polaris_device cookie on HTTPS is moved to the __Host- name (same token) and the old one cleared", async () => {
    resolveDevice.mockResolvedValue({ state: "active", deviceId: "d1", newToken: null });
    const res = makeRes();
    await registerSessionDevice(makeReq({ userId: "u1" }, { cookie: `polaris_device=${TOKEN}` }), res, vi.fn());
    expect(res.cookie).toHaveBeenCalledWith("__Host-polaris_device", TOKEN, expect.objectContaining({ secure: true }));
    expect(res.clearCookie).toHaveBeenCalledWith("polaris_device", { path: "/" });
  });

  describe("gate OFF (rule 212 unchanged)", () => {
    it("an unregistered browser is registered as before", async () => {
      resolveDevice.mockResolvedValue({ state: "none", deviceId: null, newToken: null });
      attachSessionDevice.mockResolvedValue({ deviceId: "d9", status: "active", mintedToken: NEW_TOKEN, created: true, firstDeviceForAccount: false });
      const session: Record<string, unknown> = { userId: "u1", username: "jsmith", authProvider: "azure" };
      const req = makeReq(session, { secure: false, cookie: "" });
      const res = makeRes();
      await registerSessionDevice(req, res, vi.fn());
      expect(attachSessionDevice).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", sessionId: "sid-1", authProvider: "azure" }), 90 * 86_400_000);
      expect(session.deviceId).toBe("d9");
      expect(req.deviceState).toBe("active");
      // Plain HTTP: only the legacy, non-Secure cookie can exist.
      expect(res.cookie).toHaveBeenCalledWith("polaris_device", NEW_TOKEN, expect.objectContaining({ httpOnly: true, secure: false }));
    });

    it("fails open: a database error still lets the request through", async () => {
      resolveDevice.mockRejectedValue(new Error("db down"));
      const next = vi.fn();
      const req = makeReq({ userId: "u1" });
      await registerSessionDevice(req, makeRes(), next);
      expect(next).toHaveBeenCalledWith();
      expect(req.deviceState).toBe("active");
    });
  });

  describe("gate ON", () => {
    beforeEach(() => {
      gate.enabled = true;
    });

    it("never creates a device: an unregistered browser stays 'none'", async () => {
      resolveDevice.mockResolvedValue({ state: "none", deviceId: null, newToken: null });
      const req = makeReq({ userId: "u1" });
      await registerSessionDevice(req, makeRes(), vi.fn());
      expect(attachSessionDevice).not.toHaveBeenCalled();
      expect(req.deviceState).toBe("none");
    });

    it("fails CLOSED: a database error leaves the request unregistered", async () => {
      resolveDevice.mockRejectedValue(new Error("db down"));
      const req = makeReq({ userId: "u1" });
      await registerSessionDevice(req, makeRes(), vi.fn());
      expect(req.deviceState).toBe("none");
    });
  });

  it("refreshes last-seen at most every five minutes", async () => {
    resolveDevice.mockResolvedValue({ state: "active", deviceId: "d1", newToken: null });
    const now = Date.now();
    await registerSessionDevice(makeReq({ userId: "u1", deviceId: "d1", deviceSeenAt: now - 1000 }), makeRes(), vi.fn());
    expect(touchDevice).not.toHaveBeenCalled();
    (gateService as any).__clear();
    await registerSessionDevice(makeReq({ userId: "u1", deviceId: "d1", deviceSeenAt: now - 6 * 60 * 1000 }), makeRes(), vi.fn());
    expect(touchDevice).toHaveBeenCalledWith("d1", "10.0.0.9", 90 * 86_400_000);
  });
});
