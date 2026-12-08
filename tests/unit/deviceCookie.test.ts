/**
 * tests/unit/deviceCookie.test.ts — the device cookie's names and flags
 * (rules 212 / 212(b)).
 */

import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { DEVICE_COOKIE, LEGACY_DEVICE_COOKIE, readDeviceToken, setDeviceCookie } from "../../src/utils/deviceCookie.js";

describe("readDeviceToken", () => {
  it("prefers the __Host- cookie over the legacy one", () => {
    expect(readDeviceToken(`${LEGACY_DEVICE_COOKIE}=old; ${DEVICE_COOKIE}=new`)).toEqual({ token: "new", legacy: false });
  });
  it("falls back to the legacy cookie and says so", () => {
    expect(readDeviceToken(`a=b; ${LEGACY_DEVICE_COOKIE}=old`)).toEqual({ token: "old", legacy: true });
  });
  it("reads nothing from no header", () => {
    expect(readDeviceToken(undefined)).toEqual({ token: null, legacy: false });
  });
});

describe("setDeviceCookie", () => {
  function appWith(trustProxy: boolean) {
    const app = express();
    if (trustProxy) app.set("trust proxy", 1);
    app.get("/", (req, res) => {
      setDeviceCookie(req, res, "tok", 60_000, req.query.legacy === "1");
      res.end();
    });
    return app;
  }

  it("over HTTPS writes the __Host- cookie HttpOnly, Secure, Lax, Path=/, no Domain, and clears the legacy one", async () => {
    const r = await request(appWith(true)).get("/?legacy=1").set("X-Forwarded-Proto", "https");
    const set = r.headers["set-cookie"] as unknown as string[];
    const host = set.find((c) => c.startsWith(`${DEVICE_COOKIE}=tok`));
    expect(host).toMatch(/Path=\//);
    expect(host).toMatch(/HttpOnly/);
    expect(host).toMatch(/Secure/);
    expect(host).toMatch(/SameSite=Lax/);
    expect(host).not.toMatch(/Domain=/i);
    expect(set.some((c) => c.startsWith(`${LEGACY_DEVICE_COOKIE}=;`))).toBe(true);
  });

  it("over plain HTTP can only write the legacy, non-Secure cookie", async () => {
    const r = await request(appWith(false)).get("/");
    const set = r.headers["set-cookie"] as unknown as string[];
    expect(set).toHaveLength(1);
    expect(set[0]).toMatch(new RegExp(`^${LEGACY_DEVICE_COOKIE}=tok;`));
    expect(set[0]).toMatch(/HttpOnly/);
    expect(set[0]).not.toMatch(/Secure/);
  });
});
