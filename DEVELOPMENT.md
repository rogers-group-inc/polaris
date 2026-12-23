# Polaris — Development Environment

How to run Polaris locally for development. Production deployment is the
split-role, nginx-fronted layout described in [docker-compose.yml](docker-compose.yml)
and [docs/INSTALL.md](docs/INSTALL.md) — none of that applies here. Dev is a
single process (`POLARIS_ROLE` unset = `all`), plain HTTP, no nginx, no
Prometheus.

There are two ways to run dev, both backed by the same Postgres container:

1. **Containerized app** — everything in podman/docker via `compose.dev.yml`
   (best on Windows, where native modules like argon2 and net-snmp are
   awkward to build against the host toolchain).
2. **Host-native app** — `npm run dev` on the host, pointed at the Postgres
   container.

---

## The dev compose stack (`compose.dev.yml`)

Two services under the compose project name `polaris` (containers become
`polaris-postgres-1` / `polaris-app-1`, volumes `polaris_pgdata` /
`polaris_node_modules`):

### `postgres`

- `timescale/timescaledb:latest-pg17` (PG 17.x on the same Alpine base the
  previous `postgres:17-alpine` used), data on the `pgdata` named volume
  (survives `compose down`; only `compose down -v` wipes it).
- **TimescaleDB is installed in dev on purpose**, so dev matches what every
  documented production install runs. Without it the 21 sample + rollup tables
  stay plain tables locally, and hypertable behavior — compression policies,
  `drop_chunks` pruning, and the `timescaledb_pre_restore()` /
  `timescaledb_post_restore()` gates in `backupService` — is only ever exercised
  in production. `shared_preload_libraries=timescaledb` is set as a server flag
  in the compose `command:`, NOT left to the image: the TimescaleDB entrypoint
  only writes it into `postgresql.conf` during initdb, which does not re-run on
  an already-initialized volume, so an existing dev database would otherwise come
  up with the extension installed but unloadable. `CREATE EXTENSION timescaledb`
  runs once per database; Polaris converts the sample tables to hypertables
  itself at boot (`timescaleService.convertToHypertables`, `migrate_data => TRUE`,
  so existing rows carry over).
- Credentials `polaris` / `polaris`, database `polaris` (dev-only values).
- Published on `127.0.0.1:5432` so host tools (psql, DBeaver, `npm run dev`,
  Prisma Studio) can reach it. Inside the compose network the app reaches it
  at host `postgres`.
- Healthcheck via `pg_isready`; the app service waits on it.

### `app`

- Built from [Dockerfile.dev](Dockerfile.dev): `node:24-trixie` plus
  native-module build deps (`python3`, `build-essential`), `postgresql-client-17`
  for ad-hoc psql inside the container, and `iputils-ping` (the monitoring
  code path spawns the system `ping` for ICMP probes). The production image
  in [Dockerfile](Dockerfile) is a separate multi-stage build — don't confuse
  the two.
- Source tree is **bind-mounted** at `/app`, so `tsx watch` (via
  `npm run dev`) hot-reloads on host edits. No rebuild needed for code
  changes — only rebuild the image when Dockerfile.dev itself changes.
- A named volume shadows `/app/node_modules` so the container's Linux-built
  native modules never mix with a Windows host `node_modules`. Consequence:
  after changing `package.json` deps, run `npm install` **inside the
  container** (the default `command:` self-heals this by running
  `npm install` when `node_modules/.bin/tsx` is missing).
- App published on `127.0.0.1:3000`.

### Bringing it up

```bash
podman compose -f compose.dev.yml up -d postgres
podman compose -f compose.dev.yml run --rm app npm install
podman compose -f compose.dev.yml run --rm app npx prisma migrate deploy
podman compose -f compose.dev.yml run --rm app npm run db:seed
podman compose -f compose.dev.yml up app
```

(`docker compose` works identically if you use docker instead of podman.)

### One stack per git worktree

A second stack can run beside the main one for a worktree under `.claude/worktrees/`:
pass `-p polaris-<slug>` (the compose project name isolates containers and volumes) and
move the published ports with `POLARIS_DEV_PG_PORT` / `POLARIS_DEV_APP_PORT` (defaults
5432 / 3000). Run the compose commands from the worktree root so the bind mount is that
branch. The full procedure — including the `DEVLOCK` marker and teardown with
`down -v` — is in the `polaris-worktree-workflow` skill
([.claude/skills/polaris-worktree-workflow/references/dev-environment.md](.claude/skills/polaris-worktree-workflow/references/dev-environment.md)).

### First-run setup wizard vs. DATABASE_URL

`DATABASE_URL` is deliberately **not** set in the app service's environment.
On a fresh stack the first-run setup wizard runs at http://localhost:3000 —
give it host `postgres`, port `5432`, user/password/db `polaris`. The wizard
writes `.env` and `.setup-complete` into the bind-mounted project root (both
gitignored), and subsequent boots pick them up.

To bypass the wizard, set `DATABASE_URL=postgresql://polaris:polaris@postgres:5432/polaris`
in `.env` (or uncomment the line in `compose.dev.yml`) before first boot.

**Do not set `POLARIS_STATE_DIR` in the dev container.** When set, the wizard
writes `.env` under the state dir but `npm run dev`'s `node --env-file=.env`
reads `/app/.env` — the two desync and boot fails with "DATABASE_URL is
missing but .setup-complete is present". Left unset, all state files
(`.env`, `.setup-complete`, `data/`, `public/uploads/`) land in the
bind-mounted project root, which is gitignored.

### Environment variables set by the dev compose file

| Variable | Dev value | Note |
|---|---|---|
| `NODE_ENV` | `development` | |
| `PORT` | `3000` | |
| `LOG_LEVEL` | `info` | |
| `SESSION_SECRET` | dev placeholder | Only enforced (boot-fail if missing) when `NODE_ENV=production` |
| `DATABASE_URL` | unset → wizard | See above; `postgres:5432` from inside the network, `localhost:5432` from the host |
| `POLARIS_ROLE` | unset (= `all`) | Single process runs web + monitor + discovery |
| `POLARIS_STATE_DIR` | unset | Intentional — see wizard note above |

Everything else (`POLARIS_PUBLIC_URL`, `POLARIS_PROXY_CERT_PATH`,
`HEALTH_TOKEN`, `METRICS_TOKEN`, pool/worker sizing, …) is unset in dev; the
nginx-related fail-fast checks only apply to production deployments. The full
variable catalog with per-variable commentary lives in
[.env.example](.env.example) and in the `deploy` skill
([.claude/skills/deploy/references/env-vars.md](.claude/skills/deploy/references/env-vars.md)).

---

## Host-native alternative

Run only Postgres in a container and the app on the host:

```bash
podman compose -f compose.dev.yml up -d postgres
cp .env.example .env      # DATABASE_URL already points at localhost:5432/polaris
npm install
npx prisma migrate dev
npm run db:seed
npm run dev               # tsx watch, hot reload
```

The default `DATABASE_URL` in `.env.example`
(`postgresql://polaris:polaris@localhost:5432/polaris`) matches the container's
published port and credentials exactly.

Caveat on Windows hosts: some native deps (argon2, net-snmp) need a working
build toolchain; if `npm install` fights you, use the containerized app path
instead.

Caveat on a corporate network that inspects TLS: `npm install` fails with
`UNABLE_TO_GET_ISSUER_CERT_LOCALLY` because Node ships its own CA store and
ignores the OS one, so the internal root your machine already trusts is
rejected. Point Node at your system bundle for the shell you develop in —
`export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt` on Linux, or the
exported PEM on Windows. Same root cause, and the same fix, as the operator-side
runbook in `docs/INSTALL.md` → "Networks that inspect TLS". Do not reach for
`npm config set strict-ssl false`.

---

## Day-to-day commands

| Command | What it does |
|---|---|
| `npm run dev` | Dev server with hot reload (`tsx watch`, reads `.env`) |
| `npm test` / `npm run test:watch` | Vitest (+ Supertest) |
| `npm run typecheck` / `npm run lint` | `tsc --noEmit` over src/, then `tsconfig.tests.json` over src/ + tests/ / eslint over src/ + tests/ (zero warnings) |
| `npm run db:migrate` | `prisma migrate dev` (create + apply migrations) |
| `npm run db:seed` | Seed example data |

`npm run db:seed` creates the admin account and some IP space but **no assets**, so
every device-filter preview reads "0 devices" and the monitored-vs-unmonitored split
has nothing to show. `prisma/seed-review-assets.ts` adds a handful of SYNTHETIC
devices for that — a mix of monitored and unmonitored, with manufacturers, OS
versions, departments, locations, `region:` tags, a sighting FortiGate, pinned
interfaces and storage mounts, i.e. one value per picker the automations and
address-book device filters offer. It is deliberately NOT wired into `db:seed`
(nobody wants invented devices in a database they are about to point at a real
fleet); run it by hand, and re-run it freely — it keys on hostname and updates
rather than duplicating:

```bash
node --env-file=.env --import tsx/esm prisma/seed-review-assets.ts
```

| `npm run db:reset` | Drop + re-migrate + re-seed |
| `npm run db:studio` | Prisma Studio DB browser |
| `npm run check:docs` | Doc-index structural check (also runs as a pre-commit hook) |
| `npm run test:fmg` | FortiManager connectivity smoke test |

To run any of these inside the containerized app:
`podman compose -f compose.dev.yml run --rm app <command>` (or `exec` against
the running `app` service).

### Demo data and documentation screenshots

`prisma/seed-review-assets.ts` covers the device pickers; three more scripts fill in
the monitoring surfaces, and they are order-dependent. Run the whole chain against a
throwaway dev database:

```bash
npm run db:seed
node --env-file=.env --import tsx/esm prisma/seed-review-assets.ts
npm run mock:compare        # 7 days of samples — response time, CPU/mem, interfaces, storage
npm run mock:notifications  # notification rules + already-fired alerts
npm run mock:demo           # presentation pass — run LAST
```

`mock:demo` is the one that makes the result presentable rather than merely populated.
The earlier scripts leave every monitored asset at `monitorStatus = null`, which the UI
labels "Pending", so the Assets table and every health widget read as an install that
has never polled; it stamps a plausible steady state instead (mostly up, one down, one
missing polls, with staggered transition times). It also strips the `Mock: ` /
`Mock demo: ` prefixes `mock-notifications.ts` uses as its own idempotency key (rule,
channel and alert names), credits those rules and channels to `admin` rather than
`system:mock-notifications`, and swaps `mock-compare`'s `mock-compare` asset tag for
`Datacenter`, because in a screenshot each reads as if the product shipped placeholder
data. It is idempotent and refuses to run with `NODE_ENV=production`.

`npm run mock:topology-export -- <file>` rebuilds a Device Map site from an operator's
anonymised **Export › Layout data** JSON (one `EXP-` asset per device, location codes in
the description, LLDP / parent-switch / interface rows for every link), so a layout change
can be judged on a real site's shape. Copy the file into the container first
(`podman cp <file> polaris-<slug>_web:/tmp/ref.json`). The switch-to-switch links and link
speeds come from rows the map reads for one hour only; re-run it to bring them back.

Two scenario scripts sit beside the chain, each run inside the app container after
`mock:compare`. `npm run mock:alert-grouping` seeds a switch with eight faulted PoE ports
and an AlertGroup over two automations, which shows one alert per device (business rule
75). `npm run mock:path-alerts` seeds three agent hosts failing a path check one poll
apart, with traceroutes, one alert per automation and an ungrouped twin. It then keeps
writing results every 120 s, so background it inside the container. That shows the
grouped alert's first-send hold and the `{path.graph}` block in a real email. Its SMTP
channel points at `mailpit:1025`, so run Mailpit on the stack's network first, and read
the mail at http://127.0.0.1:8025:

```bash
podman run -d --name polaris-<slug>_mailpit --network polaris-<slug>_default \
  --network-alias mailpit -p 8025:8025 docker.io/axllent/mailpit:v1.27
podman exec polaris-<slug>_web sh -c 'cd /app && (nohup npm run mock:path-alerts > /tmp/path-alerts.log 2>&1 &)'
```

**Run `mock:demo` again after the app has been up for a minute.** The alert engine fires
the seeded rules on its first passes, so an alert raised after the first `mock:demo` can
still carry a seed-side name; the second pass catches it.

`scripts/capture-screenshots.mjs` then drives that stack with a real browser and writes
one PNG per page per theme for `README.md` and `docs/wiki/`. Playwright is deliberately
NOT a devDependency — it is a docs-only tool:

```bash
npm install --no-save playwright
node scripts/capture-screenshots.mjs --base http://127.0.0.1:3000 \
     --out docs/img/screenshots --themes noon,nightfall
```

`--only <slug,…>` shoots just the named images and leaves the rest alone. The
README's `asset-monitoring` shot needs it. `mock:demo` pins that image's asset
(`edge-rtr-01`) to SNMP and stamps it freshly polled, but the next live poll of
its invented address fails within a minute and puts "last poll failed" banners on
the charts. So run the pair back to back:

```bash
podman exec polaris-<slug>_app_1 sh -c 'cd /app && npm run mock:demo'
node scripts/capture-screenshots.mjs --base http://127.0.0.1:3000 \
     --out docs/img/screenshots --themes noon,nightfall --only asset-monitoring
```

It uses the locally installed Chrome, so `playwright install` is not needed. Start the
app with `-e POLARIS_BUILD_VERSION=<the checkout's version>` for a shooting run (print it with
`npx tsx -e "import('./src/utils/version.ts').then((m) => console.log(m.getAppVersion()))"`):
a worktree's `.git` is meaningless inside the container, so otherwise the sidebar's version
reads `x.y.0` in every image. **Screenshots
come from seeded synthetic data only, never from a production install** — a real one's
hostnames, serials, addresses and (once GAL directory sync has run) employee names would
be published along with the image. The script header lists the pages it does not yet cover
and what each would need.

### Frontend smoke test in a real browser

Unit tests run `public/js` in happy-dom, which cannot see a script that throws on one page, a
load-order mistake, a failed request, or a theme engine that will not move.
`scripts/smoke-frontend.mjs` drives the same seeded stack with real Chrome and fails on any
of them. Run it after a frontend refactor, before the updater takes it to production:

```bash
npm install --no-save playwright
node scripts/smoke-frontend.mjs --base http://127.0.0.1:3000 \
     --dash http://127.0.0.1:3001 --out audit-reports/smoke
```

It signs in once and reuses the session (a login per page trips the login rate limiter),
finds the desktop pages by scanning `public/*.html` for the ones that load `app.js`, and
checks every one for errors and failed requests. It then exercises:

- the theme band on desktop, wallboard and phone;
- the slide-overs' Escape and the asset panel's on-demand bundle;
- the phone's asset sheet.

Every check is printed and written to `<out>/report.json`, with a screenshot per step. It
exits 1 on any failure.

The wallboard section needs the Dash wallboard enabled (Server Settings → Web Server), or
pass `--no-dash`. Like the screenshot script it uses the local Chrome, so `playwright install`
is not needed.

### Mock switches, access points and a FortiGate for the firmware repository

Server Settings → Repository and the asset Firmware card (business rule 87) can be driven
end to end without hardware. Two scripts, both run INSIDE the dev app container — the
firmware images live under the container's `POLARIS_STATE_DIR`, and the mock devices
listen on loopback aliases the app dials on port 443:

```bash
# seed four Fortinet assets (127.0.0.2 / .3 / .4 / .5), a "Mock device login" form
# credential bound at Fortinet, and two images per model node (+ one orphaned node)
podman exec polaris-<slug>_app_1 sh -c \
  'cd /app && node --env-file=.env --import tsx/esm scripts/seed-firmware-mock.ts'

# fake FortiSwitch (127.0.0.2, 127.0.0.3) and FortiAP (127.0.0.4) web UIs and a fake
# FortiGate REST API (127.0.0.5), admin/admin. The FortiGate also takes the bearer token
# MOCK_FW_TOKEN (default "mock-token") for a REST API / integration-token binding, and
# MOCK_FW_GATE_HA=a-p makes it report an HA cluster (the engine then refuses it).
# Background it INSIDE the container: `podman exec -d node …` loses the process.
podman exec polaris-<slug>_app_1 sh -c \
  'cd /app && (nohup node scripts/mock-firmware-devices.mjs > /tmp/mock-devices.log 2>&1 &)'
```

(podman-compose names containers `<project>_<service>_1`; docker compose uses dashes.
On this machine `npm run dev` dies under `--watch` inside the container; the app then runs as a
separate container, `polaris-<slug>_web`, started with `podman compose … run -d --service-ports
--name polaris-<slug>_web app node --env-file=.env --import tsx/esm src/index.ts` — exec into THAT one.)

The mock FortiGate (MOCK-FGT60F-1) is NOT a capture of a real gate — it speaks the FortiOS REST
calls the `fortigate-https` engine makes, so it demos the card, not the protocol. Scheduling
(the upgrade dialog's *Schedule for later* box, business rule 93) is easiest to watch with a time two minutes out;
the results email needs an enabled SMTP / Microsoft 365 channel, or the booking records why not.

Open a mock switch's asset → System → Firmware → *Upgrade firmware to 7.6.8 build1164*:
the mock stages the image, reports erase / write / verify for ~40 s, drops off for ~20 s
and comes back reporting the image's version. Its log (`/tmp/mock-devices.log` in the
container) prints every step. The three assets are seeded **monitored** (loopback answers
ping inside the container), so the baseline automation *Firmware differs from repository
primary* raises one informational alert per mock device within a minute — the mocks run
7.4.3 and every primary is 7.6.8. A mock is a static record: after an upgrade the asset
stays at 7.4.3 (`pending-discovery` on the card) because nothing rediscovers it. Both
scripts refuse `NODE_ENV=production`.

### Pointing a dev stack at real FortiGates

Seeded data cannot exercise the Fortinet surface. The discovery phases, the
per-network **Discover** pass, VIP and DHCP reconciliation, SD-WAN, description
sync and every push pathway only tell you anything when real FortiOS devices are
answering. `npm run lab:fortigates` registers a lab's gates as standalone
`fortigate` integrations so a fresh stack is pointed at them in one command:

```bash
npm run lab:fortigates                # create/update one integration per gate
npm run lab:fortigates -- --probe     # …and report what each gate answers
npm run lab:fortigates -- --probe-only  # reach the gates, write nothing
npm run lab:fortigates -- --prune     # drop lab-* rows no longer in the file
```

**The inventory it reads lives outside this checkout.** Copy
[`prisma/lab-devices.example.json`](prisma/lab-devices.example.json) to
`~/.polaris/lab-devices.json` (or anywhere, and set `POLARIS_LAB_DEVICES`) and
fill in the real hosts and REST API tokens. Git cannot stage a path outside its
own tree, which is the whole reason for that location: this repository is public,
and an ignore rule is something a future change can undo. `.gitignore` carries
`lab-devices.json` as a backstop for a copy that lands in the tree anyway.

Two safeguards worth knowing before you run it. It **refuses a non-local
`DATABASE_URL`** unless `POLARIS_LAB_ALLOW_REMOTE_DB=1`, because the rows it
writes are ones a discovery cycle immediately acts on. And every **write toggle
is off** by default — `pushReservations`, `autoReserveFortinetInfra`,
`adoptDiscoveredMac`, `syncDescriptions` — so a cycle cannot start writing DHCP
reservations or rewriting interface descriptions on real gear because a seed
script turned something on. Turn one on in the inventory file for the run that
tests it. Tokens are never printed; the log shows the last four characters.

`verifySsl` defaults to **false** here, since lab gates usually present
self-signed certificates. Production integrations default to verify-on, and the
flag is per device so a gate with a real certificate keeps verification.

If every gate answers `Authentication failed (HTTP 401)` while the login page
loads, the token is not usually the problem — check the API administrator's
**trusted hosts** on the gate and make sure they include the address this machine
reaches the lab from.

### Running the full test suite

Use `--no-file-parallelism`; the default parallel mode fails spuriously on the
DB-touching suites.

The integration suites need two things the Windows host does not have: the
compose network name `postgres` (the host reaches the DB at `127.0.0.1:5432`
instead) and `pg_dump` / `psql` on `PATH`. They self-skip when either is absent,
so a host-side `npm test` reports ~31 files skipped and still passes. To run
**everything**, run it inside the app container, which has both:

```bash
podman exec polaris-app-1 sh -c \
  'cd /app && DATABASE_URL="postgresql://polaris:polaris@postgres:5432/polaris" \
   npx vitest run --no-file-parallelism'
```

That is the only way to exercise `tests/integration/backupRestore.test.ts`,
which additionally requires the timescaledb extension to cover the
`pre_restore` / `post_restore` gates. A green host-side run is NOT coverage of
that path — the suite logs which branch it took.

### Resetting the dev database

- Schema/data reset, keep the container: `npm run db:reset`
- Nuke everything including the volume:
  `podman compose -f compose.dev.yml down -v` — then also delete
  `.setup-complete` and `.env` from the project root if you want the setup
  wizard to run again (see "First-run setup lock" in
  [.claude/skills/deploy/references/deployment-updates.md](.claude/skills/deploy/references/deployment-updates.md)).
