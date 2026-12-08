/**
 * src/api/middleware/deviceRegistration.ts — tie each signed-in session to the
 * device it is on (business rule 212).
 *
 * WHY HERE AND NOT IN THE LOGIN HANDLER. The device is recognised by the
 * `polaris_device` cookie, and the SAML assertion arrives as a cross-site POST
 * from the IdP, which carries no `SameSite=Lax` cookie: registering inside
 * /azure/callback would see no cookie and call every SAML sign-in a new device.
 * The first authenticated request AFTER sign-in is same-site on every one of the
 * five auth paths (the page load's /auth/me, at the latest), so registering here
 * treats them all alike.
 *
 * Cost: one in-memory check per request. The database is touched once per
 * session (attach) and then once per DEVICE_TOUCH_MS (last seen). Bearer-token
 * callers have no session and are never devices. A failure fails OPEN — a
 * device table problem must not lock anyone out.
 */

import type { NextFunction, Request, Response } from "express";
import { readCookie } from "../../utils/loginRedirect.js";
import {
  DEVICE_COOKIE,
  DEVICE_COOKIE_MAX_AGE_MS,
  DEVICE_TOUCH_MS,
  attachSessionDevice,
  touchDevice,
} from "../../services/userDeviceService.js";
import { logger } from "../../utils/logger.js";

export async function registerSessionDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  const session = req.session;
  if (!session?.userId || req.apiToken) return next();
  try {
    const now = Date.now();
    if (session.deviceId) {
      if (now - (session.deviceSeenAt ?? 0) >= DEVICE_TOUCH_MS) {
        session.deviceSeenAt = now;
        void touchDevice(session.deviceId, req.ip);
      }
      return next();
    }
    const attached = await attachSessionDevice({
      userId: session.userId,
      username: session.username ?? session.userId,
      sessionId: req.sessionID,
      cookieToken: readCookie(req.get("cookie") ?? undefined, DEVICE_COOKIE),
      userAgent: req.get("user-agent"),
      ip: req.ip,
      authProvider: session.authProvider,
    });
    session.deviceId = attached.deviceId;
    session.deviceSeenAt = now;
    if (attached.mintedToken) {
      res.cookie(DEVICE_COOKIE, attached.mintedToken, {
        httpOnly: true,
        sameSite: "lax",
        // Never hard-require Secure: plain-HTTP lab installs must still work,
        // and req.secure is false behind a proxy that does not say otherwise.
        secure: req.secure,
        path: "/",
        maxAge: DEVICE_COOKIE_MAX_AGE_MS,
      });
    }
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "Could not register the session's device");
  }
  next();
}
