/**
 * tests/unit/roleCloneDom.test.ts — the roles table's Clone verb.
 *
 * Clone opens the New Role slide-over pre-filled from another role (its
 * permissions, description and colour) under a free "-copy" name; Save creates
 * it through POST /roles like any new role, and nothing is stored before that.
 * users.js is a classic browser script, eval'd into a happy-dom Window (the
 * roleMatrixLaddersDom.test.ts idiom).
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { FUNCTION_KEYS, FUNCTION_SECTIONS, ACCESS_LEVELS } from "../../src/api/middleware/permissions.js";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const g = globalThis as Record<string, unknown>;
const USERS_SRC = readFileSync(resolve(__dirname, "../../public/js/users.js"), "utf8");

let win: InstanceType<typeof Window>;
let doc: Window["document"];
let created: unknown[];

function fn<T>(name: string): T {
  const f = (win as unknown as Record<string, unknown>)[name] ?? g[name];
  expect(typeof f, `users.js no longer exposes ${name}`).toBe("function");
  return f as T;
}

const matrixSpec = {
  accessLevels: ACCESS_LEVELS,
  sections: FUNCTION_SECTIONS.map(s => ({ ...s })),
  functions: FUNCTION_KEYS.map(f => ({ ...f })),
};

function perms(base: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of FUNCTION_KEYS) out[f.key] = base;
  return out;
}

const helpdesk = {
  id: "r-help", name: "helpdesk", description: "Front line", color: "#ff8800",
  permissions: { ...perms("none"), assets: "read", users: "write" },
  userCount: 7, isBuiltIn: false, isProtected: false,
};
const admin = {
  id: "r-admin", name: "admin", description: "Everything", color: null,
  permissions: perms("fullwrite"), userCount: 2, isBuiltIn: true, isProtected: true,
};

function setRoles(list: Array<Record<string, unknown>>): void {
  const byId: Record<string, unknown> = {};
  list.forEach(r => { byId[r.id as string] = r; });
  g._rolesById = byId;
  (win as unknown as Record<string, unknown>)._rolesById = byId;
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
  created = [];
  g.api = { roles: { create: async (body: unknown) => { created.push(body); return { id: "new" }; } }, users: {} };
  g.collectOtherTags = () => [];
  g.regionPickerHTML = () => "";
  g.otherTagsFieldHTML = () => "";
  g.tagFieldHTML = () => "";
  g.randomRoleColor = () => "#4fc3f7";
  g.roleBadgeStyleFromColor = () => "";
  g.raiseSlideover = () => {};
  g.revealOverlay = () => {};
  g.initSlideoverResize = () => {};

  doc.body.innerHTML = "<div id='role-slideover-mount'></div>";
  try { (0, eval)(USERS_SRC); } catch { /* boot wiring touches page-specific DOM */ }
  g._matrixSpec = matrixSpec;
  (win as unknown as Record<string, unknown>)._matrixSpec = matrixSpec;
  g.loadRoles = () => {};
  g.loadUsers = () => {};
  setRoles([helpdesk, admin]);
});

describe("roles table — Clone", () => {
  it("the row menu offers Clone after Edit, for built-in roles too", () => {
    const items = fn<(r: unknown) => Array<{ label?: string }>>("_roleMenuItems");
    expect(items(helpdesk).map(i => i.label).slice(0, 2)).toEqual(["Edit", "Clone"]);
    expect(items(admin).some(i => i.label === "Clone")).toBe(true);
  });

  it("names the copy -copy, then -copy2, inside the 32-character limit", () => {
    const name = fn<(n: string) => string>("_cloneRoleName");
    expect(name("helpdesk")).toBe("helpdesk-copy");
    setRoles([helpdesk, admin, { ...helpdesk, id: "r2", name: "Helpdesk-Copy" }]);
    expect(name("helpdesk")).toBe("helpdesk-copy2");
    const long = "x".repeat(32);
    expect(name(long)).toBe("x".repeat(27) + "-copy");
    expect(name(long).length).toBeLessThanOrEqual(32);
  });

  it("opens New Role pre-filled from the source, and Save creates it", async () => {
    const open = fn<(id: string | null, opts?: unknown) => Promise<void>>("openRoleSlideover");
    await open(null, { cloneFrom: "r-help" });
    const nameEl = doc.getElementById("f-role-name") as unknown as HTMLInputElement;
    expect(nameEl.value).toBe("helpdesk-copy");
    expect(nameEl.disabled).toBe(false);
    expect((doc.getElementById("f-role-description") as unknown as HTMLInputElement).value).toBe("Front line");
    expect(doc.body.textContent).toContain("copy of helpdesk");
    expect(doc.body.textContent).toContain("Not yet assigned");
    const checked = (key: string) =>
      (doc.querySelector(`input[name="perm-${key}"]:checked`) as unknown as HTMLInputElement | null)?.value;
    expect(checked("assets")).toBe("read");
    expect(checked("users")).toBe("write");

    (doc.getElementById("role-slideover-save") as unknown as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 0));
    expect(created).toHaveLength(1);
    const body = created[0] as { name: string; description: string; color: string; permissions: Record<string, string> };
    expect(body.name).toBe("helpdesk-copy");
    expect(body.description).toBe("Front line");
    expect(body.color).toBe("#ff8800");
    expect(body.permissions.assets).toBe("read");
    expect(body.permissions.users).toBe("write");
  });

  it("a clone of a protected built-in role is editable and savable", async () => {
    const open = fn<(id: string | null, opts?: unknown) => Promise<void>>("openRoleSlideover");
    await open(null, { cloneFrom: "r-admin" });
    expect((doc.getElementById("f-role-name") as unknown as HTMLInputElement).disabled).toBe(false);
    const save = doc.getElementById("role-slideover-save") as unknown as HTMLElement;
    expect(save.style.display).not.toBe("none");
  });
});
