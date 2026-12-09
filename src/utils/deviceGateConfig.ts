/**
 * src/utils/deviceGateConfig.ts — the browser-registration gate's settings
 * (business rules 212(b) and 212(d)): their shape, defaults, validation, and
 * the environment overrides. Pure: the stored half (a Setting row edited in
 * Users › Settings › Browser Registration) is read by
 * services/deviceGateSettingsService.ts, which merges the two.
 *
 * WHICH WINS. A value set in the server's environment wins over the tab and is
 * reported as locked there, so an install can pin the gate ON where a stolen
 * web login can never reach it. To manage a value in the tab, delete its line
 * from .env and restart once. Self-registration and the per-person limit are
 * newer than the environment variables and have none: they live in the tab.
 *
 * The environment half is parsed once at boot (`validateRuntimeConfiguration`)
 * so a typo stops the process instead of silently running ungated.
 */

import { RFC1918_RANGES, isValidCidr, parseIpv4Range } from "./cidr.js";
import { isValidAllowlistEntry } from "./ipAllowlist.js";
import {
  SCOPE_CONDITION_MAX_DEPTH,
  SCOPE_CONDITION_MAX_RULES,
  networkFilterConditionSchema,
  scopeConditionStats,
  type ScopeConditionGroup,
} from "../services/notificationTypes/scopeConditions.js";

/** What the tab edits; stored as the `deviceGate` Setting. */
export interface DeviceGateSettings {
  /** Require Browser Registration. */
  enabled: boolean;
  /** Expire a registered browser not seen for this many days. */
  lifetimeDays: number;
  /** How long a replaced cookie is still accepted, in seconds. */
  graceSeconds: number;
  /** Most waiting requests one account may have open. */
  pendingMax: number;
  /** Enrollment codes and emailed codes last this many minutes. */
  enrollCodeMinutes: number;
  /** Most registered (active) browsers one account may have. */
  maxActive: number;
  /** Self-Registration: a browser registers itself with a code emailed to the account. */
  selfRegistration: boolean;
  /** Auto-Registration: a browser that signs in from an internal address is registered on the spot. */
  autoRegister: {
    enabled: boolean;
    /**
     * "rfc1918" = the three private IPv4 ranges; "discovered" = the networks in
     * IP management (all, or those `networkFilter` selects); "custom" = `cidrs`.
     */
    scope: AutoRegisterScope;
    /** Custom only: CIDRs, single addresses and IPv4 ranges ("a-b"). */
    cidrs: string[];
    /** Discovered only: "Which networks?"; null = every discovered network. */
    networkFilter: ScopeConditionGroup | null;
  };
  /** Who may approve their own browser: nobody, administrators, or any approver. */
  selfApproval: SelfApproval;
}

export const AUTO_REGISTER_SCOPES = ["rfc1918", "discovered", "custom"] as const;
type AutoRegisterScope = (typeof AUTO_REGISTER_SCOPES)[number];

/** "off" (default) = an approver's own browser needs another approver. */
export const SELF_APPROVAL_VALUES = ["off", "admins", "approvers"] as const;
export type SelfApproval = (typeof SELF_APPROVAL_VALUES)[number];

export const DEVICE_GATE_DEFAULTS: DeviceGateSettings = {
  enabled: false,
  lifetimeDays: 30,
  graceSeconds: 600,
  pendingMax: 3,
  enrollCodeMinutes: 15,
  maxActive: 5,
  selfRegistration: false,
  autoRegister: { enabled: false, scope: "rfc1918", cidrs: [], networkFilter: null },
  selfApproval: "off",
};

/** Inclusive bounds, shared by the env parser, the stored parser and the API schema. */
export const DEVICE_GATE_LIMITS = {
  lifetimeDays: [1, 400],
  graceSeconds: [30, 86_400],
  pendingMax: [1, 50],
  enrollCodeMinutes: [1, 1440],
  maxActive: [1, 100],
} as const;

/** The most custom ranges Auto-Registration keeps. */
export const MAX_AUTO_REGISTER_CIDRS = 200;

/** Setting fields an environment variable can pin, and the variable. */
export const DEVICE_GATE_ENV_VARS = {
  enabled: "POLARIS_DEVICE_GATE",
  lifetimeDays: "POLARIS_DEVICE_TOKEN_LIFETIME_DAYS",
  graceSeconds: "POLARIS_DEVICE_TOKEN_GRACE_SECONDS",
  pendingMax: "POLARIS_DEVICE_PENDING_MAX",
  enrollCodeMinutes: "POLARIS_DEVICE_ENROLL_CODE_MINUTES",
  autoRegister: "POLARIS_DEVICE_GATE_AUTO_REGISTER",
} as const;
export type LockableField = keyof typeof DEVICE_GATE_ENV_VARS;

/** Retired names. Their meaning changed (exempt → register), so they are ignored, with a boot warning. */
const RETIRED_DEVICE_GATE_ENV_VARS = ["POLARIS_DEVICE_GATE_INTERNAL_EXEMPT", "POLARIS_DEVICE_GATE_INTERNAL_CIDRS"] as const;

/** The effective settings, in the units the code uses. */
export interface DeviceGateConfig {
  enabled: boolean;
  lifetimeMs: number;
  graceMs: number;
  pendingMax: number;
  enrollCodeMs: number;
  maxActive: number;
  selfRegistration: boolean;
  autoRegister: boolean;
  autoRegisterScope: AutoRegisterScope;
  /** rfc1918 / custom: the entries Auto-Registration matches (RFC 1918 expanded, or the custom list). */
  autoRegisterCidrs: string[];
  /** discovered: which networks; null = all. */
  autoRegisterNetworkFilter: ScopeConditionGroup | null;
  selfApproval: SelfApproval;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function onOff(name: string, raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === "off" || v === "false" || v === "0" || v === "no") return false;
  if (v === "on" || v === "true" || v === "1" || v === "yes") return true;
  throw new Error(`${name} must be "on" or "off", got "${raw}"`);
}

function boundedInt(name: string, raw: string, [min, max]: readonly [number, number]): number {
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return n;
}

/** A CIDR (or range) that covers every address: Auto-Registration would register the internet. */
export function coversEverything(entry: string): boolean {
  const e = entry.trim();
  const range = e.includes("-") ? parseIpv4Range(e) : null;
  if (range) return range.first === "0.0.0.0" && range.last === "255.255.255.255";
  const prefix = e.split("/")[1];
  return prefix !== undefined && Number(prefix) === 0;
}

/** Check one custom entry (CIDR, address or IPv4 range). Returns the problem, or null when it is usable. */
export function autoRegisterCidrProblem(entry: string): string | null {
  const e = entry.trim();
  if (!e) return "is empty";
  const isRange = e.includes("-") && parseIpv4Range(e) !== null;
  if (!isRange && !isValidAllowlistEntry(e) && !isValidCidr(e)) {
    return "is not a CIDR (10.20.0.0/16), an address (10.20.4.17) or a range (10.20.4.10-10.20.4.50)";
  }
  if (coversEverything(e)) return "covers every address, which would register every browser on the internet";
  return null;
}

/**
 * A stored or submitted "Which networks?" tree, checked: the network-filter
 * schema plus the depth and rule caps. Returns the problem, or null.
 */
export function networkFilterProblem(raw: unknown): string | null {
  const parsed = networkFilterConditionSchema.safeParse(raw);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? "is not a valid condition";
  const { depth, rules } = scopeConditionStats(parsed.data);
  if (depth > SCOPE_CONDITION_MAX_DEPTH) return `nests deeper than ${SCOPE_CONDITION_MAX_DEPTH} groups`;
  if (rules > SCOPE_CONDITION_MAX_RULES) return `has more than ${SCOPE_CONDITION_MAX_RULES} conditions`;
  if (rules === 0) return "has no conditions";
  return null;
}

export interface DeviceGateEnv {
  /** The values the environment sets. */
  overrides: Partial<DeviceGateSettings>;
  /** The fields those values lock in the tab. */
  locked: LockableField[];
  /** Retired variables that are set (ignored). */
  retired: string[];
}

/** Parse the environment's overrides. Throws on an invalid value. */
export function parseDeviceGateEnv(env: NodeJS.ProcessEnv): DeviceGateEnv {
  const overrides: Partial<DeviceGateSettings> = {};
  const locked: LockableField[] = [];
  const set = (name: string): string | null => {
    const v = env[name];
    return v === undefined || v.trim() === "" ? null : v;
  };

  const gate = set(DEVICE_GATE_ENV_VARS.enabled);
  if (gate !== null) {
    overrides.enabled = onOff(DEVICE_GATE_ENV_VARS.enabled, gate);
    locked.push("enabled");
  }
  for (const field of ["lifetimeDays", "graceSeconds", "pendingMax", "enrollCodeMinutes"] as const) {
    const name = DEVICE_GATE_ENV_VARS[field];
    const raw = set(name);
    if (raw !== null) {
      overrides[field] = boundedInt(name, raw, DEVICE_GATE_LIMITS[field]);
      locked.push(field);
    }
  }

  const auto = set(DEVICE_GATE_ENV_VARS.autoRegister);
  const autoCidrs = set("POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS");
  if (auto !== null || autoCidrs !== null) {
    const enabled = auto !== null ? onOff(DEVICE_GATE_ENV_VARS.autoRegister, auto) : false;
    let scope: AutoRegisterScope = "rfc1918";
    let cidrs: string[] = [];
    const word = autoCidrs?.trim().toLowerCase();
    if (word === "discovered") {
      scope = "discovered";
    } else if (autoCidrs !== null && word !== "rfc1918") {
      scope = "custom";
      cidrs = autoCidrs.split(",").map((s) => s.trim()).filter(Boolean);
      for (const c of cidrs) {
        const problem = autoRegisterCidrProblem(c);
        if (problem) throw new Error(`POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS: "${c}" ${problem}`);
      }
      if (enabled && cidrs.length === 0) throw new Error("POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS lists no ranges");
    }
    overrides.autoRegister = { enabled, scope, cidrs, networkFilter: null };
    locked.push("autoRegister");
  }

  const retired = RETIRED_DEVICE_GATE_ENV_VARS.filter((n) => set(n) !== null);
  return { overrides, locked, retired };
}

function intOr(raw: unknown, fallback: number, [min, max]: readonly [number, number]): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= min && raw <= max ? raw : fallback;
}

/** The stored Setting, defaults filled and anything out of range dropped. Never throws. */
export function parseStoredDeviceGateSettings(raw: unknown): DeviceGateSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const a = r.autoRegister && typeof r.autoRegister === "object" ? (r.autoRegister as Record<string, unknown>) : {};
  const cidrs = Array.isArray(a.cidrs)
    ? a.cidrs.filter((c): c is string => typeof c === "string" && autoRegisterCidrProblem(c) === null).slice(0, MAX_AUTO_REGISTER_CIDRS)
    : [];
  const scope: AutoRegisterScope = (AUTO_REGISTER_SCOPES as readonly unknown[]).includes(a.scope) ? (a.scope as AutoRegisterScope) : "rfc1918";
  // An unreadable filter must never widen to "every network": it selects none.
  const networkFilter = a.networkFilter == null
    ? null
    : networkFilterProblem(a.networkFilter) === null
      ? (networkFilterConditionSchema.parse(a.networkFilter) as ScopeConditionGroup)
      : NO_NETWORKS;
  return {
    enabled: r.enabled === true,
    lifetimeDays: intOr(r.lifetimeDays, DEVICE_GATE_DEFAULTS.lifetimeDays, DEVICE_GATE_LIMITS.lifetimeDays),
    graceSeconds: intOr(r.graceSeconds, DEVICE_GATE_DEFAULTS.graceSeconds, DEVICE_GATE_LIMITS.graceSeconds),
    pendingMax: intOr(r.pendingMax, DEVICE_GATE_DEFAULTS.pendingMax, DEVICE_GATE_LIMITS.pendingMax),
    enrollCodeMinutes: intOr(r.enrollCodeMinutes, DEVICE_GATE_DEFAULTS.enrollCodeMinutes, DEVICE_GATE_LIMITS.enrollCodeMinutes),
    maxActive: intOr(r.maxActive, DEVICE_GATE_DEFAULTS.maxActive, DEVICE_GATE_LIMITS.maxActive),
    selfRegistration: r.selfRegistration === true,
    autoRegister: { enabled: a.enabled === true, scope, cidrs, networkFilter },
    selfApproval: (SELF_APPROVAL_VALUES as readonly unknown[]).includes(r.selfApproval) ? (r.selfApproval as SelfApproval) : "off",
  };
}

/** A filter that selects nothing: what a corrupt stored filter reads as. */
const NO_NETWORKS: ScopeConditionGroup = { op: "or", children: [] };

/** Stored settings with the environment's values laid over them. */
export function mergeDeviceGateSettings(stored: DeviceGateSettings, env: Pick<DeviceGateEnv, "overrides">): DeviceGateSettings {
  return { ...stored, ...env.overrides, autoRegister: env.overrides.autoRegister ?? stored.autoRegister };
}

/** The typed ranges Auto-Registration matches (none for "discovered", which reads IP management). */
export function autoRegisterRanges(a: DeviceGateSettings["autoRegister"]): string[] {
  if (a.scope === "custom") return a.cidrs;
  if (a.scope === "discovered") return [];
  return [...RFC1918_RANGES];
}

/** Settings → the effective config the code reads. */
export function toDeviceGateConfig(s: DeviceGateSettings): DeviceGateConfig {
  const ranges = autoRegisterRanges(s.autoRegister);
  return {
    enabled: s.enabled,
    lifetimeMs: s.lifetimeDays * DAY_MS,
    graceMs: s.graceSeconds * 1000,
    pendingMax: s.pendingMax,
    enrollCodeMs: s.enrollCodeMinutes * 60 * 1000,
    maxActive: s.maxActive,
    selfRegistration: s.selfRegistration,
    // A custom scope with no ranges registers nobody.
    autoRegister: s.autoRegister.enabled && (s.autoRegister.scope === "discovered" || ranges.length > 0),
    autoRegisterScope: s.autoRegister.scope,
    autoRegisterCidrs: ranges,
    autoRegisterNetworkFilter: s.autoRegister.scope === "discovered" ? s.autoRegister.networkFilter : null,
    selfApproval: s.selfApproval,
  };
}

let envCache: DeviceGateEnv | null = null;

/** The process's environment overrides (parsed once). */
export function deviceGateEnv(): DeviceGateEnv {
  if (!envCache) envCache = parseDeviceGateEnv(process.env);
  return envCache;
}

/** Tests only. */
export function resetDeviceGateEnvForTests(): void {
  envCache = null;
}
