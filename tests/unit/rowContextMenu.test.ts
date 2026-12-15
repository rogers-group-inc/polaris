/**
 * tests/unit/rowContextMenu.test.ts — the shared row context menu
 * (`showRowMenu` / `closeRowMenu` in public/js/app.js).
 *
 * The list pages moved their per-row verbs out of an Actions column and behind
 * the row's name, so this one helper is now the ONLY way to reach Edit, Clone,
 * Delete on Automations and Open, Edit, Delete on IPAM's Blocks and Networks.
 * A regression here doesn't degrade a page, it removes every per-row action
 * from three tables at once — hence the coverage.
 *
 * app.js is a classic browser script, so it's eval'd into a happy-dom Window.
 * Positioning is NOT asserted: happy-dom reports zero-size rects for everything,
 * so getBoundingClientRect-driven placement can only be checked in a real
 * browser. What's pinned here is behaviour that doesn't depend on layout —
 * which items render, which are reachable, and every path that closes the menu.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { appSource } from "./_appSource.js";
import { assetsSource } from "./_assetsSource.js";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const g = globalThis as Record<string, unknown>;
// The page order: the shared theme engine (theme-core.js) runs before app.js.
const APP_SRC =
  readFileSync(resolve(__dirname, "../../public/js/theme-core.js"), "utf8") + "\n" +
  appSource();

interface MenuItem {
  label?: string;
  onSelect?: () => void;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  separator?: boolean;
  heading?: string;
  icon?: string;
  primary?: boolean;
}

let win: InstanceType<typeof Window>;
let doc: Window["document"];
let showRowMenu: (anchor: unknown, items: MenuItem[], opts?: unknown) => void;
let closeRowMenu: (opts?: unknown) => void;
let anchor: HTMLElement;

/** Fresh document + a fresh eval of app.js, so menu state can't leak between tests. */
beforeEach(() => {
  win = new Window();
  doc = win.document;
  g.window = win;
  g.document = doc;
  g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.fetch = () => Promise.reject(new Error("no network in this test"));
  g.showToast = () => {};
  g.api = {};
  g.escapeHtml = (s: unknown) => String(s ?? "");

  doc.body.innerHTML = '<table><tbody><tr><td><button id="anchor">Row name</button></td></tr></tbody></table>';
  try { (0, eval)(APP_SRC); } catch { /* app.js boot wiring touches page-specific DOM */ }

  showRowMenu = (win as unknown as { showRowMenu: typeof showRowMenu }).showRowMenu;
  closeRowMenu = (win as unknown as { closeRowMenu: typeof closeRowMenu }).closeRowMenu;
  anchor = doc.querySelector("#anchor") as unknown as HTMLElement;
  expect(typeof showRowMenu, "app.js no longer exports showRowMenu").toBe("function");
});

function menu() { return doc.querySelector(".row-context-menu"); }
function itemLabels() {
  return Array.from(doc.querySelectorAll(".row-context-menu button")).map((b) => b.textContent);
}

describe("showRowMenu — rendering", () => {
  it("renders one button per action, in order", () => {
    showRowMenu(anchor, [
      { label: "Open", onSelect: () => {} },
      { label: "Edit", onSelect: () => {} },
      { label: "Delete", onSelect: () => {} },
    ]);
    expect(menu()).toBeTruthy();
    expect(itemLabels()).toEqual(["Open", "Edit", "Delete"]);
  });

  it("renders separators and headings without turning them into actions", () => {
    showRowMenu(anchor, [
      { heading: "Manage" },
      { label: "Edit", onSelect: () => {} },
      { separator: true },
      { label: "Delete", onSelect: () => {}, danger: true },
    ]);
    expect(itemLabels()).toEqual(["Edit", "Delete"]);
    expect(doc.querySelectorAll(".row-context-menu .dropdown-divider").length).toBe(1);
    expect(doc.querySelector(".row-context-menu .dropdown-heading")!.textContent).toBe("Manage");
  });

  it("marks a danger item so Delete reads as destructive", () => {
    showRowMenu(anchor, [{ label: "Delete", onSelect: () => {}, danger: true }]);
    expect(doc.querySelector(".row-context-menu button")!.classList.contains("danger")).toBe(true);
  });

  it("carries an item's title through as the button tooltip", () => {
    showRowMenu(anchor, [{ label: "Clone", onSelect: () => {}, title: "Create a disabled copy" }]);
    expect(doc.querySelector(".row-context-menu button")!.getAttribute("title")).toBe("Create a disabled copy");
  });

  it("is a menu for assistive tech, and marks the anchor expanded", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }], { label: "Actions for Row name" });
    expect(menu()!.getAttribute("role")).toBe("menu");
    expect(menu()!.getAttribute("aria-label")).toBe("Actions for Row name");
    expect(doc.querySelector(".row-context-menu button")!.getAttribute("role")).toBe("menuitem");
    expect(anchor.getAttribute("aria-expanded")).toBe("true");
  });

  it("renders nothing for an empty or missing item list", () => {
    showRowMenu(anchor, []);
    expect(menu()).toBeFalsy();
    showRowMenu(null, [{ label: "Open", onSelect: () => {} }]);
    expect(menu()).toBeFalsy();
  });

  it("renders an icon beside the label without swallowing the label", () => {
    // The account menu (theme / push / logout) is the icon-bearing caller;
    // the label has to stay real text so the row is still findable by name.
    showRowMenu(anchor, [{ label: "Logout", icon: "<svg><path/></svg>", onSelect: () => {}, danger: true }]);
    const b = doc.querySelector(".row-context-menu button")!;
    expect(b.classList.contains("has-icon")).toBe(true);
    expect(b.classList.contains("danger")).toBe(true);
    expect(b.querySelector("svg")).toBeTruthy();
    expect(b.textContent).toBe("Logout");
  });

  it("mounts on <body>, not in the row — table wrappers clip overflow", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    expect(menu()!.parentElement!.tagName).toBe("BODY");
  });
});

describe("showRowMenu — activation", () => {
  it("runs the item's handler and closes first, so a modal isn't covered", () => {
    const order: string[] = [];
    showRowMenu(anchor, [{
      label: "Edit",
      onSelect: () => { order.push(menu() ? "menu-still-open" : "menu-closed"); },
    }]);
    (doc.querySelector(".row-context-menu button") as unknown as { click: () => void }).click();
    expect(order).toEqual(["menu-closed"]);
    expect(menu()).toBeFalsy();
  });

  it("a disabled item is inert and not focusable", () => {
    let ran = false;
    showRowMenu(anchor, [{ label: "Delete", onSelect: () => { ran = true; }, disabled: true }]);
    const b = doc.querySelector(".row-context-menu button") as unknown as { click: () => void; disabled: boolean };
    expect(b.disabled).toBe(true);
    b.click();
    expect(ran).toBe(false);
  });

  it("a throwing handler doesn't leave the menu on screen", () => {
    showRowMenu(anchor, [{ label: "Edit", onSelect: () => { throw new Error("boom"); } }]);
    (doc.querySelector(".row-context-menu button") as unknown as { click: () => void }).click();
    expect(menu()).toBeFalsy();
  });
});

describe("showRowMenu — dismissal", () => {
  it("closes on Escape", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(menu()).toBeFalsy();
    expect(anchor.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on a pointerdown outside itself", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    doc.body.dispatchEvent(new win.Event("pointerdown", { bubbles: true }));
    expect(menu()).toBeFalsy();
  });

  it("stays open on a pointerdown inside itself", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    doc.querySelector(".row-context-menu")!.dispatchEvent(new win.Event("pointerdown", { bubbles: true }));
    expect(menu()).toBeTruthy();
  });

  it("closes on scroll — it is fixed and cannot follow its anchor", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    win.dispatchEvent(new win.Event("scroll"));
    expect(menu()).toBeFalsy();
  });

  it("closes when a container HOLDING the anchor scrolls", () => {
    const wrap = doc.createElement("div");
    doc.body.appendChild(wrap);
    // `anchor` is typed as the lib.dom element; `wrap` is happy-dom's.
    wrap.appendChild(anchor as unknown as typeof wrap);
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    wrap.dispatchEvent(new win.Event("scroll", { bubbles: true }));
    expect(menu()).toBeFalsy();
  });

  it("survives a scroll in a container that does NOT hold the anchor", () => {
    // The dashboard's NOC auto-scroll creeps every overflowing widget body a
    // pixel every 80 ms. Closing on those made the page-header account menu
    // flash open and vanish; the anchor never moved, so the menu is still
    // correctly placed.
    const elsewhere = doc.createElement("div");
    doc.body.appendChild(elsewhere);
    showRowMenu(anchor, [{ label: "Logout", onSelect: () => {} }]);
    elsewhere.dispatchEvent(new win.Event("scroll", { bubbles: true }));
    expect(menu()).toBeTruthy();
  });

  it("closes on resize", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    win.dispatchEvent(new win.Event("resize"));
    expect(menu()).toBeFalsy();
  });

  it("a second click on the same anchor toggles it shut instead of stacking", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    expect(doc.querySelectorAll(".row-context-menu").length).toBe(0);
  });

  it("stays open on a pointerdown inside the anchor's own children", () => {
    // The account badge's trigger wraps an avatar, a name and a caret. Closing
    // here would let the click that follows re-open it, so a second click on
    // the badge could never dismiss the menu.
    anchor.innerHTML = '<span id="anchor-kid">david.moore</span>';
    showRowMenu(anchor, [{ label: "Logout", onSelect: () => {} }]);
    doc.querySelector("#anchor-kid")!.dispatchEvent(new win.Event("pointerdown", { bubbles: true }));
    expect(menu()).toBeTruthy();
  });

  it("opening from a different anchor replaces the open menu", () => {
    const other = doc.createElement("button");
    doc.body.appendChild(other);
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    showRowMenu(other, [{ label: "Edit", onSelect: () => {} }]);
    expect(doc.querySelectorAll(".row-context-menu").length).toBe(1);
    expect(itemLabels()).toEqual(["Edit"]);
    // The anchor that lost the menu must not be left claiming it's expanded.
    expect(anchor.getAttribute("aria-expanded")).toBe("false");
  });

  it("closeRowMenu is safe when nothing is open", () => {
    expect(() => closeRowMenu()).not.toThrow();
  });

  it("removes its listeners on close — a later scroll can't throw", () => {
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    closeRowMenu();
    expect(() => win.dispatchEvent(new win.Event("scroll"))).not.toThrow();
    expect(menu()).toBeFalsy();
  });
});

describe("showRowMenu — the open-menu stamp", () => {
  /**
   * `data-rowmenu-open` on the anchor is what tells a container not to move
   * while a fixed menu is pinned to one of its children. The dashboard's NOC
   * auto-scroll reads it (dashboard.js → startAutoScroll): a single 1px creep
   * tick scrolls the widget body, which contains the anchor, which closes the
   * menu — so a row menu on a scrolling widget vanished before the operator
   * could pick anything. Hover can't cover it: the menu is body-mounted, so
   * reaching for it is a mouseleave from the widget.
   *
   * Both halves matter. A stamp left behind on a closed menu freezes that
   * widget for as long as the row survives its next re-render.
   */
  it("stamps the anchor while the menu is open", () => {
    expect(anchor.hasAttribute("data-rowmenu-open")).toBe(false);
    showRowMenu(anchor, [{ label: "Acknowledge alert…", onSelect: () => {} }]);
    expect(anchor.hasAttribute("data-rowmenu-open")).toBe(true);
  });

  it("clears the stamp on every close path", () => {
    const paths: Array<[string, () => void]> = [
      ["closeRowMenu", () => closeRowMenu()],
      ["Escape", () => {
        const ev = new win.Event("keydown", { bubbles: true }) as unknown as { key: string };
        ev.key = "Escape";
        doc.dispatchEvent(ev as never);
      }],
      ["selecting an item", () => (doc.querySelector(".row-context-menu button") as unknown as HTMLElement).click()],
      ["a scroll that moved the anchor", () => doc.body.dispatchEvent(new win.Event("scroll", { bubbles: true }))],
    ];
    for (const [name, close] of paths) {
      showRowMenu(anchor, [{ label: "Open device", onSelect: () => {} }]);
      expect(anchor.hasAttribute("data-rowmenu-open"), name).toBe(true);
      close();
      expect(menu(), name).toBeFalsy();
      expect(anchor.hasAttribute("data-rowmenu-open"), name).toBe(false);
    }
  });

  it("moves the stamp when another row claims the menu", () => {
    const other = doc.createElement("button") as unknown as HTMLElement;
    doc.body.appendChild(other as never);
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    showRowMenu(other, [{ label: "Open", onSelect: () => {} }]);
    expect(anchor.hasAttribute("data-rowmenu-open")).toBe(false);
    expect(other.hasAttribute("data-rowmenu-open")).toBe(true);
  });
});

describe("showRowMenu — stacking layer", () => {
  /**
   * The menu is body-mounted and fixed, so its z-index is compared against the
   * other BODY-level layers rather than against the surface the row is on. At
   * the stylesheet's 900 that is right for a list page and wrong inside an
   * overlay: the asset details General tab's upstream rows shipped with their
   * menu opening BEHIND the slide-over that owns them (2026-09).
   *
   * happy-dom has no stylesheet here, so these set the layer inline — which is
   * exactly what the helper reads (computed z-index up the ancestor chain).
   */
  function anchorInside(zIndexes: string[]) {
    let host = doc.body as unknown as HTMLElement;
    for (const z of zIndexes) {
      const el = doc.createElement("div") as unknown as HTMLElement;
      el.style.position = "fixed";
      el.style.zIndex = z;
      host.appendChild(el as never);
      host = el;
    }
    const btn = doc.createElement("button") as unknown as HTMLElement;
    btn.id = "nested-anchor";
    host.appendChild(btn as never);
    return btn;
  }

  it("lifts the menu one above a slide-over overlay", () => {
    // .slideover-overlay is 1050 and the .slideover inside it 1000.
    const btn = anchorInside(["1050", "1000"]);
    showRowMenu(btn, [{ label: "Open asset", onSelect: () => {} }]);
    expect((menu() as unknown as HTMLElement).style.zIndex).toBe("1051");
  });

  it("clears the deepest layer, not the nearest ancestor", () => {
    // A control inside the slide-over's own nested panel: the ANCESTOR with the
    // greatest z-index is what the menu has to beat.
    const btn = anchorInside(["1050", "1200", "5"]);
    showRowMenu(btn, [{ label: "Open asset", onSelect: () => {} }]);
    expect((menu() as unknown as HTMLElement).style.zIndex).toBe("1201");
  });

  it("leaves a plain list-page menu on the stylesheet's base", () => {
    // Nothing above 900 in play — no inline z-index, so the menu keeps 900 and
    // stays UNDER the modal overlay a verb typically opens.
    showRowMenu(anchor, [{ label: "Open", onSelect: () => {} }]);
    expect((menu() as unknown as HTMLElement).style.zIndex).toBe("");
  });

  it("never demotes: an ancestor below the base is ignored", () => {
    const btn = anchorInside(["10"]);
    showRowMenu(btn, [{ label: "Open", onSelect: () => {} }]);
    expect((menu() as unknown as HTMLElement).style.zIndex).toBe("");
  });
});

// Left click opens, right click shows the menu. An item marked `primary` is
// what a plain click does; a right click (the `contextmenu` listener in app.js)
// replays the click with the menu forced, so every call site's click handler
// builds its items unchanged.
describe("left click opens, right click shows the menu", () => {
  function contextmenu(target: Element, init: Record<string, unknown> = { clientX: 120, clientY: 80 }) {
    const ev = new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, ...init,
    });
    target.dispatchEvent(ev);
    return ev;
  }

  it("runs the primary item on a plain call instead of drawing the menu", () => {
    const opened: string[] = [];
    showRowMenu(anchor, [
      { label: "Open", primary: true, onSelect: () => opened.push("open") },
      { label: "Delete", onSelect: () => opened.push("delete") },
    ]);
    expect(menu()).toBeNull();
    expect(opened).toEqual(["open"]);
  });

  it("still draws the menu when no item is primary (nothing to open)", () => {
    showRowMenu(anchor, [{ label: "Change Role", onSelect: () => {} }]);
    expect(itemLabels()).toEqual(["Change Role"]);
  });

  it("skips a disabled primary and draws the menu", () => {
    showRowMenu(anchor, [{ label: "Open", primary: true, disabled: true, onSelect: () => {} }]);
    expect(menu()).toBeTruthy();
  });

  it("draws the menu when the caller passes menuAt (an async right click)", () => {
    const opened: string[] = [];
    showRowMenu(anchor, [{ label: "Open", primary: true, onSelect: () => opened.push("open") }],
      { menuAt: { x: 10, y: 20 } });
    expect(itemLabels()).toEqual(["Open"]);
    expect(opened).toEqual([]);
  });

  it("a right click on a row-menu trigger replays the click and opens the menu", () => {
    anchor.className = "row-menu-trigger";
    const opened: string[] = [];
    anchor.addEventListener("click", () => {
      showRowMenu(anchor, [
        { label: "Open", primary: true, onSelect: () => opened.push("open") },
        { label: "Edit", onSelect: () => {} },
      ]);
    });
    const ev = contextmenu(anchor);
    expect(ev.defaultPrevented).toBe(true); // the browser's own menu is suppressed
    expect(itemLabels()).toEqual(["Open", "Edit"]);
    expect(opened).toEqual([]);
    // …and the forced state ends with that click: the next plain click opens.
    closeRowMenu({ silent: true });
    anchor.dispatchEvent(new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent("click", { bubbles: true }));
    expect(opened).toEqual(["open"]);
  });

  it("answers rowMenuGesture() with the pointer during the replayed click only", () => {
    const seen: unknown[] = [];
    const gesture = (win as unknown as { rowMenuGesture: () => unknown }).rowMenuGesture;
    anchor.setAttribute("data-row-menu", "");
    anchor.addEventListener("click", () => { seen.push(gesture()); });
    contextmenu(anchor, { clientX: 120, clientY: 80 });
    expect(seen).toEqual([{ x: 120, y: 80 }]);
    expect(gesture()).toBeNull();
  });

  it("a keyboard Menu key (no pointer position) anchors under the trigger", () => {
    const seen: unknown[] = [];
    const gesture = (win as unknown as { rowMenuGesture: () => unknown }).rowMenuGesture;
    anchor.className = "row-menu-trigger";
    anchor.addEventListener("click", () => { seen.push(gesture()); });
    contextmenu(anchor, { clientX: 0, clientY: 0 });
    expect(seen).toEqual([{ x: null, y: null }]);
  });

  it("leaves the browser menu alone off a trigger, and on Shift+right-click", () => {
    const other = doc.createElement("span");
    doc.body.appendChild(other);
    expect(contextmenu(other as unknown as Element).defaultPrevented).toBe(false);
    anchor.className = "row-menu-trigger";
    expect(contextmenu(anchor, { clientX: 5, clientY: 5, shiftKey: true }).defaultPrevented).toBe(false);
  });

  it("a right click focuses the menu, not its first item; the Menu key focuses the item", () => {
    anchor.className = "row-menu-trigger";
    anchor.addEventListener("click", () => {
      showRowMenu(anchor, [{ label: "Open", primary: true, onSelect: () => {} }, { label: "Edit", onSelect: () => {} }]);
    });
    contextmenu(anchor, { clientX: 120, clientY: 80 });
    expect(doc.activeElement).toBe(menu());
    // ↓ from there lands on the first item.
    doc.body.dispatchEvent(new win.KeyboardEvent("keydown",
      { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect((doc.activeElement as unknown as HTMLElement).textContent).toBe("Open");
    closeRowMenu({ silent: true });
    contextmenu(anchor, { clientX: 0, clientY: 0 });
    expect((doc.activeElement as unknown as HTMLElement).textContent).toBe("Open");
  });

  it("a second right click re-opens rather than toggling closed", () => {
    anchor.className = "row-menu-trigger";
    anchor.addEventListener("click", () => {
      showRowMenu(anchor, [{ label: "Open", primary: true, onSelect: () => {} }]);
    });
    contextmenu(anchor);
    contextmenu(anchor, { clientX: 200, clientY: 90 });
    expect(doc.querySelectorAll(".row-context-menu")).toHaveLength(1);
  });
});

// A `<tr data-row-menu-row>` makes the whole row the right-click target (the
// Assets list), and in a selectable table a right click on an unselected row
// selects it first, file-explorer style, so the menu's selection verbs act on
// the row that was clicked.
describe("right click anywhere on a data-row-menu-row", () => {
  function contextmenu(target: Element) {
    const ev = new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: 120, clientY: 80,
    });
    target.dispatchEvent(ev);
    return ev;
  }
  function row(id: string, checked = false) {
    return '<tr data-row-menu-row id="' + id + '">' +
      '<td class="cb-col"><input type="checkbox" class="row-cb"' + (checked ? " checked" : "") + '></td>' +
      '<td><button class="row-menu-trigger" id="' + id + '-name">' + id + '</button></td>' +
      '<td><span id="' + id + '-ip">10.0.0.1</span> <a href="https://example.test" id="' + id + '-link">x</a>' +
      ' <a href="#" id="' + id + '-hash">y</a> <input id="' + id + '-field"></td></tr>';
  }
  let tbody: Element;
  let clicked: string[];
  beforeEach(() => {
    doc.body.innerHTML = "<table><tbody>" + row("r1") + row("r2") + row("r3") + "</tbody></table>";
    tbody = doc.querySelector("tbody") as unknown as Element;
    clicked = [];
    doc.querySelectorAll(".row-menu-trigger").forEach((b) => {
      b.addEventListener("click", () => {
        clicked.push(b.id);
        showRowMenu(b, [{ label: "Open", primary: true, onSelect: () => {} }, { label: "Edit", onSelect: () => {} }]);
      });
    });
  });
  const checked = () => Array.from(doc.querySelectorAll("input.row-cb"))
    .map((cb) => ((cb as unknown as HTMLInputElement).checked ? 1 : 0));

  it("a right click on a plain cell opens that row's menu through its trigger", () => {
    const ev = contextmenu(doc.querySelector("#r2-ip") as unknown as Element);
    expect(ev.defaultPrevented).toBe(true);
    expect(clicked).toEqual(["r2-name"]);
    expect(itemLabels()).toEqual(["Open", "Edit"]);
  });

  it("an in-page '#' link counts as the row; a real link and a field keep the browser's menu", () => {
    expect(contextmenu(doc.querySelector("#r1-hash") as unknown as Element).defaultPrevented).toBe(true);
    expect(contextmenu(doc.querySelector("#r1-link") as unknown as Element).defaultPrevented).toBe(false);
    expect(contextmenu(doc.querySelector("#r1-field") as unknown as Element).defaultPrevented).toBe(false);
  });

  it("selects an unselected row, replacing the selection, before the click is replayed", () => {
    const seenAtClick: number[][] = [];
    (doc.querySelector("#r3-name") as unknown as Element).addEventListener("click", () => seenAtClick.push(checked()));
    let cleared = 0;
    tbody.addEventListener("polaris:rowselect-clear", () => { cleared++; });
    (doc.querySelector("#r1 input") as unknown as HTMLInputElement).checked = true;
    contextmenu(doc.querySelector("#r3-ip") as unknown as Element);
    expect(cleared).toBe(1);
    expect(seenAtClick).toEqual([[0, 0, 1]]);
  });

  it("keeps the whole selection when the right-clicked row is already in it", () => {
    (doc.querySelector("#r1 input") as unknown as HTMLInputElement).checked = true;
    (doc.querySelector("#r2 input") as unknown as HTMLInputElement).checked = true;
    let cleared = 0;
    tbody.addEventListener("polaris:rowselect-clear", () => { cleared++; });
    contextmenu(doc.querySelector("#r2-ip") as unknown as Element);
    expect(cleared).toBe(0);
    expect(checked()).toEqual([1, 1, 0]);
  });

  it("a row without the attribute is not a target off its trigger", () => {
    (doc.querySelector("#r1") as unknown as Element).removeAttribute("data-row-menu-row");
    expect(contextmenu(doc.querySelector("#r1-ip") as unknown as Element).defaultPrevented).toBe(false);
    expect(clicked).toEqual([]);
  });
});

// The same attribute makes a DOUBLE click anywhere on the row open it: the
// listener replays a plain click on the row's trigger, so the primary verb runs
// (or, with no primary, the menu shows). The trigger itself, fields, buttons
// and real links keep their own double-click.
describe("double click anywhere on a data-row-menu-row", () => {
  function dblclick(target: Element) {
    const ev = new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent("dblclick", {
      bubbles: true, cancelable: true, button: 0,
    });
    target.dispatchEvent(ev);
    return ev;
  }
  let opened: string[];
  function build(primary: boolean) {
    doc.body.innerHTML = '<table><tbody><tr data-row-menu-row id="r1">' +
      '<td><button class="row-menu-trigger" id="r1-name">r1</button></td>' +
      '<td><span id="r1-ip">10.0.0.1</span> <a href="https://example.test" id="r1-link">x</a>' +
      ' <input id="r1-field"> <button id="r1-star">*</button></td></tr>' +
      '<tr id="r2"><td><button class="row-menu-trigger" id="r2-name">r2</button></td><td id="r2-ip">x</td></tr>' +
      "</tbody></table>";
    opened = [];
    doc.querySelectorAll(".row-menu-trigger").forEach((b) => {
      b.addEventListener("click", () => {
        showRowMenu(b, [
          { label: "Open", primary, onSelect: () => { opened.push(b.id); } },
          { label: "Edit", onSelect: () => {} },
        ]);
      });
    });
  }

  it("opens the row through its primary verb from a plain cell", () => {
    build(true);
    dblclick(doc.querySelector("#r1-ip") as unknown as Element);
    expect(opened).toEqual(["r1-name"]);
    expect(menu()).toBeNull();
  });

  it("shows the menu when the row has no primary verb", () => {
    build(false);
    dblclick(doc.querySelector("#r1-ip") as unknown as Element);
    expect(opened).toEqual([]);
    expect(itemLabels()).toEqual(["Open", "Edit"]);
  });

  it("leaves the trigger, buttons, fields and real links alone", () => {
    build(true);
    for (const id of ["#r1-name", "#r1-star", "#r1-field", "#r1-link"]) {
      dblclick(doc.querySelector(id) as unknown as Element);
    }
    expect(opened).toEqual([]);
  });

  it("a row without the attribute does nothing", () => {
    build(true);
    dblclick(doc.querySelector("#r2-ip") as unknown as Element);
    expect(opened).toEqual([]);
  });
});

// Which list pages opt their rows in. Each is one attribute on a <tr> built in
// a string, so a rewrite of the row template silently drops the double-click
// open and the whole-row right-click menu; pin the count per file.
describe("list pages that open on double click and menu on right click", () => {
  const cases: Array<[string, number]> = [
    ["public/js/assets.js", 5], // the Assets list + Firewall Sightings (a resolved gate's row) + the System tab's Interfaces, Storage and Hardware Sensors — every assets-*.js split file (assetsSource)
    ["public/js/users.js", 3],
    ["public/js/automations.js", 1],
    ["public/js/blocks.js", 1],
    ["public/js/subnets.js", 2], // a live network + an archived one (read-only View / Delete menu)
    ["public/js/path-checks.js", 2],
    ["public/js/assets-discovery.js", 1],
    ["public/js/alert-groups.js", 1], // Automations → Alert Groups (Edit / Clone / View code / Export / Delete)
    ["public/js/ip-panel.js", 1], // the network slide-over's address table (Edit / Reserve / Release, and over a selection)
  ];
  for (const [file, n] of cases) {
    it(file + " marks its row" + (n > 1 ? "s" : ""), () => {
      const src = file === "public/js/assets.js" ? assetsSource() : readFileSync(resolve(__dirname, "../..", file), "utf8");
      expect((src.match(/<tr data-row-menu-row/g) || []).length).toBe(n);
    });
  }
});
