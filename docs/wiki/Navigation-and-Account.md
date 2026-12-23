# Getting around

## The shell

Every page shares one layout: a sidebar on the left, a page header with a
search box and your user badge on the right, and the page's own content below.

### Sidebar

| Entry | Needs |
|---|---|
| **Dashboard** | nothing — everyone sees it, widgets gate themselves |
| **Device Map** | `deviceMap:read` |
| **Application Map** | `applicationMap:read` |
| **Path Monitor** | `pathChecks:read` |
| **IP Management** | `ipBlocks:read` **or** `subnets:read` |
| **Assets** | `assets:read` |
| **Events** | `events:read` |
| **Automations** | `automationManagement:read` |
| **Integrations** | `integrations:read` |
| **Users** | admin only |
| **Server Settings** (bottom) | `serverSettingsSystem:read`; or `credentials:write` for the Credentials tab alone, or `firmware:read` for the Firmware tab alone |

**A nav entry you cannot see is a page you cannot open.** For every entry
except Server Settings, the sidebar gate matches the server-side page gate, so a
typed URL for a page your role lacks bounces rather than loading an empty list.
The Server Settings page itself is gated as the table says; what decides
whether you can open it is that page gate, not whether the sidebar shows the
entry.

Below Server Settings sits the **theme band** (or, with a Default or Custom
theme, the theme's name — see [Themes](#themes)) and the version line.

Slide-over panels (an asset, a network, the Events page's Alerts, and the
rest) open from the right and can be **resized by dragging their left edge**.
The width is remembered per panel. A small grip with a left and a right arrow
sits in the middle of that edge. Drag it to resize, or click it to widen the
panel to almost the full window and click again to go back. Letting go of a
drag over the dimmed page behind the panel does not close it.

The **Events** entry carries the sidebar's one alert dot. It is red for a
pending discovery conflict or a reservation push that failed for good, and
yellow for stale-reservation alerts or pushes still being retried. Red wins
when both apply. Everything behind the dot is in the Events page's **Alerts**
panel, which opens on whichever of those has something in it.

Above Server Settings, panels appear only while there is something to say:

| Panel | Shows when |
|---|---|
| **New user(s) logged in** | admins — someone signed in for the first time and their role wants review; each row has its own dismiss |
| **Integration(s) not reachable** | an integration's latest connection test failed — click through to Integrations |
| **Consider bypassing the FortiManager proxy** | the fleet behind a FortiManager has grown past what proxy mode serves well; dismissable, and returns as the fleet grows |
| **Agent code signing failed** | the last agent build shipped unsigned Windows binaries; dismissable per failure |
| **&lt;Component&gt; security update** | anyone who can change server settings — one panel per installed component (Node.js, PostgreSQL, the OS…) with an open security advisory, giving the installed version, CVE count, worst rating and the release to move to. Red for a high or critical CVE, amber for medium, blue for low. Clicks through to Server Settings → Maintenance → Platform Lifecycle. Each is dismissable on its own and returns only when a **new** advisory opens on that component — upgrading while the same CVEs stay open does not bring it back |
| **Applying update / Update — restarting** | an in-app update is running — it names the current step and clicks through to Server Settings → Maintenance |
| **Capacity — Immediate Attention** | a critical capacity reason (disk near full, autovacuum stalled, database far larger than RAM); **cannot be dismissed** |

**Changing pages crossfades** rather than cutting: the sidebar holds still while
the page beside it fades from one to the next. This needs a current Chrome, Edge
or Safari; other browsers load each page as a plain page load, and it is off when
your system asks for reduced motion. Signing in is a plain page load — the
crossfade is only between pages of the app. Each page still fetches its own data after
it appears, so tables and widgets fill in a moment later.

### Global search

The search box searches everything at once and groups hits by kind: IPs,
Blocks, Networks, Reservations, Assets, Device Map sites, and IPsec / VPN.

Press **Ctrl**+**K** (**⌘**+**K** on a Mac) on any page to jump straight into
the box, with whatever was there selected so you can type over it. The box
shows the shortcut at its right end until you click into it.

Clicking into the empty box lists the prefixes below. Above them are your
**recent searches**: the last five searches you opened a result from in this
browser tab, newest first. Click one to run it again. The list belongs to the
tab: other tabs keep their own, and closing the tab clears it.

**A search you haven't finished is kept.** If you type something and then click
elsewhere, or move to another page in the same tab, the text is still in the
box when you come back, and clicking into it shows its results again. To clear
it or type over it, click into the box and press **Ctrl**+**A** (**⌘**+**A** on
a Mac) to select it all. Opening a result clears the box.

**The gear at the box's right end sets which assets it finds.** Under
**Assets**, tick **Monitored**, **Unmonitored** or both. Under **Device
states**, tick the states to include: **Active**, **Maintenance**, **Storage**,
**Decommissioned**, **Disabled**, **Quarantined**. By default both monitored
and unmonitored assets are searched, in the Active and Maintenance states only,
so a decommissioned or stored device is not found until you tick its state.
The settings apply to the Assets and Device Map results; IPs, blocks, networks,
reservations and IPsec hits are never filtered. They are saved for your account
in this browser, and **Reset to defaults** puts them back. The gear takes the
theme's accent colour while your settings differ from the default. A pasted certificate or host-key
thumbprint still finds its asset whatever the settings say.

Prefixes narrow it:

| Prefix | Short | Searches |
|---|---|---|
| `block:` | `b:` | IP blocks only |
| `network:` | `n:` | networks (subnets) only |
| `asset:` | `a:` | assets only |
| `reservation:` | `r:` | reservations only |
| `map:` | `m:` | pinned firewalls (Device Map) only |
| `tag:` | `t:` | tag substrings across networks **and** assets |
| `ipsec:` or `vpn:` | `v:` | IPsec tunnels and VPN connections only |

**Clicking a hit opens it where you are.** An asset opens in its slide-over on
whatever page you are on, the Device Map included. On the Device Map, only a
hit under **Device Map** pans to a firewall and opens its topology. Use `a:`
there when you want the asset itself.

**IPsec / VPN** hits are what a firewall's IPsec tab lists: its tunnels, and the
ADVPN spokes, dial-up peers and FortiClient / SSL-VPN users connected through
them. Type a tunnel name, a peer's address, a peer id or a VPN user name. Each
hit names the firewall the tunnel lives on and, when Polaris knows the device at
the far end, that device too, with the tunnel's state as a pill. Clicking one
opens the firewall's IPsec tab. An address that is nobody's primary IP is often
exactly a tunnel's remote gateway, so an address search shows these beside the
asset hits.

**A thumbprint finds its asset.** Paste a TLS certificate's SHA-256, with or
without colons or spaces, or an SSH host key's fingerprint, with or without
`SHA256:`. The asset that pin belongs to is listed first under Assets, and
the line under it names the pin, e.g. *SSH host key 10.0.0.5:22*. A
decommissioned agent host's archived thumbprint finds it too, marked
*archived on decommission*. You need 8 or more characters of the thumbprint,
and read access to Server Settings, where the pins themselves are listed.

An asset hit carries a **coloured dot** when it has a live alert, before the
monitor pill — the alert is the reason to look, the monitor state is the
detail, and a device can carry both since an alerting device is often up.
The monitor pill reads exactly as the Assets list's Status column does: a
device in a maintenance window shows **Maintenance**, not whatever its last
probe said before polling paused.

### The theme band

The band is the **Erdtree** set's control (see [Themes](#themes) for the others).
Three selectable themes in two families: **Morning** and **Noon** (light),
**Nightfall** (dark). The control is a band, not a menu — one click steps to the
next theme and slides a 24-hour clockface along to bring that theme's hour to
the centre of the band. It is the same control the phone app carries on its **More**
tab, so the two screens read alike.

The band travels one way only — forward through the day, never back — and the
palette **crossfades through a fourth, unselectable waypoint**: Noon → Nightfall
passes through *Afternoon*, so the room goes near-white → golden hour → indigo in
one gesture. The transit palette is applied but never saved, so a reload
mid-sweep lands on a real theme.

Each theme also lights the page differently, and the light moves with the turn:

| Theme | Its light |
|---|---|
| **Morning** | a sunrise glowing up from the bottom edge, with the pre-dawn blue still in the top corners |
| **Noon** | a soft sunlight wash across the top |
| **Nightfall** | a moonlight-blue glow across the top |

Morning → Noon climbs the sun from the bottom edge to the top, rounding out as it
rises. Noon → Nightfall lifts the sunlight off the top while nightfall's moonlight
glow slides in from the left as a growing circle that settles into a wide oval as it
lands. Nightfall → Morning reverses it: the oval rounds back into a circle and slides
out to the right, shrinking, as the sunrise comes up. The palette
itself takes 1.6 s for Noon → Nightfall and Nightfall → Morning and 0.8 s for
Morning → Noon; the light takes a moment longer to settle. Only a click on the
band animates anything: opening a page just paints the theme's light. The
sign-in, signed-out and alert-acknowledge pages show the same light.

A page's own **+ Add** button (**+ Add Asset(s)**, **+ Add Monitor**, **+ Add
Block**, **+ Add Network**, **+ New Automation** …) sits immediately to the right
of its **Refresh** button.

`prefers-reduced-motion` is honoured throughout the app: the alert strobe drops
to a steady rendering, and the title text always carries the whole message —
colour and motion never carry information on their own.

---

## The account menu

Click your username, top right. What appears depends on your account:

| Entry | Shown when |
|---|---|
| **Notifications: …** | always — names your current delivery preference and opens the three-way chooser |
| **Timezone: …** | always |
| **Layout: …** | always — names the page layout in force and opens the three-way chooser |
| **Themes: …** | always — names your theme set and opens the [Themes](#themes) dialog |
| **Change password** | local accounts only |
| **Set up two-factor auth** | local accounts only |
| **Passkeys** | local accounts, where the install allows them and the browser can host one |
| **Logout** | always |

### Notification preference

`Email`, `Push`, or `Email and push`. This is an **account setting, not a
browser switch** ([rule 39](Business-Rules#rule-39)): every client reconciles *its own*
subscription to your stored preference at boot, which is what makes "prefer
push" mean push on every device you use.

Four things follow from that:

- The boot-time reconcile **never prompts** — a page load has no user
  activation — so it can only enroll a browser that has already granted
  notification permission. A browser that has never been asked is instead
  **asked once**, the first time you sign in on it while your account prefers
  push: a short dialog offering **Enable** or **Not now**. Enable raises the
  browser's own permission prompt and enrolls that browser; dismissing it — by
  either button, Escape or clicking away — is final on that browser, and this
  row is the way back. You are asked separately on each browser, and a second
  person signing in on the same browser is asked in their turn.
- Polaris does not ask on **iPhone or iPad outside the installed app**. Apple
  grants push only to a home-screen app, so add Polaris to your Home Screen
  first (**More → Add to Home Screen**) and the offer follows.
- The preference is **saved even if this browser refuses**, because it belongs
  to the account. Your phone may honour what this laptop cannot.
- A preference **never deletes an alert**. If you prefer push but have no
  enrolled device, you still get the email.

An automation only consults your preference when its action group offers
*both* methods. In a single-method group the preference would delete the alert
rather than route it, so it is ignored.

### Timezone

Sets the zone every timestamp in the Polaris **UI** is drawn in, for you. The
default is `auto`, which the browser reports. This is the one `/me/*` route with
no permission gate at all: what zone a timestamp renders in changes nothing
about which data you can reach.

The charts follow it too: their time axis, the dashed midnight lines, the hover
readout and the "From … to …" caption all use this zone, so a midnight line
falls on this zone's midnight. A few places keep their own clock on purpose:
the **Current server time** on Server Settings → Web Server (the Server Timezone card) is the server's clock;
a **maintenance window** and a **quiet time** are typed in the *server's* wall clock
(the editors show it — the zone set on that card, or the host's), because the server is
what enters and leaves them ([rule 170](Business-Rules#rule-170),
[Maintenance windows](Maintenance-Windows#everything-is-server-local-wall-clock)); and
the dates you type into a chart's custom range or a table's date filter are wall-clock
values in your browser's own zone.

**Alert emails are not affected.** An alert is one message to everyone the
automation names ([rule 25](Business-Rules#rule-25)), so it is written on the
Polaris server's clock and names that zone in its footer — "Times shown in CET
(Europe/Berlin)". Rendering per reader would mean a separate copy per zone,
and a copy per zone is a To line that no longer shows you who else is on the
alert.

### Layout

How wide Polaris may grow in your browser window:

| Layout | What you get |
|---|---|
| **16:9** (default) | a 16:9 column centred in the window — on a wider monitor the sidebar, tables, slide-overs, notifications and the AI assistant button keep to that column and the sides stay empty |
| **16:10** | the same idea with a slightly narrower column, since 16:10 is squarer than 16:9 — it fills a 16:10 monitor exactly and leaves a thin margin at each side of anything wider |
| **Auto** | fills the window, however wide it is — on an ultrawide the sidebar sits at the far left, tables use the full width and slide-overs open at the far right edge |

The choice applies straight away and is kept **per browser**, not per account.
The right answer depends on the monitor, so you can use Auto on an ultrawide
at your desk and 16:9 on a laptop. The Dash wallboard and the phone app ignore
this setting.

### Themes

**Themes: …** names the set you are using and opens the **Themes** dialog. A
click on the words **Dark Theme**, **Light Theme** or **Custom Theme** in the
navigation bar opens it too. Three sets:

| Set | What you get |
|---|---|
| **Default** | a plain **Dark** (dark grey and grey) or **Light** (white and light grey) theme: still backgrounds, no moving band, no page glow. The navigation bar shows the words **Dark Theme** or **Light Theme** |
| **Erdtree** | the Morning, Noon and Nightfall themes and the [theme band](#the-theme-band). Pick the hour to start on; a click on the band still moves through the day |
| **Custom** | a Dark or Light base with your own five background colours (side panel, inset panel, page, card and raised surface). A **Text** colour too: **Automatic** (ticked to start) uses light text on dark panels and dark text on light ones; pick a colour to choose your own, and the dialog warns you if it is hard to read. Borders and status colours stay the base's. Changing the base resets the five colours to that base's, and **Reset** does the same. The navigation bar shows **Custom Theme** |

Each pick shows straight away so you can see it before you keep it. **Cancel**,
the **×**, **Escape** or a click outside the dialog puts back what you had;
only **Save** keeps it. The choice is saved to your **account**, not the browser,
so the phone app shows the same theme and it follows you to any other computer.
Until you save one, you get the default an administrator sets in
[Server Settings → Customization](Server-Settings#default-theme). With Erdtree
showing, the hour the band is on is saved to your account as you click it
([rule 216](Business-Rules#rule-216)).

### Change password

Local accounts only — every other provider's credential belongs to its
directory, and the endpoint refuses with that reason.

Two things happen that are worth knowing ([rule 61](Business-Rules#rule-61)):

- **Every other session on your account is ended.** A new password is worthless
  while whoever learned the old one still holds a live cookie. Your own session
  is rotated but kept, so you are not logged out of the page you are on.
- It is rate-limited at the login ceiling (10 attempts / 15 min), because a body
  carrying your current password is the login surface again.

### Two-factor (TOTP)

Local accounts only. Enroll, scan, confirm, and save the backup codes. The row
relabels itself — *Set up* / *Finish setup* (a minted but unconfirmed secret) /
*Disable*.

An admin can reset someone else's TOTP from the Users page; nobody can read it.

### Passkeys

WebAuthn credentials, local accounts only. What a passkey is *for* is decided
by the install, at Users → Authentication:

| Mode | Means |
|---|---|
| `off` | no passkeys |
| `login` | passwordless sign-in |
| `second-factor` | a passkey replaces TOTP as the second step |
| `both` | **default** — enabling passkeys refuses nothing; passwords keep working and registration is opt-in per user |

Under any mode including `second-factor`, registering a passkey makes your
login two-step, exactly as enrolling TOTP does.

The login page's **Sign in with a passkey** button appears only once at least
one local account has registered a passkey. Until then it could only fail. The
first passkey is set up from this menu after signing in with a password.

**Two deployment shapes cannot host passkeys at all** and say so rather than
throwing a browser error: plain HTTP off localhost, and an install reached by IP
address. Two more are misconfigured proxies wearing those refusals — TLS
terminated at a proxy with `TRUST_PROXY` unset, and a proxy that rewrites the
`Host` header. See [rule 64](Business-Rules#rule-64) and
[Troubleshooting](Troubleshooting#passkeys).

### Help

The **?** button left of your username, on every page. It opens this wiki on
GitHub, in a new tab, **at the page for the screen you are on** — and on
Automations, Events and Integrations, at the page for the open tab (Delivery
Channels, Maintenance Windows, Polaris Agent…). It is a link out, not a page Polaris
serves, so it needs internet access — an air-gapped install will not reach it.
Nothing in Polaris depends on it.

---

## Modals, slide-overs and the lock

Most detail in Polaris opens in a **slide-over** (a panel from the right) or a
**modal**. Two conventions:

- Every one carries a **lock toggle**. Locked means a backdrop click will not
  dismiss it — useful when you are reading an asset panel and clicking around.
  The asset panel's Edit button never closes the panel, locked or not: the
  edit modal opens over it, and Cancel or Save brings you back to the panel
  (refreshed after a save).
- The asset slide-over has **back / forward history** (‹ / › in the header, or
  Alt+Left / Alt+Right, or your mouse's back / forward buttons — they walk the
  panel, not the page). A dependency-tree row, an HA peer, an LLDP neighbour, a
  MAC-table match and the Application Map rail all pivot the *open* panel to
  another asset in place, and the arrows walk you back.
- **Every slide-over opens on every page.** An asset, a network or a block opens
  in place over the page you are on — from a search result, a dashboard row, an
  Events conflict card, a credential's usage list, the network panel's
  hostname link, an interface's **Open network**, or a block's network
  list — instead of taking you to the Assets or IPAM page. Panels stack: the one
  opened last is on top, and **Escape** closes one panel at a time, top first.
  Ctrl-click or middle-click a link to open it in a new tab instead.

### Keyboard

| Key | In a confirmation | In a stepped wizard |
|---|---|---|
| Enter | Confirm | **Next**, while there is a next step — it saves only on the last one |
| Escape | Cancel | Close the wizard |
| → / ← | — | Next / Back |
| Tab | Moves between the buttons | Moves through the fields |

A confirmation opens with **Confirm** focused, so Enter confirms it — but Tab to
Cancel and Enter cancels instead, because the key belongs to the button you
picked. Holding Enter down from whatever opened the dialog does nothing: the
repeat is ignored so a held key cannot confirm something you have not read.

In a wizard (New automation, New discovery, New Map Rule) Enter means *next*
rather than *save*, so a form is never submitted from a step you are still
filling in — on the last step, where there is no Next button, Enter saves. The
arrows move between steps whenever you are not typing in a field; inside a text
box or a dropdown they belong to the cursor and the options, so use Enter or Tab
out first.

---

## Saved views

Several list pages remember how you had them set up, per user and per browser
or per account depending on the thing:

| Thing | Scope | Where |
|---|---|---|
| Column order | per **view tab** | Assets and other list pages |
| Column widths and visibility | per **screen** | same |
| Sort and inline filters | per view tab | same |
| **Saved filters** | server-side, private or shared | Assets → Filters ▾ |
| **View tabs** | server-side, follow you across browsers | Assets, on the table's top-left edge |
| **Saved dashboards** | server-side, private or public | Dashboard |

To resize a column, drag the divider on its right edge; **double-click** the
divider to fit the column to its widest header or cell on the current page.
The column to its right gives up the difference, but never below its own
content; anything it can't give widens the table into a horizontal scroll.
When the columns together are wider than the screen, every column keeps its
width and the table scrolls sideways; the rightmost column is never squeezed
to make the table fit.

Width you take off a column goes to the one on its right, so in a table that
scrolls sideways it ends up on the rightmost column. To make the whole table
narrower, drag that column's own right edge to the left: it narrows until the
table exactly fits the screen and stops there. Dragging it to the right widens
the table into the sideways scroll.

Publishing a saved filter needs `assets:write`; deleting someone else's needs
`assets:fullwrite`.

Because inline filters are remembered, every filterable list — Assets, Events,
IPAM's IP Blocks and Networks, Automations, Path Monitor and Users — carries a **Clear
Filters** button that empties every column filter in one click (and forgets
them). It sits beside **Refresh** / the page-size select (**25 / page** …), or in the page
header on Users, and it stays there when a filter matches nothing. On Assets it
reads **Reset Filter** while the view tab has a base filter, and returns to that
instead.
