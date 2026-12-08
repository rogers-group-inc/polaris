/**
 * tests/unit/deviceRegistrationNotify.test.ts — who gets the device
 * registration emails (business rule 212(c)), and that a mail failure is a
 * warning Event, never a thrown error.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  device: null as null | Record<string, unknown>,
  approverAccount: null as null | { id: string; displayName: string | null },
  approvers: [] as Array<{ id: string; email: string | null }>,
  sent: [] as Array<{ to: string[]; subject: string }>,
  deliverError: null as string | null,
  events: [] as Array<Record<string, unknown>>,
  base: "https://polaris.example.com" as string | null,
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    userDevice: { findUnique: async () => h.device },
    user: { findUnique: async () => h.approverAccount },
  },
}));
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent: async (e: Record<string, unknown>) => void h.events.push(e) }));
vi.mock("../../src/services/deviceApproverService.js", () => ({ resolveDeviceApprovers: async () => h.approvers }));
vi.mock("../../src/utils/publicUrl.js", () => ({ publicBaseUrl: () => h.base }));
vi.mock("../../src/services/operationNotifyService.js", () => ({
  deliverOperationEmail: async (target: { to: string[] }, render: (zone: string) => { subject: string }) => {
    if (h.deliverError) return h.deliverError;
    h.sent.push({ to: target.to, subject: render("UTC").subject });
    return null;
  },
}));

import { deviceApproveUrl, notifyDeviceApproved, notifyDeviceRequested } from "../../src/services/deviceRegistrationNotifyService.js";

beforeEach(() => {
  h.device = {
    id: "dev-1", userId: "u-owner", label: "Chrome on Windows", name: "Work laptop", thumbprint: "7c0e-b14a",
    lastIp: "203.0.113.40", authProvider: "local", firstSeenAt: new Date(), expiresAt: new Date(Date.now() + 900_000), approvedAt: new Date(),
    user: { username: "jsmith", displayName: "Jane Smith", email: "jsmith@example.com" },
  };
  h.approverAccount = { id: "u-a1", displayName: "Approver One" };
  h.approvers = [
    { id: "u-a1", email: "a1@example.com" },
    { id: "u-a2", email: "a2@example.com" },
    { id: "u-a3", email: "A2@example.com" }, // same address, different case
    { id: "u-a4", email: null },
    { id: "u-owner", email: "jsmith@example.com" }, // the owner is an approver too
  ];
  h.sent = [];
  h.events = [];
  h.deliverError = null;
  h.base = "https://polaris.example.com";
});

describe("deviceApproveUrl", () => {
  it("is the approval page under the public URL, and null without one", () => {
    expect(deviceApproveUrl("dev 1")).toBe("https://polaris.example.com/device-approve.html?id=dev%201");
    h.base = null;
    expect(deviceApproveUrl("dev-1")).toBeNull();
  });
});

describe("notifyDeviceRequested", () => {
  it("emails every approver with an address except the requester, each address once", async () => {
    await notifyDeviceRequested("dev-1");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].to).toEqual(["a1@example.com", "a2@example.com"]);
  });

  it("logs a warning Event (never throws) when no approver has an address", async () => {
    h.approvers = [{ id: "u-a4", email: null }];
    await expect(notifyDeviceRequested("dev-1")).resolves.toBeUndefined();
    expect(h.sent).toEqual([]);
    expect(h.events.at(-1)).toMatchObject({ action: "user.device.email_failed", level: "warning" });
  });

  it("logs a warning Event when delivery fails", async () => {
    h.deliverError = "No email channel is enabled";
    await notifyDeviceRequested("dev-1");
    expect(h.events.at(-1)).toMatchObject({ action: "user.device.email_failed", message: expect.stringContaining("No email channel") });
  });
});

describe("notifyDeviceApproved", () => {
  it("sends the owner their own copy and the other approvers theirs, never to the approver", async () => {
    await notifyDeviceApproved("dev-1", "approver1", false);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0].to).toEqual(["jsmith@example.com"]);
    expect(h.sent[1].to).toEqual(["a2@example.com"]);
  });

  it("an owner without an email address still lets the approvers hear", async () => {
    (h.device!.user as Record<string, unknown>).email = null;
    await notifyDeviceApproved("dev-1", "approver1", true);
    // Only the approvers' copy, and never to the owner's own account.
    expect(h.sent.map((s) => s.to)).toEqual([["a2@example.com"]]);
  });

  it("swallows a vanished device and a thrown error", async () => {
    h.device = null;
    await expect(notifyDeviceApproved("dev-1", "x", false)).resolves.toBeUndefined();
    h.device = { broken: true };
    await expect(notifyDeviceApproved("dev-1", "x", false)).resolves.toBeUndefined();
    expect(h.events.at(-1)).toMatchObject({ action: "user.device.email_failed" });
  });
});
