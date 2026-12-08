/**
 * tests/unit/deviceApproverService.test.ts — who approves registered devices
 * (business rule 212(c)): the list's parse, its resolution (administrators,
 * roles, tags, named accounts, de-duplicated), and the save rule — at least
 * one approver must have an email address, or a waiting device tells nobody.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

type Recip = { id: string; email: string | null };
const h = vi.hoisted(() => ({
  setting: null as unknown,
  saved: [] as unknown[],
  roles: [] as Array<{ id: string; permissions: Record<string, string> }>,
  users: [] as Array<{ id: string }>,
  byRole: {} as Record<string, Recip[]>,
  byTag: {} as Record<string, Recip[]>,
  byId: {} as Record<string, Recip>,
  events: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: async () => (h.setting === null ? null : { value: h.setting }),
      upsert: async (args: { create: { value: unknown } }) => { h.setting = args.create.value; h.saved.push(args.create.value); },
    },
    role: {
      findMany: async (args: { where?: { id?: { in: string[] } } }) =>
        h.roles.filter((r) => !args?.where?.id || args.where.id.in.includes(r.id)),
    },
    user: {
      findMany: async (args: { where?: { id?: { in: string[] } } }) =>
        h.users.filter((u) => !args?.where?.id || args.where.id.in.includes(u.id)),
    },
  },
}));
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
} from "../../src/services/deviceApproverService.js";

const ADMIN = { users: "fullwrite", roles: "fullwrite" };

beforeEach(() => {
  h.setting = null;
  h.saved = [];
  h.events = [];
  h.roles = [{ id: "r-admin", permissions: ADMIN }, { id: "r-help", permissions: { users: "read" } }];
  h.users = [{ id: "u-named" }];
  h.byRole = { "r-admin": [{ id: "u-admin", email: "admin@example.com" }], "r-help": [{ id: "u-help", email: null }] };
  h.byTag = { "Service Desk": [{ id: "u-tag", email: "desk@example.com" }, { id: "u-admin", email: "admin@example.com" }] };
  h.byId = { "u-named": { id: "u-named", email: null } };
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

  it("summarizes approvers and those without an email address", async () => {
    expect(await summarizeDeviceApprovers({ admins: true, roleIds: ["r-help"], tags: [], userIds: ["u-named"] }))
      .toEqual({ approvers: 3, withoutEmail: 2 });
  });
});

describe("saveDeviceApproverConfig", () => {
  it("refuses a list that would email nobody — with administrators deselected", async () => {
    await expect(saveDeviceApproverConfig({ admins: false, roleIds: ["r-help"], tags: [], userIds: ["u-named"] }, "alice"))
      .rejects.toMatchObject({ httpStatus: 400, message: expect.stringMatching(/Nobody would be emailed/) });
    await expect(saveDeviceApproverConfig({ admins: false, roleIds: [], tags: [], userIds: [] }, "alice"))
      .rejects.toMatchObject({ httpStatus: 400 });
    expect(h.saved).toEqual([]);
  });

  it("accepts administrators deselected when someone else has an email address", async () => {
    const cfg = await saveDeviceApproverConfig({ admins: false, roleIds: [], tags: ["Service Desk"], userIds: [] }, "alice");
    expect(cfg).toEqual({ admins: false, roleIds: [], tags: ["Service Desk"], userIds: [] });
    expect(h.saved).toHaveLength(1);
  });

  it("drops role and account ids that no longer exist, and writes an Event", async () => {
    const cfg = await saveDeviceApproverConfig({ admins: true, roleIds: ["r-help", "r-gone"], tags: [], userIds: ["u-named", "u-gone"] }, "alice");
    expect(cfg.roleIds).toEqual(["r-help"]);
    expect(cfg.userIds).toEqual(["u-named"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.events.at(-1)).toMatchObject({ action: "settings.device_approvers_updated", actor: "alice" });
  });
});
