/**
 * src/utils/deviceRegistrationEmail.ts — the browser-registration emails
 * (business rules 212(c) and 212(d)).
 *
 * To the approvers (the Notify list while Self-Registration is on):
 *   renderDeviceRequestedEmail   a browser is waiting for approval
 *   renderDeviceApprovedEmail    approved / registered with a code / self- or
 *                                auto-registered (forOwner = false)
 *   renderGateSettingsChangedEmail  the gate's settings were changed to let more in
 * To the person registering, always, whatever the lists say:
 *   renderRequestReceivedEmail   your browser is waiting for approval
 *   renderDeviceApprovedEmail    (forOwner = true) approved / you registered a new browser
 *   renderDeviceRejectedEmail    your browser was not approved
 *   renderDeviceReplacedEmail    one of your browsers was de-registered to make room
 *   renderSelfRegisterCodeEmail  the one-time code for Self-Registration
 *
 * Pure: input + the reader's time zone in, { subject, text, html } out. The
 * layout is the operation emails' (operationResultEmailLayout: a 640px card, a
 * coloured band, `{brand.header}` top right, a facts table, the "Sent by
 * Polaris" footer) plus a table-cell button. A button only OPENS a page — mail
 * scanners open every link, so nothing is ever approved by a GET.
 */

import { escapeHtml, formatLocalTime } from "./notificationTemplate.js";

export interface DeviceEmailFacts {
  username: string;
  userDisplayName: string | null;
  deviceName: string;
  browser: string;
  thumbprint: string;
}

export interface DeviceRequestedInput extends DeviceEmailFacts {
  requestedAt: Date;
  expiresAt: Date;
  ip: string | null;
  authProvider: string | null;
  /** Absolute /device-approve.html link; null (no POLARIS_PUBLIC_URL) = no button. */
  approveUrl: string | null;
  hostLabel: string | null;
}

/**
 * How a browser became registered:
 *   approved  an approver approved its request
 *   code      an enrollment code an approver issued
 *   self      Self-Registration: a code emailed to the account
 *   auto      Auto-Registration: signed in from an internal address
 */
/** "selfApproved": an approver approved their own browser (rule 212(e)). */
export type RegisteredHow = "approved" | "code" | "self" | "auto" | "selfApproved";

export interface DeviceApprovedInput extends DeviceEmailFacts {
  how: RegisteredHow;
  /** The approver's username (approved), or the code issuer's (code). Unused for self / auto. */
  approvedBy: string | null;
  approvedByName: string | null;
  approvedAt: Date;
  ip: string | null;
  /** The masked address a Self-Registration code went to. */
  maskedEmail: string | null;
  /** Days of no use before the browser expires. */
  lifetimeDays: number;
  /** The person's browsers in Users; null without POLARIS_PUBLIC_URL. */
  browsersUrl: string | null;
  hostLabel: string | null;
}

export interface DeviceRejectedInput extends DeviceEmailFacts {
  rejectedBy: string;
  rejectedByName: string | null;
  requestedAt: Date;
  rejectedAt: Date;
  hostLabel: string | null;
}

export interface DeviceReplacedInput extends DeviceEmailFacts {
  /** The browser approved in its place. */
  replacedBy: string;
  approvedBy: string;
  at: Date;
  maxActive: number;
  hostLabel: string | null;
}

export interface SelfRegisterCodeInput {
  username: string;
  deviceName: string;
  browser: string;
  ip: string | null;
  code: string;
  expiresAt: Date;
  hostLabel: string | null;
}

export interface GateChange {
  label: string;
  from: string;
  to: string;
}

export interface GateSettingsChangedInput {
  changes: GateChange[];
  actor: string;
  actorName: string | null;
  ip: string | null;
  deviceName: string | null;
  at: Date;
  /** Users › Settings; null without POLARIS_PUBLIC_URL. */
  settingsUrl: string | null;
  hostLabel: string | null;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const AMBER = "#d97706";
const AMBER_TEXT = "#b45309";
const GREEN = "#15803d";
const RED = "#b91c1c";
const BLUE = "#1d4ed8";

const PROVIDER_LABELS: Record<string, string> = {
  local: "Local account",
  ldap: "LDAP",
  azure: "Azure SAML",
  saml: "Azure SAML",
  oidc: "OIDC",
  "entra-proxy": "Entra App Proxy",
};

function who(username: string, name: string | null): string {
  return name && name !== username ? `${username} (${name})` : username;
}

type Fact = [string, string, boolean?];

function factsHtml(facts: Fact[]): string {
  const label = 'style="padding:5px 14px 5px 0;font-size:13px;color:#6b7280;vertical-align:top;white-space:nowrap"';
  const value = 'style="padding:5px 0;font-size:13px;color:#1f2430;vertical-align:top"';
  const mono = 'style="padding:5px 0;font-family:Consolas,Menlo,monospace;font-size:15px;font-weight:700;letter-spacing:1px;color:#1f2430"';
  return (
    '<table role="presentation" cellpadding="0" cellspacing="0">' +
    facts.map(([k, v, isMono]) => `<tr><td ${label}>${escapeHtml(k)}</td><td ${isMono ? mono : value}>${escapeHtml(v)}</td></tr>`).join("") +
    "</table>"
  );
}

function layout(opts: {
  band: string;
  headline: string;
  headlineColor: string;
  summary: string;
  /** Raw HTML placed between the summary and the facts (the code box, the change table). */
  lead?: string;
  facts: Fact[];
  zone: string | null;
  button: { label: string; url: string } | null;
  warn: string | null;
  why: string;
  hostLabel: string | null;
}): string {
  const button = opts.button
    ? '<tr><td style="padding:16px 22px 4px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>' +
      `<td style="border-radius:6px;background:${BLUE}"><a href="${escapeHtml(opts.button.url)}" ` +
      'style="display:inline-block;padding:11px 18px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none">' +
      `${escapeHtml(opts.button.label)}</a></td></tr></table></td></tr>`
    : "";
  const warn = opts.warn
    ? '<tr><td style="padding:12px 22px 4px"><div style="padding:10px 12px;border-radius:8px;background:#fef3c7;font-size:13px;color:#78350f">' +
      `${escapeHtml(opts.warn)}</div></td></tr>`
    : "";
  const footer = `${escapeHtml(opts.why)} Sent by Polaris${opts.hostLabel ? " · " + escapeHtml(opts.hostLabel) : ""}`;
  return [
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8;padding:16px 0;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif">',
    '<tr><td align="center">',
    '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="width:640px;max-width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden">',
    `<tr><td style="background:${opts.band};height:5px;line-height:5px;font-size:0">&nbsp;</td></tr>`,
    '<tr><td style="padding:18px 22px 6px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>',
    '<td style="vertical-align:top">',
    '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#4b5563;font-weight:700">Browser registration</div>',
    `<div style="font-size:19px;font-weight:600;color:${opts.headlineColor};margin-top:4px">${escapeHtml(opts.headline)}</div>`,
    `<div style="font-size:14px;color:#1f2430;margin-top:6px">${escapeHtml(opts.summary)}</div>`,
    "</td>",
    '<td style="text-align:right;vertical-align:top">{brand.header}</td>',
    "</tr></table></td></tr>",
    opts.lead ? `<tr><td style="padding:14px 22px 4px">${opts.lead}</td></tr>` : "",
    '<tr><td style="padding:10px 22px 4px">',
    factsHtml(opts.facts),
    opts.zone ? `<div style="font-size:12px;color:#6b7280;margin-top:6px">Times are shown in ${escapeHtml(opts.zone)}.</div>` : "",
    "</td></tr>",
    button,
    warn,
    `<tr><td style="padding:16px 22px 18px;font-size:12px;color:#6b7280;border-top:1px solid #e5e7eb;margin-top:12px">${footer}</td></tr>`,
    "</table></td></tr></table>",
  ].join("");
}

function factsText(facts: Fact[]): string {
  return facts.map(([k, v]) => `${k}: ${v}`).join("\n");
}

function textBody(parts: Array<string | null | undefined>): string {
  return parts.filter((p): p is string => p !== null && p !== undefined).join("\n");
}

const OWNER_WHY = "You get this email because a browser asked to register to your Polaris account.";
const APPROVER_WHY = "You get this email because you approve browsers in Polaris.";

// ─── To the approvers ────────────────────────────────────────────────────────

/** "A browser is waiting for approval" — to each approver. */
export function renderDeviceRequestedEmail(input: DeviceRequestedInput, zone: string): RenderedEmail {
  const user = who(input.username, input.userDisplayName);
  const facts: Fact[] = [
    ["User", user],
    ["Name", input.deviceName],
    ["Browser", input.browser],
    ["Thumbprint", input.thumbprint, true],
    ["Requested", formatLocalTime(input.requestedAt, zone)],
  ];
  if (input.ip) facts.push(["From address", input.ip]);
  if (input.authProvider) facts.push(["Signed in with", PROVIDER_LABELS[input.authProvider] ?? input.authProvider]);
  facts.push(["Request expires", formatLocalTime(input.expiresAt, zone)]);
  const summary = `${input.username} asked to register a new browser. Polaris shows them nothing on it until someone approves it.`;
  const warn = `Before you approve, ask ${input.username} to read you the thumbprint on their screen. If it doesn't match, reject the request.`;
  const html = layout({
    band: AMBER, headline: "A browser is waiting for approval", headlineColor: AMBER_TEXT, summary, facts, zone,
    button: input.approveUrl ? { label: "Review request", url: input.approveUrl } : null, warn, why: APPROVER_WHY, hostLabel: input.hostLabel,
  });
  const text = textBody([
    "A browser is waiting for approval", "", summary, "", factsText(facts), `Times are shown in ${zone}.`, "",
    input.approveUrl ? `Review request: ${input.approveUrl}` : "Approve it in Polaris: Users, then the person's Browsers.",
    "", warn, "", APPROVER_WHY,
  ]);
  return { subject: `Polaris: ${input.username} is waiting for a browser approval (${input.thumbprint})`, text, html };
}

function howText(input: DeviceApprovedInput, forOwner: boolean): string {
  switch (input.how) {
    case "approved": return `Approved by ${who(input.approvedBy ?? "?", input.approvedByName)}`;
    case "code": return `Enrollment code issued by ${who(input.approvedBy ?? "?", input.approvedByName)}`;
    case "self": return forOwner
      ? "With the code emailed to you"
      : `Self-registered with a code emailed to ${input.maskedEmail ?? "their address"}`;
    case "auto": return `Automatically, signed in from the internal network${input.ip ? ` (${input.ip})` : ""}`;
    case "selfApproved": return forOwner ? "You approved it yourself" : "Approved by themselves (no other approver was asked)";
  }
}

/**
 * A browser became registered. `forOwner`: the person's own copy, sent
 * whatever the approver lists say; otherwise the approvers' (Notify list's).
 */
export function renderDeviceApprovedEmail(input: DeviceApprovedInput, zone: string, forOwner: boolean): RenderedEmail {
  const facts: Fact[] = [];
  if (!forOwner) facts.push(["User", who(input.username, input.userDisplayName)]);
  facts.push(["Name", input.deviceName], ["Browser", input.browser], ["Thumbprint", input.thumbprint]);
  if (input.ip) facts.push(["From", input.ip]);
  facts.push(["How", howText(input, forOwner)]);
  facts.push(["Registered", formatLocalTime(input.approvedAt, zone)]);
  facts.push(["Stays registered", `Until it goes ${input.lifetimeDays} days unused`]);

  const unattended = input.how === "self" || input.how === "auto" || input.how === "selfApproved";
  let headline: string;
  let summary: string;
  if (forOwner) {
    headline = input.how === "approved" ? "Your browser was approved" : "You registered a new browser";
    summary = input.how === "approved"
      ? `${input.deviceName} was approved by ${input.approvedBy}. You can use Polaris on it now.`
      : `${input.deviceName} is now registered to your account, ${input.username}. You can use Polaris on it.`;
  } else if (input.how === "self") {
    headline = "Browser self-registered";
    summary = `${input.username} registered ${input.deviceName} with a code emailed to their own address. No approver was asked.`;
  } else if (input.how === "selfApproved") {
    headline = "Approver approved their own browser";
    summary = `${input.username} approved their own browser ${input.deviceName}. No other approver was asked.`;
  } else if (input.how === "auto") {
    headline = "Browser registered automatically";
    summary = `${input.username} signed in from the internal network, so ${input.deviceName} was registered without an approver.`;
  } else if (input.how === "code") {
    headline = "Browser registered";
    summary = `${input.username} registered ${input.deviceName} with an enrollment code issued by ${input.approvedBy}.`;
  } else {
    headline = "Browser approved";
    summary = `${input.username}'s browser ${input.deviceName} was approved by ${input.approvedBy}.`;
  }
  const warn = forOwner
    ? unattended
      ? "Wasn't you? Someone has your password and your email. Tell your administrator at once and change your password."
      : "Wasn't you? Tell your Polaris administrator now."
    : unattended
      ? "Not expected? Revoke it at once: that signs the browser out."
      : null;
  const button = !forOwner && unattended && input.browsersUrl ? { label: `Open ${input.username}'s browsers`, url: input.browsersUrl } : null;
  const why = forOwner
    ? "You get this email because a browser was registered to your Polaris account."
    : unattended
      ? "You get this email because you are on the browser registration Notify list (Users › Settings › Browser Registration)."
      : "You get this email because you approve browsers in Polaris.";
  const html = layout({ band: GREEN, headline, headlineColor: GREEN, summary, facts, zone, button, warn, why, hostLabel: input.hostLabel });
  const text = textBody([
    headline, "", summary, "", factsText(facts), `Times are shown in ${zone}.`,
    button ? `\n${button.label}: ${button.url}` : null, warn ? `\n${warn}` : null, "", why,
  ]);
  // The approvers' copy names who acted in the subject, so the inbox line
  // alone says who approved (or issued the code): the display name when the
  // account has one, else the username.
  const actor = input.approvedByName || input.approvedBy;
  const byWhom = !actor ? "" : input.how === "approved" ? ` by ${actor}` : input.how === "code" ? ` with a code from ${actor}` : "";
  const subject = forOwner
    ? `Polaris: ${headline} (${input.thumbprint})`
    : `Polaris: ${headline} for ${input.username}${byWhom} (${input.thumbprint})`;
  return { subject, text, html };
}

/** "Browser registration settings changed" — to the approvers. */
export function renderGateSettingsChangedEmail(input: GateSettingsChangedInput, zone: string): RenderedEmail {
  const th = 'style="text-align:left;padding:6px 14px 6px 0;font-size:13px;color:#6b7280;font-weight:600;border-bottom:1px solid #e5e7eb"';
  const td = 'style="padding:6px 14px 6px 0;font-size:13px;color:#1f2430"';
  const tdNow = `style="padding:6px 0;font-size:13px;color:${RED};font-weight:600"`;
  const lead =
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' +
    `<tr><th ${th}>Setting</th><th ${th}>Was</th><th ${th}>Now</th></tr>` +
    input.changes.map((c) => `<tr><td ${td}>${escapeHtml(c.label)}</td><td ${td}>${escapeHtml(c.from)}</td><td ${tdNow}>${escapeHtml(c.to)}</td></tr>`).join("") +
    "</table>";
  const facts: Fact[] = [["Changed by", who(input.actor, input.actorName)]];
  const from = [input.ip, input.deviceName ? `browser ${input.deviceName}` : null].filter(Boolean).join(", ");
  if (from) facts.push(["From", from]);
  facts.push(["When", formatLocalTime(input.at, zone)]);
  const summary = `${input.actor} changed browser registration so it is easier to use Polaris from a browser nobody approved.`;
  const warn = `Expected it? Nothing to do. If not, an administrator can change it back, and should revoke ${input.actor}'s browsers and reset their password.`;
  const html = layout({
    band: RED, headline: "Browser registration settings changed", headlineColor: RED, summary, lead, facts, zone,
    button: input.settingsUrl ? { label: "Open browser registration settings", url: input.settingsUrl } : null,
    warn, why: APPROVER_WHY, hostLabel: input.hostLabel,
  });
  const text = textBody([
    "Browser registration settings changed", "", summary, "",
    ...input.changes.map((c) => `${c.label}: ${c.from} -> ${c.to}`), "",
    factsText(facts), `Times are shown in ${zone}.`, "",
    input.settingsUrl ? `Open browser registration settings: ${input.settingsUrl}` : null, warn, "", APPROVER_WHY,
  ]);
  return { subject: `Polaris: browser registration settings changed by ${input.actor}`, text, html };
}

// ─── To the person registering ───────────────────────────────────────────────

/** "Your browser is waiting for approval" — to the person who asked. */
export function renderRequestReceivedEmail(input: DeviceRequestedInput, zone: string): RenderedEmail {
  const facts: Fact[] = [
    ["Name", input.deviceName],
    ["Browser", input.browser],
  ];
  if (input.ip) facts.push(["From", input.ip]);
  facts.push(["Thumbprint", input.thumbprint, true], ["Requested", formatLocalTime(input.requestedAt, zone)]);
  const summary = `You asked to register ${input.deviceName}, ${input.username}. Your approvers have been told; you'll get another email when they decide.`;
  const warn = "Wasn't you? Someone has your Polaris password. Change it and tell your administrator, so they reject this request.";
  const html = layout({
    band: AMBER, headline: "Your browser is waiting for approval", headlineColor: AMBER_TEXT, summary, facts, zone,
    button: null, warn, why: OWNER_WHY, hostLabel: input.hostLabel,
  });
  const text = textBody([
    "Your browser is waiting for approval", "", summary, "", factsText(facts), `Times are shown in ${zone}.`,
    "If an approver calls you, the thumbprint on your screen should match this one.", "", warn, "", OWNER_WHY,
  ]);
  return { subject: `Polaris: your browser is waiting for approval (${input.thumbprint})`, text, html };
}

/** "Your browser was not approved" — to the person who asked. */
export function renderDeviceRejectedEmail(input: DeviceRejectedInput, zone: string): RenderedEmail {
  const facts: Fact[] = [
    ["Name", input.deviceName],
    ["Browser", input.browser],
    ["Requested", formatLocalTime(input.requestedAt, zone)],
    ["Rejected by", who(input.rejectedBy, input.rejectedByName)],
    ["Rejected", formatLocalTime(input.rejectedAt, zone)],
  ];
  const summary = `${input.rejectedBy} rejected your request to register ${input.deviceName}. Polaris won't open on it.`;
  const after = `If this was your browser, ask ${input.rejectedBy} why, or request again from it.`;
  const html = layout({
    band: RED, headline: "Your browser was not approved", headlineColor: RED, summary, facts, zone,
    button: null, warn: after, why: OWNER_WHY, hostLabel: input.hostLabel,
  });
  const text = textBody(["Your browser was not approved", "", summary, "", factsText(facts), `Times are shown in ${zone}.`, "", after, "", OWNER_WHY]);
  return { subject: `Polaris: your browser was not approved (${input.thumbprint})`, text, html };
}

/** "One of your browsers was de-registered" — the per-person limit made room for a new one. */
export function renderDeviceReplacedEmail(input: DeviceReplacedInput, zone: string): RenderedEmail {
  const facts: Fact[] = [
    ["De-registered", input.deviceName],
    ["Browser", input.browser],
    ["Replaced by", input.replacedBy],
    ["Approved by", input.approvedBy],
    ["When", formatLocalTime(input.at, zone)],
  ];
  const summary = `You can have ${input.maxActive} registered browsers. ${input.approvedBy} approved ${input.replacedBy} and de-registered ${input.deviceName} to make room. It is signed out.`;
  const why = "You get this email because a browser registered to your Polaris account was de-registered.";
  const html = layout({ band: AMBER, headline: "One of your browsers was de-registered", headlineColor: AMBER_TEXT, summary, facts, zone, button: null, warn: null, why, hostLabel: input.hostLabel });
  const text = textBody(["One of your browsers was de-registered", "", summary, "", factsText(facts), `Times are shown in ${zone}.`, "", why]);
  return { subject: `Polaris: ${input.deviceName} was de-registered`, text, html };
}

/** The Self-Registration code — to the account's own address only. */
export function renderSelfRegisterCodeEmail(input: SelfRegisterCodeInput, zone: string): RenderedEmail {
  const lead =
    '<div style="font-family:Consolas,Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:4px;color:#1f2430;' +
    `background:#f3f4f6;border-radius:8px;padding:14px 0;text-align:center">${escapeHtml(input.code)}</div>` +
    `<div style="font-size:13px;color:#4b5563;margin-top:10px">Works once, only for ${escapeHtml(input.username)}, until ${escapeHtml(formatLocalTime(input.expiresAt, zone))}.</div>`;
  const facts: Fact[] = [["Name", input.deviceName], ["Browser", input.browser]];
  if (input.ip) facts.push(["Asked from", input.ip]);
  const summary = `Type this code on the Polaris screen that asked for it to register ${input.deviceName}.`;
  const warn = "Didn't ask for this? Someone has your Polaris password. Don't share the code: change your password and tell your administrator.";
  const why = "Polaris never asks for this code by phone or chat.";
  const html = layout({
    band: BLUE, headline: "Your registration code", headlineColor: BLUE, summary, lead, facts, zone: null,
    button: null, warn, why, hostLabel: input.hostLabel,
  });
  const text = textBody([
    "Your registration code", "", summary, "", input.code,
    `Works once, only for ${input.username}, until ${formatLocalTime(input.expiresAt, zone)} (${zone}).`, "",
    factsText(facts), "", warn, "", why,
  ]);
  return { subject: "Polaris: your registration code", text, html };
}
