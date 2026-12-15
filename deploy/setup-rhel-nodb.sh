#!/usr/bin/env bash
# deploy/setup-rhel-nodb.sh — Polaris deployment script for RHEL / Rocky / Alma Linux 9
#                              with a remote/external PostgreSQL database
#
# Run as root:  bash deploy/setup-rhel-nodb.sh --db-url "postgresql://user:pass@db-host:5432/polaris"
#
# What this script does:
#   1. Installs Node.js 24, git, and PostgreSQL client tools (no server)
#   2. Creates a dedicated 'polaris' system user
#   3. Clones or copies the application to /opt/polaris
#   4. Configures .env with the provided DATABASE_URL
#   5. Installs dependencies, builds, and runs migrations against the remote database
#   6. Installs and enables a systemd service
#
# Use this script when your PostgreSQL database is hosted externally
# (e.g. AWS RDS, Azure Database for PostgreSQL, a separate DB server).
#
# After running, the app will be available at http://<server-ip>:3000

set -euo pipefail

# Whether to enable EPEL if fping is not already available (see the fping
# step below). --no-epel turns it off; the repo is never enabled for
# anything else.
INSTALL_EPEL="yes"
APP_DIR="/opt/polaris"
APP_USER="polaris"
APP_GROUP="polaris"
REPO_URL="https://github.com/rogers-group-inc/polaris.git"
# POLARIS_DATABASE_URL (environment) is the safe way in; --db-url still works but
# puts the password in argv for the whole install (rule 117).
DATABASE_URL="${POLARIS_DATABASE_URL:-}"

# ─── Colors ───────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
info()  { echo -e "${GREEN}[INFO]${NC}  $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error() { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }

# node_ok — an installed Node that meets the project floor: 24+, or 22.12+
# (package.json engines ">=22.12.0"; Prisma's preinstall refuses anything
# older, so an accepted v22.4 failed `npm ci` halfway through the install —
# found on a RHEL 9.5 VM, whose DVD carries 22.4). Lockstep with engines.node.
node_ok() {
  local v
  v="$(node -v 2>/dev/null)" || return 1
  [[ "$v" =~ ^v([0-9]+)\.([0-9]+) ]] || return 1
  (( BASH_REMATCH[1] >= 24 || (BASH_REMATCH[1] == 22 && BASH_REMATCH[2] >= 12) ))
}

# ─── Root-owned files on a re-run (business rule 117(k)/(l)) ─────────────────
#
# On a fresh install root itself clones the tree moments before using it. On a
# re-run against an EXISTING install the tree is /opt/polaris, which the
# polaris account writes (every polaris unit lists it in ReadWritePaths) and
# which this script has just `git pull`ed as that account. So on a re-run
# nothing root runs or obeys — units, their drop-ins, the sudoers and tmpfiles
# entries, the polkit rule, the root helpers — is root-copied out of it.
# Instead the INSTALLED, root-owned polaris-update-sync validates the
# content-checked files and shows each root helper's diff and asks
# (`--install`), exactly as the in-app updater's held helpers are reviewed.
# POLARIS_YES=1 answers every such question with yes (configuration
# management); without a terminal and without it, changed helpers are left
# as they are and listed on the Maintenance tab.
FRESH_TREE=0
ROOT_FILES=copy          # copy | sync | skip — decided after the tree is in place
SYNC_HELPER=/usr/local/sbin/polaris-update-sync

# The installed helper is trusted only when root owns it and nobody else may
# write it; --install is the interface this script needs.
trusted_sync_helper() {
  [[ -f "$SYNC_HELPER" && ! -L "$SYNC_HELPER" ]] || return 1
  [[ "$(stat -c '%u' "$SYNC_HELPER")" == 0 ]] || return 1
  (( (8#$(stat -c '%a' "$SYNC_HELPER") & 8#022) == 0 )) || return 1
  grep -q -- '--install' "$SYNC_HELPER"
}

# An installed helper that predates --install: show the tree's copy against
# it and ask before replacing it — the one root file a re-run cannot avoid
# reading from the tree, so it is the one an administrator sees first.
bootstrap_sync_helper() {
  local snap ans=""
  snap="$(mktemp /run/polaris-sync-helper.XXXXXX)" || return 1
  if ! cp -P -- "$APP_DIR/deploy/scripts/polaris-update-sync.sh" "$snap" 2>/dev/null || [[ -L "$snap" || ! -s "$snap" ]]; then
    rm -f "$snap"; return 1
  fi
  echo
  echo "=== $SYNC_HELPER (installed copy predates the reviewed installer path)"
  diff -u "$SYNC_HELPER" "$snap" | head -n 400 || true
  if [[ "${POLARIS_YES:-0}" == 1 ]]; then
    ans=y
  else
    read -r -p "Install the new $SYNC_HELPER? [y/N] " ans </dev/tty || ans=""
  fi
  if [[ "$ans" == [yY]* ]]; then
    install -o root -g root -m 0755 "$snap" "$SYNC_HELPER"
    rm -f "$snap"
    return 0
  fi
  rm -f "$snap"
  return 1
}

decide_root_files() {
  if [[ $FRESH_TREE -eq 1 ]]; then
    ROOT_FILES=copy
  elif trusted_sync_helper || { [[ -f "$SYNC_HELPER" ]] && bootstrap_sync_helper && trusted_sync_helper; }; then
    ROOT_FILES=sync
  elif [[ -e "$SYNC_HELPER" ]]; then
    ROOT_FILES=skip
    warn "Leaving units, sudoers, polkit and root helpers as they are: $SYNC_HELPER is not a trusted root-owned copy with --install, or its update was declined. Review later with: sudo /usr/local/sbin/polaris-update-sync --apply-helpers"
  else
    # An install from before the in-app updater's root helper existed has
    # nothing installed to review with; the tree is all there is.
    ROOT_FILES=copy
    warn "No $SYNC_HELPER on this host — installing units, sudoers, polkit and root helpers from $APP_DIR/deploy WITHOUT review. Check that tree is what you expect."
  fi
}

# root_copy <mode> <src> <dest> — install a root-owned file only when this run
# copies (fresh install, or a host with no review helper); otherwise the
# `--install` run in section 8 has already validated or offered it.
root_copy() {
  [[ "$ROOT_FILES" == copy ]] || return 0
  install -o root -g root -m "$1" "$2" "$3"
}

# The shipped nginx config is checked before it replaces the live one on a
# re-run (business rule 117(m)), with the INSTALLED nginx helper's check.
nginx_conf_checked() {
  ( POLARIS_NGINX_APPLY_LIB=1 . /usr/local/sbin/polaris-nginx-apply && declare -F nginx_conf_ok >/dev/null && nginx_conf_ok "$1" )
}

# .env is the polaris account's file, so it is written AS that account
# (business rule 117(l)): root never opens a path in /opt/polaris that polaris
# could have swapped for a link, and umask 077 means the secrets are never
# readable by anyone else — not even between the file's creation and a chmod.
env_write()  { sudo -u "$APP_USER" sh -c 'umask 077; cat >  "$1"' _ "$APP_DIR/.env"; }
env_append() { sudo -u "$APP_USER" sh -c 'umask 077; cat >> "$1"' _ "$APP_DIR/.env"; }

PUBLIC_URL=""
MONITOR_REPLICAS=2
PROMETHEUS_IP="127.0.0.1"

# ─── Parse arguments ─────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --db-url)            DATABASE_URL="$2"; DB_URL_FROM_ARGV=1; shift 2 ;;
    --app-dir)           APP_DIR="$2"; shift 2 ;;
    --repo-url)          REPO_URL="$2"; shift 2 ;;
    --public-url)        PUBLIC_URL="$2"; shift 2 ;;
    --monitor-replicas)  MONITOR_REPLICAS="$2"; shift 2 ;;
    --prometheus-ip)     PROMETHEUS_IP="$2"; shift 2 ;;
    --no-epel)           INSTALL_EPEL="no"; shift ;;
    --help|-h)
      echo "Usage: POLARIS_DATABASE_URL='postgresql://user:pass@host:5432/polaris' bash setup-rhel-nodb.sh [--public-url https://polaris.example.com]"
      echo "       (or run with no URL and type it at the hidden prompt)"
      echo ""
      echo "Options:"
      echo "  --db-url            PostgreSQL connection URL — visible in ps while this runs; prefer POLARIS_DATABASE_URL"
      echo "  --app-dir           Installation directory (default: /opt/polaris)"
      echo "  --repo-url          Git repository URL"
      echo "  --public-url        https://<hostname>[:<port>]   (default: https://\$(hostname -f))"
      echo "  --monitor-replicas  N                              (default: 2)"
      echo "  --prometheus-ip     <IP>                           (default: 127.0.0.1)"
      echo "  --no-epel           Skip enabling EPEL for fping (optional dependency)"
      exit 0 ;;
    *) error "Unknown option: $1" ;;
  esac
done

# ─── Preflight ────────────────────────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  error "This script must be run as root"
fi

if [[ -z "$DATABASE_URL" ]]; then
  echo ""
  echo -e "${YELLOW}No --db-url provided. Please enter the PostgreSQL connection URL.${NC}"
  echo -e "Format: postgresql://user:password@host:5432/database"
  echo ""
  read -rsp "DATABASE_URL (input hidden): " DATABASE_URL
  echo ""
  if [[ -z "$DATABASE_URL" ]]; then
    error "DATABASE_URL is required. Use --db-url or enter it when prompted."
  fi
fi

# Validate URL format
if [[ ! "$DATABASE_URL" =~ ^postgres(ql)?:// ]]; then
  error "Invalid DATABASE_URL — must start with postgresql:// or postgres://"
fi

# Business rule 117: the database password never rides argv, where ps and
# /proc/<pid>/cmdline show it to every local account. psql gets a password-free
# URL and the password through PGPASSWORD (percent-decoded).
DB_URL_NOPASS="$DATABASE_URL"
DB_URL_PASSWORD=""
if [[ "$DATABASE_URL" =~ ^(postgres(ql)?://)([^:@/]+):([^@]*)@(.*)$ ]]; then
  DB_URL_NOPASS="${BASH_REMATCH[1]}${BASH_REMATCH[3]}@${BASH_REMATCH[5]}"
  _pw="${BASH_REMATCH[4]}"
  DB_URL_PASSWORD="$(printf '%b' "${_pw//%/\\x}")"
fi
pg_psql() { PGPASSWORD="$DB_URL_PASSWORD" psql "$DB_URL_NOPASS" "$@"; }

if [[ "${DB_URL_FROM_ARGV:-0}" == 1 ]]; then
  warn "--db-url puts the database password in the process list for this install; next time use POLARIS_DATABASE_URL."
fi

info "Starting Polaris deployment on $(hostname) (remote database mode)"

# ─── 1. Install Node.js 24 (LTS) ─────────────────────────────────────────────
# 22.12 is the hard floor (pg-boss declares >=22.12.0, @prisma/streams-local
# >=22), so v20 is no longer merely old — it is below what the dependency tree
# supports, and it went EOL in April 2026. RHEL 9 AppStream carries a nodejs:24
# module stream, so this stays on vendor-packaged Node.
#
# An existing v22 install is accepted rather than forced up: it satisfies the
# floor and is supported until ~April 2027. v20 and below are replaced.
if node_ok; then
  info "Node.js $(node -v) already installed"
else
  info "Installing Node.js 24..."
  # `module reset` first: enabling a second stream on a host already pinned to
  # nodejs:20 fails with "cannot enable multiple streams" otherwise.
  dnf module reset -y nodejs
  # An AppStream without the stream (an unregistered host on an older minor:
  # the RHEL 9.5 DVD stops at Node 22) gets a clear way forward, not dnf's
  # bare "missing groups or modules".
  dnf module enable -y nodejs:24 || error "This host's AppStream has no Node 24 module stream. Enable its Node 22 stream and install nodejs + npm first, then re-run: an installed v22 is accepted."
  dnf install -y nodejs npm
  info "Node.js $(node -v) installed"
fi

# Allow Node.js to bind to privileged ports (80, 443) without root
info "Granting Node.js low-port binding capability..."
setcap cap_net_bind_service=+ep "$(which node)"

# ─── 1b. Install Go (agent builds want 1.26+) ────────────────────────────────
# Required by the Polaris Agent build feature (Server Settings → Maintenance
# → Polaris Agent → Build); the agent's go.mod pins go 1.26 as the minimum.
# RHEL 9 ships go-toolset as an ordinary AppStream PACKAGE — there is no
# go-toolset module stream on RHEL 9 (that was RHEL 8), and the
# `dnf module enable -y go-toolset` this step used to run failed and aborted
# the whole install on every RHEL 9 host without Go already present (found on
# a RHEL 9.5 VM, 2026-10-15). How new that package is depends on the host's
# AppStream (1.22 on the 9.5 DVD), so an older Go is installed and reported,
# never fatal: the install does not need Go, only the agent build does.
if command -v go &>/dev/null && go version | grep -qE 'go1\.(2[6-9]|[3-9][0-9])'; then
  info "Go $(go version | awk '{print $3}') already installed"
else
  info "Installing Go (go-toolset)..."
  dnf install -y go-toolset || warn "Could not install go-toolset — the agent build feature needs Go 1.26+ (https://go.dev/dl/)"
  if command -v go &>/dev/null && ! go version | grep -qE 'go1\.(2[6-9]|[3-9][0-9])'; then
    warn "Go $(go version | awk '{print $3}') is older than the agent's go 1.26: agent builds will fail until Go 1.26+ is installed"
    warn "  (from https://go.dev/dl/, or a newer AppStream). Everything else in Polaris works without it."
  elif command -v go &>/dev/null; then
    info "Go $(go version | awk '{print $3}') installed"
  fi
fi

# ─── 1c. Install fping (OPTIONAL — ICMP batching) ──────────────────
# Polaris batches two ICMP cadences through fping: the packet-loss sweep (a
# burst of echoes at every monitored asset each cycle) and the ICMP status
# probe that decides whether a device is down. fping reaches up to 500 hosts
# from ONE process; without it both fall back to one `ping` per host, which is
# CORRECT and gives the same verdicts, but forks per host and cannot hold a 60s
# sweep cadence on a large fleet (the interval is floored automatically to
# whatever the host can finish).
#
# Optional on purpose: fping lives in EPEL on RHEL, and adding a third-party
# repo to an enterprise host is the operator's decision, not this script's.
# Pass --no-epel to skip that step — the plain `dnf install` is still tried
# first, in case a local mirror already carries it. Never fatal.
#
# The packaged binary carries cap_net_raw=ep as a file capability, so the
# unprivileged polaris service user can run it with no sudo wiring.
if command -v fping &>/dev/null; then
  info "fping already installed ($(fping -v 2>&1 | head -1))"
elif dnf install -y fping &>/dev/null; then
  info "fping installed"
elif [[ "$INSTALL_EPEL" == "yes" ]] \
     && dnf install -y epel-release &>/dev/null \
     && dnf install -y fping &>/dev/null; then
  info "fping installed (enabled the EPEL repository to do it)"
else
  warn "fping not installed — packet loss is still measured, but via one ping"
  warn "  process per host. On a large fleet Polaris stretches the loss sweep"
  warn "  interval to suit. To fix later:  dnf install -y epel-release fping"
fi

# ─── 1d. Install traceroute (OPTIONAL — path checks from this server) ─────
# A path check whose Sources include "This Polaris server" traces the route
# from here with the system traceroute (src/utils/serverTraceroute.ts — UDP
# probes, no privilege needed). Without it Polaris falls back to iputils'
# tracepath, and failing that records the trace with no hops and a note. In
# the base repositories; best-effort and never fatal.
if command -v traceroute &>/dev/null; then
  info "traceroute already installed"
elif dnf install -y traceroute &>/dev/null; then
  info "traceroute installed"
else
  warn "traceroute not installed — server-run path checks trace with tracepath if present."
  warn "  To fix later:  dnf install -y traceroute"
fi

# ─── 1e. Install nsupdate (OPTIONAL — ACME over RFC 2136 DNS) ─────────────
# Automatic certificate renewal (Server Settings → Web Server, business rule
# 222) can prove a DNS-01 challenge by writing the TXT record to your own DNS
# server with a TSIG key, through nsupdate. Only that one DNS provider needs
# it; Cloudflare, Azure DNS and Route 53 are plain HTTPS. In the base
# repositories; best-effort and never fatal.
if command -v nsupdate &>/dev/null; then
  info "nsupdate already installed"
elif dnf install -y bind-utils &>/dev/null; then
  info "nsupdate installed (bind-utils)"
else
  warn "nsupdate not installed — ACME's RFC 2136 DNS provider will report itself unavailable."
  warn "  To fix later:  dnf install -y bind-utils"
fi

# ─── 2. Install git ──────────────────────────────────────────────────────────
if command -v git &>/dev/null; then
  info "Git already installed"
else
  info "Installing git..."
  dnf install -y git
  info "Git installed"
fi

# ─── 3. Install PostgreSQL client tools (for pg_dump backups) ────────────────
# From PGDG and VERSIONED, never `dnf install -y postgresql`. On RHEL 9 the
# unversioned AppStream package is PostgreSQL 13, and pg_dump refuses to dump a
# server newer than itself — so a 13 client in front of the 15+ server this
# variant connects to failed every backup with "server version mismatch", while
# the old guard here (`command -v pg_dump`) reported success because a binary
# existed. Prod, 2026-09-09. The same lesson setup-rhel.sh learned for the
# SERVER packages, applied to the client. Step 5 checks the installed major
# against the actual server once the connection string is known to work.
PG_CLIENT_MAJOR=17
if [[ -x "/usr/pgsql-${PG_CLIENT_MAJOR}/bin/pg_dump" ]]; then
  info "PostgreSQL ${PG_CLIENT_MAJOR} client tools already installed"
else
  info "Installing PostgreSQL ${PG_CLIENT_MAJOR} client tools from PGDG..."
  dnf install -y "https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm" 2>/dev/null || true
  # Without this the AppStream module's packages shadow PGDG's.
  dnf -qy module disable postgresql
  dnf install -y "postgresql${PG_CLIENT_MAJOR}"
  info "PostgreSQL ${PG_CLIENT_MAJOR} client tools installed"
fi

# ─── 4. Create system user ───────────────────────────────────────────────────
if id "$APP_USER" &>/dev/null; then
  info "User '$APP_USER' already exists"
else
  info "Creating system user '$APP_USER'..."
  useradd --system --shell /bin/false --home-dir "$APP_DIR" --create-home "$APP_USER"
  info "User '$APP_USER' created"
fi

# ─── 4b. Bootstrap Polaris Agent build directories ──────────────────────────
# The in-app Build button writes to $APP_DIR/data/agents/<version>/ and
# uses $APP_DIR/.cache/go-build as Go's build cache. Create both with the
# right ownership so the first click doesn't crash on root-owned ancestors.
# data/ itself must be polaris-owned too: the app creates data/backups and
# friends at boot, and a re-run (or this step running before the clone)
# would otherwise leave it root:root and polaris-web exits on EACCES.
mkdir -p "$APP_DIR/data"
chown "$APP_USER:$APP_GROUP" "$APP_DIR/data"
mkdir -p "$APP_DIR/data/agents" "$APP_DIR/.cache/go-build"
chown -R "$APP_USER:$APP_GROUP" "$APP_DIR/data/agents" "$APP_DIR/.cache"
# The firmware repository (Server Settings → Repository) stores switch / AP / FortiGate
# images under $APP_DIR/data/firmware/ — same posture as data/agents.
mkdir -p "$APP_DIR/data/firmware"
chown -R "$APP_USER:$APP_GROUP" "$APP_DIR/data/firmware"

# ─── 4c. Java 25 + jsign (agent code signing — optional at runtime) ─────────
# Used by the agent code-signing feature (Integrations → Agents →
# Code signing): when internal-CA code signing is configured, the in-app agent
# build signs the two Windows binaries via jsign (a Java CLI). The feature is
# opt-in — missing Java/jsign only disables signing and the UI names exactly
# what's missing — so failures here warn instead of aborting the install.
JSIGN_VERSION="7.5"
JSIGN_SHA256="602a51c3545a6dc4fb99bd2ea7152b26d1345916d0c93ddfbd5936cb735af91c"
if command -v java &>/dev/null; then
  info "Java already installed"
else
  info "Installing Java 25 (headless, for agent code signing)..."
  dnf install -y java-25-openjdk-headless || \
    info "WARNING: Java install failed — agent code signing stays unavailable until Java is installed manually"
fi
if [ -f "$APP_DIR/tools/jsign.jar" ]; then
  info "jsign already present at $APP_DIR/tools/jsign.jar"
else
  info "Downloading jsign ${JSIGN_VERSION} (signs Windows agent binaries)..."
  mkdir -p "$APP_DIR/tools"
  if curl -fsSL -o "$APP_DIR/tools/jsign.jar.tmp" \
       "https://github.com/ebourg/jsign/releases/download/${JSIGN_VERSION}/jsign-${JSIGN_VERSION}.jar" \
     && echo "${JSIGN_SHA256}  $APP_DIR/tools/jsign.jar.tmp" | sha256sum -c --status -; then
    mv "$APP_DIR/tools/jsign.jar.tmp" "$APP_DIR/tools/jsign.jar"
    info "jsign ${JSIGN_VERSION} installed to $APP_DIR/tools/jsign.jar"
  else
    rm -f "$APP_DIR/tools/jsign.jar.tmp"
    info "WARNING: jsign download failed or checksum mismatch — agent code signing stays unavailable until installed manually"
  fi
  chown -R "$APP_USER:$APP_GROUP" "$APP_DIR/tools" 2>/dev/null || true
fi

# ─── 5. Test database connectivity ──────────────────────────────────────────
info "Testing database connectivity..."
if command -v psql &>/dev/null; then
  if pg_psql -c "SELECT 1" &>/dev/null; then
    info "Database connection successful"
    # pg_dump must be at least the server's major — it refuses a newer server.
    # Presence (`command -v`) said nothing about this on prod 2026-09-09, when a
    # PostgreSQL 13 client sat in front of a 15 server for months.
    _srv_major=$(pg_psql -tAX -c "SHOW server_version_num" 2>/dev/null | tr -d '[:space:]' | sed -E 's/^([0-9]{2})[0-9]{4}$/\1/')
    _dump_major=$(pg_dump --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)
    if [[ -n "$_srv_major" && -n "$_dump_major" && "$_dump_major" -lt "$_srv_major" ]]; then
      warn "pg_dump on PATH is PostgreSQL ${_dump_major} but the server is PostgreSQL ${_srv_major} — pg_dump refuses a newer server, so BACKUPS WILL FAIL."
      warn "  Fix: dnf install -y postgresql${_srv_major} (PGDG), then check that $(command -v pg_dump) is not the AppStream package: rpm -qf $(command -v pg_dump)"
    fi
    # TimescaleDB is REQUIRED, but this install path does not own the database
    # server, so it cannot install a package there — all it can do is try the
    # CREATE (it succeeds when the extension is available and the connecting
    # role is superuser / rds_superuser, and is a no-op when it already exists)
    # and say plainly what a failure costs. Not fatal here for the same reason:
    # refusing to finish would leave the operator with a half-installed app and
    # no way to fix the database from this host anyway.
    if pg_psql -v ON_ERROR_STOP=1 -X -c "CREATE EXTENSION IF NOT EXISTS timescaledb;" &>/dev/null; then
      info "TimescaleDB extension present ($(pg_psql -tAX -c "SELECT extversion FROM pg_extension WHERE extname='timescaledb'" 2>/dev/null | tr -d '[:space:]' || echo 'version unknown'))"
    else
      warn "TimescaleDB is NOT enabled on this database, and Polaris requires it."
      warn "  Without it the 36 sample + rollup tables stay plain tables: retention prunes row"
      warn "  by row instead of dropping chunks, compression never runs, and the documented"
      warn "  restore procedure's pre/post gates do nothing. Expect a much larger database."
      warn "  Have your DBA run, on this database:  CREATE EXTENSION timescaledb;"
      warn "  (it needs the package installed server-side and timescaledb in shared_preload_libraries)."
      warn "  Managed services differ — RDS, Aurora and Cloud SQL do not offer it at all; see docs/INSTALL.md."
    fi
    # pg-boss (queue runtime for monitor cadences at scale) lives in its own
    # `pgboss` schema. The role we're connecting as needs to own that schema
    # — try the grants ourselves; if our role isn't the schema owner / a
    # superuser they'll fail and we surface a clear next-steps message.
    if pg_psql -v ON_ERROR_STOP=1 -X <<'SQL' &>/dev/null
CREATE SCHEMA IF NOT EXISTS pgboss;
SQL
    then
      info "pg-boss schema present"
    else
      warn "Could not pre-create the pgboss schema as the connecting role."
      warn "Have your DBA run the following on the polaris database, replacing \$DB_USER with the role the app connects as:"
      cat <<'GRANTS'
  CREATE SCHEMA IF NOT EXISTS pgboss;
  ALTER SCHEMA pgboss OWNER TO $DB_USER;
  GRANT ALL ON SCHEMA pgboss TO $DB_USER;
  GRANT ALL ON ALL TABLES    IN SCHEMA pgboss TO $DB_USER;
  GRANT ALL ON ALL SEQUENCES IN SCHEMA pgboss TO $DB_USER;
  GRANT ALL ON ALL FUNCTIONS IN SCHEMA pgboss TO $DB_USER;
  ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON TABLES    TO $DB_USER;
  ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO $DB_USER;
  ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON FUNCTIONS TO $DB_USER;
GRANTS
      warn "Without these grants Polaris will fall back to in-process cursor mode (suitable for small/medium fleets only)."
    fi
  else
    warn "Could not connect to database — check your DATABASE_URL. Continuing anyway (the database may not be ready yet)."
    warn "Once the DB is reachable, your DBA needs to grant the polaris role ownership of the pgboss schema for the queue runtime — see docs/INSTALL.md."
  fi
fi

# ─── 6. Deploy application ───────────────────────────────────────────────────
if [[ -d "$APP_DIR/.git" ]]; then
  info "Updating existing installation..."
  cd "$APP_DIR"
  sudo -u "$APP_USER" git pull --ff-only
else
  info "Cloning repository to $APP_DIR..."
  rm -rf "$APP_DIR"
  git clone "$REPO_URL" "$APP_DIR"
  chown -R "$APP_USER:$APP_GROUP" "$APP_DIR"
  FRESH_TREE=1
fi
decide_root_files

cd "$APP_DIR"

# Node security floor (CVE-2026-111497 and successors). Warn, never refuse:
# a distro repo can trail an upstream security release by days, and the
# Platform Lifecycle card keeps saying so until the host is patched.
NODE_FLOOR_MSG="$(node "$APP_DIR/scripts/check-node-security-floor.mjs" 2>/dev/null || true)"
[[ -n "$NODE_FLOOR_MSG" ]] && warn "$NODE_FLOOR_MSG"

# ─── 7. Configure environment ────────────────────────────────────────────────
# Node ignores the OS trust store, so on a network that re-signs HTTPS with an
# internal CA every npm call fails with UNABLE_TO_GET_ISSUER_CERT_LOCALLY while
# the code-pull step in the same script succeeds (that path goes through
# OpenSSL, which DOES read the system store). Point Node at the system bundle
# so the app's outbound calls and the in-app updater's `npm ci` both trust
# whatever this host trusts. NODE_EXTRA_CA_CERTS *extends* Node's built-in
# roots rather than replacing them, so setting it is harmless on a network that
# does not intercept.
NODE_CA_BUNDLE=""
for _candidate in /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem /etc/ssl/certs/ca-certificates.crt; do
  if [[ -f "$_candidate" ]]; then NODE_CA_BUNDLE="$_candidate"; break; fi
done
if [[ ! -f "$APP_DIR/.env" ]]; then
  info "Creating .env..."
  SESSION_SECRET=$(openssl rand -base64 32)
  POLARIS_SECRET_KEY=$(openssl rand -hex 32)
  env_write <<ENVFILE
# Database (remote)
DATABASE_URL=${DATABASE_URL}

# App
PORT=3000
NODE_ENV=production
LOG_LEVEL=info

# Auth
SESSION_SECRET=${SESSION_SECRET}

# Encryption key for secrets stored in the database (SNMP communities, WinRM/SSH
# passwords + private keys, FortiManager/FortiGate API tokens, the Entra client
# secret, vCenter credentials, delivery-channel secrets). Without it those
# values are stored as PLAINTEXT, and therefore appear in plaintext in every
# pg_dump. KEEP A COPY OFF THIS HOST: sealed secrets cannot be recovered
# without this key, and a backup restored onto a host with a different key
# needs its device + integration secrets re-entered.
POLARIS_SECRET_KEY=${POLARIS_SECRET_KEY}
# Extra CA bundle for Node's TLS (see .env.example for the full rationale).
# Detected from this host's trust store at install time. Add your internal root
# to the OS store (update-ca-trust / update-ca-certificates) and it is picked
# up from here — this points at the bundle, it does not import anything itself.
NODE_EXTRA_CA_CERTS=${NODE_CA_BUNDLE}
ENVFILE
  sudo -u "$APP_USER" chmod 600 "$APP_DIR/.env"
  info ".env created with remote DATABASE_URL"
else
  info ".env already exists — skipping"
  warn "Verify DATABASE_URL in $APP_DIR/.env points to the correct remote database"
  # Installs that predate secrets-at-rest have no key, so device + integration
  # credentials sit in the clear in Postgres (and in every pg_dump). Mint one
  # here; the backfillSecretEncryption job seals the existing rows on next boot.
  if ! grep -q '^POLARIS_SECRET_KEY=' "$APP_DIR/.env"; then
    {
      echo ""
      echo "# Added by setup-rhel-nodb.sh — encryption key for secrets stored in the database"
      echo "# (SNMP communities, WinRM/SSH passwords + private keys, FortiManager/FortiGate"
      echo "# API tokens, the Entra client secret, vCenter credentials, delivery-channel"
      echo "# secrets). KEEP A COPY OFF THIS HOST: sealed secrets cannot be recovered"
      echo "# without this key, and a backup restored onto a host with a different key"
      echo "# needs its device + integration secrets re-entered."
      echo "POLARIS_SECRET_KEY=$(openssl rand -hex 32)"
    } | env_append
    warn "Generated POLARIS_SECRET_KEY — back it up somewhere other than this host before the next backup"
  fi
fi

# ─── 8. Install dependencies & build ─────────────────────────────────────────
info "Installing dependencies..."
sudo -u "$APP_USER" npm ci --include=dev

info "Building TypeScript..."
# `npm run build` (not bare tsc) so scripts/copy-build-assets.mjs runs and the
# shipped MIB .txt files land in dist/services/ — stdMibs/, without which the
# SNMP Walk tab's standard MIBs (LLDP-MIB etc.) report "not installed", and
# vendorMibs/, without which seedVendorMibs logs an error and a fresh install
# silently ships no Cisco MIBs.
sudo -u "$APP_USER" npm run build

info "Running database migrations..."
sudo -u "$APP_USER" npx prisma migrate deploy

# Seed on first deploy — check via the app's own database connection
HAS_USERS=$(sudo -u "$APP_USER" node --env-file=.env -e "
  const { PrismaClient } = require('@prisma/client');
  const p = new PrismaClient();
  p.user.count().then(c => { console.log(c); p.\$disconnect(); }).catch(() => { console.log(0); p.\$disconnect(); });
" 2>/dev/null || echo "0")
HAS_USERS=$(echo "$HAS_USERS" | tr -d '[:space:]')
if [[ "$HAS_USERS" == "" || "$HAS_USERS" == "0" ]]; then
  # Business rule 207: Polaris itself creates the first administrator when it
  # starts with no accounts (prisma/seed.ts refuses NODE_ENV=production, and
  # the first-run wizard never runs once .env holds DATABASE_URL). Its
  # password is shown at the end of this script.
  info "No accounts yet — Polaris creates the first administrator when it starts"
else
  info "Database already has $HAS_USERS user(s) — no first administrator needed"
fi

# ─── 9. Install nginx stable + self-signed cert + split-role units ────────
# Identical to setup-rhel.sh from this point on — see that script's
# corresponding section comments. We don't share via a sourced library
# because operators run these scripts via `bash deploy/setup-rhel-nodb.sh`
# directly from a fresh git clone where relative source paths get messy.
PUBLIC_URL="${PUBLIC_URL:-https://$(hostname -f)}"
MONITOR_REPLICAS="${MONITOR_REPLICAS:-2}"
PROMETHEUS_IP="${PROMETHEUS_IP:-127.0.0.1}"
HOSTNAME_FROM_URL=$(echo "$PUBLIC_URL" | sed -E 's|^https?://([^:/]+).*|\1|')
CERT_DIR="/etc/polaris-nginx"
NGINX_CONF_DEST="/etc/nginx/conf.d/polaris.conf"
NGINX_DROPIN_DIR="/etc/systemd/system/polaris-web.service.d"

info "Public URL:        $PUBLIC_URL"
info "Cert hostname:     $HOSTNAME_FROM_URL"
info "Monitor replicas:  $MONITOR_REPLICAS"

# Install nginx stable from nginx.org (RHEL AppStream is too old for HTTP/3)
if command -v nginx >/dev/null 2>&1 && nginx -v 2>&1 | grep -qE '1\.(3[0-9]|[4-9][0-9])'; then
  info "nginx $(nginx -v 2>&1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+') already installed"
else
  info "Installing nginx stable from nginx.org..."
  cat > /etc/yum.repos.d/nginx.repo <<'REPO'
[nginx-stable]
name=nginx stable repo
baseurl=http://nginx.org/packages/centos/9/$basearch/
gpgcheck=1
enabled=1
gpgkey=https://nginx.org/keys/nginx_signing.key
module_hotfixes=true

[nginx-mainline]
name=nginx mainline repo
baseurl=http://nginx.org/packages/mainline/centos/9/$basearch/
gpgcheck=1
enabled=0
gpgkey=https://nginx.org/keys/nginx_signing.key
module_hotfixes=true
REPO
  # Latest el9 build may need a newer OpenSSL than this host has (1.30.6 needs 3.5;
  # RHEL 9.5 ships 3.2) — --nobest takes the newest stable build it can run. See setup-rhel.sh 1c.
  dnf install -y nginx || dnf install -y --nobest nginx
fi

# Self-signed cert for the public hostname.
mkdir -p "$CERT_DIR"
if [[ ! -f "$CERT_DIR/cert.pem" || ! -f "$CERT_DIR/key.pem" ]]; then
  info "Generating self-signed cert for $HOSTNAME_FROM_URL..."
  openssl req -x509 -newkey rsa:2048 \
    -keyout "$CERT_DIR/key.pem" -out "$CERT_DIR/cert.pem" \
    -days 3650 -nodes \
    -subj "/CN=$HOSTNAME_FROM_URL" \
    -addext "subjectAltName=DNS:$HOSTNAME_FROM_URL" \
    >/dev/null 2>&1
fi
chown root:nginx "$CERT_DIR/cert.pem" "$CERT_DIR/key.pem"
chmod 0640        "$CERT_DIR/cert.pem" "$CERT_DIR/key.pem"
# SELinux — same as setup-rhel.sh: the cert dir's context, udp/443 for QUIC,
# and nginx's outbound connect to :3000.
selinux_nginx_policy() {
  [[ "$(getenforce 2>/dev/null)" == Disabled || -z "$(command -v getenforce)" ]] && return 0
  command -v semanage >/dev/null 2>&1 || dnf install -y policycoreutils-python-utils >/dev/null 2>&1 || {
    warn "semanage unavailable (install policycoreutils-python-utils): SELinux will block nginx's QUIC listener and its proxy to :3000"
    return 0
  }
  semanage fcontext -a -t httpd_sys_content_t "$CERT_DIR(/.*)?" 2>/dev/null || \
    semanage fcontext -m -t httpd_sys_content_t "$CERT_DIR(/.*)?" 2>/dev/null || true
  restorecon -Rv "$CERT_DIR" >/dev/null || true
  semanage port -a -t http_port_t -p udp 443 2>/dev/null || \
    semanage port -m -t http_port_t -p udp 443 2>/dev/null || true
  setsebool -P httpd_can_network_connect 1 || warn "setsebool httpd_can_network_connect failed: nginx will 502"
}
selinux_nginx_policy

# Append proxy-mode env vars if not already in .env
if ! grep -q '^POLARIS_PROXY_CERT_PATH=' "$APP_DIR/.env"; then
  {
    echo ""
    echo "# Added by setup-rhel-nodb.sh — reverse-proxy front-end"
    echo "POLARIS_PROXY_CERT_PATH=${CERT_DIR}/cert.pem"
    echo "POLARIS_PUBLIC_URL=${PUBLIC_URL}"
  } | env_append
fi
# Capacity Advisor input: replica count drives pool + max_connections sizing
# across the (web + N monitor + discovery) process group.
if ! grep -q '^POLARIS_MONITOR_REPLICAS=' "$APP_DIR/.env"; then
  {
    echo ""
    echo "# Added by setup-rhel-nodb.sh — split-role replica count (Capacity Advisor input)"
    echo "POLARIS_MONITOR_REPLICAS=${MONITOR_REPLICAS}"
  } | env_append
fi

# Install split-role systemd units. The shipped units name no PostgreSQL unit
# at all (it is a host fact, and an update overwrites these files verbatim), so
# the -nodb variant has nothing to strip — it simply writes no dependency
# drop-in. See deploy/dropins/20-postgres.conf.example.
info "Installing split-role systemd units..."
if [[ "$ROOT_FILES" == sync ]]; then
  info "Re-run on an existing install: units, sudoers, polkit and root helpers go through $SYNC_HELPER --install (business rule 117(k))"
  "$SYNC_HELPER" --install ${POLARIS_YES:+--yes} || warn "$SYNC_HELPER --install reported a problem; see above"
fi
root_copy 0644 "$APP_DIR/deploy/polaris-migrate.service" /etc/systemd/system/polaris-migrate.service
root_copy 0644 "$APP_DIR/deploy/polaris-web.service" /etc/systemd/system/polaris-web.service
root_copy 0644 "$APP_DIR/deploy/polaris-monitor@.service" /etc/systemd/system/polaris-monitor@.service
root_copy 0644 "$APP_DIR/deploy/polaris-discovery.service" /etc/systemd/system/polaris-discovery.service
root_copy 0644 "$APP_DIR/deploy/polaris-dash.service" /etc/systemd/system/polaris-dash.service
root_copy 0644 "$APP_DIR/deploy/polaris.target" /etc/systemd/system/polaris.target

# The DB is remote, so no local-postgres dependency drop-in is written. Clear
# a stale one if this host used to run its database locally — the drop-in
# survives updates by design, so nothing else would ever remove it.
for unit in polaris-migrate polaris-web polaris-monitor@ polaris-discovery polaris-dash; do
  rm -f "/etc/systemd/system/${unit}.service.d/20-postgres.conf"
done

# nginx-dependency drop-in for polaris-web
mkdir -p "$NGINX_DROPIN_DIR"
root_copy 0644 "$APP_DIR/deploy/nginx/polaris-nginx-dependency.conf" "$NGINX_DROPIN_DIR/nginx-dependency.conf"

systemctl daemon-reload

# nginx config with the operator's hostname + Prometheus IP substituted
info "Installing nginx config..."
# Read as the polaris account (the tree is its), written to a root-only
# temp file, and on a re-run checked before it replaces the live config
# (business rule 117(m)).
# The temp name does not end in .conf, so nginx never includes it.
NGINX_CONF_NEW="$(mktemp "$(dirname "$NGINX_CONF_DEST")/.polaris.conf.XXXXXX")"
sudo -u "$APP_USER" cat "$APP_DIR/deploy/nginx/polaris.conf" | sed "s|polaris\\.example\\.com|$HOSTNAME_FROM_URL|g; s|<PROMETHEUS_IP>|$PROMETHEUS_IP|g" > "$NGINX_CONF_NEW"
if [[ $FRESH_TREE -eq 0 ]] && ! nginx_conf_checked "$NGINX_CONF_NEW"; then
  rm -f "$NGINX_CONF_NEW"
  warn "Kept the existing nginx config: the shipped one did not pass the content check (or the installed polaris-nginx-apply predates it — run: sudo /usr/local/sbin/polaris-update-sync --apply-helpers)"
else
  chmod 0644 "$NGINX_CONF_NEW"
  mv -f "$NGINX_CONF_NEW" "$NGINX_CONF_DEST"
fi
nginx -t
# A stopped nginx's `nginx -t` leaves an empty, wrongly-labelled pid file the
# real start can't write (see setup-rhel.sh).
systemctl is-active -q nginx || rm -f /run/nginx.pid

# In-app nginx GUI helpers (wrapper + sudoers + tmpfiles + group membership).
# Mirrors setup-rhel.sh's 10b section so fresh -nodb installs land the
# Server Settings → Certificates nginx GUI without an extra restart cycle.
info "Installing in-app nginx GUI helpers (idempotent)..."
root_copy 0755 "$APP_DIR/deploy/scripts/polaris-nginx-apply.sh" /usr/local/sbin/polaris-nginx-apply
# The root unit the nginx GUI starts (business rule 117(o)): polaris-web is
# ProtectSystem=strict, so a sudo of the wrapper from inside it cannot write
# nginx's files; the scoped polkit rule lets polaris start this unit instead.
root_copy 0644 "$APP_DIR/deploy/polaris-nginx-apply@.service" /etc/systemd/system/polaris-nginx-apply@.service
root_copy 0440 "$APP_DIR/deploy/sudoers.d/polaris-nginx" /etc/sudoers.d/polaris-nginx
root_copy 0644 "$APP_DIR/deploy/tmpfiles.d/polaris-nginx.conf" /etc/tmpfiles.d/polaris-nginx.conf
systemd-tmpfiles --create /etc/tmpfiles.d/polaris-nginx.conf >/dev/null 2>&1 || true
# The in-app updater's group restart (business rule 117): a fixed root
# oneshot, polaris-update-sync.service, that syncs the shipped units and
# helpers and restarts polaris.target — and a polkit rule letting $APP_USER
# start THAT unit and restart the polaris units, nothing else.
root_copy 0755 "$APP_DIR/deploy/scripts/polaris-update-sync.sh" /usr/local/sbin/polaris-update-sync
# The manual updater an administrator runs is a reviewed root copy too
# (business rule 117(n)); without it the docs' `sudo /usr/local/sbin/polaris-update-linux`
# would not exist until the first update offered it.
root_copy 0755 "$APP_DIR/deploy/update-linux.sh" /usr/local/sbin/polaris-update-linux
root_copy 0644 "$APP_DIR/deploy/polaris-update-sync.service" /etc/systemd/system/polaris-update-sync.service
# A minimal RHEL 9 host has no polkit at all: the rule below is then read by
# nothing, and every start/restart the in-app updater asks systemd for is
# Access denied.
rpm -q polkit >/dev/null 2>&1 || dnf install -y polkit || warn "Could not install polkit: the in-app updater can restart only the web role"
mkdir -p /etc/polkit-1/rules.d
root_copy 0644 "$APP_DIR/deploy/polkit/49-polaris.rules" /etc/polkit-1/rules.d/49-polaris.rules
systemctl daemon-reload
info "Installed the in-app updater's root helper and its polkit rule"
if ! id -nG "$APP_USER" 2>/dev/null | grep -qw nginx; then
  usermod -aG nginx "$APP_USER"
  info "Added $APP_USER to the nginx group (cert file readability)"
fi

# Firewall
if command -v firewall-cmd &>/dev/null; then
  info "Opening TCP+UDP/443 in firewalld..."
  firewall-cmd --permanent --add-port=443/tcp >/dev/null
  firewall-cmd --permanent --add-port=443/udp >/dev/null
  firewall-cmd --reload >/dev/null
fi

# Enable units + start polaris.target (which pulls nginx in via Wants= drop-in)
for ((i=1; i<=MONITOR_REPLICAS; i++)); do
  systemctl enable "polaris-monitor@$i.service" >/dev/null
done
systemctl enable polaris-web.service polaris-discovery.service polaris-dash.service polaris-migrate.service polaris.target nginx >/dev/null
info "Starting polaris.target..."
# A re-run rewrote polaris.conf above, but starting an already-running nginx
# (polaris.target pulls it in) is a no-op: reload it so the new config is live.
if systemctl is-active -q nginx; then systemctl reload nginx || warn "nginx reload failed: journalctl -u nginx"; fi
systemctl start polaris.target

sleep 5
if systemctl is-active --quiet polaris-web.service; then
  info "polaris-web is running"
else
  warn "polaris-web may not have started — check: journalctl -u polaris-web -f"
fi

# ─── Done ─────────────────────────────────────────────────────────────────────
echo ""
info "============================================"
info "  Polaris deployment complete!"
info "  Mode:          Remote database, nginx-fronted (split-role)"
info "  URL:           $PUBLIC_URL"
info "  Cert path:     $CERT_DIR/cert.pem  (self-signed; replace with real CA cert later)"
info "  Monitor units: polaris-monitor@1..@$MONITOR_REPLICAS"
info "  Logs:          journalctl -u polaris-web -f"
info "============================================"
echo ""
warn "Self-signed cert in use. Replace before exposing publicly."

# ─── First sign-in (business rule 207) ──────────────────────────────────────
# polaris-web created the first administrator if the database had no accounts,
# and left its password in the state directory (mode 0600). Show it once here;
# Polaris deletes the file after the password is changed.
INITIAL_ADMIN_FILE="$APP_DIR/initial-admin-password"
if [[ ! -s "$INITIAL_ADMIN_FILE" && ( "$HAS_USERS" == "" || "$HAS_USERS" == "0" ) ]]; then
  for _ in $(seq 1 60); do [[ -s "$INITIAL_ADMIN_FILE" ]] && break; sleep 2; done
fi
if [[ -s "$INITIAL_ADMIN_FILE" ]]; then
  echo ""
  info "First sign-in:  username admin, password $(head -n 1 "$INITIAL_ADMIN_FILE")"
  info "  (kept in $INITIAL_ADMIN_FILE until you change it — change it after signing in)"
elif [[ "$HAS_USERS" == "" || "$HAS_USERS" == "0" ]]; then
  echo ""
  warn "No first-administrator password appeared in $INITIAL_ADMIN_FILE — check: journalctl -u polaris-web | grep -i administrator"
fi
