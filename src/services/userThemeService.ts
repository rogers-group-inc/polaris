/**
 * src/services/userThemeService.ts
 *
 * Business rule 216: the theme an account paints with, chosen in the account
 * menu's Themes dialog, and the install's default for accounts that have not
 * chosen.
 *
 * Three theme SETS:
 *
 *   default  — the plain Dark / Light palettes (neutral grays, no glow, no
 *              moving band). The server default may also say "auto": dark or
 *              light by the device's own preference.
 *   erdtree  — the time-of-day themes (Morning / Noon / Nightfall) with the
 *              sliding band. `hour` is the one showing; the band's clicks
 *              write it back here so the phone follows the desktop.
 *   custom   — a Dark or Light base (text, borders, accent and status come
 *              from it) with the five background colours replaced.
 *
 * Stored on the USER (User.themePreference) rather than per browser so every
 * surface the account signs in on paints the same theme. NULL = never chosen;
 * the server default (Setting `ui.defaultTheme`) applies, and with neither the
 * browser keeps the time-of-day theme it had before this existed.
 *
 * normalizeThemePreference is the one validator: the PUT routes refuse what it
 * refuses, and every READ runs stored JSON through it, so a row written by an
 * older or newer build degrades to "no choice" rather than reaching a page.
 */

import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventLogService.js";

const THEME_VARIANTS = ["dark", "light"] as const;
const ERDTREE_HOURS = ["morning", "noon", "nightfall"] as const;

/**
 * The five background tokens a custom theme replaces, in ground → raised
 * order. The keys are the CSS custom properties without `--color-`.
 */
const CUSTOM_COLOR_KEYS = ["bg-secondary", "bg-tertiary", "bg-primary", "surface", "bg-elevated"] as const;

type Variant = (typeof THEME_VARIANTS)[number];
type Hour = (typeof ERDTREE_HOURS)[number];
type ColorKey = (typeof CUSTOM_COLOR_KEYS)[number];

export type ThemePreference =
  | { set: "default"; variant: Variant | "auto" }
  | { set: "erdtree"; hour: Hour }
  // `colors.text` is the text colour; absent = automatic (the browser picks
  // light or dark text, whichever reads better on the Panels colour).
  | { set: "custom"; base: Variant; colors: Record<ColorKey, string> & { text?: string } };

/** Where the theme a client should paint came from. */
export type ThemeSource = "user" | "server" | "none";

export const DEFAULT_THEME_SETTING_KEY = "ui.defaultTheme";

const HEX = /^#[0-9a-f]{6}$/;

function isOneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (list as readonly string[]).includes(v);
}

/**
 * The stored or submitted value as a ThemePreference, or null when it is not
 * one. `allowAuto` admits the "follow the device" variant, which only the
 * server default offers. Colours are lower-cased; anything beyond the fields
 * of the set is dropped.
 */
export function normalizeThemePreference(value: unknown, opts: { allowAuto?: boolean } = {}): ThemePreference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  switch (v.set) {
    case "default": {
      if (isOneOf(THEME_VARIANTS, v.variant)) return { set: "default", variant: v.variant };
      if (opts.allowAuto && v.variant === "auto") return { set: "default", variant: "auto" };
      return null;
    }
    case "erdtree":
      return isOneOf(ERDTREE_HOURS, v.hour) ? { set: "erdtree", hour: v.hour } : null;
    case "custom": {
      if (!isOneOf(THEME_VARIANTS, v.base)) return null;
      const raw = v.colors;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const colors = {} as Record<ColorKey, string> & { text?: string };
      for (const key of CUSTOM_COLOR_KEYS) {
        const c = (raw as Record<string, unknown>)[key];
        if (typeof c !== "string") return null;
        const hex = c.trim().toLowerCase();
        if (!HEX.test(hex)) return null;
        colors[key] = hex;
      }
      // The text colour is optional (absent = automatic), but a present one
      // must be a colour: a malformed value refuses the whole theme rather
      // than silently turning automatic.
      const text = (raw as Record<string, unknown>).text;
      if (text !== undefined && text !== null) {
        if (typeof text !== "string") return null;
        const hex = text.trim().toLowerCase();
        if (!HEX.test(hex)) return null;
        colors.text = hex;
      }
      return { set: "custom", base: v.base, colors };
    }
    default:
      return null;
  }
}

/** Short human name for the event log: "Default (dark)", "Erdtree (noon)", "Custom (light base)". */
export function describeThemePreference(p: ThemePreference | null): string {
  if (!p) return "none";
  if (p.set === "default") return `Default (${p.variant === "auto" ? "follow the device" : p.variant})`;
  if (p.set === "erdtree") return `Erdtree (${p.hour})`;
  return `Custom (${p.base} base)`;
}

function samePreference(a: ThemePreference | null, b: ThemePreference | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ─── Server default ──────────────────────────────────────────────────────────
//
// /auth/me reads this on every page load of every account, so it is held in
// memory for a short while instead of costing a settings read per boot. A
// change made on this process is seen at once (the cache is replaced on
// write); another web process sees it within DEFAULT_THEME_CACHE_MS.

const DEFAULT_THEME_CACHE_MS = 30_000;
let _defaultCache: { value: ThemePreference | null; at: number } | null = null;

/** Test hook: forget the cached server default. */
export function _resetDefaultThemeCache(): void {
  _defaultCache = null;
}

export async function getServerDefaultTheme(): Promise<ThemePreference | null> {
  if (_defaultCache && Date.now() - _defaultCache.at < DEFAULT_THEME_CACHE_MS) return _defaultCache.value;
  const row = await prisma.setting.findUnique({ where: { key: DEFAULT_THEME_SETTING_KEY } });
  const value = normalizeThemePreference(row?.value, { allowAuto: true });
  _defaultCache = { value, at: Date.now() };
  return value;
}

/**
 * Save the install's default theme (null clears it, so accounts with no
 * choice keep their browser's time-of-day theme). Refuses an invalid value
 * with a 400 rather than storing nothing.
 */
export async function setServerDefaultTheme(value: unknown, actor?: string): Promise<ThemePreference | null> {
  let next: ThemePreference | null = null;
  if (value !== null && value !== undefined) {
    next = normalizeThemePreference(value, { allowAuto: true });
    if (!next) throw new AppError(400, "Not a valid theme");
  }
  _defaultCache = null;
  const before = await getServerDefaultTheme();
  if (next) {
    await prisma.setting.upsert({
      where: { key: DEFAULT_THEME_SETTING_KEY },
      create: { key: DEFAULT_THEME_SETTING_KEY, value: next as unknown as Prisma.InputJsonValue },
      update: { value: next as unknown as Prisma.InputJsonValue },
    });
  } else {
    await prisma.setting.deleteMany({ where: { key: DEFAULT_THEME_SETTING_KEY } });
  }
  _defaultCache = { value: next, at: Date.now() };
  if (!samePreference(before, next)) {
    await logEvent({
      action: "server.default_theme.changed",
      resourceType: "setting",
      resourceId: DEFAULT_THEME_SETTING_KEY,
      resourceName: "Default theme",
      actor,
      message: `Default theme for new users set to ${describeThemePreference(next)} (was ${describeThemePreference(before)})`,
      details: { before, after: next },
    }).catch(() => {});
  }
  return next;
}

// ─── Per account ─────────────────────────────────────────────────────────────

/**
 * What a client should paint for this account: its own choice, else the
 * server default, else nothing (the browser keeps the theme it had). Pure —
 * the caller supplies the stored column and the server default.
 */
export function resolveTheme(
  stored: unknown,
  serverDefault: ThemePreference | null,
): { theme: ThemePreference | null; source: ThemeSource } {
  const own = normalizeThemePreference(stored);
  if (own) return { theme: own, source: "user" };
  if (serverDefault) return { theme: serverDefault, source: "server" };
  return { theme: null, source: "none" };
}

export async function getUserTheme(userId: string): Promise<{
  theme: ThemePreference | null;
  source: ThemeSource;
  own: ThemePreference | null;
  serverDefault: ThemePreference | null;
}> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { themePreference: true } });
  if (!row) throw new AppError(404, "User not found");
  const serverDefault = await getServerDefaultTheme();
  const own = normalizeThemePreference(row.themePreference);
  return { ...resolveTheme(own, serverDefault), own, serverDefault };
}

/**
 * Save this account's theme (null clears it, handing the account back to the
 * server default). Refuses an invalid value with a 400. A band click on the
 * time-of-day themes lands here too, so an unchanged value is a no-op with no
 * event — the band is clicked far more often than the dialog is opened.
 */
export async function setUserTheme(userId: string, username: string, value: unknown): Promise<ThemePreference | null> {
  let next: ThemePreference | null = null;
  if (value !== null && value !== undefined) {
    next = normalizeThemePreference(value);
    if (!next) throw new AppError(400, "Not a valid theme");
  }
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { themePreference: true } });
  if (!row) throw new AppError(404, "User not found");
  const before = normalizeThemePreference(row.themePreference);
  if (samePreference(before, next)) return next;

  await prisma.user.update({
    where: { id: userId },
    data: { themePreference: next ? (next as unknown as Prisma.InputJsonValue) : Prisma.DbNull },
  });
  // A step of the time-of-day band is not worth an audit row: only a change
  // of SET (or of a custom palette) is.
  const bandStep = before?.set === "erdtree" && next?.set === "erdtree";
  if (!bandStep) {
    await logEvent({
      action: "user.theme.changed",
      resourceType: "user",
      resourceId: userId,
      resourceName: username,
      actor: username,
      level: "info",
      message: `Theme changed from ${describeThemePreference(before)} to ${describeThemePreference(next)}`,
      details: { from: before, to: next },
    }).catch(() => {});
  }
  return next;
}
