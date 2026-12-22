# Events

The audit log. **Every audit-worthy action writes an Event** — creates, updates,
deletes, discovery results, alert lifecycle, login outcomes, agent activity,
script runs.

![The Events page: a filterable, time-ordered audit log of configuration changes and discovery activity.](https://raw.githubusercontent.com/rogers-group-inc/polaris/main/docs/img/screenshots/desktop-noon-events.png)

Gated by `events`. The page has two tabs: **Events** (the log, below) and
**Calendar** — maintenance windows, reboots and firmware upgrades, booked and past
(see [Calendar](#calendar)).

---

## The list

| Column | |
|---|---|
| **Timestamp** | |
| **Level** | `info` · `warning` · `error` |
| **Action** | a dotted verb — `reservation.created`, `asset.firmware.changed`, `monitor.status_changed`. On an edit that recorded what changed, the verb is a link: click it (or double-click the row) for the field-by-field **Before** / **After** of the change |
| **Resource** | the entity type |
| **Resource Name** | for an alert row, the automation |
| **Device** | the device the event is about, by its current hostname — on an alert's fire, clear or email row too, where Resource Name is the automation. Click it to open the device; right-click it for the same menu the device has on the [Assets](Assets) list. Filterable by hostname or IP; not sortable |
| **Message** | |
| **User** | the actor |

Sortable (all but Device), inline-filterable, resizable, with saved layouts like every other list
page. **User** sizes itself to its longest name, and **Message** fills the rest of the row;
drag the line between them to make Message narrower and User wider. **Export** downloads PDF or CSV of the current page, all filtered results,
or the entire event log; **Export** (download icon), **Alerts**, **Settings** (gear icon), the **All Tags** / **My Tags** drop-down, **Refresh** (circular-arrows icon), **Clear Filters** and the page size (**15 / page** …)
sit on the tab row, and the page buttons are below the page card. The **Calendar**
tab's month and week views fill the card. In a CSV, a cell that begins with `=`, `+`, `-` or `@` (a hostname or
message that a device chose) is written with a leading apostrophe so a spreadsheet
reads it as text, not a formula ([rule 109](Business-Rules#rule-109)).

The **All Tags** / **My Tags** drop-down chooses whose events the log shows.
**My Tags** keeps the events about a device, or filed on a network, that carries
one of the tags on your account — region or other, whatever your access level;
what you created or did yourself does not count. With no tags on your account,
**My Tags** is empty and says so. The choice is remembered in this browser,
**Clear Filters** leaves it, and **Export → All filtered results** follows it
([rule 141](Business-Rules#rule-141)).

### Actors

| Actor | Means |
|---|---|
| a username | a person, via the UI |
| `api:<token name>` | a bearer token |
| `system:<what>` | Polaris itself — `system:dns-resolved`, `system:maintenance`, `system:automation`, `system:upstream-chain` (dependency suppression), `system:auto-resolved` |

The `system:` prefix is worth knowing: it tells you a change was made by a rule
rather than by a person, and which rule.

### One device's events

An asset's **Events** tab (open the asset from [Assets](Assets)) shows every
event *about* that device, not only the ones filed under it: its own monitoring,
discovery and change events, **and its alerts** — an automation firing
(`notification.triggered`), escalating, gaining or losing a port, and clearing
(`notification.auto_cleared`). Those alert rows show **Resource**
`notification` with the automation's name beside it. A device whose alert keeps
firing and clearing shows each round there. Every alert **email** that goes out
adds a `notification.email_sent` row naming the device, the automation and its
To and Cc recipients (Bcc is only counted) — see [rule 106](Business-Rules#rule-106). An edit's Action links to what changed, as on the Events page.

Every automation writes its *fired* event, its escalations and its clear — there is
nothing to switch on ([rule 146](Business-Rules#rule-146)). An automation triggered by
events is the exception for the fired event only: the event that set it off is the record. Acknowledging or clearing alerts by hand is one
event for the whole selection, so it appears here on the Events page but not on
each device's tab.

---

## Calendar

The **Calendar** tab puts every operation Polaris runs on a schedule on one
calendar, booked and past, so it answers both "what runs tonight?" and "what ran
last Tuesday?":

| Kind | What appears |
|---|---|
| **Maintenance** | every [maintenance window](Maintenance-Windows)'s occurrences, planned and ad-hoc |
| **Reboots** | every [booked reboot](Assets#reboot) and every reboot that ran, whether started now or from a booking |
| **Firmware** | every [booked firmware upgrade](Assets#firmware) and every upgrade that ran |

A link ending in `#calendar` (`/events.html#calendar`) opens the page on this
tab; the Maintenance dialog's **Schedules** tab links here. The **Export** menu
belongs to the log and is hidden on this tab.

### Views

**Month**, **Week**, **Day** and **List**, with **‹ ›** to step by the view's unit
and **Today** to come back. Your choice of view is remembered in this browser.

- **Month** — a window a day or longer is one bar across the week; anything
  shorter is a chip on the day it starts. A busy day folds behind **+N more**.
- **Week** / **Day** — an hour-by-hour grid, with a line at the current time
  and items placed at their times; overlapping items sit side by side.
- **List** — every item grouped by the day it starts, with windows already
  running when the month opens listed first.

### Reading an item

A booking that has not run yet is drawn as a **point** at its booked time. Once
it runs it spans from start to finish, so a long firmware flash reads as long.
A booking that ran is **one** item carrying what happened to its run.

The **left edge** says what kind of item it is; the **fill** says how it went:

| Fill | Status |
|---|---|
| dashed outline | booked, not yet run |
| green | succeeded |
| red | failed, missed or refused |
| amber | unverified — the device answered, but nothing proved it rebooted |
| struck through | cancelled (a disabled maintenance schedule is struck through the same way) |

Hover an item for its device, time, status, who booked or started it — a
username, or the automation that booked it — and any error. The legend under the
calendar names each colour.

### Showing and hiding kinds

**Maintenance**, **Reboots** and **Firmware** checkboxes above the calendar
show or hide each kind; the choice is remembered in this browser. A kind
appears only when your role can read it on its own page:

| Kind | Also needs |
|---|---|
| Maintenance | `maintenanceManagement` Read |
| Reboots, Firmware | `assets` Read |

A kind your role cannot read is not offered at all, so when a kind's checkbox is
shown and ticked, no items of that kind means none are scheduled — not that you
may not see them. With none of the three keys, no checkbox is shown and the
calendar stays empty.

### All Tags or My Tags

The **All Tags** / **My Tags** drop-down beside the view buttons chooses whose
items the calendar shows. **My Tags** keeps the reboots and firmware upgrades of
a device that carries one of the tags on your account, and the maintenance
windows that cover such a device — by naming it, or by a filter it matches now.
A path-check window covers no device, so it is never in **My Tags**. With no
tags on your account, **My Tags** is empty and the note under the calendar says
so. The choice is remembered in this
browser ([rule 141](Business-Rules#rule-141)).

### Clicking

| Click | Opens |
|---|---|
| a maintenance window | the Maintenance dialog on that schedule |
| a reboot or firmware item | the device's details on its **System** tab. A booking still pending opens the **Reboot** or firmware dialog to move its time, change who is told, or cancel it (with `assets` Read-Write); a run opens its log |
| an empty day, or an hour in Week / Day | the Maintenance dialog with a new one-time window prefilled on that day — that hour, or 20:00 (now, for today) — for two hours. Nothing is saved until you name it, choose its devices and click **Save**. Offered only with `maintenanceManagement` Read-Write; without it, empty days are not clickable |

A booking changed or cancelled from the dialog a click opened shows on the
calendar straight away.

### Times

Every time on the calendar is the **Polaris server's local time** — the clock
the schedulers run on — whatever time zone your browser is in, so an item is
always on the day it will actually run.

A range holding more than 2000 reboots or 2000 firmware upgrades shows the first
2000 of each and says **"Too many items to show them all here — some are
omitted."**; step to a shorter view (Week or Day) to see the rest.

---

## Alerts: conflicts, push queue and stale reservations

The **Alerts** button opens one slide-over holding everything that needs an
operator on this page. A selector at its top picks the view, and each entry
shows how many items it holds, for example *Push queue (2)*:

| View | Holds |
|---|---|
| **Conflicts** | the discovery conflict queue; its count is the pending conflicts. A second selector beside it switches between **Pending**, **Accepted**, **Rejected** and **All**, and a third between **All conflicts** and **My conflicts** (those naming a device that carries one of your tags). That choice is kept on your account, and the count here, the Alerts badge and the sidebar's Events dot follow it. See [Conflict resolution](Conflict-Resolution). Offered only to a role holding `discoveryConflicts` at Read |
| **Push queue** | reservations Polaris still owes a FortiGate: ones being retried, and ones that failed for good (shown red, with the gate's error, **Retry** and **Free**) |
| **Stale reservations** / **Ignored stale** | DHCP reservations whose client has not been seen in the configured number of days |

**The panel opens on the view that has something in it**, most urgent first:
pending conflicts, then failed pushes, then stale reservations, then pushes
still being retried. When all of them are empty it opens on the view you used
last.

**Refresh** (circular-arrows icon, beside the panel's close button) checks the
alerts again, then re-reads every count and the view you are on, without moving
you to another view. Opening the panel does the same check. What "checks again"
means depends on the view:

- **Conflicts** — the duplicate-IP, duplicate-reservation and serial checks run
  there and then, instead of waiting for their next scheduled pass (every 10 to
  30 minutes). A conflict whose cause you have already fixed closes as
  auto-resolved, and a message says how many closed. Conflicts that only a
  discovery run can settle, such as a hostname or MAC that disagrees with a
  manual record or a replaced FortiGate, stay until the next discovery.
- **Stale reservations** — already worked out fresh every time the list is read,
  from the newest lease, ARP entry or device sighting Polaris holds. A device
  that has come back drops off once discovery has seen it.
- **Push queue** — Polaris retries queued pushes every minute on its own; use a
  row's **Retry** to try one now.

The button's count badge adds up all of them. It is **red** when there is a
pending conflict or a failed push, the two things drawn red inside the panel,
and **yellow** when there are only stale reservations or pushes being retried.
The sidebar's Events dot follows the same rule.

The panel is **drag-resizable from its left edge** and remembers the width per
browser, like the other detail panels. The duplicate-IP conflict card is the
widest thing in it — six columns, two of them holding the new-address field and
the merge button — so widen the panel if that card scrolls sideways.

The **Conflict Queue** dashboard widget shows the same thing — every pending
conflict, to anyone whose role holds `discoveryConflicts` at Read, and nothing to
anyone whose role does not. If it looks empty and you expected rows, check that
grant before assuming there are none.

---

## Retention and archival

**Events older than 7 days are pruned** by default
([rule 8](Business-Rules#rule-8)). All three settings live behind the Events page's
own **Settings** button (the **Event Settings** modal; the button is shown only
to the built-in **admin** role), not under Server Settings — [Server Settings → Retention](Server-Settings#retention) is sample
retention. Reading the retention needs `events:read`; changing any of the three
needs `events:write`.

| Tab | Holds |
|---|---|
| **Archive Export** | copy events off-host over **SCP** or **SFTP**: host, port, username, password or SSH key path, remote path |
| **Syslog** | forward events over **UDP**, **TCP** or **TLS** (CA, client certificate and key paths): host, port, facility, minimum severity, and message format — **RFC 5424** (default) or **RFC 3164** |
| **Retention** | **Retention Period (days)**, default 7, and **Minimum Event Level to Retain** — *Info* (store everything, the default), *Warning* or *Error*, which drop the lower levels permanently. Also **Alert History (days)**, default 365: how long an alert is kept after it has **cleared** (see below) |

**Alert History** is about alerts, not events, but it is the same kind of
setting so it sits on the same tab. An alert that has cleared is deleted that
many days after it cleared, along with its delivery records; an alert that is
still open is never deleted, however old it is. Enter `0` to keep alert history
forever, or 30 to 3650 days. Polaris deletes a backlog in slices over several
nightly runs, so the first run after an upgrade does not remove years of history
at once, and writes an Event each time it deletes alerts
([rule 158](Business-Rules#rule-158)).

Archive Export and Syslog each have a **Test Connection** button. Archive Export
refuses a host that is not a hostname or IP address, a username with anything
beyond letters, digits, `.`, `_` and `-` (and a leading hyphen), and a port outside
1–65535, because those values are passed to `ssh`, `sftp` and `scp`
([rule 107](Business-Rules#rule-107)).

**Syslog forwarding** sends each event as it is recorded, if it is at or above the
**Minimum Severity** ([rule 187](Business-Rules#rule-187)). RFC 5424 messages carry the event's
action, level, resource and actor as structured data (`[polaris@32473 …]`), so your collector
can index them; RFC 3164 messages read `polaris[pid]: <action>: <message>`. Over TCP and TLS,
RFC 5424 messages are octet-counted and RFC 3164 messages end with a newline. TLS always checks
the server's certificate: against the **CA Certificate Path** when you give one, or else the
system's trusted authorities plus those uploaded under
[Server Settings → Trusted Certificate Authorities](Server-Settings#trusted-certificate-authorities).
The **Test Connection** button sends a test message in exactly the format and framing events use.
If the server cannot be reached, Polaris keeps trying in the background and notes it in its own
log; your events are still recorded as usual. A change to these settings reaches every Polaris
process within about 30 seconds.

> **Anything archived leaves the host.** That is why several rules are careful
> about what reaches an Event in the first place — most visibly, directory sync
> writes **counts only**, never names ([rule 35e](Business-Rules#rule-35)), and
> address-book search query strings are never written at all.

---

## Events you will want to know about

### Discovery

| Action | Level | Means |
|---|---|---|
| `integration.discover.error` | error | the run failed |
| `integration.discover.devices_unread` | **warning** | devices the run **could not read** — named individually ([rule 53](Business-Rules#rule-53)) |
| `discover.device.complete` | info | retracts an earlier error for that device |
| `discovery.hostname_adopt_refused` | **warning** | a DHCP lease or detected device used the hostname of a monitored asset (or one with stored credentials) from a MAC that asset does not have. Polaris recorded the MAC as unverified and did **not** move the asset's address — otherwise it would have polled the newcomer with the asset's credentials ([rule 91](Business-Rules#rule-91)) |
| `integration.coords.push_failed` | warning | coordinate write-back failed; the asset writes still landed |
| `asset.location.geocode_failed` | warning | a firewall's SNMP location (or address metavariable) could not be turned into map coordinates — no geocoder recognised it, a geocoder was unreachable, or geocoding is off — so the pin kept its other coordinates. Filed on the asset, so its **Events** tab shows it; repeated at most once a week for the same address and reason |

### Monitoring

| Action | Means |
|---|---|
| `monitor.status_changed` | the device went **Down**, or came back **Up** after being down. A missed poll (the pill reading *Missed*) and the answer after it are not events — they show on the response-time chart and count toward the down automation's missed-poll limit. One miss while a device climbs back out of an outage does not write a second *Down*. Not written for entering or leaving `passive` — that is a configuration edge, not a state change |
| `monitor.dependency_suppressed` / `_resumed` | a subtree went behind a dark parent, or came back |
| `monitor.down_detection_absent` | **one-shot** — the fleet has **no down automation at all**, so nothing is being judged |
| `monitor.interface_up` | a **monitored** (pinned) interface came up. The message names the speed and duplex it negotiated — *Interface port5 (Uplink) on SW-1 came up — 1 Gbps, full duplex* — and says *unknown* for either one the source does not report. Filed on the asset, so its **Events** tab shows it |
| `monitor.interface_down` | a monitored interface went down: `warning`, or `info` with *(administratively down)* when the port was shut. Only a port that was seen up first produces one — the first reading after Polaris starts records where each link is and writes nothing |

### Asset change

The `asset.*.changed` family: `asset.firmware.changed`,
`asset.switch_port.changed`, `asset.wireless_ap.changed`,
`asset.gateway_firewall.changed`, `asset.fortilink.changed`, `asset.ha.standby_down` / `_restored`,
`asset.mac.adopted`, `asset.ip_override.released`.

A roam (`asset.wireless_ap.changed`) is written only while an automation uses
the **Wireless AP changed** trigger; otherwise wireless clients moving between
APs would fill this log. The device's current AP still shows on the asset.

### Path checks

`path_check.path_changed` — a host's traceroute for a
[path check](Path-Monitor) took a different set of hops from its
previous one. Written against the **host** (so an automation's device filter
applies to it), at most once every 10 minutes per host and check; the details
list the old and new hops. `path_check.tls_cert_changed` — the TLS
certificate an HTTPS check sees from a host has a different expiry from the
last one it saw: *info* when the expiry moved later (renewed), *warning* when
it moved earlier. Written against the host like a path change, with the same
10-minute floor; the details carry `direction` (`later` / `earlier`),
`shiftDays`, both expiry dates and both issuers. `path_check.created` / `.updated` /
`.enabled` / `.disabled` / `.deleted` audit edits to a check (a target change is
written at warning level), `path_check.agent_over_cap` names a host
that matches more than 20 enabled checks, and `path_check.source_removed`
(info, on the asset) lists the checks a decommissioned host was taken off.

> These are diffed against a **run baseline**, not emitted at each write. Two
> sequences legitimately ping-pong *within* one discovery run — a coarse cached
> OS version replaced by the projected one, and two spellings of the same switch
> port — and emitting inline would report both halves as changes **every run,
> forever**. Diffing against the cycle boundary nets them to zero, so a steady
> fleet produces an empty batch.

### Alerting

`notification.triggered` is written on every fire of every automation
([rule 146](Business-Rules#rule-146)); there is no setting for it. Event- and
change-triggered automations are carved out — one that wrote an Event would feed
its own trigger. `notification.escalated` is written once per alert each time a
new escalation tier first sends (`details.kind: "tier"`), and
`notification.auto_cleared` / `notification.cleared` when it ends.

`notification.email_sent` records each alert email that was delivered, on the
device it is about, and names that device in its message so the row reads on
the Events page too. It never triggers or clears an automation, even one whose
pattern is `*` or `notification.*`.

`notification.superseded` records an alert cleared by a carve-out, a
device-down supersession (a response-time, packet-loss or polls-failing alert on
a device that went `down`) or a saturated reading.

### Security and audit

| Action | Level | |
|---|---|---|
| `auth.login.blocked_source` | | login refused by the source-IP restriction |
| `user.password_changed` | info | **self-service** — the caller proved the current password |
| `user.password_reset` | **warning** | **admin-side** — that proof could not be made |
| `api_token.admin_equivalent` | warning | a token was bound to an admin-equivalent role |
| a group mapping to an admin role | warning | IdP group membership is now a path to Polaris admin |
| `automation_script.created` | **warning** | |
| `automation_script.updated` | **warning** when the body changed, else info | a body change carries the **old and new sha256** |
| `automation_script.deleted` | **warning** | |
| `automation.script.run` | | one execution |
| `automation.script.email_sent` | info | a running script emailed through its action's channel — recipients, subject and attachment names ([rule 190](Business-Rules#rule-190)) |
| `automation.script.email_failed` | **warning** | the channel could not send a script's email; the details carry the error |
| `ssh.host_key.mismatch` | | a host key **changed** and the connection was refused |
| `tls.cert.mismatch` | **warning** | a server's TLS certificate **changed** and the connection was refused before any credential was sent — written once per new certificate ([rule 113](Business-Rules#rule-113)) |
| `tls.cert.trusted` | **warning** | an administrator trusted a server's new certificate in place of the pinned one |
| `tls.cert.repinned` | info | a device's new certificate was pinned automatically after a firmware upgrade Polaris ran |
| `ssh.host_key.deleted` / `tls.cert.deleted` | **warning** | a pin was deleted, so the next connection trusts whatever answers |
| `event_archive.export_failed` | **warning** | the archive export failed, so old events were **not** pruned that hour |
| `event_archive.host_key_forgotten` | **warning** | the archive server's pinned host key was forgotten |
| `role.grant_review_needed` | **warning** | a custom role holds Read-Write on a permission that a past update made stronger; review it ([rule 114](Business-Rules#rule-114)) |
| `role.grant_reviewed` | info | an administrator confirmed a flagged role's grants are intended |
| `regex.pattern_unusable` | **warning** | a stored pattern uses lookahead, lookbehind or a backreference, so it is skipped until rewritten ([rule 116](Business-Rules#rule-116)) |
| `logflagrule.pattern_unusable` | **warning** | the same, for a log-flag rule |
| `integration.query` | info | a query run from the Unraid Query API window; the event holds the query text ([rule 117](Business-Rules#rule-117)) |
| `agent.upgrade_skipped` | | a host the fan-out could not upgrade |
| `agent.upgrade_deferred` | info | a host the fan-out did not try because monitoring shows it down; retried by the next fan-out |
| `asset.pins.bulk_updated` | | one mass-pin apply |
| `credential.used` | info | a person aimed a stored credential they own (or hold Credentials Full RW for) at an asset, a Discovery's targets, a path check, a firmware binding or a flash |
| `credential.borrowed` | **warning** | the same, with a credential the person does **not** own and no Credentials Full RW — the row names the owner and the destination ([rule 112](Business-Rules#rule-112)) |

The two password Events being **different actions at different levels** is
deliberate: the self-service change proves knowledge of the current password and
the admin reset cannot, so they are not the same act.

---

## Events drive automations

An **event** trigger fires when a matching Event is written, filtered by action
pattern, minimum level and resource type. A **change** trigger is sugar over the
change Events — the `change.*` family (LLDP neighbours, processes, SD-WAN
failover, MCLAG, wireless stations), written only while some automation
subscribes to them, and the always-written `asset.*.changed` family.

Both are device-scoped ([rule 46](Business-Rules#rule-46)), and both are
**exempt from carve-out precedence** — they neither carve out nor are carved
out.

Twelve event automations ship seeded, unconstrained. An event automation clears
on its **counterpart Event** rather than on a timer:
`agent.disconnected` → `agent.connected`, scoped to the same subject.
