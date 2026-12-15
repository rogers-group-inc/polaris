/**
 * src/services/certRotationService.ts — the automatic HTTPS certificate
 * rotation engine (business rule 222).
 *
 * A new certificate reaches the engine from a SOURCE — today the watched
 * import folder (an outside renewal script, e.g. a NetScaler's, drops
 * cert.pem + key.pem); ACME issuance plugs into the same entry point later.
 * From there every source follows one schedule, set by two thresholds counted
 * in days before the LIVE certificate expires:
 *
 *   arrival   → validate, stage the new pin on every agent      (phase "staged")
 *   rollover  → at `rolloverThresholdDays` before the live cert expires the new
 *               cert becomes current and every web node installs it
 *                                                               (phase "rolledOver")
 *   old expiry→ the old pin is retired; agents never seen since the rollover
 *               that never reported the new pin are marked for reinstall
 *                                                               (phase "idle")
 *
 * The rollover time is FIXED, never earlier because agents confirmed: an
 * installation whose TLS is terminated by a load balancer swaps the balancer's
 * certificate on its own clock at the same threshold, and every agent must
 * have the whole window between arrival and rollover to pick up the pin.
 * Arrival after the rollover threshold rolls over at once (a warning names it).
 *
 * The database is the source of truth: the pending / current certificate and
 * its sealed key live in the `certRenewalState` Setting, so every web node
 * (and a standby that takes over) installs the same certificate. State
 * transitions run under an advisory lock, once per install; the local install
 * runs on every web node.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, accessSync, constants as fsConstants } from "node:fs";
import { isAbsolute, join } from "node:path";
import { hostname } from "node:os";
import { createSettingStore } from "./settingsStore.js";
import { applyProxyConfig, preflightCertRotation, installServerCert, serverCertInstallMethod } from "./nginxApplyService.js";
import { getServerCertExpiry, getServerCertFingerprint, getServerCertHostnames, invalidateCache as invalidateCertInfoCache } from "./certInfo.js";
import { getCertPinSummary, retireCertPin, stageCertPin } from "./agentCertPinService.js";
import { logEvent } from "./eventLogService.js";
import { isProxyMode } from "../utils/proxyMode.js";
import { CERT_IMPORT_DIR } from "../utils/paths.js";
import { openValue, sealValue } from "../utils/secretBox.js";
import { withTryAdvisoryLock } from "../utils/advisoryLock.js";
import {
  ACME_DEFAULTS,
  ACME_DIRECTORY_PRESETS,
  challengeRecords,
  issueCertificate,
  maskAcmeConfig,
  mergeAcmeConfig,
  parseAcmeConfig,
  validateAcmeConfig,
  type AcmeConfig,
} from "./acmeService.js";
import { nsupdateAvailable } from "./acmeDnsService.js";
import { getProxyConfig, saveProxyConfig } from "./proxyConfigService.js";
import { isWrapperAvailable } from "./privilegedSysadmin.js";
import type { ProxyConfigAcmeHttp } from "../types/proxyConfig.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_CLASSID = 0x504c5256; // "PLRV" — certificate rotation state machine
const LOCK_OBJID = 1;

/** A file younger than this that fails to parse is probably still being copied. */
const IMPORT_SETTLE_MS = 2 * 60 * 1000;
const CERT_FILE = "cert.pem";
const KEY_FILE = "key.pem";
const STATUS_FILE = "status.json";

// ─── Configuration ─────────────────────────────────────────────────────────

type CertRenewalSource = "off" | "folder" | "acme";

export interface CertRenewalConfig {
  source: CertRenewalSource;
  /** ACME settings (acmeService); kept while another source is chosen. */
  acme: AcmeConfig;
  /** Days before the live cert expires by which a new one is expected (ACME starts ordering here). */
  renewalThresholdDays: number;
  /** Days before the live cert expires at which the new one goes live. */
  rolloverThresholdDays: number;
  /** Watched folder; null = CERT_IMPORT_DIR. */
  folderPath: string | null;
}

const CERT_RENEWAL_DEFAULTS: CertRenewalConfig = {
  source: "off",
  acme: ACME_DEFAULTS,
  renewalThresholdDays: 14,
  rolloverThresholdDays: 7,
  folderPath: null,
};

const RENEWAL_THRESHOLD_RANGE = { min: 2, max: 60 } as const;
const ROLLOVER_THRESHOLD_RANGE = { min: 1, max: 59 } as const;

function parseConfig(raw: unknown): CertRenewalConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<CertRenewalConfig>;
  return {
    source: r.source === "folder" || r.source === "acme" ? r.source : "off",
    acme: parseAcmeConfig(r.acme),
    renewalThresholdDays: Number.isInteger(r.renewalThresholdDays) ? r.renewalThresholdDays! : CERT_RENEWAL_DEFAULTS.renewalThresholdDays,
    rolloverThresholdDays: Number.isInteger(r.rolloverThresholdDays) ? r.rolloverThresholdDays! : CERT_RENEWAL_DEFAULTS.rolloverThresholdDays,
    folderPath: typeof r.folderPath === "string" && r.folderPath ? r.folderPath : null,
  };
}

const configStore = createSettingStore<CertRenewalConfig>({ key: "certRenewal", ttlMs: 30_000, parse: parseConfig });

export async function getCertRenewalConfig(): Promise<CertRenewalConfig> {
  return configStore.get();
}

/** Throws a 400 naming both numbers when the thresholds don't fit together. */
export function validateCertRenewalConfig(c: CertRenewalConfig): void {
  const { renewalThresholdDays: renew, rolloverThresholdDays: roll } = c;
  if (renew < RENEWAL_THRESHOLD_RANGE.min || renew > RENEWAL_THRESHOLD_RANGE.max) {
    throw new AppError(400, `Renewal Threshold must be ${RENEWAL_THRESHOLD_RANGE.min}–${RENEWAL_THRESHOLD_RANGE.max} days (got ${renew})`);
  }
  if (roll < ROLLOVER_THRESHOLD_RANGE.min || roll > ROLLOVER_THRESHOLD_RANGE.max) {
    throw new AppError(400, `Rollover Threshold must be ${ROLLOVER_THRESHOLD_RANGE.min}–${ROLLOVER_THRESHOLD_RANGE.max} days (got ${roll})`);
  }
  if (roll >= renew) {
    throw new AppError(400, `Rollover Threshold (${roll} days) must be less than the Renewal Threshold (${renew} days): agents get the days between them to pick up the new pin`);
  }
  if (c.folderPath !== null && !isAbsolute(c.folderPath)) {
    throw new AppError(400, "The import folder must be an absolute path");
  }
}

/** A save: the engine's fields, plus an ACME patch whose secrets are write-only. */
export type CertRenewalConfigPatch = Partial<Omit<CertRenewalConfig, "acme">> & { acme?: Partial<AcmeConfig> };

export async function saveCertRenewalConfig(patch: CertRenewalConfigPatch, actor: string): Promise<CertRenewalConfig> {
  const before = await configStore.get();
  const { acme: acmePatch, ...rest } = patch;
  const next = parseConfig({ ...before, ...rest, acme: acmePatch ? mergeAcmeConfig(before.acme, acmePatch) : before.acme });
  validateCertRenewalConfig(next);
  if (next.source === "acme") validateAcmeConfig(next.acme);
  if (next.source !== "off" && !isProxyMode()) {
    throw new AppError(409, "Automatic certificate rotation needs nginx in front of Polaris (POLARIS_PROXY_CERT_PATH)");
  }
  const wantHttp = desiredAcmeHttp(next);
  if (wantHttp) {
    const { httpsPort } = await getProxyConfig();
    if (wantHttp.port === httpsPort) throw new AppError(400, `The HTTP-01 port cannot be the HTTPS port (${httpsPort})`);
  }
  await configStore.save(next);
  await logEvent({
    action: "cert_renewal.config_changed",
    level: "info",
    actor,
    resourceType: "setting",
    resourceName: "certRenewal",
    message: `Automatic certificate rotation: source ${next.source}, renewal ${next.renewalThresholdDays} d, rollover ${next.rolloverThresholdDays} d`,
    details: { before: maskConfig(before), after: maskConfig(next) },
  });
  if (isProxyMode()) {
    try {
      await syncHttpChallengeListener(next);
    } catch (err) {
      // The next tick retries; the card shows the listener's state.
      logger.warn({ err: (err as Error).message }, "ACME HTTP-01: could not update the nginx listener");
    }
    // A new Rollover Threshold moves a staged change's go-live (advanceLocked);
    // run that now so the card shows the new time. A tick already running
    // holds the lock and does the same.
    if (next.source !== "off" && next.rolloverThresholdDays !== before.rolloverThresholdDays && (await readState()).phase === "staged") {
      await runCertRenewalTick().catch((err) => logger.warn({ err: (err as Error).message }, "Cert renewal: reschedule tick failed"));
    }
  }
  return next;
}

/** The config with every secret replaced by whether one is stored — for the API and Events. */
function maskConfig(c: CertRenewalConfig): Omit<CertRenewalConfig, "acme"> & { acme: ReturnType<typeof maskAcmeConfig> } {
  return { ...c, acme: maskAcmeConfig(c.acme) };
}

// ─── State ─────────────────────────────────────────────────────────────────

type CertRotationPhase = "idle" | "staged" | "rolledOver";

interface CertRecord {
  certPem: string;
  /** Private key, sealed with secretBox. */
  keySealed: string;
  fingerprint: string;
  cn: string | null;
  dnsSans: string[];
  notAfter: string;
  source: "folder" | "acme";
  receivedAt: string;
}

interface CertRotationState {
  phase: CertRotationPhase;
  /** Staged, not yet live. */
  pending: CertRecord | null;
  /** The certificate the pending one replaces, captured at arrival so every node agrees. */
  replaces: { fingerprint: string | null; notAfter: string | null } | null;
  rolloverAt: string | null;
  /** The certificate the engine made live; every web node installs it. */
  current: CertRecord | null;
  liveAt: string | null;
  /** The certificate before `current`; its pin is retired when it expires. */
  previous: { fingerprint: string; notAfter: string } | null;
  lastError: { message: string; at: string } | null;
  /** Live fingerprint the "no new certificate yet" warning was raised for. */
  overdueWarnedFor: string | null;
  /** ACME: consecutive failed orders, the earliest next try, and an operator's Renew now. */
  acmeFailures: number;
  acmeNextAttemptAt: string | null;
  renewNowRequested: boolean;
}

const EMPTY_STATE: CertRotationState = {
  phase: "idle", pending: null, replaces: null, rolloverAt: null,
  current: null, liveAt: null, previous: null, lastError: null, overdueWarnedFor: null,
  acmeFailures: 0, acmeNextAttemptAt: null, renewNowRequested: false,
};

/** Retry after a failed order: 1 h, 2 h, 4 h … capped at 12 h. */
export function acmeRetryDelayMs(failures: number): number {
  return Math.min(2 ** Math.max(0, failures - 1), 12) * 60 * 60 * 1000;
}

function parseState(raw: unknown): CertRotationState {
  if (!raw || typeof raw !== "object") return { ...EMPTY_STATE };
  return { ...EMPTY_STATE, ...(raw as Partial<CertRotationState>) };
}

// A short TTL: the job is the only regular reader and every transition re-reads under the lock.
const stateStore = createSettingStore<CertRotationState>({ key: "certRenewalState", ttlMs: 1_000, parse: parseState });

async function readState(): Promise<CertRotationState> {
  stateStore.invalidate();
  return stateStore.get();
}

// ─── Pure helpers (exported for tests) ─────────────────────────────────────

/**
 * When a certificate arriving at `now` goes live: `rolloverDays` before the
 * live one expires, or at once (`late`) when that moment has passed or the
 * live expiry is unknown.
 */
export function computeRolloverAt(liveNotAfter: Date | null, rolloverDays: number, now: Date): { at: Date; late: boolean } {
  if (!liveNotAfter) return { at: now, late: true };
  const at = new Date(liveNotAfter.getTime() - rolloverDays * DAY_MS);
  return at.getTime() <= now.getTime() ? { at: now, late: true } : { at, late: false };
}

/** RFC 6125-style match: a wildcard covers exactly one left-most label. */
export function certNameCovers(certName: string, required: string): boolean {
  const c = certName.toLowerCase();
  const r = required.toLowerCase();
  if (c === r) return true;
  if (!c.startsWith("*.")) return false;
  const dot = r.indexOf(".");
  return dot > 0 && r.slice(dot + 1) === c.slice(2);
}

/** The required names the new certificate's names fail to cover. */
export function uncoveredNames(newNames: string[], required: string[]): string[] {
  return required.filter((req) => !newNames.some((n) => certNameCovers(n, req)));
}

// ─── Accepting a new certificate (every source) ────────────────────────────

interface AcceptResult {
  outcome: "staged" | "duplicate";
  fingerprint: string;
  rolloverAt?: string;
  late?: boolean;
}

/**
 * Take a new certificate into the engine: validate it, stage its pin on every
 * agent and schedule the rollover. Call under the rotation lock.
 */
async function acceptNewCertificateLocked(certPem: string, keyPem: string, source: CertRecord["source"], actor: string, now: Date): Promise<AcceptResult> {
  const cfg = await configStore.get();
  const info = preflightCertRotation(certPem, keyPem); // 400 on a bad pair or an expired cert
  const state = await readState();

  if (info.newFingerprint === state.pending?.fingerprint || info.newFingerprint === state.current?.fingerprint
      || info.newFingerprint === getServerCertFingerprint()) {
    return { outcome: "duplicate", fingerprint: info.newFingerprint };
  }
  if (state.phase === "rolledOver") {
    throw new AppError(409, `The previous certificate change is still finishing: its old pin retires on ${state.previous?.notAfter ?? "its expiry"}. Leave the new files in place; they are taken then.`);
  }

  const live = liveCert(state);
  const newNotAfter = info.newExpiresAt ? new Date(info.newExpiresAt) : null;
  if (live.notAfter && newNotAfter && newNotAfter.getTime() <= live.notAfter.getTime()) {
    throw new AppError(400, `The new certificate expires ${newNotAfter.toISOString()}, no later than the live one (${live.notAfter.toISOString()})`);
  }
  // A dropped certificate must keep serving every live name (a wrong file is
  // the likely mistake). An ACME one carries exactly the names configured —
  // changing them is how an operator renames the server.
  const missing = source === "folder" ? uncoveredNames([...(info.newCn ? [info.newCn] : []), ...info.newDnsSans], live.names) : [];
  if (missing.length > 0) {
    throw new AppError(400, `The new certificate does not cover ${missing.join(", ")}, which the live certificate serves`);
  }

  await stageCertPin(info.newFingerprint, actor);
  // A pending certificate that never went live is replaced: its pin goes.
  if (state.pending && state.pending.fingerprint !== info.newFingerprint) {
    await retireCertPin(state.pending.fingerprint, actor);
  }

  const { at, late } = computeRolloverAt(live.notAfter, cfg.rolloverThresholdDays, now);
  const record: CertRecord = {
    certPem,
    keySealed: sealValue(keyPem),
    fingerprint: info.newFingerprint,
    cn: info.newCn,
    dnsSans: info.newDnsSans,
    notAfter: info.newExpiresAt ?? "",
    source,
    receivedAt: now.toISOString(),
  };
  await stateStore.save({
    ...state,
    phase: "staged",
    pending: record,
    replaces: { fingerprint: live.fingerprint, notAfter: live.notAfter?.toISOString() ?? null },
    rolloverAt: at.toISOString(),
    lastError: null,
  });
  await logEvent({
    action: "cert_renewal.staged",
    level: late ? "warning" : "info",
    actor,
    resourceType: "certificate",
    resourceName: "proxy-leaf",
    message: late
      ? `New certificate ${info.newFingerprint} arrived after the Rollover Threshold; it goes live now, and agents that have not picked up its pin yet lose their connection`
      : `New certificate ${info.newFingerprint} staged on every agent; it goes live ${at.toISOString()}`,
    details: { fingerprint: info.newFingerprint, notAfter: info.newExpiresAt, rolloverAt: at.toISOString(), late, source },
  });
  return { outcome: "staged", fingerprint: info.newFingerprint, rolloverAt: at.toISOString(), late };
}

/** The live certificate: the engine's current one, else what this node serves. */
function liveCert(state: CertRotationState): { fingerprint: string | null; notAfter: Date | null; names: string[] } {
  if (state.current) {
    return {
      fingerprint: state.current.fingerprint,
      notAfter: state.current.notAfter ? new Date(state.current.notAfter) : null,
      names: state.current.dnsSans.length ? state.current.dnsSans : state.current.cn ? [state.current.cn] : [],
    };
  }
  const expiry = getServerCertExpiry();
  const hn = getServerCertHostnames();
  return {
    fingerprint: getServerCertFingerprint(),
    notAfter: expiry ? new Date(expiry) : null,
    names: hn ? (hn.dnsSans.length ? hn.dnsSans : hn.cn ? [hn.cn] : []) : [],
  };
}

// ─── Schedule ──────────────────────────────────────────────────────────────

/** Advance the state machine by at most one step per due transition. Call under the lock. */
async function advanceLocked(now: Date): Promise<void> {
  let state = await readState();

  // A staged change follows the Rollover Threshold as it is NOW: an operator
  // who changes it while a certificate is staged means the change in progress
  // too ("goes live with this many days left"). A time already past rolls over
  // below, at once, exactly like a late arrival.
  if (state.phase === "staged" && state.pending && state.rolloverAt) {
    const cfg = await configStore.get();
    const stored = Date.parse(state.rolloverAt);
    const { at, late } = computeRolloverAt(state.replaces?.notAfter ? new Date(state.replaces.notAfter) : null, cfg.rolloverThresholdDays, now);
    const target = late ? Math.min(stored, now.getTime()) : at.getTime();
    if (target !== stored) {
      const rolloverAt = new Date(target).toISOString();
      state = { ...state, rolloverAt };
      await stateStore.save(state);
      await logEvent({
        action: "cert_renewal.rescheduled",
        level: late ? "warning" : "info",
        actor: "system",
        resourceType: "certificate",
        resourceName: "proxy-leaf",
        message: late
          ? `The Rollover Threshold (${cfg.rolloverThresholdDays} days) has already passed for certificate ${state.pending!.fingerprint}; it goes live now`
          : `Certificate ${state.pending!.fingerprint} now goes live ${rolloverAt} (Rollover Threshold ${cfg.rolloverThresholdDays} days)`,
        details: { fingerprint: state.pending!.fingerprint, before: new Date(stored).toISOString(), rolloverAt, rolloverThresholdDays: cfg.rolloverThresholdDays },
      });
    }
  }

  if (state.phase === "staged" && state.pending && state.rolloverAt && now.getTime() >= Date.parse(state.rolloverAt)) {
    const replaced = state.replaces;
    state = {
      ...state,
      phase: "rolledOver",
      current: state.pending,
      pending: null,
      replaces: null,
      rolloverAt: null,
      liveAt: now.toISOString(),
      previous: replaced?.fingerprint ? { fingerprint: replaced.fingerprint, notAfter: replaced.notAfter ?? now.toISOString() } : null,
    };
    await stateStore.save(state);
    const summary = await getCertPinSummary();
    const entry = summary.pins.find((p) => p.pin === state.current!.fingerprint);
    await logEvent({
      action: "cert_renewal.rolled_over",
      level: "info",
      actor: "system",
      resourceType: "certificate",
      resourceName: "proxy-leaf",
      message: `Certificate ${state.current!.fingerprint} is now live; ${entry?.reported ?? 0} of ${summary.totalActiveAgents} agent(s) have reported its pin`,
      details: { fingerprint: state.current!.fingerprint, previous: state.previous, reported: entry?.reported ?? 0, totalActiveAgents: summary.totalActiveAgents },
    });
  }

  if (state.phase === "rolledOver") {
    const retireAt = state.previous ? Date.parse(state.previous.notAfter) : now.getTime();
    if (now.getTime() >= retireAt) {
      if (state.previous && state.current) {
        await retireCertPin(state.previous.fingerprint, "system", {
          rollover: { liveAt: new Date(state.liveAt ?? now.toISOString()), livePin: state.current.fingerprint },
        });
      }
      await stateStore.save({ ...state, phase: "idle", previous: null });
    }
  }
}

/**
 * Why an ACME order is due now, or null. Due: an operator's Renew now; the
 * live certificate inside the Renewal Threshold, or of unknown expiry; or a
 * configured name the live certificate does not cover. Only while idle — a
 * change already under way finishes first — and not before the retry time
 * of a failed order (Renew now overrides that).
 */
export function acmeOrderDue(
  state: Pick<CertRotationState, "phase" | "renewNowRequested" | "acmeNextAttemptAt">,
  live: { notAfter: Date | null; names: string[] },
  names: string[],
  renewalThresholdDays: number,
  now: Date,
): string | null {
  if (state.phase !== "idle") return null;
  if (state.renewNowRequested) return "Renew now";
  if (state.acmeNextAttemptAt && now.getTime() < Date.parse(state.acmeNextAttemptAt)) return null;
  if (!live.notAfter) return "the live certificate's expiry is unknown";
  const daysLeft = (live.notAfter.getTime() - now.getTime()) / DAY_MS;
  if (daysLeft <= renewalThresholdDays) return `the live certificate expires in ${Math.max(0, Math.floor(daysLeft))} day(s)`;
  const missing = uncoveredNames(live.names, names);
  if (missing.length) return `the live certificate does not cover ${missing.join(", ")}`;
  return null;
}

async function maybeIssueLocked(cfg: CertRenewalConfig, now: Date): Promise<void> {
  const state = await readState();
  const reason = acmeOrderDue(state, liveCert(state), cfg.acme.names, cfg.renewalThresholdDays, now);
  if (!reason) return;
  try {
    const issued = await issueCertificate(cfg.acme);
    await stateStore.save({ ...(await readState()), renewNowRequested: false, acmeFailures: 0, acmeNextAttemptAt: null });
    await logEvent({
      action: "cert_renewal.issued",
      level: "info",
      actor: "system",
      resourceType: "certificate",
      resourceName: "proxy-leaf",
      message: `ACME issued a certificate for ${cfg.acme.names.join(", ")} (${reason})`,
      details: { directoryUrl: cfg.acme.directoryUrl, names: cfg.acme.names, challenge: cfg.acme.challenge, reason },
    });
    await acceptNewCertificateLocked(issued.certPem, issued.keyPem, "acme", "system", now);
  } catch (err) {
    const latest = await readState();
    const failures = latest.acmeFailures + 1;
    const next = new Date(now.getTime() + acmeRetryDelayMs(failures));
    const message = `ACME renewal failed (${reason}): ${(err as Error).message}`.slice(0, 1000);
    await stateStore.save({
      ...latest,
      renewNowRequested: false,
      acmeFailures: failures,
      acmeNextAttemptAt: next.toISOString(),
      lastError: { message, at: now.toISOString() },
    });
    await logEvent({
      action: "cert_renewal.renew_failed",
      level: "warning",
      actor: "system",
      resourceType: "certificate",
      resourceName: "proxy-leaf",
      message: `${message}. Next try ${next.toISOString()}.`,
      details: { failures, nextAttemptAt: next.toISOString(), directoryUrl: cfg.acme.directoryUrl, names: cfg.acme.names },
    });
  }
}

/** Renew now: the next tick orders regardless of thresholds and backoff. Runs that tick at once. */
export async function requestRenewNow(actor: string): Promise<void> {
  const cfg = await configStore.get();
  if (cfg.source !== "acme") throw new AppError(409, "Renew now needs ACME as the certificate source");
  const state = await readState();
  if (state.phase !== "idle") throw new AppError(409, `A certificate change is already under way (${state.phase})`);
  await stateStore.save({ ...state, renewNowRequested: true });
  await logEvent({
    action: "cert_renewal.renew_requested",
    level: "info",
    actor,
    resourceType: "certificate",
    resourceName: "proxy-leaf",
    message: "Renew now requested",
  });
  // An order can take minutes (DNS propagation); the caller polls the status.
  void runCertRenewalTick().catch((err) => logger.error({ err }, "Renew now tick failed"));
}

/** One "no new certificate has arrived" warning per live certificate, past the Renewal Threshold. */
async function warnIfOverdueLocked(now: Date): Promise<void> {
  const cfg = await configStore.get();
  const state = await readState();
  if (state.phase !== "idle") return;
  const live = liveCert(state);
  if (!live.fingerprint || !live.notAfter || state.overdueWarnedFor === live.fingerprint) return;
  const daysLeft = (live.notAfter.getTime() - now.getTime()) / DAY_MS;
  if (daysLeft > cfg.renewalThresholdDays) return;
  await stateStore.save({ ...state, overdueWarnedFor: live.fingerprint });
  await logEvent({
    action: "cert_renewal.overdue",
    level: "warning",
    actor: "system",
    resourceType: "certificate",
    resourceName: "proxy-leaf",
    message: `No new certificate has arrived and the live one expires in ${Math.max(0, Math.floor(daysLeft))} day(s) (${live.notAfter.toISOString()})`,
    details: { fingerprint: live.fingerprint, notAfter: live.notAfter.toISOString(), renewalThresholdDays: cfg.renewalThresholdDays },
  });
}

// ─── Watched folder ────────────────────────────────────────────────────────

function importFolderPath(cfg: CertRenewalConfig): string {
  return cfg.folderPath ?? CERT_IMPORT_DIR;
}

function ensureImportFolder(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o770 });
}

/**
 * Take cert.pem + key.pem from the watched folder. Files that fail to parse
 * are left alone while young (still being copied) and rejected once settled.
 * Accepted and duplicate files are deleted — the database keeps the sealed
 * key; a rejected cert is kept as rejected-<time>-cert.pem, its key deleted.
 */
async function scanImportFolderLocked(cfg: CertRenewalConfig, now: Date): Promise<void> {
  const dir = importFolderPath(cfg);
  ensureImportFolder(dir);
  const certPath = join(dir, CERT_FILE);
  const keyPath = join(dir, KEY_FILE);
  if (!existsSync(certPath) || !existsSync(keyPath)) return;

  const newest = Math.max(statSync(certPath).mtimeMs, statSync(keyPath).mtimeMs);
  const settled = now.getTime() - newest >= IMPORT_SETTLE_MS;
  const certPem = readFileSync(certPath, "utf8");
  const keyPem = readFileSync(keyPath, "utf8");

  try {
    const result = await acceptNewCertificateLocked(certPem, keyPem, "folder", "system", now);
    removeQuietly(certPath);
    removeQuietly(keyPath);
    if (result.outcome === "duplicate") logger.info({ fingerprint: result.fingerprint }, "Cert import: already have this certificate; files removed");
  } catch (err) {
    const status = typeof (err as { httpStatus?: unknown })?.httpStatus === "number" ? (err as { httpStatus: number }).httpStatus : 500;
    if (status === 409) { await recordError((err as Error).message, now); return; } // wait, keep files
    if (status === 400 && !settled) return; // probably mid-copy
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    try { renameSync(certPath, join(dir, `rejected-${stamp}-cert.pem`)); } catch { removeQuietly(certPath); }
    removeQuietly(keyPath);
    await recordError((err as Error).message, now);
    await logEvent({
      action: "cert_renewal.import_rejected",
      level: "warning",
      actor: "system",
      resourceType: "certificate",
      resourceName: "proxy-leaf",
      message: `Certificate in ${dir} was rejected: ${(err as Error).message}`,
      details: { folder: dir, node: hostname() },
    });
  }
}

function removeQuietly(path: string): void {
  try { unlinkSync(path); } catch { /* already gone */ }
}

async function recordError(message: string, now: Date): Promise<void> {
  const state = await readState();
  await stateStore.save({ ...state, lastError: { message, at: now.toISOString() } });
}

// ─── Local install (every web node) ────────────────────────────────────────

let lastInstallFailureFp: string | null = null;

/**
 * Install the engine's current certificate on this node when it serves
 * something else. Only while a source is configured: switching the source off
 * (a manual rotation does) hands the certificate back to the operator.
 */
async function installLocalIfNeeded(cfg: CertRenewalConfig, state: CertRotationState): Promise<void> {
  if (cfg.source === "off" || !state.current) return;
  if (getServerCertFingerprint() === state.current.fingerprint) return;
  const keyPem = openValue(state.current.keySealed);
  if (!keyPem) {
    logger.error("Cert install: the stored private key could not be opened (POLARIS_SECRET_KEY changed?)");
    return;
  }
  try {
    const result = await installServerCert(state.current.certPem, keyPem);
    invalidateCertInfoCache();
    if (!result.ok) throw new Error(result.wrapperOutput);
    lastInstallFailureFp = null;
    await logEvent({
      action: "cert_renewal.installed",
      level: "info",
      actor: "system",
      resourceType: "certificate",
      resourceName: hostname(),
      message: `Installed certificate ${state.current.fingerprint} on ${hostname()} (${result.method})`,
      details: { fingerprint: state.current.fingerprint, method: result.method },
    });
  } catch (err) {
    if (lastInstallFailureFp === state.current.fingerprint) return;
    lastInstallFailureFp = state.current.fingerprint;
    await logEvent({
      action: "cert_renewal.install_failed",
      level: "warning",
      actor: "system",
      resourceType: "certificate",
      resourceName: hostname(),
      message: `Could not install certificate ${state.current.fingerprint} on ${hostname()}: ${(err as Error).message}`.slice(0, 1000),
    });
  }
}

// ─── Status (API + status.json) ────────────────────────────────────────────

export interface CertRenewalStatus {
  config: ReturnType<typeof maskConfig>;
  phase: CertRotationPhase;
  acme: {
    presets: Record<string, string>;
    records: Array<{ name: string; record: string; cname: string | null }>;
    failures: number;
    nextAttemptAt: string | null;
    renewNowRequested: boolean;
    /** This node's HTTP-01 listener, as of its last sync. */
    httpListener: HttpListenerState;
  };
  live: { fingerprint: string | null; notAfter: string | null; names: string[] };
  pending: { fingerprint: string; notAfter: string; receivedAt: string; source: string; rolloverAt: string | null; agentsReported: number; agentsTotal: number } | null;
  previous: { fingerprint: string; notAfter: string; retiresAt: string } | null;
  liveAt: string | null;
  lastError: { message: string; at: string } | null;
  availability: {
    proxyMode: boolean;
    installMethod: "wrapper" | "directory" | null;
    folder: { path: string; exists: boolean; writable: boolean };
    nsupdate: boolean;
  };
}

export async function getCertRenewalStatus(): Promise<CertRenewalStatus> {
  const [cfg, state] = await Promise.all([configStore.get(), readState()]);
  const live = liveCert(state);
  let pending: CertRenewalStatus["pending"] = null;
  if (state.pending) {
    const summary = await getCertPinSummary();
    const entry = summary.pins.find((p) => p.pin === state.pending!.fingerprint);
    pending = {
      fingerprint: state.pending.fingerprint,
      notAfter: state.pending.notAfter,
      receivedAt: state.pending.receivedAt,
      source: state.pending.source,
      rolloverAt: state.rolloverAt,
      agentsReported: entry?.reported ?? 0,
      agentsTotal: summary.totalActiveAgents,
    };
  }
  const folder = importFolderPath(cfg);
  return {
    config: maskConfig(cfg),
    phase: state.phase,
    acme: {
      presets: ACME_DIRECTORY_PRESETS,
      records: challengeRecords(cfg.acme),
      failures: state.acmeFailures,
      nextAttemptAt: state.acmeNextAttemptAt,
      renewNowRequested: state.renewNowRequested,
      httpListener: lastHttpListener,
    },
    live: { fingerprint: live.fingerprint, notAfter: live.notAfter?.toISOString() ?? null, names: live.names },
    pending,
    previous: state.previous ? { ...state.previous, retiresAt: state.previous.notAfter } : null,
    liveAt: state.liveAt,
    lastError: state.lastError,
    availability: {
      proxyMode: isProxyMode(),
      installMethod: serverCertInstallMethod(),
      folder: { path: folder, exists: existsSync(folder), writable: isWritable(folder) },
      nsupdate: nsupdateAvailable(),
    },
  };
}

function isWritable(dir: string): boolean {
  try { accessSync(dir, fsConstants.W_OK); return true; } catch { return false; }
}

/**
 * status.json in the watched folder, for the script that delivers the
 * certificate (and, behind a load balancer, binds it there): the phase, the
 * pending certificate's rollover time and how many agents have reported its
 * pin. No secrets.
 */
function writeStatusFile(dir: string, status: CertRenewalStatus): void {
  const body = JSON.stringify({
    updatedAt: new Date().toISOString(),
    node: hostname(),
    phase: status.phase,
    live: status.live,
    pending: status.pending,
    previous: status.previous,
    lastError: status.lastError,
  }, null, 2);
  const tmp = join(dir, `.${STATUS_FILE}.tmp`);
  writeFileSync(tmp, body, { mode: 0o644 });
  renameSync(tmp, join(dir, STATUS_FILE));
}

// ─── HTTP-01 listener ──────────────────────────────────────────────────────

const LIVE_NGINX_CONF = "/etc/nginx/conf.d/polaris.conf";
const CHALLENGE_LOCATION = "location ^~ /.well-known/acme-challenge/";

/**
 * This node's HTTP-01 listener, as the card shows it:
 *   off         — not wanted, and nginx carries none
 *   active      — nginx on this node carries it
 *   static      — no wrapper: the nginx in front is not one Polaris renders
 *                 (a container's shipped config, or the operator's own proxy)
 *   needs-adopt — nginx is not in managed mode, so Polaris will not rewrite it
 *   failed      — applying the config failed (see the Event)
 */
type HttpListenerState ="off" | "active" | "static" | "needs-adopt" | "failed";

const LISTENER_RETRY_MS = 60 * 60 * 1000;
let lastHttpListener: HttpListenerState = "off";
let lastListenerFailure: { key: string; at: number } | null = null;

/** The HTTP-01 listener a configuration wants nginx to carry, or null. */
export function desiredAcmeHttp(cfg: CertRenewalConfig): ProxyConfigAcmeHttp | null {
  if (cfg.source !== "acme" || cfg.acme.challenge !== "http-01" || cfg.acme.names.length === 0) return null;
  return { port: cfg.acme.httpPort, names: [...cfg.acme.names] };
}

function sameAcmeHttp(a: ProxyConfigAcmeHttp | null, b: ProxyConfigAcmeHttp | null): boolean {
  if (!a || !b) return a === b;
  return a.port === b.port && a.names.join(" ") === b.names.join(" ");
}

/** Whether a rendered nginx file carries exactly this listener (or none, for null). */
export function liveConfigCarries(text: string, want: ProxyConfigAcmeHttp | null): boolean {
  const has = text.includes(CHALLENGE_LOCATION);
  if (!want) return !has;
  return has && text.includes(`listen ${want.port};`) && text.includes(`server_name ${want.names.join(" ")};`);
}

/**
 * Keep nginx's HTTP-01 listener in step with the renewal settings (rule 222).
 * proxyConfig.acmeHttp is the install-wide record, so the update-time render
 * and every later apply keep the block; each node with the wrapper re-applies
 * its own config when its live file disagrees, so HA nodes converge within a
 * tick. A failed apply is reported once per wanted listener, not every tick.
 */
async function syncHttpChallengeListener(cfg: CertRenewalConfig): Promise<HttpListenerState> {
  const want = desiredAcmeHttp(cfg);
  const proxy = await getProxyConfig();
  if (!sameAcmeHttp(proxy.acmeHttp, want)) await saveProxyConfig({ acmeHttp: want });

  if (!isWrapperAvailable()) return (lastHttpListener = want ? "static" : "off");
  if (!proxy.managedMode) return (lastHttpListener = want ? "needs-adopt" : "off");

  let live = "";
  try { live = readFileSync(LIVE_NGINX_CONF, "utf8"); } catch { /* unreadable: apply below */ }
  if (liveConfigCarries(live, want)) {
    lastListenerFailure = null;
    return (lastHttpListener = want ? "active" : "off");
  }

  // Every apply leaves a polaris.conf.bak.<time> behind (the wrapper's
  // rollback copy), so a failing one is retried hourly, not every tick.
  const key = JSON.stringify(want);
  if (lastListenerFailure?.key === key && Date.now() - lastListenerFailure.at < LISTENER_RETRY_MS) {
    return (lastHttpListener = "failed");
  }
  const result = await applyProxyConfig();
  if (result.ok) {
    lastListenerFailure = null;
    await logEvent({
      action: "cert_renewal.http_listener_applied",
      level: "info",
      actor: "system",
      resourceType: "setting",
      resourceName: "proxyConfig",
      message: want
        ? `nginx on ${hostname()} now answers ACME HTTP-01 challenges on port ${want.port}`
        : `nginx on ${hostname()} no longer answers ACME HTTP-01 challenges`,
    });
    return (lastHttpListener = want ? "active" : "off");
  }
  const repeat = lastListenerFailure?.key === key;
  lastListenerFailure = { key, at: Date.now() };
  if (!repeat) {
    await logEvent({
      action: "cert_renewal.http_listener_failed",
      level: "warning",
      actor: "system",
      resourceType: "setting",
      resourceName: "proxyConfig",
      message: `Could not ${want ? "add" : "remove"} the ACME HTTP-01 listener on ${hostname()}: ${result.wrapperOutput}`.slice(0, 1000),
    });
  }
  return (lastHttpListener = "failed");
}

// ─── The tick ──────────────────────────────────────────────────────────────

/**
 * One pass, every web node: under the install-wide lock take a dropped
 * certificate and advance the schedule; then, on this node, install the
 * current certificate if it serves another and refresh status.json.
 */
export async function runCertRenewalTick(now: Date = new Date()): Promise<void> {
  const cfg = await configStore.get();
  if (!isProxyMode()) return;
  // Before the source check: switching ACME off must also take the listener away.
  try {
    await syncHttpChallengeListener(cfg);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "ACME HTTP-01: could not sync the nginx listener");
  }
  if (cfg.source === "off") return;

  await withTryAdvisoryLock(LOCK_CLASSID, LOCK_OBJID, async () => {
    if (cfg.source === "folder") await scanImportFolderLocked(cfg, now);
    if (cfg.source === "acme") await maybeIssueLocked(cfg, now);
    await advanceLocked(now);
    // ACME reports its own failures (cert_renewal.renew_failed).
    if (cfg.source === "folder") await warnIfOverdueLocked(now);
  });

  const state = await readState();
  if (state.phase !== "staged") await installLocalIfNeeded(cfg, state);

  if (cfg.source === "folder") {
    try {
      writeStatusFile(importFolderPath(cfg), await getCertRenewalStatus());
    } catch (err) {
      logger.warn({ err: (err as Error).message }, "Cert import: could not write status.json");
    }
  }
}

/**
 * A manual rotation hands the certificate back to the operator: the engine is
 * switched off so its next tick cannot reinstall its own certificate over the
 * uploaded one. A pending certificate's staged pin is left for the operator.
 */
export async function disableForManualRotation(actor: string): Promise<boolean> {
  const cfg = await configStore.get();
  if (cfg.source === "off") return false;
  await saveCertRenewalConfig({ source: "off" }, actor);
  const state = await readState();
  await stateStore.save({ ...state, phase: "idle", pending: null, replaces: null, rolloverAt: null, current: null, previous: null });
  return true;
}

/** Test seam. */
export function __resetCertRotationForTests(): void {
  configStore.invalidate();
  stateStore.invalidate();
  lastInstallFailureFp = null;
  lastHttpListener = "off";
  lastListenerFailure = null;
}
