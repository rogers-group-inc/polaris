/**
 * tests/unit/operationNotifyService.test.ts — who hears about a firmware
 * upgrade or a reboot, and through which email channel (business rules 93 /
 * 115(e), 2026-11-09): the picker spec is validated against the device when it
 * is saved, resolved again at each send (falling back to the To saved with it),
 * sent only on enabled EMAIL channels, and each user's last spec per kind
 * pre-fills their next dialog.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  class FakeAppError extends Error {
    httpStatus: number;
    constructor(status: number, msg: string) { super(msg); this.httpStatus = status; }
  }
  const state = {
    channels: [] as Array<{ id: string; name: string; type: string; enabled: boolean; config: object }>,
    oldest: { id: "ch-old", type: "smtp", config: {} } as Record<string, unknown> | null,
    users: [] as Array<Record<string, any>>,
    sent: [] as Array<{ via: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string; text: string }>,
    resolved: { to: ["a@example.com"], cc: [] as string[], bcc: [] as string[] },
    resolveCalls: [] as unknown[],
    failVia: new Set<string>(),
    /** Rule 217: a per-spec resolver (the policy's spec vs the operation's); null = `resolved` for every spec. */
    resolveBy: null as null | ((spec: any) => { to: string[]; cc: string[]; bcc: string[] }),
    policyRow: undefined as unknown,
    events: [] as Array<Record<string, unknown>>,
  };
  return { state, FakeAppError };
});

vi.mock("../../src/utils/errors.js", () => ({ AppError: h.FakeAppError }));
vi.mock("../../src/db.js", () => ({
  prisma: {
    notificationChannel: {
      findMany: vi.fn(async ({ where, select }: any) => h.state.channels.filter((c) =>
        (!where.id || where.id.in.includes(c.id)) && (where.enabled === undefined || c.enabled === where.enabled) && (!where.type || where.type.in.includes(c.type)))
        .map((c) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, (c as any)[k]])) : c))),
    },
    asset: { findUnique: vi.fn(async () => ({ tags: ["region:North", "core"] })) },
    setting: {
      findUnique: vi.fn(async () => (h.state.policyRow === undefined ? null : { value: h.state.policyRow })),
      upsert: vi.fn(async ({ create }: any) => { h.state.policyRow = create.value; return create; }),
    },
    user: {
      findMany: vi.fn(async ({ where }: any) => h.state.users.filter((u) =>
        where.id ? where.id.in.includes(u.id) : where.email.in.map((e: string) => e.toLowerCase()).includes(String(u.email).toLowerCase()))),
      findUnique: vi.fn(async ({ where }: any) => h.state.users.find((u) => u.id === where.id) ?? null),
      update: vi.fn(async ({ where, data }: any) => { Object.assign(h.state.users.find((u) => u.id === where.id)!, data); return { id: where.id }; }),
    },
  },
}));
vi.mock("../../src/services/notificationRecipientService.js", () => ({
  resolveRebootActionRecipients: vi.fn(async (spec: unknown, opts: unknown) => {
    h.state.resolveCalls.push({ spec, opts });
    return h.state.resolveBy ? h.state.resolveBy(spec) : h.state.resolved;
  }),
  listRecipientUsers: vi.fn(async () => [{ id: "u1", username: "alice", displayName: "Alice", email: "alice@example.com", pushDevices: 2 }]),
}));
vi.mock("../../src/services/notificationRuleService.js", () => ({
  listRecipientCatalog: vi.fn(async () => ({ regions: ["North"], regionLevels: { maxLevel: 1, byName: {} }, roles: [], tagCatalog: [] })),
}));
vi.mock("../../src/services/quietTimeSummaryService.js", () => ({ resolveSummaryChannel: vi.fn(async () => h.state.oldest) }));
vi.mock("../../src/services/notificationDeliveryService.js", () => ({
  applyBrandLetterhead: vi.fn(async (m: any) => m),
  sendEmailThroughChannel: vi.fn(async (ch: any, m: any) => {
    const via = (ch.config && ch.config.name) || ch.type;
    if (h.state.failVia.has(via)) throw new Error("SMTP 550");
    h.state.sent.push({ via, ...m });
  }),
}));
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent: vi.fn(async (e: Record<string, unknown>) => { h.state.events.push(e); }) }));
vi.mock("../../src/services/userTimezoneService.js", () => ({ resolveTimeZone: (tz: string) => tz, serverTimeZone: () => "America/Chicago" }));

import {
  prepareNotify, targetFor, deliverOperationEmail, defaultNotifyFor, rememberNotifyFor, notifyDialogDefaults, assertNotifyChannels,
  parseOperationNotifyPolicy, recipientsNameAnyone, mergeNotifyTargets, getOperationNotifyPolicy, saveOperationNotifyPolicy,
  invalidateOperationNotifyPolicyCache, enforceRunNotifyPolicy, policyRequiresNotices, policyRecipientsFor, separatePolicyCopy, targetAddresses,
} from "../../src/services/operationNotifyService.js";

const render = (zone: string) => ({ subject: "S", text: `zone ${zone}`, html: "<p/>" });
const SPEC = { to: { recipientRoles: ["role-noc"], recipientDeviceRegion: true }, cc: { addresses: ["boss@example.com"] }, bcc: null, channelIds: ["ch-smtp"] };

beforeEach(() => {
  h.state.channels = [
    { id: "ch-smtp", name: "Office SMTP", type: "smtp", enabled: true, config: { name: "Office SMTP" } },
    { id: "ch-m365", name: "M365", type: "oauth_m365", enabled: true, config: { name: "M365" } },
    { id: "ch-teams", name: "Teams", type: "teams", enabled: true, config: { name: "Teams" } },
    { id: "ch-push", name: "Push", type: "web_push", enabled: true, config: { name: "Push" } },
    { id: "ch-off", name: "Old SMTP", type: "smtp", enabled: false, config: { name: "Old SMTP" } },
  ];
  h.state.oldest = { id: "ch-old", type: "smtp", config: { name: "oldest" } };
  h.state.users = [];
  h.state.sent = [];
  h.state.resolved = { to: ["a@example.com"], cc: [], bcc: [] };
  h.state.resolveCalls = [];
  h.state.failVia = new Set();
  h.state.resolveBy = null;
  h.state.policyRow = undefined;
  h.state.events = [];
  invalidateOperationNotifyPolicyCache();
});

describe("channels", () => {
  it("accepts enabled SMTP / Microsoft 365 channels only — never push, Teams, or a disabled one", async () => {
    expect(await assertNotifyChannels(["ch-smtp", "ch-m365", "ch-smtp"])).toEqual(["ch-smtp", "ch-m365"]);
    await expect(assertNotifyChannels(["ch-push"])).rejects.toThrow(/not an email channel/);
    await expect(assertNotifyChannels(["ch-teams"])).rejects.toThrow(/not an email channel/);
    await expect(assertNotifyChannels(["ch-off"])).rejects.toThrow(/disabled/);
    await expect(assertNotifyChannels(["nope"])).rejects.toMatchObject({ httpStatus: 400 });
  });
});

describe("prepareNotify", () => {
  it("resolves the spec against the DEVICE (its region tags) and stores the spec, the channels and the To it reached", async () => {
    h.state.resolved = { to: ["noc1@example.com", "noc2@example.com"], cc: ["boss@example.com"], bcc: [] };
    const p = await prepareNotify("asset-1", SPEC);
    expect(p).toEqual({
      notifyEmails: ["noc1@example.com", "noc2@example.com"],
      notifyRecipients: { to: SPEC.to, cc: SPEC.cc, bcc: null },
      notifyChannelIds: ["ch-smtp"],
    });
    expect(h.state.resolveCalls[0]).toMatchObject({ opts: { assetRegionTags: ["North"] } });
  });

  it("refuses a To that reaches nobody with an address right now (400)", async () => {
    h.state.resolved = { to: [], cc: ["boss@example.com"], bcc: [] };
    await expect(prepareNotify("asset-1", SPEC)).rejects.toThrow(/reach nobody/);
  });

  // Rule 217: the dialogs show the Always notify list as LOCKED pills and send
  // only what the operator added — an empty own To books with the policy's readers.
  const BOARD = { to: { recipientRoles: ["role-change-board"] }, cc: null, bcc: { addresses: ["audit@example.com"] } };
  const byOwnOrBoard = (spec: any) => (spec?.recipientRoles?.[0] === "role-change-board"
    ? { to: ["board@example.com"], cc: [], bcc: ["audit@example.com"] }
    : { to: [], cc: [], bcc: [] });

  it("policy on: an empty own To books with the policy's To, the operator's own Cc, and the policy's Delivery", async () => {
    h.state.policyRow = { required: true, recipients: BOARD, channelIds: ["ch-m365"] };
    h.state.resolveBy = byOwnOrBoard;
    const p = await prepareNotify("asset-1", { to: {}, cc: { addresses: ["me@example.com"] }, bcc: null, channelIds: ["ch-smtp"] });
    expect(p).toEqual({
      notifyEmails: ["board@example.com"],
      notifyRecipients: { to: BOARD.to, cc: { addresses: ["me@example.com"] }, bcc: null },
      notifyChannelIds: ["ch-m365"],
    });
  });

  it("policy on with no Delivery of its own keeps the dialog's channels", async () => {
    h.state.policyRow = { required: true, recipients: BOARD };
    h.state.resolveBy = byOwnOrBoard;
    const p = await prepareNotify("asset-1", { to: {}, cc: null, bcc: null, channelIds: ["ch-smtp"] });
    expect(p.notifyChannelIds).toEqual(["ch-smtp"]);
  });

  it("policy off, or on with a list that reaches nobody: an empty To is still refused", async () => {
    h.state.policyRow = { required: false, recipients: BOARD };
    h.state.resolveBy = byOwnOrBoard;
    await expect(prepareNotify("asset-1", { to: {}, cc: null, bcc: null, channelIds: [] })).rejects.toThrow(/reach nobody/);
    invalidateOperationNotifyPolicyCache();
    h.state.policyRow = { required: true, recipients: { to: { addresses: ["x"] }, cc: null, bcc: null } };
    h.state.resolveBy = () => ({ to: [], cc: [], bcc: [] });
    await expect(prepareNotify("asset-1", { to: {}, cc: null, bcc: null, channelIds: [] })).rejects.toMatchObject({ httpStatus: 400 });
  });
});

describe("targetFor — resolved at each send", () => {
  it("a stored spec is resolved again; Cc / Bcc and the channels come with it", async () => {
    h.state.resolved = { to: ["new@example.com"], cc: ["boss@example.com"], bcc: ["audit@example.com"] };
    const t = await targetFor({ assetId: "a", notifyEmails: ["old@example.com"], notifyRecipients: { to: SPEC.to, cc: SPEC.cc, bcc: null }, notifyChannelIds: ["ch-m365"] });
    expect(t).toEqual({ to: ["new@example.com"], cc: ["boss@example.com"], bcc: ["audit@example.com"], channelIds: ["ch-m365"] });
  });

  it("a spec that reaches nobody by now falls back to the To saved with it", async () => {
    h.state.resolved = { to: [], cc: [], bcc: [] };
    const t = await targetFor({ assetId: "a", notifyEmails: ["saved@example.com"], notifyRecipients: { to: SPEC.to } });
    expect(t.to).toEqual(["saved@example.com"]);
  });

  it("no spec: the stored addresses, with an automation booking's Cc / Bcc", async () => {
    const t = await targetFor({ assetId: "a", notifyEmails: ["x@example.com"], notifyCc: ["c@example.com"], notifyBcc: [] });
    expect(t).toEqual({ to: ["x@example.com"], cc: ["c@example.com"], bcc: [], channelIds: [] });
    expect(h.state.resolveCalls).toHaveLength(0);
  });
});

describe("deliverOperationEmail", () => {
  it("no channel chosen: the oldest enabled email channel, one message per reader in their own zone", async () => {
    h.state.users = [{ id: "u", email: "a@example.com", timezone: "America/New_York", detectedTimezone: null }];
    const err = await deliverOperationEmail({ to: ["a@example.com", "b@example.com"], cc: [], bcc: [], channelIds: [] }, render);
    expect(err).toBeNull();
    expect(h.state.sent.map((m) => [m.via, m.to[0], m.text])).toEqual([
      ["oldest", "a@example.com", "zone America/New_York"],
      ["oldest", "b@example.com", "zone America/Chicago"],
    ]);
  });

  it("with a Cc or Bcc: ONE message to the whole To line, in the install's zone", async () => {
    await deliverOperationEmail({ to: ["a@example.com", "b@example.com"], cc: ["c@example.com"], bcc: ["d@example.com"], channelIds: [] }, render);
    expect(h.state.sent).toHaveLength(1);
    expect(h.state.sent[0]).toMatchObject({ to: ["a@example.com", "b@example.com"], cc: ["c@example.com"], bcc: ["d@example.com"], text: "zone America/Chicago" });
  });

  it("goes out on EACH chosen channel that is still enabled; a failure names the channel", async () => {
    h.state.failVia.add("M365");
    const err = await deliverOperationEmail({ to: ["a@example.com"], cc: [], bcc: [], channelIds: ["ch-smtp", "ch-m365", "ch-off"] }, render);
    expect(h.state.sent.map((m) => m.via)).toEqual(["Office SMTP"]);
    expect(err).toBe("M365: a@example.com: SMTP 550");
  });

  it("never falls back silently: chosen channels all disabled = an error, nothing sent", async () => {
    const err = await deliverOperationEmail({ to: ["a@example.com"], cc: [], bcc: [], channelIds: ["ch-off"] }, render);
    expect(err).toMatch(/none of the chosen email channels/);
    expect(h.state.sent).toHaveLength(0);
  });

  it("no email channel at all is an error, not a throw", async () => {
    h.state.oldest = null;
    expect(await deliverOperationEmail({ to: ["a@example.com"], cc: [], bcc: [], channelIds: [] }, render)).toMatch(/no enabled email channel/);
  });
});

describe("what the dialog pre-fills", () => {
  it("first time: the user themselves (a user pill), on the default channel", async () => {
    h.state.users = [{ id: "u1", email: "Alice@Example.com", lastFirmwareNotify: null, lastRebootNotify: null }];
    expect(await defaultNotifyFor("u1", "firmware")).toEqual({
      notify: { to: { recipientUserIds: ["u1"] }, cc: null, bcc: null, channelIds: [] },
      notifyEmails: ["alice@example.com"],
    });
    expect(await defaultNotifyFor(null, "reboot")).toEqual({ notify: null, notifyEmails: [] });
  });

  it("then the spec they last used — one per kind — with its device-free addresses for the group dialog", async () => {
    h.state.users = [{ id: "u1", email: "alice@example.com", lastFirmwareNotify: null, lastRebootNotify: null }];
    const fw = { to: { recipientUserIds: ["u1"], addresses: ["ops@example.com"], recipientDeviceRegion: true }, cc: null, bcc: null, channelIds: ["ch-m365"] };
    await rememberNotifyFor("u1", "firmware", fw);
    const got = await defaultNotifyFor("u1", "firmware");
    expect(got.notify).toEqual(fw);
    expect(got.notifyEmails.sort()).toEqual(["alice@example.com", "ops@example.com"]);
    // The reboot list is its own.
    expect((await defaultNotifyFor("u1", "reboot")).notify?.to).toEqual({ recipientUserIds: ["u1"] });
  });

  it("a remembered list carried over by the migration (typed addresses, no channels) still pre-fills", async () => {
    h.state.users = [{ id: "u1", email: "a@example.com", lastRebootNotify: { to: { addresses: ["noc@example.com"] }, channelIds: [] } }];
    expect((await defaultNotifyFor("u1", "reboot")).notify).toEqual({ to: { addresses: ["noc@example.com"] }, channelIds: [] });
  });

  it("no signed-in user (a bearer token) remembers nothing", async () => {
    await rememberNotifyFor(null, "firmware", SPEC);
    expect(h.state.users).toEqual([]);
  });

  it("the dialog's defaults carry the catalogue, the users without push counts, and the EMAIL channels only", async () => {
    h.state.users = [{ id: "u1", email: "a@example.com" }];
    const d = await notifyDialogDefaults("u1", "firmware");
    expect(d.catalog.regions).toEqual(["North"]);
    expect(d.users).toEqual([{ id: "u1", username: "alice", displayName: "Alice", email: "alice@example.com" }]);
    expect(d.channels.map((c) => c.id)).toEqual(["ch-smtp", "ch-m365"]);
  });
});

// ─── Business rule 217: the install's notification policy ────────────────────

const POLICY_SPEC = { to: { recipientRoles: ["role-change-board"] }, cc: null, bcc: { addresses: ["audit@example.com"] } };
/** The policy's spec resolves to the change board + audit; anything else to the operator's own. */
function resolveSplit(spec: any) {
  if (spec?.recipientRoles?.[0] === "role-change-board") return { to: ["board@example.com"], cc: [], bcc: ["audit@example.com"] };
  return { to: ["op@example.com"], cc: [], bcc: [] };
}

describe("rule 217 — parsing and saving the policy", () => {
  it("anything but a literal true is off; recipients that name nobody read as none", () => {
    expect(parseOperationNotifyPolicy(undefined)).toEqual({ required: false, recipients: null, channelIds: [] });
    expect(parseOperationNotifyPolicy({ required: "yes", recipients: POLICY_SPEC })).toEqual({ required: false, recipients: POLICY_SPEC, channelIds: [] });
    expect(parseOperationNotifyPolicy({ required: true, recipients: { to: {}, cc: null, bcc: null } })).toEqual({ required: true, recipients: null, channelIds: [] });
    expect(parseOperationNotifyPolicy({ required: true, recipients: { nonsense: 1 } })).toEqual({ required: true, recipients: null, channelIds: [] });
  });

  it("a recipients spec names someone through any list or a dynamic kind", () => {
    expect(recipientsNameAnyone(null)).toBe(false);
    expect(recipientsNameAnyone({ to: { addresses: [] }, cc: null, bcc: null })).toBe(false);
    expect(recipientsNameAnyone({ to: { recipientAssetContacts: true } })).toBe(true);
    expect(recipientsNameAnyone({ to: {}, cc: null, bcc: { addresses: ["x@example.com"] } })).toBe(true);
  });

  it("saving lower-cases typed addresses, drops an empty list, and writes ONE Event per real change", async () => {
    const saved = await saveOperationNotifyPolicy({ required: true, recipients: { to: { addresses: ["Boss@Example.com"] }, cc: null, bcc: null } }, "admin");
    expect(saved).toEqual({ required: true, recipients: { to: { addresses: ["boss@example.com"] }, cc: null, bcc: null }, channelIds: [] });
    expect(h.state.events).toHaveLength(1);
    expect(h.state.events[0]).toMatchObject({ action: "setting.operation_notify_policy_updated", actor: "admin" });
    await saveOperationNotifyPolicy({ required: true, recipients: { to: { addresses: ["boss@example.com"] }, cc: null, bcc: null } }, "admin");
    expect(h.state.events).toHaveLength(1);
    const off = await saveOperationNotifyPolicy({ required: false, recipients: { to: {}, cc: null, bcc: null } }, "admin");
    expect(off).toEqual({ required: false, recipients: null, channelIds: [] });
  });

  it("a settings read failure reads as OFF — a settings outage never blocks a reboot", async () => {
    const { prisma } = await import("../../src/db.js");
    (prisma.setting.findUnique as any).mockRejectedValueOnce(new Error("db down"));
    expect(await getOperationNotifyPolicy()).toEqual({ required: false, recipients: null, channelIds: [] });
  });
});

describe("rule 217 — merging targets", () => {
  it("adds without duplicates, case-blind; an address keeps its first line (To beats Cc beats Bcc)", () => {
    const t = mergeNotifyTargets(
      { to: ["Op@example.com"], cc: ["boss@example.com"], bcc: [], channelIds: ["ch-smtp"] },
      { to: ["op@example.com", "board@example.com"], cc: [], bcc: ["boss@example.com", "audit@example.com"] },
    );
    expect(t).toEqual({ to: ["Op@example.com", "board@example.com"], cc: ["boss@example.com"], bcc: ["audit@example.com"], channelIds: ["ch-smtp"] });
  });
});

describe("rule 217 — targetFor adds the policy's recipients to every send", () => {
  it("policy on with a list: the booking's own readers plus the policy's, on the booking's channels", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC };
    h.state.resolveBy = resolveSplit;
    const t = await targetFor({ assetId: "a", notifyEmails: ["op@example.com"], notifyRecipients: { to: { addresses: ["op@example.com"] } }, notifyChannelIds: ["ch-m365"] });
    expect(t).toEqual({ to: ["op@example.com", "board@example.com"], cc: [], bcc: ["audit@example.com"], channelIds: ["ch-m365"] });
  });

  it("an automation's plain lists get the policy too", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC };
    h.state.resolveBy = resolveSplit;
    const t = await targetFor({ assetId: "a", notifyEmails: ["oncall@example.com"], notifyCc: [], notifyBcc: [] });
    expect(t.to).toEqual(["oncall@example.com", "board@example.com"]);
    expect(t.bcc).toEqual(["audit@example.com"]);
  });

  it("policy off, or on with no list: unchanged, and the policy's spec is never resolved", async () => {
    h.state.policyRow = { required: false, recipients: POLICY_SPEC };
    expect(await targetFor({ assetId: "a", notifyEmails: ["x@example.com"] })).toEqual({ to: ["x@example.com"], cc: [], bcc: [], channelIds: [] });
    invalidateOperationNotifyPolicyCache();
    h.state.policyRow = { required: true, recipients: null };
    expect((await targetFor({ assetId: "a", notifyEmails: ["x@example.com"] })).to).toEqual(["x@example.com"]);
    expect(h.state.resolveCalls).toHaveLength(0);
  });

  it("a send with no readers of its own stays empty — the policy never starts one the operator turned off", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC };
    h.state.resolveBy = resolveSplit;
    expect((await targetFor({ assetId: "a", notifyEmails: [] })).to).toEqual([]);
  });

  it("policyRecipientsFor answers the policy's readers for the device, null while it adds nobody", async () => {
    expect(await policyRecipientsFor("a")).toBeNull();
    invalidateOperationNotifyPolicyCache();
    h.state.policyRow = { required: true, recipients: POLICY_SPEC };
    h.state.resolveBy = resolveSplit;
    expect(await policyRecipientsFor("a")).toEqual({ to: ["board@example.com"], cc: [], bcc: ["audit@example.com"], channelIds: [] });
  });
});

describe("rule 217 — a run started now", () => {
  it("policy off: no recipients is allowed (no email)", async () => {
    expect(await enforceRunNotifyPolicy("a", { notifyEmails: [] })).toEqual({ notifyEmails: [] });
    expect(await policyRequiresNotices()).toBe(false);
  });

  it("with recipients of its own it goes as asked", async () => {
    h.state.policyRow = { required: true, recipients: null };
    const own = { notifyEmails: ["op@example.com"], notifyRecipients: { to: {} }, notifyChannelIds: [] };
    expect(await enforceRunNotifyPolicy("a", own)).toBe(own);
  });

  it("policy on, no list: refused with a 400 that says what to do", async () => {
    h.state.policyRow = { required: true, recipients: null };
    await expect(enforceRunNotifyPolicy("a", { notifyEmails: [] })).rejects.toMatchObject({ httpStatus: 400, message: expect.stringMatching(/requires an email notification/) });
    expect(await policyRequiresNotices()).toBe(true);
  });

  it("policy on with a list: the run takes the policy's To as resolved now, and its spec", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC };
    h.state.resolveBy = resolveSplit;
    expect(await enforceRunNotifyPolicy("a", { notifyEmails: [] })).toEqual({ notifyEmails: ["board@example.com"], notifyRecipients: POLICY_SPEC, notifyChannelIds: [] });
  });

  it("a policy list that only Cc's someone puts them on the To; one that reaches nobody is refused", async () => {
    h.state.policyRow = { required: true, recipients: { to: {}, cc: { addresses: ["cc@example.com"] }, bcc: null } };
    h.state.resolveBy = () => ({ to: [], cc: ["cc@example.com"], bcc: [] });
    expect((await enforceRunNotifyPolicy("a", { notifyEmails: [] })).notifyEmails).toEqual(["cc@example.com"]);
    h.state.resolveBy = () => ({ to: [], cc: [], bcc: [] });
    await expect(enforceRunNotifyPolicy("a", { notifyEmails: [] })).rejects.toThrow(/reaches nobody/);
  });

  it("the dialog's defaults carry the policy so it can lock the box", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC };
    const d = await notifyDialogDefaults(null, "reboot");
    expect(d.policy).toEqual({ required: true, recipients: POLICY_SPEC, channelIds: [] });
  });
});

describe("rule 217 — the Always notify list's Delivery", () => {
  it("parses and saves the list's channels; an omitted list keeps the stored one; a non-email channel is refused", async () => {
    expect(parseOperationNotifyPolicy({ required: true, channelIds: ["ch-m365", "ch-m365", 7, ""] }).channelIds).toEqual(["ch-m365"]);
    const saved = await saveOperationNotifyPolicy({ required: true, recipients: null, channelIds: ["ch-m365"] }, "admin");
    expect(saved.channelIds).toEqual(["ch-m365"]);
    h.state.policyRow = saved;
    invalidateOperationNotifyPolicyCache();
    expect((await saveOperationNotifyPolicy({ required: true, recipients: null }, "admin")).channelIds).toEqual(["ch-m365"]);
    await expect(saveOperationNotifyPolicy({ required: true, recipients: null, channelIds: ["ch-teams"] }, "admin")).rejects.toMatchObject({ httpStatus: 400 });
  });

  it("a Delivery that is the send's own channel rides the one message", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC, channelIds: ["ch-m365"] };
    h.state.resolveBy = resolveSplit;
    const t = await targetFor({ assetId: "a", notifyEmails: ["op@example.com"], notifyRecipients: { to: { addresses: ["op@example.com"] } }, notifyChannelIds: ["ch-m365"] });
    expect(t).toEqual({ to: ["op@example.com", "board@example.com"], cc: [], bcc: ["audit@example.com"], channelIds: ["ch-m365"] });
  });

  it("a different Delivery sends the list its own copy through it, and both copies go out", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC, channelIds: ["ch-m365"] };
    h.state.resolveBy = resolveSplit;
    const t = await targetFor({ assetId: "a", notifyEmails: ["op@example.com"], notifyRecipients: { to: { addresses: ["op@example.com"] } }, notifyChannelIds: ["ch-smtp"] });
    expect(t).toEqual({
      to: ["op@example.com"], cc: [], bcc: [], channelIds: ["ch-smtp"],
      also: { to: ["board@example.com"], cc: [], bcc: ["audit@example.com"], channelIds: ["ch-m365"] },
    });
    expect(targetAddresses(t)).toEqual(["op@example.com", "board@example.com", "audit@example.com"]);
    expect(await deliverOperationEmail(t, render)).toBeNull();
    expect(h.state.sent.map((s) => [s.via, s.to.join(",")])).toEqual([["Office SMTP", "op@example.com"], ["M365", "board@example.com"]]);
  });

  it("an empty send's channel list is the default one when comparing", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC, channelIds: ["ch-old"] };
    h.state.resolveBy = resolveSplit;
    const t = await targetFor({ assetId: "a", notifyEmails: ["op@example.com"] });
    expect(t.also).toBeUndefined();
    expect(t.to).toEqual(["op@example.com", "board@example.com"]);
  });

  it("the separate copy drops whoever the send already reaches, and a Cc-only list goes on the To", () => {
    const base = { to: ["Board@example.com"], cc: [], bcc: [], channelIds: [] };
    expect(separatePolicyCopy(base, { to: ["board@example.com"], cc: [], bcc: [], channelIds: ["x"] })).toBeNull();
    expect(separatePolicyCopy(base, { to: [], cc: ["cc@example.com"], bcc: [], channelIds: ["x"] }))
      .toEqual({ to: ["cc@example.com"], cc: [], bcc: [], channelIds: ["x"] });
  });

  it("a run the policy alone addresses goes through the policy's Delivery", async () => {
    h.state.policyRow = { required: true, recipients: POLICY_SPEC, channelIds: ["ch-m365"] };
    h.state.resolveBy = resolveSplit;
    expect(await enforceRunNotifyPolicy("a", { notifyEmails: [] })).toMatchObject({ notifyChannelIds: ["ch-m365"] });
  });
});
