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
  "isLightTheme", "_themeExists", "_applySavedTheme", "THEME_PLAIN_GROUNDS", "themeTextFor", "themeContrast",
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

  it("picks light text on dark panels and dark text on light ones, unless a text colour is chosen", () => {
    expect(core.themeTextFor(CUSTOM)).toBe("#e6e6e6"); // panels #330033
    const light = { ...CUSTOM, colors: { ...CUSTOM.colors, "bg-primary": "#f5f0e0" } };
    expect(core.themeTextFor(light)).toBe("#1f1f1f");
    expect(core.themeTextFor({ ...CUSTOM, colors: { ...CUSTOM.colors, text: "#FFCC00" } })).toBe("#ffcc00");
    expect(core.normalizeThemePref({ ...CUSTOM, colors: { ...CUSTOM.colors, text: "yellow" } })).toBeNull();
    expect(core.themeContrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
  });

  it("paints the text ladder inline (desktop and phone) and takes it off with the set", () => {
    core.applyThemePref({ ...CUSTOM, colors: { ...CUSTOM.colors, "bg-primary": "#f5f0e0" } });
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#1f1f1f");
    expect(root().style.getPropertyValue("--md-on-surface")).toBe("#1f1f1f");
    expect(root().style.getPropertyValue("--color-text-secondary")).toContain("color-mix");
    core.applyThemePref({ set: "default", variant: "dark" });
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("");
    expect(root().style.getPropertyValue("--md-outline")).toBe("");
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

  it("Text is automatic until a colour is picked, warns when hard to read, and Automatic puts it back", () => {
    open();
    click('[data-theme-set-pick="custom"]');
    const box = () => overlay.querySelector("[data-theme-text-auto]") as HTMLInputElement;
    const warn = () => overlay.querySelector("[data-theme-text-warn]") as HTMLElement;
    expect(box().checked).toBe(true);
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#e6e6e6");

    // A light Panels colour: automatic text turns dark, live.
    const panels = overlay.querySelector('[data-theme-ground="bg-primary"]') as HTMLInputElement;
    panels.value = "#fafafa";
    panels.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#1f1f1f");
    expect(overlay.querySelector('[data-theme-hex="text"]')!.textContent).toBe("#1f1f1f");

    // Choosing a near-white text on near-white panels: Automatic off, warning on.
    const text = overlay.querySelector("[data-theme-text]") as HTMLInputElement;
    text.value = "#eeeeee";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect(box().checked).toBe(false);
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#eeeeee");
    expect(warn().hidden).toBe(false);
    expect(overlay.querySelector("[data-theme-text]")).toBe(text); // not redrawn under the picker

    box().checked = true;
    box().dispatchEvent(new Event("change", { bubbles: true }));
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#1f1f1f");
    expect(warn().hidden).toBe(true);
  });

  it("saves a chosen text colour with the theme", async () => {
    open();
    click('[data-theme-set-pick="custom"]');
    const text = overlay.querySelector("[data-theme-text]") as HTMLInputElement;
    text.value = "#ffcc00";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    click("[data-theme-save]");
    await Promise.resolve(); await Promise.resolve();
    expect(put.mock.calls[0][0].colors.text).toBe("#ffcc00");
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
