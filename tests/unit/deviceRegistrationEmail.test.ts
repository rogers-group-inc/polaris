/**
 * tests/unit/deviceRegistrationEmail.test.ts — the two device registration
 * emails (business rule 212(c)): "a device is waiting" with its Review request
 * button, and "device approved" in the owner's and the approvers' wording.
 */

import { describe, it, expect } from "vitest";
import { renderDeviceApprovedEmail, renderDeviceRequestedEmail } from "../../src/utils/deviceRegistrationEmail.js";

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
  approvedBy: "mlopez",
  approvedByName: "Maria Lopez",
  approvedAt: new Date("2026-12-08T14:16:00Z"),
  viaCode: false,
  hostLabel: null,
};

describe("device waiting email", () => {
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

describe("device approved email", () => {
  it("tells the owner their device was approved, by whom — and has no 'Approved for' row", () => {
    const m = renderDeviceApprovedEmail(approved, "UTC", true);
    expect(m.html).toContain("Your device was approved");
    expect(m.html).toContain("Approved by");
    expect(m.html).toContain("mlopez");
    expect(m.html).not.toContain("Approved for");
  });

  it("tells the other approvers in the third person", () => {
    const m = renderDeviceApprovedEmail(approved, "UTC", false);
    expect(m.html).toContain("Device approved");
    expect(m.html).not.toContain("Your device");
    expect(m.html).toContain("jsmith");
  });

  it("a code redemption names the code's issuer", () => {
    const owner = renderDeviceApprovedEmail({ ...approved, viaCode: true }, "UTC", true);
    expect(owner.html).toContain("Your device is registered");
    expect(owner.html).toContain("Code issued by");
    const others = renderDeviceApprovedEmail({ ...approved, viaCode: true }, "UTC", false);
    expect(others.html).toContain("Device registered");
  });
});
