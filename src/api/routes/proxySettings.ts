/**
 * src/api/routes/proxySettings.ts — endpoints for the in-app nginx reverse-
 * proxy GUI. Mounted at /api/v1/server-settings/proxy.
 *
 * All endpoints are proxy-mode gated: if POLARIS_PROXY_CERT_PATH is not set,
 * every request 409s with PROXY_MODE_REQUIRED_MESSAGE. This mirrors the
 * existing PROXY_LEAF_LOCKED_MESSAGE pattern in serverSettings.ts (just
 * inverted — those routes 409 IN proxy mode, these routes 409 OUT of it).
 *
 * Permission model: read operations need serverSettingsSystem=read;
 * mutating operations (PUT, POST /apply, POST /adopt-managed-mode,
 * POST /cert/rotate) need serverSettingsSystem=write (its top rung) — these are
 * high-blast-radius operations that can lock out the operator from the
 * very UI they'd use to fix it.
 */

import { Router } from "express";
import multer from "multer";
import {
  getProxyConfig,
  saveProxyConfig,
} from "../../services/proxyConfigService.js";
import {
  applyProxyConfig,
  installServerCert,
  preflightCertRotation,
  getDriftStatus,
} from "../../services/nginxApplyService.js";
import { getServerCertFingerprint } from "../../services/certInfo.js";
import {
  getCertRenewalStatus,
  saveCertRenewalConfig,
  runCertRenewalTick,
  disableForManualRotation,
  getCertRenewalConfig,
  requestRenewNow,
  type CertRenewalConfigPatch,
} from "../../services/certRotationService.js";
import { mergeAcmeConfig, testAcmeSetup } from "../../services/acmeService.js";
import { z } from "zod";
import { isProxyMode } from "../../utils/proxyMode.js";
import { requirePermission } from "../middleware/permissions.js";
import { truncate } from "../../utils/text.js";
import { AppError } from "../../utils/errors.js";
import { logEvent } from "./events.js";
import type { ProxyConfig } from "../../types/proxyConfig.js";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 } });

// Rule 222: the automatic rotation settings. Range and threshold-order checks
// live in the service (validateCertRenewalConfig) so a message names both numbers.
// The DNS provider. Each secret is write-only and optional on a save: absent
// or empty keeps the stored one (acmeService.mergeAcmeConfig).
const AcmeDnsProviderSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("cloudflare"),
    apiToken: z.string().max(500).optional(),
  }).strict(),
  z.object({
    provider:       z.literal("azure"),
    tenantId:       z.string().min(1).max(100),
    clientId:       z.string().min(1).max(100),
    clientSecret:   z.string().max(500).optional(),
    subscriptionId: z.string().min(1).max(100),
    resourceGroup:  z.string().min(1).max(200),
    zone:           z.string().min(1).max(253),
  }).strict(),
  z.object({
    provider:        z.literal("route53"),
    accessKeyId:     z.string().min(1).max(128),
    secretAccessKey: z.string().max(256).optional(),
    hostedZoneId:    z.string().min(1).max(64),
  }).strict(),
  z.object({
    provider:     z.literal("rfc2136"),
    server:       z.string().min(1).max(253),
    port:         z.number().int().min(1).max(65535),
    keyName:      z.string().min(1).max(253),
    keyAlgorithm: z.enum(["hmac-sha256", "hmac-sha512", "hmac-sha1"]),
    keySecret:    z.string().max(512).optional(),
    zone:         z.string().max(253).nullable(),
  }).strict(),
]);

const AcmeConfigSchema = z.object({
  directoryUrl:   z.string().max(500).optional(),
  email:          z.string().max(254).optional(),
  names:          z.array(z.string().max(253)).max(100).optional(),
  termsAgreed:    z.boolean().optional(),
  eabKid:         z.string().max(256).nullable().optional(),
  eabHmac:        z.string().max(512).nullable().optional(),
  challenge:      z.enum(["http-01", "dns-01"]).optional(),
  httpPort:       z.number().int().min(1).max(65535).optional(),
  dns:            AcmeDnsProviderSchema.nullable().optional(),
  aliasDomain:    z.string().max(253).nullable().optional(),
  aliasOverrides: z.record(z.string().max(253), z.string().max(253)).optional(),
  // ACME DNS lookups: resolvers for ACME's own checks only (address checks in the service).
  dnsLookups:       z.enum(["public", "system", "custom"]).optional(),
  dnsLookupServers: z.array(z.string().max(45)).max(4).optional(),
}).strict();

const CertRenewalConfigSchema = z.object({
  source:                z.enum(["off", "folder", "acme"]).optional(),
  renewalThresholdDays:  z.number().int().optional(),
  rolloverThresholdDays: z.number().int().optional(),
  folderPath:            z.string().max(1024).nullable().optional(),
  acme:                  AcmeConfigSchema.optional(),
}).strict();

/** POST /cert-renewal/test: unsaved ACME changes to try, merged over the saved settings. */
const CertRenewalTestSchema = z.object({ acme: AcmeConfigSchema.optional() }).strict();

const CertRotateBodySchema = z.object({
  certPem:           z.string().min(1, "certPem and keyPem are required"),
  keyPem:            z.string().min(1, "certPem and keyPem are required"),
  /** Required while automatic rotation is on: the upload switches it off. */
  disableAutomatic:  z.boolean().optional(),
});

const PROXY_MODE_REQUIRED_MESSAGE =
  "Polaris is not in proxy mode (POLARIS_PROXY_CERT_PATH is unset). The nginx GUI is only available when nginx fronts Polaris.";

// Middleware: every route here requires proxy mode.
router.use((_req, res, next) => {
  if (!isProxyMode()) {
    return res.status(409).json({ error: PROXY_MODE_REQUIRED_MESSAGE });
  }
  next();
});

// ─── GET / : configuration + drift + fingerprint ───────────────────────────

router.get("/", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const [config, drift] = await Promise.all([getProxyConfig(), getDriftStatus()]);
    res.json({
      config,
      drift,
      currentFingerprint: getServerCertFingerprint(),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Keys a save or apply body may not carry: `managedMode` is flipped only by
 * POST /adopt-managed-mode (which writes the audit Event), and the apply
 * bookkeeping is the apply step's own — an operator-set hash could hide drift.
 * Until 2026-11-14 only PUT refused managedMode; /apply let it through.
 */
function refuseReservedProxyKeys(body: Partial<ProxyConfig>): void {
  if (body.managedMode !== undefined) {
    throw new AppError(400, "Use POST /adopt-managed-mode to flip managedMode");
  }
  const b = body as Record<string, unknown>;
  for (const k of ["lastAppliedAt", "lastAppliedHash"]) {
    if (b[k] !== undefined) throw new AppError(400, `${k} is set by applying the config, not by a request`);
  }
  // The HTTP-01 listener follows the certificate renewal settings (rule 222).
  if (b.acmeHttp !== undefined) throw new AppError(400, "acmeHttp follows ACME's HTTP-01 setting under /cert-renewal");
}

// ─── PUT / : save without applying ─────────────────────────────────────────

router.put("/", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    // TS-level cast only — runtime validation lives in the service
    // (saveProxyConfig → mergeProxyConfig + validateProxyConfig field-checks
    // every value and 400s on bad input).
    const body = req.body as Partial<ProxyConfig>;
    refuseReservedProxyKeys(body);
    const saved = await saveProxyConfig(body);
    res.json({ config: saved });
  } catch (err) {
    next(err);
  }
});

// ─── POST /adopt-managed-mode ──────────────────────────────────────────────
// Operator clicks "Adopt managed mode" in the drift banner; flips the gate
// so subsequent /apply calls are allowed.

router.post("/adopt-managed-mode", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const saved = await saveProxyConfig({ managedMode: true });
    await logEvent({
      action: "proxy.managed_mode_adopted",
      level: "info",
      resourceType: "setting",
      resourceName: "proxyConfig",
      message: "Operator adopted Polaris-managed nginx config mode",
      actor: req.session?.username ?? "system",
    });
    res.json({ config: saved });
  } catch (err) {
    next(err);
  }
});

// ─── POST /apply : render + stage + sudo apply ─────────────────────────────

router.post("/apply", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    // Cast is TS-level only — applyProxyConfig routes through saveProxyConfig's
    // field-checked merge/validate before anything touches nginx.
    if (req.body) refuseReservedProxyKeys(req.body as Partial<ProxyConfig>);
    const result = await applyProxyConfig(req.body as Partial<ProxyConfig> | undefined);
    await logEvent({
      action: result.ok ? "proxy.config_applied" : "proxy.config_apply_failed",
      level: result.ok ? "info" : "warning",
      resourceType: "setting",
      resourceName: "proxyConfig",
      message: result.ok
        ? `Applied nginx config (sha256=${result.hash.slice(0, 12)}…)`
        : `nginx config apply failed: ${truncate(result.wrapperOutput)}`,
      actor: req.session?.username ?? "system",
    });
    res.status(result.ok ? 200 : 422).json(result);
  } catch (err) {
    next(err);
  }
});

// ─── POST /cert/preflight : validate pair, return metadata ────────────────
// Multipart upload: fields { cert: file, key: file }. Returns the new
// fingerprint + CN/SANs/expiry + the current canonical fingerprint so the
// frontend's orchestration modal can drive the dual-pin stage→swap→retire
// workflow against the existing /agents/cert-pins/{bulk-add,bulk-remove}
// routes in serverSettings.ts.

router.post(
  "/cert/preflight",
  requirePermission("serverSettingsSystem", "write"),
  upload.fields([{ name: "cert", maxCount: 1 }, { name: "key", maxCount: 1 }]),
  async (req, res, next) => {
    try {
      const { certPem, keyPem } = extractCertKeyFromMultipart(req);
      const preflight = preflightCertRotation(certPem, keyPem);
      // Echo back the PEM bytes so /cert/rotate doesn't need re-upload. The
      // frontend holds them in JS memory across the multi-step modal.
      res.json({ ...preflight, certPem, keyPem });
    } catch (err) {
      next(err);
    }
  },
);

// ─── POST /cert/rotate : file-swap step of the dual-pin rotation flow ────
// Body: { certPem, keyPem }. Validates the pair once more under the wrapper's
// flock, atomic-renames /etc/polaris-nginx/{cert,key}.pem, reloads nginx.
// The frontend must have already called /agents/cert-pins/bulk-add for the
// new fingerprint BEFORE this step so the dual-pin acceptance set on every
// agent already covers the new cert; otherwise agents will refuse the new
// cert at next reconnect.

router.post("/cert/rotate", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const parsed = CertRotateBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? "Invalid body");
    const { certPem, keyPem, disableAutomatic } = parsed.data;
    // Rule 222: an upload while automatic rotation is on would be overwritten
    // by the engine's next tick, so it must switch the engine off — and only
    // with the operator's say-so.
    const auto = await getCertRenewalConfig();
    if (auto.source !== "off" && !disableAutomatic) {
      throw new AppError(409, "Automatic certificate rotation is on. Uploading a certificate turns it off; confirm with disableAutomatic=true.");
    }
    // The wrapper on RHEL / HA, else an atomic write into a writable certificate
    // directory (Docker, podman, Unraid): the same install the engine uses. The
    // wrapper alone left container installs with no way to change the certificate.
    const result = await installServerCert(certPem, keyPem);
    if (result.ok && auto.source !== "off") {
      await disableForManualRotation(req.session?.username ?? "system");
    }
    await logEvent({
      action: result.ok ? "proxy.cert_rotated" : "proxy.cert_rotate_failed",
      level: "warning",
      resourceType: "certificate",
      resourceName: "proxy-leaf",
      message: result.ok
        ? `Server cert rotated (new fingerprint=${result.fingerprint}); the dual-pin staged set must already cover the new pin or agents will fail at next reconnect`
        : `Cert rotation failed: ${truncate(result.wrapperOutput)}`,
      actor: req.session?.username ?? "system",
    });
    res.status(result.ok ? 200 : 422).json(result);
  } catch (err) {
    next(err);
  }
});

// ─── Automatic certificate rotation (rule 222) ─────────────────────────────
// GET   /cert-renewal            settings, phase, live / pending / previous
//                                certificate, agent pin uptake, availability
// PUT   /cert-renewal            save settings (source, thresholds, folder)
// POST  /cert-renewal/check-now  run one tick now (take a dropped certificate
//                                without waiting for the 5-minute job)

router.get("/cert-renewal", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    res.json(await getCertRenewalStatus());
  } catch (err) {
    next(err);
  }
});

router.put("/cert-renewal", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const parsed = CertRenewalConfigSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? "Invalid body");
    await saveCertRenewalConfig(parsed.data as CertRenewalConfigPatch, req.session?.username ?? "system");
    res.json(await getCertRenewalStatus());
  } catch (err) {
    next(err);
  }
});

router.post("/cert-renewal/check-now", requirePermission("serverSettingsSystem", "write"), async (_req, res, next) => {
  try {
    await runCertRenewalTick();
    res.json(await getCertRenewalStatus());
  } catch (err) {
    next(err);
  }
});

// Dry run of the ACME setup (account + a throwaway challenge per name, no
// certificate ordered). Writes and removes DNS records, so it is a write and
// is audited.
router.post("/cert-renewal/test", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const parsed = CertRenewalTestSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? "Invalid body");
    const saved = await getCertRenewalConfig();
    const acme = parsed.data.acme
      ? mergeAcmeConfig(saved.acme, parsed.data.acme as NonNullable<CertRenewalConfigPatch["acme"]>)
      : saved.acme;
    const result = await testAcmeSetup(acme);
    await logEvent({
      action: result.ok ? "cert_renewal.test_passed" : "cert_renewal.test_failed",
      level: "info",
      resourceType: "certificate",
      resourceName: "proxy-leaf",
      message: result.ok
        ? `ACME test passed for ${acme.names.join(", ")}`
        : `ACME test failed: ${result.steps.filter((s) => !s.ok).map((s) => `${s.step}: ${s.message}`).join("; ")}`.slice(0, 1000),
      actor: req.session?.username ?? "system",
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Order now, whatever the thresholds and the retry backoff. Answers at once;
// the order runs in the background (minutes with DNS-01) — poll GET.
router.post("/cert-renewal/renew-now", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    await requestRenewNow(req.session?.username ?? "system");
    res.status(202).json(await getCertRenewalStatus());
  } catch (err) {
    next(err);
  }
});

// ─── helpers ───────────────────────────────────────────────────────────────

function extractCertKeyFromMultipart(req: any): { certPem: string; keyPem: string } {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const certFile = files?.cert?.[0];
  const keyFile = files?.key?.[0];
  if (!certFile || !keyFile) {
    throw new AppError(400, "Both `cert` and `key` files are required");
  }
  return {
    certPem: certFile.buffer.toString("utf8"),
    keyPem: keyFile.buffer.toString("utf8"),
  };
}


export default router;
