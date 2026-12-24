# Polaris — Upgrade Guide

Everything here is for an install that **already exists**. Fresh installs are
[docs/INSTALL.md](INSTALL.md); day-to-day application updates are the in-app
updater (Server Settings → **Maintenance → Updates**), which needs none of this.

What lands here instead: the one-time moves the updater deliberately cannot make
for you, because they replace a runtime, a database major or the service layout
underneath the app rather than the app itself.

| If you need to… | Read |
|---|---|
| move a host to Node 24 | *Upgrading Node on an existing install* |
| move a host to the Java 25 signing JDK | *Upgrading the signing JDK to Java 25* |
| leave PostgreSQL 15 (or 13) for 17 | *Moving an existing install to PostgreSQL 17* |
| leave RHEL AppStream's Postgres for PGDG | *Migrating from AppStream Postgres to PGDG* |
| leave the pre-Phase-3 single `polaris.service` for the split-role units | *Upgrading a legacy single-process install* |
| put nginx in front of a pre-nginx install | *Migrating an existing install to the nginx front end* |
| restart an update that died on a TLS-intercepting network | *Recovering an install whose update already failed on TLS interception* |
| put an existing HA cluster's Patroni REST API on TLS | *Patroni REST API over TLS* |
| run `update-linux.sh` / `setup-rhel-ha.sh` safely | *Run the manual updater's reviewed copy* |
| turn on IPv6 for an existing Docker / podman install | *Turning on IPv6 in an existing container install* |
| turn on automatic certificate renewal (ACME or a watched folder) | *Automatic certificate renewal on an existing install* |
| update an install last updated before June 2026 | *Updating an install older than June 2026* |
| update a git install from 0.9 to 1.0 ("Failed to check for updates: Command failed: git fetch") | *Updating a 0.9 git install to 1.0* |

Each one stops the service, so each one wants a maintenance window. None of them
is on a schedule — do them when the Platform Lifecycle card (Server Settings →
Maintenance) says the component is past, or approaching, its end of life.

---

## Updating a 0.9 git install to 1.0

The project's history was rewritten before the 1.0 release, so every commit id
changed. A git-based install (RHEL / Ubuntu) on any 0.9 version cannot follow
it in place:

- **Check for Updates fails** with "Failed to check for updates: Command
  failed: git fetch --all --tags --prune". The first fetch after the rewrite
  downloads the whole repository again (about 600 MB), and the 0.9 updater
  stops a fetch after 30 seconds. From 1.0 on the updater allows 15 minutes and
  the check can be cancelled.
- **Apply Update would refuse** even after a fetch: the 0.9 updater pulls with
  `git pull --ff-only`, and the rewritten branch is not a fast-forward of the
  old one.

Move the checkout once by hand, then let the updater do the rest. Untracked
files (`.env`, `data/`, uploads) are not touched.

```bash
cd /opt/polaris
sudo -u polaris git fetch --all --tags --prune   # a few minutes
sudo -u polaris git reset --hard origin/main
```

Then open Server Settings → Maintenance and click **Check for Updates**. The
card notes that the checkout is ahead of the running build; **Apply Update**
installs, builds, migrates and restarts as usual (its pull step reports the
code is already current).

Container installs are not affected: they pull images, not git history.

An install that predates June 2026 also needs the next section first.

---

## Updating an install older than June 2026

Polaris is pre-1.0 and does not promise a direct update from any older release.
The boot-time jobs that converted April–June 2026 data shapes (monitor-settings
hierarchy and per-class streams, the per-entity sample-retention setting, the
`pending` → `recovering` monitor state, asset-source backfills, legacy tag
scrubs and similar) were removed on 2026-11-09. An install whose code predates
**2026-06-03** has never run them, and a current release will not.

Such an install updates in two steps:

1. **Update to the last release that still carries those jobs** — commit
   `1270b0e00` (version `0.9.5447`) — and let every role start once, so the
   jobs run.
   - git-based installs (RHEL / Ubuntu). The updaters always move to the
     branch tip, so this step is by hand. Take a backup first.

     ```bash
     sudo systemctl stop polaris.target
     cd /opt/polaris
     sudo -u polaris git fetch origin
     sudo -u polaris git checkout 1270b0e00
     sudo -u polaris npm ci --include=dev
     sudo -u polaris npm run build
     sudo -u polaris npx prisma migrate deploy
     sudo systemctl start polaris.target
     journalctl -u polaris-web -n 100 --no-pager   # wait for startup to finish
     ```
   - Docker / podman: set `POLARIS_IMAGE=ghcr.io/rogers-group-inc/polaris:sha-1270b0e`
     in `.env`, then `docker compose up -d` (or `podman compose up -d`), and
     wait for the web container to finish starting.
2. **Then update normally.** A git checkout goes back to its branch first,
   reset to the published one (`sudo -u polaris git checkout -B main origin/main`;
   the branch was rewritten for 1.0, so the install's old local `main` would
   not fast-forward), then the in-app updater. A container
   install removes the `POLARIS_IMAGE` line (back to `:latest`) and pulls.

The intermediate commit needs the same runtime floor as today (Node 22.12+,
PostgreSQL 17 with TimescaleDB); move the runtime first, using the sections
below, if the install is older than that too.

An install updated at any point since 2026-06-03 needs neither step.

---

## Upgrading Node on an existing install

**The in-app updater does not do this, by design.** No path through it calls a
package manager — not `src/services/updateService.ts`, not
`deploy/update-linux.sh`, not the root helper the updater's last step starts
(`/usr/local/sbin/polaris-update-sync`, run by `polaris-update-sync.service`).
That helper's commands are fixed in a root-owned file and it only syncs unit
files, the nginx helpers and the nginx config before restarting the group
(business rule 117). Handing the web application a package manager to save a
once-every-two-years operation is a poor trade. Node upgrades are an operator
(or configuration-management) task.

Order matters. Native modules are compiled against the Node headers present at
install time, so **`node_modules` must be rebuilt after the runtime changes** —
and `npm ci` deletes `node_modules` before it installs, so the service must be
down for the whole window rather than restarted at the end.

### The scripted path

`deploy/upgrade-node.sh` performs the whole sequence with preflight checks, a
pre-migration `pg_dump`, and a fail-safe: if `npm ci` fails it leaves the service
stopped rather than starting a host with no dependencies.

```bash
cd /opt/polaris

# See exactly what it would do; changes nothing.
sudo bash deploy/upgrade-node.sh --dry-run

# Do it.
sudo bash deploy/upgrade-node.sh
```

Useful flags: `--target 22` (Node 22 LTS instead of 24), `--skip-backup` (no
`pg_dump` first), `--pull` (fast-forward the checkout before rebuilding).
`POLARIS_APP_DIR` and `POLARIS_APP_USER` override the `/opt/polaris` + `polaris`
defaults, and `POLARIS_UPGRADE_BACKUP_DIR` moves the `pg_dump` out of its default,
root-only `/var/backups/polaris`. The dump is written 0600 and deleted once the
upgrade succeeds; pass `--keep-backup` to keep it.
All three are read from the invoking environment, not from `.env` — they are
script arguments, not Polaris runtime settings.

The script is idempotent: on a host that already meets the floor with a current
build it reports that and exits without stopping anything.

**Security patches within the same major.** When the installed major is fine
but the patch is below the security floor Polaris records for it (for example
Node 24 below 24.22.1, for CVE-2026-111497), the script updates Node *within*
that major from whatever repository installed it — `dnf upgrade nodejs npm` or
`apt-get install --only-upgrade nodejs`. It asks the repository first: if no
newer `nodejs` is offered, it says so and exits **without stopping Polaris**.
When one is, the window is a restart, not a rebuild — a patch inside the same
major keeps the native-module ABI, so `npm ci` and the build are skipped unless
`dist/` is stale or you passed `--pull`. The Platform Lifecycle card shows
**Security update** for as long as the host is below the floor.

On RHEL, "the repository has it" means Red Hat has published an RHSA for the
`nodejs` module stream and, on a Satellite-managed host, that the content view
carrying it has been published to this host. Check that with whoever runs
Satellite before re-running.

### The manual path

Equivalent to the above, if you would rather run each step yourself:

```bash
# 1. Stop Polaris (all roles).
sudo systemctl stop polaris.target

# 2. Replace the runtime. RHEL 9 AppStream carries a nodejs:24 stream; the reset
#    is required because a host pinned to nodejs:20 refuses a second stream.
sudo dnf module reset nodejs -y
sudo dnf module enable nodejs:24 -y
sudo dnf install -y nodejs
node -v        # expect v24.x

#    Ubuntu/Debian instead:
#    curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
#    sudo apt install -y nodejs

# 3. Rebuild dependencies against the new ABI, then rebuild the app.
cd /opt/polaris
sudo -u polaris npm ci --include=dev
sudo -u polaris npm run build

# 4. Start, then confirm.
sudo systemctl start polaris.target
systemctl status 'polaris-*' --no-pager
journalctl -u polaris-web -n 50 --no-pager
```

Two things to check afterwards. `npm ci` should no longer print `EBADENGINE`
warnings for `pg-boss` or `@prisma/streams-local` — those warnings were the
symptom of running below the floor. And if the install uses pg-boss queue mode,
confirm it still comes up (Server Settings → Maintenance → Database → *Monitor
queue*), since pg-boss was the package demanding `>=22.12` in the first place.

If step 3 fails, **do not start the service** — `npm ci` will have left
`node_modules` empty and the process cannot boot. Fix the install error and re-run
step 3; nothing else in the sequence needs repeating.

---

## Upgrading the signing JDK to Java 25

**Who needs this.** Any host installed before 2026-09-09. Until then the scripts
provisioned Java 17 — and the Ubuntu ones installed `default-jre-headless`, which
is 17 on 22.04 and 21 on 24.04 — while [docs/INSTALL.md](INSTALL.md#supported-platform-versions)
→ *Supported platform versions*, every current install path and the running app
all state **25**. Two places say so, and neither is an outage:
Server Settings → Maintenance → **Platform Lifecycle** grades the Java row *below
Polaris's minimum*, which is critical and reaches the sidebar alert, and the **Code
signing** card says it requires Java 25+.

**Nothing is broken while you wait.** jsign 7.5 is Java 8 bytecode, so signing keeps
working on 17 or 21 — an old JDK costs runway (17 dies 2027-09-30; 25 runs to
2030-09-30) and a fleet that signs with a different major per host, not capability.
Polaris never refuses an older JVM: `signingAvailability` checks only that `java`
*runs*, so the Code signing card reads **Ready** on 17 and the Platform Lifecycle
card is the only thing that objects. This is a maintenance-slot task.

**Nothing does it for you.** The in-app updater installs no system packages —
deliberately, and the Node section above says what it can and cannot reach —
`deploy/update-linux.sh` never mentions Java, and
re-running a setup script will not help either: both scripts skip the JDK entirely
when `command -v java` already succeeds. They are written for a fresh host, where
"some Java" means done.

**Where it has to land.** On the host running the **web** role — that is the process
that shells out to jsign after an in-app agent build, and the one that probes
`java -version` for the lifecycle card. A monitor-, discovery- or dash-only host
needs no JDK at all. On an HA pair, do both nodes, since either can be the web host.

**No downtime, and no restart** in the normal case: Polaris execs `java` per
operation and caches nothing about it, so installing the package *is* the change.
The exception is a JDK that lands outside the service's `PATH` (a tarball under
`/opt`, say) — that needs `JAVA_HOME`/`PATH` in a unit drop-in and a restart of
`polaris.target`.

### RHEL / Rocky / AlmaLinux 9

```bash
sudo dnf install -y java-25-openjdk-headless
java -version                      # expect: openjdk version "25.0.x"
```

If it still reports 17, both JDKs are installed and `alternatives` still prefers the
old one — pick the `java-25` entry, then re-check:

```bash
sudo alternatives --config java
java -version
```

Remove the old JDK only **after** the verification below passes, and check first that
nothing else on the host wants it:

```bash
dnf repoquery --installed --whatrequires java-17-openjdk-headless
sudo dnf remove java-17-openjdk-headless
```

### Ubuntu / Debian

```bash
sudo apt-get update
sudo apt-get install -y openjdk-25-jre-headless
java -version                      # expect: openjdk version "25.0.x"
sudo update-alternatives --config java   # only if the old JDK still wins
```

On a host installed by an older `setup-ubuntu.sh` the JVM you are replacing came in
as `default-jre-headless`, so purge the versioned package behind it —
`openjdk-17-jre-headless` on 22.04, `openjdk-21-jre-headless` on 24.04 — not the
metapackage alone. Simulate first; `-s` changes nothing and prints what would go:

```bash
sudo apt-get -s purge default-jre-headless openjdk-17-jre-headless
sudo apt-get purge -y default-jre-headless openjdk-17-jre-headless
sudo apt-get autoremove -y
java -version
```

### Docker / Podman

No host-side JDK work: the image has carried `openjdk-25-jre-headless` and the
SHA-256-pinned jsign jar since 2026-09-09. Pull the current image and recreate:

```bash
docker compose pull                # podman compose pull
docker compose up -d
docker compose exec web java -version
```

The signing keystore is deliberately not in the image — it lives under the mounted
state dir (`./state/tools/codesign.pfx`) — so recreating the containers leaves it
alone.

### Verify

1. **As the service account**, since that is the process that execs it:
   `sudo -u polaris java -version`.
2. Integrations → **Agents** → **Code signing (internal CA)** → **Test**.
   It checks Java, the jsign jar and the keystore password (no TSA call) and reports
   `Ready: openjdk version "25.0.x" … + /opt/polaris/tools/jsign.jar, keystore
   readable`. Read the version it prints rather than the word *Ready* — Ready is
   what it said on Java 17 too.
3. Build the agents — Integrations → **Agents** tab → **Polaris Agent** card
   → **Build agent binaries** — and confirm no `agent.build.sign_failed` Event and no
   signing warning in the sidebar. Signing is fail-open: a build that ships unsigned
   still reports success.
4. Maintenance → **Platform Lifecycle**: the Java row should read 25 and grade clean.
   **It can lag up to 6 hours** — the card serves a memoised observation and has no
   refresh button. Restart `polaris-web` to clear it, or request
   `GET /api/v1/server-settings/platform-lifecycle?refresh=1`. The alert the baseline
   lifecycle automation raised clears on the daily watch, which re-observes at most
   once in 20 hours.

**If the card shows a version but no certificate subject / issuer / expiry**,
`keytool` was not found. These packages ship it beside the JVM rather than on `PATH`;
Polaris looks on `PATH`, then `JAVA_HOME`, then the running JVM's own `java.home`.
Set `JAVA_HOME` in the service environment if your JDK landed somewhere unusual.

**Rollback** is `alternatives --config java` (`update-alternatives` on Debian/Ubuntu)
back to the old entry — which is why removing the old JDK is the last step, not part
of the install. Polaris stores nothing about which JDK it used.

---

## Moving an existing install to PostgreSQL 17

Installs provisioned before 2026-09-09 are on **PostgreSQL 15** (RHEL), or on whatever major
the distro froze on (**14** on Ubuntu 22.04, **16** on 24.04 — the old script installed the
unversioned metapackage). None of them stop working, and **nothing in Polaris forces this
move**: the backup path resolves `pg_dump`/`psql` from the *server's* reported version, and the
unit dependency is a per-host drop-in. What you get by moving is TimescaleDB past the 2.28.x
line — 2.29 dropped PostgreSQL 15 — and a major with four more years of upstream support.

This is an operator task in a maintenance window, not something the in-app updater can do: it
runs as the unprivileged app user and cannot install packages.

**Before anything else,** confirm the extension exists for the target major on your platform.
`timescaledb-2-postgresql-17` is published for EL 9 and for Debian/Ubuntu; if it were not, the
rest of this is moot.

```bash
# 1. Back up, and REHEARSE THE RESTORE into a scratch database. The restore path
#    is the only code that calls timescaledb_pre_restore()/post_restore(), so it
#    is the step most likely to surprise you. Do not skip the rehearsal.
sudo systemctl stop polaris.target

# 2. Install 17 SIDE BY SIDE. Do not remove 15 — it is the rollback.
sudo dnf install -y postgresql17 postgresql17-server postgresql17-contrib
sudo dnf install -y timescaledb-2-postgresql-17
sudo /usr/pgsql-17/bin/postgresql-17-setup initdb

# 3. Match the extension version across the two clusters first. pg_upgrade
#    refuses to carry a library the new cluster does not have, and TimescaleDB
#    must be in shared_preload_libraries on BOTH.
sudo timescaledb-tune --pg-config=/usr/pgsql-17/bin/pg_config --quiet --yes

# 4. Upgrade. --check first; it changes nothing and reports what would fail.
sudo -u postgres /usr/pgsql-17/bin/pg_upgrade \
  --old-bindir=/usr/pgsql-15/bin --new-bindir=/usr/pgsql-17/bin \
  --old-datadir=/var/lib/pgsql/15/data --new-datadir=/var/lib/pgsql/17/data --check
# then re-run without --check

# 5. Point the units at the new service. This is the drop-in, NOT the unit file.
for u in polaris-web polaris-monitor@ polaris-discovery polaris-dash polaris-migrate; do
  printf '[Unit]\nAfter=postgresql-17.service\nRequires=postgresql-17.service\n' \
    | sudo tee "/etc/systemd/system/$u.service.d/20-postgres.conf" >/dev/null
done
sudo systemctl daemon-reload
sudo systemctl disable --now postgresql-15
sudo systemctl enable --now postgresql-17
sudo systemctl start polaris.target
```

Then, in order:

1. **Update the extension** — `ALTER EXTENSION timescaledb UPDATE;` against the polaris
   database, then restart PostgreSQL so the new library is the one loaded.
2. **Count what survived.** Hypertables, chunks, chunk intervals and retention policies, before
   and after. Server Settings → **Maintenance** shows the capacity snapshot; compare it against
   the figure you wrote down before the window. CI cannot help here — its Postgres has no
   TimescaleDB, so a green test suite proves nothing about this step.
3. **Take a real backup through Polaris** and restore it into a scratch database. That exercises
   the version-sensitive restore gates against the new major, which is the part no dry run covers.
4. **Only then remove the old major's packages** (`postgresql15*`) and the old data directory.
   Until you do, `/usr/bin/pg_dump` may still be the 15 binary — `pg_dump --version` is the
   check, and `alternatives --display` will not tell you the truth. See
   [docs/INSTALL.md](INSTALL.md#pg_dump-server-version-mismatch) → *`pg_dump`: server version
   mismatch*.

**Rollback** is "point the drop-ins back at `postgresql-15.service`, re-enable it, restart the
target" — which works for exactly as long as you keep the old cluster and its packages. Keep
both until the new major has run a full retention cycle.

On **Ubuntu/Debian**, the same shape with `pg_upgradecluster 15 main` after installing
`postgresql-17` from PGDG, and the drop-in stays `postgresql.service` throughout — Debian's
wrapper follows whichever cluster is configured.

### On Docker / Unraid, where PostgreSQL is its own container

None of the above applies: there are no packages to install side by side and no `pg_upgrade` to
run, because the official image ships exactly one major's binaries. The move is a **dump and
restore into a new container with a new data directory**, and the old container is the rollback.

**A tag swap is not an upgrade.** Point a `postgres:17` image at a data directory `initdb`
created under 15 and it exits immediately with `database files are incompatible with server` —
the entrypoint deliberately refuses to convert it. Nothing is destroyed and flipping the tag
back brings 15 up again, but the upgrade never happens on its own. For the same reason, a copy
of the old appdata directory is a **rollback artifact, not a migration artifact**: it can only
ever be restored back into 15.

Polaris is down from step 3 to step 8. The dump and the restore are the clock, and they scale
with sample volume rather than asset count.

1. **Take stock.** `docker exec -it <pg15> psql -U polaris -d polaris -c '\dx'` — note whether
   `timescaledb` is present, and if so its exact `extversion`. Record `POSTGRES_USER` /
   `POSTGRES_PASSWORD` / `POSTGRES_DB`, the network and port, any tuning you applied, and the
   row counts on `assets` and `asset_monitor_samples` as your before-figure for step 7.

2. **Back up.** Server Settings → **Maintenance** writes to `data/backups/` on the bind mount.
   Two things about that file: it is named by backup **id** (`bk-<epoch-ms>`), not by the
   `polaris-backup-<version>-<timestamp>.gz` name shown in the UI, and it is gzipped plain SQL
   (or AES-256-GCM behind a `POLARIS\0` header if you set a passphrase, in which case only the
   in-app Restore card can read it). Take it immediately before step 3 — Polaris keeps
   collecting until it stops, and anything written after the backup does not make the trip.
   Copy `/mnt/user/appdata/polaris` off the host too: it holds `.env`, and `.env` holds
   `POLARIS_SECRET_KEY`, without which every stored credential in the restored database is
   undecryptable.

3. **Stop the Polaris container.** Leave PostgreSQL 15 running — you still have to read from it.

4. **Create the 17 container against a NEW appdata path**, with the same `POSTGRES_USER` /
   `POSTGRES_PASSWORD` / `POSTGRES_DB` and on the same network. Give it a temporary host port so
   it cannot collide with 15. Use `timescale/timescaledb:<ver>-pg17` — the extension is required,
   so this is the image even if the old container was plain `postgres` (match the version from
   step 1 and `ALTER EXTENSION timescaledb UPDATE;` afterwards — 2.28.x was the last line
   supporting PostgreSQL 15 and 2.29 dropped it, so check the overlap before you pick a tag).
   Start it with `-c shared_preload_libraries=timescaledb`: the image only writes that into
   `postgresql.conf` during `initdb`.

5. **Restore.** With no TimescaleDB in the *source*, the dump contains no hypertable metadata
   and needs no `timescaledb_pre_restore()` / `post_restore()` bracketing:

   ```bash
   # gzipped plain SQL, from an unencrypted in-app backup
   gunzip -c /mnt/user/appdata/polaris/data/backups/bk-<id> \
     | docker exec -i <pg17> psql -U polaris -d polaris \
         --no-psqlrc --quiet --single-transaction -v ON_ERROR_STOP=1

   # custom-format dump taken with an external `pg_dump -Fc`
   docker run --rm -it --network <net> -v /mnt/user/backups:/out \
     postgres:17 pg_restore -h <pg17> -U polaris -d polaris \
     --no-owner --no-privileges /out/polaris-pg15.dump
   ```

   Those psql flags are the ones `backupService` uses: `--single-transaction` with
   `ON_ERROR_STOP=1` means the restore commits or rolls back as one unit, so a failure leaves an
   empty database to retry into rather than a half-populated one. Early
   `NOTICE: ... does not exist, skipping` lines are the dump's `DROP ... IF EXISTS` statements
   meeting an empty database. If the source *did* have TimescaleDB, bracket the restore per
   [docs/INSTALL.md](INSTALL.md#restoring) → *Restoring* — that pair is not optional and
   skipping it leaves hypertables whose chunks
   are invisible.

6. **Adopting TimescaleDB during the move** (source had none) is the cheapest it will ever be,
   because the hard part — matching extension versions across the restore — only exists when the
   source already has it. Restore the plain dump first, then
   `CREATE EXTENSION IF NOT EXISTS timescaledb;`, and let Polaris convert the sample tables to
   hypertables on its first boot in step 8. `\dx` afterwards shows `plpgsql`, `pg_trgm` and
   `timescaledb`.

7. **Verify against the still-running 15, then ANALYZE.** Compare the step-1 counts:

   ```bash
   docker exec -it <pg17> psql -U polaris -d polaris \
     -c "SELECT (SELECT count(*) FROM assets) AS assets,
                (SELECT count(*) FROM asset_monitor_samples) AS samples;"
   docker exec -it <pg17> psql -U polaris -d polaris -c 'ANALYZE;'
   ```

   `assets` must match exactly; `asset_monitor_samples` may be slightly higher on 15 if anything
   was collected between the backup and the stop. The `ANALYZE` is not housekeeping — a restored
   database has no planner statistics, and without it the first hours on 17 look like a
   performance regression that is not real.

8. **Cut over.** Stop the 15 container, then edit `DATABASE_URL` in
   `/mnt/user/appdata/polaris/.env` (owned by uid 1000 after the entrypoint's first-boot
   `chown`, so `sudo`) to name the new host — see *What the new container does not inherit*
   below before you decide what to do with `sslmode`. Start Polaris and watch the container log
   for `[entrypoint] Applying Prisma migrations`, which should be a no-op; a container that
   stays up means it passed, because the entrypoint exits fatally rather than run against a
   stale schema. If you adopted TimescaleDB in step 6, the hypertable conversion runs on this
   boot and takes 5–15 minutes on a database that has been collecting for weeks. Then log in,
   open an asset with monitoring history (proves the samples arrived and, with Timescale, that
   the chunks are visible), and hit **Test** on one integration (proves `POLARIS_SECRET_KEY`
   still decrypts).

9. **Keep the 15 container and its appdata** until 17 has run a full retention cycle. Rollback
   is "stop 17, start 15, point `DATABASE_URL` back", and it works for exactly as long as you
   keep them.

#### What the new container does not inherit

A new data directory means a brand-new `postgresql.conf`. Everything you tuned on the old
container is gone, and two of those defaults will bite you rather than merely under-perform.

**TLS.** If the old container had `ssl = on` and the new one does not, the `DATABASE_URL` that
worked yesterday fails at step 8 with `The server does not support SSL connections` —
node-postgres asks for TLS, the server refuses, and there is no fallback. Check
`SHOW ssl;` on the new container. Either drop the `sslmode` parameter from the URL (the
connection then runs in the clear, which on a single host over a private bridge network is a
defensible posture — but it *is* a change, so make it deliberately), or enable TLS:

```bash
# 1. A self-signed cert in the data directory. PostgreSQL resolves the default
#    ssl_cert_file / ssl_key_file relative to PGDATA, so this needs no path config
#    and persists, because that directory is the appdata bind mount.
cd /mnt/user/appdata/<pg17-appdata>
openssl req -new -x509 -days 3650 -nodes -text \
  -out server.crt -keyout server.key -subj "/CN=polaris-db"

# 2. Ownership, from inside the container. Unraid's appdata defaults to nobody:users,
#    and PostgreSQL refuses to start on "private key file has group or world access".
docker exec -u root <pg17> sh -c \
  'chown postgres:postgres /var/lib/postgresql/data/server.crt /var/lib/postgresql/data/server.key \
   && chmod 600 /var/lib/postgresql/data/server.key'

# 3. Turn it on — Unraid: the container's "Post Arguments" field.
-c ssl=on
```

A self-signed certificate is what the first-run wizard's **Allow self-signed certificate**
toggle is for, and `sslmode=no-verify` in the URL is the correct value to keep. It reaches
`pg_dump` and `psql` correctly — see [docs/INSTALL.md](INSTALL.md#pg_dump-invalid-sslmode-value-no-verify)
→ *`pg_dump`: invalid sslmode value "no-verify"* and business rule 51.

**`max_connections`.** The image default is 100, and Polaris needs roughly
`(prismaPool + pgbossPool) / 0.65`. Server Settings → Maintenance → **Capacity Advisor** shows
the recommendation but marks the row *manual*, because Polaris cannot edit `postgresql.conf`.
On Docker, set it the same way as TLS — append to the container's arguments and restart:

```
-c ssl=on -c max_connections=150
```

Confirm with `SHOW max_connections;`; the Advisor row flips to an OK pill once it agrees.

---

## Migrating from AppStream Postgres to PGDG (RHEL)

If you already have a working Polaris install on AppStream Postgres and want to switch to PGDG (typically because you want TimescaleDB), the migration is a dump → install PGDG → restore cycle. Plan ~15-30 min of downtime; the dump itself is the bottleneck and scales with your fleet's data volume.

> **Check which major you are actually on first — `psql --version`.** RHEL 9's AppStream
> `postgresql` module sets no default stream, so its non-modular default is **PostgreSQL 13**.
> Installs made by `deploy/setup-rhel.sh` before 2026-09-09 took that path and are on 13, not
> 15 — below the minimum in [docs/INSTALL.md](INSTALL.md#supported-platform-versions) →
> *Supported platform versions*, and one reason to do this migration
> rather than leave it. The dump → restore below handles 13 → 15 fine (forwards is supported;
> the reverse is not), so nothing extra is needed, but know what you are starting from.

```bash
# 1. Dump the existing database (run as postgres OS user — peer auth).
#    polaris.target is the process group on every split-role install; only a
#    legacy single-process install still has a bare polaris.service.
sudo systemctl stop polaris.target 2>/dev/null || sudo systemctl stop polaris
sudo -u postgres pg_dump polaris --clean --if-exists --no-owner --no-acl > /tmp/polaris.sql
sudo systemctl stop postgresql

# 2. Install PGDG, disable the AppStream module
sudo dnf install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm
sudo dnf -qy module disable postgresql
sudo dnf install -y postgresql17 postgresql17-server postgresql17-contrib
sudo /usr/pgsql-17/bin/postgresql-17-setup initdb

# 3. Verify pg_hba.conf uses scram-sha-256 (default on PGDG; check anyway)
sudo grep -E '^(local|host)' /var/lib/pgsql/17/data/pg_hba.conf | head -5
# If you see ident/md5 on the 127.0.0.1 lines, edit to scram-sha-256

# 4. Apply the chmod-traversable override (see step 2 above) BEFORE starting,
#    then start the new instance
sudo systemctl edit postgresql-17  # add the [Service] block from above
sudo systemctl daemon-reload
sudo chmod o+x /var/lib/pgsql /var/lib/pgsql/17
sudo systemctl disable postgresql
sudo systemctl enable --now postgresql-17

# 5. Recreate the polaris role + database
PWORD=$(sudo grep -oP 'polaris:\K[^@]+' /opt/polaris/.env)
sudo -u postgres psql <<EOF
CREATE USER polaris WITH PASSWORD '$PWORD';
CREATE DATABASE polaris OWNER polaris;
GRANT pg_read_all_settings TO polaris;
EOF

# 6. Restore the dump (as postgres, since the dump used --no-owner)
sudo -u postgres psql -d polaris < /tmp/polaris.sql

# 7. Reassign ownership of all polaris-database objects to the polaris role
#    (--no-owner restored everything as postgres; polaris needs ownership
#    to ALTER its tables, including the create_hypertable conversion that
#    runs at Polaris boot once TimescaleDB is installed)
sudo -u postgres psql -d polaris <<'SQL'
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO polaris', r.tablename);
  END LOOP;
  FOR r IN SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = 'public' LOOP
    EXECUTE format('ALTER SEQUENCE public.%I OWNER TO polaris', r.sequence_name);
  END LOOP;
  FOR r IN SELECT viewname FROM pg_views WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER VIEW public.%I OWNER TO polaris', r.viewname);
  END LOOP;
END $$;
GRANT USAGE, CREATE ON SCHEMA public TO polaris;
SQL

# 8. Re-run the install script — it'll re-stage the split-role units against
#    postgresql-17.service and bring polaris.target back up against the
#    migrated DB.
sudo bash deploy/setup-rhel.sh --public-url https://polaris.example.com

# 9. Remove the AppStream PACKAGES, not just the data directory. This step is
#    not optional. Disabling the module (step 2) and the service (step 4) leaves
#    the 13 client installed, and its /usr/bin/pg_dump is a regular file that
#    overwrote the alternatives symlink PGDG registered — `alternatives --display`
#    keeps saying 15 while pg_dump is 13, and pg_dump refuses a newer server, so
#    every Polaris backup fails from here on. That is how prod ended up in the
#    state described under "pg_dump: server version mismatch" (2026-09-09).
sudo test -f /var/lib/pgsql/data/PG_VERSION && echo "OLD DATA STILL EXISTS — DO NOT DELETE" || sudo rm -rf /var/lib/pgsql/data
sudo dnf remove --assumeno postgresql postgresql-server   # dry run: abort if any postgresql15-* is listed
sudo dnf remove -y postgresql postgresql-server
sudo alternatives --auto pgsql-pg_dump; sudo alternatives --auto pgsql-psql
pg_dump --version && psql --version                     # both MUST report 15.x before you continue

# 10. Start Polaris and watch the boot (polaris-web is the HTTP face of the group)
sudo systemctl start polaris.target 2>/dev/null || sudo systemctl start polaris
sudo journalctl -u polaris-web -f --no-pager
```

After step 10 succeeds, follow [docs/INSTALL.md](INSTALL.md#required-timescaledb) → *Required: TimescaleDB* to install the extension. On the first restart afterward, Polaris detects the extension and converts the thirty-six monitoring sample tables to hypertables — ten source tables, twenty `*_hourly` / `*_daily` rollup tables produced by the tiered-retention rollup job, and six detail-only standalone tables (~5-15 min for a fleet that's been running for weeks; no operator action required, just patience as conversions log in the journal).

---

## Upgrading a legacy single-process install

Installs provisioned before the Phase 3 cutover ran a single
`polaris.service` unit (one process, every subsystem). Those are no longer
shipped, so the one-time move to the split-role layout is operator-driven:

1. **Take the in-app update first** (Server Settings → Maintenance → Updates),
   or pull the new code manually. The in-app updater syncs the shipped
   `deploy/polaris-*.service` + `polaris.target` files into
   `/etc/systemd/system/` and runs `daemon-reload` on every restart — but it
   restarts `polaris.target`, which a legacy install hasn't enabled yet, so
   the unit files land but the group isn't brought up automatically.
2. **Stop and disable the old unit**, then enable the new role units +
   target (mirrors the manual systemd block in [docs/INSTALL.md](INSTALL.md#systemd-rhelubuntu)):

   ```bash
   sudo systemctl disable --now polaris.service
   sudo systemctl enable polaris-web polaris-discovery polaris-dash polaris-migrate
   sudo systemctl enable polaris-monitor@1 polaris-monitor@2
   sudo systemctl enable --now polaris.target
   ```

3. **Set `POLARIS_MONITOR_REPLICAS`** in `/opt/polaris/.env` to match the
   number of `polaris-monitor@N` instances you enabled, so the Capacity
   Advisor sizes pools + `max_connections` correctly (the web role warns at
   boot when it's unset in split-role mode), then `sudo systemctl restart
   polaris.target`.
4. **Then move to nginx** (TLS termination) with
   `deploy/migrate-to-nginx.sh` — see *Migrating an existing install to the
   nginx front end* below. That script requires the split-role layout to already
   be enabled, which steps 1–3 establish.

Once on the split-role + nginx layout, all future updates flow through the
in-app updater with no further manual unit work — it keeps the unit files and
nginx config in sync on every restart.

**Per-role `/metrics` listeners.** prom-client registries are per-process. The
web role serves `/metrics` on the main HTTPS port; monitor and discovery boot a
standalone `/metrics` listener via `src/utils/metricsServer.ts` on
`POLARIS_METRICS_PORT`. The shipped units default to:

| Role | Default port (bind 127.0.0.1) |
|---|---|
| `polaris-monitor@N` | `910N` (instance `1` → 9101, `2` → 9102, … `9` → 9109) |
| `polaris-discovery` | `9110` |

Prometheus must scrape **every** endpoint or any panel that depends on metrics
stamped from inside a monitor worker (`polaris_probe_*`, `polaris_monitor_work_duration_seconds`,
`polaris_sample_write_duration_seconds`) or discovery consumer
(`polaris_discovery_*`, FMG proxy lane) will silently show "no data" on the
Grafana dashboard. See [docs/grafana/README.md](grafana/README.md#multi-process-split-role-deployments)
for the matching scrape job. Override with a systemd drop-in if you run more
than 9 monitor replicas or need to reach Prometheus from a different host
(`POLARIS_METRICS_BIND=0.0.0.0`).

**Updater group-restart grant.** The in-app updater (Server Settings →
Maintenance) restarts the whole group by starting `polaris-update-sync.service`,
a root oneshot that runs `/usr/local/sbin/polaris-update-sync`. That helper syncs
the shipped files and restarts `polaris.target`. Every setup script installs
the helper, its unit and `deploy/polkit/49-polaris.rules`, and every update
refreshes them. The rule lets the `polaris` user **start that one unit** and
start, stop or restart `polaris.target` and the five Polaris services — no
other unit, no transient unit, no daemon-reload (business rule 117). Without
the grant the updater silently falls back to restarting only the web process,
so the monitor and discovery roles keep running the previous release against
the freshly migrated schema.

An install set up before rule 117 carries the older rule, which granted
`manage-units` for **every** unit — the same as root, since `systemd-run`
alone runs any command. Its next in-app update installs the helper and the
narrowed rule automatically, through that older grant, once. If the older
rule was never installed (Ubuntu and `-nodb` installs before rule 117), run
`deploy/update-linux.sh` once from a root-owned clone (see *Run the manual
updater's reviewed copy* below), or install the three files by hand after
reading them:

```bash
sudo install -o root -g root -m 0755 /opt/polaris/deploy/scripts/polaris-update-sync.sh /usr/local/sbin/polaris-update-sync
sudo install -o root -g root -m 0644 /opt/polaris/deploy/polaris-update-sync.service /etc/systemd/system/polaris-update-sync.service
sudo install -o root -g root -m 0644 /opt/polaris/deploy/polkit/49-polaris.rules /etc/polkit-1/rules.d/49-polaris.rules
sudo systemctl daemon-reload
```

The helper checks what it installs. A Polaris unit or HA drop-in must run as
`polaris`, may not carry a `+` or `!` Exec prefix, may hold no capability
but `CAP_NET_BIND_SERVICE`, may use only the directives the shipped units use
(plus hardening directives), and may depend only on Polaris, network,
database and nginx units. The sudoers entry must pass `visudo -c` and grant
only the nginx helper. A file that fails is not installed; `journalctl -t
polaris-updater` shows the `REFUSED:` line. A drop-in you add yourself under
`<unit>.d/` is never touched or checked.

**Root helpers wait for you.** A few files are run by root directly, so their
content cannot be checked: `/usr/local/sbin/polaris-nginx-apply`,
`/usr/local/sbin/polaris-update-sync`, `/etc/polkit-1/rules.d/49-polaris.rules`,
`/etc/systemd/system/polaris-nginx-apply@.service` (the unit the Web Server
tab's Save & Apply starts — offered only by a `polaris-update-sync` new enough
to know it, so the first `--apply-helpers` after it ships may need a second
run) and, on an HA node, `/usr/local/sbin/polaris-ha-role`,
`polaris-ha-role.{service,timer}`, `/usr/local/sbin/polaris-ha-ssh-wrapper` and
`patroni.service.d/10-polaris.conf`. The in-app updater never installs a new
version of them: the `polaris` account writes `/opt/polaris` and may start the
update unit, so letting that unit install root code would let the account run
anything as root (business rule 117(g)). When a release changes one, the update
otherwise completes, the Maintenance tab shows **Root helper update pending**,
and the held files are listed in `/var/lib/polaris-update-sync/pending`. Review
and install them:

```bash
sudo /usr/local/sbin/polaris-update-sync --apply-helpers        # shows each diff, asks per file
sudo /usr/local/sbin/polaris-update-sync --apply-helpers --yes  # installs all of them
```

`deploy/update-linux.sh`, re-running an installer (`deploy/setup-*.sh`) on an
existing install, and `deploy/migrate-to-nginx.sh` all do the same review:
they hand the units, sudoers and root helpers to the installed
`polaris-update-sync --install`, which shows each changed root helper and asks
(business rule 117(k)). Pass `--yes` to `update-linux.sh`, or set
`POLARIS_YES=1` for the installers, to install without asking. On an HA pair,
apply on the primary; the standby copies the installed helpers from it.

**Auto-sync of unit files.** Before restarting `polaris.target` the updater
also syncs `/opt/polaris/deploy/polaris-*.service` and `polaris.target` into
`/etc/systemd/system/`, then runs `systemctl daemon-reload`. Files are
overwritten only when their content differs from what's currently installed,
so this is a no-op on updates that don't touch unit files. **Customize via
drop-ins, not direct edits**: put per-host changes in
`/etc/systemd/system/polaris-monitor@.service.d/local.conf` (or the matching
unit's `.d/` directory) so they survive every update. The sync runs as root
inside `polaris-update-sync.service`; no extra sudo / NOPASSWD entry is
required.

On a high-availability node — one carrying `/etc/polaris/ha-node`, so a
primary or a standby, never the witness — the same step then refreshes the HA
files, which live outside `/opt/polaris` once installed and so could not
previously be updated at all: `/usr/local/sbin/polaris-ha-role`,
`polaris-ha-role.service` and `.timer`, `patroni.service.d/10-polaris.conf`,
and the `10-ha.conf` drop-ins. Only files that are **already present** are
refreshed, never created, because `deploy/ha/setup-rhel-ha.sh` is what decides
which of them a node's role gets. So if a release adds a NEW HA file, re-run
that script on each node to install it — the release notes will say when that
applies.

---

## Migrating an existing install to the nginx front end

Run `deploy/migrate-to-nginx.sh` on installs that were provisioned before the
nginx-front cutover. The script only supports the split-role layout
(`polaris.target` enabled with the four role units).

### Prerequisites

- The split-role layout ([docs/INSTALL.md](INSTALL.md#the-split-role-deployment-web--monitor--discovery))
  must be enabled.
- nginx ≥ 1.30 (HTTP/3 stable). The migration script installs from
  `nginx.org`'s stable repo if your system nginx is older or missing.
- A working server cert + key already loaded in Polaris's `Setting.certificates`
  (the script extracts the active leaf pair from the DB and hands it to nginx).
- UDP/443 reachable from clients you want to serve HTTP/3 to. The script opens
  TCP+UDP/443 in `firewalld` on the local host; any upstream firewalls /
  load balancers also need UDP/443 open. Clients fall back to TCP transparently
  if UDP is blocked anywhere along the path.
- A decision on which IP is allowed to scrape `/metrics-*` (your Prometheus
  host). The script writes an `allow <PROMETHEUS_IP>; deny all;` block on
  those four nginx locations as the first defense layer; bearer auth via
  `METRICS_TOKEN` is the second layer.

### Migration

```bash
sudo bash /opt/polaris/deploy/migrate-to-nginx.sh \
  --public-url https://polaris.example.com \
  --prometheus-ip 10.0.0.42
```

The script is transactional — it backs up `/opt/polaris/.env` first, stages
nginx config + cert files in `/tmp/`, validates with `nginx -t` before
committing, and rolls back automatically on failure at any gate. It's also
idempotent: re-running detects the migrated state and exits cleanly.

What it does in order:

1. Confirms `polaris.target` is enabled.
2. Ensures nginx ≥ 1.30 is installed (replaces older RHEL AppStream nginx
   with `nginx.org`'s stable branch if needed).
3. Extracts the active `category="server"` cert + key from
   `Setting.certificates` via Prisma and writes
   `/etc/polaris-nginx/{cert,key}.pem` with `0640 root:nginx` permissions
   and SELinux `httpd_sys_content_t` context (persistent via `semanage
   fcontext` + `restorecon`).
4. Installs `deploy/nginx/polaris.conf` into `/etc/nginx/conf.d/polaris.conf`
   with `<PROMETHEUS_IP>` substituted. Validates with `nginx -t`.
5. Installs a systemd drop-in at `/etc/systemd/system/polaris-web.service.d/`
   that makes polaris-web `Wants=` nginx — nginx starts first, but a failed
   nginx doesn't block polaris-web (so you can SSH in and fix nginx without
   a separate broken-Polaris problem).
6. Installs the in-app nginx GUI helpers:
   `/usr/local/sbin/polaris-nginx-apply` (the privileged wrapper for the
   Server Settings → Web Server GUI), `/etc/sudoers.d/polaris-nginx`
   (narrow NOPASSWD grant on the one binary), `/etc/tmpfiles.d/polaris-nginx.conf`
   (staging dir entry), and adds the `polaris` user to the `nginx` group
   so the existing fingerprint pane can read the `0640 root:nginx` cert
   file directly. Existing installs picking this up via in-app update get
   the same wiring through `restartService()`'s sync block.
7. Appends `POLARIS_PROXY_CERT_PATH` + `POLARIS_PUBLIC_URL` to `/opt/polaris/.env`.
8. Opens TCP+UDP/443 in `firewalld`.
9. `systemctl daemon-reload`, `systemctl enable --now nginx`,
   `systemctl reload nginx`, `systemctl restart polaris.target`.
10. Smoke tests: TCP + UDP listeners on 443, `Alt-Svc: h3` header, Polaris
    bound to `127.0.0.1:3000`, `/metrics-monitor-1` returns 200 or 401 (not 5xx).

---

## Recovering an install whose update already failed on TLS interception

This picks up where [docs/INSTALL.md](INSTALL.md#networks-that-inspect-tls) →
*Networks that inspect TLS* leaves off: the interception problem has already
taken an update down, and the host needs repairing as well as configuring.

`npm ci` deletes `node_modules` **before** it installs, so an update that failed at Install
dependencies leaves the on-disk dependency tree incomplete. The service keeps running from
modules already loaded in memory, so the app looks healthy — but **it will not survive a
restart or a reboot until an install succeeds.** Treat it as urgent, and do not restart it
first to "see if it's fine".

Apply the fix from that section, then re-run the update (Server Settings → Maintenance → Updates, or
`sudo /usr/local/sbin/polaris-update-linux`). If the in-app updater already pulled the new code before
it failed, the checkout is ahead of the process that is still serving. The in-app card measures
against the **running** build, so Check for Updates still offers Apply Update — with a note that
the code is already on disk — and Apply finishes the install, build, migration and restart. The
script's `git pull` is a no-op in that state and it will report "Already up to date" — pass
`--force` so it finishes the install, build and migration steps anyway.
If you need to repair the dependency tree without a full update:

```bash
cd /opt/polaris
sudo -u polaris env NODE_EXTRA_CA_CERTS=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
  npm ci --production=false
sudo -u polaris npm run build
sudo systemctl restart polaris.target
```

`deploy/update-linux.sh` reads `NODE_EXTRA_CA_CERTS` out of `.env` and re-supplies it to every
`npm` call itself, because `sudo` scrubs the environment — which is why the manual commands
above pass it explicitly too.

**"Your local changes to the following files would be overwritten by merge."** If the in-app
pull step fails with this, a `deploy/update-linux.sh` run from before 2026-09-10 rolled back
by restoring the previous commit's files by path, which leaves HEAD at the newer commit and
every changed file looking locally modified. Nothing in the checkout is edited in place
(`.env` and `data/` are untracked), so the in-app updater now discards such changes before it
pulls and records the discarded paths in the `server.update.*` Event; the scripts roll back
with `git reset --hard` so it no longer happens. On an install still running older code, clear
it by hand and re-run the update:

```bash
sudo -u polaris git -C /opt/polaris status --short    # expect only staged "M" rows
sudo -u polaris git -C /opt/polaris reset --hard HEAD
```

---

## Rotate the database password

Installs set up before business rule 117 created the database account with
the same password on every host — `polaris`, which is in the public source.
The capacity card shows a **warning** (`db_default_password`) on any
production install still using it. Polaris never rotates it for you: a
rotation interrupted halfway would lock the application out of its own
database.

The rotation takes one `ALTER USER`, one line in `.env` and a restart. Do it
in a quiet minute; the application is down only for the restart.

**Local PostgreSQL (RHEL / Ubuntu installs).** Work in a root shell
(`sudo -i`) so the new password only ever travels through an environment
variable and standard input, never a command line another account can read in
`ps`. Paste the steps one block at a time and check each block's output
before the next: an interactive shell carries on past a failed command, so a
failed `ALTER USER` followed by the `.env` rewrite would lock the application
out at the restart.

**1. Check that `.env` is in the form the rewrite expects.**

```bash
grep -cE '^(DATABASE_URL|POLARIS_DB_DIRECT_URL)=postgresql://polaris:polaris@' /opt/polaris/.env
```

Expect `1`, or `2` when `POLARIS_DB_DIRECT_URL` is set. Note the number. If it
prints `0`, stop: the URL is quoted, uses another password already, or is
written another way, and step 3 would leave it untouched. Edit `.env` by hand
instead of using steps 3–4.

**2. Change the password in PostgreSQL.**

```bash
NEW="$(openssl rand -hex 24)"; export NEW
runuser -u postgres -- psql -v ON_ERROR_STOP=1 <<EOF
SET log_statement = 'none';
SET password_encryption = 'scram-sha-256';
ALTER USER polaris WITH PASSWORD '$NEW';
EOF
```

Expect `SET`, `SET`, `ALTER ROLE`. Anything else — an error, or no
`ALTER ROLE` — means the password did not change: stop here and leave `.env`
alone. (`SET log_statement = 'none'` keeps the statement, password included,
out of the PostgreSQL log on a server that logs DDL.)

**3. Rewrite `.env` and confirm the new password is in it.**

```bash
perl -pi -e 's#^((?:DATABASE_URL|POLARIS_DB_DIRECT_URL)=postgresql://polaris:)polaris@#$1$ENV{NEW}@#' /opt/polaris/.env
chown polaris:polaris /opt/polaris/.env && chmod 600 /opt/polaris/.env
perl -ne '$n++ if m{^(?:DATABASE_URL|POLARIS_DB_DIRECT_URL)=postgresql://polaris:\Q$ENV{NEW}\E@}; END { print $n+0, "\n" }' /opt/polaris/.env
```

The last line must print the same number step 1 did. If it is lower, the
database already has the new password but `.env` does not: edit the URL by
hand (`echo "$NEW"` shows the password) before restarting.

**4. Restart and verify.**

```bash
systemctl restart polaris.target
unset NEW
sleep 30; journalctl -u 'polaris*' --since '-2 min' | grep -iE 'password authentication failed|P1000'
```

The `grep` should print nothing. A match means a process is still connecting
with the old password — check `.env` again, and the other copies below.

**External database.** Change the password with your provider's tooling, then
update `DATABASE_URL` (and `POLARIS_DB_DIRECT_URL`, if set) in
`/opt/polaris/.env` and restart `polaris.target`.

**High availability.** Run the `ALTER USER` on the primary; it replicates.
Then update `.env` on **both** nodes before restarting, because each node
reads its own copy.

**PgBouncer.** If `DATABASE_URL` points at a PgBouncer, update its
`userlist.txt` (or `auth_query` source) as well.

The warning clears on the next capacity snapshot after the restart.

---

## Patroni REST API over TLS

HA clusters built from 2026-10-14 serve Patroni's REST API (port 8008) over
TLS. Earlier clusters serve it over plain HTTP, and Patroni sends the REST
write credentials (`restapi.authentication`) on its calls to the peer — across
the link between the database nodes (business rule 117). The capacity card
shows **ha_patroni_rest_cleartext** on such a node. Polaris does not switch
an existing cluster for you: a Patroni that cannot read its new key would stop
answering, and the loopback guards would then hold the application down.

Nothing else needs to change first. The shipped systemd guards, the
reconciler (`polaris-ha-role`), `update-linux.sh` and the HA card already try
HTTPS and then HTTP on loopback, so they work before, during and after the
switch.

**Before you start:** have someone who knows this cluster review the steps, and
do it on a non-production pair first if you have one. Work in a quiet window;
no failover is needed.

1. **On each database node**, as root, add the certificate lines to the
   `restapi:` block of `/etc/patroni/patroni.yml` (the node's own etcd member
   certificate, which Patroni already reads for etcd and which names the
   node's cluster address), and add a top-level `ctl:` block:

   ```yaml
   restapi:
     # ...existing listen / connect_address / authentication...
     certfile: /etc/polaris/etcd-ca/<this-node-name>.crt
     keyfile: /etc/polaris/etcd-ca/<this-node-name>.key

   ctl:
     cacert: /etc/polaris/etcd-ca/ca.crt
   ```

2. **Reload Patroni on the standby, then on the primary:**
   `systemctl reload patroni`. Patroni re-reads its REST settings on reload.
   Between the two reloads the nodes' REST calls to each other may fail; that
   affects only failsafe mode and `patronictl` against the peer, not
   replication or the leader lease.

3. **Check each node:**

   ```bash
   curl -sk https://127.0.0.1:8008/cluster | head -c 200; echo
   patronictl -c /etc/patroni/patroni.yml list     # both members, no errors
   ```

   The capacity card's warning clears within ten minutes.

**To undo:** remove the three lines and reload Patroni on both nodes.

---

## Run the manual updater's reviewed copy

`deploy/update-linux.sh` and `deploy/ha/setup-rhel-ha.sh` run as root, and
the copies under `/opt/polaris` sit in the `polaris` account's own tree. Root
running those copies runs whatever that account last put in them, and no
check inside them can help, because the check would be in the same file
(business rule 117). So both are also root helpers, installed root-owned and
reviewed like every other one:

| Script in the tree | The copy to run |
|---|---|
| `deploy/update-linux.sh` | `sudo /usr/local/sbin/polaris-update-linux` |
| `deploy/ha/setup-rhel-ha.sh` | `sudo /usr/local/sbin/polaris-ha-setup` (HA nodes) |

They arrive the way root helpers do: the in-app updater holds them and the
Maintenance tab shows **Root helper update pending**, and
`sudo /usr/local/sbin/polaris-update-sync --apply-helpers` shows each one against the
installed copy and installs it when you confirm. A tree copy run directly
hands over to the installed copy when there is one, and otherwise warns.

On a host that has neither yet, run the script once from a root-owned clone
instead of from `/opt/polaris`:

```bash
sudo git clone --depth 1 --branch <release-tag> https://github.com/rogers-group-inc/polaris /root/polaris-setup
sudo bash /root/polaris-setup/deploy/update-linux.sh
```

It offers to install `polaris-update-linux` on the way. Set
`POLARIS_UPDATE_FROM_TREE=1` (or `POLARIS_HA_SETUP_FROM_TREE=1`) to run a
tree copy you have read yourself instead of handing over.

## Turning on IPv6 in an existing container install

A container install created from the shipped `docker-compose.yml` runs on an
IPv4-only network, so Polaris switched IPv6 off at install however the host is configured
([INSTALL.md → IPv6 in a container](INSTALL.md#ipv6-in-a-container)). To turn it on:

```bash
# 1. Uncomment the networks: block at the end of docker-compose.yml
#    (pick another fd.. prefix if that one is in use on your network).
# 2. Re-create the network. A restart keeps the old one; this is a short outage.
docker compose down
docker compose up -d
# 3. Confirm the containers have IPv6.
docker compose exec web ip -6 addr show scope global
```

Then switch IPv6 on under Server Settings → Web Server → IPv6 (Polaris decided
it once, at install, and does not change it by itself). Every Polaris process
picks the change up within a minute, and IPv6 then fills in at its own pace: networks and leases on each
integration's next discovery run, interface addresses on each device's next
interfaces poll, and each asset's primary IPv6 within ten minutes of that.
`docker compose down` without `-v` keeps the database and `./state`.

---

## Automatic certificate renewal on an existing install

Automatic renewal (Server Settings → Web Server, business rule 222) arrives
with the update itself on a systemd install. The HTTP-01 server block appears
in nginx only while HTTP-01 is selected, and the import folder is created on
first use. Two things the updater does not do:

- **`nsupdate`**, for ACME's RFC 2136 DNS provider only:
  `sudo dnf install -y bind-utils` (RHEL) or
  `sudo apt-get install -y bind9-dnsutils` (Ubuntu). Fresh installs get it
  from the setup scripts.
- **Port 80**, for ACME over HTTP-01 only: open it in firewalld or ufw
  ([INSTALL.md → Automatic certificate renewal](INSTALL.md#automatic-certificate-renewal)).

A **compose stack** created from an older `docker-compose.yml` needs its
`nginx` service changed by hand before a renewed certificate is ever served,
because its single-file certificate mounts keep showing the old file after
Polaris renames a new one into place:

```yaml
  nginx:
    ports:
      - "443:443/tcp"
      - "443:443/udp"
      - "80:80/tcp"            # only for ACME over HTTP-01
    volumes:
      - ./deploy/nginx/polaris.conf:/etc/nginx/conf.d/polaris.conf:ro
      - ./deploy/nginx/polaris-acme-http.conf:/etc/nginx/conf.d/polaris-acme-http.conf:ro
      # replaces the two lines for ./state/nginx/cert.pem and key.pem
      - ./state/nginx:/etc/polaris-nginx:ro
      - ./deploy/nginx/docker-entrypoint.d/40-polaris-cert-reload.sh:/docker-entrypoint.d/40-polaris-cert-reload.sh:ro
```

Then `docker compose up -d nginx`. The reload script must stay executable
(`git` keeps the bit; a copy made some other way may need `chmod +x`), or the
nginx image skips it with "Ignoring … not executable" in its log, and a renewed
certificate is served only after the next nginx restart.
