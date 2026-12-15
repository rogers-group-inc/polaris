/**
 * acmeDnsService (rule 222): challenge names and the CNAME alias, the four
 * providers against a mocked fetch / nsupdate, input refusals, the alias
 * check and the authoritative propagation wait.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";

vi.mock("../../src/utils/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const dnsSvc = await import("../../src/services/acmeDnsService.js");
const {
  challengeRecordName, aliasTarget, txtRecordFor, route53ChangeXml, nsupdateScript,
  createDnsWriter, checkChallengeAlias, waitForTxt, createDnsLookup,
} = dnsSvc;

const V1 = "gfj9Xq-Mb7Twb1pQ2JbRGcsB5b0RHmWw6Bv6mEJnvmc";
const V2 = "LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0";

type Call = { url: string; method: string; body?: string; headers: Record<string, string> };
let calls: Call[];
let respond: (c: Call) => { status: number; body: unknown };

beforeEach(() => {
  calls = [];
  respond = () => ({ status: 200, body: { success: true, result: [] } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const c: Call = { url, method: init.method ?? "GET", body: init.body as string | undefined, headers: (init.headers ?? {}) as Record<string, string> };
    calls.push(c);
    const r = respond(c);
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("challenge names and the alias", () => {
  it("validates a wildcard at its base name", () => {
    expect(challengeRecordName("*.Example.com")).toBe("_acme-challenge.example.com");
    expect(challengeRecordName("polaris.example.com")).toBe("_acme-challenge.polaris.example.com");
  });
  it("derives the alias target from the name, dots as hyphens", () => {
    expect(aliasTarget("polaris.example.com", "acme.example.net")).toBe("polaris-example-com.acme.example.net");
    expect(aliasTarget("*.example.com", ".acme.example.net.")).toBe("example-com.acme.example.net");
  });
  it("prefers a per-name override", () => {
    expect(aliasTarget("polaris.example.com", "acme.example.net", { "polaris.example.com": "custom.acme.example.net." })).toBe("custom.acme.example.net");
  });
  it("writes at the alias target only when an alias is set", () => {
    expect(txtRecordFor("polaris.example.com", null)).toBe("_acme-challenge.polaris.example.com");
    expect(txtRecordFor("polaris.example.com", { domain: "acme.example.net", overrides: {} })).toBe("polaris-example-com.acme.example.net");
  });
});

describe("input refusals (before any provider is called)", () => {
  const w = () => createDnsWriter({ provider: "cloudflare", apiToken: "t" });
  it("refuses a value that is not an ACME digest", async () => {
    await expect(w().present("_acme-challenge.example.com", 'x" ; rm -rf /')).rejects.toMatchObject({ httpStatus: 400 });
    expect(calls).toHaveLength(0);
  });
  it("refuses a record name that is not a DNS name", async () => {
    await expect(w().present("example.com\nupdate delete example.com", V1)).rejects.toMatchObject({ httpStatus: 400 });
  });
});

describe("cloudflare", () => {
  it("finds the zone by walking up the labels, adds the record, and deletes it by content", async () => {
    respond = (c) => {
      if (c.url.includes("/zones?name=_acme-challenge.polaris.example.com") || c.url.includes("/zones?name=polaris.example.com")) return { status: 200, body: { result: [] } };
      if (c.url.includes("/zones?name=example.com")) return { status: 200, body: { result: [{ id: "Z1" }] } };
      if (c.method === "GET" && c.url.includes("/dns_records?")) return { status: 200, body: { result: [{ id: "R1" }] } };
      return { status: 200, body: { success: true } };
    };
    const w = createDnsWriter({ provider: "cloudflare", apiToken: "tok" });
    await w.present("_acme-challenge.polaris.example.com", V1);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("https://api.cloudflare.com/client/v4/zones/Z1/dns_records");
    expect(JSON.parse(post.body!)).toEqual({ type: "TXT", name: "_acme-challenge.polaris.example.com", content: V1, ttl: 60 });
    expect(post.headers.authorization).toBe("Bearer tok");
    await w.cleanup("_acme-challenge.polaris.example.com", V1);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: "https://api.cloudflare.com/client/v4/zones/Z1/dns_records/R1" });
  });

  it("says plainly when the token sees no zone", async () => {
    respond = () => ({ status: 200, body: { result: [] } });
    await expect(createDnsWriter({ provider: "cloudflare", apiToken: "t" }).present("_acme-challenge.example.com", V1))
      .rejects.toThrow(/no zone this token can see/);
  });
});

describe("azure", () => {
  const cfg = { provider: "azure" as const, tenantId: "ten", clientId: "cid", clientSecret: "sec", subscriptionId: "sub", resourceGroup: "rg", zone: "example.com" };
  beforeEach(() => {
    respond = (c) => c.url.startsWith("https://login.microsoftonline.com/") ? { status: 200, body: { access_token: "AT", expires_in: 3600 } } : { status: 200, body: {} };
  });

  it("keeps both values when apex and wildcard share a record, and deletes the set once empty", async () => {
    const w = createDnsWriter(cfg);
    await Promise.all([w.present("_acme-challenge.example.com", V1), w.present("_acme-challenge.example.com", V2)]);
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts.at(-1)!.url).toContain("/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Network/dnsZones/example.com/TXT/_acme-challenge?api-version=2018-05-01");
    expect(JSON.parse(puts.at(-1)!.body!).properties.TXTRecords).toEqual([{ value: [V1] }, { value: [V2] }]);
    expect(puts.at(-1)!.headers.authorization).toBe("Bearer AT");
    // One token for the whole issuance.
    expect(calls.filter((c) => c.url.startsWith("https://login.microsoftonline.com/"))).toHaveLength(1);

    await w.cleanup("_acme-challenge.example.com", V1);
    expect(JSON.parse(calls.at(-1)!.body!).properties.TXTRecords).toEqual([{ value: [V2] }]);
    await w.cleanup("_acme-challenge.example.com", V2);
    expect(calls.at(-1)!.method).toBe("DELETE");
  });

  it("refuses a record outside the configured zone", async () => {
    await expect(createDnsWriter(cfg).present("_acme-challenge.other.com", V1)).rejects.toThrow(/not in the zone example.com/);
  });
});

describe("route53", () => {
  const cfg = { provider: "route53" as const, accessKeyId: "AKID", secretAccessKey: "SK", hostedZoneId: "/hostedzone/Z0123ABC" };

  it("builds a quoted ChangeResourceRecordSets body", () => {
    const xml = route53ChangeXml("UPSERT", "_acme-challenge.example.com", [V1]);
    expect(xml).toContain("<Action>UPSERT</Action>");
    expect(xml).toContain("<Name>_acme-challenge.example.com.</Name>");
    expect(xml).toContain(`<Value>&quot;${V1}&quot;</Value>`);
  });

  it("signs, upserts the value set, and deletes the exact set last", async () => {
    const w = createDnsWriter(cfg);
    await w.present("_acme-challenge.example.com", V1);
    await w.present("_acme-challenge.example.com", V2);
    expect(calls[0].url).toBe("https://route53.amazonaws.com/2013-04-01/hostedzone/Z0123ABC/rrset/");
    expect(calls[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/route53\/aws4_request/);
    expect(calls[1].body).toContain(V1);
    expect(calls[1].body).toContain(V2);
    await w.cleanup("_acme-challenge.example.com", V1);
    expect(calls[2].body).toContain("<Action>UPSERT</Action>");
    expect(calls[2].body).not.toContain(V1);
    await w.cleanup("_acme-challenge.example.com", V2);
    expect(calls[3].body).toContain("<Action>DELETE</Action>");
    expect(calls[3].body).toContain(V2);
  });

  it("refuses a malformed zone ID", () => {
    expect(() => createDnsWriter({ ...cfg, hostedZoneId: "Z1;rm" })).toThrow(/hosted zone ID/);
  });

  it("names the provider's answer on a failure", async () => {
    respond = () => ({ status: 403, body: "<Error><Code>AccessDenied</Code></Error>" });
    await expect(createDnsWriter(cfg).present("_acme-challenge.example.com", V1)).rejects.toThrow(/Route 53 answered HTTP 403: .*AccessDenied/);
  });
});

describe("rfc2136", () => {
  const cfg = { provider: "rfc2136" as const, server: "ns1.example.com", port: 53, keyName: "acme-key", keyAlgorithm: "hmac-sha256" as const, keySecret: "c2VjcmV0c2VjcmV0", zone: "example.com" };

  it("builds the nsupdate script", () => {
    expect(nsupdateScript(cfg, "add", "_acme-challenge.example.com", V1)).toBe(
      `server ns1.example.com 53\nzone example.com\nupdate add _acme-challenge.example.com. 60 IN TXT "${V1}"\nsend\n`);
    expect(nsupdateScript({ ...cfg, zone: null }, "delete", "_acme-challenge.example.com", V1)).toBe(
      `server ns1.example.com 53\nupdate delete _acme-challenge.example.com. TXT "${V1}"\nsend\n`);
  });

  it("passes the TSIG key in a private file, never on the command line, and removes it", async () => {
    let seen: { keyFile: string; content: string; mode: number; script: string } | null = null;
    const runner = vi.fn(async (keyFile: string, script: string) => {
      seen = { keyFile, content: readFileSync(keyFile, "utf8"), mode: statSync(keyFile).mode & 0o777, script };
      return { code: 0, output: "" };
    });
    await createDnsWriter(cfg, { nsupdate: runner }).present("_acme-challenge.example.com", V1);
    expect(seen!.content).toContain('key "acme-key"');
    expect(seen!.content).toContain('secret "c2VjcmV0c2VjcmV0"');
    expect(seen!.script).not.toContain("c2VjcmV0c2VjcmV0");
    if (process.platform !== "win32") expect(seen!.mode).toBe(0o600);
    expect(existsSync(seen!.keyFile)).toBe(false);
  });

  it("says how to install nsupdate when it is missing", async () => {
    const runner = async () => ({ code: -1, output: "spawn nsupdate ENOENT" });
    await expect(createDnsWriter(cfg, { nsupdate: runner }).present("_acme-challenge.example.com", V1)).rejects.toThrow(/bind-utils/);
  });

  it("refuses settings that could break out of the script or key file", () => {
    expect(() => createDnsWriter({ ...cfg, server: "ns1;\nsend" })).toThrow(/server/);
    expect(() => createDnsWriter({ ...cfg, keyName: 'k"; };' })).toThrow(/key name/);
    expect(() => createDnsWriter({ ...cfg, keySecret: 'abc"; };' })).toThrow(/base64/);
  });
});

describe("checkChallengeAlias", () => {
  const lookup = (cname: string[] | Error) => ({
    cname: async () => { if (cname instanceof Error) throw cname; return cname; },
    ns: async () => [], a: async () => [], txtAt: async () => [],
  });
  it("passes when the CNAME points at the target", async () => {
    const r = await checkChallengeAlias("polaris.example.com", "polaris-example-com.acme.example.net", lookup(["Polaris-Example-Com.acme.example.net."]));
    expect(r.ok).toBe(true);
  });
  it("names the record to create when there is none", async () => {
    const r = await checkChallengeAlias("polaris.example.com", "polaris-example-com.acme.example.net", lookup(Object.assign(new Error("x"), { code: "ENODATA" })));
    expect(r).toMatchObject({ ok: false, found: null });
    expect(r.message).toBe("_acme-challenge.polaris.example.com has no CNAME. Create: _acme-challenge.polaris.example.com  CNAME  polaris-example-com.acme.example.net");
  });
  it("names where it points instead", async () => {
    const r = await checkChallengeAlias("polaris.example.com", "polaris-example-com.acme.example.net", lookup(["elsewhere.example.org"]));
    expect(r.message).toMatch(/points to elsewhere.example.org/);
  });
});

describe("waitForTxt", () => {
  it("asks the zone's authoritative servers until the value appears", async () => {
    let asks = 0;
    const lookup = {
      cname: async () => [],
      ns: async (z: string) => (z === "example.com" ? ["ns1.example.com"] : []),
      a: async () => ["192.0.2.53"],
      txtAt: vi.fn(async (servers: string[]) => { expect(servers).toEqual(["192.0.2.53"]); return ++asks >= 3 ? [V1] : []; }),
    };
    await waitForTxt("_acme-challenge.polaris.example.com", V1, { lookup, sleep: async () => {}, intervalMs: 1 });
    expect(lookup.txtAt).toHaveBeenCalledTimes(3);
  });

  it("times out naming the record", async () => {
    const lookup = { cname: async () => [], ns: async () => ["ns1"], a: async () => ["192.0.2.53"], txtAt: async () => [] };
    await expect(waitForTxt("_acme-challenge.example.com", V1, { lookup, sleep: async () => {}, timeoutMs: 0 }))
      .rejects.toThrow(/did not appear on its authoritative servers/);
  });

  it("waits a fixed time when the authoritative servers are found but never answer from here", async () => {
    const sleep = vi.fn(async () => {});
    const lookup = {
      cname: async () => [], ns: async () => ["ns1"], a: async () => ["192.0.2.53"],
      txtAt: vi.fn(async () => { throw Object.assign(new Error("queryTxt ETIMEOUT"), { code: "ETIMEOUT" }); }),
    };
    await waitForTxt("_acme-challenge.example.com", V1, { lookup, sleep, intervalMs: 1, fallbackMs: 999 });
    expect(lookup.txtAt).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenLastCalledWith(999);
  });

  it("keeps polling while the servers answer 'no such record'", async () => {
    let asks = 0;
    const lookup = {
      cname: async () => [], ns: async () => ["ns1"], a: async () => ["192.0.2.53"],
      txtAt: async () => { if (++asks < 5) throw Object.assign(new Error("ENODATA"), { code: "ENODATA" }); return [V1]; },
    };
    await waitForTxt("_acme-challenge.example.com", V1, { lookup, sleep: async () => {}, intervalMs: 1 });
    expect(asks).toBe(5);
  });

  it("waits a fixed time when no authoritative server can be reached", async () => {
    const sleep = vi.fn(async () => {});
    const lookup = { cname: async () => [], ns: async () => { throw new Error("blocked"); }, a: async () => [], txtAt: async () => [] };
    await waitForTxt("_acme-challenge.example.com", V1, { lookup, sleep, fallbackMs: 1234 });
    expect(sleep).toHaveBeenCalledWith(1234);
  });
});

describe("createDnsLookup (ACME DNS lookups)", () => {
  // A fake resolver factory: records which servers each lookup went to.
  function fakeFactory(behaviour: (servers: string[] | undefined) => string[] | Error) {
    const used: Array<string[] | undefined> = [];
    const factory = (servers?: string[]) => {
      used.push(servers);
      const answer = async () => { const r = behaviour(servers); if (r instanceof Error) throw r; return r; };
      return { resolveCname: answer, resolveNs: answer, resolve4: answer, resolveTxt: async () => [["a", "b"]] } as any;
    };
    return { factory, used };
  }
  const timeout = () => Object.assign(new Error("ETIMEOUT"), { code: "ETIMEOUT" });

  it("public: 1.1.1.1 / 8.8.8.8 first", async () => {
    const f = fakeFactory(() => ["x.example.net"]);
    expect(await createDnsLookup("public", [], f.factory).cname("_acme-challenge.example.com")).toEqual(["x.example.net"]);
    expect(f.used).toEqual([["1.1.1.1", "8.8.8.8"]]);
  });

  it("public: this server's resolver when the public ones cannot be reached", async () => {
    const f = fakeFactory((s) => (s ? timeout() : ["x.example.net"]));
    expect(await createDnsLookup("public", [], f.factory).ns("example.com")).toEqual(["x.example.net"]);
    expect(f.used).toEqual([["1.1.1.1", "8.8.8.8"], undefined]);
  });

  it("public: a 'no such record' answer is final, not retried on this server's resolver", async () => {
    const f = fakeFactory(() => Object.assign(new Error("ENODATA"), { code: "ENODATA" }));
    await expect(createDnsLookup("public", [], f.factory).cname("_acme-challenge.example.com")).rejects.toMatchObject({ code: "ENODATA" });
    expect(f.used).toHaveLength(1);
  });

  it("system: this server's resolver only", async () => {
    const f = fakeFactory(() => ["ns1.example.com"]);
    await createDnsLookup("system", [], f.factory).ns("example.com");
    expect(f.used).toEqual([undefined]);
  });

  it("custom: the operator's resolvers only", async () => {
    const f = fakeFactory(() => ["ns1.example.com"]);
    await createDnsLookup("custom", ["10.0.0.53", "10.0.1.53"], f.factory).ns("example.com");
    expect(f.used).toEqual([["10.0.0.53", "10.0.1.53"]]);
  });

  it("asks the authoritative servers directly for the TXT record, whatever the mode", async () => {
    const f = fakeFactory(() => []);
    expect(await createDnsLookup("system", [], f.factory).txtAt(["192.0.2.53"], "_acme-challenge.example.com")).toEqual(["ab"]);
    expect(f.used).toEqual([["192.0.2.53"]]);
  });
});
