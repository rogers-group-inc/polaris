/**
 * tests/unit/themePrefDom.test.ts — business rule 216 in the browser: the
 * account's theme layer in theme-core.js and the Themes dialog
 * (theme-picker.js).
 *
 * Pinned, because none of it has a server to catch it:
 *  - each preference paints the right data-theme id and set marker, and a
 *    custom theme's five grounds (plus the phone's derived ladder) go inline
 *    on <html> and come off again when the set changes;
 *  - a PREVIEW (applyThemePref without persist) leaves nothing behind in
 *    localStorage, so the next page's first paint is the saved theme;
 *  - the dialog paints every pick live, and Cancel / × / Escape put back what
 *    was showing; only Save calls PUT /me/theme and remembers the choice;
 *  - the band's time-of-day ids stay the only ones a bare saved
 *    `polaris-theme` can name — the plain ids need a preference.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CORE_JS = readFileSync(join(process.cwd(), "public", "js", "theme-core.js"), "utf-8");
const PICKER_JS = readFileSync(join(process.cwd(), "public", "js", "theme-picker.js"), "utf-8");

const NAMES = [
  "normalizeThemePref", "themeIdForPref", "themeSetOf", "themeBannerLabel", "themeCustomVars",
  "applyThemePref", "applyRememberedThemePref", "adoptAccountTheme", "readThemePref", "writeThemePref",
  "isLightTheme", "_themeExists", "_applySavedTheme", "THEME_PLAIN_GROUNDS",
];

type Core = Record<string, any>;

function loadCore(): Core {
  // Evaluated as globals, the way the page loads it: theme-picker.js reads
  // these by bare name.
  (0, eval)(CORE_JS);
  const out: Core = {};
  for (const n of NAMES) out[n] = (globalThis as any)[n];
  return out;
}

const CUSTOM = {
  set: "custom",
  base: "dark",
  colors: { "bg-secondary": "#110011", "bg-tertiary": "#220022", "bg-primary": "#330033", surface: "#440044", "bg-elevated": "#550055" },
};

let core: Core;
const root = () => document.documentElement;

beforeEach(() => {
  localStorage.clear();
  root().removeAttribute("data-theme");
  root().removeAttribute("data-theme-set");
  root().removeAttribute("style");
  delete (window as any).__polarisThemeEngine;
  core = loadCore();
});

describe("theme-core: the account's theme", () => {
  it("maps each preference to its data-theme id and set", () => {
    expect(core.themeIdForPref({ set: "default", variant: "dark" })).toBe("default-dark");
    expect(core.themeIdForPref({ set: "default", variant: "light" })).toBe("default-light");
    expect(core.themeIdForPref({ set: "erdtree", hour: "noon" })).toBe("noon");
    expect(core.themeIdForPref(CUSTOM)).toBe("default-dark");
    expect(core.themeIdForPref(null, "morning")).toBe("morning");
    expect(core.themeSetOf(null)).toBe("erdtree");
    expect(core.themeSetOf(CUSTOM)).toBe("custom");
  });

  it("names the banner, and leaves the time-of-day set to the band", () => {
    expect(core.themeBannerLabel({ set: "default", variant: "dark" })).toBe("Dark Theme");
    expect(core.themeBannerLabel({ set: "default", variant: "light" })).toBe("Light Theme");
    expect(core.themeBannerLabel(CUSTOM)).toBe("Custom Theme");
    expect(core.themeBannerLabel({ set: "erdtree", hour: "noon" })).toBeNull();
    expect(core.themeBannerLabel(null)).toBeNull();
  });

  it("counts the plain pair in the right families", () => {
    expect(core.isLightTheme("default-light")).toBe(true);
    expect(core.isLightTheme("default-dark")).toBe(false);
  });

  it("never accepts a plain id as a bare saved theme", () => {
    expect(core._themeExists("default-dark")).toBe(false);
    localStorage.setItem("polaris-theme", "default-light");
    expect(core._applySavedTheme()).not.toBe("default-light");
  });

  it("puts a custom theme's grounds and the phone ladder inline, and takes them off again", () => {
    core.applyThemePref(CUSTOM);
    expect(root().getAttribute("data-theme")).toBe("default-dark");
    expect(root().getAttribute("data-theme-set")).toBe("custom");
    expect(root().style.getPropertyValue("--color-bg-primary")).toBe("#330033");
    expect(root().style.getPropertyValue("--md-surface")).toBe("#330033");
    expect(root().style.getPropertyValue("--md-surface-cont-lowest")).toBe("#110011");

    core.applyThemePref({ set: "default", variant: "light" });
    expect(root().getAttribute("data-theme")).toBe("default-light");
    expect(root().getAttribute("data-theme-set")).toBe("default");
    expect(root().style.getPropertyValue("--color-bg-primary")).toBe("");
    expect(root().style.getPropertyValue("--md-surface")).toBe("");
  });

  it("leaves nothing behind for a preview, and remembers on persist", () => {
    core.writeThemePref({ set: "default", variant: "dark" });
    localStorage.setItem("polaris-theme", "default-dark");
    core.applyThemePref(CUSTOM); // a preview
    expect(core.readThemePref()).toEqual({ set: "default", variant: "dark" });
    expect(localStorage.getItem("polaris-theme-vars")).toBeNull();

    core.applyThemePref(CUSTOM, { persist: true });
    expect(core.readThemePref()).toEqual(CUSTOM);
    expect(JSON.parse(localStorage.getItem("polaris-theme-vars") || "{}")["--color-bg-primary"]).toBe("#330033");
  });

  it("adopts /auth/me's theme only when it differs, and fires themesetchange", () => {
    const seen: string[] = [];
    document.addEventListener("themesetchange", (e: any) => seen.push(e.detail.set));
    expect(core.adoptAccountTheme({ set: "default", variant: "light" })).toBe(true);
    expect(root().getAttribute("data-theme")).toBe("default-light");
    expect(core.adoptAccountTheme({ set: "default", variant: "light" })).toBe(false);
    expect(seen).toEqual(["default"]);
  });

  it("paints the remembered theme on the next page", () => {
    core.applyThemePref(CUSTOM, { persist: true });
    root().removeAttribute("style");
    root().setAttribute("data-theme", "nightfall");
    expect(core.applyRememberedThemePref()).toBe("default-dark");
    expect(root().getAttribute("data-theme-set")).toBe("custom");
    expect(root().style.getPropertyValue("--color-surface")).toBe("#440044");
  });
});

describe("theme-picker: the Themes dialog", () => {
  let closeHandler: (() => void) | null;
  let overlay: HTMLElement;
  const put = vi.fn();

  function open() {
    (window as any).PolarisThemePicker.open();
    return overlay;
  }

  beforeEach(() => {
    closeHandler = null;
    put.mockReset();
    put.mockImplementation(async (theme: unknown) => ({ theme }));
    (globalThis as any).api = { theme: { set: put } };
    (globalThis as any).showToast = vi.fn();
    (globalThis as any).escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    // A minimal buildOverlay: the real one's close paths all end in onClose.
    (globalThis as any).buildOverlay = (_z: number, _title: string, body: string, footer: string, onClose: () => void) => {
      overlay = document.createElement("div");
      overlay.innerHTML = `<div class="modal"><div class="modal-body">${body}</div><div class="modal-footer">${footer}</div></div>`;
      document.body.appendChild(overlay);
      closeHandler = onClose;
      const close = () => { overlay.remove(); onClose(); };
      return { overlay, dialog: overlay.querySelector(".modal"), close };
    };
    (0, eval)(PICKER_JS);
    core.applyThemePref({ set: "default", variant: "dark" }, { persist: true });
  });

  const click = (sel: string) => (overlay.querySelector(sel) as HTMLElement).click();

  it("paints a pick at once and puts the saved theme back on Cancel", () => {
    open();
    click('[data-theme-variant="light"]');
    expect(root().getAttribute("data-theme")).toBe("default-light");
    click("[data-theme-cancel]");
    expect(root().getAttribute("data-theme")).toBe("default-dark");
    expect(put).not.toHaveBeenCalled();
    expect(core.readThemePref()).toEqual({ set: "default", variant: "dark" });
  });

  it("reverts on every other way out too (×, Escape, a click off the dialog)", () => {
    open();
    click('[data-theme-set-pick="custom"]');
    expect(root().getAttribute("data-theme-set")).toBe("custom");
    closeHandler!(); // what buildOverlay calls for ×, Escape and the backdrop
    expect(root().getAttribute("data-theme-set")).toBe("default");
    expect(root().style.getPropertyValue("--color-bg-primary")).toBe("");
  });

  it("edits a custom colour live without redrawing the picker", () => {
    open();
    click('[data-theme-set-pick="custom"]');
    const input = overlay.querySelector('[data-theme-ground="surface"]') as HTMLInputElement;
    input.value = "#123456";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root().style.getPropertyValue("--color-surface")).toBe("#123456");
    expect(overlay.querySelector('[data-theme-ground="surface"]')).toBe(input);
    expect(overlay.querySelector('[data-theme-hex="surface"]')!.textContent).toBe("#123456");
  });

  it("switching base resets the five colours to that base's grounds", () => {
    open();
    click('[data-theme-set-pick="custom"]');
    click('[data-theme-base="light"]');
    expect(root().getAttribute("data-theme")).toBe("default-light");
    expect(root().style.getPropertyValue("--color-bg-primary")).toBe(core.THEME_PLAIN_GROUNDS.light["bg-primary"]);
  });

  it("saves to the account on Save and keeps the theme", async () => {
    open();
    click('[data-theme-set-pick="erdtree"]');
    click('[data-theme-hour="noon"]');
    click("[data-theme-save]");
    await Promise.resolve(); await Promise.resolve();
    expect(put).toHaveBeenCalledWith({ set: "erdtree", hour: "noon" });
    expect(root().getAttribute("data-theme")).toBe("noon");
    expect(core.readThemePref()).toEqual({ set: "erdtree", hour: "noon" });
  });
});
