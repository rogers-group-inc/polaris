/**
 * src/services/acmeService.ts — ACME issuance for the certificate rotation
 * engine (business rule 222).
 *
 * Owns the ACME half of the `certRenewal` Setting (`acme`: directory, contact,
 * names, EAB, challenge type, DNS provider with its secret sealed, challenge
 * alias), the ACME account (`acmeAccount` Setting, key sealed, one per
 * directory URL), the live HTTP-01 tokens (`acmeHttpChallenges` Setting, read
 * by GET /.well-known/acme-challenge/:token on whichever web node the CA
 * reaches), one-shot issuance and the dry-run Test.
 *
 * It only ISSUES. When to issue, staging the pin and going live are
 * certRotationService's: a certificate from here enters the same path as one
 * dropped in the watched folder. Each order gets a new private key.
 */

import acme from "acme-client";
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { prisma } from "../db.js";
import { openValue, sealValue } from "../utils/secretBox.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { isValidIpAddress } from "../utils/cidr.js";
import { guardedFetch } from "../utils/guardedFetch.js";
import {
  checkChallengeAlias,
  createDnsWriter,
  txtRecordFor,
  waitForTxt,
  type AcmeDnsProvider,
  createDnsLookup,
  type AcmeLookupMode,
  type DnsLookup,
  type DnsWriter,
} from "./acmeDnsService.js";

// ─── Settings ──────────────────────────────────────────────────────────────

export const ACME_DIRECTORY_PRESETS: Record<string, string> = {
  "letsencrypt": acme.directory.letsencrypt.production,
  "letsencrypt-staging": acme.directory.letsencrypt.staging,
};

/** The DNS provider as stored: its secret field holds a sealed value. */
type StoredDnsProvider = AcmeDnsProvider;

const SECRET_FIELD: Record<AcmeDnsProvider["provider"], string> = {
  cloudflare: "apiToken",
  azure: "clientSecret",
  route53: "secretAccessKey",
  rfc2136: "keySecret",
};

export interface AcmeConfig {
  directoryUrl: string;
  email: string;
  /** Certificate names; the first is the subject CN. */
  names: string[];
  termsAgreed: boolean;
  eabKid: string | null;
  /** Sealed. */
  eabHmac: string | null;
  challenge: "http-01" | "dns-01";
  /**
   * HTTP-01: the port nginx listens on for challenges. The CA always connects
   * to port 80, so anything else needs a port forward from 80 in front.
   */
  httpPort: number;
  dns: StoredDnsProvider | null;
  /** Challenge alias zone (CNAME hand-off); null = write `_acme-challenge.<name>` directly. */
  aliasDomain: string | null;
  aliasOverrides: Record<string, string>;
  /** ACME DNS lookups: resolvers for ACME's own checks only (acmeDnsService.createDnsLookup). */
  dnsLookups: AcmeLookupMode;
  /** Resolver addresses when dnsLookups is "custom" (1-4). */
  dnsLookupServers: string[];
}

export const ACME_DEFAULTS: AcmeConfig = {
  directoryUrl: ACME_DIRECTORY_PRESETS.letsencrypt,
  email: "",
  names: [],
  termsAgreed: false,
  eabKid: null,
  eabHmac: null,
  challenge: "dns-01",
  httpPort: 80,
  dns: null,
  aliasDomain: null,
  aliasOverrides: {},
  dnsLookups: "public",
  dnsLookupServers: [],
};

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function parseAcmeConfig(raw: unknown): AcmeConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<AcmeConfig>;
  return {
    directoryUrl: str(r.directoryUrl) ?? ACME_DEFAULTS.directoryUrl,
    email: str(r.email) ?? "",
    names: Array.isArray(r.names) ? r.names.filter((n): n is string => typeof n === "string" && !!n.trim()).map((n) => n.trim().toLowerCase()) : [],
    termsAgreed: r.termsAgreed === true,
    eabKid: str(r.eabKid),
    eabHmac: str(r.eabHmac),
    challenge: r.challenge === "http-01" ? "http-01" : "dns-01",
    httpPort: Number.isInteger(r.httpPort) && (r.httpPort as number) >= 1 && (r.httpPort as number) <= 65535 ? (r.httpPort as number) : ACME_DEFAULTS.httpPort,
    dns: r.dns && typeof r.dns === "object" && Object.hasOwn(SECRET_FIELD, String((r.dns as { provider?: unknown }).provider)) ? r.dns : null,
    aliasDomain: str(r.aliasDomain)?.replace(/^\.|\.$/g, "").toLowerCase() ?? null,
    aliasOverrides: r.aliasOverrides && typeof r.aliasOverrides === "object" ? { ...r.aliasOverrides } : {},
    dnsLookups: r.dnsLookups === "system" || r.dnsLookups === "custom" ? r.dnsLookups : "public",
    dnsLookupServers: Array.isArray(r.dnsLookupServers) ? r.dnsLookupServers.filter((v): v is string => typeof v === "string" && !!v.trim()).map((v) => v.trim()) : [],
  };
}

/**
 * Apply an operator's patch. Secrets are write-only: an empty or absent
 * secret keeps the stored one (same provider only); a new one is sealed.
 */
export function mergeAcmeConfig(prev: AcmeConfig, patch: Partial<AcmeConfig> & { eabHmac?: string | null }): AcmeConfig {
  const next = parseAcmeConfig({ ...prev, ...patch, eabHmac: prev.eabHmac, dns: prev.dns });

  if (patch.eabHmac !== undefined) next.eabHmac = patch.eabHmac ? sealValue(patch.eabHmac) : null;
  if (patch.eabKid === null || patch.eabKid === "") next.eabHmac = null;

  if (patch.dns === null) next.dns = null;
  else if (patch.dns !== undefined) {
    const field = SECRET_FIELD[patch.dns.provider];
    if (!field) throw new AppError(400, "Unknown DNS provider");
    const incoming = (patch.dns as unknown as Record<string, unknown>)[field];
    const kept = prev.dns?.provider === patch.dns.provider ? (prev.dns as unknown as Record<string, unknown>)[field] : undefined;
    const secret = typeof incoming === "string" && incoming ? sealValue(incoming) : kept;
    next.dns = { ...patch.dns, [field]: secret ?? "" } as StoredDnsProvider;
  }
  return next;
}

/** For the API: secrets replaced by whether one is stored. */
export function maskAcmeConfig(c: AcmeConfig): Omit<AcmeConfig, "eabHmac" | "dns"> & { eabHmacSet: boolean; dns: (Record<string, unknown> & { secretSet: boolean }) | null } {
  const { eabHmac, dns, ...rest } = c;
  let maskedDns: (Record<string, unknown> & { secretSet: boolean }) | null = null;
  if (dns) {
    const field = SECRET_FIELD[dns.provider];
    const copy = { ...(dns as unknown as Record<string, unknown>) };
    const secretSet = !!copy[field];
    delete copy[field];
    maskedDns = { ...copy, secretSet };
  }
  return { ...rest, eabHmacSet: !!eabHmac, dns: maskedDns };
}

/**
 * One "@", something on both sides, a dot inside the domain with something
 * on both sides of it, no whitespace. Index checks rather than a regex: the
 * regex form is polynomial on a long run of "!." (CodeQL #149).
 */
export function looksLikeEmail(v: string): boolean {
  if (v.length > 254 || /\s/.test(v)) return false;
  const at = v.indexOf("@");
  if (at < 1 || at !== v.lastIndexOf("@")) return false;
  const domain = v.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  return dot > 0 && dot < domain.length - 1;
}

const NAME_RE = /^(\*\.)?(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Throws a 400 naming what is missing or wrong. */
export function validateAcmeConfig(c: AcmeConfig): void {
  let url: URL;
  try { url = new URL(c.directoryUrl); } catch { throw new AppError(400, "ACME directory URL is not a URL"); }
  if (url.protocol !== "https:") throw new AppError(400, "ACME directory URL must be https");
  if (!looksLikeEmail(c.email)) throw new AppError(400, "A contact email is required: the CA sends expiry and account notices there");
  if (c.names.length === 0) throw new AppError(400, "Name at least one certificate name");
  if (c.names.length > 100) throw new AppError(400, "At most 100 certificate names");
  const bad = c.names.find((n) => !NAME_RE.test(n));
  if (bad) throw new AppError(400, `Not a certificate name: ${bad}`);
  if (!c.termsAgreed) throw new AppError(400, "Agree to the CA's terms of service to use it");
  if (!!c.eabKid !== !!c.eabHmac) throw new AppError(400, "External account binding needs both the key ID and the HMAC key");
  if (c.challenge === "http-01") {
    const wild = c.names.find((n) => n.startsWith("*."));
    if (wild) throw new AppError(400, `${wild}: a wildcard can only be validated over DNS-01`);
  } else {
    if (!c.dns) throw new AppError(400, "DNS-01 needs a DNS provider");
    if (!(c.dns as unknown as Record<string, unknown>)[SECRET_FIELD[c.dns.provider]]) throw new AppError(400, "The DNS provider's secret is not set");
    if (c.aliasDomain && !NAME_RE.test(c.aliasDomain)) throw new AppError(400, `Not a DNS name: ${c.aliasDomain}`);
    if (c.dnsLookups === "custom") {
      if (c.dnsLookupServers.length < 1 || c.dnsLookupServers.length > 4) throw new AppError(400, "ACME DNS lookups: give 1 to 4 resolver addresses");
      const badIp = c.dnsLookupServers.find((ip) => !isValidIpAddress(ip));
      if (badIp) throw new AppError(400, `ACME DNS lookups: not an IP address: ${badIp}`);
    }
  }
}

/** The stored provider with its secret opened, for one issuance or test. */
function openedProvider(dns: StoredDnsProvider): AcmeDnsProvider {
  const field = SECRET_FIELD[dns.provider];
  const copy = { ...(dns as unknown as Record<string, unknown>) };
  copy[field] = openValue(String(copy[field] ?? ""));
  return copy as unknown as AcmeDnsProvider;
}

function alias(c: AcmeConfig): { domain: string; overrides: Record<string, string> } | null {
  return c.aliasDomain ? { domain: c.aliasDomain, overrides: c.aliasOverrides } : null;
}

/** The resolvers ACME's checks use, per the ACME DNS lookups setting. */
function lookupFor(c: AcmeConfig): DnsLookup {
  return createDnsLookup(c.dnsLookups, c.dnsLookupServers);
}

/** For the UI: each name's challenge record, and the CNAME the operator must create when an alias is set. */
export function challengeRecords(c: AcmeConfig): Array<{ name: string; record: string; cname: string | null }> {
  const a = alias(c);
  return c.names.map((n) => ({
    name: n,
    record: txtRecordFor(n, a),
    cname: a ? `_acme-challenge.${n.replace(/^\*\./, "")}` : null,
  }));
}

// ─── HTTP-01 token store ───────────────────────────────────────────────────

const HTTP_KEY = "acmeHttpChallenges";
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const TOKEN_TTL_MS = 60 * 60 * 1000;
type TokenMap = Record<string, { keyAuthorization: string; expiresAt: number }>;

// One issuer process writes; serialize its read-modify-writes.
let httpWrite: Promise<unknown> = Promise.resolve();

async function updateTokens(fn: (m: TokenMap) => void): Promise<void> {
  const run = httpWrite.then(async () => {
    const row = await prisma.setting.findUnique({ where: { key: HTTP_KEY } });
    const map: TokenMap = { ...((row?.value as TokenMap | null) ?? {}) };
    const now = Date.now();
    for (const [t, v] of Object.entries(map)) if (v.expiresAt < now) delete map[t];
    fn(map);
    await prisma.setting.upsert({ where: { key: HTTP_KEY }, update: { value: map as never }, create: { key: HTTP_KEY, value: map as never } });
  });
  httpWrite = run.catch(() => undefined);
  await run;
}

export async function putHttpChallenge(token: string, keyAuthorization: string): Promise<void> {
  if (!TOKEN_RE.test(token)) throw new AppError(400, "Bad ACME token");
  await updateTokens((m) => { m[token] = { keyAuthorization, expiresAt: Date.now() + TOKEN_TTL_MS }; });
}

export async function removeHttpChallenge(token: string): Promise<void> {
  await updateTokens((m) => { delete m[token]; });
}

/** The key authorization for a live token, or null. Strict token charset: anything else is null without a query. */
export async function getHttpChallenge(token: string): Promise<string | null> {
  if (!TOKEN_RE.test(token)) return null;
  const row = await prisma.setting.findUnique({ where: { key: HTTP_KEY } });
  const hit = ((row?.value as TokenMap | null) ?? {})[token];
  return hit && hit.expiresAt >= Date.now() ? hit.keyAuthorization : null;
}

// ─── Account ───────────────────────────────────────────────────────────────

const ACCOUNT_KEY = "acmeAccount";

interface StoredAccount { directoryUrl: string; keySealed: string; accountUrl: string | null }

/** The CA no longer knows the stored account (RFC 8555 accountDoesNotExist, or a 404-style "not found"). */
export function isUnknownAccountError(err: unknown): boolean {
  const e = err as { type?: string; message?: string };
  return /accountDoesNotExist/i.test(e?.type ?? "") || /account\b.*\b(not found|does not exist)/i.test(e?.message ?? "");
}

async function acmeClient(c: AcmeConfig): Promise<acme.Client> {
  const row = await prisma.setting.findUnique({ where: { key: ACCOUNT_KEY } });
  let stored = row?.value as StoredAccount | null;
  if (!stored || stored.directoryUrl !== c.directoryUrl || !openValue(stored.keySealed)) {
    const key = await acme.crypto.createPrivateKey();
    stored = { directoryUrl: c.directoryUrl, keySealed: sealValue(key.toString()), accountUrl: null };
  }
  const build = (s: StoredAccount) => new acme.Client({
    directoryUrl: c.directoryUrl,
    accountKey: openValue(s.keySealed),
    ...(s.accountUrl ? { accountUrl: s.accountUrl } : {}),
    ...(c.eabKid && c.eabHmac ? { externalAccountBinding: { kid: c.eabKid, hmacKey: openValue(c.eabHmac) } } : {}),
  });
  let client = build(stored);
  try {
    await client.createAccount({ termsOfServiceAgreed: true, contact: [`mailto:${c.email}`] });
  } catch (err) {
    // A CA rebuilt at the same URL, or an account deactivated, forgets it; the
    // stored URL would then fail every renewal with nothing in the UI to clear
    // it. Register afresh with a new key, once.
    if (!stored.accountUrl || !isUnknownAccountError(err)) throw err;
    logger.warn({ directoryUrl: c.directoryUrl, accountUrl: stored.accountUrl }, "ACME: the CA no longer knows the stored account; registering a new one");
    const key = await acme.crypto.createPrivateKey();
    stored = { directoryUrl: c.directoryUrl, keySealed: sealValue(key.toString()), accountUrl: null };
    client = build(stored);
    await client.createAccount({ termsOfServiceAgreed: true, contact: [`mailto:${c.email}`] });
  }
  const accountUrl = client.getAccountUrl();
  if (accountUrl !== stored.accountUrl) {
    stored = { ...stored, accountUrl };
    await prisma.setting.upsert({ where: { key: ACCOUNT_KEY }, update: { value: stored as never }, create: { key: ACCOUNT_KEY, value: stored as never } });
  }
  return client;
}

// ─── Issuance ──────────────────────────────────────────────────────────────

export interface IssuedCertificate { certPem: string; keyPem: string }

/** Order, prove and download one certificate. Throws with the CA's or the DNS provider's message. */
export async function issueCertificate(c: AcmeConfig): Promise<IssuedCertificate> {
  try {
    return await orderCertificate(c);
  } catch (err) {
    throw await explainAcmeError(err, c.directoryUrl);
  }
}

// ─── Connection errors ─────────────────────────────────────────────────────

/** The TypeError acme-client 5.4 throws once its retries run out on a request that got no HTTP response. */
function isNoResponseError(err: unknown): boolean {
  if (err instanceof TypeError && /reading 'config'/.test(err.message)) return true;
  const e = err as { isAxiosError?: boolean; response?: unknown };
  return !!e && e.isAxiosError === true && !e.response;
}

const CONNECTION_HINTS: Array<[RegExp, string]> = [
  [/SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|CERT_UNTRUSTED|certificate/i,
    "Polaris does not trust the CA's TLS certificate. For a private CA, add its CA certificate under Trusted Certificate Authorities on this tab."],
  [/ENOTFOUND|EAI_AGAIN/, "The directory's host name does not resolve from this server."],
  [/ECONNREFUSED/, "Nothing answers at that address and port."],
  [/ETIMEDOUT|timed out|ECONNRESET|socket hang up/i, "The connection timed out or was cut; check the firewall or proxy between this server and the CA."],
];

/**
 * GET the directory once with node:https (the TLS trust store acme-client uses).
 * Null when an HTTP server answers: only a connection that fails, or a 404
 * (a wrong directory path), is reported here; any other status is left for the
 * CA's own error to explain. RFC 8555 §6.1 requires a User-Agent; Pebble
 * enforces it with a 400.
 */
export function probeAcmeDirectory(url: string, timeoutMs = 15_000): Promise<string | null> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL(url); } catch { resolve(`"${url}" is not a URL`); return; }
    const req = (u.protocol === "http:" ? http : https).get(u, { timeout: timeoutMs, headers: { "User-Agent": "Polaris" } }, (res) => {
      res.resume();
      resolve(res.statusCode === 404 ? "HTTP 404, so the directory URL is wrong" : null);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ? `${e.code}: ${e.message}` : e.message));
  });
}

/**
 * Turn an error from acme-client into one an operator can act on. acme-client 5.4
 * reports every failure that got no HTTP response (untrusted TLS, DNS, refused,
 * timeout) as "Cannot read properties of undefined (reading 'config')", so on
 * that shape the directory is probed directly and the real cause is named.
 * Any other error passes through unchanged.
 */
export async function explainAcmeError(err: unknown, directoryUrl: string, probe: (url: string) => Promise<string | null> = probeAcmeDirectory): Promise<Error> {
  if (!isNoResponseError(err)) return err instanceof Error ? err : new Error(String(err));
  return (await directoryUnreachable(directoryUrl, probe))
    ?? new Error(`Lost the connection to the ACME directory ${directoryUrl} mid-request; it answers now, so try again.`);
}

/**
 * Null when the directory answers; otherwise the error to show. Called before
 * any ACME request so an untrusted or unreachable CA fails at once: acme-client
 * retries a request that got no response five times with growing delays
 * (~75 s), which no retry can fix for a TLS or DNS failure.
 */
export async function directoryUnreachable(directoryUrl: string, probe: (url: string) => Promise<string | null> = probeAcmeDirectory): Promise<Error | null> {
  const raw = await probe(directoryUrl);
  if (!raw) return null;
  // Node's own advice ("try running Node.js with --use-system-ca") is for developers, not operators.
  const cause = raw.replace(/;?\s*if the root CA is installed locally.*$/i, "");
  const hint = CONNECTION_HINTS.find(([re]) => re.test(cause))?.[1];
  return new Error(`Cannot reach the ACME directory ${directoryUrl}: ${cause}.${hint ? " " + hint : ""}`);
}

async function orderCertificate(c: AcmeConfig): Promise<IssuedCertificate> {
  validateAcmeConfig(c);
  const unreachable = await directoryUnreachable(c.directoryUrl);
  if (unreachable) throw unreachable;
  const client = await acmeClient(c);
  const [key, csr] = await acme.crypto.createCsr({ commonName: c.names[0], altNames: c.names });
  const dns: DnsWriter | null = c.challenge === "dns-01" && c.dns ? createDnsWriter(openedProvider(c.dns)) : null;
  const a = alias(c);
  const lookup = lookupFor(c);

  const certPem = await client.auto({
    csr,
    email: c.email,
    termsOfServiceAgreed: true,
    challengePriority: [c.challenge],
    // Polaris checks the record itself (authoritative servers, alias-aware);
    // acme-client's own check would query the original name.
    skipChallengeVerification: true,
    challengeCreateFn: async (authz, challenge, keyAuthorization) => {
      if (challenge.type === "http-01") {
        await putHttpChallenge(challenge.token, keyAuthorization);
        return;
      }
      const name = authz.wildcard ? `*.${authz.identifier.value}` : authz.identifier.value;
      const record = txtRecordFor(name, a);
      const value = keyAuthorization; // acme-client passes the base64url digest for dns-01
      await dns!.present(record, value);
      await waitForTxt(record, value, { lookup });
    },
    challengeRemoveFn: async (authz, challenge, keyAuthorization) => {
      try {
        if (challenge.type === "http-01") await removeHttpChallenge(challenge.token);
        else {
          const name = authz.wildcard ? `*.${authz.identifier.value}` : authz.identifier.value;
          await dns!.cleanup(txtRecordFor(name, a), keyAuthorization);
        }
      } catch (err) {
        logger.warn({ err: (err as Error).message }, "ACME: challenge cleanup failed (the record expires on its own)");
      }
    },
  });
  return { certPem, keyPem: key.toString() };
}

// ─── Test (no certificate ordered) ─────────────────────────────────────────

export interface AcmeTestStep { step: string; ok: boolean; message: string }

/**
 * Prove the setup without ordering: register the account, then for each
 * name check the alias CNAME and write, see and remove a throwaway TXT
 * record (DNS-01), or serve a throwaway token and fetch it over the name's
 * public http:// address (HTTP-01).
 */
export async function testAcmeSetup(c: AcmeConfig, deps: { fetchFn?: typeof fetch } = {}): Promise<{ ok: boolean; steps: AcmeTestStep[] }> {
  const steps: AcmeTestStep[] = [];
  const push = (step: string, ok: boolean, message: string) => { steps.push({ step, ok, message }); return ok; };
  try {
    validateAcmeConfig(c);
  } catch (err) {
    push("settings", false, (err as Error).message);
    return { ok: false, steps };
  }
  try {
    const unreachable = await directoryUnreachable(c.directoryUrl);
    if (unreachable) throw unreachable;
    await acmeClient(c);
    push("account", true, `Registered with ${c.directoryUrl}`);
  } catch (err) {
    push("account", false, (await explainAcmeError(err, c.directoryUrl)).message);
    return { ok: false, steps };
  }

  if (c.challenge === "dns-01") {
    const a = alias(c);
    const lookup = lookupFor(c);
    const writer = createDnsWriter(openedProvider(c.dns!));
    const seen = new Set<string>();
    for (const name of c.names) {
      const record = txtRecordFor(name, a);
      if (a) {
        const r = await checkChallengeAlias(name, record, lookup);
        if (!push(`${name}: alias`, r.ok, r.message)) continue;
      }
      if (seen.has(record)) continue;
      seen.add(record);
      const value = randomBytes(32).toString("base64url");
      try {
        await writer.present(record, value);
        await waitForTxt(record, value, { timeoutMs: 120_000, lookup });
        push(`${name}: DNS`, true, `Wrote, saw and removed a test TXT record at ${record}`);
      } catch (err) {
        push(`${name}: DNS`, false, (err as Error).message);
      } finally {
        await writer.cleanup(record, value).catch(() => undefined);
      }
    }
  } else {
    // Rule 110: the names are the operator's, so the fetch goes through the
    // outbound guard (loopback / link-local / metadata refused on the socket).
    // A private LAN address stays allowed: an internal CA reaches Polaris there.
    const fetchFn = deps.fetchFn ?? (guardedFetch as unknown as typeof fetch);
    const token = randomBytes(24).toString("base64url");
    const keyAuth = `${token}.${randomBytes(16).toString("base64url")}`;
    await putHttpChallenge(token, keyAuth);
    try {
      for (const name of c.names) {
        const url = `http://${name}/.well-known/acme-challenge/${token}`;
        try {
          const res = await fetchFn(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
          const body = (await res.text()).trim();
          push(`${name}: HTTP`, res.status === 200 && body === keyAuth,
            res.status === 200 && body === keyAuth ? `${url} answered` : `${url} answered HTTP ${res.status}; the CA needs port 80 on this name to reach Polaris`);
        } catch (err) {
          push(`${name}: HTTP`, false, `${url}: ${(err as Error).message}`);
        }
      }
    } finally {
      await removeHttpChallenge(token);
    }
  }
  return { ok: steps.every((s) => s.ok), steps };
}
