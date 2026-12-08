/**
 * src/utils/deviceRegistrationEmail.ts — the two device-registration emails
 * (business rule 212(c)): "a device is waiting for approval", to the
 * approvers, and "device approved" (or "registered with a code"), to the owner
 * and the other approvers.
 *
 * Pure: input + the reader's time zone in, { subject, text, html } out. The
 * layout is the operation emails' (operationResultEmailLayout: a 640px card, a
 * coloured band, `{brand.header}` top right, a facts table, the "Sent by
 * Polaris" footer) plus a table-cell button, the same bulletproof markup as the
 * alert email's Acknowledge button. The button only OPENS the approval page —
 * mail scanners open every link, so nothing is ever approved by a GET.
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

export interface DeviceApprovedInput extends DeviceEmailFacts {
  /** The approver's username, or the code issuer's when `viaCode`. */
  approvedBy: string;
  approvedByName: string | null;
  approvedAt: Date;
  viaCode: boolean;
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

function factsHtml(facts: Array<[string, string, boolean?]>): string {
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
  facts: Array<[string, string, boolean?]>;
  zone: string;
  button: { label: string; url: string } | null;
  warn: string | null;
  why: string;
  hostLabel: string | null;
}): string {
  const button = opts.button
    ? '<tr><td style="padding:16px 22px 4px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>' +
      `<td style="border-radius:6px;background:#1d4ed8"><a href="${escapeHtml(opts.button.url)}" ` +
      'style="display:inline-block;padding:11px 18px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none">' +
      `${escapeHtml(opts.button.label)}</a></td></tr></table></td></tr>`
    : "";
  const warn = opts.warn
    ? `<tr><td style="padding:10px 22px 4px;font-size:13px;color:${AMBER_TEXT}">${escapeHtml(opts.warn)}</td></tr>`
    : "";
  const footer = `${escapeHtml(opts.why)} Sent by Polaris${opts.hostLabel ? " · " + escapeHtml(opts.hostLabel) : ""}`;
  return [
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8;padding:16px 0;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif">',
    '<tr><td align="center">',
    '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="width:640px;max-width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden">',
    `<tr><td style="background:${opts.band};height:5px;line-height:5px;font-size:0">&nbsp;</td></tr>`,
    '<tr><td style="padding:18px 22px 6px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>',
    '<td style="vertical-align:top">',
    '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#4b5563;font-weight:700">Device registration</div>',
    `<div style="font-size:19px;font-weight:600;color:${opts.headlineColor};margin-top:4px">${escapeHtml(opts.headline)}</div>`,
    `<div style="font-size:14px;color:#1f2430;margin-top:6px">${escapeHtml(opts.summary)}</div>`,
    "</td>",
    '<td style="text-align:right;vertical-align:top">{brand.header}</td>',
    "</tr></table></td></tr>",
    '<tr><td style="padding:10px 22px 4px">',
    factsHtml(opts.facts),
    `<div style="font-size:12px;color:#6b7280;margin-top:6px">Times are shown in ${escapeHtml(opts.zone)}.</div>`,
    "</td></tr>",
    button,
    warn,
    `<tr><td style="padding:16px 22px 18px;font-size:12px;color:#6b7280;border-top:1px solid #e5e7eb">${footer}</td></tr>`,
    "</table></td></tr></table>",
  ].join("");
}

function factsText(facts: Array<[string, string, boolean?]>): string {
  return facts.map(([k, v]) => `${k}: ${v}`).join("\n");
}

/** "A device is waiting for approval" — to each approver. */
export function renderDeviceRequestedEmail(input: DeviceRequestedInput, zone: string): RenderedEmail {
  const user = who(input.username, input.userDisplayName);
  const facts: Array<[string, string, boolean?]> = [
    ["User", user],
    ["Device name", input.deviceName],
    ["Browser", input.browser],
    ["Thumbprint", input.thumbprint, true],
    ["Requested", formatLocalTime(input.requestedAt, zone)],
  ];
  if (input.ip) facts.push(["From address", input.ip]);
  if (input.authProvider) facts.push(["Signed in with", PROVIDER_LABELS[input.authProvider] ?? input.authProvider]);
  facts.push(["Request expires", formatLocalTime(input.expiresAt, zone)]);
  const summary = `${input.username} asked to register a new device. Polaris shows them nothing on it until someone approves it.`;
  const warn = `Before you approve, ask ${input.username} to read you the thumbprint on their screen. If it doesn't match, reject the request.`;
  const why = "You get this email because you can approve devices in Polaris.";
  const html = layout({
    band: AMBER,
    headline: "A device is waiting for approval",
    headlineColor: AMBER_TEXT,
    summary,
    facts,
    zone,
    button: input.approveUrl ? { label: "Review request", url: input.approveUrl } : null,
    warn,
    why,
    hostLabel: input.hostLabel,
  });
  const text = [
    "A device is waiting for approval",
    "",
    summary,
    "",
    factsText(facts),
    `Times are shown in ${zone}.`,
    "",
    input.approveUrl ? `Review request: ${input.approveUrl}` : "Approve it in Polaris: Users, then the person's Devices.",
    "",
    warn,
    "",
    why,
  ].join("\n");
  return { subject: `Polaris: ${input.username} is waiting for a device approval (${input.thumbprint})`, text, html };
}

/** "Device approved" — to the owner (`forOwner`) and to the other approvers. */
export function renderDeviceApprovedEmail(input: DeviceApprovedInput, zone: string, forOwner: boolean): RenderedEmail {
  const approver = who(input.approvedBy, input.approvedByName);
  const facts: Array<[string, string, boolean?]> = [
    ["User", who(input.username, input.userDisplayName)],
    ["Device name", input.deviceName],
    ["Browser", input.browser],
    ["Thumbprint", input.thumbprint],
    [input.viaCode ? "Code issued by" : "Approved by", approver],
    [input.viaCode ? "Registered" : "Approved", formatLocalTime(input.approvedAt, zone)],
  ];
  let headline: string;
  let summary: string;
  if (input.viaCode) {
    headline = forOwner ? "Your device is registered" : "Device registered";
    summary = forOwner
      ? `Your device ${input.deviceName} was registered with an enrollment code issued by ${input.approvedBy}. You can use Polaris on it now.`
      : `${input.username} registered ${input.deviceName} with an enrollment code issued by ${input.approvedBy}.`;
  } else {
    headline = forOwner ? "Your device was approved" : "Device approved";
    summary = forOwner
      ? `Your device ${input.deviceName} was approved by ${input.approvedBy}. You can use Polaris on it now.`
      : `${input.username}'s device ${input.deviceName} was approved by ${input.approvedBy}.`;
  }
  const why = forOwner
    ? "You get this email because a device was registered to your Polaris account. If this wasn't you, tell your Polaris administrator now."
    : "You get this email because you were asked to approve this device.";
  const html = layout({
    band: GREEN,
    headline,
    headlineColor: GREEN,
    summary,
    facts,
    zone,
    button: null,
    warn: null,
    why,
    hostLabel: input.hostLabel,
  });
  const text = [headline, "", summary, "", factsText(facts), `Times are shown in ${zone}.`, "", why].join("\n");
  const subject = forOwner ? `Polaris: ${headline} (${input.thumbprint})` : `Polaris: ${headline} for ${input.username} (${input.thumbprint})`;
  return { subject, text, html };
}
