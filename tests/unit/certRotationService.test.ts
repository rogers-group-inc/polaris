/**
 * certRotationService — the automatic certificate rotation engine (rule 222):
 * threshold maths, name coverage, and the folder-sourced schedule
 * arrival → staged → rolledOver → idle, against an in-memory Setting table.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const settings = new Map<string, unknown>();
vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: vi.fn(async ({ where }: any) => (settings.has(where.key) ? { key: where.key, value: settings.get(where.key) } : null)),
      upsert: vi.fn(async ({ where, update }: any) => { settings.set(where.key, JSON.parse(JSON.stringify(update.value))); return {}; }),
    },
  },
}));

// The "certificate" text is a JSON blob the mocked preflight reads back, so a
// test states the fingerprint / names / expiry it wants without real X.509.
const preflight = vi.fn((certPem: string, _keyPem: string) => {
  let c: any;
  try { c = JSON.parse(certPem); } catch { const e: any = new Error("Cert PEM does not parse"); e.httpStatus = 400; throw e; }
  return { newFingerprint: c.fp, newCn: c.cn ?? null, newDnsSans: c.sans ?? [], newExpiresAt: c.notAfter, currentFingerprint: null };
});
const installServerCert = vi.fn(async () => ({ ok: true, wrapperOutput: "", method: "wrapper" as const }));
const applyProxyConfig = vi.fn(async () => ({ ok: true, hash: "h", wrapperOutput: "" }));
vi.mock("../../src/services/nginxApplyService.js", () => ({
  preflightCertRotation: (c: string, k: string) => preflight(c, k),
  installServerCert: (...a: unknown[]) => installServerCert(...(a as [])),
  serverCertInstallMethod: () => "wrapper",
  applyProxyConfig: (...a: unknown[]) => applyProxyConfig(...(a as [])),
}));
// The live nginx file the HTTP-01 sync reads; every other path is the real fs.
const liveNginx: { text: string | null } = { text: null };
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    readFileSync: ((p: unknown, ...rest: unknown[]) => {
      if (p === "/etc/nginx/conf.d/polaris.conf") {
        if (liveNginx.text === null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return liveNginx.text;
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof real.readFileSync,
  };
});
const wrapper = { available: false };
vi.mock("../../src/services/privilegedSysadmin.js", () => ({ isWrapperAvailable: () => wrapper.available }));

const live = { fp: "sha256:old", notAfter: "2027-02-15T00:00:00.000Z", sans: ["*.example.com"] };
vi.mock("../../src/services/certInfo.js", () => ({
  getServerCertFingerprint: () => live.fp,
  getServerCertExpiry: () => live.notAfter,
  getServerCertHostnames: () => ({ cn: null, dnsSans: live.sans, ipSans: [] }),
  invalidateCache: () => {},
}));

const stageCertPin = vi.fn(async () => ({}));
const retireCertPin = vi.fn(async () => ({}));
vi.mock("../../src/services/agentCertPinService.js", () => ({
  stageCertPin: (...a: unknown[]) => stageCertPin(...(a as [])),
  retireCertPin: (...a: unknown[]) => retireCertPin(...(a as [])),
  getCertPinSummary: async () => ({ totalActiveAgents: 10, reportingAgents: 8, pins: [{ pin: "sha256:new", canonical: 0, staged: 10, reported: 8 }] }),
}));

const logEvent = vi.fn(async (..._args: any[]) => {});
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent: (...a: unknown[]) => logEvent(...(a as [])) }));
vi.mock("../../src/utils/advisoryLock.js", () => ({ withTryAdvisoryLock: async (_c: number, _o: number, fn: () => Promise<unknown>) => fn() }));
vi.mock("../../src/utils/proxyMode.js", () => ({ isProxyMode: () => true, proxyCertPath: () => "/etc/polaris-nginx/cert.pem" }));

const issueCertificate = vi.fn();
vi.mock("../../src/services/acmeService.js", async (orig) => ({
  ...(await orig<object>()),
  issueCertificate: (...a: unknown[]) => issueCertificate(...a),
  validateAcmeConfig: () => {},
}));

const svc = await import("../../src/services/certRotationService.js");
const { AppError } = await import("../../src/utils/errors.js");
const { invalidateProxyConfigCache } = await import("../../src/services/proxyConfigService.js");

const NEW_CERT = JSON.stringify({ fp: "sha256:new", sans: ["*.example.com"], notAfter: "2027-04-01T00:00:00.000Z" });

let dir: string;
function drop(cert = NEW_CERT, key = "KEY", ageMs = 10 * 60 * 1000, now = new Date("2027-02-01T00:00:00Z")): void {
  writeFileSync(join(dir, "cert.pem"), cert);
  writeFileSync(join(dir, "key.pem"), key);
  const t = (now.getTime() - ageMs) / 1000;
  utimesSync(join(dir, "cert.pem"), t, t);
  utimesSync(join(dir, "key.pem"), t, t);
}
function state(): any { return settings.get("certRenewalState"); }
function actions(): string[] { return logEvent.mock.calls.map((c: any) => c[0].action); }

beforeEach(async () => {
  settings.clear();
  vi.clearAllMocks();
  svc.__resetCertRotationForTests();
  live.fp = "sha256:old";
  live.notAfter = "2027-02-15T00:00:00.000Z";
  dir = mkdtempSync(join(tmpdir(), "cert-import-"));
  settings.set("certRenewal", { source: "folder", renewalThresholdDays: 14, rolloverThresholdDays: 7, folderPath: dir });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("validateCertRenewalConfig", () => {
  // The folder source never reads `acme`; the cast keeps the fixture to the fields under test.
  const base = { source: "folder" as const, renewalThresholdDays: 14, rolloverThresholdDays: 7, folderPath: null as string | null } as unknown as import("../../src/services/certRotationService.js").CertRenewalConfig;
  it("accepts the defaults", () => expect(() => svc.validateCertRenewalConfig(base)).not.toThrow());
  it("refuses a rollover not below the renewal threshold, naming both", () => {
    expect(() => svc.validateCertRenewalConfig({ ...base, rolloverThresholdDays: 14 })).toThrow(/Rollover Threshold \(14 days\).*Renewal Threshold \(14 days\)/);
  });
  it("refuses out-of-range values", () => {
    expect(() => svc.validateCertRenewalConfig({ ...base, renewalThresholdDays: 61 })).toThrow(/2–60/);
    expect(() => svc.validateCertRenewalConfig({ ...base, rolloverThresholdDays: 0 })).toThrow(/1–59/);
  });
  it("refuses a relative folder", () => {
    expect(() => svc.validateCertRenewalConfig({ ...base, folderPath: "certs" })).toThrow(/absolute/);
  });
});

describe("computeRolloverAt", () => {
  const now = new Date("2027-02-01T00:00:00Z");
  it("is the rollover threshold before the live expiry", () => {
    expect(svc.computeRolloverAt(new Date("2027-02-15T00:00:00Z"), 7, now)).toEqual({ at: new Date("2027-02-08T00:00:00Z"), late: false });
  });
  it("is now, late, once that moment has passed", () => {
    expect(svc.computeRolloverAt(new Date("2027-02-05T00:00:00Z"), 7, now)).toEqual({ at: now, late: true });
  });
  it("is now, late, when the live expiry is unknown", () => {
    expect(svc.computeRolloverAt(null, 7, now)).toEqual({ at: now, late: true });
  });
});

describe("name coverage", () => {
  it("a wildcard covers exactly one label", () => {
    expect(svc.certNameCovers("*.example.com", "polaris.example.com")).toBe(true);
    expect(svc.certNameCovers("*.example.com", "a.b.example.com")).toBe(false);
    expect(svc.certNameCovers("*.example.com", "example.com")).toBe(false);
    expect(svc.certNameCovers("Polaris.Example.com", "polaris.example.com")).toBe(true);
  });
  it("lists the required names left uncovered", () => {
    expect(svc.uncoveredNames(["*.example.com"], ["*.example.com", "polaris.other.com"])).toEqual(["polaris.other.com"]);
  });
});

describe("folder source: the whole schedule", () => {
  it("stages a dropped certificate, rolls over at the threshold, retires the old pin at old expiry", async () => {
    drop();
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));

    expect(stageCertPin).toHaveBeenCalledWith("sha256:new", "system");
    expect(state().phase).toBe("staged");
    expect(state().rolloverAt).toBe("2027-02-08T00:00:00.000Z");
    expect(state().pending.keySealed).toBeTruthy();
    expect(existsSync(join(dir, "cert.pem"))).toBe(false);
    expect(existsSync(join(dir, "key.pem"))).toBe(false);
    expect(installServerCert).not.toHaveBeenCalled();
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    expect(status).toMatchObject({ phase: "staged", pending: { fingerprint: "sha256:new", rolloverAt: "2027-02-08T00:00:00.000Z", agentsReported: 8, agentsTotal: 10 } });
    expect(JSON.stringify(status)).not.toContain("KEY");

    // A day before the threshold: nothing moves.
    await svc.runCertRenewalTick(new Date("2027-02-07T00:00:00Z"));
    expect(state().phase).toBe("staged");

    // At the threshold: live, installed on this node.
    await svc.runCertRenewalTick(new Date("2027-02-08T00:00:00Z"));
    expect(state().phase).toBe("rolledOver");
    expect(state().current.fingerprint).toBe("sha256:new");
    expect(state().previous).toEqual({ fingerprint: "sha256:old", notAfter: "2027-02-15T00:00:00.000Z" });
    expect(installServerCert).toHaveBeenCalledWith(NEW_CERT, "KEY");
    live.fp = "sha256:new";

    // Old certificate still valid: its pin stays.
    await svc.runCertRenewalTick(new Date("2027-02-14T00:00:00Z"));
    expect(retireCertPin).not.toHaveBeenCalled();

    // Old certificate expired: pin retired, agents that missed it marked.
    await svc.runCertRenewalTick(new Date("2027-02-15T00:00:00Z"));
    expect(retireCertPin).toHaveBeenCalledWith("sha256:old", "system", {
      rollover: { liveAt: new Date("2027-02-08T00:00:00Z"), livePin: "sha256:new" },
    });
    expect(state().phase).toBe("idle");
    expect(state().previous).toBeNull();
    expect(actions()).toEqual(expect.arrayContaining(["cert_renewal.staged", "cert_renewal.rolled_over", "cert_renewal.installed"]));
  });

  it("rolls over at once, with a warning, when the file arrives after the rollover threshold", async () => {
    drop(NEW_CERT, "KEY", 10 * 60 * 1000, new Date("2027-02-10T00:00:00Z"));
    await svc.runCertRenewalTick(new Date("2027-02-10T00:00:00Z"));
    const staged = logEvent.mock.calls.find((c: any) => c[0].action === "cert_renewal.staged")![0] as any;
    expect(staged.level).toBe("warning");
    expect(state().phase).toBe("rolledOver");
  });

  it("removes a duplicate without staging it again", async () => {
    drop(JSON.stringify({ fp: "sha256:old", sans: ["*.example.com"], notAfter: "2027-02-15T00:00:00.000Z" }));
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(stageCertPin).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "cert.pem"))).toBe(false);
  });

  it("rejects a settled certificate that does not cover the live names: cert kept as rejected-*, key deleted", async () => {
    drop(JSON.stringify({ fp: "sha256:other", sans: ["*.other.com"], notAfter: "2027-04-01T00:00:00.000Z" }));
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(stageCertPin).not.toHaveBeenCalled();
    const files = readdirSync(dir);
    expect(files.some((f) => /^rejected-.*-cert\.pem$/.test(f))).toBe(true);
    expect(files).not.toContain("key.pem");
    expect(state().lastError.message).toMatch(/does not cover \*\.example\.com/);
    expect(actions()).toContain("cert_renewal.import_rejected");
  });

  it("leaves a freshly written file that does not parse (still copying)", async () => {
    drop("half a cert", "KEY", 5_000);
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(existsSync(join(dir, "cert.pem"))).toBe(true);
    expect(existsSync(join(dir, "key.pem"))).toBe(true);
    expect(actions()).not.toContain("cert_renewal.import_rejected");
  });

  it("refuses a certificate that expires no later than the live one", async () => {
    drop(JSON.stringify({ fp: "sha256:older", sans: ["*.example.com"], notAfter: "2027-02-10T00:00:00.000Z" }));
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(stageCertPin).not.toHaveBeenCalled();
    expect(state().lastError.message).toMatch(/no later than the live one/);
  });

  it("keeps files while the previous change is still finishing", async () => {
    settings.set("certRenewalState", {
      phase: "rolledOver", pending: null, replaces: null, rolloverAt: null, liveAt: "2027-02-08T00:00:00.000Z",
      current: { certPem: NEW_CERT, keySealed: "KEY", fingerprint: "sha256:new", cn: null, dnsSans: ["*.example.com"], notAfter: "2027-04-01T00:00:00.000Z", source: "folder", receivedAt: "x" },
      previous: { fingerprint: "sha256:old", notAfter: "2027-02-15T00:00:00.000Z" }, lastError: null, overdueWarnedFor: null,
    });
    live.fp = "sha256:new";
    drop(JSON.stringify({ fp: "sha256:third", sans: ["*.example.com"], notAfter: "2027-05-01T00:00:00.000Z" }));
    await svc.runCertRenewalTick(new Date("2027-02-10T00:00:00Z"));
    expect(existsSync(join(dir, "cert.pem"))).toBe(true);
    expect(state().lastError.message).toMatch(/still finishing/);
  });

  it("replaces a pending certificate that never went live, retiring its pin", async () => {
    drop();
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    drop(JSON.stringify({ fp: "sha256:newer", sans: ["*.example.com"], notAfter: "2027-04-02T00:00:00.000Z" }), "KEY2", 10 * 60 * 1000, new Date("2027-02-02T00:00:00Z"));
    await svc.runCertRenewalTick(new Date("2027-02-02T00:00:00Z"));
    expect(stageCertPin).toHaveBeenLastCalledWith("sha256:newer", "system");
    expect(retireCertPin).toHaveBeenCalledWith("sha256:new", "system");
    expect(state().pending.fingerprint).toBe("sha256:newer");
    expect(state().rolloverAt).toBe("2027-02-08T00:00:00.000Z");
  });

  it("warns once when nothing has arrived by the renewal threshold", async () => {
    await svc.runCertRenewalTick(new Date("2027-02-02T00:00:00Z")); // 13 days left
    await svc.runCertRenewalTick(new Date("2027-02-03T00:00:00Z"));
    expect(actions().filter((a) => a === "cert_renewal.overdue")).toHaveLength(1);
  });

  it("a changed Rollover Threshold moves a staged change's go-live", async () => {
    drop();
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(state().rolloverAt).toBe("2027-02-08T00:00:00.000Z");

    settings.set("certRenewal", { ...(settings.get("certRenewal") as object), rolloverThresholdDays: 3 });
    svc.__resetCertRotationForTests(); // the config is cached 30 s
    await svc.runCertRenewalTick(new Date("2027-02-02T00:00:00Z"));
    expect(state().phase).toBe("staged");
    expect(state().rolloverAt).toBe("2027-02-12T00:00:00.000Z");
    const ev = logEvent.mock.calls.find((c: any) => c[0].action === "cert_renewal.rescheduled")![0] as any;
    expect(ev).toMatchObject({ level: "info", details: { before: "2027-02-08T00:00:00.000Z", rolloverAt: "2027-02-12T00:00:00.000Z", rolloverThresholdDays: 3 } });

    // The same threshold again: nothing to log.
    logEvent.mockClear();
    await svc.runCertRenewalTick(new Date("2027-02-03T00:00:00Z"));
    expect(actions()).not.toContain("cert_renewal.rescheduled");
  });

  it("a threshold whose moment has passed rolls the staged change over at once, with a warning", async () => {
    drop();
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    settings.set("certRenewal", { ...(settings.get("certRenewal") as object), rolloverThresholdDays: 10 });
    svc.__resetCertRotationForTests(); // the config is cached 30 s
    await svc.runCertRenewalTick(new Date("2027-02-06T00:00:00Z"));
    const ev = logEvent.mock.calls.find((c: any) => c[0].action === "cert_renewal.rescheduled")![0] as any;
    expect(ev.level).toBe("warning");
    expect(state().phase).toBe("rolledOver");
    expect(state().liveAt).toBe("2027-02-06T00:00:00.000Z");
    expect(installServerCert).toHaveBeenCalledWith(NEW_CERT, "KEY");
  });

  it("does nothing while the source is off", async () => {
    settings.set("certRenewal", { source: "off", renewalThresholdDays: 14, rolloverThresholdDays: 7, folderPath: dir });
    drop();
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(stageCertPin).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "cert.pem"))).toBe(true);
  });
});

describe("disableForManualRotation", () => {
  it("switches the engine off and forgets its certificates", async () => {
    drop();
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(await svc.disableForManualRotation("alice")).toBe(true);
    expect((settings.get("certRenewal") as any).source).toBe("off");
    expect(state().pending).toBeNull();
    expect(state().phase).toBe("idle");
    expect(await svc.disableForManualRotation("alice")).toBe(false);
  });
});

describe("saveCertRenewalConfig", () => {
  it("validates and writes an Event", async () => {
    await expect(svc.saveCertRenewalConfig({ rolloverThresholdDays: 20 }, "alice")).rejects.toBeInstanceOf(AppError);
    await svc.saveCertRenewalConfig({ renewalThresholdDays: 20, rolloverThresholdDays: 10 }, "alice");
    expect(settings.get("certRenewal")).toMatchObject({ renewalThresholdDays: 20, rolloverThresholdDays: 10 });
    expect(actions()).toContain("cert_renewal.config_changed");
  });

  it("saving a new Rollover Threshold reschedules a staged change straight away", async () => {
    drop();
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-02-02T00:00:00Z"));
      await svc.saveCertRenewalConfig({ rolloverThresholdDays: 3 }, "alice");
    } finally {
      vi.useRealTimers();
    }
    expect(state().rolloverAt).toBe("2027-02-12T00:00:00.000Z");
    expect(actions()).toEqual(expect.arrayContaining(["cert_renewal.config_changed", "cert_renewal.rescheduled"]));
  });

  it("never writes a secret into the Event", async () => {
    await svc.saveCertRenewalConfig({ acme: { dns: { provider: "cloudflare", apiToken: "cf-secret" } as any } }, "alice");
    const ev = logEvent.mock.calls.find((c: any) => c[0].action === "cert_renewal.config_changed")![0] as any;
    expect(JSON.stringify(ev)).not.toContain("cf-secret");
    expect(ev.details.after.acme.dns).toMatchObject({ provider: "cloudflare", secretSet: true });
  });
});

describe("acmeOrderDue", () => {
  const now = new Date("2027-02-01T00:00:00Z");
  const idle = { phase: "idle" as const, renewNowRequested: false, acmeNextAttemptAt: null };
  const live = (notAfter: string | null, names = ["*.example.com"]) => ({ notAfter: notAfter ? new Date(notAfter) : null, names });

  it("is due inside the renewal threshold, not before", () => {
    expect(svc.acmeOrderDue(idle, live("2027-02-15T00:00:00Z"), ["*.example.com"], 14, now)).toMatch(/expires in 14 day/);
    expect(svc.acmeOrderDue(idle, live("2027-02-16T00:00:00Z"), ["*.example.com"], 14, now)).toBeNull();
  });
  it("is due when a configured name is not covered", () => {
    expect(svc.acmeOrderDue(idle, live("2027-04-01T00:00:00Z"), ["polaris.other.com"], 14, now)).toMatch(/does not cover polaris.other.com/);
  });
  it("is due when the live expiry is unknown", () => {
    expect(svc.acmeOrderDue(idle, live(null), ["*.example.com"], 14, now)).toMatch(/unknown/);
  });
  it("waits out the retry time, unless Renew now", () => {
    const backoff = { ...idle, acmeNextAttemptAt: "2027-02-01T01:00:00Z" };
    expect(svc.acmeOrderDue(backoff, live("2027-02-05T00:00:00Z"), ["*.example.com"], 14, now)).toBeNull();
    expect(svc.acmeOrderDue({ ...backoff, renewNowRequested: true }, live("2027-04-01T00:00:00Z"), ["*.example.com"], 14, now)).toBe("Renew now");
  });
  it("never while a change is under way", () => {
    expect(svc.acmeOrderDue({ ...idle, phase: "staged", renewNowRequested: true }, live("2027-02-05T00:00:00Z"), ["*.example.com"], 14, now)).toBeNull();
  });
  it("backs off 1 h, 2 h, 4 h … capped at 12 h", () => {
    expect([1, 2, 3, 4, 5, 9].map((f) => svc.acmeRetryDelayMs(f) / 3_600_000)).toEqual([1, 2, 4, 8, 12, 12]);
  });
});

describe("acme source", () => {
  const acmeCfg = { source: "acme", renewalThresholdDays: 14, rolloverThresholdDays: 7, folderPath: null,
    acme: { email: "ops@example.com", names: ["*.example.com"], termsAgreed: true, challenge: "dns-01" } };
  beforeEach(() => { settings.set("certRenewal", acmeCfg); issueCertificate.mockReset(); });

  it("orders at once for a renamed server and accepts a certificate that drops the old names", async () => {
    settings.set("certRenewal", { ...acmeCfg, acme: { ...acmeCfg.acme, names: ["polaris.example.net"] } });
    issueCertificate.mockResolvedValue({ certPem: JSON.stringify({ fp: "sha256:renamed", sans: ["polaris.example.net"], notAfter: "2027-04-01T00:00:00.000Z" }), keyPem: "K" });
    await svc.runCertRenewalTick(new Date("2027-01-01T00:00:00Z")); // 45 days left
    expect(issueCertificate).toHaveBeenCalledTimes(1);
    expect(state().pending.fingerprint).toBe("sha256:renamed");
  });

  it("orders at the renewal threshold and stages the result like any other source", async () => {
    issueCertificate.mockResolvedValue({ certPem: JSON.stringify({ fp: "sha256:acme", sans: ["*.example.com"], notAfter: "2027-04-01T00:00:00.000Z" }), keyPem: "K" });
    await svc.runCertRenewalTick(new Date("2027-01-31T00:00:00Z")); // 15 days left: not yet
    expect(issueCertificate).not.toHaveBeenCalled();
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(issueCertificate).toHaveBeenCalledTimes(1);
    expect(stageCertPin).toHaveBeenCalledWith("sha256:acme", "system");
    expect(state()).toMatchObject({ phase: "staged", rolloverAt: "2027-02-08T00:00:00.000Z", acmeFailures: 0 });
    expect(state().pending.source).toBe("acme");
    expect(actions()).toEqual(expect.arrayContaining(["cert_renewal.issued", "cert_renewal.staged"]));
    // Staged: no second order.
    await svc.runCertRenewalTick(new Date("2027-02-02T00:00:00Z"));
    expect(issueCertificate).toHaveBeenCalledTimes(1);
  });

  it("records a failure, backs off, and tries again after the retry time", async () => {
    issueCertificate.mockRejectedValue(new Error("urn:ietf:params:acme:error:dns — NXDOMAIN"));
    await svc.runCertRenewalTick(new Date("2027-02-01T00:00:00Z"));
    expect(state()).toMatchObject({ acmeFailures: 1, acmeNextAttemptAt: "2027-02-01T01:00:00.000Z" });
    expect(state().lastError.message).toMatch(/NXDOMAIN/);
    const failed = logEvent.mock.calls.find((c: any) => c[0].action === "cert_renewal.renew_failed")![0] as any;
    expect(failed.level).toBe("warning");
    expect(actions()).not.toContain("cert_renewal.overdue");

    await svc.runCertRenewalTick(new Date("2027-02-01T00:30:00Z"));
    expect(issueCertificate).toHaveBeenCalledTimes(1);
    await svc.runCertRenewalTick(new Date("2027-02-01T01:00:00Z"));
    expect(issueCertificate).toHaveBeenCalledTimes(2);
    expect(state().acmeFailures).toBe(2);
  });

  it("Renew now orders at once and clears the request", async () => {
    live.notAfter = "2027-04-01T00:00:00.000Z"; // far from the threshold
    issueCertificate.mockResolvedValue({ certPem: JSON.stringify({ fp: "sha256:acme", sans: ["*.example.com"], notAfter: "2027-05-01T00:00:00.000Z" }), keyPem: "K" });
    await svc.requestRenewNow("alice");
    await vi.waitFor(() => expect(issueCertificate).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(state().renewNowRequested).toBe(false));
    expect(actions()).toContain("cert_renewal.renew_requested");
  });

  it("Renew now is refused for another source", async () => {
    settings.set("certRenewal", { ...acmeCfg, source: "folder", folderPath: dir });
    await expect(svc.requestRenewNow("alice")).rejects.toMatchObject({ httpStatus: 409 });
  });
});

describe("ACME HTTP-01 listener", () => {
  const httpCfg = { source: "acme", renewalThresholdDays: 14, rolloverThresholdDays: 7, folderPath: null,
    acme: { email: "ops@example.com", names: ["polaris.example.com"], termsAgreed: true, challenge: "http-01" } };
  const listenerActions = () => actions().filter((a) => a.startsWith("cert_renewal.http_listener"));
  beforeEach(() => {
    settings.set("certRenewal", httpCfg);
    settings.set("proxyConfig", { httpsPort: 443, managedMode: true });
    invalidateProxyConfigCache();
    wrapper.available = true;
    applyProxyConfig.mockResolvedValue({ ok: true, hash: "h", wrapperOutput: "" });
  });
  afterEach(() => { wrapper.available = false; liveNginx.text = null; });

  it("wants a listener only for ACME over HTTP-01 with names", () => {
    const base = { source: "acme" as const, renewalThresholdDays: 14, rolloverThresholdDays: 7, folderPath: null };
    expect(svc.desiredAcmeHttp({ ...base, acme: { ...httpCfg.acme, httpPort: 8080 } } as any)).toEqual({ port: 8080, names: ["polaris.example.com"] });
    expect(svc.desiredAcmeHttp({ ...base, acme: { ...httpCfg.acme, challenge: "dns-01" } } as any)).toBeNull();
    expect(svc.desiredAcmeHttp({ ...base, source: "folder", acme: httpCfg.acme } as any)).toBeNull();
    expect(svc.desiredAcmeHttp({ ...base, acme: { ...httpCfg.acme, names: [] } } as any)).toBeNull();
  });

  it("reads whether a live file carries the listener", () => {
    const want = { port: 80, names: ["a.example.com"] };
    const text = "server {\n  listen 80;\n  server_name a.example.com;\n  location ^~ /.well-known/acme-challenge/ {\n";
    expect(svc.liveConfigCarries(text, want)).toBe(true);
    expect(svc.liveConfigCarries(text, { ...want, port: 8080 })).toBe(false);
    expect(svc.liveConfigCarries(text, null)).toBe(false);
    expect(svc.liveConfigCarries("server { listen 443 ssl; }", null)).toBe(true);
  });

  it("records the listener in proxyConfig and applies nginx on a wrapper node", async () => {
    await svc.runCertRenewalTick(new Date("2027-01-01T00:00:00Z"));
    expect((settings.get("proxyConfig") as any).acmeHttp).toEqual({ port: 80, names: ["polaris.example.com"] });
    expect(applyProxyConfig).toHaveBeenCalledTimes(1);
    expect(listenerActions()).toEqual(["cert_renewal.http_listener_applied"]);
    expect((await svc.getCertRenewalStatus()).acme.httpListener).toBe("active");
  });

  it("takes the listener away when ACME is switched off", async () => {
    settings.set("proxyConfig", { httpsPort: 443, managedMode: true, acmeHttp: { port: 80, names: ["polaris.example.com"] } });
    settings.set("certRenewal", { ...httpCfg, source: "off" });
    liveNginx.text = "server {\n  listen 80;\n  server_name polaris.example.com;\n  location ^~ /.well-known/acme-challenge/ {\n";
    await svc.runCertRenewalTick(new Date("2027-01-01T00:00:00Z"));
    expect((settings.get("proxyConfig") as any).acmeHttp).toBeNull();
    expect(applyProxyConfig).toHaveBeenCalledTimes(1);
  });

  it("leaves a node alone whose nginx already carries the listener", async () => {
    liveNginx.text = "server {\n  listen 80;\n  server_name polaris.example.com;\n  location ^~ /.well-known/acme-challenge/ {\n";
    await svc.runCertRenewalTick(new Date("2027-01-01T00:00:00Z"));
    expect(applyProxyConfig).not.toHaveBeenCalled();
    expect((await svc.getCertRenewalStatus()).acme.httpListener).toBe("active");
  });

  it("only records it where nginx is not Polaris's to render", async () => {
    wrapper.available = false;
    await svc.runCertRenewalTick(new Date("2027-01-01T00:00:00Z"));
    expect((settings.get("proxyConfig") as any).acmeHttp).toEqual({ port: 80, names: ["polaris.example.com"] });
    expect(applyProxyConfig).not.toHaveBeenCalled();
    expect((await svc.getCertRenewalStatus()).acme.httpListener).toBe("static");
  });

  it("does not rewrite an nginx config the operator has not adopted", async () => {
    settings.set("proxyConfig", { httpsPort: 443, managedMode: false });
    await svc.runCertRenewalTick(new Date("2027-01-01T00:00:00Z"));
    expect(applyProxyConfig).not.toHaveBeenCalled();
    expect((await svc.getCertRenewalStatus()).acme.httpListener).toBe("needs-adopt");
  });

  it("reports a failed apply once and retries hourly, not every tick", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
      applyProxyConfig.mockResolvedValue({ ok: false, hash: "h", wrapperOutput: "nginx -t failed" });
      await svc.runCertRenewalTick(new Date());
      vi.setSystemTime(new Date("2027-01-01T00:05:00Z"));
      await svc.runCertRenewalTick(new Date());
      expect(applyProxyConfig).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date("2027-01-01T01:01:00Z"));
      await svc.runCertRenewalTick(new Date());
      expect(applyProxyConfig).toHaveBeenCalledTimes(2);
      expect(listenerActions()).toEqual(["cert_renewal.http_listener_failed"]);
      expect((await svc.getCertRenewalStatus()).acme.httpListener).toBe("failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an HTTP-01 port that is the HTTPS port", async () => {
    settings.set("certRenewal", { ...httpCfg, source: "off" });
    await expect(svc.saveCertRenewalConfig({ source: "acme", acme: { challenge: "http-01", httpPort: 443 } }, "alice"))
      .rejects.toMatchObject({ httpStatus: 400, message: expect.stringMatching(/HTTPS port/) });
  });

  it("applies the listener as part of the save", async () => {
    settings.set("certRenewal", { ...httpCfg, source: "off" });
    await svc.saveCertRenewalConfig({ source: "acme" }, "alice");
    expect(applyProxyConfig).toHaveBeenCalledTimes(1);
    expect((settings.get("proxyConfig") as any).acmeHttp).toEqual({ port: 80, names: ["polaris.example.com"] });
  });
});

