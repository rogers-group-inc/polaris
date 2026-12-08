/**
 * src/utils/deviceCookie.ts — reading and writing the device cookie (rules 212
 * and 212(b)).
 *
 * Two names:
 *   `__Host-polaris_device` — written on every HTTPS request. The `__Host-`
 *       prefix makes the browser refuse it unless it is Secure, Path=/ and has
 *       no Domain, so no sibling host or plain-HTTP page can plant or overwrite
 *       it.
 *   `polaris_device`        — rule 212's original name. Still written on a
 *       plain-HTTP lab install (the gate cannot be on there: it needs HTTPS),
 *       and read so a browser registered before rule 212(b) keeps its device;
 *       the next HTTPS request re-issues the same token under the new name and
 *       clears the old one.
 *
 * HttpOnly always: page script never sees the token. The token is never logged
 * and never put in a response body.
 */

import type { Request, Response } from "express";
import { readCookie } from "./loginRedirect.js";

export const DEVICE_COOKIE = "__Host-polaris_device";
export const LEGACY_DEVICE_COOKIE = "polaris_device";

export interface PresentedDeviceToken {
  token: string | null;
  /** True when the token came from the legacy cookie name. */
  legacy: boolean;
}

export function readDeviceToken(cookieHeader: string | undefined): PresentedDeviceToken {
  const current = readCookie(cookieHeader, DEVICE_COOKIE);
  if (current) return { token: current, legacy: false };
  const legacy = readCookie(cookieHeader, LEGACY_DEVICE_COOKIE);
  return { token: legacy, legacy: !!legacy };
}

/**
 * Put `token` in the browser for `maxAgeMs`. On HTTPS (as Express sees it,
 * TRUST_PROXY included) it is the `__Host-` cookie and any legacy one is
 * cleared; on plain HTTP it can only be the legacy, non-Secure cookie.
 */
export function setDeviceCookie(req: Request, res: Response, token: string, maxAgeMs: number, hadLegacy = false): void {
  if (req.secure) {
    res.cookie(DEVICE_COOKIE, token, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: maxAgeMs });
    if (hadLegacy) res.clearCookie(LEGACY_DEVICE_COOKIE, { path: "/" });
    return;
  }
  res.cookie(LEGACY_DEVICE_COOKIE, token, { httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: maxAgeMs });
}
