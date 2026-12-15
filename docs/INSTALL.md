# Polaris — Install Guide

**Fresh installs only** — on **RHEL / Rocky / AlmaLinux 9**, **Ubuntu / Debian**, or as a container. The only differences between the two Linux paths are package names and where PostgreSQL puts its data directory.

Already running Polaris? Updates are the in-app updater under **Server Settings → Maintenance → Updates**, and the one-time moves it cannot make for you — a new Node or Java major, PostgreSQL 15 → 17, AppStream → PGDG, the legacy single-process layout, putting nginx in front — are [docs/UPGRADING.md](UPGRADING.md).

> **Update source repo.** By default both the in-app updater and the `deploy/update-linux.sh` fallback script update from the install's existing `origin` git remote — i.e. whatever it was cloned from. To force a different source (a fork or an internal mirror), set `POLARIS_UPDATE_REPO=<git-url>` in `/opt/polaris/.env`; it's applied to the `origin` remote before every fetch/pull. Leave it unset to keep using the cloned-from origin. The active repo and its source are shown on the Application Updates card (Server Settings → Maintenance). The URL may contain letters, digits and `. _ ~ : / @ + -` only — enough for `https://`, `ssh://`, `git://` and the `git@host:owner/repo.git` form; a value with any other character is ignored (the updater keeps using the existing origin) and logs an error naming it, so check the log if an override appears not to take.

---

## Supported platform versions

The canonical list. Every per-platform section below installs these versions; where a section
states a floor, it states the same one as this table.

| Component | Minimum | Polaris targets | Upstream end of life | Notes |
|---|---|---|---|---|
| **Node.js** | 22 | **24** | 22 → 2027-04-30 · 24 → 2028-04-30 | LTS lines only. The minimum is the dependency tree's floor (`engines.node` is `>=22.12.0`); every install script provisions **24**. `engines.node` is advisory — npm warns and installs anyway — so the scripts' accept-checks are the real gate. A host left on 22 has under a year of runway. |
| **PostgreSQL** | 17 | **17** | 17 → 2029-11-08 · 18 → 2030-11-14 | Five-year policy; a major dies each November. Every install path provisions 17 from PGDG (RHEL *and* Debian/Ubuntu — the distro metapackages are 14/16 and were never the stated major). An existing 15 install keeps working, but it caps TimescaleDB at the 2.28.x line and is below this minimum; see [docs/UPGRADING.md](UPGRADING.md#moving-an-existing-install-to-postgresql-17). |
| **TimescaleDB** | 2.x | current | no published date | **Required, not optional** — every install path provisions it and Polaris converts its sample tables to hypertables at first boot. Lifecycle is a PostgreSQL-compatibility horizon, not a date. 2.28.x was the last line supporting PostgreSQL 15, which is what capped the extension before the move to 17; 2.29+ supports 16/17/18, and 2.30 is current on both PGDG-supported majors. |
| **Go** (agent build only) | 1.26 | **1.26** | 1.25 → 2026-08-19 · 1.26 and 1.27 → current | Go supports only the two most recent majors, so this ages faster than anything else here — the floor is the older of the two supported majors. Needed only to build agent binaries in-app. Target equals the minimum: the RHEL go-toolset module and the Go snap both carry 1.26, and no install path provisions 1.27. A host that already has 1.27 is accepted. |
| **nginx** | 1.30 | **1.30** | 1.28 → 2026-04-14 · 1.30 → current | Odd minors are mainline, even minors are stable; a branch dies when its successor of the same parity ships. The setup scripts install the **stable** branch from nginx.org, and 1.30 is the oldest branch still receiving fixes. HTTP/3 needs 1.25 at minimum, so the floor is a support statement now rather than a feature one. |
| **Java** (agent signing only) | 25 | 25 | 21 → 2028-09-30 · 25 → 2030-09-30 | Microsoft Build of OpenJDK dates. Optional: without it, agent code signing is unavailable and nothing else changes. Target equals the minimum on purpose — a target above what every install path provisions reports a behind-target JDK on every healthy host, which teaches operators to ignore this card. Moved 17 → 25 on 2026-09-09, the current LTS: jsign is Java 8 bytecode and needs none of it, but 25 is available on every supported platform and buys three more years before this row moves again. |
| **RHEL / Rocky / AlmaLinux** | 9 | 9 | 9 → 2032-05-31 (full support ends 2027-05-31) | Keep the host on the current minor: PGDG serves only current minors, nginx.org's 1.30 builds need OpenSSL 3.5 (RHEL 9.7), and the Node 24 stream is newer than the 9.5 media. An unregistered host installed from an older DVD cannot install either. |
| **Ubuntu** | 22.04 LTS | **24.04 LTS** | 22.04 → 2027-06-01 · 24.04 → 2029-05-31 | LTS only. Extended dates require Ubuntu Pro; don't treat them as free runway. |
| **PgBouncer** (optional) | 1.21 | 1.21 | no published date | Polaris cannot read its version — confirm the floor by hand. |

**Polaris warns you about this itself.** Server Settings → **Maintenance → Platform Lifecycle**
shows what this host is actually running, grades it against these dates, and links the upgrade
steps for anything past or approaching end of life. A component below the minimum above is
flagged critical; an upstream end-of-life is flagged and emailed but deliberately does not hold
a permanent banner open, since it clears only in a maintenance window.

> Dates last reviewed 2026-09-08 against upstream sources. They live in
> `src/data/platformEol.json`, which is what the in-app card reads; `npm run check:versions`
> asserts the version pins across the repo agree with each other.

---

## Networks that inspect TLS

Skip this unless your network re-signs HTTPS with an internal CA (Zscaler, Palo Alto,
Netskope, Cisco Umbrella and similar). If it does, read it before installing or updating — it
is the one environment problem that can leave an install unable to update.

**Umbrella looks different from the others.** Its intelligent proxy works at the DNS layer: the
host resolves `registry.npmjs.org` to an Umbrella address in `146.112.0.0/16` and talks to the
proxy, which fetches the real site and re-signs it with the `Cisco Umbrella Root CA` chain. So
the firewall never shows a connection to the registry's real addresses (Cloudflare,
`104.16.0.0/16`), `getent hosts registry.npmjs.org` answers with an Umbrella IP, and
`openssl s_client -showcerts` shows an issuer such as `Cisco Umbrella Secondary SubCA`. The fix
is the same as for the inline inspectors — the Umbrella root goes into the OS trust store — and
the root is a public certificate your Umbrella administrator downloads from the dashboard under
Deployments → Configuration → Root Certificate. (Prod, 2026-09-10: the variable was set, the
service had it, `npm ping` still failed, and the firewall search for the registry's addresses
came back empty — that combination is this.)

**Why it bites Polaris specifically.** Node ships its *own* bundled CA store and ignores the
operating system's. So a root certificate the entire host trusts — one you added with
`update-ca-trust` and that `curl` and the browser accept — is still rejected inside Polaris
and inside `npm`.

**The fingerprint.** `npm` fails with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` while the code-pull
step in the very same update succeeds. That asymmetry is the tell: the pull goes through
OpenSSL, which reads the system store; `npm` is Node, which does not.

It usually surfaces at the **Install dependencies** step of an update rather than at install
time, and often long after the network changed. `npm ci` only needs the registry for packages
that are not already in the local cache, so an install whose cache was warmed by an earlier
successful run keeps working until one dependency version changes. The first package that
misses the cache is the first to fail.

The same trust gap affects the app's own outbound calls once it is running: Entra/Graph and
Azure Arc discovery (including Log Analytics, `api.loganalytics.io`, when Arc's installed-software
read is on), the weekly IEEE OUI refresh, weather and map tiles, location geocoding
(OpenStreetMap Nominatim and the US Census geocoder — see `POLARIS_GEOCODER_PROVIDERS`), and
webhook delivery.

### Fix

1. Add your internal root to the **operating system** trust store, if it is not already there:

   ```bash
   # RHEL / Rocky / AlmaLinux
   sudo cp internal-root.crt /etc/pki/ca-trust/source/anchors/
   sudo update-ca-trust

   # Ubuntu / Debian
   sudo cp internal-root.crt /usr/local/share/ca-certificates/internal-root.crt
   sudo update-ca-certificates
   ```

2. Point Node at that bundle in `/opt/polaris/.env`:

   ```bash
   # RHEL / Rocky / AlmaLinux
   NODE_EXTRA_CA_CERTS=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem

   # Ubuntu / Debian
   NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
   ```

   `NODE_EXTRA_CA_CERTS` **extends** Node's built-in roots rather than replacing them, so it is
   safe to leave set even if the network stops intercepting. Fresh installs from
   `deploy/setup-*.sh` detect the bundle and write this line for you.

3. Restart so the units pick it up:

   ```bash
   sudo systemctl restart polaris.target
   ```

   The value has to be a real environment variable, not just a line the app parses — Node reads
   it before any JavaScript runs. It works from `.env` because the shipped units load that file
   with systemd's `EnvironmentFile=`, which exports it before `node` starts.

4. Confirm the toolchain can reach the registry as the app user:

   ```bash
   sudo -u polaris env NODE_EXTRA_CA_CERTS=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
     npm ping
   ```

**Do not** use `npm config set strict-ssl false`. It clears the error by disabling verification
of every package download on a host that installs 600+ packages — a supply-chain hole in place
of a configuration gap.

### Still failing with the line in `.env`?

The Update Failed message states what the **running process** knows about
`NODE_EXTRA_CA_CERTS`, and that sentence decides the next step:

- **"is NOT set in this process's environment"** — the service has not been restarted since the
  line was added. systemd reads `.env` only when a unit starts, and the `npm` the updater spawns
  inherits the service's environment, so a line added afterwards is invisible to both until
  `systemctl restart polaris.target`. There is no separate npm process to restart. To see what
  the service actually has:

  ```bash
  sudo cat /proc/$(systemctl show -p MainPID --value polaris-web.service)/environ | tr '\0' '\n' | grep NODE_EXTRA
  ```

- **"is set but that file does not exist"** — fix the path (the bundle locations are in step 2).
- **"is set and the file exists"** — the variable is fine and the bundle lacks the CA that signs
  the registry on your network. Step 1 was skipped or the interception root has changed: add it
  to the OS trust store again and re-run `update-ca-trust` / `update-ca-certificates`.

---

## `pg_dump`: server version mismatch

```
pg_dump: error: server version: 15.18; pg_dump version: 13.23
pg_dump: error: aborting because of server version mismatch
```

`pg_dump` refuses to dump a server newer than itself, and it is the one PostgreSQL client
Polaris cannot do without — every backup (manual, scheduled, pre-update) goes through it.
Polaris resolves `/usr/pgsql-<server major>/bin/pg_dump` (PGDG) or
`/usr/lib/postgresql/<major>/bin/pg_dump` (Debian/Ubuntu) directly and checks `--version`
before every backup, so on a correctly installed host this never fires and the Maintenance tab
says so. It fires when the only `pg_dump` on the host is an older major — and on RHEL 9 there is
a specific way that happens.

**How a RHEL host gets here.** RHEL 9's base `postgresql` / `postgresql-server` packages (the
*unversioned* names) are **PostgreSQL 13**. Installed beside PGDG's `postgresql<major>*`, they
put a 13 `pg_dump` at `/usr/bin/pg_dump` as a regular file, overwriting the alternatives symlink
PGDG registered — and `alternatives --display pgsql-pg_dump` keeps reporting the link it
*believes* it manages, pointing at the PGDG major. Only the binary tells the truth:

```bash
pg_dump --version                 # the truth
readlink -f /usr/bin/pg_dump      # a regular file, not a symlink into /etc/alternatives
rpm -qf /usr/bin/pg_dump          # postgresql-13.x — the AppStream package owns it
```

Hosts built by a pre-2026-09 `deploy/setup-rhel.sh` (which installed AppStream Postgres) or
`deploy/setup-rhel-nodb.sh` (which installed the unversioned client) are the usual case. Both
installers now install PGDG's versioned client and check the major, not just the presence.

### Fix

```bash
systemctl is-active postgresql                      # confirm no PG13 instance is running
dnf remove --assumeno postgresql postgresql-server  # dry run — abort if any postgresql1?-* is listed
dnf remove postgresql postgresql-server
alternatives --auto pgsql-pg_dump; alternatives --auto pgsql-psql
pg_dump --version && psql --version                 # both must report the server's major
```

The `alternatives --auto` line is for you and for anything else that calls `pg_dump` or `psql` by
name. Polaris and `deploy/update-linux.sh` look in the versioned directories first and, when
nothing on PATH can say which major the server is, take the newest versioned client — so a host
that skipped that line still backs up and updates (it did not, before 2026-09-10: the script
stopped at "pg_dump not found" with the versioned `pg_dump` present under `/usr/pgsql-<major>/bin`).

Package removal leaves data directories alone — the PGDG cluster under
`/var/lib/pgsql/<major>/data` is untouched. Then re-enable the pre-update backup if it was switched off to get past this
(Server Settings → Maintenance → Updates), and take a manual backup to confirm.

Do **not** work around it with a symlink in `/usr/local/bin`; the comment in
`deploy/setup-rhel.sh` explains how that shadows the alternatives system on the next major.

---

## `pg_dump`: invalid sslmode value "no-verify"

```
pg_dump: error: invalid sslmode value: "no-verify"
```

Same operator-facing symptom as the section above — **Backup failed: Database backup failed —
see the server log for details** — and a different cause. The client is fine; the connection
parameters were in the wrong vocabulary.

`DATABASE_URL` is read by node-postgres, which accepts `sslmode=no-verify` ("encrypt, do not
validate the certificate"). libpq — what `pg_dump` and `psql` use — does not: it takes only
`disable`, `allow`, `prefer`, `require`, `verify-ca`, `verify-full`. The first-run wizard writes
`no-verify` whenever **Allow self-signed certificate** is ticked, so any install created that
way against a TLS-enabled database hit it on *every* backup — manual, scheduled and pre-update —
and on restore.

Affected installs are the ones that connect by URL: **Docker / Unraid, and any install pointed
at a remote or containerised PostgreSQL**. The scripted RHEL and Ubuntu installs are structurally
immune — `deploy/update-linux.sh` dumps over a unix socket as the local `postgres` user and never
builds a URL.

**Fixed in-app** (business rule 51): `libpqSslMode()` in `src/utils/pgEnv.ts` translates
`no-verify` to libpq's `require`, which has the identical security posture — only `verify-ca`
and `verify-full` validate the chain. Update Polaris and the backup works with no configuration
change. Your `DATABASE_URL` is correct as written and should be left alone.

**If you cannot update yet**, the only safe workaround depends on whether the server actually
uses TLS:

```bash
docker exec -it <postgres-container> psql -U polaris -d polaris -c "SHOW ssl;"
```

- `off` — the parameter is doing nothing. Remove `?sslmode=no-verify` from `DATABASE_URL` in
  `/app/state/.env` and restart.
- `on` — leave it. Editing it to `require` fixes `pg_dump` and breaks the app: node-postgres
  reads `require` as *validate the chain*, which a self-signed certificate cannot satisfy, so
  Prisma and pg-boss stop connecting. Take backups with an external client
  (`pg_dump` defaults to `sslmode=prefer`) until you can update.

Setting `PGSSLMODE` in the environment does not help either — `pgChildEnv` applies the URL's
overlay last and deliberately overwrites any inherited `PG*` variable.

## Passkeys need HTTPS and a hostname

Nothing here is required to install Polaris, but it decides whether the passkey
option (Users → Authentication → Settings) can be used at all, and it is worth
knowing before you pick an address for the server.

A passkey is bound to a **domain**, and browsers only run WebAuthn in a **secure
context**. So two otherwise-supported ways of reaching Polaris cannot host
passkeys:

- **Plain HTTP**, unless the address is `localhost`. A lab VM on `http://` is a
  supported install; passkeys are simply unavailable on it.
- **An IP address.** `https://10.0.0.5` is a secure context, but an RP ID has to
  be a domain name, so browse to Polaris by hostname if you want passkeys.

The UI says which of the two it hit rather than showing a button that fails in a
browser dialog, so there is nothing to diagnose — but an install reached by IP
will show passkeys as unavailable however the policy is set.

**Behind a reverse proxy, set `TRUST_PROXY`.** If TLS terminates at nginx, Caddy,
Traefik, Nginx Proxy Manager, an ALB or a corporate load balancer, the request
that reaches Polaris is plain HTTP, and without `TRUST_PROXY` Polaris has no
business believing the `X-Forwarded-Proto` header that says otherwise — so it
reports the install as insecure and offers no passkeys. Set `TRUST_PROXY` to the
number of proxy hops in front of it (`TRUST_PROXY=1` for a single proxy; `2` if
something like Cloudflare sits in front of that) and restart. When a forwarded
header was present, the message in the UI names this variable rather than
telling you to install TLS you already have. The same setting is what lets
session cookies go out `Secure` and makes the login rate limiter count the real
client address, so it is worth getting right regardless of passkeys.

**Optional: registered browsers only.** Turning on **Require Browser
Registration** (Users › Settings › Browser Registration, administrators
only, or `POLARIS_DEVICE_GATE=on` in `.env`) makes every signed-in browser show
nothing until it is registered to that account: approved by an approver, by a
one-time enrollment code, or by the self-registration and auto-registration
options on the same tab. It needs HTTPS as Polaris sees it, so get
`TRUST_PROXY` right first. If you lock yourself out, run
`npm run device:enroll-code -- <username>` on the host (from the install
directory; in a container, `docker exec` / `podman exec` into it) and type the
code into the registration screen. A value set in `.env` wins over the tab and
is shown there with its value, locked. Delete the line and restart, and that
setting goes back to its default in the tab (Require Browser Registration: off). To turn the gate off from the host, set `POLARIS_DEVICE_GATE=off` and
restart. See the wiki's Users, Roles and Permissions page, "Registered
browsers", before turning it on.

Your proxy must also **forward the original `Host`** (nginx:
`proxy_set_header Host $host`). Polaris reads the passkey domain off that header,
so a proxy substituting its own upstream name produces a domain no browser will
accept — the Passkeys dialog says so, and names the header, if it happens.

One more case: if your users reach Polaris by **more than one name** (a short
name and an FQDN, say), a passkey registered at one will not be offered at the
other. Set a shared parent domain in **Passkey domain** on that tab to cover
both — at the cost of scoping the credential to that whole domain.

## Map tiles come back as "Access blocked"

The Device Map, the Site Map and the two dashboard map widgets draw their basemap
from OpenStreetMap's public tile server, and they draw it from the **viewer's
browser** — Polaris never fetches a tile itself. OpenStreetMap's
[tile usage policy](https://operations.osmfoundation.org/policies/tiles/) requires
every tile request from a web page to carry an HTTP `Referer`, and since 2026 a
request without one is answered with a grey "403 Access blocked — App is not
following the tile usage policy" image in place of the map. When every tile on the
map shows that image, the Referer is being dropped somewhere between the browser
and OpenStreetMap.

Polaris does its part: it sends `Referrer-Policy: strict-origin-when-cross-origin`,
which is on the accepted list and lets the browser send the site's origin — and
only its origin — to the tile server. Nothing in the app needs changing, running
more than one Polaris install has no effect on it, and the block has nothing to do
with traffic volume.

**The usual cause is a reverse proxy in front of Polaris adding its own
`Referrer-Policy`.** Hardening snippets shipped with, or commonly pasted into,
SWAG (the "Optional additional headers" block in `nginx/ssl.conf`), Nginx Proxy
Manager (a host's Advanced tab), Traefik security-header middlewares, Caddy
`header` blocks and Cloudflare Transform Rules add `Referrer-Policy: same-origin`
or `no-referrer`. A proxy's `add_header` does not replace the header the app
sent; it appends a second one. Browsers apply the last valid value they receive,
so the proxy's stricter policy wins, the browser sends no Referer on the cross-site
tile request, and OpenStreetMap blocks it.

**Fix.** Remove the proxy's Referrer-Policy header, or set it to one of the values
OpenStreetMap accepts — `strict-origin-when-cross-origin` (what Polaris sends),
`strict-origin`, `origin`, `origin-when-cross-origin` or
`no-referrer-when-downgrade`. Reload the proxy, then hard-reload the map. The
nginx config Polaris ships (`deploy/nginx/polaris.conf`) deliberately sets no
Referrer-Policy at the edge for exactly this reason; keep it that way if you
customise it.

**Verify** from any machine that can reach the install:

```bash
curl -sI https://polaris.example.com/login | grep -i referrer-policy
```

One line reading `strict-origin-when-cross-origin` is correct. Two lines, or a
`same-origin` / `no-referrer` value, means the proxy is still adding one.

Two things that look like tests but are not. Pasting a tile URL such as
`https://tile.openstreetmap.org/0/0/0.png` into the address bar always shows the
blocked image — an address-bar navigation carries no Referer — so it says nothing
about whether the map will work. And the sidebar version says nothing either: the
gate is a header, not the Polaris build. To see what the browser actually sent,
open DevTools → Network on the Device Map, click any `tile.openstreetmap.org`
request and look for `Referer` in its request headers. If it is present and the
tiles are still blocked, the block is on the viewer's network address rather than
on the install; the policy page above says how to contact the operators.

## A vendor's SNMP CPU / memory / storage is empty

**Symptom:** A Fortinet, Juniper, HP/Aruba or Dell device polls fine
(reachability, interfaces) but CPU, memory, storage or hardware sensors over SNMP
stay empty. Server Settings → Credentials → Manufacturer Profiles shows **no
profile for that manufacturer at all**, or — on an install that upgraded from a
release before September 2026 — shows one reading **N UNRESOLVED** with a
`manufacturer_profile.unresolved` warning in the Events log from the last start.

**Cisco works out of the box on a fresh install** and is not affected; if a Cisco
device is empty, see *"A shipped MIB or profile was deleted"* below.

**Why:** Polaris resolves a vendor's telemetry by MIB SYMBOL NAME, and the number
behind that name comes from the vendor's MIB. That way a vendor changing or
adding an object is a MIB upload rather than a Polaris release. Polaris ships
MIBs in two forms:

- The **generic IETF/IEEE modules** are baked into the product and cannot be
  deleted or edited — they change only when you update Polaris. These cover
  interfaces, LLDP, PoE, bridge/VLAN, `hrStorage` and ENTITY sensors, which is
  why those collect the moment SNMP works.
- A few **manufacturer MIBs** (Cisco's and MikroTik's, both published publicly by
  the vendor) are loaded into the MIB Database on first start as ordinary
  entries. They appear alongside anything you upload, and **you can delete
  them** — they are the vendor's files, not part of Polaris.

A **manufacturer profile** is the other half: it says which symbol is the CPU,
which pair is the memory, and so on. It is an *override* of what the generic MIBs
already do, so Polaris ships one only where there is something to override, and
only for the two manufacturers whose MIBs it also ships. For every other vendor
you create the profile yourself, once, after uploading the MIB — the table below
has the symbol names, and the shipped Cisco profile is a worked example to copy.

### 1. Upload the vendor's MIB

Server Settings → Credentials → MIB Database → Upload, scope **Manufacturer-wide**.
Most vendor leaf modules import their root from a core module, so upload that too
— the upload response tells you which: *"FORTINET-FORTIGATE-MIB: 412 of 412
symbols unresolved — needs FORTINET-CORE-MIB; upload it too."*

| Vendor | Modules | Where |
|---|---|---|
| Fortinet (FortiGate) | `FORTINET-CORE-MIB` + `FORTINET-FORTIGATE-MIB` | **From the FortiGate itself — no support account needed:** System → SNMP → *Download FortiGate MIB File* and *Download Fortinet Core MIB File*. Also on the Fortinet support portal. |
| Fortinet (FortiSwitch / FortiAP) | `FORTINET-FORTISWITCH-MIB`, `FORTINET-FORTIAP-MIB` | Fortinet support portal (account required) → Download → Firmware Images → the product → Download tab. Not served by the device the way the FortiGate MIBs are. |
| Cisco | `CISCO-SMI` + `CISCO-PROCESS-MIB` (CPU), `CISCO-MEMORY-POOL-MIB` (memory) | **Shipped with Polaris — nothing to do.** To replace with your own: <https://github.com/cisco/cisco-mibs>, public, no login. (The old `ftp.cisco.com` path was decommissioned in 2022.) |
| Juniper | `JUNIPER-SMI` + `JUNIPER-MIB` | juniper.net enterprise-MIB download |
| MikroTik | — *(none needed)* | RouterOS reports CPU, memory and storage through HOST-RESOURCES-MIB, which Polaris already reads. No MIB or profile required. |
| HP / Aruba | `HP-ICF-OID` + `STATISTICS-MIB` | HPE / Aruba support |
| Dell (PowerConnect / Force10) | `RADLAN-MIB` (with its `rnd` root) | Dell support |

### 2. Create the manufacturer profile

Server Settings → Credentials → Manufacturer Profiles → **Add**, naming the
manufacturer exactly as it appears on the assets (Polaris folds aliases — "Aruba
Networks" becomes "Aruba" — so use the name the asset list shows). Then fill the
rows below for your vendor. A row's **MIB** cell shows the module a symbol
resolved through once it is correct; a row that stays *unresolved* names the
module still missing.

| Vendor | CPU | Memory | Other |
|---|---|---|---|
| Cisco *(shipped)* | `cpmCPUTotal5secRev`, type **table**, walk **average rows** | `ciscoMemoryPoolUsed` + `ciscoMemoryPoolFree`, type **double scalar**, transform **a / (a+b) %**, walk **sum rows** | — |
| Juniper | `jnxOperatingCPU`, type **table**, walk **average rows** | `jnxOperatingBuffer`, walk **average rows** | — |
| MikroTik | — *(`hrProcessorLoad`)* | — *(`hrStorage` RAM row)* | — *(no profile needed; see the note below the table)* |
| Fortinet (FortiGate) | `fgSysCpuUsage` | `fgSysMemUsage` | Hardware Sensors: `fgHwSensorEntValue`, type **table**, name column `fgHwSensorEntName`, alarm column `fgHwSensorEntAlarmStatus` (alarm: not 0) |
| Fortinet (FortiSwitch) | `fsSysCpuUsage` | `fsSysMemUsage` + `fsSysMemCapacity`, type **double scalar**, transform **a / b %** | Storage: `fsSysDiskUsage` + `fsSysDiskCapacity`, type **double scalar**, transform **a / b %**, label `flash`. Model identity: `fsSysVersion`, parse `^([^v\n].*?\|v\|v[^\d\n].*?)[-\s]v\d` → `FortiSwitch $1` |
| Fortinet (FortiAP) | `fapCpuUsage` | `fapMemoryUsage` | Hardware Sensors: `fapTemperature`, label `System` |
| HP / Aruba | `hpSwitchCpuStat` | — | — |
| Dell | `rlCpuUtilDuringLastMinute` | — | — |

Give the profile an **Also applies when** pattern if the manufacturer string on
your assets varies — `aruba|hpe|hewlett|procurve|^hp\b` catches all four
spellings under one profile. It is consulted only when no profile is keyed by an
asset's manufacturer, so it can never steal an asset from a profile that names it.

The Fortinet FortiSwitch and FortiAP rows belong on the **Fortinet** profile as
scoped rows, not as separate profiles: add them with device type *Switch* /
*Access Point* so an asset whose model is empty still matches, and again with a
model pattern (`FortiSwitch` / `FortiAP`) so a mis-typed asset that states its
model still routes.

**SNMP-polled FortiGates need the Hardware Sensors row for their sensor table.**
Branch models (40F / 60F / 61F / 91G / 101F) publish hardware sensors only in
fgHwSensorTable, and Polaris walks a sensor table only when a profile row says
to. Without the FortiGate row above and FORTINET-FORTIGATE-MIB +
FORTINET-CORE-MIB uploaded, those gates show no sensors over SNMP. FortiGates
monitored through FortiManager or the FortiOS REST API read their sensors that
way and are unaffected. Any vendor's sensor table works the same way: type
**table**, the value column as the symbol, and the name / alarm columns beside it.

Telemetry resumes on the next collection cadence once the rows show a module name
in their MIB cell; nothing needs restarting.

## A shipped MIB or profile was deleted

The Cisco MIBs and the Cisco manufacturer profile are **yours to delete** — they
are seeded on the first start of a fresh install, not baked in. Both deletions
are supported, neither is silent, and both are reversible. They are seeded once,
so deleting one does not bring it back on the next restart.

An install that was **upgraded** rather than installed fresh never received the
MIBs at all: an existing MIB Database is yours, and an upgrade does not add
vendor modules to it. Upload them from the table above if you want them.

**Deleting a shipped manufacturer MIB** leaves its profile's rows reading
*unresolved*, naming the module to re-upload, and that manufacturer's CPU and
memory fall back to HOST-RESOURCES-MIB — the generic path every device gets. You
lose the vendor-specific figures (Cisco's per-pool memory and 5-second CPU), not
monitoring. Re-upload the vendor's file at manufacturer scope to restore it; the
sources are in the table above.

**Deleting a shipped manufacturer profile** falls back the same way: with no
profile, Polaris uses the generic MIBs, so the device keeps reporting. To get the
profile back, recreate it from the symbol table above — or delete the row in
Server Settings → Maintenance that records the seed having run
(`seedVendorMibsSeededAt` / `seedManufacturerProfilesSeededAt`) and restart, and
Polaris will seed whichever of the two is missing.

If a Cisco device is missing CPU or memory and you have not deleted anything,
check the MIB Database for the modules listed above — a `CISCO-SMI` that was
removed takes the other two Cisco modules' symbols with it, since they
anchor on it.

## Disk sizing — read this first

The single most common operational footgun on a fresh Polaris install is undersized `/var` — where PostgreSQL stores its data by default. Sample tables grow with monitored asset count × probe cadence × retention, so a deployment that's small at week 1 can hit 100% in month 6.

**Budget more than your retention window.** When TimescaleDB is installed, sample data is reclaimed a whole *chunk* at a time — a chunk can only be dropped once all of it is past the cutoff, and the prune runs once every 24 h. Each tier therefore keeps its configured window **plus one chunk interval plus one prune cycle**. Most sample tables use TimescaleDB's default 7-day chunk interval (only the interface, storage and IPsec detail tables are narrowed to 1 day), so a 7-day detail retention holds up to ~15 days on disk and a 3-day retention holds up to ~11. Size for that, not for the number in the retention setting.

A second driver, on fleets monitored by the **Polaris Agent** or through **vCenter**, is **per-core CPU**. Both report one utilisation figure per core each telemetry cycle — logical cores for an agent, a VM's vCPUs or an ESXi host's physical cores for vCenter — so a rack of 64-core servers, or a cluster of ESXi hosts, stores roughly an order of magnitude more per telemetry row than the same count of network devices, which report a single CPU number. vCenter rows additionally carry their own five-band memory breakdown. The bulk of it is detail-tier: the hourly and daily rollups keep only one rounded average and one maximum per core per bucket, so the per-core cost is bounded mostly by your *detail* retention rather than your longest window, and the Capacity Advisor measures it from your actual rows rather than estimating. If the projection jumps after an agent rollout or a vCenter integration goes in, this is why; shortening detail retention is the lever.

The largest single driver is usually **how many interfaces operators pin** for fast-cadence polling (the System tab's *Poll 1m* column, and the per-integration interface auto-monitor selection). Polaris records interface *current state* for every port on every device at negligible cost, but keeps a time-series only for pinned interfaces — so a broad auto-monitor pattern across a fleet of 48-port switches is the difference between a few gigabytes and a few hundred. Server Settings → Maintenance → Capacity Advisor projects the steady-state size from your actual pinned count; if the forecast looks wrong, narrow the auto-monitor selection before buying disk.

| Volume | Minimum | Recommended | What lives here |
|---|---|---|---|
| **DB data volume** | 50 GB | 100 GB+ | PostgreSQL `data_directory`. On RHEL: `/var/lib/pgsql/data`. On Ubuntu: `/var/lib/postgresql/<ver>/main`. |
| **App / state volume** | 5 GB | 20 GB | Polaris install dir, encrypted DB backups (`data/backups/`), uploaded device icons, update staging (one extra copy of the bundle per update), and the firmware repository (`data/firmware/`): two images per model — up to 100 MiB each for a switch or access point, up to 300 MiB for a FortiGate — so a dozen FortiGate models alone can take several GB. |
| **`/var/log` (Linux only, if separate)** | 5 GB | 10 GB | systemd journal, audit logs, syslog forwarding spool. |
| **`/var/log/audit` (RHEL STIG only, if separate)** | 5 GB | 10 GB | auditd events. Fills faster than expected on busy hosts. |

The **DB volume number is the one that matters most.** Aim high; Postgres degrades hard when its volume hits 100% (postmaster will crash on WAL writes during recovery, see *Recovery* below).

The setup wizard runs a preflight check that statfs's the conventional PGDATA paths after you click **Test Connection** and surfaces a warning if free space is below the recommended minimum. The runtime check (Server Settings → Maintenance) then watches the actual `SHOW data_directory` value across all volumes.

---

## RHEL / Rocky / AlmaLinux 9

> **Before you start:** update the host to the current RHEL 9 minor (`sudo dnf upgrade`, on a registered system). The installer needs packages an older minor does not have: PGDG serves only current minors (its `rhel-9.5` repos answer 404), nginx.org's 1.30 builds require OpenSSL 3.5 (RHEL 9.7), and Node 24 comes from a newer AppStream than the 9.5 media (an installed Node 22 is also accepted). Go for the agent build comes from the `go-toolset` package; an older one only disables agent builds, with a warning.

> **Note:** This walkthrough installs PostgreSQL from PGDG (the official PostgreSQL Global Development Group repo), not the RHEL AppStream module. PGDG matches upstream within days, supports the full Postgres extension ecosystem (TimescaleDB, PostGIS, etc.), and supports side-by-side major versions. AppStream's module ships a curated subset and lags upstream; in particular, **the TimescaleDB package targets PGDG only** — the AppStream `postgresql:15` module's package names (`postgresql-server`) don't satisfy `timescaledb-2-postgresql-17`'s requirement on `postgresql17-server`. If you have an existing AppStream install you want to migrate from, see [docs/UPGRADING.md](UPGRADING.md#migrating-from-appstream-postgres-to-pgdg-rhel).

### 1. PostgreSQL (PGDG)

```bash
# Install the PGDG repo
sudo dnf install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm

# Disable RHEL's AppStream postgresql module so PGDG's packages aren't shadowed
sudo dnf -qy module disable postgresql

# Install Postgres 17 + contrib (needed for various Polaris features)
sudo dnf install -y postgresql17 postgresql17-server postgresql17-contrib

# Initialize PGDATA and start the service
sudo /usr/pgsql-17/bin/postgresql-17-setup initdb
sudo systemctl enable --now postgresql-17
```

PGDATA lands at `/var/lib/pgsql/17/data`. Verify the disk holding `/var/lib/pgsql` has at least 50 GB free:

```bash
df -h /var/lib/pgsql
```

If `/var` is on its own LV (the typical STIG-hardened layout) and has less than 50 GB, **stop here and grow it** before continuing. See *Growing /var on RHEL* below.

### 2. Database + user

```bash
sudo -u postgres psql <<'SQL'
CREATE USER polaris WITH PASSWORD 'change-me';
CREATE DATABASE polaris OWNER polaris;
GRANT pg_read_all_settings TO polaris;

-- pg-boss (queue runtime for monitor cadences at scale) lives in its
-- own `pgboss` schema. The polaris role needs to own it so pg-boss can
-- create its tables on first boot. Pre-creating with the right owner
-- here prevents the schema from being created later by a different role
-- (which would lock polaris out and force a fallback to cursor mode).
\c polaris
CREATE SCHEMA IF NOT EXISTS pgboss;
ALTER SCHEMA pgboss OWNER TO polaris;
GRANT ALL ON SCHEMA pgboss TO polaris;
GRANT ALL ON ALL TABLES    IN SCHEMA pgboss TO polaris;
GRANT ALL ON ALL SEQUENCES IN SCHEMA pgboss TO polaris;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA pgboss TO polaris;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON TABLES    TO polaris;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO polaris;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON FUNCTIONS TO polaris;
SQL
```

The `pg_read_all_settings` grant lets Polaris read `SHOW data_directory` so the Maintenance tab can measure the `/var` filesystem and alert before it fills.

The `pgboss` schema grants are required for pg-boss queue mode (operators with thousands of monitored assets). Without them, "permission denied for schema pgboss" appears in `journalctl -u polaris` and Polaris falls back to in-process cursor mode — fine for small/medium fleets, won't keep up at thousands. The scripted installs (`deploy/setup-rhel.sh`, `deploy/setup-ubuntu.sh`) run these grants for you; manual or remote-DB installs need to run them once. **Remote/managed PostgreSQL (RDS, Cloud SQL, Neon, etc.):** hand the `\c polaris ... ALTER DEFAULT PRIVILEGES ...` block to your DBA to run on the polaris database.

Allow the postgres directory to be traversed by the polaris OS user (needed for the same disk-space check — `statfs` on `/var/lib/pgsql/17/data` requires search permission on every ancestor directory). The PostgreSQL startup scripts reset these directories to `700` on every restart, so persist via a systemd override rather than a one-off chmod:

```bash
sudo systemctl edit postgresql-17
```

Add the following and save:

```ini
[Service]
ExecStartPost=/bin/chmod o+x /var/lib/pgsql
ExecStartPost=/bin/chmod o+x /var/lib/pgsql/17
```

Then reload and apply immediately:

```bash
sudo systemctl daemon-reload
sudo chmod o+x /var/lib/pgsql /var/lib/pgsql/17
```

Edit `/var/lib/pgsql/17/data/pg_hba.conf` and add a line for the polaris user (typically `host polaris polaris 127.0.0.1/32 scram-sha-256`), then `sudo systemctl reload postgresql-17`.

### 3. Node.js 24 (LTS)

```bash
sudo dnf module reset nodejs -y
sudo dnf module enable nodejs:24 -y
sudo dnf install -y nodejs
```

Node **22.12 is the hard floor** — `pg-boss` declares `>=22.12.0` and
`@prisma/streams-local` declares `>=22`. Node 20 reached end-of-life in April 2026
and is below that floor; installs still on it should follow
[docs/UPGRADING.md](UPGRADING.md#upgrading-node-on-an-existing-install). Node 22 is also supported (to ~April 2027) if you are
already on it.

### 4. Polaris

```bash
# Polaris install lives at /opt/polaris by convention
sudo mkdir -p /opt/polaris
sudo chown polaris:polaris /opt/polaris
# … extract release tarball into /opt/polaris …

cd /opt/polaris
npm ci --omit=dev
```

### 5. Run the install script

Since Phase 3, fresh installs land the split-role systemd layout
(`polaris.target` + `polaris-web` + `polaris-monitor@1..@N` + `polaris-discovery`
+ `polaris-migrate`) + nginx-fronted HTTPS in one command. The legacy
single-process `polaris.service` is no longer shipped.

```bash
sudo bash deploy/setup-rhel.sh --public-url https://polaris.example.com
```

What the script does, in order: installs Node + Postgres + **TimescaleDB** + Go
+ nginx (the nginx.org stable branch for HTTP/3 ≥ 1.30), creates the `polaris`
system user + DB + role, enables the `timescaledb` extension on that database
(the extension is required — the script aborts if any part of it fails), clones
the repo, builds, runs migrations, generates a
self-signed cert for the supplied hostname under `/etc/polaris-nginx/`,
installs the split-role systemd units + a `Wants=nginx` drop-in on
`polaris-web`, sets `POLARIS_PROXY_CERT_PATH` + `POLARIS_PUBLIC_URL` in
`.env`, opens TCP+UDP/443 in firewalld, and starts `polaris.target` (which
brings up nginx first via the drop-in, then `polaris-web` in HTTP-only
proxy mode on `127.0.0.1:3000`).

With SELinux enforcing, the script also labels **udp/443** `http_port_t` (RHEL 9's policy
labels it `reserved_port_t`, and nginx then refuses to load the Polaris server block over the
HTTP/3 listener) and turns on `httpd_can_network_connect` (port 3000 is `ntop_port_t`, so without
it nginx answers every request with a 502). It also installs `polkit`, which a minimal host
lacks; without it the in-app updater cannot restart the Polaris units. A host installed before
2026-10-15 that serves fine already has these, set by hand or because it runs permissive. If
one does not, fix it with:

```bash
sudo semanage port -a -t http_port_t -p udp 443
sudo setsebool -P httpd_can_network_connect 1
sudo dnf install -y polkit
sudo systemctl restart nginx
```

Options:
- `--public-url <https://hostname>` — REQUIRED (well, defaulted to
  `https://$(hostname -f)` if you skip it). The cert + nginx `server_name`
  use whatever hostname is in this URL.
- `--monitor-replicas N` — number of `polaris-monitor@N` instances to
  enable. Default 2.
- `--prometheus-ip <IP>` — the IP the nginx `/metrics-*` locations allow.
  Default `127.0.0.1`. Update later with a drop-in if Prometheus is
  off-host.

**The database password is generated per install** (`openssl rand -hex 24`)
and written only into `.env`, unless you set `POLARIS_DB_PASSWORD` in the
script's environment. It is set over psql's standard input as a SCRAM hash,
never on a command line. If you created the role by hand in step 2, the script
replaces the `change-me` password with the generated one on a fresh install
(no `.env` yet); a re-run on a working install never changes it. Installs set
up before business rule 117 used one shared default; the capacity card says
so, and `docs/UPGRADING.md` → *Rotate the database password* has the steps.

**External database (`deploy/setup-rhel-nodb.sh`, `deploy/setup-ubuntu-nodb.sh`).**
Run the script without a URL and it asks for one at a hidden prompt:

```bash
sudo bash deploy/setup-rhel-nodb.sh --public-url https://polaris.example.com
# DATABASE_URL (input hidden): postgresql://polaris:<password>@db.example.com:5432/polaris?sslmode=require
```

For an unattended install, export `POLARIS_DATABASE_URL` in a root shell (or
from your configuration-management tool's secret store) before running the
script. `--db-url` still works but puts the password in the process list for
the whole install, so the script warns when you use it.

**Re-running a setup script on an existing install** updates it, but the
script does not copy the unit files, sudoers and polkit entries or the root
helpers straight out of `/opt/polaris` — that tree is the `polaris` account's.
It hands them to the installed `polaris-update-sync --install`, which checks
the unit files and shows each changed root helper against the installed copy
and asks before installing it (business rule 117). Set `POLARIS_YES=1` to
answer yes without asking (configuration management); without a terminal and
without it, changed helpers are left as they are and listed on the
Maintenance tab.

The script ends by printing the **first sign-in**. The setup script has already written `.env`, so the first-run wizard does not run: instead Polaris, starting with no accounts, creates the administrator `admin` with a random password and keeps it in `/opt/polaris/initial-admin-password` (mode 0600, readable only by the service account and root) until you change it; the file is deleted at the next start after that (business rule 207). Browse to `https://<your-hostname>/`, sign in as `admin` with that password, and change it.
Self-signed cert in use; replace `/etc/polaris-nginx/{cert,key}.pem` with
your real cert + `systemctl reload nginx` whenever you're ready.

### Growing `/var` on RHEL

If the install template gave `/var` a small LV (8 GB is common), grow it before continuing:

```bash
# Check current sizing + free LVM space
vgs vg1
pvs
lsblk

# If `vgs` shows VFree near zero AND `lsblk` shows free space at the
# end of /dev/sda, grow the partition first
sudo parted -s /dev/sda resizepart 3 100%
sudo partprobe /dev/sda
sudo pvresize /dev/sda3

# Now grow /var (XFS or ext4 — the -r flag handles both)
sudo lvextend -r -L +20G /dev/vg1/var
df -h /var
```

If you can't grow `/var`, the alternative is to relocate PGDATA to `/opt` (which usually has ample space): stop postgres, `rsync -aHAX /var/lib/pgsql/17/ /opt/pgsql/`, set `Environment=PGDATA=/opt/pgsql/data` via a systemd drop-in, fix SELinux contexts with `sudo semanage fcontext -a -e /var/lib/pgsql /opt/pgsql && sudo restorecon -R /opt/pgsql`, then daemon-reload and start postgres.

### Recovery: postgres crashes on a full /var

If `/var` filled and postgres is now crash-looping with `PANIC: could not write to file "pg_wal/xlogtemp.NNNN": No space left on device`, **don't touch pg_wal/ manually** — that corrupts the database. Recovery only needs ~50 MB free to complete:

```bash
# Free space safely first
sudo rm /var/lib/pgsql/17/data/log/postgresql-Wed.log    # rotator overwrites next week
sudo dnf clean all
sudo journalctl --vacuum-size=50M

# Then start postgres
sudo systemctl start postgresql-17
```

Watch for `database system is ready to accept connections`. Once recovery completes, `pg_wal` segments get recycled and free a few hundred MB. Then start polaris.

---

## Ubuntu / Debian

### 1. PostgreSQL

```bash
sudo apt update
sudo apt install -y postgresql postgresql-contrib
sudo systemctl enable --now postgresql
```

PGDATA on Ubuntu is **`/var/lib/postgresql/<version>/main`** — note the version-suffix. The systemd unit name is also versioned (e.g. `postgresql@15-main.service`). Verify free space:

```bash
df -h /var/lib/postgresql
```

### 2. Database + user

```bash
sudo -u postgres psql <<'SQL'
CREATE USER polaris WITH PASSWORD 'change-me';
CREATE DATABASE polaris OWNER polaris;
GRANT pg_read_all_settings TO polaris;

-- pg-boss (queue runtime for monitor cadences at scale) lives in its
-- own `pgboss` schema. The polaris role needs to own it so pg-boss can
-- create its tables on first boot. Pre-creating with the right owner
-- here prevents the schema from being created later by a different role
-- (which would lock polaris out and force a fallback to cursor mode).
\c polaris
CREATE SCHEMA IF NOT EXISTS pgboss;
ALTER SCHEMA pgboss OWNER TO polaris;
GRANT ALL ON SCHEMA pgboss TO polaris;
GRANT ALL ON ALL TABLES    IN SCHEMA pgboss TO polaris;
GRANT ALL ON ALL SEQUENCES IN SCHEMA pgboss TO polaris;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA pgboss TO polaris;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON TABLES    TO polaris;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO polaris;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT ALL ON FUNCTIONS TO polaris;
SQL
```

The `pg_read_all_settings` grant lets Polaris read `SHOW data_directory` so the Maintenance tab can measure the `/var` filesystem and alert before it fills.

The `pgboss` schema grants are required for pg-boss queue mode (operators with thousands of monitored assets). Without them, "permission denied for schema pgboss" appears in `journalctl -u polaris` and Polaris falls back to in-process cursor mode — fine for small/medium fleets, won't keep up at thousands. The scripted installs (`deploy/setup-rhel.sh`, `deploy/setup-ubuntu.sh`) run these grants for you; manual or remote-DB installs need to run them once. **Remote/managed PostgreSQL (RDS, Cloud SQL, Neon, etc.):** hand the `\c polaris ... ALTER DEFAULT PRIVILEGES ...` block to your DBA to run on the polaris database.

Allow the postgres directory to be traversed by the polaris OS user. Persist it via a systemd override so it survives PostgreSQL restarts (replace `<version>` with your installed version, e.g. `15`):

```bash
sudo systemctl edit postgresql@<version>-main
```

Add the following and save:

```ini
[Service]
ExecStartPost=/bin/chmod o+x /var/lib/postgresql
```

Then reload and apply immediately:

```bash
sudo systemctl daemon-reload
sudo chmod o+x /var/lib/postgresql
```

Edit `/etc/postgresql/<version>/main/pg_hba.conf` to add the polaris user, then `sudo systemctl reload postgresql`.

### 3. Node.js 24 (LTS)

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
```

Node **22.12 is the hard floor** (`pg-boss` requires `>=22.12.0`). Node 20 is
end-of-life as of April 2026 — see [docs/UPGRADING.md](UPGRADING.md#upgrading-node-on-an-existing-install).

### 4. Polaris

Same as RHEL — install to `/opt/polaris`, run `npm ci --omit=dev`.

### 5. Run the install script

Since Phase 3, the Ubuntu/Debian install script lands the split-role
systemd layout + nginx-fronted HTTPS in one command (same as RHEL):

```bash
sudo bash deploy/setup-ubuntu.sh --public-url https://polaris.example.com
```

The script installs nginx stable from nginx.org's Debian/Ubuntu repo
(distro nginx is too old for HTTP/3), installs **TimescaleDB** and enables the
extension on the polaris database (required — the script aborts if any part of
it fails), generates a self-signed cert, drops
the split-role units (with a `20-postgres.conf` drop-in pointing at
Ubuntu/Debian's `postgresql.service` meta-service rather than the versioned
unit RHEL/PGDG uses — see *The PostgreSQL dependency*),
opens TCP+UDP/443 in ufw, and starts `polaris.target`. It ends by printing the
**first sign-in** — the `admin` account Polaris creates when it starts with no
accounts, its random password kept in `/opt/polaris/initial-admin-password` until
you change it (business rule 207; the RHEL section above has the detail). The
first-run wizard does not run on a scripted install.

The same `--public-url` / `--monitor-replicas` / `--prometheus-ip` flags
documented above for setup-rhel.sh apply here too.

---

## Optional: fping (ICMP batching)

Polaris uses `fping` for two things, and does both without it:

1. **The packet-loss sweep** — a short burst of ICMP echoes to every monitored
   asset each cycle, counting what comes back.
2. **The ICMP status probe** — the poll that decides whether a device is down,
   for assets whose Response Time method is ICMP.

Both work on any install with no configuration. `fping` only changes **how**
they are sent: one process per batch instead of one process per host.

| | With fping | Without it |
|---|---|---|
| Loss sweep, 2000 assets | ~4 spawns | ~2000 spawns |
| ICMP status probe, 2000 assets | one per distinct timeout (usually 2-3) | one per host |
| Sustainable sweep cadence | 60s at any fleet size | widens with the fleet |
| Loss figures and up/down verdicts | identical | identical |

The fallback is **correct, not degraded** — the numbers and the verdicts are the
same, and the status probe still sends exactly one echo per asset per cycle
either way, so down detection is unaffected. It simply
forks per host, so on a large fleet Polaris widens the sweep interval to
whatever the host can actually finish (`resolveSweepIntervalSec`) rather than
publishing sweeps faster than they drain. You get loss on a 2–3 minute cadence
instead of 60s. Nothing breaks and nothing needs configuring either way.

The setup scripts install it best-effort and never fail on it. To add it later:

```bash
# RHEL / Rocky / AlmaLinux 9 — fping lives in EPEL
sudo dnf install -y epel-release
sudo dnf install -y fping

# Ubuntu / Debian — in the standard archive
sudo apt install -y fping
```

**If your estate cannot publish EPEL**, raise the sweep interval instead of
chasing the package. `POLARIS_LOSS_SWEEP_INTERVAL_SEC=300` cuts the sweep's
process count fivefold, and the reading itself is unchanged — the ratio still
sums packets over each automation's own History window, so only how quickly it
reacts moves. fping is not in RHEL BaseOS or AppStream, so on a Satellite-managed
host with no EPEL content view this is the practical answer rather than a
workaround.

**Permissions.** The packaged binary ships with the `cap_net_raw` file
capability, so the unprivileged `polaris` service user runs it with no sudo
wiring and no setuid. If you build fping yourself, grant it that capability or
the sweep silently falls back to per-host pings:

```bash
sudo setcap cap_net_raw+ep "$(command -v fping)"
getcap "$(command -v fping)"      # → /usr/sbin/fping cap_net_raw=ep
```

**Verifying which backend is live.** Polaris probes for fping once per process
at startup and caches the answer. When it runs fping but cannot parse the
output — an old build, a refused capability — it logs
`fping produced no parseable summaries — falling back to per-host ping for this
chunk` and keeps measuring. A quiet log means the batched path is working.

---

## Optional: traceroute (path checks run from this server)

A path check can run from the **Polaris server itself** as well as from agent
hosts (Path Monitor → the check's **Sources** step → *Run from this Polaris
server*). Its traceroute uses the system tracer, tried in this order:

1. `traceroute -n` — UDP probes, no privilege needed. Installed by the Docker
   image and by the setup scripts (it is in RHEL BaseOS and the Debian/Ubuntu
   archive).
2. `tracepath -n` — part of iputils, so present wherever `ping` is. It walks
   hops one at a time and takes no per-probe settings, so it is the fallback.
3. `tracert -d` on a Windows dev install.

With none of them, server-run checks still run and chart normally; only their
traceroutes come back with no hops and a note saying the package is missing.
The setup scripts install it best-effort. To add it later:

```bash
sudo dnf install -y traceroute     # RHEL / Rocky / AlmaLinux 9
sudo apt install -y traceroute     # Ubuntu / Debian
```

Polaris looks for the tracer once per process, so restart it (or let the next
update restart it) after installing. ICMP checks from the server use the same
system `ping` the rest of Polaris uses. Server-run checks run on the **web**
role (the one that runs the schedulers), so the traffic leaves from that host.

---

## The split-role deployment (web / monitor / discovery)

Since Phase 3 this is the **default and only supported production layout**
on Linux. `deploy/setup-rhel.sh` and `deploy/setup-ubuntu.sh` install it
automatically; the legacy single-process `polaris.service` unit is no
longer shipped (a host still running one moves across via
[docs/UPGRADING.md](UPGRADING.md#upgrading-a-legacy-single-process-install)).
This section documents what the install scripts actually do, for operators
who want to understand the layout or customize it post-install.

Polaris's workload splits across processes so discovery's CPU/DB-heavy
phases can't starve the monitor workers (they don't share one Node event
loop). The split coordinates through the **pg-boss queue** (enabled at
boot via `Setting.monitor.queueMode = "pgboss"`).

The roles (chosen per-process via `POLARIS_ROLE`):

- **web** — HTTP-only on `127.0.0.1:3000` (nginx terminates TLS) + all singleton schedulers + one-shot migrations. Single instance (control plane). Owns the in-app updater.
- **monitor** — pg-boss monitor-queue consumers. Run **N replicas**; pg-boss gives each job to exactly one worker.
- **discovery** — pg-boss discovery-queue consumer.
- **dash** — the Dash wallboard listener on `127.0.0.1:3001` (`POLARIS_DASH_PORT`):
  an **unauthenticated, read-only** duplicate of the Dashboard at
  `https://<host>/dash` for NOC wallboards/kiosks, isolated in its own process
  so a bug in the unauthenticated surface can't touch sessions or write paths.
  The surface ships **disabled** — an admin enables it (and picks the
  source-IP scope: RFC1918 + loopback only, all IPs, or a custom IPv4-CIDR
  allow-list) under Server Settings → Web Server → Dash Wallboard; changes
  reach the dash process within ~10s. Requests from disallowed source IPs are
  **silently dropped** (the connection is reset, no response). It answers with
  the built-in `readonly` role's permissions; each viewer's widget layout is
  saved in their own browser (localStorage). nginx's `/dash` location proxies
  to it unconditionally, so keep the unit running even while the surface is
  disabled (disabled = the process answers 403).
- **migrate** — oneshot `prisma migrate deploy` at boot; the app services gate on its completion.

The `all` role still exists in `src/utils/role.ts` (one process runs every
capability) and is the default when `POLARIS_ROLE` is unset — that's what
`npm run dev` uses. **Production never ships `all` mode**: no `polaris.service`
unit is shipped, no `--without-split` flag exists on the setup scripts.

### systemd (RHEL/Ubuntu)

`deploy/setup-rhel.sh` + `deploy/setup-ubuntu.sh` install the units below
automatically. This is the manual equivalent for operators who want to
re-deploy from a fresh checkout:

```bash
# Copy the role units + the migrate one-shot + the grouping target.
sudo cp deploy/polaris-migrate.service deploy/polaris-web.service \
        deploy/polaris-monitor@.service deploy/polaris-discovery.service \
        deploy/polaris-dash.service \
        deploy/polaris.target /etc/systemd/system/

# The local PostgreSQL dependency is a DROP-IN, not a line in the units —
# see "The PostgreSQL dependency" below. RHEL/PGDG:
for u in polaris-web polaris-monitor@ polaris-discovery polaris-dash polaris-migrate; do
  sudo install -d -m 0755 "/etc/systemd/system/$u.service.d"
  printf '[Unit]\nAfter=postgresql-17.service\nRequires=postgresql-17.service\n' \
    | sudo tee "/etc/systemd/system/$u.service.d/20-postgres.conf" >/dev/null
done
# Ubuntu/Debian: use postgresql.service instead. External database: skip this
# block entirely.

sudo systemctl daemon-reload

# Enable the group + the monitor replicas you want (here: 2).
sudo systemctl enable polaris-monitor@1 polaris-monitor@2
sudo systemctl enable polaris-web polaris-discovery polaris-dash polaris-migrate
sudo systemctl enable --now polaris.target     # "Start Everything"
```

`systemctl start polaris.target` brings up migrate → web → monitor@1..N →
discovery; `systemctl stop polaris.target` stops the group.

### The PostgreSQL dependency

**The shipped units do not name a PostgreSQL unit.** They can't: the name is a
fact about your host, not about Polaris —

| Host | Unit name |
|---|---|
| RHEL / Rocky / Alma, PGDG packages | `postgresql-17.service` (the major is in the name) |
| Debian / Ubuntu | `postgresql.service` — the wrapper over `postgresql@17-main` |
| External database (`-nodb` installs) | *no dependency at all* |
| Patroni-managed HA | *no dependency* — Patroni starts and stops PostgreSQL |

— and **every update overwrites the main unit files verbatim**, in-app and via
`deploy/update-linux.sh` alike. A version written into a unit therefore survives
only until the next update, at which point the host can be handed a `Requires=`
for a unit it doesn't have, and the start fails.

So the dependency lives in a drop-in, which neither sync path touches:

```
/etc/systemd/system/polaris-web.service.d/20-postgres.conf
/etc/systemd/system/polaris-monitor@.service.d/20-postgres.conf
/etc/systemd/system/polaris-discovery.service.d/20-postgres.conf
/etc/systemd/system/polaris-dash.service.d/20-postgres.conf
/etc/systemd/system/polaris-migrate.service.d/20-postgres.conf
```

Each holds two lines pointing at whatever your host calls PostgreSQL:

```ini
[Unit]
After=postgresql-17.service
Requires=postgresql-17.service
```

The setup scripts write these for you with the right name filled in; the
reference copy is `deploy/dropins/20-postgres.conf.example`.

**When your database moves to a new major**, edit these five files (or re-run
the setup script) and `systemctl daemon-reload`. Nothing else in Polaris needs
to know the major — the backup path resolves `pg_dump` and `psql` from the
*server's* reported version at run time.

**Upgrading from a pre-2026-09-09 install:** your units named the dependency
inline. The first update after this change migrates it for you — both updaters
read the installed unit, write the name they find into a `20-postgres.conf`,
and only then overwrite the unit. They never touch an existing drop-in, and
they skip the migration entirely on an HA node, where `10-ha.conf` has already
redirected the dependency to `patroni.service` and a `20-` file would sort
after it and undo that. Verify with:

```bash
systemctl show -p Requires polaris-web.service | tr ' ' '\n' | grep postgres
```

### Docker

Use the shipped `docker-compose.yml` — one image, per-service `POLARIS_ROLE`, a
one-shot `migrate` service the app services gate on
(`service_completed_successfully`), and `monitor` with `deploy.replicas`.

**The database container must be a TimescaleDB image**, not plain `postgres` —
the extension is required (see *Required: TimescaleDB* below for the image tag,
the `shared_preload_libraries` server flag it needs on an existing volume, and
the one `CREATE EXTENSION` to run against the polaris database). The stack does
not ship a Postgres service of its own, so this is your call to get right.

**Secrets are not auto-generated for the compose stack.** The `deploy/setup-*`
scripts and the first-run wizard mint `SESSION_SECRET` and `POLARIS_SECRET_KEY`
for you, but neither runs here: this stack supplies `DATABASE_URL` up front, and
a set `DATABASE_URL` is exactly what tells Polaris to boot normally instead of
starting the wizard. (A single-container deployment that *does* let the wizard
run — the [single-container path](#single-container-unraid) — gets both values written into
`/app/state/.env` for free.) For compose, write them into `./state/.env` before
the first `compose up`:

```bash
mkdir -p ./state
{
  echo "DATABASE_URL=postgresql://polaris:<password>@<host>:5432/polaris"
  echo "SESSION_SECRET=$(openssl rand -base64 32)"
  echo "POLARIS_SECRET_KEY=$(openssl rand -hex 32)"
} >> ./state/.env
chmod 600 ./state/.env
```

**First sign-in.** With `DATABASE_URL` supplied the first-run wizard does not
run, so nothing creates an account for you either — Polaris does it itself: the
first time the `web` service starts with no accounts in the database it creates
the administrator `admin` with a random password and writes it to
`./state/initial-admin-password` (mode 0600). `cat` it, sign in, and change the
password; the file is deleted at the next start after the change (business
rule 207). The container log names the file but never prints the password,
unless `./state` was not writable.

`POLARIS_SECRET_KEY` encrypts the credentials Polaris uses to reach your
infrastructure — see [Secrets at rest](#secrets-at-rest) for the full list and
for what to do if you skipped it and the values are already in the clear.

**The container runs Polaris as the unprivileged `node` user (uid 1000), and
takes ownership of the state directory to do it.** `./state` is a bind mount, so
its ownership comes from your host directory rather than from the image — on the
first start after upgrading to this image the entrypoint runs
`chown -R node:node` over it (announced in the container log) and then drops
privileges for everything else, including the migration. Two consequences worth
knowing:

- Files you place in `./state` before the first start — the `.env` above, an
  `internal-root.pem`, a mounted `codesign.pfx` — end up owned by uid 1000. That
  is correct and intended; `chmod 600 ./state/.env` still applies.
- Editing `./state/.env` afterwards from your host account needs `sudo` (or add
  yourself to a group with access), because the file is no longer owned by you.

The chown only runs when the directory is not already node-owned, so it is a
first-boot cost rather than a per-restart walk of your backups. `/app` itself
stays root-owned and read-only to the process.
Without it they are stored as **plaintext**, which means plaintext in every
`pg_dump` and in any snapshot of the database volume.

**`./state` also carries the install's identity.** `./state/data/instance-id` is
a uuid written on first boot; it is how Polaris recognizes its own
active-instance heartbeat across a container recreate, and it is the reason an
image upgrade does not look like a second Polaris appearing on your database.
Keep the bind mount. If you see this in the log of a container that will not
start —

```
Refusing to start: another Polaris install holds a fresh active-instance
heartbeat on this database.
```

— then either a second Polaris really is pointed at this database (stop it), or
the stamp was left behind by a process that was killed rather than stopped, in
which case it expires on its own within 90 seconds and the next start
succeeds. `POLARIS_HA_HEARTBEAT=off` in `./state/.env` disables the guard
entirely; do that only if you accept the two-instance failure mode
([docs/HA.md](HA.md)).

**Updates are a pull, not an in-app button.** A container install checks
`ghcr.io/rogers-group-inc/polaris:latest` once a day (outbound HTTPS to
`ghcr.io`, anonymous, nothing downloaded) and shows *Update available* on the
Maintenance tab and in the sidebar when a newer build is published. Apply it
with `docker compose pull && docker compose up -d` (or **Apply Update** on
Unraid's Docker page). Set `POLARIS_UPDATE_IMAGE` in `./state/.env` if you run a
fork or pull through a mirror.

Two container-specific cautions:

- **`./state/.env` is on a bind mount, not in the image.** A `docker compose
  down -v` or a rebuilt host loses it. Back the key up somewhere else *before*
  you take the first backup — a dump you cannot decrypt is worth less than you
  think.
- **Prefer your orchestrator's secret store.** In Kubernetes or Swarm, deliver
  both values as secrets rather than a file on disk; in a managed deployment
  inject them from Azure Key Vault. Do not inline them into
  `docker-compose.yml` — it is committed, `./state/.env` is gitignored.

### Single container (Unraid)

The single-container path, typical on Unraid: one Polaris container that runs the
first-run wizard itself, beside a separate database container.

```bash
docker pull ghcr.io/rogers-group-inc/polaris:latest
```

Multi-stage image, ~940 MB, x86_64. PostgreSQL is **not** included — run a
`timescale/timescaledb:latest-pg17` container alongside it (**not** plain
`postgres:17`: Polaris requires the TimescaleDB extension, and the image must
also be started with `-c shared_preload_libraries=timescaledb`), or point at any
reachable Postgres that has the extension. Already running an older major in a
container? Changing the image tag is not an upgrade — see
[UPGRADING.md → On Docker / Unraid, where PostgreSQL is its own container](UPGRADING.md#on-docker--unraid-where-postgresql-is-its-own-container).

Expose container port `3000`. It is HTTP-only: terminate TLS in a reverse proxy
in front of the container (`docker-compose.yml` is the nginx-fronted reference
stack), and do not let that proxy add its own `Referrer-Policy` header, or
OpenStreetMap blocks every map tile — see
[Map tiles come back as "Access blocked"](#map-tiles-come-back-as-access-blocked).
All persistent state lives under `/app/state`, so a single bind mount is enough:

| Container path | Host path | Notes |
|---|---|---|
| `/app/state` | `/mnt/user/appdata/polaris` | `.env`, `.setup-complete`, `data/backups/`, `data/instance-id`, `public/uploads/` |

Keep that mount across upgrades. `data/instance-id` is how Polaris recognizes its
own active-instance heartbeat once the container is recreated under a new
container ID — without it, an upgraded container can mistake its predecessor for
a second Polaris on the same database and refuse to start for 90 seconds
([HA.md](HA.md) §5).

On first launch the container starts the setup wizard at `http://<host>:3000`
(DB host, admin account, session secret). The wizard supports self-signed
Postgres TLS via an "Allow self-signed certificate" toggle. After finalize, the
container restarts itself into the main app — with a generated
`POLARIS_SECRET_KEY` in `/app/state/.env` that encrypts stored device +
integration credentials. **Back that key up off the host:** it lives on the bind
mount, and sealed secrets cannot be recovered without it.

Two things about that first launch. The wizard has no accounts to authenticate,
so it asks for a one-time **setup token** before it will touch the host —
printed in the container's log (`docker logs <container>`) and saved as
`.setup-token` in the state directory — which means reaching port 3000 is not
enough to own the install; on an untrusted LAN, still publish the port only once
you are ready to run through it. And the app runs as the unprivileged `node`
user (uid 1000), so the entrypoint takes ownership of the bind mount on first
start: everything under your host state directory ends up owned by uid 1000, and
editing `.env` from the host afterwards needs `sudo`.

Updates: `docker pull` + restart. The in-app updater under Server Settings →
Maintenance is for the script-deployed RHEL / Ubuntu path; image-based
deployments update by pulling a new tag. Every commit to `main` builds and
publishes `:latest`, the branch name, and `:sha-<short>` to GHCR via GitHub
Actions.

### IPv6 in a container

Polaris switches IPv6 on at install only when the machine it runs on has a
routable IPv6 address; after that it is a toggle under Server Settings → Web
Server → IPv6. In a container that machine is the *container*, not the host.
Docker's and podman's default networks are IPv4-only, so a container install
starts with IPv6 off even when the host and the LAN are dual-stack.

To use IPv6, give the container network an IPv6 subnet, then switch IPv6 on in
Server Settings. Polaris does not turn it on by itself once installed.

- **Compose (`docker-compose.yml`):** uncomment the `networks:` block at the end
  of the file. It enables IPv6 on the stack's default network with a unique-local
  (`fd00::/8`) subnet, and outbound traffic is translated to the host's IPv6
  address. Then run `docker compose down && docker compose up -d`. A restart is
  not enough, because the network has to be re-created. You need Docker Engine 27
  or later, where IPv6 NAT is on by default, or podman 4 or later.
- **Single container (Unraid):** put the container on a custom network that has
  IPv6, such as `br0` with IPv6 enabled under Settings → Network Settings, so the
  container gets its own address on the LAN. The `host` network also works.
  On the default `bridge` network IPv6 stays off.

Switching IPv6 on without giving the container an IPv6 network is not enough: the
container cannot send to IPv6 devices. Polaris still discovers and shows IPv6 addresses, but it
does not poll a device that has only an IPv6 address, and the IPv6 card shows a
warning. Check from inside a container with
`docker compose exec web ip -6 addr show scope global`: if it prints an address,
the container has IPv6.

### Sizing — connections multiply

Each process opens its own Prisma + pg-boss pool, so the group needs roughly
`(monitor replicas + 2) × (DATABASE_POOL_SIZE + POLARIS_PGBOSS_POOL_SIZE)`
connections. Keep that under Postgres `max_connections` (minus headroom for
`pg_dump`, admin sessions). Lower the per-replica `DATABASE_POOL_SIZE` (10–15)
and `POLARIS_PGBOSS_POOL_SIZE` (~10) and set `POLARIS_MONITOR_REPLICAS` on the
web node so the Capacity Advisor sizes `max_connections` correctly. The
shipped setup scripts (`deploy/setup-{rhel,ubuntu}{,-nodb}.sh`) now persist
`POLARIS_MONITOR_REPLICAS` from `--monitor-replicas` into `/opt/polaris/.env`
automatically; if you later scale by `systemctl enable --now polaris-monitor@N`
or pre-fix installs are missing the var, update it by hand and restart
`polaris.target`. The web role logs a warning at boot when the var is unset
in split-role mode.
**PgBouncer** absorbs the Prisma pools (recommended for multi-monitor) but
pg-boss pools always connect to Postgres directly — budget those against the
raw `max_connections`. Per-role footprint is exposed at
`/metrics` as `polaris_db_pool_role_capacity{role}`.

---

## nginx front-end (TLS termination)

nginx terminates TLS for every Polaris install, and the setup scripts land this
layout for you (an install that predates it migrates via
[docs/UPGRADING.md](UPGRADING.md#migrating-an-existing-install-to-the-nginx-front-end)).
Polaris itself listens HTTP-only on
`127.0.0.1:3000` and exposes the cert nginx serves through the Identification
tab so Polaris Agents can pin against the same leaf nginx presents.

Why nginx fronts the app:

- One external URL for the main app **and** all the role-specific `/metrics`
  endpoints (path-routed: `/metrics`, `/metrics-monitor-1`, `/metrics-monitor-2`,
  `/metrics-discovery`) — no firewall changes per worker port, no
  bearer-in-clear on the worker ports.
- One place to manage cert rotation (a single file nginx reads, plus
  `systemctl reload nginx`).
- HTTP/3 over QUIC out-of-the-box for browser traffic.

### The in-app nginx GUI

Server Settings → Web Server shows the in-app nginx GUI: the
**HTTPS Certificate** card (read-only metadata + a **Rotate certificate**
button), an **nginx Proxy** card with the six controls (HTTPS port, HTTP/3
toggle, TLS protocols, HSTS, Prometheus allow-list), the **Dash Wallboard**
card (enable toggle + source-IP scope for the unauthenticated read-only
`/dash` surface), the **Local Login Access** card (optional source-IP
restriction on the local login form and password endpoints — off by default;
SSO sign-in is never restricted), and the **Trusted Certificate Authorities**
card (unchanged).

> **Upgrade note (Dash wallboard release):** the shipped nginx config gained
> two `/dash` location blocks (5 → 7 locations). Installs in managed mode
> pick them up automatically on the next in-app update; installs that
> hand-edited the config will (correctly) see the drift banner and need to
> re-adopt managed mode for `/dash` to route. The wallboard itself stays
> dark either way until you enable it on the Dash Wallboard card.
> **Upgrade note (floor plans and CAD drawings, rule 182):** the shipped nginx
> config gained an eleventh `location`, a regex over a Topology view's
> `…/topology/views/<id>/background` and `…/cad` uploads, lifting their body
> limit to `64m` (a floor-plan image is up to 20 MB, a DXF up to 64 MB). Until
> the config is re-rendered, a floor plan over 8 MB is refused at nginx with a
> 413; re-apply Server Settings → **Web Server**, or add that block by hand
> (copy it from `deploy/nginx/polaris.conf`) and reload nginx. A managed
> install shows the drift banner (10 locations, expected 11) until re-adopted.

> **Upgrade note (request-body limits):** the shipped nginx config gained a
> server-level `client_max_body_size 8m` plus one `location` that lifts the
> limit for the database-restore upload (7 → 8 locations), and later a second
> `location` that raises it for the firmware-image upload
> (`/api/v1/server-settings/firmware/images`, 9 → 10 locations, after the
> `/api` docs block; the app's own multer limit is the same number) — 100m at
> first, **300m since FortiGate firmware upgrades** (a FortiGate image runs to
> ~250 MB). An install whose nginx config has not been re-rendered since still
> says 100m there, and a FortiGate image over 100 MB is refused at nginx with a
> 413 before Polaris sees it; re-apply Server Settings → **Web Server**, or edit
> that location's `client_max_body_size` to `300m` by hand and reload nginx
> (the only option on a split-role host today). Before
> this, nginx
> enforced its 1 MB default on every request — **below** what Polaris's own
> handlers accept — so a branding logo over 1 MB and *any* database restore
> through the UI were rejected at the edge with a 413 whose HTML error page the
> browser surfaced as an `Unexpected token '<'` JSON error. Managed-mode
> installs pick this up on the next in-app update; installs that have **not**
> adopted managed mode do not — the in-app updater skips the render entirely in
> that case, so either adopt managed mode or add the two directives to
> `/etc/nginx/conf.d/polaris.conf` by hand. The manual `deploy/update-linux.sh`
> path syncs the shipped config regardless of managed mode, so it applies the
> change either way.
> **Upgrade note (API documentation page):** the shipped nginx config gained a
> `location = /api` block (8 → 9 locations) carrying an IP allow-list for the
> unauthenticated developer-docs page served at `/api`. Same managed-mode
> mechanics as above. The allow-list renders from the **API Documentation
> Access** card on Server Settings → API Tokens (loopback / RFC1918 /
> custom private subnets — public networks are refused), NOT from the nginx
> Proxy card, and it is defense in depth only: Polaris enforces the same
> source-IP scope itself, on every install type. Dev boxes and the Docker stack
> have no managed nginx and rely on that app-level gate alone — which is the authoritative layer everywhere, so nothing extra
> is needed there.

A yellow drift banner reads "nginx config not Polaris-managed yet" until
you click **Adopt managed mode**. Until then the controls are read-only and
Polaris will not touch your nginx config on in-app updates. If you've
hand-edited `/etc/nginx/conf.d/polaris.conf` beyond the six controls (extra
location blocks, custom headers, custom timeouts), the banner lists what
it detected — adopting will overwrite those hand-edits on the next Apply.

Click **Adopt managed mode** to unlock. From there:

- **Save & Apply** stages a rendered config to `/run/polaris-nginx-stage/`,
  validates via `nginx -t`, atomic-renames into place, and `systemctl reload
  nginx`s. The wrapper rolls back to the most recent `.bak` if `nginx -t`
  fails. The root steps run in `polaris-nginx-apply@<step>.service`, which
  the scoped polkit rule lets the `polaris` account start. If Save & Apply
  says to approve the held root helpers, run
  `sudo /usr/local/sbin/polaris-update-sync --apply-helpers`.
- **Rotate certificate** orchestrates the dual-pin workflow: upload cert+key
  → stage the new pin on every active agent via `/agents/cert-pins/bulk-add`
  (so they accept both old + new) → swap the cert file + reload nginx →
  retire the old pin via `/agents/cert-pins/bulk-remove`. Zero-downtime if
  all agents are online during the staging step.

**Firewall reminder.** Changing the HTTPS port via the GUI requires you to
manually open `<new>/tcp` + `<new>/udp` in firewalld — Polaris will not
modify firewall rules from the UI (lockout footgun). The GUI banner after
Apply reminds you to do this.

### Verifying

```bash
ss -ltnp | grep ':443'       # nginx TCP listener
ss -lunp | grep ':443'       # nginx UDP listener (HTTP/3)
ss -ltnp | grep ':3000'      # Polaris bound to 127.0.0.1 only

curl -sI https://polaris.example.com/ | grep -i alt-svc
# expects: alt-svc: h3=":443"; ma=86400

METRICS_TOKEN=$(grep ^METRICS_TOKEN /opt/polaris/.env | cut -d= -f2-)
curl -sH "Authorization: Bearer $METRICS_TOKEN" https://polaris.example.com/metrics-monitor-1 \
  | grep -c '^polaris_monitor_work_total'
# expects a positive count
```

### Operational notes

- **Cert rotation requires the dual-pin window.** With
  [automatic renewal](#automatic-certificate-renewal) on, Polaris runs that
  window itself; what follows is the manual path. Existing agents pin the
  current leaf cert's SHA-256. Before rolling nginx's cert, stage the new
  leaf's fingerprint via Server Settings → Maintenance → "Cert pin rotation"
  → bulk-add. Once every agent has applied the staged pin (visible in the
  Agents tab), roll the cert in nginx, then bulk-remove the old pin.
- **Operator customization belongs in drop-ins, not the main config files.**
  The in-app updater (Server Settings → Maintenance → Apply Update) syncs
  `deploy/nginx/polaris.conf` into `/etc/nginx/conf.d/polaris.conf` on every
  update (cmp-only, no-op when unchanged) — direct edits there get clobbered.
  Use `/etc/nginx/conf.d/polaris-local.conf` or a per-server-block drop-in.
  Same convention for systemd: edit `<unit>.service.d/*.conf`, not the unit file itself.
- **HTTP/3 / QUIC may be blocked by corporate firewalls or IDS**. Clients
  transparently fall back to TCP/HTTP-2 in that case (worst case: no HTTP/3
  benefit, not a broken site). Confirm with network ops that UDP/443 isn't
  blocked between your operator workstations and the prod box.
- **The Polaris Agent stays on TCP/HTTP-2.** Go's stdlib `net/http` doesn't
  speak HTTP/3 — agent traffic (heartbeat, samples, enroll, config) uses
  the TCP listener, which carries the same cert and same auth. HTTP/3
  benefits only browser traffic.

### Automatic certificate renewal

Server Settings → Web Server → **Automatic renewal** keeps the certificate nginx
serves current, and moves every Polaris Agent's pin with it (business rule 222).
A new certificate's pin is staged on every agent first. The certificate goes
live at the **Rollover Threshold** (default 7 days before the old one expires),
and the old pin is retired when the old certificate expires. Two sources:

- **Watched folder.** Something else obtains the certificate (a load balancer
  that renews over ACME, or your PKI's automation) and drops `cert.pem` and
  `key.pem` (PEM; the key unencrypted) into the import folder. Polaris picks
  the pair up within five minutes. A pair that fails a check is kept as
  `rejected-<time>-cert.pem` (its key is deleted) and logged as an Event.
  Polaris writes `status.json` into the same folder for the delivering script:
  phase, rollover time and agent pin uptake, never a secret.
- **ACME.** Polaris orders the certificate itself, at the **Renewal
  Threshold** (default 14 days before expiry), from Let's Encrypt or any ACME
  CA (a custom directory URL, optionally with external account binding).

| Install | Import folder |
|---|---|
| RHEL / Ubuntu (systemd) | `/opt/polaris/data/cert-import`, created on first use, owner `polaris`, mode `0770` |
| Docker compose | `./state/data/cert-import` on the host |
| HA (two nodes) | each node's own `/opt/polaris/data/cert-import`. Deliver to every node: the first one to see the pair takes it, and the copy on the other node is removed as already known. Every node then installs the certificate itself. |

Automatic renewal needs nginx in front of Polaris (`POLARIS_PROXY_CERT_PATH`
set), so the [single container](#single-container-unraid) cannot use it:
renew in the reverse proxy you put in front of that container instead.

**ACME over HTTP-01** is for names this server answers on the internet. The
CA always connects to **port 80**. While HTTP-01 is selected, Polaris adds a
plain-HTTP server block for the certificate's names to its nginx config. That
block hands `/.well-known/acme-challenge/` to Polaris and redirects everything
else to HTTPS. It is removed again when you switch HTTP-01 off. Each HA node
updates its own nginx within five minutes. If nginx has not been adopted into
managed mode yet, the card says so and Polaris leaves the config alone. If a
router forwards port 80 to another port on this server, set that port as the
HTTP-01 port. Polaris never opens a firewall port, so open port 80 (or the
forwarded one) yourself:

```bash
sudo firewall-cmd --permanent --add-service=http && sudo firewall-cmd --reload   # RHEL
sudo ufw allow 80/tcp                                                              # Ubuntu
```

On the compose stack the block ships as `deploy/nginx/polaris-acme-http.conf`,
and `docker-compose.yml` publishes `80:80`.

**ACME over DNS-01** works for internal names and wildcards, and needs no
inbound port. Polaris writes the `_acme-challenge` TXT record through
**Cloudflare**, **Azure DNS** or **Route 53** (plain HTTPS), or through your
own DNS server over **RFC 2136** with a TSIG key. RFC 2136 runs `nsupdate`,
which the setup scripts install (`bind-utils` on RHEL, `bind9-dnsutils` on
Ubuntu and in the image). On an older install, add the package yourself, or the
card reports that provider unavailable. If your public DNS host has no API
(Namecheap, a registrar's DNS), set a **challenge alias domain** hosted on one
of those providers. Then create the CNAME the card shows for each name, once.
**ACME DNS lookups** chooses the resolvers Polaris uses to check that the
record is visible: public resolvers first, then this server's (the default),
this server's only, or up to four addresses of your own. That setting governs
ACME's checks only, not any other DNS lookup Polaris makes.

The DNS provider's secret and the ACME account and certificate keys are stored
sealed with `POLARIS_SECRET_KEY` (see [Secrets at rest](#secrets-at-rest)).
Give the DNS credential rights to the one zone, and to TXT records where the
provider allows it.

A manual **Rotate certificate** upload still works. It asks first, then switches
automatic renewal off, so a later renewal cannot replace the certificate you
uploaded.

---

## Required: TimescaleDB

Polaris's monitoring data lives in thirty-six sample tables: ten source tables (`asset_monitor_samples`, `asset_telemetry_samples`, `asset_hardware_sensor_samples`, `asset_interface_samples`, `asset_storage_samples`, `asset_ipsec_tunnel_samples`, `asset_perf_sla_samples`, `asset_path_check_samples`, `asset_process_samples`, `asset_ap_radio_samples`) that hold raw per-cadence samples, twenty `*_hourly` / `*_daily` rollup tables produced by the tiered-retention rollup job (one hourly + one daily companion per source), and six detail-only standalone tables with no rollups (`asset_custom_widget_samples`, `asset_state_samples`, `asset_entity_samples`, `asset_process_log_samples`, `asset_service_log_samples`, `asset_path_check_traceroutes`). All are append-only / upsert-only time-series. Plain Postgres handles them fine at small scale, but once the combined size crosses ~1 GB the daily retention prune starts seq-scanning hundreds of millions of rows, contending with normal write load. **TimescaleDB** (an official Postgres extension) converts all of them to hypertables with chunk-based partitioning and native compression:

- Daily prune becomes `DROP CHUNK` (instant, no seq-scan, no lock contention)
- Compressed chunks take ~10–30× less disk. Raw sample tables are cut into one-day chunks and compressed once a day old (two days for interfaces, storage and IPsec), and the hourly / daily rollups after seven days. `TIMESCALE_COMPRESS_AFTER_DAYS` overrides the window (see `.env.example`)
- Read queries are unchanged — Polaris uses ordinary SQL, Timescale handles transparency

**The setup scripts do all of this for you.** `deploy/setup-rhel.sh` and `deploy/setup-ubuntu.sh` install `timescaledb-2-postgresql-17`, run `timescaledb-tune`, restart PostgreSQL and `CREATE EXTENSION timescaledb` on the polaris database, and they **fail the install** if any of it doesn't work rather than leaving you with a database that can never become hypertables. The steps below are for an install that predates this (2026-09-11), for the `-nodb` external-database path, and for Docker.

`CREATE EXTENSION` needs **superuser**, which the unprivileged `polaris` service account deliberately is not — so the app can never create the extension itself. It only detects what the install created, and logs at **error** level on every boot where it is missing.

Polaris **detects the extension at boot**. If present, the boot-time migration converts all thirty-six tables to hypertables on the next startup (source tables partitioned by `timestamp`; rollup tables by `bucketStart`) and adds the compression policy. If absent, Polaris keeps running on plain-Postgres prune — it is degraded, not dead: retention deletes row by row instead of dropping chunks, nothing is compressed, the database grows well past what the Capacity Advisor's forecast predicts, and the restore procedure's `timescaledb_pre_restore()` / `post_restore()` gates have nothing to gate. The Maintenance tab raises `timescale_recommended` whenever the extension is absent — at *watch* severity on a small install and *warning* (amber on the card) once sample tables pass 1 GB.

On an existing install, add the extension **before** the first restart that follows, so the conversion happens once, in a window you chose.

### RHEL / Rocky / AlmaLinux 9

```bash
sudo tee /etc/yum.repos.d/timescale_timescaledb.repo <<'EOF'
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
EOF

sudo dnf install -y timescaledb-2-postgresql-17
sudo timescaledb-tune --pg-config=/usr/pgsql-17/bin/pg_config --quiet --yes
sudo systemctl restart postgresql-17
sudo -u postgres psql -d polaris -c "CREATE EXTENSION IF NOT EXISTS timescaledb;"
```

`timescaledb-tune` updates `shared_preload_libraries` in `postgresql.conf` along with a few memory parameters. The Postgres restart picks the change up. Re-running it is safe.

### Ubuntu / Debian

```bash
sudo apt install -y postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
echo "deb https://packagecloud.io/timescale/timescaledb/ubuntu/ $(lsb_release -c -s) main" \
  | sudo tee /etc/apt/sources.list.d/timescaledb.list
wget --quiet -O - https://packagecloud.io/timescale/timescaledb/gpgkey | sudo apt-key add -
sudo apt update
sudo apt install -y timescaledb-2-postgresql-17
sudo timescaledb-tune --quiet --yes
sudo systemctl restart postgresql
sudo -u postgres psql -d polaris -c "CREATE EXTENSION IF NOT EXISTS timescaledb;"
```

### Docker / docker-compose

Use the official Timescale image instead of vanilla Postgres in your compose file:

```yaml
services:
  postgres:
    image: timescale/timescaledb:latest-pg17   # was: postgres:17
    # REQUIRED when swapping the image on an EXISTING volume. The TimescaleDB
    # entrypoint only writes shared_preload_libraries into postgresql.conf
    # during initdb, and initdb does not re-run on an already-initialized data
    # directory. Without this the container starts and CREATE EXTENSION appears
    # to succeed, then everything touching a hypertable fails with
    # `could not access file "$libdir/timescaledb"`. As a server flag it applies
    # to fresh and existing volumes alike.
    command:
      - postgres
      - -c
      - shared_preload_libraries=timescaledb
      - -c
      - timescaledb.telemetry_level=off
    volumes:
      - polaris-pgdata:/var/lib/postgresql/data
    environment:
      POSTGRES_USER: polaris
      POSTGRES_PASSWORD: change-me
      POSTGRES_DB: polaris
```

Match the PostgreSQL major version your volume already holds (`latest-pg17` for a PG 15 data directory). Existing data is preserved across the image swap. After bringing the new container up, confirm the library actually loaded, then enable the extension once:

```bash
docker exec -it <postgres-container> psql -U polaris -d polaris \
  -c "SHOW shared_preload_libraries;"            # must list timescaledb
docker exec -it <postgres-container> psql -U polaris -d polaris \
  -c "CREATE EXTENSION IF NOT EXISTS timescaledb;"
```

Polaris converts its own sample and rollup tables to hypertables on the next boot (`create_hypertable(..., migrate_data => TRUE)`, so existing rows carry over) and attaches the compression policies. Verify:

```bash
docker exec -it <postgres-container> psql -U polaris -d polaris \
  -c "SELECT count(*) FROM timescaledb_information.hypertables;"
```

### Managed / remote Postgres

If your Postgres is on a hosted service (RDS, Aurora, Cloud SQL, Azure Postgres, Crunchy, etc.), TimescaleDB availability varies:

| Service | TimescaleDB |
|---|---|
| AWS RDS for Postgres | **No** |
| AWS Aurora | **No** |
| Azure Postgres Flexible Server | Yes (opt-in) |
| Google Cloud SQL | **No** |
| Crunchy Bridge | Yes |
| Timescale Cloud | Yes (native) |
| Self-managed cloud (EC2 / Compute Engine / etc.) | Yes — install via the OS-native steps above |

If your service doesn't support TimescaleDB, Polaris stays on plain-Postgres prune and the Maintenance tab will continue to surface the recommendation as the sample tables grow. At that point, the right answers are: tighten retention, reduce monitored asset count, or migrate to a Postgres host that supports the extension.

---

## What the runtime does to keep this working

After install, Polaris monitors disk space on every filesystem it (and PostgreSQL, when co-located) writes to:

- **At boot**: `runStartupDiskCheck` logs a clear "X volume has Y MB free" line at info/warn/error per volume. Catches the "polaris flapping because /var is full" case before the operator has to dig through Prisma errors.
- **Every 10 minutes**: the `capacityWatch` job re-runs the snapshot and emits an Event whenever severity transitions (ok ↔ watch ↔ amber ↔ red) — `capacity.severity_recovered` on a landing back at ok, `capacity.severity_changed` on every other move. A change is recorded only once every check for the **alert hold** agrees (default 30 minutes, either direction; set it on the trigger step of a capacity automation in Automations, 0 alerts on the first reading), so a short spike never alerts. The job is the only thing that records these Events; opening the Maintenance tab grades capacity for display only. Events flow through the configured syslog/SFTP archival pipeline so you get the alert even when the UI is unreachable.
- **Server Settings → Maintenance**: live volume bars + per-reason advisory cards. Severity tiering is **watch** at 20–30% free, **amber** at 10–20%, **red** below 10%.

The watch tier is the new "you have weeks, not minutes" warning. Don't ignore it.

---

## Backups — set this up on day one

Polaris can take a full logical backup of its own database, but **nothing takes one for you until you say so.** Decide which of these two you are doing before you go live:

**Option A — an existing enterprise backup product already covers this PostgreSQL instance.** Nothing to configure in Polaris. Confirm with whoever owns that product that this database is in scope, and read the *Restoring* section below anyway: a Polaris database with TimescaleDB installed needs a specific restore procedure, and a generic `psql < dump.sql` will not do it correctly.

**Option B — let Polaris schedule its own backups.** Open **Server Settings → Maintenance → Scheduled Backups**:

| Field | What it does |
| --- | --- |
| **Enable scheduled backups** | Off by default. Nothing runs until you tick this. |
| **Every (hours)** | 1 to 168. The first backup runs immediately when you enable it, not one interval later. |
| **At UTC hour** | Optional. Pins runs to a maintenance window. If the host is down through that hour, the backup runs at the next opportunity rather than skipping the day. |
| **Keep last** | How many *scheduled* backups to retain on disk. Manual and pre-update backups are never pruned by this. |
| **Encryption passphrase** | Optional but recommended — see the warning below. Same strength floor as a manual backup (12+ characters, 4+ distinct). |
| **Off-host copy directory** | An absolute path to a mounted share. Each finished backup is copied there. **Set this.** Without it, every backup lives on the same host as the database it protects, and one host loss takes both. |

Failures are visible three ways: a red `lastError` on the card, a `server.backup.scheduled_failed` Event (which rides your syslog/SFTP archival), and a `journalctl -t polaris` line. A failed off-host copy is reported separately as a warning and does not fail the backup itself.

### Encrypt your backups

A backup is a complete copy of the database. If `POLARIS_SECRET_KEY` is set (see *Secrets at rest* below), device and integration credentials inside it are already encrypted — but everything else, including password hashes and your whole IP-space inventory, is not. Use a passphrase, and store it somewhere other than the Polaris host.

**If you enable address-book directory sync** (Integrations → an Entra ID or Active Directory integration → **Directory**), this matters more than it otherwise would: that feature writes every matching person in your directory into the Polaris database — name, email address, job title, department and phone number — so each backup, and each off-host copy of one, then contains a copy of your employee roster. It is off by default. Treat enabling it as a decision for whoever owns your directory and your data-retention policy, not just for whoever administers Polaris.

### Restoring

Restore through **Server Settings → Maintenance → Restore** rather than by hand. On a TimescaleDB install, Polaris wraps the restore in the procedure Timescale requires:

```
SELECT timescaledb_pre_restore();   -- separate session
<the dump>
SELECT timescaledb_post_restore();  -- separate session, always runs
```

Skipping that pair restores hypertable metadata in the wrong order, and the restore either aborts or leaves you with hypertables whose chunks are invisible. If you must restore outside the app, run those two statements yourself, in their own `psql` invocations, on either side of the dump.

Two more things worth knowing before you need them:

- **Version match.** Restore a backup into the same Polaris version that produced it where possible. The Restore card reads the version out of the filename and warns on a mismatch; a schema that has moved on since the dump can fail the restore.
- **Practise it.** Restore a backup into a scratch database at least once, before you are doing it under pressure. `tests/integration/backupRestore.test.ts` does exactly this round trip and runs anywhere `pg_dump` and `psql` are on `PATH`.

---

## Secrets at rest

Polaris stores the credentials it uses to reach your infrastructure in its own database: SNMP communities, WinRM and SSH passwords and private keys, the bearer token, or the username and password, on an HTTP credential, FortiManager and FortiGate API tokens, the Entra and Azure Arc client secrets, the AD bind password, vCenter credentials, the Unraid and TrueNAS SCALE API keys, the Proxmox VE API token secret, the Cohesity API key or password, the Pure Storage API token or Pure1 private key and its passphrase, a Generic API integration's token, password or OAuth client secret (its extra headers are stored as typed), an AI Assistant integration's API key, an ArcGIS integration's API key, OAuth app client secret or password, and delivery-channel secrets (SMTP password, M365 client secret, Slack/Teams webhook URLs, the Web Push private key).

`POLARIS_SECRET_KEY` in `/opt/polaris/.env` encrypts those values (AES-256-GCM, per-value). The first-run wizard and every `deploy/setup-*` script generate one automatically, so a fresh install is already covered — and re-running a setup script over an existing `.env` appends a key if one is missing. The exception is **Docker**, where no wizard or setup script runs: you supply the key yourself (see [Docker](#docker)). Verify with:

```bash
grep -c '^POLARIS_SECRET_KEY=' /opt/polaris/.env    # expect 1
```

**If it is missing** — an install that predates this feature, or a hand-written `.env` — those values are stored as **plaintext**, which means plaintext in every `pg_dump`, volume snapshot and read replica. Server Settings → Maintenance shows a watch-severity `secrets_key_unset` advisory while that is the case. To fix it:

```bash
printf '\nPOLARIS_SECRET_KEY=%s\n' "$(openssl rand -hex 32)" >> /opt/polaris/.env
sudo systemctl restart polaris.target
```

On the next boot Polaris encrypts the existing rows in place (the `backfillSecretEncryption` job) and writes one `server.secrets.encrypted_at_rest` Event with the counts. No downtime beyond the restart, and nothing needs re-entering.

> **Back the key up somewhere other than this host.** Sealed secrets cannot be recovered without it. If you restore a Polaris backup onto a host with a *different* key, the app works and your users can still log in — but every device credential, integration secret and delivery-channel secret has to be re-entered, because Polaris cannot decrypt them. Keep the key with your other break-glass material, alongside the backup passphrase.
>
> In a managed deployment, inject the key from Azure Key Vault the same way you deliver `SESSION_SECRET`, rather than leaving it in a file on the host.

Rotating the key is not a supported in-place operation: there is no re-encrypt-with-new-key pass, so a rotation means re-entering the secrets. Treat it as a one-time value.

---

## Capacity tuning — use the Capacity Advisor

After Polaris has been running long enough to populate the monitor-work duration histogram (~5–15 minutes on a populated fleet, up to 24 hours on a fresh install), open **Server Settings → Maintenance → Capacity Advisor**. The card derives recommended values for connection pool sizes, monitor worker counts, queue mode (cursor ↔ pg-boss), and PostgreSQL `max_connections` / tuning settings from your observed workload (monitored asset count, monitored interface count, per-class FortiGate count, per-cadence p90 pass duration, observed peak connection count, host RAM).

How it works in practice:

1. Tick the rows you want to apply. Each row shows current vs recommended; rows already at-or-above recommendation render with an OK pill and a disabled checkbox.
2. Click **Stage selected**. Polaris writes the chosen env-driven values to `.env` and (for the queue-mode lever) updates `Setting.monitor.queueMode`. **Restart Polaris** to pick up the changes.
3. Advisory-only rows (PostgreSQL `max_connections`, `shared_buffers`, `effective_cache_size`, `work_mem`, `random_page_cost`) are display-only because Polaris can't edit `postgresql.conf`. Edit it and restart PostgreSQL to apply.

Separately, the **Database card** shows a `track_io_timing_off` watch when the database is larger than host RAM and PostgreSQL's `track_io_timing` is off. Enabling `track_io_timing = on` (a **reload** — `SELECT pg_reload_conf();` or `systemctl reload postgresql`, no restart) is what lets Polaris measure real disk-read wait and decide whether more RAM would actually help (the `db_io_pressure` reason); overhead is negligible on modern hardware (verify with `pg_test_timing`).

The env vars surfaced by the advisor have safe defaults out of the box, so a fresh install starts at sensible values:

```
DATABASE_POOL_SIZE=25
POLARIS_PGBOSS_POOL_SIZE=20
POLARIS_MONITOR_PROBE_WORKERS=24
POLARIS_MONITOR_FAST_WORKERS=24
POLARIS_MONITOR_HEAVY_WORKERS=24
POLARIS_MONITOR_FLOATING_WORKERS=32
POLARIS_PROBE_CONCURRENCY=16   # cursor mode only
POLARIS_HEAVY_CONCURRENCY=8    # cursor mode only
```

For headless installs (no UI access) the same env vars can be set by hand. The defaults above cover up to ~500 monitored assets in cursor mode; past that, flip to pg-boss (`Setting.monitor.queueMode = "pgboss"`) and let the advisor scale worker counts as the fleet grows.

Each process that runs queue workers also holds one LISTEN connection outside its pg-boss pool, so its workers wake the moment a job is queued instead of polling the database every second or two. Set `POLARIS_PGBOSS_LISTEN_NOTIFY=false` only when the direct URL pg-boss uses is in fact a transaction pooler.

`max_connections` on the PostgreSQL side should sit at roughly `(prismaPool + pgbossPool + 1) / 0.65` rounded up to a multiple of 50, leaving ~35% headroom for non-Polaris consumers (psql sessions, backups, replication, monitoring agents). The advisor surfaces the exact recommendation alongside the pool sizes.

---

## Optional: High availability (active/standby, two datacenters)

A second host in another datacenter that takes over automatically when the
first is lost, behind one public name. PostgreSQL is managed by **Patroni**
with a three-member **etcd** (the two database nodes plus a small witness);
replication is asynchronous streaming, so the recovery point is the
replication lag and the recovery time is roughly 1.5 to 3 minutes.

The application follows its database: `polaris-ha-role` starts
`polaris.target` only where the local PostgreSQL is the Patroni primary, and
stops it everywhere else. That is not a preference — Polaris has no leader
election, so two live web roles would poll every device twice and duplicate
every alert. Four independent layers make a second instance impossible, and
`GET /health/ready` (200 only on a writable primary) is what takes a demoted
node out of your load balancer.

Two things about this deployment surprise people, so they are worth knowing
before you plan it:

- **The standby must serve the identical nginx certificate.** Every enrolled
  agent pins that exact leaf by SHA-256 and does not validate a chain, so a
  different certificate — even a valid one from the same CA — is refused by the
  whole fleet. The file sync copies it for exactly this reason.
- **`.env` must be identical too.** `POLARIS_SECRET_KEY` decrypts every stored
  credential and `SESSION_SECRET` signs every cookie; a mismatch blanks the
  first and invalidates the second, silently.

Tooling lives in `deploy/ha/` (etcd and Patroni templates, the certificate
authority, the reconciler, the systemd drop-ins, `setup-rhel-ha.sh`).

**Read [docs/HA.md](HA.md) before starting.** It covers the witness-placement
trade-off, the network and hardware requirements, exactly what a failover
loses, the split-brain proof, the build walkthrough, the update procedure, the
rollback out of Patroni, and the drills.

---

## Optional: installed-software inventory (Intune / Azure Arc)

The asset **Software** tab is filled by the Polaris Agent with no setup. Two integrations can
fill it for hosts without an agent; both are off by default, and only Arc needs a new grant.

- **Entra ID / Intune** — tick *Read installed software (Intune detected apps)* on the
  integration. It reads Graph's `detectedApps` per managed device, which the
  `DeviceManagementManagedDevices.Read.All` application permission the Intune device read already
  holds covers — **no new permission**. Intune lists unmanaged apps only on corporate-owned devices.
- **Azure Arc** — needs **Azure Change Tracking & Inventory** already enabled for the machines,
  sending to a Log Analytics workspace. Assign the integration's service principal the built-in
  **Log Analytics Reader** role on **each** workspace (an Azure RBAC role assignment, on top of the
  Reader role discovery already uses), then tick *Read installed software from Change Tracking*
  and list the workspaces' **Workspace ID** GUIDs (Overview page, not the resource ID; up to 20).
  Polaris calls `https://api.loganalytics.io` for it, so a proxy or firewall allow-list needs that
  host as well as `management.azure.com`. An uninstalled program can stay listed for up to three
  days.

---

## Optional: Prometheus + Grafana

Polaris exposes a Prometheus scrape endpoint at `GET /metrics` covering every `polaris_*` metric defined in `src/metrics.ts` — monitor pass and per-cadence work duration, probe latency by transport, FMG dual-lane worker saturation, DB pool / capacity severity / dead-tuple ratios, discovery duration and per-phase histograms, sample-write and rollup durations, HTTP request latency, and per-job durations. Default Node.js process metrics (event-loop lag, RSS, heap, CPU) are also emitted unprefixed so the standard Node.js Grafana dashboards work without modification.

**Bearer token.** The first-run setup wizard auto-generates a `METRICS_TOKEN` and writes it to `.env`. Clearing it surfaces a `metrics_token_unset` watch reason on the Maintenance tab (the endpoint leaks fleet recon data if unauthenticated). Prometheus needs a matching `Authorization: Bearer <token>` header; a minimal scrape config:

```yaml
scrape_configs:
  - job_name: polaris
    metrics_path: /metrics
    static_configs:
      - targets: ['polaris.example.com:3000']
    bearer_token: '<value of METRICS_TOKEN from .env>'
```

**Grafana dashboard.** A pre-built dashboard lives at `docs/grafana/polaris-monitoring-dashboard.json` with the import flow + per-row reading guide in `docs/grafana/README.md`. In Grafana → **Dashboards → New → Import** → upload the JSON → pick your Prometheus datasource for the `DS_PROMETHEUS` variable.

**Postgres-side visibility (separate).** The Polaris dashboard is the *app's* view of the database (pool in-use, dead-tuple ratio on sample tables, projected steady-state size). For true Postgres internals (connections, locks, WAL, replication lag, slow queries, per-table bloat across the whole DB) deploy [`postgres_exporter`](https://github.com/prometheus-community/postgres_exporter) on the prod box and import a community Grafana dashboard like ID 9628 or 12485 alongside.

---

## Optional: Polaris Agent

The Polaris Agent is a small Go binary you can install on Linux / macOS / Windows hosts that pushes monitoring samples back to Polaris over HTTPS. Useful for hosts behind NAT, hosts without a working SNMP/WinRM probe surface, and Windows / Linux endpoints generally. The feature is **optional** — Polaris monitors plenty of devices without it via the existing REST API / SNMP / WinRM / SSH / ICMP transports.

### Build the binaries

**The default path:** the install scripts in this guide (`deploy/setup-{rhel,ubuntu}.sh` and their `-nodb` variants) provision Go 1.26+ alongside Node 24, so a freshly-installed Polaris server is ready to produce agent binaries on demand. From the web UI:

1. Sign in as admin
2. Integrations → **Agents** tab → **Polaris Agent** card → **Build agent binaries (vX.Y.Z)**
3. Watch the progress strip; all six platforms reach ✓ within ~90 s on a 2-vCPU host

The button is hidden + replaced by a yellow notice ("install Go 1.26+ and reload") when Go isn't on the server's PATH. The card also shows a per-platform inventory grid and surfaces a drift hint when `agent/VERSION` has moved past `manifest.json` (the auto-build job fires this build for you on the next boot if you don't click it sooner).

**Build queueing + cancellation:** A second click while a build is running enqueues (FIFO depth 3); the 4th simultaneous click gets a "queue full" 409. Each build's row carries a × button that cancels (SIGTERM with SIGKILL 5s grace for the active build; splice-from-queue for queued ones). The on-disk manifest only updates after all six platforms succeed, so a cancelled build leaves no operator-visible artifact.

**Auto-build:** Polaris fires Build automatically 60 s after every boot when `agent/VERSION` has moved past the on-disk manifest. Disable via the toggle on the same card when shop policy requires human-initiated builds. The auto-build is gated on Go being installed (logs a warning Event if not), an existing manifest (operator must have built at least once — fresh installs don't get surprised), and the kill-switch Setting.

**Per-version cleanup:** After every successful build Polaris auto-prunes old version directories. The prune helper NEVER removes the manifest's currentVersion, NEVER removes versions in use by a live agent (so rollback works), and ALWAYS keeps the most recent N (env `POLARIS_AGENT_KEEP_VERSIONS`, default 3). The "Clean up old binaries" button on the card fires the same helper manually.

### Build the binaries (fallback: build on a separate host)

When Polaris itself runs on a host that can't have Go installed (strict supply chain, air-gapped CI, etc.), build on a separate host and copy the artifacts in:

```sh
# On any host with Go 1.26+ installed
cd /path/to/polaris/agent
go mod tidy
make all                        # → dist/<version>/polaris-agent-*
```

```sh
# On the Polaris host
sudo mkdir -p /opt/polaris/data/agents/<version>
sudo cp dist/<version>/* /opt/polaris/data/agents/<version>/
sudo tee /opt/polaris/data/agents/manifest.json <<'EOF'
{
  "currentVersion": "<version>",
  "minimumCompatible": "<version>",
  "binaries": {
    "linux-amd64":   "polaris-agent-linux-amd64",
    "linux-arm64":   "polaris-agent-linux-arm64",
    "darwin-amd64":  "polaris-agent-darwin-amd64",
    "darwin-arm64":  "polaris-agent-darwin-arm64",
    "windows-amd64": "polaris-agent-windows-amd64.exe",
    "windows-arm64": "polaris-agent-windows-arm64.exe"
  }
}
EOF
sudo chown -R polaris:polaris /opt/polaris/data/agents
```

Docker / Unraid users: the container's state directory is `/app/state`. Bind-mount or `docker cp` the same layout into `/app/state/data/agents/`.

When `manifest.json` is missing, the install flow surfaces a clear error: *"No agent binaries available — drop a manifest.json + binaries under `<state>/data/agents/<version>/` and retry"*. So you can deploy Polaris first and add the binaries later when you actually want to use the feature.

### Set POLARIS_PUBLIC_URL

The agent.conf file written to each installed agent embeds the URL the agent will call back to. For any single-box install where Polaris is reachable from the agent host at its public DNS name, set this in `.env`:

```ini
POLARIS_PUBLIC_URL=https://polaris.example.com:3000
```

Without it the agent receives `https://localhost:<PORT>` which only works for testing on the same host.

For reverse-proxy / TLS-termination-upstream topologies (nginx, Caddy, ALB), `POLARIS_PUBLIC_URL` must be the **proxy's** public URL — the agent's pinned cert is the proxy's cert, not the upstream's.

It also decides whether **alert emails carry a one-click Acknowledge link** and an Open-device button: both are absolute URLs, so without it the email is delivered without them (web push still acknowledges — it falls back to a relative URL the service worker resolves against its own origin). Separately, and whatever this is set to, the **all-clear never carries an Acknowledge link** — an email announcing that the alert is over is about an alert Polaris has already cleared, so there is nothing left to acknowledge.

`POLARIS_PUBLIC_URL` is **also required for OIDC SSO** — Polaris derives the OIDC redirect URI from it (`${POLARIS_PUBLIC_URL}/api/v1/auth/oidc/callback`). OIDC login refuses with a clear error if it's unset.

## Optional: Code signing for agent Windows binaries (internal CA)

Freshly compiled, unsigned Go executables are a textbook match for Microsoft Defender's ML heuristics — and because every in-app agent build produces a new file hash, per-file reputation resets on every rebuild. Signing the two Windows agent binaries (`polaris-agent-windows-{amd64,arm64}.exe`) with your **organization's internal CA** lets you allow them by *publisher* once, instead of re-earning trust per hash. When configured, signing runs automatically as a post-build step of every in-app agent build.

**What this does and doesn't buy you.** An internal CA is unknown to Microsoft, so it contributes nothing to SmartScreen reputation. What it gives you is a *deterministic* allow on machines you manage — via a Defender for Endpoint certificate indicator or an App Control for Business publisher rule — rather than waiting on a cloud reputation service. On any host that does **not** trust your internal root (non-domain-joined, contractor, DMZ, not-yet-onboarded), the signature reads as **untrusted**, which can present worse than an unsigned binary. If you need public trust instead, that requires a publicly trusted CA (Azure Artifact Signing, or an OV certificate from a commercial CA) and a different keystore backend than the one documented here.

SmartScreen is usually not the constraint in the first place: it only fires on files carrying the Mark of the Web, which browsers and mail clients stamp. The agent installer fetches binaries server-side over the SSH/WinRM install path, so they never acquire MOTW.

**Fail-open semantics:** a signing failure never blocks the build. The build completes, the binaries ship **unsigned**, a warning Event (`agent.build.sign_failed`) is written, and a dismissable sidebar alert appears for every user whose role can deploy agents (`assets` ≥ write). The alert clears on the next fully-signed build (or when signing is disabled). If you need signed-or-nothing, treat the alert as your gate before running agent installs.

### PKI-side setup (one-time)

1. **Issue a code-signing certificate** from your internal CA. On AD CS this is the **Code Signing** template (or a duplicate of it with a longer validity). The subject CN is what Defender and App Control rules will match on, so name it for the publisher rather than the host — e.g. `CN=Rogers Group Polaris Agent`.
2. **Export it as a PKCS#12 file** (`.pfx` / `.p12`) *with* its private key, protected by a strong password. Include the issuing chain in the export if your CA offers the option — it makes the signature verifiable without a separate chain fetch.
3. **Distribute trust to the fleet** — the internal root (and any intermediates) into **Trusted Root Certification Authorities**, via GPO or Intune. This has to land on a host *before* an agent installs there, or the signature will read as untrusted.
4. **Add the allow rule.** In Defender → **Settings → Endpoints → Indicators**, add the **leaf** signing certificate (`.cer`/`.pem`) with action **Allow**. Two caveats: only leaf certificates are supported, so a certificate renewal needs a new indicator; and indicator changes take up to **3 hours** to propagate. If you run App Control for Business, a publisher rule is the stronger equivalent.

> **Track the certificate's expiry.** When the signing certificate expires, builds start shipping unsigned — quietly, via the fail-open path — and the Defender indicator for the old leaf stops matching the new one. Put the expiry along with whatever your PKI team already uses for certificate renewals.

### Polaris host prerequisites

The install scripts in this guide (and the Docker image) provision the toolchain automatically: a headless **Java 25** runtime and the **jsign** jar (v7.5, SHA-256-pinned) at `<app dir>/tools/jsign.jar` (`/opt/polaris/tools/jsign.jar`). Existing installs that predate this feature add them manually:

```sh
# RHEL/Rocky/Alma
sudo dnf install -y java-25-openjdk-headless
# Ubuntu/Debian
sudo apt-get install -y default-jre-headless
# Both:
sudo mkdir -p /opt/polaris/tools
sudo curl -fsSL -o /opt/polaris/tools/jsign.jar \
  https://github.com/ebourg/jsign/releases/download/7.5/jsign-7.5.jar
echo "602a51c3545a6dc4fb99bd2ea7152b26d1345916d0c93ddfbd5936cb735af91c  /opt/polaris/tools/jsign.jar" | sha256sum -c -
```

No Polaris restart needed — the availability probe re-checks on every page load.

**Then install the keystore.** Either upload it through the UI, or place it on the host by hand.

**Upload (no shell access needed).** On the Code signing card, pick the `.pfx` under **Upload keystore**, enter the password protecting it, and press **Upload**. Polaris validates the file *before* replacing anything — wrong password, a PEM export, or a keystore with no private key are all refused with the reason, leaving whatever was installed untouched. On success it stores the file at `<state dir>/data/signing/codesign.pfx` (mode `0400`, owned by the service user, in a directory no static handler serves), sets the keystore path for you, and shows the certificate's subject, issuer, SHA-256 fingerprint and **expiry with a day countdown** — which is also where you get the fingerprint to paste into a Defender indicator. This is the path to use on renewal: upload the new `.pfx` over the old one. **Delete keystore** removes it (and clears the stored password); builds then keep succeeding but ship unsigned.

**By hand.** Copy the `.pfx` onto the Polaris host and lock it down to the service account — it is a fleet-trusted signing key:

```sh
sudo install -o polaris -g polaris -m 0400 codesign.pfx /opt/polaris/tools/codesign.pfx
```

On RHEL with SELinux enforcing, `sudo restorecon -v /opt/polaris/tools/codesign.pfx`. The path must be **absolute** (the API rejects a relative one): the signing child inherits whatever working directory the build process has, which differs between the single-process and split-role layouts.

**On Docker/Podman**, put the keystore under the persistent state dir instead — `./state/tools/codesign.pfx` on the host, which the container sees at `/app/state/tools/codesign.pfx` (that is also one of jsign's default jar probe locations, so the convention already exists). Set the keystore path to the in-container path, not the host one. Do **not** bake the keystore into a derived image: it is a fleet-trusted private key, and an image layer follows the image into every registry and cache it touches.

### Configure in Polaris

Integrations → **Agents** → **Code signing (internal CA)**:

1. Tick **Sign Windows agent binaries on build** and fill in the **keystore path**, **keystore password**, and **timestamp URL**. Leave **key alias** blank unless the keystore holds more than one entry, and note that the jsign jar is not a field here: Polaris finds it at `tools/jsign.jar` under the app or state directory (or `/opt/polaris/tools/jsign.jar`), and a jar elsewhere is named with the `POLARIS_JSIGN_JAR` environment variable, because the jar is run as code by the service account. Saving requires `serverSettingsSystem = write` (the key's top rung; admin holds it).
2. Click **Test** — it checks Java and the jar, then opens the keystore with the stored password via `keytool` and lists the aliases it found. That proves the path/password pair and catches a mistyped alias, which otherwise only surfaces as a jsign error mid-build. It makes **no network call**, so it does not prove the timestamp authority is reachable.

   `keytool` ships inside `java-25-openjdk-headless`, but beside the JVM rather than necessarily symlinked onto `PATH`. Polaris tries the bare name first and then the JVM's own reported `java.home` (and `JAVA_HOME` if you set one), so it normally finds it either way. If it genuinely can't, Test reports *"password NOT verified"* and everything else still passes — signing itself never uses keytool, only `java -jar jsign.jar`, so this is a diagnostic downgrade rather than a functional one.
3. Run a build. The progress strip gains `sign-windows-amd64` / `sign-windows-arm64` rows after the six platform rows; the completed Event carries `signed: true`.

Verify a signed binary with `osslsigncode verify` (Linux) or `Get-AuthenticodeSignature` (Windows) — run the latter on a machine that trusts your internal root, or it will correctly report an untrusted chain. Explorer → Properties → Details also shows the embedded VERSIONINFO metadata (product name, version) that the agent binaries carry regardless of signing.

**Timestamping is required, not optional.** Unlike a hosted signing service, a PKCS#12 keystore gets no automatic countersignature, so Polaris always passes an explicit RFC3161 timestamp URL (default `http://timestamp.digicert.com`). A public TSA is correct even with an internal-CA certificate — a TSA attests to *when*, not *who* — and `http` is normal here because the timestamp token is itself signed. Without a countersignature, every signature in the fleet becomes invalid the moment the signing certificate expires, all at once. Clearing the field falls back to the default rather than silently disabling timestamping; on a closed network, point it at your own AD CS timestamping endpoint.

**Secret handling:** the keystore password is stored in the `agent.codeSigning` Setting row, encrypted at rest when `POLARIS_SECRET_KEY` is set (the field name is registered in `src/utils/configSecretFields.ts`), masked on read (the UI shows `••••••••`; leaving the field untouched on Save keeps the stored password), and never written to the audit Event. It reaches jsign and keytool through an environment variable, never on a command line. The private key itself sits on disk, so its custody is the host's file permissions — treat the Polaris server as a signing system for access-review purposes.

## Authentication providers (OIDC / LDAP / SAML / App Proxy)

Beyond local accounts, Polaris authenticates against Azure SAML, **OIDC** (OpenID Connect Authorization-Code + PKCE), **LDAP / Active Directory** (bind), or **Entra Application Proxy header SSO**. Configure under **Users → Authentication** (admin only); each tab has a **Test** button.

- **OIDC:** fill in the Discovery URL, Client ID/Secret, and scopes. Copy the **Redirect URI** shown on the tab and register it in your IdP app registration. **Azure AD note:** by default Azure emits group **object IDs (GUIDs)** in the `groups` claim, not names — map those object IDs in Group Mappings, or configure Azure to emit group names. Azure also drops the claim above ~200 groups (the user then resolves to `readonly` until a smaller group set or a groups-assignment filter is configured).
- **LDAP/AD:** set the server URL (`ldaps://…`), bind DN + password, search base/filter, and (for group mapping) the User ID Attribute (`objectGUID` on AD) + Group Attribute (`memberOf`). LDAP users sign in through the normal username/password form.
- **Group → role + tags:** under **Users → Group Mappings**, map an IdP group to a role plus region/other tags. A user in several mapped groups gets the **highest-privilege** role; tags from all matched groups combine. **A mapping to an admin-equivalent role makes IdP group membership a path to Polaris admin** — restrict who can edit those groups in your directory accordingly.

### Entra Application Proxy (header-based SSO)

For deployments published to the internet through **Microsoft Entra Application Proxy** (Entra ID pre-authentication) instead of exposing Polaris directly. App Proxy authenticates each user against Entra in the cloud — including MFA and Conditional Access — then forwards their claims to Polaris as HTTP headers. Users are logged in automatically with no second sign-in.

> **Security model — read this.** The identity headers App Proxy injects are **plain and unsigned**; there is no token for Polaris to cryptographically verify. Microsoft's documented protection is purely network-level: *only accept those headers from the connector.* Polaris enforces this with a **source-IP allowlist** — it honors the identity headers only when the request arrives from an allowlisted App Proxy connector address (and strips them from every other request). **The backend must be reachable only through App Proxy + your nginx**; if an attacker can reach Polaris directly from an allowlisted-looking source, they can forge identities. An empty allowlist disables header login entirely (fail closed).

**On the Entra side:**

1. Publish Polaris as an Application Proxy app with **Pre-authentication = Microsoft Entra ID**.
2. Under the app's **Single sign-on → Header-based**, map claims to headers. At minimum map the user **object ID** and **UPN**; optionally email, display name, and a **groups** header. Use header names that match the Polaris config below (defaults: `x-entra-object-id`, `x-entra-upn`, `x-entra-email`, `x-entra-display-name`, `x-entra-groups`).
3. Groups arrive as Entra group **object IDs (GUIDs)**. To avoid the **group-overage** limit (Entra silently omits the groups header when a user is in more than ~150 groups), set the app to emit only **"Groups assigned to the application."**

**On the Polaris side (Users → Authentication → App Proxy):**

1. Enable App Proxy header authentication.
2. Enter the **trusted source IPs / CIDRs** — the connector host(s) *as Polaris sees them* (behind nginx, the address nginx forwards; direct-to-Polaris, the socket peer). Run **Test** to see the current request's source IP.
3. Confirm the header names match what you configured in Entra.
4. Map the Entra **group object IDs** to roles + tags under **Users → Group Mappings** with provider **App Proxy** (GUIDs, matched case-insensitively).

Header auth **coexists** with your other login methods — internal users hitting nginx directly (not through the connector) never see the App Proxy headers and fall through to the normal login page. A user who has also signed in via Azure SAML converges onto the same Polaris account (both key on the Entra object ID).

**Optional nginx hardening (defense in depth).** Polaris already ignores + strips the identity headers from non-allowlisted sources, but you can also strip them at the edge for any request that didn't come from the connector. In a hand-managed `polaris.conf` (note: editing a Polaris-managed nginx config triggers the drift banner — see the nginx section), add a `geo` block keyed on the connector IP and clear the headers when untrusted:

```nginx
geo $entra_untrusted {
    default 1;
    10.20.30.40 0;      # App Proxy connector host(s)
}
# inside the Polaris location {}:
if ($entra_untrusted) {
    set $strip_entra 1;
}
proxy_set_header x-entra-object-id    "";   # when $strip_entra — use a map for conditional set
```

Widening `TRUST_PROXY` beyond the default first-hop weakens the source-IP check (Polaris would trust a client-supplied `X-Forwarded-For`) — leave it at the default when using header auth.

### Install on a remote host

From the Polaris UI:

1. Open the asset's details modal → **Monitoring** tab
2. Flip any stream to **Polaris Agent**
3. Save
4. Reopen the asset details modal → **System** tab → **Install Agent…**
5. Confirm the OS + arch picker (defaults from `Asset.os`)
6. Pick the **Install method** — a curated, OS-locked service-install script (currently one vetted method per OS: systemd on Linux, launchd on macOS, a native Windows Service). The picker only lists methods valid for the selected OS; the choice is re-validated server-side.
7. On **Windows** assets, pick the transport (**SSH**, preselected, or **WinRM**); on Linux/macOS SSH is the only option and the row is hidden
8. Pick a stored credential of the matching type (SSH or WinRM)
9. Click **Install**

The install status pill flips `pending → uploading → enrolling → active` over ~30 seconds. The host's systemd / launchd / Windows Service is registered as `polaris-agent`. Uninstall + Force Remove buttons appear once the agent is active. The chosen transport is persisted on the agent row; retry and uninstall reuse it. Upgrade is the exception — it takes the transport from the credential it ends up using, so a host whose stored credential is gone can still be upgraded over the managed deployment key (see *Upgrade agents on already-installed hosts*).

### Required on the target host

- **Linux / macOS:** SSH reachable from Polaris on port 22 (or whatever the credential's port field specifies); the credential's user must be able to `sudo -n` (passwordless sudo) — the installer creates a systemd unit / launchd plist. **The SSH Deployment card sets this up for you on Linux** (key + sudoers drop-in) — see below.
- **Windows (WinRM):** WinRM enabled on port 5986 (HTTPS) or 5985 (HTTP). Run `Enable-PSRemoting -Force` on a fresh host. The credential must have local admin rights — the installer creates a Windows Service under `%ProgramFiles%\Polaris\Agent\`.
- **Windows (SSH):** OpenSSH Server installed and enabled (`Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0; Start-Service sshd; Set-Service -Name sshd -StartupType Automatic`) and reachable on port 22 (or the credential's port). The credential must have local admin rights. Polaris runs the same PowerShell installer used by the WinRM path — the Windows host pulls the agent binary back from Polaris over HTTPS with cert-pin validation, so outbound HTTPS from the host to Polaris must work during the install. **Use the Windows SSH Deployment card to set this up rather than doing it by hand** (see below) — it generates the keypair and the script for you, and gets the two silently-failing details right.

### SSH deployment with key auth (Windows and Linux)

Installing the agent over SSH with a key takes a reusable administrator password off the wire entirely. **Integrations → Agents → Windows SSH Deployment** automates the setup:

1. **Generate keypair.** Polaris creates an ed25519 pair, keeps the private half sealed in a credential named *Windows SSH (Polaris-managed)*, and shows only the public half + fingerprint. The private key is never displayed or downloadable, and there is **no escrow** — if it is lost (e.g. a backup restored onto a host with a different `POLARIS_SECRET_KEY`), regenerate and re-run the script.
2. **Set the account, per platform.** Pick the Windows or Linux tab, then either name an existing account or have the script create a dedicated one (Windows: random password; Linux: password locked — either way authentication is by key only). An existing account has **no default**: enter one that is really a local administrator on the endpoints — `DOMAIN\username` or a local name on Windows, the bare name on Linux — and save before downloading or publishing the script, which is refused until you do. A created account left blank is named `polaris-agent`; a Windows one you name yourself is capped at **20 characters**, the limit `New-LocalUser` enforces, and is refused on save rather than failing later on every endpoint. Optionally give the Polaris server's address to scope inbound TCP/22 to it — on Windows, setting it also **disables** the any-source OpenSSH rule Windows creates for itself, so the scoping is real; leaving it blank opens nothing but still extends that rule to the **Domain** profile, without which a domain-joined endpoint runs sshd that nothing can reach (business rule 76). Polaris keeps one managed credential per platform, both holding the same key: a credential carries a single username, and a Windows `DOMAIN\user` is meaningless on Linux.
3. **Download the script** and push it to your fleet. It contains no machine-specific values, so the same file runs unchanged everywhere. Windows: run **as SYSTEM with the 64-bit PowerShell host**. Linux: run **as root**. Both are idempotent and safe to re-run.
4. **Install as normal.** Asset details → Install Agent → choose the **SSH** transport and the managed credential. For bulk deploys, leave the WinRM credential empty — when both are configured, Windows prefers WinRM.

**Why not do this by hand:** every one of these fails *silently* — authentication just stops working, with nothing useful on the client.

- **Windows** OpenSSH ignores `%USERPROFILE%\.ssh\authorized_keys` for anyone in the Administrators group and reads only `%ProgramData%\ssh\administrators_authorized_keys`; and it refuses that file unless it is owned by Administrators/SYSTEM with inheritance disabled.
- **Windows** also writes its own firewall rule when the OpenSSH capability installs — `OpenSSH-Server-In-TCP`, any source, **Private profile only**. A domain-joined endpoint is on the Domain profile, so sshd ends up installed, running and unreachable, with a healthy-looking service and an empty event log. (It also means a rule you scope to Polaris narrows nothing while that one is enabled, since firewall rules are additive allows.)
- **Linux** sshd refuses a group- or world-writable `~/.ssh`, or an `authorized_keys` owned by the wrong user; and on RHEL-family hosts a hand-created `~/.ssh` carries the wrong SELinux context.
- **Linux also needs passwordless sudo.** The agent installer runs `sudo -n bash /tmp/polaris-agent-install.sh`, so an SSH key on its own will not install an agent. The generated script writes `/etc/sudoers.d/polaris-agent` and validates it with `visudo -cf` *before* installing it — a malformed drop-in locks sudo out for every user on the host.

The Linux script does **not** install `openssh-server`: that needs distro-specific package management, and a host you cannot already reach over SSH is not one the script was delivered to. It reports and exits instead.

**Deploying it across a fleet:**

| Estate / tooling | Vehicle | Notes |
|---|---|---|
| Intune-enrolled Windows 10/11 | **Remediation** (detection + remediation pair) | Preferred. Re-checks on a schedule so reimaged / previously-offline devices self-heal. Devices → Scripts works but runs once per device and never retries. |
| Domain-joined, no Intune | **GPO startup script** | Computer Config → Policies → Windows Settings → Scripts → Startup. Runs as SYSTEM at boot; re-running every boot is harmless. Reaches servers too. |
| Configuration Manager | **Configuration Baseline** | Same detection + remediation pair, same self-healing behaviour. |
| Windows Server | GPO, Configuration Manager, or **Azure Arc** | Intune does not manage traditional Windows Server. The script body is identical — only the delivery differs. |
| Third-party RMM | Script job | Ordinary PowerShell run as SYSTEM; no adaptation needed. |
| No management tooling | `Invoke-Command -ComputerName (Get-ADComputer -Filter ...).Name -FilePath .\polaris-ssh-onboarding.ps1` | Uses WinRM once to bootstrap SSH, after which Polaris no longer needs a password on the wire. |

For **Linux**, the equivalents are Ansible (`ansible all -b -m script -a polaris-ssh-onboarding.sh`), any run-as-root script resource in Salt/Chef/Puppet, `cloud-init` `runcmd` so new instances onboard at first boot, or `scp` + `sudo bash polaris-ssh-onboarding.sh` by hand. The detection script gives every one of those a check/apply guard.

Pre-1809 / pre-Server 2019 hosts have no OpenSSH Server capability; both scripts report `unsupported:` and exit 0 there rather than failing forever.

**Rotating the key** invalidates every endpoint at once — Polaris cannot install, upgrade or remove agents until the script has re-run everywhere. Already-installed agents keep reporting normally (they authenticate with their own bearer, not this key).

> The generated scripts create privileged accounts, grant passwordless sudo on Linux, and modify firewall rules across your fleet. Have someone review them before they go into Intune/GPO/Ansible — "Polaris generated it" is not a substitute for that review.

### Optional: let Polaris publish the script for you

Downloading the script and pushing it yourself works fine and needs no extra permissions. If you'd rather skip that step, Polaris can deliver it through the two Azure vehicles it already holds credentials for. Both are **off by default**, enabled per integration on its **Script Publishing** tab, because each needs a vendor-side grant that the read-only discovery credential deliberately lacks.

#### Intune (Windows)

Uploads the remediation + detection pair as an Intune **Remediation**.

1. Open the app registration behind your Entra ID integration → **API permissions**.
2. Add the Microsoft Graph **application** permission `DeviceManagementScripts.ReadWrite.All`.
3. **Grant admin consent** — application permissions do nothing without it.
4. Tick *Allow Polaris to publish scripts to Intune* on the integration's Script Publishing tab.
5. Integrations → Polaris Agent → SSH Deployment → **Publish to Intune**.

> **If publishing returns a 403 naming a different scope**, grant that one. Graph serves Remediations (`deviceHealthScripts`) from both `/v1.0` and `/beta`, Polaris uses whichever your tenant answers on, and the two do not enforce the same scope — some tenants want `DeviceManagementConfiguration.ReadWrite.All` instead. The error text names the scope your tenant is asking for; that is the authority, not this page.
>
> **A 403 immediately after fixing the grant is expected once.** Polaris authenticates with an app-only token whose permissions are frozen when the token is issued, and it caches that token for up to an hour, so the first attempt after a grant can still be carrying the pre-grant token. Polaris now discards a cached token and retries once when Graph returns 403, so pressing the button again is enough; you no longer need to restart the service or wait the token out.

**Polaris never assigns the policy.** It arrives targeting nothing; you review the script and choose device groups in the Intune console. Re-publishing updates the same policy rather than creating a second one.

Note the permission grade: this takes the credential from "reads your device inventory" to "creates device-management policy across the tenant", and an application permission carries no user context.

#### Azure Arc (Windows **and** Linux)

Runs the script directly on Arc-connected machines via **Run Command**. This is how Linux and Windows Server get onboarded — Intune deploys scripts to neither.

1. Discovery needs only **Reader**. Running scripts additionally needs **all three** of these actions:

   | Action | Why |
   |---|---|
   | `Microsoft.HybridCompute/machines/read` | lists the machines in the target picker |
   | `Microsoft.HybridCompute/machines/runCommands/write` | dispatches the run command |
   | `Microsoft.HybridCompute/machines/runCommands/read` | reads back exit code, stdout and stderr |

   The third is the one people miss, and its absence is invisible until after a dispatch: the script runs, and no result ever comes back.

   A **custom role** with exactly those three is the least-privilege option:

   ```json
   {
     "Name": "Polaris Arc Run Command",
     "Description": "Dispatch and read Polaris onboarding run commands on Arc machines.",
     "IsCustom": true,
     "Actions": [
       "Microsoft.HybridCompute/machines/read",
       "Microsoft.HybridCompute/machines/runCommands/read",
       "Microsoft.HybridCompute/machines/runCommands/write"
     ],
     "NotActions": [],
     "AssignableScopes": ["/subscriptions/<SUBSCRIPTION_ID>"]
   }
   ```

   ```bash
   az role definition create --role-definition polaris-arc-run-command.json
   ```

   The built-in **Azure Connected Machine Resource Administrator** also covers all three, but it can additionally modify and delete Arc machine resources.

2. Assign it to the service principal at the **subscription or resource-group scope** covering the machines you intend to onboard. This is an **Azure RBAC role assignment**, not a Graph API permission — a different mechanism from the Intune side, and a common point of confusion. Two practical notes: the service principal is the app's entry under **Entra ID → Enterprise applications** (search by **Application (client) ID**, not display name), and **keep the existing Reader assignment** — Azure roles are additive and discovery still needs it. Allow a few minutes for propagation; a 403 straight after assigning usually means "not yet" rather than "wrong role".
3. Tick *Allow Polaris to run deployment scripts* on the Arc integration's Script Publishing tab.
4. Integrations → Polaris Agent → SSH Deployment → Azure Arc → **Choose machines**, tick the targets, confirm.

> **A run command executes immediately.** Unlike an Intune Remediation there is no unassigned state to review first — creating one runs the script as root/SYSTEM on that machine. Polaris only ever targets machines you explicitly tick, caps a run at 200, preselects nothing, and disables any machine whose OS Arc doesn't report rather than guessing which script to send. **Your selection is the review step.** Run against one machine first and confirm the outcome before doing a batch.

Each machine gets the script matching its OS. Results appear in the dispatch dialog; Polaris reports *dispatch*, and the script then runs asynchronously on the machine, so outcomes appear a few moments later.

### Upgrade agents on already-installed hosts

When `agent/VERSION` advances and you build (or auto-build fires), existing installed agents stay on their old binaries until you push the upgrade.

**Per-asset:** Asset details modal → System tab → Polaris Agent panel → **Upgrade…** button. Confirm and watch the install-state pill flip `active → upgrading → active` within ~10 s. The agent's bearer + cert pin survive the swap — no re-enrollment, and normally no need to repick a credential: the install credential stored on the row is reused.

**If that row has no credential**, Polaris falls back to the Polaris-managed SSH deployment credential (Integrations → Polaris Agent → SSH Deployment) rather than refusing. A row loses its stored credential when someone deletes that credential, and agents installed before Polaris recorded one never had it — either way the host used to be stuck on its old binary with no way forward but force-remove and reinstall. Because the managed credential is key-only, the fallback also connects over SSH even on a Windows host whose row says WinRM, so the target needs OpenSSH Server running with the deployment key authorized (which is what the onboarding script does). Nothing is written back until the upgrade actually succeeds — a host that only speaks WinRM simply fails to connect and keeps its recorded settings. You can still name a credential explicitly by passing `credentialId` to `POST /api/v1/assets/:id/agent/upgrade`; one supplied that way is used for that run only and never stored.

**Fleet-wide:** Integrations → Agents tab → Polaris Agent card. When any installed agents lag the current build, the card shows an "N of M installed agents running an older version" line with an **Upgrade all** button. Click → confirm → Polaris fans out to every out-of-date host with a Promise pool of 4 (the SSH/WinRM connections are the bottleneck; higher parallelism risks tripping per-host concurrent-connection limits — Windows WinRM caps at ~5 by default).

Failures land per-row as `installStatus="upgrade_failed"` with the error captured in `installError`; an audit Event (`agent.upgrade_failed`) goes out per failed host. A failed row is still upgradeable — the old binary is what's still running — so it keeps its out-of-date badge and stays in the eligibility filter: retry an individual host with the Retry Upgrade button on its asset details panel, click Upgrade-all again, or simply leave it, since the next build's auto-upgrade fan-out (when enabled) picks it up along with everything else. A host Polaris cannot even start an upgrade on — no credential on the row and no deployment keypair generated — writes an `agent.upgrade_skipped` Event against the asset naming the version it is stuck on, so it shows up in the Events list instead of being passed over in silence. Already-current hosts are skipped without an Event. That matters most for laptops: a machine asleep or off-VPN during a fan-out fails, then catches up on its own once it's reachable at the next attempt.

---

## Optional: PgBouncer in front of PostgreSQL

When Polaris's `DATABASE_POOL_SIZE + POLARIS_PGBOSS_POOL_SIZE` keeps climbing past what's comfortable to provision on PostgreSQL directly (each backend connection costs ~10 MB of RSS plus a process slot), put **PgBouncer** in front of PostgreSQL. PgBouncer holds a small pool of real Postgres backends and multiplexes Polaris's many connection slots onto them. The Maintenance tab's "Peak observed" can grow well past PG's `max_connections` without any of those connections actually reaching PostgreSQL.

Polaris is PgBouncer-aware: application queries (Prisma) go through PgBouncer, but pg-boss queue ops, `pg_dump` backup/restore, and `pg_stat_activity` reads still need a direct Postgres connection (LISTEN/NOTIFY, prepared-statement cache, and the COPY-heavy dump protocol all break under PgBouncer transaction-pool mode). The two-URL setup keeps both paths working.

### When to deploy PgBouncer

- Capacity Advisor's `DATABASE_POOL_SIZE` recommendation has crept past ~300, AND
- You'd rather not raise PostgreSQL `max_connections` past ~600–800 (memory budget, replication slot accounting, or just shop policy).

If neither bullet applies, skip it. The single-URL setup is simpler to operate and the Capacity Advisor's recommendations are correct without it.

### RHEL / Rocky / AlmaLinux 9

```bash
sudo dnf install -y pgbouncer
```

Edit `/etc/pgbouncer/pgbouncer.ini`:

```ini
[databases]
polaris = host=127.0.0.1 port=5432 dbname=polaris

[pgbouncer]
listen_addr = 127.0.0.1
listen_port = 6432
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = transaction
max_client_conn = 500
default_pool_size = 40
reserve_pool_size = 10
reserve_pool_timeout = 5
server_idle_timeout = 600
# Required for Prisma's prepared-statement use under transaction pooling.
# Requires PgBouncer 1.21+ (RHEL 9 EPEL ships 1.21+).
max_prepared_statements = 200
```

Generate `userlist.txt` by copying PostgreSQL's existing SCRAM hash:

```bash
sudo -u postgres psql -tAc \
  "SELECT '\"polaris\" \"' || rolpassword || '\"' FROM pg_authid WHERE rolname = 'polaris'" \
  | sudo tee /etc/pgbouncer/userlist.txt
sudo chown pgbouncer:pgbouncer /etc/pgbouncer/userlist.txt
sudo chmod 600 /etc/pgbouncer/userlist.txt
```

Enable + start:

```bash
sudo systemctl enable --now pgbouncer
sudo ss -tnlp 'sport = :6432'   # confirm it's listening
```

### Wire Polaris into PgBouncer

In `/opt/polaris/.env`:

```
DATABASE_URL=postgresql://polaris:PASSWORD@127.0.0.1:6432/polaris?pgbouncer=true
POLARIS_DB_DIRECT_URL=postgresql://polaris:PASSWORD@127.0.0.1:5432/polaris
```

Restart Polaris (`sudo systemctl restart polaris`). Verify in the journal:

```bash
sudo journalctl -u polaris -n 50 --no-pager | grep "DB connection mode"
```

You should see `DB connection mode: PgBouncer detected. ...`. On the Maintenance tab → Capacity Advisor card, a "PgBouncer detected" hint will appear above the recommendations.

### Ubuntu / Debian

```bash
sudo apt install -y pgbouncer
```

Same `pgbouncer.ini` shape; on Debian/Ubuntu it lives at `/etc/pgbouncer/pgbouncer.ini`. Same userlist + service enable pattern. Same Polaris `.env` lines.

### After enabling PgBouncer

- **`max_connections`** on PostgreSQL can drop materially. PgBouncer's `default_pool_size` × pool count is what hits Postgres now, not Polaris's pool. The Capacity Advisor's `max_connections` recommendation becomes an upper bound rather than a strict requirement; size PG to comfortably exceed `(default_pool_size + reserve_pool_size + admin/autovacuum)` × number of DBs.
- **`pg_dump` backups** (manual, scheduled, and pre-update) automatically use `POLARIS_DB_DIRECT_URL`. The connection is passed to `pg_dump`/`psql` through libpq `PG*` environment variables, never on the command line, so the database password does not appear in `ps` output. If you script backups outside the app, target port 5432 directly — not 6432.
- **Prisma migrations** (when you upgrade Polaris and the in-app updater runs `prisma migrate`) need the direct URL too. CLI migrations require `DATABASE_URL=<direct URL> npx prisma migrate deploy`.
