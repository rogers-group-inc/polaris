# Business rule 85 — full narrative

> Written 2026-09-23 as its own file (one file per rule from rule 78 on). Rule numbers are a
> stable citation key — never renumber. (81 is a deliberate gap; see the note at the top of
> `narrative-82.md`.)

Each rule records the decision *and the constraint that forced it*. The invariant is in
`invariants-30-43.md`; rule numbers are a stable citation key — never renumber.

- [Rule 85](#rule-85) — A path check measures a PATH from a host, not the host — it never moves `monitorStatus`, and the automation, not the check, says what failing means
  - [The Polaris server as a source (2026-09-30)](#rule-85-server-source)
  - [The Path Monitor trigger type (2026-10-05)](#rule-85-path-monitor-trigger)
  - [(f) The Alerts tab lists a path automation on agent hosts only (2026-11-19)](#rule-85f)

<a id="rule-85"></a>

## Rule 85 — A path check measures a PATH from a host, not the host — it never moves `monitorStatus`, and the automation, not the check, says what failing means

### What was asked for

Operators wanted to know whether a URL or service is reachable **from the machines people
sit at**, not from the Polaris server: the response time, the HTTP status or body that
comes back, and the route the traffic takes to get there — with each hop matched to a
device Polaris already monitors — and they wanted to alert on it the way they alert on
everything else: a device filter, a trigger with an SLA, and the normal actions.

The Polaris Agent was already on those machines. It had no network client for arbitrary
targets (its only HTTPS client is pinned to Polaris), no ICMP and no traceroute. Scripts
could not be a trigger, only an action. There was no device-filter field for "has the
agent".

### Why the result cannot ride the host's own stream

The agent already pushes one latency series, `responseTime`: the round trip from the host
to Polaris. That series is the input to the host's monitor state machine — it is what makes
the host `up` or `down` (`recordProbeResult({fromAgent:true})`). Feeding a pathCheck
result into it would have made "this laptop cannot reach the intranet" read as "this laptop
is down", and every alert, every dependency suppression and every dashboard tile that keys
off the host's status would have started lying about the host.

So a path-check result is its own sample (`AssetPathCheckSample`), keyed by host AND
check, and nothing in its write path touches `monitorStatus`, `consecutiveFailures`,
`lastMonitorAt` or the responseTime stream. The asset on the row is the agent host — the
thing that measured — never the target.

### Why the check carries no threshold

The first shape considered put the SLA on the check ("alert when latency > 800 ms"). It was
rejected for the reason rule 36 gives for "down": the automation already owns what a
reading MEANS. Holds counted in readings (rule 19), count windows (rule 66), severity bands,
hysteresis resets, precedence between overlapping automations (rule 18), maintenance and
dependency suppression (rules 16, 37) — all of it lives on the automation, and a threshold
on the check would either duplicate that machinery or silently bypass it. The check says
what to measure and from where; an automation on the `path*` metrics says what measuring it
badly means and who hears about it. Two automations can watch one check with different
SLAs, and editing an SLA never restarts the measurement.

The same reasoning is why the check is a standalone entity rather than a field of an
automation: history and charts survive an automation being edited or deleted, and two
automations on the same URL do not probe it twice.

### Why the excerpt policy is enforced at ingest

An HTTP check reads a response body. A body can carry a session token, a user's name, an
internal hostname — anything. Storing every body from every agent on every run would make
the database a copy of whatever the fleet's targets say, which is not what was asked for.
So the hash and the byte count are always kept (enough to notice the body CHANGED), and a
≤4 KB excerpt only when the run FAILED (so the operator can see what came back instead) or
when the operator explicitly asked for it on that check. The agent applies the same rule
before sending, but the server re-applies it: an agent is a remote process and a policy it
alone enforces is a policy one bug or one tampered binary removes.

The same distrust decides WHO a sample is about. The subject is always the pushing agent's
own asset (from its bearer), and a sample naming a check that host is not a source of is
rejected and counted, never stored — a stolen bearer cannot write results under another
check.

### Why rule 33's exemption does not carry over

The vendor HTTP check (rule 33) skips `netGuard` because its target is the monitored
device's own address. A path check's target is chosen by an operator and then
contacted by every matching agent on a schedule — the case the guard exists for. So the
literal host is refused at save for loopback, link-local (including cloud metadata),
unspecified, multicast and IPv6 (v1 is IPv4-only); credentials in the URL are refused
(the check sends no authentication); and Polaris's own names and addresses are refused,
because the agent's responseTime stream already measures that path and a fleet of agents
aimed at the server on a schedule is a load generator. The agent refuses the same ranges
again AFTER resolving the name, which is what catches a hostname pointed at 127.0.0.1.
RFC1918 stays allowed — checking internal services is the point.

A check is also a separate permission (`pathChecks`), for the reason `networkScan`
is: directing hundreds of agents to send traffic at a destination is a capability an admin
may want to withhold from someone who may still edit automations. It is not remote code
execution (the agent runs a fixed, validated probe, never operator code), so it is not
`automationScripts`.

### Why hops are resolved at write time, and a path change is an Event

A traceroute is a list of IPs. Its value to an operator is "the path goes through
BRANCH-FW port internal1, then CORE-01" — which needs each hop matched to an asset and a
subnet. Doing that at read time would re-resolve thirty addresses every time a tab opens,
and would describe the path in terms of TODAY's inventory rather than the inventory when
the trace was taken. So `resolveHopContexts` resolves every hop in a push in ONE query
(primary address, then associated/interface address with the port name, then the most
specific subnet) and the decoration is stored on the row.

A path is not a status: two equal-cost paths are both healthy, and a route that moved is
news, not an outage. So a changed hop sequence is an audit Event (`path_check.path_changed`,
naming the host so an event automation's device filter applies to it — rule 46), rate-
limited to once per ten minutes per host and check so ECMP flapping is recorded in the rows
rather than in the Event table. The hash ignores RTTs and trailing silent hops, so the same
route at a different latency, or timing out two TTLs later, is not a change. The first
trace — and the first after the target is edited — is a baseline, never a change.

### Why the failure rate takes no saturation ceiling (2026-09-25)

`pathFailurePct` is a windowed ratio, and it was first wired through the same resolver shape
as `probeLossPct` — including rule 29's `ignoreAtOrAbove` ceiling, which defaults to 100.
For packet loss that ceiling is right: 100% loss IS an outage, the down automation owns it,
and a loss alert beside the down alert is the duplicate rule 29 exists to stop. A path check
has no such owner. The host is up and is the one reporting; every run to the target failing
is the headline case ("the ERP is unreachable from this site"), and nothing else alerts on
it. Under the inherited default a total outage of the target never fired, and a live
failure-rate alert CLEARED (`system:reading-saturated`) as the rate climbed to 100%.

So the ceiling is now scoped by metric, not by "is a windowed ratio":
`SATURATION_CEILING_METRICS` (`notificationTypes/metricMeta.ts`, `["probeLossPct"]`) is what
`readingAtOrAboveCeiling` checks, a stored `ignoreAtOrAbove` on any other metric is inert,
the `pathFailurePct` resolver does not consult it, and the wizard offers and saves the
"Ignore readings at or above" box only for a condition on a listed metric (the schema
serves the list as `saturationCeilingMetrics`). `WINDOWED_RATIO_METRICS` keeps both metrics
— History-as-window semantics are shared; the ceiling is not. Pinned by
`tests/unit/pathFailureRateCeiling.test.ts`, `probeLossWindow.test.ts` and the wizard DOM
test "offers the saturation ceiling on packet loss but not on a path check's failure rate".

### Alternatives rejected

- **Scripts as triggers.** Scripts are RCE-equivalent and free-form; making their exit code a
  trigger would have given every SLA an interpreter and no structure to chart. A fixed probe
  with a declared result shape is safer and is what the charts and the hop table need.
- **A CAP_NET_RAW privilege tier.** Raw ICMP on Linux needs it, and it would have meant a
  reinstall on every host. Traceroute uses UDP probes with `IP_RECVERR` (the tracepath
  method) and ICMP echo uses a datagram ICMP socket, which works wherever
  `ping_group_range` allows; where it does not, the sample says so with a distinct error
  rather than reading as "down" (rule 71).
- **Traceroute on every run.** ~90 probes a minute per agent for a 30-hop path. It runs
  every Nth run (default 5) and immediately on a pass→fail transition, so a failure always
  has a fresh path and a baseline to compare it with — and on the fail→pass transition
  (2026-11-12), so a recovery has one too: the resolved alert email's `{path.graph}` is
  drawn from the newest traces, and without it showed the outage's route.

<a id="rule-85-server-source"></a>

### The Polaris server as a source (2026-09-30)

**What was asked for.** The operator wanted a check to run from the Polaris server they
deployed — on Linux or in a container — as well as from agent hosts: the same progression
of results, from the one vantage point every install has, with no agent on it.

**Why the server is not made an asset.** The results tables are keyed by asset, so the
obvious move was a synthetic "Polaris server" asset. It was rejected: that record would
collide with the real one discovery already writes for the same machine (vCenter, AD,
Entra — rule 83's two-records-one-device problem), would show in every asset count, and
would need a monitorStatus nothing measures. Instead the server's membership row in
`path_check_sources` has `assetId` NULL (one per check — a partial unique index, since
NULLs are distinct in the table's `@@unique`), and its samples and traceroutes carry the
reserved subject `"polaris-server"` in the FK-less `assetId` column. It is never a UUID, so
no agent's bearer reaches it and no asset collides with it.

**What that costs, deliberately.** The alert engine resolves `path*` readings per asset in an
automation's scope, and the server is in no scope — so **a server-run result raises no
automation alert** in this version. It is charted and listed (Path Monitor → Results → the
"Polaris server" row, drawn by the same renderer as a host's Paths tab), and a changed path
is still an Event — naming the CHECK (`resourceType: "path-check"`), because there is no
host for an event automation's device filter to match (rule 46). Alerting on the server
source is a follow-up that needs a subject kind the engine does not have. *(Superseded
2026-10-05: the Path Monitor trigger type gave it one — see
[below](#rule-85-path-monitor-trigger).)*

**Why aiming the server takes a second key.** An agent probes from a host people sit at. The
server probes from ITS network position — often a management segment no agent reaches —
and an HTTP check hands back what came back (the failed-run excerpt, or every run's with
"keep excerpts"). That is a request relay from the server, which is exactly the concern the
Network Discovery key exists for (a sweep from the server, rule 34). So creating a
server-run check, turning the server on, re-aiming one (anything in the agent definition
except its name) or re-enabling one needs `networkScan:write` ON TOP of `pathChecks:write`
— the chained-gate shape of `POST /network-scans/…/adopt`. Turning the server off,
renaming, editing agent Sources and deleting do not: they reduce what the server sends.
The service decides it (`CheckWriteOpts.mayRunOnServer`), because only it can tell whether
an edit re-aims the server.

**The Test button is the same act.** The wizard's Expectations step can run a DRAFT once
from the server (`POST /path-checks/test`) and show the headers and the first 64 KB of the
body, so the operator writes the expectation from the real answer. That is the read
primitive above in its plainest form, so it takes the same chained key, is audited
(`path_check.tested`), is rate-limited per caller, stores nothing, applies the same
save-time target refusals, and redacts Set-Cookie values from what it shows.

**Authentication, and why it is the server's alone (2026-09-30).** An HTTP check may
authenticate — Bearer, Basic or Digest, from an `http` Credential. The operator's condition
was explicit: the credential must not be sent to agents. So a check with a credential runs
ONLY from the Polaris server: it may carry no agent scope or pins, reconcile gives it no agent
member, and the agent config filters it out besides — the definition an agent receives never
names a credential at all, and the agent has no auth code. Choosing one is a USE of a stored
secret against an operator-chosen target. It was first scoped like rule 43's test-by-id (own
row at `credentials:write`, any at fullwrite); the operator loosened it the same day: **anyone
with `credentials:read` may pick any credential and test with it — they just cannot change
it.** The residual risk is accepted knowingly: a caller who can see the list and may aim the
server (pathChecks:write + networkScan:write) can point a stored password at a host of their
choosing. What bounds it: both of those grants are deliberate and admin-seeded, the secret
never reaches an agent or follows a redirect off the target's origin, and every create,
re-aim and test is audited with the credential id. A
followed redirect that leaves the target's origin gets no credential and no Host override.
Basic and Bearer over plain HTTP are allowed (internal apps do it) but the wizard warns.

**The request options that were considered and refused.** PUT / POST / DELETE: a check runs
on a schedule from every source, and a write on a schedule from a fleet is an incident, not a
measurement — GET and HEAD only. A proxy option: a check measures the DIRECT path from its
source; through a proxy it measures the proxy. A threshold on the check: the SLA is the
automation's, per the section above. (SolarWinds' template offered all three; the operator
chose to skip them.)

**Why it runs on the scheduler role.** "The server" must be one vantage point. The monitor
role can have N replicas on N hosts; running there would interleave several hosts' paths
into one series that "changes path" every run. The scheduler role is the single-instance one
and runs the write buffers.

**What it mirrors, and what it refuses beyond the agent.** The probe
(`pathCheckServerRunner`) mirrors the agent's collectors field for field, so both sources
mean the same thing on one chart. After resolution it refuses the agent's ranges AND the
server's own interface addresses — a name that resolves to this host is a loopback probe of
Polaris itself, which the save-time literal check cannot see. ICMP uses the system `ping`
and the traceroute the system tracer (`traceroute`, then `tracepath`, then Windows
`tracert`), because the service holds no CAP_NET_RAW; a missing tool is a note on the trace,
never a failing target (rule 71). Pinned by `tests/unit/pathCheckServerRunner.test.ts`,
`serverTraceroute.test.ts`, the "the Polaris server" blocks of `pathCheckService.test.ts`
and `pathCheckIngest.test.ts`, and `pathCheckWizardDom.test.ts`.

<a id="rule-85-path-monitor-trigger"></a>

### The Path Monitor trigger type (2026-10-05)

**What was asked for.** The operator wanted path monitoring to be its own kind of automation:
pick it as the trigger type and the devices it can be about are only the hosts with the agent
installed, plus the Polaris server itself; the Devices-step conditions still narrow that pool;
the condition dropdown lists path conditions and nothing else; and the path conditions leave
the Device dropdown, where they had sat beside CPU and memory.

**Why it is a category, not a stored type.** The path* metrics already rode every piece of the
threshold machine — holds, count windows, bands, hysteresis, carve-outs, cadence, the Alerts
tab, portability — and every one of those keys on `type: "asset_metric"`. A new stored type
would have meant a second copy of each switch, or a data migration rewriting every path
automation and every export file. The wizard already files several stored types under one
category ("Device conditions" is asset_metric + asset_state + composite), so Path Monitor is
another category over the same storage: `isPathTrigger` decides it by WHAT a trigger watches,
and the server serves the vocabulary as `/schema`'s `pathMonitor`. The API shape is unchanged.

**Why the agent condition is ANDed at read time.** "Only agent hosts" is a property of the
trigger, not of anything the operator wrote, so it is never stored in the scope:
`scopeForTrigger` ANDs `AGENT_INSTALLED_RULE` in wherever the engine, the preview, the message
example and the dimension picker resolve a path rule's devices, and the wizard's Devices-step
count does the same client-side. A scope that selects nothing keeps selecting nothing — the
added leaf would otherwise be the one dimension that made an empty scope select every agent.

**How the server alerts.** `includeServer` on a single path condition (or on the path change)
adds the server as a source. It is resolved through a pseudo row whose id is
`POLARIS_SERVER_SUBJECT` (what the samples are stored under) and its readings are re-keyed to
the subject `""` — the Polaris-host alert's shape — so fire, recover, the email and the
Alerts table all handle it with no asset: `Notification.assetId` null, hostname
"Polaris server". It is outside the device filter, maintenance windows and dependency
suppression, because none of them can describe it. The vanished sweep gives its rows the
asset test: the server reporting other checks but not this one clears it; the operator
unticking the server clears it as out of scope. A rule stored before the flag reads it as
absent = agent hosts only, which is what it always did.

**What it refuses, and why.** A composite cannot include the server — it is evaluated per
device row and the server has none — so `includeServer` lives on single conditions only. A
custom reset condition beside `includeServer` is refused at save: the reset tree is resolved
per device row too, and the server's alert could never recover. A composite mixing path and
device conditions is refused (`validateCompositeTrigger`): the two halves would be evaluated
over two different device pools. For the path change, a server-side Event
(`resourceType: "path-check"`) matches when `includeServer` is set; with the flag absent the
event tail keeps its old answer — an unfiltered automation matched it, a filtered one could not
(`eventMatchesPathServer`). Pinned by `tests/unit/pathMonitorTrigger.test.ts`, the "Path
Monitor pool" block of `pathFailureRateCeiling.test.ts`, and the wizard DOM tests on the path
category.

### Rule 85(a) — a stopped source's result is Stale (2026-11-13)

**The incident.** An agent host (BCS-S1116) went offline. Path Monitor → Results still showed
its row as a green **OK** with 199 ms and HTTP 200. `PathCheckSource.lastOk` is written by
ingest and nothing else, so it keeps the last verdict for as long as the row exists. The dot
beside the hostname turned grey, but the pill, the list's "1 OK" count and the slide-over's
Paths tab all still said the path was working, though nobody had measured it since the host
went dark.

**The decision.** The verdict is history once the source has stopped running, and every
surface says so with one word, **Stale**, in the grey the app already uses for unknown
states. There are two ways to tell a source has stopped. The agent is offline (`agentOnline`,
the same test the Results dot uses), which catches a dead host as soon as its WebSocket
drops. Or no run has landed for three intervals plus a two-minute grace, which catches
everything else: an online agent that stopped running the check (over the per-host cap, an
upgrade that broke it, a definition it no longer accepts), a check in maintenance or
disabled, and the server source when its job is not running. Agents push their batch every
60 s tick, so a source that is running is never more than one interval behind. Three
intervals absorb a skipped tick (the loop leaves starved checks due for the next one) and a
slow push.

**Rejected:** rewriting `lastOk` to null when a host goes offline. That would lose the last
verdict, which the tooltip still shows, and it would race ingest when the host comes back.
Also rejected: hiding stale rows, because an operator looking at a check needs to see that a
source has gone quiet. And rejected: tying it to alerting. An alert's lifecycle belongs to
the automation (rule 85 itself, and rule 86 for a host that went silent). This clause only
stops the display from claiming a reading that was never taken.

**Scale.** The list summary adds one `managedAgent.findMany` (four columns, one row per
agent) and one more `groupBy` whose `OR` has one arm per distinct check interval plus one
`assetId IN (offline agents)` arm. The IN list holds the offline agents, usually a handful,
never the whole fleet. The per-check reads add nothing per row; the slide-over adds one
`findUnique`.

### Rule 85(b) — a run keeps the cookies its target sets (2026-11-13)

**The incident.** The operator changed the SSL profiles on their NetScalers. Several HTTPS
checks with *Follow redirects* on started failing "more than 5 redirects", every hop a 302.
Browsers reached the sites normally, and SolarWinds NetPath did not notice anything: it
traces the path and opens the port, and never asks for a page. Both runners sent every hop
without cookies. A NetScaler cookie check answers a cookieless client with `302` +
`Set-Cookie` back to the same URL; a browser returns the cookie and gets through, Polaris
got the same 302 on every hop until it gave up.

**The decision.** A run behaves like one browser visit: it keeps what the target sets and
sends it back on its later hops. Three limits make that safe.
- **Host-only.** The Domain attribute is ignored, so a redirect to another host, sibling
  sub-domains included, gets nothing. The same instinct as the credentials and Host override,
  which go only to the target's own origin.
- **One run.** The jar is created at the start of the run and dropped at the end. Nothing is
  stored or logged (the Test panel already redacts `Set-Cookie`). Every run is a first visit,
  which is what a new user experiences and what a monitor should measure.
- **Standard matching.** Path, Secure and expiry follow RFC 6265, so a Secure cookie never
  goes over plain HTTP. On the server, `RunCookieJar` caps 50 cookies per host and 4 KB per
  value.

**Rejected:** a per-check option. A client that drops cookies is not a stricter test, only a
broken client; no operator wants a check to fail on a site that works. Also rejected: a jar
that persists between runs. It would measure a returning visitor, hide a broken first-visit
flow, and make the server and agent hold session state for every target.

**Agents.** The agent ships the same behaviour from 0.29.3. The definition does not change,
so `definitionSha256` and the config ETags are untouched, no baseline moves, and no version
gate is needed: an older agent keeps running the check exactly as before, without cookies,
until it is upgraded.

### Rule 85(c) — a changed certificate is an Event (2026-11-13)

**The ask.** The operator wanted a Path Monitor automation for two things: a certificate about
to expire, and a certificate whose expiry has moved because it was replaced. The first
already existed (`pathTlsDaysLeft`, a threshold on days remaining). The second had no reading
to alert on: every sample stored `tlsNotAfter`, but nothing compared one run's certificate
with the last.

**The decision.** A certificate change is news, not a state, the same as a route change, so it
is an Event plus a change trigger (`path_check_tls_cert_changed`), not a metric. The baseline
lives on the source row (`lastTlsNotAfter` / `lastTlsIssuer`), so the comparison costs no
sample-table read on the hot ingest path, and the host name is read only when an Event is
about to be written.
- **Keyed on the expiry, per source.** Each host sees the certificate its own path reaches;
  two hosts behind different load-balancer pools can legitimately differ. The issuer is
  carried in the details but is not the key: a re-issue with the same expiry is not what the
  operator asked about.
- **Direction is in the Event.** "Later" is the renewal everyone expects (info); "earlier" is
  a replacement that expires sooner, the case that deserves attention (warning). Both fire the
  trigger; an operator who only wants one can use an audit-event trigger on
  `path_check.tls_cert_changed` with `detailsMatch: { direction: "later" }`.
- **No false changes.** The first certificate is a baseline. A run that saw no certificate (a
  failed connect, a non-HTTPS check) never moves it, so an outage and its recovery are not a
  "change". A late push older than the source's latest result is skipped, so a delayed batch
  carrying the old certificate cannot read as a change back.
- **A 10-minute floor**, as for path changes: a pool whose backends serve two certificates
  would otherwise write an Event every run. The baseline still follows each run.

**Rejected:** a `pathTlsExpiryShiftDays` metric. A threshold metric would have to hold a
non-zero value for some window to be alerted on and then decay, which is a change event
dressed as a gauge.

### Rule 85(d) — a late trace is history, not a path change (2026-11-14)

**Found by a test.** The CQ-T010 batch 7 suite for `pathCheckIngestService` showed that the
traceroute stream, unlike the sample stream, had no late-push guard. A trace older than the
source's latest one (an agent flushing a backlog after a reconnect, or a re-delivered batch)
was compared against the NEWER path, so a route that had already changed and changed back
read as a third change: a false `path_check.path_changed` warning (which an automation can
page on). It also rewound `lastPathHash` / `lastTracerouteAt` to the older trace, so the
next on-time trace was compared against stale state.

**The decision (operator, 2026-11-14: "add a guard").** A trace whose time is not after
`lastTracerouteAt` is still written to `asset_path_check_traceroutes`, because the history
is what an operator reads to see what the route was at that hour. It is just never compared
and never moves the source's latest-trace columns. An equal timestamp counts as late: it is a
re-delivery of the trace the source already holds. In a mixed batch the late items are
skipped and the newer ones are compared as before.

**Rejected:** dropping the late trace entirely. The history would then have holes exactly
where the network was unstable enough to delay a push.

### Rule 85(e) — a Path Monitor event names its check's target (2026-11-17)

**What was asked for.** The certificate-renewed automation runs a script that downloads
the new certificate and emails it (rule 190). The script needs the site, and the event
did not say what the check points at, only its id and name. So every site needed its own
copy of the automation, with the check name in the trigger and the site typed into the
script's arguments by hand, and a mismatch between the two mailed the wrong site's
certificate. The operator asked for the URL to ride on the event and reach the script.

**The decision.** Both `path_check.*` events write `checkTarget` (the check's `target`
as configured) into their details at the moment they are written, and the event alert
reads `checkId` / `checkName` / `checkTarget` into three tokens, `{check.id}`,
`{check.name}` and `{check.target}`. A Script action's arguments then say
`target={check.target}`, and one automation with no check filter serves every HTTPS
check.

**Why it is read from the Event, not looked up at fire time.** The Event is the record
of what happened; the target it names is the one the check had when the certificate was
seen. A lookup would answer "what does the check point at now", which is wrong after an
edit and empty after a delete, and it would cost a query per alert in the event tail.
The price is that an event written before 85(e) carries no target and renders the token
blank; such events are at most a day old by the time this ships.

**Why the script was not given API access instead.** It was considered: the script could
take `checkId` and read the check over `/api/v1`. That needs a standing bearer token with
Path Monitor read on the server for a value Polaris already had in hand, where the run's
one-time pass (rule 190) grants nothing but its own email.

**Not covered.** A path METRIC alert (`pathTlsDaysLeft` and the rest) builds its context
from a reading whose dimension is the check id; giving it the target would need a check
lookup in a synchronous builder. Its `{check.*}` tokens render blank until someone asks.

### Rule 85 — the invariant as stated in full

See `invariants-30-43.md` → 85. The implementation is `pathCheckService.ts` (the
check, its validation and membership), `pathCheckIngestService.ts` (the two streams),
the `path*` metrics in `notificationTypes.ts` / `notificationEngine.ts`, and the agent's
`agent/internal/collectors/path_check*.go`.

<a id="rule-85f"></a>

### (f) The Alerts tab lists a path automation on agent hosts only (2026-11-19)

**What was reported.** Every asset's Alerts tab listed every Path Monitor automation, including
switches, printers and anything else that has no agent and so can never run a path check.

**Why.** Two layers each looked at the wrong scope. `findRulesMatchingAsset` tested the rule's
STORED scope, which for a path automation is almost always `{ allAssets: true }`, where the
engine evaluates `scopeForTrigger` (stored scope AND "Polaris Agent installed"). And even given
that effective scope, `scopeMatchesAsset` short-circuited on `allAssets` before it read the
condition tree, although `loadScopeAssets`, the SQL twin it is documented to stay in lockstep
with, filters an `allAssets` scope by its condition. `pathMonitorScope` keeps `allAssets` and
adds the condition, so the in-memory twin matched every asset.

**The decision.** Fix the list, not the wizard. Path automations still list on agent hosts,
because a path alert is filed against the agent host and its check. Splitting the wizard into
Devices / Path Monitors selections was discussed and deferred. `scopeMatchesAsset` now applies a
condition beside `allAssets`. That is behaviour-neutral for every scope the wizard writes (it
writes one or the other) and brings the in-memory callers (the Alerts tab, the event tail, down
detection coverage) into agreement with the engine for an API-written scope that carries both.

<a id="rule-85g"></a>

### (g) A decommissioned asset is no path check's source (2026-11-30)

**What was asked for.** "If I decomm an asset that is also being used for path monitor, then
it needs to be removed as a source for path monitors." A decommissioned host kept its place
in every check: membership was (scope ∪ pins) ∩ agents with `installStatus: "active"`, and
nothing read the asset's own status. An agent that was never uninstalled went on running the
checks and pushing results, the fleet view counted it as a source, and its Path Monitor
alerts could still be raised against a device the operator had retired.

**The decision.** Two halves. Membership ignores a decommissioned host outright
(`activeAgents` filters on the asset's status), so a scope match can never bring one back.
And the operator's explicit pin is removed, not just ignored: a pin names a host the operator
chose, and leaving a dead id in `assetIds` would show a ticked host in the editor that runs
nothing, the same trap rule 157(c) closed for deleted assets. One
`path_check.source_removed` Event per asset says which checks it left and which of them had
it pinned, so the pin can be put back by hand.

**Why reactivation restores the scope and not the pin.** The scope is a standing rule the
operator wrote, and it re-applies on the next reconcile by itself. The pin was removed with a
record of it; quietly restoring it would need a tombstone of pins per asset for an event the
operator can already read and undo in the editor. Rejected as more machinery than the case
earns.

**Why both an inline call and the job.** The asset PUT route drops the sources at the moment
of the change, so the agent stops within seconds (its config is refreshed). Discovery sweeps,
the stale-asset job and bulk writes also decommission; the 5-minute full reconcile is their
catch-all, the same shape rule 123 uses for pinned host keys. A single-check reconcile (a
check save) deliberately does not strip pins: the editor's save is not the place to rewrite
other hosts' history, and membership already excludes the host.
