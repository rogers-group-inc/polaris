# Process roles — runtime behavior

Verbatim from ARCHITECTURE.md → Multi-process architecture (the deployment half is in `.claude/skills/deploy/references/multi-process-deployment.md`).

Polaris can run as one process (default) or split across specialized processes
that coordinate through the shared PostgreSQL + pg-boss queue (the SolarWinds
Orion model: many supervised services + a grouping wrapper). The role is chosen
by `POLARIS_ROLE`; capability gating lives in `src/utils/role.ts` (`roleConfig`),
and `src/app.ts` branches on the capability flags at boot.

| Role | Boots | Notes |
|---|---|---|
| `all` (default, unset) | everything | Local dev (`npm run dev`) — runs everything in one process for fast iteration. Not a production deployment target since Phase 3 (no `polaris.service` unit is shipped). |
| `web` | Express/HTTPS/agent-WS, **all singleton schedulers**, one-shot migrations, pg-boss **producer** connection, **sample/probe write buffers** (the Polaris Agent `/samples` + `/probe-now` endpoints ingest here, so the web role must run the flush tick or agent-sourced rows never persist) | Single instance — the control plane. Owns the in-app updater (restarts the whole group). |
| `monitor` | pg-boss **monitor-queue consumers** + floating pool, sample/probe write buffers | Run **N replicas** — pg-boss hands each job to exactly one worker, so replicas never double-execute. |
| `discovery` | pg-boss **discovery-queue consumer** (`runDiscovery`) | Executes discovery runs off the `polaris-discovery-run` queue. |

**Discovery is queue-backed.** `triggerDiscovery` (route + scheduler) validates,
upserts a `queued` `DiscoveryRun`, and `publishDiscoveryJob`s to the
`polaris-discovery-run` queue (singletonKey = integrationId → one active run per
integration). The discovery worker runs `runDiscovery`, transitioning the
`DiscoveryRun` row (queued → running → completed/aborted/error) and flushing a
progress accumulator to it; the web process reads that row for the
`/discoveries` endpoint, `isDiscoveryRunning`, the slow-run check, and renders
cancel by setting `cancelRequested` (the worker polls it → aborts its local
AbortController). When pg-boss is off (cursor mode), `triggerDiscovery` runs
`runDiscovery` in-process — the single code path across topologies. See
`src/services/discoveryRunState.ts` and `DiscoveryRun` in the domain model.

**Cancel has two tiers.** The abort signal is observed natively by every HTTP
transport under discovery (fgRequest 15s cap, FMG rpc 10s cap + bounded
retries, geocoder 8s) and cooperatively by `syncDhcpSubnets`, which throws
`DiscoveryAbortError` at each `phaseMark` boundary (`utils/errors.ts` —
`name="AbortError"` so the terminal handler counts the run as aborted, not
errored; the `__end__` mark is exempt so a fully-committed sync isn't
discarded). For wedges the signal cannot reach — a Prisma query blocked on a
Postgres lock has no statement timeout, ignores the signal, and keeps the 60s
heartbeat ticking so the reaper never fires either (prod incident 2026-07-20:
one FortiGate held a run "running" 5+ hours through a cancel) —
`discoveryCancelWatchdog` is armed on abort and disarmed in runDiscovery's
finally: if the run hasn't unwound 2 minutes after abort, it logs the stuck
devices, finalizes the row `aborted`, writes `integration.discover.force_exit`,
and exits 1 so systemd restarts the process (same exit-and-restart pattern
as the operator /restart endpoint). Under `all`/cursor-mode-fallback the exit
takes the whole process — matching /restart semantics. Before exiting it
fails the run's own pg-boss job (`queueService.failActiveDiscoveryJobs`):
the discovery queue's singleton policy holds every later run for the
integration behind an `active` job, and a job whose process died stays
`active` until `expireInSeconds` (1 h). The discovery and network-scan
queues also carry a pg-boss job heartbeat (`DISCOVERY_JOB_HEARTBEAT_SECONDS`,
60s; work() refreshes it every 30s), so a job orphaned any other way — OOM
kill, crash, kill -9 — is failed by the supervisor within a couple of
minutes instead of an hour. Prod incident 2026-10-01: a force-exit left the
job `active` and every Discover click queued behind it until it was failed
by hand. retryLimit is 0, so a failed job is never redelivered.

**Singletons** (monitor producer ticks, discovery scheduler, reconcilers,
rollups, prune, one-shot migrations) are pinned to `web`/`all` so they run in
exactly one process; monitor/discovery stay pure consumers.

**Connection budgeting.** Each process opens its own Prisma + pg-boss pool, so
the group footprint ≈ `(monitor replicas + 2) × per-process pool`. Size so it
stays under Postgres `max_connections` (PgBouncer absorbs the Prisma pools but
pg-boss pools always hit Postgres directly). Each process emits
`polaris_db_pool_role_capacity{role}`; the Capacity Advisor's max_connections
model multiplies by `POLARIS_MONITOR_REPLICAS` (and `peakObserved` is already
group-wide via `pg_stat_activity`).

## In-memory caches across roles

Each role is its own process, so a module-level cache written by the web role's save handler is NOT the cache the monitor or discovery role reads. An in-process invalidation call reaches one process. The monitoring-settings resolver's caches therefore expire after 30 seconds (business rule 176, `MONITOR_SETTINGS_CACHE_TTL_MS`), as the server timezone does (rule 170). Any new cache that a role other than the writer reads needs an expiry or a cross-process signal; "invalidate on write" alone is a single-process design.
