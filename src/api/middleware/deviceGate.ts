/**
 * src/api/middleware/deviceGate.ts — the registered-device gate (business rule
 * 212(b)). Mounted on the API router directly after `registerSessionDevice`,
 * ahead of every route, so no route can skip it.
 *
 * With POLARIS_DEVICE_GATE=on, a SIGNED-IN SESSION may do nothing and see no
 * data unless the browser it is on is an active, unexpired device registered
 * to that account. Deny by default: only ALLOWED below works without one.
 *
 * Every refusal is the same `403 { code: "device_not_registered" }` — missing,
 * unknown, pending, revoked, expired and another account's device are not told
 * apart, so the answer reveals nothing about which tokens exist.
 *
 * Not gated (they are not browser sessions, and each has its own credential):
 * bearer API tokens, agent bearers and the agent WebSocket, HA enroll, the
 * script-run pass, /health and /metrics, and the Dash wallboard.
 *
 * HTTPS. The device cookie is `__Host-` and so only exists over HTTPS as
 * Express sees it (TRUST_PROXY / X-Forwarded-Proto). A request Express
 * believes is plain HTTP is refused like any other, and the server logs once
 * — the usual cause is a proxy whose protocol header Polaris does not trust,
 * which would otherwise look like every browser losing its registration.
 *
 * INTERNAL EXEMPTION (off by default). `req.ip` behind a proxy comes from
 * X-Forwarded-For, and Entra App Proxy delivers PUBLIC users from an internal
 * connector address, so "internal" cannot be proven from the address alone.
 * When an operator turns it on, an App Proxy session, or a request from the
 * App Proxy's trusted source addresses, is still never exempt.
 */

import type { NextFunction, Request, Response } from "express";
import { deviceGateConfig } from "../../utils/deviceGateConfig.js";
import { ipMatchesAllowlist } from "../../utils/ipAllowlist.js";
import { isTrustedEntraProxySource } from "../../services/entraProxyAuthService.js";
import { logger } from "../../utils/logger.js";
import { resolveSessionDevice } from "./deviceRegistration.js";

export const DEVICE_NOT_REGISTERED = "device_not_registered";

/**
 * What a signed-in browser may reach with no registered device, as
 * `METHOD path` relative to /api/v1. Signing in (every provider, every step),
 * signing out, the device status, asking for registration, redeeming a code,
 * and the branding the device screen is drawn with. A GET entry also admits
 * HEAD.
 */
export const DEVICE_GATE_ALLOWED: ReadonlySet<string> = new Set([
  // Sign-in, every provider and step (a second account may sign in here).
  "POST /auth/login",
  "POST /auth/login/totp",
  "POST /auth/login/passkey/options",
  "POST /auth/login/passkey",
  "POST /auth/login/password-change",
  "GET /auth/passkeys/config",
  "POST /auth/passkeys/login/options",
  "POST /auth/passkeys/login",
  "GET /auth/password-policy",
  "GET /auth/azure/config",
  "GET /auth/azure/login",
  "POST /auth/azure/callback",
  "GET /auth/oidc/config",
  "GET /auth/oidc/login",
  "GET /auth/oidc/callback",
  "GET /auth/entra-proxy/config",
  "GET /auth/entra-proxy/login",
  // Sign-out.
  "POST /auth/logout",
  "POST /auth/azure/logout",
  // The device screen.
  "GET /auth/device",
  "POST /auth/device/request",
  "POST /auth/device/enroll",
  "GET /server-settings/branding",
  "GET /server-settings/branding/logo-accent.png",
]);

function isDeviceGateAllowed(method: string, path: string): boolean {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return DEVICE_GATE_ALLOWED.has(`${m} ${path}`);
}

let warnedInsecure = false;

/**
 * True when the gate lets this request through. Shared by the API middleware
 * and the protected-page gate in app.ts.
 */
export async function deviceGatePasses(req: Request, res: Response): Promise<boolean> {
  const cfg = deviceGateConfig();
  if (!cfg.enabled) return true;
  if (!req.session?.userId || req.apiToken) return true; // not a browser session; requireAuth decides
  if (!req.secure) {
    if (!warnedInsecure) {
      warnedInsecure = true;
      logger.warn(
        "[Device gate] Refusing a signed-in request that arrived over plain HTTP as Polaris sees it. "
          + "The device cookie needs HTTPS: serve Polaris over HTTPS, or set TRUST_PROXY so the proxy's "
          + "X-Forwarded-Proto is believed. Until then every browser is refused.",
      );
    }
    return false;
  }
  if (cfg.internalExempt && (await isExemptInternal(req, cfg.internalCidrs))) return true;
  const state = await resolveSessionDevice(req, res);
  return state === "active";
}

async function isExemptInternal(req: Request, cidrs: string[]): Promise<boolean> {
  if (req.session?.authProvider === "entra-proxy") return false;
  try {
    if (await isTrustedEntraProxySource(req.ip)) return false;
  } catch {
    return false;
  }
  return ipMatchesAllowlist(req.ip, cidrs);
}

export async function requireRegisteredDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (isDeviceGateAllowed(req.method, req.path)) return next();
    if (await deviceGatePasses(req, res)) return next();
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "Device gate check failed; refusing");
  }
  res.status(403).json({ error: "This device is not registered.", code: DEVICE_NOT_REGISTERED });
}
