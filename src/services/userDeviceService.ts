/**
 * src/services/userDeviceService.ts — the browsers and apps each user signs in
 * from (business rule 212).
 *
 * A device is recognised by the `polaris_device` cookie: a random token the
 * browser keeps for a long time, of which only the SHA-256 is stored. A session
 * names its device in `sess.deviceId` (express-session's JSON blob in the
 * connect-pg-simple `session` table), which is what lets one device's sessions
 * be ended without touching the account's others.
 *
 * Two verbs, decided by the operator 2026-12-07:
 *   - Sign out: end the device's sessions; the device stays known.
 *   - Remove:   end them AND forget the device, so its next sign-in is new and
 *               raises `auth.device.new` again. Since rule 212(b) the row is
 *               revoked rather than deleted (kept for the audit trail); its
 *               token never works again and the browser gets a new one.
 *
 * Registration is NOT done in the login handler — see
 * middleware/deviceRegistration.ts for why (the SAML callback). Whether a
 * device may see data (the registered-device gate, approval, renewal,
 * enrollment codes) is deviceGateService.ts — rule 212(b).
 */

import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { deviceLabelFromUserAgent, storableUserAgent } from "../utils/deviceLabel.js";
import { logEvent } from "./eventLogService.js";
import { logger } from "../utils/logger.js";
import { isValidIpAddress, unwrapMappedIpv4 } from "../utils/cidr.js";
import { networksForAddresses } from "./subnetService.js";

/** How often a session refreshes its device's last-seen stamp and address. */
export const DEVICE_TOUCH_MS = 5 * 60 * 1000;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function newDeviceToken(): string {
  return randomBytes(32).toString("base64url");
}

/** A cookie value is only used when it is exactly the shape Polaris mints. */
export function isWellFormedDeviceToken(token: string | null | undefined): token is string {
  return typeof token === "string" && TOKEN_RE.test(token);
}

export function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The short, shown form of a device's token hash: its first eight hex digits
 * as `a3f9-1c22`. Stable for as long as the browser keeps its device cookie,
 * and safe to display — eight digits of a hash say nothing about the token.
 * It is how a person matches the row in front of an admin to the browser in
 * their hand (two "Chrome on Windows" rows read alike otherwise).
 */
export function deviceThumbprint(tokenHash: string): string {
  const head = (tokenHash || "").slice(0, 8).toLowerCase();
  return head.length === 8 ? `${head.slice(0, 4)}-${head.slice(4)}` : head;
}

export interface AttachInput {
  userId: string;
  username: string;
  sessionId: string;
  cookieToken: string | null;
  userAgent: string | undefined;
  ip: string | undefined;
  authProvider: string | undefined;
}

export interface AttachResult {
  deviceId: string;
  /** "active", or "pending" for a request left over from a time the gate was on. */
  status: string;
  /** A token the caller must set as the cookie (only when one was minted). */
  mintedToken: string | null;
  created: boolean;
  firstDeviceForAccount: boolean;
}

/**
 * Find or create the device this session is on, and say whether it is new.
 * Used only while the registered-device gate is OFF (rule 212): with the gate
 * on, a browser becomes a device only by asking (deviceGateService).
 *
 * Serialised per user with a transaction-scoped advisory lock: a fresh sign-in
 * fires several API calls at once, none carrying the new cookie yet, and each
 * would otherwise mint a device of its own. Under the lock the first creates
 * the row stamped with this session's id; the rest find it by `lastSessionId`.
 *
 * Only a live row (active or pending, unexpired) is ever re-used. A revoked,
 * expired or other account's token is never adopted: the browser gets a fresh
 * token and a new row, so a device belongs to exactly one account (212(b)).
 */
export async function attachSessionDevice(input: AttachInput, lifetimeMs: number): Promise<AttachResult> {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"user-device:" + input.userId}))`;

    const now = new Date();
    const live = { status: { in: ["active", "pending"] }, expiresAt: { gt: now } };
    const sameSession = await tx.userDevice.findFirst({
      where: { userId: input.userId, lastSessionId: input.sessionId, ...live },
      select: { id: true, status: true },
    });
    if (sameSession) return { deviceId: sameSession.id, status: sameSession.status, mintedToken: null, created: false, firstDeviceForAccount: false };

    const validCookie = isWellFormedDeviceToken(input.cookieToken) ? input.cookieToken : null;
    if (validCookie) {
      const known = await tx.userDevice.findFirst({
        where: { userId: input.userId, tokenHash: hashDeviceToken(validCookie), ...live },
        select: { id: true, status: true },
      });
      if (known) {
        await tx.userDevice.update({
          where: { id: known.id },
          data: { lastSessionId: input.sessionId, lastSeenAt: now, lastIp: input.ip ?? null, authProvider: input.authProvider ?? null, userAgent: storableUserAgent(input.userAgent) },
        });
        return { deviceId: known.id, status: known.status, mintedToken: null, created: false, firstDeviceForAccount: false };
      }
    }

    const token = newDeviceToken();
    const priorCount = await tx.userDevice.count({ where: { userId: input.userId } });
    const created = await tx.userDevice.create({
      data: {
        userId: input.userId,
        tokenHash: hashDeviceToken(token),
        thumbprint: deviceThumbprint(hashDeviceToken(token)),
        label: deviceLabelFromUserAgent(input.userAgent),
        userAgent: storableUserAgent(input.userAgent),
        authProvider: input.authProvider ?? null,
        lastIp: input.ip ?? null,
        lastSessionId: input.sessionId,
        firstSeenAt: now,
        lastSeenAt: now,
        tokenIssuedAt: now,
        expiresAt: new Date(now.getTime() + lifetimeMs),
      },
      select: { id: true, label: true, thumbprint: true },
    });
    return { deviceId: created.id, status: "active", mintedToken: token, created: true, firstDeviceForAccount: priorCount === 0, label: created.label, thumbprint: created.thumbprint };
  });

  if (result.created) {
    const label = (result as { label?: string }).label ?? "Unknown browser";
    const thumbprint = (result as { thumbprint?: string }).thumbprint;
    // Warning for a genuinely new device so an install that keeps only
    // warnings and up still records it — an Event dropped by the level floor
    // can never fire an automation. An account's very first device is info:
    // the default trigger skips it anyway.
    void logEvent({
      action: "auth.device.new",
      resourceType: "user",
      resourceId: input.userId,
      resourceName: input.username,
      actor: input.username,
      level: result.firstDeviceForAccount ? "info" : "warning",
      message: result.firstDeviceForAccount
        ? `First device registered for ${input.username}: ${label}`
        : `${input.username} signed in from a new device: ${label}`,
      details: {
        username: input.username,
        deviceId: result.deviceId,
        deviceLabel: label,
        deviceThumbprint: thumbprint,
        ip: input.ip,
        authProvider: input.authProvider,
        userAgent: storableUserAgent(input.userAgent) ?? undefined,
        firstDeviceForAccount: result.firstDeviceForAccount,
      },
    });
  }
  return { deviceId: result.deviceId, status: result.status, mintedToken: result.mintedToken, created: result.created, firstDeviceForAccount: result.firstDeviceForAccount };
}

/**
 * Refresh last-seen and address. With `slideMs` (an active browser, rule
 * 212(d) idle expiry), also move its expiry to now + slideMs. Best effort: a
 * failure never fails a request.
 */
export async function touchDevice(deviceId: string, ip: string | undefined, slideMs?: number): Promise<void> {
  try {
    const now = new Date();
    if (slideMs) {
      await prisma.userDevice.updateMany({
        where: { id: deviceId, status: "active" },
        data: { lastSeenAt: now, lastIp: ip ?? null, expiresAt: new Date(now.getTime() + slideMs) },
      });
      return;
    }
    await prisma.userDevice.updateMany({ where: { id: deviceId }, data: { lastSeenAt: now, lastIp: ip ?? null } });
  } catch (err) {
    logger.debug({ err: (err as Error)?.message }, "Could not refresh device last-seen");
  }
}

/** Live (unexpired) session counts per device for one user. */
async function liveSessionsByDevice(userId: string): Promise<Map<string, number>> {
  try {
    const rows = await prisma.$queryRaw<{ device_id: string | null; n: bigint }[]>`
      SELECT (sess::jsonb)->>'deviceId' AS device_id, count(*) AS n
      FROM session
      WHERE expire > NOW() AND (sess::jsonb)->>'userId' = ${userId}
      GROUP BY 1
    `;
    const out = new Map<string, number>();
    for (const r of rows) if (r.device_id) out.set(r.device_id, Number(r.n));
    return out;
  } catch {
    return new Map();
  }
}

export interface DeviceView {
  id: string;
  label: string;
  name: string | null;
  displayName: string;
  userAgent: string | null;
  status: string;
  /** Past `expiresAt` (rule 212(b)): an expired pending request can no longer be approved. */
  expired: boolean;
  /**
   * Rule 212(d): when the browser was de-registered for going unused longer
   * than the lifetime (status "revoked", kind "expired"); null otherwise. Such
   * a row is listed greyed and its only verbs are Copy thumbprint and Remove.
   */
  lapsedAt: Date | null;
  authProvider: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /** The last address, an IPv4-mapped IPv6 (`::ffff:10.1.2.3`) unwrapped. */
  lastIp: string | null;
  /** The stored thumbprint (first token's hash, fixed for life) — the hash itself never leaves the server. */
  thumbprint: string;
  /**
   * The asset `lastIp` belongs to (rule 212(a)), or null. Only an address
   * inside a managed (IPAM) network counts, and only when exactly one live
   * asset holds it — see `resolveDeviceAssets`. Absent unless the caller
   * asked (`withAssets`, which the routes tie to assets:read).
   */
  asset?: { id: string; name: string } | null;
  signedIn: boolean;
  sessionCount: number;
  isCurrent: boolean;
}

/** One asset that may hold a device's last address. */
export interface AssetCandidate {
  id: string;
  name: string;
  /** The address is the asset's own `ipAddress` (else one of its listed addresses). */
  primary: boolean;
  /** `Asset.learnedLocation`: the FortiGate the asset was last seen behind. */
  gate: string | null;
}

/**
 * Which asset an address belongs to, from every live asset holding it. Pure.
 * An asset whose primary address it is beats one that only lists it; among
 * several, the one behind the network's own gate wins. Anything still tied
 * names no one: RFC1918 space repeats across sites, and a wrong asset is
 * worse than an empty cell.
 */
export function pickDeviceAsset(
  candidates: readonly AssetCandidate[],
  networkGate: string | null,
): { id: string; name: string } | null {
  const byId = new Map<string, AssetCandidate>();
  for (const c of candidates) {
    const prev = byId.get(c.id);
    if (!prev || (c.primary && !prev.primary)) byId.set(c.id, c);
  }
  const all = [...byId.values()];
  const primaries = all.filter((c) => c.primary);
  const tier = primaries.length > 0 ? primaries : all;
  if (tier.length === 1) return { id: tier[0].id, name: tier[0].name };
  if (tier.length > 1 && networkGate) {
    const onGate = tier.filter((c) => c.gate === networkGate);
    if (onGate.length === 1) return { id: onGate[0].id, name: onGate[0].name };
  }
  return null;
}

/**
 * The asset each address belongs to, for the device lists' Asset column
 * (rule 212(a)). An address counts only when it sits in exactly one managed
 * network (`networksForAddresses`, gate-less) — an address Polaris does not
 * manage, or one two sites' networks both contain, names no asset. Then
 * every non-decommissioned asset holding it as its primary or a listed
 * address (`AssetAssociatedIp`) is weighed by `pickDeviceAsset`. Three
 * queries for the whole list, never one per device.
 */
export async function resolveDeviceAssets(ips: readonly string[]): Promise<Map<string, { id: string; name: string }>> {
  const out = new Map<string, { id: string; name: string }>();
  const distinct = [...new Set(ips.filter((ip) => !!ip && isValidIpAddress(ip)))];
  if (distinct.length === 0) return out;
  const networks = await networksForAddresses(distinct.map((ip) => ({ ip })));
  const managed = distinct.filter((ip) => networks.get(`${ip}|`));
  if (managed.length === 0) return out;
  const live = { status: { not: "decommissioned" as const } };
  const select = { id: true, hostname: true, ipAddress: true, learnedLocation: true } as const;
  const [byPrimary, byListed] = await Promise.all([
    prisma.asset.findMany({ where: { ...live, ipAddress: { in: managed } }, select }),
    prisma.assetAssociatedIp.findMany({
      where: { ip: { in: managed }, asset: live },
      select: { ip: true, asset: { select } },
    }),
  ]);
  const candidates = new Map<string, AssetCandidate[]>();
  const add = (ip: string, a: { id: string; hostname: string | null; ipAddress: string | null; learnedLocation: string | null }, primary: boolean) => {
    const list = candidates.get(ip) ?? [];
    list.push({ id: a.id, name: a.hostname || a.ipAddress || ip, primary, gate: a.learnedLocation });
    candidates.set(ip, list);
  };
  for (const a of byPrimary) if (a.ipAddress) add(a.ipAddress, a, true);
  for (const r of byListed) add(r.ip, r.asset, false);
  for (const ip of managed) {
    const hit = pickDeviceAsset(candidates.get(ip) ?? [], networks.get(`${ip}|`)?.gate ?? null);
    if (hit) out.set(ip, hit);
  }
  return out;
}

/** A user's devices, newest activity first, with live-session state. */
export async function listUserDevices(
  userId: string,
  currentDeviceId?: string,
  opts: { withAssets?: boolean } = {},
): Promise<DeviceView[]> {
  const [rows, live] = await Promise.all([
    // A revoked device is history (GET /devices lists it), not a device —
    // except one de-registered for idleness (rule 212(d)): it stays listed,
    // greyed, so its owner can see what lapsed, until someone removes it.
    prisma.userDevice.findMany({
      where: { userId, OR: [{ status: { not: "revoked" } }, { status: "revoked", revokeKind: "expired" }] },
      orderBy: { lastSeenAt: "desc" },
    }),
    liveSessionsByDevice(userId),
  ]);
  const addressOf = (raw: string | null) => (raw ? unwrapMappedIpv4(raw) : null);
  const now = Date.now();
  const assets = opts.withAssets
    ? await resolveDeviceAssets(rows.map((d) => addressOf(d.lastIp)).filter((ip): ip is string => !!ip))
    : null;
  return rows.map((d) => {
    const sessionCount = live.get(d.id) ?? 0;
    const lastIp = addressOf(d.lastIp);
    return {
      id: d.id,
      label: d.label,
      name: d.name,
      displayName: d.name || d.label,
      userAgent: d.userAgent,
      status: d.status,
      expired: d.expiresAt.getTime() <= now,
      lapsedAt: d.status === "revoked" && d.revokeKind === "expired" ? d.revokedAt : null,
      authProvider: d.authProvider,
      firstSeenAt: d.firstSeenAt,
      lastSeenAt: d.lastSeenAt,
      lastIp,
      thumbprint: d.thumbprint,
      ...(assets ? { asset: (lastIp && assets.get(lastIp)) || null } : {}),
      signedIn: sessionCount > 0,
      sessionCount,
      isCurrent: !!currentDeviceId && d.id === currentDeviceId,
    };
  });
}

export interface UserListSessionSummary {
  /** Per account on the page: browsers it has, and how many hold a live session. */
  devices: Map<string, { total: number; signedIn: number }>;
  /** Every account with a live session (the Users list's online dot). */
  online: Set<string>;
}

/**
 * Device totals and the online set for the Users list, from ONE pass over the
 * live sessions plus one grouped count, never a query per row. The session
 * table was read twice before (once for online, once for signed-in browsers),
 * each pass casting every live session's JSON, and the list waited on both.
 */
export async function deviceSummaryByUser(userIds: string[]): Promise<UserListSessionSummary> {
  const devices = new Map<string, { total: number; signedIn: number }>();
  const online = new Set<string>();
  const [totals, live] = await Promise.all([
    userIds.length
      ? prisma.userDevice.groupBy({ by: ["userId"], where: { userId: { in: userIds }, status: { not: "revoked" } }, _count: { _all: true } })
      : Promise.resolve([]),
    // count(DISTINCT …) skips a session with no deviceId, so an account signed
    // in only through such a session is online with 0 signed-in browsers.
    (async () => {
      try {
        return await prisma.$queryRaw<{ user_id: string | null; n: bigint }[]>`
          SELECT s->>'userId' AS user_id, count(DISTINCT s->>'deviceId') AS n
          FROM (SELECT sess::jsonb AS s FROM session WHERE expire > NOW()) live
          GROUP BY 1
        `;
      } catch {
        return []; // session table missing on first boot: totals alone
      }
    })(),
  ]);
  for (const t of totals) devices.set(t.userId, { total: t._count._all, signedIn: 0 });
  for (const r of live ?? []) {
    if (typeof r.user_id !== "string") continue;
    online.add(r.user_id);
    const entry = devices.get(r.user_id);
    if (entry) entry.signedIn = Number(r.n);
  }
  return { devices, online };
}

async function requireDevice(userId: string, deviceId: string) {
  const device = await prisma.userDevice.findFirst({ where: { id: deviceId, userId, status: { not: "revoked" } } });
  if (!device) throw new AppError(404, "Device not found");
  return device;
}

/**
 * End every session on one device, except `keepSid`. Returns how many ended.
 * Rule 212(b): revoking a device ends every session on it at once.
 */
export async function endDeviceSessions(userId: string, deviceId: string, keepSid?: string): Promise<number> {
  const removed = await prisma.$executeRaw`
    DELETE FROM session
    WHERE (sess::jsonb)->>'userId' = ${userId}
      AND (sess::jsonb)->>'deviceId' = ${deviceId}
      AND sid <> ${keepSid ?? ""}
  `;
  return Number(removed);
}

export interface DeviceActor {
  actor: string | undefined;
  /** The caller's own session id, never ended by their own act. */
  keepSid?: string;
}

/** Sign out: end the device's sessions, keep the device. */
export async function signOutDevice(userId: string, deviceId: string, who: DeviceActor): Promise<{ sessionsEnded: number }> {
  const device = await requireDevice(userId, deviceId);
  const sessionsEnded = await endDeviceSessions(userId, deviceId, who.keepSid);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { username: true } });
  void logEvent({
    action: "user.device.signed_out",
    resourceType: "user",
    resourceId: userId,
    resourceName: user?.username,
    actor: who.actor,
    message: `Signed out ${device.name || device.label} (${user?.username ?? userId}); ${sessionsEnded} session(s) ended`,
    details: { deviceId, sessionsEnded },
  });
  return { sessionsEnded };
}

/**
 * Remove: end the device's sessions and forget it. Since rule 212(b) the row
 * is revoked (kind "removed"), never deleted; the Event is still
 * `user.device.removed`.
 */
export async function removeDevice(userId: string, deviceId: string, who: DeviceActor): Promise<{ sessionsEnded: number }> {
  // A browser that lapsed (rule 212(d)) is already revoked and has no
  // session: removing it only takes it off its owner's list.
  const lapsed = await prisma.userDevice.findFirst({
    where: { id: deviceId, userId, status: "revoked", revokeKind: "expired" },
    select: { name: true, label: true, user: { select: { username: true } } },
  });
  if (lapsed) {
    await prisma.userDevice.update({ where: { id: deviceId }, data: { revokeKind: "removed" } });
    void logEvent({
      action: "user.device.removed",
      resourceType: "user",
      resourceId: userId,
      resourceName: lapsed.user.username,
      actor: who.actor,
      message: `Removed expired browser ${lapsed.name || lapsed.label} (${lapsed.user.username}) from the list`,
      details: { deviceId, lapsed: true },
    });
    return { sessionsEnded: 0 };
  }
  await requireDevice(userId, deviceId);
  // Lazy: deviceGateService imports this module.
  const { revokeDevice } = await import("./deviceGateService.js");
  return revokeDevice(deviceId, "removed", { actor: who.actor ?? "unknown", keepSid: who.keepSid });
}

/** Rename (null or blank clears back to the guessed label). */
export async function renameDevice(userId: string, deviceId: string, name: string | null, who: DeviceActor): Promise<void> {
  const device = await requireDevice(userId, deviceId);
  const next = name && name.trim() ? name.trim() : null;
  await prisma.userDevice.update({ where: { id: deviceId }, data: { name: next } });
  void logEvent({
    action: "user.device.renamed",
    resourceType: "user",
    resourceId: userId,
    actor: who.actor,
    message: `Device "${device.name || device.label}" renamed to "${next ?? device.label}"`,
    details: { deviceId, from: device.name, to: next },
  });
}

/**
 * End every session of the account on any device but `keepDeviceId` (and never
 * `keepSid`). With no device to keep this is "sign out everywhere".
 */
export async function signOutOtherDevices(userId: string, who: DeviceActor & { keepDeviceId?: string }): Promise<{ sessionsEnded: number }> {
  // A session not yet tied to a device (its first request is still in flight)
  // is "another device" too, so it ends with the rest.
  const removed = who.keepDeviceId
    ? await prisma.$executeRaw`
        DELETE FROM session
        WHERE (sess::jsonb)->>'userId' = ${userId}
          AND sid <> ${who.keepSid ?? ""}
          AND COALESCE((sess::jsonb)->>'deviceId', '') <> ${who.keepDeviceId}
      `
    : await prisma.$executeRaw`
        DELETE FROM session
        WHERE (sess::jsonb)->>'userId' = ${userId}
          AND sid <> ${who.keepSid ?? ""}
      `;
  const sessionsEnded = Number(removed);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { username: true } });
  void logEvent({
    action: "user.devices.signed_out",
    resourceType: "user",
    resourceId: userId,
    resourceName: user?.username,
    actor: who.actor,
    message: who.keepDeviceId
      ? `Signed out every other device of ${user?.username ?? userId}; ${sessionsEnded} session(s) ended`
      : `Signed out ${user?.username ?? userId} everywhere; ${sessionsEnded} session(s) ended`,
    details: { sessionsEnded, keptDeviceId: who.keepDeviceId },
  });
  return { sessionsEnded };
}
