# Server Settings

Ten tabs at the bottom of the sidebar. Most of it is gated on
`serverSettingsSystem` or `serverSettingsData`; the **Credentials** and
**Repository** tabs have their own keys, so a role holding only `credentials`
or only `firmware` sees that tab and nothing else. Every other tab is shown
only to an administrator.

| Tab | Gate | Holds |
|---|---|---|
| **Identification** | `serverSettingsSystem` | DNS, MAC & vendor identification, device icons, device types, tags |
| **Credentials** | `credentials` | stored SNMP / SSH / WinRM / REST / HTTP secrets, plus the MIB Database (`mibDatabase`) and Manufacturer Profiles (`manufacturerProfiles`) cards |
| **Repository** | `firmware` | firmware images for switches, access points and FortiGates, and the device logins or API tokens that apply them |
| **Customization** | `serverSettingsSystem` | application name and subtitle, logo, display units, satellite imagery, the default theme |
| **Web Server** | `serverSettingsSystem` | HTTPS certificate and its automatic renewal, nginx, Dash wallboard, IPv6, the server timezone, trusted CAs |
| **Maintenance** | `serverSettingsSystem` to look; `serverSettingsData` for backup, restore, download, updates and restart | database and capacity, updates, lifecycle, backups |
| **Retention** | `serverSettingsSystem` | sample retention and agent OS event-log collection |
| **API Tokens** | `apiTokens` | bearer tokens + the API-docs IP scope |
| **High Availability** | `serverSettingsSystem` | the active/standby pair |

---

## Identification

Five cards about what Polaris calls things it finds:

- **DNS Configuration** — the resolvers Polaris uses for reverse lookups, with a
  **Test DNS Lookup** card beside it.
- **MAC & Vendor Identification** — a three-layer pipeline: **Prefix
  Overrides** win, then **Manufacturer Aliases** normalise the vendor name, then
  the IEEE **OUI database** supplies the base lookup. The **Placeholder MAC
  Prefix** (default `02:0F:5E`) lives here too: it is what the IP panel's
  **Generate** button builds a MAC from when you reserve an address for a device
  that is not racked yet, and the only thing that marks such a MAC as a
  placeholder.
- **Device Icons** — PNG / JPEG / WebP (256 KB) or SVG (32 KB, strictly
  validated) icons overlaid on the topology graphs, keyed to a manufacturer
  plus a type or a model. Gated `deviceIcons`. An icon always needs the
  manufacturer: a device takes its **manufacturer + model** icon when there is
  one (the model must match exactly), otherwise its **manufacturer + asset
  type** icon, otherwise no icon. There is no type-only or model-only icon. The
  type list is the Device Types registry, custom types included. **Edit** on an
  icon's row changes its manufacturer, its asset type or model, or which of the
  two it matches by, and keeps the image. Polaris refuses the change if another
  icon already has that match; delete that icon first. (Uploading a new image to
  an existing match replaces that icon's image instead.)
- **Device Types** — the asset-type registry and the matching rules that file a
  newly discovered device. Built-in types cannot be renamed or removed, but
  their rules are editable; **Apply rules to existing "Other" assets…** re-files
  what was left unclassified. Each type chooses where its rules run: **Directory
  discovery** (AD, Entra, Intune, Azure Arc), **Network Discovery scans** (and a
  device's own SNMP description), and **Firewall device inventory** — the devices a
  FortiGate detects on its networks, judged on the gate's OS fingerprint, the
  network card's vendor (Manufacturer), the hostname, and any model or product type
  the asset already has. See [Business Rules](Business-Rules#rule-164).
- **[Tags](#tags)** — the tag registry.

The manufacturer boxes on this tab (Device Icons, both halves of a Manufacturer
Alias, a Prefix Override) and on the MIB Database's upload form open a list on
click: the manufacturers in your inventory come first, most devices first, each
with its device count (for example "APC · 8 devices"), followed by names only
an alias, MIB or icon carries. Any other name can still be typed.

---

## Credentials

Stored secrets used by monitoring probes, agent deployment and integrations.

| Type | Used by |
|---|---|
| `snmp` | SNMP polling (v2c / v3) |
| `ssh` | SSH polling, agent install on Linux |
| `winrm` | WinRM polling, agent install on Windows |
| `restapi` | FortiOS REST, per-asset or per-stream |
| `http` | manufacturer HTTP-check widgets |

The **Assets** column counts every asset a credential is used on, once each:
assets that poll with it (set on the asset, inherited from a class override or
from the integration's default), assets whose
[firmware login binding](#repository) resolves to it — the login a firmware
upgrade signs in with and a reboot tries first — and assets whose Polaris Agent
installs and upgrades with it. An agent with no install credential of its own
counts against the *Linux SSH (Polaris-managed)* or *Windows SSH
(Polaris-managed)* credential it falls back to. Click the count to see the
assets, grouped by where the credential comes from; the last group,
**Operations**, holds the firmware and agent uses. Only the polling uses block
a delete. Deleting a credential that is used only for operations unbinds the
firmware login, and an agent falls back to the Polaris-managed credential.

**Ownership applies** ([rule 43c](Business-Rules#rule-43)): at `write` you reach
only rows you created; `fullwrite` reaches any. A row with no creator is
**unowned and `fullwrite`-only**.

**Testing a stored credential is scoped the same way**, because that path merges
the row's **real secrets** into the probe: testing a peer's credential is
borrowing their password, not reading anything. Testing an *unsaved* form needs
only `write`.

The **list** stays readable at `read`, because the asset monitoring credential
picker needs the names.

### SSH host-key verification

Per credential, **on** by default when you create one, and it **fails
closed**. See [Polaris Agent](Polaris-Agent#ssh-host-key-verification).

### Secrets at rest

Every secret leaf is **sealed** by the database layer
([rule 20b](Business-Rules#rule-20)). Sealing is per model; **opening is
all-models**, because relation reads never fire per-model hooks. **Raw SQL
bypasses the extension entirely.**

The key is `POLARIS_SECRET_KEY` in `.env`. **Losing it loses every stored
secret.**

### Device admin logins

An HTTP credential in **Device admin login (form)** mode is the username and
password a switch, access point or FortiGate's *own* web UI takes. It is not an HTTP
authentication scheme: an HTTP-check widget will not accept it, and nothing
ever turns it into a header. The [Repository](#repository) posts it to the
device's login page when it upgrades firmware, and a FortiGate reboot signs in
with it when it has **Allow reboots** ticked ([below](#allow-reboots)). Test
Connection on one of these says so instead of probing — the upgrade engine
signing in is what proves it.

### Allow reboots

An **SSH**, **REST API** or **Device admin login** credential has an **Allow
reboots** box, off by default ([rule 115](Business-Rules#rule-115)). Ticked, it
lets the credential reboot the FortiGate it is set on — on any of the asset's
monitoring streams, or bound for the device in the [Repository](#device-logins)
— and restart the FortiSwitches and FortiAPs that FortiGate manages; an SSH
credential on a standalone FortiSwitch or FortiAP reboots that device over its
own command line. Anyone with Read-Write on Assets can then press
[Reboot](Assets#reboot) on those devices. The admin behind the credential needs
System read-write on the device (and WiFi & Switch read-write for managed
switches and access points). The box is not offered on SNMP, WinRM or other
HTTP credentials, which cannot reboot anything. The credential list says
*reboots allowed* beside a credential that has it, and turning it on or off
writes a warning-level Event on the credential.

---

## Repository

Firmware images for the **switches, access points and FortiGate firewalls** in
the inventory ([rule 87](Business-Rules#rule-87)). Gated on the `firmware` key:
**Read** sees the tab and which devices have an upgrade waiting, and may
**Download** any stored image; **Read-Write** manages the repository. Starting an upgrade is **Read-Write on Assets**, from
the device itself — never here.

### The tree

Manufacturer › device type (Switch, Access Point, Firewall) › model, built from the
assets Polaris has. It is not a list you maintain: a model appears because a
device carries it. Each node shows how many assets sit under it, which device
login applies and where that login is inherited from.

**Only Fortinet devices can be upgraded, over HTTPS straight to the device.**
FortiSwitches and FortiAPs through their own web UI; standalone FortiGates
through the FortiOS REST API. A device-type node for another manufacturer says
*No upgrade engine*; you may still store images under it, and its assets show
no upgrade action. A FortiGate-managed FortiAP usually has its local web UI
disabled, and an upgrade attempt will report the device as unreachable — that
is the AP, not the repository.

**FortiGates — read this first.** FortiGate upgrades have been run only on
two lab FortiGate 61F gates (FortiOS 7.6.7 → 8.0.1, once with an API
token and once with an admin login), not on older FortiOS builds or
on any other model; try one on a lab or spare gate before a production one,
and have console access ready. A gate in an **HA
cluster is not upgraded** — its Firmware card says so. FortiGate-VM is not
offered images (its serial does not name a hardware platform). Polaris checks
that an image is newer and fits the gate's platform; it does **not** check
Fortinet's supported upgrade path, so pick an image that is a supported step
from the running version. A FortiGate image goes straight to the gate, never
through FortiManager.

### Images

Expand a model and upload its `.out` file. Polaris reads the image's own
header — the **platform** (which is the first six characters of the serial
numbers it fits, e.g. `S108FF`), the version and the build — and files the
image under the model you chose. If no asset under that model carries the
image's platform, the upload is accepted with a warning that says which
platforms those assets do carry: the model is where you filed it, the platform
is what a device is actually matched on. An image whose header cannot be read
(only the file name says `v7-build1164`) is stored but never offered to any
device.

You can upload to several models at once: start one, expand another model and
start the next. Each model shows its own progress bar until its upload finishes,
with how much has been sent, the current speed and the time left.

If an upload fails, the reason stays under that model until you choose another
file, and the **Events** page records it as a warning (*Upload of … failed:*),
with the file, the model and the reason, including an upload whose connection
dropped part-way.

**Each platform keeps two images.** A model can hold images for several
platforms, such as a 61F and a 601E under a standalone FortiGate integration's
"FortiGate" model, and the rows are grouped by platform. Uploading a new image
makes it the **primary** for its own platform; that platform's current primary
becomes the **backup**, and that platform's previous backup is removed. Other
platforms under the model are not touched. The platform is read from the image
itself, so before an upload the confirmation lists every platform that already
has a backup.
**Make primary** swaps a platform's two: the rows keep their order (newest version on top),
so the Primary pill and the button jump rows, the promoted row highlights for a moment,
and the toast names the new backup. Deleting a
primary promotes its platform's backup. **Download**, beside Delete on every
row, saves the image under its original file name; it is offered to anyone who
can see the tab, and is missing on a row whose file is gone from disk. The
same bytes cannot be filed twice, and an image a device is flashing right now
cannot be removed by anything.

**Which devices differ from the primary** is also an automation field:
`firmwareVsPrimary` reads `current`, `older` or `newer` for every switch,
access point and FortiGate the Repository can place, and the baseline
automation **Firmware differs from repository primary** (informational) raises
one in-app alert per device that is not on the primary, clearing on its own
once it is upgraded or the primary is changed. The baseline is scoped to
switches and access points; add **Firewall** to its scope to hear about gates. See
[Automation triggers](Automation-Triggers#firmwarevsprimary--what-the-repository-would-push).

A model with images but **no assets carrying it any more** is flagged amber
and opened for you, with **Delete firmware for this model** — the images are
still on disk, and the flag is the only thing telling you so.

Switch and access-point images are up to 100 MiB, FortiGate images up to
300 MiB, and they live on the host under `data/firmware` (outside the database
backup, like the agent binaries; a Docker install keeps them in the state
volume). Once a day Polaris removes what a failed upload or delete left there:
image files no entry points at, uploads abandoned part-way, and entries whose
file never arrived. An nginx-fronted install needs the shipped config's firmware location
block, or the upload is rejected at the edge with a 413. An update installs it
only on an install whose nginx is managed from the **Web Server** tab and has
not been edited by hand since. The block allows `300m`; an install whose
block carries `100m` takes switch and AP images but refuses a FortiGate image
over 100 MB at nginx, and the upload's error message says so — re-apply the **Web Server** tab, or change the number
by hand as below.

**On a systemd install that predates the fix for this,** neither the update
nor the Web Server tab's **Save & Apply** could rewrite nginx, and Save & Apply
showed *Internal server error*. Update Polaris, then run
`sudo /usr/local/sbin/polaris-update-sync --apply-helpers` (run it a second
time if the first run installs a newer `polaris-update-sync`); after that, Save
& Apply on the **Web Server** tab installs the current config, firmware
location included. To add only the location by hand instead: back up
`/etc/nginx/conf.d/polaris.conf`, paste this inside the `server { }` block
after `location / { … }`, then run `nginx -t && systemctl reload nginx`.

```
  location = /api/v1/server-settings/firmware/images {
    client_max_body_size 300m;
    proxy_request_buffering off;
    proxy_pass http://127.0.0.1:3000;
  }
```

Use the same address and port as your file's own `location /` block. A load
balancer in front of nginx has its own request-body limit, which must allow
300 MiB as well (100 MiB if you never upload FortiGate images).

While you are in that file, check that the `server { }` block also carries
`client_max_body_size 8m;` at its own level, above `location /`. Without it
nginx applies its 1 MB default to every other upload, so a MIB, a logo or a
certificate over 1 MB is refused at the edge with a 413 before Polaris sees it.

### Device logins

**Set login** on a manufacturer, a device type or a model binds an HTTP
credential in *Device admin login (form)* mode there. The most specific level
wins: a model's own login beats the device type's, which beats the
manufacturer's, and every node says which one applies to it and where it came
from. A binding whose credential has since been deleted is skipped, not
inherited — the next level up applies.

On a **Firewall** device type or model the picker is labelled **Sign in with**
and offers three kinds of thing:

- **Integration API token** — the REST API token of the FortiGate or
  FortiManager integration that discovered each gate (a FortiManager's
  *FortiGate API token* from its Monitoring tab). Nothing is copied: the token
  is read from the integration when the upgrade runs, so rotating it there is
  enough. A gate that no FortiGate / FortiManager integration discovered, or
  whose integration holds no token, skips this binding and uses the next level
  up.
- **Device admin logins** — the same *Device admin login (form)* credentials
  switches use. An admin with two-factor authentication, a pre-login
  disclaimer or a forced password change cannot sign in this way; the upgrade
  stops after one attempt rather than count toward the admin lockout.
- **REST API tokens** — a stored *REST API* credential.

The token's admin profile needs **System: Read-Write** on the gate (firmware
upgrade is a system write). A token or a REST API credential is offered only
on Firewall nodes and never applies to a switch or access point — bound
anywhere a switch would inherit it, it is skipped for the switch. Upgrades are never automatic: an
operator with the permission starts each one from the device's Firmware card,
either now or booked for a chosen time
([Assets → Firmware](Assets#firmware), [rule 93](Business-Rules#rule-93)).
A device with no login at any level cannot be upgraded until one is bound, and
its card says *No login bound*; the tree marks such a node *No device login*.

A manufacturer with no login of its own warns only about what is actually
uncovered: *No device login for Access Point* names each
device type that has at least one model no login reaches. When every device
type is covered — by its own login or by each of its models — the manufacturer
shows no warning at all.

### The devices behind a node

The **asset count** on a manufacturer, device type or model is a link. Click it
to open a panel listing those devices in a table: the device, its address,
serial, the version it runs with whether that is **Current**, **Behind primary**
or **Ahead of primary** against its platform's primary image, and the
**FortiGate** that controls it. Each column sorts and filters like any list
table, **Clear Filters** resets them, and the rows page at the size you pick,
with the page buttons always under the table. The list counts exactly what the
tree counts, so *(no model)* lists the devices with a blank model. On a very
large node it lists the first 2000 by hostname and says so. The count is a link
only for a role that can see assets.

Click a device's name to open its details over the list. Select rows the way
you do on the Assets page (click, Shift or Ctrl+click, drag, Ctrl+A), and
right-click for the menu: **Open**, and, with Read-Write on Assets,
**Upgrade now** and **Schedule upgrade**. Right-click a row inside a selection
and the menu acts on every selected device.

Both upgrade verbs book a [group firmware upgrade](Assets#group-firmware-upgrades)
for **each FortiGate** the selection touches: each FortiGate's switches,
access points and the FortiGate itself, upgraded from the bottom up. The dialog
shows each FortiGate's upgrade order, and it lists the FortiGates that are left
out and why: a group is already booked there, or nothing needs upgrading. It
also lists devices Polaris cannot place under a FortiGate, each with
**Open**, so you can upgrade them from their own Firmware card. **Upgrade now**
starts each group within a minute; **Schedule upgrade** asks for a time. If
[Assets › Settings](Assets#the-settings-modal) requires an email for every upgrade, the
people it always notifies are shown and cannot be removed, and the picker will
not add any of them a second time. Each FortiGate is booked on its own, so
one refusal does not stop the others. The result lists each FortiGate as
started or scheduled, refused (with **Try again**), or left out.

### Recent Upgrades

Every flash, fleet-wide, with its result. Click a row to select it; click the
device's name or double-click the row to view the run's log — sign-in, upload,
the switch's erase / write / verify progress, reboot, verification. That
transcript is what to read when a run ends *unverified* or *failed*.
Right-click a row for **View log**, **Open asset**, which opens the device's
asset details, and **Add notes**, which adds a note about the upgrade to the
device's Notes (asset details → General), under a line naming the upgrade, you
and the time.

An upgrade that ended *failed* or *unverified* is checked again once a day: if
the device now reports the target version, the upgrade is marked *succeeded*.
The checks stop when a later upgrade runs on the device, or when the device's
primary image is no longer the target version. Each check is a line in the log,
and the Status column says "re-checked daily" while they continue.

**Before the first fleet use, bench-test one switch and one access point on
hardware you can afford to lose, with a console cable attached.** The upgrade
procedure is transcribed from a tool whose own author has not validated it on
real devices. A flash that fails partway can leave a device unbootable.

---

## Customization

The cards: **Application Name** (name and subtitle — the name shows in browser
tabs and PDF exports), **Logo** (upload, where it appears — `logoOnLogin` /
`logoOnSidebar` — and an optional Polaris-star accent on its corner),
**Display Units** (Celsius or Fahrenheit for hardware-sensor temperatures;
display only — samples and automation thresholds stay in °C), **Default Theme** and
**Satellite imagery**.
The unit rides the branding payload and applies to every operator and the
wallboard.

### Reboots

The **Require Reboot Reason** switch moved to the Assets page:
**Settings → Reboots & Firmware Upgrades** ([Assets](Assets#reboots--firmware-upgrades)).

### Default Theme

The theme every account uses until it saves its own in the account menu's
[Themes](Navigation-and-Account#themes) dialog. That includes existing accounts
that have never chosen, not only new ones. Pick **Default** (Dark, Light, or
**Follow the device**, which uses the computer's or phone's own dark or light
setting), **Erdtree** with the hour to start on, or **Custom** with a Dark or
Light base, five background colours and a text colour (automatic unless you
pick one). **Reset** clears it, and Polaris goes
back to the Erdtree band. Saving needs **Read-Write** on `serverSettingsSystem`
and is recorded as an Event. Other Polaris processes pick it up within 30
seconds ([rule 216](Business-Rules#rule-216)).

### Satellite imagery

Adds a **Map | Satellite** switch to the [Device Map](Device-Map)'s Topology
views. OpenStreetMap has no aerial imagery, so it comes from a provider you
choose (Esri, Mapbox, MapTiler, your own imagery server…), under that
provider's terms and your own licence or key. Off by default: satellite imagery
is offered whenever a tile URL is saved, and clearing the URL (then **Save**)
turns it off.

- **Tile URL**: an https address with `{z}`, `{x}` and `{y}` in the order your
  provider uses, for example
  `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`.
  Write `{key}` where the key goes, for example `…?access_token={key}`, rather
  than pasting the key into the URL.
- **API key**: stored encrypted and never shown again; leave it blank to keep
  the saved one, or **Remove key**.
- **Attribution**: the credit the provider requires, shown in the corner of the
  map. Required whenever a tile URL is saved.
- **Deepest zoom**: the most detailed level the provider serves; the map
  enlarges its tiles beyond that.

**An [ArcGIS integration](Integration-ArcGIS) with its Basemap turned on wins over this card**
([rule 183](Business-Rules#rule-183)). The card then says which integration supplies the imagery,
and its settings apply again once that basemap is off.

**Test** fetches one tile with what is on screen, before you save. The Polaris
server fetches the tiles and passes them on, so the key never reaches a browser
and the browser only talks to Polaris. The server therefore needs to reach the
provider; check with your IT team that the provider is approved. An imagery
server on your own network is fine, but a loopback (`127.0.0.1`, `localhost`) or
link-local / cloud-metadata (`169.254.x.x`) address is refused
([rule 110](Business-Rules#rule-110)). Saving needs
**Read-Write** on `serverSettingsSystem` and is recorded as an Event (without
the key).

**The logo is picked by theme *family*, never by id** ([rule 27](Business-Rules#rule-27)).
The shipped art is theme-paired, so painting the wrong variant makes the logo
*disappear* rather than look off. One module decides for all four surfaces —
desktop login, mobile login, sidebar, and the preview on this tab — and the two
variants of a pair are normalised to one geometry, so a theme flip moves nothing.

**The Application Name is a caption for a custom logo only.** Where the shipped
wordmark is in play the name is hidden, so `appName` may legitimately be stored
empty.

The **favicon follows an operator upload only**. The shipped default is the
light-inked symbol (for the PWA icon's dark canvas), so swapping it in
unconditionally would force light ink onto light browser chrome and make the icon
vanish.

---

## Web Server

A reflowing three-column deck of cards.

### HTTPS Certificate

The certificate nginx terminates TLS with: its path, common name, SANs, expiry and
fingerprint.

- **The expiry pill.**
  - With automatic renewal off, the pill is amber under 30 days and red under 7.
  - With automatic renewal on, short-lived certificates are normal, so the pill turns amber only
    once the Rollover Threshold passes with no new certificate live, and red in the last three
    days.
- **Rotate certificate.** This walks the dual-pin **stage → swap → retire** workflow, which is
  zero-downtime as long as every agent is online to receive the new pin. See
  [certificate pin rotation](Polaris-Agent#rotating-the-certificate-without-breaking-the-fleet).
  While automatic renewal is on, Rotate first asks **Turn off automatic renewal?**. A certificate
  uploaded by hand turns renewal off, so that the next renewal cannot replace it. Rotate works on
  every install type, Docker, podman and Unraid included.

### Automatic renewal

Renews the HTTPS certificate and moves the Polaris Agents to it with no hand steps
([rule 222](Business-Rules#rule-222)). This card needs nginx in front of Polaris
(`POLARIS_PROXY_CERT_PATH`). Without nginx, the card says it is unavailable. The setup for each
install type is in `docs/INSTALL.md`, under
[Automatic certificate renewal](https://github.com/rogers-group-inc/polaris/blob/main/docs/INSTALL.md#automatic-certificate-renewal):
the import folder's location, opening port 80, and `nsupdate`.

**Source.** Choose one of three:

- **Off.**
- **Watched folder.** Another system delivers the certificate, for example a load balancer that
  renews it over ACME, or your PKI's automation.
  - Drop `cert.pem` (the leaf, then its chain) and an unencrypted `key.pem` into the import folder.
    Polaris checks the folder every five minutes, or at once with **Check folder now**.
  - A pair that is not valid, does not match, or does not cover every name the live certificate
    serves is kept as `rejected-<time>-cert.pem`, and its key is deleted.
  - Polaris writes `status.json` beside the files. It holds the phase, the go-live time and the
    pin uptake, for the script that delivers the certificate.
- **ACME.** Polaris orders the certificate itself, from any ACME certificate authority:
  - **Certificate authority.** Let's Encrypt, Let's Encrypt staging (test certificates), or a
    custom directory URL, with optional External Account Binding.
  - **Names on the certificate.** These default to the live certificate's DNS names. A wildcard
    needs DNS-01. An IP address cannot be on an ACME certificate.
  - **DNS record (DNS-01).** Supported providers are Cloudflare, Azure DNS, Amazon Route 53, and
    RFC 2136 (BIND or Windows DNS, with a TSIG key). Give the provider's credentials a scope of
    only the zone involved. Secrets are encrypted and write-only: leave a secret field blank to
    keep the stored one.
    - **Challenge alias domain.** Use this when the names' DNS host has no usable API, such as
      Namecheap. Create the CNAMEs the card lists, once, at that host. Polaris then writes only to
      the alias zone.
    - **ACME DNS lookups.** This chooses the resolvers that ACME's own checks use. No other DNS
      lookup in Polaris changes.
  - **Web request on port 80 (HTTP-01).** The certificate authority must reach this server on port
    80 from the internet. Open the port in your firewall; Polaris does not. Polaris adds the
    port-80 listener to nginx itself, and the card shows its state on this node.
  - **Test.** This proves the challenge for each name without ordering a certificate.
  - **Renew now.** This orders a certificate at once. The CA's rate limits apply.
  - **A private ACME CA** (step-ca, an internal Boulder, and others) must be trusted first. Add
    its CA certificate under **Trusted Certificate Authorities** on this tab. Until you do, Test
    and every order stop at once with "Polaris does not trust the CA's TLS certificate".

**Renewal Threshold and Rollover Threshold.** Both are counted in days before expiry. The defaults
are 14 and 7.

- At the Renewal Threshold, a new certificate is expected, and every agent is given its pin.
- At the Rollover Threshold, the new certificate goes live on every web node.
- The old pin is retired when the old certificate expires.
- A line under the fields shows the agents' window, the days between the two thresholds. An agent
  offline for that entire window must be reinstalled.
- Changing the Rollover Threshold also moves a certificate that is already waiting to go live.
  If the new threshold has already passed, the certificate goes live at once.

**While a change is under way,** the card shows its four steps and **Agents with the new pin**
*n / m*. **Renewal failing** (yellow) means the last attempt failed. The card shows the error and
when Polaris will try again. Every failure is also an Event.

### nginx Proxy

The in-app nginx GUI: six operator-settable directives — among them the HTTPS
listen port (**TCP and UDP** — HTTP/3), TLS protocols, HSTS and the Prometheus
allow-list. **Save & Apply** renders the config, runs `nginx -t`, and reloads.
A configuration Polaris does not manage yet is detected and said so rather
than overwritten: the controls are read-only until you click **Adopt managed
mode**, and adopting overwrites hand edits beyond those six on the next apply.

Two things the shipped config does that matter
([rule 50](Business-Rules#rule-50)):

- It **emits HSTS itself and hides the upstream's copy**. Two
  `Strict-Transport-Security` headers is non-compliant — a user agent processes
  only the first, not the strongest.
- `server_tokens off`.

> **A reverse proxy in front of Polaris must not add its own
> `Referrer-Policy`.** OpenStreetMap blocks referer-less tile requests, so a
> stripped `Referer` turns every map tile into "Access blocked".

### Dash Wallboard

Off by default. Enable toggle plus a source-IP scope: `rfc1918` (RFC1918 +
loopback, the default), `all`, or `custom` CIDRs.

**Unauthorised source IPs are silently dropped** — socket destroyed, no HTTP
response — rather than 403'd, so a scanner cannot confirm the surface exists.
Behind nginx that manifests to the remote client as a 502.

See [Mobile and Dash](Mobile-and-Dash#dash-wallboard).

### IPv6

Whether Polaris handles IPv6 at all ([rule 128](Business-Rules#rule-128)): one
**Enable IPv6** switch. Polaris sets it once, at install: on when the server has
a routable IPv6 address, off when it does not (link-local fe80:: and loopback
addresses are not counted). The decision is recorded on the Events page as
`settings.ipv6.initialized`. After that only this switch changes it. A server
that gains or loses IPv6 later does not change the setting; the card shows the
server's current IPv6 addresses, and notes when the server has IPv6 while the
switch is off. An install upgraded to the version that added this switch made the
same decision on its first start.

With IPv6 off, Polaris never asks DNS for an IPv6 (AAAA) record: not for a
device, a discovery, an integration's host or a ping. Every name is looked up
for IPv4 only, and a name with only an IPv6 address does not resolve. A change
to the switch reaches every Polaris process within about a minute.

With IPv6 on, a device with only an IPv6 address is polled only if this server
can reach IPv6. When it cannot, the card shows a warning and those devices are
left unpolled rather than shown as down.

**In a container, "this server" is the container.** Docker's and podman's
default networks are IPv4-only, so a container install starts with IPv6 off
even on a dual-stack host. Enable IPv6 on the container network first, then
turn the switch on. The install guide's *IPv6 in a container* section has the
steps.

While IPv6 is off, discovery reads no DHCPv6 scopes, router-advertised
prefixes or IPv6 leases, interfaces record no IPv6 address, assets have no
primary IPv6, and the IPv6 columns and lines are hidden. IPv6 networks and
reservations already in IPAM stay until you remove them; *observed* ones
expire within a day. Every device is monitored on IPv4. Saving needs
`serverSettingsSystem` at *Read-Write*. Each Polaris process picks up a
change within about a minute, and other open pages pick it up when they
are reloaded. See [Primary IPv6](Assets#primary-ipv6).

### Trusted Certificate Authorities

Upload `.pem` / `.crt` / `.cer` / `.der` CA certificates Polaris should trust
when it checks a server's TLS certificate — on top of the built-in trusted
authorities, never instead of them ([rule 189](Business-Rules#rule-189)). They
apply to every connection that verifies its server: integrations (FortiManager,
FortiGate, vCenter, Proxmox, TrueNAS, Unraid, LDAPS, the Generic API, the AI
assistant), syslog over TLS, email and sign-in providers. This is how you let
Polaris verify a server whose certificate your internal CA signed, instead of
turning verification off. A connection with verification switched off is not
affected. Every Polaris process picks up an upload or removal within about 30
seconds; connections already open keep their trust until they reconnect.
Adding or removing a CA writes an Event.

The SFTP / SCP event archive is not affected: it connects over SSH, which trusts
a server by its pinned host key, not by a certificate authority.

### Server Timezone

The timezone Polaris keeps its own clock in. Pick a zone from the searchable
list — each zone shows its current offset from UTC ("UTC+09:00"), and you can
search by offset as well as by name — and **Save**; leave it blank to use the
host's timezone (the card names it, with its offset). **Current server time** under the picker
shows the clock in the zone you have picked.

**This is the clock every maintenance window, every automation quiet-time
window, every scheduled reboot and firmware upgrade is expressed in**, and the
zone an alert email uses for a recipient who has not chosen a timezone of their
own. All of them are **server-local wall clock with no offset** — see
[Maintenance windows](Maintenance-Windows#everything-is-server-local-wall-clock).
Changing the zone therefore moves them: a window saved as 22:00–06:00 means
22:00–06:00 in the new zone.

The change applies to every Polaris process within about 30 seconds — no
restart. It changes **Polaris only**: the host's own clock, its timezone and
its time service (chronyd, systemd-timesyncd, Windows Time) are left as they
are, and keeping the host's clock accurate stays the host's job. Changing the
timezone is recorded on the Events page.

Individual users set their own **display** timezone from the
[account menu](Navigation-and-Account#timezone); that changes rendering only.

> Until 2026-11 this card had a tab of its own, **Time & NTP**, which also held
> NTP servers, a mode and a Test Sync button. Nothing ever applied those servers
> to the host, so they were removed; a saved timezone override carried over.

### Local Login Access

A **read-only summary** of the local-login source-IP restriction. The setting
is edited on **Users → Authentication → Settings**, beside the password and
passkey policies — see
[Users](Users-Roles-and-Permissions#restricting-the-login-page-by-source-ip).

---

## Maintenance

Cards in this order: **Database** (the capacity snapshot), **Capacity Advisor**
and **Application Updates** side by side, **Platform Lifecycle**, then
**Backup**, **Restore**, **Backup History** and **Scheduled Backups** in one
row (two by two on a narrower window).

Every card that can raise a problem wears its state on its **left edge**: blue
for watch, amber for a warning, red for critical. When all is well the card has
no edge, just the same thin border all the way round. That
is the Database, Capacity Advisor (amber while it has recommendations),
Platform Lifecycle and Scheduled Backups (red when the last run failed) cards
here, and the HTTPS Certificate card on the Certificates tab (amber inside 30
days of expiry, red inside 7 or once expired).

When any card on this tab is amber or red, a **Needs attention** strip above
the Database card names each one; click a name to jump to its card, so a
problem lower down the tab is not missed by someone who doesn't scroll.

### Backup

**Backup** (with an optional encryption password), **Restore** (drop a `.gz` or
`.enc.gz` file), **Backup History**, and **Scheduled Backups**. Filenames embed
the Polaris version, so a backup always names the build that produced it.

Backup and restore are **streamed end to end**, and restore is wrapped in
TimescaleDB's pre- and post-restore calls. **A failed pre-update backup aborts
the update by default.**

See [Backup and restore](Backup-and-Restore) — including the two failure modes
that hide behind one generic error message.

### Updates

The in-app updater. **This is how a production Polaris is updated** — it also
syncs the shipped systemd units and nginx config, which a `git pull` does not.

It shows the update train, the resolved source repository and where that came
from. See [Updates](Updates).

### Capacity Advisor

The **Database** card at the top of the tab carries a capacity snapshot — storage
volumes, the application host, the database, and the monitoring workload —
all **measured on this install** rather than assumed.

The **Capacity Advisor** card beside Updates appears only when it has something
to recommend: the queue mode, the connection-pool and worker-count variables,
and PostgreSQL tuning (`max_connections`, `shared_buffers` and friends). Its
header counts the recommendations only when there is at least one. Tick
the rows you want, **Stage** them, and **Restart Polaris to apply**. If a
[firmware upgrade](Assets#firmware) is running, the restart asks first
whether to abort it, as an update does ([rule 138](Business-Rules#rule-138)).
On a
Docker / podman / Unraid install there is no restart button: the card asks you
to restart the Polaris container yourself (`docker compose restart` for a
compose stack, `docker restart <name>`, or Restart on Unraid's Docker page).
Polaris can't see a container's restart policy, and a container whose policy
is "no" — Unraid's default — would stay stopped after a self-restart
([rule 99](Business-Rules#rule-99)). The
PostgreSQL rows are advisory only — they have no Stage button, and a value you
set yourself with `ALTER SYSTEM` is honoured.

A gap the advisor shows as a row — `max_connections`, the connection pool, the
worker counts, PostgreSQL tuning — is listed on this card only. Like the
platform findings, it still reaches the sidebar alert, Events and email through
the capacity snapshot, but the Database card neither lists it nor takes its
colour, so it is named once in **Needs attention**. The one advisor finding
with no row here, a monitor handler running close to its job timeout, stays on
the Database card.

Its `timescale_recommended` reason carries **no size gate** — it fires at zero
bytes, because TimescaleDB's absence is a broken install from the first byte,
not a problem that begins at a threshold ([rule 52](Business-Rules#rule-52)).
A 1 GB threshold chooses only *watch* vs *warning*.

Its **Disk I/O is high** reason measures how long PostgreSQL actually waits on
storage reads, not how big the database is. It only suggests adding RAM when
the database host is short of it — under 15% of memory **available**. The
host card's **RAM (available)** row counts the OS page cache, which Linux gives
back on demand, so a busy database server normally shows little truly free
memory and plenty available. With memory to spare, the reason says RAM isn't
the constraint: the reads are of data that was never cached (long-range
history, a backup, compression or rollups catching up). A reading taken in the
first 10 minutes after Polaris starts is ignored, because the startup pass
deliberately compresses week-old chunks and catches up the rollups. When
PostgreSQL runs on a separate host, Polaris can't see its memory and tells you
to check that host instead.

The **Monitoring workload** card lists how much Polaris is polling:
**Assets** (monitored assets), **Interfaces** (pinned interfaces
and IPsec tunnels), **Storage mounts** (pinned mounts) and **Agents** (every
installed Polaris agent, whether or not its asset is monitored), followed by
the cadences and retention windows in force.

A change of overall severity that holds writes an Event, whether or not anyone
has this tab open: `capacity.severity_changed` on the way up (and on a partial
recovery that is still degraded), `capacity.severity_recovered` on a landing
back at OK. The built-in **Capacity severity escalated** automation alerts on
the first and clears on the second, so a capacity alert retires when capacity
is actually healthy rather than on a timer. Add a **When it clears** action to
that automation if you want the all-clear delivered as well — see
[Automation-Triggers](Automation-Triggers).

A change only counts once it has held for the **alert hold** (30 minutes by
default, in either direction). The card shows what alerting last recorded, or
the change it is waiting out. The hold is set on the trigger step of a capacity
automation, not here — see
[rule 105](Business-Rules#rule-105).

Only the 10-minute capacity check records these Events. A change becomes one
only after every check for the **alert hold** agrees, in either direction, so a
short spike never alerts and a host hovering at a threshold cannot clear and
re-raise its alert on alternate checks
([rule 105](Business-Rules#rule-105)). The hold is **Alert after a capacity
change holds for** on a capacity automation's trigger step: 30 minutes by
default, from **Alert on the first reading** up to 4 hours. The Event's message
says how long the change held.

The card's pill and reasons are the **live** grade, so they can differ from what
alerting has recorded. The alert-hold status on the card says which: the grade
alerting has recorded and since when, or the change it is waiting out ("seen for
10 of 30 min") and the time it is recorded if every check until then agrees. The
"since" time is when that grade was recorded, not the last check, so it can be
days old on a healthy install. When every check passes it is the second sentence
of the **All capacity checks passed** line; otherwise it sits below the list of
reasons. An
open capacity alert beside a card that reads **Healthy** is a recovery still
inside its hold.

### Where the database size figures come from

**Current size** is every relation in the database: Polaris's own tables with
their indexes, TOAST and TimescaleDB chunks, plus the pg-boss job queue's schema
and PostgreSQL's own catalog. The table list under it accounts for all of it —
Polaris's tables as rows, then an italic line each for the pg-boss queue, the
PostgreSQL catalog, anything in another schema, and a **Total** that matches the
figure above. If a number looks wrong, the row that explains it is in that list.

Sizes are read from PostgreSQL's catalog rather than by measuring the data
directory, which keeps the tab instant on a large install. The trade-off is
freshness: a figure is accurate as of the last `VACUUM`/`ANALYZE`. Two
conditions are called out in place rather than left to guess at:

- **Relations that have never been analyzed** report zero pages whatever they
  hold, so the sizes leave them out. Autovacuum only analyzes a relation after
  enough writes, so one nothing writes to — an old compressed TimescaleDB
  chunk after a PostgreSQL major-version upgrade, say — stays that way until
  you run `vacuumdb --analyze-only` against the database. The card says how
  much is missing and how loudly according to how much it is:
  - **"N relation(s) that have never been analyzed hold about X"** (a
    warning) — more than 64 MB, or 1% of the database, is left out. Run the
    `vacuumdb` above and reload.
  - **"N small relation(s), about X, are not yet analyzed"** (a small footnote under the table list) —
    normal on any TimescaleDB install, since every chunk compression leaves a
    small one behind. Nothing to do.
  - **"N relations have never been vacuumed or analyzed — too many to size
    individually"** — the state right after a restore or a major-version
    upgrade, which does not carry statistics across. Every size may be well
    short; run the `vacuumdb` above.

  Empty tables are not counted: zero pages is the truth for them.
- **"Hypertable sizing is degraded"** — Polaris could not read TimescaleDB's
  chunk catalog, so every sample table is listed at its parent size, which is
  near zero, and its real bytes show up under *Unattributed*. The sizes are
  wrong until it is fixed; the total is not. This is the shape a TimescaleDB
  major upgrade can break, so it is worth a look after one.

The card does not show a projected size. A capacity warning that names a
*steady-state* size is quoting a projection, not a measurement: the peak size
the database reaches if monitoring settings stay as they are, which can sit
above the current size while sample tables are still filling. Shorter retention
or a slower cadence lowers it.

### Platform Lifecycle

Grades what this host is actually running — Node, PostgreSQL, TimescaleDB, Go,
nginx, Java, the OS — against committed end-of-life dates, and links the upgrade
steps. Only a row that needs attention is tinted; a current, not-installed
or unknown component is a plain row, with its colour on the Status pill alone.

Platform findings are listed on this card, not on the Database card: they still
reach the sidebar alert, Events and email through the capacity snapshot, but
the Database card neither lists them nor takes their colour.

A component **below the minimum** is flagged critical. An upstream end-of-life
is flagged and emailed but deliberately does **not** hold a permanent banner
open, since it clears only in a maintenance window.

**Security update** means the version line is supported but the installed
patch has a published security advisory open against it — the row names the
advisories, each with the vendor's severity rating, and the release to move to.
The row's colour follows the worst rating: low is blue (watch), medium amber,
high or critical red, one step higher for a network-facing component such as
Node. Amber and red rows are flagged and emailed like an end-of-life; a blue
one shows on the card only. Every component with an open advisory, whatever
its colour, also gets its own dismissable **security update** panel in the
sidebar for anyone who can change server settings, coloured by the CVE rating
itself; it comes back only when a new advisory opens on that component. None holds the capacity banner open: the fix
often waits on your OS vendor's package repository catching up. On a systemd
install, `deploy/upgrade-node.sh` applies a Node patch in place; on Docker,
pull the current image.

### Database tools

Polaris checks the **resolved** `pg_dump` and `psql` for compatibility with the
server ([rule 47](Business-Rules#rule-47)). Presence is not compatibility, and
`alternatives --display` reports its own bookkeeping rather than the file on
disk — neither of which this check relies on. When both are fine nothing is
shown; when either is not, a **"Backups cannot run on this host"** banner
above the backup history names the versions, the path and the fix.

> The agent binary build lives on **Integrations → Agents**, and
> certificate pin rotation on the **Web Server** tab's
> [HTTPS Certificate](#https-certificate) card.

---

## Retention

Two cards.

**Sample Retention** — how long each kind of sample is kept at each tier:
detail, then hourly rollups, then daily rollups. Per cell, **N** keeps N days,
**0** drops that tier and **−1** keeps it forever; the defaults are 7 days
detail / 30 days hourly / 365 days daily, and **Restore defaults** puts them
back. Interface, storage and IPsec-tunnel rows apply only to the ones you
selected for monitoring — unselected ones are kept 24 hours and not rolled up.
Changes take effect on the next nightly prune and the next chart request.
Pruning is by `drop_chunks`, never by row delete.

**Agent OS Event Log** — off by default. When on, Polaris Agents ship matching
Windows Event Log / Linux journald entries into the audit log, filtered by a
minimum severity, a journald priority and a list of Windows channels, and
bounded per push and per asset per hour (overflow is summarised into one
event). Event messages can carry hostnames or sensitive text, so keep the
filter tight. **Also collect power events at any severity** (on by default)
lets shutdown, restart and power-button entries past the severity and priority
filters, so a clean shutdown is recorded without lowering the filter to Info
([rule 208](Business-Rules#rule-208); agents 0.31.0 and later).

Audit-event retention (7 days by default, [rule 8](Business-Rules#rule-8)) and
syslog / SFTP archival are set on the [Events](Events#retention-and-archival)
page, not here — and note that **anything archived leaves the host**.

---

## API Tokens

[Bearer tokens](Users-Roles-and-Permissions#api-tokens) bound to roles, and the
**API-docs source-IP scope**.

That scope gates the unauthenticated developer-docs page at `/api`:

| Value | |
|---|---|
| `loopback` | |
| **`rfc1918`** | the default |
| `custom` | entries must sit **inside RFC1918**, and are re-filtered on read |

Loopback is always allowed while the page is enabled.

The gate **drops the socket and fails closed** — the opposite of login
restriction's fail-open — because this fronts an unauthenticated disclosure
surface. Being outside the scope yourself **warns, never refuses**, and the save
reports a best-effort re-render of the managed nginx allow block.

---

## High Availability

See [High availability](High-Availability). The tab is a **procedure**: five
cards in build order, each returning nothing until its step applies.

Reads are `serverSettingsSystem:read`; everything that hands over or revokes the
keys to the install is `serverSettingsSystem:write` — the key's top rung.

---

## Tags

> The registry — and putting a tag on anything — is the **Tags** permission
> key, not Server Settings: a tag on a device is write reach for everyone who
> holds that tag, so tagging is an administrator's act. Every built-in role
> may *read* the registry (the pickers need its colours); only `admin` may
> change it. See [Tags are an administrator's grant](Users-Roles-and-Permissions#tags-are-an-administrators-grant).

The last card on the **Identification** tab, gated `serverSettingsSystem` with
mutations at `write`.

The registry holds every tag, its category and colour, and optionally a
**filter that auto-assigns it** (the **Auto-assign by filter** switch in Add /
Edit Tag). A preview reports the match count, a sample, and the `+add` /
`-remove` delta against the tag's current assignments.

**A Native VLAN condition tags interfaces as well as devices.** The filter's
**Native VLAN** field matches a device with any port whose untagged (native)
VLAN is that number, trunk ports included, so *Native VLAN is equal to 30*
selects every switch with a port on VLAN 30. The tag then also goes on **each
of those ports**, shown in the device's Interfaces table and interface panel
with a ⚙. When a port moves off the VLAN its tag comes off, and when a switch
has no port left on the VLAN the switch loses the tag too. The preview adds the
number of interfaces the tag would land on. The value list names each VLAN the
way the fleet's VLAN interfaces do (*30 · Users_VL30*). See
[rule 133](Business-Rules#rule-133). You don't need a filter for a VLAN
IPAM already knows: tag the FortiGate's network on the IPAM page and the
switches carrying it inherit the tag, trunks included
([rule 137](Business-Rules#rule-137)).

A tag's colour is either a **custom colour** or a **severity colour**
(*Severity: Notice* … *Severity: Critical* in the Color field). A severity
colour follows the theme: the tag is drawn in the same colour as that
severity's chart bands, on whichever theme you are using. A custom colour fills
the pill as picked, but its **label** is darkened on the light themes and
lightened on the dark one as far as it takes to stay readable, so a white or
pale-yellow tag (or a navy or black one) still reads. Region and role colours
are drawn the same way. Through the API,
`color` is a hex (`#rrggbb` or `#rgb`) or `severity:<level>`
(`severity:warning`); anything else is refused.

Every install starts with five tags in the **Priority** category, one per alert
severity and given that severity's colour: **Notice**, **Informational**,
**Warning**, **Serious** and **Critical**. They are **built in**
([rule 136](Business-Rules#rule-136)). Nobody can rename, recolour or move them
to another category, and they have no Delete button, whatever their role. The
only thing you can edit is their **device filter**. A filter only adds the tag
to the devices it matches. You can still put a Priority tag on any asset or
interface by hand, and a filter never removes a tag that was added by hand.

A down automation can take its severity from these tags. See [Automation
Triggers](Automation-Triggers#severity-from-the-priority-tag).

Upgrading an install where one of the five had been changed: a tag that still
has the name moves back into **Priority** with its severity colour and keeps its
devices. A missing one is re-created. A tag that was renamed (say *Critical* to
*P1*) stays an ordinary tag, and a new *Critical* is created beside it.

**Click a tag** to open a slide-in that lists every asset carrying exactly that
tag, with each asset's address, type and state. Click an asset to open its
details. The list needs `assets:read`, so without it the tags are not
clickable. It shows the first 1,000 assets and gives the full count.

Three locked behaviours:

- **Azure tags are read-only.** Tags whose name starts with `azure:` are
  mirrored from Azure resource tags by the [Azure Arc
  integration](Integration-Azure-Arc#azure-tags-on-devices). They have no Edit
  or Delete button, and Polaris removes one by itself once no asset carries it.
- Writes **refuse the Device-Map-owned "Map Regions" category** — those rows
  belong to the map.
- The registry **refuses the `region:` prefix by name in every category**, and
  asset writes refuse a newly *added* `region:` tag that names no region. Neither
  guard is retroactive — see [rule 54](Business-Rules#rule-54).

The picker-shaped read is deliberately **auth-only**, not gated on
`serverSettingsSystem`: the shared tag picker renders on asset, block and network
forms, and none of those roles hold that key.
