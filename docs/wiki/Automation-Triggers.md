# Automation triggers and conditions

Step 3 of the wizard. What the automation watches, at what severity.

---

## The trigger kinds

| Kind | Watches | Scoped to devices? |
|---|---|---|
| **Asset metric** | a number a device reports | yes |
| **Asset state** | a field on the Asset row, or a per-dimension state | yes |
| **Path Monitor** | a [path check](Path-Monitor)'s results, or its route changing | agent hosts only, plus the Polaris server if ticked |
| **Host metric** | the Polaris server's own health | **no** |
| **Event** | an audit Event arriving | yes |
| **Change** | a tracked field changing | yes |
| **Composite** | a tree of the above | yes (device-kind) |

In the wizard the **Trigger type** dropdown groups these: *Device conditions*
(asset metric, asset state, and trees of them), *Path Monitor*, *Polaris host
conditions*, *Audit event match* and *Change detection*.

---

## Asset metric

A number, compared against a threshold. With **average**, **minimum**, **maximum** or
**median**, it is taken over exactly the window you set; if the device is polled less often than
that, its newest reading is used. See [rule 178](Business-Rules#rule-178).

| Metric | Unit | Dimension |
|---|---|---|
| `cpuPct` — CPU utilization | % | — |
| `cpuCorePct` — **CPU core utilization** | % | — (one alert per device, naming the hot cores — see below) |
| `memPct` — Memory utilization | % | — |
| `memUsedBytes` — Memory used | bytes | — |
| `memDaysUntilFull` — **Days until memory full** | days | — (a forecast — see below) |
| `memForecastPct` — **Memory forecast** | % | — (a forecast over a horizon — see below) |
| `sessionCount` — Active sessions | — | — |
| `responseTimeMs` — Response time | ms | — |
| `uptimeSec` — Uptime | sec | — |
| `probeLossPct` — Packet loss (probe) | % | — (windowed ratio — see below) |
| `hwSensorValue` — Hardware sensor value | sensor's own | sensor class, sensor name |
| `hwSensorAlarm` — **Hardware sensor alarm** | 0/1 | sensor class, sensor name |
| `apChannelUtilPct` — **Wireless channel utilization** | % | radio band (2.4GHz, 5GHz or 6GHz). One alert per FortiAP radio; needs the AP's CPU & memory polled over REST API ([rule 204](Business-Rules#rule-204)). Its thresholds are drawn on the radio's utilization graph (click the radio on the Wireless tab), and its alert email carries that radio's graphs. *Above 70 sustained for 10 polls* reads "busy for about ten minutes" at a 60-second CPU & memory interval |
| `storageUsedPct` / `storageUsedBytes` — **Storage used** | % / KB, MB, GB, TB | mount path (one condition in the builder — see below) |
| `storageDaysUntilFull` | days | mount path |
| `ifInErrorRate` / `ifOutErrorRate` | errors/s | interface name |
| `fcCrcErrorRate` / `fcLinkFailureRate` / `fcSyncLossRate` / `fcSignalLossRate` / `fcInvalidTxWordRate` — **FC port … rate** | per minute | interface name (monitored fibre-channel ports only — [rule 159a](Business-Rules#rule-159a)) |
| `ifInBps` / `ifOutBps` | bps | interface name |
| `sdwanLatencyMs` / `sdwanJitterMs` / `sdwanPacketLoss` | ms / ms / % | health check, member |
| `ipsecThroughputBps` | bps | tunnel name |
| `customWidgetValue` — **Custom widget value** | the widget's own | widget (a gauge, line or HTTP-check widget, picked by name) |
| `customWidgetLevel` — **Custom widget level** | 0 normal, 1 warning, 2 critical | widget (optional — leave it empty to cover every widget whose profile sets a Warning at or Critical at level; [rule 181](Business-Rules#rule-181)). *At or above 1* alerts on warning; add a severity band at 2 for critical. The alert reads "Bank 2 Current is in critical state" |
| `customStateValue` — Device state flag | 0/1 | state probe, row |
| `entityRowState` — **Table row state** | 0 healthy, 1 problem | table, row (both optional). One alert per row of a *table with history* ([rule 202](Business-Rules#rule-202)): a virtual server, an outlet, a peer. A row switched off on purpose is not a problem. The alert reads "vs_reports_443 is in a problem state" |
| `entityRowLevel` — **Table row level** | 0 normal, 1 warning, 2 critical | table, row (both optional). Each row is read against the warning and critical levels on its own value columns. *At or above 1* alerts on warning; add a severity band at 2 for critical |

The path check metrics are not here — they have their own trigger type,
[Path Monitor](#path-monitor).

**Storage used** is one condition in the builder, with a unit select beside
the value: **%** of the filesystem, or an amount used in **KB**, **MB**,
**GB** or **TB** (1024-based, the same figures the asset's storage table
shows). Percent is stored as `storageUsedPct`; a size is stored as
`storageUsedBytes` in bytes, and reads back in the largest unit that keeps the
value at 1 or more. Severity levels share the condition's choice between
percent and size, but each can state its size in its own unit. The clear
threshold on the reset step is in the fire threshold's unit.

**Days until memory full** (`memDaysUntilFull`) is a forecast — the same one
the asset's memory chart draws ([Memory forecast](Assets#memory-forecast)):
the 30-day trend of the daily average of memory in use, projected to 100%.
Alert on it with **≤**, e.g. *Days until memory full ≤ 14*. It is one reading
per device, and only for a host whose memory is growing with at least 7 days
of history — a flat, shrinking or new host has no reading, so the automation
stays silent for it. Like `storageDaysUntilFull` it moves about once a day:
aggregation and a hold count add nothing to it. The alert email draws the
memory forecast chart (below) instead of the CPU and memory charts, and on a
host that reports its processes lists the programs holding the most memory.

**Memory forecast** (`memForecastPct`) asks the same trend a different
question: *how many days until memory reaches the next severity level?* The
condition row has a **projected to be reached within N days** box in place of
the aggregation (14 by default, 1–365). The levels it counts down to come
from one of two places, picked in the **using** list beside the days:

- **its own levels**: the condition's value and each severity level's value
  are memory percentages, set here.
- **the levels of «a memory utilization automation»**: the forecast uses that
  automation's percentages and severities, for example *serious ≥ 85 %,
  critical ≥ 90 %*. The row hides its own value, lists the levels it will use,
  and the severity controls are handed over. Change a percentage on that
  automation and the forecast follows it at once. Only an automation with a
  single **Memory utilization** condition compared with **>** or **≥** is
  offered. If it is later deleted, the forecast keeps the levels it last
  copied.

The alert always counts down to the **next level the device has not reached
yet**, and fires at that level's severity when it is due inside the window.
With serious at 85 % and critical at 90 %, a host at 80 % growing half a point
a day raises a **serious** alert reading *SYCAMORE-61F-1 — Days until Serious:
10*. Once it passes 85 % the same alert moves to **critical** and reads
*Days until Critical: N*. Once it is past every level the forecast goes quiet,
because the memory utilization automation already says so. A level due later
than the window says nothing yet.

A **reboot restarts the forecast**. Restarting a host empties its memory, so
the trend before it no longer applies. Polaris sees the reboot in the
device's uptime, fits only the days since, and ends a forecast alert that
is up. It has no forecast again until it has 7 days of history of its own.
This applies to **Days until memory full** too. A device that reports no
uptime (ICMP, SSH or WinRM probes alone) keeps its 30-day trend.

The countdown stays current while the alert is up. Each day the trend holds,
the same alert's message and the reminders it sends move on: *Days until
Serious: 10* becomes *9*, then *8*. This is not a new alert and nothing is
re-sent. Only the number changes. An alert in an alert group keeps the count
it fired with.

The alert email leads with *Days until Serious: 10 — memory is 80 % and
growing 0.5 %/day toward Serious at 85 %*. In place of the CPU and memory
charts it draws the **memory forecast**: the 30 daily averages the trend was
fitted on, the trend carried forward as a dashed line, and the level it is
counting down to as a red dashed line, captioned with the change per day. A
custom message or email can use `{forecast.level}`, `{forecast.days}` and
`{forecast.target}`.

Like **Days until memory full**, it needs at least 7 days of history, and a
host with less has no reading. A host whose memory is flat or shrinking has no
countdown. That never fires, and it ends a forecast alert that is already up,
so the alert clears once the growth stops.

Changing a condition to a metric measured in a different unit (percent to
days, percent to a size) empties the severity levels' values and the clear
threshold, because a number written for one unit means nothing in the other.
Switching between metrics in the same unit keeps them.

A metric automation can act on the device as well as tell people about it:
*Memory utilization above 90 % for 15 minutes* with a
[reboot action](Automation-Actions#reboot) books a reboot of the device for the
night.

---

## Path Monitor

Alerts on [path checks](Path-Monitor): whether a URL or service answers, how
fast, and the route traffic takes to it. Pick **Path Monitor** as the trigger
type, then choose what fires it:

- **A path check result meets the conditions below.** The condition dropdown
  lists the path conditions and nothing else:

  | Condition | Unit | Notes |
  |---|---|---|
  | `pathOk` — Path check result | Reachable / Unreachable | the default: *Unreachable* |
  | `pathLatencyMs` — Path latency | ms | a failed run has no latency — that is `pathOk`'s to report |
  | `pathFailurePct` — Path failure rate | % | windowed ratio, like packet loss, but no ceiling — 100% failing is the alert |
  | `pathHttpStatus` — Path HTTP status | — | |
  | `pathHopCount` — Traceroute hop count | hops | from the traceroutes, not every run |
  | `pathTlsDaysLeft` — TLS certificate days remaining | days | HTTPS checks only |

  Pick the check on the condition row; blank means every check, one alert each.
- **A check's route changes (traceroute).** Fires each time a source's
  traceroute takes a different set of hops (at most once per 10 minutes per
  source and check).
- **A check's TLS certificate changes (renewed or replaced).** HTTPS checks
  only. Fires each time the certificate a source sees has a different expiry
  date from the last one it saw (at most once per 10 minutes per source and
  check). The alert says whether the expiry moved later (a renewal) or
  earlier (a replacement that expires sooner). The first certificate a source
  sees, and a run that could not connect, never fire it. To be warned
  *before* a certificate expires, use the `pathTlsDaysLeft` condition above
  instead, for example *TLS certificate days remaining < 30*.

**Which sources it watches.** Only devices with an active **Polaris Agent** —
the Devices step's conditions narrow those, and its preview counts only agent
hosts once the automation is a Path Monitor one. The Trigger step shows the
pool it will watch.

**Include the Polaris server's own runs** adds the server as a source when a
check [runs from the Polaris server](Path-Monitor). A new Path Monitor
automation has it ticked. Its alerts say **Polaris server** where a device name
would be, and:

- the Devices-step filter, maintenance windows and dependency suppression do
  not apply to it — it is not a device;
- with more than one condition, only agent hosts are evaluated;
- it cannot be combined with a **custom reset condition** (the wizard refuses
  the save) — reset automatically instead.

The device a path alert is about is the **host that ran the check**, not the
target. Path results never change that host's Up / Down status. A tree can't
mix path conditions with device conditions — make them separate automations.

### CPU core utilization

`cpuCorePct` finds a **single-threaded application**: one thread pinning one
core of a 16-core server reads about 6% as **CPU utilization**, so the
all-cores condition never sees it.

**The hold is counted per core.** "Above 90% sustained for 3 polls" means the
**same core** was above 90% on three polls in a row. Different cores each going
over 90% once, which is how ordinary multi-threaded load looks, does not fire.
Set the number of polls in **Sustained for**, as for any other condition.

- **One alert per device.** It names the cores that stayed over the line for
  the whole hold, busiest first, for example `Core 3 (97%)`. With the In-app
  Alert template left blank, the message reads
  `<automation>: <device> [Core 3 (97%)] (threshold 90)`. In your own template,
  `{dimension}` prints the same core list. The email shows
  them in a **CPU cores** row, with the **top 5 processes by CPU** and the CPU
  and memory charts.
- **It clears when every core is back under the line** for the reset's
  clear-sustain count, not just the core that fired.
- **Only hosts that report per-core figures**: the Polaris Agent, vCenter
  (VMs and ESXi hosts) and Unraid / TrueNAS hosts. SNMP, FortiOS, WinRM, SSH and Proxmox VE do not report cores, so
  those devices never fire this condition.
- **The regular CPU alert wins.** While a device has an open **CPU
  utilization** (`cpuPct`) alert from any automation, a per-core automation
  stays quiet on that device. If it had already alerted, its alert clears as
  *superseded*, because when every core is busy the device-wide alert already
  says so. Acknowledging the CPU alert does not change this; clearing it does.
  This does not apply to a per-core condition inside a multi-condition
  automation. See [rule 89](Business-Rules#rule-89).

### Prefer the device's own alarm bit

`hwSensorAlarm` reads the per-sensor alarm bit the collectors already gather,
rather than a threshold you invent. **Prefer it** — the device knows its own
per-model limits, and for a fan tray or a PSU the health *is* in that bit rather
than in any comparable number. See [rule 24](Business-Rules#rule-24).

A source that publishes no alarm bit is **excluded**, never read as 0. An
unrecognised non-empty status maps to alarm; ENTITY-SENSOR-MIB's `unavailable(2)`
maps to null — an empty SFP cage is not a fault.

### Packet loss is special

`probeLossPct` is a **windowed ratio**, not an aggregation. Its field is
relabelled **History (minutes)** — mandatory, default 15, range 5–1440 — and
that window *is* the reading. A separate optional **Sustained for (polls)** field
carries a hold on top of it — the window in minutes, the hold in readings, each
stating the unit it is actually stored in.

Three things it does that no other metric does
([rule 29](Business-Rules#rule-29)):

- **It counts packets, not rows, wherever it can.** An ICMP sweep row describes
  a whole burst and carries packets sent / received, so an asset with burst rows
  in the window is measured from those sums. Otherwise it falls back to the row
  ratio.
- **Only an answering device reports loss.** The resolver admits `up` and
  `warning` only. A dark passive device would otherwise sit at 100 % with no
  asset-down alert to supersede it.
- **A reading at or above the rule's `ignoreAtOrAbove` ceiling is not a
  reading** — default 100, so only a total outage is suppressed. Polaris opts its own baseline rule out at **90**.
  Lower it if you do not want an alert trailing every outage. This box is
  offered for packet loss only — a path check's failure rate has no ceiling,
  because 100 % there means every run to the target failed, which is the alert.

And the failures of an outage are **excluded from the metric**: every maximal
run of consecutive failures that reached `down` is dropped whole, onset
included. Without that, a switch dark for twelve minutes comes back, starts
answering, and its 30-minute window still reads 40 % — so a "High packet loss"
warning lands minutes *after* the recovery about the outage that already paged
someone.

> **The chart can legitimately disagree with the alert.** The loss chart counts
> every probe in its window, outage failures included, because a picture of the
> window has to be continuous — a gap renders as a flat 0 % line, which reads as
> "no loss" when the truth was "totally dark". So a caption can read *avg 40 %*
> under an alert that fired at 8 %. They answer different questions, and only
> the caption's is reconstructible from the picture.

### A device that goes down hands off its response-time and loss alerts

When a device goes **down**, an open alert on a reading that is *made of* the
outage **clears as *superseded***, and the asset-down alert speaks for the
outage ([rule 29](Business-Rules#rule-29)). Those readings are:

- **Response time** and **Packet loss**, which are measured from the same
  probes that declared the device down;
- the four **failed polls in a row** fields (`telemetryFailedPolls`,
  `systemInfoFailedPolls`, `sensorFailedPolls`, `storageFailedPolls`), which
  count failed polls and would otherwise fire partway through every outage.

A cleared alert sends no "resolved" message and runs no reset actions, because
the condition has not recovered. Nothing new fires on those readings while the
device is down. If the condition is still bad when the device comes back, it
fires again as a fresh alert once its hold is met.

**Every other alert stays open** through the outage: CPU, memory, the memory
and storage forecasts, interfaces, sensors, SD-WAN, IPsec, FortiLink, path
checks, and facts like `status` or `quarantined`. An outage does not change
what the device last reported, so clearing those would only make them fire
again each time a flapping link brought the device back. An alert that stays
open freezes while no readings arrive, and resolves through its own automation
once the device reports healthy again.

A multiple-condition automation is handed off only when every condition in it
would be. Only a confirmed `down` counts: a device that is `passive`, `unknown`
or `recovering` has no asset-down alert to hand to.

### 0/1 metrics render differently

For `customStateValue` and `hwSensorAlarm` the builder swaps the numeric
controls out: the threshold box becomes a select of the probe's own two labels
("Alarm" / "OK"), the comparator narrows to *is* / *is not*, and the aggregation
narrows to *current state* / *at any point in* / *throughout*. Severity bands
and hysteresis are hidden and server-rejected — a ladder over two values means
nothing.

---

## Asset state

A field rather than a number.

**Device-wide fields:** `monitorStatus` · `status` · `consecutiveFailures` ·
`dependencySuppressed` · `quarantined` · `fortilinkStatus` · `firmwareVsPrimary` ·
`telemetryFailedPolls` · `systemInfoFailedPolls` · `sensorFailedPolls` ·
`storageFailedPolls` · `tag` · `workloadState` · `containerUpdateAvailable`.

`tag` is **Asset tag**: pick a tag from the list (every tag on a device plus every
tag in the registry, so you can build a rule for a tag no device carries yet) and
choose *is* or *is not*. On the Devices step the same tag box suggests
`category:name` entries such as `priority:Critical` and `region:<name>`; the rule
stores the tag name itself (`Critical`; a region keeps its `region:` prefix) and
you can still type any name. *Is* is true
of a device carrying that tag, *is not* of one that does not. The match is the
whole tag, ignoring case. It is a fact about the device, so it keeps reading
while the device is down. Combine it with another condition to limit a rule to,
say, devices tagged `prod`; to limit **which devices an automation covers at
all**, use a tag condition on the Devices step instead.

**Per-dimension fields:** `ifOperStatus` · `ifAdminStatus` · `ifIpAddress` ·
`poeStatus` · `ipsecStatus` · `sdwanRuleStatus` · `sdwanSelectedMember` ·
`sdwanMemberState` (whether one WAN member of one health check is alive, as the
FortiGate judges it — see [SD-WAN](#sd-wan)).

### `monitorStatus == down` is the down-detection automation

This is the trigger that **defines what down means**. It carries a
`missedPolls` count, and that count *is* the definition of down for every device
it covers ([rule 36](Business-Rules#rule-36)).

- **You type it in the trigger step's `Sustained for (polls)` field**, below the
  condition tree — the same field every other trigger states its hold in, doing
  its third job (see the table below). The caption under it turns the count into
  the wall-clock time to Down at the cadence your matched devices actually use,
  which is longer than count × interval because a missed poll also costs its
  timeout.
- Precedence resolves it — same-rank ties go to the **smaller count**, then
  older, then lower id.
- **A device no such automation covers reads `passive`** and is never judged.
- The same automation owns the way back **up**: its reset hold, collected in
  **polls**, holds the device in `recovering` until that many probes have
  answered.
- It also decides **what colour Down is** on every chart and in every alert
  email — the automation's own severity.
- **Dependency-Down Bypass** — a checkbox row on the **Actions** step, under the
  In-app Alert card beside *Require Acknowledgement* — lets this automation keep
  alerting about a device that is Dep. Down behind a down switch or firewall,
  the one opt-out from the silence every other automation observes ([rule
  78](Business-Rules#rule-78)). The alert fires the moment the device turns
  Dep. Down, says **DEPENDENCY DOWN**, and names the upstream device that is
  actually down. One notification only: reminders and escalation wait until
  the upstream is back. It never reaches a maintenance window — the device's
  own or one on anything above it. See [Dependency suppression](Dependency-Suppression).

See [Monitor states](Monitor-States) for the whole machine.

### `fortilinkStatus` — the second opinion

What the parent FortiGate says about its FortiLink session to a managed
FortiSwitch, or its CAPWAP tunnel to a managed FortiAP: `up` / `down` /
`unknown`, and null on anything not FortiGate-managed.

It is deliberately a **separate field from `monitorStatus`, and the
disagreement is the point**: a switch reading `monitorStatus = up` with
`fortilinkStatus = down` is answering ICMP while its FortiLink session to the
gate is dead — a fault the monitor loop cannot see, because it is asking the
switch.

Three refusals ([rule 59](Business-Rules#rule-59)):

- An unreadable controller writes **nothing** — not `down`, not even a refreshed
  timestamp. An expired token must not report a fleet-wide link outage.
- Answered-but-absent is **`unknown`, never `down`** — a post-config-push window
  looks identical.
- It never touches `monitorStatus` or the failure counter.

`unknown` is offered in the picker deliberately: it is the reading for a device
the controller answered about but did not list, which on a FortiSwitch usually
means it has been unplugged long enough to age out of the managed-switch table.
An operator who wants *"tell me when the gate stops seeing this switch at all"*
writes `!= up`, not `== down`.

It is read on the device's **interface polling interval** (10 minutes by
default), so a hold counted in polls counts interface polls — "down for 3 polls"
is about half an hour at the default. With interface polling (or monitoring)
off for a device, the value is cleared and there is no reading at all
([rule 59a](Business-Rules#rule-59a)).

A null produces **no reading at all** — not a reading of null, which would make
`!= up` true of every workstation in a fleet-wide scope.

### `firmwareVsPrimary` — what the Repository would push

How a switch, access point or FortiGate's running firmware stands against the **primary**
image the [Repository](Server-Settings#repository) holds for its platform:
`current`, `older` or `newer` ([rule 87](Business-Rules#rule-87)). Polaris makes
the comparison from the parsed versions, so those three words are the only
readings — the picker is closed.

The usual rule is `!= current`, and the baseline automation **Firmware differs
from repository primary** (informational, switches and access points) is
exactly that. FortiGates have readings too, but the baseline's scope does not
include them — add **Firewall** to its scope, or
write a rule of your own, to be told about gates. It is a to-do list, not a fault: the alert clears on its own once
the device is upgraded, or once a different image is made primary. `== newer`
names the fleet that is *ahead* of the image someone selected — useful the day
an older image is made primary on purpose.

A device the Repository cannot place produces **no reading at all**: not a
switch, access point or firewall, no usable serial number (the platform is its first six
characters), no version Polaris can parse, or no primary image for its
platform. So a fleet-wide `!= current` is true only of devices that really
differ, never of every printer and VM the Repository knows nothing about.

The reading is refreshed by the system-info pass and by discovery, which are
what update a device's firmware version — a `Sustained for (polls)` hold counts
those, not the 60-second probe.

### `workloadState` / `containerUpdateAvailable` — what the host platform says

Two fields for the VMs and containers an [Unraid](Integration-Unraid),
[TrueNAS SCALE](Integration-TrueNAS) or [Proxmox VE](Integration-Proxmox)
integration discovers ([rule 223](Business-Rules#rule-223)):

- **Workload state (VM / container)**: `running`, `stopped`, `paused` or
  `other`, as the platform last reported it. Exited, shut-off and crashed all read
  `stopped`. `!= running` alerts on a container that stopped, and stays open
  while it is stopped.
- **Container update available**: `true` while the platform offers a newer image
  for the container (the **Update Available** badge on its asset page). `== true`
  is the usual rule. The alert clears on its own once the container is updated.
  Proxmox does not report updates, so its containers give no reading.

Anything that is not a VM or container gives **no reading at all**, so an
all-assets scope stays quiet about switches and servers. As with every field, a
container must be **monitored** to alert. Turn on **Auto-Monitor** on the
integration's Monitoring → Containers subtab, or monitor the containers you care
about.

Both readings are refreshed by the integration's **discovery run** (its
**Auto-Discovery Interval**), not by a monitor poll. A `Sustained for (polls)`
hold counts discovery runs, and an alert can arrive up to one discovery interval
after the change. For a container that should page the moment it stops answering,
use `monitorStatus == down`.

### `telemetryFailedPolls` / `systemInfoFailedPolls` / `sensorFailedPolls` / `storageFailedPolls` — a stream that stopped answering

Four fields, one per collected stream: **CPU & memory: failed polls in a row**,
**Interfaces: failed polls in a row**, **Hardware sensors: failed polls in a
row** and **Storage: failed polls in a row**. Each reads how many of that
stream's polls in a row have failed ([rule 118](Business-Rules#rule-118)). A
stream that is working reads `0`; one successful poll sets it back to `0`.

The count is in polls, not minutes, so a threshold means the same thing after
you change the stream's poll interval. **3 failed polls** is three polls
whether the interval is 1 minute or 10.

**The number is the Sustained for (polls) box.** A failed-polls condition has
no comparison or value box of its own: pick the field, then type how many polls
in a row must fail in **Sustained for (polls)** below the conditions. The editor
reads it back as *CPU & memory polls fail 5 times in a row*. With several
failed-polls conditions in one automation, they all use that one count.

These fields are separate from response time, and that is their point. A
FortiGate that answers ping or SNMP while its REST pull is refused reads
`monitorStatus = up`, so the down-detection automation never sees it. These do.
To cover every stream with one automation, join the four conditions with
**Any of** (OR), each `≥ 3`.

- **Hardware sensors** are collected in the same pass as CPU & memory, on its
  interval. A device that answers with no sensors at all is not failing.
- **Storage** is counted only where Polaris runs a storage poll of its own: SNMP,
  SSH and WinRM. REST (FortiOS) has no storage to read. vCenter storage arrives
  with the interface poll and is covered by the Interfaces field.

- **No double alert for an outage.** If the device goes **down**, an open alert
  on either field is handed to the asset-down alert, like response time and
  packet loss (see [A device that goes down hands off its response-time and
  loss alerts](#a-device-that-goes-down-hands-off-its-response-time-and-loss-alerts)). Adding
  `monitorStatus == up` to the same automation is still allowed if you want it
  written down.
- **The count stops when polling stops.** It counts polls, so a device whose heavy
  streams are paused (missed probes, a down parent) does not climb toward the
  threshold.
- **No reading for a stream that is never polled** — no collector for its
  method, or the stream switched off — so a fleet-wide condition does not fire
  on devices that do not have that stream at all.
- **The alert email shows response time** (proof the device still answers)
  **and the chart of the stream that stopped**, where its samples end: CPU and
  memory for CPU & memory; the hottest temperature sensor for hardware sensors;
  the fullest storage mount; the busiest port's traffic for interfaces (pinned
  mounts and ports first). Other charts are left out.
- **Automations saved on the old minutes fields** (`telemetryFailingMinutes`,
  `systemInfoFailingMinutes`) were converted when Polaris was updated, at the
  default interval: CPU & memory minutes became the same number of polls
  (1 minute each), interface minutes were divided by 10 (10 minutes each),
  rounded up. If such an automation also had a **Sustained for (polls)** value,
  that value became its count. Check those automations if you had changed the
  interval.

### `ifIpAddress` — a gate, not an alarm

The port's current L3 address, compared as a string. Its reason for existing is
the **negative** form: `!= 0.0.0.0` is how you say "this interface actually has
an address".

That is the gate a rule about something *riding* that interface needs. An SD-WAN
overlay's health check reports total packet loss whenever its underlay WAN port
is unaddressed — and that is the underlay's outage to alert about, not the
overlay's.

The interface is **integral** here: the comparison is about one port, so the
interface picker renders on the condition row itself rather than as a group
filter.

### `ipsecStatus` — name the tunnel on the condition

The status of an IPsec tunnel, as the FortiGate reports it. Only tunnels you
have **pinned** — on the device's [System tab](Assets#system) or in bulk from
[Mass Pinning](Assets#mass-pinning) — are ever read, so an unpinned tunnel can
never raise an alert however the rule is written ([rule 57](Business-Rules#rule-57)).

The **IPsec tunnel** picker sits on the condition row and offers the tunnel
names the devices you selected on the Devices step actually report — a phase-1
name is not something to type from memory, and one that matches nothing saves
cleanly and then never fires. Leave it **blank** and the condition covers every
pinned tunnel on those devices, raising one alert per tunnel; fill it in and the
condition is about that tunnel alone.

If the picker says the selected devices report no monitored IPsec tunnels, the
tunnels have not been pinned yet — pin them, then re-open the step.

---

## Host metric

The Polaris server's own health: `cpuPct`, `memUsedPct`, `memUsedBytes`,
`loadAvg1/5/15`, `procRssBytes`.

**Unscoped** — the Devices step is discarded, because this is not about your
devices.

---

## Event

Fires when a matching audit Event is written. Flat fields: an action pattern, a
minimum level (`info` / `warning` / `error`), a resource type.

### Only when the event says…

Under those fields is a list of **detail conditions** — a field inside the
event's own details and the value it has to read. Every condition must hold, and
each is compared as text, so `direction` `is` `escalated` matches the string the
event carries.

This is how an automation is made **directional**. `capacity.severity_changed`
is written both when capacity gets worse and when it partly recovers; the
built-in **Capacity severity escalated** rule carries `direction = escalated` so
it alerts on the way up and stays quiet on the way back down. **Platform
end-of-life warning** carries the same condition. Open either rule's trigger
step to see the row, change it, or take it off.

### Start from a common event

The **Start from a common event** picker fills the event fields in for you. Change
anything it fills before you save; it is a shortcut, not a separate kind of
trigger.

- **User signs in from a new device** ([rule 212](Business-Rules#rule-212)) —
  `auth.device.new` on `user` resources, with the condition
  `firstDeviceForAccount` `is` `false`, so an account's very first sign-in does not
  alert. Remove that row to alert on first devices too, or add `username` `is`
  `jsmith` to watch one account. The event's details also carry `deviceLabel`
  and `deviceThumbprint`, which match the device's row in **Devices**. Leave the **Devices** step on all assets: a
  device filter never matches a user event.

### Capacity alert hold

When the action pattern matches a capacity event (`capacity.severity_changed`,
`capacity.severity_recovered`, or a pattern such as `capacity.*`), the trigger
step also shows **Alert after a capacity change holds for**. Capacity is checked
every 10 minutes, and a severity change becomes an event only after every check
for this long agrees, so a short spike never alerts. Below it, the step shows
what was last recorded, or the change currently being waited out.

This is one setting for the whole install, not part of the automation. It decides
when the event is written at all, so every capacity automation and the Events
log see the same held event. It saves as soon as you change it, whether or not
you save the automation. See [rule 105](Business-Rules#rule-105).

To find the field names an action offers, open **Events**, click the event you
want to alert on and read its details — those keys are what a condition can
name.

An event automation **is** device-scoped, and the filter filters
the event's **subject** ([rule 46](Business-Rules#rule-46)). Two refusals follow
from "the subject is a device":

- An event naming **no asset** — an integration, a user, a login, the host
  itself — cannot satisfy a device filter, so a *filtered* automation never
  fires on one. An unconstrained one still does, which is how the twelve seeded
  event automations keep working.
- Neither does an event whose asset row is **already gone** (`asset.deleted`).

"Unconstrained" is asked first and separately: `{allAssets: true}`, a bare `{}`,
or a condition tree with no rules. That distinction is load-bearing — a stored
`{}` on an event automation means "any device", while a builder-authored empty
scope selects *nothing*.

---

## Change

Sugar over the change Events Polaris emits:

| Change type | Means |
|---|---|
| `lldp_neighbor_added` / `_removed` | LLDP neighbour appeared / disappeared |
| `process_started` / `process_stopped` | |
| `sdwan_failover` | SD-WAN member changed |
| `mclag_peer_lost` | |
| `wireless_station_connected` | |
| `firmware_changed` | firmware / OS version changed |
| `switch_port_changed` | |
| `wireless_ap_changed` | a wireless client roamed to another AP. Roams are recorded **only while an automation uses this trigger** — with none, Polaris writes no roam Events at all |
| `gateway_firewall_changed` | the gate in front of the device changed |
| `fortilink_changed` | controller link changed |

A path check's route changing is under [Path Monitor](#path-monitor).

The Devices step's **Polaris Agent installed** field (*yes* / *no*) selects hosts
with an active Polaris Agent. A Path Monitor automation applies it for you.

---

## Composite

An AND/OR tree over several conditions, up to 3 deep and 10 leaves. One leaf
saves as a plain single trigger; two or more save as a per-asset composite.

This is what lets one automation mix device-specific branches —
*"interface wan1 down on CORE-SW **OR** storage /backup full on BACKUP-01"* —
using **device filter rows** (below).

---

## Windows, holds and the one field that means three things

The step has a **single** duration field, and what it means depends on the
condition above it. It renames itself — and changes its **unit** — to say which:

| Condition | The field | It means |
|---|---|---|
| `avg` / `median` / `min` / `max` | **Measured over** / **Poll Group Size**, with a `minutes \| polls` picker | the **measurement window** — a span of time, or a group of polls; see Poll groups below, which is the choice that picker offers |
| `probeLossPct` | **History (minutes)** | the window the ratio is measured across (see above) |
| `latest` | **Sustained for (polls)** | the **sustain clock** — how many consecutive readings the condition must stay true for |
| `monitor status is down`, as the automation's **only** condition | **Sustained for (polls)**, required | the **missed-poll count** — how many polls in a row the device must miss before Polaris calls it down, which is also when this alert fires ([rule 36](Business-Rules#rule-36)) |

The last row is the one field that is not merely a clock on a reading: it is the
reading's *definition*. So there is no hold stacked on top of it — a hold would
wait out a state the count itself just declared, and your number would quietly
mean twice what it says. Add a second condition and the field goes back to being
an ordinary sustain clock, because a count can only carry authority on an
automation whose sole condition is that verdict.

The two units are not a cosmetic difference, and which one you get is not a
preference — it is what the rule actually stores. A window is saved as
`windowSec` and the engine reads it as wall-clock time, so stating it in polls
would mean multiplying by whatever cadence the wizard had observed and presenting
the result as though you had said it; a hold is saved as `forPolls` and the engine
genuinely counts readings. Each field states the half that is true, and its
caption names the other half — the poll estimate under a window, the wall clock
under a hold. Switching a condition's aggregation **re-denominates** the number
in the box rather than reinterpreting it: 10 minutes on a fleet polled every two
minutes becomes 5 polls, never a bare 10 that would quietly double the hold.

That ambiguity is real, so the step renders the trigger **twice**: once as an
English sentence, and once as a **formula** directly underneath. The formula puts
a measurement window *inside* the term and a hold clock *outside* it:

```
median(Hardware sensor[class="temperature"], 15m) >= 65 °C
latest(CPU usage) > 90 %  held 10m  ⇒ warning
```

The field is **mandatory exactly when an aggregation is chosen**, marked with a
red asterisk, and refused at save rather than silently measured over the
engine's default lookback.

> One honest caveat the formula states rather than hides: the engine fetches
> `max(window, 15 min)` of samples and reduces every row it fetched, so a window
> under 15 minutes is really measured over 15. The formula prints the
> **configured** window and says so.

### Holds are counted in readings, not seconds

A trigger states `forPolls` and a reset states
`reset.sustainPolls`, and the engine counts **consecutive qualifying readings**
([rule 19](Business-Rules#rule-19)). A seconds value is kept as the
wall-clock mirror — what the prose reads, and what sizes the sample window.

This matters because the engine ticks every 60 seconds while a device may be
polled every five minutes. Counting ticks would charge five polls against one.
The wizard asks the server for **the actual cadence of the draft's own devices**
so it can convert, and says which cadence it converted at.

### Windows are measured in minutes, not readings

The same is not true of a measurement window, so the two are not stated in the
same unit. A window is `windowSec` — the engine takes every sample whose
timestamp falls inside it and reduces them. It does not count to N. A window
typed as "60 polls" would really be 60 × the cadence the wizard happened to
observe, and would stop describing the rule the moment that cadence changed — a
window authored against a 60s poll stays an hour after the fleet moves to 300s.

The number of readings a window holds is a **consequence** of the window and the
fleet's cadence, so it belongs in the caption, where it updates as the cadence
does. Two consequences worth knowing when you read a window back:

- **A time window's denominator floats with availability.** Missed polls write no
  value, so an hour of `avg` over a device dropping three quarters of its packets
  is the average of the quarter that answered — not of 60 slots with holes in
  them. **Poll groups** (below) are the fix for that; if you want the misses
  themselves to alarm, that is what `probeLossPct` and down detection are for.
- **A stored window that isn't a whole number of minutes is left alone** until
  you edit the field. A 90-second window shows `2` and stays 90 across a save
  that never touched it; type `2` and it becomes 120, because typing it is
  stating it.

### Poll groups

Switch the picker from **minutes** to **polls** and the field becomes **Poll
Group Size**. Polls are then taken in groups of that many, and **each group is
aggregated into one reading**.

This is the answer to the floating denominator above. Every group is the same
size, so a lossy device is measured over the same number of samples as a healthy
one — what stretches is the *wall-clock time* a group takes to fill, not the
number of measurements in it. The reading means the same thing at 0 % loss and at
40 %: **when this device answers, this is how long it takes.**

Choosing polls also reveals **Sustained for (poll groups)**, which a minutes
window does not get: how many consecutive groups must come out over the
threshold before the alert fires. The two compose into "the last three groups of
ten polls each averaged over 500 ms".

**The groups do not overlap**, and that is the point of them. Group 1 is polls
1–10, group 2 is polls 11–20, group 3 is polls 21–30 — three separate looks at
the device, so three of them agreeing is real corroboration. It also makes the
timing something you can work out in your head:

> **Time to alert = Poll Group Size × Sustained for.**
> A group size of 10 at a 60-second cadence takes 10 minutes to produce its first
> reading. Sustained for 3 means the alert arrives after 30 minutes — assuming
> all three group averages were over the threshold.

| | Minutes window | Poll groups |
|---|---|---|
| Window | last 60 **minutes** | groups of 10 **polls** |
| Sample size | whatever landed — floats with availability | fixed at the group size |
| A miss | shrinks the denominator | (response time: counts as the timeout — see below) |
| Hold on top | none — the window *is* the period | **Sustained for**, in groups |
| Before a full group | averages what it has | **no reading at all** — it abstains |
| Time to alert | the window, once | size × sustained |

Two behaviours worth knowing before you rely on it:

- **A group has to fill before it reads anything.** Nothing fires during the first
  group, however bad the device looks inside it — that is the smoothing you asked
  for. Set the group size to the smallest number that hides the noise you don't
  care about, not the largest you can imagine.
- **On a lossy device everything takes proportionally longer**, because a group
  waits for measurements rather than for the clock. That is deliberate: fewer
  measurements means less certainty, so more evidence before paging. A device bad
  enough that groups never fill has a packet-loss problem rather than a latency
  one, and `probeLossPct` is the metric that says so.

The practical reason to reach for it: poll groups will not page you for a single
spike. One 1500 ms response inside an otherwise healthy group of ten never pulls
that group's average over 500, so the run never starts — while a device that has
genuinely slowed clears the line in group after group and fires on schedule.

### Response time measures misses too, and forgets an outage

**Response time defaults to a poll group size of 10**, and it behaves differently
from every other metric inside that window — because it is the only metric whose
*failure* has a duration attached. A missed CPU reading is an absence; there is no
number to put there. A missed response-time poll waited the device's full probe
timeout and heard nothing, which is a fact about the device measured in the same
unit as the metric.

So, inside a response-time poll group:

- **A missed poll counts as the probe timeout configured for that device.** Not
  skipped, not zero. Skipping it would let a device answering one poll in ten read
  exactly as fast as one answering every poll; zero would make the worst device on
  the network look like the best.
- **Going Down resets the window.** Everything up to and including the poll that
  declared the outage is discarded. Without this, an outage's timeouts would sit
  in the window for ten polls after the device came back, and a recovered device
  would keep alerting about the outage your down automation already paged you for.
- **Only Down resets it.** A missed poll that has *not* yet crossed your
  "Declare Down after" count is still a degraded device, not an outage — it counts,
  filled with its timeout. The line between the two is your own missed-poll
  setting, not a second threshold hidden in here.
- **A recovered device is quiet until a group refills.** Ten polls, so about
  ten minutes at a 60-second cadence. That is a settling period rather than a blind
  spot — `down` was your down automation's business for the whole outage.

You can still change the number, or switch back to minutes, on any individual
automation. The default only applies to a new automation that hasn't stated a
window yet, and it never overrides a choice you have made.

---

## Severity bands

Tick **"Use multiple severity levels"**. A base severity moves into the
condition group header, a **+ Severity** button appears, and each added tier is
its own accent-coloured block.

| Property | Behaviour |
|---|---|
| Severities | must **strictly increase**; thresholds need not be monotonic — the most-severe *met* tier wins |
| Shared | metric, aggregation, window, dimension filter — greyed on a tier |
| Editable per tier | operator and value |
| Hold | one — the trigger's **"Sustained for"** governs every tier |
| Max | 4 tiers |
| Actions | tiers can share the base actions, or have their own — see [Actions](Automation-Actions) |

One alert **climbs and eases in place** rather than firing several.
An alert **leaves a band on the same hold it entered on**: it eases to a
lower tier only after the value has stayed below the band for "Sustained for".
One reading under the line therefore doesn't drop it, and climbing straight
back doesn't send the tier's notification again. In the hysteresis dead band
(below the trigger, above the clear line) it eases to the base severity on the
same hold.

A new tier defaults one rank above the previous, so adding one changes nothing
until you edit its value.

Through the API a tier may still carry its own hold (`forDurationSec` on the
band, in seconds), and the engine honours it. The wizard shows only the one
hold, so **saving the automation from the wizard removes per-tier holds** and
every tier then follows "Sustained for".

### Severity from the Priority tag

Severity bands need a number to climb, so *monitor status is down* cannot use
them. Instead, a bare **monitor status is down** or **interface oper status is
down** automation offers **"Take the severity from the device's Priority tag"**
(or "interface's") under the trigger ([rule 136](Business-Rules#rule-136)).
With it on, one automation does the work of one per priority:

| The device (or port) carries | The alert |
|---|---|
| **Critical** | critical |
| **Serious** | serious |
| **Warning** | warning |
| **Informational** / **Notice** | that severity |
| several Priority tags | the highest of them |
| no Priority tag | **no alert** from this automation |

- The Priority tags are the five built-in ones (see
  [Server Settings](Server-Settings)). A tag typed by hand in another case,
  such as `critical`, counts the same.
- For an interface automation it is the **port's** tag that counts, not the
  switch's. Tag ports in the interface panel, or with a tag's native-VLAN
  filter.
- If the tag changes while the device is down, the open alert changes severity
  and notifies again, as it does when a band changes. If the tag is removed,
  the alert clears.
- Every priority uses the automation's own actions and escalation.
- The **Alert severity** box is hidden while the switch is on. The automations
  list shows **PRIORITY TAG** in the Severity column.
- It cannot be combined with severity bands, and it is offered only for those
  two triggers on their own (not inside a multi-condition trigger).

---

## Narrowing to part of a device

### Dimension filters

A metric with dimensions gets **pickers, not free-text boxes**, populated from
what the draft's *own* scoped devices currently report, with per-value device
counts.

For substring-matched dimensions (a sensor name, an interface, a mount) a
**match cue** sits beside the field: *"✓ matches 2 of 14 reported hardware
sensors"*, *"✓ exact match"*, or a warning that it *"matches none … would never
fire"*. The dimension is a free-text pattern the server cannot reject, so
without the cue a typo would save cleanly and then silently never match.

A stored value the devices no longer report is **kept and flagged**, never
silently widened to "any".

### Filter rows

The **+ Condition** menu also offers:

- **Device identifier** — Hostname / IP address / MAC address / Manufacturer /
  Model. Valid on every asset metric or state leaf.
- **Component name** — Interface name / Interface tag / IPsec tunnel name /
  Storage mount / SD-WAN rule name.

Every **per-component condition** carries its component picker **on the row
itself** and needs no filter row for it: the four interface conditions
(*Interface oper status*, *Interface admin status*, *Interface IP address*,
*Interface PoE status*) name an interface, and *IPsec tunnel status* names a
tunnel. Click the box for the component names the scoped devices actually
monitor. **Leave it blank and the condition covers every monitored component**,
one alert each. A filter row
still works there too — it folds into the condition and re-opens on the row —
but the row is where these say what they are about.

**An interface is matched by its name or its description** (business rule
[124](Business-Rules#rule-124)). The picker lists both: a pinned `port25`
described "ISP MPLS" appears as `port25` and as `ISP MPLS`, so one word can
select a circuit that is a VLAN's name on one firewall and a port's
description on another. **Pick several and the condition covers any of them**:
the box keeps a list separated by `|` (`ISP MPLS | wan1`), the list stays open
after each pick, and clicking a picked value again removes it. The match cue
names any entry that matches nothing.

**One condition reaches further than the pins: a PoE fault.** *Interface PoE
status* **is** `fault` (or `other-fault`) alerts on every PoE-capable port on the
scoped switches, whether or not you pinned it, and its picker lists those ports
rather than the pinned set. The reason is in the values themselves — a port with
nothing plugged in reports *searching*, a port you switched PoE off on reports
*disabled*, so *fault* can only mean the switch found a powered device and
failed to power it. That is the one PoE failure nothing else tells you about:
the access point or camera on the far end never comes up, so it never becomes a
device that can go down. Three things follow:

- **It applies to `is fault` only.** Written as *is not* `delivering` the same
  condition would sweep in every empty and switched-off port in the fleet, so
  that form stays pinned-only.
- **Un-pinning does not switch it off.** For every other interface condition,
  un-pinning the port is how you stop the alerts. For a PoE fault, narrow the
  automation's devices, or name a port pattern on the condition row.
- **It counts in slow polls.** On an unpinned port the reading comes from the
  full inventory scrape (every 10 minutes by default) rather than the fast
  monitoring pass, so a *Sustained for* of 3 polls is about half an hour. A
  faulted port does not flicker, so this delays the alert rather than missing it.

Be deliberate with the devices you scope it to: one failed PoE supply can fault
every port on a switch at once, and Polaris raises **one alert per port**, each
with its own email and its own Acknowledge button.

These render as *"`<what>` matches `<value>`"* rows and mean **"narrow every
condition in this group"**. The stored rule never carries a filter row — each
one is folded into its AND-group's leaves at save, and re-derived when you open
the automation again.

Matching semantics, mirrored client-side for the cue:

| Field | Matched as |
|---|---|
| Hostname, manufacturer, model | substring |
| **IP address** | CIDR / octet-boundary prefix / exact — **never bare substring** |
| **MAC address** | separator-insensitive |

Device identifiers ride the trigger signature, so same-metric automations with
different device filters **never carve each other out**.

### Pins gate everything dimensioned

**The builder's pickers list the pin set, not the inventory**
([rule 57](Business-Rules#rule-57)). An empty list reads as *the gate*, not as
"this device has no ports". A filter that could never fire cannot be authored.

Every stream writes samples for unpinned members too, permanently inside the
engine's lookback — so the pin is a **gate**, never a side effect of retention.

### SD-WAN member IP address

**SD-WAN member state**, **SD-WAN SLA status** and **SD-WAN latency / jitter /
packet loss** conditions can be narrowed by each member's current address
([rule 98](Business-Rules#rule-98)). Add it with **+ Condition → SD-WAN member
IP address**. It is a filter row, like a health-check or hostname filter, and it
narrows every SD-WAN member condition in its group. Choose **is not** or **is**
and an address. The common use is *SD-WAN member IP address is not 0.0.0.0*,
which leaves out WAN ports with no address, such as a `wan2` a template enabled
on every gate but nobody plugged in.

- A member is matched to the interface of the same name (`wan1`, `Overlay-1`),
  and its **current** address is compared. `0.0.0.0` matches every form a gate
  reports for "no address".
- A member whose interface shows no address ("—") counts as `0.0.0.0`, as long
  as the gate has an address on some other interface. A member with only an IPv6
  address counts as addressed.
- A member whose address Polaris could not read (no interface row, or a gate
  where no interface has an address) is always kept.
- A member that stops passing never raises an alert, and an alert already open
  on it clears.
- **Watch out:** a DHCP WAN that loses its lease also reads `0.0.0.0` while it is
  down, so *is not 0.0.0.0* leaves that outage out too. Use an **Interface oper
  status** or **SD-WAN member state** automation without the filter if you need
  to hear about it.

Use the filter row rather than a separate *Interface IP address is not 0.0.0.0*
condition. With two conditions, each is checked across the whole device rather
than on the same port: some other interface always has an address, so that
second condition never filters anything.

### Interface tag

The interface conditions (*Interface oper status*, *admin status*, *IP address*,
*PoE status*, *Interface in / out bps* and *in / out error rate*) can be narrowed
to the ports that carry a tag ([rule 133](Business-Rules#rule-133)). Add it with
**+ Condition → Interface tag**. Click the box for the tags on the scoped
devices' monitored ports, and pick one or several. Several means *any of them*.

The usual use is one automation per priority on the same switches:
*Interface oper status is down*, filtered to **Interface tag is Critical**, at
severity critical, and a second one filtered to **Warning** at severity warning.
Each fires only about its own ports, and the two never replace each other.

- A tag matches by its **whole name**, ignoring case. `Critical` does not match a
  port tagged `priority-critical`.
- Tags you put on a port by hand and tags a tag's auto-assign filter put there
  both count.
- A port without the tag never raises an alert. If a port loses the tag, its open
  alert clears.
- Only interface conditions take this filter. On any other condition it is refused
  when you save.

---

## SD-WAN

The SD-WAN conditions are **SD-WAN latency**, **SD-WAN jitter** and **SD-WAN
packet loss** (asset metrics) and **SD-WAN member state** and **SD-WAN SLA
status** (asset state). Each one is about a health check's view of a member.
The condition row has a picker for each: **health check** and **member**.

### Alert when a member is out of SLA

**SD-WAN SLA status** compares each member against the SLA targets set on the
health check itself on the FortiGate, so you do not type a threshold
([rule 226](Business-Rules#rule-226)). It reads one of three values:

- **in-sla**: the health check has the member alive, and its latency, jitter
  and packet loss are all at or under that health check's targets.
- **out-of-sla**: the member is alive but at least one reading is above its
  target. This is what the SD-WAN tab shows **yellow**.
- **down**: the health check calls the member dead (the red on the tab).

Use *SD-WAN SLA status is out-of-sla* to alert on the yellow only, or *is not
in-sla* to alert on yellow and red together. A metric the health check sets no
target for never counts. If someone changes a target on the FortiGate, the next
poll uses the new one. Add *sustained for* a few polls if a single slow poll
should not page anyone.

### Pick several health checks or members

Both pickers take more than one value. Click a name in the list to add it, and
click it again to remove it. Picked names show a ✓, and the list stays open so
you can pick the next one. The box shows your picks separated by `|`, for
example `Microsoft | Primary WAN`. The sentence reads *"for health check
Microsoft or Primary WAN"*.

- **Any of them matches.** A condition with several picks alerts on a member
  that matches any one of them.
- **Each pick matches part of a name**, as a single value always has: `wan`
  matches `wan1` and `wan2`.
- **Blank means all.** Leave a picker empty to cover every health check or
  every member.
- **Typing filters the list** by what you type after the last `|`.
- **A pick that matches nothing is named** by the match cue. The condition
  still fires on the other picks.

The member list follows the health checks you picked: it shows only the members
of those health checks.

### Graphs in the alert email

An SD-WAN alert email shows the member's last hour of **latency**, **jitter**
and **packet loss** instead of the FortiGate's CPU, memory and response time.
The FortiGate's own SLA targets are drawn as dashed lines. Stretches where the
health check called the member down are shaded red.

The FortiGate stops reporting latency, jitter and loss for a member it has
marked dead. If the member was down for the whole hour, each graph shows the
red shading with *no readings — the health check reported this member down*,
rather than a line.

### Overlays stay quiet while their underlay is over the line

An overlay tunnel rides an underlay port: Overlay-3 over wan2. When wan2 loses
packets, every overlay on it loses packets too. Polaris raises the wan2 alert
and holds back the overlay alerts
([rule 90](Business-Rules#rule-90)).

- It applies to all five SD-WAN conditions above.
- An overlay is held back while its underlay is over the same line in the same
  automation, or while any automation has an open alert on the same condition
  about the underlay.
- An overlay is also held back while its underlay is **down**: the underlay's
  port is down, or it is dead on any health check. This applies even if the
  automation is narrowed to other health checks, or the underlay is in no
  health check at all.
- An overlay alert that was already open clears as *superseded*. No "resolved"
  notification is sent: the overlay has not recovered.
- An overlay whose underlay is healthy alerts as usual, and so does every other
  member on the same FortiGate.

Polaris learns which port a tunnel rides from the FortiGate's IPsec
configuration. A tunnel on a VLAN sub-interface (such as `wan1.100`) is traced
back to its physical port.

The **Health Check Status** strip on the device's SD-WAN tab also uses the
latency, jitter and packet loss automations: an in-SLA poll that would cross one
of their severity levels is coloured by that severity. See [Assets](Assets#sd-wan-fortigate-firewalls).

### Averages forget an outage

A member the FortiGate marks dead reports 100 % packet loss. An **average**
(or minimum, maximum or median) of SD-WAN latency, jitter or packet loss
therefore ignores a member's outage ([rule 67](Business-Rules#rule-67)):

- **Measured over minutes:** a member that was down at any point in the window
  has no reading until the outage has left the window. No alert is raised, and
  an open one clears. Without this, a WAN that comes back up would raise a
  packet loss alert for the outage it just recovered from.
- **Measured over polls:** the window starts again after the outage.
- **Latest value** conditions are not affected.

Use an **SD-WAN member state** automation to alert on a member that is down.

---

## Testing the trigger

**"Test against current data"** on the step, and on step 7 (the review) a full
*Devices this automation affects* preview:

- Headlined by **distinct devices**, with **readings** spelled out separately —
  a per-dimension metric evaluates one reading per sensor / interface / mount,
  so rows repeat the hostname. Each row names its dimension.
- A **specificity indicator** and the bidirectional **carve-out warning**.
- Carved-out devices are **counted, not listed** — the rows are what the
  automation *will* alert on.

---

## Reset conditions (step 4)

A default-checked **"Reset when the trigger is no longer true"**, whose sentence
says what that *means* rather than restating it: the trigger's own clause
rendered **inverted** — *"CPU usage (avg over 5 minutes) is at or below 90 %"*,
at the hysteresis clear threshold when one is set.

A 0/1 metric flips the **value** rather than the comparator — *"Hardware sensor
alarm is OK"*, not *"is not Alarm"*. A state to look for, not a double negative.

Two caveats are spelled out because you cannot read them off the clause:

- A **monitor-status** alert clears at the **first successful probe**, when the
  status reads `recovering` — which is the difference between "answered once"
  and "healthy again".
- A numeric alert with **no clear threshold** resets at the very value that
  raised it, so a reading on the line can re-alert. The dead-band control is on
  the same step.

**Clearing an alert by hand ends it but does not mute the condition.** If the
condition still holds (a device you cleared is still down, say), the
automation raises a *new* alert once the condition has held again for its
**sustained for** time. To keep a known problem quiet without ending it,
**acknowledge** the alert instead.

### Custom reset conditions

Unticking the box reveals **Custom conditions** first, then timed, then manual.

Custom conditions is the same AND/OR builder, **seeded with the trigger
inverted** (De Morgan applied for a tree), so unticking lands on the editable
spelling of what the box did — not on "manually only". Offered on every trigger
with a continuous condition ([rule 32](Business-Rules#rule-32)).

Four things it does:

- While firing, **the tree is the sole recovery authority**.
- Resolution is **dimension-first**: a reset condition on the same kind of
  component clears that component's alert alone — one healthy port never
  clears another port's alert — while a condition on something device-wide
  (CPU, memory, monitor status) clears them together. A reset condition also
  watches the same components the trigger does, including the unpinned PoE
  ports a fault condition covers ([rule 57](Business-Rules#rule-57)).
- Reset leaves carry **no window control** and inherit the trigger's measurement
  window — a second minutes field beside "must stay true for" is exactly the
  window-vs-hold confusion the formula display exists to remove.
- A stored condition is kept verbatim and never re-seeded.

### Reset on a counterpart event

`event` and `change` triggers have nothing to invert, so they get **"When a
matching event arrives"** instead, prefilled from the server's known
counterparts — `agent.disconnected` → `agent.connected`, scoped to the **same
subject** the alert is about.

A new draft with a known counterpart lands on that mode rather than on a timer.

The known counterparts are `agent.disconnected` → `agent.connected`,
`agent.upgrade_failed` / `agent.upgrade_skipped` → `agent.upgrade_succeeded`,
`agent.install_failed` → `agent.installed`, `agent.uninstall_failed` →
`agent.uninstalled`, `agent.build.failed` → `agent.build.completed`,
`integration.discover.error` → `integration.discover.completed`,
`platform.lifecycle_changed` → `platform.lifecycle_recovered`, and
`capacity.severity_changed` → `capacity.severity_recovered`.

**The all-clear is its own action, and it means fully recovered.** Polaris
writes `capacity.severity_recovered` only when capacity lands back on **OK** —
a drop from critical to warning keeps the ordinary
`capacity.severity_changed`, so the alert stays up while the host is still
degraded. Platform lifecycle works the same way. Two actions rather than one
because a reset matches on the action pattern alone: a rule pointed back at its
own trigger action would clear itself the moment it fired.

**To be told about the all-clear, not just have it clear the alert**, add an
action to the **Reset Action** list on the Actions step. The alert clearing is
silent by default — the built-in rules ship with in-app alerts only and no
delivery channel, so they resolve the alert on the Alerts tab and write a
`notification.auto_cleared` Event (which reaches syslog/SFTP archival if you
have it configured) without emailing anyone.
