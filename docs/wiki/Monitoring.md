# How monitoring works

Polaris polls devices on a cadence you set, over a transport you choose, per
**stream**. Nothing about that is a single global setting — it resolves from a
hierarchy, per stream, per asset.

Companion pages: [Polling methods](Polling-Methods) ·
[Monitor states and down detection](Monitor-States) ·
[Dependency suppression](Dependency-Suppression) ·
[Maintenance windows](Maintenance-Windows).

---

## The eight streams

| Stream | Collects |
|---|---|
| **responseTime** | is it answering, and how fast — the liveness probe |
| **cpuMemory** | CPU and memory utilisation. Two transports also carry **per-core CPU** and a **memory breakdown**, and the System tab splits CPU & Memory into two charts on those (an [Unraid](Integration-Unraid) / [TrueNAS](Integration-TrueNAS) host splits too: per-core CPU, and memory as used against installed RAM; so does a [Proxmox VE](Integration-Proxmox) node: one CPU line, since Proxmox publishes no per-core figures, and memory as Used / ZFS ARC / free): the [Polaris Agent](Polaris-Agent) (per logical core; processes / buffers / cache / free, plus swap or page file, as the guest OS accounts for it) and [vCenter](Integration-vCenter) (per vCPU or physical core; the hypervisor's own bands — ballooned and host-swapped among them). FortiOS, SNMP, WinRM and SSH report one CPU figure and one memory figure and keep the combined chart |
| **temperature** | hardware sensors and their alarm bits |
| **interfaces** | per-port state, counters, PoE, IP, LLDP-adjacent data |
| **lldp** | LLDP neighbours |
| **storage** | filesystems and mounts |
| **processes** | the process / service inventory, plus CPU/RAM for pinned ones |
| **eventLog** | OS event log / journal entries, curated into the audit log |

Each has its own cadence, its own queue and its own worker pool. A slow stream
cannot starve a fast one.

Two other things on an asset are deliberately **not** streams, so they have no
polling method of their own: [path checks](Path-Monitor), which the Polaris
Agent (or the Polaris server) runs on each check's own interval and which never
move the host's state, and the **installed software** list, which the agent
re-reads every six hours and Intune / Azure Arc supply on their discovery runs.

SD-WAN on a FortiGate is not a stream of its own. It is read only where the
interfaces stream resolves to FortiOS REST, but it has its own cadence, queue
and worker pool. The interval is set per integration, 60 seconds by default
(see [Integration-Fortinet](Integration-Fortinet)), not by the interface scrape.

---

## What "monitored" means

`Asset.monitored` is the operator's statement that Polaris should poll this
device. It gates:

- whether the device is polled at all;
- whether it appears in the dashboard's fleet counts;
- **whether any automation may fire about it**
  ([rule 37](Business-Rules#rule-37)).

Four statuses **cannot** carry monitoring — `decommissioned`, `disabled`,
`storage`, `quarantined` ([rule 10](Business-Rules#rule-10)). Staging one of
them clears the flag in every write path.

`quarantined` is on that list because a quarantined device is isolated at the
FortiGate, so **every probe fails by design** — monitoring it would turn a
security action into an outage alert storm about the isolation working. Because
quarantine is reversible, the flag is *parked* and restored on release, so
releasing a quarantine hands the device back with monitoring still on.

`maintenance` is deliberately **not** on the list: a window pauses polling while
`monitored` keeps your intent, so it survives the window.

---

## Cadence

Each stream's interval resolves from the same hierarchy the polling method
does — **per asset → class override → integration → manual tier → hardcoded
floor**. The figure the monitor-settings card reports is the figure you get.

**No** clamp is applied on top — not even dependency suppression: a device
whose parent is dark keeps its response-time probe at the normal interval
([Dependency suppression](Dependency-Suppression#what-suppression-actually-does)).

### What a probe can decline to be

A probe can return `skipped`, which **writes no sample and moves no counter** —
it bumps the cadence anchor alone, so spacing is preserved. The sources:

| Source | Why |
|---|---|
| **vCenter unreachable** | the thing that answers for the device is not the device — one vCenter outage must not down a virtual fleet |
| **FortiManager unreachable** | same reasoning, for the `fortimanager` method |
| **Unraid / TrueNAS host API unreachable** | same reasoning, for the VMs and containers on the `unraid` / `truenas` method (the host itself fails — its own API is the finding) |
| **Proxmox VE API unreachable** | the same, when no configured node address answers: guests on the `proxmox` method are skipped, nodes on it fail. A node its **peers report offline** is not a skip — the cluster answered, and the node probes down |
| **A workload mid-transition** | an Unraid / TrueNAS state such as TrueNAS's *DEPLOYING* says neither up nor down |
| **`responseTimePolling = "disabled"`** | the operator saying *do not poll this* |

**A skip is not a miss**, so N consecutive misses still means N times the
transport actually answered nothing about a device it could reach.

### A re-queued job is not a second reading

The probe queue lets one job queue behind an active job with the same key, and a
batched ICMP chunk can outlive the 5-second publisher tick, so the same poll can
be queued twice, seconds apart. Jobs carry their resolved interval and the worker
re-runs the due check at pickup; a duplicate records nothing at all, so a cycle
never yields **two samples, or two misses toward the threshold**.

---

## Transports, and which ones batch

| Transport | Batching |
|---|---|
| **ICMP** | **batched** — due assets are published as chunks and pinged through one `fping` per distinct timeout, one echo each |
| SNMP | one job per asset — OIDs batch *within* a session, never across hosts |
| SSH / WinRM | one connection per host per tick; interfaces and storage ride the same one |
| REST (FortiOS) | one per asset, **except** two cross-device caches |
| vCenter | two warm caches, one SOAP round trip per integration per tick |
| Unraid / TrueNAS | one cached read of the host's API per integration per 30 s answers every asset on the host |
| Proxmox VE | one cached read of the cluster per integration per 30 s answers every node and guest; per-guest details come from discovery, and storage is re-read at most every 5 minutes |
| Agent | the agent pushes on its own schedule; a deployed agent that goes quiet counts as missed polls ([Monitor states](Monitor-States#an-agent-hosts-silence-is-a-miss)) |

The cross-device batchers matter at scale: **one FortiManager `/dvmdb` read
serves every gate it manages**, the vCenter warm caches answer four streams for
every VM and host in one fetch, and one NAS read answers every container on it.

### Reading timestamps correctly

An ICMP chunk runs until its slowest target times out, which can be a whole
publisher tick. Each reading is recorded at **the instant the echoes were
sent**, not when the chunk finished.

---

## Vendor SNMP telemetry needs two things you supply

Standard SNMP covers a lot — interfaces, LLDP, PoE, bridge and VLAN tables,
`hrStorage`, ENTITY sensors — and Polaris bakes the IETF and IEEE MIBs those live
in into the product, so they work the moment SNMP does. Those are fixed: they
cannot be edited or deleted, and they change when you update Polaris.

CPU, memory, hardware sensors and flash on network gear are different. Almost
every vendor publishes them only in its **own** MIB. Polaris ships Cisco's — but
*into the MIB Database* rather than baked in, so they sit alongside anything you
upload and you can delete them, and only on a **fresh install**; an upgrade
leaves your MIB Database exactly as you curated it. For every other vendor, two
pieces have to be in place:

1. **The vendor's MIB**, uploaded at Server Settings → Credentials → MIB
   Database. This supplies the OID *number* behind a symbol name. Keeping it as
   an upload rather than baking it in means a vendor adding or moving an object
   is a MIB upload, not a wait for a Polaris release. A MIB file can be up to
   6 MiB, room for a vendor that ships one large module (APC / Schneider
   Electric's PowerNet-MIB is about 3 MB). A vendor MIB is offered to a
   profile, and resolves for an asset, only when the manufacturer names match.
   The upload form's Manufacturer picker lists the manufacturers in your
   inventory first, most devices first, each with its device count (for
   example "APC · 8 devices"), so picking from it gets the name right. When
   devices report a vendor under a long or odd name, add a **Manufacturer
   Alias** (MAC & Vendor Identification) mapping it to the short one. Polaris
   rewrites the name on every asset and MIB write, so the devices, the MIB and
   the profile all end up under the same name.
2. **A manufacturer profile**, at Server Settings → Credentials → Manufacturer
   Profiles. This says which symbol *is* the CPU, which pair *is* the memory,
   and so on.

A profile is an **override** of what the generic MIBs already do, so Polaris
ships one only where there is something to override, and only for a
manufacturer whose MIB it also ships. MikroTik is the illustrative counter-case:
RouterOS reports CPU, memory and storage through HOST-RESOURCES-MIB, which
Polaris already reads, so there is nothing for a profile to override and none is
shipped. A vendor the generic MIBs already answer needs neither a profile nor
its MIB.

For anything else you create the profile once. The symbol names for the common
vendors, and where to get each MIB, are in the install guide's *"A vendor's SNMP
CPU / memory / storage is empty"* section — and the shipped Cisco profile is a
worked example to copy, which is half of why it ships. The step-by-step guide to
building one, row by row, is [Manufacturer Profiles](Manufacturer-Profiles).

**Also applies when** (on a profile's header) lets one profile cover devices
that report a different manufacturer name: for example `aruba|procurve` on an
HP profile, for switches that say "Aruba Networks". It is a pattern, matched
without regard to case against the device's manufacturer and its OS. It is used only for a device that has no profile under
its own manufacturer name, so it never takes a device from another profile. A
device it covers gets everything the profile defines: its metric rows, its
custom widgets, and its MIBs. Upload the profile's MIBs under the profile's
name, the same as for any other device of that profile. A MIB uploaded for the
device's own manufacturer and model still takes priority. See
[Business Rules](Business-Rules#rule-131).

**The Symbol box filters as you type.** Once a row or widget has a MIB, click
Symbol and type any part of the name: matches that start with your text are
listed first, then names that contain it. The arrow keys and Enter pick one. A
name that isn't in that MIB's list for the chosen symbol type is outlined in
red. Changing the MIB or the symbol type clears a symbol the new list doesn't
have.

**Profiles can be edited as code, exported and imported.** **View Code** on a
profile's header opens the whole profile as JSON: its settings, metric rows,
per-type and per-model rows, custom widgets and Manufacturer Profile tab layout.
- **Save changes** makes the profile match the JSON. A row you remove is
  deleted (a metric row goes back to the built-in default), and Polaris lists
  those deletions for you to confirm first. Keep each row's `id` when editing it,
  so a widget keeps its per-device switches and history. A row without an `id`
  is added. MIB and credential names must exist on this install.
- **Export** downloads the JSON as a file another install can import. The file
  names the MIBs it uses but does not contain them, and holds no passwords or
  per-device settings, so it is safe to share.
- **Copy** copies exactly what is shown.

**Import…** (beside **+ Add Manufacturer**) reads such a file and lists
everything in it with a checkbox. Each item says whether it would add something
new or **replace** what is already there. A MIB the file needs that isn't
uploaded here is named at the top. Widgets that need it can't be imported until
you upload it; metric rows import but won't resolve. An HTTP check whose
credential has no match here imports without authentication. Only the ticked
items are imported, into the profile for that manufacturer (created if there
is none).

**A custom widget polls only the devices you switch it on for.** When you save
a new widget, Polaris lists every device it applies to (every device the
profile covers, including through **Also applies when**, narrowed by the
widget's model pattern if it has one) with a
checkbox each. Tick the devices to start polling it on and press **Enable**,
or **Skip for now**. Until then the widget shows on those devices' Manufacturer
tab but collects nothing. The widget's **Devices…** button reopens the same
list later, with the current choices ticked; unticking a device stops polling
it and keeps what was already collected. Both need `assets:write` as well as
the Manufacturer Profiles permission. A switched-on widget polls on each
device's hardware-sensor interval.

**The Transform column only appears where Polaris applies it.** Today that is a
scalar **Temperature** row, which offers **Tenths → Units** for a sensor that
reports tenths of a degree (MikroTik's temperature objects report 315 for
31.5 °C). Other metric rows show "—" instead of a dropdown. Double-scalar rows
still offer their combiner, because it says which two readings the row's
symbols are. Custom widgets offer the full list. Polaris always stores and
alerts in Celsius; the install's temperature-unit setting converts only what you
see.

**A Hardware Sensors row of type table reads a vendor's whole sensor table.** Use
it when a device lists its sensors in its own MIB rather than in the standard
ENTITY-SENSOR-MIB, which Polaris always tries first. The row's **Symbol** is the
table's value column. Under it, fill in:
- **Name column**: the column that names each row ("CPU Temp", "FAN 1"). Without
  one, rows are named by their index.
- **Alarm column** (optional), and when it means alarm: *not 0*, *is 0*, *is one
  of* / *is not one of* a list of values, or *at least* / *at most* a number.
- **Class** (optional): what every row measures, for a table whose row names
  don't say (a UPS's "Probe 1" is a temperature). Left on *from row name*,
  Polaris works it out from each name.
- **Scale** (optional): *tenths → units* for a column that reports tenths.

All the column symbols come from the same MIB, and the row's MIB cell flags any
that don't resolve. FortiGate's table is the worked example: value
`fgHwSensorEntValue`, name `fgHwSensorEntName`, alarm `fgHwSensorEntAlarmStatus`,
alarm when *not 0*. Polaris reads a sensor table only for a row that names one,
so an SNMP-polled FortiGate shows its sensors once its Fortinet profile has this
row and FORTINET-FORTIGATE-MIB (with FORTINET-CORE-MIB) is uploaded. See
[Business Rules](Business-Rules#rule-132).

**Both shipped pieces are yours to delete.** Removing a shipped MIB leaves its
profile's rows reading *unresolved* and names the module to re-upload; removing a
shipped profile falls back to the generic MIBs. Either way the device keeps being
monitored — you lose the vendor-specific figures, not the monitoring.

Three things worth knowing when you build one:

- **FortiGate MIBs come from the FortiGate.** System → SNMP has download links
  for the FortiGate and Fortinet Core MIB files, so no support account is needed.
  FortiSwitch and FortiAP MIBs are support-portal downloads.
- **Scope a row by device type, not just by model.** A row keyed on a model
  regex only matches an asset whose model actually states the family, and
  FortiSwitches often arrive with an empty model. Adding the same row again
  scoped to a device type covers those. Where both exist, a stated model wins —
  so an asset that discovery typed wrongly still routes by what it says it is.
- **A pattern that repeats a repeat is refused on save.** The profile's "also
  applies when" pattern, a row's model pattern and a model parse pattern run
  against every device's SNMP text on every poll, and a pattern such as
  `(.+)+` can take effectively forever on some inputs — stalling monitoring
  rather than slowing it. Polaris refuses any pattern that puts `+`, `*` or
  `{n,}` on a group already containing one, and names the part to rewrite.
  The check is deliberately cautious, so it also refuses a few patterns that
  would have been fine (`(v\d+)+`); write those without the outer repeat.

A profile row that cannot resolve says so: its MIB cell reads *unresolved* and
names the module still missing, the profile header shows **N UNRESOLVED**, and
one warning Event per profile appears in the Events log at startup. Nothing
needs restarting once a MIB lands — collection resumes on the next cadence.

---

## Packet loss is a separate measurement

A **uniform burst of 5 echoes at every eligible asset each cycle** — `down`
and dependency-suppressed devices included — batched through `fping` (one
process per 500 targets), falling back to per-host `ping` bursts where `fping`
is not available.

Two things about it ([rule 30](Business-Rules#rule-30)):

- **It never records a probe result.** ICMP does not authenticate the device it
  reaches, so the sweep informs the loss ratio and **can never move
  `monitorStatus`**.
- **It is uniform** — every eligible asset, every cycle, not only while an
  asset looks unhealthy, which would itself be a sampling bias.

"`fping` not available" covers **not installed** *and* installed-but-unexecutable:
on Debian, `fping` and `ping` carry `cap_net_raw=ep`, so a process without
`CAP_NET_RAW` fails at exec.

**A device monitored by name.** When an asset has no address and is pinged by
its DNS name, Polaris resolves the name itself and pings the address. A name
that does not resolve is skipped for that cycle: it records no reading rather
than 100% loss, and it does not slow the sweep for other devices. Polaris
remembers the answer for a few minutes (ten when the name failed), so a DNS fix
can take up to ten minutes to show.

---

## Credentials

A polling method needing authentication walks four tiers, most specific first:

```
per-stream asset credential
  → the asset's generic monitor credential
    → the class override's per-stream credential
      → the integration's fallback
```

The integration fallback is: FortiManager / FortiGate firewalls read the
integration's SNMP credential or its stored API token; AD-discovered hosts read
the integration's bind DN and password.

**The asset's credential picker is type-agnostic** — you pair it with the
polling method you chose. A mismatch is allowed and falls through to a clear
error at probe time ("No WinRM credential selected"), rather than being refused
at save.

### Per-asset FortiOS REST credentials

An integration's API token is fleet-wide by construction — the field's own hint
says it must be the same across all managed FortiGates. For a fleet where each
gate carries its own api-user, a `restapi`-typed credential selected on an
asset's stream is preferred. It contributes **authentication, port and TLS
verification only — the target stays the asset's own address**, so one
credential mistakenly selected on twenty gates cannot poll one device and file
its CPU under all twenty.

**A stored credential stays in force when you set the stream back to
"Inherit".** It is applied whenever the inherited method takes that credential
type. The modal therefore shows the Credential picker on any stream that stores
one, with a note saying so, even on "Inherit". To stop using it, choose
**Source default**. Hiding the picker on "Inherit" would make the stream read as
"nothing set" while Polaris kept sending the stored token, and a stale one can
lock the server out of that gate's API ([rule 96](Business-Rules#rule-96)).

### How Polaris paces FortiOS REST calls

FortiOS 7.6 locks a **source IP** out of API-key access after a few failed
authorizations (`admin-lockout-threshold`, default 3), and doubles the lockout
each time it repeats. Fortinet counts every non-OK answer as a failure,
including transient ones during an HA transition or an upgrade. Everything
Polaris does to a gate comes from one source IP, so a lockout stops discovery,
monitoring, pushes and the Query API tool together. To stay clear of it
([rule 96](Business-Rules#rule-96)):

- **At most 2 requests are in flight to one gate at a time**
  (`POLARIS_FORTIOS_PER_GATE_CONCURRENCY`, per Polaris process). One bad moment
  then costs at most two failures, not a burst that trips the threshold.
- **After a 401, Polaris sends that gate nothing for a while**: 60 seconds,
  doubling on each consecutive 401 up to 30 minutes, and ending at the first
  answer that is not a 401. Requests during the pause fail at once with
  *"Polaris has paused requests to this FortiGate"* and never reach the gate.
- **A probe Polaris did not send is not a missed poll.** A paused gate's REST
  response-time probe, and the controller probe for the switches and APs behind
  it, are recorded as skipped. A token problem does not mark the gate and its
  whole site down.

---

## Compatibility vs capability

Two different questions, and Polaris checks both:

- **Compatibility** — is this method *meaningful* for this source kind?
- **Capability** — does the **collector actually exist**?

A method with no collector would leave a stream in permanent quiet — resolving
fine and collecting nothing while the tick records success. So the validators **warn**
(not refuse — a 400 would punish re-saving an existing value), the dropdowns
stop offering the combination, and an audit names what is already stored. One
case is a hard refusal: **ICMP on a non-response-time stream** via the
per-asset route.

What has no collector today:

| Method | Not collected |
|---|---|
| `icmp` | anything but response time |
| `ssh` / `winrm` | temperature, LLDP |
| `snmp` | processes (declared, not implemented), event log |
| `agent` | LLDP |
| `rest_api` on a FortiGate | storage, processes, event log |
| `rest_api` on a managed FortiSwitch / FortiAP | anything but response time — plus CPU / memory and temperature on an AP, which ride the parent gate's controller table |
| `rest_api` outside Fortinet | anything but response time |

---

## Sub-asset pinning

Interfaces, IPsec tunnels and storage mounts each have a pin array on the asset.
**The pin is a gate on alerting, never a side effect of retention**
([rule 57](Business-Rules#rule-57)) — every stream writes samples for unpinned
members too, permanently inside the engine's lookback.

An unpinned member **never alerts**, and there is no opt-out. Un-pinning is how
alerting stops.

Storage is where this matters most: a device reports every filesystem it has,
so without the pin gate a fleet-wide "disk over 90 %" automation would alert on
removable volumes, ISO mounts, recovery partitions, mapped network drives and
archive shares that are **full by design**.

Pin from the asset's own tabs, from an integration's auto-monitor pass
(additive only), or in bulk from
[Assets → Settings → Mass Pinning](Assets#mass-pinning) (which can also unpin).

---

## Samples, rollups and retention

Samples land in TimescaleDB hypertables and are rolled up hourly and daily.
Retention is tiered and configured at **Server Settings → Retention**.

Each hourly and daily summary covers exactly one clock hour or one UTC day. It
keeps the average, minimum and maximum of a reading (counters keep their first
and last values, from which throughput is worked out), plus each CPU core's
average and peak and each monitored interface's peak throughput between two
polls. A chart on a range that reads these summaries draws the average as its
line and the peak as a dashed max line ([Assets → System](Assets#system)).

Prune is by `drop_chunks`, never by row delete — sample tables carry **no
foreign key to Asset** and are never row-updated where a row could sit in a
compressed chunk. That is why deleting an asset does not cascade into its
history.

**Server Settings → Maintenance** reports a capacity snapshot, a steady-state
size projection and a disk forecast, all measured on your install.

---

## Observability

Polaris exports Prometheus metrics at `GET /metrics`, gated by `METRICS_TOKEN`
when set and additionally by an nginx `allow` block in production. Grafana
dashboards ship in
[`docs/grafana/`](https://github.com/rogers-group-inc/polaris/tree/main/docs/grafana).

`GET /health` answers 200 whenever the process is up and **checks nothing at
all** — the setup wizard polls it before a database exists, so a database check
here would deadlock provisioning.

`GET /health/ready` is the one a **load balancer** should monitor: 200 only when
the local PostgreSQL is a **writable primary**, otherwise 503 with a reason
(`in-recovery`, `db-error`, `timeout`). It runs on its own one-connection pool
over the direct database URL, never the application pool — a saturated pool must
not be able to flap a healthy site out of a load balancer.
