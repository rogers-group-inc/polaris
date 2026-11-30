# Business rule 118 — full narrative

> Written 2026-10-14 as its own file (one file per rule from 78 on). Rule numbers are a
> stable citation key — never renumber. 81 is a deliberate gap.

Each rule records the decision *and the incident or constraint that forced it*. The invariant is in `invariants-30-43.md`; rule numbers are a stable citation key — never renumber.

- [Rule 118](#rule-118) — A poll that failed is stamped as an attempt, never as an update — and how long a stream has been failing is a reading an automation can alert on

<a id="rule-118"></a>

## Rule 118 — A poll that failed is stamped as an attempt, never as an update — and how long a stream has been failing is a reading an automation can alert on

### The incident

2026-10-14. A FortiGate 61F's System tab showed **CPU & Memory · REST API (Direct) · every
2m · updated 1m ago** over an empty chart reading "No telemetry samples in this range yet."
The operator read "updated 1m ago" as "polled successfully a minute ago" and asked why the
chart was empty. A Poll Now on the asset said why: the REST pull was refused on every poll
(`ECONNREFUSED` on the management interface's 443 — a FortiOS fault Fortinet already knew
about). SNMP on the same gate kept answering, so the response-time stream read the device
`up` and nothing anywhere said its CPU / memory stream had been dead for days.

The operator's next two questions shaped the rule: *why didn't the yellow "time since last
poll" banner appear, when it does for a failing REST interface pull?* and *can an automation
alert when polling hasn't succeeded in 60 minutes, while response time — on a different
method — is fine?*

### Why the two streams disagreed

Both stamps were written together on 2026-04-25 and both advanced on every attempt.
`recordTelemetryResult` said why in a comment: *"Always advance the cadence stamp so a
transient failure doesn't make us hammer the device every 5 s."* One column was doing two
jobs — the scheduler's due anchor and the UI's "last updated".

System info diverged in May for a reason that had nothing to do with freshness: the
`/system-info` read fetched interface rows by exact equality on `lastSystemInfoAt`, so a
stamp moved by a failed (or empty-but-200) pull pointed at a moment with no rows and the
Interfaces table went blank. The fix — stamp only on a pull that returned interfaces — made
the stamp mean "last success", which in turn made the stale banner on Interfaces, Storage and
LLDP tell the truth. Nobody was forced to look at telemetry: its chart reads a time RANGE, so
an attempt-stamp broke nothing visible; it only made the header and the banner lie.

The two compromises had opposite costs. Telemetry scheduled well (one retry per cadence) but
reported failures as successes — the incident. System info reported honestly but, with its
due anchor only moving on success, re-walked a failing device on every 30-second heavy tick
instead of once per 10-minute cadence — exactly the hammering the original comment avoided.

### The decision

Split the one column into the facts it was conflating, per stream:

- `last<Stream>At` — the last poll that returned data. Everything an operator reads.
- `last<Stream>AttemptAt` — every attempt. The scheduler reads only this.
- `<stream>FailingSince` — the first failed attempt of the open run; null when healthy.
- `<stream>LastError` — what the latest failure said, capped at 500 characters.

The failure path is one raw `UPDATE … SET "…FailingSince" = COALESCE("…FailingSince", now)`:
the run must start at its FIRST failure, and a read-then-write would race the concurrent
writers (scheduled pass, Poll Now, the refresh endpoint). The success path spreads a helper
(`telemetrySuccessStamps` / `systemInfoSuccessStamps`) rather than naming columns, because
the trap in this design is a success writer that forgets the attempt stamp: the agent push
routes stamp `lastTelemetryAt` themselves, and had they kept doing only that, every agent
host's telemetry would have read as due on every tick once the scheduler moved to the
attempt column.

System info's "no interfaces" answer counts as a failure for the run as well as for the
anchor, so the two never disagree about whether the last pull worked.

### The alerting half

Two asset-state fields, `telemetryFailingMinutes` and `systemInfoFailingMinutes`, read
whole minutes from `FailingSince` to the **last attempt** — not to now. Measured to now, a
stream that stops being attempted (the device went `warning` and heavy cadences paused, or
the method was switched off) would keep climbing into an alert about polls nobody sent. To
the attempt, it freezes where it was. A stream never attempted has no reading at all (the
`fortilinkStatus` posture), so a fleet-wide `>= 60` cannot fire on a workstation with no
telemetry stream.

The operator's "while response time is fine" needed no new condition: neither field is in
`DEVICE_DOWN_KEEPS_STATE_FIELDS`, so a device that goes `down` hands the alert to asset-down
(rule 29(i)) — one outage, one alert. Adding `Monitor status == up` to the same automation
remains available for an operator who wants it stated.

### Rejected

- **Measure from the last SUCCESS instead of the first failure.** Turning REST on for an
  asset whose stream had been off for months would read "failing for 260 000 minutes" on its
  first refused poll and page immediately.
- **A per-stream dimension on one field** instead of two fields. The builder's dimension
  machinery is per-component (interface, tunnel); a stream picker on a single Asset-column
  reading added a lockstep site for no reader.
- **Keep the old stamp and derive success from the newest sample row.** Works for the UI,
  but costs a hypertable read per asset per engine tick at 2000 assets for the alert field,
  and still leaves system info hammering failing devices.
- **Extend the split to LLDP, storage, SD-WAN and event log now.** Each has its own anchor
  with its own deliberate semantics (LLDP retries promptly on a transport failure by design;
  event log stamps up front). Out of scope for the incident; the same four-column shape is
  the pattern to copy if one of them needs it.

### Known edge

A stream switched off while its run is open keeps its frozen reading, so an alert already
firing on it stays until the run closes or the automation is changed. Rare and visible;
clearing it would need the engine to resolve every asset's polling method per tick.

### Rule 118(a) — LLDP and storage stamp their attempts too

**How it was found.** The 2026-11-13 efficiency audit. Rule 118 split telemetry and system info into "last data" and "last attempt" so a failing device waits a cadence. LLDP and storage kept one stamp each, written only after a successful pass. Two things followed:

- **Every agent host was queued for LLDP on every 30 s heavy tick, for ever.** Enrolling an agent sets the asset's `lldpPolling` to `agent`; the due check accepted any method that was not `disabled`, and `runLldpFor` returned at once for `agent` without stamping. With 500 agent hosts that was about 17 jobs a second, each a queue round-trip and a full asset read.
- **A failing device was retried every heavy tick instead of every cadence.** For SNMP that is a timed-out walk every 30 s; for SSH / WinRM storage it is a failed login every 30 s — the account-lockout exposure `runProcessesFor` already guards against.

**What it does.** Two columns, `lastLldpAttemptAt` and `lastStorageAttemptAt` (migration `20261113120000_lldp_storage_attempt_stamps`), stamped by each runner before it dials, so every failure path waits a cadence. The last-data stamps are unchanged, because the System tab's "updated X ago" reads them and must not call a failing stream fresh. The due check reads the later of the two, and queues LLDP only for snmp and rest_api — the methods `runLldpFor` collects; ssh, winrm and icmp delivered no LLDP and returned at once.

Pinned by the existing runner tests and the due-check path in `monitoringService`.

### Rule 118(b) — failing is counted in polls, and sensors and storage are counted too

**How it was found.** 2026-11-30. The operator asked for an automation for "REST API polling
for CPU & memory, hardware sensors, interfaces or storage stops responding — like up/down,
but while response time (on SNMP, say) keeps working". Rule 118 answered half of it: CPU &
memory and interfaces had a failing reading; hardware sensors and storage had nothing an
automation could read. A sensor pull rides the telemetry pass but recorded nothing on
failure; storage stamped only its attempt. And the operator's second request reshaped the
reading itself: *"I don't think we need the minutes, just sustained for number of polls —
that way if the poll interval is changed, the number of polls before failing stays the
same."*

**The decision.** One counter column per stream — `<stream>FailedPolls`, +1 on every failed
attempt, 0 on every success — and one asset-state field per stream reading it directly.
The minutes fields are gone, not kept beside the counts: two vocabularies for one question
was the thing to avoid. Their saved conditions were rewritten in the migration at the
stream's DEFAULT cadence (CPU & memory 60 s, system info 600 s), rounded up, with 0 kept 0
so `> 0` ("failing at all") keeps its meaning. A run already open at migration time counts
as one failed poll — the number of attempts it held was never recorded, and one cannot fire
early.

**Why a counter column rather than a boolean field plus a `Sustained for (polls)` hold.** The
hold machinery (`advanceRun`) counts readings the ENGINE observed, so it starts from zero
whenever the rule is created, edited or its state row is pruned, and an engine restart or a
missed tick between two attempts makes it lag. The counter is a fact about the device,
written where the poll happened, and it reads the same on the System tab, in the builder's
preview and in the alert.

**Why sensors share the telemetry update.** Sensors are collected in the CPU / memory pass on
its 60-second default cadence. A write of their own would be ~33 extra Asset updates a
second at 2000 assets; `recordTelemetryPass` spreads the sensor stamps into the telemetry
success update instead, and writes them alone only when telemetry failed (already a second
statement, on the failure path) or is not collected on the transport. An empty sensor list
is a success: a device that publishes no sensors is not failing. Sensors keep no
`FailingSince` / success stamp of their own — the counter carries the run, and the System
tab's sensor freshness still comes from the newest sample row.

**Storage over REST.** The dedicated storage pass runs only for snmp / ssh / winrm; FortiOS
REST has no mountable storage, so a REST-polled storage stream has no attempts and no
reading. vCenter storage rides the system-info pass and is covered by
`systemInfoFailedPolls`.

**Rejected.**
- **Keep the minutes fields and add polls beside them.** Two fields asking the same
  question, and the operator's stated reason (a cadence change silently moves a minutes
  threshold) applies to every rule still on minutes.
- **Leave saved minutes conditions alone.** The engine reads stored triggers as stored; a
  field with no reading arm validates nowhere and silently never fires (rule 177's failure
  shape).
- **A per-stream dimension on one field.** Rejected in 118 for the same reason.

#### 118(b), the same day — the count IS the hold, and the email shows what stopped

The first build kept the builder's usual shape: an operator, a value box AND the "Sustained
for (polls)" hold below the tree. Read back on a migrated rule it said *"CPU & memory: failed
polls in a row is at or above 50, sustained for 5 polls"* — two counts of the same thing, the
first converted from minutes, the second typed by the operator. The engine would have waited
for 50 failed polls and then counted 5 more of its own observations. The operator: *"we don't
need the >= box or the minutes box anymore since it's just going to be based on sustained for
polls."*

**Decision.** The down-detection one-knob shape (rule 36), for the same reason: a failed-polls
condition has one number. The row shows no operator or value (`FIELD_META.holdCounted`); the
"Sustained for (polls)" box is the count and is stored ON the condition as `>= N`, with
`forPolls` / `forDurationSec` zeroed. Stored on the condition rather than as the engine's hold
because the device's counter is exact and persistent, where the hold counts the engine's own
observations — restarted when the rule is edited, lagging when a tick is missed. A composite's
failed-polls conditions all take the one count. The server folds a stacked hold the same way on
save (`foldFailedPollsHold`), so an API author cannot reintroduce the double count, and the
migration folded saved rules: where a hold was set, it became the count (the operator's typed
number wins over a count converted from minutes).

**The email.** *"I would like to see the response time graph as well as the graph that the REST
API is polling that I created the automation for."* Response time is the proof the device still
answers — the point of these alerts — and the stream's own chart shows where its samples stop.
A sensor, storage or interface alert names no sensor, mount or port, so one is picked from the
last day's samples: the hottest temperature sensor, the fullest mount, the busiest port, pinned
ones first. Packet loss and the other streams' charts are dropped; they are not what failed.
