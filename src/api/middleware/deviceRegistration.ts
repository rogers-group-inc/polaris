/**
 * src/api/middleware/deviceRegistration.ts — tie each signed-in session to the
 * device it is on (business rule 212), and say whether that device is
 * registered (rule 212(b)).
 *
 * WHY HERE AND NOT IN THE LOGIN HANDLER. The device is recognised by the
 * device cookie, and the SAML assertion arrives as a cross-site POST from the
 * IdP, which carries no `SameSite=Lax` cookie: registering inside
 * /azure/callback would see no cookie and call every SAML sign-in a new device.
 * The first authenticated request AFTER sign-in is same-site on every one of the
 * five auth paths (the page load's /auth/me, at the latest), so resolving here
 * treats them all alike.
 *
 * WHAT IT DOES, per signed-in, non-bearer request:
 *   1. Read the device cookie (`__Host-polaris_device`, else the legacy name).
 *   2. Resolve it against THIS account's live devices — renewing the token
 *      when due (deviceGateService.resolveDevice) — and set `req.deviceState`.
 *   3. Gate OFF and nothing usable: register the browser as rule 212 always
 *      has (a new active device, `auth.device.new`). Gate ON: never create
 *      anything — a browser becomes a device only by asking.
 *   4. Record the device on the session (`sess.deviceId`), refresh last-seen
 *      once per DEVICE_TOUCH_MS.
 * An "active" answer is cached per (session, token) for ACTIVE_CACHE_MS, so the
 * database is not asked on every request.
 *
 * Failure: with the gate off it fails OPEN (a device-table problem must not
 * lock anyone out of an install that never asked for the gate); with the gate
 * on it fails CLOSED — the gate is deny-by-default.
 */

import type { NextFunction, Request, Response } from "express";
import { DEVICE_TOUCH_MS, attachSessionDevice, hashDeviceToken, isWellFormedDeviceToken, touchDevice } from "../../services/userDeviceService.js";
import { cachedActiveDevice, rememberActiveDevice, resolveDevice, type DeviceState } from "../../services/deviceGateService.js";
import { readDeviceToken, setDeviceCookie } from "../../utils/deviceCookie.js";
import { deviceGateConfig } from "../../utils/deviceGateConfig.js";
import { logger } from "../../utils/logger.js";

/**
 * Resolve the request's device, set the cookie when a token was minted or
 * renewed, and return the state. Also used by the protected-page gate in
 * app.ts, which runs outside the API router.
 */
export async function resolveSessionDevice(req: Request, res: Response): Promise<DeviceState> {
  const session = req.session;
  if (!session?.userId || req.apiToken) return "none";
  if (req.deviceState) return req.deviceState;
  const cfg = deviceGateConfig();
  const { token, legacy } = readDeviceToken(req.get("cookie") ?? undefined);
  const now = Date.now();
  const cacheKey = isWellFormedDeviceToken(token) ? `${req.sessionID}|${hashDeviceToken(token)}` : null;

  let state: DeviceState = "none";
  let deviceId: string | null = cacheKey ? cachedActiveDevice(cacheKey, now) : null;
  try {
    if (deviceId) {
      state = "active";
    } else {
      const resolved = await resolveDevice(session.userId, token, cfg);
      state = resolved.state;
      deviceId = resolved.deviceId;
      if (resolved.newToken) {
        setDeviceCookie(req, res, resolved.newToken, cfg.lifetimeMs, legacy);
      } else if (legacy && req.secure && token && state !== "none") {
        // Move a pre-212(b) browser onto the __Host- cookie, same token.
        setDeviceCookie(req, res, token, cfg.lifetimeMs, true);
      }
      if (state === "none" && !cfg.enabled) {
        const attached = await attachSessionDevice(
          {
            userId: session.userId,
            username: session.username ?? session.userId,
            sessionId: req.sessionID,
            cookieToken: token,
            userAgent: req.get("user-agent"),
            ip: req.ip,
            authProvider: session.authProvider,
          },
          cfg.lifetimeMs,
        );
        deviceId = attached.deviceId;
        state = attached.status === "pending" ? "pending" : "active";
        if (attached.mintedToken) setDeviceCookie(req, res, attached.mintedToken, cfg.lifetimeMs, legacy);
      }
      if (state === "active" && deviceId && cacheKey && !resolved.newToken) {
        rememberActiveDevice(cacheKey, deviceId, now);
      }
    }
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "Could not resolve the session's device");
    state = cfg.enabled ? "none" : "active";
  }

  if (deviceId && session.deviceId !== deviceId) {
    session.deviceId = deviceId;
    session.deviceSeenAt = now;
    void touchDevice(deviceId, req.ip);
  } else if (deviceId && now - (session.deviceSeenAt ?? 0) >= DEVICE_TOUCH_MS) {
    session.deviceSeenAt = now;
    void touchDevice(deviceId, req.ip);
  }
  req.deviceState = state;
  return state;
}

export async function registerSessionDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.session?.userId || req.apiToken) return next();
  await resolveSessionDevice(req, res);
  next();
}
