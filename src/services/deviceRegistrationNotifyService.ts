/**
 * src/services/deviceRegistrationNotifyService.ts — sends the browser
 * registration emails (business rules 212(c) and 212(d)).
 *
 * The person whose browser it is ALWAYS gets their own email, whatever the
 * approver list says and whether Self-Registration is on or off. If they are
 * also on the list, they get only their own email.
 *
 *   notifyDeviceRequested   waiting for approval → the approvers (not the
 *                           person) + "Your browser is waiting" to the person.
 *   notifyDeviceRegistered  approved / code / self / auto → the person, and the
 *                           approver (Notify) list except whoever approved it.
 *   notifyDeviceRejected    → the person.
 *   notifyDeviceReplaced    de-registered to make room at the per-person limit
 *                           → the person.
 *   sendSelfRegisterCode    the Self-Registration code → the account's own
 *                           address only. Returns an error string (the route
 *                           must tell the person it was not sent).
 *   notifyGateSettingsChanged  a reported settings change → the approvers.
 *
 * All but sendSelfRegisterCode are fire-and-forget and never throw: a mail
 * failure must not fail the request. A failure is a warning Event,
 * `user.device.email_failed`. Delivery is operationNotifyService
 * .deliverOperationEmail: one message per address, in that reader's time zone,
 * through the first enabled email channel, with the brand letterhead.
 */

import { prisma } from "../db.js";
import { logEvent } from "./eventLogService.js";
import { deliverOperationEmail } from "./operationNotifyService.js";
import { resolveDeviceApprovers } from "./deviceApproverService.js";
import { publicBaseUrl } from "../utils/publicUrl.js";
import {
  renderDeviceApprovedEmail,
  renderDeviceRejectedEmail,
  renderDeviceReplacedEmail,
  renderDeviceRequestedEmail,
  renderGateSettingsChangedEmail,
  renderRequestReceivedEmail,
  renderSelfRegisterCodeEmail,
  type DeviceEmailFacts,
  type GateChange,
  type RegisteredHow,
} from "../utils/deviceRegistrationEmail.js";

/** The approval page for one browser; null without POLARIS_PUBLIC_URL (a relative link is useless in mail). */
export function deviceApproveUrl(deviceId: string): string | null {
  const base = publicBaseUrl();
  return base ? `${base}/device-approve.html?id=${encodeURIComponent(deviceId)}` : null;
}

/** One person's browsers in Users; null without POLARIS_PUBLIC_URL. */
export function userBrowsersUrl(userId: string): string | null {
  const base = publicBaseUrl();
  return base ? `${base}/users.html?devices=${encodeURIComponent(userId)}` : null;
}

/** Users › Settings › Browser Registration; null without POLARIS_PUBLIC_URL. */
function browserRegistrationSettingsUrl(): string | null {
  const base = publicBaseUrl();
  return base ? `${base}/users.html?settings=browser-registration` : null;
}

function hostLabel(): string | null {
  const base = publicBaseUrl();
  if (!base) return null;
  try { return new URL(base).host; } catch { return null; }
}

/** j***@example.com — enough to recognise, not enough to harvest. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

async function loadDeviceForEmail(deviceId: string) {
  return prisma.userDevice.findUnique({
    where: { id: deviceId },
    select: {
      id: true, userId: true, label: true, name: true, thumbprint: true, lastIp: true, authProvider: true,
      firstSeenAt: true, expiresAt: true, approvedAt: true,
      user: { select: { username: true, displayName: true, email: true } },
    },
  });
}

type LoadedDevice = NonNullable<Awaited<ReturnType<typeof loadDeviceForEmail>>>;

function facts(d: LoadedDevice): DeviceEmailFacts {
  return {
    username: d.user.username,
    userDisplayName: d.user.displayName,
    deviceName: d.name || d.label,
    browser: d.label,
    thumbprint: d.thumbprint,
  };
}

function emailsOf(list: Array<{ email: string | null }>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const u of list) {
    const e = u.email?.trim();
    if (!e || seen.has(e.toLowerCase())) continue;
    seen.add(e.toLowerCase());
    out.push(e);
  }
  return out;
}

function without(list: string[], drop: string | null): string[] {
  if (!drop) return list;
  const d = drop.toLowerCase();
  return list.filter((e) => e.toLowerCase() !== d);
}

type FailKind = "requested" | "approved" | "rejected" | "replaced" | "self_code" | "settings_changed";

function failed(kind: FailKind, deviceId: string | null, username: string, error: string): void {
  void logEvent({
    action: "user.device.email_failed",
    resourceType: "user",
    resourceName: username,
    actor: "system",
    level: "warning",
    message: `The browser registration email (${kind}) for ${username} was not sent: ${error}`,
    details: { kind, deviceId, username, error },
  });
}

function to(list: string[]) {
  return { to: list, cc: [], bcc: [], channelIds: [] };
}

/** A browser is waiting for approval. Never throws. */
export async function notifyDeviceRequested(deviceId: string): Promise<void> {
  let username = "?";
  try {
    const d = await loadDeviceForEmail(deviceId);
    if (!d) return;
    username = d.user.username;
    const owner = d.user.email?.trim() || null;
    const approvers = without(emailsOf((await resolveDeviceApprovers()).filter((u) => u.id !== d.userId)), owner);
    const input = {
      ...facts(d),
      requestedAt: d.firstSeenAt,
      expiresAt: d.expiresAt,
      ip: d.lastIp,
      authProvider: d.authProvider,
      approveUrl: deviceApproveUrl(d.id),
      hostLabel: hostLabel(),
    };
    const errors: string[] = [];
    if (approvers.length === 0) errors.push("no approver has an email address");
    else {
      const err = await deliverOperationEmail(to(approvers), (zone) => renderDeviceRequestedEmail(input, zone));
      if (err) errors.push(err);
    }
    if (owner) {
      const err = await deliverOperationEmail(to([owner]), (zone) => renderRequestReceivedEmail(input, zone));
      if (err) errors.push(err);
    }
    if (errors.length) failed("requested", deviceId, username, [...new Set(errors)].join("; "));
  } catch (e) {
    failed("requested", deviceId, username, e instanceof Error ? e.message : String(e));
  }
}

/**
 * A browser became registered. `approvedBy` is the approver (approved) or the
 * code's issuer (code); null for self and auto. Never throws.
 */
export async function notifyDeviceRegistered(
  deviceId: string,
  how: RegisteredHow,
  approvedBy: string | null,
  opts: { lifetimeDays: number },
): Promise<void> {
  let username = "?";
  try {
    const d = await loadDeviceForEmail(deviceId);
    if (!d) return;
    username = d.user.username;
    const approverAccount = approvedBy
      ? await prisma.user.findUnique({ where: { username: approvedBy }, select: { id: true, displayName: true } })
      : null;
    const owner = d.user.email?.trim() || null;
    const input = {
      ...facts(d),
      how,
      approvedBy,
      approvedByName: approverAccount?.displayName ?? null,
      approvedAt: d.approvedAt ?? new Date(),
      ip: d.lastIp,
      maskedEmail: how === "self" && owner ? maskEmail(owner) : null,
      lifetimeDays: opts.lifetimeDays,
      browsersUrl: userBrowsersUrl(d.userId),
      hostLabel: hostLabel(),
    };
    const others = without(
      emailsOf((await resolveDeviceApprovers()).filter((u) => u.id !== d.userId && u.id !== approverAccount?.id)),
      owner,
    );
    const errors: string[] = [];
    if (owner) {
      const err = await deliverOperationEmail(to([owner]), (zone) => renderDeviceApprovedEmail(input, zone, true));
      if (err) errors.push(err);
    }
    if (others.length) {
      const err = await deliverOperationEmail(to(others), (zone) => renderDeviceApprovedEmail(input, zone, false));
      if (err) errors.push(err);
    }
    if (errors.length) failed("approved", deviceId, username, [...new Set(errors)].join("; "));
  } catch (e) {
    failed("approved", deviceId, username, e instanceof Error ? e.message : String(e));
  }
}

/** A request was rejected → the person. Never throws. */
export async function notifyDeviceRejected(deviceId: string, rejectedBy: string): Promise<void> {
  let username = "?";
  try {
    const d = await loadDeviceForEmail(deviceId);
    if (!d) return;
    username = d.user.username;
    const owner = d.user.email?.trim();
    if (!owner) return;
    const rejecter = await prisma.user.findUnique({ where: { username: rejectedBy }, select: { displayName: true } });
    const input = {
      ...facts(d),
      rejectedBy,
      rejectedByName: rejecter?.displayName ?? null,
      requestedAt: d.firstSeenAt,
      rejectedAt: new Date(),
      hostLabel: hostLabel(),
    };
    const err = await deliverOperationEmail(to([owner]), (zone) => renderDeviceRejectedEmail(input, zone));
    if (err) failed("rejected", deviceId, username, err);
  } catch (e) {
    failed("rejected", deviceId, username, e instanceof Error ? e.message : String(e));
  }
}

/** A browser was de-registered to make room for `newDeviceId` → the person. Never throws. */
export async function notifyDeviceReplaced(
  replacedDeviceId: string,
  newDeviceId: string,
  approvedBy: string,
  maxActive: number,
): Promise<void> {
  let username = "?";
  try {
    const [d, n] = await Promise.all([loadDeviceForEmail(replacedDeviceId), loadDeviceForEmail(newDeviceId)]);
    if (!d) return;
    username = d.user.username;
    const owner = d.user.email?.trim();
    if (!owner) return;
    const input = {
      ...facts(d),
      replacedBy: n ? n.name || n.label : "a new browser",
      approvedBy,
      at: new Date(),
      maxActive,
      hostLabel: hostLabel(),
    };
    const err = await deliverOperationEmail(to([owner]), (zone) => renderDeviceReplacedEmail(input, zone));
    if (err) failed("replaced", replacedDeviceId, username, err);
  } catch (e) {
    failed("replaced", replacedDeviceId, username, e instanceof Error ? e.message : String(e));
  }
}

/**
 * Email a Self-Registration code to the account's own address. Returns null
 * when sent, otherwise why not (the caller tells the person). Never throws;
 * the code never reaches a log or an Event.
 */
export async function sendSelfRegisterCode(input: {
  email: string;
  username: string;
  deviceName: string;
  browser: string;
  ip: string | null;
  code: string;
  expiresAt: Date;
}): Promise<string | null> {
  try {
    const { email, ...rest } = input;
    const err = await deliverOperationEmail(to([email]), (zone) => renderSelfRegisterCodeEmail({ ...rest, hostLabel: hostLabel() }, zone));
    if (err) failed("self_code", null, input.username, err);
    return err;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    failed("self_code", null, input.username, msg);
    return msg;
  }
}

/** A reported settings change → every approver. Never throws. */
export async function notifyGateSettingsChanged(
  changes: GateChange[],
  ctx: { actor: string; userId: string | undefined; sessionDeviceId: string | undefined; ip: string | undefined },
): Promise<void> {
  try {
    const [actorAccount, device, approvers] = await Promise.all([
      ctx.userId ? prisma.user.findUnique({ where: { id: ctx.userId }, select: { displayName: true } }) : null,
      ctx.sessionDeviceId ? prisma.userDevice.findUnique({ where: { id: ctx.sessionDeviceId }, select: { name: true, label: true } }) : null,
      resolveDeviceApprovers(),
    ]);
    const list = emailsOf(approvers);
    if (list.length === 0) {
      failed("settings_changed", null, ctx.actor, "no approver has an email address");
      return;
    }
    const input = {
      changes,
      actor: ctx.actor,
      actorName: actorAccount?.displayName ?? null,
      ip: ctx.ip ?? null,
      deviceName: device ? device.name || device.label : null,
      at: new Date(),
      settingsUrl: browserRegistrationSettingsUrl(),
      hostLabel: hostLabel(),
    };
    const err = await deliverOperationEmail(to(list), (zone) => renderGateSettingsChangedEmail(input, zone));
    if (err) failed("settings_changed", null, ctx.actor, err);
  } catch (e) {
    failed("settings_changed", null, ctx.actor, e instanceof Error ? e.message : String(e));
  }
}
