/**
 * tests/unit/deviceRegistrationNotify.test.ts — who gets the browser
 * registration emails (business rules 212(c) and 212(d)): the person ALWAYS
 * gets their own copy, whatever the lists say, and only that one if they are
 * on the list too; and a mail failure is a warning Event, never a throw.
 * Approvers are reached their own way (rule 39's preference): push to their
 * devices, email, or both; a push that reaches no device falls back to email,
 * and a dead subscription is pruned.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  device: null as null | Record<string, unknown>,
  device2: null as null | Record<string, unknown>,
  approverAccount: null as null | { id: string; displayName: string | null },
  approvers: [] as Array<{ id: string; email: string | null; notificationPreference?: string }>,
  pushOn: false,
  subs: [] as Array<{ userId: string; endpoint: string; p256dh: string; auth: string; surface: string | null }>,
  pushes: [] as Array<{ endpoint: string; title: string; url: string | null }>,
  pushFail: {} as Record<string, { gone?: boolean; message: string }>,
  pruned: [] as string[],
  sent: [] as Array<{ to: string[]; subject: string; text: string }>,
  deliverError: null as string | null,
  events: [] as Array<Record<string, unknown>>,
  base: "https://polaris.example.com" as string | null,
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    userDevice: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === "dev-2" ? h.device2 : h.device) },
    user: { findUnique: async () => h.approverAccount },
    pushSubscription: {
      findMany: async ({ where }: { where: { userId: { in: string[] } } }) => h.subs.filter((s) => where.userId.in.includes(s.userId)),
      deleteMany: async ({ where }: { where: { endpoint: string } }) => { h.pruned.push(where.endpoint); },
    },
  },
}));
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent: async (e: Record<string, unknown>) => void h.events.push(e) }));
vi.mock("../../src/services/deviceApproverService.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/deviceApproverService.js")>()),
  resolveDeviceApprovers: async () => h.approvers,
  webPushIsOn: async () => h.pushOn,
}));
vi.mock("../../src/services/notificationChannelService.js", () => ({
  getWebPushChannel: async () => ({ enabled: h.pushOn, config: { publicKey: "pub", privateKey: "priv" } }),
}));
vi.mock("../../src/services/notificationChannels/webPushChannel.js", () => ({
  sendWebPush: async (_v: unknown, t: { endpoint: string }, p: { title: string; url: string | null }) => {
    const f = h.pushFail[t.endpoint];
    if (f) throw Object.assign(new Error(f.message), { gone: f.gone });
    h.pushes.push({ endpoint: t.endpoint, title: p.title, url: p.url });
  },
}));
vi.mock("../../src/utils/publicUrl.js", () => ({ publicBaseUrl: () => h.base }));
vi.mock("../../src/services/operationNotifyService.js", () => ({
  deliverOperationEmail: async (target: { to: string[] }, render: (zone: string) => unknown) => {
    if (h.deliverError) return h.deliverError;
    const r = render("UTC") as { subject: string; text: string };
    h.sent.push({ to: target.to, subject: r.subject, text: r.text });
    return null;
  },
}));

import {
  deviceApproveUrl,
  maskEmail,
  notifyDeviceRegistered,
  notifyDeviceRejected,
  notifyDeviceReplaced,
  notifyDeviceRequested,
  notifyGateSettingsChanged,
  sendSelfRegisterCode,
  userBrowsersUrl,
} from "../../src/services/deviceRegistrationNotifyService.js";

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
  h.device2 = { ...h.device, id: "dev-2", name: "New laptop" };
  h.sent = [];
  h.events = [];
  h.deliverError = null;
  h.pushOn = false;
  h.subs = [];
  h.pushes = [];
  h.pushFail = {};
  h.pruned = [];
  h.base = "https://polaris.example.com";
});

describe("links and masking", () => {
  it("the approval page and the person's browsers are under the public URL, and null without one", () => {
    expect(deviceApproveUrl("dev 1")).toBe("https://polaris.example.com/device-approve.html?id=dev%201");
    expect(userBrowsersUrl("u-owner")).toBe("https://polaris.example.com/users.html?devices=u-owner");
    h.base = null;
    expect(deviceApproveUrl("dev-1")).toBeNull();
    expect(userBrowsersUrl("u-owner")).toBeNull();
  });

  it("maskEmail keeps the first letter and the domain", () => {
    expect(maskEmail("jsmith@example.com")).toBe("j***@example.com");
    expect(maskEmail("nope")).toBe("***");
  });
});

const subjectsTo = (addr: string) => h.sent.filter((m) => m.to.includes(addr)).map((m) => m.subject);

describe("notifyDeviceRequested", () => {
  it("emails every approver with an address except the person, each address once — and the person their own copy", async () => {
    await notifyDeviceRequested("dev-1");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0].to).toEqual(["a1@example.com", "a2@example.com"]);
    expect(h.sent[1].to).toEqual(["jsmith@example.com"]);
    expect(h.sent[1].subject).toContain("your browser is waiting for approval");
  });

  it("with no approver address the person still hears, and a warning Event is written", async () => {
    h.approvers = [{ id: "u-a4", email: null }];
    await expect(notifyDeviceRequested("dev-1")).resolves.toBeUndefined();
    expect(h.sent.map((m) => m.to)).toEqual([["jsmith@example.com"]]);
    expect(h.events.at(-1)).toMatchObject({ action: "user.device.email_failed", level: "warning" });
  });

  it("logs a warning Event when delivery fails", async () => {
    h.deliverError = "No email channel is enabled";
    await notifyDeviceRequested("dev-1");
    expect(h.events.at(-1)).toMatchObject({ action: "user.device.email_failed", message: expect.stringContaining("No email channel") });
  });
});

describe("notifyDeviceRegistered", () => {
  it("approved: the person their own copy, the other approvers theirs, never the approver", async () => {
    await notifyDeviceRegistered("dev-1", "approved", "approver1", { lifetimeDays: 30 });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0].to).toEqual(["jsmith@example.com"]);
    expect(h.sent[0].subject).toContain("Your browser was approved");
    expect(h.sent[1].to).toEqual(["a2@example.com"]);
  });

  it("self and auto: everyone on the list hears (no approver to leave out); the person once only", async () => {
    await notifyDeviceRegistered("dev-1", "self", null, { lifetimeDays: 30 });
    expect(subjectsTo("jsmith@example.com")).toEqual(["Polaris: You registered a new browser (7c0e-b14a)"]);
    expect(subjectsTo("a1@example.com")[0]).toContain("Browser self-registered");
    h.sent = [];
    await notifyDeviceRegistered("dev-1", "auto", null, { lifetimeDays: 30 });
    expect(subjectsTo("a2@example.com")[0]).toContain("Browser registered automatically");
    expect(subjectsTo("jsmith@example.com")).toHaveLength(1);
  });

  it("a person without an email address: the list still hears", async () => {
    (h.device!.user as Record<string, unknown>).email = null;
    await notifyDeviceRegistered("dev-1", "code", "approver1", { lifetimeDays: 30 });
    expect(h.sent.map((m) => m.to)).toEqual([["a2@example.com"]]);
  });

  it("swallows a vanished browser and a thrown error", async () => {
    h.device = null;
    await expect(notifyDeviceRegistered("dev-1", "approved", "x", { lifetimeDays: 30 })).resolves.toBeUndefined();
    h.device = { broken: true };
    await expect(notifyDeviceRegistered("dev-1", "approved", "x", { lifetimeDays: 30 })).resolves.toBeUndefined();
    expect(h.events.at(-1)).toMatchObject({ action: "user.device.email_failed" });
  });
});

describe("the person's other emails", () => {
  it("rejected and replaced go to the person only", async () => {
    await notifyDeviceRejected("dev-1", "approver1");
    await notifyDeviceReplaced("dev-1", "dev-2", "approver1", 5);
    expect(h.sent.map((m) => m.to)).toEqual([["jsmith@example.com"], ["jsmith@example.com"]]);
    expect(h.sent[0].subject).toContain("not approved");
    expect(h.sent[1].text).toContain("New laptop");
  });

  it("a person with no address gets nothing, and nothing fails", async () => {
    (h.device!.user as Record<string, unknown>).email = null;
    await notifyDeviceRejected("dev-1", "approver1");
    expect(h.sent).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it("the code goes to the one address given; a delivery failure is returned and logged without the code", async () => {
    const input = { email: "jsmith@example.com", username: "jsmith", deviceName: "Firefox", browser: "Firefox", ip: null, code: "ABCDE-FGH23", expiresAt: new Date() };
    expect(await sendSelfRegisterCode(input)).toBeNull();
    expect(h.sent.map((m) => m.to)).toEqual([["jsmith@example.com"]]);
    h.deliverError = "SMTP down";
    expect(await sendSelfRegisterCode(input)).toBe("SMTP down");
    expect(JSON.stringify(h.events)).not.toContain("ABCDE");
  });
});

describe("notifyGateSettingsChanged", () => {
  it("emails every approver, the actor included", async () => {
    await notifyGateSettingsChanged([{ label: "Self-Registration", from: "Off", to: "On" }], { actor: "approver1", userId: "u-a1", sessionDeviceId: undefined, ip: "10.0.0.1" });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].to).toEqual(["a1@example.com", "a2@example.com", "jsmith@example.com"]);
    expect(h.sent[0].subject).toContain("settings changed by approver1");
  });
});

describe("approvers reached their own way", () => {
  const sub = (userId: string, endpoint: string) => ({ userId, endpoint, p256dh: "k", auth: "a", surface: "desktop" });

  it("push preference with a device: a push to the approval page, no email; email preference still emailed", async () => {
    h.pushOn = true;
    h.approvers = [
      { id: "u-a1", email: "a1@example.com", notificationPreference: "push" },
      { id: "u-a2", email: "a2@example.com", notificationPreference: "email" },
    ];
    h.subs = [sub("u-a1", "https://push.example/1"), sub("u-a2", "https://push.example/2")];
    await notifyDeviceRequested("dev-1");
    expect(h.pushes).toEqual([{ endpoint: "https://push.example/1", title: "Polaris: browser waiting for approval", url: "/device-approve.html?id=dev-1" }]);
    expect(subjectsTo("a1@example.com")).toEqual([]);
    expect(subjectsTo("a2@example.com")).toHaveLength(1);
  });

  it("any: both a push and an email", async () => {
    h.pushOn = true;
    h.approvers = [{ id: "u-a1", email: "a1@example.com", notificationPreference: "any" }];
    h.subs = [sub("u-a1", "https://push.example/1")];
    await notifyGateSettingsChanged([], { actor: "x", userId: undefined, sessionDeviceId: undefined, ip: undefined });
    expect(h.pushes).toHaveLength(1);
    expect(subjectsTo("a1@example.com")).toHaveLength(1);
  });

  it("a push that reaches no device falls back to email; a dead subscription is pruned", async () => {
    h.pushOn = true;
    h.approvers = [{ id: "u-a1", email: "a1@example.com", notificationPreference: "push" }];
    h.subs = [sub("u-a1", "https://push.example/dead")];
    h.pushFail = { "https://push.example/dead": { gone: true, message: "410" } };
    await notifyDeviceRegistered("dev-1", "self", null, { lifetimeDays: 30 });
    expect(h.pruned).toEqual(["https://push.example/dead"]);
    expect(subjectsTo("a1@example.com")).toHaveLength(1);
  });

  it("Web Push off: a push-preferring approver is emailed", async () => {
    h.approvers = [{ id: "u-a1", email: "a1@example.com", notificationPreference: "push" }];
    h.subs = [sub("u-a1", "https://push.example/1")];
    await notifyDeviceRequested("dev-1");
    expect(h.pushes).toEqual([]);
    expect(subjectsTo("a1@example.com")).toHaveLength(1);
  });

  it("the approved push carries the email's subject, naming the approver", async () => {
    h.pushOn = true;
    h.approvers = [{ id: "u-a2", email: null, notificationPreference: "push" }];
    h.subs = [sub("u-a2", "https://push.example/2")];
    await notifyDeviceRegistered("dev-1", "approved", "approver1", { lifetimeDays: 30 });
    expect(h.pushes[0].title).toBe("Polaris: Browser approved for jsmith by Approver One (7c0e-b14a)");
  });
});
