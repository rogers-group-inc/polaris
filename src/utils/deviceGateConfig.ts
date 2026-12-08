/**
 * src/utils/deviceGateConfig.ts — the registered-device gate's settings
 * (business rule 212(b)), read from the environment.
 *
 * Environment, not Server Settings, on purpose: switching the gate off must
 * need the host, so a stolen web login can never turn it off. Every value has
 * a default; only `POLARIS_DEVICE_GATE=on` turns the gate on, so an install
 * that never sets it behaves exactly as before (rule 212 alone).
 *
 * Read once and cached; `validateRuntimeConfiguration` parses it at boot so a
 * typo stops the process instead of silently running ungated.
 */

import { isValidAllowlistEntry } from "./ipAllowlist.js";

export interface DeviceGateConfig {
  /** `POLARIS_DEVICE_GATE=on`. Off by default. */
  enabled: boolean;
  /** Device token lifetime. `POLARIS_DEVICE_TOKEN_LIFETIME_DAYS`, default 90. */
  lifetimeMs: number;
  /** How long a replaced token is still accepted. `POLARIS_DEVICE_TOKEN_GRACE_SECONDS`, default 600. */
  graceMs: number;
  /** Most pending requests one account may have open. `POLARIS_DEVICE_PENDING_MAX`, default 3. */
  pendingMax: number;
  /** Enrollment code lifetime. `POLARIS_DEVICE_ENROLL_CODE_MINUTES`, default 15. */
  enrollCodeMs: number;
  /**
   * `POLARIS_DEVICE_GATE_INTERNAL_EXEMPT=on` exempts requests from
   * `internalCidrs`. Off by default: `req.ip` behind a proxy comes from
   * X-Forwarded-For, and Entra App Proxy delivers PUBLIC users from an
   * internal connector address, so this is only safe once IT has confirmed how
   * the front end sets the header. Even when on, an App Proxy session is never
   * exempt.
   */
  internalExempt: boolean;
  /** `POLARIS_DEVICE_GATE_INTERNAL_CIDRS`, comma-separated. Required when exempt is on. */
  internalCidrs: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

function onOff(name: string, raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "off" || v === "false" || v === "0" || v === "no") return false;
  if (v === "on" || v === "true" || v === "1" || v === "yes") return true;
  throw new Error(`${name} must be "on" or "off", got "${raw}"`);
}

function positiveInt(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return n;
}

/** Parse the gate settings from an environment. Throws on an invalid value. */
export function parseDeviceGateConfig(env: NodeJS.ProcessEnv): DeviceGateConfig {
  const enabled = onOff("POLARIS_DEVICE_GATE", env.POLARIS_DEVICE_GATE);
  const lifetimeDays = positiveInt("POLARIS_DEVICE_TOKEN_LIFETIME_DAYS", env.POLARIS_DEVICE_TOKEN_LIFETIME_DAYS, 90, 1, 400);
  const graceSeconds = positiveInt("POLARIS_DEVICE_TOKEN_GRACE_SECONDS", env.POLARIS_DEVICE_TOKEN_GRACE_SECONDS, 600, 30, 86_400);
  const pendingMax = positiveInt("POLARIS_DEVICE_PENDING_MAX", env.POLARIS_DEVICE_PENDING_MAX, 3, 1, 50);
  const codeMinutes = positiveInt("POLARIS_DEVICE_ENROLL_CODE_MINUTES", env.POLARIS_DEVICE_ENROLL_CODE_MINUTES, 15, 1, 1440);
  const internalExempt = onOff("POLARIS_DEVICE_GATE_INTERNAL_EXEMPT", env.POLARIS_DEVICE_GATE_INTERNAL_EXEMPT);
  const internalCidrs = (env.POLARIS_DEVICE_GATE_INTERNAL_CIDRS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const c of internalCidrs) {
    if (!isValidAllowlistEntry(c)) throw new Error(`POLARIS_DEVICE_GATE_INTERNAL_CIDRS has an invalid entry: "${c}"`);
  }
  if (internalExempt && internalCidrs.length === 0) {
    throw new Error("POLARIS_DEVICE_GATE_INTERNAL_EXEMPT=on needs POLARIS_DEVICE_GATE_INTERNAL_CIDRS (comma-separated addresses or CIDRs)");
  }
  return {
    enabled,
    lifetimeMs: lifetimeDays * DAY_MS,
    graceMs: graceSeconds * 1000,
    pendingMax,
    enrollCodeMs: codeMinutes * 60 * 1000,
    internalExempt,
    internalCidrs,
  };
}

let cached: DeviceGateConfig | null = null;

/** The process's gate settings (parsed once). */
export function deviceGateConfig(): DeviceGateConfig {
  if (!cached) cached = parseDeviceGateConfig(process.env);
  return cached;
}
