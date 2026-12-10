/**
 * src/services/deviceApproverService.ts — WHO approves registered devices
 * (business rule 212(c)).
 *
 * One list, kept in the `deviceApprovers` Setting and edited on the Users
 * page's Settings › Device Registration tab: administrators (admin-equivalent
 * accounts, optional), plus roles, user tags and named accounts. Everyone it
 * resolves to may approve, reject and revoke devices and issue enrollment
 * codes, sees the pending dots, and is emailed when a device is waiting and
 * when it is approved. It replaced the `devices` function key, so nothing about
 * device approval lives in the role matrix any more: choosing a role here is
 * what grants it.
 *
 * Resolution reads the recipient index (notificationRecipientService), which
 * already leaves disabled accounts out and resolves group-derived tags — the
 * same "users carrying this tag" an alert's tag recipient reaches.
 *
 * Roles that can be chosen (2026-12-10): never `readonly` or `restricted`
 * (the reserved built-ins), never a role an API token is bound to, and not an
 * admin-equivalent role (the Administrators box covers those). A stored id
 * that stops being eligible (a token bound to it later) drops out when the
 * list is resolved, and is dropped from the list on the next save.
 *
 * Each approver is notified their own way (business rule 39's preference:
 * email, push or both; deviceRegistrationNotifyService). A save must leave at
 * least one approver who can be REACHED — an email address, or a push device
 * while Web Push is on: otherwise a waiting device would tell nobody.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { createSettingStore } from "./settingsStore.js";
import { logEvent } from "./eventLogService.js";
import {
  resolveRecipientUsers,
  resolveRecipientUsersByIds,
  resolveUsersByRoles,
  type RecipientUser,
} from "./notificationRecipientService.js";
import { isAdminEquivalentPermissions, normalizePermissions } from "../api/middleware/permissions.js";
import type { SelfApproval } from "../utils/deviceGateConfig.js";
import { getWebPushChannel } from "./notificationChannelService.js";

/** The reserved built-ins no approver list may name (matched as roleService reserves them). */
const NEVER_APPROVER_ROLES = new Set(["readonly", "restricted"]);

/**
 * Pure — exported for tests. May this role be picked under Choose Roles?
 * Not a reserved built-in, not bound to an API token, not admin-equivalent.
 */
export function roleIsChoosable(r: { name: string; apiTokenCount: number; adminEquivalent: boolean }): boolean {
  return !NEVER_APPROVER_ROLES.has(r.name.toLowerCase()) && r.apiTokenCount === 0 && !r.adminEquivalent;
}

/** The ids among `ids` that are still choosable roles. */
async function choosableRoleIds(ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const roles = await prisma.role.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, permissions: true, _count: { select: { apiTokens: true } } },
  });
  const ok = new Set(roles.filter((r) => roleIsChoosable({
    name: r.name,
    apiTokenCount: r._count.apiTokens,
    adminEquivalent: isAdminEquivalentPermissions(normalizePermissions(r.permissions)),
  })).map((r) => r.id));
  return ids.filter((id) => ok.has(id));
}

export const DEVICE_APPROVERS_SETTING_KEY = "deviceApprovers";

export interface DeviceApproverConfig {
  /** Admin-equivalent accounts approve (and are emailed). */
  admins: boolean;
  roleIds: string[];
  /** User tags (region or other); anyone whose effective tags carry one. */
  tags: string[];
  userIds: string[];
}

const DEFAULT_CONFIG: DeviceApproverConfig = { admins: true, roleIds: [], tags: [], userIds: [] };
const MAX_ENTRIES = 200;

function stringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const s = x.trim().slice(0, 128);
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

/** Pure — exported for tests. A missing or malformed row is the default: administrators only. */
export function parseDeviceApproverConfig(raw: unknown): DeviceApproverConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_CONFIG };
  const r = raw as Record<string, unknown>;
  return {
    admins: r.admins !== false,
    roleIds: stringList(r.roleIds),
    tags: stringList(r.tags),
    userIds: stringList(r.userIds),
  };
}

const store = createSettingStore<DeviceApproverConfig>({
  key: DEVICE_APPROVERS_SETTING_KEY,
  ttlMs: 30_000,
  parse: parseDeviceApproverConfig,
});

export async function getDeviceApproverConfig(): Promise<DeviceApproverConfig> {
  return store.get();
}

/** Roles whose matrix is admin-equivalent (users + roles at Full Read-Write). */
async function adminRoleIds(): Promise<string[]> {
  const roles = await prisma.role.findMany({ select: { id: true, permissions: true } });
  return roles.filter((r) => isAdminEquivalentPermissions(normalizePermissions(r.permissions))).map((r) => r.id);
}

/** Everyone the list resolves to, de-duplicated. Disabled accounts never appear. */
export async function resolveDeviceApprovers(cfg?: DeviceApproverConfig): Promise<RecipientUser[]> {
  const c = cfg ?? (await store.get());
  const roleIds = await choosableRoleIds(c.roleIds);
  if (c.admins) roleIds.push(...(await adminRoleIds()));
  const groups = await Promise.all([
    roleIds.length ? resolveUsersByRoles([...new Set(roleIds)]) : Promise.resolve([]),
    c.tags.length ? resolveRecipientUsers(c.tags) : Promise.resolve([]),
    c.userIds.length ? resolveRecipientUsersByIds(c.userIds) : Promise.resolve([]),
  ]);
  const byId = new Map<string, RecipientUser>();
  for (const list of groups) for (const u of list) byId.set(u.id, u);
  return [...byId.values()];
}

/** May this account approve devices? A request with no signed-in account (a bearer token) may not. */
export async function isDeviceApprover(userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const approvers = await resolveDeviceApprovers();
  return approvers.some((u) => u.id === userId);
}

/**
 * May this account approve its OWN browser (business rule 212(e))? Never with
 * the setting at "off" (the default: another approver must); with "admins"
 * only an approver whose role is admin-equivalent; with "approvers" anyone on
 * the approver list. The same answer covers an enrollment code for oneself,
 * which would otherwise be a way round it.
 */
export async function mayApproveOwnBrowser(userId: string | null | undefined, selfApproval: SelfApproval): Promise<boolean> {
  if (!userId || selfApproval === "off") return false;
  if (!(await isDeviceApprover(userId))) return false;
  if (selfApproval === "approvers") return true;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: { select: { permissions: true } } } });
  return !!user && isAdminEquivalentPermissions(normalizePermissions(user.role.permissions));
}

export interface ApproverSummary {
  approvers: number;
  withoutEmail: number;
  /** Reached by email (preference email/any, or push with no push device). */
  byEmail: number;
  /** Reached by push (preference push/any, a push device, Web Push on). */
  byPush: number;
  /** Neither: no usable email address and no push device. */
  unreachable: number;
  /** Is Web Push turned on (a push device only counts when it is)? */
  pushOn: boolean;
}

/** Pure — exported for tests. How one approver is reached, by their preference. */
export function approverReach(
  u: { email: string | null; notificationPreference: string },
  hasPushDevice: boolean,
): { email: boolean; push: boolean } {
  const hasEmail = !!u.email?.trim();
  const pref = u.notificationPreference;
  const push = hasPushDevice && (pref === "push" || pref === "any");
  // Email when they asked for it, or as the fallback when push cannot reach them.
  const email = hasEmail && (pref !== "push" || !push);
  return { email, push };
}

/** Is the Web Push channel on with a keypair? */
export async function webPushIsOn(): Promise<boolean> {
  const ch = await getWebPushChannel();
  const cfg = (ch?.config ?? {}) as Record<string, unknown>;
  return !!(ch && ch.enabled && cfg.publicKey && cfg.privateKey);
}

export async function summarizeDeviceApprovers(cfg?: DeviceApproverConfig): Promise<ApproverSummary> {
  const [list, pushOn] = await Promise.all([resolveDeviceApprovers(cfg), webPushIsOn()]);
  const withPush = pushOn && list.length
    ? new Set((await prisma.pushSubscription.findMany({
      where: { userId: { in: list.map((u) => u.id) } },
      select: { userId: true },
      distinct: ["userId"],
    })).map((r) => r.userId))
    : new Set<string>();
  let byEmail = 0, byPush = 0, unreachable = 0;
  for (const u of list) {
    const r = approverReach(u, withPush.has(u.id));
    if (r.email) byEmail++;
    if (r.push) byPush++;
    if (!r.email && !r.push) unreachable++;
  }
  return { approvers: list.length, withoutEmail: list.filter((u) => !u.email).length, byEmail, byPush, unreachable, pushOn };
}

/**
 * Replace the list. Refused (400) when nobody on it can be reached (an email
 * address, or a push device while Web Push is on) — a waiting device must
 * reach someone. Role and user ids that no longer exist, and roles that may
 * not be chosen, are dropped rather than refused (a role deleted, or bound
 * to an API token, while the tab was open).
 */
export async function saveDeviceApproverConfig(input: unknown, actor: string): Promise<DeviceApproverConfig> {
  const parsed = parseDeviceApproverConfig(input);
  const [roleIds, users] = await Promise.all([
    choosableRoleIds(parsed.roleIds),
    parsed.userIds.length ? prisma.user.findMany({ where: { id: { in: parsed.userIds } }, select: { id: true } }) : Promise.resolve([]),
  ]);
  const cfg: DeviceApproverConfig = {
    ...parsed,
    roleIds,
    userIds: parsed.userIds.filter((id) => users.some((u) => u.id === id)),
  };
  const summary = await summarizeDeviceApprovers(cfg);
  if (summary.approvers - summary.unreachable < 1) {
    throw new AppError(400, "Nobody on this list can be notified when a browser is waiting. Choose at least one approver with an email address or a push device.");
  }
  const before = await store.get();
  await store.save(cfg);
  void logEvent({
    action: "settings.device_approvers_updated",
    resourceType: "setting",
    resourceId: DEVICE_APPROVERS_SETTING_KEY,
    resourceName: "Device registration approvers",
    actor,
    message: `${actor} changed who approves registered devices (${summary.approvers} approvers)`,
    details: { before, after: cfg, approvers: summary.approvers, withoutEmail: summary.withoutEmail },
  });
  return cfg;
}

export interface ApproverChoices {
  /** Every role; `choosable` marks the ones Choose Roles offers (roleIsChoosable). */
  roles: Array<{ id: string; name: string; color: string | null; members: number; adminEquivalent: boolean; choosable: boolean }>;
  accounts: Array<{ id: string; username: string; displayName: string | null; email: string | null; role: string }>;
}

/**
 * What the Device Registration tab picks from: every role with its member
 * count, and every enabled account (the people chooser — accounts only, the
 * address book's other sources are not approvers). Returned with the list so
 * the tab needs no roles:read / users:read of its own.
 */
export async function listApproverChoices(): Promise<ApproverChoices> {
  const [roles, users] = await Promise.all([
    prisma.role.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true, name: true, color: true, permissions: true,
        _count: { select: { users: { where: { disabledAt: null } }, apiTokens: true } },
      },
    }),
    prisma.user.findMany({
      where: { disabledAt: null },
      orderBy: { username: "asc" },
      select: { id: true, username: true, displayName: true, email: true, role: { select: { name: true } } },
    }),
  ]);
  return {
    roles: roles.map((r) => {
      const adminEquivalent = isAdminEquivalentPermissions(normalizePermissions(r.permissions));
      return {
        id: r.id,
        name: r.name,
        color: r.color,
        members: r._count.users,
        adminEquivalent,
        choosable: roleIsChoosable({ name: r.name, apiTokenCount: r._count.apiTokens, adminEquivalent }),
      };
    }),
    accounts: users.map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, email: u.email, role: u.role.name })),
  };
}

export function invalidateDeviceApproverCache(): void {
  store.invalidate();
}
