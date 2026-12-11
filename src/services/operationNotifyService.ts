/**
 * src/services/operationNotifyService.ts — who hears about a firmware upgrade
 * or a reboot, and through which email channel (business rules 93 / 115(e),
 * 2026-11-09).
 *
 * The upgrade and reboot dialogs build recipients with the automations' own
 * To / Cc / Bcc picker (public/js/recipient-picker.js), so the stored shape is
 * the automations' too — a `NotifySpec`:
 *   to   — users, addresses, roles, regions, tags, and the three DYNAMIC kinds
 *          resolved against the device (its region's users, its L<n> region's
 *          users, its responsible contacts) — the reboot action's To.
 *   cc / bcc — EmailRecipients (no dynamic kinds; they are fixed lists).
 *   channelIds — the EMAIL channels (SMTP / Microsoft 365) it goes out on.
 *          Empty = the install's oldest enabled email channel, as before.
 *          Push, Pushbullet, Teams and Slack are refused: these are emails.
 *
 * The spec is stored on the booking / run (`notifyRecipients`,
 * `notifyChannelIds`) and RESOLVED AT EACH SEND (`targetFor`), so a role or a
 * region reaches whoever holds it when the email goes. `notifyEmails` keeps the
 * To as resolved when the spec was saved — what the booking's CHECK counts and
 * what a send falls back to when the To resolves to nobody by then.
 *
 * `deliverOperationEmail` is the one sender: per chosen channel, one message
 * per To address in that reader's zone — or, with a Cc or Bcc, ONE message to
 * the whole To line in the install's zone (the automations' contract for the
 * same fields, rule 25).
 *
 * Each user's last spec per kind is remembered on the User
 * (`lastFirmwareNotify` / `lastRebootNotify`) and pre-fills the next dialog.
 *
 * The install's notification POLICY (business rule 217): one Setting row,
 * `operationNotifyPolicy` = { required, recipients }, edited on the Assets
 * page's Settings modal at `assetMonitorSettings:fullwrite`. While `required`
 * is on, no reboot or firmware upgrade goes ahead without emailing someone —
 * `enforceRunNotifyPolicy` refuses (or fills from the policy) a run started
 * now with no recipients, an automation's reboot booking gets the scheduled /
 * started notices it otherwise skips (`policyRequiresNotices`) — and the
 * policy's own To / Cc / Bcc are added to EVERY send by `targetFor`, so
 * bookings already pending hear the policy as it stands when each email goes.
 */

import { z } from "zod";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { REGION_TAG_PREFIX } from "../utils/tagNormalize.js";
import { emailRecipientsSchema, MAX_DEVICE_REGION_LEVELS } from "./notificationTypes.js";
import { listRecipientUsers, resolveRebootActionRecipients } from "./notificationRecipientService.js";
import { listRecipientCatalog } from "./notificationRuleService.js";
import { applyBrandLetterhead, sendEmailThroughChannel } from "./notificationDeliveryService.js";
import { resolveSummaryChannel } from "./quietTimeSummaryService.js";
import { resolveTimeZone, serverTimeZone } from "./userTimezoneService.js";
import { createSettingStore } from "./settingsStore.js";
import { logEvent } from "./eventLogService.js";

/** The channel types an upgrade / reboot email may go out on. */
const EMAIL_CHANNEL_TYPES = ["smtp", "oauth_m365"] as const;
const MAX_NOTIFY_CHANNELS = 5;
/** A resolved list's cap — a role or region can be large, nobody typed it. */
const MAX_RESOLVED = 200;

const notifyToSchema = emailRecipientsSchema.extend({
  recipientDeviceRegion: z.boolean().optional(),
  recipientDeviceRegionLevels: z.array(z.number().int().min(1).max(MAX_DEVICE_REGION_LEVELS)).max(MAX_DEVICE_REGION_LEVELS).optional(),
  recipientAssetContacts: z.boolean().optional(),
}).strict();

export const notifySpecSchema = z.object({
  to: notifyToSchema,
  cc: emailRecipientsSchema.optional().nullable(),
  bcc: emailRecipientsSchema.optional().nullable(),
  channelIds: z.array(z.string().max(100)).max(MAX_NOTIFY_CHANNELS).default([]),
}).strict();

export type NotifySpec = z.infer<typeof notifySpecSchema>;
/** The recipients half, as stored in `notifyRecipients` (channels live in their own column). */
export type NotifyRecipients = Omit<NotifySpec, "channelIds">;
export type NotifyKind = "firmware" | "reboot";

export interface NotifyTarget {
  to: string[];
  cc: string[];
  bcc: string[];
  channelIds: string[];
  /**
   * Rule 217: the policy's Always notify readers as a SEPARATE copy, through
   * the policy's own Delivery, when that differs from this send's channels
   * (`withPolicyRecipients`). Absent when they were merged into this one.
   */
  also?: NotifyTarget;
}

/** Every address a target reaches, its separate policy copy included. Pure. */
export function targetAddresses(t: NotifyTarget): string[] {
  return [...t.to, ...t.cc, ...t.bcc, ...(t.also ? targetAddresses(t.also) : [])];
}

// ─── Channels ─────────────────────────────────────────────────────────────────

/** Enabled email channels, oldest first — the first is the default. */
async function listNotifyChannels(): Promise<Array<{ id: string; name: string; type: string }>> {
  return prisma.notificationChannel.findMany({
    where: { enabled: true, type: { in: [...EMAIL_CHANNEL_TYPES] } },
    select: { id: true, name: true, type: true },
    orderBy: { createdAt: "asc" },
  });
}

/** Every chosen id must be an enabled email channel. 400 naming the first that is not. */
export async function assertNotifyChannels(ids: readonly string[]): Promise<string[]> {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) return [];
  const rows = await prisma.notificationChannel.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, type: true, enabled: true } });
  for (const id of unique) {
    const ch = rows.find((r) => r.id === id);
    if (!ch) throw new AppError(400, "A chosen delivery channel no longer exists");
    if (!(EMAIL_CHANNEL_TYPES as readonly string[]).includes(ch.type)) throw new AppError(400, `"${ch.name}" is not an email channel — upgrade and reboot notifications go out by email only`);
    if (!ch.enabled) throw new AppError(400, `"${ch.name}" is disabled`);
  }
  return unique;
}

// ─── Recipients ───────────────────────────────────────────────────────────────

function regionSnapshot(tags: string[]): string[] {
  return tags
    .filter((t) => t.toLowerCase().startsWith(REGION_TAG_PREFIX))
    .map((t) => t.slice(REGION_TAG_PREFIX.length))
    .filter(Boolean);
}

/** Resolve a spec's To / Cc / Bcc against the device, now. */
async function resolveNotifyRecipients(spec: NotifyRecipients, assetId: string): Promise<{ to: string[]; cc: string[]; bcc: string[] }> {
  const asset = await prisma.asset.findUnique({ where: { id: assetId }, select: { tags: true } });
  let contacts: string[] = [];
  if (spec.to.recipientAssetContacts) {
    // Lazy: contactService is heavy and nothing else here needs it.
    const { resolveContactEmailsForAsset } = await import("./contactService.js");
    contacts = await resolveContactEmailsForAsset(assetId);
  }
  const r = await resolveRebootActionRecipients(
    { ...spec.to, cc: spec.cc ?? null, bcc: spec.bcc ?? null },
    { assetRegionTags: regionSnapshot(asset?.tags ?? []), assetContactEmails: contacts, logCtx: { assetId, purpose: "operation-notify" } },
  );
  return { to: r.to.slice(0, MAX_RESOLVED), cc: r.cc.slice(0, MAX_RESOLVED), bcc: r.bcc.slice(0, MAX_RESOLVED) };
}

/** Typed addresses lower-cased and de-duplicated, as every other recipient list stores them. Pure. */
function lowerAddresses<T extends { addresses?: string[] }>(r: T): T {
  if (!r.addresses) return r;
  return { ...r, addresses: Array.from(new Set(r.addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))) };
}

/**
 * Validate a spec from a dialog for this device: its channels, and that its To
 * reaches at least one address right now. Answers what the booking / run
 * stores. 400 when the To resolves to nobody — a notification nobody receives
 * is the thing the box exists to prevent — UNLESS the install's policy is on
 * and its Always notify list reaches someone (rule 217): the dialogs show that
 * list locked in the boxes and send only what the operator added, so an
 * operator who adds nobody is booking with the policy's readers. The booking
 * then stores the policy's To (with the operator's own Cc / Bcc) and the
 * policy's Delivery when it names one.
 */
export async function prepareNotify(assetId: string, spec: NotifySpec): Promise<{ notifyEmails: string[]; notifyRecipients: NotifyRecipients; notifyChannelIds: string[] }> {
  const notifyChannelIds = await assertNotifyChannels(spec.channelIds);
  const recipients: NotifyRecipients = { to: lowerAddresses(spec.to), cc: spec.cc ? lowerAddresses(spec.cc) : null, bcc: spec.bcc ? lowerAddresses(spec.bcc) : null };
  const resolved = await resolveNotifyRecipients(recipients, assetId);
  if (resolved.to.length > 0) return { notifyEmails: resolved.to, notifyRecipients: recipients, notifyChannelIds };
  const policy = await getOperationNotifyPolicy();
  if (policy.required && policy.recipients) {
    const fromPolicy = await resolveNotifyRecipients(policy.recipients, assetId);
    // A policy that only Cc's someone still has a reader: they go on the To.
    const to = fromPolicy.to.length > 0 ? fromPolicy.to : [...fromPolicy.cc, ...fromPolicy.bcc];
    if (to.length > 0) {
      return {
        notifyEmails: to,
        notifyRecipients: { to: policy.recipients.to, cc: recipients.cc, bcc: recipients.bcc },
        // The operator added nobody: this is the list's email, so its Delivery
        // wins over the channel the dialog pre-ticks.
        notifyChannelIds: policy.channelIds.length > 0 ? policy.channelIds : notifyChannelIds,
      };
    }
  }
  throw new AppError(400, "The To recipients reach nobody with an email address — add a person or an address");
}

/**
 * Who a stored booking / run emails NOW. A stored spec is resolved afresh; if
 * it reaches nobody by then (a role emptied, a region redrawn) the To saved
 * with it is used, so someone still hears. No spec = the stored addresses
 * (plus an automation booking's Cc / Bcc). Never throws.
 */
export async function targetFor(row: {
  assetId: string;
  notifyEmails: string[];
  notifyRecipients?: unknown;
  notifyChannelIds?: string[] | null;
  notifyCc?: string[] | null;
  notifyBcc?: string[] | null;
}): Promise<NotifyTarget> {
  return withPolicyRecipients(await ownTargetFor(row), row.assetId);
}

async function ownTargetFor(row: Parameters<typeof targetFor>[0]): Promise<NotifyTarget> {
  const channelIds = row.notifyChannelIds ?? [];
  const fallback: NotifyTarget = { to: row.notifyEmails, cc: row.notifyCc ?? [], bcc: row.notifyBcc ?? [], channelIds };
  if (!row.notifyRecipients) return fallback;
  const parsed = notifySpecSchema.omit({ channelIds: true }).safeParse(row.notifyRecipients);
  if (!parsed.success) return fallback;
  try {
    const r = await resolveNotifyRecipients(parsed.data, row.assetId);
    return { to: r.to.length > 0 ? r.to : row.notifyEmails, cc: r.cc, bcc: r.bcc, channelIds };
  } catch (err) {
    logger.warn({ err, assetId: row.assetId }, "operation notify: recipients could not be resolved — using the addresses saved with the booking");
    return fallback;
  }
}

// ─── The install's policy (business rule 217) ─────────────────────────────────

const OPERATION_NOTIFY_POLICY_KEY = "operationNotifyPolicy";

export interface OperationNotifyPolicy {
  /** true = every reboot and firmware upgrade emails someone. */
  required: boolean;
  /** Who always hears while `required` is on (null = nobody added). */
  recipients: NotifyRecipients | null;
  /**
   * The Always notify list's Delivery: the email channels its copy goes
   * through. Empty = the install's default email channel. When a send's own
   * channels are the same, the list rides that one message; when they differ,
   * the list gets its own copy through these (`withPolicyRecipients`).
   */
  channelIds: string[];
}

const policyRecipientsSchema = notifySpecSchema.omit({ channelIds: true });

/** Does a recipients spec name anyone at all (a list entry or a dynamic kind)? Pure. */
export function recipientsNameAnyone(r: NotifyRecipients | null | undefined): boolean {
  if (!r) return false;
  const any = (x: Record<string, unknown> | null | undefined): boolean =>
    !!x && Object.values(x).some((v) => (Array.isArray(v) ? v.length > 0 : v === true));
  return any(r.to as Record<string, unknown>) || any(r.cc as Record<string, unknown> | null) || any(r.bcc as Record<string, unknown> | null);
}

/** Pure — exported for tests. Anything but a literal `true` is off; unusable recipients read as none. */
export function parseOperationNotifyPolicy(raw: unknown): OperationNotifyPolicy {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const parsed = r.recipients ? policyRecipientsSchema.safeParse(r.recipients) : null;
  const recipients = parsed?.success && recipientsNameAnyone(parsed.data) ? parsed.data : null;
  const channelIds = Array.isArray(r.channelIds)
    ? Array.from(new Set(r.channelIds.filter((x): x is string => typeof x === "string" && x !== ""))).slice(0, MAX_NOTIFY_CHANNELS)
    : [];
  return { required: r.required === true, recipients, channelIds };
}

const policyStore = createSettingStore<OperationNotifyPolicy>({
  key: OPERATION_NOTIFY_POLICY_KEY,
  ttlMs: 10_000,
  parse: parseOperationNotifyPolicy,
});

export function invalidateOperationNotifyPolicyCache(): void {
  policyStore.invalidate();
}

/**
 * The policy as it stands. A settings outage reads as OFF — the
 * rebootSettingsService precedent: a settings read failure must not be the
 * reason a device cannot be rebooted or upgraded.
 */
export async function getOperationNotifyPolicy(): Promise<OperationNotifyPolicy> {
  try {
    return await policyStore.get();
  } catch (err) {
    logger.warn({ err }, "operation notify policy: read failed — treating it as off");
    return { required: false, recipients: null, channelIds: [] };
  }
}

export const operationNotifyPolicyInputSchema = z.object({
  required: z.boolean(),
  recipients: policyRecipientsSchema.nullable().optional(),
  // The list's Delivery (email channels). Omitted = keep what is stored.
  channelIds: z.array(z.string().min(1).max(64)).max(MAX_NOTIFY_CHANNELS).optional(),
}).strict();

export async function saveOperationNotifyPolicy(input: z.infer<typeof operationNotifyPolicyInputSchema>, actor: string): Promise<OperationNotifyPolicy> {
  const recipients = input.recipients && recipientsNameAnyone(input.recipients)
    ? { to: lowerAddresses(input.recipients.to), cc: input.recipients.cc ? lowerAddresses(input.recipients.cc) : null, bcc: input.recipients.bcc ? lowerAddresses(input.recipients.bcc) : null }
    : null;
  const before = await getOperationNotifyPolicy();
  const channelIds = input.channelIds === undefined ? before.channelIds : await assertNotifyChannels(input.channelIds);
  const saved = await policyStore.save({ required: input.required, recipients, channelIds });
  if (JSON.stringify(before) !== JSON.stringify(saved)) {
    await logEvent({
      action: "setting.operation_notify_policy_updated", resourceType: "setting", resourceName: OPERATION_NOTIFY_POLICY_KEY, actor, level: "info",
      message: saved.required
        ? `Reboots and firmware upgrades now always email someone${saved.recipients ? ", and the install's always-notify list" : ""}`
        : "Reboot and firmware upgrade emails are optional again",
      details: { before, after: saved },
    });
  }
  return saved;
}

/** true while the policy is on — an automation's reboot booking then sends its scheduled / started notices too. */
export async function policyRequiresNotices(): Promise<boolean> {
  return (await getOperationNotifyPolicy()).required;
}

/**
 * Merge one target into another: addresses compared case-blind, each address
 * on one line only (To beats Cc beats Bcc — a Bcc that is also on To would be
 * named by the footer otherwise, rule 60). Channels are the base's. Pure.
 */
export function mergeNotifyTargets(base: NotifyTarget, add: { to: string[]; cc: string[]; bcc: string[] }): NotifyTarget {
  const seen = new Set<string>();
  const take = (list: readonly string[]): string[] => {
    const out: string[] = [];
    for (const a of list) {
      const k = a.trim().toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(a);
    }
    return out;
  };
  const to = take([...base.to, ...add.to]).slice(0, MAX_RESOLVED);
  const cc = take([...base.cc, ...add.cc]).slice(0, MAX_RESOLVED);
  const bcc = take([...base.bcc, ...add.bcc]).slice(0, MAX_RESOLVED);
  return { to, cc, bcc, channelIds: base.channelIds };
}

/**
 * The policy's recipients for this device, now, with the list's Delivery
 * (`channelIds`, empty = the default email channel); null while the policy
 * adds nobody. Never throws.
 */
export async function policyRecipientsFor(assetId: string): Promise<{ to: string[]; cc: string[]; bcc: string[]; channelIds: string[] } | null> {
  const p = await getOperationNotifyPolicy();
  if (!p.required || !p.recipients) return null;
  try {
    return { ...(await resolveNotifyRecipients(p.recipients, assetId)), channelIds: p.channelIds };
  } catch (err) {
    logger.warn({ err, assetId }, "operation notify policy: its recipients could not be resolved — the operation's own recipients only");
    return null;
  }
}

/** A channel list as the sender will use it: empty = the default email channel's id. */
async function effectiveChannelIds(ids: readonly string[]): Promise<string[]> {
  if (ids.length > 0) return [...ids].sort();
  const ch = await resolveSummaryChannel(null, []);
  return ch ? [ch.id] : [];
}

/**
 * The policy's readers as their OWN copy (rule 217, Delivery): everyone the
 * send already reaches dropped (case-blind), and a policy with only a Cc /
 * Bcc still has a reader on the To. null when nobody is left. Pure.
 */
export function separatePolicyCopy(target: NotifyTarget, add: { to: string[]; cc: string[]; bcc: string[]; channelIds: string[] }): NotifyTarget | null {
  const seen = new Set([...target.to, ...target.cc, ...target.bcc].map((a) => a.trim().toLowerCase()));
  const fresh = (list: readonly string[]) => list.filter((a) => {
    const k = a.trim().toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  let to = fresh(add.to);
  let cc = fresh(add.cc);
  let bcc = fresh(add.bcc);
  if (to.length === 0) { to = [...cc, ...bcc]; cc = []; bcc = []; }
  if (to.length === 0) return null;
  return { to, cc, bcc, channelIds: add.channelIds };
}

/**
 * A target with the policy's recipients added (rule 217) — only to a send that
 * is going out anyway: an empty To stays empty, so nothing the operator turned
 * off starts emailing (a run started now is given recipients up front instead,
 * by `enforceRunNotifyPolicy`). When the policy's Delivery is the send's own
 * channels (or the policy names none), they ride the one message; when it
 * differs they get a separate copy through it (`also`).
 */
async function withPolicyRecipients(target: NotifyTarget, assetId: string): Promise<NotifyTarget> {
  if (target.to.length === 0) return target;
  const add = await policyRecipientsFor(assetId);
  if (!add) return target;
  if (add.channelIds.length > 0) {
    const [own, policy] = await Promise.all([effectiveChannelIds(target.channelIds), effectiveChannelIds(add.channelIds)]);
    if (own.join(",") !== policy.join(",")) {
      const also = separatePolicyCopy(target, add);
      return also ? { ...target, also } : target;
    }
  }
  return mergeNotifyTargets(target, add);
}

/**
 * A reboot or flash started NOW (rule 217): with recipients of its own it goes
 * as asked; with none, and the policy on, it takes the policy's — the To as
 * resolved now is what it stores (the "Email notifications" box the policy
 * locks on) — or is refused with a 400 when the policy names nobody. The
 * policy's Cc / Bcc are added at each send by `targetFor`.
 */
export async function enforceRunNotifyPolicy<T extends { notifyEmails: string[] }>(assetId: string, prepared: T): Promise<T | { notifyEmails: string[]; notifyRecipients: NotifyRecipients; notifyChannelIds: string[] }> {
  if (prepared.notifyEmails.length > 0) return prepared;
  const p = await getOperationNotifyPolicy();
  if (!p.required) return prepared;
  const refuse = "This install requires an email notification for every reboot and firmware upgrade — tick Email notifications and add a recipient";
  if (!p.recipients) throw new AppError(400, refuse);
  const resolved = await resolveNotifyRecipients(p.recipients, assetId);
  // A policy that only Cc's someone still has a reader: they go on the To.
  const to = resolved.to.length > 0 ? resolved.to : [...resolved.cc, ...resolved.bcc];
  if (to.length === 0) throw new AppError(400, `${refuse}. The install's always-notify list reaches nobody with an email address for this device`);
  // The policy alone addresses this run, so it goes through the policy's Delivery.
  return { notifyEmails: to, notifyRecipients: p.recipients, notifyChannelIds: p.channelIds };
}

// ─── Sending ──────────────────────────────────────────────────────────────────

type Render = (zone: string) => { subject: string; text: string; html: string };

/**
 * Send one email (rendered per reader zone) to a target through its channels.
 * Answers null when every message went, else why not. Never throws.
 */
export async function deliverOperationEmail(target: NotifyTarget, render: Render): Promise<string | null> {
  const own = await deliverOneTarget(target, render);
  // Rule 217: the Always notify list's separate copy, through its own Delivery.
  const also = target.also && target.to.length > 0 ? await deliverOneTarget(target.also, render) : null;
  if (!also) return own;
  return own ? `${own}; always-notify: ${also}` : `always-notify: ${also}`;
}

async function deliverOneTarget(target: NotifyTarget, render: Render): Promise<string | null> {
  if (target.to.length === 0) return null;
  let channels: Array<{ id: string; name: string; type: string; config: unknown }>;
  if (target.channelIds.length === 0) {
    const ch = await resolveSummaryChannel(null, []);
    if (!ch) return "no enabled email channel (SMTP or Microsoft 365) is configured";
    channels = [{ id: ch.id, name: "email", type: ch.type, config: ch.config }];
  } else {
    channels = await prisma.notificationChannel.findMany({
      where: { id: { in: target.channelIds }, enabled: true, type: { in: [...EMAIL_CHANNEL_TYPES] } },
      select: { id: true, name: true, type: true, config: true },
    });
    if (channels.length === 0) return "none of the chosen email channels is enabled any more";
  }

  const zoneOf = new Map<string, string>();
  if (!(target.cc.length || target.bcc.length)) {
    const users = await prisma.user.findMany({ where: { email: { in: target.to, mode: "insensitive" } }, select: { email: true, timezone: true, detectedTimezone: true } });
    for (const u of users) if (u.email) zoneOf.set(u.email.toLowerCase(), resolveTimeZone(u.timezone, u.detectedTimezone));
  }

  const failures: string[] = [];
  const many = channels.length > 1;
  for (const ch of channels) {
    const via = many ? `${ch.name}: ` : "";
    const send = async (to: string[], cc: string[], bcc: string[], zone: string) => {
      const r = render(zone);
      const msg = await applyBrandLetterhead({ to, ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}), subject: r.subject, text: r.text, html: r.html });
      await sendEmailThroughChannel({ type: ch.type, config: ch.config as Record<string, unknown> }, msg);
    };
    if (target.cc.length || target.bcc.length) {
      try { await send(target.to, target.cc, target.bcc, serverTimeZone()); }
      catch (err) { failures.push(`${via}${String((err as Error)?.message ?? err).slice(0, 200)}`); }
    } else {
      for (const address of target.to) {
        try { await send([address], [], [], zoneOf.get(address) ?? serverTimeZone()); }
        catch (err) { failures.push(`${via}${address}: ${String((err as Error)?.message ?? err).slice(0, 200)}`); }
      }
    }
  }
  return failures.length > 0 ? failures.join("; ") : null;
}

// ─── What the dialog pre-fills ────────────────────────────────────────────────

const KIND_FIELD = { firmware: "lastFirmwareNotify", reboot: "lastRebootNotify" } as const;

/** The addresses a spec names without a device: typed ones and users' own. */
async function staticAddresses(spec: NotifyRecipients): Promise<string[]> {
  const out = new Set<string>((spec.to.addresses ?? []).map((a) => a.toLowerCase()));
  if (spec.to.recipientUserIds?.length) {
    const users = await prisma.user.findMany({ where: { id: { in: spec.to.recipientUserIds } }, select: { email: true } });
    for (const u of users) if (u.email) out.add(u.email.trim().toLowerCase());
  }
  return Array.from(out);
}

/**
 * The spec this user last used for this kind, else themselves (as a user pill,
 * when they have an email address) on the default channel. `notifyEmails` is
 * its device-free addresses — what the group upgrade dialog, which has no
 * picker, pre-fills.
 */
export async function defaultNotifyFor(userId: string | null, kind: NotifyKind): Promise<{ notify: NotifySpec | null; notifyEmails: string[] }> {
  if (!userId) return { notify: null, notifyEmails: [] };
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, lastFirmwareNotify: true, lastRebootNotify: true } });
  if (!u) return { notify: null, notifyEmails: [] };
  const parsed = notifySpecSchema.safeParse(u[KIND_FIELD[kind]]);
  if (parsed.success) return { notify: parsed.data, notifyEmails: await staticAddresses(parsed.data) };
  const email = u.email?.trim().toLowerCase();
  if (!email) return { notify: null, notifyEmails: [] };
  return { notify: { to: { recipientUserIds: [userId] }, cc: null, bcc: null, channelIds: [] }, notifyEmails: [email] };
}

/**
 * Remember what this user just sent, for their next dialog. Best-effort: a
 * failed write never fails the upgrade / reboot / booking that called it.
 */
export async function rememberNotifyFor(userId: string | null | undefined, kind: NotifyKind, spec: NotifySpec): Promise<void> {
  if (!userId) return;
  const stored: NotifySpec = { ...spec, to: lowerAddresses(spec.to), cc: spec.cc ? lowerAddresses(spec.cc) : null, bcc: spec.bcc ? lowerAddresses(spec.bcc) : null };
  await prisma.user.update({ where: { id: userId }, data: { [KIND_FIELD[kind]]: stored as object }, select: { id: true } })
    .catch((err) => logger.warn({ err, userId, kind }, "could not remember the notification recipients"));
}

/**
 * What the dialog's picker needs, at `assets:write`: the region / role / tag
 * catalogue, the users (for pill labels and the typeahead's people), and the
 * email channels. The same lists the automations wizard reads behind
 * `automationManagement:read` — names only, no secrets; the users are what
 * `/contacts/search` already offers at `contacts:read`.
 */
export async function notifyPickerCatalog(): Promise<{
  catalog: Awaited<ReturnType<typeof listRecipientCatalog>>;
  users: Array<{ id: string; username: string; displayName: string | null; email: string | null }>;
  channels: Array<{ id: string; name: string; type: string }>;
}> {
  const [catalog, users, channels] = await Promise.all([listRecipientCatalog(), listRecipientUsers(), listNotifyChannels()]);
  return { catalog, users: users.map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, email: u.email })), channels };
}

/**
 * Everything the upgrade / reboot dialog opens with: what to pre-fill (this
 * user's last spec for the kind, else themselves), its device-free addresses
 * (`notifyEmails`, for a surface with no picker), and the picker's catalogue.
 */
export async function notifyDialogDefaults(userId: string | null, kind: NotifyKind): Promise<Awaited<ReturnType<typeof defaultNotifyFor>> & Awaited<ReturnType<typeof notifyPickerCatalog>> & { policy: OperationNotifyPolicy }> {
  // `policy` (rule 217): while `required`, the dialog locks "Email
  // notifications" on and lists who the install always adds.
  const [defaults, catalog, policy] = await Promise.all([defaultNotifyFor(userId, kind), notifyPickerCatalog(), getOperationNotifyPolicy()]);
  return { ...defaults, ...catalog, policy };
}
