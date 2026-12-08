/**
 * src/services/deviceRegistrationNotifyService.ts — sends the device
 * registration emails (business rule 212(c)).
 *
 *   notifyDeviceRequested  a device is waiting → every approver with an email
 *                          address, except the person who asked.
 *   notifyDeviceApproved   approved by an approver, or registered with an
 *                          enrollment code → the owner (their own wording) and
 *                          every other approver, except whoever approved it.
 *
 * Both are fire-and-forget from the request path and never throw: a mail
 * failure must not fail the request or the approval. A failure (no email
 * channel, a transport error) is a warning Event, `user.device.email_failed`.
 * Delivery is operationNotifyService.deliverOperationEmail: one message per
 * address, each rendered in that reader's own time zone, through the first
 * enabled email channel, with the brand letterhead.
 */

import { prisma } from "../db.js";
import { logEvent } from "./eventLogService.js";
import { deliverOperationEmail } from "./operationNotifyService.js";
import { resolveDeviceApprovers } from "./deviceApproverService.js";
import { publicBaseUrl } from "../utils/publicUrl.js";
import {
  renderDeviceApprovedEmail,
  renderDeviceRequestedEmail,
  type DeviceEmailFacts,
} from "../utils/deviceRegistrationEmail.js";

/** The approval page for one device; null without POLARIS_PUBLIC_URL (a relative link is useless in mail). */
export function deviceApproveUrl(deviceId: string): string | null {
  const base = publicBaseUrl();
  return base ? `${base}/device-approve.html?id=${encodeURIComponent(deviceId)}` : null;
}

function hostLabel(): string | null {
  const base = publicBaseUrl();
  if (!base) return null;
  try { return new URL(base).host; } catch { return null; }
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

function facts(d: NonNullable<Awaited<ReturnType<typeof loadDeviceForEmail>>>): DeviceEmailFacts {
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

function failed(kind: "requested" | "approved", deviceId: string, username: string, error: string): void {
  void logEvent({
    action: "user.device.email_failed",
    resourceType: "user",
    resourceName: username,
    actor: "system",
    level: "warning",
    message: `The device registration email (${kind}) for ${username} was not sent: ${error}`,
    details: { kind, deviceId, username, error },
  });
}

/** A device is waiting for approval. Never throws. */
export async function notifyDeviceRequested(deviceId: string): Promise<void> {
  let username = "?";
  try {
    const d = await loadDeviceForEmail(deviceId);
    if (!d) return;
    username = d.user.username;
    const approvers = (await resolveDeviceApprovers()).filter((u) => u.id !== d.userId);
    const to = emailsOf(approvers);
    if (to.length === 0) {
      failed("requested", deviceId, username, "no approver has an email address");
      return;
    }
    const input = {
      ...facts(d),
      requestedAt: d.firstSeenAt,
      expiresAt: d.expiresAt,
      ip: d.lastIp,
      authProvider: d.authProvider,
      approveUrl: deviceApproveUrl(d.id),
      hostLabel: hostLabel(),
    };
    const err = await deliverOperationEmail({ to, cc: [], bcc: [], channelIds: [] }, (zone) => renderDeviceRequestedEmail(input, zone));
    if (err) failed("requested", deviceId, username, err);
  } catch (e) {
    failed("requested", deviceId, username, e instanceof Error ? e.message : String(e));
  }
}

/**
 * A device became active: approved by `approvedBy`, or registered with a code
 * that `approvedBy` issued (`viaCode`). Never throws.
 */
export async function notifyDeviceApproved(deviceId: string, approvedBy: string, viaCode: boolean): Promise<void> {
  let username = "?";
  try {
    const d = await loadDeviceForEmail(deviceId);
    if (!d) return;
    username = d.user.username;
    const approverAccount = await prisma.user.findUnique({ where: { username: approvedBy }, select: { id: true, displayName: true } });
    const input = {
      ...facts(d),
      approvedBy,
      approvedByName: approverAccount?.displayName ?? null,
      approvedAt: d.approvedAt ?? new Date(),
      viaCode,
      hostLabel: hostLabel(),
    };
    const others = (await resolveDeviceApprovers()).filter((u) => u.id !== d.userId && u.id !== approverAccount?.id);
    const owner = d.user.email?.trim() || null;
    const otherEmails = emailsOf(others).filter((e) => !owner || e.toLowerCase() !== owner.toLowerCase());
    const errors: string[] = [];
    if (owner) {
      const err = await deliverOperationEmail({ to: [owner], cc: [], bcc: [], channelIds: [] }, (zone) => renderDeviceApprovedEmail(input, zone, true));
      if (err) errors.push(err);
    }
    if (otherEmails.length) {
      const err = await deliverOperationEmail({ to: otherEmails, cc: [], bcc: [], channelIds: [] }, (zone) => renderDeviceApprovedEmail(input, zone, false));
      if (err) errors.push(err);
    }
    if (errors.length) failed("approved", deviceId, username, [...new Set(errors)].join("; "));
  } catch (e) {
    failed("approved", deviceId, username, e instanceof Error ? e.message : String(e));
  }
}
