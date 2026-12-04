# Polaris Agent

Lightweight Go binary installed on remote hosts (Linux/macOS/Windows × amd64/arm64) that pushes monitoring samples back to Polaris. Generic across deployments — per-install identity lives in `agent.conf`.

## Building

```sh
go mod tidy     # one-time: resolve dependency checksums into go.sum
make all        # produce all 6 platform binaries under dist/<version>/
make dev        # local-arch build for quick iteration (./polaris-agent)
```

Binaries are static (`CGO_ENABLED=0`); copying one file to the target host is sufficient.

Direct dependencies (agent/go.mod): `github.com/gorilla/websocket` (the outbound pull-side WebSocket), `github.com/shirou/gopsutil/v3` (the OS readings behind the sample streams), `github.com/yusufpapurcu/wmi` (Windows WMI queries) and `golang.org/x/sys` (the syscall layer under both). The HTTP push path uses only stdlib `net/http`. Checks: `make fmt-check vet test` (run on Linux or in CI — see the Makefile).

## Configuration

Written by `agentInstallService` on the Polaris server side at install time. Operators don't edit it by hand.

```ini
# /etc/polaris-agent/agent.conf  (Linux/macOS)
# %ProgramData%\Polaris\agent\agent.conf  (Windows)

server_url       = https://polaris.example.com:3000
cert_fingerprint = sha256:ab12cd34...      # leaf SHA-256, pinned at install
bearer_token     = polaris_xK9rT2pQwL...   # populated by /enroll on first run
enrollment_token = polaris_...             # one-shot; consumed on first /enroll
agent_id         = 7f2e9a1c-...            # assetId, used for WS subprotocol
```

Optional knobs (defaults if omitted):

```ini
response_time_interval_sec      = 60
heartbeat_interval_sec          = 300
software_inventory_interval_sec = 21600   # installed-software list (0.24.0)
```

A cadence set here is the INTERVAL, not the phase. Each loop starts at its
own offset inside the first minute (`loopPhaseSec` in `main.go`) plus one
random slide drawn per process, so loops sharing a cadence never fire on the
same tick and a fleet deployed in one batch does not reach the server in
lockstep. Adding a loop means adding its phase — `pacing_test.go` fails
otherwise, on purpose.

## Running

The install script registers the agent as a system service:

| OS | Mechanism |
|---|---|
| Linux | systemd unit at `/etc/systemd/system/polaris-agent.service` (Phase 4) |
| macOS | launchd LaunchDaemon at `/Library/LaunchDaemons/com.polaris.agent.plist` (Phase 4) |
| Windows | Windows Service via `New-Service` (Phase 4) |

For development you can run the binary directly:

```sh
./polaris-agent -conf /path/to/agent.conf
```

## Wire protocol

| Endpoint | Method | Auth |
|---|---|---|
| `/api/v1/agents/enroll` | POST | enrollment token in body (one-shot) |
| `/api/v1/agents/samples` | POST | bearer (Authorization header) |
| `/api/v1/agents/heartbeat` | POST | bearer |
| `/api/v1/agents/config` | GET | bearer; `If-None-Match` short-circuit |
| `/api/v1/agents/ws` | WS upgrade | bearer in `Sec-WebSocket-Protocol` (Phase 3b) |

### The `telemetry` sample

The host CPU/memory row (`internal/collectors/telemetry.go`) carries more than
the aggregate pair every other transport can produce. Fields beyond
`cpuPct` / `memPct` / `memUsedBytes` / `memTotalBytes` are agent-only and null
on every server-side collector:

**`cpuPct` and `cpuCorePcts` are interval means, not samples.**
`internal/collectors/cputimes.go` reads the kernel's cumulative per-core
counters and reports the delta since the previous pass, so the figure covers
the whole telemetry cadence and the collector never blocks — the loop's
cadence is the averaging window. Until agent 0.20.0 this was a 1-second
blocking window once a minute, which on a single-vCPU VM reported the agent's
own colliding collectors as host load. Read that file's header before
changing anything here.

| Field | Meaning |
|---|---|
| `cpuCorePcts` | Per-logical-core utilisation, array index = core id, one decimal. Capped at 512 cores (the server's Zod schema refuses more). Omitted entirely — not sent as `[]` — when the per-core read fails. Stored on the DETAIL tier only; the hourly/daily rollups carry the aggregate alone. |
| `memBuffersBytes` / `memCachedBytes` / `memFreeBytes` | The memory bands `memUsedBytes` is not. Reconciled per-OS by `internal/collectors/meminfo.go` so that **used + buffers + cached + free == total, exactly**, on Linux, Windows and macOS alike. Sent as a set or not at all. |
| `swapUsedBytes` / `swapTotalBytes` | Swap (Linux) / **page file** (Windows). Not part of the four-band sum. |

Two per-OS traps `meminfo.go` exists to absorb, and which any change there has
to keep absorbing:

- **Windows reports no cache through the API gopsutil uses.**
  `GlobalMemoryStatusEx` folds free and standby together into `ullAvailPhys`,
  so `VirtualMemoryStat.Cached` is 0 on every Windows host. The real figure is
  `PERFORMANCE_INFORMATION.SystemCache` from `GetPerformanceInfo`, **in pages**
  — multiply by `PageSize` or you report a ~4096× cache.
- **`mem.SwapMemory()` is the COMMIT CHARGE on Windows**, not the page file.
  Commit charge counts every private committed page whether or not it was ever
  written to disk, so a healthy host reads several GB "swapped" against a
  nearly empty page file. The page file itself comes from `EnumPageFilesW`.

### Path checks (`pathCheck` + `pathCheckTraceroute` streams, 0.21.0)

The server ships each agent the checks it runs in `GET /config` →
`pathChecks` (`transport.PathCheckDef`; empty below 0.21.0 or
when the host runs none — the list is the enable signal). One 60 s loop
(`cmd/polaris-agent/path_check.go`, phase 16) runs the checks that are due on
a pool of 4, and pushes one batch per stream. The probes are in
`internal/collectors/path_check*.go`.

- **Kinds**: `http` / `https` (one GET, status judged before body, redirects
  never followed, body capped at 64 KB, SHA-256 of the capped body always, a
  4 KB excerpt only on failure or when the check keeps it), `tcp` (connect
  time), `icmp` (one echo).
- **Its own HTTP client**, never the pinned Polaris transport: normal chain
  validation (unless `verifyTls: false`), no proxy, HTTP/1.1, no keep-alive,
  `User-Agent: polaris-agent/<version>`, no authentication. The leaf
  certificate is reported even when verification fails.
- **Refused targets**: loopback, link-local (incl. cloud metadata), unspecified
  and multicast, checked AFTER DNS resolution; IPv6 is not supported in v1.
  Any definition outside the schema is refused without probing
  (`ValidateCheckDef`).
- **No privilege needed.** Linux traceroute uses UDP probes with `IP_TTL` +
  `IP_RECVERR`, reading ICMP errors from the socket error queue (the tracepath
  technique); Linux ICMP echo uses a datagram ICMP socket, which works where
  `net.ipv4.ping_group_range` includes the service's GID (systemd ≥ 243 default:
  RHEL 9, Ubuntu 22.04+). Where it does not, the sample carries exactly
  `icmp unsupported on this host (ping_group_range)`. Windows uses
  `IcmpSendEcho2` (what `ping` / `tracert` use). macOS: ICMP echo yes,
  traceroute not in v1.
- **Traceroute cadence**: the first run of a definition (baseline), every Nth
  run (default 5), immediately when a run fails after a pass, and immediately
  when a run passes after a fail (the recovery — the resolved email's path
  graph is drawn from it; agent 0.29.2). Up to 8 TTLs
  in flight, stops at the destination, a hard ICMP error, 8 silent TTLs or
  `maxHops`; reverse DNS per hop (1 s each, 3 s total).
- **Budget**: the loop has its own 55 s tick budget rather than the shared 30 s
  `collectionTimeout` (everything here is context-cancellable). A check that
  cannot start in time stays due and one log line says so.
- Results describe the path from the host — the server never lets them touch
  the host's `monitorStatus` (business rule 85).

### Installed software (`softwareInventory` stream, 0.24.0)

The full installed-program list, for the asset's Software tab. One loop
(`softwareInventoryLoop` in `main.go`, phase 23) wakes every 5 minutes and
collects only when the server's `/config` carries `streams.software.enabled`
(off until the first `/config`, and against a server too old to send the
block) and 6 hours (`software_inventory_interval_sec`) have passed since the
last attempt. The readers are in `internal/collectors/software*.go`.

- **Windows**: the HKLM `Uninstall` registry keys in both the 64-bit and the
  32-bit (WOW6432Node) views — the list *Apps & features* draws from.
  Entries with no `DisplayName`, `SystemComponent=1`, a `ParentKeyName` or an
  update `ReleaseType` are skipped; `EstimatedSize` is KiB. Never
  `Win32_Product` (enumerating it makes Windows Installer consistency-check
  every MSI package). Per-user installs (HKU) are not read.
- **Linux**: `dpkg-query` when the host has dpkg, else `rpm`, with a 60 s
  subprocess timeout. Only installed dpkg states (`ii` / `hi`); `gpg-pubkey`
  skipped; an rpm epoch is kept as `E:V-R`.
- The collector has `2 × collectionTimeout`. A nil result (no supported
  package database, or the read failed) is never pushed — the server treats
  an empty list as "nothing installed" and deletes the stored inventory.

## Security

- **TLS leaf pinning** — agent does NOT trust system roots; only the SHA-256 baked into `agent.conf` at install time matches. Rotating the pin requires the operator to re-run install with a re-keyed Polaris server.
- **Per-agent bearer** — bound to a single `assetId` server-side. A stolen bearer can only write samples for the one asset it was issued for.
- **Config file mode 0600** — the bearer is the only sensitive material on disk; only the agent's service user reads it.

## Phasing

| Phase | Adds |
|---|---|
| 3a | HTTP push: enroll, samples (responseTime), heartbeat, config-fetch |
| 3b (current) | WebSocket pull side: outbound dial w/ pinned TLS, reconnect-with-backoff, refresh-config, commands-pending, collect-service-log (0.30.0: one service-log pass now, for the log panel's Refresh; the payload is ignored and only monitored units are read) (the probe-now request/response pair was removed in 0.28.3 — never sent by the server, and it only answered the response-time stream) |
| 7e (0.30.0) | Per-monitored-unit log (`serviceLog` stream): the first read of a Linux unit's journal backfills the newest 50 entries (`serviceLogBackfill`, as Windows already did) instead of seeding at the tail; a pass runs on the 60 s timer or on a `collect-service-log` frame, serialised so two never push the same lines |
| 4 | Remote install via SSH/WinRM from the Polaris UI |
| 5 | Telemetry / interfaces / storage / LLDP collectors |
| 6 | OS event-log collector (opt-in `eventLog` stream): wevtutil (Windows) / journalctl (Linux), per-channel cursor in `eventlog-cursors.json`, server-pushed enable flag + curation filter honored via `applyServerStreams`. Server curates entries into the audit Events tab. From 0.31.0 a `powerEvents` flag (rule 208) widens the query by the fixed shutdown / restart / power-button set (Windows provider + event id in the XPath; Linux `PRIORITY=` matches OR-ed with `SYSLOG_IDENTIFIER=systemd-logind`) and keeps those entries at any level. |
| 7 | Process inventory (`processInventory` stream, gated on `processes` stream = agent): gopsutil enumeration aggregated by program name, current-state full-replace into the asset Services tab's *Include processes* view. From 0.22.1 `cpuPct` is the mean since the previous inventory scrape (per-PID CPU-time baselines, `intervalCPUPct`) instead of gopsutil's average-since-start; the first scrape after the agent starts carries none. The high-CPU alert email ranks its top-5 list from it. |
| 7b | Per-pinned-program CPU/RAM telemetry (`processTelemetry` stream, 1/min): CPU as the delta of each pinned PID's cumulative CPU time since the previous pass (no blocking window since 0.28.4; a PID seen for the first time falls back to a short prime→sleep→read), summed by name, into the AssetProcessSample time-series. Pinned set + log config delivered via `/config`'s `pinnedProcesses`. |
| 7c | Per-pinned-program log tailing (`processLog` stream): journald-by-`_COMM` (Linux, cursored) + cross-platform file-glob tailing (per-file byte offset; rotation-aware), per `pinnedProcesses[].logSource`/`logPathGlob`. Cursors in `processlog-cursors.json`; first run seeds at tail (no history dump). |
| 7d (0.22.0) | Service inventory (`serviceInventory` stream) carries per-service `cpuPct` (mean since the previous scrape; systemd `CPUUsageNSec`, else the main PID; Windows the service process) and Windows `memBytes` / `mainProcess` / `description` / `auto-delayed` start mode. Pinned-service logs (`serviceLog` stream) now read on Windows too: the service's Event Log entries via `wevtutil /f:RenderedXml` (SCM entries naming it in System + its own event source in System/Application), cursor = highest EventRecordID per unit per channel in `servicelog-cursors.json`, first read backfills the newest 50. |
| 10 (0.24.0) | Installed-software inventory (`softwareInventory` stream, server-gated by `streams.software`): HKLM Uninstall keys (both registry views) on Windows, `dpkg-query` / `rpm` on Linux, every 6 h on a 5-minute wake at phase 23 (see *Installed software* above). |
| 9 (0.21.0) | Agent-run path checks: `pathCheck` + `pathCheckTraceroute` streams, server-shipped definitions in `/config` → `pathChecks`, unprivileged ICMP / traceroute (see *Path checks* above). |
| 8 | Process control (Phase 4): service/unit resolution in the inventory collector (Linux `/proc/<pid>/cgroup` → `*.service`; Windows `tasklist /svc` → service short-name) sets `controllable`. `commandLoop` polls `GET /agents/commands`, executes via `systemctl <action> <unit>` (Linux) / `net stop|start` + `sc query` (Windows), and reports to `POST /agents/command-result`. Action + target re-validated agent-side (strict charset, exec-with-args — no shell). Operator-initiated only. |
