# Updates

**A script-installed (systemd) Polaris is updated through the in-app
updater**, at **Server Settings → Maintenance → Application Updates**.
Container installs update by pulling a new image (below).

> Do **not** use `git pull` and a manual restart. The updater also syncs the
> shipped **systemd units and nginx configuration**, which a pull does not — so a
> manually-updated install silently drifts from the deployment surface every
> release ships.

Applying an update is gated `serverSettingsData` (Read-Write — the key has no
Read rung); looking at the card rides `serverSettingsSystem` Read.

**Docker / podman installs do not use it.** A container image carries no git
checkout, so Polaris cannot apply an update — pull the new image and recreate
the container instead (`docker compose pull && docker compose up -d`, or
**Apply Update** on Unraid's Docker page); data and settings persist on the
mounted state volume.

It does still **tell you when one is out**. Once a day (and a minute after it
starts, or when you click **Check for Updates**) a container install asks the
registry which build the published image is and compares it with its own. When
the published one is newer, the card shows **Update Available** with the new
version, how many commits newer it is and a *What changed* link, and the
sidebar shows *Update available*. Nothing is downloaded and nothing restarts.

It checks `ghcr.io/rogers-group-inc/polaris:latest`. If you run a fork or pull
through a mirror, set `POLARIS_UPDATE_IMAGE` in the state volume's `.env` to
the image you actually run. If the registry can't be reached, the card says so
and the next check tries again.

---

## What the updater does

**Check for Updates** fetches and reports what is available. A check usually
takes seconds. It can take a few minutes when the fetch is large, for example
the first check after the project's history was rewritten for 1.0, which
downloads the whole repository again (about 600 MB). The card waits as long as
the fetch runs. While it is checking, a **Cancel** button replaces
**Dismiss**: it stops the fetch and leaves the card as it was.

A git install still on 0.9 can't update itself to 1.0: its updater stops the
fetch after 30 seconds, and the rewritten history is not a fast-forward. Move it
once by hand, as described in *Updating a 0.9 git install to 1.0* in
[`docs/UPGRADING.md`](https://github.com/rogers-group-inc/polaris/blob/main/docs/UPGRADING.md).

**A firmware upgrade in progress.** An update restarts Polaris, and a
[firmware upgrade](Assets#firmware) is run by Polaris itself, so restarting
would leave it unfinished ([rule 138](Business-Rules#rule-138)). If one is
running when you click **Apply Update**, Polaris names it (device, target
version, stage and who started it) and asks whether to abort it and continue.
Choosing abort records you as the person who aborted it, "to apply an in-app
update", in the run's transcript and in a `firmware.upgrade_aborted` event.
Cancel leaves both the upgrade and Polaris alone. A device that has already
started flashing carries on by itself, so check its version afterwards. The
server enforces this too: an update request sent while a flash is live is
refused unless it says to abort.

Applying then runs seven steps, each shown with its own status:

1. **Back up database.** A failure **aborts the update** by default —
   see [Backup and restore](Backup-and-Restore). Two deliberate ways past it:
   untick **Back up database before applying updates** on the card, or tick
   *proceed without a backup* in the confirmation after a backup has failed.
   Migrations cannot be rolled back, so either is a decision to have no
   rollback point.
2. **Pull latest code** from the configured source repository.
3. **Install dependencies** — preceded by a check that the npm registry is
   reachable, because `npm ci` deletes the working dependency tree before it
   discovers it cannot download a new one.
4. **Generate Prisma client.**
5. **Build TypeScript.**
6. **Run migrations.** The running services keep writing while this step runs, so a
   migration waits at most 10 seconds for a lock on a busy table, then rolls back and
   retries after a pause, until the step's 5-minute limit. The step names the session
   that held the lock ([rule 197](Business-Rules#rule-197)).
7. **Restart service** — first syncing the shipped **systemd units** (only
   files that changed, then a daemon-reload) and, on an nginx-fronted install
   whose config Polaris manages, the **nginx config** (rendered, `nginx -t`,
   reload), then restarting the whole `polaris.target` group so no role keeps
   running old code against the new schema. This step runs as the fixed root
   unit `polaris-update-sync.service`, the one root action the `polaris`
   account may start. It checks every unit file and the sudoers entry before
   installing it ([rule 117](Business-Rules#rule-117)). A file that fails is
   not installed and the update carries on; `journalctl -t polaris-updater`
   shows a `REFUSED:` line naming it. **Root helpers** — files root runs
   directly, such as the nginx helper and the update helper itself — are held
   instead: the Maintenance tab shows *Root helper update pending*, and
   `sudo /usr/local/sbin/polaris-update-sync --apply-helpers` on the server reviews and
   installs them. Everything else in the update applies meanwhile.

An nginx config that was hand-edited since Polaris last wrote it is **not**
overwritten — the update logs it, and the Web Server tab shows the drift
banner until you adopt it again.

The card shows the current version, the resolved **source repository** and
where that came from, the **update train**, and a *Recent updates* history.
Every update writes `server.update.started` and `server.update.applied` (or
`server.update.failed`) Events.

While an update is applying and restarting, **every signed-in user** sees an
*Applying update* panel in the sidebar naming the current step, so nobody is
surprised by the restart. Users who can open Server Settings also see the
step's detail and can click through to the Maintenance card. Everyone else
sees only the step name. An open page picks the update up within about 15
seconds.

### Update train

| Train | Follows |
|---|---|
| **Nightly — latest commits** (default) | the tip of the update branch — every change |
| **Release — stable releases only** | the highest published release tag (`v1.2.3` or `1.2.3`), checked out detached. With no tags published yet it reports up to date with a note |

---

## The update source

By default the updater uses the install's existing git `origin` — whatever it
was cloned from.

To point it at a fork or an internal mirror, set **`POLARIS_UPDATE_REPO`** in
`.env`. It is applied to `origin` before every fetch.

The URL may contain letters, digits and `. _ ~ : / @ + -` only — enough for
`https://`, `ssh://`, `git://` and the `git@host:owner/repo.git` form. **A value
with any other character is ignored** (the updater keeps using the existing
origin) and logs an error naming it — so if an override appears not to take,
check the log.

---

## Versions

```
<major>.<minor>.<patch>
```

A release is tagged `v<major>.<minor>.0` and reads exactly that. The **patch
counts the commits since the release**, so it starts again at every release:
1.0.0, 1.0.1, 1.0.2 … then 1.1.0 when the next feature release ships. The major
and minor live in `package.json`. The full string appears in the sidebar and in
backup filenames.

Because the patch restarts, compare the major and minor first: 1.1.0 is newer
than 1.0.57. The update check never compares version strings — a host install
compares commits, and a container install compares each image's total commit
count — so the restart cannot confuse it. Versions before 1.0 used the total
commit count as the patch (0.9.6000 and so on); 1.0.0 is the first release under
this scheme.

---

## Before updating

| Check | Where |
|---|---|
| A backup succeeds **now** | Server Settings → Maintenance → take one manually |
| `pg_dump` is compatible | the Maintenance tab shows a *"Backups cannot run on this host"* banner when it is not |
| The platform is supported | **Platform Lifecycle** grades this host |
| A maintenance window is open | so the restart does not page anyone |
| No firmware upgrade is running | the operations panel at the bottom of the nav bar; Apply Update asks before aborting one |

That last one is worth doing properly: a
[maintenance window](Maintenance-Windows) stops polling **and silences
alerts** for the devices it covers (alerts already open stay open and resolve
normally afterwards) — but the Polaris host restarting is
something your own automations may notice.

---

## Platform Lifecycle

The same tab grades Node, PostgreSQL, TimescaleDB, Go, nginx, Java and the OS
against committed end-of-life dates, and links the upgrade steps.

| Grade | |
|---|---|
| **below the minimum** | flagged **critical** |
| **past upstream EOL** | flagged and emailed, but deliberately **does not hold a permanent banner open** — it clears only in a maintenance window |
| **security update** | the line is supported but this patch has an open security advisory; coloured by the vendor's worst rating (low → watch, medium → amber, high/critical → red, one step higher on a network-facing component). Amber and red are flagged and emailed the same way, naming the advisories and the release to move to; a low-rated advisory shows on the card only |

**Upgrading the *platform* is a separate procedure from updating Polaris**, and
every one of those runbooks lives in
**[`docs/UPGRADING.md`](https://github.com/rogers-group-inc/polaris/blob/main/docs/UPGRADING.md)**:
Node on an existing install, the signing JDK, moving to PostgreSQL 17,
migrating from a distro's PostgreSQL to PGDG, upgrading a legacy
single-process install, migrating to the nginx front end, and recovering an
install whose update already failed on TLS interception.

`docs/INSTALL.md` is **fresh installs only**. If you are changing something on
a host that already runs Polaris, you want `UPGRADING.md`.

> **The updater does not install system packages**, and that is a choice rather
> than a limitation. A PostgreSQL major, a Node major or a JDK is yours to move,
> on your maintenance window — which is exactly why those runbooks are separate
> documents rather than a button.

---

## If an update fails

| Symptom | Look at |
|---|---|
| Aborted at the backup step | [Backup and restore](Backup-and-Restore) — almost always the `pg_dump` major or the `sslmode` translation |
| Fetch fails on a TLS-inspecting network | *Networks that inspect TLS* in `INSTALL.md` for the fix. This is the one environment problem that can leave an install unable to update — and if the update **already** failed this way, the recovery runbook is *Recovering an install whose update already failed on TLS interception* in `UPGRADING.md` |
| Container refuses to boot after the image upgrade | *"another host holds a fresh active-instance heartbeat"* — see below |
| Run migrations failed: "could not get a lock" | another session held a long transaction on the table the migration needed; the message names it (application, pid, how long its transaction had been open). The migration rolled back, so re-run the update once that session is gone ([rule 197](Business-Rules#rule-197)) |
| Run migrations failed: "does not run as one transaction … may already be applied" | a migration that cannot run as one transaction was interrupted. Compare the database with the migration's SQL, then, on a script install, run from the install directory `sudo -u polaris node node_modules/prisma/build/index.js migrate resolve --applied <name>` (or `--rolled-back`) before re-running the update |
| Migration fails on table ownership | check who owns the queue tables; a migration cannot alter tables owned by another role |
| The override repo appears ignored | the URL contained a disallowed character; the log names it |
| A new nginx block never arrives (systemd split-role install) | the updater does not rewrite nginx on this layout. Add the block by hand — see [Repository](Server-Settings#repository) |

### "Another host holds a fresh active-instance heartbeat"

A guard against two Polaris instances sharing one database
([rule 62](Business-Rules#rule-62)). An instance is identified by a **uuid
persisted under the state directory**, not by `os.hostname()` — in a container
that is the container id, regenerated on every recreate. The state directory
outlives the process — exactly the lifetime an install has — so a recreated
container keeps its identity, while two hosts pointed at one database hold two
state directories and so two ids.

A **clean shutdown releases the claim**, so a restart, an upgrade or a promotion
waits for nothing. A `kill -9` leaves the stamp and the 90-second window applies
as designed. The refusal clears after 90 seconds **only where the restart
policy retries**; on Unraid, a plain `docker run` or a foreground compose,
start the container again once the window has passed.

One consequence if you run [HA](High-Availability): **the instance id file must
be excluded from the standby sync**, or the standby inherits the primary's
identity and the guard silently stops distinguishing them — undetectable in
operation, because a guard that never fires looks identical to a guard that
cannot.

---

## The fallback script

On a script (systemd) install, `sudo /usr/local/sbin/polaris-update-linux` —
the reviewed, installed copy of
`deploy/update-linux.sh` — exists for a host where the in-app updater cannot
run. Run that, not the copy under `/opt/polaris`: root runs the script, and
the tree copy sits where the Polaris account can change it. A tree copy run
anyway hands over to the installed one when it exists.
It carries the same client-resolution logic, and it dumps as the local
`postgres` user over a unix socket. Like the updater, it does not install a
changed root helper unseen: it shows each one against the installed copy and
asks (pass `--yes` to install them all), and it checks the nginx config before
putting it live ([rule 117](Business-Rules#rule-117)).

Use it when the app will not start. Otherwise use the in-app updater.
