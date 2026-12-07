# Business rule 207 — full narrative

<a id="rule-207"></a>

## Rule 207 — An install with no accounts gets one administrator, and its password is handed to whoever can read the host

**The incident (2026-12-04).** Building a lab dev server — a fresh Ubuntu 26.04.1 VM installed with `deploy/setup-ubuntu.sh` — ended with every unit running, nginx answering, and nobody able to sign in: the users table was empty. `docs/INSTALL.md` told the operator to "browse to the host to run the first-run setup wizard", but the wizard never ran.

**Why.** Three facts combined. `getSetupState()` starts the wizard only while `DATABASE_URL` is unset; the setup scripts write `.env` with `DATABASE_URL` before Polaris first starts, as does the compose stack, which supplies it up front. The scripts' seed step ran `prisma/seed.ts`, which refuses `NODE_ENV=production` (it creates `admin`/`admin`), and the scripts write `NODE_ENV=production`. So every scripted and every compose install came up with no account. Only the single-container (Unraid) path, which runs the wizard, ever had a first administrator. (The same session found the Ubuntu script aborting before it got that far — a cross-database users count under `pipefail` — which is why this went unseen.)

**Decisions.**

1. **The app mints the account, not each installer.** Four setup scripts and the compose stack all lacked it; fixing it once, in the migrations role at boot, covers every path that skips the wizard, and any future one. The condition is an EMPTY users table — not "no admin" — so an install whose administrators all come from SSO or LDAP is never handed a surprise local account.
2. **The password is handed over the way the setup token is (rule 108).** A file in the state directory, mode 0600, readable by the service account and root: reading it proves access to the host, not just to the network. The log and the Event name the file and never the password — a journal or a `docker logs` stream is read and shipped far more widely than the state directory. Only when the state directory is not writable is the password printed to the console, once, because that is then the only way to hand it over.
3. **Random, long and policy-conforming; no forced-change flag.** `generateInitialAdminPassword` makes ≥ 24 characters with every class, so it passes any complexity policy, and is checked against the configured one. A per-user "must change" column was rejected as a schema change for one account; instead the file is retired: at each boot, a file whose password no longer signs `admin` in (changed, renamed, deleted) is deleted.
4. **Concurrency.** Two processes booting as the migrations role at once (an HA pair mid-failover) are serialised by `pg_advisory_xact_lock` with a re-count inside the transaction.
5. **The scripts show it.** Each `deploy/setup-*.sh` replaced its dead seed step with a note, and at the end waits up to two minutes for the file when the database had no users, then prints `admin` and the password. Re-runs on an install with users skip the wait.

**Rejected (207).** Leaving `DATABASE_URL` out of the scripted `.env` so the wizard runs (the scripts provision the database themselves; the wizard would ask again for what they already know). Printing the password in the journal (wider audience than the host). Creating `admin`/`admin` (a public default on a public project).

<a id="rule-207a"></a>

## Rule 207(a) — The default administrator keeps its role and is never deleted; it can only be disabled

**Why (2026-12-04, operator request).** The account an install was created with is its local way in when SSO is down or a group mapping went wrong. Re-roling or deleting it removes that way in, and the Users page offered both on its row — even on your own row, where the server refused them anyway. Disable stays: an operator who does not want a local `admin` usable switches it off, and can switch it back on from another administrator.

**Decisions.**

1. **A stored flag, not the username.** The wizard lets the operator name the account, and a username can collide with a real person called "admin" on an install that predates rule 207. `User.isDefaultAdmin` is set where the account is born (the bootstrap and the wizard).
2. **Backfill only the unambiguous case.** A local `admin` with the built-in admin role. Guessing "the oldest admin" could pin a real person's account; an install without a match simply has no default admin, which is the pre-rule behaviour.
3. **409 for everyone.** Not a permission question: no role is high enough, so it is a conflict with the account's state, and the message names the open path ("Disable it instead").
4. **Disable is always visible on its row**, greyed out with "Sign in as another administrator to disable this account" on your own, because it is the only way to retire the account and the self-disable refusal (rule 140) would otherwise hide it.
