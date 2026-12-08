/**
 * tests/unit/deviceGateClient.test.ts — the browser half of the registered-
 * device gate (business rule 212(b)) in public/js/api.js.
 *
 * On the API's ONE refusal, 403 {code:"device_not_registered"}, a page must:
 * drop what it holds (Cache Storage, sessionStorage, every localStorage key but
 * the appearance ones) and go to /device.html — whichever caller saw it, since
 * the check sits on window.fetch. Any other 403 is left alone, the device
 * screen itself never redirects to itself, and the phone app is sent back to
 * itself (?app=mobile) once approved.
 *
 * api.js is a classic script: evaluated in a vm context whose globals are the
 * stubs below (the apiResponseParse.test.ts approach).
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

const SRC = readFileSync(resolve(process.cwd(), "public/js/api.js"), "utf-8");

class MemStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
  keys() { return [...this.m.keys()].sort(); }
}

function respond(status: number, body: unknown) {
  const text = JSON.stringify(body);
  const make = () => ({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(JSON.parse(text)),
    clone: () => make(),
  });
  return make();
}

function load(opts: { pathname?: string; reply: ReturnType<typeof respond> }) {
  const local = new MemStorage();
  const session = new MemStorage();
  for (const k of ["polaris-theme", "polaris-branding", "polaris-user", "polaris-prefs-assets", "polaris.opsCalView"]) local.setItem(k, "x");
  session.setItem("draft", "secret");
  const deletedCaches: string[] = [];
  const replaced: string[] = [];
  const ctx: Record<string, unknown> = {
    console,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    localStorage: local,
    sessionStorage: session,
    caches: {
      keys: () => Promise.resolve(["offline-v1", "pages"]),
      delete: (n: string) => { deletedCaches.push(n); return Promise.resolve(true); },
    },
    document: { cookie: "" },
    location: { pathname: opts.pathname ?? "/assets.html", protocol: "https:" },
    fetch: () => Promise.resolve(opts.reply),
  };
  ctx.window = ctx;
  (ctx.location as Record<string, unknown>).replace = (u: string) => { replaced.push(u); };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return { ctx, local, session, deletedCaches, replaced };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
async function settled() { for (let i = 0; i < 6; i++) await settle(); }

describe("device-gate refusal in the browser (rule 212(b))", () => {
  it("clears the browser's data and goes to the device screen on 403 device_not_registered", async () => {
    const t = load({ reply: respond(403, { error: "This device is not registered.", code: "device_not_registered" }) });
    const res = await (t.ctx.fetch as (u: string) => Promise<{ status: number }>)("/api/v1/assets");
    expect(res.status).toBe(403); // the caller still sees its answer
    await settled();
    expect(t.replaced).toEqual(["/device.html"]);
    expect(t.session.keys()).toEqual([]);
    expect(t.local.keys()).toEqual(["polaris-branding", "polaris-theme"]);
    expect(t.deletedCaches.sort()).toEqual(["offline-v1", "pages"]);
  });

  it("covers request() too, since it calls the wrapped fetch", async () => {
    const t = load({ reply: respond(403, { error: "This device is not registered.", code: "device_not_registered" }) });
    await expect(vm.runInContext('request("GET", "/assets")', t.ctx)).rejects.toMatchObject({ status: 403 });
    await settled();
    expect(t.replaced).toEqual(["/device.html"]);
  });

  it("leaves any other 403 alone", async () => {
    const t = load({ reply: respond(403, { error: "Forbidden" }) });
    await (t.ctx.fetch as (u: string) => Promise<unknown>)("/api/v1/assets");
    await settled();
    expect(t.replaced).toEqual([]);
    expect(t.local.keys()).toContain("polaris-user");
    expect(t.session.keys()).toEqual(["draft"]);
  });

  it("sends the phone app to the device screen with ?app=mobile, so it returns to itself", async () => {
    const t = load({ pathname: "/mobile.html", reply: respond(403, { code: "device_not_registered" }) });
    await (t.ctx.fetch as (u: string) => Promise<unknown>)("/api/v1/assets");
    await settled();
    expect(t.replaced).toEqual(["/device.html?app=mobile"]);
  });

  it("never redirects the device screen to itself", async () => {
    const t = load({ pathname: "/device.html", reply: respond(403, { code: "device_not_registered" }) });
    await (t.ctx.fetch as (u: string) => Promise<unknown>)("/api/v1/assets");
    await settled();
    expect(t.replaced).toEqual([]);
  });

  it("redirects once however many refusals arrive together", async () => {
    const t = load({ reply: respond(403, { code: "device_not_registered" }) });
    const f = t.ctx.fetch as (u: string) => Promise<unknown>;
    await Promise.all([f("/a"), f("/b"), f("/c")]);
    await settled();
    expect(t.replaced).toEqual(["/device.html"]);
  });
});
