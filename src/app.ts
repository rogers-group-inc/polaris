/**
 * src/app.ts — Full application server (extracted from index.ts)
 *
 * Only imported when DATABASE_URL is configured (setup is complete).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import session from "express-session";
import pgSession from "connect-pg-simple";
import pg from "pg";
import helmet from "helmet";
import compression from "compression";
import rateLimit, { MemoryStore } from "express-rate-limit";
import { router } from "./api/router.js";
import { pwaRouter } from "./api/routes/pwa.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The running version, as the branding payload reports it — the ?v= the
// shipped brand art is requested with (the /img/brand mount below).
const APP_VERSION: string = getAppVersion();
import { errorHandler } from "./api/middleware/errorHandler.js";
import { rejectBrotliBody } from "./api/middleware/rejectBrotliBody.js";
import { csrfMiddleware } from "./api/middleware/csrf.js";
import { AppError } from "./utils/errors.js";
import { logger } from "./utils/logger.js";
import { resolveTrustProxy } from "./utils/trustProxy.js";
import { buildHelmetOptions } from "./utils/securityHeaders.js";
import { validateRuntimeConfiguration } from "./utils/runtimeConfig.js";
import { isProxyMode } from "./utils/proxyMode.js";
import { UPLOADS_DIR } from "./utils/paths.js";
import { isAzureSsoConfiguredAsync, getSsoSettings } from "./services/azureAuthService.js";
import { isLoginSourceAllowed } from "./services/loginAccessService.js";
import { isApiDocsSourceAllowed } from "./services/apiDocsAccessService.js";
import { logEvent } from "./services/eventLogService.js";
import { getBranding, logoCacheControl } from "./services/brandingService.js";
import { getAppVersion } from "./utils/version.js";
import { isOidcEnabled } from "./services/oidcAuthService.js";
import { isEntraProxyLoginAvailable } from "./services/entraProxyAuthService.js";
import { stripUntrustedEntraProxyHeaders } from "./api/middleware/entraProxyHeaders.js";
import { acmeChallengeLimiter, assetLinkLimiter } from "./api/middleware/rateLimits.js";
import {
  renderMetrics,
  startHttpRequestTimer,
  incHttpInFlight,
  decHttpInFlight,
  statusToClass,
  recordActiveInstanceConflict,
} from "./metrics.js";
// Background jobs are NOT statically imported here — importing a job module
// runs its self-start side effect, which must be gated by process role. They
// are dynamically imported per-role in startBackgroundJobs() below.
import { roleConfig, type RoleConfig } from "./utils/role.js";
import { startDiscoveryScheduler } from "./jobs/discoveryScheduler.js";
import { ensureRegistryLoaded } from "./services/oidRegistry.js";
import { detectTimescale, migrateToHypertables } from "./services/timescaleService.js";
import { initializeQueue, listenNotifyEnabled, startPgbossWorkers, startDiscoveryWorker, startScanWorker, startQueueProducer, stopPgbossWorkers } from "./services/queueService.js";
import { runDiscovery } from "./services/discovery/discoveryEngine.js";
import { runScan } from "./services/networkScanRunner.js";
import { startSampleWriteBuffer, shutdownFlushSampleBuffers } from "./services/sampleWriteBuffer.js";
import { startProbePatchBuffer, shutdownFlushProbePatchBuffer } from "./services/probePatchBuffer.js";
import { runStartupDiskCheck } from "./utils/startupDiskCheck.js";
import { runSchemaSanityCheck } from "./utils/schemaSanityCheck.js";
import { getDbConnectionMode } from "./utils/dbConnections.js";
import { checkReadiness } from "./utils/readinessCheck.js";
import { checkActiveInstanceConflict, releaseActiveInstance } from "./services/haHeartbeatService.js";
import { startMetricsOnlyServer } from "./utils/metricsServer.js";
import { recordDbConnectionMode, setDbPoolRoleCapacity } from "./metrics.js";
import { startFmgActivityHeartbeat } from "./services/fmgActivityService.js";
import { rememberLoginTarget } from "./utils/loginRedirect.js";
import { canonicalRoutePath, nonCanonicalRequestPath } from "./utils/routePath.js";
import { isPhoneUserAgent, resolveAssetOpenTarget, resolveBlockOpenTarget, resolveNetworkOpenTarget } from "./utils/assetOpenLink.js";
import { bearerSatisfies, healthToken, metricsToken } from "./utils/endpointTokens.js";
import { derivePolarisPort } from "./utils/publicUrl.js";

// Fail-fast environment validation runs BEFORE any listener binds, before
// pg-boss init, before sample buffers start. Throws on misconfiguration
// (e.g. POLARIS_PROXY_CERT_PATH set without POLARIS_PUBLIC_URL) so systemd's
// Restart=on-failure cycles the unit cleanly instead of leaving a half-
// initialized listener open. See src/utils/runtimeConfig.ts.
validateRuntimeConfiguration();

// Stamp the detected DB connection topology once at boot so operators (and
// `/metrics` scrapes) can confirm Polaris recognized their PgBouncer setup
// without reading logs. The mode is constant for the life of the process.
{
  const mode = getDbConnectionMode();
  recordDbConnectionMode(mode);
  if (mode === "pgbouncer") {
    logger.info(
      "DB connection mode: PgBouncer detected. Application queries through DATABASE_URL; pg-boss / pg_dump / pg_stat_activity through POLARIS_DB_DIRECT_URL.",
    );
  } else {
    logger.info("DB connection mode: direct to PostgreSQL.");
  }
}

// Warm the symbolic-OID registry once at startup so the first monitor tick
// can resolve vendor MIB symbols without paying a load on the hot path. Errors
// are non-fatal — the registry will lazily reload on the next resolve() call.
ensureRegistryLoaded().catch((err) => {
  logger.warn({ err: err?.message }, "OID registry warm-up failed");
});

// Process role gates which subsystems boot here (see src/utils/role.ts).
// Unset POLARIS_ROLE => "all" => every capability on => today's single-process
// behavior. web = HTTP + singleton schedulers + migrations; monitor = pg-boss
// monitor consumers + write buffers; discovery = pg-boss discovery consumer.
const cfg = roleConfig();
logger.info(
  {
    role: cfg.role,
    runsHttp: cfg.runsHttp,
    runsMonitorConsumers: cfg.runsMonitorConsumers,
    runsDiscoveryConsumers: cfg.runsDiscoveryConsumers,
    runsSchedulers: cfg.runsSchedulers,
    runsMigrations: cfg.runsMigrations,
  },
  `Polaris process role: ${cfg.role}`,
);

// Capacity Advisor sanity check: the web role sizes pools + max_connections
// using POLARIS_MONITOR_REPLICAS to know the group's process count. Pre-Phase-3
// fresh installs (and any -nodb install before this fix) didn't write the var,
// so the advisor silently degrades to single-process math and over-recommends
// per-process DATABASE_POOL_SIZE / under-recommends max_connections. Warn loudly
// when we detect the gap so operators can `echo POLARIS_MONITOR_REPLICAS=N >>
// /opt/polaris/.env` and restart.
if (cfg.role === "web") {
  const replicasRaw = (process.env.POLARIS_MONITOR_REPLICAS ?? "").trim();
  const replicas = Number.parseInt(replicasRaw, 10);
  if (!replicasRaw || !Number.isFinite(replicas) || replicas < 1) {
    logger.warn(
      { POLARIS_MONITOR_REPLICAS: replicasRaw || "(unset)" },
      "POLARIS_MONITOR_REPLICAS is unset on the web role — Capacity Advisor will assume single-process and mis-size DATABASE_POOL_SIZE + PG max_connections. Set it to the number of polaris-monitor@N units enabled (matches --monitor-replicas at install time) in /opt/polaris/.env and restart polaris.target.",
    );
  }
}

// Stamp this process's configured connection capacity under its role label so
// /metrics exposes the per-role footprint — in a multi-process deployment no
// single process sees the whole group, so the Capacity Advisor / Prometheus
// sums these (across roles + monitor-replica instances) against max_connections.
{
  const envInt = (name: string, dflt: number): number => {
    const n = Number.parseInt(process.env[name] ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : dflt;
  };
  const prismaPool = envInt("DATABASE_POOL_SIZE", 25);
  const pgbossPool = envInt("POLARIS_PGBOSS_POOL_SIZE", 20);
  // + the pg-boss LISTEN connection a consuming process holds outside its pool
  // (business rule 180).
  const listener = listenNotifyEnabled() && (cfg.runsMonitorConsumers || cfg.runsDiscoveryConsumers) ? 1 : 0;
  setDbPoolRoleCapacity(cfg.role, prismaPool + pgbossPool + listener);
}

// Warm the monitor-queue mode cache at startup so the dispatcher in
// `monitorAssets.ts` and the capacity snapshot both see the same value, then
// start the pg-boss surfaces this role needs: monitor consumers
// (runsMonitorConsumers), the discovery consumer (runsDiscoveryConsumers), and
// the producer connection so schedulers can publish (runsSchedulers).
// initializeQueue() runs in every role (cheap cache warm). Non-fatal — failure
// leaves Polaris on the cursor (default) queue.
void (async () => {
  try {
    await initializeQueue();
    if (cfg.runsMonitorConsumers) {
      await startPgbossWorkers().catch((err) => {
        const msg = String(err?.message || "");
        // Distinguish the most common operator-actionable failure (the role
        // Polaris connects as doesn't own the pgboss schema) from generic
        // pg-boss errors. The actionable error gets a multi-line log entry
        // with the SQL the DBA needs to run; everything else stays a plain
        // warn line.
        if (/permission denied for schema pgboss/i.test(msg)) {
          logger.error(
            { err: msg },
            "pg-boss worker start failed — the polaris DB role does not own the pgboss schema.\n" +
            "Polaris will fall back to in-process cursor mode (suitable for small/medium fleets only).\n" +
            "To enable pg-boss for large fleets, run the following on the polaris database as a Postgres\n" +
            "superuser (psql ... or via your managed-Postgres console), replacing $DB_USER with the\n" +
            "polaris role:\n" +
            "  ALTER SCHEMA pgboss OWNER TO $DB_USER;\n" +
            "  GRANT ALL ON SCHEMA pgboss TO $DB_USER;\n" +
            "  GRANT ALL ON ALL TABLES    IN SCHEMA pgboss TO $DB_USER;\n" +
            "  GRANT ALL ON ALL SEQUENCES IN SCHEMA pgboss TO $DB_USER;\n" +
            "  GRANT ALL ON ALL FUNCTIONS IN SCHEMA pgboss TO $DB_USER;\n" +
            "  ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON TABLES    TO $DB_USER;\n" +
            "  ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO $DB_USER;\n" +
            "  ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON FUNCTIONS TO $DB_USER;\n" +
            "Then restart the polaris service.",
          );
        } else {
          logger.warn({ err: msg }, "pg-boss worker start failed; staying on cursor");
        }
      });
    }
    if (cfg.runsDiscoveryConsumers) {
      await startDiscoveryWorker(runDiscovery).catch((err) => {
        logger.warn({ err: err?.message }, "pg-boss discovery worker start failed");
      });
      // Network Discovery (business rule 34) rides the same role but its OWN
      // queue — POLARIS_DISCOVERY_WORKERS defaults to 2, so a scan sharing that
      // lane would stall integration discovery for the whole fleet.
      await startScanWorker(runScan).catch((err) => {
        logger.warn({ err: err?.message }, "pg-boss network-scan worker start failed");
      });
      // Snapshot per-FmgWorker lane state to the DB every 2 s so the web role
      // can surface "active FMG calls" on the integration card without holding
      // the worker instances itself. See services/fmgActivityService.ts.
      startFmgActivityHeartbeat();
    }
    // Producer connection: schedulers (monitor producer ticks, discovery
    // scheduler) publish jobs, so the web/all role needs a live boss to send
    // through even when it consumes nothing. No-op in cursor mode.
    if (cfg.runsSchedulers && !cfg.runsMonitorConsumers) {
      await startQueueProducer().catch((err) => {
        logger.warn({ err: err?.message }, "pg-boss producer init failed; publishing disabled");
      });
    }
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Queue initialization failed; defaulting to cursor mode");
  }
})();

// Sample-write + probe-patch buffers batch the per-probe sample inserts and
// state updates. The monitor consumers produce them via SNMP/REST probes, AND
// the web role produces them via the Polaris Agent `/samples` + `/probe-now`
// endpoints (mounted on the HTTP listener) — both roles must run the flush
// tick or agent-sourced rows sit in the in-process buffer and only land on
// graceful shutdown. runsWriteBuffers is true for monitor + web (+ all).
if (cfg.runsWriteBuffers) {
  // Sample-write buffer: batches the six append-only sample tables (monitor /
  // telemetry / temperature / interface / storage / ipsec tunnel) into one
  // createMany per 2-second flush window instead of one create per work item.
  startSampleWriteBuffer();
  // Probe-patch buffer: the STATE side of recordProbeResult — one bulk UPDATE
  // FROM VALUES per 2 s window covers every asset's monitorStatus / counters /
  // last-at timestamps instead of one prisma.asset.update per probe.
  startProbePatchBuffer();
}

// Standalone /metrics listener for the non-HTTP roles (monitor, discovery).
// Web/all serve /metrics from the main Express app, so this only fires when
// runsHttp is false AND the operator has set POLARIS_METRICS_PORT. Without
// this, every metric stamped from inside a monitor worker or discovery
// consumer lives in a process Prometheus never scrapes — the symptom is the
// "no data" panels for probe / work-duration / sample-write / discovery /
// FMG-proxy-lane on the Grafana dashboard.
if (!cfg.runsHttp) {
  const rawPort = Number.parseInt(process.env.POLARIS_METRICS_PORT ?? "", 10);
  if (Number.isFinite(rawPort) && rawPort > 0) {
    const bind = process.env.POLARIS_METRICS_BIND || "127.0.0.1";
    void startMetricsOnlyServer(rawPort, bind).catch((err) => {
      logger.error(
        { err: err?.message, port: rawPort, bind },
        "Failed to start metrics-only HTTP listener",
      );
    });
  }
}

// Start role-appropriate background jobs (dynamic imports so a job module's
// self-start side effect only fires in the role that should run it).
void startBackgroundJobs(cfg);

// Graceful shutdown on SIGTERM/SIGINT so in-flight jobs can drain and the
// final buffer flushes land before the process exits. No-op when
// pg-boss never started.
//
// Releasing the active-instance stamp belongs here and not in a crash path:
// a clean stop means nobody is behind that claim any more, so the successor —
// the upgraded container, the restarted unit — boots immediately instead of
// waiting out CONFLICT_WINDOW_MS. A kill -9 still leaves the stamp, which is
// exactly when the window should apply.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    Promise.allSettled([
      shutdownFlushSampleBuffers(),
      shutdownFlushProbePatchBuffer(),
      stopPgbossWorkers(),
      cfg.runsSchedulers ? releaseActiveInstance() : Promise.resolve(false),
    ]).finally(() => process.exit(0));
  });
}

// Detect TimescaleDB once at startup so the prune layer + capacity service
// can dispatch on hypertable status without paying a probe on every call.
// When detected, also convert the six sample tables to hypertables and
// apply the compression policy (idempotent — safe to re-run). Existing data
// is migrated in place during the conversion via `migrate_data => TRUE`,
// taking a brief ACCESS EXCLUSIVE lock per table; the operator sees a
// "Converting sample table to hypertable" log line for each.
//
// Non-fatal — failure leaves Polaris on plain-Postgres prune for the
// affected table(s). Detection is awaited because the migrate step depends
// on the cache being warm; the migrate itself runs as a fire-and-forget
// chain so it doesn't block listen().
detectTimescale()
  .then(() => {
    // The hypertable conversion is schema DDL — run it only where migrations
    // run (web/all), so monitor/discovery replicas don't race on the same
    // ACCESS EXCLUSIVE locks. Detection itself runs in every role (read-only,
    // warms the prune/capacity cache).
    if (cfg.runsMigrations) {
      return migrateToHypertables().catch((err) => {
        logger.warn({ err: err?.message }, "TimescaleDB hypertable migration failed");
      });
    }
  })
  .catch((err) => {
    logger.warn({ err: err?.message }, "TimescaleDB detection failed");
  });

// Boot-time disk diagnostic. Logs a clear "X volume has Y MB free" line for
// every filesystem Polaris/Postgres write to, at info/warn/error level
// depending on free percentage. Catches the "polaris flapping because /var
// is full" case before the operator has to dig through Prisma errors.
// Non-fatal — never blocks startup; the periodic capacityWatch job and
// Maintenance tab carry the same signal at runtime.
void runStartupDiskCheck();

const app = express();

// ─── Trust proxy ────────────────────────────────────────────────────────────
// Resolution: operator-set TRUST_PROXY wins; otherwise proxy mode auto-defaults
// to "1" (first-hop trust); otherwise unset (direct-to-internet, no X-Forwarded-*
// honored — required for that mode because clients can otherwise spoof their IP
// and bypass the login rate limiter). See src/utils/trustProxy.ts.
const trustProxy = resolveTrustProxy();
if (trustProxy !== undefined) {
  app.set("trust proxy", /^\d+$/.test(String(trustProxy)) ? Number(trustProxy) : trustProxy);
}

// ─── Session secret ──────────────────────────────────────────────────────────
// Hard-fail in production if SESSION_SECRET is unset; a predictable fallback
// lets attackers forge session cookies. Dev keeps a fallback for convenience.
function resolveSessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length > 0) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "SESSION_SECRET is required when NODE_ENV=production. Set a long random value in .env before starting the server."
    );
  }
  return "polaris-dev-secret-change-in-production";
}
const SESSION_SECRET = resolveSessionSecret();

// ─── Security headers ────────────────────────────────────────────────────────
// Shared with the Dash wallboard listener — see src/utils/securityHeaders.ts
// for the full CSP rationale (inline-script ban, map-tile img hosts, the
// Screenshot/weather connect-src entries).
app.use(helmet(buildHelmetOptions()));

// ─── Response compression ────────────────────────────────────────────────────
app.use(compression());

// ─── Body parsing with size limits ───────────────────────────────────────────
// Brotli bodies are refused first: the parsers below would decode them, pre-auth
// (CVE-2026-111497 — see the middleware's header).
app.use(rejectBrotliBody);
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" })); // SAML callback posts form-encoded

// ─── Session ─────────────────────────────────────────────────────────────────
const PgStore = pgSession(session);
const sessionPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

app.use(
  session({
    store: new PgStore({
      pool: sessionPool,
      createTableIfMissing: true,
    }),
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      // "auto" sets Secure when the request is HTTPS (including behind a
      // reverse proxy when TRUST_PROXY is set so X-Forwarded-Proto is
      // believed). Removes the need for a FORCE_HTTPS override.
      secure: "auto",
      sameSite: "lax",
      maxAge: 8 * 60 * 60 * 1000, // 8 hours
    },
  })
);

// ─── CSRF protection ─────────────────────────────────────────────────────────
// Must come after session middleware (reads/writes req.session) and before
// any route handler that performs writes.
app.use(csrfMiddleware);

// ─── HTTP request metrics ────────────────────────────────────────────────────
// Tracks `polaris_http_request_duration_seconds` (by method/route/status_class)
// and `polaris_http_in_flight`. Skips /metrics and /health to avoid scrape
// requests showing up as application traffic (/health covers the readiness
// probe too, which a load balancer scrapes every few seconds). The matched Express route
// template is captured at response-finish time so cardinality stays bounded
// — unmatched paths roll up to "unmatched" instead of one series per URL.
app.use((req, res, next) => {
  if (req.path === "/metrics" || req.path.startsWith("/health")) return next();
  incHttpInFlight();
  const stopTimer = startHttpRequestTimer();
  let observed = false;
  const finalize = () => {
    if (observed) return;
    observed = true;
    decHttpInFlight();
    // req.route is populated only when Express matched a route. Combine with
    // baseUrl so /api/v1/assets/:id renders correctly instead of just "/:id".
    const route = req.route?.path
      ? (req.baseUrl ?? "") + (typeof req.route.path === "string" ? req.route.path : "unmatched")
      : "unmatched";
    stopTimer(req.method, route, statusToClass(res.statusCode));
  };
  res.once("finish", finalize);
  res.once("close", finalize);
  next();
});

// ─── Rate limiting ───────────────────────────────────────────────────────────
//
// The budget is TEN GUESSES per 15 minutes, and the mount is a path PREFIX, so
// everything under /api/v1/auth/login shares it: the password, a TOTP code, a
// passkey assertion. That is the intent — they are all ways of guessing at one
// account, and a second factor must not be a fresh allowance.
//
// Two sub-paths are exempted, because spending a guess on them would shrink the
// budget without measuring an attempt:
//
//   /passkey/options    issues a challenge; nothing is being guessed, and one
//                       sign-in costs two requests here (options, then the
//                       assertion). Counting both would halve the real
//                       allowance for passkey users. It carries its own,
//                       roomier limiter (passkeyCeremonyLimiter).
//   /password-change    the last step of an already-complete login, authorized
//                       by a single-use token rather than by anything
//                       guessable. It carries passwordChangeLimiter.
//
// The store is held so tests can clear it: the integration suite drives a dozen
// COMPLETE logins from one address in a few seconds, which no real client does,
// and without this every suite after the tenth would assert against a 429.
const loginRateLimitStore = new MemoryStore();
const LOGIN_LIMIT_EXEMPT = new Set(["/passkey/options", "/password-change"]);
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 attempts per window
  standardHeaders: true,
  legacyHeaders: false,
  store: loginRateLimitStore,
  skip: (req) => LOGIN_LIMIT_EXEMPT.has(req.path),
  message: { error: "Too many login attempts. Please try again in 15 minutes." },
});
app.use("/api/v1/auth/login", loginLimiter);
// /auth/azure/login is deliberately NOT here. It was, until 2026-09-16, and that
// put the SAML entry redirect on the same ten-guess store as the password form:
// a site that spent the budget signing in lost its SSO redirect too, and the
// redirect itself guesses at nothing. It now carries ssoEntryLimiter at the
// route, like its /oidc/login sibling — which also lets CodeQL see the limiter,
// since a prefix mount here is invisible from the route file (alert 90).

/**
 * Test seam: forget every counted login attempt. Never called in production —
 * exported so a suite that legitimately performs more than ten logins can do so
 * without the limiter (correctly) refusing the eleventh.
 */
export function resetLoginRateLimit(): void {
  loginRateLimitStore.resetAll?.();
}

// ─── Entra App Proxy identity-header strip ──────────────────────────────────
// The App Proxy header-SSO identity headers are unsigned; requests not
// arriving from an allowlisted connector address must never be seen carrying
// them. Mounted before every consumer (the auto-login redirect below and the
// /api/v1/auth/entra-proxy routes). Defense in depth — the login route
// re-validates trust itself and never relies on stripping alone.
app.use(stripUntrustedEntraProxyHeaders);

// ─── Non-canonical paths are refused ────────────────────────────────────────
// Every gate below decides on the request path, and express.static at the end
// decodes and normalizes it before reading a file. A path that is not already
// in that form (`/%61pi.html`, `//login.html`, `/./api.html`) is the one way a
// gate and the served file can disagree (re-scan F87), and no page or API
// route Polaris serves is legitimately spelled that way — so it is a 404 here,
// before any gate runs. Under /api/ percent-encoded parameters stay allowed
// (nonCanonicalRequestPath).
app.use((req, res, next) => {
  if (!nonCanonicalRequestPath(req.path)) return next();
  return res.status(404).type("text/plain").send("Not found");
});

// ─── Local login source-IP gate ─────────────────────────────────────────────
// Optional, default OFF (`loginAccessConfig` — Server Settings → Web Server →
// Local Login Access). When enabled, the local login FORM and the password
// endpoints answer only to allowed source IPs.
//
// Why both halves: /login.html is deliberately not in protectedPages (it is
// the anti-lockout path when SSO is down — under "Skip login page" it is
// reached as /login.html?local=1, see the login-page middleware below), so
// gating the page alone would be cosmetic — the form is a plain POST to a
// JSON API that anyone could curl. The page gate is UX; the endpoint gate is
// the control. This gate is mounted ABOVE the skip redirect on purpose: an
// out-of-scope visitor is dropped before that redirect could confirm anything.
//
// Scope: POST /auth/login + /auth/login/totp only. Those carry local AND LDAP
// credentials — both are restricted, by design. Every SSO route (SAML, OIDC,
// App Proxy) is untouched: SSO is the path that must keep working from
// anywhere, which is what makes restricting this one safe.
//
// An unauthorized page request is DROPPED (socket destroyed, no response) —
// the dashServer posture, so a scanner gets no confirmation that a local login
// path exists. The API answers the SAME generic 401 a wrong password gets, for
// the same reason: "you are on the wrong network" is a fact worth learning.
// Fails OPEN on a settings read error (isLoginSourceAllowed) — a DB blip must
// not become the lockout this feature exists to prevent.
// Every path that accepts a LOCAL credential and can end in a session. The
// passkey pair belongs here for exactly the reason the password POST does: a
// passkey is a local-account credential, `/passkeys/login` issues the session
// outright with no password step in front of it, and `/passkeys/login/options`
// is the unauthenticated half that would otherwise stay reachable from
// anywhere. The second-factor variants (/login/passkey*) sit behind the
// password step, which this gate already covers, but are listed too so the
// restriction cannot be sidestepped by resuming a login from a new address.
const LOGIN_CREDENTIAL_PATHS = new Set([
  "/api/v1/auth/login",
  "/api/v1/auth/login/totp",
  "/api/v1/auth/login/passkey",
  "/api/v1/auth/login/passkey/options",
  "/api/v1/auth/login/password-change",
  "/api/v1/auth/passkeys/login",
  "/api/v1/auth/passkeys/login/options",
]);
app.use(async (req, res, next) => {
  // Compared in canonical form: the router below is case-insensitive and ignores
  // a trailing slash, so `POST /api/v1/auth/LOGIN/` reaches the login handler and
  // an exact-string lookup on req.path would have skipped this gate (F166).
  const routePath = canonicalRoutePath(req.path);
  const isLoginPage = routePath === "/login.html";
  const isCredentialPost = req.method === "POST" && LOGIN_CREDENTIAL_PATHS.has(routePath);
  if (!isLoginPage && !isCredentialPost) return next();

  if (await isLoginSourceAllowed(req.ip ?? "")) return next();

  if (isLoginPage) {
    try {
      req.socket?.destroy();
    } catch {
      /* connection already torn down */
    }
    return;
  }
  logEvent({
    action: "auth.login.blocked_source",
    resourceType: "user",
    resourceName: typeof req.body?.username === "string" ? req.body.username.slice(0, 128) : undefined,
    level: "warning",
    message: "Local login refused — source IP outside the configured login-access scope",
    details: { ip: req.ip, userAgent: req.get("user-agent") || undefined },
  });
  return res.status(401).json({ error: "Invalid username or password" });
});

// ─── API documentation source-IP gate ───────────────────────────────────
// GET /api serves developer docs (public/api.html) with NO login — source-IP
// scope is the only gate (the `apiDocsConfig` Setting, edited on Server
// Settings → API Tokens; default enabled, RFC1918 + loopback). Three exact
// paths, because express.static below would otherwise serve public/api.html
// UNGATED at /api.html — the same interception the login gate above does for
// /login.html. Deny = socket destroy (the dash/login-page stealth posture: a
// scanner learns nothing). The gate FAILS CLOSED (isApiDocsSourceAllowed) —
// this fronts an unauthenticated disclosure surface, so a settings-read blip
// hides the docs briefly rather than exposing them; the login gate above
// makes the opposite call for the opposite reason. On managed proxy installs
// nginx renders a matching `location = /api` allow block, but THIS gate is
// authoritative on every install type (dev and Docker included).
// This is an unmounted app.use, so req.path is the full path — /api/v1/*
// never matches the exact-path Set.
const API_DOCS_PATHS = new Set(["/api", "/api.html"]);
app.use(async (req, _res, next) => {
  // Canonical form, for the same reason as the login gate above: `/API` and
  // `/api.HTML` are routed to the docs page too.
  if (!API_DOCS_PATHS.has(canonicalRoutePath(req.path))) return next();
  if (await isApiDocsSourceAllowed(req.ip ?? "")) return next();
  try {
    req.socket?.destroy();
  } catch {
    /* connection already torn down */
  }
});

// The docs page itself — deliberately NOT in protectedPages (no login), and
// registered long before the /api no-store middleware + /api/v1 router mounts,
// which a bare app.get("/api") cannot shadow anyway. Express's non-strict
// routing also matches "/api/".
app.get("/api", (_req, res) => {
  res.set("Cache-Control", "no-store");
  // root + relative name, not one absolute path: sendFile applies its
  // dotfile denial to EVERY segment of a rootless path, so a checkout under
  // a dot-directory (a .claude worktree) 404s the file. With root set, only
  // the name itself is checked — the dashServer.ts dash.html pattern.
  res.sendFile("api.html", { root: path.resolve(__dirname, "..", "public") });
});

// HTTP → HTTPS redirect lived here in pre-Phase-4 Node-HTTPS mode. After
// Phase 4, nginx owns redirects (configured in deploy/nginx/polaris.conf
// via the optional `listen 80;` server block operators can enable); local
// dev runs HTTP-only on 127.0.0.1 so there's nothing to redirect from.

// Inactivity timeout — check and update last activity on every authenticated request
app.use(async (req, res, next) => {
  if (req.session?.userId) {
    const settings = await getSsoSettings().catch(() => ({ autoLogoutMinutes: 0 }));
    if (settings.autoLogoutMinutes > 0) {
      const lastActivity = req.session.lastActivity || 0;
      const idleMs = Date.now() - lastActivity;
      if (lastActivity > 0 && idleMs > settings.autoLogoutMinutes * 60 * 1000) {
        req.session.destroy(() => {});
        if (req.path.startsWith("/api/")) {
          return res.status(401).json({ error: "Session expired due to inactivity" });
        }
        // An idle timeout has to END somewhere — on the form-less signed-out
        // page, not on /login.html, which under "Skip login page" would hand
        // the unattended screen a fresh session via a silent SSO round-trip.
        return res.redirect("/signed-out.html?reason=inactivity");
      }
    }
    req.session.lastActivity = Date.now();
  }
  next();
});

// Mobile UA redirect — phone-class user-agents that hit the dashboard root
// get bounced to /mobile.html, which is the dedicated phone SPA. We only
// redirect "/" and "/index.html" — every other page (assets, subnets, the
// SSO callback handler, etc.) stays untouched so phones can still access
// the desktop UI directly when they need to. The `?desktop=1` query param
// is the escape hatch the mobile app uses on its "Desktop view" link.
//
// The phone-class test itself (`Mobile` / `iPhone` / `iPod`, iPad excluded —
// the reasoning is on PHONE_UA_REGEX) lives in utils/assetOpenLink.ts, shared
// with the asset landing route below so "is this a phone" has one answer.
app.use((req, res, next) => {
  if (req.path !== "/" && req.path !== "/index.html") return next();
  if (req.query.desktop === "1") return next();
  if (isPhoneUserAgent(req.get("user-agent"))) {
    return res.redirect("/mobile.html");
  }
  return next();
});

// Asset landing route — the surface-neutral device link an alert email, the
// `{asset.link}` token and a web push's "Open device" button carry. The link
// is composed once for every reader (business rule 25), so it cannot name a
// front end; this hop picks one per request from the user-agent: a phone goes
// to the mobile SPA's asset detail, anything else to the desktop assets page.
// Before this route the email embedded the desktop URL, and the redirect
// above — which only watches "/" — let it render the full desktop page on a
// phone. `?desktop=1` is honoured for the same reason it is above.
//
// SIGNED OUT, THIS LINK IS THE LOGIN TARGET — not the page it resolves to.
// Both targets name the device in a FRAGMENT, and a browser never sends one to
// the server: left to the desktop page's protectedPages gate, the remembered
// target was a bare "/assets.html", and the reader signed in to the asset list
// with the device they tapped nowhere on screen. The phone lost it the same way
// through SSO — the SPA's own login keeps the hash, but an IdP round trip
// comes back to "/". So a signed-out request remembers THIS path, which has no
// fragment to lose, and after any of the five login paths the browser comes
// back through here and resolves it again. A desktop browser is bounced to
// sign-in from here rather than via /assets.html, whose gate would overwrite
// the target with its own fragment-less URL; a phone still goes to the SPA,
// whose in-app login draws itself (mobile/auth.js clears the cookie when that
// login finishes in the page).
// UA-dependent, so never cacheable; an id that is not a UUID falls through to
// the static handler's 404 rather than redirecting anywhere.
//
// `/networks/:id` and `/blocks/:id` are the same landing for the other two
// things a slide-over shows — the Share button's links (public/js/share-link.js)
// — and behave identically: a block has no phone view, so it always resolves
// to the desktop page.
type OpenTargetResolver = (opts: { id: string; userAgent: string | undefined; desktop: unknown }) => string | null;
function openLinkHandler(resolve: OpenTargetResolver) {
  return (req: express.Request<{ id: string }>, res: express.Response, next: express.NextFunction) => {
    const target = resolve({
      id: req.params.id,
      userAgent: req.get("user-agent"),
      desktop: req.query.desktop,
    });
    if (!target) return next();
    res.set("Cache-Control", "no-store");
    res.set("Vary", "User-Agent");
    if (!req.session?.userId) {
      // originalUrl, not assetOpenPath(id): it keeps `?desktop=1`, so a phone
      // that asked for the desktop still gets it after signing in.
      rememberLoginTarget(req, res, req.originalUrl);
      if (!target.startsWith("/mobile.html")) return sendToSignIn(req, res);
    }
    return res.redirect(target);
  };
}
// Rule 222: ACME HTTP-01. Unauthenticated by design — the CA fetches it over
// plain http:// on port 80 (nginx forwards only this path there). Answers the
// key authorization of a live token from the DB, so any web node can answer;
// a malformed token is a 404 without a query.
app.get("/.well-known/acme-challenge/:token", acmeChallengeLimiter, async (req, res, next) => {
  try {
    const { getHttpChallenge } = await import("./services/acmeService.js");
    const keyAuthorization = await getHttpChallenge(String(req.params.token));
    if (!keyAuthorization) return res.status(404).type("text/plain").send("Not found");
    res.type("text/plain").send(keyAuthorization);
  } catch (err) {
    next(err);
  }
});

app.get("/assets/:id", assetLinkLimiter, openLinkHandler(resolveAssetOpenTarget));
app.get("/networks/:id", assetLinkLimiter, openLinkHandler(resolveNetworkOpenTarget));
app.get("/blocks/:id", assetLinkLimiter, openLinkHandler(resolveBlockOpenTarget));

// Protect dashboard pages — redirect unauthenticated users to login
const protectedPages = ["/", "/index.html", "/ipam.html", "/blocks.html", "/subnets.html", "/reservations.html", "/users.html", "/integrations.html", "/assets.html", "/events.html", "/notifications.html", "/automations.html", "/server-settings.html", "/map.html", "/appmap.html", "/path-monitor.html", "/alert-ack.html", "/device-approve.html"];

// Page-level gating — each protected page requires at least `read` on the
// matching function key. Maps to the same matrix the API guards use, so
// hiding a page also hides the API surface it consumes. A user without
// the requisite permission bounces to "/". Pages not in the map are
// reachable to any authenticated user (the per-tile cards / API requests
// handle their own permission state).
//
// `anyOf` covers a page whose content spans several function keys and is
// usable with any ONE of them — IPAM is IP Blocks + Networks, and a role
// granted only one of the two still has a tab to land on (public/js/ipam.js
// hides the other tab and refuses to default onto it). Keep each entry in
// lockstep with the matching NAV_ITEMS gate in public/js/app.js: the nav gate
// is what stops the sidebar advertising the page, this one is what stops a
// typed URL or a stale bookmark landing on a shell that can only 403.
type PagePermission =
  | { key: string; level: "read" | "write" }
  | { anyOf: { key: string; level: "read" | "write" }[] };
const pageRequiredPermission: Record<string, PagePermission> = {
  // The Authentication settings live on this page (a modal off its header), so
  // a role granted `authentication` alone must be able to reach it — otherwise
  // the key would be ungrantable in practice without also handing over the
  // user list. The page's own sections each gate themselves; an authentication
  // -only caller gets the Authentication button and an empty user table.
  "/users.html":           { anyOf: [{ key: "users", level: "read" }, { key: "authentication", level: "read" }] },
  "/integrations.html":    { key: "integrations",         level: "read" },
  // /notifications.html stays gated forever — already-delivered web-push
  // payloads deep-link to it (Automations rename, 2026-07). Both pages gate on
  // automationManagement since the Alerts LIST left the page (an alert-only
  // viewer following an old deep link bounces to "/", where the Active Alerts
  // widget lives).
  "/notifications.html":   { key: "automationManagement", level: "read" },
  "/automations.html":     { key: "automationManagement", level: "read" },
  // Agent-run path checks. Its own page (sidebar: under Application
  // Map), gated on its own key — in lockstep with the NAV_ITEMS entry.
  "/path-monitor.html":     { key: "pathChecks",   level: "read" },
  // `credentials=write` joins the floor with the ownership dimension on that
  // key (2026-09-04): a role granted "add credentials, edit your own" has to
  // be able to REACH the Credentials tab, and it lives on this page. The page
  // JS already hides every other tab from a non-admin, so this widens the
  // door to exactly the tab the grant is about.
  // `firmware=read` joins it for the same reason (2026-09-25): the Repository
  // tab lives here and is the whole point of that grant (business rule 87).
  "/server-settings.html": { anyOf: [{ key: "serverSettingsSystem", level: "read" }, { key: "credentials", level: "write" }, { key: "firmware", level: "read" }] },
  "/appmap.html":          { key: "applicationMap",       level: "read" },
  // Added 2026-08 alongside the deviceMap=read floor on the /map API mount.
  // Without it a deviceMap=none role could still load the page shell (the nav
  // entry is hidden, but the URL is typeable) and sit on an empty map issuing
  // 403s — the same "gate the page and the API it consumes together" rule the
  // rest of this map follows.
  "/map.html":             { key: "deviceMap",            level: "read" },
  // Added 2026-08-20 with the sidebar nav gates. These three pages were
  // advertised in the nav to every authenticated session and were reachable
  // by URL regardless of the matrix, so a role with none on them loaded the
  // shell and got a bare "Forbidden" from the first list fetch.
  "/ipam.html":            { anyOf: [{ key: "ipBlocks", level: "read" }, { key: "subnets", level: "read" }] },
  "/assets.html":          { key: "assets",               level: "read" },
  "/events.html":          { key: "events",               level: "read" },
  // The page an emailed / pushed Acknowledge button lands on. `read`, not
  // `write`: someone who may see alerts but not acknowledge them should reach
  // the page and be told so, rather than being bounced to "/" with no
  // explanation of where the link they followed went (business rule 25).
  "/alert-ack.html":       { key: "alerts",               level: "read" },
};
const PERM_RANK = { none: 0, read: 1, write: 2, fullwrite: 3 } as const;

// ─── "Skip login page" → where an unauthenticated visitor is sent ───────────
// Honors either configured provider — SAML (Azure) takes precedence, OIDC is
// the fallback — and answers null when the flag is off or neither provider
// resolves. FAILS OPEN (null) on a settings read error: a DB blip must not
// make the login page unreachable, the isLoginSourceAllowed posture.
async function skipLoginSsoTarget(): Promise<string | null> {
  try {
    const settings = await getSsoSettings();
    if (!settings.skipLoginPage) return null;
    if (await isAzureSsoConfiguredAsync()) return "/api/v1/auth/azure/login?prompt=none";
    if (await isOidcEnabled()) return "/api/v1/auth/oidc/login";
    return null;
  } catch {
    return null;
  }
}

// ─── Bounce a signed-out navigation to sign-in ──────────────────────────────
// Shared by the protectedPages gate and the /assets/<id> landing route, which
// each remember their own target (rememberLoginTarget) before calling this.
// Hoisted, so the landing route registered above can call it.
async function sendToSignIn(req: express.Request, res: express.Response): Promise<void> {
  // Entra App Proxy silent auto-login — highest precedence: identity
  // headers surviving the strip middleware mean this request definitively
  // came through an allowlisted connector, and the user already passed
  // Entra pre-authentication, so they must never see the login page. The
  // login route re-validates trust and, on any failure, redirects to
  // /login.html (NOT in protectedPages) so this can never loop. Inherent
  // to seamless SSO (same as skipLoginPage): navigating to any protected
  // page after logout re-establishes the session.
  if (await isEntraProxyLoginAvailable(req).catch(() => false)) {
    return res.redirect("/api/v1/auth/entra-proxy/login?next=" + encodeURIComponent(req.originalUrl));
  }
  // Skip login page: redirect unauthenticated users straight to SSO. The
  // flag is only ever set by an SSO-authenticated admin (see the guard on
  // PUT /auth/azure/settings), so reaching here normally resolves a
  // provider; the final /login.html catch covers the edge case where SSO
  // was torn down after the flag was set (the login-page middleware above
  // falls through to the form for the same reason, so this cannot loop).
  const ssoTarget = await skipLoginSsoTarget();
  if (ssoTarget) return res.redirect(ssoTarget);
  return res.redirect("/login.html");
}

// ─── /login.html under "Skip login page" ────────────────────────────────────
// The setting used to redirect PROTECTED pages only, which left the form one
// typed URL away for anyone, on any network — "skip" read as "hide from
// navigation", and operators expected "hide". So an unauthenticated GET of
// /login.html now goes to SSO too, UNLESS the request says why the form has
// to be drawn. Two query keys do that, and each exists to stop a loop or a
// lockout:
//   ?error=…      an SSO attempt just failed and bounced here (every SAML /
//                 OIDC / App Proxy failure redirect carries it) — redirecting
//                 again would ping-pong between Polaris and the IdP forever.
//   ?local=1      the anti-lockout path: local and LDAP accounts, and the way
//                 back in when the IdP is down. The Settings tab's hint names
//                 this URL — it is deliberately guessable, not a secret; the
//                 source-IP gate above is what restricts WHO can reach the
//                 form, and it runs first, so an out-of-scope visitor is
//                 dropped before this redirect can tell them anything.
// A LOGOUT never lands here at all. Every desktop logout landing — account
// menu, inactivity timer, the server-side idle check above — is
// /signed-out.html, a page with no form whose Sign in button opens the bare
// /login.html, so this middleware decides what happens next: SSO when skip
// is on, the form when it is off. Landing a logout on /login.html directly
// would let a silent prompt=none provider sign the operator straight back in
// and make Logout look broken. The phone's counterpart is the one-shot
// sessionStorage marker in mobile/auth.js.
// /login.html stays out of protectedPages: it must never be gated on a
// session, and the SSO failure routes rely on it being reachable.
const LOGIN_FORM_QUERY_KEYS = ["error", "local"];
app.use(async (req, res, next) => {
  if (canonicalRoutePath(req.path) !== "/login.html" || req.session?.userId) return next();
  if (LOGIN_FORM_QUERY_KEYS.some(k => Object.prototype.hasOwnProperty.call(req.query, k))) return next();
  const ssoTarget = await skipLoginSsoTarget();
  if (ssoTarget) return res.redirect(ssoTarget);
  return next();
});

app.use(async (req, res, next) => {
  if (!protectedPages.includes(canonicalRoutePath(req.path))) return next();
  if (!req.session?.userId) {
    // Remember where they were going BEFORE choosing how to bounce them —
    // every branch below (App Proxy, skip-login SSO, the login page) comes
    // back through a route that consumes this. Without it an emailed
    // Acknowledge link lands the reader on the dashboard after they sign in,
    // with nothing left of the alert they were asked to look at.
    rememberLoginTarget(req, res, req.originalUrl);
    return sendToSignIn(req, res);
  }
  // Rule 212(b): signed in on a browser that is not a registered device of
  // this account → the one device screen, never the page shell.
  {
    const { deviceGatePasses } = await import("./api/middleware/deviceGate.js");
    const passes = await deviceGatePasses(req, res).catch(() => false);
    if (!passes) {
      res.set("Cache-Control", "no-store");
      return res.redirect("/device.html");
    }
  }
  const required = pageRequiredPermission[req.path];
  if (required) {
    // Old-session self-heal: a session issued before the dynamic-roles
    // cutover has `userId` but no `roleSnapshot`, so the lookup below
    // would silently return "none" and bounce the operator home. Defer
    // to `ensureRoleSnapshot` which loads the user's role from
    // DB and stamps the session in place. One DB hit per surviving old
    // session; the snapshot path is hot after that.
    const { ensureRoleSnapshot, permissionOf } = await import("./api/middleware/permissions.js");
    const snap = await ensureRoleSnapshot(req).catch(() => null);
    const perms = (snap?.permissions ?? req.session.roleSnapshot?.permissions ?? {}) as Record<string, "none" | "read" | "write" | "fullwrite">;
    // permissionOf resolves pre-rename snapshot keys (notifications → alerts)
    // so live sessions survive the Automations RBAC rename without re-login.
    const alternatives = "anyOf" in required ? required.anyOf : [required];
    const permitted = alternatives.some(
      alt => PERM_RANK[permissionOf(perms, alt.key)] >= PERM_RANK[alt.level],
    );
    if (!permitted) {
      return res.redirect("/");
    }
  }
  return next();
});

// Legacy IPAM URL redirects. /blocks.html and /subnets.html were folded
// into /ipam.html with tabs in the 2026-05 dashboard rework. We serve a
// tiny HTML stub that loads an external script which does the redirect
// client-side so any existing fragment (e.g. /subnets.html#ip=<sid>@<ip>
// from the assets-page deep link) is preserved across the hop —
// server-side 302 would either drop the original fragment (when the
// Location carries one) or fail to set the tab (when it doesn't), and we
// can't see the fragment server-side. The script lives in an external
// file (public/js/legacy-ipam-redirect.js) because the strict CSP
// scriptSrc: 'self' blocks inline <script> blocks — without the external
// file the stub would render blank and never redirect. Must precede
// express.static so the stubs win over the still-present
// public/blocks.html and public/subnets.html files.
function legacyIpamRedirect() {
  return (_req: any, res: any) => {
    res.set("Cache-Control", "no-store");
    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Polaris</title></head><body><script src="/js/legacy-ipam-redirect.js"></script></body></html>`);
  };
}
app.get("/blocks.html", legacyIpamRedirect());
app.get("/subnets.html", legacyIpamRedirect());

// Automations rename (2026-07): the page moved from /notifications.html to
// /automations.html. This redirect is PERMANENT surface — already-delivered
// web-push payloads deep-link to the old URL forever. A 302 (not 301) so a
// future re-shuffle isn't cached by browsers; no fragment concerns here (push
// deep links use query-less plain URLs). The page-gate middleware above ran
// first, so only authorized users reach this hop.
app.get("/notifications.html", (_req, res) => {
  res.redirect("/automations.html");
});

// PWA manifest + home-screen icons for the mobile SPA. Unauthenticated by
// design (see the header comment in pwa.ts — a <link rel="manifest"> is
// fetched with credentials omitted, so a gated manifest 401s for everyone).
// Must precede express.static: the manifest is generated from branding, and
// the icons are rasterized on demand, so neither is a file on disk.
app.use(pwaRouter);

// Serve uploaded logos from the state directory. On legacy installs (no
// POLARIS_STATE_DIR set) this resolves to <project>/public/uploads — the
// same files the express.static(public) mount below also serves, so the
// explicit mount is a redundant no-op. On the Docker image it points at
// /app/state/public/uploads so logos persist across container rebuilds.
//
// Cache-Control is set here, not by express.static: the logo is written to a
// fixed filename, so its URL carries a version (?v=, brand-logo.js) and a
// request naming the CURRENT one is answered immutable — a page change then
// paints the logo from cache rather than revalidating while the sidebar sits
// empty. Anything else revalidates every time (logoCacheControl), which is
// what express.static's default max-age=0 meant anyway.
app.use("/uploads", async (req, res, next) => {
  try {
    const v = req.query.v;
    const current = typeof v === "string" ? (await getBranding()).logoVersion : null;
    res.setHeader("Cache-Control", logoCacheControl(v, current));
  } catch {
    res.setHeader("Cache-Control", "no-cache");
  }
  next();
}, express.static(UPLOADS_DIR, { cacheControl: false }));
// The shipped brand art (the theme strip's engraving, the Polaris marks) is
// requested with the running version as ?v= (brand-logo.js; app.js and the
// phone's more-tab.js for the strip), and answered immutable when it names the
// CURRENT version — the same rule as the custom logo above. Served max-age=0
// it was revalidated on every page load, so the sidebar's first paint went out
// without it: the strip popped in and jumped into place on each page change.
// An update changes the version, so the art is fetched once more and kept.
app.use("/img/brand", (req, res, next) => {
  res.setHeader("Cache-Control", logoCacheControl(req.query.v, APP_VERSION));
  next();
}, express.static(path.resolve(__dirname, "..", "public", "img", "brand"), { cacheControl: false }));
app.use(express.static(path.resolve(__dirname, "..", "public")));

// Bearer gate shared by /health, /health/ready and /metrics: each endpoint is
// open by default and becomes token-gated the moment its env var is set. No
// token configured means no check, which is what keeps the first-run wizard
// (and a bare `npm run dev`) able to poll /health before .env exists.
// The token readers and the constant-time comparison live in
// utils/endpointTokens.ts, shared with the per-role metrics-only listener.
function bearerOk(req: express.Request, expected: string | null): boolean {
  return bearerSatisfies(req.get("authorization"), expected);
}

// Liveness. Open by default because the first-run setup wizard polls this
// endpoint (from localhost) to detect when the main app has come up.
// Set HEALTH_TOKEN=<string> in .env to require `Authorization: Bearer <token>`
// on the endpoint — useful when Polaris is public-facing and you want to
// limit health pings to your own monitoring system.
//
// Deliberately checks NOTHING: it answers "the event loop is alive". Do not
// add a database check here — use /health/ready below, which exists because
// the two questions have different right answers on a standby node.
app.get("/health", (req, res) => {
  if (!bearerOk(req, healthToken())) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  res.json({ status: "ok" });
});

// Readiness — the endpoint a load balancer should monitor. 200 only when the
// local PostgreSQL is a writable primary; 503 with a reason when it is a hot
// standby ("in-recovery"), unreachable ("db-error") or too slow ("timeout").
//
// In the active/standby HA topology (docs/HA.md) both sites run nginx on 443
// and both answer /health, so liveness alone would keep a demoted node in the
// pool. This route is what takes it out. Same HEALTH_TOKEN convention, and
// never cached — a stale 200 is exactly the answer that must not be reused.
app.get("/health/ready", async (req, res) => {
  if (!bearerOk(req, healthToken())) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  res.setHeader("Cache-Control", "no-store");
  const result = await checkReadiness();
  if (result.ready) return res.json({ status: "ready" });
  res.status(503).json({ status: "not-ready", reason: result.reason });
});

// Prometheus metrics endpoint. Same Bearer-token convention as /health: open
// by default, gated by METRICS_TOKEN when set. Exports default Node.js
// process / event-loop metrics plus Polaris-specific monitor / probe
// histograms and counters defined in src/metrics.ts.
// Only the exact path `/metrics` is metrics. The router is case-insensitive and
// ignores a trailing slash, but the shipped nginx allow-list is
// `location = /metrics` — an exact, case-sensitive match — so `/Metrics` or
// `/metrics/` skipped the allow-list, fell through to `location /`, and (with no
// METRICS_TOKEN set) returned the registry to anyone (F234). Any other spelling
// is answered as an unknown path, here, wherever the request came from.
app.use((req, res, next) => {
  if (req.path !== "/metrics" && /^\/metrics\/*$/i.test(req.path)) {
    return res.status(404).json({ error: "Not found" });
  }
  next();
});
app.get("/metrics", async (req, res) => {
  if (!bearerOk(req, metricsToken())) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { contentType, body } = await renderMetrics();
  res.setHeader("Content-Type", contentType);
  res.send(body);
});
// API responses are session/state-dependent and must never be cached. Without
// this header, browsers fall back to heuristic caching of JSON responses,
// which surfaces visibly when /auth/me gets cached pre-login and then
// re-served as a 304 after login completes — the mobile flow then thinks
// the user isn't authenticated and bounces back to the login screen.
// `no-store` disables both browser cache AND any intermediate proxy cache.
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use("/api/v1", router);

// Business rule 50 — unmatched route → an explicit 404, never Express's
// built-in finalhandler.
// finalhandler OVERWRITES the Content-Security-Policy helmet just set with its
// own `default-src 'none'`, and neither `frame-ancestors` nor `form-action`
// falls back to default-src — so every 404 in the app advertised an
// unrestricted framing and form-submission policy (the CSP HawkScan flags as
// a wildcard directive), while normal responses carried the real policy. Its
// HTML body also echoed the method and path back ("Cannot GET /robots.txt").
// Routing 404s through AppError keeps helmet's headers on the response and
// returns the same `{ error }` JSON shape as every other failure. The message
// is fixed, not built from the request — nothing the caller sent comes back.
app.use((_req, _res, next) => {
  next(new AppError(404, "Not found"));
});

app.use(errorHandler);

export async function startApp(): Promise<void> {
  // Boot-time Prisma-client-vs-DB schema check. Fails fast with a clear
  // recovery message when the running client references columns the
  // database doesn't have (or vice versa). Runs before listen() in EVERY role
  // so a broken deploy doesn't run workers against a mismatched schema either.
  await runSchemaSanityCheck();

  // Two app instances against one database double every poll, every alert
  // email and every state transition (nothing in the app coordinates across
  // hosts). In the active/standby HA topology three layers already prevent
  // it — the Patroni leader lease, the systemd role guard, and a localhost
  // DATABASE_URL on both nodes; this catches the case they cannot see, two
  // hosts deliberately pointed at ONE database. Refuse rather than join.
  // Not a lock: a stale stamp expires in 90s, so a legitimate failover is
  // delayed by at most one systemd restart, never blocked. See docs/HA.md.
  if (cfg.runsSchedulers) {
    const verdict = await checkActiveInstanceConflict();
    if (verdict.conflict) {
      recordActiveInstanceConflict(verdict.holder ?? "unknown");
      logger.fatal(
        {
          holder:           verdict.holder,
          holderInstanceId: verdict.holderInstanceId,
          stampAgeMs:       verdict.ageMs,
        },
        "Refusing to start: another Polaris install holds a fresh active-instance heartbeat on " +
        "this database. Two instances on one database double-poll every device and duplicate " +
        "every alert. Stop the other one, or point this one at its own database (docs/HA.md). " +
        "If this IS the same install and holderInstanceId is absent, the stamp predates the " +
        "per-install ID and expires on its own within 90s — start again. " +
        "Set POLARIS_HA_HEARTBEAT=off to override.",
      );
      process.exit(1);
    }
  }

  // Dash wallboard listener (its own small Express app on POLARIS_DASH_PORT).
  // Boots for the dedicated dash role AND under "all" so `npm run dev` serves
  // /dash without extra setup. Bind failure is fatal for the pure dash role
  // (the listener is the process's only purpose — let systemd cycle it) but
  // only a warning under "all", where a dev port conflict must not take down
  // the main app.
  if (cfg.runsDashListener) {
    try {
      const { startDashServer } = await import("./dash/dashServer.js");
      await startDashServer();
    } catch (err: any) {
      if (!cfg.runsHttp) throw err;
      logger.warn({ err: err?.message }, "Dash wallboard listener failed to start; main app continues");
    }
  }

  // Non-HTTP roles (monitor / discovery / dash) don't bind the main port —
  // their pg-boss workers + intervals (or the dash listener above) keep the
  // event loop alive.
  if (!cfg.runsHttp) {
    logger.info({ role: cfg.role }, "Non-HTTP role — skipping main Express listen");
    return;
  }

  // Rule 212(b) lockout check: with the device gate on and no administrator
  // holding a registered device, nobody can approve anything from the web.
  // Say so loudly, with the way back in. Never blocks the boot.
  void (async () => {
    try {
      const { deviceGateConfig, resetEnvLockedStoredFields } = await import("./services/deviceGateSettingsService.js");
      // Rule 212(d): a field the .env sets keeps no stored value of its own, so
      // removing the .env line returns it to its default (the gate: off).
      const reset = await resetEnvLockedStoredFields();
      if (reset.length) logger.info({ fields: reset }, "[Browser registration] Cleared stored values the .env now sets; removing those .env lines returns them to their defaults");
      if (!(await deviceGateConfig()).enabled) return;
      const { approversWithActiveDevice } = await import("./services/deviceGateService.js");
      if ((await approversWithActiveDevice()) === 0) {
        logger.warn(
          "[Browser registration] Require Browser Registration is on but no approver has a registered browser, so "
            + "nobody can approve browsers from the web. On this host run: npm run device:enroll-code -- <approver username> "
            + "(or set POLARIS_DEVICE_GATE=off in .env and restart).",
        );
      }
    } catch (err) {
      logger.debug({ err: (err as Error)?.message }, "Device gate boot check skipped");
    }
  })();

  // Phase 4: Node HTTPS is gone. Polaris always listens HTTP-only.
  //   - Proxy mode (POLARIS_PROXY_CERT_PATH set): nginx terminates TLS on
  //     443 and proxies to 127.0.0.1:PORT — bind localhost-only so nothing
  //     else on the network can reach us.
  //   - "all" mode (POLARIS_ROLE unset, npm run dev): bind all interfaces
  //     on PORT for dev ergonomics. No HTTPS, no cert, no Setting.https.
  // PORT picks env override > 3000 default, through the SAME parser the nginx
  // config sync uses (derivePolarisPort: an integer 1-65535, else 3000). A
  // parseInt here once read "8080x" as 8080 while nginx was told 3000.
  const PORT = derivePolarisPort();
  const httpServer = isProxyMode()
    ? app.listen(PORT, "127.0.0.1", () => {
        logger.info({ port: PORT, bind: "127.0.0.1" }, "Polaris server listening (proxy mode)");
      })
    : app.listen(PORT, () => {
        logger.info({ port: PORT }, "Polaris server listening (dev / all-role HTTP-only)");
      });
  // Attach the Polaris Agent WebSocket upgrade handler. Same server
  // surface as the REST API — agents reach /api/v1/agents/ws over the
  // same port and (in production) the same HTTPS cert their pin verifies.
  const { attachAgentWsUpgradeHandler } = await import("./api/routes/agentsWs.js");
  // Express's compiled trust-proxy predicate, so the upgrade resolves the
  // agent's address through X-Forwarded-For the same way req.ip does.
  attachAgentWsUpgradeHandler(httpServer, app.get("trust proxy fn"));
  // Start the cross-process command-wake listener so an enqueued script run
  // (from any process) can push a "commands-pending" frame to the agent's WS
  // session held here. Best-effort — agents still poll as the guaranteed floor.
  const { startCommandWakeListener } = await import("./services/agentChannelService.js");
  await startCommandWakeListener();
}

/**
 * Dynamically import the background-job modules appropriate to this role.
 * Importing a job module runs its self-start side effect, so gating the
 * imports is what gates the jobs. All singleton schedulers + one-shot
 * migrations are pinned to the web/all role (runsSchedulers / runsMigrations);
 * monitor and discovery roles import none of them. Order mirrors the historical
 * static-import order; each job's own async work runs concurrently as before.
 */
async function startBackgroundJobs(cfg: RoleConfig): Promise<void> {
  const importJob = async (path: string): Promise<void> => {
    try { await import(path); }
    catch (err: any) { logger.warn({ err: err?.message, job: path }, "background job import failed"); }
  };

  // Business rule 170: the server timezone override, applied to THIS process
  // before any job starts — every role, since monitor / discovery / dash each
  // draw server-local times of their own (quiet time, maintenance windows,
  // alert emails). Awaited so the first job tick already runs in the right
  // zone; re-read on a timer so a change saved on the web role reaches the
  // others without a restart. Never throws.
  {
    const { refreshProcessTimezone, TIMEZONE_REFRESH_MS } = await import("./services/serverSettingsService.js");
    await refreshProcessTimezone();
    setInterval(() => { void refreshProcessTimezone(); }, TIMEZONE_REFRESH_MS).unref();
  }

  // Business rule 189: the Trusted CAs uploaded in Server Settings join this
  // process's default TLS trust store — every role, before any job connects
  // out, re-read on a timer so an upload on the web role reaches the others.
  // Never throws.
  {
    const { refreshTrustedCas, TRUSTED_CA_REFRESH_MS } = await import("./services/trustedCaService.js");
    await refreshTrustedCas();
    setInterval(() => { void refreshTrustedCas(); }, TRUSTED_CA_REFRESH_MS).unref();
  }

  // Warm the asset-type registry + its inference rules on EVERY role, for the
  // same reason the priority refresh above is every-role: `seedAssetTypes`
  // runs only where `runsMigrations` is true (web / all), so in the split-role
  // layout the DISCOVERY process — the one that actually types devices — would
  // otherwise never load an operator's rules, and every run would fall back to
  // the shipped defaults with nothing saying so. Discovery re-reads it per run
  // as well, so an edit lands without a restart. Never throws.
  try {
    const { refreshCache } = await import("./services/assetTypeService.js");
    await refreshCache();
  } catch (err: any) {
    logger.warn({ err: err?.message }, "asset type registry refresh failed; using shipped matching rules");
  }

  // Warm the manufacturer-profile cache on EVERY role, and for a sharper
  // reason than the two above: since the Phase 4 resolver swap those rows are
  // the ONLY source of vendor CPU / memory / temperature / storage OIDs.
  // `seedManufacturerProfiles` warms the cache, but it runs only where
  // `runsMigrations` is true (web / all), so in the split-role layout the
  // MONITOR process — the one that actually walks devices — would start with
  // an empty cache and resolve nothing at all for every vendor. (Before the
  // swap this was masked: an empty cache fell through to the hardcoded
  // constant, which also meant an operator's profile edits never reached a
  // split-role monitor process.) Never throws — but a process that fails the
  // warm collects no vendor telemetry until the interval below succeeds,
  // which is why it logs at that volume.
  try {
    const { refreshProfileCache, refreshProfileCacheIfStale } =
      await import("./services/manufacturerProfileService.js");
    await refreshProfileCache();
    // …and keep it current. The write paths refresh the cache of whichever
    // process SERVED the write, which leaves every other process holding a
    // copy nothing will correct: the monitor consumers that run the
    // collectors, and — behind a load balancer or an HA pair — the web
    // replica that did not handle the request. One clock comparison per tick
    // and, at most, one small read per minute per process. Unref'd so it
    // never holds the process open through a shutdown.
    setInterval(() => { void refreshProfileCacheIfStale(); }, 30_000).unref();
  } catch (err: any) {
    logger.warn({ err: err?.message }, "manufacturer profile cache warm failed; vendor telemetry will not resolve until it succeeds");
  }

  if (cfg.runsMigrations) {
    // One-shot startup migrations / seeds / backfills — idempotent, marker-keyed.
    for (const p of [
      "./jobs/normalizeManufacturers.js",
      "./jobs/seedAssetTypes.js",
      // Before seedManufacturerProfiles, deliberately: the profiles it seeds
      // name symbols these MIBs define, and a profile whose readiness check
      // runs first would emit an `unresolved` Event that corrects itself on
      // the next boot.
      "./jobs/seedVendorMibs.js",
      "./jobs/seedManufacturerProfiles.js",
      // The April–June 2026 one-shot conversions (monitor-settings hierarchy,
      // per-class streams, sample-retention entities, asset-source backfills,
      // legacy tag scrubs, …) were retired 2026-11-09 (CQ-B013). An install
      // that last updated before 2026-06-03 must pass through an intermediate
      // release first — docs/UPGRADING.md.
      "./jobs/backfillDependencyTree.js",
      // Rule 103: polling credit from existing probe history, so devices that
      // answered for months don't start at zero. Once per install (marker
      // seedAddressPollingRunsAt) — re-run at every boot it scanned 30 days of
      // samples for 13 minutes on prod. See its header.
      "./jobs/seedAddressPollingRuns.js",
      "./jobs/backfillInterfaceInventory.js",
      // Deliberately not marker-guarded — one indexed UPDATE that keeps
      // "an unmonitorable status cannot be monitored" true across upgrades
      // and raw-SQL writers. See its header.
      "./jobs/clampMonitoredForStatus.js",
      // Same posture: brings pre-ceiling missed-poll buckets inside
      // MAX_MISSED_POLL_BUCKET so an outage's length can no longer decide how
      // long recovery takes, and retires the dormant awaitingRecoveryConfirm
      // bit. See its header.
      "./jobs/clampFailureBucket.js",
      "./jobs/bootstrapProxyConfig.js",
      // Rule 128: the install-time IPv6 decision (on when this host has a
      // routable IPv6). The Setting row is its own marker; an operator's
      // choice is never overwritten.
      "./jobs/initIpv6Setting.js",
      // Rule 207: an install with no accounts (every scripted install — the
      // wizard runs only without DATABASE_URL) gets one administrator, its
      // password in <state dir>/initial-admin-password. Not marker-guarded:
      // an empty users table is the condition.
      "./jobs/ensureFirstAdmin.js",
      "./jobs/migrateAutomationRuleShape.js",
      "./jobs/migrateContactFilterShape.js",
      "./jobs/migrateTagFilterShape.js",
      "./jobs/migrateMaintenanceFilterShape.js",
      // Clears NotificationRule.cooldownSec fleet-wide — the "Re-notify
      // cooldown" control was retired from the wizard, and a value nothing on
      // screen states must not keep governing when an automation may re-fire.
      "./jobs/clearNotificationCooldowns.js",
      // Promotes per-action reminder quiet windows (rule 44) into the
      // automation's own quiet time (rule 92), which holds every send.
      "./jobs/migrateRepeatQuietToQuietTime.js",
      "./jobs/seedBaselineAutomations.js",
      // Seals previously-plaintext secrets in Credential / Integration /
      // NotificationChannel config + Setting values. Not marker-guarded: the
      // operator may set POLARIS_SECRET_KEY after this code lands, and the job
      // must pick that up on the next boot. See its header.
      "./jobs/backfillSecretEncryption.js",
      // Deliberately not marker-guarded — retries the subnet (blockId, cidr)
      // unique index every boot until the data allows it. See its header.
      "./jobs/enforceSubnetUniqueIndex.js",
      // Read-only advisory sweep: names stored polling methods that have no
      // collector behind them, which otherwise report a healthy tick forever
      // while collecting nothing. Not marker-guarded — the answer changes as
      // collectors land and as operators edit settings. See its header.
      "./jobs/auditPollingCapability.js",
      // Business rule 116: one warning Event per stored operator regex the
      // RE2 engine cannot run (it is skipped until rewritten). Read-only
      // advisory sweep like the one above; not marker-guarded. See its header.
      "./jobs/auditStoredRegexes.js",
      // Not marker-guarded: a firmware upgrade run this process was driving
      // when it died can never finish — mark it failed and release its hold.
      // Web / all role only, which is where the runs execute. See its header.
      "./jobs/failOrphanedFirmwareRuns.js",
      // Same for a reboot run (business rule 115) this process was watching.
      "./jobs/failOrphanedRebootRuns.js",
    ]) await importJob(p);
  }

  if (cfg.runsSchedulers) {
    // Periodic schedulers + reconcilers — singletons; the monitor PRODUCER
    // (monitorAssets) lives here too (it publishes work the monitor-role
    // consumers drain; in cursor mode it runs the in-process loop).
    for (const p of [
      "./jobs/monitorAssets.js",
      "./jobs/expireReservations.js",
      // Rule 212(d): registered browsers unused past the idle limit.
      "./jobs/expireIdleBrowsers.js",
      "./jobs/pruneEvents.js",
      "./jobs/pruneHistory.js",
      "./jobs/retryStrandedQuarantine.js",
      "./jobs/ouiRefresh.js",
      "./jobs/updateCheck.js",
      "./jobs/discoverySlowCheck.js",
      "./jobs/decommissionStaleAssets.js",
      "./jobs/flagStaleReservations.js",
      "./jobs/capacityWatch.js",
      "./jobs/platformLifecycleWatch.js",
      "./jobs/hostMetricsCollector.js",
      // Names this host as the active instance in the DB every 30s, and
      // samples the WAL position for HA sizing. Scheduler role only — the
      // stamp asserts the single-instance invariant this role IS.
      "./jobs/activeInstanceHeartbeat.js",
      "./jobs/evaluateNotificationRules.js",
      "./jobs/escalateNotifications.js",
      "./jobs/deliverNotifications.js",
      // Quiet-time summaries (business rule 92): the email that ends a quiet
      // window. Same role as the three above — the hold was taken here.
      "./jobs/sendQuietTimeSummaries.js",
      // Scheduled firmware upgrades (business rule 93): the flash runs on
      // this role with setImmediate, beside the image on disk.
      "./jobs/startScheduledFirmwareUpgrades.js",
      // Business rule 221: failed / unverified firmware runs re-checked daily
      // against what the device now reports. One pass per fleet.
      "./jobs/recheckFirmwareRuns.js",
      // Scheduled reboots (business rule 115): the run is watched from this
      // role with setImmediate, beside the orphan sweep above.
      "./jobs/startScheduledReboots.js",
      "./jobs/runAutomationScripts.js",
      "./jobs/resolvePolarisPushedConflicts.js",
      "./jobs/resolveStaleReservationConflicts.js",
      "./jobs/reconcileInfraReservations.js",
      // Business rule 123: archive / reinstate an agent host's pinned server
      // identities to match its asset's status, for every status writer that
      // is not the asset PUT route. Scheduler role only — one pass per fleet.
      "./jobs/reconcileAgentHostPins.js",
      "./jobs/cleanupStaleDnsResolvedReleased.js",
      "./jobs/mergeDuplicateHostnameAssets.js",
      // Duplicate-address sweep (business rule 40) — raises/closes the
      // `duplicate-ip` Conflict flavour for two network-present assets
      // recording one IP. Scheduler role only: one grouped scan for the
      // fleet, not one per monitor replica.
      "./jobs/detectDuplicateIpAssets.js",
      // Duplicate-reservation sweep (business rule 139) — raises/closes the
      // `duplicate-reservation` flavour for an asset holding two or more DHCP
      // reservations. Scheduler role only, for the same reason.
      "./jobs/detectDuplicateReservations.js",
      // Pin-release sweep (business rule 103(a)): drops a primary-address pin
      // the network now backs on its own. Scheduler role only — one pass over
      // the fleet's (few) pins.
      "./jobs/releaseConfirmedPins.js",
      // Primary IPv6 (business rule 128): re-choose each unpinned asset's
      // primary IPv6 from its IPv6 address-list rows. Scheduler role only.
      "./jobs/reconcilePrimaryIpv6.js",
      // Serial sweep (business rule 83) — raises/closes the
      // `serial-two-controllers` flavour (one managed device on two
      // FortiGates' rosters) and the `duplicate-serial` flavour (one serial on
      // two asset records). Scheduler role only, same reasoning: one grouped
      // scan for the fleet.
      "./jobs/detectSerialConflicts.js",
      // IP-keyed upstream sweep: MAC-less assets get their Last Seen Switch /
      // AP derived through the owning gate's ARP cache, since every MAC-keyed
      // writer of those columns can never reach them. Scheduler role only.
      "./jobs/resolveIpUpstreamChain.js",
      // Controller-link sweep (business rule 59): asks each FortiGate whether
      // it still has a FortiLink / CAPWAP session to the switches and APs it
      // manages, for every managed device rather than only the REST-probed
      // ones, each on its interface interval (rule 59(a)). Scheduler role only — a second replica sweeping would double the
      // upstream rate against the controllers the shared inventory cache
      // exists to protect.
      "./jobs/sweepFortinetLinkState.js",
      "./jobs/dependencyReconciler.js",
      "./jobs/maintenanceScheduler.js",
      "./jobs/retryQueuedReservationPushes.js",
      "./jobs/reconcileMapRegions.js",
      "./jobs/reconcileTagAssignments.js",
      "./jobs/reconcileAppMapAutoMap.js",
      "./jobs/reconcileDnsResolvedReservations.js",
      // Business rule 202(a): reverse-DNS names for table-with-history rows
      // whose widget ticks the DNS name lookup. Scheduler role only — one
      // bounded fleet pass, not one per monitor replica.
      "./jobs/entityRowDnsLookups.js",
      // Path-check membership: re-resolves each check's Sources
      // filter as agents enroll / leave and hosts change. Scheduler role only
      // — one fleet pass.
      "./jobs/reconcilePathCheckSources.js",
      // Path checks whose Sources include this Polaris server, run from the
      // server itself. Scheduler role only: "the server" must be one vantage
      // point, not one per monitor replica.
      "./jobs/runServerPathChecks.js",
      "./jobs/runSampleRollup.js",
      "./jobs/reclaimBloatedChunks.js",
      "./jobs/autoBuildAgents.js",
      "./jobs/discoveryRunReaper.js",
      // Automatic database backups on the operator's cadence. Default-OFF; the
      // tick is a cheap due-check until Server Settings → Maintenance →
      // Scheduled Backups is enabled. Scheduler role only, so a split-role
      // install takes one backup rather than one per monitor replica.
      "./jobs/scheduledBackup.js",
      // No job re-tests integrations on a timer. The 10-min tester was
      // disabled on 2026-06-02 (its /sys/status probe stamped FMG's transient
      // RPC -11 "no valid session" as a dead API token) and removed on
      // 2026-11-04. Only an operator's Test Connection writes lastTestOk, the
      // discovery scheduler still gates on it, so a stuck `false` is cleared
      // by one manual test.
    ]) await importJob(p);
    // discoveryScheduler exports an explicit starter (it was refactored off the
    // self-start pattern so the discovery worker handler can be injected).
    startDiscoveryScheduler();
  }

  // Rule 222: automatic certificate rotation. Every web node — each has its
  // own nginx certificate to install; the schedule itself advances once per
  // install under an advisory lock.
  if (cfg.runsHttp) await importJob("./jobs/certRenewal.js");
}

export { app };
