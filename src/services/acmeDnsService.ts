/**
 * src/services/acmeDnsService.ts — DNS-01 for ACME (business rule 222).
 *
 * Writes and removes the `_acme-challenge` TXT record at one of four DNS
 * providers, follows the optional challenge ALIAS (a permanent CNAME from
 * `_acme-challenge.<name>` to a record in a zone Polaris can write, for DNS
 * hosts with no API such as Namecheap), and waits until the zone's
 * authoritative servers answer the value before the CA is told to look.
 *
 *   cloudflare  API token (Zone.DNS edit), REST
 *   azure       service principal → ARM REST (Azure DNS zone)
 *   route53     access key → Route 53 REST, signed with utils/sigv4 (no SDK)
 *   rfc2136     TSIG dynamic update through the `nsupdate` binary
 *
 * Secrets arrive OPENED (the caller unseals them); nothing here logs or
 * returns one.
 */

import { Resolver } from "node:dns/promises";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signSigV4 } from "../utils/sigv4.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

// ─── Provider settings (secrets opened) ────────────────────────────────────

export type AcmeDnsProvider =
  | { provider: "cloudflare"; apiToken: string }
  | { provider: "azure"; tenantId: string; clientId: string; clientSecret: string; subscriptionId: string; resourceGroup: string; zone: string }
  | { provider: "route53"; accessKeyId: string; secretAccessKey: string; hostedZoneId: string }
  | { provider: "rfc2136"; server: string; port: number; keyName: string; keyAlgorithm: "hmac-sha256" | "hmac-sha512" | "hmac-sha1"; keySecret: string; zone: string | null };

export interface DnsWriter {
  present(fqdn: string, value: string): Promise<void>;
  cleanup(fqdn: string, value: string): Promise<void>;
}

const TTL = 60;
const HTTP_TIMEOUT_MS = 20_000;
/** ACME DNS-01 values are base64url SHA-256 digests; anything else is refused before it reaches a provider. */
const TXT_VALUE_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FQDN_RE = /^(?=.{1,253}$)([A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

function checkRecord(fqdn: string, value: string): string {
  const name = fqdn.replace(/\.$/, "").toLowerCase();
  if (!FQDN_RE.test(name)) throw new AppError(400, `Not a DNS name: ${fqdn}`);
  if (!TXT_VALUE_RE.test(value)) throw new AppError(400, "Refusing a TXT value that is not an ACME digest");
  return name;
}

// ─── Challenge names and the alias ─────────────────────────────────────────

/** `_acme-challenge.<name>`; a wildcard is validated at its base name. */
export function challengeRecordName(certName: string): string {
  return `_acme-challenge.${certName.replace(/^\*\./, "").toLowerCase()}`;
}

/**
 * Where the TXT record goes when the names hand their challenge off to an
 * alias zone: the per-name override, else `<name with dots as hyphens>.<alias>`.
 */
export function aliasTarget(certName: string, aliasDomain: string, overrides: Record<string, string> = {}): string {
  const base = certName.replace(/^\*\./, "").toLowerCase();
  const override = overrides[certName.toLowerCase()] ?? overrides[base];
  if (override) return override.replace(/\.$/, "").toLowerCase();
  return `${base.replace(/\./g, "-")}.${aliasDomain.replace(/^\.|\.$/g, "").toLowerCase()}`;
}

/** The record the provider writes for a certificate name. */
export function txtRecordFor(certName: string, alias: { domain: string; overrides: Record<string, string> } | null): string {
  return alias?.domain ? aliasTarget(certName, alias.domain, alias.overrides) : challengeRecordName(certName);
}

// ─── HTTP helper ───────────────────────────────────────────────────────────

async function call(url: string, init: RequestInit, what: string): Promise<{ status: number; text: string }> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (err) {
    throw new AppError(502, `${what}: ${(err as Error).message}`);
  }
  const text = await res.text();
  return { status: res.status, text };
}

function fail(what: string, status: number, text: string): never {
  throw new AppError(502, `${what} answered HTTP ${status}: ${text.slice(0, 300)}`);
}

// ─── Cloudflare ────────────────────────────────────────────────────────────

const CF = "https://api.cloudflare.com/client/v4";

function cloudflareWriter(cfg: Extract<AcmeDnsProvider, { provider: "cloudflare" }>): DnsWriter {
  const headers = { authorization: `Bearer ${cfg.apiToken}`, "content-type": "application/json" };
  const zoneCache = new Map<string, string>();

  async function zoneFor(fqdn: string): Promise<string> {
    const labels = fqdn.split(".");
    for (let i = 0; i < labels.length - 1; i++) {
      const candidate = labels.slice(i).join(".");
      if (zoneCache.has(candidate)) return zoneCache.get(candidate)!;
      const r = await call(`${CF}/zones?name=${encodeURIComponent(candidate)}`, { headers }, "Cloudflare");
      if (r.status !== 200) fail("Cloudflare", r.status, r.text);
      const id = (JSON.parse(r.text) as { result?: Array<{ id: string }> }).result?.[0]?.id;
      if (id) { zoneCache.set(candidate, id); return id; }
    }
    throw new AppError(400, `Cloudflare: no zone this token can see holds ${fqdn}`);
  }

  return {
    async present(fqdn, value) {
      const name = checkRecord(fqdn, value);
      const zone = await zoneFor(name);
      const r = await call(`${CF}/zones/${zone}/dns_records`, {
        method: "POST", headers, body: JSON.stringify({ type: "TXT", name, content: value, ttl: TTL }),
      }, "Cloudflare");
      // 81058: an identical record already exists — fine.
      if (r.status !== 200 && !r.text.includes("81058")) fail("Cloudflare", r.status, r.text);
    },
    async cleanup(fqdn, value) {
      const name = checkRecord(fqdn, value);
      const zone = await zoneFor(name);
      const q = `type=TXT&name=${encodeURIComponent(name)}&content=${encodeURIComponent(value)}`;
      const r = await call(`${CF}/zones/${zone}/dns_records?${q}`, { headers }, "Cloudflare");
      if (r.status !== 200) fail("Cloudflare", r.status, r.text);
      for (const rec of (JSON.parse(r.text) as { result?: Array<{ id: string }> }).result ?? []) {
        const d = await call(`${CF}/zones/${zone}/dns_records/${rec.id}`, { method: "DELETE", headers }, "Cloudflare");
        if (d.status !== 200) fail("Cloudflare", d.status, d.text);
      }
    },
  };
}

// ─── Azure DNS ─────────────────────────────────────────────────────────────

const ARM = "https://management.azure.com";
const AZURE_DNS_API = "2018-05-01";

function relativeName(fqdn: string, zone: string): string {
  const z = zone.replace(/\.$/, "").toLowerCase();
  if (fqdn === z) return "@";
  if (!fqdn.endsWith(`.${z}`)) throw new AppError(400, `${fqdn} is not in the zone ${z}`);
  return fqdn.slice(0, -(z.length + 1));
}

function azureWriter(cfg: Extract<AcmeDnsProvider, { provider: "azure" }>): DnsWriter {
  let token: { value: string; expires: number } | null = null;
  const values = new Map<string, Set<string>>();

  async function bearer(): Promise<string> {
    if (token && token.expires > Date.now() + 60_000) return token.value;
    const body = new URLSearchParams({
      grant_type: "client_credentials", client_id: cfg.clientId, client_secret: cfg.clientSecret,
      scope: "https://management.azure.com/.default",
    });
    const r = await call(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(),
    }, "Entra ID token");
    if (r.status !== 200) fail("Entra ID token", r.status, r.text);
    const j = JSON.parse(r.text) as { access_token: string; expires_in: number };
    token = { value: j.access_token, expires: Date.now() + j.expires_in * 1000 };
    return token.value;
  }

  function recordUrl(fqdn: string): string {
    const rel = relativeName(fqdn, cfg.zone);
    return `${ARM}/subscriptions/${encodeURIComponent(cfg.subscriptionId)}/resourceGroups/${encodeURIComponent(cfg.resourceGroup)}` +
      `/providers/Microsoft.Network/dnsZones/${encodeURIComponent(cfg.zone)}/TXT/${encodeURIComponent(rel)}?api-version=${AZURE_DNS_API}`;
  }

  async function write(fqdn: string): Promise<void> {
    const set = values.get(fqdn) ?? new Set<string>();
    const headers = { authorization: `Bearer ${await bearer()}`, "content-type": "application/json" };
    if (set.size === 0) {
      const r = await call(recordUrl(fqdn), { method: "DELETE", headers }, "Azure DNS");
      if (r.status !== 200 && r.status !== 204 && r.status !== 404) fail("Azure DNS", r.status, r.text);
      return;
    }
    const body = { properties: { TTL, TXTRecords: [...set].map((v) => ({ value: [v] })) } };
    const r = await call(recordUrl(fqdn), { method: "PUT", headers, body: JSON.stringify(body) }, "Azure DNS");
    if (r.status !== 200 && r.status !== 201) fail("Azure DNS", r.status, r.text);
  }

  return {
    async present(fqdn, value) {
      const name = checkRecord(fqdn, value);
      values.set(name, (values.get(name) ?? new Set()).add(value));
      await write(name);
    },
    async cleanup(fqdn, value) {
      const name = checkRecord(fqdn, value);
      values.get(name)?.delete(value);
      await write(name);
    },
  };
}

// ─── Route 53 ──────────────────────────────────────────────────────────────

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** One ChangeResourceRecordSets body. */
export function route53ChangeXml(action: "UPSERT" | "DELETE", fqdn: string, values: string[]): string {
  const records = values.map((v) => `<ResourceRecord><Value>${xmlEscape(`"${v}"`)}</Value></ResourceRecord>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<ChangeResourceRecordSetsRequest xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ChangeBatch><Changes><Change>` +
    `<Action>${action}</Action><ResourceRecordSet><Name>${xmlEscape(fqdn)}.</Name><Type>TXT</Type><TTL>${TTL}</TTL>` +
    `<ResourceRecords>${records}</ResourceRecords></ResourceRecordSet></Change></Changes></ChangeBatch></ChangeResourceRecordSetsRequest>`;
}

function route53Writer(cfg: Extract<AcmeDnsProvider, { provider: "route53" }>): DnsWriter {
  const zoneId = cfg.hostedZoneId.replace(/^\/?hostedzone\//, "");
  if (!/^[A-Z0-9]{1,32}$/.test(zoneId)) throw new AppError(400, "Route 53 hosted zone ID must look like Z0123456789ABC");
  const values = new Map<string, Set<string>>();

  async function change(xml: string): Promise<void> {
    const url = `https://route53.amazonaws.com/2013-04-01/hostedzone/${zoneId}/rrset/`;
    const headers = signSigV4(
      { method: "POST", url, headers: { "content-type": "application/xml" }, body: xml, region: "us-east-1", service: "route53" },
      { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    );
    const r = await call(url, { method: "POST", headers, body: xml }, "Route 53");
    if (r.status !== 200) fail("Route 53", r.status, r.text);
  }

  return {
    async present(fqdn, value) {
      const name = checkRecord(fqdn, value);
      const set = (values.get(name) ?? new Set<string>()).add(value);
      values.set(name, set);
      await change(route53ChangeXml("UPSERT", name, [...set]));
    },
    async cleanup(fqdn, value) {
      const name = checkRecord(fqdn, value);
      const set = values.get(name) ?? new Set<string>([value]);
      const before = [...set];
      set.delete(value);
      // DELETE must name the record set exactly as it stands.
      await change(set.size ? route53ChangeXml("UPSERT", name, [...set]) : route53ChangeXml("DELETE", name, before));
    },
  };
}

// ─── RFC 2136 (nsupdate) ───────────────────────────────────────────────────

const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$|^[0-9a-fA-F:.]+$/;
const KEYNAME_RE = /^[A-Za-z0-9._-]{1,253}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** The nsupdate script for one add or delete. Inputs are validated by the caller. */
export function nsupdateScript(cfg: Extract<AcmeDnsProvider, { provider: "rfc2136" }>, op: "add" | "delete", fqdn: string, value: string): string {
  const lines = [`server ${cfg.server} ${cfg.port}`];
  if (cfg.zone) lines.push(`zone ${cfg.zone.replace(/\.$/, "")}`);
  lines.push(op === "add" ? `update add ${fqdn}. ${TTL} IN TXT "${value}"` : `update delete ${fqdn}. TXT "${value}"`);
  lines.push("send", "");
  return lines.join("\n");
}

function validateRfc2136(cfg: Extract<AcmeDnsProvider, { provider: "rfc2136" }>): void {
  if (!HOST_RE.test(cfg.server)) throw new AppError(400, "RFC 2136 server must be a host name or IP address");
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new AppError(400, "RFC 2136 port must be 1–65535");
  if (!KEYNAME_RE.test(cfg.keyName)) throw new AppError(400, "TSIG key name may hold letters, digits, dot, hyphen and underscore only");
  if (!B64_RE.test(cfg.keySecret)) throw new AppError(400, "TSIG secret must be base64");
  if (cfg.zone && !FQDN_RE.test(cfg.zone.replace(/\.$/, ""))) throw new AppError(400, "RFC 2136 zone must be a DNS name");
}

let nsupdatePresent: boolean | null = null;

/** Whether the `nsupdate` binary is on PATH (cached for the process). */
export function nsupdateAvailable(): boolean {
  if (nsupdatePresent === null) {
    const r = spawnSync("nsupdate", ["-V"], { stdio: "ignore", timeout: 5_000 });
    nsupdatePresent = !r.error;
  }
  return nsupdatePresent;
}

/** Runs `nsupdate -k <keyfile>`; the TSIG secret goes in a 0600 file, never on the command line. */
type NsupdateRunner = (keyFile: string, script: string) => Promise<{ code: number; output: string }>;

const runNsupdate: NsupdateRunner = (keyFile, script) => new Promise((resolve) => {
  const child = spawn("nsupdate", ["-k", keyFile, "-t", "30"], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  child.on("error", (err) => resolve({ code: -1, output: err.message }));
  child.on("close", (code) => resolve({ code: code ?? -1, output }));
  child.stdin.end(script);
});

function rfc2136Writer(cfg: Extract<AcmeDnsProvider, { provider: "rfc2136" }>, runner: NsupdateRunner = runNsupdate): DnsWriter {
  validateRfc2136(cfg);
  async function run(op: "add" | "delete", fqdn: string, value: string): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "polaris-nsupdate-"));
    const keyFile = join(dir, "tsig.key");
    try {
      writeFileSync(keyFile, `key "${cfg.keyName}" {\n  algorithm ${cfg.keyAlgorithm};\n  secret "${cfg.keySecret}";\n};\n`, { mode: 0o600 });
      const r = await runner(keyFile, nsupdateScript(cfg, op, fqdn, value));
      if (r.code !== 0) {
        throw new AppError(502, r.code === -1 && /ENOENT/.test(r.output)
          ? "nsupdate is not installed on this server (RHEL: dnf install bind-utils; Debian/Ubuntu: apt install bind9-dnsutils)"
          : `nsupdate failed: ${r.output.slice(0, 300)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return {
    present: (fqdn, value) => run("add", checkRecord(fqdn, value), value),
    cleanup: (fqdn, value) => run("delete", checkRecord(fqdn, value), value),
  };
}

/**
 * A writer for one issuance. Calls are serialized: the CA's authorizations
 * may be proved concurrently, and an apex + wildcard pair share one TXT name
 * whose value SET the Azure and Route 53 writers rewrite whole — two
 * overlapping rewrites would drop a value.
 */
export function createDnsWriter(cfg: AcmeDnsProvider, deps: { nsupdate?: NsupdateRunner } = {}): DnsWriter {
  let inner: DnsWriter;
  switch (cfg.provider) {
    case "cloudflare": inner = cloudflareWriter(cfg); break;
    case "azure":      inner = azureWriter(cfg); break;
    case "route53":    inner = route53Writer(cfg); break;
    case "rfc2136":    inner = rfc2136Writer(cfg, deps.nsupdate); break;
    default:           throw new AppError(400, "Unknown DNS provider");
  }
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn);
    chain = run.catch(() => undefined);
    return run;
  };
  return {
    present: (fqdn, value) => serial(() => inner.present(fqdn, value)),
    cleanup: (fqdn, value) => serial(() => inner.cleanup(fqdn, value)),
  };
}

// ─── Lookups: the alias check and propagation ──────────────────────────────

/**
 * ACME DNS lookups — the resolvers used for ACME's own two checks (the alias
 * CNAME, and finding the zone's authoritative name servers). Nothing else in
 * Polaris uses this setting. Operator-chosen, on the ACME settings:
 *
 *   public  1.1.1.1 / 8.8.8.8 first, this server's resolver when they cannot
 *           be reached (default). Right under split-horizon DNS: the CA sees
 *           public DNS, an internal copy of the zone may lack the records.
 *   system  this server's resolver only (no outbound DNS to the internet).
 *   custom  the operator's resolver addresses only.
 */
export type AcmeLookupMode = "public" | "system" | "custom";

const PUBLIC_RESOLVERS = ["1.1.1.1", "8.8.8.8"];

export interface DnsLookup {
  cname(name: string): Promise<string[]>;
  ns(name: string): Promise<string[]>;
  a(name: string): Promise<string[]>;
  txtAt(servers: string[], name: string): Promise<string[]>;
}

function resolver(servers?: string[]): Resolver {
  const r = new Resolver({ timeout: 5_000, tries: 2 });
  if (servers) r.setServers(servers);
  return r;
}

/** A "no such record" answer, as opposed to a resolver that could not be reached. */
function isNegativeAnswer(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === "ENOTFOUND" || code === "ENODATA";
}

/** The lookups for one ACME DNS lookups setting. `factory` is a test seam. */
export function createDnsLookup(mode: AcmeLookupMode, customServers: string[] = [], factory: (servers?: string[]) => Resolver = resolver): DnsLookup {
  const run = async <T>(fn: (r: Resolver) => Promise<T>): Promise<T> => {
    if (mode === "system") return fn(factory());
    if (mode === "custom") return fn(factory(customServers));
    try {
      return await fn(factory(PUBLIC_RESOLVERS));
    } catch (err) {
      if (isNegativeAnswer(err)) throw err;
      return fn(factory());
    }
  };
  return {
    cname: (name) => run((r) => r.resolveCname(name)),
    ns: (name) => run((r) => r.resolveNs(name)),
    a: (name) => run((r) => r.resolve4(name)),
    txtAt: async (servers, name) => (await factory(servers).resolveTxt(name)).map((chunks) => chunks.join("")),
  };
}

const systemLookup: DnsLookup = createDnsLookup("public");

/** Whether `_acme-challenge.<name>` is a CNAME to the expected alias target, as the ACME DNS lookups answer it. */
export async function checkChallengeAlias(certName: string, expected: string, lookup: DnsLookup = systemLookup): Promise<{ ok: boolean; found: string | null; message: string }> {
  const rec = challengeRecordName(certName);
  let found: string | null = null;
  try {
    found = (await lookup.cname(rec))[0]?.replace(/\.$/, "").toLowerCase() ?? null;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "ENOTFOUND" && code !== "ENODATA") {
      return { ok: false, found: null, message: `Could not look up ${rec}: ${(err as Error).message}` };
    }
  }
  if (!found) return { ok: false, found, message: `${rec} has no CNAME. Create: ${rec}  CNAME  ${expected}` };
  if (found !== expected) return { ok: false, found, message: `${rec} points to ${found}, expected ${expected}` };
  return { ok: true, found, message: `${rec} → ${expected}` };
}

/** Consecutive unreachable answers from the authoritative servers before the fixed wait. */
const UNREACHABLE_ATTEMPTS = 3;

/** The authoritative name servers' addresses for the zone holding `fqdn`. */
async function authoritativeServers(fqdn: string, lookup: DnsLookup): Promise<string[]> {
  const labels = fqdn.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const zone = labels.slice(i).join(".");
    let ns: string[] = [];
    try { ns = await lookup.ns(zone); } catch { continue; }
    if (ns.length === 0) continue;
    const ips = (await Promise.all(ns.map((h) => lookup.a(h).catch(() => [] as string[])))).flat();
    if (ips.length) return ips;
  }
  return [];
}

/**
 * Wait until the authoritative servers answer `value` at `fqdn`. When they
 * cannot be reached from here (outbound DNS blocked), wait `fallbackMs`
 * instead and let the CA be the judge.
 */
export async function waitForTxt(fqdn: string, value: string, opts: { timeoutMs?: number; intervalMs?: number; fallbackMs?: number; lookup?: DnsLookup; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const { timeoutMs = 180_000, intervalMs = 10_000, fallbackMs = 120_000, lookup = systemLookup } = opts;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const servers = await authoritativeServers(fqdn, lookup);
  if (servers.length === 0) {
    logger.warn({ fqdn }, "ACME DNS-01: authoritative servers not reachable from here; waiting a fixed time instead");
    await sleep(fallbackMs);
    return;
  }
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  let unreachable = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      if ((await lookup.txtAt(servers, fqdn)).includes(value)) return;
      lastErr = "value not present yet";
    } catch (err) {
      lastErr = (err as Error).message;
      if (!isNegativeAnswer(err)) unreachable++;
    }
    // The name servers were found but never answer from here (outbound DNS to
    // them blocked): stop polling and wait a fixed time, as when none were found.
    if (attempt === UNREACHABLE_ATTEMPTS && unreachable === attempt) {
      logger.warn({ fqdn, lastErr }, "ACME DNS-01: authoritative servers do not answer from here; waiting a fixed time instead");
      await sleep(fallbackMs);
      return;
    }
    if (Date.now() >= deadline) throw new AppError(504, `The TXT record at ${fqdn} did not appear on its authoritative servers within ${Math.round(timeoutMs / 1000)} s (${lastErr})`);
    await sleep(intervalMs);
  }
}
