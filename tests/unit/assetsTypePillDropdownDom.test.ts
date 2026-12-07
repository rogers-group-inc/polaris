// @vitest-environment happy-dom
/**
 * tests/unit/assetsTypePillDropdownDom.test.ts — where the Assets list's Type
 * pill menu (`_handleTypePillClick` in public/js/assets.js) opens.
 *
 * The menu always opened below the pill, so on a row near the bottom of the
 * page it ran past the viewport and grew the document, scrolling the whole
 * page. It now opens above the pill when there is not room below and there is
 * more room above — the flip rule the Status pill's confirm popover uses.
 *
 * assets.js has no module boundary, so the functions are sliced out by name
 * and eval'd (the idiom in assetsPageControlsDom.test.ts).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { assetsSource } from "./_assetsSource.js";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const g = globalThis as Record<string, any>;
const lines = assetsSource().split(/\r?\n/);

function fnSrc(name: string): string {
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`) || l.startsWith(`async function ${name}(`));
  if (start < 0) throw new Error(`assets.js: function ${name} not found`);
  const end = lines.findIndex((l, i) => i > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}

const MENU_HEIGHT = 380;
const PILL_HEIGHT = 20;
let origRect: typeof HTMLElement.prototype.getBoundingClientRect;

function rect(top: number, height: number, left = 100, width = 60): DOMRect {
  return { top, bottom: top + height, left, right: left + width, width, height, x: left, y: top, toJSON() {} } as DOMRect;
}

/** A pill whose top edge sits at `pillTop` in a 900px-tall viewport. */
function openAt(pillTop: number): HTMLElement {
  const pill = document.createElement("span");
  pill.setAttribute("data-asset-type-toggle", "a1");
  pill.setAttribute("data-asset-type", "other");
  pill.getBoundingClientRect = () => rect(pillTop, PILL_HEIGHT);
  document.body.appendChild(pill);
  g._handleTypePillClick({ target: pill, preventDefault() {}, stopPropagation() {} });
  return document.querySelector(".type-pill-dropdown") as HTMLElement;
}

beforeEach(() => {
  document.body.innerHTML = "";
  Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
  Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
  origRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function () {
    return rect(0, this.classList.contains("type-pill-dropdown") ? MENU_HEIGHT : 0);
  };
  g._typeDropdown = null;
  g._typeDropdownOutsideHandler = null;
  g.canManageAssets = () => true;
  g.escapeHtml = (s: string) => s;
  g.ASSET_TYPE_LABELS = { other: "Other", server: "Server" };
  g.ASSET_TYPE_OPTIONS = [{ value: "other", label: "Other" }, { value: "server", label: "Server" }];
  for (const n of ["_closeTypeDropdown", "_ensureTypeDropdown", "_handleTypePillClick"]) (0, eval)(fnSrc(n));
});

afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = origRect;
});

describe("Type pill menu placement", () => {
  it("opens below the pill when there is room below", () => {
    const dd = openAt(100);
    expect(dd.style.top).toBe(`${100 + PILL_HEIGHT + 4}px`);
  });

  it("opens above the pill on a row near the bottom of the viewport", () => {
    const dd = openAt(800);
    expect(dd.style.top).toBe(`${800 - 4 - MENU_HEIGHT}px`);
  });

  it("stays below when neither side fits but below has more room", () => {
    Object.defineProperty(window, "innerHeight", { value: 500, configurable: true });
    const dd = openAt(150);
    expect(dd.style.top).toBe(`${150 + PILL_HEIGHT + 4}px`);
  });

  it("adds the page scroll so the menu lands in document coordinates", () => {
    Object.defineProperty(window, "scrollY", { value: 1000, configurable: true });
    const dd = openAt(800);
    expect(dd.style.top).toBe(`${1000 + 800 - 4 - MENU_HEIGHT}px`);
  });
});
