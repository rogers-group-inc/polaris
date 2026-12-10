/**
 * tests/unit/deviceRegistrationEmail.test.ts — the browser registration
 * emails (business rules 212(c) and 212(d)): "a browser is waiting" with its
 * Review request button; "registered" in the person's and the approvers'
 * wording for each way a browser gets registered; and the person's own
 * waiting / rejected / de-registered / code emails, and "settings changed".
 */

import { describe, it, expect } from "vitest";
import {
  renderDeviceApprovedEmail,
  renderDeviceRejectedEmail,
  renderDeviceReplacedEmail,
  renderDeviceRequestedEmail,
  renderGateSettingsChangedEmail,
  renderRequestReceivedEmail,
  renderSelfRegisterCodeEmail,
} from "../../src/utils/deviceRegistrationEmail.js";

const facts = {
  username: "jsmith",
  userDisplayName: "Jane Smith",
  deviceName: "Work laptop",
  browser: "Chrome on Windows",
  thumbprint: "7c0e-b14a",
};
const requested = {
  ...facts,
  requestedAt: new Date("2026-12-08T14:14:00Z"),
  expiresAt: new Date("2026-12-08T14:29:00Z"),
  ip: "203.0.113.40",
  authProvider: "azure",
  approveUrl: "https://polaris.example.com/device-approve.html?id=dev-1",
  hostLabel: "polaris.example.com",
};
const approved = {
  ...facts,
  how: "approved" as const,
  approvedBy: "mlopez" as string | null,
  approvedByName: "Maria Lopez" as string | null,
  approvedAt: new Date("2026-12-08T14:16:00Z"),
  ip: "203.0.113.40",
  maskedEmail: null as string | null,
  lifetimeDays: 30,
  browsersUrl: "https://polaris.example.com/users.html?devices=u1" as string | null,
  hostLabel: null,
};

describe("browser waiting email (approvers)", () => {
  it("names the user and thumbprint in the subject, and links the approval page", () => {
    const m = renderDeviceRequestedEmail(requested, "UTC");
    expect(m.subject).toContain("jsmith");
    expect(m.subject).toContain("7c0e-b14a");
    expect(m.html).toContain("Review request");
    expect(m.html).toContain('href="https://polaris.example.com/device-approve.html?id=dev-1"');
    expect(m.text).toContain("https://polaris.example.com/device-approve.html?id=dev-1");
    expect(m.html).toContain("Azure SAML");
    expect(m.html).toContain("203.0.113.40");
  });

  it("has no button without a public URL (a relative link is useless in mail)", () => {
    const m = renderDeviceRequestedEmail({ ...requested, approveUrl: null }, "UTC");
    expect(m.html).not.toContain("Review request");
    expect(m.html).not.toContain("device-approve.html");
  });

  it("escapes what the requester typed", () => {
    const m = renderDeviceRequestedEmail({ ...requested, deviceName: '<img src=x onerror="alert(1)">' }, "UTC");
    expect(m.html).not.toContain("<img src=x");
    expect(m.html).toContain("&lt;img");
  });

  it("renders times in the reader's zone", () => {
    const utc = renderDeviceRequestedEmail(requested, "UTC").text;
    const chicago = renderDeviceRequestedEmail(requested, "America/Chicago").text;
    expect(utc).not.toEqual(chicago);
  });
});

describe("browser registered email", () => {
  it("approved: the person is told by whom", () => {
    const m = renderDeviceApprovedEmail(approved, "UTC", true);
    expect(m.subject).toContain("Your browser was approved");
    expect(m.html).toContain("Approved by");
    expect(m.html).toContain("mlopez");
    expect(m.html).toContain("30 days unused");
    expect(m.html).not.toContain("device");
  });

  it("approved: the other approvers in the third person, with no button", () => {
    const m = renderDeviceApprovedEmail(approved, "UTC", false);
    expect(m.subject).toBe("Polaris: Browser approved for jsmith by Maria Lopez (7c0e-b14a)");
    // No display name: the username.
    expect(renderDeviceApprovedEmail({ ...approved, approvedByName: null }, "UTC", false).subject)
      .toBe("Polaris: Browser approved for jsmith by mlopez (7c0e-b14a)");
    // The owner's copy is unchanged.
    expect(renderDeviceApprovedEmail(approved, "UTC", true).subject).toBe("Polaris: Your browser was approved (7c0e-b14a)");
    expect(m.html).not.toContain("Your browser");
    expect(m.html).not.toContain("Open jsmith");
  });

  it("an enrollment code names its issuer", () => {
    const owner = renderDeviceApprovedEmail({ ...approved, how: "code" }, "UTC", true);
    expect(owner.subject).toContain("You registered a new browser");
    expect(owner.html).toContain("Enrollment code issued by");
    expect(renderDeviceApprovedEmail({ ...approved, how: "code" }, "UTC", false).subject).toBe("Polaris: Browser registered for jsmith with a code from Maria Lopez (7c0e-b14a)");
  });

  it("self: the Notify list sees the masked address, a warning, and a button to the person's browsers", () => {
    const self = { ...approved, how: "self" as const, approvedBy: null, approvedByName: null, maskedEmail: "j***@example.com" };
    const m = renderDeviceApprovedEmail(self, "UTC", false);
    expect(m.subject).toContain("Browser self-registered");
    expect(m.html).toContain("j***@example.com");
    expect(m.html).toContain("Not expected?");
    expect(m.html).toContain("Open jsmith&#39;s browsers");
    const owner = renderDeviceApprovedEmail(self, "UTC", true);
    expect(owner.html).toContain("Someone has your password and your email");
  });

  it("auto: says it was the internal network and the address", () => {
    const auto = { ...approved, how: "auto" as const, approvedBy: null, approvedByName: null };
    const m = renderDeviceApprovedEmail(auto, "UTC", false);
    expect(m.subject).toContain("Browser registered automatically");
    expect(m.html).toContain("internal network");
    expect(m.html).toContain("203.0.113.40");
  });

  it("no button without a public URL", () => {
    const self = { ...approved, how: "self" as const, browsersUrl: null };
    expect(renderDeviceApprovedEmail(self, "UTC", false).html).not.toContain("users.html");
  });
});

describe("the person's own emails", () => {
  it("waiting for approval: thumbprint and a warning if it wasn't them", () => {
    const m = renderRequestReceivedEmail(requested, "UTC");
    expect(m.subject).toContain("your browser is waiting for approval");
    expect(m.html).toContain("7c0e-b14a");
    expect(m.html).toContain("Wasn&#39;t you?");
  });

  it("not approved: names who rejected it", () => {
    const m = renderDeviceRejectedEmail({ ...facts, rejectedBy: "mlopez", rejectedByName: "Maria Lopez", requestedAt: new Date(), rejectedAt: new Date(), hostLabel: null }, "UTC");
    expect(m.subject).toContain("your browser was not approved");
    expect(m.html).toContain("mlopez");
  });

  it("de-registered to make room: names the new browser and the limit", () => {
    const m = renderDeviceReplacedEmail({ ...facts, replacedBy: "New laptop", approvedBy: "mlopez", at: new Date(), maxActive: 5, hostLabel: null }, "UTC");
    expect(m.subject).toContain("Work laptop was de-registered");
    expect(m.html).toContain("New laptop");
    expect(m.html).toContain("5 registered browsers");
  });

  it("the code email carries the code, and says it is single-use and only for this account", () => {
    const m = renderSelfRegisterCodeEmail({ username: "jsmith", deviceName: "Firefox on Linux", browser: "Firefox on Linux", ip: "203.0.113.40", code: "ABCDE-FGH23", expiresAt: new Date("2026-12-08T14:30:00Z"), hostLabel: null }, "UTC");
    expect(m.subject).toBe("Polaris: your registration code");
    expect(m.html).toContain("ABCDE-FGH23");
    expect(m.text).toContain("ABCDE-FGH23");
    expect(m.text).toContain("Works once, only for jsmith");
  });
});

describe("browser registration settings changed (approvers)", () => {
  it("lists each change as Setting / Was / Now, with who, from where and when", () => {
    const m = renderGateSettingsChangedEmail({
      changes: [{ label: "Self-Registration", from: "Off", to: "On" }, { label: "Registered browsers per person", from: "5", to: "10" }],
      actor: "mlopez", actorName: "Maria Lopez", ip: "10.1.2.3", deviceName: "Work laptop", at: new Date(),
      settingsUrl: "https://polaris.example.com/users.html?settings=browser-registration", hostLabel: null,
    }, "UTC");
    expect(m.subject).toBe("Polaris: browser registration settings changed by mlopez");
    for (const t of ["Setting", "Was", "Now", "Self-Registration", "Registered browsers per person", "Changed by", "10.1.2.3"]) expect(m.html).toContain(t);
    expect(m.text).toContain("Self-Registration: Off -> On");
    expect(m.html).toContain("settings=browser-registration");
  });
});
