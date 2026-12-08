/**
 * src/services/deviceGateService.ts — the registered-device gate (business
 * rule 212(b)): which device a request's cookie names, whether it may see
 * data, renewing its token, and the request / approve / reject / revoke /
 * enrollment-code lifecycle.
 *
 * Rule 212 (userDeviceService.ts) records the browsers an account signs in
 * from. This file decides whether one of them is REGISTERED: status "active"
 * and its token unexpired. With POLARIS_DEVICE_GATE=on, nothing else sees data
 * (middleware/deviceGate.ts).
 *
 * TOKENS. 32 random bytes from node:crypto, base64url, kept by the browser in
 * an HttpOnly `__Host-` cookie (utils/deviceCookie.ts). The server stores only
 * its SHA-256. A token is never logged or returned in a body.
 *
 * RENEWAL. A token used with under half its lifetime left is replaced; the old
 * hash moves to `previousTokenHashes`, accepted for the grace period. Two
 * requests that race the renewal, and a renewal response that never reaches
 * the browser, must both leave the device working:
 *   - Racing: the second request arrives under the row lock and sees its token
 *     is now a previous one, issued moments ago. It is accepted and does NOT
 *     renew again (`REISSUE_AFTER`).
 *   - Lost response: the browser keeps presenting the old token. The current
 *     one has never been presented (`currentTokenSeenAt` null), so once
 *     `REISSUE_AFTER` has passed the old token triggers a fresh renewal, and
 *     its own grace is extended so a second lost response cannot strand it.
 * Up to three previous hashes are kept for that reason.
 *
 * Revocation is final and rows are never deleted: a revoked token never works
 * again, and the row stays for the audit trail.
 */

import { createHash, randomInt } from "node:crypto";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { deviceGateConfig, type DeviceGateConfig } from "../utils/deviceGateConfig.js";
import { deviceLabelFromUserAgent, storableUserAgent } from "../utils/deviceLabel.js";
import { logEvent } from "./eventLogService.js";
import {
  deviceThumbprint,
  endDeviceSessions,
  hashDeviceToken,
  isWellFormedDeviceToken,
  newDeviceToken,
} from "./userDeviceService.js";
import { resolveDeviceApprovers } from "./deviceApproverService.js";
import { notifyDeviceApproved, notifyDeviceRequested } from "./deviceRegistrationNotifyService.js";

// ─── Tokens ──────────────────────────────────────────────────────────────────
// Minting, shape check and hashing live in userDeviceService.ts (rule 212).

/** Most replaced tokens kept per device. */
const MAX_PREVIOUS_TOKENS = 3;

/**
 * A replaced token presented this soon after the replacement is a request
 * that raced it, not a lost response: accept it, do not renew again.
 */
function reissueAfterMs(cfg: Pick<DeviceGateConfig, "graceMs">): number {
  return Math.min(30_000, Math.floor(cfg.graceMs / 4));
}

interface PreviousToken {
  hash: string;
  /** ISO time after which this token is refused. */
  acceptUntil: string;
}

function parsePreviousTokens(raw: unknown): PreviousToken[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (p): p is PreviousToken =>
      !!p && typeof p === "object" && typeof (p as PreviousToken).hash === "string" && typeof (p as PreviousToken).acceptUntil === "string",
  );
}

/** The token-bearing part of a device row. */
export interface TokenState {
  tokenHash: string;
  previous: PreviousToken[];
  tokenIssuedAt: Date;
  currentTokenSeenAt: Date | null;
  expiresAt: Date;
}

export type TokenMatch = "current" | "previous" | null;

/** Does `hash` open this row now? Pure. */
export function matchToken(state: Pick<TokenState, "tokenHash" | "previous">, hash: string, now: Date): TokenMatch {
  if (state.tokenHash === hash) return "current";
  const prev = state.previous.find((p) => p.hash === hash);
  if (prev && Date.parse(prev.acceptUntil) > now.getTime()) return "previous";
  return null;
}

export type RenewalPlan = "none" | "stamp" | "rotate";

/**
 * What a valid use of the token should do to the row. Pure — the parallel
 * and lost-response cases are decided here (see the file header).
 */
export function planRenewal(
  state: TokenState,
  match: Exclude<TokenMatch, null>,
  now: Date,
  cfg: Pick<DeviceGateConfig, "lifetimeMs" | "graceMs">,
): RenewalPlan {
  if (match === "current") {
    const remaining = state.expiresAt.getTime() - now.getTime();
    if (remaining < cfg.lifetimeMs / 2) return "rotate";
    return state.currentTokenSeenAt ? "none" : "stamp";
  }
  // A previous token. The browser may never have received the current one.
  if (state.currentTokenSeenAt) return "none";
  return now.getTime() - state.tokenIssuedAt.getTime() >= reissueAfterMs(cfg) ? "rotate" : "none";
}

/**
 * The row after replacing its token with `newHash`. Pure. The outgoing current
 * hash, and the presented one when it was a previous token, are accepted for
 * the grace period; expired entries drop; at most MAX_PREVIOUS_TOKENS remain.
 */
export function rotateTokenState(
  state: TokenState,
  presentedHash: string,
  newHash: string,
  now: Date,
  cfg: Pick<DeviceGateConfig, "lifetimeMs" | "graceMs">,
): TokenState {
  const graceUntil = new Date(now.getTime() + cfg.graceMs).toISOString();
  const front: PreviousToken[] = [];
  if (presentedHash !== state.tokenHash) front.push({ hash: presentedHash, acceptUntil: graceUntil });
  front.push({ hash: state.tokenHash, acceptUntil: graceUntil });
  const seen = new Set(front.map((p) => p.hash));
  const rest = state.previous.filter((p) => !seen.has(p.hash) && Date.parse(p.acceptUntil) > now.getTime());
  return {
    tokenHash: newHash,
    previous: [...front, ...rest].slice(0, MAX_PREVIOUS_TOKENS),
    tokenIssuedAt: now,
    currentTokenSeenAt: null,
    expiresAt: new Date(now.getTime() + cfg.lifetimeMs),
  };
}

// ─── Resolving a request's device ────────────────────────────────────────────

export type DeviceState = "active" | "pending" | "none";

export interface ResolvedDevice {
  /** "none" covers missing, unknown, revoked, expired and another user's. */
  state: DeviceState;
  deviceId: string | null;
  /** A replacement token the caller must set as the cookie. */
  newToken: string | null;
}

const NONE: ResolvedDevice = { state: "none", deviceId: null, newToken: null };

const TOKEN_SELECT = {
  id: true,
  status: true,
  tokenHash: true,
  previousTokenHashes: true,
  tokenIssuedAt: true,
  currentTokenSeenAt: true,
  expiresAt: true,
} as const;

type TokenRow = {
  id: string;
  status: string;
  tokenHash: string;
  previousTokenHashes: unknown;
  tokenIssuedAt: Date;
  currentTokenSeenAt: Date | null;
  expiresAt: Date;
};

function stateOf(row: TokenRow): TokenState {
  return {
    tokenHash: row.tokenHash,
    previous: parsePreviousTokens(row.previousTokenHashes),
    tokenIssuedAt: row.tokenIssuedAt,
    currentTokenSeenAt: row.currentTokenSeenAt,
    expiresAt: row.expiresAt,
  };
}

/** Find which of `rows` the token opens. Pure. */
function findTokenRow<R extends TokenRow>(rows: readonly R[], hash: string, now: Date): { row: R; match: Exclude<TokenMatch, null> } | null {
  // A current-token match wins over a previous-token one.
  for (const row of rows) if (row.tokenHash === hash) return { row, match: "current" };
  for (const row of rows) {
    const m = matchToken(stateOf(row), hash, now);
    if (m) return { row, match: m };
  }
  return null;
}

/**
 * The device `token` names for `userId`, renewing its token when due. Only
 * the account's own non-revoked rows are searched, so a browser registered to
 * someone else is "none" for this user.
 */
export async function resolveDevice(userId: string, token: string | null, cfg: DeviceGateConfig = deviceGateConfig()): Promise<ResolvedDevice> {
  if (!isWellFormedDeviceToken(token)) return NONE;
  const hash = hashDeviceToken(token);
  const now = new Date();
  const rows = await prisma.userDevice.findMany({
    where: { userId, status: { in: ["active", "pending"] } },
    select: TOKEN_SELECT,
  });
  const hit = findTokenRow(rows, hash, now);
  if (!hit || hit.row.expiresAt.getTime() <= now.getTime()) return NONE;
  if (hit.row.status === "pending") return { state: "pending", deviceId: hit.row.id, newToken: null };

  const plan = planRenewal(stateOf(hit.row), hit.match, now, cfg);
  if (plan === "stamp") {
    // Conditional, so a renewal that landed in between is not undone.
    await prisma.userDevice.updateMany({
      where: { id: hit.row.id, tokenHash: hash, currentTokenSeenAt: null },
      data: { currentTokenSeenAt: now },
    });
  }
  const newToken = plan === "rotate" ? await renewDeviceToken(hit.row.id, hash, cfg) : null;
  return { state: "active", deviceId: hit.row.id, newToken };
}

/**
 * Replace the device's token under a row lock, re-deciding on the locked row:
 * a concurrent request may already have renewed it, in which case nothing is
 * done and null comes back (the presented token stays accepted).
 */
async function renewDeviceToken(deviceId: string, presentedHash: string, cfg: DeviceGateConfig = deviceGateConfig()): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM user_devices WHERE id = ${deviceId} FOR UPDATE`;
    const row = await tx.userDevice.findUnique({ where: { id: deviceId }, select: TOKEN_SELECT });
    if (!row || row.status !== "active") return null;
    const now = new Date();
    const state = stateOf(row);
    const match = matchToken(state, presentedHash, now);
    if (!match || planRenewal(state, match, now, cfg) !== "rotate") return null;
    const token = newDeviceToken();
    const next = rotateTokenState(state, presentedHash, hashDeviceToken(token), now, cfg);
    await tx.userDevice.update({
      where: { id: deviceId },
      data: {
        tokenHash: next.tokenHash,
        previousTokenHashes: next.previous as unknown as object,
        tokenIssuedAt: next.tokenIssuedAt,
        currentTokenSeenAt: null,
        expiresAt: next.expiresAt,
      },
    });
    return token;
  });
}

// ─── Requesting registration ─────────────────────────────────────────────────

export interface RequestInput {
  userId: string;
  username: string;
  label: string;
  cookieToken: string | null;
  sessionId: string;
  userAgent: string | undefined;
  ip: string | undefined;
  authProvider: string | undefined;
}

export interface RequestResult {
  state: "pending" | "active";
  deviceId: string;
  /** Set when a new pending device was created: the caller sets the cookie. */
  newToken: string | null;
}

/**
 * A signed-in person on an unregistered browser asks for it to be registered.
 * Creates a PENDING device with a fresh token (a pending device still sees
 * nothing). A browser that already carries this account's pending or active
 * device just reports it. At most `pendingMax` unexpired pending requests per
 * account, so the queue cannot be flooded.
 */
export async function requestRegistration(input: RequestInput, cfg: DeviceGateConfig = deviceGateConfig()): Promise<RequestResult> {
  const existing = await resolveDevice(input.userId, input.cookieToken, cfg);
  if (existing.state !== "none" && existing.deviceId) {
    return { state: existing.state, deviceId: existing.deviceId, newToken: existing.newToken };
  }
  const label = input.label.trim();
  const created = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"user-device:" + input.userId}))`;
    const now = new Date();
    const pending = await tx.userDevice.count({
      where: { userId: input.userId, status: "pending", expiresAt: { gt: now } },
    });
    if (pending >= cfg.pendingMax) {
      throw new AppError(409, "Too many registration requests are already waiting for approval. Ask an administrator to review them.");
    }
    const token = newDeviceToken();
    const row = await tx.userDevice.create({
      data: {
        userId: input.userId,
        tokenHash: hashDeviceToken(token),
        thumbprint: deviceThumbprint(hashDeviceToken(token)),
        label: deviceLabelFromUserAgent(input.userAgent),
        name: label || null,
        userAgent: storableUserAgent(input.userAgent),
        status: "pending",
        authProvider: input.authProvider ?? null,
        lastIp: input.ip ?? null,
        lastSessionId: input.sessionId,
        firstSeenAt: now,
        lastSeenAt: now,
        tokenIssuedAt: now,
        expiresAt: new Date(now.getTime() + cfg.lifetimeMs),
      },
      select: { id: true, label: true, thumbprint: true },
    });
    return { row, token };
  });
  void logEvent({
    action: "user.device.requested",
    resourceType: "user",
    resourceId: input.userId,
    resourceName: input.username,
    actor: input.username,
    // Warning so an install that keeps only warnings still records it and an
    // automation can tell the approvers.
    level: "warning",
    message: `${input.username} asked to register a device: ${label || created.row.label}`,
    details: {
      username: input.username,
      deviceId: created.row.id,
      deviceLabel: created.row.label,
      deviceName: label || undefined,
      deviceThumbprint: created.row.thumbprint,
      ip: input.ip,
      authProvider: input.authProvider,
      userAgent: storableUserAgent(input.userAgent) ?? undefined,
    },
  });
  // Rule 212(c): tell the approvers. Fire-and-forget; it never throws.
  void notifyDeviceRequested(created.row.id);
  return { state: "pending", deviceId: created.row.id, newToken: created.token };
}

// ─── Enrollment codes ────────────────────────────────────────────────────────

/** No 0/O, 1/I/L, U: read aloud or off a screen without confusion. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const CODE_LENGTH = 10;

function newEnrollmentCode(): string {
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${out.slice(0, 5)}-${out.slice(5)}`;
}

/** Upper-case, separators and spaces dropped: what is hashed and compared. */
function normalizeEnrollmentCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashEnrollmentCode(code: string): string {
  return createHash("sha256").update(`polaris-enroll:${normalizeEnrollmentCode(code)}`).digest("hex");
}

export interface IssuedCode {
  /** Shown once to the issuer; only its hash is stored. */
  code: string;
  expiresAt: Date;
  userId: string;
  username: string;
}

/** Issue a one-time code for one named account. `issuer` is a username or "cli". */
export async function issueEnrollmentCode(userId: string, issuer: string, cfg: DeviceGateConfig = deviceGateConfig()): Promise<IssuedCode> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, username: true } });
  if (!user) throw new AppError(404, "User not found");
  const code = newEnrollmentCode();
  const expiresAt = new Date(Date.now() + cfg.enrollCodeMs);
  const row = await prisma.deviceEnrollmentCode.create({
    data: { userId, codeHash: hashEnrollmentCode(code), createdBy: issuer, expiresAt },
    select: { id: true },
  });
  void logEvent({
    action: "user.device.enroll_code_issued",
    resourceType: "user",
    resourceId: userId,
    resourceName: user.username,
    actor: issuer,
    level: "warning",
    message: `${issuer} issued a device enrollment code for ${user.username} (expires ${expiresAt.toISOString()})`,
    details: { username: user.username, codeId: row.id, expiresAt: expiresAt.toISOString() },
  });
  return { code, expiresAt, userId, username: user.username };
}

const BAD_CODE = "That enrollment code is not valid. Codes work once, for one account, and expire after a few minutes.";

/**
 * Redeem a code on the browser the signed-in account is using: the browser
 * becomes an ACTIVE device of that account. The code must name this account,
 * be unused and unexpired; it is spent in the same transaction (a conditional
 * update, so two simultaneous redemptions cannot both succeed). Any failure
 * is the same generic 400.
 */
export async function redeemEnrollmentCode(
  input: Omit<RequestInput, "label"> & { code: string },
  cfg: DeviceGateConfig = deviceGateConfig(),
): Promise<{ deviceId: string; newToken: string | null }> {
  const normalized = normalizeEnrollmentCode(input.code);
  if (normalized.length !== CODE_LENGTH) throw new AppError(400, BAD_CODE);
  const codeHash = hashEnrollmentCode(normalized);
  const presented = isWellFormedDeviceToken(input.cookieToken) ? hashDeviceToken(input.cookieToken) : null;

  const result = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const code = await tx.deviceEnrollmentCode.findUnique({ where: { codeHash }, select: { id: true, userId: true, createdBy: true, usedAt: true, expiresAt: true } });
    if (!code || code.userId !== input.userId || code.usedAt || code.expiresAt.getTime() <= now.getTime()) {
      throw new AppError(400, BAD_CODE);
    }
    const spent = await tx.deviceEnrollmentCode.updateMany({ where: { id: code.id, usedAt: null }, data: { usedAt: now } });
    if (spent.count !== 1) throw new AppError(400, BAD_CODE);

    const approvedBy = `code:${code.createdBy}`;
    const expiresAt = new Date(now.getTime() + cfg.lifetimeMs);
    // This browser's own pending request, if it has one, is the device.
    if (presented) {
      const pending = await tx.userDevice.findFirst({
        where: { userId: input.userId, tokenHash: presented, status: "pending", expiresAt: { gt: now } },
        select: { id: true },
      });
      if (pending) {
        await tx.userDevice.update({
          where: { id: pending.id },
          data: { status: "active", approvedBy, approvedAt: now, expiresAt, lastSessionId: input.sessionId, lastSeenAt: now },
        });
        await tx.deviceEnrollmentCode.update({ where: { id: code.id }, data: { usedDeviceId: pending.id } });
        return { deviceId: pending.id, newToken: null, codeId: code.id, issuer: code.createdBy };
      }
    }
    const token = newDeviceToken();
    const row = await tx.userDevice.create({
      data: {
        userId: input.userId,
        tokenHash: hashDeviceToken(token),
        thumbprint: deviceThumbprint(hashDeviceToken(token)),
        label: deviceLabelFromUserAgent(input.userAgent),
        userAgent: storableUserAgent(input.userAgent),
        status: "active",
        authProvider: input.authProvider ?? null,
        lastIp: input.ip ?? null,
        lastSessionId: input.sessionId,
        firstSeenAt: now,
        lastSeenAt: now,
        tokenIssuedAt: now,
        expiresAt,
        approvedBy,
        approvedAt: now,
      },
      select: { id: true },
    });
    await tx.deviceEnrollmentCode.update({ where: { id: code.id }, data: { usedDeviceId: row.id } });
    return { deviceId: row.id, newToken: token, codeId: code.id, issuer: code.createdBy };
  });

  void logEvent({
    action: "user.device.enroll_code_used",
    resourceType: "user",
    resourceId: input.userId,
    resourceName: input.username,
    actor: input.username,
    level: "warning",
    message: `${input.username} registered a device with an enrollment code issued by ${result.issuer}`,
    details: {
      username: input.username,
      deviceId: result.deviceId,
      codeId: result.codeId,
      issuedBy: result.issuer,
      ip: input.ip,
      userAgent: storableUserAgent(input.userAgent) ?? undefined,
    },
  });
  void notifyDeviceApproved(result.deviceId, result.issuer, true);
  return { deviceId: result.deviceId, newToken: result.newToken };
}

// ─── Approve / reject / revoke ───────────────────────────────────────────────

async function loadDevice(deviceId: string) {
  const device = await prisma.userDevice.findUnique({
    where: { id: deviceId },
    select: { id: true, userId: true, status: true, label: true, name: true, expiresAt: true, user: { select: { username: true } } },
  });
  if (!device) throw new AppError(404, "Device not found");
  return device;
}

/** The account a device belongs to, with its role (for rule 48's check). */
export async function deviceOwnerForAct(deviceId: string): Promise<{ userId: string; username: string; rolePermissions: unknown }> {
  const device = await prisma.userDevice.findUnique({
    where: { id: deviceId },
    select: { userId: true, user: { select: { username: true, role: { select: { permissions: true } } } } },
  });
  if (!device) throw new AppError(404, "Device not found");
  return { userId: device.userId, username: device.user.username, rolePermissions: device.user.role?.permissions ?? {} };
}

/** The account a code would be issued for: must exist and not be disabled. */
export async function accountForEnrollmentCode(userId: string): Promise<{ username: string; rolePermissions: unknown }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { username: true, disabledAt: true, role: { select: { permissions: true } } },
  });
  if (!user) throw new AppError(404, "User not found");
  if (user.disabledAt) throw new AppError(409, "That account is disabled");
  return { username: user.username, rolePermissions: user.role?.permissions ?? {} };
}

export async function approveDevice(deviceId: string, actor: string, cfg: DeviceGateConfig = deviceGateConfig()): Promise<void> {
  const device = await loadDevice(deviceId);
  const now = new Date();
  if (device.status !== "pending") throw new AppError(409, "Only a pending request can be approved");
  if (device.expiresAt.getTime() <= now.getTime()) throw new AppError(409, "This request has expired; the person must ask again");
  const updated = await prisma.userDevice.updateMany({
    where: { id: deviceId, status: "pending" },
    data: { status: "active", approvedBy: actor, approvedAt: now, expiresAt: new Date(now.getTime() + cfg.lifetimeMs) },
  });
  if (updated.count !== 1) throw new AppError(409, "Only a pending request can be approved");
  void logEvent({
    action: "user.device.approved",
    resourceType: "user",
    resourceId: device.userId,
    resourceName: device.user.username,
    actor,
    message: `${actor} approved ${device.name || device.label} for ${device.user.username}`,
    details: { username: device.user.username, deviceId, deviceLabel: device.label, deviceName: device.name ?? undefined },
  });
  void notifyDeviceApproved(deviceId, actor, false);
}

export interface DeviceForApproval {
  id: string;
  /** The owner's account id: the expired state issues an enrollment code for it. */
  userId: string;
  username: string;
  userDisplayName: string | null;
  displayName: string;
  browser: string;
  thumbprint: string;
  status: string;
  /** Pending past its expiry: can no longer be approved. */
  expired: boolean;
  requestedAt: Date;
  expiresAt: Date;
  lastIp: string | null;
  authProvider: string | null;
  approvedBy: string | null;
  approvedAt: Date | null;
  revokedBy: string | null;
  revokeKind: string | null;
}

/** One device, for the /device-approve.html page (GET /devices/:id). */
export async function getDeviceForApproval(deviceId: string): Promise<DeviceForApproval> {
  const d = await prisma.userDevice.findUnique({
    where: { id: deviceId },
    select: {
      id: true, label: true, name: true, thumbprint: true, status: true, firstSeenAt: true, expiresAt: true,
      lastIp: true, authProvider: true, approvedBy: true, approvedAt: true, revokedBy: true, revokeKind: true,
      userId: true,
      user: { select: { username: true, displayName: true } },
    },
  });
  if (!d) throw new AppError(404, "Device not found");
  return {
    id: d.id,
    userId: d.userId,
    username: d.user.username,
    userDisplayName: d.user.displayName,
    displayName: d.name || d.label,
    browser: d.label,
    thumbprint: d.thumbprint,
    status: d.status,
    expired: d.status === "pending" && d.expiresAt.getTime() <= Date.now(),
    requestedAt: d.firstSeenAt,
    expiresAt: d.expiresAt,
    lastIp: d.lastIp,
    authProvider: d.authProvider,
    // A code redemption is stored as "code:<issuer>"; the page names the issuer.
    approvedBy: d.approvedBy,
    approvedAt: d.approvedAt,
    revokedBy: d.revokedBy,
    revokeKind: d.revokeKind,
  };
}

export type RevokeKind = "revoked" | "rejected" | "removed";

/**
 * End a device: status "revoked", never deleted, and every session on it ends
 * at once. `rejected` is a pending request turned down; `removed` is the
 * device-list Remove (rule 212's verb, which no longer deletes the row).
 */
export async function revokeDevice(
  deviceId: string,
  kind: RevokeKind,
  who: { actor: string; keepSid?: string },
): Promise<{ sessionsEnded: number }> {
  const device = await loadDevice(deviceId);
  if (kind === "rejected" && device.status !== "pending") throw new AppError(409, "Only a pending request can be rejected");
  if (device.status === "revoked") throw new AppError(409, "This device is already revoked");
  const now = new Date();
  const updated = await prisma.userDevice.updateMany({
    where: { id: deviceId, status: { not: "revoked" } },
    data: { status: "revoked", revokedBy: who.actor, revokedAt: now, revokeKind: kind },
  });
  if (updated.count !== 1) throw new AppError(409, "This device is already revoked");
  const sessionsEnded = await endDeviceSessions(device.userId, deviceId, who.keepSid);
  forgetResolvedDevice(deviceId);
  const name = device.name || device.label;
  const action = kind === "rejected" ? "user.device.rejected" : kind === "removed" ? "user.device.removed" : "user.device.revoked";
  const verb = kind === "rejected" ? "rejected the request for" : kind === "removed" ? "removed" : "revoked";
  void logEvent({
    action,
    resourceType: "user",
    resourceId: device.userId,
    resourceName: device.user.username,
    actor: who.actor,
    message: `${who.actor} ${verb} ${name} (${device.user.username}); ${sessionsEnded} session(s) ended`,
    details: { username: device.user.username, deviceId, deviceLabel: device.label, deviceName: device.name ?? undefined, sessionsEnded },
  });
  return { sessionsEnded };
}

// ─── The positive-result cache ───────────────────────────────────────────────
// The gate runs on every API request. An "active" answer is remembered per
// (session, token hash) for a few seconds; anything else is looked up every
// time. A revoke ends the device's sessions, so a cached answer cannot outlive
// it for the sessions it covers, and forgetResolvedDevice drops it in this
// process at once.

const ACTIVE_CACHE_MS = 15_000;
const activeCache = new Map<string, { deviceId: string; until: number }>();
const MAX_CACHE = 10_000;

export function cachedActiveDevice(key: string, now = Date.now()): string | null {
  const hit = activeCache.get(key);
  if (!hit) return null;
  if (hit.until <= now) {
    activeCache.delete(key);
    return null;
  }
  return hit.deviceId;
}

export function rememberActiveDevice(key: string, deviceId: string, now = Date.now()): void {
  if (activeCache.size >= MAX_CACHE) activeCache.clear();
  activeCache.set(key, { deviceId, until: now + ACTIVE_CACHE_MS });
}

function forgetResolvedDevice(deviceId: string): void {
  for (const [k, v] of activeCache) if (v.deviceId === deviceId) activeCache.delete(k);
}

/** Tests only. */
export function clearDeviceCacheForTests(): void {
  activeCache.clear();
}

// ─── Admin list ──────────────────────────────────────────────────────────────

export interface AdminDeviceRow {
  id: string;
  userId: string;
  username: string;
  label: string;
  name: string | null;
  displayName: string;
  userAgent: string | null;
  status: string;
  /** Active or pending, but past its expiry. */
  expired: boolean;
  thumbprint: string;
  lastIp: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  approvedBy: string | null;
  approvedAt: Date | null;
  revokedBy: string | null;
  revokedAt: Date | null;
  revokeKind: string | null;
}

/** Every account's devices (GET /devices, API only — the UI approves per user). Pending first. */
export async function listAllDevices(opts: { status?: "pending" | "active" | "revoked" | "all" } = {}): Promise<AdminDeviceRow[]> {
  const status = opts.status ?? "all";
  const rows = await prisma.userDevice.findMany({
    where: status === "all" ? {} : { status },
    orderBy: [{ lastSeenAt: "desc" }],
    take: 2000,
    select: {
      id: true, userId: true, label: true, name: true, userAgent: true, status: true, thumbprint: true,
      lastIp: true, firstSeenAt: true, lastSeenAt: true, expiresAt: true, approvedBy: true, approvedAt: true,
      revokedBy: true, revokedAt: true, revokeKind: true, user: { select: { username: true } },
    },
  });
  const now = Date.now();
  const rank = (s: string) => (s === "pending" ? 0 : s === "active" ? 1 : 2);
  return rows
    .map((d) => ({
      id: d.id,
      userId: d.userId,
      username: d.user.username,
      label: d.label,
      name: d.name,
      displayName: d.name || d.label,
      userAgent: d.userAgent,
      status: d.status,
      expired: d.status !== "revoked" && d.expiresAt.getTime() <= now,
      thumbprint: d.thumbprint,
      lastIp: d.lastIp,
      firstSeenAt: d.firstSeenAt,
      lastSeenAt: d.lastSeenAt,
      expiresAt: d.expiresAt,
      approvedBy: d.approvedBy,
      approvedAt: d.approvedAt,
      revokedBy: d.revokedBy,
      revokedAt: d.revokedAt,
      revokeKind: d.revokeKind,
    }))
    .sort((a, b) => rank(a.status) - rank(b.status));
}

// ─── Pending indicator ───────────────────────────────────────────────────────

/**
 * Devices waiting for approval — pending and not yet expired (an expired
 * request cannot be approved, so it waits for nothing). Drives the flashing
 * dot on the Users nav entry and beside each username. One indexed count.
 */
export async function pendingDeviceCount(): Promise<number> {
  return prisma.userDevice.count({ where: { status: "pending", expiresAt: { gt: new Date() } } });
}

/**
 * What the device screen shows a browser whose own request is pending: its
 * name, thumbprint (read to the administrator so the right row is approved)
 * and when it asked. Scoped to the owner; null for anything else.
 */
export async function pendingRequestFor(
  userId: string,
  deviceId: string,
): Promise<{ displayName: string; thumbprint: string; requestedAt: Date } | null> {
  const d = await prisma.userDevice.findFirst({
    where: { id: deviceId, userId, status: "pending" },
    select: { name: true, label: true, thumbprint: true, firstSeenAt: true },
  });
  return d ? { displayName: d.name || d.label, thumbprint: d.thumbprint, requestedAt: d.firstSeenAt } : null;
}

/** The same, per account, for one page of the Users list: one grouped query. */
export async function pendingDevicesByUser(userIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!userIds.length) return out;
  const rows = await prisma.userDevice.groupBy({
    by: ["userId"],
    where: { userId: { in: userIds }, status: "pending", expiresAt: { gt: new Date() } },
    _count: { _all: true },
  });
  for (const r of rows) out.set(r.userId, r._count._all);
  return out;
}

// ─── Boot check ──────────────────────────────────────────────────────────────

/**
 * How many device approvers (rule 212(c)) hold an active, unexpired device.
 * With the gate on and none, nobody can approve anything from the web — the
 * boot log says to use the host break-glass command.
 */
export async function approversWithActiveDevice(): Promise<number> {
  const approvers = await resolveDeviceApprovers();
  if (!approvers.length) return 0;
  return prisma.user.count({
    where: {
      id: { in: approvers.map((u) => u.id) },
      devices: { some: { status: "active", expiresAt: { gt: new Date() } } },
    },
  });
}
