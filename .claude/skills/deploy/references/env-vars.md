# Environment variables

Verbatim from CLAUDE.md → Environment Variables. `.env.example` carries the same catalogue with per-variable comments and is what a running install reads; keep the two in step.

```env
# Database
DATABASE_URL=postgresql://user:password@localhost:5432/polaris

# Direct-to-PostgreSQL URL for installs running PgBouncer in front of Postgres.
# When set, Polaris routes pg-boss, pg_dump backup/restore, and pg_stat_activity
# reads through this URL; Prisma still uses DATABASE_URL. Leave unset on direct-to-Postgres.
POLARIS_DB_DIRECT_URL=

# Prisma driver-adapter pool size (default 25). Raise for many monitored assets.
# Capacity Advisor card recommends + stages this value.
DATABASE_POOL_SIZE=25

# Other pool / worker env vars tunable via the Capacity Advisor:
#   POLARIS_PGBOSS_POOL_SIZE          (default 20)
#   POLARIS_PGBOSS_LISTEN_NOTIFY      (default true; not advisor-tuned) — business rule 180: a consuming
#                                     process LISTENs on one extra connection outside the pool and its
#                                     workers wake on NOTIFY, polling only every 30 s. false = a
#                                     "direct" URL that is really a transaction pooler; workers poll as before
#   POLARIS_MONITOR_PROBE_WORKERS     (default 24)
#   POLARIS_MONITOR_FAST_WORKERS      (default 24)
#   POLARIS_MONITOR_HEAVY_WORKERS     (default 24) — telemetry + systemInfo
#   POLARIS_MONITOR_FLOATING_WORKERS  (default 32) — cross-queue absorber; 0 turns the floating pool off
#   POLARIS_MONITOR_LLDP_WORKERS      (default 12)
#   POLARIS_MONITOR_STORAGE_WORKERS   (default 12)
#   POLARIS_MONITOR_PROCESSES_WORKERS (default 12) — agentless ssh/winrm processes
#   POLARIS_MONITOR_EVENTLOG_WORKERS  (default 8)  — agentless ssh/winrm OS event log
#   POLARIS_MONITOR_SDWAN_WORKERS     (default 8)  — FortiOS SD-WAN health checks + rule selection (`polaris-monitor-sdwan`, light loop, per-integration `sdwanIntervalSeconds`)
#   POLARIS_MONITOR_CUSTOMWIDGET_WORKERS (default 8) — manufacturer custom widgets (`polaris-monitor-customwidget`, heavy loop, each asset's hardware-sensor interval). Only assets with a widget switched on publish here (business rule 130)
#   POLARIS_MONITOR_LOSS_SAMPLE_WORKERS  (default 24) — ICMP loss sweep (a uniform 5-echo burst at every eligible asset each cycle; business rule 30). One job is one CHUNK of up to 500 assets measured in ONE fping process, not one job per asset, so this pool sizes concurrent CHUNKS — a 2000-asset fleet needs four. Name kept from the retired per-asset sampler so an operator-set value survives the cutover
#   POLARIS_LOSS_SWEEP_INTERVAL_SEC   (default 60) — seconds between ICMP packet-loss sweeps. RAISE IT WHERE fping IS ABSENT: batched, one process serves 500 targets and 60s is affordable at any size; on the per-host fallback 300s cuts the process count fivefold with no loss of accuracy (the ratio still sums packets over each automation's own History window — only reaction time changes). Whatever is set, `resolveSweepIntervalSec` floors it at what the installed pinger can finish for the fleet size, so Polaris never publishes sweeps faster than they drain
#   POLARIS_FORTILINK_SWEEP_SEC       RETIRED — ignored since 2026-11-16; the device's interface interval decides. The controller-link sweep (business rule 59(a)) reads each managed FortiSwitch / FortiAP on its own resolved system-info (interface) interval, default 600s, and only while its interface polling is on; the job ticks every 60s as scheduler granularity only. No code reads the variable; a leftover value is harmless.
#   POLARIS_FORTIOS_PER_GATE_CONCURRENCY (default 2, range 1–16; garbage → 2, never unlimited) — FortiOS REST requests one Polaris PROCESS keeps in flight to one FortiGate (`utils/fortiosRequestGate.ts`, business rule 96). Exists because FortiOS 7.6's http_authd locks the server's source IP out of API-key access after `admin-lockout-threshold` (default 3) non-OK authorizations — transient ones included — and doubles the lockout on each repeat; discovery's seven per-gate chains plus overlapping monitor passes used to put 3+ failures in flight from one blip. Per process, so a split-role install multiplies it by the roles that talk to a gate. Raising it speeds discovery of large gates; keep it below the gates' configured threshold. The 401 pause that accompanies it (60 s doubling to 30 min) is not configurable
#   POLARIS_PROBE_CONCURRENCY         (cursor mode probe + fastFiltered cap)
#   POLARIS_HEAVY_CONCURRENCY         (cursor mode telemetry + systemInfo + processes cap)

# Application Map connection-row retention (days) — DEFAULT SEED ONLY.
# asset_process_connections is now the flat `appMapConnections` retention entity
# (a single window, no detail/hourly/daily tiers) edited on Server Settings →
# Retention, and that Setting is authoritative. This var supplies its default the
# first time it's read, so an install that set it keeps its number until an
# operator saves the card. The same window bounds what the Application Map's
# "Seen within" filter can reach. Default 30.
POLARIS_PROCESS_CONN_RETENTION_DAYS=

# Per-waiter wait-timeout (ms) for the per-SNMP-agent serialization gate in
# monitoringService.withSnmpGate. Default 30000. All probe / telemetry /
# systemInfo / fastFiltered SNMP calls against the same host:port FIFO-
# serialize through this gate. When the currently-running collector wedges
# (e.g. dead-host net-snmp 60s timeout), queued callers behind it fail fast
# after this timeout with `SNMP gate timeout for <host:port> after <ms>ms`
# instead of all blocking the full upstream duration. The wedged slot itself
# still holds the gate until it returns; this timeout only bounds wait time
# for queued callers, not the wedge itself. Operator snmp-walks override the
# wait per-call to 50s (SNMP_WALK_GATE_WAIT_MS) to fit the SNMP Walk tab's
# 60s client countdown.
POLARIS_SNMP_GATE_WAIT_TIMEOUT_MS=30000

# Process role (multi-process deployment). Unset = "all" = single process runs
# every subsystem (default; unchanged single-process behavior). Split via:
#   web | monitor | discovery | dash — set per service unit / container, NOT in .env.
# Capability gating lives in src/utils/role.ts (roleConfig); boot path branches
# on it in src/app.ts. See "Multi-process architecture" in the skill references (formerly ARCHITECTURE.md) and
# docs/INSTALL.md. Companion vars: POLARIS_DISCOVERY_WORKERS (discovery role,
# default 2), POLARIS_MONITOR_REPLICAS (required on web role — Capacity Advisor
# uses it to size pools + max_connections across the process group; setup
# scripts write it from --monitor-replicas, and the web role warns at boot
# when it's unset in split-role mode).
POLARIS_ROLE=

# App
PORT=3000
NODE_ENV=development
LOG_LEVEL=info

# Interface the FIRST-RUN SETUP WIZARD binds to. Only consulted while
# DATABASE_URL is unset; once provisioned the wizard never runs again. The
# wizard is unauthenticated BY CONSTRUCTION (it exists to create the first
# account), so until it is finished whoever reaches it first chooses the admin
# password, the database and the secrets. 127.0.0.1 restricts it to the host —
# finish the wizard over an SSH tunnel. Unset binds 0.0.0.0, which is the
# default because a container can only reach the wizard through a published
# port and a remote server is usually browsed to; loopback-by-default would
# make a fresh `docker compose up` unreachable. The boot banner states which
# way it went.
POLARIS_SETUP_BIND=

# Session — required in production; server refuses to boot without it
SESSION_SECRET=changeme

# Reverse-proxy trust — leave unset on direct-to-internet deployments. Set to a
# hop count, "loopback", or CIDR only when behind a real proxy. It also decides
# `req.secure` and so whether a cookie may be Secure: without Secure the
# `polaris_next` login-return cookie cannot be SameSite=None, and a Lax cookie
# is not sent on the cross-site POST carrying a SAML assertion — an emailed
# Acknowledge link then stops returning the reader to the alert after SSO
# (business rule 25; the SAML RelayState backstops it, so this degrades rather
# than breaks). The shipped nginx configs already send `X-Forwarded-Proto https`.
# The same `req.secure` decides whether PASSKEYS are offered: WebAuthn needs a
# secure context, so with this unset behind a TLS-terminating proxy the Passkeys
# modal calls the install insecure and draws no button (business rule 64 — the
# message names this variable whenever a forwarded proto header was present).
# The registered-device gate (below) needs it too: with req.secure false the
# gate refuses every browser and the device screen shows a server notice.
TRUST_PROXY=

# Browser registration (business rules 212(b), 212(d); utils/deviceGateConfig.ts
# parses, services/deviceGateSettingsService.ts merges). Managed in Users >
# Settings > Browser Registration (administrators only); a variable set here
# WINS and is shown with its value, locked, in the tab. Delete it + restart and
# that setting goes back to its DEFAULT there (the gate: off); the tab never
# stores a value .env sets. A bad value refuses to start. Break-glass:
# `npm run device:enroll-code -- <username>`. The boot log warns when the gate
# is on and no administrator has an active browser, and names any retired
# variable it ignores. Per-person browser limit and Self-Registration are
# tab-only.
POLARIS_DEVICE_GATE=
POLARIS_DEVICE_TOKEN_LIFETIME_DAYS=     # tab default 30 (1-400); idle expiry, renew at half-life
POLARIS_DEVICE_TOKEN_GRACE_SECONDS=     # 600 (30-86400); a replaced token's grace
POLARIS_DEVICE_PENDING_MAX=             # 3 (1-50) waiting requests per account
POLARIS_DEVICE_ENROLL_CODE_MINUTES=     # 15; enrollment and emailed codes
POLARIS_DEVICE_GATE_AUTO_REGISTER=      # off; internal addresses register themselves (never Entra App Proxy)
POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS= # "rfc1918" (default), "discovered" (IP management's networks) or a list of CIDRs / addresses / IPv4 ranges; 0.0.0.0/0, ::/0 and the full range refused
# Retired, ignored with a warning: POLARIS_DEVICE_GATE_INTERNAL_EXEMPT, POLARIS_DEVICE_GATE_INTERNAL_CIDRS

# Active-instance heartbeat kill switch (HA). Production-only guard: the web
# role refuses to boot when another INSTALL holds a <90s-old
# Setting("ha.activeInstance") stamp. A clean shutdown drops the stamp, so a
# restart or an upgrade normally waits for nothing. "off" disables it. See
# docs/HA.md and high-availability.md.
POLARIS_HA_HEARTBEAT=

# Override the install id the heartbeat asserts. Unset is normal: a uuid is
# generated on first boot into <STATE_DIR>/data/instance-id and reused for the
# life of the install, which is what lets a container recreate (new container
# id, new hostname, same install) boot without tripping the guard. Set it only
# to pin a name — a read-only state dir, or a state dir cloned to a second host
# where the two must stop claiming one identity.
POLARIS_HA_INSTANCE_ID=

# Local Patroni REST API (HA only; haService.ts PATRONI_REST_OVERRIDE). Unset =
# loopback 8008, HTTPS with certificate checks off, then plain HTTP (rule 117).
# Set = used exactly as given.
POLARIS_PATRONI_REST=

# /health AND /health/ready bearer token — auto-generated at first-run setup.
# Clearing reopens both endpoints and surfaces a `health_token_unset` watch
# reason on Maintenance tab. /health is liveness (checks nothing, the setup
# wizard polls it); /health/ready is readiness (200 only on a writable primary,
# 503 in-recovery/db-error/timeout) and is what a load balancer should monitor.
HEALTH_TOKEN=

# /metrics bearer token — auto-generated at first-run setup. Endpoint leaks
# fleet recon data if unset; surfaces a `metrics_token_unset` watch reason.
METRICS_TOKEN=

# Encryption key for secrets stored in the DB (32 bytes as 64 hex chars) —
# Credential.config, Integration.config, NotificationChannel.config and the
# secret-bearing Setting rows. Auto-generated at first-run setup and by every
# deploy/setup-* script — including onto an EXISTING .env on re-run, so an
# install that predates the feature picks one up. The multi-container
# docker-compose stack is the exception (it presets DATABASE_URL, so the wizard
# never runs): supply it in ./state/.env yourself. When UNSET the
# sealing in db.ts is a NO-OP and those values are stored as PLAINTEXT (the
# pre-2026-08 behavior, so an in-app update never breaks a running install);
# the absence surfaces a `secrets_key_unset` watch reason. Setting it and
# restarting seals existing rows via the backfillSecretEncryption job. KEEP A
# COPY OFF-HOST: sealed secrets are unrecoverable without it, and a backup
# restored onto a host with a different key needs its device + integration
# secrets re-entered (logins and SSO are unaffected). In managed deployments,
# inject it from Azure Key Vault the way SESSION_SECRET is delivered.
POLARIS_SECRET_KEY=

# Standalone /metrics listener for the non-HTTP roles (monitor, discovery) in
# the multi-process split. Unset on single-process (POLARIS_ROLE unset / =all)
# and web roles — those expose /metrics on the main HTTPS listener. Set
# per-process when running split so Prometheus can scrape work-duration /
# probe / sample-write / discovery histograms that live in each consumer's
# in-memory registry. Systemd units default to 910N (monitor instance N) and
# 9110 (discovery). POLARIS_METRICS_BIND defaults to 127.0.0.1; set to
# 0.0.0.0 only when Prometheus runs off-host.
POLARIS_METRICS_PORT=
POLARIS_METRICS_BIND=

# Dash wallboard listener — the unauthenticated read-only /dash surface
# (polaris-dash.service, POLARIS_ROLE=dash; also boots in-process under
# role "all" so dev serves /dash on :3001). Disabled by default; the on/off
# toggle + source-IP scope (rfc1918 / all / custom CIDR allow-list; unauthorized
# sources are silently dropped) live in the
# `dashConfig` Setting (Server Settings → Web Server → Dash Wallboard) and
# propagate to the dash process within ~10s via dashSettingsService's TTL
# cache. Serves as the built-in readonly role (dashRoleSnapshotService stamps
# req.roleSnapshot); layout persists per-browser in localStorage. Bind is
# forced to 127.0.0.1 in proxy mode (nginx `location /dash` proxies to it);
# POLARIS_DASH_BIND applies only outside proxy mode. The RFC1918 gate trusts
# X-Forwarded-For per TRUST_PROXY — widening TRUST_PROXY weakens it.
POLARIS_DASH_PORT=3001
POLARIS_DASH_BIND=

# Reverse-proxy (nginx) front-end — nginx terminates TLS. Polaris listens
# HTTP-only on 127.0.0.1. Both required (fail-fast at boot). Fresh installs
# wire these via deploy/setup-*.sh; existing installs migrate via
# deploy/migrate-to-nginx.sh. See deploy/nginx/polaris.conf for the
# reference HTTP/2 + HTTP/3 nginx config.
POLARIS_PROXY_CERT_PATH=
POLARIS_PUBLIC_URL=

# TimescaleDB chunk compression window (days). Unset = per-class defaults
# (rule 219): detail tables 1-day chunks, compressed after 1 day (2 for
# interface/storage/IPsec); rollups 7-day chunks, compressed after 7. A number
# applies to every table, floored at 2 (selection-aware detail) and 3 (rollups,
# upserted ~3 days back). 0 disables. Before rule 219 the default was a flat 7,
# and detail compressed nothing — the 7-day retention dropped each 7-day chunk
# the moment it became compressible (prod asset_monitor_samples: 43 GB in two
# uncompressed chunks, 2026-12-09).
TIMESCALE_COMPRESS_AFTER_DAYS=

# Persistent-state dir. When set, .env / .setup-complete / data/backups /
# public/uploads all live under this dir (Docker pins to /app/state). Only
# /app/state counts as a container signal (deploymentContext.runtimeIsContainer);
# a relocated bare-metal state dir does not refuse Restart or HA.
POLARIS_STATE_DIR=
# One-time token the first-run wizard demands (16-128 of A-Za-z0-9_-); unset = random,
# printed in the console and saved as .setup-token in the state dir (rule 108).
POLARIS_SETUP_TOKEN=
# Absolute path to the jsign jar (.jar) used to sign Windows agent binaries; unset =
# tools/jsign.jar under the app or state dir, then /opt/polaris/tools/jsign.jar.
# Env-only on purpose: the jar is run with `java -jar` (rule 107).
POLARIS_JSIGN_JAR=

# Git repository the in-app updater fetches/pulls from. When SET, it's applied
# to the `origin` remote before every update check/apply (ensureUpdateRemote in
# src/services/updateService.ts), overriding whatever the install was cloned
# from — point at a fork or internal mirror. When UNSET, the existing `origin`
# remote is left untouched (updates come from wherever the install was cloned).
# The Application Updates card surfaces the active repo + its source
# (GET /server-settings/updates/repo). The deploy/update-linux.sh
# fallback script reads the same var and repoints origin in lockstep.
#
# Charset-restricted to [A-Za-z0-9._~:/@+-] (isSafeRepoUrl in updateService).
# Anything else is IGNORED in favour of the existing origin, with an error
# logged naming the value. The in-app updater interpolates this into a SHELL
# command, and $(...) / backticks expand inside the double quotes it lands in,
# so the quoting that looks like it handles this does not. The two fallback
# SCRIPTS are unaffected either way — bash "$ENV_REPO" and PowerShell
# $UpdateRepo pass already-expanded data as one argument, never a string the
# shell re-parses. That difference is the whole reason only the Node path
# needed a guard.
POLARIS_UPDATE_REPO=

# Container installs only (no .git tree): the image the daily update check
# compares this one against (default ghcr.io/rogers-group-inc/polaris:latest).
# updateService.ts → checkImageForUpdates reads the tag's config blob
# anonymously (utils/imageRegistry.ts) and compares its
# POLARIS_BUILD_COMMIT_COUNT with this image's (the ordering key); the version
# it shows is that image's POLARIS_BUILD_VERSION. It never pulls or restarts.
POLARIS_UPDATE_IMAGE=

# Build-time only (Dockerfile ARG → ENV, computed by docker-publish.yml); never
# operator-set. POLARIS_BUILD_VERSION is the full version a container install
# shows (utils/version.ts); POLARIS_BUILD_COMMIT_COUNT is the total commit count,
# the image update check's ordering key, never displayed. Unset on host installs,
# which read the checkout.
POLARIS_BUILD_VERSION=
POLARIS_BUILD_COMMIT_COUNT=

# PEM bundle of extra CAs Node should trust, for networks that re-sign HTTPS
# with an internal CA. Node ships its OWN CA store and ignores the OS one, so a
# root the whole host trusts is still rejected inside Polaris and inside npm —
# the fingerprint is npm failing UNABLE_TO_GET_ISSUER_CERT_LOCALLY while the
# code-pull step of the same update succeeds (that path is OpenSSL, which does
# read the system store). Cisco Umbrella's intelligent proxy is the DNS-layer
# variant: the registry resolves to an Umbrella address (146.112/16), so the
# firewall never shows the real destination — same fix, its root in the OS store
# (prod, 2026-09-10). The in-app preflight message says whether THIS process has
# the variable, whether the file exists, or that the bundle lacks the CA.
#
# Read by NODE ITSELF at process start, not by the app, so it only works as a
# real environment variable: it takes effect from .env because the shipped units
# load that file with systemd's EnvironmentFile=, which exports it before node
# execs. A value the app merely parses later would be too late. `sudo` scrubs
# it, so deploy/update-linux.sh reads it back out of .env and re-supplies it to
# every npm/npx call (its app_node helper).
#
# EXTENDS the built-in roots rather than replacing them, so it is safe to leave
# set on a network that does not intercept — which is why deploy/setup-*.sh
# detect the host's bundle and write it on fresh installs
# (/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem on RHEL,
# /etc/ssl/certs/ca-certificates.crt on Debian). Windows has no system PEM: the
# root must be exported from the certificate store to a file.
#
# Also covers the app's own egress once running — Entra/Graph, Azure Arc, the
# IEEE OUI refresh, weather/map tiles, webhook delivery. Operator runbook,
# including how to recover an install whose update already failed this way:
# docs/INSTALL.md → "Networks that inspect TLS".
NODE_EXTRA_CA_CERTS=

# Public hostname the agent embeds in agent.conf when POLARIS_PUBLIC_URL isn't
# set (no scheme/port override). POLARIS_PUBLIC_URL wins when both are set.
POLARIS_PUBLIC_HOST=

# How many old agent binary versions to retain under data/agents/ when the
# Maintenance → Polaris Agent → Clean up button (or post-build auto-prune)
# runs. Newest-first; excludes the current manifest version + any in use by a
# live ManagedAgent. Default 3 (two rollback targets). 0 = prune all removable.
POLARIS_AGENT_KEEP_VERSIONS=3

# Diagnostic: "1" makes the web role log one info line per inbound agent
# /samples push (stream, count, first telemetry cpu/mem) + an enqueue line.
# Off by default; pair with the agent-side `verbose = true` to trace a round-trip.
POLARIS_AGENT_SAMPLE_LOG=

# Go toolchain for the in-app agent Build feature (forwarded to GOTOOLCHAIN on
# `go build`). Default "local" uses the host Go; "auto" downloads the version
# pinned in agent/go.mod on demand. Offline hosts must stay on "local".
GOTOOLCHAIN=local

# Diagnostic: "1"/"true" makes the ghost-merge job (collapsing duplicate-hostname
# NULL-MAC AssetSources into the canonical asset) log what it WOULD merge with no
# writes. Use when investigating unexpected merge behavior. Unset for normal ops.
POLARIS_GHOST_MERGE_DRY_RUN=

# Ordered geocoder provider chain used by discovery's location → coords path
# (geocoderService). Tried left to right, first VALID hit wins. The two fail in
# opposite directions, which is why both ship on: `nominatim` (OpenStreetMap)
# resolves place names, POIs and non-US strings but misses many real US street
# addresses; `census` (US Census TIGER) resolves US street addresses OSM has
# never heard of and returns nothing for a city/state string or anywhere
# outside the US — its hit is street-segment INTERPOLATED (right block + side,
# not the rooftop), which is why it trails rather than leads. Reorder to prefer
# Census where every geocoded string is a US street address; set EMPTY to
# disable outbound geocoding on an air-gapped install (coords then fall through
# to the metavar and CMDB tiers). Unknown names are dropped with a warning.
POLARIS_GEOCODER_PROVIDERS=nominatim,census

# Endpoint overrides for the two providers — point at an internal mirror or a
# proxy. Each must speak its provider's own API (Nominatim /search with
# q/format/limit; Census onelineaddress with address/benchmark/format).
POLARIS_GEOCODER_NOMINATIM_URL=
POLARIS_GEOCODER_CENSUS_URL=
```

> Notification delivery secrets (SMTP password, M365 client secret, Pushbullet
> token, Slack/Teams webhook URL, Web Push VAPID key) are NOT env vars — they're
> stored (masked) in the `NotificationChannel` registry, managed on the
> Automations → Delivery tab, same as Integration / Credential secrets.

Configured via the UI, not env vars: Azure SAML SSO (Server Settings → Security → Identification), syslog forwarding + SFTP archival (Server Settings → Integrations). HTTPS is managed by nginx — the cert at `POLARIS_PROXY_CERT_PATH` is operator-owned; Polaris reads it for the agent-pin fingerprint exposure only.

Copy `.env.example` to `.env` before running.
