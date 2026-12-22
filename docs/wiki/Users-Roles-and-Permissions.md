# Users, roles and permissions

**Users** in the sidebar (admin only). Three sections: **Users**, **Roles**
and **Group Mappings**, plus a gear (**Settings**) button in the page header
that opens the sign-in configuration (tabs **SAML**, **OIDC**, **LDAP**,
**App Proxy**, **Authentication** and **Browser Registration**).

---

## The model

Every route declares a **function key** plus a required **level**. A role is a
matrix over the 39 keys:

```
none  <  read  <  write  <  fullwrite
```

**Most keys do not offer all four.** See [Short ladders](#short-ladders) below:
a rung only exists where it grants something the rung beneath it does not.

A user has one role. A bearer token is bound to one role at mint time and passes
the same gates a session does.

### Ownership and tags

Twelve keys carry an **ownership dimension**. On nine of them — `assets`,
`assetsQuarantine`, `alerts`, `maintenanceManagement`, `discoveryConflicts`,
`staleReservations`, `deviceMap`, `subnets`, `reservations` — the dimension is
**widened by tags** ([rule 141](Business-Rules#rule-141)):

| Level | Your tags | Reaches |
|---|---|---|
| `write` | none | records **you** created — a device you added by hand or adopted from your own Network Discovery, a network or reservation you made |
| `write` | one or more | those, **plus** every record carrying one of your tags (a map region counts: a device in your region, a network a FortiGate in your region serves) |
| `fullwrite` | any | every record |

Tags come from your account and your sign-in groups together. A device
integration discovery brought in has no owner and no tags, so until someone
[tags it](#tags-are-an-administrators-grant) only Full Read-Write reaches it.
What "the record" is depends on the key: an alert is judged on its device, a
maintenance window on the devices it names (a window with a device *filter*
is Full Read-Write — it reaches devices nobody has yet), a conflict on any of
its members, a site layout on the site's FortiGate, a stale reservation on its
network. Lists and details say per row what you may change, and a bulk action
with one row out of your reach does nothing. To limit a role to its owner's
and tagged records, give it Read-Write (not Full) and assign tags.

On the other three — `contacts`, `credentials`, `networkScan` — the records
carry no tags, so the rule is the original one:

| Level | Reaches |
|---|---|
| `write` | rows **you** created |
| `fullwrite` | anyone's |

**A row with no creator is unowned and therefore `fullwrite`-only.** Discovered
networks have no creator, which is why archiving one is `fullwrite` — retiring a
site's address space is not an own-rows action.

Saved filters, saved dashboards and their folders have an owner of their own,
which can be a user, a role or a region, and `fullwrite` does **not** reach
someone else's owned one. It manages only those with no owner
([rule 140](Business-Rules#rule-140)).

### Tags are an administrator's grant

A tag on a device is **write reach**: Read-Write on the asset-side keys
reaches the rows you own *or that carry one of your tags*
([rule 141](Business-Rules#rule-141)). So whoever may put a tag on a record is handing
out access, and that is the **Tags** key's grant — not Assets, Subnets or
Users write:

| `tags` level | May |
|---|---|
| `read` | see the registry (every built-in has it — the pickers draw their colours from it) |
| `write` | manage the registry (create, rename, recolour, delete, auto-assign filters, the *force predefined tags* setting) **and** put a tag on, or take one off, any record: a device, a port, a network, a block, a user, an IdP group mapping |

A form that may not edit tags still shows the record's tags, as fixed chips,
and posts them back unchanged. Only the built-in `admin` holds Tags Read-Write;
grant it to other roles deliberately.

### Short ladders

A key declares **only the levels it can actually hold**, and most hold fewer
than four. The rule is that a rung has to grant something the rung below it does
not — otherwise it is a radio button that changes nothing, and picking it is a
decision the operator did not really make.

| Ladder | Keys | Why |
|---|---|---|
| `none \| read` | `assetsProbe`, `assistant` | Nothing on them writes anything in Polaris (a probe dials the device; the assistant uses your own permissions), so Read *is* the whole grant |
| `none \| read \| write` | 16 keys — see the tables below | No route asks for Full Read-Write on them. It means something only where it lifts an ownership filter or reserves a more dangerous act |
| `none \| write` | `serverSettingsData`, `assetMerge`, `agentDeploy`, `alertClear` | Nothing on them is merely viewable. The Data key's reads sit on the System key's floor and everything it gates changes the database or hands over a copy of it; each of the three act keys names one dangerous act and nothing else |
| all four | the 12 ownership keys and 5 named exceptions | Marked in the tables below |

The UI renders a dash instead of a radio for an unsupported cell. Stored values
**clamp down, never up** — a `fullwrite` on a read-only key means "as much as
possible", so rounding up would silently grant and resolving to `none` would
silently revoke.

---

## The 39 function keys

**Top rung** names the highest level the key offers. Where that is Full
Read-Write, the last column says what it buys over Read-Write — because that is
the only thing that justifies the rung existing.

The keys are grouped by **the page where you manage what they gate**, in the
sidebar's order, and the role editor's permission table uses the same headers.
Server Settings, at the bottom of the sidebar, follows the sidebar pages.
A key whose grant also reaches other pages, such as a credential picker or a
tab in the asset panel, says **Also used on** in both places.

### Dashboard

| Key | Top rung | |
|---|---|---|
| `savedDashboards` | Full RW | named layouts; Read-Write **publishes**, Full RW deletes anyone's |

### Device Map

| Key | Top rung | |
|---|---|---|
| `deviceMap` | Full RW | the geographic map and topology graphs — **ownership**; Read-Write saves layouts on sites whose FortiGate you added or that carry your tags, Full RW any site |
| `mapRegions` | Read-Write | draw / edit / delete region polygons |

### Application Map

| Key | Top rung | |
|---|---|---|
| `applicationMap` | Read-Write | the connectivity graph; Read-Write saves the shared layout |

### Path Monitor

| Key | Top rung | |
|---|---|---|
| `pathChecks` | Read-Write | [path checks](Path-Monitor). Read-Write tells every matching Polaris Agent to send traffic to a destination on a schedule. Running a check **from the Polaris server** also needs Read-Write on `networkScan` (Network Discovery), because the server probes from its own network. Gates the **Path Monitor** page (sidebar, under Application Map). Starts at each role's **Application Map** level, so the built-in roles read the same on both |

### IP Management

| Key | Top rung | |
|---|---|---|
| `ipBlocks` | Read-Write | top-level CIDR blocks |
| `subnets` | Full RW | networks — **ownership**; Full RW also covers exclusions and archive |
| `allocationTemplates` | Read-Write | saved multi-network allocation templates |
| `reservations` | Full RW | including DHCP push — **ownership**. *Also used on: Assets, Events.* |

### Assets

| Key | Top rung | |
|---|---|---|
| `assets` | Full RW | inventory CRUD and export. **Read-Write also starts a firmware upgrade** on a switch, access point or FortiGate, or schedules, changes and cancels one for later. **Full RW** today = manage ownerless saved filters and folders ([rule 140](Business-Rules#rule-140)); deploying the agent and merging are their own keys, below. Putting a tag on a device is **Tags** Read-Write, not this key. A new address on a device a FortiManager or FortiGate integration manages also needs `integrations` Read-Write ([rule 111](Business-Rules#rule-111)) |
| `assetMerge` | Read-Write (no Read) | **merge any two asset records** into one — one record is deleted. Every merge path: the asset panel, the selection menu, the duplicate-IP / duplicate-serial / chassis-swap conflict cards |
| `agentDeploy` | Read-Write (no Read) | **deploy the Polaris Agent**: install / retry / reinstall / upgrade / uninstall, bulk deploy, an integration's auto-deploy toggle, an agent host's reboot opt-in, a process's log-path glob. *Also used on: Integrations.* |
| `assetsQuarantine` | Full RW | push MAC quarantine to FortiGates, release, verify — **ownership**; Read-Write reaches devices you added or that carry your tags, Full RW any device and the sighting settings |
| `assetsProbe` | **Read-Only** | probe-now, SNMP walk, DNS lookup — a probe writes nothing here |
| `networkScan` | Full RW | [active-scan Discoveries](Network-Discovery) — **ownership** |
| `assetMonitorSettings` | Full RW | monitor cadence and retention overrides at every tier, plus the auto-decommission thresholds. **Full RW = the outage simulation**. *Also used on: Integrations.* |
| `alerts` | Full RW | **Read** = view · **Read-Write** = acknowledge. Clearing is `alertClear`. Full RW = acknowledge alerts on any device (Read-Write reaches only devices you added or that carry your tags). *Also used on: Dashboard.* |
| `alertClear` | Read-Write (no Read) | **clear** (dismiss) an alert — it ends the alert, stops escalation and runs the automation's reset actions. *Also used on: Dashboard.* |
| `maintenanceManagement` | Full RW | maintenance windows — **ownership**; Read-Write reaches windows you created or on chosen devices you added or that carry your tags, Full RW any window and filter-based windows. *Also used on: Events, Path Monitor.* |

### Events

| Key | Top rung | |
|---|---|---|
| `events` | Read-Write | the audit log, its retention, and syslog / SFTP archival; the Events page's [Calendar](Events#calendar), which also shows maintenance windows only with `maintenanceManagement` Read and reboots and firmware upgrades only with `assets` Read |
| `discoveryConflicts` | Full RW | accept / reject / merge conflicts — **ownership**; Read-Write resolves a conflict with a member you added or that carries your tags, Full RW any |
| `staleReservations` | Full RW | snooze / ignore stale DHCP reservation alerts — **ownership**; Read-Write reaches reservations you created or whose network carries your tags, Full RW any, plus the threshold |

### Automations

| Key | Top rung | |
|---|---|---|
| `automationManagement` | Read-Write | automations and delivery channels |
| `automationScripts` | Read-Write | **RCE-equivalent** — see [Automation scripts](Automation-Scripts) |
| `contacts` | Full RW | the address book — **ownership** |

### Integrations

| Key | Top rung | |
|---|---|---|
| `integrations` | Full RW | integration CRUD + discovery. **Full RW = abort a discovery in flight** |

### Users

| Key | Top rung | |
|---|---|---|
| `users` | Full RW | user CRUD, role assignment, TOTP and passkey reset. **Full RW = IdP group mappings** |
| `roles` | Full RW | **the matrix itself** — Full RW here plus Full RW on Users is admin-equivalent |
| `authentication` | Read-Write | how operators sign in: the SAML / OIDC / LDAP / App Proxy providers, the passkey policy and the password policy |

### Server Settings

| Key | Top rung | |
|---|---|---|
| `serverSettingsSystem` | Read-Write | HTTPS, branding, DNS, the server timezone, certificates, capacity, HA, the agent fleet |
| `tags` | Read-Write | the **tag registry** and **assigning tags to any record** — see [Tags are an administrator's grant](#tags-are-an-administrators-grant). *Also used on: Assets, IP Management, Users.* |
| `serverSettingsData` | **Read-Write** (no Read) | backup, restore, **download**, queue mode, security tokens, restart, in-app updates |
| `credentials` | Full RW | stored SNMP / WinRM / SSH / REST / HTTP credentials — **ownership**. *Also used on: Assets, Integrations, Path Monitor.* |
| `firmware` | RW | the firmware repository for switches, access points and FortiGates. Read = see the Repository tab; Read-Write = upload / delete images, choose the primary and bind device logins (or, for FortiGates, an API token — including the discovering integration's). **Starting an upgrade is not on this key** — it needs Read-Write on **Assets** ([rule 87](Business-Rules#rule-87)). *Also used on: Assets.* |
| `mibDatabase` | Read-Write | upload / browse / walk SNMP MIBs. *Also used on: Assets.* |
| `manufacturerProfiles` | Read-Write | per-vendor telemetry profiles — CPU/memory/temperature OIDs, custom widgets — **and the manufacturer alias map**, which decides which profile a device gets. *Also used on: Assets.* |
| `deviceIcons` | Read-Write | operator-uploaded topology icons. *Also used on: Device Map.* |
| `apiTokens` | Read-Write | long-lived bearer tokens |

> `serverSettingsData` has no Read rung because **downloading a backup is not a
> read** — the archive is the entire database. A Read rung would make "may look
> at the Data tab" and "may walk off with the database" the same grant. Every
> other read on that tab rides the System key's floor.

> The manufacturer alias map sits on **`manufacturerProfiles`**, not a key of
> its own. An alias rewrites the manufacturer on every matching asset, and that
> is what picks the device's profile — so editing aliases is editing which
> profile applies. See [Rule 43](Business-Rules#rule-43).

### Every page

| Key | Top rung | |
|---|---|---|
| `assistant` | Read | the [AI assistant](AI-Assistant) chat button. It cannot widen a role — every lookup it makes uses **your own** permissions — so every built-in role has it, `readonly` included |
### Who may change how people log in

`authentication` is **its own key, separate from `serverSettingsSystem`**, and
it is worth knowing why if you maintain custom roles.

Identity-provider configuration repoints every login in the install at an
identity provider of your choosing. That is not a lesser grant than changing
the logo, and an admin delegating "some server settings" is almost never
delegating the install's login path. Keeping the two apart lets you hand out
TLS, HA, tags, DNS, the server timezone, branding, capacity and the agent fleet
(`serverSettingsSystem`, which tops out at Read-Write like most keys) without
handing out the login path. A role can see the sign-in configuration with
`authentication` Read-Only; repointing it takes `authentication` Read-Write,
which is a decision rather than a side effect.

Two neighbours deliberately sit elsewhere. **IdP group mappings** remain on
`users` Full Read-Write: a mapping decides which *role* an IdP group receives,
which is granting authority rather than configuring authentication, and it is
already the documented path to admin outside the last-admin guard. And the
**login-page source-IP restriction** remains on `serverSettingsSystem`: it
governs who can reach a page over the network, not how Polaris decides who you
are.

---

## The six built-in roles

| Role | Editable? | Grants |
|---|---|---|
| **`admin`** | **protected** — cannot be edited or deleted, and is hidden from the list | every key at its **top rung** |
| **`readonly`** | protected — like `admin`, hidden from the Roles list | `read` on everything non-admin, `none` on admin-only keys |
| **`networkadmin`** | editable, not deletable | IP space / integrations / map regions / conflicts at write; `subnets` + `reservations` at **Full RW**; assets, topology layouts and maintenance windows at write |
| **`assetsadmin`** | editable, not deletable | assets / quarantine / monitor settings / maintenance / automations at write; **Alert Clear**; own-row write on networks, reservations and **credentials**; integrations readable |
| **`user`** | editable, not deletable | own-network / own-reservation write; read elsewhere |
| **`restricted`** | protected, hidden from the Roles list | **nothing**. Every permission is *none*, including ones added in later versions. A first-time SSO / LDAP / App Proxy user whose groups match no group mapping lands here, and their dashboard tells them to contact an administrator ([rule 214](Business-Rules#rule-214)) |

Only **`admin`** holds **Merge Assets**, **Agent Deploy** and **Tags** Read-Write;
`admin` and `assetsadmin` hold **Alert Clear**.

**`readonly` is the floor** for the roles that exist to do something (`restricted`
exists to do nothing). No such built-in role reaches *less* of Polaris than the
look-only role does — a role that exists to do more than look should never see
less. There is exactly one deliberate exception: `user` holds `networkScan: none`
where `readonly` holds `read`, because that role exists for address-space
self-service and an active sweep is IDS-visible.

Create custom roles with **+ Add Role** in the **Roles** section. To start
from an existing role instead, choose **Clone** from that role's menu: a new
role opens with the same permissions, description and colour under the name
`<role>-copy`. Rename it, change what you need, and **Save**; nothing is
created until you do. A built-in role can be cloned too, and the copy is an
ordinary custom role you can edit. A role bound to any API token refuses
deletion.

---

## Two guards that cannot be talked around

### The last-admin guard

Nothing may leave Polaris with **zero** users holding `users:fullwrite` **and**
`roles:fullwrite`. Enforced on role change, on user delete and on disabling an
account. A disabled account never counts toward it.

### No escalation

**Nobody hands out authority they do not hold** ([rule 48](Business-Rules#rule-48),
[rule 114](Business-Rules#rule-114)).

Every place a grant is made — creating or editing a role, creating an account
on a role, moving an account to a role, binding an API token to a role — is
refused **403** if it would grant any permission above your own level, unless
you are admin-equivalent. Editing a role is refused only for the permissions the
edit **raises**, so you can still rename or adjust a role that holds something
you do not. Beyond that, the admin-equivalent pair is guarded at these places:

A caller whose own permissions are not admin-equivalent is refused **403** at
the four places the grant could be minted:

- `POST /roles` and `PUT /roles/:id` — writing the two `fullwrite` grants onto a
  new role, or onto the role you already hold
- `POST /users` — creating an account on an admin-equivalent role **with a
  password you choose**
- `PUT /users/:id/role` — promoting an existing account into it

The same bar applies to **acting on** an account that is already
admin-equivalent. Resetting its password, removing its two-factor method or its
passkeys, deleting it, or moving it to another role is refused **403** unless
you are admin-equivalent too, because each of those is a way to become that
administrator. Accounts on any lesser role stay within **Users** Read-Write, so
a help-desk role can still reset their passwords.

Without it, both `users:write` and `roles:write` would be a **one-step path to
full control of the install**, and the shortest one needs no existing account at
all.

> It is **not four-eyes.** A caller who already holds admin-equivalence is
> unaffected, and the check is skipped entirely when the target permission set is
> not admin-equivalent — so every ordinary role edit is untouched.
>
> It is the **mirror** of the last-admin guard, and neither replaces the other:
> that one refuses to **demote** the last admin, this one refuses to **promote**
> into the tier. A "you cannot change your own role" check is not an escalation
> guard — the escalation runs through somebody else's row.

A request with **no role snapshot resolved counts as not admin**. It fails
closed.

---

### Roles flagged for review

Installs upgraded from a pre-1.0 version only: Read-Write on **Server Settings →
System**, **Server Settings → Data**, **Automation Scripts**, **Automations** and
**Maintenance** reaches more than it did in earlier versions. Custom roles that
held Read-Write on any of them carry a **Review grants** badge in the Roles list,
and the capacity card names them. Nothing was taken away. Check that the access is intended, then
save the role or choose **Mark reviewed** from its menu
([rule 114](Business-Rules#rule-114)).

---

## Tags and region scope

`User` and `GroupMapping` each carry two operator-typed tag dimensions:
**region tags** and **other tags**. Empty means **unrestricted**. **A role
carries no tags**: a role says what a person may *do*, a tag
says *which records* — so tags live on assets, on users and on IdP group
mappings, and a role is the permission matrix alone.

A session's effective scope is the **union** of user and group-derived
tags, per dimension. Group-derived tags are re-resolved live on every
`/auth/me`, never persisted onto the user's own columns — so operator-set tags
survive a re-login.

**Assign Tags (users) and the group-mapping editor edit both dimensions through
one picker.** A map region already *is* a registry tag (`region:<name>` in a
locked category), so a separate region control listed the same names twice in
the same dialog. The prefix carries the split instead.

Two behaviours that exist because the columns hold **bare names with no foreign
key**:

- **A region rename carries these columns with it.** A rename that left them
  behind would revoke every scoped operator's region **in silence** — the tag still
  present, matching no region, and every name-resolving consumer quietly reaching
  nobody.
- **A region delete never strips them.** There is no new name to move an
  assignment to, so the assignment survives and a **warning Event names who now
  holds a dangling one**.

> An orphaned region tag makes region-based routing send nothing, rather than
> wrongly widening the alert to the parent region
> ([rule 58](Business-Rules#rule-58)).

**Region scope never narrows an administrator's alerts.** An admin-equivalent
role (Full Read-Write on both `users` and `roles`) sees and can acknowledge
every alert, whatever region tags its user or SSO group carry. An admin
in a regional IdP group picks up that group's tags without anyone meaning to
narrow them, and the Active Alerts widget and the device's Alerts tab are not
region-scoped — so a scoped admin would see an alert there and then be told it
was "not here any more" by its acknowledge card. Every other role is
narrowed by its regions on the Alerts list and the acknowledge page.

The Users list draws **both** dimensions under the username — regions in their
map colour, then tags in their registry colour.

---

## Authentication

**Users → Authentication settings** (the gear), one tab per provider (SAML,
OIDC, LDAP, App Proxy). Session behaviour and the password, passkey and
login-access policies are on its **Authentication** tab. Local accounts need no
provider set up.

| Provider | Notes |
|---|---|
| **Local** | optional TOTP and/or passkeys |
| **Azure SAML** | the callback is a **cross-site POST** |
| **OIDC** | authorization-code + PKCE. Requires `POLARIS_PUBLIC_URL` to derive the redirect URI. Its callback is a **same-site GET** |
| **LDAP / AD bind** | routes through the ordinary login form |
| **Entra App Proxy header SSO** | see below |

> The SAML callback is a cross-site POST, so a reverse proxy or WAF in front of
> Polaris must allow it.

### Disabling an account

A user's row menu on the Users page has **Disable account** (and, on a disabled
account, **Enable account**). It needs `users:write`, and you cannot disable
yourself. Disabling is also the only way to take the **default administrator** out of
use — the account the install was created with keeps the admin role and cannot be deleted
(business rule 207(a)), so its menu has no Change Role or Delete. Disabling:

- signs the user out everywhere at once;
- refuses every way of signing in — password, passkey, SAML, OIDC, LDAP and
  Entra App Proxy. The refusal comes only after the password or sign-in checks
  out, so someone guessing passwords does not learn that the account is
  disabled. Signing in through SSO does not re-enable it;
- stops every alert to the account: it no longer matches as a recipient of any
  automation (by role, region, tag, name, Cc or Bcc, or an escalation tier),
  and its push-enabled devices are removed. An email address typed into an
  automation is not an account and keeps receiving;
- deletes the account's **private** saved filters, saved dashboards and folders,
  and leaves its **public** ones in place with no owner, so the people using
  them keep them. Full read-write holders can then reassign, take or delete them
  ([rule 140](Business-Rules#rule-140)).

The dialog shows how many items each of those will affect before you confirm.
Deleting a user does the same to their saved items.

**Scheduled work the account booked.** A reboot or firmware upgrade someone
booked is approved work and **still runs on schedule** after their account is
disabled or deleted. So that this is never a surprise, the Disable dialog — and
the Delete dialog, when there is anything to show — lists every pending reboot,
firmware upgrade and group firmware upgrade the account booked, with the device
and the time. Tick the ones that should be cancelled; nothing is ticked for
you. The ticked bookings are cancelled first, and if one cannot be cancelled
the account is left as it was so you can choose again. Cancelling a booking
here needs what it needs anywhere else — Read-Write on **Assets**, and the
device within your reach — so a booking you may not cancel is still listed,
with its box locked. A group upgrade that is already running is stopped from
the nav bar's operations panel instead, and maintenance windows are not
listed: they stay on the Maintenance page ([rule 140](Business-Rules#rule-140)). **Enable account** lets the
user sign in again and receive alerts again; nothing that was deleted or
released comes back, and each of their browsers turns push back on by itself the
next time it opens Polaris. A disabled account shows a **Disabled** badge beside
its name.

### Sessions

PostgreSQL-backed, **8-hour** max age, HttpOnly, `SameSite=Lax`.

`Secure` is **not unconditional** — it is set only when the request is HTTPS,
including behind a proxy **but only when `TRUST_PROXY` is set** so
`X-Forwarded-Proto` is believed. A plain-HTTP lab install is a supported shape,
so nothing may hard-require a `Secure` cookie.

### Second factor, sessions and sign-in

([rule 108](Business-Rules#rule-108))

- **Wrong second-factor codes keep counting.** Typing the password again does not
  reset the account's failure count, so five wrong codes lock the account whatever
  is typed in between. A completed sign-in resets it.
- **A TOTP code works once.** The 30-second step it belongs to is recorded, and a
  second use within its window is refused, as RFC 6238 requires.
- **Account changes sign the user out.** Deleting a user, changing their role, or
  resetting their password, two-factor method or passkeys ends every session they
  hold; changing your own does not end the one you are using. A session is also
  checked against its account about once a minute, so a deleted or re-roled account
  does not keep its old access until the cookie expires.
- **Registering a passkey asks for your current password**, because a passkey is a
  way in that skips the password. A wrong password counts toward the same lockout
  as a wrong password at sign-in.
- **Your own password, two-factor and passkey routes need a signed-in session.** An
  API token cannot use them.
- **Azure SAML** ties a response to its request when it names one, and refuses a
  sign-in response that has already been used. Sign-in started from the Azure My
  Apps portal is still accepted.

### Browsers

([rule 212](Business-Rules#rule-212))

Polaris remembers each browser an account signs in from, named from the browser
and system ("Chrome on Windows", "Safari on iPhone"). A browser is recognised by
a long-lived cookie Polaris gives it on first sign-in, so clearing cookies or
using a private window counts as a new browser. Every sign-in path is covered:
local, LDAP, SAML, OIDC and App Proxy.

- The Users list's **Browsers** column shows how many browsers an account has
  and how many are signed in now. **Browsers** in a user's row menu opens the
  list: status, last seen, last address and first seen. If the last address is
  in a network Polaris manages and belongs to an asset, an **Asset** column
  names that asset; click it to open the asset's details. It shows only for
  people who can read assets, and stays empty when the address is not in a
  managed network or more than one asset could own it.
- Each browser has a **thumbprint**, a short code such as `a3f9-1c22` taken from
  its cookie. Hover over a browser's name to see it, and click it to copy it.
  The same code shows in **My browsers** on the user's own laptop or phone, so
  you can tell which of two "Chrome on Windows" rows is theirs. Click a last
  address to copy it. A thumbprint belongs to one browser: clear its cookies or
  switch browsers and it gets a new one. Updating the browser does not change it.
- **Sign out** ends that browser's sessions; it has to sign in again but stays
  known. **Remove browser** also forgets it, so its next sign-in counts as a new
  browser (the record is kept, marked removed, for the audit trail). **Sign out
  everywhere** ends every session of the account. These need `users`
  Read-Write; with Read you can see the list but not act on it.
- A browser that expired for going unused (see
  [Registered browsers](#registered-browsers)) stays in the list, greyed and
  marked **Expired**, until someone removes it.
- Each user manages their own from **My browsers** in the account menu (desktop
  and phone): rename, sign out, remove, or **Sign out all other browsers**.
- The browser you are using can be renamed but not signed out or removed from a
  list; use **Sign out** in the account menu for that.
- A new browser writes an `auth.device.new` event. To be told about it, build an
  automation from **User signs in from a new device**
  ([Automation-Triggers](Automation-Triggers#event)).

### Registered browsers

([rule 212](Business-Rules#rule-212))

An install can require that people use Polaris only from **registered
browsers**. Signing in is then not enough: until the browser is registered to
that account, the person sees no data and can do nothing but register it or
sign out. It is a second layer on top of signing in, enforced by the server,
and it covers every sign-in method.

Everything below is set in Users › **Settings** › **Browser Registration**.
Only administrators see that tab (Full Read-Write on both Users and Roles).

**Turning it on.** Tick **Require Browser Registration** and **Save**. Polaris
refuses unless two things are true, so that turning it on cannot lock everyone
out: the browser you are using is registered to you, and at least one approver
has a registered browser. While the gate is off, every browser is registered
the moment it signs in, so these normally pass. Polaris must be reached over
HTTPS, and behind a proxy, `TRUST_PROXY` must be set so Polaris believes the
proxy's `X-Forwarded-Proto`: the browser's registration cookie only exists over
HTTPS. If Polaris thinks a request is plain HTTP, every browser is refused, the
registration screen says the server needs attention, and the server log says
why.

**Before you turn it on.** Every browser already listed under a user's
**Browsers** stays registered. Look through each user's **Browsers** (the Users
row menu) and remove anything you do not recognise.

**Settings in the server's `.env` win.** A setting can also be fixed in the
server's `.env` file (the variables are listed at the end of this section).
One set there is shown greyed in the tab, with a lock and the variable's name,
and cannot be changed in the app. To manage it in the tab instead, delete its
line from `.env` and restart Polaris once.

**Lifetimes and limits.**

| Setting | Default | What it does |
|---|---|---|
| Expire a browser not seen for (days) | 30 | A registered browser not used for this long is de-registered and must register again. It stays in its owner's **Browsers** list, greyed and marked **Expired**, until someone removes it. |
| Codes last (minutes) | 15 | Enrollment codes and emailed codes. |
| Registered browsers per person | 5 | See "At the limit" below. Lowering it never removes a browser. |
| Waiting requests per person | 3 | More are refused until one is answered or runs out. |
| Old cookie still accepted for (seconds) | 600 | A browser's registration renews itself while used; the old cookie keeps working this long, so a second tab is not locked out. |

**A person on a new browser** sees one screen, *Register this browser*, and can:

- **Request registration**, giving the browser a name. The name is filled in
  for you from the browser and device (*Safari on iPhone*, *Chrome on Pixel 8*);
  change it to something you will recognize if you like. The screen then shows
  the browser's **thumbprint** (like `7c0e-b14a`) to read to whoever approves
  it, and opens Polaris by itself once approved.
- **Enter an enrollment code**. An approver issues a code from the user's
  **Browsers** (the **Issue enrollment code** button at its top). It is shown
  once, works once, only for that user, and registers the browser at once.
- **Email me a code**, when **Self-Registration** is on and the account has an
  email address. The code goes to the address on the account, works once and
  replaces any earlier one. An account with no email address is told why there
  is no button, and can still request registration.
- **Approve this browser**, when the person is an approver and **Approving
  their own browsers** allows it (see below). It registers the browser at once.
  A browser already waiting shows **Approve it yourself** instead.

The first time a person is shown that screen in a sign-in, a warning is written
to Events (*signed in on a browser that is not registered … and was shown the
registration screen*, with the browser and the address), so you can see who is
trying to register a browser even before they press anything. Reloading the
screen does not add another.

**Self-Registration** adds **Email me a code** to that screen. While it is on,
the approver list is headed **Notify**: the same people, emailed every time
someone registers a browser so one nobody expected can be removed. They can
still approve requests and issue codes.

**Auto-Registration** registers a browser by itself when it signs in from an
internal address. Under **Which addresses count as internal**, choose one:

- **Private ranges (RFC 1918)** (the default): `10.0.0.0/8`, `172.16.0.0/12`
  and `192.168.0.0/16`.
- **Discovered networks**: the networks in IP management, read when the browser
  signs in, so a network added there counts within a minute. Deprecated
  networks never count. Tick **All discovered networks**, or untick it to build
  **Which networks?** with the same AND / OR conditions as an automation's
  *Which devices?*: **Network** *is within CIDR*, *is within range* or *is in
  network named* (with `*` and `?` wildcards), each with an *is not* form to
  leave networks out. A network counts when the whole of it is inside the
  CIDR or range; typing a single address picks the network that holds it. The
  tab counts the matching networks as you type and lists the first 200.
- **Custom**: type each entry and press **Enter** or **Add**: a CIDR
  (`10.86.0.0/16`), a single address (`10.86.4.17`) or a range
  (`10.86.4.10-10.86.4.50`, or `10.86.4.10-50`). A range covering every
  address (`0.0.0.0/0`, `::/0`) is refused, and the list holds at most 200
  entries.

Only the choice you save is kept: switching to another choice drops the other's
list or conditions. The tab shows the address Polaris sees for you, and whether
it falls inside.

Leave Auto-Registration off until you have confirmed how your proxy sets the
client address. Behind a proxy, Polaris sees the address the proxy reports.
Polaris never trusts a header it cannot prove, so an address it cannot place is
treated as public. Entra App Proxy delivers internet users from an internal
address, so an App Proxy sign-in never registers itself.

**Approving a request.** While a browser is waiting, a flashing yellow dot
shows next to **Users** in the navigation bar and next to the user's name on
the Users page. Only approvers see it. Open the user's **Browsers** from the
row menu; waiting requests are listed first, marked **Pending**. Click the
browser's name to **Approve** it. The confirmation shows the thumbprint, so
check it matches the one on the person's screen. Right-click the row for
**Reject**. Any approver can approve or reject anyone's request, whatever
their own role, an administrator's included. Removing an administrator's
browser, or issuing an administrator an enrollment code, still needs an
administrator.

**At the limit.** A person who already has the most registered browsers
allowed cannot register another by a code, by email or automatically. Their
registration screen says *Too many registered browsers* and offers **Ask an
approver**. Approving that request means choosing one of their browsers to
de-register in its place: the least recently used is chosen already, and the
button says which (*De-register Home PC and approve*).

A pending, rejected, removed or expired browser, or one registered to a
different user, is refused the same way, without saying which. **Remove
browser** in a user's **Browsers** de-registers it and signs it out at once.
On that refusal the browser also clears what it had stored for Polaris
(cached pages, session data and saved list settings; the theme is kept).
Every request, approval, rejection, removal, code and setting change is
recorded on the Events page. A record is never deleted.

**Who approves.** Tick **Administrators** (on by default; it can be turned
off), use **Choose Roles** to add everyone in a role, **Choose Tags** to add
everyone whose account carries a tag, and **Choose People** to add named
accounts. Each choice shows as a pill you can remove. Choosing a role here is
what lets its people approve: there is no separate permission in the role
editor. The read-only and restricted roles, and any role an API token uses,
are not offered. **Reset to default** goes back to Administrators alone.

Each approver is notified the way they chose in their own account menu:
email, push, or both. Someone who chose push but has no push device (or whose
push cannot be delivered) is emailed instead. The summary under the list says
how many people that is, how many are reached by email and by push, and who
cannot be reached at all. **Save** stays off until at least one person on the
list can be reached.

**Approving their own browsers.** By default (**Nobody**) an approver on a new
browser asks like anyone else, and someone else on the list approves it. They
cannot approve their own request from another browser either, or issue
themselves an enrollment code. Choose **Administrators** (admin-equivalent
accounts on the list) or **Any approver** to let those people approve their own
browsers: on the registration screen, or from another of their browsers. Every
other approver is emailed each time, and a warning is written to Events. At
their limit they must de-register one of their browsers first. This setting
lives only in the tab: there is no `.env` variable for it.

**The emails.** The person registering a browser always hears about it, at the
address on their account:

- *Waiting for approval*, when they request it;
- *Registered* (by approval, a code, self-registration, auto-registration, or
  approving it themselves);
- *Not approved*, when a request is rejected;
- the emailed code itself;
- *One of your browsers was de-registered*, when approving at the limit
  removed one.

The approvers (or notify list) are notified (by email, push or both, as each
chose) when a browser is waiting, with a
**Review request** button; when one is registered, self-registered or
auto-registered, or approved by its own owner (with an **Open jsmith's
browsers** button); and when someone changes browser registration to let more
in: turning the gate off, turning Self-Registration on, turning
Auto-Registration on or widening it (switching to Discovered networks counts,
since it follows IP management), raising the days before a browser expires or
the browsers allowed per person, or letting more people approve their own
browsers. Saving does not ask; Polaris emails every approver a
**Browser registration settings changed** message listing each change
(*Setting: was → now*) and naming who made it, and writes a warning to Events. The buttons need `POLARIS_PUBLIC_URL` to be
set; without it the emails go out with no button. An email that could not be
sent is recorded on the Events page as a warning.

The **Review request** button opens an approval page that works on a phone. You
sign in as usual, on a registered browser of your own; the page shows the
request and its thumbprint, and nothing happens until you press **Approve** or
**Reject**. If someone else already acted, or the request ran out, the page
says so (an expired request offers an enrollment code instead).

**If nobody can get in** (for example, no administrator has a registered
browser), run this on the Polaris server to get a one-time code for an account:

    cd /opt/polaris && sudo -u polaris npm run device:enroll-code -- <username>

In a container, run `npm run device:enroll-code -- <username>` inside it. The
code signs nobody in. It only registers a browser: give it to that person, who
signs in with their own credentials as usual and then enters it under
**I have an enrollment code**. The server log warns at start-up when the gate is on and no administrator has a
registered browser. To turn the gate off without signing in, set
`POLARIS_DEVICE_GATE=off` in `.env` and restart. Browsers, approvals and codes
are kept, so turning it on again picks up where you left off.

**Server `.env` variables.** Each one, when set, wins over the tab: the tab shows
its value, locked, with "Set in the server's .env file" and the variable's name.
Delete a line and restart, and that setting goes back to its default in the tab
(Require Browser Registration: off). The tab never keeps its own value for a
setting the `.env` sets, so removing the line never brings back an older one.
The variables:
`POLARIS_DEVICE_GATE`, `POLARIS_DEVICE_TOKEN_LIFETIME_DAYS`,
`POLARIS_DEVICE_TOKEN_GRACE_SECONDS`, `POLARIS_DEVICE_PENDING_MAX`,
`POLARIS_DEVICE_ENROLL_CODE_MINUTES`, `POLARIS_DEVICE_GATE_AUTO_REGISTER` and
`POLARIS_DEVICE_GATE_AUTO_REGISTER_CIDRS` (`rfc1918`, `discovered` for every
network in IP management, or a comma-separated list of CIDRs, addresses and
ranges). The browser limit, Self-Registration, *Which networks?* and Approving
their own browsers are set only in the tab.
`POLARIS_DEVICE_GATE_INTERNAL_EXEMPT` and `POLARIS_DEVICE_GATE_INTERNAL_CIDRS`
are retired: they are ignored, and the start-up log says so.

**What it does and does not prove.** The registration is a secret kept by the
browser. It stops a stolen password from being used on another machine. It does
not prove the hardware, and software running on a registered machine could
copy it. Where devices are centrally managed, a device-compliance check at your
identity provider (for example Entra Conditional Access with a compliant-device
requirement) is stronger.

### Entra App Proxy header SSO

For installs published through Entra Application Proxy with pre-authentication.
App Proxy authenticates in the cloud and forwards claims as **plain HTTP
headers**.

> **The headers are unsigned. The entire security model is source-IP trust.**
> Polaris honours them **only** from operator-allowlisted connector IPs — an
> empty allowlist means header login is **disabled, failing closed** — and a
> middleware strips those headers from every untrusted request as defence in
> depth.

The **Test** button reports the request's source IP **as Polaris sees it**,
which is the value to put in the allowlist.

Note: Entra silently omits the groups header past roughly 150 groups unless the
App Proxy app uses "groups assigned to the application".

### Group mappings

**Users → Group Mappings**, gated `users:fullwrite`.

IdP group → role + tags. **Highest-privilege role wins**; tags from all matched
groups union. No match keeps an existing user's role; a new user gets the
`restricted` role (no access at all) and a review flag
([rule 214](Business-Rules#rule-214)). To give newcomers from a group some
access straight away, map that group to a role.

> **Security caveat, and Polaris says so with a warning Event when you create
> one:** a mapping to an admin-equivalent role makes IdP group membership a path
> to Polaris admin, **outside the last-admin guard**.

Azure AD emits group **object IDs** in the `groups` claim, so map those GUIDs
unless the IdP is configured to emit names.

### Restricting the login page by source IP

Off by default ([rule 31](Business-Rules#rule-31)). It gates **both halves or
neither** — the page *and* the login API — because the form is a plain POST to a
JSON API.

| | |
|---|---|
| The page | **dropped** — socket destroyed, stealth posture |
| The API | the **same generic 401** a wrong password gets, plus an audit Event |
| **SSO** | **never gated** — that is what makes this survivable |
| **LDAP** | **is** gated, sharing the login route |
| On a settings read error | **fails open** |
| The save | **refuses a scope excluding your own IP** |

The settings card shows your address as Polaris sees it. Check it before
saving: the restriction is only as accurate as that address.

The restriction holds however the path is typed: `/API/V1/AUTH/LOGIN/` is the same
route and is gated the same way.

### Password policy

**Users → Authentication settings** (the gear) → **Authentication** tab
([rule 63](Business-Rules#rule-63)).

Minimum length (clamped to **8–128**, NIST SP 800-63B's floor) and four
character-class toggles. **Turning every class off is a legitimate posture**, not
a misconfiguration.

The service **fails to the defaults, never to "no policy"** — the opposite of
the login-restriction fail-open, because there failing safe means letting people
in and here it means keeping the bar up.

**Force change on login** is answered against the **plaintext**, at the one
moment Polaris can judge an existing password: the login where its owner types
it.

> And the demand is made **on the far side of the second factor**. A
> password-change token minted at the password step would let someone holding a
> stolen password set a new one — and collect the withheld session — **without
> ever facing TOTP or a passkey**. That is an MFA bypass wearing a policy's
> clothes. The token that is finally issued buys exactly one thing, is
> single-use, and is consumed only **after** the write lands.

### Passkeys

Local accounts only, enforced at the route **and re-checked at verification**:
an SSO account's credentials belong to its identity provider, and a
Polaris-owned second way in would be invisible to whoever thinks they control it
centrally.

Modes: `off` / `login` / `second-factor` / **`both`** (default — enabling
passkeys refuses nothing).

**`requireUserVerification`** (default on) is what licenses a passkey to be the
whole login: UV is two factors in one gesture.

**The relying party is derived from the request, not configured** — TLS
terminates anywhere, `POLARIS_PUBLIC_URL` may be unset, and one install is
legitimately reached by several names. That is safe only because the browser
refuses any ceremony whose relying-party id is not a registrable suffix of the
page's own origin, so a forged `Host` can make a ceremony **fail** and nothing
else. The id and origin are then **pinned into the ceremony at issue time** and
replayed at verify.

Two shapes cannot host passkeys at all, and both return a **reason** rather than
an opaque browser error: **plain HTTP off localhost**, and an **IP-address
install**. Two more are misconfigured proxies wearing those refusals — see
[Troubleshooting](Troubleshooting#passkeys).

The passwordless options endpoint **names no credentials**, so it cannot answer
*"does alice exist, and how many keys has she?"* — which is why registration
demands a resident key. Every refusal returns the **same message**. And unlike
every other credential path in Polaris, **it never provisions**: a credential
resolving to no account is an authentication failure, not a signup.

---

## API tokens

**Server Settings → API Tokens**, gated `apiTokens`.

Each token is **bound to a role at mint time** and passes the same
`requirePermission` gates a session does — so it reaches exactly what its role
grants, filter-don't-403 surfaces included.

- The value (`polaris_` plus a random tail of about 30 characters) is shown **once**, at
  creation; afterwards the list shows only its prefix, with the role, scoped
  integrations, trusted hosts, creator, **last used** time and **expiry**. An
  expiry is optional — blank means never. **Revoke** stops a token
  immediately; an expired or revoked token gets the same `401` as no token.
- A token granting quarantine at `write` or above **must** name the
  integrations it is scoped to.
- A token owns the records it creates, the way a user does. **Deleting** a
  token ends that ownership: what it created is shown as owned by
  `deleted:api:<name>` and only Full Read-Write holders can change it, so a new
  token given the same name inherits nothing ([rule 48](Business-Rules#rule-48)).
  Revoking a token leaves its ownership stamps alone.
- **A token's role is for tokens only** ([rule 220](Business-Rules#rule-220)).
  The role picker shows a role that people hold, or that a group mapping
  names, greyed out. Clone it under **Users › Roles** and pick the copy. In the
  other direction, a role a token is bound to is not offered when you create
  a user, change a user's role, or edit a group mapping. If a role was already
  shared before this rule, it keeps working and is named above the Roles table
  as *People + API tokens*. A token's role cannot be changed after minting,
  so to separate them: clone the role, mint new tokens on the copy, switch the
  callers over, then revoke the old tokens. Until then, no new person can be
  given that role, including `admin`.
- Binding a token to an admin-equivalent role needs you to be admin-equivalent yourself: **API Tokens** Read-Write alone is refused **403**. When an administrator does it, a **warning Event** is logged.
- **Trusted hosts** (optional) limit the source addresses a token is accepted
  from. Set them at creation or change them later with **Edit Hosts** on the
  token's row; the token value stays the same and the change applies to the
  next request. Clearing a restricted token's list logs a warning Event.
  Entries are one IP address or CIDR per line, IPv4 or IPv6. Blank means any
  source. A valid token from any other address is refused with a
  `403` naming the address Polaris saw, and an `api_token.untrusted_host`
  warning Event is written — at most once per token and address every
  15 minutes. The address is the one Polaris resolves through `TRUST_PROXY`, so
  behind a reverse proxy that does not forward the client address every caller
  looks like the proxy.
- **CSRF is skipped** for bearer requests — cross-site attackers cannot attach
  custom headers — while authentication is fully enforced downstream.
- Writes are attributed in the audit log as `api:<token name>`.

---

## Rate limits

| Surface | Limit |
|---|---|
| Login | 10 / 15 min per IP |
| TOTP confirm / disable | 10 / 15 min |
| Self-service password change | 10 / 15 min |
| Passkey ceremonies (login, second-factor step, registration) | 60 / 15 min |
| SSO kick-off (OIDC and SAML login redirects) | 120 / 5 min — sized against the callback ceiling, since one sign-in is one kick-off plus one callback. Never shares the login limiter's budget |
| Entra App Proxy header login | 60 / 5 min — deliberately generous, since all App Proxy users share the connector IP and there is no guessable credential |
| IdP callbacks | 300 / 5 min — a signature-validated assertion is not a guessable credential, so this bounds flood volume, not guessing. Note one NAT egress address can carry a whole site's shift-start logins |
| Admin maintenance / backup routes | 120 / 5 min |
| Agent bearer router | 1200 / 5 min |
| Agent binary downloads | 60 / 5 min |
| First-run setup | 600 / 5 min, and 30 / 15 min on database routes |
