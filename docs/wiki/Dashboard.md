# Dashboard

The landing page. It is a **widget canvas** — you choose which widgets are on
it, where they sit and how wide they are, and the layout is yours.

![The Polaris dashboard: status tiles counting monitored assets by state, an active-alert feed, a down-asset list grouped by site, and ranked CPU, memory and response-time widgets.](https://raw.githubusercontent.com/rogers-group-inc/polaris/main/docs/img/screenshots/desktop-noon-dashboard.png)

The Dashboard has **no permission key of its own**. It is gated per widget: a
widget whose data your role cannot read hides itself rather than erroring, so
two people on the same install legitimately see different dashboards.

An account on the built-in **`restricted`** role sees no canvas. It sees a notice
that the account has restricted access and should ask a Polaris administrator
for access. This is where someone lands after their first SSO or LDAP sign-in
when no group mapping gave them a role ([rule 214](Business-Rules#rule-214)).

---

## Working with the canvas

The canvas is read-only until you press the pencil (**Customize Page**) just above the page card's top right corner, level with the dashboard tabs; the tick (**Done Editing**) in its place
saves and leaves edit mode. The layout is a row of **columns**, each a stack of
widgets. The circular arrows (**Refresh**) to the left of the pencil reload every
widget's data now, without waiting for its own refresh interval; they are there
on the Dash wallboard and on its linked tabs too, and hidden while you are
customizing.

| Action | How |
|---|---|
| Add a widget | the pencil (**Customize Page**), then the green **+ Add Widget** at the bottom of a column — a picker that docks over the dashboard, with a group list, a search box, A–Z / Z–A sort and favourites; drag a widget into place or click it (a click adds it to that column) |
| Start a new column | the green **+ New Widget Block** after the last column — click it and pick a widget, or drop a widget on it |
| Move one | drag its **⠿** grip to any column; a green **+** marks where it will land, and dropping on **+ New Widget Block** starts a new one |
| Column width | the column's **¼ / ⅓ / ½ / Full** control |
| Widget height | the **1× / 2× / 3×** toggle on the widget, click to cycle |
| Configure one | the gear on the widget — most carry options (row count, filters, grouping). Changes apply at once; click anywhere else, press Escape, or scroll the page to close it. On a widget near the bottom of the screen it opens upward, so it always fits on screen |
| Sort one | the **⇅** button on the widget's header, while you are customizing |
| Export one to CSV | the download button on the widget's header, while you are *not* customizing |
| Remove one | the **×** on the widget, while customizing |

**Several dashboards, as tabs.** Each dashboard is a tab above the canvas —
the tab shows even when you have only one. While customizing, the **+** after
the last tab adds another dashboard and opens it in edit mode; click a tab to
switch; drag a tab sideways to move it, customizing or not (the new order is
saved); while customizing, click the active tab's name to put the cursor in it
and type over it to rename it, or **×** to delete it. When there are more
dashboards than fit, the tabs keep their size and slide in a fixed area,
a tab cut by an edge dimming as a whole; the mouse wheel over them slides one
tab per notch.
The same holds on the wallboard (/dash).

Your personal layout — every tab — saves automatically to your account
(`/me/dashboard`), so it follows you to another browser.

## Saved dashboards

A layout can also be **named and saved** as a `SavedDashboard`, private or
public, from the **Dashboards ▾** menu → **Save this dashboard**. The menu
sits beside the pencil, whether or not you are customizing (on the Dash
wallboard it shows only while customizing or while a
[linked tab](Mobile-and-Dash#what-it-can-show) is on screen, where it holds
**Unlink this tab**). What is saved is the tab you are looking at — its widgets, columns,
sizes and per-widget settings. Saving over one of your own names replaces it.

The same menu lists **My dashboards** and **Shared dashboards** (everyone's
published ones). **Click a row to load it into the tab you are on**, replacing
that tab's widgets (Polaris asks first if the tab has any); its **⊞** adds it as
a **new tab** instead. Either way it is **a copy of your own**, so editing it
never writes back to someone else's row, and later edits by its owner do not
follow it.

Saved dashboards go into **folders** and have **owners** exactly like
[saved filters](Assets#view-tabs-and-saved-filters): **New folder**, a **Folder**
field when saving, drag and drop between folders, a folder's **⋯** menu,
**Change owner** to a user, role or region, and **Make private to me**. Only the
owner can rename, publish, delete or hand one on, public ones included
([rule 140](Business-Rules#rule-140)).

| Level | Grants |
|---|---|
| `savedDashboards:read` | list them, and keep your own private ones |
| `savedDashboards:write` | **publish** one — which reaches every operator *and* the unauthenticated Dash wallboard |
| `savedDashboards:fullwrite` | manage dashboards that have no owner, and take any one as your own (**Make private to me**). Only the owner deletes an owned one, public included ([rule 140](Business-Rules#rule-140)) |

A role with `savedDashboards` at **None** does not see the **Dashboards ▾**
menu at all. If a user is missing the menu, check that their role grants
**Saved Dashboards**.

Publishing is the escalated level on purpose: a public dashboard is visible on a
NOC wallboard that has no session at all. See
[Mobile and Dash](Mobile-and-Dash#dash-wallboard).

## Exporting and importing a tab

To move a tab to **another Polaris install** — lab to production, or into
version control — use the **Dashboards ▾** menu:

- **Export this tab** downloads the tab you are looking at as
  `<tab name>.dashboard.json`: its name, columns, widget sizes and per-widget
  settings. Nothing install-specific travels — no ids and no credentials.
  Settings that name things (regions, FortiGates) carry the names, so on an
  install without a region of that name the widget simply matches nothing.
- **Import tab from file** reads a `.dashboard.json` and adds it as a **new
  tab** of your own layout, named from the file. Widgets the receiving Polaris
  does not have are skipped, and the confirmation says how many.

Export and import work one tab at a time, happen entirely in your browser, and
need no permission beyond seeing the menu. Unlike a saved dashboard, an
imported tab is not linked to anything: it is yours to change.

---

## The widget library

### Fleet state

| Widget | Shows |
|---|---|
| **Status Summary** | at-a-glance counts of monitored assets by state, infra uptime %, active alerts |
| **Active Alerts** | alerts your automations have raised from a reading or a state change and nothing has cleared, most severe first — **with Acknowledge and Clear in place** |
| **Event Alerts** | the same, for alerts raised by **event-triggered** automations — an agent disconnecting, a failed sync, a discovery error. Add this widget wherever you want them |
| **Down Assets** | monitored assets currently down, newest outages first, grouped by site or division. Dependency-down assets are excluded unless the gear says otherwise. An outage whose alert has been acknowledged stays listed but is greyed out, with an **ack** pill naming who took it, so unowned outages stand out. Hover the pill to read the acknowledgement note |
| **Sites With Issues** | sites where an asset carries an active alert, worst alert severity first, with a count per severity; expand for the alerted nodes. A missed poll alone does not list a site |
| **Asset Types** | breakdown of monitored assets by type; click a slice to drill into the matching asset list |

### Performance

| Widget | Shows |
|---|---|
| **Highest Avg CPU** | highest average CPU load, averaged over the last N polls (gear-configurable, default 10) |
| **Highest Avg Memory** | same for memory |
| **Slowest Response** | highest average response time over the last 10 probes |
| **Highest Temperature** | hottest hardware sensors across monitored assets, per sensor |
| **Packet Loss** | highest recent probe loss. **Fully-down assets (100 %) are excluded** — that is what Down Assets is for |
| **Stale Polls** | monitored assets overdue for their next response-time probe |
| **Active Maintenance** | the maintenance schedules in effect right now — what each one holds, and when its window expires. The one widget about the devices the others deliberately leave out |
| **Recent Reboots** | devices that rebooted recently, detected from SNMP `sysUpTime` drops |
| **Down Interfaces** | pinned interfaces admin-up but operationally down, plus fully-down IPsec tunnels, grouped by the gate they are on |

### SD-WAN

These read the SD-WAN data your FortiGates report, managed through FortiManager or standalone, once SD-WAN collection is switched on for the integration (see [Fortinet integrations](Integration-Fortinet)). With no SD-WAN collection they stay empty. Each one filters by region and by FortiGate from the gear; there is no asset-type filter, since every row is a FortiGate. A click on a row in the two list widgets opens that gate on its **SD-WAN** tab.

| Widget | Shows |
|---|---|
| **SD-WAN Rules Off Preferred Link** | service rules carrying traffic on a member other than the one they prefer, so steering has already reacted even if nothing is down yet. Rules with **no usable member** are listed too, marked **down**. Only lowest-cost (SLA) and manual rules can be off their preferred link. Best-quality and load-balance rules move between members by design, so they are not listed. A zone-based rule prefers every member of its first zone. The gear can hide either kind. Rule history is not kept, so the widget cannot say how long a rule has been failed over |
| **SD-WAN Sites on One Link** | gates built with two or more WAN paths that are down to one, or to none: still online, but one failure away from offline. Members are counted by the physical port they ride, so two overlay tunnels over the same ISP count as **one** path. A member counts as down when any health check says so. Sites built with a single path are never listed. The pill reads live paths out of total |
| **SD-WAN SLA Headroom** | live members ranked by how close they run to their health check's SLA target, over the last 15 minutes, on whichever of latency, jitter or loss is closest. **100 % is the target**, and anything past it is already out of SLA. Use it to spot a link before it breaches. Health checks without an SLA target are not ranked |
| **SD-WAN Flapping Links** | members ranked by how many times they went down in the last hour or the last 24 hours (gear **Window**). A link that keeps bouncing never stays down long enough to show on a down list. Each member appears once, with the count from its worst health check |
| **SD-WAN SLA Compliance** | how much of the last hour or 24 hours each health check and member spent within SLA, worst first. A reading counts as out of SLA when the member was dead or any reading was over its target. Links that never left SLA are not listed. A health check with no SLA target is judged on whether the member was alive, and says so |

The flapping and compliance figures are worked out together about every two minutes, so they can trail the live state by that much.

### Storage

| Widget | Shows |
|---|---|
| **Highest Disk Usage** | monitored filesystems with the highest used percentage, per volume |
| **Storage Forecast** | growing filesystems ranked by projected days until full, from a 30-day trend |

### Address space

| Widget | Shows |
|---|---|
| **Block Utilization** | IP block address-space utilization, busiest first |
| **Recent Reservations** | most recent reservations; filter by source type from the gear |
| **Stale Reservations** | DHCP reservations whose client has not held the IP recently — cleanup candidates |

### Operations

| Widget | Shows |
|---|---|
| **Discovery Activity** | in-flight integration discoveries with per-run progress and slow-run amber telemetry |
| **Conflict Queue** | pending discovery conflicts of every kind — needs `discoveryConflicts:read`; see [Conflict resolution](Conflict-Resolution) for who can act on each |
| **Capacity Health** | overall capacity severity pill + the top reasons driving it. Needs **Server Settings → System** at Read |

### Maps

| Widget | Shows |
|---|---|
| **Device Map** | geographic map of FortiGates (needs a FortiManager or FortiGate integration; empty otherwise) — monitor-health dots, clustering; double-click a gate for its topology. Pick one gate in its gear and it shows that gate's topology instead of a map ([below](#device-map-widget)) |
| **Site Map** | geographic map of monitored sites — status dots and live weather radar |

On both maps a **down site whose alert has been acknowledged is faded**: it
stays red, but drops the pulse and its label dims to `DOWN · ACK`. A full-strength
red dot is an outage nobody has picked up yet. A Device Map cluster fades only
when every down site inside it is acknowledged.

### Device Map widget

What the Device Map widget draws follows the **FortiGates** field in its gear:

| FortiGates | The widget shows |
|---|---|
| **All FortiGates** | a map of every gate in the widget's **Regions** |
| **several gates** | a map of just those gates |
| **one gate** | no map — that gate's **topology**, filling the widget |

On either map, **double-click a gate** to swap the map for its topology; **← Map**
brings the map back. Hovering a gate names it and its monitor state.

The topology here is **read-only**: the same graph as the
[Device Map](Device-Map) page, laid out the way it was last saved there, but
nothing can be moved, selected or edited. Drag to pan, scroll to zoom, **Fit**
to see the whole site again. Hover a link to see the two devices it joins,
their ports and the kind of link, with the link and both devices lit — or the
whole loop when the link is on one — as on the
[Device Map page](Device-Map). **Open ↗** opens the gate on the Device Map page,
where the topology can be edited. The graph refreshes every minute and keeps
your zoom.

When the site has more than one saved view, a picker beside the gate's name
lists them: Layer 2 views, then Topology, then Room. A **Topology** view draws
the map, its floor plans and its devices as the Device Map page does, read-only,
with the page's floor control to step between floors, and the eye button in the
bar opens **Show on the map** (devices, groups, connections, ArcGIS layers and their
labels), the same switches as on the Device Map page; what you hide is kept in your
browser. When satellite imagery is configured, a **Map | Satellite** switch under
the zoom buttons changes the basemap for you alone, until the page reloads. Both
work on the wallboard and with the widget full screen, and the widget's minute
refresh keeps your basemap and an open eye panel. A **Room** view draws its
racks and junction boxes. On the Dashboard the view you pick is kept with the
widget. On the [wallboard](Mobile-and-Dash) it starts on that view, and a viewer's pick lasts
until the page reloads. The location chips and **Rotate** belong to Layer 2 views.
ArcGIS layers and custom device icons show on the Dashboard and the wallboard
alike.

The legend button in the topology's bottom-left corner opens the same key as
the Device Map page: what each node, health colour, link and location box
means. Hover a row to light up what it stands for on the graph. Its × folds it
back into the button, and your browser remembers whether you left it open.

**Asset types** in the gear choose which devices a topology shows: Firewalls,
Switches and Access Points. A device from another site — one this site's
switches see as a neighbour, drawn with a blue ring — counts as its own asset
type. Untick a type to hide those devices and their links, both on a one-gate
widget and on a topology opened by double-clicking a gate on the map. The
legend leaves out the hidden types. Every type is shown until you untick it.

**Locations.** When the site's devices carry location codes (`a:` area,
`b:` building, `f:` floor in their descriptions), the topology shows the same
location chips as the Device Map page: **Base** for the whole site, then its
areas, then the buildings and floors of the one you pick, with a › between
each level. The chips sit in one row that never wraps: when there are more
than fit, the row fades at the edge it continues past, and the mouse wheel
scrolls it sideways. Each location is drawn with the layout saved for it on
the Device Map page. A dashed stub standing for a device elsewhere opens that
location when you click it.

**Pinned locations.** On a one-gate widget, every location chip carries a
small pin while you are *not* customizing. Click it to pin that location;
click it again to unpin. While customizing, a pinned chip shows the pin as a
mark, and pins cannot be changed.

With two or more locations pinned, **Rotate** appears at the topology's top
right. Turned on, it steps through the pinned locations, one every 30
seconds. Picking a chip turns it off, so the location you chose stays on
screen.

On the [Dash wallboard](Mobile-and-Dash#what-it-can-show), the pins decide
what is shown: only the pinned locations, and the buildings and floors inside
them. **Base** is not offered, and pins cannot be set or cleared there.
Viewers can click a pinned location to show it (which turns the rotation
off), and turn **Rotate** on or off for their own screen. With no pins, the
wallboard offers every location, as the Dashboard does.

Pins and the rotation's on/off are part of the widget's settings. They travel
with the dashboard: a saved or published dashboard keeps them, and so does a
Dash wallboard tab linked to it. A gate double-clicked on a map has no pins.

A gate that has no map coordinates can still be picked on its own — its
topology needs none — but it does not appear on a map of several gates.

---

## Filtering a widget

Most fleet widgets narrow what they show from the gear. Each filter is one
field that reads **All regions**, **All FortiGates**, **All asset types** or
**All tags** until you narrow it, and then shows what you picked as pills:

- **Click the field** to open a picker with a search box, **Select all** /
  **Clear** (which act on what the search is showing) and the full list. Nothing
  changes until you press **Save**.
- **Click a pill's ×** to drop one item picked by mistake. Removing the last one
  puts the field back to All.

| Filter | Narrows to |
|---|---|
| **Regions** | All regions, **My regions** (the regions your role is scoped to — not offered on the Dash wallboard, which has no viewer), or the regions you pick |
| **FortiGates** | assets behind the gates you pick; **(No FortiGate)** keeps devices with no gate. The list offers only gates in the regions you picked |
| **Asset types** | the types you leave ticked. The pills are the types *shown* |
| **Tags** (Active Alerts and Event Alerts) | alerts on assets carrying **any** of the tags you pick. An alert about Polaris itself, with no device, stays listed |
| **Automations** (Active Alerts and Event Alerts) | only alerts raised by the automations you pick. Active Alerts offers every automation except event-triggered ones; Event Alerts offers only those. A grouped alert is kept when **any** automation in the group is picked. Disabled automations are listed, marked *(disabled)*, because their alerts can outlive them |

**Hiding acknowledged alerts.** Active Alerts, Event Alerts and Down Assets keep
an acknowledged alert listed by default, greyed out with an **ack** pill. To show
only what nobody has taken yet, as on a wallboard, tick **Hide acknowledged
alerts** (Down Assets: **Hide acknowledged outages**) in the widget's gear. The
setting is per widget. A down asset with no alert at all is always listed. When
the setting is what empties a widget, the widget says so.

**Hiding a severity for a moment.** The coloured counts at the front of a
widget's title are buttons, on every widget that shows them: Active Alerts,
Event Alerts, Down Assets, Down Interfaces, Recent Reboots, Sites with Issues,
SD-WAN Sites on One Link, SD-WAN Rules Off Preferred Link, Storage Forecast and
the ranked widgets (Highest Avg CPU, Highest Avg Memory, Slowest Response, Packet Loss, Highest
Disk Usage, Highest Temperature, SD-WAN Flapping Links, SD-WAN SLA Compliance
and SD-WAN SLA Headroom). Click one (say the red critical count) to hide that severity's rows;
its count stays on the title, dimmed and struck through, still saying how many
it is hiding. Click it again to show them. On Down Assets and Down Interfaces
the grey count — rows with no active alert — hides the same way. Hidden rows
free their place under the **Row limit** for the next ones down, and they leave
the CSV export too. Recent Reboots is the exception to the refill: its list
arrives already cut to the Row limit. This is a view choice, not a saved
setting: it lasts until the page reloads and is not stored with the dashboard,
so nobody else's view of a shared dashboard or wallboard changes. Capacity
Health's counts are not buttons: they count disk-space reasons, not rows.

The filters combine: a widget narrowed by region *and* type shows what matches
both.

## Reading the widgets correctly

**Widgets refresh on their own while you look, and pause while you don't.**
Each widget re-reads on a cadence set by how fast its subject moves: every
10 seconds (a running discovery), 30 seconds (outages, alerts) or a minute
(rankings, forecasts, maps). A dashboard in a background browser tab, a
minimised window or a wallboard whose screen went to sleep stops asking the
server; when it comes back into view, every widget that missed a refresh
re-reads at once, so what you see is never older than one interval.

**"Monitored" means monitored.** Nearly every widget counts only assets with
`monitored = true`. A device you stopped polling drops out of these counts —
that is the same gate that stops automations firing about it
([rule 37](Business-Rules#rule-37)).

**Down Assets and Packet Loss do not overlap.** A fully-dark device reads 100 %
loss by arithmetic, so Packet Loss excludes it and Down Assets owns it. If you
see a device in both, something is inconsistent — check whether its loss window
is still counting an outage that has ended
([rule 29](Business-Rules#rule-29)).

**Dependency-down is not down.** A device behind a dark parent is suppressed:
its failures are rendered grey rather than red, and it is left out of Down
Assets by default ([rule 38](Business-Rules#rule-38)). The gear can include
them.

**Maintenance is its own state, never an outage.** A device inside a
maintenance window shows a purple Maintenance pill and is not counted as down.
That is why **Active Maintenance** exists: since every other widget leaves those
devices out, it is the only one that says what is down on purpose and when it
comes back. Its filter also works the other way round from the rest — a
schedule is listed when **any** of its devices is in scope, and is then shown
whole, so a window covering switches, APs and servers still appears on a board
filtered to switches (with the in-scope share noted beside the device count).
The times it prints are the **Polaris server's** wall clock, the same clock the
schedule itself is evaluated against; the countdown beside each one is computed
against your own, so the two agree wherever you are sitting.

**The sort order also decides what the row limit hides.** Every listing widget
shows its rows in an order you choose (the **⇅** button, while customizing) and
*then* cuts the list to its Row limit. So the order is not only cosmetic: on
"Severity, then newest" a low limit hides the least severe rows, and on "Down
longest first" it hides the most recent ones. Each widget's first option is its
default order, and a widget you never touch keeps it.

Besides the default, the listing widgets offer **Most recent first**, **Down
longest / Longest outstanding first** (the problem nobody has dealt with, which
a severity-first list buries at the bottom), **Hostname A–Z** — worth choosing
for a wall display, because rows then keep their places instead of jumping on
every refresh — and, where the widget has one, its place: **Site**, **Division**
or **Gate**, A–Z then severity. Active Alerts adds **Unacknowledged first**, and
the ranked widgets (CPU, memory, response time, loss, disk, temperature,
storage forecast) offer highest-first and lowest-first on their own value.

A widget that groups its rows follows you: pick an order and the groups
re-order to match it, instead of staying on the biggest-group-first order they
use by default.

**Conflict Queue shows every pending conflict or none.** It lists all of them
to anyone whose role holds `discoveryConflicts` at Read, and nothing at all to
anyone whose role does not — it never shows a partial list. If it looks empty
and you expected rows, check that grant before assuming there are none.

**Capacity Health measures this install.** The reasons behind the pill are
computed against real table sizes and the real retention configuration, not
against defaults. `timescale_recommended` fires at **zero bytes** with no size
gate — TimescaleDB's absence is a broken install from the first byte, not a
problem that begins at a threshold ([rule 52](Business-Rules#rule-52)).

---

## Acting from the dashboard

**Click a row to open it; right-click it for its verbs.** On Active Alerts and
Down Assets a left click opens the device (an alert with no device opens its
group, or shows its verbs when it has no group either); on Maintenance
Schedules it opens the schedule. A right click shows the row's menu — **Open
device**, **Acknowledge alert**, **Clear alert**, **Show alerts in this
group…**, **Disable schedule** — whichever apply. Ctrl/middle-click still opens
the Assets page in a new tab. The Dash wallboard has no menus: a click there
opens the device.

The **Active Alerts** widget is not read-only. Each unacknowledged row carries:

- **Acknowledge** (`alerts:write`) — puts your name on the alert without
  leaving the dashboard. A note is collected in a proper modal, and is
  *required* when the automation demands one.

  An acknowledged row keeps an **ack** pill naming its owner; hover it to read
  the note they wrote. A dependency-down alert acknowledged along with the
  device that is actually down says so on the hover, above that alert's note
  ([rule 78a](Business-Rules#rule-78a)). A down alert raised by a second
  down automation after the device's outage was already acknowledged keeps
  that acknowledgement, and its hover says it was carried over
  ([rule 78b](Business-Rules#rule-78b)).
- **Clear** (`alertClear:write`) — ends the alert. This stops escalation and
  runs the automation's reset actions, so it is confirmed first.

Both report the **server's** count back, so a no-op says "already cleared"
rather than showing a success toast over nothing.

A **grouped** alert (one alert covering several ports or components on a
device, from an Alert Group or an automation that groups by device) wears a
**GROUP** pill after its title; hover it for the group name and how many
components it covers. A grouped row does not print a port beside the
hostname: its message lists every affected component. An ungrouped alert
still shows its port there, which is what tells two rows from one
per-interface automation apart.

Clicking a grouped row adds **Show alerts in this group** at the top of its
menu (`alerts:read`). It lists every component the alert covers: its own
severity, its reading, and when it joined. Components still affected come
first, worst first. Ones that have recovered stay on the list, greyed, with
the time they came back, so you can see what is left. When an Alert Group
gathers several automations, an **Automation** column names which one raised
each component.

An orange **ESCALATED** pill (**ESCALATED T2**, **T3**… past the first tier)
marks an alert whose [escalation](Automation-Escalation#when-an-alert-escalates)
has sent: someone beyond the first people told has been notified. Hover it for
when it first escalated.

A **TEST** pill beside the severity marks a delivery test sent from the
automation wizard ([Automations](Automations)). It is about a made-up device
(`EXAMPLE-SWITCH-01`), not one of yours, and clears itself an hour after it
fired.

A purple **MAINT** badge marks an alert that is paused for planned work
([rule 16](Business-Rules#rule-16)): its device is in a maintenance window, or
sits behind a device that is. The row is dimmed like an acknowledged one. A
window does not clear an alert that was already open (only "device is down"
alerts are cleared), because the problem started before the work did. It stays
listed, but sends no reminders or escalation until the window ends. Afterwards
it clears on its own once the condition recovers, or you clear it by hand.
Hover the badge to see whether the device itself or an upstream device is in
maintenance.

The **Active Maintenance** widget is the other one you can act from. A
**+ New Schedule** button at the top of it opens the Maintenance editor to
create one without leaving the dashboard — it is there over the empty widget
too, which is usually when you want it. A schedule you create appears in the
widget a few seconds later, once it is actually holding devices.

Clicking a schedule offers:

- **Open schedule** — opens the Maintenance modal with that schedule loaded,
  for review or editing. It is the same editor the Assets page opens.
- **Disable schedule** — confirmed first, because it takes effect immediately:
  the window's open sessions end, held devices leave maintenance and resume
  polling, and the schedule stops firing until it is re-enabled.

Both need `maintenanceManagement:write` — the level the Maintenance modal
itself needs. A role that can only *read* maintenance still sees the widget;
its rows simply do nothing. See
[Maintenance Windows](Maintenance-Windows).

**A widget with more rows than fit scrolls itself** — a slow creep through the
list, then back to the top, the way a NOC wall display reads. It never moves
while you are working in it: pointing at the widget pauses it, and so does
opening a row's menu, which stays put until you pick something or dismiss it.
The list settles for a moment after the menu closes before it starts creeping
again.
