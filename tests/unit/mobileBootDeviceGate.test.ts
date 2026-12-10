/**
 * tests/unit/mobileBootDeviceGate.test.ts — business rule 212(b) on the phone.
 *
 * Signed in through SSO on a browser that is not registered, /auth/me answers
 * 403 device_not_registered. The phone's boot must go to the registration
 * screen, never its login: with skip-login SSO the login sends the browser
 * straight back through Azure, which signs in silently and lands on the phone
 * app again — the sign-in loop reported 2026-12-10. A plain signed-out 401
 * still shows the login.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MOBILE_APP_JS = readFileSync(join(process.cwd(), "public", "js", "mobile", "app.js"), "utf-8");

function extractFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  let i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) break; }
  }
  return src.slice(start, i + 1);
}

function harness(response: { status: number; body: unknown }) {
  const calls: string[] = [];
  const g = globalThis as Record<string, unknown>;
  g.fetch = async () => new Response(JSON.stringify(response.body), { status: response.status, headers: { "content-type": "application/json" } });
  g.PolarisAuth = { renderLogin: () => { calls.push("login"); } };
  g.PolarisAuthFlow = undefined;
  (window as unknown as Record<string, unknown>).PolarisDeviceGate = {
    isRefusal: (status: number, data: { code?: string } | null) => status === 403 && !!data && data.code === "device_not_registered",
    lock: () => { calls.push("lock"); },
  };
  document.body.innerHTML = '<div id="app"></div>';
  const src = [
    'var app = document.getElementById("app");',
    "var currentUser = null;",
    "function adoptAccountTheme() {}",
    "async " + extractFn(MOBILE_APP_JS, "boot"),
    "return boot;",
  ].join("\n");
  const boot = new Function(src)() as () => Promise<void>;
  return { calls, boot };
}

describe("phone boot on a browser that is not registered (rule 212(b))", () => {
  beforeEach(() => { document.body.innerHTML = ""; });

  it("goes to the registration screen, never the login (no SSO loop)", async () => {
    const h = harness({ status: 403, body: { error: "This browser is not registered.", code: "device_not_registered" } });
    await h.boot();
    expect(h.calls).toEqual(["lock"]);
    expect(document.getElementById("app")!.textContent).toContain("Opening browser registration");
  });

  it("a signed-out 401 still shows the login", async () => {
    const h = harness({ status: 401, body: { error: "Not signed in" } });
    await h.boot();
    expect(h.calls).toEqual(["login"]);
  });

  it("another 403 (not the device refusal) is not mistaken for it", async () => {
    const h = harness({ status: 403, body: { error: "Forbidden" } });
    await h.boot();
    expect(h.calls).toEqual(["login"]);
  });
});
