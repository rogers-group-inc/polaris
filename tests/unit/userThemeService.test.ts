/**
 * tests/unit/userThemeService.test.ts — business rule 216: the account's
 * theme (User.themePreference) and the install's default (Setting
 * ui.defaultTheme).
 *
 * Contract: normalizeThemePreference is the one validator (the PUT routes
 * refuse what it refuses, every read runs stored JSON through it); "auto" is
 * the server default's alone; resolveTheme is own → server default → none;
 * setUserTimezone-style auditing, except a time-of-day band step (erdtree →
 * erdtree) is saved without an event.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventLogService.js", (orig) =>
  import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
import {
  normalizeThemePreference,
  describeThemePreference,
  resolveTheme,
  getServerDefaultTheme,
  setServerDefaultTheme,
  getUserTheme,
  setUserTheme,
  _resetDefaultThemeCache,
  DEFAULT_THEME_SETTING_KEY,
} from "../../src/services/userThemeService.js";

const COLORS = {
  "bg-secondary": "#101010",
  "bg-tertiary": "#202020",
  "bg-primary": "#303030",
  surface: "#404040",
  "bg-elevated": "#505050",
};

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  _resetDefaultThemeCache();
});

describe("normalizeThemePreference", () => {
  it("accepts each set in its own shape", () => {
    expect(normalizeThemePreference({ set: "default", variant: "light" })).toEqual({ set: "default", variant: "light" });
    expect(normalizeThemePreference({ set: "erdtree", hour: "noon" })).toEqual({ set: "erdtree", hour: "noon" });
    expect(normalizeThemePreference({ set: "custom", base: "dark", colors: COLORS })).toEqual({ set: "custom", base: "dark", colors: COLORS });
  });

  it("lower-cases colours and drops fields the set does not have", () => {
    const upper = Object.fromEntries(Object.entries(COLORS).map(([k, v]) => [k, v.toUpperCase()]));
    expect(normalizeThemePreference({ set: "custom", base: "light", colors: { ...upper, extra: "#ffffff" }, hour: "noon" }))
      .toEqual({ set: "custom", base: "light", colors: COLORS });
    expect(normalizeThemePreference({ set: "default", variant: "dark", colors: COLORS })).toEqual({ set: "default", variant: "dark" });
  });

  it("keeps an optional text colour, lower-cased; absent or null means automatic", () => {
    expect(normalizeThemePreference({ set: "custom", base: "dark", colors: { ...COLORS, text: "#FAFAFA" } }))
      .toEqual({ set: "custom", base: "dark", colors: { ...COLORS, text: "#fafafa" } });
    expect(normalizeThemePreference({ set: "custom", base: "dark", colors: { ...COLORS, text: null } }))
      .toEqual({ set: "custom", base: "dark", colors: COLORS });
    for (const text of ["white", "#fff", 7, "#123456;color:red"]) {
      expect(normalizeThemePreference({ set: "custom", base: "dark", colors: { ...COLORS, text } }), String(text)).toBeNull();
    }
  });

  it("refuses anything incomplete or malformed", () => {
    for (const bad of [
      null, "dark", [], {}, { set: "nope" },
      { set: "default" }, { set: "default", variant: "grey" },
      { set: "erdtree", hour: "afternoon" }, // a transit palette, never selectable
      { set: "custom", base: "dark" },
      { set: "custom", base: "sepia", colors: COLORS },
      { set: "custom", base: "dark", colors: { ...COLORS, surface: "red" } },
      { set: "custom", base: "dark", colors: { ...COLORS, surface: "#fff" } },
      { set: "custom", base: "dark", colors: { ...COLORS, surface: "#123456;background:url(x)" } },
    ]) {
      expect(normalizeThemePreference(bad)).toBeNull();
    }
  });

  it("admits 'auto' only for the server default", () => {
    expect(normalizeThemePreference({ set: "default", variant: "auto" })).toBeNull();
    expect(normalizeThemePreference({ set: "default", variant: "auto" }, { allowAuto: true })).toEqual({ set: "default", variant: "auto" });
  });
});

describe("describeThemePreference", () => {
  it("names each set for the event log", () => {
    expect(describeThemePreference(null)).toBe("none");
    expect(describeThemePreference({ set: "default", variant: "auto" })).toBe("Default (follow the device)");
    expect(describeThemePreference({ set: "erdtree", hour: "morning" })).toBe("Erdtree (morning)");
    expect(describeThemePreference({ set: "custom", base: "light", colors: COLORS })).toBe("Custom (light base)");
  });
});

describe("resolveTheme", () => {
  const server = { set: "default", variant: "dark" } as const;
  it("prefers the account's own choice", () => {
    expect(resolveTheme({ set: "erdtree", hour: "noon" }, server)).toEqual({ theme: { set: "erdtree", hour: "noon" }, source: "user" });
  });
  it("falls back to the server default, then to none", () => {
    expect(resolveTheme(null, server)).toEqual({ theme: server, source: "server" });
    expect(resolveTheme(null, null)).toEqual({ theme: null, source: "none" });
  });
  it("treats an unreadable stored value as no choice", () => {
    expect(resolveTheme({ set: "custom" }, server)).toEqual({ theme: server, source: "server" });
  });
});

describe("server default", () => {
  it("reads and caches the setting", async () => {
    stubbed(prisma.setting.findUnique).mockResolvedValue({ value: { set: "default", variant: "auto" } });
    expect(await getServerDefaultTheme()).toEqual({ set: "default", variant: "auto" });
    expect(await getServerDefaultTheme()).toEqual({ set: "default", variant: "auto" });
    expect(prisma.setting.findUnique).toHaveBeenCalledTimes(1);
  });

  it("saves, audits and serves the new value without re-reading", async () => {
    stubbed(prisma.setting.findUnique).mockResolvedValue(null);
    const next = { set: "erdtree", hour: "morning" };
    expect(await setServerDefaultTheme(next, "admin")).toEqual(next);
    expect(prisma.setting.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: DEFAULT_THEME_SETTING_KEY } }));
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({
      action: "server.default_theme.changed",
      actor: "admin",
      message: "Default theme for new users set to Erdtree (morning) (was none)",
    });
    stubbed(prisma.setting.findUnique).mockClear();
    expect(await getServerDefaultTheme()).toEqual(next);
    expect(prisma.setting.findUnique).not.toHaveBeenCalled();
  });

  it("clears the setting on null", async () => {
    stubbed(prisma.setting.findUnique).mockResolvedValue({ value: { set: "default", variant: "dark" } });
    expect(await setServerDefaultTheme(null, "admin")).toBeNull();
    expect(prisma.setting.deleteMany).toHaveBeenCalledWith({ where: { key: DEFAULT_THEME_SETTING_KEY } });
    expect(prisma.setting.upsert).not.toHaveBeenCalled();
  });

  it("refuses an invalid theme with a 400 and stores nothing", async () => {
    await expect(setServerDefaultTheme({ set: "custom", base: "dark" }, "admin")).rejects.toMatchObject({ httpStatus: 400 });
    expect(prisma.setting.upsert).not.toHaveBeenCalled();
    expect(prisma.setting.deleteMany).not.toHaveBeenCalled();
  });
});

describe("getUserTheme", () => {
  it("returns the resolved theme with its parts", async () => {
    stubbed(prisma.user.findUnique).mockResolvedValue({ themePreference: null });
    stubbed(prisma.setting.findUnique).mockResolvedValue({ value: { set: "default", variant: "light" } });
    expect(await getUserTheme("u1")).toEqual({
      theme: { set: "default", variant: "light" },
      source: "server",
      own: null,
      serverDefault: { set: "default", variant: "light" },
    });
  });

  it("404s for a missing account", async () => {
    stubbed(prisma.user.findUnique).mockResolvedValue(null);
    await expect(getUserTheme("gone")).rejects.toMatchObject({ httpStatus: 404 });
  });
});

describe("setUserTheme", () => {
  it("writes the theme and audits a change of set", async () => {
    stubbed(prisma.user.findUnique).mockResolvedValue({ themePreference: null });
    const next = { set: "custom", base: "dark", colors: COLORS };
    expect(await setUserTheme("u1", "alice", next)).toEqual(next);
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { themePreference: next } });
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({
      action: "user.theme.changed",
      resourceId: "u1",
      actor: "alice",
      message: "Theme changed from none to Custom (dark base)",
    });
  });

  it("saves a band step (erdtree to erdtree) without an event", async () => {
    stubbed(prisma.user.findUnique).mockResolvedValue({ themePreference: { set: "erdtree", hour: "noon" } });
    await setUserTheme("u1", "alice", { set: "erdtree", hour: "nightfall" });
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    expect(eventLog.logEvent).not.toHaveBeenCalled();
  });

  it("writes nothing when the theme does not change", async () => {
    stubbed(prisma.user.findUnique).mockResolvedValue({ themePreference: { set: "default", variant: "dark" } });
    await setUserTheme("u1", "alice", { set: "default", variant: "dark" });
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(eventLog.logEvent).not.toHaveBeenCalled();
  });

  it("clears to the server default on null", async () => {
    stubbed(prisma.user.findUnique).mockResolvedValue({ themePreference: { set: "default", variant: "dark" } });
    expect(await setUserTheme("u1", "alice", null)).toBeNull();
    const data = stubbed(prisma.user.update).mock.calls[0][0].data;
    expect(data.themePreference).not.toBeNull(); // Prisma.DbNull, not a JSON null
  });

  it("refuses 'auto' and other invalid values with a 400", async () => {
    stubbed(prisma.user.findUnique).mockResolvedValue({ themePreference: null });
    await expect(setUserTheme("u1", "alice", { set: "default", variant: "auto" })).rejects.toMatchObject({ httpStatus: 400 });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
