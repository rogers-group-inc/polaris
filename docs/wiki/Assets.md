# Assets

The device inventory, and the page most operators live on. Everything Polaris
knows about a device is reachable from here.

![The Assets table: hostname, IP, serial, type, state, monitor status, monitoring transport, sources, tags and last seen, with a per-column filter row and a bulk-action bar above it.](https://raw.githubusercontent.com/rogers-group-inc/polaris/main/docs/img/screenshots/desktop-noon-assets.png)

| Gate | Grants |
|---|---|
| `assets:read` | see the page |
| `assets:write` | add and edit **the devices you added or adopted, or that carry one of your tags** ([rule 141](Business-Rules#rule-141)) — the bulk Type / State / Monitoring / Delete actions, mass-pin, start / stop / restart / update an [Unraid or TrueNAS workload](#unraid-and-truenas-scale-workloads) |
| `assets:fullwrite` | manage saved filters and folders that have no owner, and take any one as your own (**Make private to me**) |
| `agentDeploy:write` | **deploy the Polaris Agent** (install / retry / reinstall / upgrade / uninstall), bulk deploy, the agent host's reboot opt-in, a process's log path |
| `assetMerge:write` | **merge** two records into one |
| `tags:write` | put a tag on a device or a port, or take one off — the edit form's tag field, the bulk **Tags** action and a port's **Edit tags**. Tags grant write reach, so this is an [administrator's grant](Users-Roles-and-Permissions#tags-are-an-administrators-grant) |

Agent deployment is its own key on purpose ([rule 43](Business-Rules#rule-43)):
it runs an installer on someone else's host over a stored credential and leaves
a service behind. That is not the act `assets:write` — fix a hostname, retype a
serial — describes.

---

## The list

**Columns:** Hostname · IP Address · Network · Serial Number · Type · State · **Status** ·
**Monitored Via** · **Location** · **Sources** · Description · Tags · Asset Tag · Manufacturer · Model ·
OS / Firmware · MAC Address · Assigned To · Purchase Order · DNS Name · Latitude ·
Longitude · Last Seen.

Columns are sortable, inline-filterable, resizable and hideable. **Column order
is per view tab; widths and visibility are per screen.** Network, Asset Tag,
Manufacturer, Model, OS / Firmware, MAC Address, Assigned To, Purchase Order, DNS
Name, Latitude and Longitude start hidden.

The **star** left of Hostname marks a favourite. Favourites pin to the top of
the list, and each view tab keeps its own set.

**Location** is the device's own Location field when someone has set one (asset
**Edit** → Location & Ownership), else where discovery learned it — the FortiGate
it sits behind, its AD OU, its vCenter cluster, and so on. When several sources
know the device, the first in a fixed order that has an answer wins: the FortiGate
that sighted it, then the cloud directories (Azure Arc, Intune, Entra ID), then
the vCenter cluster or host, then the AD OU, then a FortiSwitch's or FortiAP's
controller.

**Sources** names the systems that report the device, the same list as its
**Sources** tab. One source shows its name; several show **N sources**, and
hovering lists each with the integration that reports it. A source from Unraid,
TrueNAS SCALE, Proxmox VE, Cohesity or Pure Storage names the integration — the
server, cluster or array — so a container reads *Unraid (Tower)*, not *Unraid
(container)*
([rule 199](Business-Rules#rule-199)). Its header filter is a tick-list of source
kinds plus **(No source)**: an asset matches when it has any ticked source, and
**(No source)** finds assets nothing reports — for example one added by hand or
from a Discovery scan. The column does not sort.

**Monitored Via** names the polling method actually in use — *ICMP*, *SNMP*,
*REST API*, *Agent*, *vCenter*, *FortiManager*, *Unraid*, *TrueNAS*, *Proxmox* and so on —
resolved per stream as [Polling methods](Polling-Methods) describes. An asset
whose streams use more than one reads **Multiple**, with the list in the
tooltip; an unmonitored asset reads `—`. Its header filter is a drop-down list
of the methods — tick one or several to see the devices monitored by any of
them. A **Multiple** device shows under each of its methods, and an
unmonitored device never matches. The column filters but does not sort.

**Location** shows one learned location per device — the winner of that source
order — but its text filter searches **every** source
the device has, whatever its rank. Type an AD OU, a vCenter cluster or ESXi host, a
FortiGate name, a source name (*Active Directory*, *vCenter*, *Intune*,
*polaris-agent*) or an integration's name, and every device that source knows
shows, even where the cell reads something else. *Does not contain* hides a
device when any of its sources matches.

**IP Address** filters by network, not by text. Type the first one, two or
three octets (`10`, `10.1`, `10.1.2`) to see every device in that range —
`10.1` never matches `10.10.x.x` — or a network in CIDR form (`10.1.16.0/20`,
`192.168.5.128/25`) to see just the devices inside it. A full address matches
that one device. To search from the other end, start with a dot: `.50` finds
every device whose last octet is 50, and `.1.50` every device ending in
`1.50` — `.50` never matches `.150`. The **+** beside the box adds another box, as many as you
like, and a device shows when it is in **any** of them; **×** removes one. A
box that isn't a valid prefix, suffix or CIDR is outlined red and ignored. The **▾**
menu still offers *Is empty* / *Is not empty*. The filter looks at each
device's primary IP.

**Network** (hidden by default — turn it on from the column gear) names the
IPAM network the device's primary IP sits in: the most specific
non-deprecated network that contains it, the same one **View Lease** opens.
Hover it for the CIDR; a device whose IP is in no recorded network shows `-`.

**Tags** lists the asset's tags. Click its filter box to open **Filter by
tags**: the same coloured tag chips as the asset's Edit form, grouped by
category and all shown at once. Tags mirrored from Azure by the Azure Arc
integration appear too, under **Azure Tags** in the colours Server Settings →
Tags gives them, though you can't add them in the Edit form. An **Other tags in
use** group lists tags that are on assets but not in the tag list (ones added by
discovery, for example). Discovery's `prev-entra:` and `prev-ad:` bookkeeping
tags are left out. Click chips to select as many as you like, then click **OK**.
Nothing changes until you click OK; **Cancel**, Escape or the × leaves the
filter as it was, and **Clear** deselects everything. **All** (the default)
shows only assets carrying every selected tag, so each extra tag narrows the
list; **Any** shows assets carrying at least one of them. **Include untagged assets** adds assets with no
tags (with **Any** only). Tags match exactly, so selecting `Production` does
not also show `Production-DR`. Once applied, the box reads the tag's name when
one is selected and "N selected" when several are; hover it to see the full
list. A saved view from before this dialog existed keeps its old text filter
(the box shows it in quotes) until you pick tags and click OK. Sorting orders
by each asset's alphabetically-first tag, and untagged assets sit at the
bottom whichever way you sort.

### Two columns worth explaining

**State** is the asset's lifecycle: `active`, `maintenance`, `decommissioned`,
`storage`, `disabled`, `quarantined`.

Four of those **cannot be monitored at all** — `decommissioned`, `disabled`,
`storage`, `quarantined` ([rule 10](Business-Rules#rule-10)). Staging one of
them forces `monitored = false` and resets the failure counter, in every write
path. The two operator-facing paths (the edit form and bulk-monitor) **refuse
with a reason** rather than leaning on the silent clamp — a form that saves and
comes back unticked reads as a bug.

**Decommissioning also releases the IP address** ([rule 40(k)](Business-Rules#rule-40)):
the asset's IP and any pin on it are cleared, so a replacement device can take
the address without a duplicate-IP conflict. The address stays on the asset's
IP history and is recorded in an `asset.ip_released` event. Discovery does not
put an address back while the asset stays decommissioned; reactivating it does.
Its DHCP reservations are released too, and removed from the FortiGate
([rule 40(n)](Business-Rules#rule-40)). Reactivating the asset does not
restore them; reserve the address again if it needs one.

`quarantined` parks the flag so releasing a quarantine restores status *and*
monitoring together; otherwise releasing would hand the device back to the
network with nobody watching it. Flipping a status back to `active` does **not**
auto-resume monitoring — re-enabling is deliberate.

`maintenance` is deliberately **not** on that list: a window pauses polling
while `monitored` keeps your intent, so it survives the window.

**Decommissioning a host with the Polaris Agent also archives its pinned
identities** ([business rule 123](Business-Rules#rule-123)). Polaris pins the
SSH host key (and, over WinRM HTTPS, the TLS certificate) of every host it
installs the agent on, by address. Once the host is decommissioned that address
may go to another machine, which the old pin would refuse with *Host denied
(verification failed)*. So before the change is saved — from the edit form, the
**State ▾** bulk action or the phone — the confirm names each agent host and the
SSH thumbprints and TLS certificates that will be archived. While the asset stays
`decommissioned` they leave
[Pinned server identities](Polaris-Agent#ssh-host-key-verification) and are kept
with the asset; set it back to an active state and they are put back exactly as
they were. Two exceptions: an address another (not decommissioned) asset still
uses keeps its pin, and a key some other machine has been pinned with on that
address in the meantime is never overwritten — the
`asset.host_pins_reinstated` event names it, and you compare the two under
Pinned server identities. Assets without the agent are not affected. Decommissions
made by a job or a discovery sweep are caught up within ten minutes.

**Status** is the monitor pill, and it has six values — see
[Monitor states](Monitor-States#what-the-pill-says), which also lists the
overlays (*Dep. Down*, *Maintenance*, *Standby*…) that can replace them. With
`assets:write`, click it to toggle monitoring. An *unmonitored* pill instead
opens the edit modal on the Monitoring tab, so you set the polling method before
enabling; the disable direction confirms inline, and for a
`maintenanceManagement` holder the same popover offers **enter maintenance mode
until…** a time you pick. A **Maintenance** pill offers to end the window early.

### The alert indicator

A device with a live alert carries a **strobing dot** to the right of its
hostname, coloured by the worst active alert. **It stops moving once everything
on it is acknowledged** — motion means unhandled, not "bad".

The same dot appears in a device's **Interfaces** table, beside the name in the
**Neighbor** column, when the device on the far end of that port is a Polaris
asset with a live alert.

`prefers-reduced-motion` drops it to a steady rendering, and the title text
carries the whole message: neither colour nor motion reaches every reader.

### View tabs and saved filters

A strip on the table's top-left edge, sharing its row with
**Filters** (in edit mode only, right after the tabs), the page's buttons (the **Import** and **Export**
icons, **Maintenance**, the settings gear), then **Clear Filters** (**Reset Filter** while the tab has a base filter),
**Refresh** (the circular-arrows icon), **+ Add Asset(s)**, the page size (**25 / page** …) and, at
the right end, the **Edit** pencil (the page buttons are below the page card). Each tab holds its own filter and sort state, saved
to your account so it follows you between browsers. Click switches, double-click
or F2 renames; in edit mode ✕ closes one (never the last) and + adds one. A
**dot** on a tab means it has filters applied; a **★** means it has a base filter
(the view it resets to), and replaces the dot. Drag a tab sideways to
move it; the new order is saved with the rest. Hold it against the end of the
strip to carry it past the tabs out of view.

When there are more tabs than fit beside the buttons, the tabs sit in an area of
fixed width and never crowd them: the tabs keep their size and slide inside it,
a tab cut by an edge dimming as a whole the further out it is. Each notch of
the mouse wheel over the tabs slides them by one tab, however long its name.
With fewer tabs than fit, none of this applies: the tabs simply sit in a row. The same holds for the tab rows on Automations, Events,
IPAM and the Dashboard.

**Edit** (the pencil, like the Dashboard's Customize) puts the row in edit
mode and turns into a ✓ that leaves it; **Filters ▾**, the **+** that adds a
tab and each tab's **✕** show only in edit mode.
Every visit opens out of edit mode.

**Filters ▾** saves the current column filters + sort as a named preset, loads
one back into the current tab (click the row) or a new one (its **⊞**), and
deletes them. Presets are server-side. Private is the default; publishing needs
`assets:write`.

**Folders.** **New folder** in the menu, or the **Folder** field and its **New
folder** button when saving, files presets into folders, and folders nest. A
folder opens and closes in place and the menu remembers which are open. Drag a
preset or a folder onto another folder to move it there, or onto a section
heading (**My filters**, **Shared filters**) to move it back to the top level.
A folder's **⋯** offers **New subfolder**, **Rename**, **Make public** /
**Make private**, **Change owner**, **Make private to me** and **Delete
folder**; right-click a preset for its **Change owner** and **Make private to
me**. Deleting a folder moves what it held up a level; nothing inside is
deleted. Each folder and preset keeps its own Private / Public setting, so a
public preset inside someone's private folder still shows for everyone, at the
top level.

**Owners.** A preset or folder belongs to a user, to a **role** (everyone
holding it) or to a **region** (everyone whose region scope names it). The menu
shows *Role · …* or *Region · …* beside it, *was …* when it has no owner, and
nothing when it is simply yours. Only the owner can rename, move, publish,
delete or hand it on, public ones included. **Change owner** gives it to a
user, role or region, and warns that you will no longer own it. **Make private
to me** takes it as your own private item: the owner can do that, and so can
anyone with `assets:fullwrite`, even on someone else's, which is recorded in
Events with the previous owner. `assets:fullwrite` otherwise manages only the
presets that have no owner, listed under **Ownerless**: those of a deleted or
disabled account, a deleted role or a deleted region
([rule 140](Business-Rules#rule-140)).

---

### The row menu

**Click a hostname to open the asset; right-click it for the row menu.** The
same rule holds for every name in Polaris that has a menu behind it (assets,
networks, blocks, automations, roles, path checks, saved discoveries, and the
dashboard's alert, outage and maintenance rows): a left click does the menu's
first verb, and a right click (or the keyboard's Menu key, or Shift+F10 on the
focused name) shows the whole menu at the pointer. A name with nothing to open,
such as a user on the Users page, shows its menu on either click.
Shift+right-click still gives the browser's own menu, and Ctrl/middle-click on a
dashboard row still opens the Assets page in a new tab.

The tables work the same way everywhere: Assets, Users (users, roles and group
mappings), Automations, IPAM (blocks and networks), Path Monitor (the check list
and a check's Results), saved Discoveries, and on an asset's details the ARP
Table, IPsec Tunnels & peers, Alerts, This Asset's Automations and the System
tab's Interfaces, Storage and Hardware Sensors.

- **Click a row** to select it (Ctrl+click adds or removes a row, Shift+click
  or a drag selects a range).
- **Click the name** to open it.
- **Double-click anywhere on the row** to open it. On a Users-page user, which
  has nothing to open, a double click shows its menu.
- **Right-click anywhere on the row** to select it and show its menu.

Double-clicking a button, a switch, a text field or a link in the row does what
that control does instead.

On the Assets table a right click on a row that is not selected selects it (and only it)
first, as a file explorer does; a right click on a row that is part of a
selection of several opens the [selection's menu](#bulk-actions) instead. A
right click on a link that leaves the page, or in a text field, still gives the
browser's menu.

Each row's menu carries **Open** and, with `assets:write`, **Edit**; then
**Open HTTPS**, **Open RDP** and **Open SSH** where the device has that
management surface (the same verbs as the slide-over header — a Fortinet device
offers what its `allowaccess` permits, a server RDP and SSH); then the
[bulk actions](#bulk-actions) that make sense for one asset — **Change type**,
**Change state**, **Monitoring**, **Tags**, **Deploy agent**,
**Maintenance** and, for a FortiGate, FortiSwitch or FortiAP,
**Upgrade firmware** — each under the same permission as below;
**Quarantine** or **Release quarantine** for an `assetsQuarantine` holder when
quarantine push is on for some integration; and **Delete**. Compare and Merge
need two assets, so a single row's menu leaves them out.

---

## Bulk actions

### Selecting rows

There is no checkbox column. Select rows by clicking them, the way you
select files on a desktop. This works the same on the Assets table, on an
asset's **Alerts** tab and on a network's address list.

| To | Do |
|---|---|
| select one row | click it. Clicking the only selected row again clears it |
| add or remove one row | **Ctrl**+click (**⌘**+click on a Mac) |
| select a range | click the first row, then **Shift**+click the last |
| select a run of rows | click and drag across them. The list scrolls when you hold the pointer at its top or bottom edge. Hold **Ctrl** to add the run to what is already selected |
| select every row in the table | **Ctrl**+**A** (**⌘**+**A**) after clicking a row in it, or while one of its rows is selected — on the Assets table, every row of the page you are on |
| move the selection up or down a row | **↑** / **↓**. The list scrolls to keep the row in view; it stops at the first and last row of the page |
| grow or shrink the selection a row at a time | **Shift**+**↑** / **Shift**+**↓**, from the row you started at |
| open the selected asset | **Enter**, with exactly one row selected |
| clear the selection | **Esc**, click anywhere off the table, or **Clear selection** in the selection's menu |

The keys work only while a row of the table is selected and nothing is open over
it — a dialog, a menu or a panel takes the keyboard first. With a table inside
a panel (an asset's Alerts tab), the first **Esc** clears the selection and the
next closes the panel.

A plain click, drag, **↑** / **↓** or **Esc** replaces the selection, including
rows you selected on other pages of the Assets table. **Ctrl** and **Shift** add to it. Clicking an
asset's name still opens it, and clicking a link or button in a row does what
it always did. Clicking the page buttons or a dialog does not clear the
selection.

### The selection's menu

There is no bulk bar. **Right-click any selected row** when several are selected
and the menu, headed with the count ("3 selected"), acts on all of them —
including rows selected on other pages. A verb that cannot apply to this
selection stays in the menu, greyed, with the reason on hover.

| Action | Needs | Does |
|---|---|---|
| **Compare** | `assets:read` | overlays telemetry charts for two to ten devices, after a metric picker; greyed with more than ten selected |
| **Merge** | **Merge Assets** (`assetMerge:write`), exactly **two** selected | opens the merge modal with the target pre-selected |
| **Change type** / **Change state** | `assets:write` | opens a second menu of types or states and sets the one you pick on every selected row. A state that cannot carry monitoring turns monitoring off ([rule 10](Business-Rules#rule-10)) |
| **Monitoring** | `assets:write` | **Enable** or **Disable** monitoring on the selection. Assets in a state that cannot be monitored are refused with a reason |
| **Tags** | `tags:write` | pick tags, then **Add** them (each asset keeps its own tags), **Remove** them (from the assets that have them), or **Replace all tags** (each asset ends up with exactly the picked set) |
| **Deploy agent** | `agentDeploy:write` | one modal collects SSH + WinRM credentials and arch; OS and transport are resolved server-side, an asset whose last install **failed** is retried, and other ineligible assets come back as skips **with reasons** |
| **Maintenance** | `maintenanceManagement` | opens the schedules modal with the selection pinned as explicit asset ids |
| **Upgrade firmware** | `assets:write`, FortiGates / FortiSwitches / FortiAPs under **one** FortiGate | schedules a group firmware upgrade in dependency order — see [Group firmware upgrades](#group-firmware-upgrades). When the selection spans more than one FortiGate, choosing it explains why instead |
| **Quarantine** / **Release quarantine** | `assetsQuarantine:write` | pushes or lifts the MAC block on every FortiGate that has seen each asset |
| **Delete** | `assets:write` | deletes the selection after a confirmation — see [Deleting an asset](#deleting-an-asset) |
| **Clear selection** | — | deselects every row, on every page |

To edit one asset, right-click it on its own: its menu has **Edit**.

**Replace keeps two kinds of tag** on every asset: Device Map `region:` tags
and the discovery breadcrumbs `prev-entra:` / `prev-ad:`. Wiping region tags
across a large selection would silently drop those devices out of every
region-scoped user's and alert rule's view. To take a region tag off, pick it
and use **Remove**. Replace with nothing picked clears every other tag, and asks
first.

A selection past the 500-id cap is refused **with the count**, rather than
400-ing after you have filled in the form.

### Group firmware upgrades

**Upgrade firmware** in a row's menu (one device) or the selection's menu
books one firmware upgrade for a FortiGate and the
FortiSwitches and FortiAPs behind it, and runs them in dependency order
([rule 122](Business-Rules#rule-122)). It uses the same images, device logins
and checks as a single-device upgrade from the [Firmware](#firmware) card.

**One FortiGate at a time.** Every selected device must sit under the same
FortiGate and come from the same integration. The menu item is:

- **greyed** when a selected asset is not a FortiGate, FortiSwitch or FortiAP
  (and left out of a single non-Fortinet asset's menu);
- a **list of sources** when the selection spans more than one FortiGate, or
  includes a device Polaris cannot place under one. Choosing it lists each
  FortiGate with the devices selected under it, and **Keep only these** narrows
  the selection to that one;
- the **booking dialog** when it is one FortiGate's devices.

Only one group upgrade can be scheduled or running per FortiGate. Cancel the
existing one first.

**Across several FortiGates.** The device list behind a model's count in
[Server Settings → Repository](Server-Settings#the-devices-behind-a-node) has
**Upgrade now** and **Schedule upgrade** in its row menu. A selection there can
span many FortiGates: it is booked as one group per FortiGate, each with the
order and rules below, each booked or refused on its own. **Upgrade now**
starts each group within a minute.

**The booking dialog** shows:

- the **upgrade order**, by stage: access points first, then the switches above
  them, then the FortiGate;
- the devices **dropped from this schedule**, with why: already on the newest
  image, no image for its platform in the
  [Repository](Server-Settings#repository), an HA cluster member, no address,
  or no device login bound;
- any devices that already have **their own upgrade scheduled**. Booking the
  group cancels those, and you must tick a box to confirm it;
- **Run at** (your local time), **At once** (how many devices on separate
  branches may upgrade at the same time, 1 to 10), and who gets the summary
  email.

**How it runs.**

- A device never upgrades while a device above it, below it or paired with it
  (MCLAG) is upgrading.
- A device only upgrades once everything behind it finished cleanly.
- If a device **fails** or comes back **unverified**, every device above it is
  **skipped** and nothing is sent to them. The other branches carry on.
- Each device's **health is checked just before it starts**. One that is down,
  warning, recovering, behind a parent that is down, or not monitorable is
  **skipped**, and the next device starts. A device skipped for health does
  *not* stop the devices above it.
- A device that was upgraded some other way since the booking is recorded as
  already current.
- If a newer image was made primary since the booking, the device is dropped
  rather than given an image nobody approved.

While a group is scheduled or running, a device in it cannot be scheduled on
its own. While the group is running, it cannot be upgraded on its own either.
Its Firmware card says **Part of a group upgrade** and links to the group.

**The group's progress** opens after you book it, from the device's Firmware
card, or from its item on [Events → Calendar](Events). It shows every device's
state, why it was skipped or dropped, and the stage of a running upgrade.
**Cancel group upgrade** (before it starts) sends nothing. **Stop group
upgrade** (while it runs) lets the devices already upgrading finish and starts
nothing else.

**One summary email** goes out when the group finishes, or when it was stopped
or missed. It lists, in order:

- the devices that **failed** (with the stage they stopped at) or came back
  **unverified**;
- the devices **skipped for health**, with what was wrong;
- the devices **skipped because a device behind them did not finish cleanly**,
  naming that device;
- then what was **upgraded** (from → to), already current, and **dropped**.

**FortiAPs managed by a FortiGate** often have their own web interface
turned off, and the upgrade talks to each device directly. The dialog warns
on every FortiAP that has never been upgraded successfully: if it fails, the
switch and FortiGate above it are skipped.

---

## The asset slide-over

Click a row. Tabs, in order, each shown only where it applies: **General ·
System · SD-WAN · IPsec · Translations · ARP Table · MAC Table · Wireless · Paths · Services ·
Software · Quarantine · Events · Alerts · Manufacturer · Device Query · Sources**.
General, System and Sources are always there.

Three are device-type specific: **Wireless** on a monitored access point, **MAC
Table** on a switch, **ARP Table** on a firewall. A firewall also gets
**Wireless** and **MAC Table** when it manages FortiAPs or FortiSwitches: they
gather its children's clients and forwarding databases in one place (see
[A firewall's Wireless and MAC Table](#a-firewalls-wireless-and-mac-table)).

The rest are conditional:

- **SD-WAN** — on a FortiGate that has reported SD-WAN data.
- **IPsec** — on a FortiGate that has reported IPsec tunnels or connected
  peers.
- **Translations** — on a FortiGate that has VIPs or virtual servers (see
  [Translations](#translations-fortigate-firewalls)).
- **Paths** — on a host that runs at least one [path check](Path-Monitor).
- **Services** and **Software** — only when something is actually pulling
  that information in for this asset: **Services** when the Polaris Agent
  reports its services or processes, or agentless process polling does;
  **Software** when the agent, Intune or Azure Arc reports installed software.
  A host none of them cover has neither tab. Never on Fortinet infrastructure
  (firewall / switch / access point) or the `other` catch-all.
- **Quarantine** — for an `assetsQuarantine` holder, on an asset with a MAC
  when quarantine push is turned on for some integration, and always on an
  asset that is already quarantined, so **Release** stays reachable. See
  [Still blocked on a FortiGate](#still-blocked-on-a-fortigate) for what the tab
  shows when a release could not reach every gate.
- **Events** — with `events:read`. **Alerts** — with `alerts:read`.
- **Manufacturer Profile** — when the asset's manufacturer profile defines custom widgets
  (Server Settings → Credentials → Manufacturer Profiles).
- **Device Query** — ask the device a question directly. It holds two
  sub-tabs, each shown only where it applies, and the tab appears when at
  least one does:
  - **SNMP Walk** — with the **Asset Probes** permission, **and** only when at
    least one monitoring stream actually resolves to SNMP for this asset. The
    **Credential** field starts on the credential that SNMP polling uses for
    this asset: the stream's own credential, the asset's default, a class
    override, or the FortiManager / FortiGate integration's monitor
    credential, in that order. Pick another to walk with a different one.
    Pick a **MIB** to walk by object name: a browse list of its tables and
    scalars opens below, and clicking one fills **Object name**. Typing in
    **Object name** filters that list to the symbols whose name contains
    what you typed.
  - **API Query** — on a FortiGate discovered by a FortiManager or FortiGate
    integration, for a role with **Integrations** Read-Write (the same
    permission as the integration's **Query API** console). It sends a
    read-only FortiOS REST `GET` to this gate through its own integration:
    through FortiManager's proxy when the integration uses it, otherwise
    directly. Pick a preset or type a path and query parameters, then
    **Send**. Writes are not offered here; use the integration's Query API
    console for those.

The header also carries **Screenshot** and **Export PDF** (below), **Open HTTPS** /
**Open RDP** / **Open SSH** where the device has them, and **Edit** for
`assets:write`. Edit opens the edit modal (**General · Monitoring**, plus
**Maintenance** where it applies) over the panel and returns you to it.
Right of the device's name, on every tab, are its two verbs:
[Discover Now](#discover-now) and [Reboot](#reboot).

### Sharing a device

The **Share** button (three joined dots, first in the header's icon row) copies
a link to this device. Paste it into a chat or an email for anyone with a
Polaris account. The link works the same on any device: on a computer it
opens this slide-over, and on a phone it opens the device in the
[mobile app](Mobile-and-Dash). A reader who is signed out signs in first and
then lands on the device. The link gives no extra access. The reader's own
role still decides what they can see, so someone without **Assets** read
access cannot open it.

The network and IP-block slide-overs on the [IPAM](IPAM) page have the same
button.

### Screenshot and Export PDF

The slide-over header carries two icon buttons, **Screenshot** (the camera) and
**Export PDF** (the download tray), and both act on the tab you are reading —
not on the whole asset.

**Screenshot** opens a picker first. Every section of the tab gets an include
checkbox (your choices are remembered per tab), and the Interfaces section can
be told to include the interfaces it is hiding. Charts are captured at exactly
the time range they are showing in the slide-over, a preset or a custom range
you dragged, so pick the range on the tab before you capture. On
**Capture**, Polaris renders the tab at a fixed width — so the image looks the
same whether your window is wide or narrow, or the panel has been dragged to a
new size — and copies it to the clipboard as a PNG. Charts, badges, colours and
your theme all come across as they appear on screen. On the **Manufacturer Profile** tab,
each widget card is captured with all of its content, not just the part that
fits the card's height on screen. The same goes for Export PDF.

**Export PDF** offers the same picker and the same capture, but saves it as a
PDF file (letter size, portrait) named after the device and the tab. A long tab
runs onto as many pages as it needs.

On the **Events** tab both buttons give way to an **Export** dropdown instead (CSV or PDF, this page or
every event for the asset).

On the **IPsec** tab the button reads **Export** and exports the tab's data
rather than a picture of it — see [Exporting the IPsec tab](#exporting-the-ipsec-tab).

Individual tables and charts have their own camera buttons: for a table, beside
its column-chooser gear, and for a chart, in its corner. A table's camera
captures just that table exactly as it is drawn for you — the columns you have
visible, in the order and widths you have set, with the status dots, health-check
chips and coloured per-scrape strips intact — titled with the table name and
the device. Rows hidden underneath a collapsed parent are left out, and the
image says how many, so it cannot be mistaken for the full list: expand them
first if you want them in. A chart's camera titles the image with the chart,
the device and the time it covers — **From** *date, time* **to** *time* (or
*date, time* when it runs past midnight) — since the chart's own time axis
shows only times of day.

When the section's data has gone stale — the amber **Last successful update …
ago** (or **No successful poll yet**) warning is showing above it — a table's or
a chart's camera carries that warning into the image, in amber under the title,
so a picture of old data is never mistaken for a live one once it is pasted
elsewhere.

Copying to the clipboard needs a browser clipboard permission, and on most
browsers an **HTTPS** page (or `localhost`). On a plain-HTTP install the
capture still runs but the copy is refused, and the toast says so.

### Snapshot tabs: Wireless, MAC Table, ARP Table, IPsec

These four are not charts. Each is a picture of what the device answered the
last time Polaris asked — connected clients, a forwarding database, a neighbour
cache, the peers on its VPN tunnels — and every one of them changes on its own
between reads. So all four carry the same heading row:

- **How often it is re-read** (`every 10m`), resolved for *this* device, not a
  fleet-wide figure.
- **How old the reading is** (`updated 3m ago`). It turns **amber with a ⚠ once
  the reading is older than one poll cadence** — a poll is overdue. That is a
  lower bar than the amber *Last successful update* banner elsewhere in the
  slide-over, which waits for three; overdue and abandoned are different things.
- **Poll** — re-reads this device *now*, rather than waiting for the next
  scheduled pass. It needs the **Asset Probes** permission, and it is hidden if
  you do not have it.

Read the pair together. An empty client list beside "updated 30s ago" means
nobody is connected; the same empty list beside an amber "updated 2 days ago"
means nobody has asked.

The [SD-WAN](#sd-wan-fortigate-firewalls) tab's sections carry the same source
and age pair, without a Poll button.

Poll dials the device and re-reads its current state. (The **Refresh** button at
the top of the slide-over is different: it only reloads what Polaris already
has stored, and never contacts the device.) It does **not** run a
response-time probe, so it cannot mark an asset up or down, and it will not
disturb an in-progress outage count. If it reports *nothing to poll*, this
device does not deliver current-state data on its present polling method —
monitoring is off, the Interfaces stream is set to Disabled, or a Polaris Agent
on the host pushes on its own schedule instead.

Poll is also refused for a device your integration's **device filter**
excludes. A filter you set to keep Polaris off a host keeps this button off it
too.

**The System tab's Interfaces section has the same Poll button**, beside its
heading. An interface's speed, duplex, status and counters are rewritten only by
the scheduled interface poll (every 10 minutes by default). A discovery run,
including **Discover Now**, does not touch them, so after you change a port, use
Poll to see the change straight away. Poll also refreshes Storage, Hardware
Sensors and LLDP, which come from the same read. The **Speed** column shows the
negotiated duplex after the speed (`1 Gbps · full`) when the device reports one.
**half** is shown in amber, because on a modern link it almost always means a
speed/duplex negotiation mismatch.

### General

Identity, location, coordinates, description, notes, tags, and the **upstream
rows**: *Last Seen Switch*, *Last Seen AP*, *Last Seen Firewall*. Each resolves
the display string discovery stored back to the **Asset row behind it**, so the
row carries verbs — open the device, open its HTTPS UI, SSH to it — instead of
being text you re-find by hand. When several switches share the stored name
(a per-site "IDF-1"), the row links the one this device actually sits behind —
by its MAC table, then by the FortiGate that last saw the device — and stays
plain text when nothing settles it ([rule 91](Business-Rules#rule-91)).

**Last Seen Firewall** is answered in this order:

1. **A managed FortiSwitch or FortiAP** shows its **controller** FortiGate, the
   one holding its FortiLink session or CAPWAP tunnel. This is the same gate
   its Location shows, and it moves as soon as discovery sees a new
   controller.
2. **Any other device** shows the newest FortiGate that reported it through a
   DHCP lease or reservation, as long as that FortiGate is still in Polaris.
   A report from a firewall you deleted or decommissioned is skipped, so a
   replaced gate stops being named.
3. If no reporting gate is still in Polaris, the row shows the gate that
   **owns the network** the device's address is in, marked
   "(owns 10.x.x.x/24)" ([rule 55](Business-Rules#rule-55)).
4. If there is none, it shows the newest reported name as plain text.

**Last Logged-On User** is the most recent user any integration has seen on
the device: Intune's record of who logged on, a FortiGate's authenticated
users, or the gate's device list. **Associated Users** below it lists up to 25
of them, newest first, each with who reported it and when. The time is when
that source saw the user, not when Polaris last read it. **Assigned To** is a
different fact: who the device is assigned to (Intune's primary user, or what
you typed). See [Rule 186](Business-Rules#rule-186).

**An SNMP-polled device fills in its own identity.** When no integration that
manages a device names it (a switch a FortiGate only saw on the network, a
storage or fibre-channel switch), the SNMP system-info poll fills **Hostname**
from the device's own `sysName`. It fills **Model**, **Serial Number**,
**Manufacturer** and **OS / Firmware** from the device's chassis entry in
ENTITY-MIB. This needs an interfaces, LLDP or storage stream enabled, and
happens on the first poll after the device is up. A hostname you typed is never
replaced. Polaris leaves a field blank rather than guess: a device that reports
no chassis entry gets no model or serial, and a switch stack gets no serial
because each member has its own. A manufacturer profile's model setting
(FortiSwitch) still decides the model. The **Sources** tab shows the reading as
*Device self-report (SNMP sysName + ENTITY-MIB)*
([rule 154](Business-Rules#rule-154)).

**A device whose model or serial is in no standard MIB** (an APC Smart-UPS)
gets them from its manufacturer profile's **Model identity** and **Serial
number** rows. Polaris reads them every 10 minutes, even when Response Time is
the device's only SNMP stream, and they rank above the ENTITY-MIB reading. The
**Sources** tab shows them as *Device self-report (manufacturer profile over
SNMP)* ([rule 171](Business-Rules#rule-171)).

The tag picker in the edit form shows every tag the asset carries except its
`azure:` tags, which it leaves out. Tags with no
entry in the tag list (Server Settings → Identification), such as the ones
discovery adds (`auto-discovered`, `azurearc`, `fortiswitch`…), appear ticked
under **Not in tag list** and are kept when you save. Untick one to remove it;
a discovery tag comes back on the next run. `azure:` tags are never offered in
the picker and are kept on every save, because the Azure Arc integration owns them
([Azure tags on devices](Integration-Azure-Arc#azure-tags-on-devices)).

Resolution never matches a FortiGate by hostname. `fortinetTopology.controllerFortigate`
holds FortiManager's *device name*, which diverges from the gate's configured
hostname on real fleets; matching on it fails silently across dependency
suppression, Device Map membership, region tags and auto-monitor. An unresolved
name comes back as the name with no asset — a legitimate state, not an error.

**Where the firewall row comes from, in order:** the freshest FortiGate sighting
→ failing that, the gate that owns the containing network. The second is an
**inference**, tagged as such, and it deliberately carries **no timestamp** — a
row headed "Last Seen" must never print one for a device nothing has seen
([rule 55](Business-Rules#rule-55)).

For a device with an IP and **no MAC**, switch and AP placement is derived along
one chain ([rule 45](Business-Rules#rule-45)): IP → the containing network's
owning gate → *that* gate's ARP table → MAC → the learned switch port with the
fewest MACs, and the wireless station carrying that MAC. Four refusals keep it
honest — another gate's ARP row never counts, two MACs at one address is
`ambiguous` rather than a pick, a stale address claim is skipped, and evidence
older than 24 hours is not evidence.

#### Addresses and the primary address

**Address** shows the address monitoring probes. Under it, two pills hold
everything else the device has been seen with: hover **N IPs** for every IP
address, each with the network card (MAC) it is on, and **N MACs** for every
MAC with the addresses bound to it. Click any IP or MAC in either list to copy
it. The primary pair is first and carries **★ Primary**; from the IPs list any
other address can be set as primary, and from the MACs list a MAC can be
removed (**×**). The addresses come from a lease or
reservation the device is holding, the address a FortiGate sees it using, ARP
entries (a card's secondary addresses), the interface table of a monitored
device, the interfaces the device's own Polaris Agent reports (source *Agent*),
and anything typed by hand. Each address carries a chip beside its confidence
score naming the VLAN of the network it sits in (the network's range when it
has no VLAN; hover the chip for the network's name and range), then where it
came from, the gate that reported it, wired or wireless when known, and when it
was last seen.
A FortiGate's addresses for a card leave the list once that gate stops
reporting them ([rule 102](Business-Rules#rule-102)). Opening the details also
checks the DHCP leases and reservations against IPAM: an address IPAM has
released, or now gives to a different MAC, is removed from the list, and a
lease IPAM records as a reservation is shown as one. Addresses IPAM has no
subnet for are left as they are.

A FortiGate's interface addresses include each interface's secondary IPs
(FortiManager and standalone FortiGate alike). The interface's own primary
address carries a small **primary** tag beside the interface name; its
secondary addresses carry none. A secondary address is there for information
and to help identify the device: it has no DHCP lease or reservation of its
own, and it is never the address monitoring probes. The tag
is about the interface, not the asset: **★ Primary** still marks the one
address monitoring uses. Devices read any other way (SNMP, the Polaris Agent)
show their interface addresses without the tag.

A MAC labelled *Not on MAC list* appears only because addresses name it — an
interface of a monitored device, or an address typed by hand — so it has no
**×**. A MAC with many addresses names its first three in the MACs list; the
IPs list has them all.

The primary pair carries **★ Primary**. Polaris chooses it from what the gates
report ([rule 101](Business-Rules#rule-101)); with **Assets** set to *Write* or
higher, **Set as primary** on any other address pins that pair instead. The pin
shows as *pinned* with an **Unpin** button, and:

- discovery never changes a pinned address — if the device stops answering on
  it, the asset shows down and the address is flagged *not seen since*;
- if that card renumbers to a single new address, the pin follows it after a
  day (recorded as `asset.primary_address.followed`);
- pinning replaces an address typed in Edit, and typing or clearing the IP in
  Edit releases the pin;
- once the network backs the pinned address better than any other (its
  [confidence](#address-confidence) from discovery alone reaches 50 and beats
  the rest), the pin is released and discovery manages the address again,
  recorded as `asset.primary_address.released`. This never happens while
  discovery is still reporting a different address for the device: the pin
  stays until three days pass without discovery trying to change it;
- **Unpin** moves the device to the listed address with the highest
  confidence on the network's evidence, never to an address that is not on
  the list (unless the list is empty).

FortiGates, FortiSwitches and FortiAPs are monitored on their management IP and
offer no pin. A device's port MACs from its interface table are collapsed into
one *N port MACs* pill and are never a primary.

#### Primary IPv6

When IPv6 is on for this Polaris install ([rule 128](Business-Rules#rule-128)),
**Address** has two lines: **IPv4**, the address described above, and
**IPv6**, the device's primary IPv6 address. Polaris picks the primary IPv6
from the IPv6 addresses in the asset's address list, preferring the one the
network backs best and then the one seen most recently, and re-checks the
choice every ten minutes. It is marked *auto*.

With **Assets** set to *Write* or higher, **Set as primary IPv6** on any IPv6
address in the IPs list pins that one instead. It is then marked *pinned*
with an **Unpin** button, and Polaris no longer changes it. **Unpin** goes
back to the automatic choice straight away.

A device is monitored on its IPv4 address whenever it has one. A device with
no IPv4 address at all is monitored on its primary IPv6 address, and its
IPv6 line says *monitored*. If this Polaris server cannot reach IPv6 (common
for a container on an IPv4-only network), the line says *not polled* instead
and the device is left unpolled rather than shown as down. That covers ping, SNMP, SSH, WinRM and the
FortiOS REST API.

When IPv6 is off, the IPv6 line, the IPv6 addresses in the IPs list and the
Interfaces tab's IPv6 column are all hidden, and no new IPv6 addresses are
recorded. A pinned primary IPv6 is kept, and is used again if IPv6 is turned
back on.

#### Address confidence

Every address carries a **confidence score** from 0 to 100, shown as a small
chip beside it. The chip is green for high (80 and over), grey for medium,
amber for low (20–49) and red for very low. Hover the chip in the asset panel to
see what the score is made of (inside the IPs list, hovering the chip shows
just the score): each source that reports the address, how
recently, how long Polaris has polled it successfully as the primary, and
anything counting against it. On the asset list, the IP address and each
address in its hover carry the same chip, and hovering the chip shows the
score.

Before **Set as primary**, and before saving a changed IP address in Edit,
Polaris checks the address. If the evidence alone scores under **50**, it asks
first and says what it has seen. A typed address is also pinged once from the
Polaris server. You can always go ahead. The weights and the rest of the
scoring are in [rule 103](Business-Rules#rule-103).

#### Correcting a wrong MAC association

The MAC list names every address Polaris has seen this device advertise, newest
first, each labelled with the source that reported it and when. Docks, dongles,
randomised Wi-Fi addresses and ZTNA-relayed identities all show up here, which
is why the list occasionally names a MAC that belongs to some *other* device — a
shared dock moves between laptops, and a merge can bring a neighbour's history
with it.

With **Assets** set to *Write* or higher (the built-in **assetsadmin** role, and
admin) each entry carries a **×**. It removes that MAC and the addresses
discovery recorded under it from this asset, releases a pin on it, and makes
the best surviving MAC the asset's identity MAC, preferring the device's real
NICs, as reported by the Polaris Agent, Intune or vCenter, over anything a gate
merely *saw*. The same **×** is on the MAC column's hover tooltip on the list,
but the slide-over is the only place it appears for an asset carrying a single
MAC. Every removal is audited as `asset.mac_removed`.

Removal is a **correction, not a block** ([rule 79](Business-Rules#rule-79)).
Nothing is suppressed: if the network reports that address against this asset
again, the next discovery run adds it back. When a MAC keeps returning, the
association is live rather than historical — find what is actually transmitting
it (usually a shared dock) instead of deleting the row repeatedly.

One entry can cover many addresses. An interface scrape folds a device's
sequentially-allocated port MACs into a single `AA:…:00 – AA:…:2F` range row, so
removing it removes the whole block — the confirmation says how many. A range is
a port block rather than an identity, so it is never promoted to primary; an
asset whose only remaining entries are ranges correctly shows no primary MAC.

#### Unraid and TrueNAS SCALE workloads

An asset discovered by an [Unraid](Integration-Unraid) or
[TrueNAS SCALE](Integration-TrueNAS) integration gets a section named for the
platform. On the **host**: platform and version, CPU threads, memory, workload
counts, a **Pools** table and a **Workloads** table linking each VM and
container (App on TrueNAS) to its own asset with its state and monitor status.
On a **VM or container**: its host, state, image and version, an **Updates**
line (*Update available*, *Up to date* or *Not checked*), ports and autostart.

With `assets:write`, a VM or container carries an action bar: **Start**,
**Stop** (with a **Keep monitoring while stopped** box), **Restart**, and on a
container **Update** (when one is available) and **Check for updates**. Every
verb confirms first. Restart and Update hold the workload in maintenance for
their duration; Stop pauses its monitoring unless you keep it, and a Start from
Polaris resumes it ([rule 94](Business-Rules#rule-94)). After a verb the card
shows *Waiting for … to settle* and re-reads the state every few seconds, for up
to two minutes, until the workload is running (or stopped, after a Stop) — a
TrueNAS App reports an update or restart done while it is still *DEPLOYING*.
The verbs come back once it settles. Details are on
[Unraid → Workload actions](Integration-Unraid#workload-actions).

#### Proxmox VE nodes and guests

An asset discovered by a [Proxmox VE](Integration-Proxmox) integration gets a
**Proxmox VE** section. On a **node**: platform and version, a **Cluster** row
(*Node online* or *Node offline*, **at last discovery** — the live up/down is
the monitor status), CPU threads, memory and workload counts; the node's VMs
and containers are on its **VMs & Containers** tab. On a **VM or container**:
its node, state, vCPUs and memory (VMs), network and autostart.

### System

Live telemetry and history: response time, CPU, memory, temperature,
interfaces, storage. A FortiGate's IPsec tunnels are on the
[IPsec](#ipsec-fortigate-firewalls) tab.

At the top sits the **Status** row — on a monitored firewall, switch or
access point **Simulate Down** for `assetMonitorSettings:fullwrite`
([testing dependency suppression](Dependency-Suppression#testing-it)), then the
pill — then
the **Last 30 min** strip, one cell per probe coloured by the state it left
the device in, and **Uptime** where the transport reports it.

**A section whose stream is off is not shown.** When the CPU/Memory polling
method resolves to *not delivered* (switched off, or Inherit with nothing to
inherit), the CPU & Memory chart is hidden, even if it collected data before.
Storage and LLDP are hidden the same way while their stream is off and they
hold nothing. Turn the stream on (Edit → Monitoring) to bring the section back.

**Each section header says how fresh its data is.** Beside the polling-method
badge, **updated X ago** is the last poll that returned data — a failed poll
never moves it ([rule 118](Business-Rules#rule-118)). When the CPU & Memory or
Interfaces stream is failing, its header reads **⚠ last poll failed X ago**
in amber instead; hover it for when the failures started, the last successful
poll and the error the device returned. Once the data is older than three
polling intervals, an amber banner above the chart or table says *Last
successful update X ago* and adds that error; a stream that has never
succeeded shows *No successful poll yet* with the error straight away. To be
told about it, alert on the *failed polls in a row* fields for CPU & memory,
interfaces, hardware sensors or storage ([Automation triggers](Automation-Triggers#telemetryfailedpolls--systeminfofailedpolls--sensorfailedpolls--storagefailedpolls--a-stream-that-stopped-answering)).

**The Response time chart also draws packet loss.** A dashed line reads
against a second axis on the right. It takes the same colours as the response
line, so both say the same thing about the same minutes: green while the
device is up, grey while its parent was down, blue while it climbs back, amber
or the outage colour while polls are being missed. A key above the chart names
the colours it actually drew. That axis tops out at the worst loss in
the window (4 %, 8 %, 12 %, 20 %, 40 %, 60 %, 80 % or 100 %), so small loss
stays readable instead of hugging the bottom. Check the scale before comparing
two charts. It counts packets from every probe
Polaris sends the device — the response-time poll and the ICMP packet-loss
sweep — so on a device the sweep reaches it is much finer than the missed polls
on the response-time line. Each point covers a short bucket (two minutes on a
one-hour view, longer on longer ranges; the tooltip names it), and the line
breaks where nothing was probed rather than dropping to 0 %. The **Packet
loss** figure above the chart is the same measurement over the whole window.
Hovering a response-time point still says whether *that poll* was missed.

**Longer ranges draw a dashed max line.** Once a range is longer than the
detail you keep (with the default
[retention](Server-Settings#retention), the **30d** range and any longer
custom window), a chart plots one point per hour or per day, and each point is
the *average* of that hour or day — a five-minute spike disappears into it. So
those ranges also draw a fine dashed line, in the same colour and under the
solid one, through the **highest reading in each hour or day**. It is drawn on
Response time, CPU (the average and every core you have switched on), the
CPU of the combined CPU & Memory chart, interface throughput (in and out),
hardware sensors, and SD-WAN Performance SLA latency and jitter. The legend
gets a **Max (hourly peak)** or **Max (daily peak)** chip: click it to hide or
show the dashed lines. While they are shown, the chart's scale includes the
peaks; hidden, it fits the averages, so the solid line fills the chart. Your
choice is remembered per chart for your user in this browser. Hovering a point
on these ranges names both readings — *avg* and *max* — whether the dashed
line is shown or not. Shorter ranges plot every poll, so they have no max line
and no chip. Per-core CPU history and interface peaks are kept from the update
that added the max line onward; that update fills in the last few days from
the detailed samples still on hand, and a stretch older than that shows the
average alone (the CPU chart says so when a range has no per-core figures).
An Unraid, TrueNAS or Proxmox VE workload with no address of its own charts its
response time at **0 ms**: its up/down is the platform's state read, which has
no latency ([Polling methods](Polling-Methods#the-unraid-and-truenas-methods),
[the `proxmox` method](Polling-Methods#the-proxmox-method)).

**IPsec tunnels are on the IPsec tab, not in the Interfaces table.** A
FortiGate's IPsec tunnels (site-to-site, dial-up, ADVPN hub and spoke
overlays) are listed, pinned and charted on the
[IPsec](#ipsec-fortigate-firewalls) tab, and a line above the Interfaces table
says how many there are and links to it. Their configured addresses are still
tied to the firewall like any other interface IP. GRE and VXLAN tunnels have
no IPsec state: on a FortiGate polled over the REST API they appear under
**Other Interfaces** with their configured address, and since FortiOS reports
no link state or counters for them there, the status and traffic columns stay
empty.

**Nested rows: every row pins on its own.**
The Interfaces table nests an aggregate's member ports and an interface's VLAN
sub-interfaces under their parent; the arrow on the parent shows or hides
them. A sub-interface named after its parent with a VLAN number, such as
`br0.10` on an access point, nests under `br0` even when the device does not
report the link. A FortiAP shortens the parent's name, so `w01.12` nests under
`wlan01`, `w10.10` under `wlan10` and `br.10` under `br0`, marked
**Sub-interface**. On a FortiGate
monitored over its REST API, a hardware switch and a software switch nest their
member ports the same way and are badged **Hardware switch** / **Software
switch** rather than *Aggregate*. Sorting keeps
the nesting and sorts the parents, with each parent's rows sorted under it. A
filter drops the section headings and arrows and shows every matching row. A
member still nests under its aggregate when both match. A member whose aggregate
is filtered out is listed on its own, marked with a **Member** badge. Each row has its own
**Monitored** / **Unmonitored** button. Click it to switch the interface
between the two: a monitored interface is polled every minute and records the
history you can chart and alert on, an unmonitored one shows only its current
state. Monitor the aggregate to chart the link as a whole, and monitor its
members to see how the load splits across them or which member went quiet. The
header button reads **Monitor all** (or **Unmonitor all** once every listed row
is monitored) and switches every listed row, members and VLAN sub-interfaces
included. Rows hidden by a filter keep their setting.

**The Storage table works the same way.** Each volume has its own
**Monitored** / **Unmonitored** button: a monitored volume is polled every
minute and keeps its full history, an unmonitored one is kept for 24 hours only.
The header button reads **Monitor all** (or **Unmonitor all** once every volume
is monitored) and switches every volume.

**Open a row by double-clicking it.** In the Interfaces, Storage and Hardware
Sensors tables, double-click anywhere on a row to open that interface, volume
or sensor, just as clicking its name does. Right-click anywhere on the row for
its menu: **Open**, plus **Monitor** or **Unmonitor** on an interface or a
volume (the same switch as the row's button; greyed out without permission to
edit assets). An interface whose address sits in a Polaris network also offers
**Open network**. Clicking a row selects it, as in the other tables (see
[the row menu](#the-row-menu)).

**Clear the filters in one click.** Each table in the asset panel that has
column filters (Interfaces, IPsec, Software, Services and Events) has a
**Clear Filters** button at its top right, as does the Path Monitor results window.
It is greyed out while no filter is set, so a filter you cannot see, for
example on a hidden column, still shows. Clicking it removes every column
filter and keeps the sort.

**VLANs show by name.** On a switch that reports port VLANs, the **Native
VLAN** and **Tagged VLANs** columns show each VLAN as a pill carrying its name;
hover a pill for the VLAN number. The name is the VLAN interface's, read from
the device itself and, for a FortiLink-managed FortiSwitch, from its controlling
FortiGate. A VLAN nothing names shows as *VLAN 30*. The column filters list the
names as well, as *30 · Users_VL30*. The interface panel's VLAN card uses the
same pills.

**Interfaces carry tags.** Open an interface's panel and use **Edit tags**
under *Interface Comments* to tag that port with tags from the same registry
assets use (`assets:write`). A tag can also land on a port automatically: a
tag whose [auto-assign filter](Server-Settings#tags) has a **Native VLAN**
condition goes on every port on that VLAN, on each device the filter matches,
and on the device itself. A FortiSwitch port also inherits the tags of a
[network](IPAM#networks) its FortiGate serves when the port carries that
network's VLAN, natively or tagged ([rule 137](Business-Rules#rule-137)).
Those show with a ⚙ and can't be unticked in the editor; change the tag's
filter, or the network's tags, to move them. Ticking one there keeps it on the
port by hand. A **Tags** column appears in the Interfaces table once any port
carries a tag, and filters like the VLAN columns. A port's tags are kept while
it is briefly missing from a scrape. Renaming a tag in the registry renames it
on ports too. Deleting it removes the automatic copies and keeps the ones added
by hand. The `region:` and `azure:` tags are device-only and are refused on a
port. See [rule 133](Business-Rules#rule-133).

### Reset PoE on a switch port

On a FortiSwitch managed by a FortiGate, the row menu of a port that reports
PoE also offers **Reset PoE**. After you confirm, Polaris asks the switch's
FortiGate to cut power to that port for a moment, so the device on it (an
access point, a camera, a phone) restarts. The item is enabled only when the
FortiGate's FortiManager or FortiGate integration has **Allow PoE resets**
ticked ([Fortinet](Integration-Fortinet#allow-poe-resets)) and you have
Read-Write on Assets for that switch. Otherwise it is greyed out, and hovering
it says why. The port's PoE status updates on the next poll, and each reset is
recorded as an Event on the switch ([rule 225](Business-Rules#rule-225)). On
the phone, the same **Reset PoE** button is on a PoE port's interface page.

### Transceiver readings in the Interfaces table

On a switch whose SFP diagnostics Polaris can place on a port, the Interfaces
table gains **Rx (dBm)** and **Tx (dBm)** columns, filled on each SFP port. An
Rx reading at or below −20 dBm is shown in red: that is below what most optics
can receive, so check the fibre, the connectors and the far-end transmitter.
The switch's own sensor status still reads "ok" at that level, because it only
says the sensor works. **SFP Temp**, **SFP Voltage** and **Bias (mA)** are
available too; turn them on from the table's column gear. On the phone, the
interface page lists all five.

**History.** Click any of those readings in the table to open its history.
An SFP port's interface page also charts **Rx power** and **Tx power** under
*Optical power*, following the page's range buttons, with links to the
temperature, voltage and bias history. The phone's interface page has the same
Rx/Tx chart. This history is kept whether or not the interface is monitored:
it is recorded with the hardware sensors, not with the interface.

Readings placed on a port no longer appear under **Hardware Sensors**. Their
history keeps recording under the port's name (`port49 Rx power`), so an
automation can match it with a sensor-name pattern such as `*Rx power`. Placing
them depends on the switch's sensor table having a known layout; when it
doesn't, the readings stay in Hardware Sensors. See
[rule 143](Business-Rules#rule-143).

### Fibre-channel ports in the Interfaces table

On a fibre-channel switch (a Cisco MDS with the MIBs listed under
[Fibre Channel](#fibre-channel-fc-switches-and-the-servers-on-them) uploaded),
the Interfaces table gains three columns:

- **WWN**: the port's own port WWN. The MAC column stays blank on FC ports,
  because a fibre-channel port has a WWN instead of a MAC address.
- **Logged in**: what is plugged into the port. A server Polaris matched is a
  link to that asset, followed by the WWN it logged in with; **+N** means more
  than one device is logged in, and hovering it lists them all.
- **FC errors**: the port's CRC errors, link failures, sync losses, signal
  losses and invalid transmission words, added up. Hover the cell for each one.
  It is amber when a CRC, sync-loss or invalid-word count is above zero, which
  usually means an optic, a cable or a connector. These are the switch's totals
  since its counters were last cleared.

**To alert on them**, set the FC port to **Monitored** in this table. Polaris
then reads its counters every minute and keeps their history. Create an
automation with one of the **FC port … rate** metrics (see
[Automation Triggers](Automation-Triggers#asset-metric)): for example **FC port
CRC error rate** `> 0` on interfaces matching `fc` (a name pattern matches part of a name, so `fc` covers every FC port). The rates are per minute.
See [rule 159a](Business-Rules#rule-159a).

**An interface name opens the interface — or the network its address is in.**
Click a name in the Interfaces table to open that interface's history panel.
It opens inside the asset details panel, in place of the tabs: use the
**‹** back button at the top left (or **Alt+Left**, your mouse's back button, or **Esc**) to return to
the asset, on the tab and scroll position you left.
Right-click it for **Open interface** and, when the interface's address sits
inside a network Polaris knows, **Open network**; *Open network* slides
that network's address table in over the asset, scrolled to the address. The
choice appears only for roles that can read networks, and only when a network
actually contains the address. An interface with no IPv4 address looks up the
network of its IPv6 address instead.

**Error charts and automation bands.** The history panel's **Errors per
second** chart draws in and out errors as stacked bars, in errors per second,
the unit the **Interface in-error rate** and **out-error rate** automations
compare. On a fibre-channel port an **FC errors per minute** chart follows it:
CRC errors and invalid transmission words as bars, with a diamond above the
plot in each interval where a link failure, loss of sync or loss of signal
occurred. When an automation on this port uses one of these metrics, each of
its severity bands is a dashed line with its threshold labelled, and the bars
take the band's colour (amber for Warning, red for Critical, and so on) while
they are inside it, as the CPU, memory and sensor charts do. The chart's scale
always reaches the lowest band, so a quiet port still shows how far it is from
alerting. Only automations that would read this port draw a band: one filtered
to other interface names, or to a port tag this port does not carry, does not.

An alert email for one of these automations leads with the same port's chart
for the last hour, with the automation's threshold dashed, above the CPU and
memory charts. On a fibre-channel alert it also names what is logged into the
port: the device, its WWN, VSAN and HBA, and how Polaris matched it.

**An interface's IPv6 address has its own column.** The **IPv6** column, beside
**IP**, appears while IPv6 is on for the install and at least one interface on the asset reports an IPv6
address, and it sorts and filters like **IP**. Each interface shows its first
IPv6 address that is not link-local (fe80::) or loopback. **IP** shows the IPv4
address only. Both addresses are added to the asset's address list and IP
history under that interface and its MAC. The asset keeps its IPv4 address for
monitoring ([rule 126](Business-Rules#rule-126)); see [Primary IPv6](#primary-ipv6). The history panel's
**Addresses** box shows the interface's current IPv4 and IPv6 addresses, and
lists any other address it held during the selected range.

**CPU & Memory is one chart, or two, depending on what is collecting it.**
Three sources report CPU per core and memory in bytes, and on those the
section splits into a CPU chart and a Memory chart. A Proxmox VE node splits
too, for its memory bands, though its CPU chart has a single line:

| Source | CPU chart | Memory chart |
|---|---|---|
| [Polaris Agent](Polaris-Agent#per-core-cpu-and-the-memory-breakdown) | one line per logical core | processes / buffers / cache against installed RAM |
| [vCenter](Integration-vCenter#per-core-cpu-and-the-memory-breakdown) — VM | one line per vCPU | private / shared / ballooned / host-swapped / compressed against configured RAM |
| [vCenter](Integration-vCenter#per-core-cpu-and-the-memory-breakdown) — ESXi host | one line per physical core | consumed / ballooned / host-swapped against installed RAM |
| [Unraid](Integration-Unraid) / [TrueNAS](Integration-TrueNAS) — host | one line per core | used against installed RAM (one band) |
| [Proxmox VE](Integration-Proxmox) — node | one line for the whole node (Proxmox publishes no per-core figures) | Used / ZFS ARC / free against installed RAM |

A percentage and a byte scale cannot share an axis, but they are two readings
of the same sample, so the two charts keep one range selector — picking a
range, or dragging a window on either, moves both.

Every other transport — FortiGate REST, SNMP, WinRM, SSH — reports one CPU
figure and one memory figure per sample, and keeps the single combined chart:
both series on one 0–100% axis, with a memory reading in bytes shown as a
percentage of the total. There is nothing a second chart could add.

The two memory vocabularies are **not** translations of each other and never
appear in one stack. The agent reports how the guest's own OS is spending its
RAM; vCenter reports how the hypervisor is backing it. Ballooning and host
swap are invisible from inside a guest, which is why an agent on the same VM
cannot show them — and why, on a VM that is being squeezed, the vCenter chart
is the one that says so.

**Click a legend chip to switch that series off**, on either chart — a memory
band, the swap line, a CPU core, or the cross-core average. A switched-off
chip stays in the legend with a line through it; click it again to bring the
series back. On the CPU chart, **double-click a core to show only that one**,
and a **Show all** link appears whenever anything is hidden.

The two charts remember your choice differently, on purpose. Memory bands are
**saved to your account** and follow you between hosts and browsers — the
bands mean the same thing everywhere, so which of them you want to see is a
setting. Hidden CPU cores last only as long as the panel is open: core 5 of
one server has nothing to do with core 5 of another, so carrying the choice
across would hide a different core each time.

### Cache starts switched off

On an agent host the **Cache** band is hidden until you turn it on, and the
legend says so.

Page cache is memory the OS has filled with recently-read files because the
RAM was otherwise idle — it is handed straight back the moment a program
wants it. Counted in the stack it makes a perfectly healthy machine look
nearly full, which is the most common way this chart gets misread. With it
off, the stack answers *how much memory is actually spoken for*, and the gap
above it is headroom you can rely on.

Turn it on when you want the whole picture. While any band is hidden the
legend reminds you that the gap above the stack includes it, and the tooltip
keeps reporting every figure the host actually measured, hidden ones marked —
so nothing is lost, only undrawn.

### Memory forecast

Like a storage mount, memory gets a **forecast**: a headline above the memory
chart — *Days until full: 18 · trend: +0.42%/day* — and a dashed line past a
**now** marker continuing the trend. It appears on every shape of the
chart: the memory stack, the percentage-only memory chart, and the memory line
of the combined CPU & Memory chart (prefixed *Memory —* there).

- The trend is worked out from the **daily average of memory in use** over
  the last **30 days**, as a percentage of installed memory. In use means
  what the source reports as used — on a Polaris Agent host that is the
  Processes band, so page cache never reads as a leak.
- It needs **7 days** of history before it says anything; until then the
  headline reads *Forecast needs 7 days of history — N so far*.
- A **reboot restarts the forecast**: memory before the restart says nothing
  about the host after it. Polaris knows the device rebooted from its
  uptime, and fits only the days since. Until there are 7 of them again the
  headline reads *Forecast restarted at the reboot on Nov 5 — needs 7 days
  of history — N so far*.
- When a **Memory utilization** automation covers the device, the headline
  counts down to that automation's **next level** instead of to full, in that
  level's severity colour. For example, *Days until Serious: 12 · trend:
  +0.42%/day* while memory is below serious, then *Days until Critical: N* once
  it is past it, and *Above Critical (90 %)* past every level. Hover it to see
  the level and the automation it comes from. With no memory automation (or
  only a Memory forecast automation's own levels) it counts down to that
  automation's levels, or to full.
- A host whose memory is **shrinking** or **not measurably growing** says so,
  and a date more than a year out reads *> 1 year*.
- The trend is the same one a **Days until memory full** or **Memory
  forecast** automation compares ([triggers](Automation-Triggers)), so the
  chart and an alert never disagree. The dashed line is drawn as wide again as the selected range — an
  hour of forecast beside an hour of history, a week beside a week.

The forecast is **off by default**: until you switch it on, only the
**Forecast** button shows — no headline, no countdown, no shrinking or
per-day trend. The button turns on both the headline and the dashed line for
that asset (it reads **✓ Forecast** while on). Your choice is remembered per
asset. Before there are 7 days of history the button is absent and the
*Forecast needs 7 days* note shows instead.

Below the response-time section sits the **Polaris Agent** card: the installed
agent's version, platform, last heartbeat, WebSocket state and privilege tier,
with Upgrade / Uninstall. On a **server** or **workstation** with no agent yet
the card is the deploy surface — an **Install Agent** button that pushes the
agent over a stored SSH or WinRM credential
([Polaris Agent](Polaris-Agent#installing)). Deploying needs
`agentDeploy:write`; at `assets:read` the card still shows what is installed,
without the buttons. Its **Reboots** row says whether Polaris may reboot the
host, with **Enable** / **Disable** ([Polaris Agent](Polaris-Agent#reboots)).

#### Reboot

**Reboot** in the panel header, right of **Discover Now**, restarts the device, now or at a time you pick
([rule 115](Business-Rules#rule-115)). It is there for a FortiGate, a
FortiSwitch, a FortiAP and a host running the Polaris Agent, and pressing it
needs **Read-Write on Assets**. Whether the device *can* be rebooted is decided
elsewhere, by an opt-in at the place that holds the power to do it:

| Device | Rebooted by | Allowed by |
|---|---|---|
| FortiGate | its own REST API or SSH command line | a stored credential on the asset — an SSH login, a REST API token, or a device admin login — with **Allow reboots** ticked ([Allow reboots](Server-Settings#allow-reboots)), or the FortiManager / FortiGate integration's **Allow reboots** ([Fortinet](Integration-Fortinet#allow-reboots)) |
| FortiSwitch / FortiAP managed by a FortiGate | its FortiGate (*restart managed FortiSwitch / FortiAP*) | the same, on the **FortiGate** it is managed by |
| FortiSwitch / FortiAP with no controlling FortiGate | its own SSH command line | an SSH credential on the asset with **Allow reboots** |
| Server or workstation | the Polaris Agent | the host's own opt-in on the agent card ([Polaris Agent](Polaris-Agent#reboots)) |

When a stored credential and the integration could both do it, the stored
credential is used. When nothing allows it the button is greyed out and its
tooltip says what is missing. A FortiGate in an **HA cluster** cannot be
rebooted from Polaris — rebooting one member fails the cluster over — but the
switches and access points it manages can.

The dialog names the device, how the reboot will be sent, what signs it, and
the last reboot; says what goes down with it; and needs **I understand this
device will go down** ticked before **Reboot now**. Polaris holds the device's
alerts while it reboots and records every reboot as an Event on the asset. The
device stays in [maintenance](Maintenance-Windows) until monitoring has
recorded the reboot (or, for a device whose monitoring reads no uptime, until
monitoring answers again), at most 10 minutes after it is back — so a reboot
you asked for does not set off the *Device recently rebooted* automation. Once
the reboot is sent, Polaris watches for proof that the device restarted — its
boot time changing, its FortiGate seeing it drop and reconnect, the agent
reporting a new boot, or monitoring seeing its uptime reset. The run ends:

- **succeeded** — the device went down and came back;
- **unverified** — the device accepted the reboot but was never seen to go
  down — check it;
- **failed** — the device refused (the message says why, for example a token
  without System read-write), it did not come back within 15 minutes, or an
  agent did not pick the reboot up within about two and a half minutes (the
  reboot is then withdrawn, so it never fires later).

Before rebooting a FortiGate directly, Polaris checks that the device answering
reports the asset's serial number and is not in an HA cluster, and refuses
otherwise.

**Email notifications.** Tick **Email notifications** to have Polaris email when
the reboot is **sent** and when it **ends** (succeeded, unverified or failed).
Who gets it is set exactly as in an automation's Notify action — **To**, **Cc** and
**Bcc**, each taking people, addresses, roles, map regions, tags and the device's
own recipients (*Asset's Region Users*, *Asset's L1 Region Users*, *Asset's
Responsible Contacts*), by typing or with **Address book** — see
[Automation Actions](Automation-Actions). **Send through** picks which email
channels send it (SMTP or Microsoft 365; push and chat channels are not offered).
Roles, regions and the device's own recipients are worked out when each email is
sent. The dialog starts with what you used for your last reboot (or, the first
time, yourself) — kept apart from the firmware upgrade's.

**Reason.** The dialog has a **Reason** field — say why the device is being
rebooted (one line, up to 500 characters). It is recorded on the asset's
Events, shown beside the last reboot in the dialog and in a run's log, on the
[Events](Events) calendar, and in the results email of a scheduled reboot. It
is optional unless your install has turned on **Require a reason for every
reboot** ([Assets Settings](#reboots--firmware-upgrades)); then the field is marked
with a red asterisk and the reboot or booking cannot be sent without it — the
same applies on the phone and over the API ([rule 115](Business-Rules#rule-115)).
A reboot an automation books gives the automation's name as its reason.

**Scheduling a reboot.** Tick **Schedule for later** in the same dialog and give
a time (your browser's time zone) and who gets the emails, exactly as for
a [scheduled firmware upgrade](#firmware): **Email notifications** is then ticked
and locked, and the recipients are emailed when it is scheduled (and if its time
changes), when it starts, and with the result — or why it could not be started.
A reboot an automation books emails only its result — unless the install
[requires an email for every reboot](#reboots--firmware-upgrades). While it waits, a **Reboot scheduled
…** chip sits beside the button; click it to change the time, recipients or
reason, or to **Cancel scheduled reboot**. When the time comes every check is taken again;
a reboot first reached more than 15 minutes late is not sent, and the recipients
hear the outcome either way. A device that cannot be rebooted right now — an
agent host that is offline, say — can still be booked: the dialog opens with
**Schedule for later** already ticked.

A device has **one** booked reboot at a time. A booking is also made by an
automation's [reboot action](Automation-Actions#reboot); it shows in the same
chip and can be changed or cancelled the same way. A booked reboot is
**cancelled automatically** when the device is rebooted before it fires —
by a **Reboot now** that succeeds, or by monitoring seeing the device's uptime
reset (a crash, a power cut, a firmware upgrade, a reboot from its own
console) — so the device is not taken down a second time for nothing. The
cancellation is an `asset.reboot_schedule_cancelled` Event on the asset that
says why; no email is sent for it. A **Reboot now** that fails leaves the
booking in place.

Every booked and past reboot, across the fleet, is on
[Events → Calendar](Events#calendar), coloured by how it went; clicking one
opens this device's **System** tab — a pending booking straight into the
**Reboot** dialog to change or cancel it, a reboot that ran into its log.

#### Firmware

Under the agent card, a **switch, access point or firewall** gets a
**Firmware** card ([rule 87](Business-Rules#rule-87)) — the answer to whether
the [Repository](Server-Settings#repository) holds something newer for this
device. It is one of:

- **Not supported** — no upgrade engine for this manufacturer (Fortinet only,
  over HTTPS straight to the device). Images can still be stored. A
  FortiGate HA cluster in any mode but active-passive also reads *Not
  supported*.
- **HA secondary** — the standby member of an active-passive FortiGate
  cluster. The cluster is upgraded as one device from its **primary's** card
  ([rule 129](Business-Rules#rule-129)), and this card links there. While the
  cluster is upgrading, it shows that run's progress.
- **No image** — nothing in the repository for this device's platform, with a
  link to the Repository.
- **Current** — nothing newer than what it runs.
- **No login bound** — an image is available but no device login is bound at
  the model, device-type or manufacturer level (on a FortiGate: no login or API
  token, or the bound integration API token is missing on the integration that
  discovered the gate).
- **Blocked** — an image is available but the device is down, warning,
  recovering, behind a parent that is down, or has no address. Unless the
  address is what is missing, it can still be scheduled for later (below).
- **Upgrade available** — the running version, the image on offer (its
  version, platform and which model node it came from), the login that will be
  used and where it is inherited from.

**Upgrading an HA cluster.** On the primary of an active-passive FortiGate
cluster, the card names every member, and the upgrade covers the whole cluster
([rule 129](Business-Rules#rule-129)). Polaris sends the image once, to the
primary. FortiOS upgrades the secondary first, fails over to it, then reboots
the primary: two reboots, about 10 minutes. Every member is held in
maintenance for the whole run. Before sending anything, Polaris checks that the
gate is the cluster's primary, that every member is present, and that their
configurations are in sync. The run succeeds only once every member is back in
the cluster and in sync, and each other member has rejoined since the upgrade
began. Otherwise it is **unverified**, naming what is missing. HA clusters cannot
be part of a [group upgrade](#group-firmware-upgrades) yet.

A device that is part of a scheduled or running
[group firmware upgrade](#group-firmware-upgrades) shows **Part of a group
upgrade** with a link to the group. The group schedules it, so it cannot be
scheduled on its own here.

**Upgrade firmware to …** needs **Read-Write on Assets**: whoever may edit an
asset may upgrade it. The card itself shows to anyone who can open the asset;
below Read-Write the facts stay and the button is withheld. Access to the
Repository is not needed to upgrade a device, and Repository Read-Write
alone does not allow it. It opens an **approval dialog** naming the device
(host, serial, running version, login) and the exact image — version, build,
platform, file name, SHA-256, where it is filed, who uploaded it — and, when
the model's backup image is also newer than the device, lets you choose that
instead. Nothing is pushed until you tick that you checked the version and
platform and click **Approve and upgrade**.

**Email notifications.** Under the warning, tick **Email notifications** to have
Polaris email when the upgrade **starts** and when it **finishes** (succeeded,
unverified or failed, with the end of the run log). Who gets it is set exactly
as in an automation's Notify action: **To**, **Cc** and **Bcc** boxes that take
people, addresses, roles, map regions, tags and the device's own recipients
(*Asset's Region Users*, *Asset's L1 Region Users*, *Asset's Responsible
Contacts*) — type a name, or use **Address book** ([Address Book](Address-Book)).
**Send through** picks the email channels that send it (SMTP or Microsoft 365
only; the oldest is ticked unless you choose). Roles, regions and the device's
own recipients are worked out when each email is sent, so a later change of who
holds a role is respected. The dialog starts with what you used for your last
firmware upgrade (or, the first time, yourself). Leave the box clear and no
email is sent.

**Notes.** An optional one-line **Notes** field (up to 500 characters) —
a change number, the reason for the upgrade. It is saved on the asset's
[Events](Events) with the upgrade (when it is booked, changed and started; a
scheduled upgrade passes it on to the run). It is not emailed. Changing a
scheduled upgrade shows its note; clear the field to remove it.

**On a FortiGate** the dialog warns that every network, tunnel and device
behind the gate goes down with it for several minutes, and that Polaris does
**not** check Fortinet's supported upgrade path — only that the image is
newer and fits the gate's platform — so choosing an image that is a supported
step from the running version is up to you. FortiGate upgrades have only been
run on lab gates so far; see the warning on
[Server Settings → Repository](Server-Settings#repository) before using one
on a production gate. The upgrade signs in to the gate itself (its own admin
login, a REST API token, or the API token of the integration that discovered
it), checks the gate's serial and that it is standalone (not HA) before
sending anything, sends the image over the FortiOS REST API — never through
FortiManager — then waits for the reboot and reads the new version back.

While it runs the card shows the stage and, on a switch, the erase / write /
verify percentages, then *Rebooting*, *Verifying new version* and *Waiting
for monitoring to answer*. The device is in a maintenance window for the
duration
([Maintenance Windows](Maintenance-Windows#windows-polaris-opens-for-itself)),
so everything behind a switch or gate is suppressed with it. The last stage is the
window staying open after the device has confirmed its new version: its web
interface, which the upgrade uses, usually answers before the SNMP agent
Polaris monitors it with. The run finishes when monitoring gets its first
answer, or after 10 minutes if it never does. A failed run ends the window
straight away.

**How the version is confirmed.** The upgrade never takes the device's word
from before the reboot. It waits for the device's old web session to be
refused (a FortiGate: for the gate to stop answering and answer again), which
only happens once it has restarted, then signs in afresh and reads the running
version. That can succeed while the device's monitoring
still shows missed polls; the two use different services on the device.
**You must not power-cycle the device while it is writing.**

**Watching and aborting a flash.** While a firmware upgrade runs, it is listed
in the operations panel at the bottom of the nav bar, beside running
discoveries, on every page ([rule 138](Business-Rules#rule-138)). The panel
shows the device (click it to open the asset), the target version, who started
it, the stage it is on and, on a switch, the flash percentage. Anyone who can
open the asset sees it. **Read-Write on Assets** also gets an **✕** that aborts
it. Aborting stops Polaris. It cannot stop a device that has already been told
to flash:

- **Before the device is flashing** (checking the device, uploading,
  checking compatibility), the device is left on its current firmware. A switch
  that already had the image staged has it removed.
- **Once it is flashing** (from *Flashing* on, or on a FortiGate or FortiAP
  once the whole image has been uploaded), the device carries on and reboots
  by itself. Polaris stops following it and ends its maintenance window, so
  alerts may fire while it reboots. Check its version afterwards.

An aborted run ends *failed*. Its transcript, its error and a
`firmware.upgrade_aborted` event on the [Events](Events) page say who
aborted it, at which stage and why. The card's failure line then reads
*Aborted by … during …*.

A run ends *succeeded* (the device came back reporting the image's version),
*unverified* (it came back but Polaris could not confirm the version — check
it on the device) or *failed* (the transcript says at which stage).

A run that stops reporting is ended by Polaris on its own. That happens after
roughly 35 minutes with nothing new in its transcript, or 80 minutes in all
with the default timeouts. It then goes by the firmware version monitoring
reads for the device: if that is the version being installed, the run ends
*succeeded* and its transcript says monitoring confirmed it. Otherwise it ends
*failed*, asking you to check the device by hand. Either way the maintenance
window closes. The
asset's OS/firmware field is not rewritten by the run. It catches up from
what the device itself reports to monitoring: within about a minute for a
FortiSwitch or FortiAP (read from its FortiGate's controller table), on the
next poll for a FortiGate polled over its REST API, and otherwise at the
next discovery. Until it does the card says *Flashed*. The same reading
picks up a firmware change made outside Polaris, so the card stops offering
an upgrade the device already took. **Run history** lists every attempt
with a **View log**.

While the asset is open the card **re-reads its status every 10 minutes**
on its own, and redraws only when something changed, so an expanded Run
history stays open. **Refresh** in the panel footer re-reads it at once. On the phone the upgrade lives in the
asset's OS row instead — see [Mobile and Dash](Mobile-and-Dash#assets-and-networks).

**Scheduling an upgrade for later**
([rule 93](Business-Rules#rule-93)). There is one button, **Upgrade firmware
to …**; its dialog — the device, the exact image, the backup choice, the tick
box — has a **Schedule for later** box under the warning. Leave it clear to
upgrade now; tick it and the dialog asks for a time and who gets the results,
and its button becomes **Schedule upgrade to …**. On a *Blocked* card (the
device is down or behind a down parent right now) the same button opens the
dialog with **Schedule for later** already ticked and locked — it cannot be
upgraded now, but a device that is down this afternoon may be fine at 2 am.
It needs the same **Read-Write on Assets**. Ticking **Schedule for later**
adds:

- **Run at** — a date and time in your browser's time zone (the dialog names
  it). It must be at least a minute ahead and within a year.
- **Email notifications** — ticked and locked: a scheduled upgrade always
  emails someone. The **To** / **Cc** / **Bcc** boxes and **Send through** work
  as above; **To** must reach at least one address when you book.
- If the device is blocked right now, the dialog says why, and that it will be
  checked again when the upgrade is due.

You approve the image when you book, and Polaris pushes **that image** — if a
newer image is made the model's primary before the booked time, the scheduled
upgrade is not started (it does not switch to the newer one), and the
recipients are told. Everything else — the device's health, the login, other
upgrades running nearby — is checked again when the time comes, exactly as for
an upgrade started by hand. A device has at most one scheduled upgrade at a
time.

While it is waiting the card shows the version, the time (in your clock, with
"in N h"), who gets the results and who booked it, with **Change** (a new
time, new recipients, or the other offered image) and **Cancel scheduled
upgrade** (nothing is sent to the device and no email goes out). Once it has
started it can no longer be changed or cancelled.

When the time comes:

- It starts within about a minute, and from there it is an ordinary upgrade:
  the card shows the progress and **Run history** lists it.
- If an upgrade is still running on the same device, on a device above or
  below it, or on its MCLAG peer, it **waits** — the card says what it is
  waiting for — and tries again every minute for up to **2 hours** past the
  booked time, then gives up. So several switches booked for the same minute
  upgrade one after another rather than all but one being turned away.
- If Polaris was not running at the booked time and only gets to it **more than
  15 minutes late**, it is **not started**: an upgrade hours outside the time
  you chose is not the one you approved. Book it again.
- If any other check fails at that moment — the device is down, no login is
  bound, the image is no longer offered or was deleted — it is **not started**
  and is not retried.

**The emails.** Every recipient is emailed when the upgrade is **scheduled**
(and again if its time or image is changed — an address added later gets the
*scheduled* email), when it **starts**, and when there is an outcome: the upgrade *succeeded*, came back *unverified*, *failed* (with the
end of the run log), or was *not started* and why (including *missed* for a
late start, or a restart of Polaris during the upgrade). Each recipient who
has a Polaris account sees the times in their own time zone; other addresses
see the server's. It is sent through the oldest enabled email channel
([Delivery channels](Delivery-Channels)); with no email channel configured,
nothing is sent and an Event on the asset says so. The device name links to
the asset when Polaris knows its own public address.

Booking, changing, cancelling, and a scheduled upgrade that was not started
or whose email could not be sent, each write an Event on the asset.
The phone books, changes and cancels the same way, from the asset's OS row —
see [Mobile and Dash](Mobile-and-Dash#assets-and-networks).

**Managed by** names the integration that owns this asset's monitoring
configuration — whose class settings and stored credential it inherits, whose
discovery sweep can decommission it — with the parent FortiGate appended for a
managed FortiSwitch or FortiAP (`FortiManager: FMG-CORE → YARDS-FG-01`), since
that is the device that actually answers polls for it. An asset nobody
discovered reads `Manual`.

It is one integration, not a list, and it is **not** the answer to "where did
this asset come from". A device can be reported by several systems at once — a
laptop in Active Directory *and* Entra *and* Intune *and* Azure Arc — and every
one of those is a row under [Sources](#sources). For those, the first system to
claim the asset keeps it, so a later integration finding the same device adds a
source without taking over the monitoring configuration. Fortinet-managed
switches and APs are the exception: they are always claimed by the integration
that manages their controller, because that is where their polling comes from.

Charts carry:

- **Maintenance bands** — labelled translucent overlays over window gaps.
- **Severity shading** — the line and dots fade through warning / serious /
  critical wherever the reading enters a tier of an automation watching that
  metric *on that asset*, with dashed labelled reference lines at each in-range
  threshold. The ladder is computed **server-side from the engine's own
  resolver**, so the shading cannot disagree with what actually fires.
- **Grey, not red, for a suppressed miss** — a failure the upstream explains is
  drawn grey ([rule 38b](Business-Rules#rule-38)). Same dive, no accusation.
- **Outages on CPU / memory / storage / interface charts** — those streams
  record nothing for a missed poll, so the chart borrows the response-time
  probe's record: wherever every probe failed, the line dives to the baseline
  and climbs back out, at every range from 1h to 30d. A hole in the line with
  no probe failure behind it — the device answered pings but a CPU poll failed
  — is bridged, not dived: Polaris has no evidence of an outage there. A
  window the series kept reporting through (a Polaris Agent host that pushed
  readings while the probe could not reach it) is not dived either.

The colour of **Down** is not fixed: it is drawn in the covering automation's
own severity ([rule 36](Business-Rules#rule-36)). Red is what `critical` looks
like, and critical is merely the default severity of a seeded down automation.

### Services

A merged unit and process inventory — systemd units / Windows services with
state, and (with *Include processes* ticked) the per-program process inventory
in the same table.

**CPU %** and **Memory** on a service row come from the agent (0.22.0+ for
CPU, and for memory on Windows):

- **CPU %** is the mean since the agent's previous inventory scrape, five
  minutes by default. 100 means one full core, the same scale the process rows
  use, so a busy service on a multi-core host can read above 100. It stays
  **—** until the agent's second scrape after it starts, after the service
  restarts, and while the service is stopped.
- **Memory** is the unit's cgroup on Linux and the service process's working
  set on Windows.
- A **process** row's CPU % is measured the same way (agent 0.22.1+): the
  mean since the previous scrape. An older agent reports each process's
  average since it started, so a long-running process that has just started
  spinning reads low.
- On Windows several services can share one `svchost.exe`. Each of them then
  shows that **whole process's** figures, marked **shared**. Hover the tag for
  the process and how many services it holds. Polaris does not split the
  figure between them.

Two pin columns:

- **Monitor** — a service's log, or a process's CPU/RAM history and logs. On
  Linux a service's log is its journal. On Windows it is the service's
  **Event Log** entries (agent 0.22.0+): the Service Control Manager entries
  that name it in System (started, stopped, crashed, failed to start, startup
  type changed), plus anything it logs under its own name in System or
  Application. Ticking it brings in the newest 50 entries (from each log on
  Windows; from the journal on Linux with agent 0.30.0+), then new ones as
  they happen. An older Linux agent shows only lines written after you tick it.
- **Map** — include it on the [Application Map](Application-Map). A
  **service's** Map box stays greyed out until its Monitor box is ticked, and
  unticking Monitor on a mapped service unmaps it too
  ([rule 206](Business-Rules#rule-206)).

A pinned process can also be given a **log path** — a glob such as
`/var/log/app/*.log` — for agent log collection. It must be an absolute local
path (no network share, device path or `..`), and **setting** one needs
**Assets** Full Read-Write, because the agent reads it with the service's
privileges. Read-Write can still change the log source or clear the path
([rule 107](Business-Rules#rule-107)).

From agent 0.27.0 a matching file that is a **symbolic link, a junction or a
hard link** is skipped, and so is a link in a folder the wildcard matched, so
nobody who can write the log folder can point the agent at a file they could
not read themselves. A link in the part of the path you typed is followed.
The agent's own log names each skipped file. A rotated log is read from the
start of the new file ([rule 119](Business-Rules#rule-119)).

Click a service's name to open its detail panel. It shows the display name,
the **description** (Windows), state, **startup type** in the Services
console's wording (*Automatic (Delayed Start)*, *Manual*, …; the enablement
state on Linux), main process, CPU, memory, the other services sharing its
process, its ports and connections, and its log.

The log's **Refresh** button asks the host's agent for the service's newest
lines straight away instead of waiting for its next one-minute pass; the panel
reloads a few seconds later. This needs agent 0.30.0 or later. With an older
agent, Refresh only reloads what has already arrived and says the agent needs
an upgrade. An empty log says whether the service is **Not monitored** or
monitored with nothing collected yet.

Mapping implies monitoring, one way. Alerting on a service belongs to
[Automations](Automations).

### Software

The programs installed on the host, with their version, publisher, install
date and size. Up to three places can supply the list, and the tab
shows **one at a time**:

| Source | Where it comes from | How fresh |
|---|---|---|
| **Polaris Agent** | Read on the host itself: the *Apps & features* list on Windows (both the 64-bit and 32-bit registry views), the dpkg or rpm package database on Linux | Every six hours |
| **Intune** | Intune's *detected apps* for the device, read during an Entra ID / Intune discovery run when **Read installed software** is ticked on the integration ([Integration-Directory](Integration-Directory)) | Each discovery run, for devices that have checked in since the last read |
| **Azure Arc** | Azure Change Tracking & Inventory, read from Log Analytics during an Azure Arc discovery run when **Installed Software** is on ([Integration-Azure-Arc](Integration-Azure-Arc)) | Each discovery run; an uninstalled program can stay listed for up to three days |

When more than one source has a list, a picker beside **Refresh** chooses
between them; the agent's list is shown first because it reads the host
directly. Beside the **Installed software** heading you see how many programs
the source reported and when it was last read (with a single source, its name
too); a short note under it explains a source's limits.

Things to know:

- **The sources are never merged.** The same program reported by the agent and
  by Intune appears in both lists, and the two can disagree — Intune's
  detected apps include things the agent does not see and vice versa.
- **Intune lists unmanaged apps only on corporate-owned devices.** On a
  personal (BYOD) device it reports the apps Intune deployed and nothing else.
  That is Microsoft's privacy rule, not a failed read.
- **Per-user installs are not on the agent's Windows list** — a program
  installed for one user only (into their profile) is invisible to a service
  reading the machine-wide registry.
- **Two versions, or the 32- and 64-bit builds, of one program are two
  rows.**
- **Arch** and **Size** start hidden; turn them on from the column chooser.
- With no list at all the tab says how to get one: install the agent, or turn
  the read on in an Entra ID or Azure Arc integration.

### Events

The audit history about this asset — its own [Events](Events), plus each of
its alerts firing and clearing — newest first. The table fills the panel and
scrolls on its own, with its column headers held in place; the panel itself
does not scroll on this tab. Above the table's right edge sit **Clear
Filters**, **Refresh** and the rows-per-page picker, in that order. The
header's Screenshot gives way to an **Export** dropdown here (CSV or PDF, this
page or every event for the asset).

### Alerts

This asset's active alerts, above the automations that can trigger for it.
That list leaves out any automation a more-specific one over the same trigger
has carved this device out of ([rule 18](Business-Rules#rule-18), see
[Automations](Automations)) — with **High CPU utilization** on all assets and
**Server High CPU utilization** on servers, a server lists only the second,
because the first never evaluates it. The **Scope** column spells out a
condition-built scope (`Device type equals server`) rather than showing `—`.
**The tab itself strobes** in the colour of the worst of them, so the operator
who opened the panel from a strobing row can see which tab it was about.

The active table is **[select] · Time · Severity · Detail · Message · Actions**.

**Detail is the dimension** — the interface, sensor or mount the alert was
raised for — and it is what makes the list readable: a per-interface automation
on a switch that loses its uplink raises one alert per pinned port, same minute,
same message. Without that column you get two dozen rows that differ in nothing.
Equal timestamps order by dimension **numerically**, so `port2` precedes
`port10`.

**Actions** carries **Acknowledge** (`alerts:write`) and **Clear**
(`alertClear:write`). Clearing ends the alert, stops escalation and runs the
automation's reset actions, so it is confirmed.

The rows work like every other table ([The row menu](#the-row-menu)); there is
no selection bar. Click a row to select it (Ctrl+click adds rows, Shift+click
or a drag selects a range). Click an alert's **message**, or right-click its
row, for its menu: **Acknowledge** and **Clear**, by permission. Right-click a
row that is one of several selected to **Acknowledge** or **Clear** all of
them in one request, with one note.

A purple **MAINT** badge beside the severity means the alert is paused for
planned work: this device is in a maintenance window, or sits behind one that
is. It stays listed but sends no reminders or escalation until the window ends
(see [Dashboard](Dashboard) for the full behaviour). A **Dep. Down** alert
with no MAINT badge is also paused, but by the upstream outage rather than
by maintenance: its reminders and escalation resume once the upstream device
is back (see [rule 78](Business-Rules#rule-78)).

A **grouped** alert (one alert covering several components of this device)
wears a **GROUP** pill beside its severity. Click its message, or double-click
the row, for **Show alerts in this group**, which lists every component the
alert covers. Ones still affected come first, worst first. Ones that have
recovered stay on the list, greyed, with the time they came back. This works
for anyone who can see the tab; it needs no `alerts` permission.

The note prompt is a Polaris modal, never `window.prompt` — the browser box is
unstyled, dead in an installed PWA, suppressed outright by some browsers, and
cannot mark a field required, which a note-requiring automation needs. The
question is a **placeholder, never a value**, so an untouched box submits as no
note at all.

The second table, **This Asset's Automations**, lists the automations whose
scope matches this device: **Name · Trigger · Scope**, where Trigger is the
automation's plain-English sentence — every severity tier included. With
`automationManagement:write`, clicking the name or double-clicking the row
opens the automation in the wizard in place, and a right click shows its
menu (**Edit**).

### Manufacturer

Shown when the asset's manufacturer profile defines **custom widgets**
(Server Settings → Credentials → Manufacturer Profiles). That is the profile
named after the asset's manufacturer, or the one whose **Also applies when**
matches it (see [Monitoring](Monitoring)). One card per widget,
drawn as its type says — a gauge with its threshold ranges, a line over the
last 60 samples, the latest value as text, a table, or a pass/fail state.
A table's rows are named by their index objects, one column each (a VSAN and two WWNs,
an interface number, a name), decoded from the widget's MIB
([rule 210](Business-Rules#rule-210)).

A **table with history** widget is not a card. It is a list under the cards,
one line per row of the device's table: a load balancer's virtual servers, for
example ([rule 202](Business-Rules#rule-202)). Each line shows the row's name,
its state, its address, the firewall that publishes it, and the value
columns the profile chose. The list shows 15 rows a page: choose 25, 50 or 100
at its top right (the choice is kept for you, for every such list), and move
between pages under the table. Type in the box above the
list to filter by name, state, address or firewall. Click a column heading to
sort by it, or type in the box under a heading to filter on that column. With
no column sorted the rows with a problem are first. **Clear Filters** at the
top right empties every filter. Hover the heading row and click
the gear at its right to show, hide, resize or reorder columns. A row shown as
*Down by design* is not up on purpose (the profile names such rows by a
pattern) and is never counted as a problem. Click a name to open that row's page: its current values and a chart per
group of columns, over 1 hour to 30 days. Each chart names its axes and, beside
its title, how the row is polled: the method, the credential's name, how often,
and where that interval is set. Drag across a chart to zoom to that window;
pick a range to return. The camera at a chart's top right copies it as an
image. The back arrow at the top of the
panel returns to the list. Values are plain text: a column's warning and
critical levels feed its automations and never colour the list. A row the device no longer returns stays in the list,
dimmed and marked *not reported*, until its history ages out.

Columns Polaris works out itself sit under a **Looked up by Polaris**
heading, after the device's own columns under **From the device**. They appear
only when the widget ticks them ([rule 202](Business-Rules#rule-202)):
**DNS name**, **Published by** (the firewall that publishes the row, with the
outside address and port), **Network** (the IP management network by name; hover
for its range; *Not in IP management* when none holds the address) and **Asset**
(another asset with the same address). A row's page lists them in a **Looked up
by Polaris** box. When Published by is ticked, a firewall VIP shown on a row is
no longer listed on the **General** tab, which has one **Firewall VIPs** line
saying how many moved, with a link to the list. A VIP that matches no row stays
on the General tab.

A gauge, line or value widget can have a **Warning at** and a **Critical at**
level. Each is marked (a tick on the gauge, a dashed line on the chart — amber
for warning, red for critical) and named in the caption — *Warning state at or
above 16.0 A · Critical at or above 18.0 A*. The card turns amber once the
reading reaches the warning level and red at the critical one. **Warn when** says
which side is the problem for both: *at or above* (load, current, temperature)
or *at or below* (battery capacity, runtime). The levels on their own only colour
the card. To get alerts from them, add an automation on the *Custom widget level*
metric: one automation covers every widget that has levels, each at its own levels
([rule 181](Business-Rules#rule-181)). For a single threshold of your own, use an
automation on the *Custom widget value* metric.

A widget whose unit is **°C** or **°F** is shown in your install's
temperature unit (Server Settings), converted when the two differ; its
min, max and warning threshold convert with it. A widget set to show a
**duration** turns seconds, or SNMP TimeTicks, into hours and minutes
("1 h 23 m"). Both are display only: automations on a widget still compare
the number the device reports.

**A widget polls this asset only when its switch is on.** The switches are in
edit mode: click the pencil at the tab's top right and every manufacturer
widget's card shows a switch at its top right. Off (the default for a new
widget) means Polaris never asks the device for that widget, and outside edit
mode the card is hidden: the tab shows only the widgets switched on for this
asset, with no switches, and its hint says how many are hidden. In edit mode
every widget is shown, switched-off ones included (each says *Polling is off
for this asset*). Each switch is saved at once; click ✓ to leave edit mode. Without the Manufacturer Profiles permission the
pencil only does this, with no layout tools. On means Polaris
polls it as often as the asset's **hardware-sensor** interval (60 seconds by
default), whatever the asset's CPU/memory polling is set to. A UPS can
poll its battery widgets without a CPU/memory stream. Turning a switch on or
off needs `assets:write` and is recorded in the asset's Events. To switch a
widget on for many devices at once, use the widget's **Devices** button on
its manufacturer profile (see [Monitoring](Monitoring)).

Polling uses the first SNMP credential on the asset, in this order: the custom
widget credential, the hardware-sensor credential, the CPU/memory credential,
then the general monitor credential. The tab shows the freshest sample and
says so when none has arrived yet. Widgets from a Generic API integration have
no switch and update with the integration's telemetry.

**Arranging the cards.** With the Manufacturer Profiles permission, a pencil
button sits at the tab's top right. Click it to arrange the cards the way the
Dashboard's **Customize Page** works:
- Drag a card by its **⠿** grip into any column, or onto **Drop here for a
  new column**.
- Click a column's **3/12** button to cycle its width through 3, 4, 6 and 12
  twelfths of the row, and **‹ ›** to move the column.
- Click a card's **1×** button to cycle its height through 1×, 2× and 3×.
- Change how a single-value widget is drawn with the picker on its card:
  **Gauge**, **Line** or **Value** (just the latest reading as text, with
  its unit). This changes the widget itself on the manufacturer profile, so
  it applies on every asset. A widget showing **Table** for a single value
  (it reads "No rows.") can be switched to Value here. State probes, HTTP
  checks and real tables keep their type; change those on the profile.

**Showing a widget as a table column.** A widget that reads rows (a table
widget, or a state probe over a table) has a **Table** button on its card in
edit mode. Click it to put the widget into a table instead of showing it as a
card:
- Pick an existing table (a table with history such as Virtual Servers, or a
  table made earlier) or **Create a new table** and name it.
- Set the **Column heading**. It starts as the widget's name.
- The preview shows the first rows of that table with the new column, from
  this device's last poll. Rows are matched by the device's own row index.
- **Remove from table** takes it back out and returns its card.

The change is saved with the layout when you click ✓. Outside edit mode the
widget then has no card: it is a column of the table, with the same sorting,
column filter, width and gear as the table's other columns, and each row's
page gains a chart for it. Its card returns in edit mode, marked **In table**.
The widget keeps polling, its history and its automations; only where it is
shown changes. A table holds up to 8 added widgets, and a widget is in one
table at a time. A single-value widget (a gauge) has no rows, so it has no
Table button. A row read before the update shows the new columns blank until
the device is next polled.

Click the pencil again (now a ✓) to save, **Cancel** to discard, or **Reset**
then ✓ to go back to the default grid (the tables stay). The arrangement is saved on the
**manufacturer profile**, so every asset of that manufacturer shows the same
layout. A widget added to the profile later appears after the arranged ones
until the layout is edited again. On a phone every column is full width.

### Wireless (access points)

The AP's radios, with the clients connected to each under it, as one expandable
table. The columns are **Radio / Client**, **SSID**, **VLAN**, **Band**,
**Channel**, **Channel utilization**, **IP** and **Power / Signal**. A radio row
carries its band, channel and width, channel utilization and transmit power; a
client row carries its name (the matched device, else its MAC), the SSID it
joined, its VLAN, IP and signal. Transmit power is shown **as the source reported
it** — a percentage of the radio's ceiling from the controller, and the AP's own
MIB integers with no unit, because that MIB publishes none.

A client's signal is coloured by how strong it is, on the same bands the
Device Map uses for a wireless mesh link: −65 dBm or better is left in the
normal text colour, −66 to −72 is **warning** (yellow), −73 to −80 is
**serious** (orange) and below −80 is **critical** (red). The bands are fixed:
no automation sets them, and none is raised. The phone's Wireless page colours
the dBm the same way.

Radios are numbered the way the controller numbers them, from **Radio 1**, even
on an AP Polaris also polls over SNMP (whose MIB counts from 0), so both sources
describe the same radio. Radio slots the controller reports as **Not Exist** are
not listed. A radio's band comes from its type when the type names it
(`802.11be-6G` is 6 GHz), so a 6 GHz radio on a channel that 2.4 or 5 GHz also
uses still reads 6 GHz. A radio in **Monitor** mode or **Disabled** has no type
and no channel; it still reads 6 GHz when its hardware supports only 6 GHz, as
the third radio of a FortiAP 231K or 244K does. A 6 GHz radio set to Monitor
scans and serves no clients: to put SSIDs on it, set that radio to **AP** in
the FortiAP profile on the FortiGate.

**Channel utilization** is how much of the time the radio found its channel busy —
its own traffic, neighbouring networks and interference together — as a bar with the
percentage (blue, amber above 50%, red above 75%). It is the latest reading from the
AP's CPU & memory poll through the controlling FortiGate, so it needs that stream polled
over REST API; hover for when it was read. A dash means no reading in the last hour, or a radio that is not
on a channel (the controller reports channel 0), which is not counted as an idle 0%.
To be told when a radio stays busy, use the **Wireless channel utilization** automation
trigger ([rule 204](Business-Rules#rule-204)).

**Click a radio's name to open its graphs**: channel utilization and connected
clients over time, in a panel over the asset, with one range for both (1h, 12h,
24h, 7d, 30d or Custom; drag across a graph to zoom both). The utilization graph
is shaded and lined at the thresholds of the automations that would alert on this
radio — a rule for another band draws no line, and a fleet-wide rule superseded by
a more specific one, such as one scoped to this AP's model, is not drawn. The
readings are kept as long as the AP's CPU & memory samples. Client counts start
from the update that added the graphs, so earlier history shows utilization only.

Clients that name a radio no radio in the inventory reports are listed at the
bottom under *Not matched to a radio* rather than dropped — usually radios and
clients read a cycle apart.

**Every column filters from its header**, as on the other tables: hover a heading
for the filter box and the gear (show, hide and reorder columns). The
**Radio / Client** filter matches a radio (`Radio 2`), a client's name or part of
its MAC; **SSID** and **Band** offer a pick list; the number columns take a
comparison (`>70` on Channel utilization, `<-70` on Signal, `36` on Channel is
exact). A radio that matches keeps all its clients; otherwise only the matching
clients are shown, under their radio, and every radio the filter kept is opened.
Sort, filters and columns are remembered per user, and the filters stay put
across **Poll**. Right-click a row for its menu: open the radio's graphs, open the
matched device, copy a MAC or IP.

An AP whose radio inventory has not arrived yet groups its clients under the
radios they name, so the tab never reads as empty while discovery fills it in. Radios and
their SSIDs come from the discovery run against the controlling FortiGate;
connected clients come from an SNMP walk, which needs the AP's **Interfaces**
stream set to SNMP.

Carries the cadence · freshness · **Poll** row described above, with the
AP's **profile** (`Profile: <name>`) after the heading — the controller's AP
profile that decides these radios, SSIDs and power, the same value as the
General tab's *AP Profile* row. It appears once a discovery run against the
controlling FortiGate has recorded it.

A **mesh role** label follows the profile when the AP takes part in wireless
mesh:

| Label | When |
|---|---|
| *Mesh root* | another access point in the inventory is connected to this one as a wireless client; hover for the leaf APs' names |
| *Mesh leaf* | the controller reports this AP's uplink as wireless mesh rather than Ethernet; hover for the parent AP's serial |

An AP that is both (a hop in a multi-level mesh) shows both labels; a wired AP
with no AP clients shows neither. These are the same two signals dependency
suppression and the Device Map use to place a mesh leaf under its root AP.

### MAC Table (switches)

The switch's layer-2 forwarding database, grouped **interface-first** — the
question is "what is on port 32", not "where is this MAC". Each port is one
expandable row carrying its MAC count and the reading that count supports: one
learned address is an access port, many are an uplink or trunk. Only `learned`
entries count toward that; the bridge's own address and static entries render
but say nothing about what is reachable through the port.

Each port's row also says what the port is **configured** to carry: its
**Native** VLAN and its **Tagged** VLANs, as pills (more than six tagged show
as *+N more*, with the full list on hover; a port allowed every VLAN reads
*Tagged all*). That is the port's setting, read from the switch's interface
table. The **VLAN** column on each entry is different: it is the VLAN that
address was learned in.

Entries on ports Polaris could not resolve to an interface are **hidden behind a
count and a Show link**, not dropped. On a FortiSwitch these are the trunk/LAG
pseudo-ports, which publish no port-to-interface mapping, so every address
behind a trunk lands there unattributable and would swamp the real per-port rows.

The **VLAN** column shows the VLAN by name, as a pill (hover for the number),
named the same way as on the Interfaces table. A FortiSwitch's forwarding
table reports no VLAN at all, so on an **access port** Polaris fills in the
port's native VLAN, which is the only VLAN that port carries. Those pills
have a **dashed** border, and their hover says the VLAN was inferred. Entries
on a trunk port keep a dash, because the switch does not say which of the
trunk's VLANs they were learned in.

A **filter box**, like the ARP Table's, matches a MAC, interface name, VLAN
number or name, status or matched hostname, and the count in the heading becomes *N of M
entries*. It matches partial text (see [Filtering by part of a MAC or IP](#filtering-by-part-of-a-mac-or-ip)). It filters whatever is shown, so the unresolved-port entries are only
searched once you have clicked **Show**. The filter stays put across
**Poll**.

This is collected over SNMP on the system-info cadence. **A switch polled
through its parent FortiGate reports none** — the empty state says so, and tells
you when the last pass ran, so "scraped and genuinely empty" stays distinct from
"never scraped".

Carries the cadence · freshness · **Poll** row described above. An unmonitored
switch shows no cadence at all: nothing refreshes a forwarding database except
the system-info pass, and discovery does not fill in for it.

### Fibre Channel (FC switches and the servers on them)

Shown on a Cisco MDS fibre-channel switch monitored over SNMP, and on any server
Polaris has matched to one of its ports. It needs three things:

- **The Cisco MIBs uploaded** in the MIB Database: `CISCO-FC-FE-MIB`,
  `CISCO-NS-MIB` and `CISCO-FDMI-MIB`, plus the modules they import
  (`CISCO-SMI`, `CISCO-TC`, `CISCO-ST-TC`, `CISCO-VSAN-MIB`, `CISCO-ZS-MIB`,
  `CISCO-IF-EXTENSION-MIB`, `INET-ADDRESS-MIB`). Polaris reads these tables by
  name from the MIBs you upload; without them the tab doesn't appear.
- **The switch's interfaces, LLDP or storage stream** turned on.
- **One system-info poll** after both of the above, which fills the tab in.

The heading says when the tab's rows were last read, and a badge beside it
says how they are read, in the same words as the badges on the CPU and memory
charts: the polling method, how often, and where that setting comes from. On a
switch that is one badge, for the switch's own polls. On a server there is one
badge per switch it is logged into, named, because those rows come from the
switch's polls, plus one for the server's own HBA ports: vCenter (its
discovery interval and the vCenter integration) or the Polaris Agent. The
"last read" time turns amber once it is older than the most frequent of them.

**On the switch:** one row per port in use. Each row shows:

- **Device**: the device logged into the port. This is a link when it matched an
  asset; otherwise it is the name the device registered.
- **Port WWN** and **VSAN**.
- **HBA / OS**: the host's HBA model, firmware, driver and operating system, as
  the HBA reported them.
- **Error counters**: link failures, sync losses, signal losses, invalid
  transmission words and CRC errors. Non-zero corruption counts are amber.

The error counts are the switch's totals since its counters were last cleared,
not a rate. A port with error history but nothing logged in now reads *nothing
logged in*, which usually means something was unplugged. Ports with neither
history nor a device are listed in one line underneath.

**On a server:** one section per switch the server is connected to, labelled
Fabric A, Fabric B and so on. Each section lists the server's HBA ports there:

- the port WWN;
- the switch port it lands on;
- the HBA, firmware, driver and OS;
- that link's error counters.

Under each section, the other devices on the same switch and VSAN that
registered no HBA, which are usually the storage array's ports (for example
*ARRAY01-ct0*). If only one switch in Polaris sees the server, a warning says so.
Either the server has no second path, or the other switch isn't monitored.

**HBA ports this host reports** appears when the server reports its own HBAs.
The Polaris Agent reports them on Linux and Windows (agent 0.29.0 and later),
and vCenter reports them for ESXi hosts, refreshed by vCenter discovery. Each
port shows:

- its WWN, state and speed;
- the fabric it is attached to (Linux), so a server can tell you it is on two
  fabrics even when only one of their switches is monitored;
- the switch port that has it logged in, or *no monitored switch*.

A port that is down on the host is amber.

**How a server is matched**, shown per port as *Matched by*:

- **WWN:** the server itself reports the logged-in WWN. This is exact.
- **Name:** the host name the HBA registered with the switch matches exactly one
  asset's hostname or DNS name.

Two servers claiming one WWN, or two assets matching a name, link nothing
([rule 159](Business-Rules#rule-159)). A device that logs out of a port is
recorded in Events, on the switch, as `asset.fc_logins_changed`: a warning when
a device logged out, info when one only logged in. The message names the port,
the device and its WWN.

**To be alerted when a device drops off the fabric**, create an automation with
an **Event** trigger:

- action pattern `asset.fc_logins_changed`;
- minimum level **warning**;
- a device filter on the switch, if you only want some of them.

See [Automation Triggers](Automation-Triggers#event).

### ARP Table (firewalls)

The gate's layer-3 neighbour cache, grouped interface-first. Headed by the
cadence · freshness · **Poll** row described above, plus:

- A **range selector** — Current / 1h / 12h / 24h / 7d / 30d. **Current** is
  only what the most recent read found; an entry the gate has since aged out
  appears under the time ranges, not here. An option past your configured
  retention is **disabled rather than hidden**, so you can see it exists and is
  not being kept.
- A filter over IP / MAC / interface / matched hostname — what brings an
  operator here is a lookup, not a survey. It matches partial text (see
  [Filtering by part of a MAC or IP](#filtering-by-part-of-a-mac-or-ip)).
- A **disclaimer** that each read is a snapshot of a cache the gate ages out in
  roughly 1–5 minutes. Short-lived entries can be missing entirely, and an
  absent address was not necessarily absent from the network.

Unlike the other two, this table has a **second writer**: discovery reads it on
every cycle. So an unmonitored gate still shows a cadence — its integration's
poll interval, typically 12 hours rather than the 10 minutes a monitored one
gets. The stated figure is always the one that actually applies to this device.

A historical range adds a *Last seen* column; Current omits it because every row
shares one instant.

The rows work like every other table ([The row menu](#the-row-menu)). Click a
row to select it. Click its **address**, or double-click the row, to open the
device the entry matched. Right-click the row for **Open device**, **Copy IP
address** and **Copy MAC address**. An entry that matched no device has
nothing to open, so a click on its address shows the copy menu.

### A firewall's Wireless and MAC Table

A FortiGate that manages FortiAPs gets a **Wireless** tab, and one that manages
FortiSwitches gets a **MAC Table** tab. Each gathers what its children already
hold, so "where is this device on the site" can be answered from the gate
without opening every switch and AP. A gate that manages neither has neither
tab.

Each tab has **one group per access point or switch**. The group row names the
device (click it to open that device), with its address, model, count and when
it was last polled. Inside are the same rows that device's own Wireless or MAC
Table tab shows:

- **Wireless:** the access point's own [Wireless table](#wireless-access-points)
  — its radios with their utilization, and the clients under each — under a
  heading row per AP that starts collapsed. Click the arrow to open it, the AP's
  name to open the AP, a radio's name to open that radio's graphs. The same
  header filters apply, and the **Access point / Radio / Client** filter also
  matches an AP's name, address, model or serial, so typing `231g` shows every
  FortiAP-231G with all its radios and clients.
- **MAC Table:** each entry's MAC, port (with the port's configured **Native**
  and **Tagged** VLANs under its name), the VLAN it was learned in (filled in
  on access ports as on a switch's own tab), status and matched device. Trunk / LAG pseudo-port entries
  are hidden behind **Show**. A switch reporting no entries, or one that is not
  monitored, says so.

A device counts as this firewall's child when its controller stamp names the
gate, the same rule the [Device Map](Device-Map) uses to draw the gate's
switches and APs.

On the MAC Table, the **filter box** matches the rows (entry MAC, IP, port, VLAN
or matched hostname) **and the switches themselves**: their hostname, IP or model.
Typing a switch's name, address or model shows that switch with all its rows.

There is **no Poll button**. Every row belongs to the AP or switch that
reported it, and polling the firewall re-reads none of them. Each group states
its own age, and the heading shows the newest.

### Filtering by part of a MAC or IP

Every filter box on the MAC Table and ARP Table tabs, and the Wireless table's
**Radio / Client** and **IP** column filters, on a firewall, switch or access
point, match **partial text**:

- **An IP:** any fragment, including middle octets. `41.30` finds `10.41.30.105`.
- **A MAC, with separators:** `a0:12`, `a0-12` and `a0.12` all find
  `02:5A:A0:12:00:01`.
- **A MAC without separators:** `a012` finds it too. A fragment typed without
  separators must line up with whole octets, so `a0` does not match `BA:01`.

### IPsec (FortiGate firewalls)

The gate's IPsec tunnels and **who is connected through them**. Headed by the
cadence · freshness · **Poll** row described above, and the same snapshot
disclaimer: ADVPN shortcuts form on demand and tear down when idle, and remote
users come and go, so a peer missing here may simply not have been connected
when the gate was last read.

**Tunnels & peers** lists every configured phase-1 tunnel — site-to-site
tunnels and dial-up templates — with its status, remote gateway, the interface
it rides (with the tunnel interface's own address under it) and its byte
counters. A site-to-site tunnel's **Device** column links to the gate at its
far end when Polaris knows an asset at that remote gateway. When the far end
is an HA pair, both members carry the cluster's addresses; the link goes to
the active member, never the standby (the same holds for a peer's **Device**
below). Under each tunnel, marked with the tree line, are the peers connected
through it:

- On an **ADVPN hub**, each spoke dialled into the hub's template, shown as
  **ADVPN spoke**. A dial-up template's status reads **dynamic** (it is
  working as configured whether or not anyone is on it) and its second line
  says how many peers are connected. That count includes the FortiClient
  users connected through the template, although they are listed under
  **Remote access** rather than under the template.
- On an **ADVPN spoke**, each on-demand shortcut to another spoke, shown as
  **ADVPN shortcut**. A quiet spoke has none, which is normal.
- A site dialled into a dial-up template that is not ADVPN shows as **Dial-up
  peer**.

**Dial-up templates start collapsed.** A template with peers under it has a
▶ before its name; click it to show the peers (▼ hides them again). Polaris
remembers which templates you opened, per gate.

**A dial-up template's Up, In and Out describe its sessions.** The gate keeps
no uptime or traffic counters for a template itself, so **Up** shows how long
its longest-connected session has been up, and **In** / **Out** show a running
total of the traffic of every session that has used the template since Polaris
started counting. When a session ends, its traffic stays in the total. Hover
over the figure to see when counting started. A session that connects and
disconnects between two reads of the gate is not counted. See
[rule 196](Business-Rules#rule-196).

Each peer row carries its **remote gateway** (the peer's public / underlay
address), its **tunnel IP** (its overlay or assigned address), how long it
has been **up**, and its traffic. The **Device** column links to the peer's
own asset when Polaris knows an asset at either address — the remote gateway
is tried first, then the tunnel IP, against each asset's primary address and
the interface addresses Polaris has recorded for it. Otherwise it shows the
IKE identity the peer presented, which is usually its own name. A peer behind
NAT links only when its public address is one Polaris has recorded on that
asset.

**Every column sorts and filters**, as in the other asset tables, and your
sort and filters are remembered. With a sort or a filter active the tree
flattens, every matching peer is shown whether or not its template is
collapsed, and each peer's second line names the tunnel it is connected
through. The **Tunnel / peer** filter matches a row's name, its kind (*ADVPN
spoke*, *Site-to-site*…), the tunnel a peer hangs off and the peer's IKE
identity.

**Pinning and history.** The **1m** checkbox on a tunnel row polls that
tunnel every minute and keeps its history — what an IPsec tunnel automation
reads. It is also checked when the tunnel's *interface* is pinned; clearing
it stops both. Peers are not pinnable: they come and go with traffic. Click a
tunnel's name for its status and throughput charts.

The rows work like every other table ([The row menu](#the-row-menu)): click a
row to select it, click its **name** or double-click the row to open it, and
right-click the row for its menu. A tunnel opens its charts, and its menu adds
**Open device** when its far end is a known asset. A peer opens its device;
with no device known it opens the tunnel it hangs off.

**Remote access** lists FortiClient users: those on an IPsec dial-up tunnel
(one using XAuth or EAP, or built by the FortiClient wizard) and, on firmware
that still offers it, those on SSL-VPN. Each row shows the user, the
connection type, the tunnel, the address they connected from, the address
they were assigned, how long they have been connected, and their traffic.
It sorts and filters the same way.

The tab works the same for a gate managed through FortiManager and a
standalone FortiGate integration. It needs the gate to be monitored with
FortiOS REST API access — the IPsec read runs over the REST API even when the
gate's interfaces are polled over SNMP — and it is refreshed on the gate's
system-info cadence. The REST credential needs read access to VPN monitoring;
SSL-VPN sessions are read separately, so a credential that can see one and not
the other still fills in the half it can see.

#### Exporting the IPsec tab

The header's **Export** button opens a dialog that asks what to export:

- **Format** — **PDF** or **CSV**.
- **Tunnels & ADVPN sessions** — every tunnel, and under it a list of each
  tunnel that has sessions connected through it (an ADVPN hub's dial-up
  template, a spoke's shortcuts), with its interface and session count. Tick
  a tunnel to list its connected sessions under it; leave it unticked and it
  exports collapsed, as one row with its session count. **Expand all** and
  **Collapse all** set every tick at once. The ticks start the way the tab
  shows them.
- **Remote access sessions** — every FortiClient user.
- **Interfaces carrying IPsec tunnels** — each interface a tunnel rides,
  with its address, status and speed, and the tunnels on it.

Every row from the gate's last read is exported, whatever the tables are
sorted or filtered to on screen. The PDF carries the columns the tab shows,
plus each session's IKE peer ID and when it connected. The CSV carries every
field Polaris holds, including the parent tunnel, the matched device's
address, when each session was first and last seen, the tunnel's phase-2
selector count and whether it is polled every minute. Byte counts are plain
numbers so a spreadsheet can add them up. The format and section choices are
remembered for next time.

### Translations (FortiGate firewalls)

A FortiGate's own **VIPs and virtual servers** — every address translation it
publishes, as the last discovery run read it from FortiManager or from the
gate directly. The tab appears only on a FortiGate that has at least one.

Columns: **Name**, **Type** (*VIP* with *port forward*, *static NAT* or
*range* under it, or *Virtual server* with its server type and load-balance
method), **External** (address, and port on a port forward), **Interface**,
**Protocol**, **Maps to**, **Device**, **Network** and **Comment**. A VIP with
several mapped ranges lists each on its own line.

**Device** and **Network** are Polaris's lookups, not the gate's
configuration. Device is the asset in the inventory at the mapped address (or
*N devices* across a small range). Network is the IP-management network that
holds the address, chosen for this gate, so the same private range at two
sites resolves to the right one. An address no network holds reads **Not in
IP management** in amber: these are the VIPs that point somewhere IP
management does not know about. Without permission to read networks, the
Network column is not shown.

A virtual server's real servers sit under it: click **▶** to open them. Each
shows its address and port, whether it is *active* or *disabled*, and its own
Device and Network. Sorting or filtering lists every row on its own, each real
server naming its virtual server. Click a name to open its device, or its
network when there is no device.

The tab is read on every discovery run, so it has no Poll button. If a gate's
VIP read fails, the tab keeps what it showed before. Adding or removing VIPs is
recorded as an event on the gate. See [rule 215](Business-Rules#rule-215).

### SD-WAN (FortiGate firewalls)

Shown on a monitored FortiGate that reported SD-WAN data, with the **SD-WAN**
toggle on its integration. Three sections: **SD-WAN Members** (the WAN members
and overlays, grouped by zone, with per-health-check state), **SD-WAN Rules**
(the service rules in the gate's own priority order, selected member
highlighted) and **Performance SLA** (latency, jitter and packet-loss charts per
health check). One member legend above the Performance SLA charts drives all
three: click a member to hide or show it, double-click to show only that
member, and **Show all** brings everything back. A Performance SLA chart's
camera draws that legend into the image too — a colour swatch beside each
member it shows — so a pasted chart says which line is which.

The members table lists what the gate reported on its **most recent** SD-WAN
poll. When you remove an interface from an SD-WAN zone (or delete a health
check) on the FortiGate, it drops off the table at the next poll. The
Performance SLA charts and their legend keep it while its detail samples are
retained (7 days by default), so you can still see how it behaved before the
change.

Each member's **Health Check Status** strip covers the **last 30 minutes**, one
segment per SD-WAN poll. Each segment is one colour, or split in two:

- **Red** — a health check reported the member dead at that poll.
- **Yellow** — the member was alive on every health check, but its latency,
  jitter or loss was above a health check's own SLA target.
- **Split** (cut corner to corner, red or yellow above the diagonal, green
  below) — red or yellow by the rules above, but at least one other health
  check still had the member alive and within its SLA targets at that poll.
  One failing performance monitor on an otherwise healthy link reads as split,
  not dead.
- **A severity colour** — the member was alive and within its SLA targets, but
  the reading crosses a severity level of one of your SD-WAN
  [automations](Automation-Triggers#sd-wan). The colour is that severity's.
  Automations filtered to other health checks or members do not colour it.
- **Green** — alive, within its SLA targets, and no automation level crossed.

Hover a segment for its time and state: *down*, *out of SLA*, *down in some
health checks, up in others*, *out of SLA in some health checks, in SLA in
others*, or *up — warning by automation*. Under that, one line per health check
says why: down, out of SLA with the reading that broke the target (for example
*latency 372.86ms / SLA 150ms over target*), in SLA, or up with no SLA target
set. A segment coloured by an automation also names the reading and the level it
crossed. A poll that never ran leaves no segment.

The dot beside each **Member** name is its health right now. It is **red** only
when every health check calls the member dead. It is **yellow** when some health
checks call it dead while others still have it alive, or when it is alive but
over a health check's SLA target. Otherwise it is **green**. Hover it to see how
many health checks are down or out of SLA. The phone app colours the dot the
same way.

The **Health Checks** column has one pill per health check with its latest
latency. The dot is green while the health check has the member alive and red
when it calls it dead; a pill turns **yellow** when the member is alive but over
that health check's SLA target, matching the strip. Hover a pill for its
latency, jitter and loss against each SLA target. **Click a pill** to switch the
Performance SLA graphs below to that health check, showing only that member
(**Show all** in the legend brings the others back).

A member's **Link** column is its interface's link state, except for an IPsec
overlay: a tunnel has no physical link, so an overlay shows its **IPsec tunnel
status** instead — *tunnel up*, *tunnel down*, *partial* (some phase-2
selectors down) or *dial-up* (a hub's dial-up tunnel, which has no single
state). It reads the tunnel's newest status from the last 24 hours, and shows
**—** when there is none, for example on a gate polled only over SNMP.

Each section states **where its data came from and how old it is** — the polling
method, transport and cadence, then `updated 8m ago`, amber with a ⚠ once the
reading is older than one cadence, exactly as on the snapshot tabs above. Each
states its **own** age rather than the device's last poll: the rules table and
the health-check metrics are separate reads on the same pass, and one can land
while the other fails. A failed rules read keeps the rules table as it was
rather than emptying it. A section that has never been collected says so
instead of showing nothing.

SD-WAN has its own polling pass, separate from interfaces: every 60 seconds by
default, set per integration by the SD-WAN tab's **Polling Interval** (see
[Integration-Fortinet](Integration-Fortinet)). The only way to re-read SD-WAN on
demand is `POST /assets/:id/probe-now` over the [API](API), which runs it along
with the probe. Nothing in the UI does: the snapshot tabs' **Poll** re-reads
system info only, and the mobile asset sheet's refresh just reloads what
Polaris already has stored.

### Path Monitor (hosts with the Polaris Agent)

The tab is labelled **Paths**. Shown on a host that runs at least one
[path check](Path-Monitor). A table lists every check the host runs; click one to see its **Latency**
(with optional DNS / Connect / TLS / TTFB lines and any automation SLA shaded),
**Availability**, **HTTP status**, the **Latest result** (body fingerprint and
size, TLS issuer, the certificate's validity period and days to expiry, error
text, and a body excerpt when one was kept) and the **Path** — the traceroute, each hop linked to the device
Polaris monitors at that address, with changed hops marked against the previous
trace. These results describe the path from this host; they never change the
host's own Up / Down. The path graph has an **Export** menu (screenshot, PDF or
Visio) — see [Exporting the path graph](Path-Monitor#exporting-the-path-graph).

### Sources

Every `AssetSource` row — one per system that reported this device — with what
each one said, side by side. This is where you go when a field looks wrong: the
projection shows the highest-priority source's answer, and this tab shows all of
them.

A source that **no longer finds the device** — a computer deleted from Active Directory, a
device removed from Entra ID, a VM gone from vCenter, a switch dropped from its FortiGate —
keeps its card with a **Missing** badge in place of Enabled / Connected, a **Missing since**
date, and the values it last reported, dimmed. The **Reported state by source** summary above
the cards lists it on a **Missing** line. The card returns to normal if the source reports the
device again, and otherwise stays until the asset is deleted. Missing is information only: the
asset is decommissioned only where the integration's decommission option says so
([rule 200](Business-Rules#rule-200)).

It also hosts the **merge** flow. Per-field winners are pre-selected from the
Sources priority order, with the winning column badged *higher-ranked source*
and one line naming which two sources decided it. Two rules outrank the order:
**an empty value never overwrites a filled one**, and for Type the `other`
catch-all counts as empty — so a specific type on either side wins, and no merge
path writes `other` over a real type.

**MAC addresses on this asset** (shown when the asset has two or more MACs)
lists each MAC with the address it last held, the VLAN of that address's network,
the FortiGate that saw it and when it was first and last seen. When several
devices that share a name ended up on one asset, select their rows (click a row;
right-click for the menu) and choose **Split each into its own asset**, or use a
row's **Split** button. Each MAC becomes its own asset named after this one plus
the last three octets of its MAC (*iPhone-717C43*), taking the addresses on it,
their IP history and any DHCP reservation on it; monitoring, credentials, tags
and notes stay here. This asset is renamed the same way when its name came from
discovery ([rule 91](Business-Rules#rule-91)). The primary MAC, and a MAC the
device reports as its own, cannot be split. Splitting needs Read-Write on Assets
for this asset; **Merge asset** puts them back together.

Below the source cards, **Firewall Sightings** lists each FortiGate that has
handed the device an address: one row per gate and kind, so a gate that holds
both a DHCP reservation and a lease for the device shows both, each with its
address, network and VLAN. Click a FortiGate name to open that firewall (right-click
it, or anywhere on its row, for Open HTTPS / Open SSH and Copy name), and click a
network / VLAN to open that network scrolled to the row's IP address, highlighted
(right-click for Copy name); a gate or network
Polaris does not hold stays plain text. **IP History** lists every address the device has held,
with the **VLAN** of the network each one sits in (hover it for the network's
name and range) and when it was first and last seen.

On this tab, clicking any IP address or MAC address (in the sightings, IP History
or a source card) copies it to the clipboard.

The inverse is **Split**, shown to the admin role on each non-manual source
card of an asset with more than one source: it detaches that
source onto a new asset that starts clean, while monitoring, IP history,
sightings and quarantine stay on the original — the recovery for a bad merge.

On a host with the Polaris Agent, the **Polaris Agent** source card ends with
**Pinned SSH thumbprint & TLS certificate**: each SSH host key and TLS
certificate Polaris has pinned on this asset's addresses, with its fingerprint,
key type or certificate subject, and first / last seen. "Nothing pinned yet"
means Polaris has not connected to it over SSH (or WinRM over HTTPS) since the
pin was cleared. While the asset is `decommissioned` the same block shows the
**Archived on decommission** copy instead, with the date — those are the pins
that come back when you reactivate it
([business rule 123](Business-Rules#rule-123)).

### Discover Now

**Discover Now** sits in the panel header, right of the device's name (on the
phone, in the menu the name opens). `POST /assets/:id/rediscover` narrows a
discovery run to **one device**. For a FortiSwitch or FortiAP it scopes to the
**controller gate**.

A scoped run never stamps the integration's last-discovery time, never feeds the
duration baseline, and **skips all four asset-only post-sync passes** — agent
auto-deploy, interface/storage auto-monitor, presence verification and directory
sync — which read the database fleet-wide. Auto-deploy in particular would start
agent installs across the whole fleet from one click.

On a FortiGate (and so on its switches and access points) the run is the
gate's **full** discovery, dependency tree included — see
[Discovery → Discover Now on a FortiGate](Discovery#discover-now-on-a-fortigate).
It does not poll: CPU, memory, interfaces, LLDP and the other monitoring
readings keep their own schedules.

If the run cannot start, the toast says why — most often **"A discovery is
already running for …"**: wait for that run to finish (the sidebar shows it),
then try again.

On an Unraid or TrueNAS SCALE VM or container, and on any Proxmox VE node, VM or
container, **Discover Now is disabled**: the integration's own **Discover**
reads the whole host or cluster in one call, so there is nothing cheaper to
scope to.

---

## Adding an asset by hand

**+ Add Asset(s)** opens a menu: **Single asset** (`assets:write`) is the
hand-typed form below; **New discovery** and **Saved discoveries** run an active
scan of IP ranges ([Network Discovery](Network-Discovery), `networkScan`). An
entry your role cannot use is left out of the menu.

In the Single asset form, as you type the IP, a panel underneath
cross-references it and reports, in this order:

1. **Any asset that already carries it as a primary IP**, in the warning colour
   — that is a duplicate you are about to create.
2. The containing network.
3. The gate the address sits behind, **and why that gate is believed** — its ARP
   table resolved it / it serves the network's DHCP / a device was sighted
   behind it.
4. The lease or reservation already on it, phrased from `sourceType` **and**
   `dhcpBinding` together: *"In use by a managed FortiAP … the gate leases it
   dynamically."*
5. The switch port its MAC was learned on, and the AP a wireless station on it
   is associated to.

**Use these details** fills MAC, hostname, location and coordinates — but only
into fields you left blank, and coordinates only as a complete pair. The panel
reports; it never writes.

A section your role cannot read says **"Not shown"**, never "none found".

---

### If the address is already in use

Saving an asset with an IP — on create, or when you change the IP in the edit
form — first checks whether another network-present asset already records that
address. If one does, a dialog names it (type, status, when its address was last
confirmed, whether it is pinned) and asks how to proceed:

- **Save & submit for conflict review** saves your record and raises a
  [Duplicate IP conflict](Conflict-Resolution#checked-when-you-save-not-just-every-ten-minutes)
  immediately, so it is in the queue — and alerting — without waiting for the
  ten-minute sweep.
- **Save & review merge with …** appears only if you hold Assets **full
  read-write** and exactly one other asset currently holds the address. It saves,
  then opens the merge review between the two records — for when the "other
  asset" is the same device recorded twice.
- **Cancel** writes nothing.

A record whose address claim has gone stale is listed for information but does
not count as a collision. Re-saving an asset without changing its IP asks nothing.

### Changing or clearing an asset's IP

The IP Address field in the edit form overrides what discovery reports.

| You | Then |
|---|---|
| **type a different address** | it is pinned (*overridden* on the details page). Discovery reporting the same address releases the pin; a different one raises an [IP override conflict](Conflict-Resolution#ip-override-conflicts) |
| **clear the field** on an asset that has an address | the asset has **no address** and stays that way (*cleared* on the details page). Discovery cannot put one back; an address it reports raises the same conflict, where **Accept** takes it and **Reject** keeps the asset blank |
| **click Revert to discovered IP** (shown under a pinned or cleared field) | the pin is released and the asset takes whatever discovery reports, on save |

Each of the three also releases a pinned primary address. To monitor a device
on one of the addresses it already has, use **Set as primary** in its
[IPs list](#addresses-and-the-primary-address) instead.

Saving the form while the field is already empty changes nothing, so editing
another field on an asset with no address never pins it blank.

**Manufacturer** is kept the same way as Hostname
([rule 201](Business-Rules#rule-201)). Type a different manufacturer and it is
pinned: discovery no longer changes it, and the details page marks it
*overridden*. Clear the field and save to go back to the discovered
manufacturer. Saving the form without changing the field pins nothing. This is
how a virtual appliance that vCenter reports as "VMware" is given its real
vendor, so that vendor's manufacturer profile applies to it.

## Still blocked on a FortiGate

Releasing a quarantine lifts the block on every FortiGate that holds it. If one of them
cannot be reached at that moment, the release still goes ahead: the asset's status and
monitoring come back, and the toast tells you which gate was missed. The device is then
still blocked at that one site ([rule 165](Business-Rules#rule-165)).

The asset's **Quarantine** tab shows this under **Still blocked on**, with the FortiGate,
when the release failed there, when Polaris last tried, and why it failed. Polaris retries
by itself — 15 minutes after the failure, then less often, up to every six hours — and
the entry disappears when the block is gone.

| | |
|---|---|
| **Retry** | try that FortiGate again now |
| **Dismiss** | stop tracking it. This does **not** remove anything from the FortiGate; use it once you have removed the entry there yourself, or the FortiGate no longer exists. It is recorded in Events |

Both need `assetsQuarantine:write`. Quarantining the asset again clears the entry for any
FortiGate the new quarantine reaches.

An asset with anything under **Still blocked on** cannot be deleted — clear or dismiss the
entries first. If it is merged into another asset, the entries move to the asset that
remains. The same goes for a quarantine: merging a quarantined asset into another leaves
the remaining asset quarantined (Events records it as *quarantine carried*), and choosing
the other record's Status in the merge dialog does not lift a quarantine.

## Deleting an asset

Three ways in, all `assets:write` and all the same act:

- the row menu's **Delete**, on the list;
- **Delete Asset**, at the bottom-left of the **edit modal** — so a device you
  opened to fix, and then decided should not exist, does not have to be found
  again in the list; or
- **Delete** in the selection's menu (right-click a selected row), for many at
  once.

The first two ask you to confirm **by hostname** first, over the top of whatever
you had open; cancelling leaves the edit modal and anything you had typed in it
exactly as it was. Confirming closes the modal, closes the detail panel if it
was showing that device, and removes the record. The bulk delete confirms once,
with the count.

**There is no undo.** The asset's history goes with it — samples, alerts,
sightings. If the device is simply gone from the network rather than gone from
the business, set its **State** to `decommissioned` instead: that stops polling
and keeps the record. A device a source still discovers will also come back on
the next discovery run, as a new record with no history.

**If the device has the Polaris Agent installed**, the delete stops to tell you first
([rule 163](Business-Rules#rule-163)). Deleting the record does not remove the agent: it
keeps running on the host, Polaris stops accepting it, and the Uninstall button goes with
the record. You are offered three things:

| | |
|---|---|
| **Uninstall, then delete** | Polaris uninstalls the agent and deletes the record once the agent is gone. Needs `agentDeploy:write`; without it the button is locked and says why |
| **Delete anyway** | the record is deleted and the agent is left on the host, to be removed there. Polaris writes a warning Event naming the host |
| **Cancel** | nothing happens |

If the uninstall fails — the host is off, or there is no credential on file — **nothing is
deleted**. You are shown the reason and asked again. On a bulk delete the question names
each host that failed and adds **Delete the other N only**, which deletes everything
except those hosts.

The delete also cleans up after the device ([rule 157](Business-Rules#rule-157)): it is
removed from every path check, contact and maintenance schedule it was pinned to; its log
rules and process log settings are deleted; and anything still queued for its Polaris Agent
is withdrawn. An automation that was scoped to exactly this device keeps naming it and stops
matching — open it in the wizard to re-aim or delete it. **Merging** is not deleting: when one
record is merged into another, those same pins, automations and settings move to the survivor.

Two things the delete does for you, and one it refuses:

- a managed switch or AP gives its **infrastructure reservation** back first,
  while the address is still readable off the record;
- the deletion is written to [Events](Events) as `asset.deleted`, named;
- a **quarantined** asset is refused outright — release the quarantine first,
  or the MAC block stays on the firewalls with nothing left in Polaris that
  remembers how to lift it.

---

## The Settings modal

**Settings** on the toolbar — shown to the **admin** role — one modal with
three tabs:

- **General** — [Asset Lifecycle](#asset-lifecycle) and
  [Reboots & Firmware Upgrades](#reboots--firmware-upgrades).
- **Monitoring** — [Manual Monitoring](#manual-monitoring) and
  [Class Overrides](#class-overrides).
- **Mass Pinning** — [Mass Pinning](#mass-pinning). It loads only when you open
  the tab.

Each section keeps its own Save button. Deleting a class override redraws the
modal on the same tab.

### Asset Lifecycle

Two fields:

- **Auto-Decommission Threshold (months)** — an asset whose *Last Seen* is
  older than this is moved to `decommissioned`. A daily job; `0` turns it off,
  and an asset in a maintenance window is never auto-decommissioned.
- **IP History Retention (days)** — IP address history older than this is
  removed. `0` keeps it indefinitely.

### Reboots & Firmware Upgrades

Install-wide rules for reboots and firmware upgrades, saved together. Only an
administrator (Full Read-Write on **Asset monitoring settings**) can change
them; everyone else who opens the modal sees whether they are on.

- **Require Reboot Reason** — the [Reboot](#reboot) dialog always
  has a **Reason** field; ticked, a reboot or a scheduled reboot without one is
  refused — in the dialog, on the phone and over the API
  ([rule 115](Business-Rules#rule-115)). Reboots booked before you turned it on
  still run, and a reboot an automation books gives the automation's name as its
  reason. While it is on and the device has an active alert, the dialog opens
  with that alert as the reason (the most severe, then the newest, with a count
  of any others) — change it if the reboot is for something else. Turning it
  on or off is recorded as an Event. (This was on Server
  Settings → Customization until 2026-12-08.)

The two below make every reboot and firmware upgrade email someone
([rule 217](Business-Rules#rule-217)):

- **Require Email Notification for Reboot and Firmware Upgrades** — booked, started
  now, or booked by an automation. The **Email notifications** box in the
  [reboot](#reboot) and [firmware upgrade](#firmware) dialogs (desktop and
  phone) is ticked and locked, and a reboot an automation books also sends its
  *scheduled* and *started* emails, not just its result. A reboot or upgrade
  started now through the API with no recipients is refused, unless the list
  below names someone — then it goes to them.
- **Always notify** — **To**, **Cc** and **Bcc**, built like an
  automation's Notify recipients. They are added to every reboot and firmware
  upgrade email, alongside whoever the operator picked. While the switch above
  is on, the [reboot](#reboot) and [firmware upgrade](#firmware) dialogs show
  this list in their To, Cc and Bcc boxes as grey pills with no × — they cannot
  be removed there, and the operator can still add more people around them.
  Adding nobody is fine: the email then goes to this list. Roles, regions and the
  device's own recipients are worked out when each email is sent, so a booking
  made before the setting was turned on hears it too. A group upgrade's summary
  email goes to them as well. Left empty, operators must name a recipient in
  every reboot and upgrade dialog.
- **Delivery** — the email channel(s) the Always notify list is sent through
  (none ticked = the install's default email channel). When an operator's email
  goes through the same channel, the list is simply added to it; when it goes
  through a different one, the list gets its own copy through this Delivery.

### Sources

The drag-to-reorder **learned-location priority list** behind the **Location**
column ([rule 22](Business-Rules#rule-22)). Contributors come from the server
catalogue, each with a "what this contributes" hint, so a new source kind needs
no client change. Two kinds exist: **field** contributors carry a real location
string; **label** contributors contribute their own name.

The same order decides the merge modal's per-field defaults. An unranked kind
ranks **last** there, never first.

One invariant is worth knowing because its failure mode is silent: **a source
blob may never be built from the projection's own output.** Doing so launders
one source's value into another's — an AD OU path lands in a FortiGate-sourced
field and gains another prefix every cycle.

### Manual Monitoring

The polling-method tier for **orphan assets** — ones with no integration behind
them. Accepts every method except `fortimanager` (an orphan has no FortiManager
to ask), since it must cover any source.

### Class Overrides

Per-(source kind, asset class) polling and credential overrides, one tier above
the integration's own settings. See [Polling methods](Polling-Methods).

### Mass Pinning

The manual way to **pin and unpin** interfaces, IPsec tunnels, storage mounts
and services across many devices at once. It is the subtractive counterpart to the
integrations' auto-monitor pass, which is additive only by design.

It mounts the shared condition builder over the automations device vocabulary,
lists the matched assets' inventory aggregated by name with **tri-state**
checkboxes (checked = pinned on every reporting device, partial = some),
expandable to per-device checkboxes, and **stages** edits until one Apply.

The aggregate-row click cycle is explicit, because an indeterminate checkbox
reports `checked === false`: not-all-pinned → pin on all; fully checked → unpin
on all.

A matched set over 1000 answers `overCap` instead of truncating — "pinned on all
matched devices" is only honest over the complete set.

**Services** lists the service units the [Polaris Agent](Polaris-Agent) reports
on the matched devices; tick **Include processes** to add process programs. Each
row has two checkboxes, the same two as an asset's Services tab, each with its
own count:

- **Monitor** — a service's log tailing, or a process's CPU and memory history
  and logs.
- **Map** — the item's listening ports and connections on the
  [Application Map](Application-Map). Turning Map off removes the connections
  already collected for it.

A service is mapped only while it is monitored
([rule 206](Business-Rules#rule-206)): a device's Map box stays greyed until its
Monitor box is ticked, and clearing Monitor clears Map. A process's two boxes
are independent. Every change also updates the discovery auto-rules on
**Integrations → Polaris Agent**, as a tick on the Services tab does, so the
next discovery run doesn't put back a pin you removed.

**Why pinning matters:** an unpinned interface, tunnel or mount **never alerts**,
however much sample data exists for it ([rule 57](Business-Rules#rule-57)). The
pin *is* the statement of what may alert. Un-pinning is how alerting stops, and
a firing alert whose pin is gone clears — even on a tick where the device
produced no readings at all.

---

## Import and export

Two icons on the tab row, as on the other list pages: **Import** (the tray with
the arrow leaving it — From CSV, From PDF Invoice; shown with `assets:write`)
and **Export** (the download arrow). Exports run to PDF and CSV at page,
filtered, or whole-list scope.
