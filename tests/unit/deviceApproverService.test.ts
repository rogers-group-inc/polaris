/**
 * tests/unit/deviceApproverService.test.ts — who approves registered devices
 * (business rule 212(c)): the list's parse, its resolution (administrators,
 * roles, tags, named accounts, de-duplicated), and the save rule — at least
 * one approver must be reachable (an email address, or a push device while Web
 * Push is on), or a waiting device tells nobody. Which roles may be chosen
 * (never readonly / restricted / a role an API token is bound to), and how each
 * approver is reached by their own preference. Also rule 212(e): who may
 * approve their own browser.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

type Recip = { id: string; email: string | null; notificationPreference?: string };
const h = vi.hoisted(() => ({
  setting: null as unknown,
  saved: [] as unknown[],
  roles: [] as Array<{ id: string; name: string; permissions: Record<string, string>; tokens?: number }>,
  pushSubs: [] as Array<{ userId: string }>,
  pushChannel: null as null | { enabled: boolean; config: Record<string, unknown> },
  users: [] as Array<{ id: string; role?: { name: string } }>,
  byRole: {} as Record<string, Recip[]>,
  byTag: {} as Record<string, Recip[]>,
  byId: {} as Record<string, Recip>,
  events: [] as Array<Record<string, unknown>>,
  roleOf: {} as Record<string, Record<string, string>>,
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: async () => (h.setting === null ? null : { value: h.setting }),
      upsert: async (args: { create: { value: unknown } }) => { h.setting = args.create.value; h.saved.push(args.create.value); },
    },
    role: {
      findMany: async (args: { where?: { id?: { in: string[] } } }) =>
        h.roles.filter((r) => !args?.where?.id || args.where.id.in.includes(r.id))
          .map((r) => ({ ...r, color: null, _count: { apiTokens: r.tokens ?? 0, users: 1 } })),
    },
    pushSubscription: {
      findMany: async (args: { where: { userId: { in: string[] } } }) =>
        h.pushSubs.filter((s) => args.where.userId.in.includes(s.userId)),
    },
    user: {
      findMany: async (args: { where?: { id?: { in: string[] } } }) =>
        h.users.filter((u) => !args?.where?.id || args.where.id.in.includes(u.id)),
      findUnique: async (args: { where: { id: string } }) =>
        h.roleOf[args.where.id] ? { role: { permissions: h.roleOf[args.where.id] } } : null,
    },
  },
}));
vi.mock("../../src/services/notificationChannelService.js", () => ({ getWebPushChannel: async () => h.pushChannel }));
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent: async (e: Record<string, unknown>) => void h.events.push(e) }));
vi.mock("../../src/services/notificationRecipientService.js", () => ({
  resolveUsersByRoles: async (ids: string[]) => ids.flatMap((id) => h.byRole[id] ?? []),
  resolveRecipientUsers: async (tags: string[]) => tags.flatMap((t) => h.byTag[t] ?? []),
  resolveRecipientUsersByIds: async (ids: string[]) => ids.map((id) => h.byId[id]).filter(Boolean),
}));

import {
  parseDeviceApproverConfig,
  resolveDeviceApprovers,
  isDeviceApprover,
  summarizeDeviceApprovers,
  saveDeviceApproverConfig,
  invalidateDeviceApproverCache,
  mayApproveOwnBrowser,
  roleIsChoosable,
  approverReach,
  listApproverChoices,
} from "../../src/services/deviceApproverService.js";

const ADMIN = { users: "fullwrite", roles: "fullwrite" };

beforeEach(() => {
  h.setting = null;
  h.saved = [];
  h.events = [];
  h.roles = [
    { id: "r-admin", name: "admin", permissions: ADMIN },
    { id: "r-help", name: "Help Desk", permissions: { users: "read" } },
    { id: "r-ro", name: "readonly", permissions: { users: "read" } },
    { id: "r-bot", name: "Integration bot", permissions: { users: "read" }, tokens: 1 },
  ];
  h.pushSubs = [];
  h.pushChannel = null;
  h.users = [{ id: "u-named", role: { name: "User" } }];
  h.byRole = {
    "r-admin": [{ id: "u-admin", email: "admin@example.com" }],
    "r-help": [{ id: "u-help", email: null }],
    "r-ro": [{ id: "u-ro", email: "ro@example.com" }],
    "r-bot": [{ id: "u-bot", email: "bot@example.com" }],
  };
  h.byTag = { "Service Desk": [{ id: "u-tag", email: "desk@example.com" }, { id: "u-admin", email: "admin@example.com" }] };
  h.byId = { "u-named": { id: "u-named", email: null } };
  h.roleOf = { "u-admin": ADMIN, "u-tag": { users: "read" }, "u-other": ADMIN };
  invalidateDeviceApproverCache();
});

describe("parseDeviceApproverConfig", () => {
  it("a missing or malformed row is administrators only", () => {
    expect(parseDeviceApproverConfig(undefined)).toEqual({ admins: true, roleIds: [], tags: [], userIds: [] });
    expect(parseDeviceApproverConfig("x")).toEqual({ admins: true, roleIds: [], tags: [], userIds: [] });
  });

  it("keeps admins off only when explicitly false, trims, de-duplicates case-blind and drops non-strings", () => {
    const c = parseDeviceApproverConfig({ admins: false, roleIds: [" a ", "a", 3, ""], tags: ["Desk", "desk"], userIds: null });
    expect(c).toEqual({ admins: false, roleIds: ["a"], tags: ["Desk"], userIds: [] });
    expect(parseDeviceApproverConfig({ admins: "no" }).admins).toBe(true);
  });

  it("caps each list at 200 entries of 128 characters", () => {
    const c = parseDeviceApproverConfig({ tags: Array.from({ length: 250 }, (_, i) => "t" + i + "x".repeat(200)) });
    expect(c.tags).toHaveLength(200);
    expect(c.tags[0]).toHaveLength(128);
  });
});

describe("resolution", () => {
  it("administrators come from admin-equivalent roles, and only when ticked", async () => {
    expect((await resolveDeviceApprovers({ admins: true, roleIds: [], tags: [], userIds: [] })).map((u) => u.id)).toEqual(["u-admin"]);
    expect(await resolveDeviceApprovers({ admins: false, roleIds: [], tags: [], userIds: [] })).toEqual([]);
  });

  it("is the union of roles, tags and named accounts, each person once", async () => {
    const list = await resolveDeviceApprovers({ admins: true, roleIds: ["r-help"], tags: ["Service Desk"], userIds: ["u-named"] });
    expect(list.map((u) => u.id).sort()).toEqual(["u-admin", "u-help", "u-named", "u-tag"]);
  });

  it("isDeviceApprover reads the stored list, and an absent account is never one", async () => {
    h.setting = { admins: false, roleIds: [], tags: [], userIds: ["u-named"] };
    expect(await isDeviceApprover("u-named")).toBe(true);
    expect(await isDeviceApprover("u-admin")).toBe(false);
    expect(await isDeviceApprover(null)).toBe(false);
    expect(await isDeviceApprover(undefined)).toBe(false);
  });

  it("summarizes approvers, how each is reached, and who cannot be", async () => {
    expect(await summarizeDeviceApprovers({ admins: true, roleIds: ["r-help"], tags: [], userIds: ["u-named"] }))
      .toEqual({ approvers: 3, withoutEmail: 2, byEmail: 1, byPush: 0, unreachable: 2, pushOn: false });
  });

  it("a push device makes an approver with no email address reachable, only while Web Push is on", async () => {
    h.byRole["r-help"] = [{ id: "u-help", email: null, notificationPreference: "push" }];
    h.pushSubs = [{ userId: "u-help" }];
    const cfg = { admins: false, roleIds: ["r-help"], tags: [], userIds: [] };
    expect((await summarizeDeviceApprovers(cfg)).unreachable).toBe(1);
    h.pushChannel = { enabled: true, config: { publicKey: "p", privateKey: "k" } };
    expect(await summarizeDeviceApprovers(cfg)).toMatchObject({ byPush: 1, unreachable: 0, pushOn: true });
  });

  it("a stored readonly or token-bound role resolves to nobody", async () => {
    const list = await resolveDeviceApprovers({ admins: false, roleIds: ["r-ro", "r-bot", "r-help"], tags: [], userIds: [] });
    expect(list.map((u) => u.id)).toEqual(["u-help"]);
  });
});

describe("mayApproveOwnBrowser (rule 212(e))", () => {
  beforeEach(() => {
    h.setting = { admins: true, roleIds: [], tags: ["Service Desk"], userIds: [] };
  });

  it("Nobody: never, not even an administrator", async () => {
    expect(await mayApproveOwnBrowser("u-admin", "off")).toBe(false);
  });

  it("Administrators: an approver whose role is admin-equivalent", async () => {
    expect(await mayApproveOwnBrowser("u-admin", "admins")).toBe(true);
    expect(await mayApproveOwnBrowser("u-tag", "admins")).toBe(false);
  });

  it("Any approver: anyone on the list, and nobody off it (an admin-equivalent role alone is not enough)", async () => {
    expect(await mayApproveOwnBrowser("u-tag", "approvers")).toBe(true);
    expect(await mayApproveOwnBrowser("u-other", "approvers")).toBe(false);
    expect(await mayApproveOwnBrowser("u-other", "admins")).toBe(false);
    expect(await mayApproveOwnBrowser(undefined, "approvers")).toBe(false);
  });
});

describe("saveDeviceApproverConfig", () => {
  it("refuses a list that would email nobody — with administrators deselected", async () => {
    await expect(saveDeviceApproverConfig({ admins: false, roleIds: ["r-help"], tags: [], userIds: ["u-named"] }, "alice"))
      .rejects.toMatchObject({ httpStatus: 400, message: expect.stringMatching(/can be notified/) });
    await expect(saveDeviceApproverConfig({ admins: false, roleIds: [], tags: [], userIds: [] }, "alice"))
      .rejects.toMatchObject({ httpStatus: 400 });
    expect(h.saved).toEqual([]);
  });

  it("accepts administrators deselected when someone else has an email address", async () => {
    const cfg = await saveDeviceApproverConfig({ admins: false, roleIds: [], tags: ["Service Desk"], userIds: [] }, "alice");
    expect(cfg).toEqual({ admins: false, roleIds: [], tags: ["Service Desk"], userIds: [] });
    expect(h.saved).toHaveLength(1);
  });

  it("drops role and account ids that no longer exist, and roles that may not be chosen, and writes an Event", async () => {
    const cfg = await saveDeviceApproverConfig({ admins: true, roleIds: ["r-help", "r-gone", "r-ro", "r-bot", "r-admin"], tags: [], userIds: ["u-named", "u-gone"] }, "alice");
    expect(cfg.roleIds).toEqual(["r-help"]);
    expect(cfg.userIds).toEqual(["u-named"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.events.at(-1)).toMatchObject({ action: "settings.device_approvers_updated", actor: "alice" });
  });
});

describe("Choose Roles", () => {
  it("roleIsChoosable: never readonly / restricted, a token-bound role, or an admin-equivalent one", () => {
    expect(roleIsChoosable({ name: "Help Desk", apiTokenCount: 0, adminEquivalent: false })).toBe(true);
    expect(roleIsChoosable({ name: "ReadOnly", apiTokenCount: 0, adminEquivalent: false })).toBe(false);
    expect(roleIsChoosable({ name: "restricted", apiTokenCount: 0, adminEquivalent: false })).toBe(false);
    expect(roleIsChoosable({ name: "Bot", apiTokenCount: 2, adminEquivalent: false })).toBe(false);
    expect(roleIsChoosable({ name: "Admins too", apiTokenCount: 0, adminEquivalent: true })).toBe(false);
  });

  it("listApproverChoices marks each role choosable or not", async () => {
    const { roles } = await listApproverChoices();
    expect(Object.fromEntries(roles.map((r) => [r.id, r.choosable]))).toEqual({ "r-admin": false, "r-help": true, "r-ro": false, "r-bot": false });
  });
});

describe("approverReach (each approver's own preference)", () => {
  it("email: email; push with a device: push only; any: both", () => {
    expect(approverReach({ email: "a@x", notificationPreference: "email" }, true)).toEqual({ email: true, push: false });
    expect(approverReach({ email: "a@x", notificationPreference: "push" }, true)).toEqual({ email: false, push: true });
    expect(approverReach({ email: "a@x", notificationPreference: "any" }, true)).toEqual({ email: true, push: true });
  });

  it("push with no device falls back to email; no address and no device reaches nobody", () => {
    expect(approverReach({ email: "a@x", notificationPreference: "push" }, false)).toEqual({ email: true, push: false });
    expect(approverReach({ email: null, notificationPreference: "push" }, false)).toEqual({ email: false, push: false });
    expect(approverReach({ email: null, notificationPreference: "email" }, true)).toEqual({ email: false, push: false });
  });
});
