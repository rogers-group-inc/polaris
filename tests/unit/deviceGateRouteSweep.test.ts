/**
 * tests/unit/deviceGateRouteSweep.test.ts — business rule 212(b): EVERY API
 * route answers a signed-in browser that has no registered device with
 * `403 device_not_registered`, except the short allowlist. Driven from the
 * route table, so a new route cannot be missed:
 *
 *   1. Every file under src/api/routes/ is reached from src/api/router.ts
 *      (directly or through a route file that imports it) or is named in
 *      OUTSIDE_THE_API_ROUTER with the reason it is not a session surface. A
 *      new route file mounted nowhere — or straight onto the app — fails here
 *      until someone decides which it is.
 *   2. router.ts mounts the gate before its first route or mount, so no route
 *      runs ahead of it.
 *   3. Every route path in those files, under every prefix it is mounted at,
 *      is sent through the REAL registerSessionDevice + requireRegisteredDevice
 *      as a signed-in session with no device: 403 device_not_registered,
 *      unless the method + path is on the allowlist.
 *   4. Every allowlist entry names a real route (no stale or misspelt entry).
 *   5. app.ts: the protected-page gate consults the device gate, and every
 *      route app.ts serves itself (outside /api/v1) is a known, data-free one.
 *
 * Static parsing, like routerBoots.test.ts: importing the route modules would
 * run their import-time side effects. Over-generating URLs (a file mounted at
 * two prefixes, a sub-router's paths under its parent's) is harmless — the
 * gate must refuse those too.
 */

import { describe, it, expect, vi, beforeAll } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import express from "express";
import request from "supertest";

vi.mock("../../src/utils/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock("../../src/services/deviceGateSettingsService.js", () => ({
  deviceGateConfig: async () => ({
    enabled: true, lifetimeMs: 90 * 86_400_000, graceMs: 600_000, pendingMax: 3, enrollCodeMs: 900_000,
    maxActive: 5, selfRegistration: false, autoRegister: false, autoRegisterCidrs: [],
  }),
}));
vi.mock("../../src/services/deviceGateService.js", () => ({
  resolveDevice: async () => ({ state: "none", deviceId: null, newToken: null }),
  cachedActiveDevice: () => null,
  rememberActiveDevice: () => undefined,
  autoRegisterDevice: async () => { throw new Error("never with Auto-Registration off"); },
}));
vi.mock("../../src/services/userDeviceService.js", () => ({
  DEVICE_TOUCH_MS: 300_000,
  attachSessionDevice: async () => { throw new Error("never with the gate on"); },
  touchDevice: async () => undefined,
  hashDeviceToken: (t: string) => t,
  isWellFormedDeviceToken: () => false,
}));
vi.mock("../../src/services/entraProxyAuthService.js", () => ({ isTrustedEntraProxySource: async () => false }));

import { registerSessionDevice } from "../../src/api/middleware/deviceRegistration.js";
import { DEVICE_GATE_ALLOWED, requireRegisteredDevice } from "../../src/api/middleware/deviceGate.js";

const ROOT = resolve(__dirname, "..", "..");
const ROUTES = join(ROOT, "src", "api", "routes");
const ROUTER = join(ROOT, "src", "api", "router.ts");
const APP = join(ROOT, "src", "app.ts");

/** Route files that are deliberately not under the gated API router. */
const OUTSIDE_THE_API_ROUTER: Record<string, string> = {
  "pwa.ts": "the PWA manifest and home-screen icons: fetched without credentials, carry branding only",
  "agentsWs.ts": "the agent WebSocket: agent bearer in the subprotocol, never a browser session",
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return walk(p);
    return f.endsWith(".ts") && !f.endsWith(".d.ts") ? [p] : [];
  });
}

const rel = (p: string) => relative(ROUTES, p).replace(/\\/g, "/");
const read = (p: string) => readFileSync(p, "utf8");

/** `import X from "./x.js"` and `import { A, B } from "./x.js"` → identifier → absolute file. */
function routeImports(source: string, fromDir: string, prefix: RegExp): Map<string, string> {
  const out = new Map<string, string>();
  const re = /import\s+(?:(\w+)|\{([^}]*)\})\s+from\s+"([^"]+)"/g;
  for (const m of source.matchAll(re)) {
    if (!prefix.test(m[3])) continue;
    const file = resolve(fromDir, m[3].replace(/\.js$/, ".ts"));
    const names = m[1] ? [m[1]] : m[2].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()!).filter(Boolean);
    for (const n of names) out.set(n, file);
  }
  return out;
}

/** `X.use("/p", …, ident)` → [path, last identifier]. */
function mounts(source: string): Array<{ path: string; ident: string | null }> {
  const out: Array<{ path: string; ident: string | null }> = [];
  const re = /\.\s*use\(\s*"([^"]*)"\s*,([^;]*?)\)\s*;/g;
  for (const m of source.matchAll(re)) {
    const idents = m[2].match(/\b[A-Za-z_]\w*\b(?!\s*\()/g) ?? [];
    out.push({ path: m[1], ident: idents.length ? idents[idents.length - 1] : null });
  }
  return out;
}

/** Verb routes declared in a file (any receiver). Multi-line calls included. */
function verbRoutes(source: string): Array<{ method: string; path: string }> {
  const out: Array<{ method: string; path: string }> = [];
  const re = /\.\s*(get|post|put|patch|delete)\(\s*\n?\s*"(\/[^"]*)"/g;
  for (const m of source.matchAll(re)) out.push({ method: m[1].toUpperCase(), path: m[2] });
  return out;
}

const concrete = (p: string) =>
  p
    .replace(/:\w+/g, "x1")
    .replace(/\*\w*/g, "x")
    .replace(/\{([^}]*)\}/g, "$1")
    .replace(/\/+/g, "/")
    .replace(/(.)\/$/, "$1");

interface Built { routes: Array<{ method: string; url: string; file: string }>; reached: Set<string> }

function buildTable(): Built {
  const routerSrc = read(ROUTER);
  const prefixes = new Map<string, Set<string>>(); // file → prefixes under /api/v1
  const add = (file: string, prefix: string) => {
    const s = prefixes.get(file) ?? new Set<string>();
    s.add(prefix);
    prefixes.set(file, s);
  };
  const topImports = routeImports(routerSrc, dirname(ROUTER), /^\.\/routes\//);
  for (const { path, ident } of mounts(routerSrc)) {
    const file = ident ? topImports.get(ident) : undefined;
    if (file) add(file, path);
  }
  // Route files router.ts imports but mounts with router.get/post itself (none
  // today) still count as reached, at the root.
  for (const file of topImports.values()) if (!prefixes.has(file)) add(file, "");

  // Sub-routers: a route file importing another route file passes its
  // prefixes down, under each path it .use()s the import at (or directly).
  const queue = [...prefixes.keys()];
  while (queue.length) {
    const parent = queue.shift()!;
    const src = read(parent);
    const subs = routeImports(src, dirname(parent), /^\.\.?\//);
    const subMounts = mounts(src);
    for (const [ident, file] of subs) {
      if (!file.startsWith(ROUTES) || file === parent) continue;
      const atPaths = subMounts.filter((m) => m.ident === ident).map((m) => m.path);
      const before = prefixes.get(file)?.size ?? 0;
      for (const p of prefixes.get(parent)!) for (const at of atPaths.length ? atPaths : [""]) add(file, p + at);
      if ((prefixes.get(file)?.size ?? 0) !== before) queue.push(file);
    }
  }

  const routes: Built["routes"] = [];
  for (const [file, ps] of prefixes) {
    for (const r of verbRoutes(read(file))) {
      for (const p of ps) routes.push({ method: r.method, url: concrete(`${p}${r.path}`), file: rel(file) });
    }
  }
  // router.ts's own verb routes (the public branding endpoints, two settings reads).
  for (const r of verbRoutes(routerSrc)) routes.push({ method: r.method, url: concrete(r.path), file: "router.ts" });
  return { routes, reached: new Set([...prefixes.keys()].map(rel)) };
}

let table: Built;
beforeAll(() => {
  table = buildTable();
});

describe("the route table", () => {
  it("finds a realistic number of routes", () => {
    expect(table.routes.length).toBeGreaterThan(400);
  });

  it("every route file is under the gated API router, or named as outside it with a reason", () => {
    const all = walk(ROUTES).map(rel);
    const unaccounted = all.filter((f) => !table.reached.has(f) && !(f in OUTSIDE_THE_API_ROUTER));
    // A helper module with no routes of its own is fine to leave unmounted.
    const withRoutes = unaccounted.filter((f) => verbRoutes(read(join(ROUTES, f))).length > 0);
    expect(withRoutes, "route files with routes that nothing under /api/v1 mounts").toEqual([]);
    for (const f of Object.keys(OUTSIDE_THE_API_ROUTER)) expect(all).toContain(f);
  });

  it("router.ts mounts the device gate before any route or mount", () => {
    const src = read(ROUTER);
    const gate = src.indexOf("router.use(requireRegisteredDevice)");
    expect(gate).toBeGreaterThan(0);
    const firstRoute = src.search(/router\.(use|get|post|put|patch|delete)\(\s*"/);
    expect(firstRoute).toBeGreaterThan(gate);
    expect(src.indexOf("router.use(registerSessionDevice)")).toBeLessThan(gate);
  });

  it("every allowlist entry names a real route", () => {
    const real = new Set(table.routes.map((r) => `${r.method} ${r.url}`));
    const stale = [...DEVICE_GATE_ALLOWED].filter((e) => !real.has(e));
    expect(stale).toEqual([]);
  });
});

describe("every API route refuses a signed-in browser with no registered device", () => {
  const app = express();
  app.set("trust proxy", true);
  app.use((req, _res, next) => {
    (req as any).session = { userId: "u1", username: "alice" };
    (req as any).sessionID = "sid";
    next();
  });
  const api = express.Router();
  api.use(registerSessionDevice);
  api.use(requireRegisteredDevice);
  api.use((_req, res) => res.status(200).json({ reached: true }));
  app.use("/api/v1", api);

  it("403 device_not_registered everywhere but the allowlist", async () => {
    const wrong: string[] = [];
    const seen = new Set<string>();
    for (const r of table.routes) {
      const key = `${r.method} ${r.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const res = await (request(app) as any)[r.method.toLowerCase()](`/api/v1${r.url}`).set("x-forwarded-proto", "https");
      const allowed = DEVICE_GATE_ALLOWED.has(key);
      if (allowed && res.status !== 200) wrong.push(`${key} (allowlisted, got ${res.status}) [${r.file}]`);
      if (!allowed && (res.status !== 403 || res.body?.code !== "device_not_registered")) wrong.push(`${key} → ${res.status} [${r.file}]`);
    }
    expect(wrong).toEqual([]);
    expect(seen.size).toBeGreaterThan(400);
  }, 120_000);
});

describe("app.ts", () => {
  const src = read(APP);

  it("the protected-page gate consults the device gate after the sign-in check", () => {
    const gateBlock = src.slice(src.indexOf("if (!protectedPages.includes("));
    const signIn = gateBlock.indexOf("return sendToSignIn(req, res);");
    const device = gateBlock.indexOf("deviceGatePasses(req, res)");
    const perms = gateBlock.indexOf("pageRequiredPermission[req.path]");
    expect(signIn).toBeGreaterThan(0);
    expect(device).toBeGreaterThan(signIn);
    expect(perms).toBeGreaterThan(device);
    expect(gateBlock.slice(device, perms)).toContain('res.redirect("/device.html")');
  });

  it("every route app.ts serves itself is a known, data-free one", () => {
    // Anything here bypasses the API router's gate; a new entry must be
    // reviewed for data and added deliberately.
    const KNOWN = new Set([
      "use /api/v1/auth/login", // the login rate limiter
      "get /api", // API docs page (its own source-IP gate)
      "get /assets/:id", "get /networks/:id", "get /blocks/:id", // open-link redirects to a gated page
      "get /blocks.html", "get /subnets.html", "get /notifications.html", // legacy redirects
      "use /uploads", "use /img/brand", // branding images
      "get /health", "get /health/ready", "get /metrics", // HEALTH_TOKEN / METRICS_TOKEN
      // Rule 222 ACME HTTP-01: answers only a LIVE token's key authorization
      // (token + account-key thumbprint), public by design (RFC 8555 §8.3).
      "get /.well-known/acme-challenge/:token",
      "use /api", "use /api/v1",
    ]);
    const found = [...src.matchAll(/^\s*app\.(get|post|put|patch|delete|use)\(\s*"([^"]+)"/gm)].map((m) => `${m[1]} ${m[2]}`);
    expect(found.filter((f) => !KNOWN.has(f))).toEqual([]);
  });
});
