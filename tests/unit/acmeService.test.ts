/**
 * acmeService (rule 222): settings parse / merge / mask / validate (secrets
 * write-only and sealed), the HTTP-01 token store, issuance through a mocked
 * acme-client (challenge hooks write the alias-aware TXT record or the token),
 * and the dry-run Test.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const settings = new Map<string, unknown>();
vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: vi.fn(async ({ where }: any) => (settings.has(where.key) ? { key: where.key, value: settings.get(where.key) } : null)),
      upsert: vi.fn(async ({ where, update }: any) => { settings.set(where.key, JSON.parse(JSON.stringify(update.value))); return {}; }),
    },
  },
}));
vi.mock("../../src/utils/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Seal visibly so a test can tell a sealed value from a plain one.
vi.mock("../../src/utils/secretBox.js", () => ({
  sealValue: (v: string) => (v ? `sealed:${v}` : v),
  openValue: (v: string) => (v.startsWith("sealed:") ? v.slice(7) : v),
}));

const m = vi.hoisted(() => ({
  present: vi.fn(async () => {}),
  cleanup: vi.fn(async () => {}),
  waitForTxt: vi.fn(async () => {}),
  checkChallengeAlias: vi.fn(async (): Promise<{ ok: boolean; found: string | null; message: string }> => ({ ok: true, found: "x", message: "ok" })),
  createDnsLookup: vi.fn((mode: string, servers: string[]) => ({ mode, servers })),
  createAccount: vi.fn(async () => ({})),
  auto: vi.fn(),
  clientOpts: [] as unknown[],
  // What the directory probe sees: an HTTP status, a socket error, or no answer at all.
  probe: { status: 200 } as { status?: number; error?: { code?: string; message: string }; hang?: boolean },
  probeCalls: [] as Array<{ url: string; opts: any }>,
  guardedFetch: vi.fn(async () => new Response("nope", { status: 404 })),
}));
vi.mock("../../src/utils/guardedFetch.js", () => ({ guardedFetch: m.guardedFetch }));
// The directory probe goes through node:https / node:http; never let a test reach the network.
const fakeGet = (url: URL, opts: any, cb: (res: any) => void) => {
  m.probeCalls.push({ url: String(url), opts });
  const handlers: Record<string, (arg?: any) => void> = {};
  const req = {
    on(ev: string, fn: (arg?: any) => void) { handlers[ev] = fn; return req; },
    destroy(err: Error) { handlers.error?.(err); },
  };
  queueMicrotask(() => {
    if (m.probe.hang) handlers.timeout?.();
    else if (m.probe.error) handlers.error?.(Object.assign(new Error(m.probe.error.message), { code: m.probe.error.code }));
    else cb({ statusCode: m.probe.status, resume() {} });
  });
  return req;
};
vi.mock("node:https", () => ({ default: { get: fakeGet } }));
vi.mock("node:http", () => ({ default: { get: fakeGet } }));
vi.mock("../../src/services/acmeDnsService.js", async (orig) => ({
  ...(await orig<object>()),
  createDnsWriter: () => ({ present: m.present, cleanup: m.cleanup }),
  waitForTxt: m.waitForTxt,
  checkChallengeAlias: m.checkChallengeAlias,
  createDnsLookup: m.createDnsLookup,
}));
vi.mock("acme-client", () => ({
  default: {
    directory: { letsencrypt: { production: "https://acme-v02.api.letsencrypt.org/directory", staging: "https://acme-staging-v02.api.letsencrypt.org/directory" } },
    crypto: {
      createPrivateKey: async () => Buffer.from("ACCOUNT-KEY"),
      createCsr: async () => [Buffer.from("CERT-KEY"), Buffer.from("CSR")],
    },
    Client: class {
      constructor(opts: unknown) { m.clientOpts.push(opts); }
      createAccount = m.createAccount;
      getAccountUrl() { return "https://ca/acct/1"; }
      auto = m.auto;
    },
  },
}));

const svc = await import("../../src/services/acmeService.js");

const DNS_CFG = (): any => svc.mergeAcmeConfig(svc.parseAcmeConfig({}), {
  email: "ops@example.com",
  names: ["*.example.com", "example.com"],
  termsAgreed: true,
  challenge: "dns-01",
  dns: { provider: "cloudflare", apiToken: "cf-token" },
});

beforeEach(() => {
  settings.clear();
  for (const f of [m.present, m.cleanup, m.waitForTxt, m.checkChallengeAlias, m.auto]) f.mockClear();
  m.createAccount.mockReset();
  m.createAccount.mockImplementation(async () => ({}));
  m.clientOpts = [];
  m.probe = { status: 200 };
  m.probeCalls = [];
});

describe("settings", () => {
  it("defaults to Let's Encrypt production and DNS-01", () => {
    const c = svc.parseAcmeConfig(undefined);
    expect(c.directoryUrl).toBe("https://acme-v02.api.letsencrypt.org/directory");
    expect(c.challenge).toBe("dns-01");
  });

  it("seals a new secret, keeps the stored one when the patch leaves it out, and drops it when the provider changes", () => {
    const first = DNS_CFG();
    expect(first.dns.apiToken).toBe("sealed:cf-token");
    const kept = svc.mergeAcmeConfig(first, { dns: { provider: "cloudflare" } as any });
    expect(kept.dns!).toMatchObject({ apiToken: "sealed:cf-token" });
    const moved = svc.mergeAcmeConfig(first, { dns: { provider: "route53", accessKeyId: "AK", hostedZoneId: "Z1" } as any });
    expect((moved.dns as any).secretAccessKey).toBe("");
  });

  it("seals the EAB HMAC and clears it with the key ID", () => {
    const c = svc.mergeAcmeConfig(svc.parseAcmeConfig({}), { eabKid: "kid", eabHmac: "hmac" });
    expect(c.eabHmac).toBe("sealed:hmac");
    expect(svc.mergeAcmeConfig(c, { eabKid: null }).eabHmac).toBeNull();
  });

  it("masks every secret", () => {
    const masked = svc.maskAcmeConfig({ ...DNS_CFG(), eabKid: "k", eabHmac: "sealed:h" });
    expect(JSON.stringify(masked)).not.toContain("cf-token");
    expect(JSON.stringify(masked)).not.toContain("sealed:");
    expect(masked).toMatchObject({ eabHmacSet: true, dns: { provider: "cloudflare", secretSet: true } });
  });

  it("looksLikeEmail: one @, a dotted domain, no whitespace, at most 254 characters", () => {
    for (const ok of ["ops@example.com", "a.b+c@sub.example.co.uk", "x@y.z"]) expect(svc.looksLikeEmail(ok)).toBe(true);
    for (const bad of ["", "ops", "@example.com", "ops@", "ops@example", "ops@.com", "ops@example.", "a@b@c.com", "ops @example.com", "ops@exa\tmple.com", `${"a".repeat(250)}@b.com`]) {
      expect(svc.looksLikeEmail(bad)).toBe(false);
    }
  });

  it("looksLikeEmail stays linear on the input that made the regex polynomial (CodeQL #149)", () => {
    const evil = "a@" + "!.".repeat(50_000) + " ";
    const t = performance.now();
    expect(svc.looksLikeEmail(evil)).toBe(false);
    expect(svc.looksLikeEmail("a@" + "!.".repeat(100) + "x")).toBe(true);
    expect(performance.now() - t).toBeLessThan(50);
  });

  it("validates what an order needs", () => {
    const ok = DNS_CFG();
    expect(() => svc.validateAcmeConfig(ok)).not.toThrow();
    expect(() => svc.validateAcmeConfig({ ...ok, email: "" })).toThrow(/contact email/);
    expect(() => svc.validateAcmeConfig({ ...ok, termsAgreed: false })).toThrow(/terms of service/);
    expect(() => svc.validateAcmeConfig({ ...ok, directoryUrl: "http://ca/dir" })).toThrow(/https/);
    expect(() => svc.validateAcmeConfig({ ...ok, names: ["bad name"] })).toThrow(/Not a certificate name/);
    expect(() => svc.validateAcmeConfig({ ...ok, challenge: "http-01" })).toThrow(/wildcard can only be validated over DNS-01/);
    expect(() => svc.validateAcmeConfig({ ...ok, dns: null })).toThrow(/needs a DNS provider/);
    expect(() => svc.validateAcmeConfig({ ...ok, eabKid: "k" })).toThrow(/both the key ID and the HMAC/);
  });

  it("ACME DNS lookups: defaults to public, and custom needs 1-4 IP addresses", () => {
    const ok = DNS_CFG();
    expect(ok).toMatchObject({ dnsLookups: "public", dnsLookupServers: [] });
    expect(() => svc.validateAcmeConfig({ ...ok, dnsLookups: "system" })).not.toThrow();
    expect(() => svc.validateAcmeConfig({ ...ok, dnsLookups: "custom", dnsLookupServers: [] })).toThrow(/1 to 4 resolver addresses/);
    expect(() => svc.validateAcmeConfig({ ...ok, dnsLookups: "custom", dnsLookupServers: ["dc01.corp"] })).toThrow(/not an IP address: dc01.corp/);
    expect(() => svc.validateAcmeConfig({ ...ok, dnsLookups: "custom", dnsLookupServers: ["10.0.0.53", "2001:db8::53"] })).not.toThrow();
    expect(svc.parseAcmeConfig({ dnsLookups: "bogus" }).dnsLookups).toBe("public");
  });

  it("lists each name's record and, with an alias, the CNAME to create", () => {
    expect(svc.challengeRecords({ ...DNS_CFG(), aliasDomain: "acme.example.net" })).toEqual([
      { name: "*.example.com", record: "example-com.acme.example.net", cname: "_acme-challenge.example.com" },
      { name: "example.com", record: "example-com.acme.example.net", cname: "_acme-challenge.example.com" },
    ]);
  });
});

describe("HTTP-01 token store", () => {
  const T = "evaGxfADs6pSRb2LAv9IZf17Dt3juxGJ-PCt92wr-oA";
  it("serves a live token and forgets a removed one", async () => {
    await svc.putHttpChallenge(T, `${T}.thumb`);
    expect(await svc.getHttpChallenge(T)).toBe(`${T}.thumb`);
    await svc.removeHttpChallenge(T);
    expect(await svc.getHttpChallenge(T)).toBeNull();
  });
  it("answers null for a malformed token without reading anything", async () => {
    expect(await svc.getHttpChallenge("../../etc/passwd")).toBeNull();
  });
  it("does not serve an expired token", async () => {
    settings.set("acmeHttpChallenges", { [T]: { keyAuthorization: "x", expiresAt: Date.now() - 1 } });
    expect(await svc.getHttpChallenge(T)).toBeNull();
  });
  it("keeps concurrent writes", async () => {
    const t2 = `${T}2`;
    await Promise.all([svc.putHttpChallenge(T, "a"), svc.putHttpChallenge(t2, "b")]);
    expect(await svc.getHttpChallenge(T)).toBe("a");
    expect(await svc.getHttpChallenge(t2)).toBe("b");
  });
});

describe("issueCertificate", () => {
  it("registers the account once, writes the alias-aware TXT record, waits for it, and cleans up", async () => {
    m.auto.mockImplementation(async (opts: any) => {
      const authz = { identifier: { value: "example.com" }, wildcard: true };
      await opts.challengeCreateFn(authz, { type: "dns-01", token: "t" }, "DIGEST_value-1");
      await opts.challengeRemoveFn(authz, { type: "dns-01", token: "t" }, "DIGEST_value-1");
      return "CERT-PEM";
    });
    const cfg = { ...DNS_CFG(), aliasDomain: "acme.example.net" };
    const r = await svc.issueCertificate(cfg);
    expect(r).toEqual({ certPem: "CERT-PEM", keyPem: "CERT-KEY" });
    expect(m.present).toHaveBeenCalledWith("example-com.acme.example.net", "DIGEST_value-1");
    expect(m.waitForTxt).toHaveBeenCalledWith("example-com.acme.example.net", "DIGEST_value-1", { lookup: { mode: "public", servers: [] } });
    expect(m.cleanup).toHaveBeenCalledWith("example-com.acme.example.net", "DIGEST_value-1");
    const autoOpts = m.auto.mock.calls[0][0];
    expect(autoOpts).toMatchObject({ challengePriority: ["dns-01"], skipChallengeVerification: true, termsOfServiceAgreed: true });
    expect(settings.get("acmeAccount")).toMatchObject({ directoryUrl: cfg.directoryUrl, accountUrl: "https://ca/acct/1", keySealed: "sealed:ACCOUNT-KEY" });

    await svc.issueCertificate(cfg);
    expect(m.clientOpts[1]).toMatchObject({ accountUrl: "https://ca/acct/1", accountKey: "ACCOUNT-KEY" });
  });

  it("serves the HTTP-01 token while the CA looks, then removes it", async () => {
    const T = "evaGxfADs6pSRb2LAv9IZf17Dt3juxGJ-PCt92wr-oA";
    m.auto.mockImplementation(async (opts: any) => {
      await opts.challengeCreateFn({ identifier: { value: "polaris.example.com" } }, { type: "http-01", token: T }, `${T}.k`);
      expect(await svc.getHttpChallenge(T)).toBe(`${T}.k`);
      await opts.challengeRemoveFn({ identifier: { value: "polaris.example.com" } }, { type: "http-01", token: T }, `${T}.k`);
      return "CERT-PEM";
    });
    await svc.issueCertificate({ ...DNS_CFG(), names: ["polaris.example.com"], challenge: "http-01" });
    expect(await svc.getHttpChallenge(T)).toBeNull();
  });

  it("passes External Account Binding opened", async () => {
    m.auto.mockResolvedValue("CERT-PEM");
    await svc.issueCertificate(svc.mergeAcmeConfig(DNS_CFG(), { eabKid: "kid-1", eabHmac: "hmac-1" }));
    expect(m.clientOpts[0]).toMatchObject({ externalAccountBinding: { kid: "kid-1", hmacKey: "hmac-1" } });
  });

  it("starts a new account when the directory changes", async () => {
    m.auto.mockResolvedValue("CERT-PEM");
    settings.set("acmeAccount", { directoryUrl: "https://old/dir", keySealed: "sealed:OLD", accountUrl: "https://old/acct" });
    await svc.issueCertificate(DNS_CFG());
    expect(m.clientOpts[0]).not.toHaveProperty("accountUrl");
    expect(m.clientOpts[0]).toMatchObject({ accountKey: "ACCOUNT-KEY" });
  });

  it("registers afresh, once, when the CA no longer knows the stored account", async () => {
    m.auto.mockResolvedValue("CERT-PEM");
    const cfg = DNS_CFG();
    settings.set("acmeAccount", { directoryUrl: cfg.directoryUrl, keySealed: "sealed:OLD", accountUrl: "https://ca/acct/gone" });
    m.createAccount.mockRejectedValueOnce(new Error("Account https://ca/acct/gone not found."));
    await svc.issueCertificate(cfg);
    expect(m.createAccount).toHaveBeenCalledTimes(2);
    expect(m.clientOpts[0]).toMatchObject({ accountUrl: "https://ca/acct/gone", accountKey: "OLD" });
    expect(m.clientOpts[1]).not.toHaveProperty("accountUrl");
    expect(m.clientOpts[1]).toMatchObject({ accountKey: "ACCOUNT-KEY" });
    expect(settings.get("acmeAccount")).toMatchObject({ accountUrl: "https://ca/acct/1", keySealed: "sealed:ACCOUNT-KEY" });
  });

  it("does not re-register on any other account error, or when no account URL was stored", async () => {
    const cfg = DNS_CFG();
    settings.set("acmeAccount", { directoryUrl: cfg.directoryUrl, keySealed: "sealed:OLD", accountUrl: "https://ca/acct/1" });
    m.createAccount.mockRejectedValueOnce(new Error("Rate limited"));
    await expect(svc.issueCertificate(cfg)).rejects.toThrow("Rate limited");
    expect(m.createAccount).toHaveBeenCalledTimes(1);

    settings.clear();
    m.createAccount.mockRejectedValueOnce(new Error("Account x not found."));
    await expect(svc.issueCertificate(cfg)).rejects.toThrow(/not found/);
    expect(m.createAccount).toHaveBeenCalledTimes(2);
  });

  it("fails at once, naming the cause, when the directory cannot be reached", async () => {
    m.probe = { error: { code: "SELF_SIGNED_CERT_IN_CHAIN", message: "self-signed certificate in certificate chain" } };
    await expect(svc.issueCertificate(DNS_CFG())).rejects.toThrow(/Cannot reach the ACME directory .*SELF_SIGNED_CERT_IN_CHAIN.*Trusted Certificate Authorities/);
    expect(m.createAccount).not.toHaveBeenCalled();
  });

  it("translates acme-client's no-response TypeError", async () => {
    m.auto.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'config')"));
    await expect(svc.issueCertificate(DNS_CFG())).rejects.toThrow(/Lost the connection to the ACME directory .* try again/);
  });
});

describe("isUnknownAccountError", () => {
  it("matches RFC 8555 accountDoesNotExist and a not-found message, nothing else", () => {
    expect(svc.isUnknownAccountError({ type: "urn:ietf:params:acme:error:accountDoesNotExist", message: "x" })).toBe(true);
    expect(svc.isUnknownAccountError(new Error("Account https://pebble:14000/my-account/55 not found."))).toBe(true);
    expect(svc.isUnknownAccountError(new Error("account does not exist"))).toBe(true);
    expect(svc.isUnknownAccountError(new Error("Order not found"))).toBe(false);
    expect(svc.isUnknownAccountError(new Error("Rate limited"))).toBe(false);
    expect(svc.isUnknownAccountError(undefined)).toBe(false);
  });
});

describe("directory probe", () => {
  it("sends a User-Agent and treats any HTTP answer but 404 as reachable", async () => {
    expect(await svc.probeAcmeDirectory("https://ca.example/dir")).toBeNull();
    expect(m.probeCalls[0].opts.headers["User-Agent"]).toBe("Polaris");
    m.probe = { status: 400 };
    expect(await svc.probeAcmeDirectory("https://ca.example/dir")).toBeNull();
    m.probe = { status: 404 };
    expect(await svc.probeAcmeDirectory("https://ca.example/dir")).toMatch(/HTTP 404/);
  });

  it("reports a socket error with its code, a timeout, and a bad URL", async () => {
    m.probe = { error: { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND ca.example" } };
    expect(await svc.probeAcmeDirectory("https://ca.example/dir")).toBe("ENOTFOUND: getaddrinfo ENOTFOUND ca.example");
    m.probe = { hang: true };
    expect(await svc.probeAcmeDirectory("https://ca.example/dir")).toBe("timed out");
    expect(await svc.probeAcmeDirectory("not a url")).toMatch(/is not a URL/);
  });

  it("directoryUnreachable drops Node's developer advice and adds an operator hint", async () => {
    const err = await svc.directoryUnreachable("https://ca/dir", async () =>
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate; if the root CA is installed locally, try running Node.js with --use-system-ca");
    expect(err!.message).toBe("Cannot reach the ACME directory https://ca/dir: UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate. "
      + "Polaris does not trust the CA's TLS certificate. For a private CA, add its CA certificate under Trusted Certificate Authorities on this tab.");
    expect(await svc.directoryUnreachable("https://ca/dir", async () => null)).toBeNull();
    expect((await svc.directoryUnreachable("https://ca/dir", async () => "ECONNREFUSED: connect ECONNREFUSED"))!.message).toMatch(/Nothing answers/);
  });

  it("explainAcmeError passes other errors through and probes only on the no-response shape", async () => {
    const probe = vi.fn(async () => "ENOTFOUND: x");
    const plain = new Error("urn:ietf:params:acme:error:rejectedIdentifier");
    expect(await svc.explainAcmeError(plain, "https://ca/dir", probe)).toBe(plain);
    expect(probe).not.toHaveBeenCalled();
    const e = await svc.explainAcmeError(new TypeError("Cannot read properties of undefined (reading 'config')"), "https://ca/dir", probe);
    expect(e.message).toMatch(/Cannot reach the ACME directory https:\/\/ca\/dir: ENOTFOUND: x\. The directory's host name does not resolve/);
    expect((await svc.explainAcmeError({ isAxiosError: true }, "https://ca/dir", async () => null)).message).toMatch(/Lost the connection/);
  });
});

describe("testAcmeSetup", () => {
  it("reports a settings problem without calling the CA", async () => {
    const r = await svc.testAcmeSetup({ ...DNS_CFG(), email: "" });
    expect(r.ok).toBe(false);
    expect(r.steps[0].step).toBe("settings");
    expect(m.createAccount).not.toHaveBeenCalled();
  });

  it("DNS-01 with an alias: checks the CNAME, then writes, sees and removes one record per distinct target", async () => {
    const r = await svc.testAcmeSetup({ ...DNS_CFG(), aliasDomain: "acme.example.net" });
    expect(r.ok).toBe(true);
    expect(m.checkChallengeAlias).toHaveBeenCalledTimes(2);
    expect(m.present).toHaveBeenCalledTimes(1); // apex and wildcard share example-com.acme.example.net
    expect(m.cleanup).toHaveBeenCalledTimes(1);
  });

  it("checks the alias and the record through the chosen ACME DNS lookups", async () => {
    await svc.testAcmeSetup({ ...DNS_CFG(), names: ["example.com"], aliasDomain: "acme.example.net", dnsLookups: "custom", dnsLookupServers: ["10.0.0.53"] });
    const lookup = { mode: "custom", servers: ["10.0.0.53"] };
    expect(m.checkChallengeAlias).toHaveBeenCalledWith("example.com", "example-com.acme.example.net", lookup);
    expect(m.waitForTxt).toHaveBeenCalledWith("example-com.acme.example.net", expect.any(String), { timeoutMs: 120_000, lookup });
  });

  it("stops a name at a failed alias check", async () => {
    m.checkChallengeAlias.mockResolvedValueOnce({ ok: false, found: null, message: "has no CNAME" });
    const r = await svc.testAcmeSetup({ ...DNS_CFG(), names: ["example.com"], aliasDomain: "acme.example.net" });
    expect(r.ok).toBe(false);
    expect(m.present).not.toHaveBeenCalled();
  });

  it("HTTP-01: fetches a throwaway token over each name's http:// address", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      const token = url.split("/").pop()!;
      return new Response((await svc.getHttpChallenge(token)) ?? "", { status: 200 });
    });
    const r = await svc.testAcmeSetup({ ...DNS_CFG(), names: ["polaris.example.com"], challenge: "http-01" }, { fetchFn: fetchFn as any });
    expect(r.ok).toBe(true);
    expect(fetchFn.mock.calls[0][0]).toMatch(/^http:\/\/polaris\.example\.com\/\.well-known\/acme-challenge\/[A-Za-z0-9_-]+$/);
    expect(Object.keys((settings.get("acmeHttpChallenges") as object) ?? {})).toHaveLength(0);
  });

  it("HTTP-01: says port 80 must reach Polaris when it does not", async () => {
    const fetchFn = vi.fn(async () => new Response("nope", { status: 404 }));
    const r = await svc.testAcmeSetup({ ...DNS_CFG(), names: ["polaris.example.com"], challenge: "http-01" }, { fetchFn: fetchFn as any });
    expect(r.ok).toBe(false);
    expect(r.steps.at(-1)!.message).toMatch(/port 80/);
  });

  it("HTTP-01: without an injected fetch, goes through the rule 110 guard (CodeQL #151)", async () => {
    m.guardedFetch.mockClear();
    const r = await svc.testAcmeSetup({ ...DNS_CFG(), names: ["polaris.example.com"], challenge: "http-01" });
    expect(m.guardedFetch).toHaveBeenCalledTimes(1);
    expect((m.guardedFetch.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: "manual" });
    expect(r.ok).toBe(false);
  });
});
