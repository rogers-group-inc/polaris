# Automation actions and recipients

What happens when the automation fires, and who hears
about it.

Step 5 of the wizard, laid out as a stack of cards: the **In-app Alert** every
fire creates, the two rows that describe that alert (**Require Acknowledgement**
and, on a down automation, **Dependency-Down Bypass**), then per severity the
**Trigger Action** list with its **+ Escalation Action** chain, and last the
**Reset Action** list. The two rows sit above the action list because they are
facts about the alert being raised rather than about what is sent, and they stay
visible when a severity's actions are folded away.

---

## The in-app alert is not an action

The step is led by a mandatory card, **In-app Alert**: every fire creates an
in-app alert on the Alerts tab. It cannot be removed, because every delivery row hangs off the
alert's id, as do the escalation sweep, acknowledge, clear and the rule state
machine.

The card hosts the **alert / event message template** and nothing else.

Under the template, an **Example** line shows the alert as the Alerts tab
would show it for one of the devices you selected — Polaris picks one at
random. Pick another from the drop-down beside it, or press **Random**. The
example follows your typing, and uses the device's current reading as
`{value}` (it shows `n/a` when the device has no reading for the trigger).

A template is your own text, so it can name units the trigger no longer
measures. Change an automation's condition to something else, such as the
baseline disk-usage automation moved from *Storage used* to *Days until
storage full*, and the step warns under the template that it was written for
a different condition, naming what the trigger checks now. **Use the default
message** clears the template. Editing the template yourself dismisses the
warning.
**Insert variable** opens the list of variables. Each row gives the
variable's name, what it means, and what it says for the example device.
Rows are grouped by subject: Alert, Component, Device, Charts &
diagnostics, Interface, Audit event, Dependency down, Time & links,
Automation, Reminders & escalation, and Email furniture. Type in the search
box to filter. Click a row to insert the variable at the cursor of the
template field you last clicked in, or the field below the list if you
haven't clicked one.

Variables your trigger can never fill sit in a collapsed **Not used by this
trigger** section. Examples are the audit-event variables on a CPU trigger,
or the interface facts on a storage trigger. Rows marked "Filled in when the
email is sent" (the acknowledge link, charts, recipients) only exist once a
real alert is delivered. Rows marked "Only on reminders" or "Only on
escalation emails" are blank on the first send.

> The **audit Event** is not an action. Every fire, every escalation and the
> alert ending each write one on their own, and nothing turns that off
> ([rule 146](Business-Rules#rule-146)). The one exception is an automation
> triggered *by* events: its alerts write no fired event, because one would feed
> its own trigger. The event that set it off is the record.

---

## Action types

| Type | Does |
|---|---|
| **notify** | send through one or more delivery channels to a recipient list |
| **api_call** | HTTP request to a URL you supply |
| **script** | run a [registry script](Automation-Scripts) on the server or on the triggering asset |
| **event** | write the `notification.triggered` audit Event |
| **reboot** | book a [reboot](Assets#reboot) of the device that raised the alert |

### `api_call`

| Field | Limits |
|---|---|
| Method | GET / POST / PUT / PATCH / DELETE (default POST) |
| URL | http(s) only, ≤ 2000 chars |
| Headers | ≤ 20, names 1–100 chars, values ≤ 1000 |
| Body template | ≤ 10 000 chars, `{token}` vocabulary |
| Timeout | 1–60 s, default 15 |

> **Headers are treated as secrets** ([rule 114](Business-Rules#rule-114)).
> They are encrypted at rest and shown masked everywhere, including the code
> editor. Saving keeps a masked header's stored value only while the action's
> URL is unchanged — change the URL and enter the header again. **Export drops
> `api_call` actions entirely**: an exported file is something operators email
> and commit.

### `script`

| Field | |
|---|---|
| Script | from the registry |
| Run on | `server` or `agent` |
| Args template | ≤ 2000 chars, `{token}` vocabulary |
| Timeout | 1–600 s, overrides the script's own default |
| Let this script send email through Polaris | server runs only: email channels and To / Cc / Bcc, picked the same way as on **Send a notification** ([rule 190](Business-Rules#rule-190), [how](Automation-Scripts#sending-email-through-polaris)) |

Attaching one needs `automationScripts:write`. See
[Automation scripts](Automation-Scripts) — it is an RCE-equivalent surface and
the page says what that means.

### `reboot`

**Reboot the device** books a reboot of the device that raised the alert
([rule 115](Business-Rules#rule-115)). It never sends one on the spot: it makes
the same booking as **Schedule for later** in the asset's
[Reboot](Assets#reboot) dialog. Everything that governs a reboot from that
dialog governs this one. Something must allow the device to be rebooted (a
credential, the integration or the agent host's opt-in), an HA FortiGate is
refused, and every check is taken again when the booking fires. Polaris holds
the device's alerts while it reboots, proves the restart, and emails the
outcome.

| Field | |
|---|---|
| When | **at the next** HH:MM server time (default 02:00), or **right away** (about a minute after the alert) |
| Email the result to | **To**, **Cc** and **Bcc** fields that work like a notify action's: type a name, address, role, region or tag, or open the **Address book**. To also takes the "Asset's …" entries, such as **Asset's L1 Region Users**, which a new reboot action starts with when you have map regions |
| Not again within | 1–720 hours (default 24) of the device's last reboot |

**Who gets the result.** The recipients are worked out when the automation
fires, for the device that raised the alert. **Asset's L1 Region Users** means
the users tagged with that device's own region. If To works out to nobody (for
example, the device has no region tag and To holds only the region entry), the
action fails with an `automation.action_error` and no reboot is booked.
Without Cc or Bcc, each To recipient gets their own results email. With Cc or
Bcc, one email goes to the whole To list, with the Cc and Bcc copies.

**When it does nothing.** Each of these writes an
`asset.reboot_automation_skipped` Event on the asset and is not counted as a
failure:

- A reboot is already booked for the device (one booking per device).
- The device rebooted within the **Not again within** gap — through Polaris or
  on its own. The gap keeps a device whose memory fills again after every boot
  from being rebooted every time the alert fires.

A device Polaris may not reboot (no opt-in, an HA FortiGate, a device type it
cannot reboot), or an alert with no device, records an
`automation.action_error` instead. The booking is made in the automation's name
(`automation:<name>`), and the credential it will sign with is recorded as
borrowed ([rule 112](Business-Rules#rule-112)).

**Where it can go.** The automation's own actions, a severity level's actions,
and an [escalation tier](Automation-Escalation) — "nobody acknowledged the
memory alert in 30 minutes, reboot it". It cannot go on the **Reset Action**
list or a severity level's all-clear: a recovery is no reason to reboot. It has
no escalation chain of its own and no reminders.

**Who can add it.** Saving an automation or alert group with a reboot action
needs **Read-Write on Assets**, the permission behind the asset's own Reboot
button. Without it the type is not offered and the save is refused.

**Testing and export.** The Summary step's
[test buttons](Automations#testing-an-automation) never run it — a test never
reboots a device. [Export](Automations#export-import-and-view-code) strips it
and names it in the file's dependencies, so an imported automation reboots
nothing until someone adds the action back.

> **Example — reboot on memory pressure.** Trigger: asset metric *Memory
> utilization* above 90 %, sustained for 15 minutes, on the devices you choose.
> Actions: a notify to the team, and **Reboot the device** at the next 02:00,
> emailing the result to the same team, not again within 24 hours. The device
> is rebooted overnight, the team gets the outcome, and if memory climbs again
> within 24 hours of that reboot no second one is booked.

> A human must review an automation that reboots production equipment —
> the trigger, its threshold and the devices it covers — before enabling it.

---

## Notify: choosing channels

An action's `channelIds` can carry **several channels behind one recipient
list** — "page this person by email *and* push" is one action.

If the group offers **both** email and push, you can additionally tick
**"Only use the channel matching the user's preferred notification method"**. Polaris then routes each
recipient through the channel *they* chose ([rule 39](Business-Rules#rule-39)).

Three limits on that, each with a reason:

- It is consulted **only when the group actually offers both methods**. In a
  single-method group the preference would *delete* the alert rather than route
  it, so the checkbox greys out.
- **Only accounts are filtered.** A typed address or an address-book contact
  expressed no preference — unknown means deliver.
- **A preference never deletes an alert.** Someone who prefers push but has no
  enrolled device still gets the email. Reachability means *the subscription
  exists* — a 201 from a push service is not delivery, and a dead endpoint only
  surfaces at send time, where it is re-routed to the action's own email
  channel.

---

## Notify: recipients

On an **email** channel: **To / Cc / Bcc** token fields. On **Web Push**: one To
box of the same pills, and no Cc/Bcc — a push is delivered per endpoint, so a
"copy" is just another recipient.

Type to search. The typeahead merges two halves: **dynamic entries, roles and
map regions resolve locally** and paint on the first keystroke, then users,
contacts and directory hits are appended from a debounced search. So the local
half still works for someone without `contacts:read`, and never waits on a round
trip.

Enter or comma commits a pill, Backspace on an empty input removes the last one,
and a pill **drags between the three fields**.

### The pill kinds

| Kind | Reaches | Fields |
|---|---|---|
| **Address** | that mailbox | To / Cc / Bcc — **email only** |
| **User** | that account | any |
| **Contact** | that address-book entry | any |
| **Role** | every user holding that role | any — *stored as role **IDs**, so a rename never silently reroutes an alert* |
| **Region** | every user tagged with that map region | any |
| **Asset's Region Users** | the triggering device's regions, any level | **To only** |
| **Asset's L\<n\> Region Users** | the device's region at that **asset-relative level** | To only |
| **Asset's Responsible Contacts** | the contacts whose device filter matches | To only, **email only** |

The two dynamic kinds name no address but a **rule for finding one from the
triggering device**. They are To-only because the wire shape has no per-field
slot for them, and a Cc drop would look like it worked and send to nobody — the
drag shows no drop cue for a field that would refuse it.

A deleted role or an unknown level survives as a **flagged unknown pill** rather
than vanishing on the next save.

### Level-scoped region routing

`Asset's L1 Region Users` reaches the device's own **innermost** region; L2 the
division containing it, walked outward along the containment edges. This is what
lets one automation notify the local team on the trigger and the division on the
escalation.

Level entries are offered **only once something is actually nested** — on a flat
catalogue "L1" is a synonym for the all-levels entry, and offering it would
invite a rule that quietly changes meaning the day someone draws a containing
polygon.

> **An orphaned region tag makes level routing abstain entirely**
> ([rule 58](Business-Rules#rule-58)). A `region:` tag naming no current region
> cannot be placed in the containment forest — and dropping it from the seed
> would *promote its container to L1*, so the automation pages the division
> while the site's own people hear nothing. It is undetectable from every
> surface an operator has: the stale tag still renders, the automation stays
> enabled, the email still sends, only the tier is wrong. So Polaris returns
> **no levels at all** and logs which tag stranded it. Abstention is scoped to
> the level arm alone — every other recipient arm on the same action still
> resolves, so the alert is never lost.

### Broadcast toggles (Web Push only)

**Send to All Users** and **Send to All User Regions**, both checked by default
on a *new* action. A **stored** action reflects what was saved, so an existing rule
listing three people cannot silently become fleet-wide on the next edit.

They appear as soon as the action has a Web Push channel. On an action that
also emails, they are marked *(push only)*: they widen the push half and never
the email. An action with no push channel at all is rejected at save if it holds
them — they are broadcasts, and the builder offers them nowhere else.

### What the field tells you

- Each suggested account is **badged with its push device count**, and the
  warning under the field names the unreachable ones, recomputed on every edit.
  Push is opt-in per browser, so a named user with no enrolled device is a
  recipient that silently receives nothing.
- A typed address not already in the book gets a **"save to address book"**
  affordance.
- **A Cc/Bcc-only action is rejected** — an action whose resolved To list is
  empty is skipped at delivery, so it would look configured and never send.

---

## Customising the email

**"Customize the email"** is a **checkbox, not a disclosure**. The question is
whether this action sends the default alert email or a bespoke one.

Unchecked stores **no templates at all**, so the action keeps tracking the
shared default *including later changes to it*, instead of freezing a copy. The
fields stay prefilled from that default so ticking the box shows the real text
to edit; un-ticking clears nothing, it just stops collecting.

**Body is one editor with a Plain text / HTML view switch.** Both bodies are
stored and both are sent — a mail client picks the part it renders — so the
toggle only chooses what is on screen.

### What the default email shows for an interface alert

An alert on an interface (oper status, admin status, IP address, PoE status,
error rate or throughput) is about **one port, not the device**. The device is
still answering, which is how Polaris knows the port is down, so its facts
describe a healthy device. The default email therefore leaves out the device
facts: IP address, connected switch and AP, location, model and description.

It keeps the device name, the **Interface** row, the **Managed by** row, the
automation and timing rows, and the LLDP neighbour that was last seen on the
port. **If the port has
an IP address configured, an Interface IP row shows it.** An access port, or
one at 0.0.0.0, shows nothing.

**Graphs depend on the kind of alert:**

- **Status alerts** (oper status, admin status, interface IP, PoE) drop the
  device graphs (CPU, memory, response time and packet loss). A WAN port that
  is an SD-WAN member gets the SD-WAN graphs instead: the last hour of
  latency, jitter and packet loss for that member, from the health checks
  probing through it, with the FortiGate's own SLA targets drawn as dashed
  lines. Any other port gets no graphs.
- **Error-rate alerts** (in or out errors, and the five fibre-channel
  counters) drop the device graphs too, and chart the port instead: its
  error rate, with the automation's threshold dashed, then the port's
  traffic in and traffic out over the same hour, so you can see whether the
  errors follow load.
- **Throughput alerts** keep the device graphs.

This applies to the **default** email only. If you tick **Customize the
email**, your body is sent exactly as written. A `{asset.ip}` you put in it
still prints.

### What the default email shows for a storage alert

A storage alert (used %, used bytes, or days until full) is about **one
filesystem**, so the email graphs that filesystem instead of the device's CPU,
memory, response time and packet loss. The device facts (IP address, location,
model and so on) stay, because which server is filling up is usually the
first thing you need.

- **Used % and used bytes** show the last hour of that filesystem's usage,
  with the automation's threshold as a dashed red line.
- **Days until full** shows a **forecast**:
  - Left of "now": the daily usage the forecast was worked out from, up to
    30 days of it.
  - Right of "now": that trend carried forward as a dashed line, to the
    grey **full** line. A red dot marks the projected full date.
  - How far forward it draws is **the automation's own number of days**. A
    "days until full is less than 7" automation draws 7 days ahead. The
    alert only fires when the full date falls inside that window, so the line
    normally reaches **full** on the graph.
  - The caption gives the current usage, the growth per day, and how many
    days until full. It is the same number the alert fired on.
  - If the filesystem has stopped growing by the time the email is sent (for
    example, on a reminder after someone cleaned it up), the graph shows the
    history and says it is no longer growing.

A test email from the automation wizard draws an example filesystem, and
always forecasts 7 days ahead.

### What the default email shows for a CPU or memory alert

A high-CPU or high-memory alert is about the host's **load**. The host is
answering, which is how its CPU was read, so its response-time and
packet-loss graphs say nothing about the fault. Those are dropped.

- **Graphs.** The last hour of **CPU and memory**, both of them whichever one
  fired, since a runaway process usually moves the two together. The one
  that fired comes first. The memory graph reads in **GB used**, on an axis
  that runs up to the host's installed memory (the line marked **full**), on
  any host that reports memory in bytes: one with the Polaris Agent, an
  SNMP-polled device, or a Windows host over WinRM. A FortiGate reports memory
  only as a percentage, so its graph stays at 0–100%. The CPU graph is the
  **overall** figure for the host, except on a **CPU core utilization**
  alert. There it becomes **CPU per core**: one thin line per core, the
  busiest core drawn heavier and named in the caption (`Core 3 now 98%`), and
  the overall line in black on top. A single-threaded process pinning one core
  then shows as one line at the top of the graph, even while the overall line
  barely moves.
- **Top 5 processes.** The five programs using the most of that resource:
  ranked by **CPU** on a CPU alert, by **memory** on a memory alert, with the
  other figure beside each. A program running as several processes is one row
  with its count (`chrome.exe ×14`). CPU is summed across a program's
  processes and across cores, so **100% means one full core** and a busy
  program on a multi-core host can read higher.
- **How old the list is.** The list comes from the host's process inventory,
  which is refreshed every few minutes, not at alert time, so the email says
  how long before it was sent the list was reported.

The list appears only on a host that reports processes: one with the Polaris
Agent, or one whose processes are collected over SSH or WinRM. An
SNMP-polled device or a firewall gets the two graphs and no list. On an agent
host the CPU figures need agent **0.22.1** or later. Older agents report each
process's average since it started, which ranks a long-running process that
has just started spinning near the bottom.

Unlike the interface rules above, dropping the connectivity graphs applies to
a **customized** email too: a `{chart.responseTime}` or `{chart.probeLoss}` in
your body renders nothing on a CPU or memory alert. The process list is the
`{processes.top}` token, which is in the default email. A customized email
shows the list only if its body includes that token, so add it where you want
the list.

### Template tokens

Available in the message template, the email subject and body, the `api_call`
body, and a script's args:

**The alert**
`{asset}` `{metric}` `{value}` `{threshold}` `{metric.label}` `{value.display}`
`{threshold.display}` `{dimension}` `{dimension.label}`
`{dimension.suffix}` `{condition.suffix}` `{dimension.count}` `{dimension.first}` `{dimension.list}`
`{conditions}` `{message}` `{severity}` `{severity.upper}` `{severity.color}`
`{time}` `{time.local}` `{time.zone}` `{link}` `{ack}`

`{metric}`, `{value}` and `{threshold}` are the raw stored values (`cpuPct`,
`97.24`, `90`). Their readable versions are `{metric.label}` ("CPU
utilization"), `{value.display}` ("97.2 %") and `{threshold.display}` ("above
90 %", or "is down" for a state trigger), so
`{metric.label} is {value.display}, {threshold.display}` reads as a sentence.

`{ack}` is the alert's acknowledge-page link — the same for every recipient,
empty when `POLARIS_PUBLIC_URL` is unset. `{dimension.list}` is every affected
component, uncapped, for a body rather than a subject line.

`{dimension}` is the part of the device the alert is about — the port, the
sensor, the mount, the tunnel. On a **CPU core utilization** trigger it is the
hot cores, each with its own reading: `Core 3 (97%), Core 7 (93%)`. `{dimension.label}` is what that part is CALLED
("Interface", "Sensor", "IPsec tunnel"), so a template can label it rather than
printing a bare port name, and `{dimension.suffix}` is the same value carrying
its own separator (" · port12") for appending to a subject line. All three are
blank on an alert about a whole device, and the default email prunes the row and
the subject fragment away when they are.

On a Path Monitor alert grouped **per automation**, the alert is about the path
check: `{asset}` is the check's name, `{condition.suffix}` says what is wrong
with it (" is down", " has path latency above 200 ms"), `{dimension}` lists the
hosts it is failing from, and `{dimension.suffix}` is the host count
(" · 3 devices"), so the default subject reads *"[CRITICAL] ERP HTTPS is down ·
3 devices — Path Monitor"*. A whole-group alert reads *"3 path checks are down
· 80 devices"* when every automation in it agrees. `{condition.suffix}` is blank
on every other alert, so a subject template can append it unconditionally.
The email's headline (`{trigger.summary}`) leads with the check the same way —
*"ERP HTTPS is down from pc-01, pc-02"*, *"3 path checks are down from 80
devices"* — and an ungrouped path alert's reads *"ERP HTTPS is down"*.

**The automation**
`{rule}` `{rule.description}` `{trigger.summary}`

**The event** (event triggers)
`{event.action}` `{event.level}` `{event.resource}` `{event.resourceType}`
`{event.actor}` `{event.message}`

**The path check** (Path Monitor events: certificate changed, route changed)
`{check.target}` `{check.name}` `{check.id}`. `{check.target}` is the URL for
an HTTP / HTTPS check, host:port for TCP and the host for ICMP, as it was when
the event was written.

**The device**
`{asset.ip}` `{asset.mac}` `{asset.type}` `{asset.status}` `{asset.location}`
`{asset.description}` `{asset.manufacturer}` `{asset.model}` `{asset.serial}`
`{asset.os}` `{asset.osVersion}` `{asset.department}` `{asset.assignedTo}`
`{asset.tags}` `{asset.connectedSwitch}` `{asset.connectedAp}`
`{asset.managedBy}` `{asset.link}`

> `{asset.managedBy}` is the device page's **Managed by** row: the integration
> that owns the device, such as `FortiManager: FMG-01`. A managed FortiSwitch or
> FortiAP also names its FortiGate (`FortiManager: FMG-01 → FGT-SITE-01`). A
> device no integration owns says `Manual`. The default email prints it on
> every alert about a device, interface alerts included.

> `{asset.link}` — the default email's **Open device** button — is one address
> for every reader. Opened on a phone it lands on the mobile app's device
> screen; anywhere else, on the desktop assets page. A reader who is signed
> out signs in first and then lands on that device, whichever sign-in method
> they use. It is empty when
> `POLARIS_PUBLIC_URL` is unset, because an email cannot resolve a relative
> link.

**Follow-up**
`{escalation.tier}` `{escalation.elapsed}` `{escalation.policy}`
`{repeat.attempt}` `{repeat.elapsed}` `{repeat.quiet}` `{repeat.policy}`
`{alert.change}` — on the update a grouped alert sends when a component joins or comes back, what changed; empty on every other send

**Who else knows**
`{push.recipients}` `{email.recipients}`

**Charts and blocks** — each renders away on an alert it does not fit
`{chart.trigger}` (the chart of whatever fired — the CPU chart on a CPU
alert, the storage chart on a storage alert)
`{chart.responseTime}` `{chart.probeLoss}` `{chart.cpu}` `{chart.memory}` `{chart.storage}`
`{chart.interface}` (the port an error-rate or fibre-channel counter alert fired on, in the unit its automation compares, with the threshold dashed)
`{chart.interfaceIn}` `{chart.interfaceOut}` (that port's traffic in and out, in bits per second)
`{chart.widget}` (the custom widget a Custom widget value / level alert fired on, with the threshold that fired or the widget's own warning and critical levels, or a state probe row as one status lane; response time stays beside it, CPU, memory and packet loss are dropped — [rule 181](Business-Rules#rule-181))
`{chart.radioUtil}` `{chart.radioClients}` (a Wireless channel utilization alert's FortiAP radio, labelled "Radio 2 (5 GHz, ch 36)": its channel utilization over the last hour, with the automation's threshold and each severity band dashed in its severity colour, then its connected clients. On such an alert they replace the CPU, memory, response-time and packet-loss charts, and `{chart.trigger}` is the utilization chart. Both are in the default email — [rule 204](Business-Rules#rule-204))
`{chart.sensor}` `{chart.sdwanLatency}` `{chart.sdwanJitter}`
`{chart.sdwanLoss}` `{processes.top}` `{interface.ip}` `{interface.lldp}`
`{path.graph}` (a Path Monitor alert's traceroute graph — up to four on a
grouped alert)

Every email chart carries a **key** under it, drawn into the image so it
survives a forward. It names only what that chart drew: the device states
(**Up**, **Missed poll**, **Down**, **Recovering**, **Parent down**) and marks
like **Threshold**, **SLA target**, **Device alarm**, **Member down** or
**Forecast**. A chart with nothing but its own line has no key. The response
time and packet loss charts use the same state colours, so a stretch where the
parent was down is grey on both, and a healthy 0 % loss is green, not red
([Monitor states](Monitor-States)).

`{brand.header}` (the install's logo, name and subtitle — the default email's
letterhead)

**Dependency down** ([rule 78](Business-Rules#rule-78)) — empty on every other alert
`{dependency.summary}` `{dependency.headline}` `{dependency.upstream}`
`{dependency.rootCause}` `{dependency.path}` (a diagram of the chain)
`{dependency.tag}` (`" · DEPENDENCY DOWN"`, for a subject line)

The same variable list sits above the body in both view modes.

> **One email, one To line, one clock.** Everyone a notify action names
> receives the *same* message, with each other's addresses visible on it — an
> alert is a thing a team handles together, and a private copy hides who else
> is already on it. Two consequences follow. Times are rendered in the
> **Polaris server's** timezone rather than each reader's, so `{time.zone}`
> (for example "CET (Europe/Berlin)") rides the default footer and every timestamp
> carries its abbreviation. And the **Acknowledge** button goes to everyone,
> including a reader whose role cannot acknowledge — they are told so on the
> acknowledge page rather than by quietly receiving a different email.
>
> A user's own timezone setting (account menu → Timezone) still governs every
> time *in the Polaris UI*; it does not change what an alert email says.

> **`{email.recipients}` never names a Bcc** ([rule 60](Business-Rules#rule-60)).
> A blind copy that appears in a footer every recipient reads has stopped being
> blind. It is safe only because the delivery row's `target` field carries the
> To line and only the To line. Cc *is* named, being visible to everyone on that
> copy already.
>
> Both recipient tokens scope to the **send**, not to the whole alert. A send is
> one dispatch of the automation's actions — the first alert, one reminder, or
> one escalation tier — so a reminder's footer names that reminder's recipients
> and never the people on a tier that has fired. That send is still wider than
> any one copy of it, which is why the tokens earn their place: a second notify
> action in the same dispatch mails its own list, a Cc rider is a reader the To
> line does not name, and the push half names people the email never reached at
> all.

---

## One alert per device

An automation that watches something **per component** — per interface, per
PoE port, per storage mount, per sensor — raises one alert per component by
default. Tick **Raise one alert per device, not one per interface** (the noun
follows the trigger) on the Actions step and it raises **one alert per device**
instead ([rule 75](Business-Rules#rule-75)):

- its **first email waits one polling interval**, so components that fail on
  the next poll are in it — see [The first email waits one poll](Automations#the-first-email-waits-one-poll);
- every affected component is named on the alert — `{dimension}` renders the
  list, `{dimension.count}` how many, `{dimension.first}` the lead one;
- **one acknowledgement** covers all of them;
- the alert **stays up until the last one recovers** — the first port to come
  back does not send "Resolved" while the rest are still down;
- a component that goes wrong later **joins** the alert and sends one more
  message naming the whole set, and that **re-opens** an acknowledged alert.
  That message is marked `[UPDATED · n · what changed]` on the subject and
  says what changed at the top — a new component (`+port9`), or one that
  recovered and has faulted again (`port7 back`, with how long it had been
  recovered). The sentence is the `{alert.change}` token;
- the alert carries the **worst** severity among the components still affected.

The checkbox appears only on a trigger that reports per component. Turning it
on or off ends the automation's live alerts, and the next check raises them in
the new shape. To fold alerts from **several** automations into one, use an
[alert group](Automations#alert-groups).

## Acknowledgement

An alert can be acknowledged from all three places you might read it: in-app,
from the email, and from a push notification ([rule 25](Business-Rules#rule-25)).

Email and push carry the **same URL** — `/alert-ack.html?id=<notificationId>` —
naming the alert and nothing else. The page behind it is an ordinary logged-in
Polaris page, so an unauthenticated reader signs in first and is returned to the
alert. **Identity comes from that session**, not from the link.

What follows from that:

- **The email is one message, and nothing splits it.** A shared body carries a
  link that works for whoever reads it, so everyone a notify action names is on
  one To line — not their timezone and not their permissions.
- **Everyone gets the button**, whether or not Polaris knows them. An
  address-book contact or a typed address has no account behind it; a reader
  whose role holds `alerts` below `write` does. Both click through, and
  permission is decided at the page — which tells a reader who cannot
  acknowledge exactly that, rather than quietly mailing them a different email.
- **Web push is the exception**, and only because a push is addressed to one
  browser: a role that cannot acknowledge gets no Acknowledge tray action, which
  costs nobody a shared To line.
- **Loading is a GET and acknowledging is a POST**, so a mail gateway
  prefetching every link — Safe Links, Proofpoint — cannot acknowledge
  anything.
- **A push Acknowledge action opens the page** rather than acting from the tray.
  That is where the note is typed, and the session is what records who did it.
- **An alert that is over carries no button at all.** Every all-clear — reset
  actions, an operator clear — blanks it. It is the
  one question the reader cannot answer.

### Requiring a note

**"Require Acknowledgement"** is a row at the head of each **severity section**,
not a setting on the rule ([rule 56](Business-Rules#rule-56)). What closing an
alert out costs is a property of the alert record, and a `notice` and a
`critical` do not deserve the same answer.

The base section's block is the rule-level flag; each band's is that band's own,
seeded from the rule's so ticking "use different actions per severity" changes
nothing by itself.

The requirement is enforced **in the service, not in any dialog**, so every
surface obeys it — and a batch acknowledge is refused whole.

### Push notification tray actions

A push carries **at most two** action buttons (the platform limit), listed in
priority order and sliced from the end:

1. **Acknowledge** — the only one that changes state.
2. **Open device** — the alert's own device page; absent on an alert with no
   asset. Deliberately *not* the body tap's destination, which is the alerts
   list.
3. **Ignore** — offered only on an alert that requires interaction. It closes
   the toast and **sends nothing**: a tray button carries no session, so it
   cannot mean "handled". The alert keeps repeating and escalating.

iOS and Safari render no action buttons at all, so the body tap remains the path
there.

---

## Per-severity actions

With severity bands, per-tier actions are **opt-in** behind a *"Use different
actions for each severity level"* checkbox.

- **Off** (the default, and what a stored rule shows unless some band actually
  carries its own): one action list runs at every severity.
- **On**: one accent-coloured actions section per tier, base included.

Toggling re-renders from the draft and the draft keeps per-tier rows either
way, so an accidental un-tick does not destroy typed actions before save.

### Recovery is announced once

Recovery is announced by the rule's **reset actions** — which every automation has, banded or not — so
people are told once.

**The Resolved email has the subject the alert was raised with**, with
`[RESOLVED]` in place of the severity, so the two read as the same alert in an
inbox. The problem is the one part that changes, to say it is over:
`[WARNING] CORPLink Auth is down · 1 device — Path Monitor` closes as
`[RESOLVED] CORPLink Auth is up · 1 device — Path Monitor` (any other path
problem closes as "… recovered"). That holds however the
alert ended — it recovered, it timed out, or someone cleared it — and on an
alert covering several devices or components it names the whole alert, not
whichever one recovered last.

### A reset Notify matches a trigger Notify

Add a Notify to the **Reset Action** list with its **+ Add Action** button.
By default it **matches** one of the trigger's Notify actions: it sends to the
same channels and recipients, so the people told it broke are told it came
back. A matched row shows no channel or recipient fields. **Resets** names the
trigger action it answers for. When the trigger has several Notify actions,
pick the one this row is for. A new row starts on one that no other reset row
answers for. Matching is live: change the trigger Notify's recipients later
and its reset follows, with nothing to re-save
([rule 145](Business-Rules#rule-145)).

Turn on **Customize** to choose the reset's channels and recipients yourself.
The fields start as a copy of the trigger action's, and from then on the row
sends what you set.

Adding a Notify to the trigger list no longer adds one to the reset list; reset
rows come only from the reset list's own button. If you remove the trigger
Notify a matched row answers for, the row keeps sending what it last sent, as a
customized copy.

#### Resetting the escalation

When the trigger action's severity has an
[escalation chain](Automation-Escalation#escalation), a reset Notify also offers
**Also reset the escalation**. With it on, each escalation tier that **actually
sent** for this alert is told the alert ended. A tier the alert never reached is
skipped, because nobody there heard about it. Each tier uses its own Notify
actions unless you turn on **Customize** beside it, which starts from a copy of
the tier's recipients. A tier is told once, however many reset actions ask for
it.

---

## Reading the collapsed step

A per-severity ladder is three or four action lists deep, each row carrying a
channel picker, To/Cc/Bcc, an email body and an escalation footer. So:

- **Action rows fold, closed by default.** The row's summary line already says
  what it does, which makes it the collapsed state. A row you *add* opens — you
  do not create an action to read its summary.
- **Every severity section folds**, and a folded block keeps a summary line, so
  "no actions of its own" (which falls back to the base actions) is visible
  without unfolding.
- A collapsed Notify row **names who it reaches** — *"Notify via Email — L2
  region users"* — because the pairing this feature exists for is two notify
  actions on the same channel, and they read identically otherwise.
