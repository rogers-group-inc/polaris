/**
 * src/services/deviceGateSettingsService.ts — the browser-registration gate's
 * settings as the app reads and edits them (business rule 212(d)).
 *
 * Stored as the `deviceGate` Setting, edited in Users › Settings › Browser
 * Registration by administrators only, with the environment's values laid over
 * it (utils/deviceGateConfig.ts: a value set in .env wins and is locked).
 *
 * SAVING. Two guards beyond validation:
 *   - Turning the gate ON is refused unless the browser the administrator is
 *     using is itself registered and at least one approver has a registered
 *     browser — otherwise nobody could approve anything from the web.
 *   - A WEAKENING change (gate off, Self-Registration on, Auto-Registration on
 *     or wider, a longer expiry, a higher per-person limit, self-approval
 *     allowed to more people) writes a warning Event and emails every
 *     approver, naming who made it.
 *
 * READING. deviceGateConfig() is on every API request (the gate), so the
 * stored half is cached for a few seconds. If the settings row cannot be read
 * the last good value is used; with none, the gate stays as the environment
 * sets it and otherwise ON — the gate fails closed.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import {
  DEVICE_GATE_DEFAULTS,
  DEVICE_GATE_ENV_VARS,
  DEVICE_GATE_LIMITS,
  MAX_AUTO_REGISTER_CIDRS,
  autoRegisterCidrProblem,
  autoRegisterRanges,
  deviceGateEnv,
  networkFilterProblem,
  mergeDeviceGateSettings,
  parseStoredDeviceGateSettings,
  toDeviceGateConfig,
  type DeviceGateConfig,
  type DeviceGateSettings,
  type LockableField,
  type SelfApproval,
} from "../utils/deviceGateConfig.js";
import { normalizeCidr } from "../utils/cidr.js";
import { entrySpan } from "../utils/networkFilter.js";
import type { ScopeConditionGroup } from "./notificationTypes/scopeConditions.js";
import type { GateChange } from "../utils/deviceRegistrationEmail.js";
import { createSettingStore } from "./settingsStore.js";
import { logEvent } from "./eventLogService.js";

const DEVICE_GATE_SETTING_KEY = "deviceGate";

const store = createSettingStore<DeviceGateSettings>({
  key: DEVICE_GATE_SETTING_KEY,
  ttlMs: 10_000,
  parse: parseStoredDeviceGateSettings,
});

let lastGood: DeviceGateSettings | null = null;

async function storedSettings(): Promise<DeviceGateSettings> {
  try {
    const s = await store.get();
    lastGood = s;
    return s;
  } catch {
    if (lastGood) return lastGood;
    // Fail closed: unread settings never turn the gate off.
    return { ...DEVICE_GATE_DEFAULTS, enabled: true };
  }
}

/** The effective settings: stored, with the environment's values over them. */
async function deviceGateSettings(): Promise<DeviceGateSettings> {
  return mergeDeviceGateSettings(await storedSettings(), deviceGateEnv());
}

/**
 * `s` with every field the .env sets put back to its default. The tab never
 * stores a value for such a field, so deleting its .env line returns that
 * setting to its default (the gate: off) rather than reviving a value saved
 * here before the .env took it over. Pure.
 */
export function withEnvFieldsDefaulted(s: DeviceGateSettings, locked: readonly LockableField[]): DeviceGateSettings {
  const out: DeviceGateSettings = { ...s, autoRegister: { ...s.autoRegister, cidrs: [...s.autoRegister.cidrs] } };
  for (const field of locked) {
    (out as unknown as Record<string, unknown>)[field] = field === "autoRegister"
      ? { ...DEVICE_GATE_DEFAULTS.autoRegister, cidrs: [] }
      : DEVICE_GATE_DEFAULTS[field];
  }
  return out;
}

/**
 * Boot (web role): clear any value stored for a field the .env now sets, so
 * a row saved before the .env line was added cannot come back when the line
 * is removed. Writes only when something changes; an unreadable row is left
 * alone (never replaced by the fail-closed fallback). Returns the fields reset.
 */
export async function resetEnvLockedStoredFields(): Promise<LockableField[]> {
  const env = deviceGateEnv();
  if (!env.locked.length) return [];
  let stored: DeviceGateSettings;
  try {
    stored = await store.get();
  } catch {
    return [];
  }
  const next = withEnvFieldsDefaulted(stored, env.locked);
  const changed = env.locked.filter((f) => JSON.stringify(next[f]) !== JSON.stringify(stored[f]));
  if (!changed.length) return [];
  await store.save(next);
  lastGood = next;
  return changed;
}

/** The effective config, in the units the gate code uses. */
export async function deviceGateConfig(): Promise<DeviceGateConfig> {
  return toDeviceGateConfig(await deviceGateSettings());
}

export interface DeviceGateSettingsView {
  settings: DeviceGateSettings;
  /** Fields the environment pins, with the variable that does. */
  locked: Array<{ field: LockableField; envVar: string }>;
  /** Retired variables still set (ignored). */
  retired: string[];
  limits: typeof DEVICE_GATE_LIMITS;
}

export async function getDeviceGateSettingsView(): Promise<DeviceGateSettingsView> {
  const env = deviceGateEnv();
  return {
    settings: await deviceGateSettings(),
    locked: env.locked.map((field) => ({ field, envVar: DEVICE_GATE_ENV_VARS[field] })),
    retired: env.retired,
    limits: DEVICE_GATE_LIMITS,
  };
}

// ─── Weakening ───────────────────────────────────────────────────────────────

function rangesLabel(a: DeviceGateSettings["autoRegister"]): string {
  if (!a.enabled) return "Off";
  if (a.scope === "rfc1918") return "Private ranges (RFC 1918)";
  if (a.scope === "discovered") return a.networkFilter ? "Discovered networks (filtered)" : "All discovered networks";
  return a.cidrs.length ? a.cidrs.join(", ") : "Custom (no ranges)";
}

/**
 * Is every entry of `after` inside the union of `before`'s? Entries are CIDRs,
 * single addresses or IPv4 ranges; IPv6 entries compare by exact network only.
 */
export function rangesWithin(after: readonly string[], before: readonly string[]): boolean {
  const spans = before.map(entrySpan).filter((x): x is { lo: number; hi: number } => !!x).sort((a, b) => a.lo - b.lo);
  const merged: { lo: number; hi: number }[] = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp.lo <= last.hi + 1) last.hi = Math.max(last.hi, sp.hi);
    else merged.push({ ...sp });
  }
  const v6Before = new Set(before.filter((b) => !entrySpan(b)).map(safeNormalize));
  return after.every((a) => {
    const sp = entrySpan(a);
    if (!sp) return v6Before.has(safeNormalize(a));
    return merged.some((m) => sp.lo >= m.lo && sp.hi <= m.hi);
  });
}

function safeNormalize(c: string): string {
  const withPrefix = c.includes("/") ? c : c.includes(":") ? `${c}/128` : `${c}/32`;
  try {
    return normalizeCidr(withPrefix);
  } catch {
    return withPrefix;
  }
}

const SELF_APPROVAL_RANK: Record<SelfApproval, number> = { off: 0, admins: 1, approvers: 2 };
const SELF_APPROVAL_LABELS: Record<SelfApproval, string> = { off: "Nobody", admins: "Administrators", approvers: "Any approver" };

/**
 * The networks each side's "Discovered networks" scope selects today (CIDRs),
 * looked up by the caller so weakeningChanges stays pure. Absent = unknown,
 * read as "selects nothing" before and "wider" after.
 */
export interface DiscoveredSelections {
  before?: string[];
  after?: string[];
}

function sameFilter(a: ScopeConditionGroup | null, b: ScopeConditionGroup | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Did Auto-Registration get wider? */
function autoRegisterWider(
  ba: DeviceGateSettings["autoRegister"],
  aa: DeviceGateSettings["autoRegister"],
  sel: DiscoveredSelections,
): boolean {
  if (!aa.enabled) return false;
  if (!ba.enabled) return true;
  if (aa.scope === "discovered") {
    // Following IP management is wider than any fixed list: networks added
    // later count without anyone saving again.
    if (ba.scope !== "discovered") return true;
    if (sameFilter(ba.networkFilter, aa.networkFilter)) return false;
    if (aa.networkFilter === null) return true;
    if (!sel.after) return true;
    return !rangesWithin(sel.after, sel.before ?? []);
  }
  const before = ba.scope === "discovered" ? (sel.before ?? []) : autoRegisterRanges(ba);
  return !rangesWithin(autoRegisterRanges(aa), before);
}

/**
 * The changes from `before` to `after` that make the gate weaker. Pure.
 * Shortening the expiry, lowering a limit and removing ranges are not.
 */
export function weakeningChanges(before: DeviceGateSettings, after: DeviceGateSettings, discovered: DiscoveredSelections = {}): GateChange[] {
  const out: GateChange[] = [];
  if (before.enabled && !after.enabled) out.push({ label: "Require Browser Registration", from: "On", to: "Off" });
  if (!before.selfRegistration && after.selfRegistration) out.push({ label: "Self-Registration", from: "Off", to: "On" });
  const ba = before.autoRegister;
  const aa = after.autoRegister;
  if (autoRegisterWider(ba, aa, discovered)) {
    const same = rangesLabel(ba) === rangesLabel(aa);
    out.push({ label: "Auto-Registration", from: same ? `${rangesLabel(ba)} (before)` : rangesLabel(ba), to: rangesLabel(aa) });
  }
  if (SELF_APPROVAL_RANK[after.selfApproval] > SELF_APPROVAL_RANK[before.selfApproval]) {
    out.push({
      label: "Approving their own browsers",
      from: SELF_APPROVAL_LABELS[before.selfApproval],
      to: SELF_APPROVAL_LABELS[after.selfApproval],
    });
  }
  if (after.lifetimeDays > before.lifetimeDays) {
    out.push({ label: "Expire a browser not seen for", from: `${before.lifetimeDays} days`, to: `${after.lifetimeDays} days` });
  }
  if (after.maxActive > before.maxActive) {
    out.push({ label: "Registered browsers per person", from: String(before.maxActive), to: String(after.maxActive) });
  }
  return out;
}

// ─── Saving ──────────────────────────────────────────────────────────────────

export interface GateSaveContext {
  actor: string;
  userId: string | undefined;
  /** The browser the administrator is using (session device), if any. */
  sessionDeviceId: string | undefined;
  ip: string | undefined;
}

export interface GateEnableChecks {
  ok: boolean;
  thisBrowserRegistered: boolean;
  approvers: number;
  approversWithBrowser: number;
}

/** 409: turning the gate on now could lock everyone out. Carries why. */
export class GateEnableRefused extends AppError {
  readonly code = "gate_enable_refused";
  constructor(readonly checks: GateEnableChecks) {
    super(409, "Require Browser Registration was not turned on: the browser you are using must be registered, and at least one approver must have a registered browser.");
  }
}

/** 409: the save weakens the gate and was not confirmed. Carries the changes. */
export class WeakenNeedsConfirm extends AppError {
  readonly code = "confirm_weaken";
  constructor(readonly changes: GateChange[]) {
    super(409, "This change makes browser registration weaker. Confirm it to save; every approver will be emailed.");
  }
}

/** Would turning the gate on now lock everyone out? */
export async function gateEnableChecks(ctx: Pick<GateSaveContext, "userId" | "sessionDeviceId">): Promise<GateEnableChecks> {
  const { resolveDeviceApprovers } = await import("./deviceApproverService.js");
  const now = new Date();
  const [mine, approvers] = await Promise.all([
    ctx.sessionDeviceId && ctx.userId
      ? prisma.userDevice.count({ where: { id: ctx.sessionDeviceId, userId: ctx.userId, status: "active", expiresAt: { gt: now } } })
      : Promise.resolve(0),
    resolveDeviceApprovers(),
  ]);
  const withBrowser = approvers.length
    ? await prisma.user.count({
        where: { id: { in: approvers.map((u) => u.id) }, devices: { some: { status: "active", expiresAt: { gt: now } } } },
      })
    : 0;
  const thisBrowserRegistered = mine > 0;
  return { ok: thisBrowserRegistered && withBrowser > 0, thisBrowserRegistered, approvers: approvers.length, approversWithBrowser: withBrowser };
}

/** Validate an edit into stored settings. Throws AppError(400) on a bad value. */
export function validateDeviceGateInput(input: DeviceGateSettings): DeviceGateSettings {
  const a = input.autoRegister;
  const cidrs: string[] = [];
  const seen = new Set<string>();
  // Only Custom keeps typed ranges and only Discovered keeps a filter: what was
  // tried under another choice is dropped, never stored unseen (a list left
  // over from Custom once refused a Private-ranges save against the cap).
  for (const raw of a.scope === "custom" ? a.cidrs : []) {
    const c = raw.trim();
    if (!c) continue;
    const problem = autoRegisterCidrProblem(c);
    if (problem) throw new AppError(400, `Auto-Registration: "${c}" ${problem}.`);
    const key = c.includes("-") ? c.replace(/\s+/g, "") : safeNormalize(c);
    if (seen.has(key)) continue;
    seen.add(key);
    cidrs.push(c);
  }
  if (cidrs.length > MAX_AUTO_REGISTER_CIDRS) throw new AppError(400, `Auto-Registration keeps at most ${MAX_AUTO_REGISTER_CIDRS} ranges.`);
  if (a.enabled && a.scope === "custom" && cidrs.length === 0) {
    throw new AppError(400, "Auto-Registration is on with Custom ranges, but no range is listed. Add one, or choose another option.");
  }
  let networkFilter: ScopeConditionGroup | null = null;
  if (a.scope === "discovered" && a.networkFilter) {
    const problem = networkFilterProblem(a.networkFilter);
    if (problem) throw new AppError(400, `Auto-Registration: "Which networks?" ${problem}.`);
    networkFilter = a.networkFilter;
  }
  return { ...input, autoRegister: { enabled: a.enabled, scope: a.scope, cidrs, networkFilter } };
}

/**
 * Save the tab. Locked fields keep the environment's value whatever is sent.
 * Returns the view and any weakening changes (already emailed and logged).
 */
export async function saveDeviceGateSettings(
  input: DeviceGateSettings,
  ctx: GateSaveContext,
  opts: { confirmed?: boolean } = {},
): Promise<{ view: DeviceGateSettingsView; weakened: GateChange[] }> {
  const env = deviceGateEnv();
  const before = await deviceGateSettings();
  const valid = validateDeviceGateInput(input);
  // The stored row keeps what the tab sent for unlocked fields, and the
  // DEFAULT for every field the .env sets: deleting the .env line then puts
  // that setting back to its default (the gate: off), never to a value
  // somebody stored here earlier.
  const nextStored = withEnvFieldsDefaulted(valid, env.locked);
  const after = mergeDeviceGateSettings(nextStored, env);

  if (!before.enabled && after.enabled) {
    const checks = await gateEnableChecks(ctx);
    if (!checks.ok) throw new GateEnableRefused(checks);
  }
  const weakened = weakeningChanges(before, after, await discoveredSelections(before, after));
  if (weakened.length && !opts.confirmed) throw new WeakenNeedsConfirm(weakened);

  await store.save(nextStored);
  lastGood = nextStored;
  const changedFields = (Object.keys(after) as Array<keyof DeviceGateSettings>).filter(
    (k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]),
  );
  if (changedFields.length) {
    void logEvent({
      action: "settings.device_gate.updated",
      resourceType: "setting",
      resourceName: "Browser registration",
      actor: ctx.actor,
      level: weakened.length ? "warning" : "info",
      message: weakened.length
        ? `${ctx.actor} weakened browser registration: ${weakened.map((c) => `${c.label} ${c.from} → ${c.to}`).join("; ")}`
        : `${ctx.actor} changed browser registration settings (${changedFields.join(", ")})`,
      details: { changed: changedFields, weakened, before, after, ip: ctx.ip },
    });
  }
  if (weakened.length) {
    const { notifyGateWeakened } = await import("./deviceRegistrationNotifyService.js");
    void notifyGateWeakened(weakened, ctx);
  }
  return { view: await getDeviceGateSettingsView(), weakened };
}

// ─── Discovered networks, for the weakening check ───────────────────────────

/** What each side's Discovered scope selects today; only read when a side uses it. */
async function discoveredSelections(before: DeviceGateSettings, after: DeviceGateSettings): Promise<DiscoveredSelections> {
  const b = before.autoRegister;
  const a = after.autoRegister;
  const needBefore = b.enabled && b.scope === "discovered";
  const needAfter = a.enabled && a.scope === "discovered";
  if (!needBefore && !needAfter) return {};
  const { previewDiscoveredNetworks } = await import("./deviceGateNetworkService.js");
  const pick = async (f: ScopeConditionGroup | null): Promise<string[]> => {
    const p = await previewDiscoveredNetworks(f, { all: true });
    return p.matched.map((n) => n.cidr);
  };
  const [bs, as] = await Promise.all([needBefore ? pick(b.networkFilter) : undefined, needAfter ? pick(a.networkFilter) : undefined]);
  return { before: bs, after: as };
}

/** Tests only. */
export function resetDeviceGateSettingsForTests(): void {
  store.invalidate();
  lastGood = null;
}
