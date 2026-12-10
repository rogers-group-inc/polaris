/**
 * tests/unit/rolePeopleTokenSplitDom.test.ts — business rule 220 in the UI:
 * a role is for people or for API tokens, never both.
 *
 * - the person role pickers (create user / change role, group mapping) leave
 *   out a token-bound role unless it is already the selected one;
 * - the token mint dialog shows a role people hold, disabled, with the reason;
 * - a role that is already both (pre-rule) is named above the Roles table,
 *   protected built-ins included, and badged on its row.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const g = globalThis as Record<string, unknown>;
const USERS_SRC = readFileSync(resolve(__dirname, "../../public/js/users.js"), "utf8");
const TOKENS_SRC = readFileSync(resolve(__dirname, "../../public/js/server-settings-api-tokens.js"), "utf8");

let win: InstanceType<typeof Window>;
let doc: Window["document"];

function fn<T>(name: string): T {
  const f = (win as unknown as Record<string, unknown>)[name] ?? g[name];
  expect(typeof f, `missing ${name}`).toBe("function");
  return f as T;
}

const base = { description: null, color: null, permissions: {}, grantReviewNeeded: false, mappingCount: 0 };
const ROLES = [
  { ...base, id: "r-admin", name: "admin", isBuiltIn: true, isProtected: true, userCount: 2, tokenCount: 1, mixedUse: true },
  { ...base, id: "r-help", name: "helpdesk", isBuiltIn: false, isProtected: false, userCount: 4, tokenCount: 0, mixedUse: false },
  { ...base, id: "r-bot", name: "siem-bot", isBuiltIn: false, isProtected: false, userCount: 0, tokenCount: 2, mixedUse: false },
];

function setRoles(list: unknown[]): void {
  g._rolesRaw = list;
  const byId: Record<string, unknown> = {};
  (list as Array<{ id: string }>).forEach(r => { byId[r.id] = r; });
  g._rolesById = byId;
}

beforeEach(() => {
  win = new Window();
  doc = win.document;
  g.window = win;
  g.document = doc;
  g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.fetch = () => Promise.reject(new Error("no network in this test"));
  g.showToast = () => {};
  g.escapeHtml = (s: unknown) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.api = { roles: {}, users: {} };
  g.randomRoleColor = () => "#4fc3f7";
  g.roleBadgeStyleFromColor = () => "";
  g.formatDate = (d: unknown) => String(d);
  doc.body.innerHTML =
    "<div id='roles-mixed-note' hidden></div><table><tbody id='roles-tbody'></tbody></table><div id='tab-api-tokens'></div>";
  try { (0, eval)(USERS_SRC); } catch { /* page boot wiring */ }
  try { (0, eval)(TOKENS_SRC); } catch { /* page boot wiring */ }
  setRoles(ROLES);
});

const optionIds = (html: string) => Array.from(html.matchAll(/<option value="([^"]*)"/g)).map(m => m[1]);

describe("rule 220 — person role pickers", () => {
  it("leave out a token-bound role — a shared (pre-rule) one too, as the server refuses it", () => {
    const html = fn<(id: string, sel: string | null, def?: string) => string>("roleSelectHtml")("f-role", null, "helpdesk");
    expect(optionIds(html)).toEqual(["r-help"]);
  });

  it("keep it when it is already the selected one (a pre-rule account)", () => {
    const html = fn<(id: string, sel: string | null) => string>("roleSelectHtml")("f-role", "r-bot");
    expect(optionIds(html)).toContain("r-bot");
  });
});

describe("rule 220 — Roles table", () => {
  it("names every shared role above the table, protected admin included", () => {
    fn<() => void>("renderRolesBody")();
    const note = doc.getElementById("roles-mixed-note") as unknown as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("admin (1 API token)");
    expect(note.textContent).toContain("Clone the role");
  });

  it("badges a token-only role, and hides the note when nothing is shared", () => {
    setRoles(ROLES.map(r => ({ ...r, mixedUse: false })));
    fn<() => void>("renderRolesBody")();
    expect((doc.getElementById("roles-mixed-note") as unknown as HTMLElement).hidden).toBe(true);
    expect(doc.getElementById("roles-tbody")!.textContent).toContain("API tokens");
  });
});

describe("rule 220 — token mint picker", () => {
  it("shows a role people hold disabled, with the way out", () => {
    fn<(...a: unknown[]) => void>("renderApiTokensTab")(
      [],
      [
        { id: "r-help", name: "helpdesk", adminEquivalent: false, grantsQuarantineWrite: false, heldByPeople: true },
        { id: "r-bot", name: "siem-bot", adminEquivalent: false, grantsQuarantineWrite: false, heldByPeople: false },
      ],
      [], "https://x/api/v1", null,
    );
    const help = doc.querySelector('option[value="r-help"]') as unknown as HTMLOptionElement;
    const bot = doc.querySelector('option[value="r-bot"]') as unknown as HTMLOptionElement;
    expect(help.disabled).toBe(true);
    expect(help.textContent).toContain("clone it for a token");
    expect(bot.disabled).toBe(false);
  });
});
