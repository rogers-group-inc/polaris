# Business rules

Polaris carries **119 rule numbers**, 1 to 119: 117 rules in force plus rules
78a, 78b and 80a, with 81 and 88 not in use. Each one records a decision *and* the reasoning
behind it. The reasoning is the point — a great deal
of Polaris's behaviour is a considered rule rather than an accident, and this is
where the reasons live.

**Rule numbers are a stable citation key.** Commits, code comments and the rest
of this wiki cite "rule 23". They are never renumbered; a retired rule is retired
in place.

> The full narrative for every rule — the failure mode it prevents and the
> alternatives considered — lives in the repository under
> `.claude/skills/polaris-business-rules/`. This page is the index, in the rules'
> own terms.

---

## Rules 1–11 — the IPAM floor

### Rule 1
**No overlapping networks within one block.** Enforced at the service layer under
a per-block advisory lock, and backed by a unique index. A create that bypasses
the lock re-opens the race in [rule 20a](#rule-20).

### Rule 2
**A network must be contained within its parent block.** A new network is
placed in the most specific block that contains it — **+ Add Network** never
asks for one — and is refused if no block contains it.

### Rule 3
**No duplicate IP reservations** — one *active* reservation per address per
network, backed by a unique index.

### Rule 4
**Block and network deletion are protected.** A network delete is refused (409)
while any active reservation exists inside it — except the firewall's own
interface IP on the network, which never counts and is deleted with it. An
administrator (a role with full write on both Users and Roles) is warned and
may delete the network anyway; its reservations go with it, nothing is removed
from any FortiGate, and the Event is logged as a warning. A block delete is refused (409)
while the block contains **any** network at all — move each one to another
block (**Move to block** on the Networks tab), archive it or delete it first.
(Archiving is deliberately exempt — see [rule 41](#rule-41).)

### Rule 5
**CIDRs are normalised on write.** Host bits are zeroed: `10.1.1.5/24` stores as
`10.1.1.0/24`.

### Rule 6
**Every discovered reservation carries a `sourceType`.** Manual entries default
to `manual`.

### Rule 7
**Conflict detection.** A discovery value differing from an existing manual
reservation creates a [Conflict](Conflict-Resolution) rather than overwriting.
Values are compared the way you read them: extra or invisible spaces, and
upper- versus lower-case in a hostname, are not a difference.

### Rule 8
**Event archival.** Events older than the configured retention (default 7 days,
set in the [Events](Events) page's **Settings**) are archived and then pruned; syslog
(RFC 5424 or 3164) and SFTP/SCP archival are configurable.

### Rule 9
**`acquiredAt` ≤ `lastSeen`**, clamped on every write and repaired at boot.

### Rule 10
**Four statuses cannot be monitored** — `decommissioned`, `disabled`, `storage`,
`quarantined`. Enforced centrally in **both** directions, so no write path can
stage monitoring onto one.

`quarantined` is on the list because a quarantined device is isolated at the
gate and **every probe fails by design** — monitoring it would raise an outage
alert storm about the isolation working. Because quarantine is reversible the
flag is **parked** and restored on release, so a released device does not come
back with nobody watching it.

`maintenance` is deliberately **not** on the list. The two operator-facing paths
**refuse with a reason** rather than leaning on the silent clamp — a form that
saves and comes back unticked reads as a bug.

### Rule 11
**DNS-resolved reservations.** Any asset whose primary IP falls in a known,
non-deprecated network with no active reservation gets one auto-created. IPv4
only, **never pushed to a gate**, and it **never raises a conflict** — it defers
silently to anything authoritative. When two assets share one address, the
reservation keeps describing the first and is not rewritten back and forth.
The reservation is released when its device is decommissioned or disabled, or
loses its address — including a device retired automatically by a discovery
sweep, which the periodic clean-up picks up on its next pass.

**(b)** Active Directory, Entra ID / Intune, Azure Arc, Unraid, TrueNAS and
Proxmox discovery finish with a DNS pass over their own assets: the reverse
(PTR) name is refreshed when its cached copy has expired, and an asset with
**no address at all** gets one from a forward lookup of its DNS name or
hostname. DNS never replaces an address another source reported or an
operator pinned, never fills a container, and never writes an address
another device already holds (stale DNS would otherwise create a duplicate).
Each address it fills is recorded in Events as `asset.dns.forward_resolved`.
A name that does not resolve is not asked again for a day (or for the
integration's poll interval, if that is longer). If the DNS server stops
answering, the pass stops after a short run of timeouts, writes a warning to
the discovery log, and asks the remaining names on the next run.

---

## Rules 12–29

### Rule 12
**`lastSeen` means verified network presence.** Written through one function that
never regresses it and stamps provenance. **Polling is authoritative for
monitored assets** — the discovery-origin sources are refused so they cannot
advance presence past what polling established. A failed probe writes nothing.

### Rule 13
**SD-WAN monitoring is opt-in, read-only, FortiOS-only.** It **never writes to
the device**. Where FortiOS will not expose the runtime selected route, the value
is *inferred* and labelled as such.

### Rule 14
**Description sync is opt-in and Polaris-primary.** A non-empty Polaris value
always wins; an empty Polaris field adopts the device value. No conflict state
exists. It is switched on per device class — FortiGates, FortiSwitches and
FortiAPs each have their own toggle.

### Rule 15
**Location codes ride device descriptions; notes are operator-only.** The asset
description's codes win **exclusively** when it carries any — no per-key
fall-through — and **discovery never writes notes on an existing asset**.

### Rule 16
**Maintenance windows pause everything**, and status flips are scheduler-managed.
An alert **already open when the window starts stays open** — it is silenced
(no new alerts, escalation and reminders paused) and, once polling resumes,
resolves normally through its own automation if the device is healthy — or
sooner, if a reading taken during the window (an agent push, a Poll Now) shows
it healthy. **(a) Down alerts are the exception:** being down is what planned
downtime looks like, so an open *device down* alert (an automation on "monitor
status is down") is cleared when the device enters maintenance, or when it is
silenced behind a parent that has; if the device is still down after the window,
a new alert fires. No other alert is cleared by a window; only a genuine outage
upstream clears a silenced child's other alerts ([rule 38](#rule-38)). A day carries a **list** of hour ranges, and each range is its
own occurrence with its own start. See [Maintenance windows](Maintenance-Windows).

### Rule 17
**ARP presence is evidence for stale reservations; the sweep is opt-in.** MAC
match is required, matching is scoped per (gate, IP), and **absence of an ARP
entry is never negative evidence**. The cache-priming sweep is off by default
because it is IDS-visible.

### Rule 18
**Automation precedence is same-trigger, most-specific-wins.** Higher scope rank
**carves out** the devices it covers from every lower-ranked automation; same-rank
ties **both fire**. `monitorStatus` is keyed by operator and value, **not** by
device filter — it is one per-asset column, so every `== down` rule must be able
to carve the others out. See [Automations](Automations#precedence--the-single-most-important-behaviour).

### Rule 19
**Severity bands escalate one alert by value, each on its own clock.** Severities
must strictly increase; thresholds need not be monotonic — the most-severe *met*
tier wins. **Holds are counted in readings, not seconds.** **(a)** A band is
left on the same hold it was entered on, so a value idling at a band's line
doesn't re-send the band's notification every time it climbs back over.

### Rule 20
Three operability invariants. **(a)** Network writes serialise per block. **(b)**
**Secrets are encrypted at rest** — sealing per model, opening all-models; raw
SQL bypasses it. **(c)** **A backup you cannot restore is not a backup** — the
path is streamed end to end, restore is wrapped in TimescaleDB's pre/post-restore
calls, and a failed pre-update backup **aborts the update** by default.

### Rule 21
**SSH host-key verification is on unless a credential turns it off, and fails
closed.** No pin stores and accepts; a match accepts; a **changed key refuses
the connection**. An internal error refuses rather than silently skipping. See
[rule 113](Business-Rules#rule-113) for the same check on WinRM and firmware
certificates.

### Rule 22
**The Location column (titled "Sources" until rule 199) is `location ||
learnedLocation`, and the source order is fixed.** It feeds the **projection**, not just rendering. Invariant: **a
source blob may never be built from the projection's own output** — doing so
launders one source's value (an AD OU path) into another's field (a
FortiGate-sourced one) and accumulates a prefix per cycle.

### Rule 23
**Who owns an IP and how the gate hands it out are two facts, not one.**
`sourceType` answers ownership; `dhcpBinding` (`null` / `lease` / `reservation`)
answers service. The binding is written **without ever flipping the source type**.
A managed device that goes away gives its address back — on decommission, never
on "no longer discovered".

### Rule 24
**Alert on the device's own alarm bit before inventing a threshold for it.** The
device knows its own per-model limits. A source publishing no alarm bit must
never have its absence mapped to 0 — and **an absent reading must not be read as
an absent dimension** either, or a dropped collection becomes indistinguishable
from a port that has no such feature.

### Rule 25
**An alert you cannot acknowledge from where you read it is not acknowledgeable,
and the acknowledger is a session.** One URL for email and push, identity from
the session behind it. **Loading is a GET and acknowledging is a POST**, so a
mail gateway prefetching links cannot acknowledge anything. **An alert that is
over carries no button at all.** And **one notify action sends one email**:
everyone it names is on the same To line, so each reader can see who else is
already on it. Nothing about the reader splits that message — not their
timezone (times are the Polaris server's, and the footer names the zone) and
not their permissions (a reader who cannot acknowledge gets the button and is
refused, with a reason, on the acknowledge page). An alert outside a reader's
regions reads as **not found** rather than forbidden — except to an
administrator, whom region scope never narrows on alerts. See
[Actions](Automation-Actions#acknowledgement) and
[region scope](Users-Roles-and-Permissions#tags-and-region-scope).

### Rule 26
**A generated MAC is a placeholder until the network proves otherwise.** The
placeholder prefix is the **only** marker — one visible on the gate's own
table. Adoption is double-gated, works on
ARP and device-inventory evidence only, and is not retroactive in either
direction.

### Rule 27
**A logo is picked by theme family; a name is text only when the picture does not
already say it.** Painting the wrong variant makes the logo *disappear*.

### Rule 28
**The Windows build is the authority; the product name is not.** `ProductName`
reads "Windows 10 Pro" on every Windows 11 client, so **no projection priority
can fix it**. The family comes from a build threshold; an unlisted build keeps
its raw version. Windows Server is excluded entirely. Not retroactive.

### Rule 29
**A miss taken while the device is DOWN is the outage, not the link; everything
else counts.** The packet-loss ratio is plainly failed/total over the window, it
counts **packets not rows** where it can, only an answering device reports loss,
and a reading at or above the rule's ceiling is not a reading. Every maximal run
of failures that reached `down` is **dropped whole**, onset included.

**The chart and the alert can legitimately disagree** — the chart counts every
probe because a picture of a window has to be continuous. See
[Triggers](Automation-Triggers#packet-loss-is-special).

**The same holds for response time and the stream-failing fields.** When a
device goes `down`, an open alert on response time, packet loss, or CPU-&-memory
/ interface polls failing clears as *superseded*, with no "resolved" message,
and the asset-down alert speaks for the outage. Every other alert stays open
through the outage, so a flapping link does not re-fire it. See
[Triggers](Automation-Triggers#a-device-that-goes-down-hands-off-its-response-time-and-loss-alerts).

---

## Rules 30–48

### Rule 30
**Confirmation is the configured cadence's job; ICMP only fills in the loss
ratio.** The failure counter is a **leaky bucket with a ceiling**. An answered
probe is `recovering` whatever the level; the level decides what a *miss* means.
Recovery costs exactly the cap, however long the outage ran. **A skip is not a
miss**, and a re-queued job is not a second reading. See
[Monitor states](Monitor-States).

### Rule 31
**The login page is the way back in, so restricting it is opt-in and must refuse
to lock you out.** Both halves or neither; the page is dropped and the API
answers the same generic 401; **SSO is never gated**; it fails open on a read
error; the save refuses a scope excluding the caller.

### Rule 32
**A reset condition answers "what has to become true again", so it starts as the
trigger inverted — and it resolves where the alert lives.** While firing, the
tree is the sole recovery authority. Resolution is dimension-first: a reset
condition on the same kind of component clears that component's alert alone,
and only a condition on something device-wide (CPU, memory, monitor status)
clears them together — one healthy port never clears another port's alert. A
reset condition also watches the same components the trigger does, including
the unpinned PoE ports a fault condition covers (Rule 57). Reset leaves
inherit the trigger's window. Event and change
triggers get a **counterpart Event** instead — and a signal Polaris writes under
one action for both directions is split so it has one (`capacity.severity_recovered`,
`platform.lifecycle_recovered`), written only on a landing back at healthy, never
on a partial recovery. The direction a trigger fires on is an editable **detail
condition** on the trigger step, not a hidden setting.

### Rule 33
**A device that answers is not a device that works — and the check belongs to the
vendor, not to a login.** The HTTP check is a manufacturer widget, not a polling
method. The body match is load-bearing, redirects are never followed, and it
**never moves `monitorStatus`**.

### Rule 34
**An active scan finds things; a separate grant adds them.** Scanning and
adopting are separate grants, chained at the route. Opt-in and IDS-visible: you
run a scan when you mean to. Adoption is new-addresses-only. A Discovery
is **private or shared**: who can see and run it is its visibility, who can edit
it is its owner (or anyone with Full Read-Write on Network Discovery). See
[Network Discovery](Network-Discovery).

### Rule 35
**The GAL is a mirror, not a source of truth — and Polaris only deletes what it
wrote.** Provenance decides deletion; a Polaris user or manual contact wins; an
empty or catastrophically shrunken read never wipes; the run Event carries
**counts only**.

### Rule 36
**The automation decides what "down" means; a device no automation covers is
never judged.** A device covered by no down automation reads **`passive`** — still
polled, still charted, no verdict. The same automation owns the way back up, and
**decides what colour Down is**.

### Rule 37
**An automation only fires about a device Polaris is actually polling.** One gate,
every trigger path: monitored **and** not suppressed. Un-monitoring a device
**clears** its live alerts. A deleted asset still fires.

### Rule 38
**A device behind a dark parent is not accused, and is not released on one
packet.** **(a)** Release is asymmetric — entering needs every parent confirmed
down, leaving needs a parent genuinely back (`up` / `unknown` / `passive` only;
`warning` holds). **(b)** A miss the upstream explains is **grey, not red**.
**(c)** A suppressed device keeps its **own** count at the normal probe interval,
so when its parent reaches **up**, every device below whose own count is
already **up** leaves Dep. Down in the same moment, all the way down the chain.

### Rule 39
**How a person wants to be reached is theirs, not the automation's.** The
notification preference is an **account** setting, and every client reconciles its
own subscription to it at boot. That reconcile never prompts, so a browser that
has never been asked for notification permission is **asked once** instead — and
never on iOS outside the installed app. It is consulted only when the action group
offers both methods, only accounts are filtered, and **a preference never deletes
an alert**.

### Rule 40
**Two assets on one address is a conflict; one asset on a stale address is not.**
Fourteen lettered clauses, (a) to (n) — see [Conflict resolution](Conflict-Resolution#duplicate-ip--the-long-one).

**(k) A decommissioned asset holds no address.** Setting an asset to
*Decommissioned* — by hand, in bulk, or by an integration's decommission sweep —
clears its IP address and any pin on it, so the replacement device can take the
address without a conflict. The address stays on the asset's **IP history**,
and an `asset.ip_released` event records it. While the asset stays
decommissioned, discovery cannot put an address back on it; reactivating it
lets the next discovery (or you) set one again. Only the IPv4 address is
released. Decommissioning a managed FortiSwitch or FortiAP also gives its
reservations back.

**(l) A decommissioned FortiGate's interface addresses go with it.** The
addresses configured on a FortiGate's own interfaces show as **Interface** in
IP management. When the gate is decommissioned — it left FortiManager, aged
out, its integration was deleted, or you retired it — those rows are released
and each release is recorded as an event. A live FortiGate with the same name
keeps them. Anything already stranded is cleared within six hours by the
reservation clean-up job. A server's or workstation's own DHCP reservations
are covered by (n).

**(m) An Interface address nothing vouches for becomes yours to release.** If
a FortiGate is deleted from Polaris, or an address is taken off one of a live
gate's interfaces, its **Interface** row turns into an ordinary **Active**
reservation that you can release from IP management. Nothing is released for
you, and each change is recorded as an event. If the gate reports the address
again, the row goes back to **Interface** on its own. A gate whose interfaces
could not be read this run is left alone. Changing an integration's interface
or DHCP filters can turn rows Active the same way; they return when the filter
does.

**(n) A decommissioned asset gives back its DHCP reservations.** When an
asset is decommissioned — by you, by the inactivity job, by deleting its
integration, or by a directory sweep — its DHCP reservations are released and
removed from the FortiGate, and any lease it holds is revoked. A reservation is
matched by its MAC address, and it is kept if any asset that is not
decommissioned also carries that MAC. FortiSwitches, FortiAPs and FortiGates
follow their own rules above. A reservation Polaris cannot remove from the gate
(one it learned from the gate while DHCP Push is off) is left for you to delete
there. Leases are left to expire. Most paths act at once; the rest are caught
by the clean-up job within six hours.

The short version: only network-present assets, only current claims, two
**devices** not two rows, one card per address, two verbs instead of accept, and
one claimant must be equipment somebody addressed on purpose **or** the address
itself must be deliberate with disjoint reporting sources.

**The sweep is not the only trigger.** Creating an asset with an
IP, or changing an asset's IP in the edit form, re-checks that address on the
spot: the form first asks whether another network-present asset already records
it and, if so, offers *Save & submit for conflict review* — and, to an operator
with Assets **full read-write**, *Save & review merge* — before anything is
written. The save then raises the Duplicate IP conflict immediately instead of
on the sweep's next tick. A third reason a pair qualifies: **an address an
operator typed** counts as deliberately assigned whatever the device types are,
so two workstations one of which you addressed by hand is a conflict. Merging
assets requires Assets **full read-write** everywhere — it edits one
record and deletes another. See
[Conflict Resolution](Conflict-Resolution#i-or-an-operator-typed-the-address).

**An offline device can be cleared.** When one claimant is off and
its next address is unknown, *Clear* on its row blanks the address instead of
pinning a new one; discovery fills the blank the first time it reports the device
on a different address, and won't put the old one back while the other device
still holds it.

### Rule 41
**A subnet dies with its FortiGate, and the chassis — not the name — says which
gate that is.** A name cannot tell a rename from a replacement. Tri-state in both
directions, compared against the **cluster's whole serial set**, and the conflict
is **additive**. A retired network **moves to the archive** rather than going
deprecated, because a deprecated row's CIDR becomes unrecordable rather than
reusable.

**One swap is one decision.** A replaced gate raises a conflict for each network
it serves, but the [Conflicts](Conflict-Resolution#chassis-replaced) page shows
them as **one card** with one *Adopt* for every network, and the nav badge
counts the swap once. Adopting can also **merge the old gate's asset into the
new one**. And the old gate's asset is **decommissioned by discovery** when
FortiManager lists the same name with a different serial, so a swap that keeps
the name does not leave the old record active. Its switches and APs are not
touched, because they belong to the new gate.

**A renamed gate still accounts for the switches and APs it left behind.**
When a FortiGate is renamed in FortiManager (moved to a new site, say), the
switches and APs it still manages pick up the new name on the next discovery.
The ones it no longer has are found by the gate's **serial** and decommissioned,
with the old name shown in the Event ("formerly …"). A switch or AP whose
controller is no longer in FortiManager under any name or serial is
decommissioned too, unless another FortiGate still reports it.

### Rule 42
**Some address space is not one network, and the way to say so is to exclude it.**
Global, CIDR-identified and frozen after create, one-directional containment,
enforced at the single creation seam, **taken space to an allocator rather than a
refusal**, and it **destroys nothing**.

### Rule 43
**A grant is only as narrow as the act it names.** Deploying the agent is
its own key, `agentDeploy` (it was `assets:fullwrite` until 2026-11-03), not
`assets:write`. `assetsProbe` is a **read-only key**.
`credentials` carries the ownership dimension, testing a stored row included.

Across the whole catalogue, **a level exists only where it grants something the
level below it does not.** A rung no button or route asks for is not offered,
because picking it and picking the one below it would be the same grant. A level
also sits where the act belongs: **downloading a backup is the whole database
leaving the host**, so it is not a read, and the asset auto-decommission
thresholds sit on monitor settings rather than the audit-log key. See
[Users, roles and permissions](Users-Roles-and-Permissions#short-ladders).

A level can also be *divided* in the wrong place. The identity providers,
passkey policy and password policy sit on a key of their own,
**Authentication**, rather than under Server Settings — System, because
repointing every login at a different provider must not be a lesser grant than
changing the logo, and each job can be delegated without the other. See
[Who may change how people log in](Users-Roles-and-Permissions#who-may-change-how-people-log-in).

The opposite mistake is one act split across two keys. An alias decides which
**manufacturer profile** a device gets, so the manufacturer alias map could
never really be granted apart from the profiles; it is part of **Manufacturer
Profiles** rather than a key of its own.

### Rule 44
**A quiet window holds the reminder, never skips it — and the reminder that
follows says how long.** Held, never skipped. The hold is closed by the **send**,
not by the window ending. This is the mechanics inside
[rule 92](#rule-92): the windows belong to the automation (or to a global quiet
time), and quiet reaches the escalation tiers too — and, when the quiet time
holds everything, the first alert.

### Rule 45
**An address places a device only through the gate that owns it, and only a
device nothing else can place.** MAC-less assets only, one chain, four refusals.
The derived MAC **is** adopted — refused when another asset already carries it,
and refused for both when two candidates resolve to the same one. Stamps are
never cleared: absence of evidence is not a move.

### Rule 46
**A device filter on an event automation filters the event's subject.** An event
naming no asset cannot satisfy a device filter, so a *filtered* automation never
fires on one — an unconstrained one still does. "Unconstrained" is its own
question, asked first.

### Rule 47
**A PostgreSQL client is chosen by the server's major and verified, never spawned
by bare name.** `pg_dump` refuses a server newer than itself. **Presence is not
compatibility.** A mismatch refuses the backup with the sentence the operator
needs — both versions, the path, the fix — as the error itself, never behind
"see the server log".

### Rule 48
**Nobody hands out authority they do not hold.** Admin-equivalence cannot be
minted by a caller who lacks it, at any of the four sites. The same bar holds on
the other side of the act: resetting an administrator's password, removing
their two-factor methods or passkeys, deleting them or changing their role, and
creating an API token bound to an admin-equivalent role, all need the caller to
be admin-equivalent too — and so does taking admin-equivalence away from a
role, which may never leave the install without an administrator. Deleting an
account ends its ownership: the networks, reservations, credentials, contacts,
devices, maintenance windows, path checks and group firmware bookings it created
become owned by no account (shown as `deleted:<name>`), so a later account with
the same name inherits nothing. Deleting an **API token** does the same for what
the token created. Accounts and roles below that tier stay within reach of
**Users** Read-Write and **API Tokens** Read-Write. Not four-eyes; the mirror of
the last-admin guard. A request with no role snapshot **fails closed**.

---

## Rules 49–64

### Rule 49
**An upgrade never refuses for want of a credential it can find itself, and never
records one it has not proved.** An unresolvable stored id counts as absent; an
explicit one that fails is an error. The transport follows the **credential's
type**. Adoption happens **only on success** — reaching the host is the proof.

### Rule 50
**A response the app did not write is a response with the app's headers missing.**
An unmatched route is **answered**, never dropped to the framework's handler,
which would replace the CSP with one dropping `frame-ancestors` and `form-action`
and echo the request back. The 404 message is a constant. Under `/api/v1` an
anonymous caller gets **401, not 404**.

### Rule 51
**A `DATABASE_URL` is a driver URL; its `sslmode` is translated into libpq's
vocabulary, never copied.** `no-verify` maps to `require`; an unrecognised value
is **refused** rather than dropped, because omitting it silently downgrades TLS
to opportunistic. Copying it unchanged breaks **every backup path on an install
created through the wizard with self-signed certificates ticked**, behind one
generic message.

### Rule 52
**TimescaleDB is part of the install, not a tuning option.** Its absence is a
broken install **from the first byte**, not a problem that begins at a size
threshold — so the capacity warning has **no size gate**. Every install path
provisions it and errors out rather than warning.

### Rule 53
**A device a run could not read keeps its old data, so it is named — never folded
in with one the run skipped.** *Offline* and *unread* are different states and no
surface may sum them. The projection's null-guards mean an absent read never
blanks a good value — and therefore never corrects one either. **"It is being
monitored fine" is not evidence that anything has read it.**

### Rule 54
**A region tag dies when its name is retired, and only then.** Both halves — no
region answers to the name, **and** Polaris recorded retiring it. Stripping every
`region:` tag matching no region is the one thing this must not do, because
manual attachments survive every reconciler.

### Rule 55
**IPAM is the last source consulted for a device's upstream gate — it may add a
parent, never move one, and every surface says which answer it got.** (The
write side, where an address actually places a device, is [rule 45](#rule-45).)
It can only ever **add** a parent, never move one, so the failure mode is a missed
alert and never a false one. An inference has no moment, so the row prints no
timestamp. On the Last Seen Firewall row it is consulted only when no reporting
gate is still in Polaris. A managed FortiSwitch or FortiAP never reaches it,
because its row shows its controller gate.

### Rule 56
**What ignoring an alert costs is answered where the thing that costs it lives:
the note by severity, the reminder by action.** Both tests are **presence, never
truthiness** — an explicit `false` is an answer, an absent key inherits.

### Rule 57
**A sub-asset alerts only if the operator pinned it — the pin IS the statement of
what may alert.** The pin is a gate, never a side effect of retention: every
stream writes samples for unpinned members too. There is **no opt-out**;
un-pinning is how alerting stops. **One exception:** a PoE condition written as
*Interface PoE status* **is** `fault` (or `other-fault`) alerts on every
PoE-capable port, pinned or not. A port with nothing plugged in reports
*searching* and a port you switched PoE off on reports *disabled*, so *fault*
can only mean the switch detected a powered device and failed to power it —
which is the one PoE failure you cannot find another way, because the access
point or camera on the far end never comes up at all. Every other PoE
comparison, and every other interface condition, stays pinned-only.

### Rule 58
**A region tag naming no region strands the whole ranking, so level routing
abstains rather than promoting the container.** Dropping the leaf promotes its
container to L1 — the automation pages the division while the site's own people
hear nothing, and **it is undetectable from every surface an operator has**.
Abstention is scoped to the level arm alone.

### Rule 59
**The controller's view of its own link is a second opinion, and an unreadable
controller has no view at all.** An unreadable controller writes **nothing**;
answered-but-absent is **`unknown`, never `down`**; it never touches
`monitorStatus`. A null produces **no reading at all**.

### Rule 59a
**The controller link is a virtual interface: read on the device's interface
cadence, and only while its interfaces are polled.** Each managed switch and AP
is read on its own interface (system-info) interval — **10 minutes by default**
— not every minute. Turn interface polling off for a device (or turn its
monitoring off) and Polaris stops asking and **clears** the value, so an
automation sees no reading rather than a stale `up`; no event is logged for the
clear. A device in maintenance keeps its last value. `POLARIS_FORTILINK_SWEEP_SEC`
is ignored since 2026-11-16. Operator decision 2026-11-16.

### Rule 60
**A footer that tells the reader who else knows must never name a Bcc.** A blind
copy that appears in a footer every recipient reads has stopped being blind. The
invariant is not "the renderer filters Bcc out" but **"the renderer is never
handed one"**. The footer names the audience of the **send** — one dispatch of
the automation's actions — rather than of the whole alert, so a reminder never
names someone who is only on an escalation tier.

### Rule 61
**Changing a credential ends every other session on it, and rotating your own must
carry the CSRF token across.** The point of a new password is the revocation. The
caller's own session is rotated but kept — and the CSRF token must survive that,
or the still-open page 403s on its next write with nothing thrown anywhere.

### Rule 62
**An install is identified by something it persists, never by the name the runtime
handed the process.** In a container `os.hostname()` is the container id, which is
regenerated on every recreate — an install identified by it would **refuse to
boot after every image upgrade**, reading the stamp the previous container had
written seconds earlier as another host's. Identity is a persisted id under the
state directory.

### Rule 63
**The complexity bar belongs to the operator, and a password that no longer meets
it is replaced on the far side of the second factor.** The schema is a shape
check; the policy is a setting, failing to the **defaults** rather than to "no
policy". Demanding the change in front of the second factor would be an **MFA
bypass wearing a policy's clothes**.

### Rule 64
**A passkey is bound to the origin that issued its challenge, the install decides
what a passkey is for, and it never names an account that does not already
exist.** Local accounts only. The relying party is derived from the request and
**pinned into the ceremony at issue time**. Two deployment shapes cannot host
passkeys at all and return a **reason**; two more are misconfigured proxies
wearing those refusals.

---

### Rule 65
**A delivery test is a specimen of the alert, not a rehearsal against live
inventory.** The automation wizard's test buttons fire against a **made-up
device** — hostname, IP, MAC, location, model, description, sub-asset and charts
are all invented sample data, from the ranges reserved for documentation — and
the alert is attached to no asset, so it never appears on a real device's alert
list. No reading is quoted; the headline states the **condition** you
configured. The email is marked **TEST** in its subject, in a banner above the
body, and in the plain-text alternative, and that marking is added at send time,
so customizing the email template cannot remove it.

### Rule 66
**A measurement window may be counted in readings, and then the hold counts
poll groups.** Switch an average, median, minimum or maximum condition from
minutes to **polls** and the window becomes the last N readings that actually
produced a value, so a device that drops polls is measured over as many
readings as a healthy one. A missed poll is not counted, not filled in and not
read as zero: zero would flatter a dying device, and losing polls is what
[packet loss](#rule-29) and [down detection](#rule-36) are for. (Response time
is the one exception — see [rule 67](#rule-67).)

Only a counted window takes **Sustained for**, and there it counts **groups**:
the readings are cut into separate, non-overlapping groups of N, each group
becomes one reading, and the alert needs that many groups in a row over the
line. So time to alert is group size × sustained groups, which is what the
builder's labels promise. A group that has not filled yet is no reading at all.
See [Triggers → Poll groups](Automation-Triggers#poll-groups).

### Rule 67
**A missed response-time poll is the timeout it cost, and an outage resets the
window.** Response time is the one metric whose failure has a duration: a poll
that heard nothing waited the device's full probe timeout. So inside a
response-time window, a miss that did not put the device Down counts as **the
timeout configured for that device when it was probed** — not skipped, which
would let a device answering one poll in ten read as fast as a healthy one.

The fill is only safe because **going Down resets the window**: everything up
to the poll that declared the outage is discarded, so an outage your down
automation already paged you for does not keep a recovered device alerting on
latency. What counts as Down is your own missed-poll count ([rule 36](#rule-36)),
not a second threshold. A recovered device has **no reading until its window
refills**. Response time defaults to a poll group of 10 in the builder. See
[Triggers → Response time measures misses too](Automation-Triggers#response-time-measures-misses-too-and-forgets-an-outage).

**(a)** The same reset applies to an SD-WAN member's **averaged** latency, jitter
or packet loss. A dead member reports 100 % loss; averaging that into a 15-minute
window would raise a false loss alert the moment a WAN comes back up. So a member
that was down at any point in the window has **no reading** until the outage has
aged out of it (a window counted in polls restarts after the outage). A dead
member is reported by an SD-WAN member state automation, not by its loss.

### Rule 68
**Polaris ships two kinds of MIB, and only one of them is yours to remove.**
The generic IETF/IEEE modules are **built in**: every install has them, nobody
can delete or edit them, and they change only when you update Polaris. That is
what makes interfaces, LLDP, PoE, VLAN tables, storage and ENTITY sensors
collect the moment SNMP works.

A **manufacturer's own MIB** is different. Where Polaris ships one — Cisco's
today — it is loaded into your MIB Database on the first start of a **fresh
install**, where it sits alongside anything you uploaded and **you can delete
it**. An install that was upgraded rather than installed fresh receives none:
your MIB Database is yours, and an upgrade does not add vendor files to it.

A **manufacturer profile** says which symbol *is* the CPU and which pair *is*
the memory — the half a MIB cannot tell you. Polaris ships one only where it
overrides something the generic MIBs cannot already do, which is why Cisco has
one (per-pool memory, and a 5-second CPU where the standard MIB gives a
5-minute average) and MikroTik has none (RouterOS reports CPU, memory and
storage through the standard MIB already).

Deleting either is supported and neither is silent. Without the profile, that
manufacturer falls back to the standard MIBs — the device keeps being
monitored, you lose only the vendor-specific figures. Without the MIB, the
profile's rows read *unresolved* and name the module to re-upload.

---

### Rule 69
**A reservation count is of addresses held, and a release is history.** Polaris
never deletes a reservation when it is given up — it marks it `released` or
`expired` and keeps it, because that history is how you answer "who had .47 in
March". So every count of how full a network is counts only reservations that
are **active and sitting on an address**: the Networks list's Reservations
column, its Utilization percentage, and the bar at the bottom of the address
list all use that same figure, and they agree by construction. A whole-network
reservation holds no individual address and is not counted either — you see it
as the network's `reserved` status instead. The percentage is over the addresses
the CIDR can hand out (254 on a /24); where there is no sensible denominator —
IPv6 — you get an em dash rather than a 0% bar, which would claim the network is
empty.

The unfiltered total still exists and is used for exactly one thing: **what a
deletion or an archive takes with it.** Both remove every reservation row
whatever its status, so both confirmations name that larger number before you
commit.

---

### Rule 70
**Absence from a directory decommissions what that directory manages, and only
when the read was whole.** Deleting a computer object, or disabling a device
account, is how an operator retires a machine — so Active Directory and Entra ID
can act on it, the way the vCenter integration acts on a VM that leaves
the inventory. The pass is **opt-in** per integration (*Decommission devices
that leave the directory*, off by default) because the first run of a sweep
nobody asked for is a fleet-wide status change.

**What decides** is the **Managed by** row on the asset's System tab, not its
list of sources. If the directory manages the asset, its word is final — a DHCP
sighting, a vCenter record or a reporting agent does not keep a deleted computer
object active. If another integration manages it, the sweep only drops its own
stale source row.

**What refuses it**: a scoped *Discover Now* run; a cancelled or capped read; an
**empty** read (a bind failure or a withdrawn consent, far more often than an
emptied directory); and a missing set too large to be ordinary turnover — over
50 devices, or over a fifth of what the integration holds, which is the only
guard that catches a narrowed base DN or a half-revoked grant. Every refusal
writes a warning naming the reason and changes nothing.

**What is not a deletion**: a device your OU or name filter excludes, and a
device *Include disabled* skipped. Both are still in the directory, so both keep
their asset. A disabled device is decommissioned but **keeps** its source row.

See [Integration-Directory](Integration-Directory) for the operator view.

---

### Rule 70a

**A machine deleted from Azure Arc can decommission its asset — when you switch that on.**
With **Decommission machines that leave Azure Arc** ticked on an Azure Arc integration, an
asset that integration manages is set to *decommissioned* once its machine (or connected
cluster) is deleted from Azure, and its `azure:` tags are removed. It follows the same
safeguards as [rule 70](#rule-70), plus one of its own:

- A **disconnected** Arc agent is never a reason. The machine is still in Azure.
- A machine that a filter excludes is not treated as deleted.
- A machine is only judged when **its own subscription** was read. If the app registration
  loses access to a subscription, that subscription's machines are left alone.
- A partial, cancelled or empty read, a single-machine **Discover Now**, and any run that
  would decommission an implausibly large share of the fleet are refused and logged.

It is off by default. Off, nothing changes when a machine leaves Arc.

## Reading a rule correctly

Three habits make these easier to apply:

1. **The invariant is the contract; the narrative is the reason.** When you need
   to know whether something is allowed, read the invariant. When you need to
   know whether to change it, read the narrative first.
2. **Most of these guard against a specific failure** — often a silent one.
   Where a rule looks over-careful, it is usually because the obvious simpler
   version fails invisibly.
3. **Never paraphrase a rule when quoting it.** The wording is load-bearing, and
   half of them turn on a distinction one adjective carries.

### Rule 71
**A figure Polaris reports about itself accounts for itself, and a measurement
whose mechanism broke says so instead of reading zero.** The Maintenance tab's
**Current size** is every relation in the database, and the table list under it
accounts for all of it: Polaris's tables as rows, then a line each for the
pg-boss job queue, the PostgreSQL catalog, anything in another schema, and an
*Unattributed* residual, then a **Total** that matches the figure above. Those
parts are what the total is made of, not a second measurement of it, so they
cannot disagree with it.

Sizes are read from PostgreSQL's catalog rather than by measuring the data
directory, which is what keeps the tab instant on a large install — so a figure
is accurate as of the last `VACUUM`/`ANALYZE`, and the card says so when that
matters. Relations that have never been analyzed report zero pages whatever
they hold, so the card names how many there are **and how many bytes they
hide**, and warns only when that is material (over 64 MB or 1% of the
database) — a few small compressed chunks are normal and get a plain note. The
fix is `vacuumdb --analyze-only`, which is owed after a restore or a PostgreSQL
major-version upgrade. **"Hypertable sizing is degraded"** means
Polaris could not read TimescaleDB's chunk catalog, so the sample tables are
listed at their parent size — near zero — and their real bytes appear under
*Unattributed*. Neither condition is left to be inferred from a number that
looks small: a degraded reading can show a 78.2 GB database whose largest
listed table is 1.4 GB, and nothing else on the card would look wrong.

See [Server-Settings](Server-Settings) for the card itself.

### Rule 72
**A detection script asserts every prerequisite its remediation establishes, and
a mode that establishes nothing refuses instead of reporting success.** The SSH
onboarding scripts Polaris generates come in pairs — a detection half that
answers "is this endpoint ready", and a remediation half that makes it ready —
and the pairing is what lets a fleet self-heal instead of being configured once
and drifting. That only holds if the two halves agree about what "ready" means.

So detection checks the account as well as the key: that it exists, that it is
enabled, and that it is a member of local Administrators on Windows (or has its
sudoers drop-in on Linux). An endpoint missing any of those cannot have the
agent installed on it, so reporting it compliant would be reporting success for
something that does not work.

And when you choose **use an existing account**, the script verifies that
account and **stops** if it is not there or is not an administrator, instead of
carrying on to authorize a key for an account that does not exist. It verifies
without changing anything — choosing an existing account is not asking Polaris
to create one or to promote it.

On Windows, detection also checks the firewall, but only for the state the
remediation itself sets up with the same server address (see
[Rule 76](Business-Rules#rule-76)). With an address, it checks for the Polaris
rule scoped to that address and for Windows' own rule being off. Without one, it
checks that Windows' own rule covers the Domain profile. It never demands
anything the remediation would not do, because a check nothing can satisfy would
make the pair remediate forever.

One consequence you will see: both scripts refuse to download until you have
named the account on the **SSH Deployment** card, because a detection script
without one could not tell you anything useful.

See [Polaris-Agent](Polaris-Agent) for the card and the scripts.

### Rule 73
**Planned downtime is reported as planned, and a scoped view of a window still
reports the whole window.** A device in a maintenance window has its monitor
status frozen, so it is deliberately left out of every "down", "warning" and
"stale" surface Polaris has ([rule 16](#rule-16)) — which means a dashboard
built from those widgets says nothing at all about the devices that are down on
purpose. **Active Maintenance** is the one surface that does, and two things
follow from being the only one.

Its count never wears the red that every other widget's count means "these are
down" in. Nobody should act on planned work, so it is not coloured as though
somebody should.

And filtering it by region, asset type or FortiGate narrows the **list**, not
the windows in it. Every other widget's rows are devices, so dropping the ones
out of scope is right; a maintenance row is a *schedule*, covering whatever mix
of devices it matched. So a schedule appears whenever **any** of its devices is
in scope, and is then shown whole — every device counted, every type named —
with the in-scope share stated beside it ("4 devices (2 in this scope)"). The
alternative reports a smaller outage than the one actually running, which is
the number an operator would size the work and the return time against.

Window times are the **Polaris server's** wall clock, the same clock the
schedule is evaluated against; the countdown beside each one is computed
against yours, so the two agree wherever you are sitting.

See [Maintenance-Windows](Maintenance-Windows) and
[Dashboard](Dashboard#the-widget-library).

### Rule 74

**A field Polaris writes onto a device is budgeted where you type it, and the
budget is the device's.**

A DHCP reservation's **notes** are a plain comment on a network Polaris only
reads. On a network it pushes to, they are the body of the FortiGate's
`reserved-address` description, which the device holds 255 characters of — and
Polaris spends part of that on the wrapper that makes the entry attributable:

```
Polaris/<user>: <notes> [<hostname>]
```

The prefix is how a FortiGate admin tells Polaris's entries from hand-made ones.
The bracketed hostname at the end is how Polaris reads the hostname back off the
gate if it ever has to rebuild from one.

Everything in those 255 characters competes, so the room left for notes is
**computed**, not fixed: a long service-account name or a long hostname leaves
less. The form counts it down for you while you type.

Going over is **refused** — the save fails, naming the budget, what you typed
and how many characters to cut. Polaris does not truncate, because a cut costs
twice: the comment is shortened on the firewall with nothing said at either
end, and the cut takes the trailing `[hostname]` with it, after which the next
discovery would read the tail of the note back as the device's hostname.

Two things this does **not** do. It does not apply off a pushing network —
there is no device field to fit. And it does not block an edit to some other
field on a reservation whose stored note is already over budget (one written by
discovery, for example): only a save that actually changes the notes or the hostname is
judged, so a row can always be shortened rather than being stuck.

See [IPAM](IPAM#pushing-reservations-to-the-gate).

### Rule 75

**An alert may name many problems on one device, and it ends only when the
last of them does.**

A PoE fault rarely hits one port. A power supply browns out and eight ports
fault inside the same minute — and alerted one per port that is eight alerts,
eight emails and eight acknowledge links for one problem.

An automation that watches something per component (per interface, per mount,
per sensor) can tick **Raise one alert per device, not one per interface** on its
Actions step. Every affected component is then named on **one** alert, one
acknowledgement covers all of them, and the alert **stays up until the last one
recovers** — the first port to come back does not mail "Resolved" while seven
are still down. A component that goes wrong later joins the same alert and sends
one more message naming the whole set, and that **re-opens the alert if it had
been acknowledged**: acknowledging "3 ports faulted" is not acknowledging
"9 ports faulted". The alert carries the worst severity among the components
still affected.

**Alert groups** (Automations → Alert Groups) go one step further: several
automations whose alerts about the same device should read as one. The group
decides **who is told and how** — its notify actions, escalation, reminders,
acknowledge-note policy and email layout — while each member automation still
decides **what counts as a problem**. While an automation is in a group it stops
delivering on its own. A group can be limited to some devices; on the others its
members alert exactly as they would outside it.

A group can also make one alert **per automation** (every device one automation
trips, together) or **per device + automation**, which does both at once: one
alert for the whole group, every device and every automation in it, its
subject counting them (*"3 path checks · 80 devices"*). It can also fold **by subnet** instead of by device: every device it
governs whose IP is in the same IPAM network shares one alert, each device a
member, and the alert ends when the last of them recovers. A device in no
recorded network alerts on its own. Because a subnet group folds devices, it
also accepts automations about the whole device (as a per-automation or device + automation group does) — `monitorStatus == down` above
all — which a device group refuses. See
[One alert per subnet](Automations#one-alert-per-subnet).

A grouped alert's **first email waits one polling interval** after the alert
opens, so the devices and automations that fail with it are in that first
email rather than in a string of updates. The alert shows in Polaris straight
away; only the email (and the other actions) waits. An alert that recovers
before its first email went sends nothing at all — no "Resolved" either.
After the first email, devices joining or recovering are collected and sent as
one update email at most once per polling interval. A recovery alone never
sends an update (rule 75(a)): with only recoveries to report, nothing is
emailed until something new goes wrong or the last member recovers and the
alert is resolved.

Turning grouping on or off, changing a group's members, devices or fold, or disabling
or deleting a group ends the affected live alerts, and the next check raises
them again under whoever owns them now. An alert never changes hands mid-life.

A **disabled** group does nothing at all (rule 75(b)): its automations alert
exactly as they would if they were in no group — one alert per device, sent
through each automation's own actions — and are never folded the group's way.
To stop the alerts themselves, disable the automations.

### Rule 76

**Access is granted on the network profile the endpoint is actually on, and
scoping it counts for nothing while a wider rule stands beside it.**

Installing the OpenSSH Server capability makes Windows create a firewall rule of
its own, `OpenSSH-Server-In-TCP`. That rule accepts TCP/22 from **any source**,
and it applies to the **Private profile only**. Both halves matter:

- A **domain-joined** endpoint is on the Domain profile, so the rule never
  applies to it. sshd is installed, running, and unreachable — the service looks
  healthy and the event log says nothing.
- On a Private network it opens port 22 to **every host on it**. Firewall rules
  are additive allows, so a tightly scoped rule beside it narrows nothing.

The Windows onboarding script settles it, and what "settled" means depends on
whether you filled in **Polaris server address**:

| Server address | Windows firewall after the run |
|---|---|
| set | `Polaris SSH (TCP 22)` allows TCP/22 from that address on **every** profile, and `OpenSSH-Server-In-TCP` is **disabled** — the Polaris rule is the only way in |
| blank | nothing is opened, and `OpenSSH-Server-In-TCP` is widened from Private to **Domain, Private** so a domain-joined endpoint is reachable. Which sources may connect is unchanged, so restrict port 22 some other way |

**Public is never added**, on either path: being unreachable on your own domain
network is the problem being solved, and an any-source rule on the profile a
laptop picks up in an airport is not part of it. Both paths are safe to re-run,
and the detection script checks for whichever of the two shapes the same server
address produces, so a machine left on Private-only is remediated rather than
reported healthy.

See [Polaris Agent](Polaris-Agent#the-windows-firewall-rule-and-the-one-windows-writes-for-itself).

### Rule 77

**A VIP describes an address; it does not claim it — and the status says every
fact it has.**

A FortiGate virtual IP states what happens to traffic for an address. That is a
third fact about the address, beside who holds it and how the gate hands it out
([rule 23](#rule-23)), and it is never treated as the single answer.

**An address behind a VIP can be reserved.** The addresses behind a VIP — its
mapped addresses, a virtual server's realserver pool — are ordinary hosts that
want a DHCP reservation, and holding the external one in the address register
is a reasonable thing to want. The VIP rides along: the new reservation carries
it, the address keeps reporting it, and the row reads **VIP / Reserved**.
Editing and releasing a VIP row are refused, because that mapping belongs to
the device. An interface address is refused outright: it is live on an
interface.

**The VIP is always visible.** One fact per address would hide it — a VIP on a
leased address would read "DHCP Lease", and a VIP on a conflicted address
"Conflict", even on an address whose reservation was refused *because* of that
VIP. So Status reports the VIP first and what is happening to the address
second: **VIP / Leased**, **VIP / Reserved**, **VIP / Conflict**, or **VS /…**
for a load-balance virtual server. Addresses with no VIP show the plain label.
The exports of the address list
use the same wording, so a PDF cannot disagree with the table it came from.

The per-network **Discover** button reads the gate's VIP table as part of its
pass. A VIP table it could not read is reported as not read — never as "there
are no VIPs" — so nothing already recorded is retired on a failed read
([rule 53](#rule-53)), and a VIP is only ever retired by the gate that owns it.

**A VIP deleted on the gate leaves your reservation alone.** Integration
discovery removes the VIP from a reservation you made, or from a DHCP lease or
reservation, once the gate's VIP table no longer lists a VIP of that name at
that address. The reservation and its fields stay. This covers networks you
built by hand, which the per-network **Discover** button does not run on, and
the same read-or-nothing and owning-gate limits apply.

See [IPAM](IPAM#addresses-that-carry-a-firewall-vip).

### Rule 78

**An automation may choose to speak for a silenced device, and then it must
name who silenced it.**

A device behind a down switch or firewall is **dependency-down** (Dep. Down),
and every automation stays silent about it — the outage is the parent's, and one
alert on the parent is the whole story ([rule 37](#rule-37), [rule 16](#rule-16)).
That is right for the network team and wrong for the people who only watch one
device: the operators subscribed to a PLC's down automation hear nothing when
the switch above it dies.

So a `monitor status is down` automation — and only that kind — can tick
**Dependency-Down Bypass** on its Actions step. With it on, the automation still
raises its alert **the moment the device turns Dep. Down**; it does not wait for
the device's own missed-poll count, because the upstream's confirmed outage is
the evidence. The alert **says DEPENDENCY DOWN** in the subject, the headline
and the message, and **names the upstream device** — and, when that device is
itself Dep. Down under something further up, the device that is actually down
(a suppressed switch's FortiGate). If Polaris cannot work out who, the alert
still goes out, saying so.

The alert's kind follows the device's state. A plain Down alert on a device that
then turns Dep. Down is **ended and raised again** as dependency-down, naming
the switch; a dependency-down alert whose upstream has recovered while the
device is still down is ended and raised again as the device's own outage.
Neither sends a "resolved" message — nothing recovered.

Three things the toggle does **not** change. A **maintenance window still
silences** the device, whether the window is on the device itself or on
anything above it: a PLC behind a switch that is being upgraded is planned
downtime, not an outage, and an alert already live when that window opens is
retired. Polaris looks up **every** dark path above the device for that window,
not only the one it names in the alert, so a switch in between that briefly
reads down in its own right (a flapping uplink) does not hide the window
above it. **Reminders and escalation still wait** while the device
is dependency-down — you get one notification, and the follow-ups resume when
the upstream is back. And every automation **without** the toggle stays silent
about a dependency-down device.

See [Dependency suppression](Dependency-Suppression) and
[Automation triggers](Automation-Triggers#monitorstatus--down-is-the-down-detection-automation).

### Rule 78a

**A dependency-down alert is acknowledged when its root cause's own alert is,
and says whose acknowledgement it carries.**

When the device that is actually down — the root cause a dependency-down alert
names — has its own Down alert acknowledged, every live DEPENDENCY DOWN alert
naming that device is acknowledged with it: same person, same note, same
time. A
dependency-down alert raised after that acknowledgement is raised already
acknowledged. It is still delivered; the acknowledgement says the outage is
owned, not that nobody else needs to know.

On the Active Alerts widget, hovering the **ack** pill on one of these alerts
shows who acknowledged it, the line *Inherited from the root cause's alert on
&lt;device&gt;*, and the note typed on that alert.

It works one way only: acknowledging a dependency-down alert acknowledges
nothing upstream. A root cause that is in a maintenance window or under a
dependency test raises no Down alert of its own, so there is nothing to inherit.

### Rule 78b

**A new automation never makes an acknowledged outage read as unowned.**

If a device is down and its Down alert has been acknowledged, a *different*
"monitor status is down" automation that then raises an alert on the same device
(one you just created, or one with a longer hold that fires later) raises it
already acknowledged, with the same person, note and acknowledgement time —
the time shown is when the outage was acknowledged, not when the new alert
fired. It is still delivered;
its reminders and acknowledgement-stopped escalation stay quiet, because
someone already owns the outage.

Hovering the **ack** pill shows *Carried over from another automation's down
alert on this device* above the note. Only the moment a new alert is raised is
covered: acknowledging one down alert does not acknowledge others already open
on the device. An acknowledged *warning* alert does not count, and a grouped
alert ([rule 75](#rule-75)) inherits nothing.

### Rule 79

**Removing a MAC from an asset is a correction, not a block.**

An asset's MAC list is not a list of its network cards. It is every address
anything has ever seen that device transmit as — which includes docks and USB
adapters (the address follows the dock, not the laptop), randomised Wi-Fi
addresses, and identities relayed through ZTNA, plus whatever a merge brought
across from another record. So the list sometimes names an address belonging to
a different device, and the **×** beside each entry is how you say so.

What it does not do is blacklist the address. The row is deleted and nothing
else; if the network reports that MAC against the asset again, the next
discovery run adds it back. That is deliberate, and it is useful:

- An address inherited from a bad merge, or from a lease on a device that is
  gone, is never reported again — so deleting it is the whole fix.
- An address that **comes straight back** is being transmitted right now. Some
  physical thing is presenting it alongside this device. Suppressing it would
  leave you with an asset record that is wrong but looks right.

So a MAC that keeps returning is telling you the association is live, not that
the button failed. Go and find the dock.

Removing the entry that is currently the asset's primary **MAC Address**
promotes the best survivor: the device's own cards — as reported by the Polaris
Agent, Intune or vCenter — outrank anything a firewall or switch merely saw. A
folded port range (`AA:…:00 – AA:…:2F`) is a block of switch ports rather than a
device identity, so it is never promoted; an asset left holding only ranges
correctly shows no primary MAC.

Needs **Assets: Write** (the built-in *assetsadmin* role, and admin).

See [Assets](Assets#correcting-a-wrong-mac-association).

### Rule 80

**Downtime Polaris itself causes is not an incident, and a silence it grants
expires on its own.**

Upgrading, reinstalling or uninstalling the [Polaris Agent](Polaris-Agent) stops
the agent service on the host. That drops the agent's connection, which raises
`agent.disconnected` — and the built-in automation on that event would page you
about work you asked for.

So each of those three operations puts the asset into a
[maintenance window](Maintenance-Windows#windows-polaris-opens-for-itself) for
its duration. A first install and a retry do not: there is no agent running to
disconnect, and silencing a host mid-install would hide a real failure.

Two parts of this are deliberate and worth knowing:

- **It ends when the agent comes back**, not when the installer finishes. The
  disconnect can take up to a minute to be noticed, so ending the window early
  would let the alert through anyway.
- **It expires on its own** — 20 minutes for an upgrade or uninstall, 30 for a
  reinstall — whatever happened to the operation that opened it. A device in
  maintenance is not being monitored, so a window that could be left open by a
  crashed upgrade would quietly stop watching a production machine. If that cap
  is ever reached, the alert that was suppressed fires late rather than never.

A failed operation ends its window immediately: an agent that is down because
its upgrade failed is exactly what you want to hear about.

See [Maintenance Windows](Maintenance-Windows#windows-polaris-opens-for-itself)
and [Polaris Agent](Polaris-Agent#upgrading).

### Rule 80a

**A silence is granted for when the event happened, not for when something got
round to reading it.**

An agent upgrade's maintenance window is only about two seconds wide — you can
see it in the asset's own event list:

```
10:30:47  agent.upgrade_kickoff     0.19.0 -> 0.20.0
10:30:47  maintenance.entered       Polaris Agent upgrade
10:30:49  agent.disconnected        WARNING
10:30:49  agent.connected
10:30:49  maintenance.exited
```

The device is in maintenance when the disconnect is recorded. But **automations
that watch events are evaluated once a minute**, against a backlog, so by the
time one looks, that window has been shut for most of a minute and the device
is back to active. Asking "is this device in maintenance?" at that point would
mean **any maintenance window shorter than a minute suppresses nothing at
all** — an agent upgrade, a short scheduled window, or releasing a device from
maintenance shortly after something happened to it.

So event automations ask "was it in maintenance when this happened?", checking
the device's maintenance **history** at the moment the event was recorded. In
practice:

- **An event that happened inside a maintenance window stays silent**, however
  briefly that window was open and however long ago it closed.
- **An event just outside one still alerts.** A device that drops again ten
  seconds after its upgrade finished is a real outage and you will hear about
  it.
- **A failed upgrade still alerts.** Polaris ends the maintenance window
  *before* recording the failure, deliberately, so an agent that is down
  because its upgrade failed is never covered by the silence its own upgrade
  was granted.
- **Recovery still clears.** The counterpart event that closes an alert is
  never suppressed — otherwise an alert raised before a window could be left
  with nothing able to clear it.

One limit worth knowing: this covers maintenance windows. A device silenced by
[dependency suppression](Dependency-Suppression) that recovers within the same
minute can still produce an alert, because Polaris keeps no history of when
suppression started and stopped the way it does for windows.

See [Maintenance Windows](Maintenance-Windows) and
[Automation Triggers](Automation-Triggers).

### Rule 81
Not in use — the number is not reused.

### Rule 82

**A measurement of the host must not be dominated by the measurer, and a
scheduling offset is not a way to protect one.**

The [Polaris Agent](Polaris-Agent#what-the-cpu-number-measures) does not measure
host CPU over a short sampling window. On a **single-vCPU VM** such a window is
actively wrong: if one of the agent's own collections is still running when the
window opens, it holds the only core, and the sample reports close to 100% CPU
for a host that is otherwise idle.

The error is not random, which is what makes it worth a rule. The same
collections overrun on the same hosts every minute, so those hosts would read
high the same way every time, and nothing on the chart would say so.

[Spreading the collections across the minute](Polaris-Agent#the-collections-are-spread-across-the-minute)
cannot prevent this. **An offset controls when a collection starts, not how long
it runs**, and on the small hosts where this matters everything runs long.

So there is no sampling window. The agent reads the operating system's running
CPU counters and reports the difference since its previous sample, which
means:

- **The measured span is the whole interval between samples** — by default 60
  seconds. Nothing goes unmeasured, and the agent's own work can only ever
  count for what it actually costs.
- **The chart is flatter, and CPU thresholds fire on a sustained average**
  rather than on whichever second happened to be sampled.
- **The sample interval is the smoothing.** Shorten `telemetry_interval_sec` on
  a host you want a sharper chart for; that shortens the averaging window too.

This applies to host CPU. Per-program CPU still takes a brief sample, because a
single program's percentage is measured against elapsed time rather than against
the machine — a collection competing with it makes that number read *low*, not
high.

See [Polaris Agent](Polaris-Agent#what-the-cpu-number-measures).

### Rule 83

**A serial belongs to one device and one owner; two claimants is a report,
never a silent winner.**

A serial number is meant to settle arguments, and two situations can make it the
argument instead. Polaris reports both on the
[Conflicts](Conflict-Resolution) page.

**One device, two FortiGates.** A FortiSwitch or FortiAP is discovered through
the gate that manages it. If two gates both carry it on their managed roster —
because the device was moved and nobody removed it from the old gate's
configuration, or because two integrations cover overlapping equipment — then
**whichever integration ran discovery most recently would own the record**, and
the next run of the other one would take it back. That decides the device's
parent for [dependency suppression](Dependency-Suppression), where it appears on
the [Device Map](Device-Map), which region tags it carries, and which gate a
description sync is addressed to. None of it would be visible: the record would
simply say something different depending on which run was last.

The card names both gates and, for each, when it last reported the device. That
last column is the one that tells the two explanations apart, because a gate
that has genuinely lost the device stops reporting it.

**Polaris changes nothing on the devices, and picks no winner.** A completed
move and a forgotten roster entry look identical for as long as both gates keep
answering, and only you know which happened — the fix is on the FortiGates
either way. So remove the device from the gate that no
longer owns it, and **the card closes itself** once that gate has stopped
reporting it for two days. A stale entry keeps being reported, so it keeps the
card.

**One serial, two records.** The other case is two assets carrying the same
serial — usually one device that two integrations both found and nothing
cross-linked, or a record that outlived a re-enrolment. Here there is nothing to
weigh up: a serial identifies one unit, so the card's action is a merge, either
one-click from the row you want to keep or through the full comparison first.
Merging needs full read-write on Assets, because it deletes a record. Most of
these never reach you: a background pass merges them automatically every 30
minutes, and the card appears only for a group that pass declined or failed to
merge.

Serials that identify nothing are ignored rather than reported: the placeholders
some hardware ships (`To Be Filled By O.E.M.`, `Default string`, `System Serial
Number`, `Not Specified`, in any capitalisation, spacing or punctuation, and a
serial that is one character repeated), anything under four characters, and any
serial shared by more than three assets — past that count the serial is the problem, not the
assets. If two genuinely different units do report one serial, Reject the card
and that pair will not come back.

Those placeholders are also refused at the point a serial would be recorded,
not just here — see [Rule 84](#rule-84).

**A retired gate is not a claimant.** Once a FortiGate's asset is decommissioned
or disabled, its last report no longer counts — so after a swap, the old gate
stops contesting the new one's switches and APs straight away rather than two
days later.

See [Conflict Resolution](Conflict-Resolution) and
[Integration: Fortinet](Integration-Fortinet).

### Rule 84

**A serial that identifies nothing is refused when it would be recorded, not
when something later reads it.**

Hardware is supposed to carry a serial number programmed at the factory.
Plenty of it does not, and reports a placeholder instead — `To Be Filled By
O.E.M.`, `Default string`, `System Serial Number`, a row of zeroes. Every unit
of that model reports the same one. Spelling does not matter: `DEFAULTSTRING`
and `Default_String` are the same placeholder as `Default string`.

Polaris refuses those values wherever a serial would be recorded, rather than
storing them and filtering them later. Three things follow, and they are what
you will actually see:

- **An asset shows no serial rather than a fake one.** An empty Serial Number
  field means nothing that saw this device could tell you — not that the value
  was lost.
- **Polaris falls through to the next source.** A device known to both an agent
  and Intune, where the agent can only read a placeholder, shows Intune's
  serial. The agent normally outranks Intune for this field; it does not get to
  win it with a value that identifies nothing.
- **A stored placeholder is cleared once nothing can replace it**, and the
  change is written to Events as `asset.serial.cleared`. This is why a serial
  can disappear from a Windows asset after you upgrade its agent — see
  [Polaris Agent](Polaris-Agent#host-identity--hostname-os-make-model-serial).
  It was never that machine's serial.

Serials are still checked for uniqueness on top of this. A value can be
well-formed and still not identify anything — a cloned VM inherits its
template's serial, and a machine whose agent has not been upgraded yet keeps
whatever it reported before. A serial two different assets both claim is not
used to match them.

See [Polaris Agent](Polaris-Agent) and [Conflict Resolution](Conflict-Resolution).

### Rule 85

**A path check measures the path from a host, not the host — and the
automation, not the check, decides what failing means.**

A [path check](Path-Monitor) is run by the Polaris Agent on each
matching host, and optionally by the Polaris server itself. Its result
describes whether that source can reach the target, so:

- **It never changes the host's status.** A laptop that cannot reach the
  intranet is not a laptop that is down. The host's own Up / Down comes only
  from its agent's response time.
- **A check has no threshold.** You set the SLA in a **Path Monitor**
  automation on the path-check metrics (latency, failure rate, HTTP status,
  pass / fail, hop count, TLS days remaining). It only ever watches hosts with
  the Polaris Agent installed; the Devices step narrows those, and a tree can't
  mix path conditions with device conditions. Holds, severity bands, resets, maintenance
  windows and dependency suppression all work the same as for any other
  automation. One difference from packet loss: the failure rate has no
  "ignore readings at or above" ceiling, so a target that fails **every** run
  alerts — the host is up and reporting, so no other automation covers it.
- **Response bodies are not kept by default.** Every run stores a fingerprint
  (SHA-256) and the size of the body. Up to 4 KB of the body itself is kept
  only when a run fails, so you can see what came back, or when you turn on
  *Keep body excerpt* for that check.
- **Some targets are refused.** Loopback, link-local (including cloud
  metadata addresses), multicast, IPv6 addresses, URLs with a user name or
  password in them, and the Polaris server itself cannot be a check target.
  Private (RFC 1918) addresses are allowed.
- **A result from a source that stopped running reads Stale (85(a)).** Once
  a host's agent is offline, or no run has arrived for three intervals plus
  two minutes, its last result is shown as a grey **Stale** instead of OK or
  Fail, and the list counts it apart. The tooltip says why and what the last
  result was. This changes only what is shown; alerts follow the automation
  as before.
- **A run keeps the cookies a site sets, for that run only (85(b)).** When a
  check follows redirects, a cookie the site sets on one hop is sent back on
  the next hops, but only to the exact host that set it. Nothing is stored,
  and the next run starts with no cookies. This is what lets a check pass a
  load balancer that redirects to itself until it sees its cookie (agent
  0.29.3 or later; the Polaris server always).
- **A route change is an Event, not an alert state.** When an agent's
  traceroute takes a different set of hops from last time, Polaris writes
  `path_check.path_changed` to Events (at most once every 10 minutes per host
  and check). You can alert on it with a Path Monitor automation set to fire
  when the route changes.
- **A changed certificate is an Event too (85(c)).** When the TLS
  certificate an HTTPS check sees from a host has a different expiry date
  from the last one, Polaris writes `path_check.tls_cert_changed`, saying
  whether the expiry moved later (renewed) or earlier. The first certificate
  is a starting point, a run that could not connect is ignored, and there is
  at most one such event every 10 minutes per host and check. Alert on it with
  a Path Monitor automation set to fire when the certificate changes.
- **A late traceroute is history, not a route change (85(d)).** A traceroute
  that arrives after a newer one from the same host (an agent catching up after
  a reconnect, say) is kept in the check's history but is not compared with the
  current route, so it never writes `path_check.path_changed`.
- **A Path Monitor event names its check's target (85(e)).** The certificate
  changed and route changed events record what the check points at (its URL,
  host:port or host) as it was when the event was written. An automation on
  either event can use `{check.target}`, `{check.name}` and `{check.id}`, so a
  script's arguments can say `target={check.target}` and one automation can
  cover every check. Automations on a path check reading (latency, days
  remaining, ...) leave these blank.
- **An asset's Alerts tab lists Path Monitor automations only on agent hosts
  (85(f)).** A Path Monitor automation can only fire for a host with an active
  Polaris Agent, so it appears in the automation list on those hosts' Alerts
  tab and on no other asset's, even when it is set to All assets.
- **A decommissioned asset stops being a source (85(g)).** When you set an
  asset to *Decommissioned*, it is taken off every path check at once: a check
  that had it ticked loses the tick, its results are removed from the check, and
  its agent is told to stop running them. A `path_check.source_removed` event on
  the asset lists the checks it left. Decommissions made by discovery or the
  stale-asset job are picked up within 5 minutes. If you bring the asset back,
  checks that matched it by filter pick it up again; ticked checks must be
  ticked again.
- **The Polaris server is a source, not an asset.** Its results are charted
  and listed under the check's Results. They alert only through a Path Monitor
  automation with *Include the Polaris server's own runs* ticked. That works
  for a single condition, not alongside a custom reset condition, and no device
  filter, maintenance window or dependency applies to the server. A route
  change it sees names the check rather than a device. Pointing the server at a target needs *Read-Write* on **Network
  Discovery** as well as on Path Monitor, because the server probes from its
  own network, where no agent host may be able to reach. Turning the server
  off, renaming the check or changing its agent hosts does not.
- **A check that signs in runs only from the Polaris server.** A web check can
  authenticate with an HTTP credential (Bearer, Basic or Digest), and such a
  check is never sent to an agent, so the password or token never leaves the
  server. Anyone with Read-Only on Credentials can pick a credential and test
  with it, but not change it. Checks only ever send GET or HEAD.

See [Path Checks](Path-Monitor) and [Automation Triggers](Automation-Triggers).

### Rule 86

**An agent that deployed and went quiet has missed its poll, unless Polaris is
the one that stopped listening.**

Nothing polls a host that is monitored by the Polaris Agent. The agent sends its
own response-time readings, so a host that dies, crashes, loses its network or
has its agent stopped simply stops sending. Polaris counts that silence as a
missed poll.

Once an agent that finished deploying has not been heard from for **two polling
intervals** (and never less than one interval plus a minute), each poll it
misses is recorded exactly like a failed ping. The asset turns **Warning**, then
**Down** when your down-detection automation's missed-poll count is reached, and
**Asset down** fires. At the default 60-second interval with three missed polls,
that is about four minutes from the last reading. The chart shows the outage as
a dive, and the asset recovers on the agent's next real reading.

What does **not** count:

- **An agent that has not finished deploying**: still installing, failed,
  uninstalling, or revoked. Polaris does not expect to hear from it.
- **An agent upgrade, reinstall or uninstall.** The asset is in a maintenance
  hold for that ([rule 80](Business-Rules#rule-80)).
- **Polaris being down.** After a restart or an update, every agent gets a full
  window to reconnect before its silence counts. If *no* agent anywhere is
  reporting, Polaris assumes it is the one not receiving (a stopped web service
  or proxy, say) and records nothing. This check needs at least two agents. With
  a single agent the two cases look the same, and Polaris alerts rather than
  staying silent.

The warning-level **Agent disconnected** automation still fires as well. It
describes the agent's connection; **Asset down** describes the host.

See [Polaris Agent](Polaris-Agent#when-the-host-stops-reporting) and
[Monitor States](Monitor-States).

### Rule 87

**A firmware image is offered only to a device whose serial names the image's
platform, and only forward; the flash takes a hold and never records a version
it has not read back.**

This covers Fortinet switches, access points and FortiGate firewalls. The [Repository](Server-Settings#repository) files
firmware images under a model, but a device is matched on its **platform** — the token in the image's
own header, which is the first six characters of the serial numbers the image
was built for. An image whose header cannot be read is stored and never
offered. A device is offered an image only when the platform matches **and**
the image is strictly newer than what it runs; a device whose version Polaris
cannot read is offered nothing. Never a downgrade — the switch's own
compatibility check is consulted too, and a "downgrade" answer aborts before
anything is flashed. Polaris does **not** check Fortinet's supported upgrade
path for a FortiGate (which intermediate versions a jump must pass through);
the approval dialog says so, and following it is the operator's job.

Each platform under a model keeps two images, a **primary** and a **backup**
(one model can hold several platforms, such as a 61F and a 601E under
"FortiGate"; uploading for one never touches another's). Only the primary is
offered on its own; the backup is named in the approval dialog when it is also
newer than the device. The upgrade request carries the image you approved by
name, and it must be one of those two — a click can never push an image nobody
looked at.

The same match feeds the automation field
[`firmwareVsPrimary`](Automation-Triggers#firmwarevsprimary--what-the-repository-would-push):
`current`, `older` or `newer` against the platform's primary image, and no
reading at all for a device the Repository cannot place. FortiGates get
readings too; the baseline automation **Firmware differs from repository
primary** (informational) is that field with `!= current`, scoped to switches
and access points — add Firewall to its scope to be told about gates.

Each upgrade signs in with the login bound in the Repository, the most
specific of model, device type and manufacturer. A FortiGate can also sign in
with an API token — a REST API credential, or the token of the FortiGate or
FortiManager integration that discovered it. A binding that cannot sign in to
the device in hand (a token bound where a switch would use it, an integration
that holds no token) is skipped, and the next wider binding is used instead.

An upgrade does not start on a device that is down, warning, recovering,
behind a parent that is down, decommissioned, quarantined, in storage or
disabled; nor while another flash is running on that device, on a switch above
or below it, or on its MCLAG peer. A **FortiGate in an HA cluster** is not
upgraded at all: its Firmware card says so, booking is
refused, and the upgrade checks the gate's own HA setting again before it
sends anything. A device in a scheduled maintenance window
is fine — that is when you flash. The flash opens a
[maintenance window of its own](Maintenance-Windows#windows-polaris-opens-for-itself)
(45 minutes at most) that suppresses everything behind the device. A failed
run ends it at once. A run that got as far as the reboot keeps it open until
**Polaris's own monitoring** answers the device again, for up to 10 more
minutes: a device's web interface, which the upgrade talks to, often comes
back minutes before the SNMP agent that monitoring polls. The window keeps
scheduled polling off the device, so during this wait the upgrade runs the
device's monitoring probe itself every 15 seconds. It uses the same polling
method, so a managed FortiSwitch or FortiAP counts as back when its FortiGate
reports it connected, not when it answers a ping. If the probe still
has not answered by then, the window ends anyway and the device is judged
normally.

The run records what the device **reported after it came back**; it never
rewrites the asset's OS/firmware field itself. The field is updated from what
the device itself reports to monitoring, which is the path any other firmware
change takes too. A FortiSwitch or FortiAP's version comes from its
FortiGate's controller table, read every minute. A FortiGate polled over its
REST API reports its version on every poll. Anything else waits for the next
discovery. Until the field catches up the card says *Flashed* rather than
offering the same image again. The device's own report outranks the
integration's discovered copy for this one field, and it is acted on only
when the version really changes. The same version written differently
(`7.4.5` against `v7.4.5`) is not a change.

Starting an upgrade needs **Read-Write on Assets**: whoever may edit an
asset may upgrade it. The `firmware` key covers the Repository only — Read
to see it, Read-Write to upload and manage images. Every role with Assets
Read-Write can therefore reboot a switch, access point or firewall; the approval
dialog and the checks above are what stand between a click and a flash. An
upgrade booked for later takes the same approval and the same checks — see
[rule 93](#rule-93).

See [Server Settings → Repository](Server-Settings#repository) and
[Assets → Firmware](Assets#firmware).

### Rule 88

Retired — the number is not reused. Leaving unused SD-WAN members out of an
alert is governed by [rule 98](#rule-98).

### Rule 89

**A per-core CPU hold follows one core, the alert names it, and it yields to the
all-cores alert on the same device.**

The **CPU core utilization** condition (`cpuCorePct`) finds single-threaded
applications. "Above 90% for 3 polls" means the **same core** was above 90% on
three polls in a row. Different cores each spiking once does not count. It
raises **one alert per device**, naming the cores that stayed over the line,
with the top five processes by CPU. Only the Polaris Agent, vCenter and Unraid / TrueNAS hosts report
per-core figures; any other device has no reading for it.

When the whole device is busy, every core is hot. So while the device has an
open **CPU utilization** alert, the per-core automation does not alert on it,
and an alert it already raised clears as *superseded*. Once the CPU utilization
alert clears, the per-core automation can alert again if a core is still hot.
Per-core conditions inside a multi-condition automation are not affected.

See [Automation Triggers → CPU core utilization](Automation-Triggers#cpu-core-utilization).

### Rule 90

**An SD-WAN member riding a parent that is over the same line does not alert;
the parent's alert names the cause.**

An overlay (an IPsec tunnel that is an SD-WAN member) rides an underlay port:
Overlay-3 over wan2. When wan2 loses packets, every overlay on it loses
packets too. Instead of one alert for wan2 and one for each overlay, Polaris
raises only the wan2 alert.

This applies to SD-WAN packet loss, latency, jitter and member state. An
overlay's alert is held back while its underlay is over the same line in the
same automation, or while any automation has an open alert on the same
condition about the underlay. It is also held back while the underlay is
down: its port is down, or it is dead on any health check. That holds
whatever health checks the automation is narrowed to. Polaris learns which port a tunnel rides from
the FortiGate's IPsec configuration. An overlay alert that was already open
clears as *superseded*, with no "resolved" notification: the overlay has not
recovered, its parent's alert covers it. An overlay whose underlay is
healthy alerts as usual.

See [Automation Triggers → SD-WAN](Automation-Triggers#sd-wan).

### Rule 91

**A hostname is not an identity. A name that several switches or access points
share is resolved by where the device sits, or not at all.**

On a FortiLink fleet the switch name is often set per site, so "IDF-1" exists
behind every FortiGate. A device's *Last Seen Switch*, its *Last Seen AP* and an
access point's uplink switch are all recorded by name. Turning such a name into
whichever same-named device turns up first could pick one at another site, and
the dependency tree would drift: devices shown under, and silenced behind, a
switch they never sat under.

So a shared name is settled by evidence about the device itself: first the
switch whose MAC table currently holds the device's MAC, then the FortiGate that
last saw the device (or, for an access point, its own controller), then the
FortiGate that owns the device's network. When none of those singles out one
device, Polaris places nothing rather than guessing. The device then hangs off
the FortiGate that saw it, so it is still at the right site. A name that is
unique never needs any of this.

**91(a)** The same holds when discovery compares a new record with the assets
already in Polaris. A shared name, including one that matches only on the first
15 characters (the Windows NetBIOS limit), is not offered as a duplicate when the
two records disagree about what they are. That is the case when both have serial
numbers and those numbers differ, or when one is a switch, router, firewall or
access point and the other is a computer, server, printer, virtual-machine host
or container. Each record then keeps its own asset. Review cards already waiting
in the Conflicts queue for such a pair are rejected by the system on that
integration's next discovery run, and an event on the asset records why.

Two switches with different serial numbers are never merged for sharing a
hostname. In the dependency tree, rows that share a name show their serial
number (or address) beside it, so you can tell them apart before you click.

See [Dependency suppression → Rules that keep the graph honest](Dependency-Suppression#rules-that-keep-the-graph-honest).

**A DHCP hostname cannot move a monitored asset.** A device chooses the
hostname it puts in its DHCP request. When a lease or a FortiGate's
detected-device list shows a MAC that no asset has, under the name of an asset
that is monitored or has credentials attached, Polaris records the MAC as
**unverified** and changes nothing else: not the address, not the primary MAC,
not the type, location or users. Otherwise it would start polling the newcomer
with that asset's credentials. Each case writes a
`discovery.hostname_adopt_refused` warning on the asset. An unverified MAC is
never used to recognise the device on a later run. Since 91(f), below, a DHCP
hostname no longer matches any asset at all, so this case no longer arises.

**91(c) A managed switch or access point is recognised by its serial on its
own address.** A FortiSwitch or FortiAP takes its management address by DHCP
from its FortiGate, and the FortiGate lists that client under the device's
serial number instead of its name. When the lease or detected-device row is on
the address the FortiSwitch or FortiAP discovery itself reported for that
device, Polaris treats it as that device: the MAC is added to the switch or
access point, and no separate "other" asset is created for it. That separate
asset used to appear on every new switch whose MAC was not yet known, and it
raised a Duplicate IP conflict until the next discovery run merged it. The
switch keeps its own name, address, type and firmware version. The row adds
only the MAC and fills blank fields. A row that carries the serial on any other
address is still only a name the client sent, and changes nothing on the
switch.

**91(d) A separate asset named after a device's serial is merged into that
device within 30 minutes.** When a separate "other" asset still appears
(the switch took a different address first, or the lease arrived before the
switch was discovered), the duplicate cleanup that runs every 30 minutes merges
it into the asset that carries that serial number. Its MAC moves to the switch
when the switch has none, and its address history and sightings move with it.
The switch keeps its own name, address and type. The cleanup only merges an
asset that came from a FortiGate's client list and has no other source. It
leaves it alone when its name has been pinned, when it carries a different
serial of its own, or when two assets share the serial. Each merge writes an
event on the switch.

**91(e) An access point with no MAC is matched through its own gate, never by
its address alone.** Until a FortiAP is authorized, its gate reports it
with no MAC and names it by its serial. Meanwhile the gate's client list knows
the same box by its own hostname and MAC. Discovery looks up the AP's reported
address in **that gate's** client list, leases and ARP table. If they agree on
one MAC, discovery uses it to find the AP, and an asset that came only from
the gate's client list is merged into the AP. Discovery does not match when the
gate's sources name two different MACs for the address, or when two access
points on the gate report the same address. An access point is never matched
to another asset by address alone. 192.168.1.2, the FortiAP factory default, is
in use behind many gates at once.

**91(f) Devices that share a hostname are never merged for it.** Whole product
lines send the same name in their DHCP requests: every iPhone sends `iPhone`,
every ESP32 board sends `espressif`, and a time-clock model can send its model
name. Polaris used to attach a newcomer's MAC and address to whichever asset
already had the name, so a single asset could collect dozens of devices. Now:

- A DHCP lease or detected-device entry is matched to an asset only by its MAC
  (or, for a managed switch or access point, by its serial on its own address,
  91(c)). An entry with an unknown MAC becomes its own asset, even when another
  asset has the same name.
- The duplicate cleanup that runs every 30 minutes leaves a set of same-named
  assets alone when two of them have different MACs, or when more than three
  assets share the name.

The trade-off: a phone that changes its private MAC, or a laptop with both a
wired and a Wi-Fi connection, can show as two assets until a directory record,
the Polaris Agent or an operator merge links them (select both on the Assets
page and choose **Merge**).

Assets merged together before this change keep the MACs and addresses they
collected. To separate one, remove the extra MACs from the asset
([Rule 79](#rule-79)) or delete it. The next discovery run then creates one
asset per device.

**91(g) A managed FortiSwitch is matched by the MAC its own FortiGate sees at
its management address.** FortiOS reports no MAC for a managed switch, but the
switch takes its management address from its FortiGate by DHCP. That gate's
client list, DHCP leases and ARP table therefore show the switch's management
MAC at that address, and discovery gives the switch that MAC. The FortiGate
client-list asset that used to appear beside the switch (same name, same
address, OS "FortiSwitch OS") is merged into the switch on the next run. As in
91(e), discovery reads only the switch's own FortiGate, and does not match when
the gate's sources name two different MACs for the address, or when two
switches or access points on the gate report the same address.

A switch that takes DHCP addresses on several VLANs can still show one extra
asset per additional interface, each with the switch's name and a different MAC
and address. Merge those by hand (select them with the switch on the Assets
page and choose **Merge**).

**91(h) A FortiSwitch in a FortiGate's client list is not an endpoint.** The
FortiGate's client list also reports each managed switch's own management
traffic, with the switch's name, address and MAC. Discovery used to turn that
into a second asset beside the switch, which then showed as a duplicate-IP
conflict. Discovery now ignores a client-list entry whose hardware family is
FortiSwitch; the switch itself is still discovered from the FortiGate's managed
switch list. A duplicate created before this change is not refreshed again:
the next discovery run merges it into the switch when the gate's lease or ARP
entry gives the switch the same MAC, and otherwise you can delete it.

**91(i) Devices that share a discovered name are named apart by MAC.** When
discovery finds a device under a name another asset already carries (every
"iPhone", for example), it adds the last three octets of each device's MAC to
the name: the first iPhone becomes *iPhone-F2BC27* and the new one
*iPhone-717C43*. A third device with that name is added the same way. Only names
discovery gave from a DHCP lease or a FortiGate's client list are changed: a
name you typed, or one that came from Entra ID, Active Directory, vCenter, a
Polaris Agent or a Generic API feed, is never changed. If a better source later
reports the device, its name replaces the suffixed one. Open alerts follow the
new name.

**91(j) A MAC can be split off onto an asset of its own.** An asset that
collected the MACs of several devices before 91(f) — one *iPhone* holding many
phones — keeps them until they are split. The **Sources** tab lists every MAC on
the asset; split one and it becomes its own asset, taking the addresses on it,
their IP history and any DHCP reservation on it, named the 91(i) way. The
primary MAC stays, and a MAC the device reports as its own (an interface port,
or a network card the Polaris Agent, Intune or vCenter reports) is never another
device, so it cannot be split. A quarantined asset must be released first.

**91(k) A merge moves an asset's sources; it never deletes them.** When the
background clean-up finds two assets with the same name and merges them, every
source on the asset it removes (Azure Arc, vCenter, Proxmox and the other
integrations) moves to the asset it keeps, with its *First seen* date. Before
this, an Azure Arc machine on the removed asset was lost with it, and the Arc
hostname conflict came back after every **Accept**. Arc, vCenter and the
Unraid, TrueNAS, Proxmox, Cohesity and Pure Storage records now count as strongly
as a directory record when the clean-up picks which asset to keep. Azure Arc
also recognises a VMware virtual machine by its serial number (VMware builds it
from the machine's BIOS UUID), so it links to an asset carrying that serial
without raising a conflict.

### Rule 92
**Quiet time withholds the send, never the alert — and what it withheld is
reported when it ends.** A quiet time belongs to an automation (its Quiet time
step) or to the install (Automations → Settings → Global Quiet Times, which
applies only to automations with no quiet time of their own). While one is open,
an alert it covers is still raised and shown — with a QUIET pill — and its
scripts, API calls and audit event still run; what is held is, per severity,
whichever of the four people-facing sends the quiet time ticks — the first
alert, its reminders, the escalation tiers' first runs, the tiers' own repeats.
Holding everything but the first alert is a reminder-only quiet time: the
first alert and the all-clear go through, the chasing waits. Only a held first
alert owes a summary. Nothing in the alert's clocks moves while a send is held.

When the quiet period ends (or at a chosen send time — refused only when it is
inside the quiet period on every day it occurs), **one summary email per
person** goes to everyone the held alerts would have reached — by email even
for people who prefer push, in each reader's own time zone — listing the alerts
**still outstanding** and any that **recurred more than X times** for one
device and component, with every time they fired. No graphs; each device opens
in Polaris. A held alert that recovers before the summary is not listed, and
its all-clear is not sent; once an alert has been named in a summary it behaves
like any other. With nothing to list — everything recovered, or nothing was
held at all — the summary still goes out as the **all-quiet email** (on by
default), to the people the covered automations notify — device-region
routing included, as the users of every region their devices are in — saying nothing is
outstanding and, by arriving, that the quiet time and email delivery work.
**Everyone the quiet time covers is told** (92(f)): a summary built from one
team's held alerts still reaches every other covered reader with the all-quiet
copy. An alert that fired during the quiet period at a severity it does not
hold went out live; the summary lists it under **Sent during quiet time** to
the people it reached, who get that list instead of "all quiet". A test delivery is never
held. Rule 44 is the hold mechanics inside this.

See [Escalation, reminders and quiet time → Quiet time](Automation-Escalation#quiet-time).

### Rule 93
**A booked flash is approved when it is booked and judged when it fires — on
time or not at all, and its recipients hear the outcome either way.** A
firmware upgrade can be scheduled from a switch, access point or FortiGate's Firmware card
by anyone with Read-Write on Assets. You approve the exact image by name when
you book, as for an upgrade now ([rule 87](#rule-87)); if a newer image becomes
the model's primary before the booked time, the booked one is no longer offered
and the upgrade is not started — it never switches image on its own. The
device's health, its login and other upgrades nearby are not checked when you
book (a device down now may be fine at the booked hour) but are all checked
again when the time comes. If a check fails then, it is not started and not
retried — except when an upgrade is still running on the same device, one
above or below it, or its MCLAG peer: then it waits and retries every minute
for up to two hours past its time. If Polaris was not running at the booked time
and only gets to it more than 15 minutes late, it is not started. A device has
at most one scheduled upgrade, and every booking names at least one email
address. Each address is emailed when the upgrade is booked (and if its time
or image changes), when it starts, and once with the result — finished, failed,
not started, missed — in that reader's own time zone when they have a Polaris
account. An upgrade started now can email the same way, when **Email
notifications** is ticked: once when it starts and once when it finishes. Who
is emailed is chosen as in an automation (To / Cc / Bcc, with roles, regions
and the device's own recipients, worked out when each email is sent), on the
email channels you pick — never push or chat. An optional **Notes** line is
saved with the upgrade on the asset's Events (booked, changed, started); it is
not emailed.

See [Assets → Firmware](Assets#firmware).

### Rule 94

**A workload Polaris restarts or updates is held, one Polaris stops is paused
until Polaris starts it, and every attempt is on the record.** On an Unraid or
TrueNAS SCALE integration, a VM or container (an App on TrueNAS) can be
started, stopped, restarted and updated from its asset by anyone with Read-Write
on Assets, the same level as a firmware upgrade. Reading its live state needs
only Read-Only.

- **Restart and update take a maintenance hold**, as an agent upgrade does
  ([rule 80](#rule-80)), so downtime you asked for does not page you. The hold
  is released when the platform reports the action finished, and expires on its
  own after 10 minutes for a restart and 30 for an update, whatever happened.
- **Stop takes no hold.** Instead Polaris pauses monitoring of the workload,
  unless you tick *Keep monitoring while stopped*. A **Start from Polaris** resumes monitoring, but only when it was
  Polaris that paused it; monitoring you turned off yourself stays off.
- **Polaris never chooses a version.** On Unraid, update re-pulls the
  container's image. On TrueNAS it upgrades the App to the latest version in the
  catalog, or, for a custom App, pulls its images and redeploys it.
- **Every attempt is an Event** named `asset.workload.<verb>`: the success, the
  failure, and the refusal (no permission in Polaris, or an API key the platform
  will not let act).

See [Unraid → Workload actions](Integration-Unraid#workload-actions) and
[TrueNAS SCALE → Workload actions](Integration-TrueNAS#workload-actions).

### Rule 95

**The assistant answers as the person asking, only reads, and never types a
figure into a report.** The [AI assistant](AI-Assistant) looks things up with
**your own** permissions: if your role cannot read alerts, neither can the
assistant when you ask it, and alerts are limited to your regions exactly as on
the Alerts page. It can only look things up — it never changes, acknowledges,
pushes or deletes anything, and it cannot read stored credentials, API tokens,
user accounts, roles, sign-in settings, automation scripts or server settings.
A report it builds is a database extract: Polaris runs the query itself (up to
5,000 rows), so the rows you download were never written by the model. Removing
duplicates ("only unique public IPs") is done by Polaris over those rows too, never
by the model. Measured
figures (CPU and memory, interface traffic and errors, Path Monitor availability
and latency) are computed the same way, by Polaris from the stored samples, never
by the model. Your
conversations are visible only to you — administrators included — and are
deleted after 90 days without activity. Creating an AI Assistant integration needs
Read-Write on Roles and on API Tokens, because it also creates a read-only role
and an API token for the model server's own use; the chat itself never uses that
token. "Allow loopback" lets the model server be on the Polaris host itself, and
allows nothing else that is normally blocked.

**Memory (95(i)).** The assistant can keep a few short notes about you between
conversations. It saves only what you typed in that same message — never
something it looked up — and removes a note only when you ask. Addresses,
links, passwords, keys and tokens are refused whoever tries to save them. Your
notes are visible only to you, capped at 25, and the event log records that
they changed, never what they say.

The model server may also be an **Azure AI Foundry** deployment (95(j)). Every
promise above holds the same way on it: lookups still run as you, it is still
read-only, and a report's rows still come from the database. It is optional and
off unless an administrator adds it. Its API key or Entra ID client secret is
stored encrypted, and is never shown again or written to a log.

**Screenshots (95(l)).** When the integration is set to accept images, you can
paste up to four screenshots into a message. They are kept with the
conversation, so they are visible only to you and deleted with it. Polaris
checks each file is really a PNG, JPEG, WebP or GIF, whatever its name says. A
screenshot tells the assistant what you are asking about. Facts still come from
a lookup run as you, and when the two disagree the lookup wins.

**An answer with no lookup behind it (95(m)).** If the assistant answers
without running any lookup but says it checked something, or gives device
counts, Polaris withdraws that answer and asks the model again, once, telling it
to look the facts up. If the second answer still has no lookup behind it,
Polaris keeps it and adds a line saying no lookup was run, so its figures did
not come from your install. The assistant's own earlier answers in a
conversation do not count as lookups — except that an answer which only repeats
numbers an earlier looked-up answer gave ("those 15 firewalls") is not withdrawn.

**What the model is shown (95(o)).** When a lookup finds more than fits, the
model receives whole rows and is told how many it got out of how many matched
("40 of 1,964"), and to count nothing beyond them. Counts and breakdowns ("how
many FortiGates per region", "switches by firmware version") are counted by
Polaris in the database, never by the model from a list. A question that names
a device, an address or a MAC is treated as a lookup, not as a question about
how to use Polaris. The event log names the model that answered each question,
which matters on an Azure AI Foundry *model-router* deployment, where the router
picks a model per request.

See [AI Assistant](AI-Assistant).

### Rule 96

**Polaris never drives a FortiGate's API-key lockout: few requests at once,
nothing after a 401 until a pause runs out, and a probe it did not send is not
a missed poll.** FortiOS 7.6 locks a source IP out of REST API-key access after
`admin-lockout-threshold` failed authorizations (default 3). It counts every
non-OK answer, including transient ones, and doubles the lockout on each
repeat, so it can grow to hours. Everything Polaris does to a gate comes from
one address, so a lockout silences discovery, monitoring, pushes and the Query
API tool at once.

- **At most 2 requests are in flight to one gate** (per Polaris process;
  `POLARIS_FORTIOS_PER_GATE_CONCURRENCY` changes it). A single bad moment costs
  at most two failed attempts.
- **After a 401 nothing is sent to that gate for 60 seconds**, doubling on each
  consecutive 401 up to 30 minutes. The first answer that is not a 401 ends the
  pause. Requests during it fail straight away with *"Polaris has paused
  requests to this FortiGate"*.
- **A paused probe is skipped, not missed.** The gate's REST response-time
  probe, and the controller probe for every switch and AP behind it, record no
  reading rather than a failure, so a token problem cannot mark a site down.
- **A stored per-stream credential is always shown on the asset.** It stays in
  force on "Inherit", so the Monitoring tab shows it there and **Source
  default** clears it. A stale per-asset REST credential hidden behind an
  "Inherit" stream would otherwise send a burst of bad keys every monitor pass
  and could keep the server locked out of one gate for hours.

See [Monitoring → How Polaris paces FortiOS REST calls](Monitoring#how-polaris-paces-fortios-rest-calls).

### Rule 97

**The all-zero MAC means "no MAC": it never becomes an asset's MAC, and a
reservation refuses it.** `00:00:00:00:00:00` is not a device's address.
FortiGates report it for loopback, tunnel and unconfigured interfaces, and an
agent can report it when a host's main adapter is a VPN or virtual NIC. Stored
as a MAC, it would let unrelated devices match each other and merge.

- **On an asset, entering it clears the MAC.** Creating or editing an asset with
  an all-zero MAC saves it with no MAC, and a CSV import skips the cell. You are
  never refused, so an asset that already carries a zero MAC can still be edited.
- **Discovery and the Polaris Agent never record it.** An all-zero MAC is left
  out of an asset's MAC list and is never chosen as its primary MAC.
- **A reservation refuses it.** Creating a reservation with an all-zero MAC, or
  changing a reservation's MAC to zero, is rejected: leave the MAC blank, or use
  **Generate** for a device that isn't racked yet. A reservation that already
  holds a zero MAC (for example, one mirrored from the FortiGate) can still be
  edited.
- **A zero already stored on an asset is cleared.** Each asset whose MAC is
  cleared gets an `asset.mac.cleared` event. Reservations are left as they are.
- **Search still finds it**, so you can look for any that remain.

### Rule 98

**An SD-WAN condition may be narrowed to the members whose current address
passes a comparison. A member whose address Polaris could not read is kept.**

Some deployment templates enable every WAN port on every FortiGate, as SD-WAN
members, whether or not a circuit is plugged into them. An unused `wan2` is then
down on every health check, and a "member is down" automation alerts about it on
every gate that has one.

Add **SD-WAN member IP address** to an SD-WAN member state, latency, jitter or
packet loss condition to leave such members out. It compares each member's
interface address now, as **is** or **is not** an address. *Is not 0.0.0.0*
leaves out every member with no address.

- The member is matched to the interface of the same name.
- `0.0.0.0` matches every form a gate reports for "no address".
- A member with no interface row is kept, and so is a member with no address on a
  gate where Polaris has read no address on any interface. The filter only
  removes members it has evidence about.
- A member with no address on a gate that has an address on some other
  interface counts as `0.0.0.0` (rule 98(a)). Polaris stores an unaddressed
  interface as blank rather than `0.0.0.0` ([rule 126](#rule-126)), so the
  interface table shows "—" for it. A member with only an IPv6 address counts as
  addressed.
- A member that stops passing raises no alert, and an alert already open on it
  clears.
- The filter is part of what makes two automations "the same trigger" for
  precedence ([rule 18](#rule-18)), so a filtered and an unfiltered automation
  never carve each other out.

It compares the current address only. A DHCP WAN whose lease dropped when its
link went down reads `0.0.0.0` too, and *is not 0.0.0.0* leaves that outage out.

See [Automation Triggers → SD-WAN member IP address](Automation-Triggers#sd-wan-member-ip-address).

### Rule 99

**Polaris never restarts its own container. In a container it asks you to.**

On a script install, **Restart Polaris to apply** on the Capacity Advisor card
restarts the Polaris services through systemd. A container has no systemd, so a
restart from inside it can only exit. Whether the container then comes back
depends on its restart policy, which Polaris cannot see. On Unraid and with a
plain `docker run` the default is "no", and the container stays stopped.

So on a Docker, podman or Unraid install:

- After you **Stage** recommendations, the card asks you to restart the Polaris
  container yourself (`docker compose restart` for a compose stack, so every
  role reads the new `.env`; `docker restart <name>`; or Restart on your Docker
  page).
- The restart endpoint, `POST /api/v1/server-settings/restart`, refuses with
  409.

See [Server Settings → Capacity Advisor](Server-Settings#capacity-advisor).

### Rule 100

**A feed you describe yourself is an inventory list. It never proves a device
is on the network or decides what is monitored. It never overrides a source
that reads the device directly, and it never reaches beyond its own host.**

A [Generic API](Integration-Generic-API) integration can read any REST API.
Polaris knows nothing about the system on the other end beyond what you mapped,
so it trusts the feed for exactly one thing: *this device is in that system's
list*. In practice:

- **No Last Seen from the feed.** A CMDB lists a scrapped device as confidently
  as a live one. Presence is checked after each run (agent, monitor probe, or
  ping), as for Active Directory ([rule 12](#rule-12)).
- **No monitoring decision.** A record can be any kind of device, so the
  integration has no "add as monitored" setting. You monitor its assets as you
  would a manually added one.
- **Lowest rank among real sources.** Where Active Directory, vCenter, Entra, a
  controller or the Polaris Agent also reports a field, theirs wins. The feed
  ranks above only a FortiGate's DHCP client name. The sync claims only assets
  nobody owns, retypes only `other`, and turns a hostname match into a
  [conflict](Conflict-Resolution), never a merge ([rule 91](#rule-91)).
- **Its own host only.** Loopback, link-local and metadata addresses are
  refused for the API and the OAuth token URL. The request path cannot name
  another host, next-page links must stay on the same host, and redirects are
  not followed. Only the token, password and client secret are stored
  encrypted; extra headers are stored as typed.
- **An incomplete read removes nothing.** The opt-in *decommission missing*
  setting works as [rule 70](#rule-70) does for directories. A run that stopped
  part way (a failed page, a page or record limit, a repeated page) or an empty
  read is never treated as deletions.
- **Detail queries add fields, never records.** A per-record detail request
  runs after the list has settled which records exist. One that fails costs
  that record the fields it would have filled. It never costs the record its
  asset, and never makes the read incomplete. Values placed into its path are
  URL-encoded, so a record cannot steer the request to another path or host.
- **It changes only what it wrote.** Department, assigned to, purchase order,
  description, asset tag and the acquired and warranty dates are filled when
  blank. The feed changes them only while they still hold the value it wrote
  last time, so your edit, or another integration's, is never overwritten. It
  never clears one, never writes a description onto a device another
  integration owns, and leaves off an asset tag another asset already has.
- **A shared configuration carries no secret.** The JSON export leaves out the
  token, password, client secret and any credential-looking header value, and
  leaves out the host and account unless you ask for them. An import never
  fills a secret, whatever the file says.
- **It can feed monitoring, never decide it.** Monitor queries supply up /
  down, CPU, interfaces, storage, temperatures, LLDP and custom widgets through
  the Generic API polling method. A query can make that method the default for
  its stream on this integration's assets. It never decides which assets are
  monitored. When the API cannot be reached, a probe is skipped rather than
  failed, so one outage never marks a fleet down. An asset the API answers for
  without listing it is down.
- **It can be a network source, below every other.** Network queries write
  subnets, leases, reservations and external IP assignments into IPAM. A network
  is created only inside a block and never over an overlapping, excluded or
  retired one. A network another integration discovered is never taken over or
  written into. A manual reservation is never overwritten: a difference is a
  conflict. Reservations and assignments the feed drops are released only after
  a complete read; leases simply expire. Nothing is pushed to a device.

### Rule 101

**An address is ranked by how directly it is known: a reservation the device
holds, then what the gate sees online, then a lease it holds, then ARP. A
detected address the gate's own ARP table contradicts decides nothing.**

A FortiGate can give Polaris several candidate addresses for one device in a
single discovery run: an unexpired lease on a site it left, a reservation and a
lease on the same gate, the gate's own detected-device entry, ARP entries, and
one of each per network card. Polaris ranks every candidate and uses the winner
as the asset's IP address (the one monitoring probes) and its learned location:

1. **How directly the address is known**, in this order:
   - a **DHCP reservation the device is holding**. Someone chose that address
     for that card, and the device is using it;
   - a **detected-device entry the gate reports as online**, built from traffic
     the gate is seeing from that MAC;
   - a **DHCP lease the device is holding**;
   - an **ARP entry**: the gate currently resolves the address to the MAC;
   - a detected-device entry for a client that has gone offline, or one that
     is **untrusted** (see below);
   - a reservation nobody is holding.
2. **Seen within the last hour.** A candidate seen recently beats an older
   one before anything below is compared. A held reservation the gate last saw
   more than an hour ago ranks as a lease, so a laptop that comes off its dock
   moves to its Wi-Fi address instead of staying on the wired address it left.
3. **Wired over wireless.** Judged from the FortiSwitch port or FortiAP the
   gate attributes the device to, the lease's SSID, or the adapter type Intune
   reports for that MAC.
4. **An address with a reservation.** Among a card's ARP addresses, the one a
   DHCP reservation is configured for wins.
5. **Most recent sighting, then the latest lease expiry.**

**When a detected-device entry is untrusted.** The gate's detected-device entry
(and FortiManager's copy of it) reports whichever address it last saw traffic
from. It is not trusted to choose the address when the same gate's ARP table:

- has that MAC on a **different** address and not on the detected one, or
- shows that MAC with **several** addresses, as a card with secondary IPs has.

An untrusted entry can fill in an address for an asset that has none. It never
moves an asset off the address it has. When a card's ARP addresses rank
equally, the asset stays where it is; pin the address you want
([rule 102](#rule-102)). A detected address that is simply missing from ARP is
not counted against it, because ARP entries expire within minutes.

ARP only overrules an address that this discovery run's DHCP or detected-device
data decided. An address that came from vCenter, Azure Arc or an operator is
left alone.

A detected-device entry only counts when the gate can show the device is behind
it (a FortiSwitch or FortiAP attribution, or an ARP entry). A user connecting
*through* a gate over ZTNA never sets the address. FortiGates, FortiSwitches
and FortiAPs keep their management IP and are not ranked this way.

**The FortiGate a device is last seen on follows its primary address.** The
gate shown for a device (the Sources column) is the one whose network, in
IPAM, holds the device's primary IP. Where two gates have the same network
(the same private range at two sites), the gate that reported the device
decides. A device whose MAC also shows up on another site's FortiSwitch no
longer reads as being at that site. When no IPAM network holds the address,
the gate that last reported the device is used, as before. Pinning an address
(from the Addresses list, or typing one in Edit) moves the FortiGate shown at
the same time, without waiting for discovery.

### Rule 102

**An address belongs to a network card, a card can have several, and you
choose which pair the device is monitored on.**

An asset's **Addresses** list shows each MAC with the IP addresses bound to
it. A FortiGate adds an address there while it reports the binding as current:
a DHCP lease or reservation the device is holding, the gate's detected-device
entry for a device that is online, or an ARP entry (which is how a card's
secondary addresses appear). When the gate stops reporting a binding, the next
successful read of that gate removes it. Addresses typed in by hand and the
ones a monitored device reports from its own interface table are never changed
by discovery.

Between gate reads, IPAM is the fresher record. Opening an asset's details
checks its DHCP lease and reservation addresses against IPAM's subnet for that
gate: one IPAM has released, or holds for a different MAC, is removed (an
`asset.addresses_ipam_reconciled` event names it), and a lease IPAM records as
a reservation is relabelled. Where IPAM has no subnet covering the address,
nothing changes.

The **primary** pair is the one monitoring probes. Polaris picks it
([rule 101](#rule-101)) unless you pin one with **Set as primary**:

- **A pin holds.** Discovery does not change a pinned address. If the device
  stops answering on it, the asset shows down and the address is flagged
  *not seen since*.
- **A pin follows a renumbered card.** If the pinned address has not been seen
  for a day and that card now has exactly one recent address, the pin moves
  to it and an event records the move.
- **One pin at a time.** Pinning a pair replaces an address typed in Edit, and
  typing an address (or clearing it, or *Revert to discovered IP*) releases
  the pin. Removing the pinned MAC releases it too.
- FortiGates, FortiSwitches and FortiAPs are monitored on their management IP
  and cannot be pinned. Port MACs from a device's interface table are shown
  collapsed and are never a primary.
- **Releasing a DHCP reservation or lease takes it off the device.** When the
  release is sent to the FortiGate (DHCP Push on), the address leaves the
  device's Addresses list straight away. If it was the device's primary IP,
  the device moves to its best remaining address, or has none until discovery
  finds one. The old address stays in its IP history. A pinned address, a
  FortiGate / FortiSwitch / FortiAP, and an address the device itself reports
  (its interface table or agent) keep the address.
- **A reservation belongs to a device by its MAC address, never its
  hostname.** Polaris finds the device whose MAC list holds the reservation's
  MAC. A reservation with no MAC, or a MAC two devices both list, belongs to
  no device. In a network's IP table, a row links to the device whose IP it
  is, or else to the device holding a live reservation's MAC. A released row
  links only by IP.

### Rule 103

**Every address carries a confidence score earned from the evidence. Your own
choice counts toward it but cannot vouch for itself, and the score only
informs.**

Each address an asset has is scored 0–100 from the evidence for it. Every
piece of evidence counts by how reliable its source is and how recently it was
seen, and independent sources that agree add up without ever passing 100:

| Evidence | Weight | Fades by half every |
|---|---|---|
| The device's own Polaris Agent reports it on an interface | 0.97 | day |
| The device's own interface table (SNMP, REST, WinRM) | 0.95 | day |
| Polaris has polled it successfully as the primary | up to 0.95 | grows with time |
| A DHCP reservation the device is holding | 0.90 | 12 hours |
| The FortiManager / FortiGate record for a FortiGate, FortiSwitch or FortiAP names it as the management IP | 0.90 | day |
| vCenter's guest IP | 0.85 | 6 hours |
| The device's own Polaris Agent connects to Polaris from it | 0.85 | hour |
| You pinned or typed it | 0.80 | never |
| A Proxmox, Unraid or TrueNAS record for the host, VM or container | 0.80 | 6 hours |
| A FortiGate (or FortiManager) sees the device online at it | 0.70 | 6 hours |
| A DHCP lease the device is holding | 0.70 | 12 hours |
| Azure Arc's network profile | 0.70 | day |
| A FortiGate's ARP table resolves it to the device's MAC | 0.60 | 4 hours |
| A DHCP reservation exists for the device's MAC | 0.40 | never |
| The FortiGate's endpoint record for the device | 0.40 | 12 hours |
| A Generic API feed | 0.40 | day |
| A FortiGate remembers the device at it, offline | 0.30 | day |
| A FortiGate sees the device at it, but ARP shows that card with several addresses | 0.20 | 6 hours |

A reservation outweighs what a FortiGate detects because a person chose it: a
detected-device entry is the gate's inference from traffic. A FortiGate's ARP
table counts for any address it resolves to one of the device's MACs, whichever
source reported the address.

**The device's own Polaris Agent** counts twice. When an agent is deployed, it
gets a key that belongs to that one asset, so the addresses it reports on its
interfaces come from the device itself; they appear on the Addresses list
with the source *Agent*. The address the agent connects to Polaris from also
counts, but only when it is already one of the asset's addresses, is a private
(RFC 1918) address, and is among the addresses the agent reports. A loopback,
a public address or one the agent's own interfaces don't hold means the
connection passed through a proxy or NAT, so it is not counted. It fades
quickly once the agent stops checking in.

Polling counts only for the address being monitored, and only while the device
is not down: about 0.6 after a day of clean polling, over 0.9 after three. The
clock starts at the later of the last failed probe and when the address became
the device's, read from the probe history Polaris already holds (up to 30
days back). **While polling is answering on an address, none of its evidence
fades**: the device is demonstrably there, so the age of a FortiGate's last
report is not held against it.

Three things count *against* an address:

- the device is down on it while a FortiGate sees it online at another address
  (× 0.3);
- another device that is present on the network holds it more recently
  (× 0.5);
- a FortiGate detected the device at it, but a FortiGate's ARP table has that
  MAC on a different address and not on this one (× 0.5).

A device that is simply down costs its address nothing, and neither does an
address that is merely missing from ARP.

**Bands:** 80 and over high, 50–79 medium, 20–49 low, under 20 very low.

Before **Set as primary** or a typed IP address is applied, Polaris scores it
on the network's evidence alone, without your choice. Below **50** it asks
first, saying what it has seen of the address. A typed address is also pinged
once from the Polaris server, and the answer is shown. A reply proves that
something answers at the address, not that it is this device.

The score never alerts, never chooses the primary address
([rule 101](#rule-101)) and never refuses a change. It does one thing on its
own: **it releases a pin once the network backs it**. Every 15 minutes, a
pinned address is compared with the asset's other addresses on the evidence
the network reports. The comparison leaves out your pin and Polaris's own
polling, because only the address being monitored is ever polled. When the
pinned address reaches 50 and beats every other address, the pin is released:
the address stays, and discovery manages it again. An event records the
release with both scores.

**A pin is never released while discovery is still trying to change the
address.** Each time discovery reports a different address for a pinned device,
Polaris keeps the pin and notes the attempt. The release waits until three
days have passed with no such attempt, so a pin that is the only thing keeping
the address where you put it stays in place whatever the scores say.

**Unpinning** moves the device to the address on its Addresses list with the
highest score on the network's evidence. Only when the list is empty does
Polaris fall back to what the integrations last reported. Discovery manages
the address from then on, so a later discovery run can still move it.

### Rule 104

**The Active Directory bind account is offered only to a destination discovery
chose.**

An Active Directory server with no credential of its own is polled over WinRM
or SSH with the integration's bind account. That fallback stops applying once
someone has typed an address or a hostname on the asset: it then needs a
credential selected on it, because choosing a credential is the act that says
"send this secret to this address". Until one is selected the asset reports
*No WinRM credential selected* (or SSH). Assets whose address and name came
from discovery are unaffected.

### Rule 105

**A capacity severity change alerts only once it has held, and only the
10-minute capacity check records it.**

Polaris grades its own host (disk, database growth, autovacuum, tuning and the
other checks on the Maintenance tab's **Database** card) as Healthy, Watch,
Action recommended or Critical. A change of that grade is written as a
`capacity.severity_changed` event, or `capacity.severity_recovered` when it
returns to Healthy. The baseline **Capacity severity escalated** automation
alerts on the first and clears on the second.

- **Only the scheduled check records a change.** It runs every 10 minutes with
  every check the Database card shows. Opening the Maintenance tab or any other
  page only displays the current grade. It never records one.
- **A change must hold.** A grade that differs from the recorded one starts a
  pending change. Every check that still differs extends it. A single check
  back at the recorded grade discards it. Once the pending change has lasted
  for the **alert hold** (30 minutes by default), the latest grade is recorded
  and the event is written, saying how long it held. A spike that clears
  within the hold, such as dead rows waiting for autovacuum, never alerts.
- **The hold applies both ways.** A return to Healthy waits it out too, so a
  host hovering at a threshold cannot clear and re-raise its alert check after
  check.
- **A gap restarts the hold.** If Polaris was stopped or a check failed, a
  pending change starts again from the next check rather than counting time
  nobody observed.

Set the hold in **Automations**: open a capacity automation (the built-in
**Capacity severity escalated**, or any automation whose event trigger matches
`capacity.severity_changed`) and go to its trigger step. **Alert after a
capacity change holds for** runs from *Alert on the first reading* up to four
hours (the API accepts up to a day). It is one setting for the whole install,
not a setting of that automation: it decides when the event is written at all,
so every capacity automation and the Events log see the same held event, and it
saves as soon as you change it. You need write access to automations.

Because the **Database** card shows the live grade, it also shows what the
alerting side last recorded and any change it is currently waiting out.

### Rule 106

**Every alert email that goes out is recorded on its device, and that record
never raises an automation.**

When an automation's email is delivered, Polaris writes a
`notification.email_sent` event on the device the alert is about. It names the
device, the automation, the To and Cc recipients, and the subject, and it says when the
email was an all-clear or was sent because web push could not reach someone.
It appears on the device's **Events** tab beside the alert's fire and clear.

- **Only emails that were actually sent.** A send that fails or is still
  retrying writes nothing.
- **Bcc recipients are counted, never named** ("+2 Bcc"), because anyone who
  can read the device can read its events — the same reason as
  [rule 60](Business-Rules#rule-60).
- **Alerts with no device and test sends write none.** A capacity warning has
  no device tab to put it on, and a test is about an invented device
  ([rule 65](Business-Rules#rule-65)).
- **It never fires or clears an automation.** An event-triggered automation
  whose pattern is `*` or `notification.*` ignores it; otherwise an automation
  that emails would trigger itself with every email it sent.

### Rule 107

**Text you type reaches a command, a script or a generated connection only after
it has been checked, and is checked again where it is used.**

- **Archive Export** accepts a host that is a hostname or IP address, a username
  of letters, digits, `.`, `_` and `-` (not starting with a hyphen), and a port
  from 1 to 65535. Anything else is refused when saved, when tested and before
  each export.
- **The agent server URL** must be a plain `http://` or `https://` address: a
  host, an optional port and an optional path of letters, digits and `. _ ~ - /`.
  A stored value that fails is ignored with a warning and the derived URL is used.
- **The onboarding scripts** accept the Polaris server address only as an IPv4
  address or a CIDR range on a single line.
- **The jsign jar** is not a setting. Polaris looks for `tools/jsign.jar`, or for
  the file named by `POLARIS_JSIGN_JAR`.
- **A process's log path** must be an absolute local path with no network share,
  no device path and no `..`, and setting one needs **Assets** Full Read-Write.
  Read-Write can still change the log source and clear the path.
- **An asset's address** may hold only letters, digits and `. _ : % [ ] -`, and
  Open RDP and Open SSH refuse to start from anything else.
- **An API call's body** that is JSON has every substituted value escaped for
  JSON; any other body is sent as written.

### Rule 108

**A way into the install is checked against the account and the host behind it,
not a spelling, a cookie that has outlived its owner, or a code already used.**

- **The first-run wizard asks for a setup token** before it will touch the host. It
  is printed where Polaris started (the journal, or `docker logs`), saved in the
  state directory as `.setup-token`, and deleted when setup finishes.
- **Login and API-docs source restrictions** hold however the path is spelled, and
  `/metrics` answers only its exact lowercase spelling. A page address written
  with percent-encoding, a doubled slash or a `.` / `..` segment (`/%61pi.html`,
  `//login.html`) is answered **404** before any of these checks.
- **After you sign in, Polaris sends you back only to a page on this
  server.** A remembered destination that would leave the site, or that
  carries a hidden tab or line break, sends you to the dashboard instead.
- **With LDAP on, a failed sign-in takes the same work** whether the name is a
  local account, a directory account or neither, so response times do not
  reveal which names exist.
- **Wrong second-factor codes keep counting** when the password is typed again.
- **A TOTP code works once.** Using it again within its window is refused.
- **Deleting a user, changing their role, or resetting their password, two-factor
  method or passkeys signs them out everywhere.** A session is also re-checked
  against the account about once a minute.
- **Registering a passkey asks for your current password.**
- **Your own password, two-factor and passkey routes need a signed-in session**; an
  API token cannot reach them.
- **Discovery conflicts** are decided on your current role, not the one you signed
  in with.
- **A SAML sign-in response works once.**

### Rule 109

**A value is encoded for the context it lands in, not for the one it came from.**

- **A name that contains a quote cannot run script.** Integration names, API token
  names, certificate names, ADOMs and device-reported values are encoded for the
  place they appear, including inside a button's click handler.
- **Exports are safe to open in a spreadsheet.** A cell beginning with `=`, `+`, `-`
  or `@` is written with a leading apostrophe so it reads as text. Plain numbers are
  left alone.
- **Slack and Teams show device text literally.** `<`, `>`, `&` and markdown in a
  hostname or event message are escaped, so they cannot mention a channel, add a
  link or change the formatting.
- **Names refuse control characters** (line breaks and the like). Quotes and
  non-English letters are fine.
- **A reported HA peer serial** is kept only if it is 6 to 32 letters and digits.

### Rule 110

**An outbound host is judged by the address it is, not the text it was typed as.**

- **Every way of writing an address is judged as the address.** `127.1`,
  `2130706433`, `0x7f000001` and `[::ffff:7f00:1]` are loopback and are refused
  like `127.0.0.1`. The refused set is unchanged — loopback, link-local (including
  the cloud metadata address), unspecified and multicast. Private LAN addresses
  stay reachable.
- **A name is judged by where it points when Polaris connects.** A name that
  resolves to a refused address is refused, however it got there.
- **Webhooks and API calls do not follow redirects.** A redirect answer is a failed
  delivery.
- **Loopback is allowed only where it is a normal setup.** The AI assistant's
  *Allow loopback* box and the SMTP channel (a mail relay on the Polaris host) lift
  the block for loopback and nothing else.
- **Credential Test Connection** refuses a typed host that is this machine or a
  metadata address, and so does a REST API credential's base URL. A typed name
  that does not resolve is refused, and the address is checked again when the
  test connects. Testing against an asset is unchanged.
- **Webhooks and API calls** are checked on the connection itself, so a name
  that changes what it resolves to between the check and the send is refused.
- **Web Push endpoints** must be `https` and may not point at this host or a
  metadata address.

### Rule 111

**A stored secret follows its destination.**

- **Leaving a secret blank keeps it only while the destination is the same.**
  Change an integration's host, port, token URL or connection type, a Proxmox
  cluster's extra nodes, or an SMTP channel's server, port or security, and
  Polaris asks for the secret again. A
  saved secret is never sent to a new address.
- **The same applies to sign-in settings.** Changing the LDAP server URL or
  turning off its certificate check asks for the bind password again;
  changing the OIDC discovery URL or client ID asks for the client secret again.
- **FortiManager's direct FortiGate connection counts as a destination.**
  Turning off its certificate check, switching from proxy mode to direct, or
  changing the management interface asks for the FortiGate API token again.
- **Repointing the AI Assistant needs more than Integrations Read-Write.**
  Changing its model server, connection or extra system prompt needs the same
  rights creating it does (Roles and API Tokens Read-Write), because every
  user's conversations go there. The change is logged as a warning. Changing
  only the model does not.
- **Test Connection uses only its own integration's secrets.** An integration of
  another type cannot lend its password to a test.
- **A Fortinet-managed device's address needs Integrations Read-Write to change.**
  Polaris signs in to a FortiGate at the address on its asset record with the
  integration's API token, so giving a new address to any device a FortiManager
  or FortiGate integration manages — whatever its asset type — needs more than
  Assets Read-Write. That covers editing the asset, filling the address from a
  DNS lookup, importing an invoice PDF, pinning a primary address, giving a
  device a new address while resolving a duplicate-address conflict, and
  merging records. Clearing the address or reverting to the discovered one is
  still an Assets edit.
- **Merging is checked on both sides.** A merge that involves a
  Fortinet-managed device needs Integrations Read-Write unless the merged
  record keeps a managed device's own address. That stops a hand-made record
  absorbing a firewall and keeping a typed address; replacing a firewall (an
  RMA swap) keeps the new device's discovered address and needs nothing more.
- **A switch's or AP's controller is a firewall the same integration manages.**
  An asset someone created by hand with the controller's name is never used.

### Rule 112

**Aiming a stored credential is allowed, and recorded.**

- **Operators are trusted with the credentials they aim.** Whoever may edit an
  asset may give it any stored credential and change its address. Whoever may
  save or run a Discovery may use any credential against its targets, and
  whoever may build a path check may give it any HTTP credential.
- **Every such act is written to the event log.** One Event per credential names
  who did it, which credential, who owns it and where it now goes.
  `credential.used` (info) means the person created the credential or holds
  Credentials Full RW. `credential.borrowed` (warning) means they did not — filter
  the Events page by it to review credentials used by someone other than their
  owner.
- **Only a change is recorded.** Saving an asset, a Discovery or a path check
  without changing its credential or where it points records nothing. Running a
  Discovery records every credential it carries.
- **Routine monitoring is not recorded**, only the moment a person chooses where
  a credential goes.
- **Read-only users walk with the asset's own credentials.** An SNMP walk —
  from the asset's page or the MIB library — by someone without Assets
  Read-Write may use only a credential the asset already uses. Any other needs
  Assets Read-Write.

### Rule 113

**A server proves it is the one Polaris pinned before a password or token is
sent to it.** Polaris remembers each server the first time it connects
(trust on first use) and refuses to send a secret if the server later presents a
different identity.

- **SSH** — the host key is pinned for every credential unless its *Verify the
  server's host key* box is unticked.
- **WinRM over HTTPS and firmware upgrades** — when the connection does not
  verify the certificate against a trusted CA (the usual case with self-signed
  certificates), Polaris pins the certificate and checks it before sending the
  password or token. Ticking *Verify TLS certificate* checks the CA chain
  instead.
- **Firmware upgrades of Fortinet devices** — a factory certificate that names a
  different serial number than the asset's is refused before signing in.
- **FortiGate and FortiManager** — with *Verify SSL* off, every request carrying
  the API token (discovery, monitoring, pushes, and a FortiManager's direct
  connections to each gate in proxy-bypass mode) goes only to the pinned
  certificate. So do the REST API credential and HTTP checks that send a
  password or token. A gate whose certificate changes stops being polled until
  someone looks.
- **After a firmware upgrade Polaris runs itself**, the device's new
  certificate is pinned automatically for 45 minutes. That covers every change
  in that time, because some FortiGates present more than one new certificate
  while they boot. Any other certificate change needs a person.
- **Event archive export** — the archive server's SSH host key is pinned on
  first use. If an export fails, events are **not** pruned that hour, so nothing
  is deleted without a copy.

A server that presents a different certificate is listed first when you click
**View pinned identities** under **Server Settings → Web Server → Pinned
server identities** (or on the Windows SSH Deployment card). The slide-over
shows each certificate with the asset at that address (click it to open the
asset) and the integration that uses it, and a changed one with the pinned and
the new SHA-256 side by side; the capacity card names it too. Compare the new one with the server and choose
**Trust new certificate**, which pins exactly that certificate. Each
FortiGate's **Sources** tab shows the certificates pinned for the connections
its discovering integration makes — the FortiManager, and in proxy-bypass mode
the gate itself. A host that was rebuilt can still have its pin deleted, and
the archive server has **Forget host key** in the event archive settings. Pins
belong to an address and port, so on DHCP space an address that moves to a
different machine is refused until its pin is deleted. Trust on first use
cannot detect a server that was already impersonated when Polaris first
connected to it.

### Rule 114

**A permission reaches only what it says, and a grant never exceeds the
granter.**

- **No grant above your own level.** Creating or editing a role, creating an
  account on a role, moving an account to a role and binding an API token to a
  role are refused if they would grant a permission you do not hold yourself.
- **Script actions need Automation Scripts Read-Write** in alert groups as well
  as automations.
- **API call headers are secrets** — encrypted at rest, masked when shown, and
  kept on save only while the call's URL is unchanged.
- **An asset's Alerts tab** shows full automation details only to people who can
  read automations; others see each automation's name, trigger, severity and
  scope.
- **Adding a contact over a directory-synced entry** needs Contacts Full RW, the
  same as adopting it.
- **Rows a subnet Refresh imports are unowned**, as discovery's are.
- **Utilization** shows recent reservations only to people who can read
  reservations.
- **A scoped API token quarantining an asset** keeps other sites' quarantine
  records.
- **Roles flagged for review** — custom roles, and the editable built-in roles
  where they differ from what they ship with, holding Read-Write on a
  permission that became stronger in the September 2026 update — are listed
  until an administrator saves them or marks them reviewed. Nothing is taken
  away automatically.
- **An IdP group mapping is a grant.** Mapping a group to a role, changing the
  group it applies to, or switching it back on needs you to hold everything
  that role grants. Removing a mapping to a role above your own needs that
  rank too.
- **Regenerating the AI Assistant's token** needs the rights creating it does.
- **Alert groups that run a script** need Automation Scripts Read-Write to
  change their members or scope, not only their actions.
- **The tag filter preview** shows how many devices match to anyone who can
  open it, and which devices only to people who can list assets.
- **Registering an integration's address** may overwrite an existing
  reservation only with Full Read-Write on Reservations, or Read-Write when it
  is your own.
- **Quarantine is set and released only by Quarantine.** Creating or importing
  an asset with the quarantined status is refused.

### Rule 115

**A device reboots only on an opt-in held where the authority lives, and a
reboot Polaris sends is proved, not assumed.**

- **Pressing Reboot needs Read-Write on Assets; being rebootable needs an
  opt-in.** A FortiGate, FortiSwitch or FortiAP is rebootable only through a
  stored credential with **Allow reboots** (SSH, REST API token or device admin
  login), or through its FortiManager / FortiGate integration with **Allow
  reboots**. An agent host is rebootable only once it opted in on the agent
  card — which installs a polkit rule and a marker on the host — and the agent
  reports the host will do it. A stored credential is used before the
  integration's token.
- **A managed FortiSwitch or FortiAP is restarted through its FortiGate.** The
  FortiGate is asked to restart it by name, after confirming by serial number
  that it manages the device.
- **An HA FortiGate is never rebooted**, and a FortiGate that answers with
  another serial number is never sent the reboot.
- **A reboot is reported succeeded only on proof the device restarted** — its
  boot time changed, its FortiGate saw it drop and reconnect, the agent reported
  a new boot, or monitoring saw its uptime reset. A device that accepted the
  reboot but was never seen to go down is *unverified*.
- **Polaris holds the device's alerts while it reboots**
  ([rule 80](#rule-80)), from the moment the reboot is sent until its
  monitoring has recorded the reboot — see (a).
- **An agent that does not pick a reboot up within about two and a half
  minutes never runs it.**
- **A scheduled reboot** is checked when it is booked and again when it fires,
  is not sent more than 15 minutes late, and its recipients hear the outcome
  either way ([rule 93](#rule-93)).

**(a) A reboot Polaris was asked to do does not set off the "Device recently
rebooted" automation.** That automation fires on the `device.reboot` Event,
which monitoring writes on the first poll that reads the device's uptime after
the boot. The Event is always written — it feeds the Recent Reboots widget and
the device's history. What keeps it quiet is the maintenance window: the device
stays in maintenance until monitoring has recorded the reboot (or, when
monitoring reads no uptime for the device and has answered again, at that
point), at most 10 minutes after the device is back, so the Event lands inside
the window and no alert is raised for it. An agent host's window is not ended by
the agent reconnecting, which happens before its first report of the new uptime.

**(b) One booked reboot per device, and any other reboot cancels it.** A
booking exists to get the device rebooted. When it is rebooted first — a
**Reboot now** that succeeds, or anything monitoring sees as an uptime reset (a
crash, a power cut, a firmware upgrade, a reboot from its own console) — the
pending booking is cancelled with an Event saying why, so the device is not
taken down twice. A **Reboot now** that fails leaves the booking in place, and a
booking that is already firing is not touched. No email is sent for the
cancellation.

**(c) An automation books a reboot; it never sends one.** The **reboot**
action ([Automation actions](Automation-Actions#reboot)) books a reboot of the
device that raised the alert — about a minute later, or at the next chosen time
of day on the server's clock — through the same booking as the Reboot dialog,
so every opt-in and check above applies, again when it fires. It does nothing,
and says so in an Event, when a reboot is already booked or the device rebooted
within the action's minimum gap (default 24 hours), which stops a device whose
memory refills after every boot from being rebooted in a loop. It can sit on
the alert's own actions, a severity level's or an escalation tier, never on a
reset or all-clear list. A Test button never runs it, export strips it, and
saving an automation that has one needs **Read-Write on Assets**. Its results
go to To, Cc and Bcc recipients chosen like a notify action's — including
**Asset's L1 Region Users** — worked out for the alerting device when the
automation fires. If To works out to nobody, nothing is booked and the action
is recorded as failed.

**(d) A reboot says why.** The Reboot dialog, on the desktop and the phone,
has a **Reason** field. It is optional unless **Require Reboot Reason** is
turned on ([Assets](Assets#reboots--firmware-upgrades), Settings → Reboots &
Firmware Upgrades); then a reboot or a scheduled reboot without one is refused
— in the dialog, on the phone and over the API alike. While it is on, the
dialog opens with the device's active alert as the reason, if it has one; the
operator may change it. The reason is recorded on the
device's Events, shown in its reboot history and on the Events calendar, and
printed in the results email of a scheduled reboot. A scheduled reboot keeps
the reason it was booked with: turning the requirement on later does not stop
a booking that has none. A reboot an automation books gives the automation's
name as its reason.

**Who hears about it.** A reboot you book emails its recipients when it is
booked (and if its time changes), when it starts, and with the result — the
same as a [scheduled firmware upgrade](#rule-93). A reboot started now emails
when it is sent and when it ends, if **Email notifications** is ticked. A
reboot an automation books emails only its result.

### Rule 116

**No pattern can make Polaris hang.**

- **Every regular expression you type runs on a linear-time engine** (RE2) —
  log-flag rules, Application Map rules, interface and storage auto-monitor
  patterns, manufacturer profiles and model parse rules, custom-widget model
  patterns, asset-type match rules, HTTP checks and path checks. However the
  pattern is written, matching takes time proportional to the text.
- **Lookahead, lookbehind and backreferences are not supported.** Saving a
  pattern that uses one is refused with a message saying so. A pattern saved
  before this applied is **skipped** (it matches nothing) and listed: the Events
  page shows a `regex.pattern_unusable` warning for each, and the capacity card
  counts them until they are rewritten.
- **Wildcards** (`*`, `?`) and automation event patterns match as they always
  have, without a regular expression underneath.
- **Uploaded MIB files** are parsed in linear time and only re-parsed when they
  change.
- **WinRM replies** from a Windows host are read in linear time, and a reply
  larger than 4 MB is refused.

### Rule 117

**The host keeps Polaris's secrets and privileges to the Polaris account and
the HA peer.**

- **Updates restart Polaris through one fixed root unit.** The updater
  (Server Settings → Maintenance) starts `polaris-update-sync.service`. That
  unit syncs the shipped unit files, the nginx GUI helpers and the HA files,
  then restarts `polaris.target`. The `polaris` account may start that unit
  and start, stop or restart the Polaris units. It may not run any other unit
  or command as root.
- **Unit files and the sudoers entry are checked before they are installed.**
  A Polaris unit must run as `polaris`, may not run anything with full
  privileges, may hold only one capability (binding a low port), and may
  depend only on Polaris, network, database and nginx units. The sudoers entry
  may grant only the nginx helper. A file that fails is **not** installed, the
  one already in place stays, and the refusal is in the journal under
  `polaris-updater`.
- **Root helpers wait for an administrator.** Some files root runs directly:
  the nginx helper, the update helper itself, the polkit rule, and on an HA
  node the reconciler, its unit and timer, the SSH command and Patroni's
  drop-in. An update never installs a new version of these. It holds them, the
  rest of the update applies, and the Maintenance tab shows **Root helper
  update pending** with the command to run: `sudo /usr/local/sbin/polaris-update-sync
  --apply-helpers`. That shows each change against the installed copy and
  installs the ones you confirm. Nothing the `polaris` account can write is
  ever run as root without an administrator.
- **Root runs the reviewed copies of the manual scripts.** `update-linux.sh`
  and the HA setup script are installed as `polaris-update-linux` and
  `polaris-ha-setup`, reviewed like every root helper, and a copy run from
  `/opt/polaris` hands over to them. The HA setup script copies its root files
  only from a source the Polaris account cannot write; otherwise it hands them
  to the update helper, which shows each one and asks.
- **Re-running an installer, `update-linux.sh` or `migrate-to-nginx.sh` asks
  too.** On an existing install they hand the unit files, sudoers and root
  helpers to the installed update helper, which checks the unit files and
  shows each changed helper and asks before installing it. Pass `--yes` to
  `update-linux.sh` (or set `POLARIS_YES=1` for the installers) to install
  without asking; without a terminal, changed helpers stay pending.
- **`.env` is written by the Polaris account, never by root,** and is never
  readable by anyone else, not even while it is being created.
- **The nginx config Polaris installs is checked before it goes live.** It
  may use only the settings Polaris itself writes, with its certificate and
  key at Polaris's own paths and requests passed only to Polaris on this
  host. A config that does anything else is refused and the running one
  stays.
- **The Web Server tab's root steps run in their own unit.** Save & Apply,
  certificate rotation, reload and the listener check start
  `polaris-nginx-apply@<step>.service`, which the `polaris` account may start
  for those four steps only. The web process itself is sandboxed and cannot
  write nginx's files, even through `sudo`. The unit is a root helper, so
  an administrator approves it once with
  `sudo /usr/local/sbin/polaris-update-sync --apply-helpers`.
- **Each install gets its own database password**, generated by the
  installer, unless you supply one with `POLARIS_DB_PASSWORD`. No installer
  passes a database password on a command line. With an external database,
  pass the URL in `POLARIS_DATABASE_URL`, or type it at the hidden prompt.
  An install whose database account still uses the old shared default
  password shows a **warning** on the capacity card, with the steps to rotate
  it.
- **Backups are readable by the Polaris account only.** The backup directory
  is private (0700) and every backup file is 0600. That covers the temporary
  file a restore decrypts into and the copy a schedule makes to another path.
  The pre-upgrade dump from `upgrade-node.sh` goes to the root-only
  `/var/backups/polaris` and is deleted once the upgrade succeeds (keep it
  with `--keep-backup`).
- **The HA peers trust each other only after you confirm it.** The file sync
  connects only to a host key you pinned with `polaris-ha-role pin-peer`. That
  is a fingerprint you confirmed, or the one the peer reported when it
  enrolled. Until a key is pinned, the sync refuses and says what to run. The
  sync key can only read, using the flags the sync itself sends. A new cluster
  verifies the peer's PostgreSQL certificate on every replication connection.
  An existing cluster can switch that on with the steps in the HA guide.
- **The Windows agent's configuration** (it holds the agent's token) is
  readable by SYSTEM and Administrators only, from the moment it is written.
- **The Unraid Query API window runs queries only.** A document that contains
  a mutation or a subscription anywhere is refused, and every query run is
  recorded as an `integration.query` event. Block strings (`"""…"""`) are
  refused too; use an ordinary `"string"` or a variable.
- **An HA node's bundle is collected once, by the node that asked for it.**
  The handle the bootstrap script polls with is stored only as a hash. The
  download must come from the address that registered, within 10 minutes of
  your approval, and a registration older than 30 minutes can no longer be
  approved — generate a new script instead.
- **A new HA cluster's Patroni REST API uses TLS**, with each node's cluster
  certificate, so its write credentials never cross the link between the
  database nodes in clear text. An existing cluster keeps plain HTTP until you
  switch it over (see *Patroni REST API over TLS* in `docs/UPGRADING.md`); the
  capacity card shows a warning until then.

### Rule 118

**A poll that failed is stamped as an attempt, never as an update — and how
long a stream has been failing is something an automation can alert on.**

- **"Updated X ago" means the last poll that returned data.** On the System
  tab, the CPU & Memory and Interfaces headers show when the stream last
  answered with data. A poll that failed never moves that time.
- **A failing stream says so.** While a stream's polls are failing, its header
  reads **⚠ last poll failed X ago** in amber; hover it for when the failures
  started, the last successful poll, and the error the device returned. Once
  the data is older than three polling intervals, the amber banner above the
  chart or table adds the same error — and a stream that has never succeeded
  shows the banner with the error straight away.
- **A failing device is retried once per polling interval**, the same as a
  healthy one. A failure does not make Polaris ask again sooner. This holds for
  the LLDP and storage polls too: a device whose storage login fails is tried
  again at its storage interval, not every 30 seconds, so a wrong password does
  not lock the account.
- **Four automation conditions count it, in polls**: *CPU & memory*,
  *Interfaces*, *Hardware sensors* and *Storage: failed polls in a row*. Each
  reads how many of that stream's polls in a row have failed; 0 means the
  stream is healthy, and one successful poll resets it. Counting polls rather
  than minutes means a threshold keeps its meaning when you change the poll
  interval. A device whose stream was never polled (no collector for its
  method, or the stream switched off) has no reading, so a fleet-wide condition
  never fires on it. Hardware sensors are polled with CPU & memory; storage is
  counted where Polaris runs its own storage poll (SNMP, SSH, WinRM). The
  earlier minutes conditions were converted to polls at the default interval
  when Polaris was updated.
- **They are independent of response time.** A device that answers ping or
  SNMP but whose REST pull is refused reads **Up** and is still caught. If the
  device goes **Down**, the alert is handed to the device-down alert — one
  outage, one alert — and the count stops while the heavy streams are paused.

### Rule 119

**Nothing another account on a monitored host can do redirects what Polaris
writes there or reads from it — and the host cannot take Polaris down.**

- **Agent installs, upgrades, uninstalls and reboot-permission changes stage
  their files in a private folder made for that run** — a fresh `mktemp`
  folder only the SSH account can open on Linux and macOS, and a new folder in
  the SSH account's own temp folder on Windows (never `C:\Windows\Temp`). The
  folder is deleted afterwards. The installer checks the agent binary's
  SHA-256 before installing it.
- **The agent never follows a link when it reads a log file** (agent 0.27.0).
  A file in a watched log folder that is a symbolic link, a junction or a hard
  link is skipped, and the agent's own log says which file and why. A link in
  the part of the path you typed yourself is followed. A log that is rotated
  is read from the start of the new file, as before.
- **A malformed message from an agent closes that agent's connection only.**
  It cannot stop Polaris.

### Rule 120

**A quiet time can name the people it does not apply to.** A quiet time —
global or an automation's own — carries an optional list of **recipient
exceptions**: email addresses that each have their own choice of what is held,
under the same hours. Nothing ticked means the address ignores the quiet time.
([Escalation, reminders and quiet time](Automation-Escalation#recipient-exceptions)
has the details.)

- **The send splits by who is held, and by nothing else.** The people who get
  an email at a given moment still get one email together
  ([rule 25](Business-Rules#rule-25)). The held part either never goes out (a
  first alert, which the summary reports instead) or goes out later (a
  reminder).
- **Held for some, never dropped for anyone.** A reminder or escalation tier
  goes out live to the excepted addresses and its clock moves. The people it
  was held for get the newest held copy when the quiet period ends, unless the
  alert has recovered or been acknowledged by then.
- **The summary and the all-clear follow what each person was told.** Someone
  held for nothing gets no summary — no all-quiet email and no list of what
  reached them live. The all-clear reaches everyone who heard
  the alert started and skips those who did not.

### Rule 121

**A region can only be nested under a region that contains it on the map.**
Nesting is worked out from the polygons: a region inside another sits under it.
When several regions contain one (a sub-region inside a state inside a
division), you can drag it in the Regions panel onto a bigger one to nest it
there instead, which changes the levels — and so who level-routed alerts reach.
A drop onto a region that does not contain it is refused. If a later reshape
breaks the containment, the region goes back under its smallest container
until the shape is restored. On the map, smaller regions always draw on top
of the regions around them, so clicking one picks the inner region.
([Device Map](Device-Map#regions) has the details.)

### Rule 122

**A group firmware upgrade covers one FortiGate and the devices behind it, and
runs from the bottom up.** Every selected device must sit under the same
FortiGate, and only one group per FortiGate can be scheduled or running.
Devices already on the newest image, or with no image in the Repository, are
dropped from the schedule. Booking a group cancels a device's own scheduled
upgrade, but only once you confirm it. Devices upgrade deepest first (access
points, then switches, then the FortiGate), never beside a device above, below
or paired with them. A device upgrades only after everything behind it
finished cleanly; a failure skips only the devices above it. Health is checked
just before each device starts: an unhealthy device is skipped, the next one
starts, and the devices above it still upgrade. One summary email lists
failures, health skips, devices skipped above a failure, and what was dropped.
From the device list in [Server Settings → Repository](Server-Settings#the-devices-behind-a-node),
a selection that spans several FortiGates is booked as one group per
FortiGate. Each group is booked or refused on its own, and a group can be
started now instead of at a set time. A group booked with nobody of its own to
email goes to the people the install always notifies.
([Assets](Assets#group-firmware-upgrades) has the details.)

### Rule 123

**Decommissioning an agent host archives its pinned SSH thumbprint, and its
agent coming back is a question.** Polaris pins the SSH host key (and, for
WinRM, the TLS certificate) of every host it installs the agent on, keyed by the
host's address. While the asset is decommissioned those pins stop being
enforced and are kept with the agent, so a new machine given the same address
is not refused. They are still listed, read-only and marked Archived, under
Pinned server identities, and global search still finds the asset by its old
thumbprint. Setting the asset back to an active status puts
them back exactly as they were, except where another key has been pinned on that
address since; that one is left alone and reported. An address another active
asset still uses keeps its pin. Before you decommission an agent host, the
confirmation names the pins that will be archived. If the agent checks in while
the asset is decommissioned, a conflict asks whether to reactivate the asset and
reinstate its thumbprint. Accepting needs read-write on Assets. Rejecting keeps
the asset decommissioned, and the same decommission doesn't ask again.
([Conflict Resolution](Conflict-Resolution) has the details.)

### Rule 124

**An interface filter matches the interface's name or its description, and can
name several interfaces.** Type the words you see on the Interfaces tab: a
circuit called "ISP MPLS" matches whether a firewall uses that as the
interface's name or as the description on the port it rides. Separate several
with `|` (`ISP MPLS | wan1`) and the condition covers any of them. The filter
still only reaches interfaces you pinned for monitoring. Existing automations
can now also match a pinned interface whose description contains the filter
text. ([Automation Triggers](Automation-Triggers#filter-rows) has the details.)

### Rule 125

**IPv6 addresses a FortiGate knows are added to IPAM, and never become the
address a device is monitored on.** Discovery records DHCPv6 scopes and the
prefixes a gate advertises to its clients as networks, and the gate's own IPv6
addresses, its DHCPv6 leases and the addresses it sees clients using as
reservations inside them. An address the gate only saw in use is marked
*observed*: it never overrides another row, Reserve replaces it, and it is
released a day after it was last seen. An asset keeps its IPv4 address for
monitoring, and an IPv6 reservation is never pushed to the gate, because
FortiOS has no DHCPv6 reservations. None of this runs while IPv6 is off for
the install ([rule 128](#rule-128)).
([FortiManager and standalone FortiGate](Integration-Fortinet#ipv6) has the
details.)

### Rule 126

**An interface shows its IPv6 address beside its IPv4 address, but never a
loopback or link-local one, and a device stays monitored on IPv4.** Each
interface on the Interfaces tab can now carry both. Both are added to the
asset's address list and IP history, under the same interface and MAC.
Addresses such as 127.0.0.1 and fe80:: are never recorded, even from an agent
that has not been upgraded yet. Polaris never replaces a device's IPv4
address with an IPv6 one on its own; only pinning one yourself does that. A
device with no IPv4 address at all is monitored on its primary IPv6 address
([rule 128](#rule-128)).

### Rule 127

**A standalone FortiGate integration always monitors its gate.** Discovery
already talks to the gate through its API token, so the integration's
FortiGate class has no "Auto-Monitor" toggle: every gate it discovers is
monitored, including gates on integrations created before this rule. Switches
and APs behind the gate keep their own toggles, and FortiManager integrations
keep the FortiGate toggle. Two things still keep a gate unmonitored: turning
monitoring off on the asset yourself (discovery keeps that choice), and the gate
being an HA standby member.

### Rule 128

**IPv6 is on only where the Polaris server uses IPv6, and a device with no
IPv4 address is monitored on its primary IPv6 address.** At install, Polaris
switches IPv6 on if the server it runs on has a routable IPv6 address and off
if it does not. After that it is a toggle under **Server Settings → Web Server →
IPv6**, and the server gaining or losing IPv6 changes nothing by itself. In a
container the server is the container, so a container on an IPv4-only network
starts with IPv6 off. A device with only an IPv6 address is polled only when the
server can actually reach IPv6; switching IPv6 on does not change that. While it is off,
Polaris discovers, collects, stores and shows no IPv6 addresses, and it never
asks DNS for an IPv6 (AAAA) record. That applies to device names, discovery,
integration hosts and pings. While it is on, an asset's General tab shows a primary IPv4 and a primary IPv6 address.
Polaris picks the primary IPv6 from the asset's address list, the best-evidenced
one first, and you can pin a different one from the address list. Devices
are always monitored on IPv4 when they have it.
([Assets](Assets#primary-ipv6) has the details.)

### Rule 129

**An HA cluster is upgraded as one device, through its primary, and is done
only when every member is back and in sync.** The primary's Firmware card
offers the upgrade for the whole active-passive cluster; the standby's card
points to the primary. Polaris checks that it is talking to the cluster's
primary, that every member is present and that their configurations agree
before it sends anything. FortiOS then upgrades the standby, fails over and
reboots the primary, and Polaris waits for every member to rejoin and be back
in sync before calling the upgrade done. Every member is held in maintenance
throughout. No setting turns this off. Other HA modes, and HA clusters in a
group upgrade, are not supported yet.

### Rule 130

**A manufacturer custom widget polls only the assets it is switched on for,
on its own schedule at the hardware-sensor interval.** A widget shows on every
asset its manufacturer profile and model pattern match, but it polls an asset
only after you switch it on, either with the switch at the top right of its
card on the asset's Manufacturer Profile tab (in edit mode: click the pencil), or in the device list Polaris opens when
you create a widget (and from the widget's **Devices** button). A new widget
starts switched off everywhere. The Manufacturer Profile tab hides a switched-off widget
until you click its pencil, which is where you switch one back on. Switched-on widgets poll as often as the
asset's hardware-sensor interval, whatever its CPU/memory polling is set to,
using the first SNMP credential on the asset (custom widget, then hardware
sensors, then CPU/memory, then the general monitor credential). Every switch
is recorded in the asset's Events. Widgets from a Generic API integration have
no switch and are unchanged. On upgrade, every widget that had collected data
in the previous 7 days was switched on for those assets.

### Rule 131

**One answer decides which manufacturer profile covers a device, and the
profile's symbols are found where its MIBs were uploaded.** A device is covered
by the profile named after its manufacturer, or, when there is none, by the
first profile whose **Also applies when** pattern matches it. Every part of
Polaris uses that same answer: the CPU, memory, sensor, storage and model
readings, the Manufacturer Profile tab, a widget's on/off switch and its device list. A
pattern never takes a device from the profile named after its manufacturer.
When a profile covers a device of another name, Polaris looks for each symbol
first among the MIBs uploaded for the device's own manufacturer and model, then
among the MIBs uploaded under the profile's name. That is also where the
profile page checks whether a row is ready, so a row shown as ready is one the
device can collect.

### Rule 132

**A Hardware Sensors table is whatever its manufacturer profile row says.** A
Hardware Sensors row of type *table* names the table's value column as its
symbol, and beside it a name column, an optional alarm column with when it means
alarm, an optional class for every row, and an optional tenths scale. Polaris
walks exactly those columns and joins them row by row. It reads a vendor sensor
table only for a row that names one: no vendor's table is built in, FortiGate's
included. A sensor whose value is blank is shown with no value, not as 0. On
upgrade, every row that named FortiGate's `fgHwSensorTable` was rewritten to its
three columns, so it keeps reading the same sensors as long as
FORTINET-FORTIGATE-MIB is uploaded. An SNMP-polled FortiGate without that row or
that MIB falls back to the standard ENTITY-SENSOR-MIB, which branch models don't
implement. FortiGates read through FortiManager or the FortiOS REST API are
unaffected.

### Rule 133

**A tag can sit on an interface, and a tag filter that names a native VLAN tags
the ports on it and the switch they belong to.** An interface's tags are kept by
the device and the interface's name, so they survive the port briefly
disappearing from a scrape. You add or remove a port's tags by hand in its
interface panel. A tag whose auto-assign filter has a **Native VLAN** condition
(*is equal to 30*) also goes on every port whose native VLAN is 30, trunk ports
included, on each device the filter matches. The device matches because one of
its ports is on the VLAN, so the switch carries the tag too. Polaris removes
those automatic copies when the port leaves the VLAN or the filter changes, and
never touches a tag you put on a port by hand. Ticking an automatic tag in the
port's editor makes it yours. Renaming a tag renames it on ports, and deleting
it removes only the automatic copies. `region:` and `azure:` tags are
device-only and are refused on a port. A port moving VLAN is picked up on its
next full poll.

**(g) An interface automation can be narrowed to the ports that carry a tag.**
The **Interface tag** filter on an interface condition (status, IP address, PoE,
throughput, errors) keeps only the ports carrying one of the named tags. The tag
must match by whole name, ignoring case, and tags you added by hand count the
same as automatic ones. A port without the tag never alerts. A port that loses
it has its open alert cleared. So one automation per priority covers a switch
whose ports matter differently.

### Rule 134

**An open alert follows its device's rename; a cleared alert keeps the name it
fired under.** An alert records its device's name when it fires, in its subject,
its message ("GATE-1 is down") and the reminders and escalations sent after it.
When the device is renamed, whether by discovery (a rename in FortiManager, on the
device itself, in vCenter or a directory), by accepting a hostname conflict, or by
editing the asset, its alerts that are still open switch to the new name. Alerts
that have already cleared are history and keep the old name. A grouped alert that
names a subnet or an automation instead of one device keeps its own subject.
Only whole names are changed: renaming `GATE-1` leaves `GATE-10` alone.

### Rule 135

**A path check can be put in maintenance: it stops running everywhere and its
alerts freeze, the way an asset's do.** A maintenance schedule can name path
checks instead of assets, never both in one schedule. While a check is in its
window, no agent host and not the Polaris server runs it, and its Path Monitor
automations neither fire nor send reminders or escalations about it, including
on failures recorded just before the window opened. An alert that was already
open stays open and recovers on its own once the check runs again. The hosts
that run the check are not touched: they stay monitored and keep alerting about
everything else. Ending it early holds for the rest of that occurrence of a
recurring schedule, as for assets. Deleting a check removes it from its
schedules, and deletes a schedule that named only that check. Gated by
`maintenanceManagement`; see [Maintenance windows](Maintenance-Windows) and
[Path Monitor](Path-Monitor).

### Rule 136

**The five Priority tags are built in: nobody renames, recolours, moves or
deletes them, and a device filter on one only adds.** Every install has
**Notice**, **Informational**, **Warning**, **Serious** and **Critical** in the
**Priority** category, each in its severity's colour. Nobody can change their
name, colour or category or delete them, whatever their role. The only thing
you can edit is the device filter. A filter adds the tag to the devices it
matches and removes only what it added. Priority tags you put on assets or
interfaces by hand always stay. On upgrade, a tag that still has one of the
five names is brought back into **Priority** with its colour and keeps its
devices. A missing one is re-created. See [Server Settings](Server-Settings).

**(e) A down automation can take its severity from the Priority tag.** On a
*monitor status is down* or *interface oper status is down* automation, the
alert's severity is the highest Priority tag on the device (or on the port), and
a device or port with no Priority tag does not alert. A tag that changes while
the device is down changes the open alert's severity. A tag that is removed
clears it. See [Automation Triggers](Automation-Triggers#severity-from-the-priority-tag).

### Rule 137

**A tag on a network a FortiGate serves is inherited by the ports of that
gate's switches that carry the network's VLAN, and by those switches.** Only a
network that knows its FortiGate and its VLAN hands tags down: one discovered
through FortiManager or a FortiGate integration. A network learned from a DHCP
server, vCenter or a Generic API feed, or typed by hand, keeps its tags to
itself. The match is per gate, because the same VLAN number means a different
network at another site, and within a gate it is per interface: the network's
VLAN must sit on the FortiLink (or aggregate, hardware or software switch) the
switch is managed through, because one gate can carry VLAN 30 on two of them.
A network discovered before this rule hands nothing down until its next
discovery run records that interface. A port carries the VLAN when it is the native VLAN or
one of the tagged VLANs. A trunk that allows all VLANs never inherits. Every tag
is handed down except `region:` and `azure:` tags and the `dhcp-discovered` /
integration markers. The switch gets every tag its ports inherit, so a switch
with ports on a Critical network and a Warning network alerts at Critical under
[rule 136(e)](#rule-136). Polaris only removes what it added: a tag already on
the port or the switch is left alone, a tag you take off a switch by hand stays
off, and ticking an inherited tag in a port's tag editor keeps it there by hand.
See [IPAM](IPAM#networks).

### Rule 138

**A firmware upgrade in progress can be aborted, and nothing that restarts
Polaris goes ahead while one is running unless you abort it.** Every running
firmware upgrade is listed in the operations panel at the bottom of the nav
bar, beside running discoveries: the device, the target version, who started
it and the stage it is on. Anyone who can open the asset sees it. Read-Write on
Assets can abort it. Aborting stops Polaris, not the device. Before the device
has been told to flash, it keeps its current firmware. After that (from the
*Flashing* stage, or on a FortiGate or FortiAP once the whole image has been
uploaded), it carries on and reboots by itself, so check its version
afterwards. An aborted run ends *failed*. Its transcript, its error and a
`firmware.upgrade_aborted` event name who aborted it, at which stage and why,
and its maintenance window ends at once. **Apply Update** and **Restart
Polaris** are refused while an upgrade is running unless you choose to abort
it. Polaris then aborts it in your name before continuing. See
[Assets](Assets#firmware) and [Updates](Updates#what-the-updater-does).

### Rule 139

**A device holding two DHCP reservations is a conflict, and resolving it keeps
one and releases the rest.** A reservation counts when it is on a FortiGate:
learned from the gate, or made in Polaris and confirmed pushed. A lease the
device holds counts too, beside a reservation: the card needs two or more of
these and at least one reservation, so two leases alone are never reported.
They belong to a device through the device's MAC addresses, and every MAC
counts, so a wired and a Wi-Fi reservation on one laptop are two. Polaris
checks every 10 minutes and raises one **Duplicate reservations** card per
device. **Keep** keeps that row and releases the others; on a lease that means
keeping the lease and removing the reservations. **Release** (or **Revoke
lease** on a lease) removes just that one. Each is taken off the FortiGate when
DHCP Push is on and off the device (rule [102](Business-Rules#rule-102)).
**Reject** if every one is deliberate; the same set does not come back. The
card closes itself once what is left is no longer a conflict. Keep and Release
need read-write on Reservations, and below Full read-write only reservations
you created. Decommissioned and disabled devices,
FortiGates, FortiSwitches and FortiAPs are never reported. See
[Conflict Resolution](Conflict-Resolution#two-dhcp-reservations-on-one-device).

### Rule 140

**A saved folder, filter or dashboard belongs to its owner, and only the
owner manages it.** The owner is a user, a role (everyone holding it), a
region (everyone whose region scope names it; users with no region
restriction do not count), or nobody. Only the owner may rename, publish,
move, delete or hand on an item, and that includes public ones: Full
read-write on the page no longer deletes someone else's public filter or
dashboard. Full read-write manages items that have **no owner**, and anyone
holding it, like the owner, can use **Make private to me** to take an item as
their own private one; that is recorded in Events with the previous owner.
Folders nest, and each folder and item keeps its own Private or Public
setting; an item whose folder you cannot see appears at the top level.
Deleting a folder moves what it held up a level. When an account is
**disabled** or deleted, its private folders, filters and dashboards are
deleted and its public ones lose their owner. A disabled account cannot sign
in by any method and is signed out everywhere. It also **receives nothing**: it
stops matching as a recipient of any automation, and its push-enabled devices
are removed. The reboots and firmware upgrades an account booked **still run**
after it is disabled or deleted; the Disable and Delete dialogs list them so
an administrator can cancel any that should not. See
[Assets](Assets#view-tabs-and-saved-filters), [Dashboard](Dashboard#saved-dashboards)
and [Users, Roles and Permissions](Users-Roles-and-Permissions#disabling-an-account).

### Rule 141

**A dangerous act is its own key, a tag is an administrator's grant, and a
role carries no tags.** Merging two asset records (**Merge Assets**),
deploying the Polaris Agent (**Agent Deploy**) and clearing an alert
(**Alert Clear**) are permissions of their own rather than the Full
read-write rung of Assets and Alerts; the update gave each one to exactly the
roles that held that rung, so nobody gained or lost an act. Putting a tag on
anything — a device, a port, a network, a block, a user, a group mapping — or
taking one off is the **Tags** permission, the same one that manages the
registry: a tag is write reach for everyone who holds it, so tagging is an
administrator's act. Every role may read the registry; only `admin` changes
it after the update, which means `assetsadmin` and `networkadmin` no longer
tag devices until granted Tags. A form that may not tag still shows a
record's tags and saves them unchanged. A role carries no tags: tags live on
users and on group mappings, and a user's scope is the two together.

**Read-Write reaches what you own or what carries your tags.** On Assets,
Asset Quarantine, Alerts, Maintenance Schedules, Discovery Conflicts, Stale
Reservations, Device Map, Subnets and Reservations, Read-Write changes only
the records you added or adopted yourself, plus — once you hold tags — every
record carrying one of them; Full Read-Write changes any record. A device
integration discovery brought in has no owner and no tags, so only Full
Read-Write reaches it until someone tags it. Verbs that act on the whole
fleet (a filter-based maintenance window, an automation's reboot action, the
imports, the fleet-wide lookups and settings) are Full Read-Write. The update
raised every existing Read-Write on those keys to Full Read-Write, so nobody
lost reach the day it landed; an administrator opts a role in by lowering it
to Read-Write and assigning tags. Lists and details say per row what you may
change, so a verb is only offered where it will succeed.

**A duplicate-reservation conflict is a reservations task.** Anyone with Read
on Discovery Conflicts sees it; Read-Write on Reservations resolves it when at
least one of its bindings is yours or sits on a network or device carrying
your tag — and then every binding in it may be released or revoked, on any
FortiGate. See
[Users, Roles and Permissions](Users-Roles-and-Permissions#tags-are-an-administrators-grant)
and [Conflict resolution](Conflict-Resolution#two-dhcp-reservations-on-one-device).

**My conflicts is a view, not a permission.** The Conflicts view's **My
conflicts** choice shows only the conflicts naming a device that carries one
of your tags — region or other, whatever your access level. A conflict that
names no device (a reservation on its own, a FortiGate chassis swap) is never
in it. The choice belongs to your account, and with **My conflicts** the
Alerts badge, the sidebar's Events dot and the Conflict Queue widget count
only those conflicts. What you may resolve is decided exactly as above.

**My Tags on the Events log and the Calendar is the same kind of view.** Each
has an **All Tags** / **My Tags** drop-down. On the log, **My Tags** shows the
events about a device, or filed on a network, that carries one of your tags. On
the calendar it shows the reboots and firmware upgrades of such a device and the
maintenance windows that cover one (a path-check window covers no device, so it
is never in it). Only tags count — not what you created or did — and with no
tags on your account **My Tags** is empty and says so. The choice is kept in this
browser and changes nothing anyone may do.

### Rule 142

**Discover Now on a FortiGate is that gate's full discovery.** Every step the
integration's own Discover runs after collecting data also runs, limited to that
gate and what sits behind it: retiring switches and access points the gate no
longer manages and a chassis replaced under the gate's name, interface
auto-monitor, DNS and vendor lookups, **the dependency tree**, region and
criteria tags, management access and description sync. It never judges another
gate, and it never runs the monitoring polls (CPU, memory, response time,
sensors, interfaces, LLDP, MAC tables). See
[Discovery](Discovery#discover-now-on-a-fortigate).

### Rule 143

**A transceiver's readings move onto its port only when the switch's sensor
table has the known layout.** Some
switches (FortiSwitch among them) publish each SFP's temperature, voltage, Tx
power, Rx power and bias current over SNMP without saying which port the module
is in. Polaris places them by layout: five readings per SFP cage, in that order,
cages in port order, with an empty cage keeping its place; the cages are the
switch's highest-numbered ports. The layout must match exactly. If anything doesn't fit, nothing moves, and
the readings stay in **Hardware Sensors** as before. Placed readings are named
for the port (`port10 Rx power`) and appear in the
[Interfaces table](Assets#transceiver-readings-in-the-interfaces-table).

### Rule 144

**A link stays on the map as last known while one of its devices is dark.** Polaris
stops fully polling a switch that is dependency-down, down or recovering, so nothing
refreshes the evidence for its switch-to-switch links. Instead of dropping those links
after an hour, the [Device Map](Device-Map) keeps them for up to seven days, drawn with
long faded dashes, and the link's tooltip says when it was last seen. A link between two
switches Polaris still polls fully disappears an hour after its evidence goes, as before.
Discovery's dependency tree keeps the same links, so the switches behind a dark switch
stay [suppressed](Dependency-Suppression) through a long outage.

### Rule 145

**A reset answers for the action that raised it, and an escalation reset reaches only
the tiers that sent.** A reset Notify can match a trigger Notify: it sends what that
action sends at the moment the alert ends, so a later change to the trigger action's
recipients reaches its reset too, unless you customize it. With **Also reset the
escalation** on, each escalation tier that actually sent for the alert is told it ended,
once, through its own Notify actions or your override for that tier. Tiers the alert
never reached are not told. Each tier's first send writes one `notification.escalated`
event on the alert, and the alert shows an **ESCALATED** pill
([Automation actions](Automation-Actions#a-reset-notify-matches-a-trigger-notify)).

### Rule 146

**An automation's alerts are always on the record.** Every time an automation fires,
escalates to a new tier, or its alert ends, Polaris writes an event to the
[Events](Events) page and the device's Events tab. This is built in: there is no
"Create an Event" action to add or remove any more, and an automation saved with the old
action simply drops it. The one exception is an automation triggered by events, whose
alerts write no fired event, because one would feed its own trigger.

### Rule 147

**A topology view is a shared, named way of looking at one site, with one mode.** On the
[Device Map](Device-Map) topology, every site has a default view and can have more. A view is
Layer 2 (the automatic graph), Topology (a map or floor plan you place devices on) or Rack (rack
elevations). Everyone who can open the Device Map sees the same views; creating and saving them
needs Device Map Read-Write. Each view remembers which device types it shows: firewalls,
routers, switches and access points by default, with any other type switched on from the
sidebar.

### Rule 148

**Placing a device inside a group polygon gives it that group's location codes, on Save.** In
a Topology view, a device you drop inside a polygon takes that group's `a:` / `b:` / `f:` /
`r:` / `ra:` / `jb:` codes in its description when you save the view. The free text in front of the
codes is kept. A device placed outside every polygon keeps its codes. Writing descriptions
needs Assets Read-Write on each device, and each change is logged like an Edit Asset save.

Polygons stand for areas, buildings and rooms (the floor comes from the floor a device is placed
on, so the polygon picker offers no floors). Under each room the picker lists the racks and
junction boxes its devices are in, each on its own line, as information only: they are placed in
the room's Room view, not drawn. A save changes only the levels
that the polygon and the floor layer set: a building polygon leaves a device's room as it is, and
no polygon changes its rack. A room polygon (or a junction-box polygon drawn before 2026-11-18) can have its own Room view (Polaris
asks when you draw it); while it does, the devices inside it are hidden on the map while viewing
and a double-click opens the view. Deleting that Room view asks whether to remove the shape too;
kept, the shape gets the view's devices back inside it. A Rack
or Wall view changes only the levels its region names, so a junction box below a rack is kept.

### Rule 149

**Changing a view's mode resets the view.** Polaris first shows what will be removed: placed
devices, polygons, the uploaded image and racks. If you accept, the view starts again in the
new mode with the default device types; a Rack view gets one empty 42U rack. The view's name is
kept, and location codes already written to descriptions stay.

### Rule 150

**A Rack or Wall view can stand for one location region, and that never changes a description
by itself.** A region is still just the location codes in device descriptions; a view only points
at one (for example `b:Plant r:MDF jb:7`). Only Rack and Wall views take a region. Placing a
device on a region-mapped view adds that region's codes to its description when you save, after
the same summary a Topology view shows. When you save a description that names a new room, rack
or junction box, Polaris offers to make or pick a Wall or Rack view for it; skipping saves the
description as typed. When a Rack or Wall view is created for a region, or linked to one, the
devices whose descriptions already name its racks or junction boxes are placed for you, one rack
per rack and one wall per junction box. Nothing already placed moves and no description changes.

A device placed in a rack also gets `u:` with the rack unit it sits on (its bottom U), right after
its `ra:`; a device beside a rack or in a junction box loses any `u:`. A U is a whole number from 1
to 60, and it is a position, not a place: no location box is drawn for it. When a view is filled
from descriptions, a device goes back on the U its `u:` names if that U is free.

### Rule 151

**Things mounted on a wall cannot overlap.** A Wall view's walls are measured in inches, and
everything on them (devices, cable management, third-party boxes, racks) is a shape whose corners
sit on the 1-inch pegboard grid. Two items may touch along an edge but never cover the same
square inch.

### Rule 152

**Floors are layers of a Topology view.** Floor 1 is the ground: its background (the map,
satellite imagery or a site plan) is always shown, and a device placed on it gets `f:1` when the
view has other floors (no floor code otherwise). Floors above (2, 3…) and below (basements −1,
−2) each have their own plan, polygons and devices, all drawn on one map: the floor you're on at
full strength, the floor above at 5 %, the one above that at 2 %, and floors below hidden except
the ground, which stays at 5 %. A device placed on a floor gets that floor's
number as its `f:` code; it keeps its other codes unless you drop it inside a polygon.

### Rule 153

**A site's location regions are a tree that names each place once.** Each area, building,
floor, room, rack and junction box has one name per site (a floor, one per building), so a
description can say just `r:Closet` or `ra:rack1` and Polaris knows the rest. The tree is built
from the codes already in descriptions and only ever adds; you edit it in **Location regions**.
A description that disagrees with the tree is shown as written and listed for you to fix.
Renaming, moving or merging a region offers to update the descriptions that name it, after a
summary; it never changes one by itself. Everything reads locations through the tree: the map,
the dependency-path picture in alert emails, the new-region prompt, and saved views. Polaris's
own saved data (a view's region, polygon groups, saved layouts) follows a rename, move or merge
automatically, so nothing saved against the old name is lost.

### Rule 154

**An SNMP device fills in its own identity when nothing else does.** On each SNMP system-info
poll, Polaris reads the device's own name (`sysName`) and its chassis entry in ENTITY-MIB (model,
serial number, manufacturer and running software version). These fill the asset's hostname,
model, serial, manufacturer and OS / firmware only when no integration that manages the device
(FortiManager, a FortiGate's switch or AP inventory, vCenter, AD, Intune, the Polaris Agent) says
otherwise. A hostname you typed is kept. When the answer is ambiguous Polaris writes nothing: a
device with no chassis entry gives no model or serial, and a switch stack gives no serial. The
first fill is quiet; a later change of model, serial or name is recorded in Events.

A name the device gave itself at the factory, such as an APC card's `apc0A0B0C` (`apc` plus the
end of its MAC address), is used only when no other name is known: a name from DHCP, a directory
or an operator always wins over it.

### Rule 155

**A command queued for an agent runs soon or not at all.** When an automation
runs a script on a device's Polaris Agent, the agent has **15 minutes** to pick
it up. After that the script is withdrawn and will never run, the run is shown
as **failed** with the reason, and a warning Event is written. A host that was
off or unreachable when the automation fired is therefore never handed an old
script when it comes back. Polaris does not queue it again: if the condition
still holds, the automation fires again and that run is judged against the host
as it is then. A script the agent started but never reported on is shown as
**timeout**. See [Automation Scripts](Automation-Scripts#agent).

### Rule 156

**A Room view is one room's racks and junction boxes, and a device is in one place in it.** A
Room view stands for one room. It holds the room's racks and its junction boxes side by side; a
wall is just a big junction box with no door, and a rack never goes in a junction box. A device in
a rack gets the room and that rack (`r:` + `ra:`), a device in a junction box gets the room and that
box (`r:` + `jb:`); nothing else in its description changes. A device can be in a rack or a junction
box, not both. The older Rack and Wall views were converted to Room views, and the views of one room
became one; the Events list shows what each conversion did.

### Rule 157

**An asset leaves nothing behind, and a merge keeps what you said about either record.**
Deleting an asset also removes it from the path checks, contacts and maintenance schedules
it was pinned to, deletes the log rules and process log settings that belonged to it, and
withdraws anything still queued for its agent. Merging two assets is different: whatever
named the absorbed record — path-check and contact pins, maintenance schedules, automations
scoped to that device, Application Map rules, log rules, process log settings — now names
the survivor, so the merged device keeps being checked, covered and alerted on. Polaris
never lets this widen a target: an automation scoped to one deleted device keeps naming it
(and matches nothing) rather than quietly becoming an automation for every device. A
Discovery left private by a deleted user can be seen, republished or deleted by holders of
Full Read-Write on Discovery. See [Assets](Assets#deleting-an-asset).

### Rule 158

**Nothing Polaris writes grows without a limit.** Samples, events and script runs have
always aged out; these now do too. **Cleared alerts** are deleted 365 days after they
cleared, with their delivery records — a period you set on the Events page's
**Settings → Retention** tab (`0` keeps them forever). An alert that is still open is
never deleted. Polaris also removes, without a setting because nothing reads them: the
leftover state an automation kept for a device, port or check that stopped being
evaluated a week ago; the last-run record of an integration that has been deleted;
address-book contacts that were synced from a directory integration which has since been
deleted;
FortiGate sightings older than the quarantine sighting window; and Discovery runs older
than 90 days, always keeping each Discovery's most recent run. A long backlog is removed
a slice at a time over several nights. See [Events](Events#retention-and-archival).

**(a) A backup file is a backup whether or not Polaris has a record of making it.** Backup
History lists every backup file in `data/backups`, including one whose record was lost — by
restoring an older backup, for instance. Such a file is marked **Found on disk** and can be
downloaded and deleted like any other. See [Backup and restore](Backup-and-Restore).

**(b) The firmware repository keeps no file without an image entry.** Once a day Polaris
removes image files that no entry in the Repository points at, uploads that were abandoned
part-way, and entries whose file never arrived. Files you placed in `data/firmware`
yourself under their own names are not touched.

**(c) A pinned process's log settings go with the pin.** Unpinning a process on an agent
host removes the log source and path you set for it. Pinning it again starts from the
default, so an old log path never comes back into force unnoticed.

**(d) An archived network can be deleted, by you.** Archived networks are kept until
someone removes them — there is no expiry. Deleting one is available through the API
(`DELETE /subnets/archived/:id`, Full Read-Write on Networks) and is recorded in Events. It
is refused while a pending chassis-replacement conflict still needs that archive.

### Rule 159

**A fibre-channel connection is linked to the server that reports its WWN, or failing that to
the one server its registered name matches.** On a Cisco MDS switch monitored over SNMP,
Polaris reads which device is logged into each port, the name each HBA registered with the
switch, and each port's error counters. Servers report their own HBA WWNs: the Polaris Agent
on Linux and Windows (agent 0.29.0 and later), and vCenter for ESXi hosts.

A connection links to a server in one of two ways, in this order:

1. **By WWN:** exactly one server reports the logged-in WWN as its own.
2. **By name:** the registered host name matches exactly one asset's hostname or DNS name.

If two servers claim the WWN, or two assets match the name, the connection is shown with its
WWN and registered name but not linked. A full name such as `esx07.example.com` never matches
an asset in a different domain. When a device logs out of a port, Polaris records it in Events.

### Rule 159a

**A fibre-channel port's error counters are recorded and alerted on like any interface
counter.** Monitor the FC port on the switch's **Interfaces** table and Polaris reads its CRC
errors, link failures, loss of sync, loss of signal and invalid transmission words every minute
and keeps their history. An automation can then fire on any of them as a rate **per minute**:
**FC port CRC error rate**, **FC port link failure rate**, **FC port loss-of-sync rate**, **FC
port loss-of-signal rate** and **FC port invalid transmission word rate**. Only monitored ports
are read. When the switch's counters are cleared, that minute gives no reading rather than a
negative rate.

The Interfaces table also shows each FC port's own **WWN**, what is **logged in** to it, and its
**FC errors** total.

The interface panel charts errors in the same units as the automations: **Errors per second**
on every port, and **FC errors per minute** on an FC port. Each severity band of an automation
that reads the port is drawn as a dashed line, and the bars take that band's colour while they
are inside it. An alert email for one of these automations leads with the port's chart for the
last hour; on an FC alert it also names what is logged into the port.

### Rule 160

**Deleting an integration keeps what it discovered, and detaches it.** The assets and
networks stay. What that integration reported about them is removed, so they stop being
updated from it and stand as ordinary manual records; for an Azure Arc integration the
`azure:` tags come off too, and a hypervisor's VM-to-host links are removed. The delete
dialog shows the numbers first and offers to **decommission** the assets that no other
source still reports — unticked by default, and it needs Full Read-Write on Assets. DHCP
reservations the integration pushed to a device **stay on the device**; Polaris can no
longer change them, and each one is listed in a warning Event so you know what is there.
See [Integrations](Integrations#deleting-an-integration).

### Rule 161

**An APC management card's model and serial count as the device's only when the card is built
into it.** An APC rack PDU, UPS or other device monitored over SNMP describes itself through its
Network Management Card (`APC Web/SNMP Management Card (… MN:AP8870 … SN: ZA0000000001 …)`).
Polaris reads the card's operating-system (AOS) version as the device's firmware on every APC
device. It takes the model and serial number only from products whose card is built in, which
Polaris recognises from the product identifier the device reports (`sysObjectID`):

| Product | Product type Polaris records |
|---|---|
| Rack PDUs (every generation) | Rack PDU |
| Rack Automatic Transfer Switches | Transfer Switch |
| Environmental monitors, including the NetBotz Rack Monitor 200 | Environmental Monitor |

On these the card is part of the device, so its model and serial are the device's own. A UPS's
card is a removable add-on, so its model and serial belong to the card and are not written onto
the UPS. The product type can be used by a device type's matching rules. The larger NetBotz
appliances (450, 550, 570, 750, 755) describe themselves differently and are not read this way.

To keep UPS and PDU custom widgets apart under the one APC manufacturer profile, give each widget a
model pattern. PDU models start with `AP8` (for example `^AP8`); UPS models are named by the UPS's
own model reading.

### Rule 162

**Fibre-channel links are drawn on the Device Map's Layer 2 view from a fibre-channel switch you
are showing.** Turn on the switch's device type (an MDS is usually *Other*) and its fibre-channel
logins are drawn as pink lines labelled with the FC port. Each line ends at the server it matched
(see [rule 159](#rule-159)) when that server's type is shown, even if the server isn't under one
of this site's Ethernet switches. A login that matched no asset, such as a storage array's port,
ends at a small dashed box named for what it registered (for example *ARRAY01-ct0*). Hide the
switch's type and its fibre-channel lines go with it.

### Rule 163

**An agent is never left on a host without you being told.** The Polaris Agent's record
belongs to its asset, so deleting the asset removes the record, its token and the
Uninstall button — but the agent itself keeps running on the host. When any asset you are
deleting has the agent, Polaris says so and offers **Uninstall, then delete**. If the
uninstall works, the delete follows. If it does not, nothing is deleted: you are shown
why for each host and asked again, with **Delete the others only** on a bulk delete. If
you choose to delete anyway — or delete through the API — Polaris writes a warning Event,
`agent.left_on_host`, naming each host, so there is a record of what still has to be
removed by hand. See [Assets](Assets#deleting-an-asset) and
[Polaris Agent](Polaris-Agent#when-the-asset-is-deleted).

### Rule 164

**Device-type rules can run on the devices a FortiGate detects, using everything known about
them.** Each device type chooses where its matching rules run: **Directory discovery**,
**Network Discovery scans**, and **Firewall device inventory**, which covers the devices a
FortiGate or FortiManager detects on its networks. In firewall device inventory a rule can test
the gate's OS fingerprint, the network card's vendor (Manufacturer), the hostname, and any model
or product type the asset already has. A device whose type is already set is never re-typed.
When this option arrived, every type that ran under Directory discovery was switched on for
firewall device inventory too, so existing behaviour carries over; untick it on a type to stop
that. **Apply rules to existing "Other" assets** uses both Directory discovery and firewall
device inventory rules. See [Server Settings](Server-Settings).

### Rule 165

**A quarantine release that cannot reach a FortiGate still releases, and Polaris keeps
trying.** Releasing a quarantine lifts the block on every FortiGate that holds it. If one
cannot be reached, the device is released everywhere else and its status and monitoring
come back as usual — but it is still blocked at that one gate. Polaris now remembers that
gate on the asset, shows it on the asset's **Quarantine** tab under **Still blocked on**,
and retries in the background (15 minutes after the failure, backing off to every six
hours) until it clears. **Retry** tries immediately. **Dismiss** stops the tracking without
touching the FortiGate — use it once the entry has been removed there by hand, or the
FortiGate is gone for good. See [Assets](Assets#still-blocked-on-a-fortigate).

**(a) The record of a block is never lost with the asset.** An asset that is still blocked
on a FortiGate cannot be deleted until the block clears or you dismiss it. When an asset is
merged into another — by you, or by Polaris tidying up a duplicate — its quarantine and any
FortiGates it is still blocked on move to the asset that remains. If the merged asset was
quarantined, the remaining asset becomes quarantined, and releasing it restores the status
and monitoring it had before the merge.

### Rule 166

**What SSH onboarding puts on a host, Polaris can also take off it.** The **SSH Deployment**
card now offers an **Offboarding script** beside the onboarding and detection scripts. Run
on a host that is leaving Polaris, it removes the Polaris key, the account if the
onboarding script created it, on Linux the passwordless-sudo file, and the Polaris firewall
rule. It leaves alone an account that existed before onboarding, the SSH server, and the
Polaris Agent — uninstall the agent from Polaris first.

**A regenerated key is removed from your hosts, not just replaced.** When you regenerate the
deployment keypair, Polaris remembers the old public key. The next run of the onboarding
script on each host removes it as it installs the new one, and the detection script reports
a host that still trusts the old key as needing remediation. See
[Polaris Agent](Polaris-Agent#removing-it-again).

### Rule 167

**Something that is still in use cannot be deleted, and Polaris tells you what is using it.**
Deleting any of these now stops with a message naming what still depends on it:

- a **delivery channel** that an automation, an alert group, or a booked firmware upgrade or
  reboot still sends through;
- an **automation script** that an automation or alert group still runs — anywhere in it,
  including escalation steps, severity levels, the all-clear and reset actions;
- a **credential** that a Discovery still tries (a private Discovery is counted, not named).

Point those at something else, then delete. Before this, the delete went through and the
automation, the poll or the Discovery quietly stopped working.

The same applies to what an automation's condition is narrowed to. A **path check**, a
**custom widget** or a **state probe** that an automation names cannot be deleted, and neither
can a manufacturer profile that holds one, until the automation is pointed elsewhere. If an
automation covers every check and one of them is deleted while its alert is firing, Polaris
clears that alert on its next pass instead of leaving it open for good.

**Disabling** a path check does the same to its alerts: they clear on the next pass, even
while a maintenance window covers the check. Turning the check back on starts it fresh.

### Rule 168

**A floor is a number; its name is only a label.** A description's floor is a whole number:
the ground is `f:1`, `f:2` and up are above it and `f:-1`, `f:-2` are basements; there is no
floor 0 (an older `f:0` is still read). A floor can
also have a name ("Basement", "Mezzanine") kept in **Location regions**. New descriptions must use
the number; an existing text floor such as `f:Surface` keeps working, is matched to the floor of
that name, and is listed under **Devices to check** with the number to use. Polaris never
rewrites one without asking.

### Rule 169

**Renaming a tag changes it everywhere, not only on the devices that carry it.** When you
rename a tag in the registry, Polaris also updates:

- the tag scope of every user and SSO group mapping that lists it, so people keep the devices
  they could change;
- every device filter that uses it — in automations, alert groups, quiet times, path checks,
  contacts, Application Map rules and other tags' auto-assign filters;
- automations that are narrowed to ports with that tag, and notify actions sent to the users
  of that tag.

The Events page entry for the rename says what was updated. Deleting a tag changes none of
these: the tag stays on any device that carries it by hand, and the filters keep selecting
those devices.

Renaming a **map region** works the same way. As well as moving the region's tag on devices
and networks and every user's region scope, Polaris updates the device filters that select
by that region and the notify actions sent to that region's users. A region tag you typed
onto an IP block is renamed with the region, and removed when the region is deleted.

### Rule 170

**Polaris keeps its own clock in the server timezone you give it, and leaves the host's
clock alone.** Every "server-local" time in Polaris — maintenance windows, quiet times,
scheduled reboots and firmware upgrades, and an alert email for a recipient with no
timezone of their own — uses the timezone set on Server Settings → **Web Server** → **Server Timezone**, or the host's
timezone when none is set. A change reaches every Polaris process within about 30 seconds,
with no restart. Polaris never changes the host's clock, its timezone or its time service;
keeping the host's clock accurate is the host's job, which is why the NTP server settings
that used to sit on the old Time tab were removed. See [Server Settings](Server-Settings#server-timezone).

### Rule 171

**A device whose model or serial is in no standard MIB gets them from its manufacturer
profile.** A profile has a **Serial number** row beside **Model identity**. Point it at the
object that holds the device's own serial (an APC Smart-UPS: `upsAdvIdentSerialNumber`). Polaris
reads both rows every 10 minutes, even on a device whose only SNMP stream is Response Time, and
shows them on the asset's General tab. They rank below what a device's own built-in card states
(an APC rack PDU) and above the generic ENTITY-MIB chassis reading. Reading them never makes a
probe slower or fail.

### Rule 172

**Polaris never creates a manufacturer profile on its own.** The Manufacturer Profiles card lists
**Manufacturers without a profile**: vendors of devices that answer SNMP and are read with the
standard MIBs only, with a device count and a **Create profile** button. If another profile's
**Also applies when** already covers a name, the list says so: creating a profile for it would
take those devices from that profile. In a profile, a row with nothing set shows the standard
reading it uses (for example *Standard: HOST-RESOURCES-MIB hrProcessorLoad*). Set the row only
to change it; a row left empty keeps getting improvements to the standard readings.

### Rule 173

**Which MIB a stream reads is decided by the asset's manufacturer profile; it is not chosen
per stream.** An SNMP stream on an asset's Monitoring tab (and on an integration's or a class
setting's) shows a read-only **MIB** line instead of a dropdown. Response Time always reads
SNMPv2-MIB, Interfaces IF-MIB and LLDP LLDP-MIB. CPU/Memory and Hardware Sensors read the
manufacturer profile that covers the asset, then the standard MIB (HOST-RESOURCES-MIB,
ENTITY-SENSOR-MIB). To change which profile applies, set the asset's **Manufacturer**. The old
MIB dropdown changed nothing on most streams and, on those two, silently switched the asset to
another manufacturer's profile; on upgrade, every asset where it could have done that gets a
warning in its Events naming the MIB, and every pin is cleared.

### Rule 174

**SD-WAN alerts and rules are let go when SD-WAN is no longer collected for a FortiGate.**
If you switch off SD-WAN monitoring on an integration, move a gate's interfaces off the
FortiOS REST API, or remove its integration, Polaris stops reading that gate's SD-WAN. An
SD-WAN alert that was open on the gate is then cleared, because nothing could ever see it
recover, and the gate's SD-WAN rules are removed from its SD-WAN tab after seven days.

A gate that is still being read but is not answering is different: its alert stays open and
the tab shows the readings as stale, because that is a fault, not a setting.

### Rule 175

**A reservation that expires ends the way a released one does.** When a reservation's
expiry date passes:

- a network that was reserved as a whole goes back to *available*, unless another
  reservation still holds it;
- if Polaris pushed the reservation to a FortiGate, the reserved address is removed from the
  gate. If the gate cannot be reached, Polaris keeps trying for about three hours, then writes
  a warning to [Events](Events) naming the gate and the entry so it can be deleted by hand.

An expiry does not disconnect a device that is using the address; releasing the reservation
does.

Networks that were left marked *reserved* by an expiry before this was fixed are not changed,
because a network can also be marked reserved on purpose. Instead, each network marked
reserved that no reservation holds is named once in [Events](Events) as a warning, so you can
set it back to *available* if it should be.

### Rule 176

**A change to monitoring settings takes effect within about 30 seconds, with no restart.**
When you change how often something is polled, which method a stream uses or which
credential it signs in with — on an integration, on a device class or in the manual
defaults — every Polaris process picks the change up within about 30 seconds.

Before this, the change was saved and shown correctly but the monitoring processes went on
using the old settings until Polaris was next restarted or updated.

### Rule 177

**An automation that uses something that was deleted is marked.** If an automation sends to
a delivery channel, runs a script, or watches a path check, custom widget or state probe that
no longer exists, those parts of it do nothing. On the Automations page it gets a warning
triangle before its name; hover the triangle to see what is wrong. Open it and the same
explanation is shown above the steps. Polaris does not change the automation; point it at
something that exists and save. (Deleting one of those things while an automation uses it is
refused — see [rule 167](#rule-167).)

### Rule 178

**An averaged condition covers the time it says.** A condition such as *average CPU over 5
minutes* (also minimum, maximum and median) uses the readings of the last 5 minutes — before
this it used the last 15, whatever the window said, so alerts fired and cleared later than
expected. If a device is polled less often than the window (say every 10 minutes for a
5-minute window), the newest reading is used instead. Expect averaged alerts, including the
built-in High CPU, High memory, Slow response and temperature automations, to fire and clear
sooner than before.

### Rule 179

**Racks have cable managers and a trough, things can stand beside them, and connections are drawn as cables.**
In a Room view every rack has a vertical cable manager on each side and a trough across the
top; right-click a rack's header to turn any of them off. A device (or a Third party box,
such as a vertical PDU) dragged beside a rack stands there full height, outside the cable
manager, using no rack U — two per side. The connections Layer 2 knows between devices
shown in the racks are drawn as cables: each leaves its device into the nearer cable
manager, runs up to the trough, along it and down into the other device. You can re-route a
cable the way you edit a Layer 2 link, and a re-routed cable whose devices move goes back to
its automatic route.

### Rule 180

**Monitoring work starts as soon as it is queued, and an idle server stays quiet.** In the
pg-boss queue mode, the processes that run monitoring and discovery jobs are told by the
database the moment a job is queued, instead of each of their workers asking every one to five
seconds. A worker that finds work keeps going until the queue is empty; an idle one checks in
only every 30 seconds as a safety net. Each such process holds one extra database connection
for this, which the Capacity Advisor counts. If your database connection for the queue goes
through a transaction pooler that cannot hold that connection, set
`POLARIS_PGBOSS_LISTEN_NOTIFY=false` and restart: the workers then poll as before.

### Rule 181

**A custom widget's warning and critical levels are its own, and one automation alerts on them for every widget.**
A gauge, line or value widget on a manufacturer profile (and a Generic API gauge or line) can
set a **Warning at** and a **Critical at** level; **Warn when** says whether the problem side is
above or below. The card turns amber at the warning level and red at the critical level. An
automation on **Custom widget level** reads every widget that has levels against its own
levels — so one automation covers an AP8830's 16 A bank and an AP8870's 19 A bank alike —
and says "Bank 2 Current is in critical state". Set it to *at or above 1* for warning and add
a severity band at 2 for critical. A widget with no levels is never read. A custom-widget
alert's email leads with that widget's own chart (its levels or the threshold that fired, or a
state probe's status lane), with response time underneath.

### Rule 182

**A floor plan can be a CAD drawing.** On a Topology view's floor you can import a DXF
saved from AutoCAD. Polaris reads it, lets you choose its units and which layers to keep
(leave out the title block and border), and draws those layers as a sharp vector plan. The
DXF itself is not kept. DWG files are not read: save them from AutoCAD as DXF first. The
drawing is placed by the location it carries, by lining it up with another floor drawn in
the same coordinates (as levels of one survey are), or by clicking two places on the
drawing and the same two on the map. The ground (floor 0) can carry a CAD drawing too, laid
over the map or site plan. Moving it never moves the ground's devices, which stay where they
are on the map. On a floor's **Adjust** bar, **Line up with** another floor copies that
floor's placement again; it is a one-time copy, not a link.

### Rule 183

**An ArcGIS integration's satellite imagery wins over the Customization setting, and only one supplies it.**
The Device Map's **Map | Satellite** imagery can come from two places: **Server Settings → Customization**
(any tile provider) or an [ArcGIS integration](Integration-ArcGIS) with its **Basemap** turned on. While an
enabled ArcGIS integration supplies imagery, it is used and the Customization settings wait; turn its basemap
off and they apply again. Only one ArcGIS integration can supply imagery at a time — turning on a second is
refused. Views saved on the satellite layer work whichever one is in use. Moving a portal imagery service to a
new address needs the integration's secret typed again ([rule 111](#rule-111)).

### Rule 184

**Retired 2026-11-16 — see [rule 188](#rule-188).** (Was: a cable run belongs to its site, has its own
permission, and a trench is never drawn by hand.) Polaris no longer draws its own cable runs; ArcGIS lines
took their place.

### Rule 185

**Retired 2026-11-16 — see [rule 188](#rule-188).** (Was: cable runs are written one way to one ArcGIS
layer.) Polaris never writes to ArcGIS.

### Rule 186

**The last logged-on user is whoever a source saw most recently, at the time that source saw them.**
An asset lists the users its integrations have seen on it, each with when and who reported
it, and the newest is shown as the **Last Logged-On User**. Intune reports each account that
logged on to a device and when (naming accounts that are nobody’s primary user needs the
`User.Read.All` permission). A FortiGate reports the users it has authenticated (FSSO, RSSO,
captive portal, firewall policy logins), matched to a device only when the same gate is
seeing that device online at the user’s address. The gate’s device list reports a user too,
dated by when the gate last saw the device. The time shown is always when the source saw the
user, never when Polaris last read it. Each asset keeps its 25 most recent users. **Assigned
To** is unchanged: it is still the device’s primary user in Intune.

### Rule 187

**Every event Polaris records is forwarded to your syslog server, without ever slowing Polaris down.**
When syslog forwarding is enabled on the [Events](Events#retention-and-archival) page, each event
is sent as it is recorded, if it is at or above the minimum severity you chose. Events the
retention setting drops are not sent either. UDP sends one message per event; TCP and TLS keep
one connection open and reconnect on their own if the server goes away, holding up to 10,000
messages meanwhile and dropping the oldest beyond that. TLS always checks the server's
certificate: against the CA file you name, or else against the system's trusted authorities plus
any you uploaded under [Server Settings → Trusted Certificate Authorities](Server-Settings#trusted-certificate-authorities).
A problem reaching the syslog server is written to the Polaris log, not to Events. Every Polaris
process forwards its own events and picks up a settings change within about 30 seconds.

### Rule 188

**ArcGIS layers are read, never written, and a Topology view draws the ones covering its map.**
An [ArcGIS integration](Integration-ArcGIS#layers) lists the feature layers Polaris reads, found by
searching your portal or by pasting a layer's address, each with its own colour, line style, label, the
fields a click shows and an optional filter. Nothing is ever written to ArcGIS. Your sign-in stays on the
Polaris server: the browser only receives the features in view. A Topology view draws the layers that cover
its map. A layer on a host other than your portal needs the secret typed again when saved
([rule 111](#rule-111)).

**188(a)** A connection between two devices can be dragged onto an ArcGIS line; it is then drawn through
the line. Which connections ride a line stays in Polaris, so it needs only Device Map Read-Write. A line
that is hidden, filtered out or deleted in ArcGIS leaves the connection straight, and the view says how many
connections lost one.

**188(b)** A layer that holds several kinds of line — gas, electric, water — in one type field can be drawn
**By type**. Polaris reads the field's types from ArcGIS, up to 50, with how many lines each has and the
names and colours ArcGIS itself uses. You choose which types to include and how each is drawn, in any
colour. Types you leave out are never fetched from ArcGIS at all. **Other types** covers lines with no type
and types added in ArcGIS later.

**188(c)** Each layer knows the area it covers, and a Topology view draws every layer that overlaps the map
on screen, so a site gets its own region's layers without any setting. A view only remembers what you
**hide** — a layer, or one of its types — so a layer or type added later appears by itself.

### Rule 189

**A CA you upload is trusted in addition to the built-in ones, by every connection that checks a server's certificate.**
Upload your internal CA under [Server Settings → Trusted Certificate Authorities](Server-Settings#trusted-certificate-authorities)
and integrations (FortiManager, FortiGate, vCenter, Proxmox, TrueNAS, Unraid, LDAPS, the Generic
API, the AI assistant), syslog over TLS, email and sign-in providers all accept servers it signed,
so you can leave TLS verification on. The built-in authorities stay trusted, and a connection with
verification turned off is not affected. Every Polaris process picks up a change within about 30
seconds. Adding or removing a CA is recorded in Events. The SFTP / SCP event archive is not
affected: SSH trusts a server by its host key.

### Rule 190

**A script can email through Polaris, but only to the people its automation names.**
Tick **Let this script send email through Polaris** on an automation's Script action, and choose a
delivery channel and the addresses. While the script runs on the Polaris server it has a one-time
pass that lets it send up to three emails with attachments through that channel. It writes the
subject, text and attachments; it can never change who receives them. The pass ends with the run,
works only from the Polaris server itself, and nothing about it is stored in the script or on
disk. Every email is recorded in Events. A test run from the Scripts tab can send email too, but
only to you. See [Automation scripts](Automation-Scripts#sending-email-through-polaris).

- **Recipients are chosen like a notification's (190(a)).** The email part of a Script action
  works like **Send a notification**: tick one or more email channels and fill **To**, **Cc**
  and **Bcc** with people, roles, regions, tags, the asset's region users or its contacts.
  They are worked out when the automation fires, for the device that set it off. A To that
  works out to nobody means the script is not run. Each email the script sends goes out as
  one message per channel, with everyone in To able to see each other; use Bcc to hide an
  address.

### Rule 191

**Moving a site resets its map-based Topology views.** When a FortiGate's latitude and
longitude change — edited on the asset, or from FortiManager / FortiGate — its Topology
views on the map re-centre on the new location, and the floor plans, placed devices and
polygons on every floor are cleared, because they sit at the old spot. The floors and
their names stay, and descriptions are untouched; you place the floor plans and devices
again. Editing the location shows what will be cleared before it saves.

### Rule 192

**A switch, firewall or access point Fortinet does not manage is placed like an endpoint
when nothing else places it.** A Cisco Fibre Channel switch, say, is a switch, but no
FortiGate manages it, and usually no LLDP or interface naming ties it to a FortiSwitch. When
nothing does, Polaris gives it a parent the way it does an endpoint: its last-seen switch
port, then its last-seen access point, then a FortiGate that saw it, then the gate that owns
its address. So it reads **Dep. Down** behind that switch, and it appears in the Topology
map's Device List under that switch. It is still a switch to everything behind it: a server
whose last-seen switch is the Cisco switch keeps the Cisco switch as its parent. Once LLDP or
interface naming connects it, that wins.

### Rule 193

**A group can wait until a share of its devices is failing before it raises anything.** On
a group whose alert spans devices (one alert per automation, per device + automation, or per
subnet), **Only alert when at least N % of the devices are failing** holds the alert back
until that share of the devices is failing. If 87 hosts run the same path check and you set
80 %, nothing is raised while 10 of them fail; the alert opens, naming every failing host, the
moment 70 do. The share is of the devices the automations actually got a reading from: a
host whose agent is offline has no current result and does not count, and neither does a
device in maintenance. Below the line there is no alert at all. Once the alert is up it
behaves like any grouped alert, and it ends when the **last** device recovers; dropping back
under the line does not end it. A group that alerts per device has no such setting.

### Rule 194

**A group can cover only some path checks.** Under **Which path checks**, untick **Every
path check its automations cover** and tick the checks this group is for. Only those checks
are folded and delivered by the group. A check you leave out is not silenced: the Path
Monitor automation alerts on it on its own, once per host, to its own recipients — the same
as a device outside the group's device filter. Other kinds of automation in the group are not
affected. Changing the list retires the group's open alerts; the next check raises them again
under the new list.

### Rule 195

**A device running the Polaris agent is monitored on the address its agent reaches Polaris
from.** That is the network card the machine itself chose to talk to the server on, so it
beats what vCenter, Azure Arc or a FortiGate's DHCP and ARP tables say — a PC with an
Ethernet card and a Wi-Fi card stays on its Ethernet address even when the gate only knows
the Wi-Fi lease. Polaris uses that address only when the agent itself reports having it: an
agent reaching Polaris through NAT, or a proxy that does not pass on the client's address, has
no say, and the network evidence decides as before. The address the agent lists first is never
used on its own, because on Windows that is often a Hyper-V, WSL, VPN or Docker adapter.
The change takes effect on the agent's next check-in and is recorded in Events. A pinned or
typed address still wins, and a FortiGate, FortiSwitch or FortiAP keeps its management address.
If the agent stops checking in, its address holds for 24 hours, then the network evidence
decides again.

### Rule 196

**A dial-up IPsec template shows the uptime and traffic of its sessions.** A FortiGate keeps
no counters for a dial-up template itself, only for each peer or user connected through it.
On the IPsec tab, a template's **Up** is how long its longest-connected session has been up,
and its **In** / **Out** is a running total of what every session on the template has moved
since Polaris started counting. When a session ends, its traffic stays in the total. Polaris
adds each session's new traffic each time it reads the gate (every 10 minutes by default), so
a session that connects and disconnects between two reads is not counted. Site-to-site tunnels
keep the gate's own counters, and a tunnel's history charts are unchanged.

### Rule 197

**An update's database migrations never freeze monitoring.** While an in-app update runs its
migrations, the running Polaris keeps writing to the database. A migration that needs a lock
on a busy table waits at most 10 seconds for it. If it cannot get the lock, it gives up and
rolls back, and the update tries again after a short pause until its 5-minute limit. Before
this, such a migration could wait behind another transaction for minutes and hold up every
write behind it, so devices missed polls and showed Down. The Run migrations step names the
session that held the lock. If the update times out, Polaris cancels the migration's database
session so it does not keep running after the update has stopped, and re-running the update
picks up where it left off.

The same holds when Polaris restarts after an update. Its start-up re-applied the sample
tables' compression settings every time, even though they never change, and the address
confidence history scan ran at every start. On a large install, the first could wait behind
the second for many minutes, and every probe result and chart read waited behind it, so the
Device Map stayed on "Loading FortiGates". Now the settings are re-applied only when they
differ, never wait more than 5 seconds for a lock, and the history scan runs once per install.

### Rule 198

**What a FortiGate guesses about a device's operating system never overrides a better source.**
A FortiGate's detected-device list fingerprints each client's OS ("Linux", "8.10"). Polaris
records that on the device's FortiGate source (the Sources tab shows it), and the asset's OS
and OS Version come from the best source the device has: the Polaris Agent, then Azure Arc,
then Intune / Entra / Active Directory, then the FortiGate. Before this, every FortiManager or
FortiGate discovery wrote the gate's OS Version onto the device first and put the better value
back later in the same run, so for a few minutes each run an Arc- or Intune-managed device
showed the gate's coarser version, and nothing appeared on its Events tab. A device only the
FortiGate knows still gets the FortiGate's OS.

**(a)** A pending review card (Events → Conflicts) whose discovered device is already linked
to the card's own asset, for example after an earlier card was accepted or the device was
merged, is closed automatically at the start of that integration's next discovery, with an
Event that says why. A card whose device is linked to a *different* asset is left for you to
decide. Review cards also name the integration that raised them: an Azure Arc, Proxmox VE or
Generic API card no longer reads "Entra ID".

### Rule 199

**The Assets table's Sources column names the sources the asset's Sources tab shows.** An
asset with one source shows that source's name (hover it for the integration). An asset with
several shows **N sources**, and hovering it lists each source with the integration that
reports it. Several records from the same integration of the same kind count once, as on the
Sources tab. A source from Unraid, TrueNAS SCALE, Proxmox VE, Cohesity or Pure Storage
names its integration — the server, cluster or array — as in *Unraid (Tower)*. The column's
filter is a tick-list of source kinds plus **(No source)**;
it does not sort. Where a device is learned
is the **Location** column (rule 22), which this column's name used to belong to.

### Rule 200

**A source that no longer finds its device says Missing on the Sources tab, and saying so
changes nothing else.** When Active Directory, Entra ID, Intune, Azure Arc, vCenter, Unraid,
TrueNAS, Proxmox, a Generic API feed or a FortiManager / FortiGate stops reporting a device it
used to report, that source's card on the asset's **Sources** tab reads **Missing**, says since
when, and keeps the values the source last reported, dimmed. The card stays until the asset is
deleted, and goes back to its normal state if the source reports the device again.

This happens whether or not the integration's decommission option (**Decommission computers
that leave the directory**, **Decommission devices that leave Entra ID** and the like) is
switched on — that option still decides only whether the asset is decommissioned
([rule 70](Business-Rules#rule-70)). The same safety checks apply: a partial, scoped or empty
read, or one where an unusually large share of devices vanished at once, marks nothing. A
Missing card is information only: it never changes what the asset's fields say, whether the
asset counts as still reported by something, or how it is matched or merged, and it is not
counted in the Assets table's **Sources** column ([rule 199](Business-Rules#rule-199)) once
the source has removed its record.

### Rule 201

**A manufacturer you type is kept until you clear it.** Typing a different **Manufacturer**
in an asset's edit form pins it. No integration, SNMP reading, MAC-vendor lookup or OUI
override changes a pinned manufacturer afterwards, and the asset's details page marks it
*overridden*. Clearing the field and saving releases the pin, and the asset goes back to the
manufacturer its sources report. Saving the form without changing the field pins nothing.

The pin exists for devices whose source names the wrong vendor. The usual case is a virtual
appliance found through vCenter, which reports every guest as "VMware": pin the appliance's
own vendor and that vendor's manufacturer profile applies. Only the manufacturer is pinned.
The model still follows discovery, or the profile's own model reading. What each source
reports stays visible on the asset's **Sources** tab.

### Rule 202

**A table with history keeps every named row of a device's table over time.** A manufacturer
profile can define a *table with history* widget: it names one column of an SNMP table as the
row's name, one as its state, and up to eight value columns. Once the widget is switched on for
a device, Polaris stores every row at each poll, so each row has its own state, values and
history. A load balancer's virtual servers, a PDU's outlets and a router's BGP peers are all
tables of this kind.

- A row is tracked by its **name**, so the device reordering its table does not break a row's
  history.
- The state column is read with the values the profile declares: healthy, not a problem
  (switched off on purpose), and anything else is a problem. A row whose state cannot be read
  is shown as unknown, never as healthy.
- A value column is stored as read, or as a **rate**: the change per second between two polls.
  The first poll of a row, and a poll after the device's counter restarted, have no rate.
- A value column can carry a **warning** and a **critical** level; a row at or past one is
  marked.
- A widget keeps at most the number of rows its definition allows (200 unless changed, never
  more than 500). Rows past the limit are not stored.
- History is kept as long as interface detail history
  ([Server Settings](Server-Settings) → Maintenance → retention).

**(a) What Polaris looks up about a row is your choice, and marked as Polaris's.** When the
definition names an **address column**, the widget can tick any of four lookups. None is on
until ticked. Each adds a column under a **Looked up by Polaris** heading, after the device's
own columns under **From the device**, and a line on the row's page:

- **DNS name**: the address's reverse DNS name, asked through the DNS server set in Server
  Settings. Polaris asks again when the address changes and once a day.
- **Published by**: the firewall that publishes the row, and the outside address and port
  ([rule 77](Business-Rules#rule-77)). A firewall VIP or virtual server matches on the row's
  address and, when both have one, its port. While the widget is switched on and ticks this
  lookup, the VIP is shown on its row and not on the asset's General tab.
- **Network**: the network in IP management that holds the address, by its name. Users who
  cannot read networks do not see this column.
- **Asset**: another asset in the inventory that has the same address.

An automation can alert on a row. **Table row state** fires for each row in a problem state;
a row switched off on purpose is not a problem, and a row whose state could not be read
neither raises nor clears an alert. **Table row level** fires for each row with a value at or
past its warning or critical level. Each row has its own alert, named after the row. See
[Automation Triggers](Automation-Triggers).

### Rule 203

**A device placed on a map-based Topology view takes its place as its coordinates.** When
you save a Topology view drawn on the map, each device placed on it, on any floor, gets that
spot as its latitude and longitude, and discovery no longer changes them. Firewalls keep
their own coordinates, because a firewall's position is its site's
([rule 191](Business-Rules#rule-191)). Coordinates typed on an asset's edit form always win
over a placement. Changing them on the form makes them typed; clearing both fields hands
them back to discovery. Taking a device off the map keeps its last coordinates, and a view
whose ground is an uploaded image writes none.

### Rule 204

**A FortiAP radio's channel utilization is recorded on every CPU & memory poll, shown per
radio, and can raise an alert one radio at a time.** Channel utilization is the share of
airtime the radio found its channel busy. Polaris reads it from the controlling FortiGate on
the AP's CPU & memory poll, so it needs that stream polled over **REST API** (the controller);
an AP polled over SNMP gets none. The [Wireless tab](Assets#wireless-access-points) shows each
radio's latest figure, and the **Wireless channel utilization** trigger
([Automation Triggers](Automation-Triggers)) alerts per radio, optionally on one band. A radio
that reports no figure, or is not on a channel, is shown as a dash and never counted as 0%,
so it cannot clear an alert.

**(a) A radio's utilization and connected clients are graphed over time.** Each reading also
records how many clients the radio had, and both are kept at the CPU & memory stream's
retention (detail, hourly and daily). Click a radio's name on the Wireless tab of the access
point or its FortiGate, or on the phone, to open its graphs. The threshold lines on the
utilization graph are those of the automations that would alert on that radio: a rule for
another band draws none, and a fleet-wide rule superseded by a more specific one (for
example, one scoped to the AP's model) is not drawn. A Wireless channel utilization alert's
email shows the radio's two graphs over the last hour (`{chart.radioUtil}`,
`{chart.radioClients}`) in place of the device charts. See
[Assets](Assets#wireless-access-points) and
[Automation Actions](Automation-Actions).

### Rule 205

**A spreadsheet of assets attached to the AI assistant is checked by Polaris, row by row,
against the whole inventory, never by the model.** Each row is Found, Partial match,
Ambiguous, Conflict, Not found or No identifier, judged by its hostname or DNS name, IP, MAC,
serial and asset tag together. A short name or an address an asset held before counts only
when nothing matched exactly. The assistant answers from Polaris's totals and reads rows
through its own lookups. Every worksheet of a workbook is checked as its own list. The whole
sheet downloads with each row's result added. Checking
needs read access to Assets, and the spreadsheet is private to its conversation. See
[Checking a spreadsheet of assets](AI-Assistant#checking-a-spreadsheet-of-assets).

### Rule 206

**A service is mapped only while it is monitored.** On an asset's Services tab, a service's
**Map** box stays greyed out until its **Monitor** box is ticked. Unticking Monitor on a mapped
service also removes it from the Application Map, and its collected connections go with it.
The same rule holds for the API: a request that maps a service without monitoring it is
refused. Services that were mapped but not monitored before this rule were switched to
monitored when Polaris was updated. Processes are not affected. See
[Assets](Assets).

### Rule 207

**An install with no accounts gets one administrator, and its password is handed to whoever
can read the host.** An install made by a setup script or the compose stack never runs the
[first-run wizard](First-Run-Setup), so when Polaris starts and finds no accounts at all it
creates the administrator `admin` with a long random password, and writes that password to
`initial-admin-password` in the state directory (`/opt/polaris` on a script install,
`./state` for compose), readable only on the host. The log names the file but never prints
the password. Sign in, change it, and the file is deleted at the next start. An install that
already has any account — local, SSO or LDAP — is left alone. See
[Installation](Installation#after-the-install).

**207(a) The default administrator keeps its role and cannot be deleted.** The account the
install was created with — `admin` from the step above, or the one you named in the first-run
wizard — is your local way in when single sign-on is down. Its row menu on the Users page has no
**Change Role** and no **Delete**, and the API refuses both. If you don't want it usable,
**Disable account** it from another administrator's session; you can enable it again later.
On an install that predates this rule, a local account named `admin` with the built-in admin
role is treated as the default administrator.

### Rule 208

**Shutdown, restart and power-button entries are collected whatever their severity.** Most
of what a host writes when it is shut down or restarted, or when someone presses its power
button, is informational, so the OS event log's default **Error + Critical** filter would drop
it. With **Also collect power events at any severity** ticked on the
[Agent OS Event Log](Server-Settings#retention) card (it is on by default), these entries come
through at any level:

- **Windows** (System log): Kernel-Power 41 (restarted without a clean shutdown; a held power
  button shows in its PowerButtonTimestamp) and 109 (shutdown begun), User32 1074 (who started
  a shutdown or restart, and why) and 1076, and EventLog 6005 (started), 6006 (stopped cleanly)
  and 6008 (the previous shutdown was unexpected).
- **Linux**: systemd-logind's "Power key pressed" and "System is powering down / rebooting".

Nothing else about the stream changes: it still needs the card's master switch and an asset
whose Event Log stream is set to Agent, SSH or WinRM, and the hourly cap still applies. Agents
need version 0.31.0 or later. A Linux host that loses power, or whose button is held down,
writes nothing. The entries appear on the asset's [Events tab](Assets#events).

### Rule 209

**A storage system is a host, and a cloud API's outage is not its outage.** The
[Cohesity](Integration-Cohesity) and [Pure Storage](Integration-Pure-Storage)
integrations discover storage systems only — a Cohesity cluster and each of its
nodes, each Pure array — as assets of the built-in type **Storage**, monitored
through their integration's one class card. They are polled for response time,
interfaces, storage and hardware sensors; performance, health and alert counts
are sensors in the **Other** class, found by name. A Pure array is known by its
name whether it is read from the array or through Pure1, so switching the
transport keeps the same asset, and changing it asks for the credentials again
([rule 111](#rule-111)). **When Pure1 cannot be reached, the arrays' checks are
skipped, not failed**; an array Pure1 has heard nothing from for over an hour
reads offline. An array the Pure1 array filter drops is left alone, never
decommissioned.

### Rule 210

**A table widget shows what its rows' index means, never the raw index.** A table widget on
the [Manufacturer](Assets#manufacturer) tab reads one column of an SNMP table, and the device
addresses each row by a run of numbers built from the table's index objects: a fibre channel
host-name table, for example, by a VSAN number and two WWNs. Polaris looks the index objects
up in the widget's MIB (and in the other MIBs it has, for objects and types the MIB borrows)
and shows each as its own column, under its MIB name, in its own form: a number, an
enumerated name, an IP address, text, or a MAC address or WWN in colon hex. Hover a row for
the raw index. If the MIBs do not describe the index, or a row does not fit it, the card shows
the index as before.
### Rule 212

**Polaris remembers each browser a user signs in from.** The first time an account signs in
from a browser, Polaris gives that browser a long-lived cookie and records it, named from the
browser and system ("Safari on iPhone"). The [Users](Users-Roles-and-Permissions#browsers) page
shows how many browsers each account has and how many are signed in; **Browsers** in a user's
row menu lists them. **Sign out** ends that browser's sessions, so it must sign in again;
**Remove browser** also forgets it, so its next sign-in counts as new. Users manage their own
browsers from **My browsers** in the account menu. The browser you are using can't be signed
out or removed from the list. A new browser records an `auth.device.new` event; the automation
wizard's **Start from a common event → User signs in from a new device** fires on it, but not
for an account's very first browser. Clearing cookies or using a private window counts as a new
browser. A browser update does not.

**Registered browsers only (optional).** With **Require Browser Registration** on (Users ›
**Settings** › **Browser Registration**, administrators only), signing in is not enough: a
person sees nothing and can do nothing until the browser they are on is registered to their
account. On a new browser they get one screen, **Register this browser**, where they ask for
registration (an approver approves it from that user's **Browsers** on the Users page, where a
flashing yellow dot marks the user, and Users in the navigation bar), enter a one-time
enrollment code an approver issued them, or, when **Self-Registration** is on, have a code
emailed to their own address. **Auto-Registration** can register a browser by itself when it
signs in from an internal address: private ranges, the networks in IP management (all, or
those a *Which networks?* condition picks), or typed CIDRs, addresses and ranges. A pending, rejected,
removed or expired browser is refused the same way. Removing a browser signs it out at once.
A browser's registration renews itself while it is used; one not seen for 30 days (adjustable)
expires, stays listed greyed, and must register again. Each person may have 5 registered
browsers (adjustable); at the limit, approving a new one de-registers one they choose. The gate
needs Polaris to be reached over HTTPS. Turning it on is refused unless your own browser and at
least one approver's are registered. A setting in the server's `.env` wins over the tab and is
shown there with its value, locked; removing the line puts that setting back to its default
(the gate: off). See [Registered browsers](Users-Roles-and-Permissions#registered-browsers).

**Who approves, and the emails.** The approvers are a list set on the same tab:
administrators (which can be turned off), chosen roles, users carrying chosen tags, and named
people; it is not part of a role's permissions. While Self-Registration is on the list is
headed **Notify**. Everyone on it can approve, reject and remove browsers and issue enrollment
codes, sees the yellow dots, and is emailed when a browser is waiting, registered (by any
route), or when someone changes browser registration to let more in. The person registering always gets
their own emails: waiting, registered, not approved, their emailed code, and a notice when one
of their browsers is de-registered to make room. The **Review request** button opens an
approval page, which works on a phone; nothing is approved until the reader presses Approve.
The list cannot be saved unless at least one person on it has an email address.

**Approving their own browsers.** By default an approver cannot approve their own browser,
from the registration screen or from another browser, nor issue themselves an enrollment code:
someone else on the list must. The tab can allow it for administrators or for any approver;
then the registration screen offers **Approve this browser**, every other approver is emailed,
and a warning is written to Events. Allowing it to more people is emailed to every approver.

### Rule 213

**A device's own interface MAC is the device, not a new endpoint.** When Polaris polls a switch
(or any device) and reads its interfaces, it keeps a run of sequential port MACs as one range on
the asset. If the FortiGate later sees one of those ports as a DHCP client or a detected device,
discovery recognises it as that device talking to its gate: it no longer creates a separate
"other" asset for the port, and it changes nothing on the device. Assets already created that way
are merged into the device by the 30-minute duplicate clean-up, which records an
`asset.duplicate_merged` event; the port's MAC stays on the device, so a DHCP reservation for it
keeps pointing at the device. Shared virtual-router MACs (VRRP, HSRP, GLBP) and a MAC that two
devices both report are never used this way. See [Conflict Resolution](Conflict-Resolution) and
[Discovery](Discovery).

### Rule 214

**A first-time sign-in with no group mapping gets no access.** When someone signs in for the
first time through SSO (Azure SAML or OIDC), LDAP or Entra App Proxy, and none of their groups
matches a group mapping, Polaris creates their account on the built-in **`restricted`** role
and flags it for role review. (Before this rule it used `readonly`.) `restricted` can do nothing:
every permission is *none*, including permissions added in later versions. It cannot be edited,
renamed or deleted, and no custom role may take its name. The account's dashboard, and the phone
app, tell them they have restricted access and to contact their Polaris administrator. An
administrator then gives them a real role on the **Users** page. An existing user whose groups
match nothing keeps the role they already have, and a group mapping still decides the role of a
new user it matches. See [Users, roles and permissions](Users-Roles-and-Permissions).

### Rule 215

**A FortiGate's VIPs and virtual servers are kept as the gate configured them.** Each
discovery run reads every VIP and virtual server from FortiManager or the FortiGate (the
same fields either way: addresses and ranges, interface, protocol, ports, comment, the
real-server pool) and stores them per gate. A gate whose VIP read failed keeps what it had.
Adding or removing one writes an event on the gate. The asset's **Translations** tab, and
the phone's **Translations** page, list them beside two lookups Polaris makes for each
mapped address: the device in the inventory there, and, for someone allowed to read
networks, the IP-management network that holds it. An address no network holds reads
**Not in IP management**. The tab and page appear only on a FortiGate that has some. See
[Assets](Assets#translations-fortigate-firewalls).

### Rule 216

**Each account picks its own theme, and the server sets the default.** The account menu's
**Themes** entry (or a click on the theme name in the navigation bar) opens a dialog with
three sets: **Default** (a plain Dark or Light theme), **Erdtree** (the morning / noon /
nightfall themes and the moving band) and **Custom** (a Dark or Light base with your own five
background colours). Each pick shows at once; **Cancel** puts back what you had, and only
**Save** keeps it. The choice is saved to your account, so the phone shows the same theme.
An account that has never chosen uses the default an administrator sets in
[Server Settings → Customization](Server-Settings#customization). See
[Navigation and Account](Navigation-and-Account).

### Rule 218

**A table with history can reserve its rows' addresses, and who already holds an
address decides what happens.** A manufacturer profile's table widget with an
address column can tick **Reserve each row's address** (off until ticked). Each
address a row reports is then reserved in the most specific network that holds it,
named after the row's DNS name, else the row's name. Several rows on one address,
such as an HA pair, share one reservation. If the address is already held:

- a DNS-resolved or observed record is replaced;
- a firewall VIP, or a manual reservation that already names the virtual server,
  keeps its own fields and is marked as the virtual server's;
- a manual reservation or a DHCP reservation or lease raises an **Address in use**
  card. Accept releases that reservation the normal way, removing it from the
  FortiGate when it was pushed there, and reserves the address for the virtual
  server. Reject keeps it, and the card is not raised again;
- another device's own address (an interface, a managed switch or AP, a FortiGate,
  another IPAM) raises a card that only explains, with **Dismiss**: fix the address
  on the device.

The reservation is released when no row reports the address any more, or when the
box is unticked. While the load balancer itself is not answering, nothing is
released. A virtual server's reservation is never pushed to a FortiGate and cannot
be edited or released by hand. See [IPAM](IPAM#virtual-server-reservations) and
[Conflict resolution](Conflict-Resolution#address-in-use).

### Rule 220

**A role is for people or for API tokens, never both.** A role that any user
holds, or that a group mapping hands out at sign-in, cannot be bound to an API
token. A role a live API token is bound to cannot be given to a user or named by
a group mapping. Each refusal is a `409` that names the way out: **Clone** the
role and use the copy. A revoked token no longer counts. Without this rule, a
permission change made for a script would also change what everyone holding the
role can do, and the reverse.

Roles that were already shared when the rule arrived keep working. The Roles
table names them above the list, and no new person or token can be added to
them. That includes the built-in `admin` role: while a live token is bound to
it, no other account can be made `admin`. To separate a shared role, clone it,
mint the tokens again on the copy, update the callers, then revoke the old
tokens. See [Users, Roles and Permissions](Users-Roles-and-Permissions#api-tokens).

### Rule 221

**A firmware upgrade that failed or could not be verified is checked again every
day until the device runs the target version.** Once a day Polaris compares the
version the device reports with the version the upgrade aimed for. If they
match, the upgrade is marked succeeded. Polaris stops checking when a later
upgrade has been run on the device, or when the device's primary image in the
Repository is no longer the target version (higher or lower). Every check
writes a line in the upgrade's log, so **View log** shows when it was checked
and what the device reported. A row still being checked says "re-checked daily"
in the Recent Upgrades table. Right-click a row and choose **Add notes** to add
a note about the upgrade to the device's own Notes (asset details → General),
under a line naming the upgrade, you and the time. See
[Server Settings](Server-Settings#recent-upgrades).

### Rule 222

**A renewed HTTPS certificate reaches the agents as a pin first, then goes live at a fixed time.**
Two settings, both counted in days before the live certificate expires, control the timing.

- **Renewal Threshold** (default 14): a new certificate is expected by this point.
- **Rollover Threshold** (default 7): the new certificate goes live at this point.

The days between the two thresholds are the agents' window. Each agent picks up the new
certificate's pin while the old certificate still serves. The rollover never happens early, even
when every agent already has the pin. A load balancer in front of Polaris binds the certificate
on its own schedule, and a fixed time gives an agent that is offline today the whole window to
come back. The old pin is retired when the old certificate expires. An agent that was offline for
the whole change cannot connect afterwards and must be reinstalled. Changing the Rollover
Threshold also moves a change already waiting to go live.

The certificate comes from one of two sources:

- **A watched folder** that another system fills, such as a load balancer that renews the
  certificate itself, or your PKI's automation. Polaris reads a `cert.pem` and `key.pem` pair. A
  pair that does not cover every name the live certificate serves is set aside, not used. A
  `status.json` beside the files tells the delivering script how the change is going.
- **An ACME certificate authority**, such as Let's Encrypt or any ACME server. Polaris proves it
  owns the names over HTTP-01 or DNS-01.
  - A DNS host with no API, such as Namecheap, can delegate only the challenge record with a CNAME
    to a zone Polaris can write to.
  - A failed attempt is a warning Event and is retried with a growing delay, up to every 12 hours.

The certificate and its key are kept, encrypted, in the database. Every web node of an HA pair
installs the same certificate.

Uploading a certificate by hand turns automatic renewal off. Polaris asks first, so that the next
renewal cannot silently replace your certificate. See
[Server Settings](Server-Settings#automatic-renewal).

### Rule 219

**Raw monitoring data is stored in one-day pieces and compressed once it is a day
old.** Polaris keeps its monitoring history in TimescaleDB tables cut into time
chunks. Every table of raw samples (response time and packet loss, CPU and memory,
sensors, interfaces, storage, IPsec, SD-WAN, path checks, processes, logs and the
rest) uses one-day chunks. A chunk is compressed once its day has been over for a
day, typically to a tenth of its size or less. Interfaces, storage and IPsec wait
two days. The hourly and daily summaries keep one-week chunks and are compressed
after seven days, never sooner than three, because Polaris still rewrites their
last few days.

Before this rule, most raw tables used one-week chunks and were deleted at seven
days, the same moment they became old enough to compress. Nothing was ever
compressed, and a table could hold up to two weeks of uncompressed data. A busy
install's response-time table reached 35 GB that way. After an update, chunks that
already exist keep their old size, so the saving arrives over the following week.

`TIMESCALE_COMPRESS_AFTER_DAYS` overrides the window for every table, within those
floors. `0` turns compression off. The steady-state projection behind the
[Server Settings](Server-Settings) Maintenance tab's capacity warnings takes
compression into account once a table has compressed its first chunk.

### Rule 217

**An install may require every reboot and firmware upgrade to email someone, and name
who always hears.** The Assets page **Settings → Reboots & Firmware Upgrades**
section (an administrator's setting) has a switch and an optional **Always notify**
To / Cc / Bcc list. While the switch is on, a reboot or upgrade started now must email
someone (the dialogs lock **Email notifications** on and show the list in the To / Cc /
Bcc boxes as grey pills that cannot be removed — the operator adds around them; over the
API, no recipients means the list's, or a refusal), and a reboot an automation books sends its scheduled and
started emails too. The list is added to every reboot and firmware upgrade email,
worked out when each one is sent, each address once; a group upgrade's summary
goes to it as well. The list's **Delivery** picks the email channel it is sent
through: on the same channel as the operator's email it is added to that
message, on a different one it gets its own copy. A settings read that fails
counts as off, so it never stops a reboot. See
[Assets](Assets#reboots--firmware-upgrades).

### Rule 223

**A workload's state and its container's update flag are what its host platform last
said, and a platform that could not say gives no reading.** Two automation fields,
**Workload state (VM / container)** and **Container update available**, read what the
Unraid, TrueNAS SCALE or Proxmox VE discovery run last stored for a VM or container. A
device that is not a workload, or a platform that could not answer (Proxmox never
reports updates), gives no reading, so a rule over all assets is true only of
workloads that said so. Both are refreshed by discovery, so a *Sustained for (polls)*
hold counts discovery runs. See
[Automation Triggers](Automation-Triggers#workloadstate--containerupdateavailable--what-the-host-platform-says).

### Rule 224

**An Arc onboarding run may install the agent, and only on a machine whose script
finished with exit 0, over the managed SSH key.** When **Install the Polaris Agent once
onboarding succeeds** is ticked in the Arc machine picker (it needs **Agent Deploy**
Read-Write), Polaris follows each machine's run command. It installs the agent over SSH
with the deployment key for that machine's platform once the script succeeds, using the
same rules as **Deploy Agent** on the Assets page. A failed, timed-out, canceled or
non-zero script is never installed on. A server that cannot install says so before
anything runs. The follow-up runs in Polaris, not in the dialog, and does not survive a
restart. See
[Integration: Azure Arc](Integration-Azure-Arc#installing-the-agent-after-onboarding).

### Rule 225

**A switch port's PoE is reset only through its controlling FortiGate, on that gate
integration's own opt-in.** **Reset PoE** cuts power for a moment to one PoE port of a
FortiSwitch that a FortiGate manages, so the device on it restarts. It is sent through
that FortiGate with its FortiManager or FortiGate integration's API token, and only when
that integration has **Allow PoE resets** ticked (off by default, on both integration
types). A stored credential's **Allow reboots** does not allow it, and a switch no
FortiGate manages is refused. It needs Read-Write on Assets for the switch, and is
refused while a firmware upgrade or reboot is running on it. Every reset is recorded as
an Event on the switch. See [Integration: Fortinet](Integration-Fortinet#allow-poe-resets)
and [Assets](Assets#reset-poe-on-a-switch-port).

### Rule 226

**An SD-WAN member is out of SLA when a reading is above its health check's own target, and
that is alertable per health check and member.** The **SD-WAN SLA status** condition reads
*in-sla*, *out-of-sla* or *down* for one member of one health check, from the newest poll.
*Out-of-sla* means the health check has the member alive but its latency, jitter or packet
loss is above the target set on that health check on the FortiGate (a metric with no target
never counts). *Down* means the health check calls the member dead. It is the same test the
SD-WAN tab's yellow uses, so an alert fires on exactly what the tab shows yellow. See
[Automation triggers](Automation-Triggers#sd-wan).
