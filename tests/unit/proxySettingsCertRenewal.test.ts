/**
 * tests/unit/proxySettingsCertRenewal.test.ts — the automatic certificate
 * rotation routes (rule 222) and the manual upload's hand-back: while the
 * engine is on, POST /cert/rotate is refused unless the operator confirms
 * turning it off, and a successful upload switches it off.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const m = vi.hoisted(() => ({
  getCertRenewalStatus: vi.fn(),
  saveCertRenewalConfig: vi.fn(),
  runCertRenewalTick: vi.fn(),
  disableForManualRotation: vi.fn(),
  getCertRenewalConfig: vi.fn(),
  installServerCert: vi.fn(),
  logEvent: vi.fn(),
  requestRenewNow: vi.fn(),
  testAcmeSetup: vi.fn(),
  mergeAcmeConfig: vi.fn(),
}));

vi.mock("../../src/services/certRotationService.js", () => ({
  getCertRenewalStatus: m.getCertRenewalStatus,
  saveCertRenewalConfig: m.saveCertRenewalConfig,
  runCertRenewalTick: m.runCertRenewalTick,
  disableForManualRotation: m.disableForManualRotation,
  getCertRenewalConfig: m.getCertRenewalConfig,
  requestRenewNow: m.requestRenewNow,
}));
vi.mock("../../src/services/acmeService.js", () => ({
  testAcmeSetup: m.testAcmeSetup,
  mergeAcmeConfig: m.mergeAcmeConfig,
}));
vi.mock("../../src/services/nginxApplyService.js", () => ({
  applyProxyConfig: vi.fn(),
  installServerCert: m.installServerCert,
  preflightCertRotation: vi.fn(),
  getDriftStatus: vi.fn(),
}));
vi.mock("../../src/services/proxyConfigService.js", () => ({ getProxyConfig: vi.fn(), saveProxyConfig: vi.fn() }));
vi.mock("../../src/services/certInfo.js", () => ({ getServerCertFingerprint: () => "sha256:x" }));
vi.mock("../../src/utils/proxyMode.js", () => ({ isProxyMode: () => true }));
vi.mock("../../src/api/middleware/permissions.js", () => ({
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../src/api/routes/events.js", () => ({ logEvent: m.logEvent }));

const { default: router } = await import("../../src/api/routes/proxySettings.js");
const { errorHandler } = await import("../../src/api/middleware/errorHandler.js");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { (req as unknown as { session: object }).session = { username: "alice" }; next(); });
  a.use("/", router);
  a.use(errorHandler);
  return a;
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.getCertRenewalStatus.mockResolvedValue({ phase: "idle" });
  m.getCertRenewalConfig.mockResolvedValue({ source: "off" });
  m.installServerCert.mockResolvedValue({ ok: true, fingerprint: "sha256:new", wrapperOutput: "" });
});

describe("cert-renewal routes", () => {
  it("GET returns the status", async () => {
    const r = await request(app()).get("/cert-renewal");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ phase: "idle" });
  });

  it("PUT saves through the service with the session user", async () => {
    const r = await request(app()).put("/cert-renewal").send({ source: "folder", renewalThresholdDays: 14, rolloverThresholdDays: 7 });
    expect(r.status).toBe(200);
    expect(m.saveCertRenewalConfig).toHaveBeenCalledWith({ source: "folder", renewalThresholdDays: 14, rolloverThresholdDays: 7 }, "alice");
  });

  it("PUT refuses an unknown key or a source the engine does not have", async () => {
    expect((await request(app()).put("/cert-renewal").send({ source: "certbot" })).status).toBe(400);
    expect((await request(app()).put("/cert-renewal").send({ waitHours: 48 })).status).toBe(400);
    expect((await request(app()).put("/cert-renewal").send({ acme: { dns: { provider: "godaddy", apiKey: "k" } } })).status).toBe(400);
    expect((await request(app()).put("/cert-renewal").send({ acme: { dns: { provider: "cloudflare", apiToken: "t", extra: 1 } } })).status).toBe(400);
    expect((await request(app()).put("/cert-renewal").send({ acme: { dnsLookups: "google" } })).status).toBe(400);
    expect((await request(app()).put("/cert-renewal").send({ acme: { dnsLookups: "custom", dnsLookupServers: ["1", "2", "3", "4", "5"] } })).status).toBe(400);
    expect((await request(app()).put("/cert-renewal").send({ acme: { httpPort: 0 } })).status).toBe(400);
    expect((await request(app()).put("/cert-renewal").send({ acme: { httpPort: "80" } })).status).toBe(400);
    expect(m.saveCertRenewalConfig).not.toHaveBeenCalled();
  });

  // The HTTP-01 listener follows the renewal settings; the proxy routes may not set it.
  it("refuses acmeHttp on the proxy save and apply routes", async () => {
    for (const [method, path] of [["put", "/"], ["post", "/apply"]] as const) {
      const r = await request(app())[method](path).send({ acmeHttp: { port: 80, names: ["a.example.com"] } });
      expect(r.status).toBe(400);
      expect(r.body.error ?? r.text).toMatch(/acmeHttp/);
    }
  });

  it("PUT passes an ACME block through", async () => {
    const acme = { email: "ops@example.com", names: ["*.example.com"], termsAgreed: true, challenge: "dns-01",
      dns: { provider: "route53", accessKeyId: "AK", secretAccessKey: "SK", hostedZoneId: "Z1" }, aliasDomain: "acme.example.net" };
    const r = await request(app()).put("/cert-renewal").send({ source: "acme", acme });
    expect(r.status).toBe(200);
    expect(m.saveCertRenewalConfig).toHaveBeenCalledWith({ source: "acme", acme }, "alice");
  });

  it("POST test merges unsaved changes over the saved settings and audits the result", async () => {
    m.getCertRenewalConfig.mockResolvedValue({ source: "off", acme: { names: ["example.com"] } });
    m.mergeAcmeConfig.mockReturnValue({ names: ["example.com"] });
    m.testAcmeSetup.mockResolvedValue({ ok: false, steps: [{ step: "example.com: DNS", ok: false, message: "timed out" }] });
    const r = await request(app()).post("/cert-renewal/test").send({ acme: { email: "x@example.com" } });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(m.mergeAcmeConfig).toHaveBeenCalledWith({ names: ["example.com"] }, { email: "x@example.com" });
    expect(m.logEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "cert_renewal.test_failed", actor: "alice" }));
  });

  it("POST renew-now answers 202 and leaves the order to the background", async () => {
    const r = await request(app()).post("/cert-renewal/renew-now");
    expect(r.status).toBe(202);
    expect(m.requestRenewNow).toHaveBeenCalledWith("alice");
  });

  it("POST check-now runs one tick", async () => {
    const r = await request(app()).post("/cert-renewal/check-now");
    expect(r.status).toBe(200);
    expect(m.runCertRenewalTick).toHaveBeenCalledTimes(1);
  });
});

describe("POST /cert/rotate with automatic rotation on", () => {
  it("409s without the confirmation and touches nothing", async () => {
    m.getCertRenewalConfig.mockResolvedValue({ source: "folder" });
    const r = await request(app()).post("/cert/rotate").send({ certPem: "C", keyPem: "K" });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/disableAutomatic/);
    expect(m.installServerCert).not.toHaveBeenCalled();
  });

  it("rotates and switches the engine off when confirmed", async () => {
    m.getCertRenewalConfig.mockResolvedValue({ source: "folder" });
    const r = await request(app()).post("/cert/rotate").send({ certPem: "C", keyPem: "K", disableAutomatic: true });
    expect(r.status).toBe(200);
    expect(m.disableForManualRotation).toHaveBeenCalledWith("alice");
  });

  it("leaves the engine alone when it is already off", async () => {
    const r = await request(app()).post("/cert/rotate").send({ certPem: "C", keyPem: "K" });
    expect(r.status).toBe(200);
    expect(m.disableForManualRotation).not.toHaveBeenCalled();
    // Through the install-shape dispatcher, so a container install (no wrapper) can rotate too.
    expect(m.installServerCert).toHaveBeenCalledWith("C", "K");
  });

  it("keeps the engine on when the upload fails", async () => {
    m.getCertRenewalConfig.mockResolvedValue({ source: "folder" });
    m.installServerCert.mockResolvedValue({ ok: false, wrapperOutput: "nginx -t failed" });
    const r = await request(app()).post("/cert/rotate").send({ certPem: "C", keyPem: "K", disableAutomatic: true });
    expect(r.status).toBe(422);
    expect(m.disableForManualRotation).not.toHaveBeenCalled();
  });

  it("400s on a missing cert or key", async () => {
    expect((await request(app()).post("/cert/rotate").send({ certPem: "C" })).status).toBe(400);
  });
});
