/**
 * tests/unit/sidebarNoticeTooltipDom.test.ts
 *
 * The sidebar notice panels (role review, failed integrations, FortiManager
 * proxy advice, signing failure, platform advisory, update progress, running
 * operations) render every line as a single ellipsised row. One delegated
 * mouseover listener in app-sidebar.js gives a cut-off line a native tooltip
 * holding its whole text. A line with its own authored title keeps it.
 *
 * The listener is pulled out of app-sidebar.js rather than evaluating the
 * whole shell. happy-dom does no layout, so truncation is stubbed through
 * scrollWidth / clientWidth.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { appFileSource } from "./_appSource.js";

// The checkout may carry CRLF; the block lookup below matches on "\n".
const SRC = appFileSource("app-sidebar.js").replace(/\r\n/g, "\n");

function extractHoverBlock(src: string): string {
  const start = src.indexOf("(function () {\n  var LINE_SELECTOR");
  if (start < 0) throw new Error("notice hover block not found");
  const end = src.indexOf("})();", start);
  return src.slice(start, end + "})();".length);
}

function truncate(el: HTMLElement, cut: boolean) {
  Object.defineProperty(el, "scrollWidth", { configurable: true, get: () => (cut ? 300 : 100) });
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => 100 });
}

function hover(el: Element) {
  el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
}

describe("sidebar notice lines — full text on hover", () => {
  beforeAll(() => {
    new Function(extractHoverBlock(SRC))();
  });

  beforeEach(() => {
    document.body.innerHTML =
      '<div id="role-review-status" class="query-status">' +
        '<div class="query-status-header"><span class="query-status-label">1 new user logged in</span></div>' +
        '<ul class="query-status-list"><li><div>' +
          '<span class="query-status-name" title="authored">ga-someone@example.com</span>' +
          '<span class="query-status-progress" id="sub">Role: readonly · SSO — may need role change</span>' +
        '</div></li></ul>' +
      '</div>' +
      '<div class="elsewhere"><span class="query-status-progress" id="outside">not a notice</span></div>';
  });

  it("a cut-off line gets its whole text as a title", () => {
    const sub = document.getElementById("sub")!;
    truncate(sub, true);
    hover(sub);
    expect(sub.getAttribute("title")).toBe("Role: readonly · SSO — may need role change");
  });

  it("a line that fits gets no title, and loses one it was given once it fits", () => {
    const sub = document.getElementById("sub")!;
    truncate(sub, false);
    hover(sub);
    expect(sub.hasAttribute("title")).toBe(false);
    truncate(sub, true);
    hover(sub);
    expect(sub.hasAttribute("title")).toBe(true);
    truncate(sub, false);
    hover(sub);
    expect(sub.hasAttribute("title")).toBe(false);
  });

  it("an authored title is kept", () => {
    const name = document.querySelector(".query-status-name") as HTMLElement;
    truncate(name, true);
    hover(name);
    expect(name.getAttribute("title")).toBe("authored");
  });

  it("the header label is covered too", () => {
    const label = document.querySelector(".query-status-label") as HTMLElement;
    truncate(label, true);
    hover(label);
    expect(label.getAttribute("title")).toBe("1 new user logged in");
  });

  it("only lines inside a notice panel are touched", () => {
    const out = document.getElementById("outside")!;
    truncate(out, true);
    hover(out);
    expect(out.hasAttribute("title")).toBe(false);
  });
});
