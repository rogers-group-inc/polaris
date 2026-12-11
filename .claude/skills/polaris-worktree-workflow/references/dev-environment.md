# Per-worktree dev environment (podman)

Dev environments on this computer are **podman**, never docker: `podman compose -f compose.dev.yml …`.
The podman machine is frequently stopped; `podman ps` answering "Cannot connect to Podman …
connection refused" means start it, not that podman is missing.

Each worktree gets its **own compose project** so two stacks can run side by side: the project
name isolates containers and volumes (`polaris-<slug>-postgres-1`, `polaris-<slug>_pgdata`), and
two environment variables move the published ports off the main stack's `5432` / `3000`.

## Bring it up

From the worktree root (the stack bind-mounts the worktree, so hot reload edits this branch):

```
podman machine start                                  # idempotent
printf '%s %s\n' "$(date -u +%FT%TZ)" "dev stack polaris-<slug> pg=<pgport> app=<appport>" > DEVLOCK

# pick the lowest free pair starting at 5433 / 3100 (podman ps -a shows what is taken)
export POLARIS_DEV_PG_PORT=<pgport> POLARIS_DEV_APP_PORT=<appport>
podman compose -f compose.dev.yml -p polaris-<slug> up -d postgres
# On Windows, BUILD THE DEV IMAGE BY HAND FIRST: podman-compose ignores `dockerfile:` there
# and builds the PRODUCTION image, whose tini entrypoint swallows `run --rm app npm install`
# ("Cannot find module '/app/dist/index.js'"). The tag is <project>_<service>, underscores.
podman build -f Dockerfile.dev -t polaris-<slug>_app .
podman compose -f compose.dev.yml -p polaris-<slug> run --rm app npm install
```

Container names from podman-compose use **underscores** (`polaris-<slug>_postgres_1`,
`polaris-<slug>_app_1`), not the dashes some lines below spell.

Then either let the first-run wizard run (open `http://127.0.0.1:<appport>`, host `postgres`,
port `5432`, user/password/db `polaris` — it writes `.env` and `.setup-complete` into the
worktree, both gitignored), or bypass it by writing `.env` yourself before the app starts:

```
DATABASE_URL=postgresql://polaris:polaris@postgres:5432/polaris      # inside the compose network
PORT=3000                                                            # container-internal; the host sees <appport>
POLARIS_DASH_PORT=3001
SESSION_SECRET=dev-only
```

Note the host-side `DATABASE_URL` differs: from the host (running `npm run dev` natively or the
vitest suite) it is `postgresql://polaris:polaris@127.0.0.1:<pgport>/polaris`.

```
podman compose -f compose.dev.yml -p polaris-<slug> run --rm app npx prisma migrate deploy
podman compose -f compose.dev.yml -p polaris-<slug> run --rm app npm run db:seed
# NOT `up -d app`: its `npm run dev` (node --watch) dies silently in the podman container on
# Windows and nothing listens. Run the entry without --watch (public/ needs no restart; a
# src/ change needs `podman restart polaris-<slug>_web`):
podman compose -f compose.dev.yml -p polaris-<slug> run -d --service-ports \
  --name polaris-<slug>_web app node --env-file=.env --import tsx/esm src/index.ts
```

`db:seed` creates `admin` / `admin` and some IP space but **no assets**; for device-filter
previews and monitored/unmonitored splits run `prisma/seed-review-assets.ts` by hand
(`node --env-file=.env --import tsx/esm prisma/seed-review-assets.ts`, re-runnable).

For a stack that looks like a working install rather than a fresh one — telemetry curves,
fired alerts, and a monitor status other than "Pending" on every asset — run the full
ordered chain (`mock:compare` → `mock:notifications` → `mock:demo`, the last one being the
presentation pass) under "Demo data and documentation screenshots" in `DEVELOPMENT.md`.
That section also covers `scripts/capture-screenshots.mjs`, which shoots the docs images
off such a stack, `scripts/smoke-frontend.mjs`, which drives it with real Chrome and fails on
any page error, load-order mistake or failed request (run it after a frontend refactor), and "Mock switches and access points for the firmware repository" —
`scripts/seed-firmware-mock.ts` + `scripts/mock-firmware-devices.mjs`, both run INSIDE the
app container (`podman exec`), which put Fortinet devices on loopback aliases — switches,
APs and (2026-10-06) a fake FortiGate REST API at 127.0.0.5 (`MOCK-FGT60F-1`; admin login,
or bearer `MOCK_FW_TOKEN`, default `mock-token`; `MOCK_FW_GATE_HA=a-p` fakes an HA member) —
a device-login credential and firmware images in place so an upgrade can be clicked through
end to end (business rule 87). The fake gate is NOT captured from real hardware; it speaks
what `fortigateHttps.ts` expects, so it proves the UI and the engine agree, not that FortiOS does. **`podman exec -d <c> node script.mjs` loses the process** —
it is gone before its first log line; background it inside the container instead
(`podman exec <c> sh -c 'cd /app && (nohup node scripts/… > /tmp/x.log 2>&1 &)'`) and read
the log file, since `podman logs` never shows an exec'd process either way.

## Run the full test suite against it

```
podman exec polaris-<slug>-app-1 sh -c 'cd /app && DATABASE_URL="postgresql://polaris:polaris@postgres:5432/polaris" npx vitest run --no-file-parallelism'
```

The container has `pg_dump` / `psql` and the compose network name, which the Windows host does
not; only this path exercises the backup/restore and TimescaleDB-gated suites. `--no-file-parallelism`
is required either way.

**A green integration run may be a run that did nothing.** Every `tests/integration/*` file
guards on `dbReachable` (`_helpers.ts`) and SKIPS when it cannot reach the database — vitest
exits 0 and prints `Test Files 1 skipped (1)`, which scans as success. Writing integration
tests and never noticing they skipped is easy: read the **skipped** count, not the exit code.
A DB-less run skips ~76 files.

When only a few integration files matter and no full stack is up, a bare Postgres on a free
port is enough, and is quicker than the compose stack:

```
podman run -d --name polaris-<slug>-db -e POSTGRES_USER=polaris -e POSTGRES_PASSWORD=polaris \
  -e POSTGRES_DB=polaris -p <free-port>:5432 timescale/timescaledb:latest-pg17
HOSTIP=$(podman machine ssh "ip -4 addr show eth0" | awk '/inet /{print $2}' | cut -d/ -f1)
DATABASE_URL="postgresql://polaris:polaris@$HOSTIP:<free-port>/polaris" npx prisma migrate deploy
DATABASE_URL="postgresql://polaris:polaris@$HOSTIP:<free-port>/polaris" npx vitest run tests/integration/<file> --no-file-parallelism
```

**Publish on all interfaces and dial the podman machine's IP, not `127.0.0.1`.** On the WSL
backend `-p 127.0.0.1:<port>:5432` binds inside the VM, so the port answers there and is
unreachable from Windows — `prisma migrate deploy` fails `P1001: Can't reach database server`
against a container that `podman ps` shows healthy and listening, which reads as a broken
container rather than a binding that is doing exactly what it was told. The machine IP moves
when WSL restarts, so read it each time instead of pasting the last one.

Pick the port by looking at `podman ps` first — other sessions' stacks are usually up, and
they are not yours to stop. Write a `DEVLOCK` while it runs, and `podman rm -f` it when done.

`tests/integration/subnetSupersedeDeprecated.test.ts` drives the real discovery Phase 1 per
case and used to time out at the 5 s default — on Windows/WSL podman always, and on a hosted
CI runner from 2026-10-20. Its describe now carries `{ timeout: 60_000 }` (6/6 in ~70 s
locally), so a timeout there at 60 s is a real signal, not container latency.
A test that counts the `Event` rows a request wrote must `await expect.poll(...)` when the
writer does not await `logEvent()` — the login source gate in `src/app.ts` is one. A single
`count` right after the response flaked in CI (`routeGateVariants`, expected 1 got 0, on the
first, cold case), and the late row would otherwise survive into the next case's `beforeEach`.
And having watched a new test pass, make it FAIL once (comment out the guard it covers) before
trusting it — a route-level assertion that never saw red has proven nothing.

### Telling a real failure from the known noise

- **CPU-heavy cases carry a 30 s describe timeout** since 2026-10-29 (image renders in
  `appIconService` / `brandLogoService`, the tree walks in `rootHelperHintsFullPath` /
  `apiClientReferences` / `panelBundleCollisions`, bash spawns in `rootHelpersHeld`, and the
  integration `workloadSync` / `mapRegionSubnetTags` blocks). Since 2026-12-11 the suite-wide
  default is **15 s per test / 30 s per hook** (`vitest.config.ts`), up from vitest's 5 s / 10 s,
  after ~70 load timeouts of tests that take 1-2 s alone. A timeout at 15 s that passes alone is
  still load: give that describe `{ timeout: 30_000 }` rather than logging it again. A fresh
  `npm ci` tree is slower still on its first run.
- **The shell-script tests spawn `BASH` from `tests/unit/_bash.ts`, never a bare `"bash"`.**
  On Windows a bare `bash` from PowerShell is WSL (`system32\bash.exe`), which cannot see `D:/`
  paths: 74 failures with exit 127 in 8 files until 2026-12-11. The helper resolves Git Bash by
  full path on win32 (`POLARIS_TEST_BASH` overrides it). A new test that runs a deploy script
  imports it. Attribute any other failure by running the same files on `main`.
  When filtering output, collect unique `FAIL` file names (or `--reporter=json
  --outputFile=…`) — never `tail` / `Select-Object -Last N`, which drops files off the list.
- **Never `-t` a name filter across integration files.** Later cases in a file (e.g.
  `llmAssistant`) depend on state an earlier case set up; `-t` skips the setup and the
  dependants fail. Name whole files instead.
- **An integration fixture that creates a Fortinet firewall / switch / AP with a serial races
  the asset-source shadow write** (`shadowWriteAssetSources` in the `db.ts` create hook upserts
  the same `(sourceKind, externalId)` row): a fixture's own `assetSource.create` then fails
  P2002, intermittently. Upsert on `sourceKind_externalId` in the fixture.
- **A new Prisma call on an engine path breaks unit tests with hand-rolled mocks** — the call
  throws inside a `catch` and the case fails as "expected [] to have a length of 1". Grep
  `tests/unit` for the model's mock object (`notification: {`) and add the method.
- **`.catch(() => null)` around a service call hides contract mismatches** a mocked unit test
  cannot see (`findNextAvailableIps` throws 409 when it cannot return the FULL count asked for).
  Such a call needs a real-DB test.

## Tear it down

```
podman rm -f polaris-<slug>_web                                  # the `run -d` web container, if started
podman compose -f compose.dev.yml -p polaris-<slug> down -v      # containers + volumes
rm DEVLOCK
```

`down -v` removes the named `pgdata` and `node_modules` volumes of THIS project only. The main
stack (project `polaris`) is untouched. Delete `DEVLOCK` only after the stack is gone; the merge
protocol refuses a worktree whose `DEVLOCK` is still present.

## Alternative: reuse a spare Postgres container

Older worktrees left containers behind (`podman ps -a`: `polaris-pwa-postgres` on :5434,
`polaris-scriptpub-postgres-1` on :5435 as of 2026-08). `podman start <container>`, then
`podman exec <container> psql -U polaris -d polaris -c "CREATE DATABASE polaris_<slug> OWNER polaris;"`,
point the worktree's `.env` at `localhost:<port>/polaris_<slug>`, `npx prisma migrate deploy`,
`npm run db:seed`. Cheaper than a full stack when only a database is needed; the role is
`polaris`, not `postgres`.

## Gotchas

- Do not set `POLARIS_STATE_DIR` in dev: the wizard writes `.env` under it while `npm run dev`
  reads `/app/.env`, and boot fails with "DATABASE_URL is missing but .setup-complete is present".
- The `polaris_csrf` cookie rotates on login; a curl cookie jar keeps the old line too — read the
  last one, and make one throwaway request after login before the first mutating call.
- `compose.dev.yml` sets `name: polaris`; the `-p` flag overrides it. Omit `-p` and you are
  operating the MAIN dev stack.
- **Anything you park in `.env` reaches every test.** `tests/setup.ts` dotenv-loads it so the
  suite picks up `DATABASE_URL` the way `npm run dev` does, so a var added there for a local
  experiment silently changes test behaviour. `TRUST_PROXY=1` in `.env` (needed when something
  terminates TLS in front of the dev server) breaks `tests/integration/dashServer.test.ts` — the
  case asserting a spoofed `X-Forwarded-For` loses to the socket IP *without* trust proxy — and it
  fails as a bare `socket hang up`, which reads like anything but a leftover env var. Pass such
  vars on the command line instead (`TRUST_PROXY=1 npm run dev`); a real env var survives
  `node --env-file=.env`.
- **Stopping `npm run dev` may not free the port.** Killing the npm wrapper leaves the node child
  listening, so the server you "restarted" never binds and you keep testing the old process with
  the old env. The tell is a config change that appears to have no effect. Check
  `netstat -ano | grep ':<port> .*LISTENING'` and kill that PID directly.
