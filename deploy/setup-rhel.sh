#!/usr/bin/env bash
# deploy/setup-rhel.sh — Polaris deployment script for RHEL / Rocky / Alma Linux 9
#
# Run as root:  bash deploy/setup-rhel.sh --public-url https://polaris.example.com
#
# What this script does (Phase 3+ — single-process polaris.service no longer
# shipped to production; every fresh install is split-role + nginx-fronted):
#   1. Installs Node.js 24, PostgreSQL 17, Go 1.26+, git, nginx (stable ≥1.30)
#   2. Creates a dedicated 'polaris' system user + DB + role
#   3. Clones the application to /opt/polaris
#   4. Installs dependencies, builds, runs migrations
#   5. Generates a self-signed TLS cert for the supplied --public-url hostname
#      (operator replaces with a real cert later by swapping the files +
#      `systemctl reload nginx` — no code change needed)
#   6. Drops the polaris.target + polaris-web/-monitor@/-discovery/-migrate
#      systemd units; enables the monitor template at @1..@N (default N=2);
#      installs the polaris-web Wants=nginx drop-in
#   7. Configures nginx with the operator's hostname and Prometheus IP
#      (default 127.0.0.1 — change later via a drop-in if you scrape off-host)
#   8. Sets POLARIS_PROXY_CERT_PATH + POLARIS_PUBLIC_URL in .env
#   9. Opens TCP+UDP/443 in firewalld
#  10. Starts polaris.target — which pulls nginx up first via the drop-in,
#      then starts polaris-web in proxy mode (HTTP-only on 127.0.0.1:3000)
#
# After running, the app is available at the supplied --public-url. Operators
# replace the self-signed cert by overwriting /etc/polaris-nginx/{cert,key}.pem
# and reloading nginx.
#
# Arguments:
#   --public-url        https://<hostname>[:<port>]  (default: https://$(hostname -f))
#   --monitor-replicas  N                            (default: 2)
#   --prometheus-ip     <IP>                         (default: 127.0.0.1)
#   --no-epel           skip enabling EPEL for fping (optional dep, see below)
#
# Local dev (npm run dev with POLARIS_ROLE unset = "all") still works without
# any of this — it's a runtime mode in src/utils/role.ts, separate from
# production deploy artifacts.

set -euo pipefail

# Whether to enable EPEL if fping is not already available (see the fping
# step below). --no-epel turns it off; the repo is never enabled for
# anything else.
INSTALL_EPEL="yes"
APP_DIR="/opt/polaris"
APP_USER="polaris"
APP_GROUP="polaris"
DB_NAME="polaris"
DB_USER="polaris"
# Business rule 117: a random database password per install, never a constant
# (this repository is public, so a fixed default is everyone's password). It is
# written only into the mode-600 .env. An install whose .env already exists
# keeps the password it has; see docs/UPGRADING.md to rotate an old default.
DB_PASS="${POLARIS_DB_PASSWORD:-$(openssl rand -hex 24)}"
REPO_URL="https://github.com/rogers-group-inc/polaris.git"
CERT_DIR="/etc/polaris-nginx"
NGINX_CONF_DEST="/etc/nginx/conf.d/polaris.conf"
NGINX_DROPIN_DIR="/etc/systemd/system/polaris-web.service.d"

# Defaults — overridable via CLI flags below.
PUBLIC_URL=""
MONITOR_REPLICAS=2
PROMETHEUS_IP="127.0.0.1"

# ─── Colors ───────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
info()  { echo -e "${GREEN}[INFO]${NC}  $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error() { echo -e "${RED}[ERROR]${NC} $*" >&2; exit 1; }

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

# ─── Args ────────────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-url)        PUBLIC_URL="$2"; shift 2;;
    --monitor-replicas)  MONITOR_REPLICAS="$2"; shift 2;;
    --prometheus-ip)     PROMETHEUS_IP="$2"; shift 2;;
    --no-epel)           INSTALL_EPEL="no"; shift;;
    -h|--help)
      head -40 "$0" | sed -n '/^#/p'
      exit 0;;
    *) error "Unknown argument: $1";;
  esac
done

# ─── Preflight ────────────────────────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  error "This script must be run as root"
fi

if [[ -z "$PUBLIC_URL" ]]; then
  PUBLIC_URL="https://$(hostname -f)"
  warn "No --public-url supplied; defaulting to $PUBLIC_URL"
fi

if [[ ! "$PUBLIC_URL" =~ ^https:// ]]; then
  error "--public-url must start with https://, got: $PUBLIC_URL"
fi

# Pull the hostname out of the URL for the self-signed cert's CN + SAN.
HOSTNAME_FROM_URL=$(echo "$PUBLIC_URL" | sed -E 's|^https://([^:/]+).*|\1|')

info "Starting Polaris deployment on $(hostname)"
info "  Public URL:        $PUBLIC_URL"
info "  Cert hostname:     $HOSTNAME_FROM_URL"
info "  Monitor replicas:  $MONITOR_REPLICAS"
info "  Prometheus IP:     $PROMETHEUS_IP"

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

# ─── 1c. Install nginx stable (HTTP/3 ≥ 1.30 required) ─────────────────────
# RHEL 9's AppStream nginx is too old for HTTP/3, so always pull from nginx.org.
# The STABLE branch (even minors) is what we install: 1.30 is the oldest branch
# still receiving fixes, and a branch that only takes patch releases is the
# right shape for a box an operator is not watching. The mainline stanza stays
# in the repo file at enabled=0 for anyone who needs a newer feature — flip the
# two enabled= flags. The repo file pins enabled=1 on stable so unattended
# `dnf upgrade` keeps the nginx.org build instead of replacing it with
# AppStream's.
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
  # nginx.org builds each release against the CURRENT RHEL minor: 1.30.6 needs
  # OpenSSL 3.5, which a 9.5 host without newer updates lacks (found on a RHEL
  # 9.5 VM). --nobest then takes the newest stable build this host can run.
  dnf install -y nginx || dnf install -y --nobest nginx
  nginx -v 2>&1 | grep -qE '1\.(3[0-9]|[4-9][0-9])' || error "nginx $(nginx -v 2>&1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+') is older than 1.30: every nginx.org 1.30 build for el9 needs OpenSSL 3.5, which comes with RHEL 9.7. Update the host (dnf upgrade, on a registered system) and re-run"
  info "nginx $(nginx -v 2>&1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+') installed"
fi

# ─── 1d. Install fping (OPTIONAL — ICMP batching) ──────────────────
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

# ─── 1e. Install traceroute (OPTIONAL — path checks from this server) ─────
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

# ─── 1f. Install nsupdate (OPTIONAL — ACME over RFC 2136 DNS) ─────────────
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

# ─── 2. Install PostgreSQL 17 (PGDG, not AppStream) ─────────────────────────
# PGDG rather than RHEL's AppStream module, and the reason is load-bearing
# rather than preference: the TimescaleDB package requires `postgresql17-server`,
# a PGDG package name. AppStream has no package by that name at all, so an
# AppStream install can never gain the extension every sample table wants.
#
# What this block used to do was worse than it looked. It ran
# `dnf install -y postgresql-server postgresql` with no module enabled, then
# `postgresql-setup --initdb`. Verified against the RHEL 9.5 DVD:
#
#   * the AppStream `postgresql` module declares NO default stream (its defaults
#     document lists profiles for 15 and 16 and nothing else), so the modular
#     packages stay hidden until a stream is explicitly enabled;
#   * the non-modular default in AppStream is `postgresql-server-13.16-1.el9`.
#
# So a fresh install got **PostgreSQL 13** -- two majors below the 15 Polaris
# stated as its minimum at the time, incapable of TimescaleDB, and producing an
# unversioned `postgresql.service` while the units this script installed declared
# `Requires=postgresql-15.service` (the dependency is a per-host drop-in now).
# It could not satisfy its own units and was not even installing the right
# major. docs/INSTALL.md documented the PGDG path all along.
PG_MAJOR=17
PG_SERVICE="postgresql-${PG_MAJOR}"
PG_BINDIR="/usr/pgsql-${PG_MAJOR}/bin"
PG_DATADIR="/var/lib/pgsql/${PG_MAJOR}/data"

if [[ -x "$PG_BINDIR/psql" ]]; then
  info "PostgreSQL ${PG_MAJOR} (PGDG) already installed"
else
  info "Installing PostgreSQL ${PG_MAJOR} from PGDG..."
  dnf install -y "https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm"
  # Without this the AppStream module's packages shadow PGDG's.
  dnf -qy module disable postgresql
  dnf install -y "postgresql${PG_MAJOR}" "postgresql${PG_MAJOR}-server" "postgresql${PG_MAJOR}-contrib"
  info "PostgreSQL ${PG_MAJOR} installed"
fi

# Polaris spawns `psql` and `pg_dump` by BARE NAME for backup and restore
# (src/services/backupService.ts), so they have to be on the service's PATH.
# PGDG handles that itself: its packages register /usr/bin/psql and
# /usr/bin/pg_dump through `alternatives`, pointing at the installed major's
# bindir. Verified in a systemd container on AlmaLinux 9 (RHEL-compatible):
# `pg_dump` resolves to /usr/pgsql-<major>/bin/pg_dump via
# /etc/alternatives/pgsql-pg_dump and dumps a live database with no help.
#
# So this only CHECKS the link. Do NOT symlink these into /usr/local/bin --
# an earlier version of this script did, on the false assumption that PGDG put
# nothing on PATH. /usr/local/bin PRECEDES /usr/bin, so a hardcoded link there
# silently shadows the alternatives entry and would keep resolving to 15 after
# an operator moved to a newer major side by side
# (`alternatives --set pgsql-psql /usr/pgsql-NN/bin/psql`). Side-by-side majors
# are one of the reasons PGDG was chosen over AppStream, so shadowing them
# would defeat the point -- and it would fail the way that costs most, with
# backups quietly using the old client while everything looked fine.
#
# Presence is not enough — check the MAJOR. On 2026-09-09 prod's /usr/bin/pg_dump
# passed `command -v` and `alternatives --display` said it pointed at 15, but the
# file on disk was a regular binary owned by the AppStream 13 package (a leftover
# of the pre-PGDG version of this script), and pg_dump refuses a server newer
# than itself. Only `--version` tells the truth. Polaris itself now resolves
# /usr/pgsql-${PG_MAJOR}/bin/<tool> directly (src/utils/pgClientTools.ts), but
# deploy/update-linux.sh's fallback path and every human at a shell get PATH.
for _pgtool in psql pg_dump; do
  if ! command -v "$_pgtool" >/dev/null 2>&1; then
    warn "$_pgtool is not on PATH after installing PostgreSQL ${PG_MAJOR}."
    warn "  Polaris spawns it by name for backup/restore, so BACKUPS WILL FAIL until this is fixed."
    warn "  Diagnose with: alternatives --display pgsql-${_pgtool}"
    continue
  fi
  _pgtool_path=$(command -v "$_pgtool")
  _pgtool_major=$("$_pgtool_path" --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)
  if [[ -n "$_pgtool_major" && "$_pgtool_major" -lt "$PG_MAJOR" ]]; then
    warn "$_pgtool on PATH is PostgreSQL ${_pgtool_major}, not ${PG_MAJOR}: ${_pgtool_path} is probably RHEL's AppStream package"
    warn "  shadowing PGDG's alternatives link (check: rpm -qf ${_pgtool_path}). pg_dump refuses a server newer than itself,"
    warn "  so backups taken by name WILL FAIL. Fix: dnf remove postgresql postgresql-server (the unversioned packages),"
    warn "  then: alternatives --auto pgsql-${_pgtool}  and confirm with: ${_pgtool} --version"
  fi
done

# Idempotent: postgresql-N-setup refuses to run over an existing PGDATA, and
# re-running this script on a live host must not be a destructive act.
if [[ ! -s "$PG_DATADIR/PG_VERSION" ]]; then
  info "Initializing PGDATA at $PG_DATADIR..."
  "$PG_BINDIR/postgresql-${PG_MAJOR}-setup" initdb
else
  info "PGDATA already initialized at $PG_DATADIR"
fi

# ─── 2b. Install git ────────────────────────────────────────────────────────
if command -v git &>/dev/null; then
  info "Git already installed"
else
  info "Installing git..."
  dnf install -y git
  info "Git installed"
fi

# ─── 2c. TimescaleDB (REQUIRED) ─────────────────────────────────────────────
# Not optional and not "recommended": Polaris's thirty-six monitoring sample
# and rollup tables are hypertables, and without the extension the retention
# prune degrades to row-by-row deleteMany over tables that reach tens of
# millions of rows, compression never runs, and the restore path's
# timescaledb_pre_restore/post_restore gates have nothing to gate. This is an
# ERROR, not a warning: an install that silently comes up without it is one
# whose disk forecast and restore rehearsal are both wrong.
#
# PGDG is a hard prerequisite here (see the AppStream reasoning above) —
# timescaledb-2-postgresql-17 requires postgresql17-server by name, which
# AppStream has no package for.
if rpm -q "timescaledb-2-postgresql-${PG_MAJOR}" >/dev/null 2>&1; then
  info "TimescaleDB already installed"
else
  info "Installing TimescaleDB for PostgreSQL ${PG_MAJOR}..."
  cat > /etc/yum.repos.d/timescale_timescaledb.repo <<'REPO'
[timescale_timescaledb]
name=timescale_timescaledb
baseurl=https://packagecloud.io/timescale/timescaledb/el/9/$basearch
repo_gpgcheck=1
gpgcheck=0
enabled=1
gpgkey=https://packagecloud.io/timescale/timescaledb/gpgkey
sslverify=1
sslcacert=/etc/pki/tls/certs/ca-bundle.crt
metadata_expire=300
REPO
  # timescaledb-tools carries timescaledb-tune, which is what writes
  # shared_preload_libraries below. It normally arrives as a dependency; asking
  # for it by name costs nothing and covers a repo that does not pull it in.
  dnf install -y "timescaledb-2-postgresql-${PG_MAJOR}" timescaledb-tools \
    || dnf install -y "timescaledb-2-postgresql-${PG_MAJOR}" || error \
"TimescaleDB install failed. Polaris requires it — its sample tables are hypertables.
  The package lives at packagecloud.io/timescale/timescaledb (EL 9), which this host
  may not be able to reach; mirror it internally or install by hand, then re-run:
    dnf install -y timescaledb-2-postgresql-${PG_MAJOR}"
  info "TimescaleDB installed"
fi

# timescaledb-tune writes shared_preload_libraries (the extension cannot load
# without it) plus memory/worker settings derived from this host. It edits
# postgresql.conf in place and is idempotent, so it is safe on a re-run.
if "$PG_BINDIR/pg_config" --version >/dev/null 2>&1 && command -v timescaledb-tune >/dev/null 2>&1; then
  timescaledb-tune --pg-config="$PG_BINDIR/pg_config" --quiet --yes \
    || warn "timescaledb-tune failed; check shared_preload_libraries = 'timescaledb' in $PG_DATADIR/postgresql.conf by hand"
fi

# Enable and start PostgreSQL. try-restart covers the re-run case: on a host
# where PostgreSQL was already up, the tune above changed postgresql.conf and
# the new shared_preload_libraries only takes effect on a restart.
systemctl enable --now "$PG_SERVICE"
systemctl try-restart "$PG_SERVICE" || true
info "PostgreSQL is running"

# ─── 3. Create system user ───────────────────────────────────────────────────
if id "$APP_USER" &>/dev/null; then
  info "User '$APP_USER' already exists"
else
  info "Creating system user '$APP_USER'..."
  useradd --system --shell /bin/false --home-dir "$APP_DIR" --create-home "$APP_USER"
  info "User '$APP_USER' created"
fi

# ─── 3b. Bootstrap Polaris Agent build directories ──────────────────────────
# The in-app Build button writes to $APP_DIR/data/agents/<version>/ and
# uses $APP_DIR/.cache/go-build as Go's build cache (HOME=$APP_DIR for the
# build subprocess). Create both upfront with the right ownership so the
# first click doesn't crash trying to mkdir under root-owned ancestors.
# data/ itself must be polaris-owned too: the app creates data/backups and
# friends at boot, and a re-run (or this step running before the clone)
# would otherwise leave it root:root and polaris-web exits on EACCES.
mkdir -p "$APP_DIR/data"
chown "$APP_USER:$APP_GROUP" "$APP_DIR/data"
mkdir -p "$APP_DIR/data/agents" "$APP_DIR/.cache/go-build"
chown -R "$APP_USER:$APP_GROUP" "$APP_DIR/data/agents" "$APP_DIR/.cache"
# The firmware repository (Server Settings → Repository) stores switch / AP / FortiGate
# images under $APP_DIR/data/firmware/ — same posture as data/agents: never
# served, preserved across in-app updates, outside the database backup.
mkdir -p "$APP_DIR/data/firmware"
chown -R "$APP_USER:$APP_GROUP" "$APP_DIR/data/firmware"

# ─── 3c. Java 25 + jsign (agent code signing — optional at runtime) ─────────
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

# ─── 4. Create database and role ─────────────────────────────────────────────
info "Setting up PostgreSQL database..."
pushd /tmp >/dev/null
# The password goes to psql on STDIN, never argv (ps / /proc show argv to
# every local account), and is stored as SCRAM.
if sudo -u postgres "$PG_BINDIR/psql" -tc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER'" | grep -q 1; then
  # The role exists. Its password only changes when this run is also writing
  # a fresh .env — otherwise the .env already holds the password that works.
  if [[ ! -f "$APP_DIR/.env" ]]; then
    sudo -u postgres "$PG_BINDIR/psql" -v ON_ERROR_STOP=1 >/dev/null <<SQL
SET password_encryption = 'scram-sha-256';
ALTER USER $DB_USER WITH PASSWORD '$DB_PASS';
SQL
  fi
else
  sudo -u postgres "$PG_BINDIR/psql" -v ON_ERROR_STOP=1 >/dev/null <<SQL
SET password_encryption = 'scram-sha-256';
CREATE USER $DB_USER WITH PASSWORD '$DB_PASS';
SQL
fi

sudo -u postgres "$PG_BINDIR/psql" -tc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" | grep -q 1 || \
  sudo -u postgres "$PG_BINDIR/psql" -c "CREATE DATABASE $DB_NAME OWNER $DB_USER;"

# CREATE EXTENSION needs superuser, which the unprivileged app user is not —
# so this is the ONLY place it can happen, and Polaris at boot can do no more
# than detect what this created. If it fails the install stops here: a database
# without the extension is one whose sample tables never become hypertables.
sudo -u postgres "$PG_BINDIR/psql" -d "$DB_NAME" -v ON_ERROR_STOP=1 \
  -c "CREATE EXTENSION IF NOT EXISTS timescaledb;" || error \
"CREATE EXTENSION timescaledb failed on database '$DB_NAME'.
  Almost always shared_preload_libraries: confirm it names timescaledb in
  $PG_DATADIR/postgresql.conf, restart $PG_SERVICE, and re-run this script."
info "TimescaleDB extension enabled on '$DB_NAME' ($(sudo -u postgres "$PG_BINDIR/psql" -tAX -d "$DB_NAME" -c "SELECT extversion FROM pg_extension WHERE extname='timescaledb'" 2>/dev/null || echo 'version unknown'))"

# pg-boss (queue runtime for monitor cadences at scale) lives in its own
# `pgboss` schema. Make sure the polaris role owns it so pg-boss can create
# its tables and the workers can boot. Idempotent — safe to re-run.
sudo -u postgres "$PG_BINDIR/psql" -d "$DB_NAME" <<SQL
CREATE SCHEMA IF NOT EXISTS pgboss;
ALTER SCHEMA pgboss OWNER TO $DB_USER;
GRANT ALL ON SCHEMA pgboss TO $DB_USER;
GRANT ALL ON ALL TABLES    IN SCHEMA pgboss TO $DB_USER;
GRANT ALL ON ALL SEQUENCES IN SCHEMA pgboss TO $DB_USER;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA pgboss TO $DB_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON TABLES    TO $DB_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO $DB_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON FUNCTIONS TO $DB_USER;
SQL

info "Database '$DB_NAME' ready"

# Ensure pg_hba.conf allows password auth for the polaris user
PG_HBA=$(sudo -u postgres "$PG_BINDIR/psql" -tc "SHOW hba_file;" | tr -d ' ')
if ! grep -q "$DB_USER" "$PG_HBA" 2>/dev/null; then
  warn "Adding scram-sha-256 auth entry for '$DB_USER' to pg_hba.conf"
  sed -i "/^# TYPE/a local   $DB_NAME   $DB_USER   scram-sha-256\nhost    $DB_NAME   $DB_USER   127.0.0.1/32   scram-sha-256\nhost    $DB_NAME   $DB_USER   ::1/128        scram-sha-256" "$PG_HBA"
  systemctl reload "$PG_SERVICE"
fi
popd >/dev/null

# ─── 5. Deploy application ───────────────────────────────────────────────────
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

# ─── 6. Generate self-signed TLS cert ────────────────────────────────────────
# nginx serves this; agents pin its SHA-256. Operators replace by overwriting
# /etc/polaris-nginx/{cert,key}.pem with their real cert + `nginx -s reload`.
# 10-year self-signed gives plenty of runway for the operator to bring a real
# CA cert in via the cert-pin rotation flow (Server Settings → Maintenance).
mkdir -p "$CERT_DIR"
if [[ -f "$CERT_DIR/cert.pem" && -f "$CERT_DIR/key.pem" ]]; then
  info "Cert already present at $CERT_DIR — skipping generation"
else
  info "Generating self-signed cert for $HOSTNAME_FROM_URL..."
  openssl req -x509 -newkey rsa:2048 \
    -keyout "$CERT_DIR/key.pem" \
    -out    "$CERT_DIR/cert.pem" \
    -days 3650 -nodes \
    -subj "/CN=$HOSTNAME_FROM_URL" \
    -addext "subjectAltName=DNS:$HOSTNAME_FROM_URL" \
    >/dev/null 2>&1
  info "Cert generated"
fi
# 0640 root:nginx so the nginx worker (running as user nginx) can read but
# nothing else on the box can. Group `nginx` is created by the nginx RPM.
chown root:nginx "$CERT_DIR/cert.pem" "$CERT_DIR/key.pem"
chmod 0640        "$CERT_DIR/cert.pem" "$CERT_DIR/key.pem"

# SELinux: nginx must be allowed to read /etc/polaris-nginx/. semanage +
# restorecon is the persistent path (survives relabels); plain chcon is
# volatile.
selinux_nginx_policy() {
  [[ "$(getenforce 2>/dev/null)" == Disabled || -z "$(command -v getenforce)" ]] && return 0
  command -v semanage >/dev/null 2>&1 || dnf install -y policycoreutils-python-utils >/dev/null 2>&1 || {
    warn "semanage unavailable (install policycoreutils-python-utils): SELinux will block nginx's QUIC listener and its proxy to :3000"
    return 0
  }
  semanage fcontext -a -t httpd_sys_content_t "$CERT_DIR(/.*)?" 2>/dev/null || \
    semanage fcontext -m -t httpd_sys_content_t "$CERT_DIR(/.*)?" 2>/dev/null || true
  restorecon -Rv "$CERT_DIR" >/dev/null || true
  # The QUIC listener is udp/443, which RHEL 9's policy labels reserved_port_t
  # (http_port_t is tcp only there): the bind is denied and nginx refuses the
  # whole Polaris server block. A policy that already has it fails both calls.
  semanage port -a -t http_port_t -p udp 443 2>/dev/null || \
    semanage port -m -t http_port_t -p udp 443 2>/dev/null || true
  # nginx proxies to 127.0.0.1:3000 (ntop_port_t) and the role /metrics ports:
  # httpd_t may only connect out with this boolean, or every request is a 502.
  setsebool -P httpd_can_network_connect 1 || warn "setsebool httpd_can_network_connect failed: nginx will 502"
}
selinux_nginx_policy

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
  info "Creating .env from template..."
  SESSION_SECRET=$(openssl rand -base64 32)
  POLARIS_SECRET_KEY=$(openssl rand -hex 32)
  env_write <<ENVFILE
# Database
DATABASE_URL=postgresql://${DB_USER}:${DB_PASS}@localhost:5432/${DB_NAME}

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

# Reverse-proxy (nginx) front-end — Phase 1+. Polaris listens HTTP-only on
# 127.0.0.1:3000; nginx terminates TLS on 443 using the cert at
# POLARIS_PROXY_CERT_PATH. POLARIS_PUBLIC_URL is required in this mode.
POLARIS_PROXY_CERT_PATH=${CERT_DIR}/cert.pem
POLARIS_PUBLIC_URL=${PUBLIC_URL}

# Split-role replica count — the web role reads this so the Capacity Advisor
# sizes pools + max_connections correctly across the (web + N monitor +
# discovery) process group. Must match the number of polaris-monitor@N units
# enabled below; raise if you scale monitor replicas later.
POLARIS_MONITOR_REPLICAS=${MONITOR_REPLICAS}
# Extra CA bundle for Node's TLS (see .env.example for the full rationale).
# Detected from this host's trust store at install time. Add your internal root
# to the OS store (update-ca-trust / update-ca-certificates) and it is picked
# up from here — this points at the bundle, it does not import anything itself.
NODE_EXTRA_CA_CERTS=${NODE_CA_BUNDLE}
ENVFILE
  sudo -u "$APP_USER" chmod 600 "$APP_DIR/.env"
  info ".env created with generated SESSION_SECRET + POLARIS_SECRET_KEY + proxy-mode env vars"
else
  info ".env already exists — appending proxy-mode + replica + secret-key env vars if missing"
  if ! grep -q '^POLARIS_PROXY_CERT_PATH=' "$APP_DIR/.env"; then
    {
      echo ""
      echo "# Added by setup-rhel.sh — reverse-proxy front-end (Phase 1+)"
      echo "POLARIS_PROXY_CERT_PATH=${CERT_DIR}/cert.pem"
      echo "POLARIS_PUBLIC_URL=${PUBLIC_URL}"
    } | env_append
  fi
  if ! grep -q '^POLARIS_MONITOR_REPLICAS=' "$APP_DIR/.env"; then
    {
      echo ""
      echo "# Added by setup-rhel.sh — split-role replica count (Capacity Advisor input)"
      echo "POLARIS_MONITOR_REPLICAS=${MONITOR_REPLICAS}"
    } | env_append
  fi
  # Installs that predate secrets-at-rest have no key, so device + integration
  # credentials sit in the clear in Postgres (and in every pg_dump). Mint one
  # here; the backfillSecretEncryption job seals the existing rows on next boot.
  if ! grep -q '^POLARIS_SECRET_KEY=' "$APP_DIR/.env"; then
    {
      echo ""
      echo "# Added by setup-rhel.sh — encryption key for secrets stored in the database"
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

# Only seed on first deploy (skip if users table already has rows). Connect
# to the polaris database itself: `FROM polaris.public.users` from the default
# `postgres` database is a cross-database reference PostgreSQL rejects, so the
# count was always empty and a re-run re-seeded (setup-ubuntu.sh aborted on it).
HAS_USERS=$(cd /tmp && sudo -u postgres "$PG_BINDIR/psql" -d "$DB_NAME" -tAc "SELECT count(*) FROM public.users" 2>/dev/null) || HAS_USERS=""
if [[ "$HAS_USERS" == "" || "$HAS_USERS" == "0" ]]; then
  # Business rule 207: Polaris itself creates the first administrator when it
  # starts with no accounts (prisma/seed.ts refuses NODE_ENV=production, and
  # the first-run wizard never runs once .env holds DATABASE_URL). Its
  # password is shown at the end of this script.
  info "No accounts yet — Polaris creates the first administrator when it starts"
else
  info "Database already has $HAS_USERS user(s) — no first administrator needed"
fi

# ─── 9. Install split-role systemd units + nginx-dependency drop-in ─────────
info "Installing split-role systemd units (polaris-migrate, polaris-web, polaris-monitor@, polaris-discovery, polaris-dash, polaris.target)..."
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

info "Installing polaris-web's Wants=nginx drop-in..."
mkdir -p "$NGINX_DROPIN_DIR"
root_copy 0644 "$APP_DIR/deploy/nginx/polaris-nginx-dependency.conf" "$NGINX_DROPIN_DIR/nginx-dependency.conf"

# ─── The PostgreSQL ordering dependency, as a drop-in ───────────────────────
# The shipped units do not name a PostgreSQL unit: the name is a host fact
# ($PG_SERVICE here, postgresql.service on Debian/Ubuntu, nothing at all for an
# external DB), and every update overwrites the main unit files verbatim. A
# major written into a unit therefore survives only until the next update, and
# a host handed a Requires= for a unit it does not have fails to start.
# Drop-ins survive both sync paths, so it lives here instead. Reference copy:
# deploy/dropins/20-postgres.conf.example.
info "Installing the PostgreSQL dependency drop-in (${PG_SERVICE}.service)..."
for unit in polaris-web polaris-monitor@ polaris-discovery polaris-dash polaris-migrate; do
  mkdir -p "/etc/systemd/system/${unit}.service.d"
  cat > "/etc/systemd/system/${unit}.service.d/20-postgres.conf" <<DROPIN
# Written by deploy/setup-rhel.sh. Survives updates — the main unit file does
# not. Change the unit name here if the database moves to another major.
[Unit]
After=${PG_SERVICE}.service
Requires=${PG_SERVICE}.service
DROPIN
done

systemctl daemon-reload

# ─── 10. Configure nginx ────────────────────────────────────────────────────
info "Installing nginx config (server_name=$HOSTNAME_FROM_URL, prometheus_ip=$PROMETHEUS_IP)..."
# The shipped polaris.conf hardcodes polaris.example.com as the
# server_name and <PROMETHEUS_IP> as the allowlist placeholder. Substitute
# both for this install's values. Operators can replace later by editing the
# drop-in at /etc/nginx/conf.d/polaris-local.conf (don't edit polaris.conf
# directly — the in-app updater syncs it on every release).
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

info "Validating nginx config..."
nginx -t
# With nginx stopped, `nginx -t` run as root leaves an empty /run/nginx.pid
# labelled unconfined var_run_t; SELinux then denies the real start writing
# it, and systemd fails the unit on the empty file. Only a running nginx owns it.
systemctl is-active -q nginx || rm -f /run/nginx.pid

# ─── 10b. Install in-app nginx GUI helpers ──────────────────────────────────
# /usr/local/sbin/polaris-nginx-apply + narrow sudoers grant + tmpfiles
# staging dir back the Server Settings → Certificates nginx GUI.
# Existing installs picking this up via in-app update get the same wiring
# through updateService.ts's sync block, but we land it eagerly here so
# fresh installs work out of the box without an extra restart cycle.
info "Installing in-app nginx GUI helpers (idempotent)..."
root_copy 0755 "$APP_DIR/deploy/scripts/polaris-nginx-apply.sh" /usr/local/sbin/polaris-nginx-apply
# The root unit the nginx GUI starts (business rule 117(o)): polaris-web is
# ProtectSystem=strict, so a sudo of the wrapper from inside it cannot write
# nginx's files; the scoped polkit rule lets polaris start this unit instead.
root_copy 0644 "$APP_DIR/deploy/polaris-nginx-apply@.service" /etc/systemd/system/polaris-nginx-apply@.service
root_copy 0440 "$APP_DIR/deploy/sudoers.d/polaris-nginx" /etc/sudoers.d/polaris-nginx
root_copy 0644 "$APP_DIR/deploy/tmpfiles.d/polaris-nginx.conf" /etc/tmpfiles.d/polaris-nginx.conf
systemd-tmpfiles --create /etc/tmpfiles.d/polaris-nginx.conf >/dev/null 2>&1 || true
if ! id -nG "$APP_USER" 2>/dev/null | grep -qw nginx; then
  usermod -aG nginx "$APP_USER"
  info "Added $APP_USER to the nginx group (cert file readability)"
fi

# The in-app updater restarts the whole process group, not just its own
# process: the web role migrates the database, so monitor and discovery must
# not keep running the previous release against the new schema. That group
# restart needs a polkit grant for the polaris user. Without it the updater
# quietly falls back to restarting only the web process, and the update looks
# like it worked. Documented in docs/INSTALL.md since the split-role layout
# shipped, and installed by no script until now.
# Business rule 117: the restart is a fixed root oneshot,
# polaris-update-sync.service, and the grant covers starting THAT unit and
# restarting the polaris units — nothing else.
if [[ -f "$APP_DIR/deploy/polkit/49-polaris.rules" ]]; then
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
else
  warn "deploy/polkit/49-polaris.rules not found — the in-app updater will only be able to restart the web role"
fi

# ─── 11. Firewall ───────────────────────────────────────────────────────────
if command -v firewall-cmd &>/dev/null; then
  info "Opening TCP+UDP/443 in firewalld..."
  firewall-cmd --permanent --add-port=443/tcp >/dev/null
  firewall-cmd --permanent --add-port=443/udp >/dev/null
  firewall-cmd --reload >/dev/null
fi

# ─── 12. Enable + start services ────────────────────────────────────────────
info "Enabling polaris-monitor@1..@$MONITOR_REPLICAS, polaris-discovery, polaris.target, nginx..."
for ((i=1; i<=MONITOR_REPLICAS; i++)); do
  systemctl enable "polaris-monitor@$i.service" >/dev/null
done
systemctl enable polaris-web.service >/dev/null
systemctl enable polaris-discovery.service >/dev/null
systemctl enable polaris-dash.service >/dev/null
systemctl enable polaris-migrate.service >/dev/null
systemctl enable polaris.target >/dev/null
# Don't `--now` nginx; polaris.target's start pulls it in via the Wants= drop-in.
systemctl enable nginx >/dev/null

info "Starting polaris.target (this brings up nginx first, then polaris-web + workers)..."
# A re-run rewrote polaris.conf above, but starting an already-running nginx
# (polaris.target pulls it in) is a no-op: reload it so the new config is live.
if systemctl is-active -q nginx; then systemctl reload nginx || warn "nginx reload failed: journalctl -u nginx"; fi
systemctl start polaris.target

# ─── 13. Smoke checks ──────────────────────────────────────────────────────
info "Waiting 5s for services to settle..."
sleep 5

SMOKE_FAILED=0
if ss -ltnp 2>/dev/null | grep -qE ':443.*nginx'; then
  info "✓ nginx TCP listener on :443"
else
  warn "✗ nginx TCP listener on :443 not detected"
  SMOKE_FAILED=1
fi
if ss -lunp 2>/dev/null | grep -qE ':443.*nginx'; then
  info "✓ nginx UDP listener on :443 (HTTP/3)"
else
  warn "✗ nginx UDP listener on :443 not detected"
  SMOKE_FAILED=1
fi
# Address only: `ss -p` names node's listening thread (MainThread), not node.
if ss -ltn 2>/dev/null | grep -qF '127.0.0.1:3000 '; then
  info "✓ Polaris web bound to 127.0.0.1:3000 (proxy mode)"
else
  warn "✗ Polaris web not bound to 127.0.0.1:3000 — check journalctl -u polaris-web"
  SMOKE_FAILED=1
fi

# ─── Done ─────────────────────────────────────────────────────────────────────
echo ""
info "============================================"
info "  Polaris deployment complete!"
info "  URL:           $PUBLIC_URL"
info "  Cert path:     $CERT_DIR/cert.pem  (self-signed; replace with real CA cert later)"
info "  Monitor units: polaris-monitor@1..@$MONITOR_REPLICAS"
info "  Logs:          journalctl -u polaris-web -f"
info "  Status:        systemctl status polaris.target"
info "============================================"
if [[ $SMOKE_FAILED -ne 0 ]]; then
  echo ""
  warn "One or more smoke checks failed. Verify manually before declaring done."
  warn "  journalctl -u nginx -n 50"
  warn "  journalctl -u polaris-web -n 50"
fi
echo ""
warn "Self-signed cert in use. Replace with your real CA cert by:"
warn "  1. Copy your cert + key to $CERT_DIR/cert.pem and $CERT_DIR/key.pem"
warn "  2. chown root:nginx + chmod 0640 on both files"
warn "  3. Stage the new pin in Server Settings → Maintenance → Polaris Agent → Cert pin rotation"
warn "  4. systemctl reload nginx"
warn "  5. Wait for agents to heartbeat, then retire the old pin"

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
