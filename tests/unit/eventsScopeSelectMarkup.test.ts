/**
 * tests/unit/eventsScopeSelectMarkup.test.ts — business rule 141 (h): the
 * Events log's All Tags / My Tags drop-down (public/events.html). Its values
 * stay `all` / `mine`, which events.js saves in the page prefs and sends as
 * `mine=1`, so a choice saved under the earlier button pair carries over.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const html = readFileSync(resolve(__dirname, "../../public/events.html"), "utf8");
const js = readFileSync(resolve(__dirname, "../../public/js/events.js"), "utf8");

describe("the Events log's All Tags / My Tags drop-down", () => {
  it("is a select on the log's tab row reading All Tags / My Tags, All Tags first", () => {
    const doc = new Window().document;
    doc.body.innerHTML = html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>"));
    const sel = doc.getElementById("ev-scope") as unknown as HTMLSelectElement;
    expect(sel?.tagName).toBe("SELECT");
    expect(sel.closest("[data-head-for]")?.getAttribute("data-head-for")).toBe("log");
    expect(Array.from(sel.options).map((o) => [o.value, o.textContent])).toEqual([["all", "All Tags"], ["mine", "My Tags"]]);
  });

  it("is wired on change, not click (no button pair left)", () => {
    expect(js).toMatch(/evScopeSel\.addEventListener\("change"/);
    expect(js).not.toMatch(/data-scope/);
  });
});
