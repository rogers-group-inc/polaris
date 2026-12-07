/**
 * src/services/pureStorageService.ts
 *
 * Pure Storage integration — FlashArray and FlashBlade arrays, read one of two
 * ways, chosen per integration (`transport`):
 *
 *   direct  REST 2.x on ONE array: `GET /api/api_version` (no auth) picks the
 *           newest 2.x version, `POST login` with the `api-token` header
 *           returns an `x-auth-token` session, which every GET carries; a 401
 *           re-signs once (the pattern of Pure's own OpenMetrics exporters).
 *           FlashArray vs FlashBlade is told from `/arrays.os`.
 *   pure1   The Pure1 public REST API (api.pure1.purestorage.com, /api/1.7):
 *           an RS256 JWT signed with the registered application's private
 *           key, issuer = its application ID, exchanged at /oauth2/1.0/token
 *           for a bearer token (~10 h). Every array in the Pure1 organization,
 *           narrowed by `arrayInclude` / `arrayExclude`. Child resources name
 *           their array through `arrays[]`; capacity and performance come from
 *           /metrics/history (names discovered from the /metrics catalogue).
 *
 * Both transports produce the same normalized PureArray, and every array is a
 * host on the shared workload sync (services/discovery/workloadSync.ts), typed
 * `storage`, keyed by its lower-cased array name — the one identity both
 * transports report, so an integration switched between them keeps its assets.
 *
 * Read-only by design: the documented direct account has the `readonly` role,
 * and the Pure1 application a Viewer one. Pure1 data is the array's phone-home
 * telemetry, minutes old (`_as_of`), so a Pure1 snapshot is reused for five
 * minutes, and an array Pure1 has not heard from for an hour reads offline.
 * Pure1 being unreachable says nothing about any array: the monitor SKIPS
 * those probes (PureCloudUnavailable.intermediary) instead of failing them.
 */

import type { HardwareSensorClass } from "../utils/hardwareSensors.js";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { matchesWildcard } from "../utils/integrationFilter.js";
import { workloadHostUsageKey } from "../utils/workloadSources.js";
import type {
  WorkloadDiscoveryResult,
  WorkloadHost,
  WorkloadHostUsage,
  WorkloadInterfaceReading,
  WorkloadSensor,
  WorkloadSnapshot,
} from "./discovery/workloadSync.js";

export type PureTransport = "direct" | "pure1";

export interface PureConfig {
  transport?: PureTransport;
  /** direct: the array's management address. pure1: the Pure1 API host (fixed). */
  host: string;
  port?: number;
  verifyTls?: boolean;
  /** direct: the array user's API token (sealed `apiToken`). */
  apiToken?: string;
  /** pure1: the application ID Pure1 issued at API registration. */
  clientId?: string;
  /** pure1: the PEM private key whose public half was registered (sealed `clientSecret`). */
  clientSecret?: string;
  /** pure1: the private key's passphrase, when it is encrypted (sealed `password`). */
  password?: string;
  arrayInclude?: string[];
  arrayExclude?: string[];
}

export const PURE1_HOST = "api.pure1.purestorage.com";
const PURE1_API = "/api/1.7";
const DEFAULT_PORT = 443;
const REQUEST_TIMEOUT_MS = 20_000;
/** Pure1 is phone-home telemetry: one read answers every tick for this long. */
const PURE1_SNAPSHOT_TTL_MS = 5 * 60_000;
/** An array Pure1 has had nothing from for this long reads offline. */
const PURE1_STALE_MS = 60 * 60_000;
const PAGE_LIMIT = 1000;
const MAX_PAGES = 20;

export function pureTransport(config: Pick<PureConfig, "transport">): PureTransport {
  return config.transport === "pure1" ? "pure1" : "direct";
}

// ─── Errors ──────────────────────────────────────────────────────────────────

/** The network or server failed — not an answer about any array. */
class PureUnreachable extends AppError {}

/**
 * Pure1 itself could not be read. An intermediary's failure: the monitor
 * skips every array's probe rather than calling the arrays down.
 */
export class PureCloudUnavailable extends AppError {
  readonly intermediary = true;
}

function translateNetworkError(err: any, host: string, port: number, cloud: boolean): AppError {
  const code = err?.code;
  const where = `${host}:${port}`;
  const Unreach = cloud ? PureCloudUnavailable : PureUnreachable;
  if (code === "ECONNREFUSED") return new Unreach(502, `Connection refused — ${where}`);
  if (code === "ENOTFOUND") return new Unreach(502, `Host not found — ${host}`);
  if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH") return new Unreach(504, `Connection timed out — ${where}`);
  if (
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" || code === "CERT_HAS_EXPIRED" || code === "ERR_TLS_CERT_ALTNAME_INVALID"
  ) {
    return new AppError(502, `TLS certificate error (${code}) — install a certificate your CA signed on the array, add that CA under Server Settings → Trusted Certificate Authorities, or disable TLS verification`);
  }
  return new Unreach(502, err?.message || "Pure Storage connection error");
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

interface RawResponse { status: number; body: string; headers: Record<string, string | string[] | undefined> }

function send(
  target: { host: string; port: number; verifyTls: boolean; cloud: boolean },
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawResponse> {
  const host = target.host.trim().replace(/^\[(.*)\]$/, "$1");
  return new Promise<RawResponse>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: host,
        port: target.port,
        path,
        method,
        headers: {
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Length": Buffer.byteLength(body) } : {}),
          ...headers,
        },
        rejectUnauthorized: target.verifyTls,
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
      },
    );
    req.on("timeout", () => {
      try { req.destroy(); } catch { /* noop */ }
      const Unreach = target.cloud ? PureCloudUnavailable : PureUnreachable;
      reject(new Unreach(504, `Pure Storage API request timed out — ${host}:${target.port}`));
    });
    req.on("error", (err) => reject(translateNetworkError(err, host, target.port, target.cloud)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const header = (res: RawResponse, name: string): string | null => {
  const v = res.headers[name.toLowerCase()];
  return typeof v === "string" ? v : Array.isArray(v) ? v[0] ?? null : null;
};

function parseJson(res: RawResponse): any {
  try { return res.body ? JSON.parse(res.body) : null; } catch { return null; }
}

function errorText(parsed: any, status: number): string {
  const e = Array.isArray(parsed?.errors) ? parsed.errors[0] : null;
  return str(e?.message) ?? str(parsed?.error_description) ?? str(parsed?.message) ?? `HTTP ${status}`;
}

// ─── Direct (REST 2.x on the array) ──────────────────────────────────────────

interface DirectSession { version: string; flavor: "fa" | "fb"; token: string }
const directSessions = new Map<string, DirectSession>();
const directKey = (c: PureConfig) => `${c.host}:${c.port || DEFAULT_PORT}|${(c.apiToken ?? "").slice(-6)}`;
const directTarget = (c: PureConfig) => ({ host: String(c.host ?? ""), port: c.port || DEFAULT_PORT, verifyTls: c.verifyTls !== false, cloud: false });

/** The newest 2.x version an `/api/api_version` answer lists, and which product answered. */
export function pickRestVersion(body: unknown): { version: string; flavor: "fa" | "fb" } | null {
  const b = (body ?? {}) as Record<string, any>;
  // FlashArray answers `version`, FlashBlade `versions` (the two exporters parse them apart).
  const list: unknown[] = Array.isArray(b.version) ? b.version : Array.isArray(b.versions) ? b.versions : [];
  const flavor: "fa" | "fb" = Array.isArray(b.versions) && !Array.isArray(b.version) ? "fb" : "fa";
  const twos = list
    .map((v) => String(v))
    .filter((v) => /^2\.\d+$/.test(v))
    .sort((a, b2) => Number(a.split(".")[1]) - Number(b2.split(".")[1]));
  const version = twos[twos.length - 1];
  return version ? { version, flavor } : null;
}

async function directLogin(config: PureConfig): Promise<DirectSession> {
  if (!config.apiToken) throw new AppError(400, "Pure Storage integration has no API token configured");
  const target = directTarget(config);
  const verRes = await send(target, "GET", "/api/api_version", {});
  const picked = verRes.status === 200 ? pickRestVersion(parseJson(verRes)) : null;
  if (!picked) {
    throw new AppError(502, `${target.host} did not list a REST 2.x version (HTTP ${verRes.status}) — Purity//FA 6.x / Purity//FB 3.x or later is required`);
  }
  // FlashArray's login is versioned; FlashBlade's is not.
  const loginPath = picked.flavor === "fa" ? `/api/${picked.version}/login` : "/api/login";
  const res = await send(target, "POST", loginPath, { "api-token": config.apiToken }, "");
  const token = header(res, "x-auth-token");
  if (res.status < 200 || res.status >= 300 || !token) {
    throw new AppError(502, `The array refused the API token (${errorText(parseJson(res), res.status)}) — check the token and that its user exists`);
  }
  const session = { version: picked.version, flavor: picked.flavor, token };
  directSessions.set(directKey(config), session);
  return session;
}

async function directSession(config: PureConfig, fresh = false): Promise<DirectSession> {
  const cached = directSessions.get(directKey(config));
  return !fresh && cached ? cached : directLogin(config);
}

/** One direct GET (path relative to /api/<version>), re-signing once on a 401. */
async function directGetPage(config: PureConfig, path: string): Promise<{ body: any; next: string | null }> {
  let session = await directSession(config);
  const target = directTarget(config);
  let res = await send(target, "GET", `/api/${session.version}${path}`, { "x-auth-token": session.token });
  if (res.status === 401) {
    session = await directSession(config, true);
    res = await send(target, "GET", `/api/${session.version}${path}`, { "x-auth-token": session.token });
  }
  const parsed = parseJson(res);
  if (res.status === 401 || res.status === 403) throw new AppError(502, `The array refused the session on ${path} (${errorText(parsed, res.status)})`);
  if (res.status === 429 || res.status >= 500) throw new PureUnreachable(502, `Pure Storage ${path}: ${errorText(parsed, res.status)}`);
  if (res.status < 200 || res.status >= 300) throw new AppError(502, `Pure Storage ${path}: ${errorText(parsed, res.status)}`);
  return { body: parsed, next: header(res, "x-next-token") ?? str(parsed?.continuation_token) };
}

function withQuery(path: string, params: Record<string, string>): string {
  const q = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  return q ? `${path}${path.includes("?") ? "&" : "?"}${q}` : path;
}

/** Every item of a list endpoint, following continuation tokens. */
async function directList(config: PureConfig, path: string): Promise<any[]> {
  const items: any[] = [];
  let token: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params: Record<string, string> = { limit: String(PAGE_LIMIT) };
    if (token) params.continuation_token = token;
    const { body, next } = await directGetPage(config, withQuery(path, params));
    items.push(...arr(body?.items));
    if (!next || next === token) break;
    token = next;
  }
  return items;
}

/** A list the read can do without (an endpoint the product lacks): empty on an API answer, thrown on a network failure. */
async function directListOptional(config: PureConfig, path: string): Promise<any[] | null> {
  try {
    return await directList(config, path);
  } catch (err: any) {
    if (err instanceof PureUnreachable) throw err;
    logger.debug({ path, err: err?.message }, "pure: optional read failed — left out of this read");
    return null;
  }
}

// ─── Pure1 ───────────────────────────────────────────────────────────────────

const pure1Tokens = new Map<string, { token: string; expiresAt: number }>();
const pure1Target = () => ({ host: PURE1_HOST, port: DEFAULT_PORT, verifyTls: true, cloud: true });
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** The RS256 JWT Pure1 exchanges for a token: issuer = the application ID. Exported for tests. */
export function buildPure1Jwt(appId: string, privateKeyPem: string, passphrase: string | undefined, nowSec: number): string {
  let key;
  try {
    key = createPrivateKey(passphrase ? { key: privateKeyPem, passphrase } : { key: privateKeyPem });
  } catch (err: any) {
    throw new AppError(400, `The Pure1 private key could not be read (${err?.message || "invalid PEM"}) — paste the whole PEM, and its passphrase if it is encrypted`);
  }
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: appId, iat: nowSec, exp: nowSec + 3600 }));
  const sig = cryptoSign("RSA-SHA256", Buffer.from(`${head}.${payload}`), key);
  return `${head}.${payload}.${b64url(sig)}`;
}

async function pure1Token(config: PureConfig, fresh = false): Promise<string> {
  if (!config.clientId || !config.clientSecret) throw new AppError(400, "Pure1 needs the application ID and the private key registered with it");
  const key = `${config.clientId}`;
  const cached = pure1Tokens.get(key);
  if (!fresh && cached && Date.now() < cached.expiresAt) return cached.token;
  const jwt = buildPure1Jwt(config.clientId, config.clientSecret, config.password || undefined, Math.floor(Date.now() / 1000));
  const form = [
    "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange",
    `subject_token=${encodeURIComponent(jwt)}`,
    "subject_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Ajwt",
  ].join("&");
  const res = await send(pure1Target(), "POST", "/oauth2/1.0/token", { "Content-Type": "application/x-www-form-urlencoded" }, form);
  const parsed = parseJson(res);
  if (res.status >= 500 || res.status === 429) throw new PureCloudUnavailable(503, `Pure1 token service: ${errorText(parsed, res.status)}`);
  if (res.status < 200 || res.status >= 300 || typeof parsed?.access_token !== "string") {
    throw new AppError(502, `Pure1 refused the application (${errorText(parsed, res.status)}) — check the application ID and that the private key matches the public key registered in Pure1 Manage`);
  }
  const ttlSec = num(parsed.expires_in) ?? 3600;
  pure1Tokens.set(key, { token: parsed.access_token, expiresAt: Date.now() + Math.max(60, ttlSec - 300) * 1000 });
  return parsed.access_token;
}

async function pure1GetPage(config: PureConfig, path: string): Promise<any> {
  let res = await send(pure1Target(), "GET", `${PURE1_API}${path}`, { Authorization: `Bearer ${await pure1Token(config)}` });
  if (res.status === 401) res = await send(pure1Target(), "GET", `${PURE1_API}${path}`, { Authorization: `Bearer ${await pure1Token(config, true)}` });
  const parsed = parseJson(res);
  if (res.status === 429) throw new PureCloudUnavailable(503, `Pure1 is rate-limiting this organization (HTTP 429, ${header(res, "x-ratelimit-remaining-minute") ?? "?"} left this minute)`);
  if (res.status >= 500) throw new PureCloudUnavailable(502, `Pure1 ${path}: ${errorText(parsed, res.status)}`);
  if (res.status === 401 || res.status === 403) throw new AppError(502, `Pure1 refused ${path} (${errorText(parsed, res.status)}) — check the application's role`);
  if (res.status < 200 || res.status >= 300) throw new AppError(502, `Pure1 ${path}: ${errorText(parsed, res.status)}`);
  return parsed;
}

async function pure1List(config: PureConfig, path: string): Promise<any[]> {
  const items: any[] = [];
  let token: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params: Record<string, string> = { limit: String(PAGE_LIMIT) };
    if (token) params.continuation_token = token;
    const body = await pure1GetPage(config, withQuery(path, params));
    items.push(...arr(body?.items));
    const next = str(body?.continuation_token);
    if (!next || next === token) break;
    token = next;
  }
  return items;
}

async function pure1ListOptional(config: PureConfig, path: string): Promise<any[] | null> {
  try {
    return await pure1List(config, path);
  } catch (err: any) {
    if (err instanceof PureCloudUnavailable) throw err;
    logger.debug({ path, err: err?.message }, "pure1: optional read failed — left out of this read");
    return null;
  }
}

/** Pure1 list parameters are single-quoted, comma-separated. */
export function pure1QuotedList(values: readonly string[]): string {
  return values.map((v) => `'${v.replace(/'/g, "")}'`).join(",");
}

// ─── Normalized model ────────────────────────────────────────────────────────

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

export interface PureComponent {
  name: string;
  /** The array API's short type (ct / fan / pwr / tmp / ch / eth / fc / fb …), normalized from Pure1's long names. */
  type: string;
  status: string | null;
  temperatureC: number | null;
  serial: string | null;
  model: string | null;
  /** Bits per second, when reported. */
  speedBps: number | null;
}

export interface PureController { name: string; mode: string | null; status: string | null; model: string | null; version: string | null }

export interface PurePerf {
  readIops: number | null;
  writeIops: number | null;
  readLatencyUs: number | null;
  writeLatencyUs: number | null;
  readBytesPerSec: number | null;
  writeBytesPerSec: number | null;
}

export interface PureNic {
  name: string;
  enabled: boolean | null;
  address: string | null;
  mac: string | null;
  services: string[];
  speedBps: number | null;
}

export interface PureArray {
  id: string | null;
  name: string;
  /** "FlashArray" / "FlashBlade". */
  product: string;
  os: string | null;
  version: string | null;
  model: string | null;
  serial: string | null;
  fqdn: string | null;
  mgmtIp: string | null;
  capacityBytes: number | null;
  usedBytes: number | null;
  dataReduction: number | null;
  perf: PurePerf | null;
  components: PureComponent[];
  controllers: PureController[];
  drives: Array<{ name: string; status: string | null }>;
  blades: Array<{ name: string; status: string | null }>;
  alerts: { critical: number; warning: number } | null;
  nics: PureNic[];
  /** ms epoch the data describes (Pure1 `_as_of`); null on a direct read (it is live). */
  asOf: number | null;
}

/** Pure1's long hardware type names → the array API's short ones. */
const PURE1_TYPE: Record<string, string> = {
  chassis: "ch", controller: "ct", fan: "fan", power_supply: "pwr", temp_sensor: "tmp",
  eth_port: "eth", fc_port: "fc", ib_port: "ib", sas_port: "sas", mgmt_port: "eth",
  drive_bay: "bay", nvram_bay: "nvb", flash_blade: "fb", storage_shelf: "sh", sas_module: "iom",
};

export function productFromOs(os: string | null): string {
  if (os && /\/\/FB/i.test(os)) return "FlashBlade";
  if (os && /\/\/FA/i.test(os)) return "FlashArray";
  return "FlashArray";
}

export function parsePureComponents(items: unknown[], speedUnit: "bytes" | "bits"): PureComponent[] {
  const out: PureComponent[] = [];
  for (const h of items as any[]) {
    const name = str(h?.name);
    const rawType = str(h?.type);
    if (!name || !rawType) continue;
    const speed = num(h?.speed);
    out.push({
      name,
      type: PURE1_TYPE[rawType] ?? rawType,
      status: str(h?.status),
      temperatureC: num(h?.temperature),
      serial: str(h?.serial),
      model: str(h?.model),
      speedBps: speed === null ? null : speedUnit === "bytes" ? speed * 8 : speed,
    });
  }
  return out;
}

export function parsePureControllers(items: unknown[]): PureController[] {
  return (items as any[])
    .filter((c) => str(c?.name) && (str(c?.type) ?? "array_controller") === "array_controller")
    .map((c) => ({ name: str(c.name)!, mode: str(c.mode), status: str(c.status), model: str(c.model), version: str(c.version) }));
}

export function countPureAlerts(items: unknown[]): { critical: number; warning: number } {
  const out = { critical: 0, warning: 0 };
  for (const a of items as any[]) {
    const state = str(a?.state);
    if (state && state !== "open") continue;
    const sev = str(a?.severity);
    if (sev === "critical") out.critical++;
    else if (sev === "warning") out.warning++;
  }
  return out;
}

export function parsePurePerf(item: unknown): PurePerf | null {
  const p = item as Record<string, any> | null | undefined;
  if (!p) return null;
  return {
    readIops: num(p.reads_per_sec),
    writeIops: num(p.writes_per_sec),
    readLatencyUs: num(p.usec_per_read_op),
    writeLatencyUs: num(p.usec_per_write_op),
    readBytesPerSec: num(p.read_bytes_per_sec),
    writeBytesPerSec: num(p.write_bytes_per_sec),
  };
}

/** FlashArray /network-interfaces: addressing under `eth`; FlashBlade: flat fields; Pure1: flat with `hwaddr`. */
export function parsePureNics(items: unknown[], speedUnit: "bytes" | "bits" | "gbits"): PureNic[] {
  const out: PureNic[] = [];
  for (const n of items as any[]) {
    const name = str(n?.name);
    if (!name) continue;
    if (str(n?.interface_type) === "fc") continue;
    const speed = num(n?.speed);
    out.push({
      name,
      enabled: typeof n?.enabled === "boolean" ? n.enabled : null,
      address: str(n?.eth?.address) ?? str(n?.address),
      mac: (str(n?.eth?.mac_address) ?? str(n?.hwaddr))?.toUpperCase() ?? null,
      services: arr(n?.services).map(String),
      speedBps: speed === null || speed <= 0 ? null : speedUnit === "gbits" ? speed * 1e9 : speedUnit === "bytes" ? speed * 8 : speed,
    });
  }
  return out;
}

/** The management address: the first enabled interface serving management. */
export function pureManagementIp(nics: PureNic[]): string | null {
  const mgmt = nics.find((n) => n.address && n.enabled !== false && n.services.includes("management"));
  return mgmt?.address ?? null;
}

// ─── Direct read ─────────────────────────────────────────────────────────────

async function readDirect(config: PureConfig): Promise<PureArray> {
  const session = await directSession(config);
  const fa = session.flavor === "fa";
  const [arrays, space, perf, hardware, controllers, drives, blades, nics, alerts] = await Promise.all([
    directList(config, "/arrays"),
    directListOptional(config, "/arrays/space"),
    directListOptional(config, "/arrays/performance"),
    directListOptional(config, "/hardware"),
    fa ? directListOptional(config, "/controllers") : Promise.resolve(null),
    fa ? directListOptional(config, "/drives") : Promise.resolve(null),
    fa ? Promise.resolve(null) : directListOptional(config, "/blades"),
    directListOptional(config, "/network-interfaces"),
    directListOptional(config, `/alerts?filter=${encodeURIComponent("state='open'")}`),
  ]);
  const a = arrays[0] ?? {};
  const s = (space ?? [])[0] ?? {};
  const os = str(a.os);
  const product = os ? productFromOs(os) : fa ? "FlashArray" : "FlashBlade";
  const components = parsePureComponents(hardware ?? [], fa ? "bytes" : "bits");
  const ctrls = parsePureControllers(controllers ?? []);
  const nicList = parsePureNics(nics ?? [], fa ? "gbits" : "bits");
  const primary = ctrls.find((c) => c.mode === "primary") ?? ctrls[0];
  const used = num(s.space?.total_used) ?? num(s.space?.total_physical);
  return {
    id: str(a.id),
    name: str(a.name) ?? String(config.host),
    product,
    os,
    version: str(a.version),
    model: primary?.model ?? str(a.product_type) ?? null,
    serial: components.find((c) => c.type === "ch" && c.serial)?.serial ?? null,
    fqdn: null,
    mgmtIp: String(config.host ?? "").trim() || pureManagementIp(nicList),
    capacityBytes: num(s.capacity) ?? num(a.capacity),
    usedBytes: used,
    dataReduction: num(s.space?.data_reduction),
    perf: parsePurePerf((perf ?? [])[0]),
    components,
    controllers: ctrls,
    drives: (drives ?? []).map((d: any) => ({ name: String(d?.name ?? ""), status: str(d?.status) })).filter((d) => d.name),
    blades: (blades ?? []).map((b: any) => ({ name: String(b?.name ?? ""), status: str(b?.status) })).filter((b) => b.name),
    alerts: alerts === null ? null : countPureAlerts(alerts),
    nics: nicList,
    asOf: null,
  };
}

// ─── Pure1 read ──────────────────────────────────────────────────────────────

/** Metric names Polaris reads, in preference order per figure; only those the catalogue lists are asked for. */
const PURE1_METRICS: Record<keyof PurePerf | "capacity" | "dataReduction" | "used" | "fsSpace" | "objSpace" | "volSpace" | "snapSpace" | "sharedSpace" | "systemSpace", string[]> = {
  readIops: ["array_read_iops"],
  writeIops: ["array_write_iops"],
  readLatencyUs: ["array_read_latency_us"],
  writeLatencyUs: ["array_write_latency_us"],
  readBytesPerSec: ["array_read_bandwidth"],
  writeBytesPerSec: ["array_write_bandwidth"],
  capacity: ["array_total_capacity"],
  dataReduction: ["array_data_reduction"],
  used: ["array_total_used_space"],
  volSpace: ["array_volume_space"],
  snapSpace: ["array_snapshot_space"],
  sharedSpace: ["array_shared_space"],
  systemSpace: ["array_system_space"],
  fsSpace: ["array_file_system_space"],
  objSpace: ["array_object_store_space"],
};

interface Pure1Catalogue { at: number; byName: Map<string, number> }
const pure1Catalogues = new Map<string, Pure1Catalogue>();

/** name → the finest resolution (ms) Pure1 keeps it at. */
export function parsePure1Catalogue(items: unknown[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of items as any[]) {
    const name = str(m?.name);
    if (!name) continue;
    const res = arr(m?.availabilities).map((a) => num(a?.resolution)).filter((r): r is number => r !== null && r > 0);
    out.set(name, res.length > 0 ? Math.min(...res) : 300_000);
  }
  return out;
}

async function pure1Catalogue(config: PureConfig): Promise<Map<string, number>> {
  const key = String(config.clientId);
  const cached = pure1Catalogues.get(key);
  if (cached && Date.now() - cached.at < 6 * 3600_000) return cached.byName;
  const items = await pure1ListOptional(config, `/metrics?filter=${encodeURIComponent("resource_types[all]='arrays'")}`);
  const byName = parsePure1Catalogue(items ?? []);
  pure1Catalogues.set(key, { at: Date.now(), byName });
  return byName;
}

/** The newest value of each series in a /metrics/history answer: metric → array id → value. */
export function latestPure1Values(items: unknown[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const s of items as any[]) {
    const name = str(s?.name);
    if (!name) continue;
    const ids = arr(s?.resources).map((r) => str(r?.id)).filter((x): x is string => !!x);
    const points = arr(s?.data).filter((p) => Array.isArray(p) && num(p[1]) !== null).sort((a, b) => Number(a[0]) - Number(b[0]));
    const last = points[points.length - 1];
    if (!last) continue;
    const m = out.get(name) ?? new Map<string, number>();
    for (const id of ids) m.set(id, Number(last[1]));
    out.set(name, m);
  }
  return out;
}

async function pure1Metrics(config: PureConfig, arrayIds: string[]): Promise<Map<string, Map<string, number>>> {
  const catalogue = await pure1Catalogue(config);
  const wanted = [...new Set(Object.values(PURE1_METRICS).flatMap((names) => names.filter((n) => catalogue.has(n))))];
  const out = new Map<string, Map<string, number>>();
  if (wanted.length === 0 || arrayIds.length === 0) return out;
  // Group by resolution (one history call has one), then batch so a call
  // stays under Pure1's 32 series (metrics × arrays).
  const byRes = new Map<number, string[]>();
  for (const n of wanted) {
    const r = catalogue.get(n)!;
    byRes.set(r, [...(byRes.get(r) ?? []), n]);
  }
  const end = Date.now();
  const calls: Array<Promise<void>> = [];
  for (const [resolution, names] of byRes) {
    const start = end - Math.max(4 * resolution, 15 * 60_000);
    const perCall = Math.max(1, Math.floor(32 / names.length));
    for (let i = 0; i < arrayIds.length; i += perCall) {
      const ids = arrayIds.slice(i, i + perCall);
      const path = withQuery("/metrics/history", {
        names: pure1QuotedList(names),
        resource_ids: pure1QuotedList(ids),
        start_time: String(start),
        end_time: String(end),
        resolution: String(resolution),
        aggregation: "'avg'",
      });
      calls.push(pure1GetPage(config, path).then((body) => {
        for (const [name, byArray] of latestPure1Values(arr(body?.items))) {
          const m = out.get(name) ?? new Map<string, number>();
          for (const [id, v] of byArray) m.set(id, v);
          out.set(name, m);
        }
      }).catch((err: any) => {
        if (err instanceof PureCloudUnavailable) throw err;
        logger.debug({ err: err?.message, names }, "pure1: metrics read failed — those figures left out");
      }));
    }
  }
  await Promise.all(calls);
  return out;
}

/** Group a Pure1 child list by the array it names (`arrays[].id`). */
function byArray(items: any[] | null): Map<string, any[]> {
  const out = new Map<string, any[]>();
  for (const it of items ?? []) {
    for (const ref of arr(it?.arrays)) {
      const id = str(ref?.id);
      if (!id) continue;
      const list = out.get(id) ?? [];
      list.push(it);
      out.set(id, list);
    }
  }
  return out;
}

export function passesArrayFilter(name: string, include: readonly string[], exclude: readonly string[]): boolean {
  if (include.length > 0) return include.some((p) => matchesWildcard(p, name));
  if (exclude.length > 0) return !exclude.some((p) => matchesWildcard(p, name));
  return true;
}

async function readPure1(config: PureConfig): Promise<{ arrays: PureArray[]; presentKeys: string[] }> {
  const all = (await pure1List(config, "/arrays"))
    .filter((a) => str(a?.id) && str(a?.name) && /^Purity/i.test(str(a?.os) ?? "Purity"));
  const include = (config.arrayInclude ?? []).filter(Boolean);
  const exclude = (config.arrayExclude ?? []).filter(Boolean);
  const kept = all.filter((a) => passesArrayFilter(String(a.name), include, exclude));
  const ids = kept.map((a) => String(a.id));
  const [hardware, controllers, drives, blades, nics, alerts, metrics] = await Promise.all([
    pure1ListOptional(config, "/hardware"),
    pure1ListOptional(config, "/controllers"),
    pure1ListOptional(config, "/drives"),
    pure1ListOptional(config, "/blades"),
    pure1ListOptional(config, "/network-interfaces"),
    pure1ListOptional(config, `/alerts?filter=${encodeURIComponent("state='open'")}`),
    pure1Metrics(config, ids),
  ]);
  const hw = byArray(hardware), ct = byArray(controllers), dr = byArray(drives), bl = byArray(blades), nic = byArray(nics), al = byArray(alerts);
  const metric = (field: keyof typeof PURE1_METRICS, id: string): number | null => {
    for (const n of PURE1_METRICS[field]) {
      const v = metrics.get(n)?.get(id);
      if (v !== undefined) return v;
    }
    return null;
  };
  const arrays = kept.map((a): PureArray => {
    const id = String(a.id);
    const os = str(a.os);
    const product = productFromOs(os);
    const components = parsePureComponents(hw.get(id) ?? [], "bytes");
    const ctrls = parsePureControllers(ct.get(id) ?? []);
    const nicList = parsePureNics(nic.get(id) ?? [], "bytes");
    const primary = ctrls.find((c) => c.mode === "primary") ?? ctrls[0];
    const parts = product === "FlashBlade"
      ? [metric("fsSpace", id), metric("objSpace", id)]
      : [metric("volSpace", id), metric("snapSpace", id), metric("sharedSpace", id), metric("systemSpace", id)];
    const known = parts.filter((v): v is number => v !== null);
    const perf: PurePerf = {
      readIops: metric("readIops", id),
      writeIops: metric("writeIops", id),
      readLatencyUs: metric("readLatencyUs", id),
      writeLatencyUs: metric("writeLatencyUs", id),
      readBytesPerSec: metric("readBytesPerSec", id),
      writeBytesPerSec: metric("writeBytesPerSec", id),
    };
    return {
      id,
      name: String(a.name),
      product,
      os,
      version: str(a.version),
      model: str(a.model) ?? primary?.model ?? null,
      serial: components.find((c) => c.type === "ch" && c.serial)?.serial ?? null,
      fqdn: str(a.fqdn),
      mgmtIp: pureManagementIp(nicList),
      capacityBytes: metric("capacity", id),
      usedBytes: metric("used", id) ?? (known.length > 0 ? known.reduce((x, y) => x + y, 0) : null),
      dataReduction: metric("dataReduction", id),
      perf: Object.values(perf).some((v) => v !== null) ? perf : null,
      components,
      controllers: ctrls,
      drives: (dr.get(id) ?? []).map((d: any) => ({ name: String(d?.name ?? ""), status: str(d?.status) })).filter((d) => d.name),
      blades: (bl.get(id) ?? []).map((b: any) => ({ name: String(b?.name ?? ""), status: str(b?.status) })).filter((b) => b.name),
      alerts: alerts === null ? null : countPureAlerts(al.get(id) ?? []),
      nics: nicList,
      asOf: num(a._as_of),
    };
  });
  return { arrays, presentKeys: all.map((a) => pureArrayKey(String(a.name))) };
}

// ─── To hosts ────────────────────────────────────────────────────────────────

/** An array's identity across both transports: its name, lower-cased. */
export function pureArrayKey(name: string): string {
  return name.trim().toLowerCase();
}

const HEALTHY = new Set(["healthy", "ready", "ok"]);
const NEUTRAL = new Set(["unused", "not present", "identifying", "unknown", "updating", "unclaimed", "empty"]);
const BAD_DRIVE = new Set(["failed", "missing", "unrecognized", "unhealthy"]);

function health(status: string | null): "ok" | "alarm" | null {
  if (!status) return null;
  const s = status.toLowerCase();
  if (HEALTHY.has(s)) return "ok";
  if (NEUTRAL.has(s)) return null;
  return "alarm";
}

/** Component class for the hardware-sensor table; null = not a sensor row (ports, bays). */
function componentClass(type: string): HardwareSensorClass | null {
  switch (type) {
    case "tmp": return "temperature";
    case "fan": return "fan";
    case "pwr": return "power";
    case "ct": case "ch": case "fb": case "fm": case "iom": case "sh": case "nvb": return "other";
    default: return null;
  }
}

export function pureArraySensors(a: PureArray, nowMs: number): WorkloadSensor[] {
  const rows: WorkloadSensor[] = [];
  const perf = (name: string, value: number | null | undefined, unit: string) => {
    if (value !== null && value !== undefined) rows.push({ name, sensorClass: "other", value, unit, alarmStatus: null });
  };
  if (a.perf) {
    perf("Read IOPS", a.perf.readIops, "IOPS");
    perf("Write IOPS", a.perf.writeIops, "IOPS");
    perf("Read latency", a.perf.readLatencyUs, "µs");
    perf("Write latency", a.perf.writeLatencyUs, "µs");
    perf("Read bandwidth", a.perf.readBytesPerSec, "B/s");
    perf("Write bandwidth", a.perf.writeBytesPerSec, "B/s");
  }
  if (a.dataReduction !== null) perf("Data reduction", a.dataReduction, ":1");
  for (const c of a.controllers) {
    const bad = c.mode === "offline" || (c.status !== null && c.status !== "ready" && c.status !== "updating");
    rows.push({
      name: `Controller ${c.name}${c.mode ? ` (${c.mode})` : ""}`,
      sensorClass: "other",
      value: null,
      unit: null,
      alarmStatus: c.mode === "not present" ? null : bad ? "alarm" : "ok",
    });
  }
  const ctNames = new Set(a.controllers.map((c) => c.name.toLowerCase()));
  for (const comp of a.components) {
    const cls = componentClass(comp.type);
    if (!cls) continue;
    // A controller listed by /controllers already has its row (with its mode).
    if (comp.type === "ct" && ctNames.has(comp.name.toLowerCase()) && comp.temperatureC === null) continue;
    const isTemp = comp.temperatureC !== null;
    rows.push({
      name: comp.name,
      sensorClass: isTemp ? "temperature" : cls,
      value: isTemp ? comp.temperatureC : null,
      unit: isTemp ? "°C" : null,
      alarmStatus: health(comp.status),
    });
  }
  if (a.drives.length > 0) {
    const bad = a.drives.filter((d) => d.status && BAD_DRIVE.has(d.status.toLowerCase())).length;
    rows.push({ name: "Failed or missing drives", sensorClass: "disk", value: bad, unit: null, alarmStatus: bad > 0 ? "alarm" : "ok" });
  }
  if (a.blades.length > 0) {
    const bad = a.blades.filter((b) => health(b.status) === "alarm").length;
    rows.push({ name: "Unhealthy blades", sensorClass: "other", value: bad, unit: null, alarmStatus: bad > 0 ? "alarm" : "ok" });
  }
  if (a.alerts) {
    rows.push({ name: "Open critical alerts", sensorClass: "other", value: a.alerts.critical, unit: null, alarmStatus: a.alerts.critical > 0 ? "alarm" : "ok" });
    rows.push({ name: "Open warning alerts", sensorClass: "other", value: a.alerts.warning, unit: null, alarmStatus: null });
  }
  if (a.asOf !== null) {
    const minutes = Math.max(0, Math.round((nowMs - a.asOf) / 60_000));
    rows.push({ name: "Minutes since Pure1 data", sensorClass: "other", value: minutes, unit: "min", alarmStatus: nowMs - a.asOf > PURE1_STALE_MS ? "alarm" : "ok" });
  }
  return rows;
}

export function buildPureHost(a: PureArray, nowMs: number): WorkloadHost {
  const stale = a.asOf !== null && nowMs - a.asOf > PURE1_STALE_MS;
  return {
    key: pureArrayKey(a.name),
    online: stale ? false : null,
    offlineReason: stale
      ? `Pure1 has had no data from this array for ${Math.round((nowMs - a.asOf!) / 60_000)} minutes — it may be down or no longer phoning home`
      : null,
    hostname: a.name,
    os: a.os ?? `Purity (${a.product})`,
    osVersion: a.version,
    ip: a.mgmtIp,
    serial: a.serial,
    manufacturer: "Pure Storage",
    model: a.model ?? a.product,
    cpuCount: null,
    memTotalBytes: null,
    uptimeSeconds: null,
    pools: a.capacityBytes !== null || a.usedBytes !== null
      ? [{ name: "Array capacity", kind: "array", totalBytes: a.capacityBytes, usedBytes: a.usedBytes, health: null }]
      : [],
    disks: [],
    sensors: pureArraySensors(a, nowMs),
    detail: {
      vendor: "pure",
      product: a.product,
      arrayId: a.id,
      fqdn: a.fqdn,
      capacityBytes: a.capacityBytes,
      usedBytes: a.usedBytes,
      dataReduction: a.dataReduction,
      controllers: a.controllers,
      driveCount: a.drives.length,
      bladeCount: a.blades.length,
      openAlerts: a.alerts,
      dataAsOf: a.asOf !== null ? new Date(a.asOf).toISOString() : null,
    },
  };
}

/** An array's ports for the interfaces stream: state from its hardware row when one matches, else the configured flag. */
export function pureInterfaceRows(a: PureArray): WorkloadInterfaceReading[] {
  const hwByName = new Map(a.components.filter((c) => c.type === "eth").map((c) => [c.name.toLowerCase(), c]));
  return a.nics.map((n) => {
    const hw = hwByName.get(n.name.toLowerCase());
    const h = health(hw?.status ?? null);
    return {
      name: n.name,
      operUp: h === "ok" ? true : h === "alarm" ? false : n.enabled,
      rxBytes: null,
      txBytes: null,
      rxErrors: null,
      txErrors: null,
      rxDrops: null,
      txDrops: null,
      speedMbps: (hw?.speedBps ?? n.speedBps) !== null ? Math.round((hw?.speedBps ?? n.speedBps)! / 1e6) : null,
      ipAddress: n.address,
      macAddress: n.mac,
    };
  });
}

// ─── The read, cached for Pure1 ──────────────────────────────────────────────

interface PureRead { arrays: PureArray[]; presentKeys: string[] | null; durationMs: number; at: number }
const pure1Reads = new Map<string, PureRead>();

async function readAll(config: PureConfig, force: boolean): Promise<PureRead> {
  const started = Date.now();
  if (pureTransport(config) === "direct") {
    const one = await readDirect(config);
    return { arrays: [one], presentKeys: null, durationMs: Date.now() - started, at: started };
  }
  const key = `${config.clientId}|${(config.arrayInclude ?? []).join(",")}|${(config.arrayExclude ?? []).join(",")}`;
  const cached = pure1Reads.get(key);
  if (!force && cached && started - cached.at < PURE1_SNAPSHOT_TTL_MS) return cached;
  const { arrays, presentKeys } = await readPure1(config);
  const read = { arrays, presentKeys, durationMs: Date.now() - started, at: started };
  pure1Reads.set(key, read);
  return read;
}

function toResult(read: PureRead, nowMs: number): WorkloadDiscoveryResult {
  return {
    platform: "pure",
    hosts: read.arrays.map((a) => buildPureHost(a, nowMs)),
    vms: [],
    containers: [],
    inventoryComplete: true,
    presentVmNames: [],
    presentContainerNames: [],
    ...(read.presentKeys ? { presentHostKeys: read.presentKeys } : {}),
  };
}

// ─── Public surface ──────────────────────────────────────────────────────────

export async function testConnection(config: PureConfig): Promise<{ ok: boolean; message: string }> {
  try {
    if (pureTransport(config) === "direct") {
      const a = await readDirect(config);
      const used = a.capacityBytes && a.usedBytes !== null ? ` — ${Math.round((a.usedBytes / a.capacityBytes) * 100)}% of capacity used` : "";
      return { ok: true, message: `Connected to ${a.product} "${a.name}"${a.version ? ` (${a.os ?? "Purity"} ${a.version})` : ""}${used}` };
    }
    const arrays = (await pure1List(config, "/arrays")).filter((a) => /^Purity/i.test(str(a?.os) ?? "Purity"));
    const include = (config.arrayInclude ?? []).filter(Boolean);
    const exclude = (config.arrayExclude ?? []).filter(Boolean);
    const kept = arrays.filter((a) => passesArrayFilter(String(a?.name ?? ""), include, exclude));
    const fa = kept.filter((a) => productFromOs(str(a?.os)) === "FlashArray").length;
    return {
      ok: arrays.length > 0,
      message: arrays.length === 0
        ? "Connected to Pure1, but it lists no arrays — check the application's role and the organization it was registered in"
        : `Connected to Pure1 — ${arrays.length} array(s) in the organization, ${kept.length} selected (${fa} FlashArray, ${kept.length - fa} FlashBlade)`,
    };
  } catch (err: any) {
    return { ok: false, message: err instanceof AppError ? err.message : err?.message || "Unknown error" };
  }
}

export async function discoverInventory(config: PureConfig): Promise<WorkloadDiscoveryResult> {
  return toResult(await readAll(config, true), Date.now());
}

/** One monitor tick: every array, with its ports. A Pure1 read is reused for five minutes. */
export async function fetchPureSnapshot(config: PureConfig): Promise<WorkloadSnapshot> {
  const read = await readAll(config, false);
  const now = Date.now();
  const inventory = toResult(read, now);
  const hosts = new Map<string, WorkloadHostUsage>();
  for (const a of read.arrays) {
    hosts.set(workloadHostUsageKey(pureArrayKey(a.name)), { cpuPct: null, memUsedBytes: null, memTotalBytes: null, interfaces: pureInterfaceRows(a) });
  }
  return { fetchedAt: read.at, durationMs: read.durationMs, inventory, hosts, vmUsage: new Map(), containerUsage: new Map() };
}

/** Read-only resources the Query API modal may GET (both transports; a query string is allowed). */
const PROXY_RESOURCE_RE = /^\/(arrays(\/(space|performance))?|controllers|hardware|drives|blades|network-interfaces|ports|alerts|volumes|hosts|file-systems|buckets|metrics(\/history)?|subscriptions|fleets)(\?[A-Za-z0-9=&_.,:%'*()\[\]-]*)?$/;

export function isProxyReadPath(path: string): boolean {
  return PROXY_RESOURCE_RE.test(path);
}

export async function proxyQuery(config: PureConfig, path: string): Promise<unknown> {
  const p = path.startsWith("/") ? path : `/${path}`;
  if (!isProxyReadPath(p)) throw new AppError(400, `Not an allowed read path: ${p}`);
  if (pureTransport(config) === "pure1") return pure1GetPage(config, p);
  return (await directGetPage(config, p)).body;
}
