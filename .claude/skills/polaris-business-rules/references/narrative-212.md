# Business rule 212 — full narrative

> **2026-12-09, no confirmation and no "weakening".** The owner removed the confirm dialog
> (409 `confirm_weaken`, `confirmed: true`) and the word: a save just saves. The approver
> email and the warning Event for a change that lets more in are unchanged; the email reads
> "Browser registration settings changed". Code calls these REPORTED changes
> (`reportedChanges`, `notifyGateSettingsChanged`).

<a id="rule-212"></a>

## Rule 212 — Device registration

> **212(d) round 2 and 212(e), 2026-12-09.** Two complaints after 212(d) shipped: Custom
> prefilled every private network in IP management ("it should only auto load the networks of
> the current approved browsers"), a leftover list refused a Private-ranges save, and the
> Settings modal took 5.7 s while the prefill and a 10 000-row network list were built.
> Then: "make a third option. rfc1918, discovered networks with include/exclude, then custom
> networks where the user can just type in anything. with this we don't need to load typeahead
> 10000 networks", with the include/exclude as "Which Networks? then allow the user to add
> networks by cidr, named, individual ips" — the automations' *Which devices?* builder. And:
> "if a user connects with a new browser and they are an approver, they cannot approve
> themselves" → "Add an option to allow Self Approval, then further disect this into admins can
> do it or anyone can do it". Decided on canvas 0371e097 (boards AutoRegisterNetworks,
> SelfApproval, DeviceSelfApprove), approved 2026-12-09.
>
> **Why the filter is per network, not per address.** The preview must answer "which
> networks?", and the sign-in test must be cheap at 10 000 networks. So the tree is evaluated
> once per network (`utils/networkFilter.ts`), the selection becomes merged IPv4 spans, and a
> sign-in is a binary search (`buildAddressMatcher`), cached 60 s per filter. "Within" means
> the WHOLE network is inside the CIDR or range (a narrower CIDR does not pick a wider
> network); a single address picks the network holding it, so typing a known host works.
>
> **Why Discovered is always "wider".** It follows IP management: a network added there
> counts without anyone saving the tab again, so moving to it from a fixed list is a reported
> change however few networks it selects today. Changes inside Discovered are judged against the
> networks IP management holds at save time.
>
> **Why an own enrollment code is refused too.** At Nobody, an approver issuing themselves a
> code and redeeming it on the new browser would be self-approval by another door.
> **Why no `.env` variable for self-approval.** The owner asked for it in the tab only;
> widening it is a reported change, so it is emailed and logged like the rest.

> **212(d), 2026-12-09 — Users › Settings › Browser Registration.** The owner asked for the
> gate's settings in the app ("i want the device registration stuff to be admin role only"),
> for self-registration by an emailed code, for internal networks to register browsers
> instead of skipping the gate, for idle expiry ("i want an already registered browser to
> expire after 30 days of not being seen again. the number of days can be adjusted"), and for
> "a maximum number of registered browsers per user. default should be 5". Decided on the
> canvas (approved 2026-12-09):
>
> - **Who.** The tab, the approver list included, is for admin-equivalent accounts only: Full
>   Read-Write on `users` AND `roles` (`requireAdminSession` in routes/devices.ts, which also
>   refuses bearer tokens). Everyone else gets no tab and a 403. This narrows 212(c), where
>   `authentication` Read-Write edited the list.
> - **.env wins.** Each env var, when set, overrides its stored setting and is drawn locked
>   (its value, a lock and "Set in the server's .env file (VAR)", one wording for toggles and
>   numbers) under a banner. The tab never stores a value the .env sets: a save writes the
>   DEFAULT for every locked field, and boot (web role, `resetEnvLockedStoredFields`) clears
>   any value stored for one before its .env line was added. So deleting the line and
>   restarting returns that setting to its default (the gate: off), never to an older value. Lockable: gate,
>   lifetime, grace, pending max, code minutes, Auto-Registration (`_AUTO_REGISTER` +
>   `_AUTO_REGISTER_CIDRS`, locked together). Browser limit and Self-Registration are tab-only.
>   `POLARIS_DEVICE_GATE_INTERNAL_EXEMPT` / `_CIDRS` are retired and ignored with a boot
>   warning: their meaning changed from "skip the gate" to "register the browser", so silently
>   honouring them would turn an exemption into registrations.
> - **No in-app switch is now an in-app switch.** 212(b)'s "no in-app off switch" is replaced:
>   the owner wanted it managed in the tab. The defences that replace it: admin-only access,
>   every REPORTED change (gate off, Self-Registration on, Auto-Registration on or wider,
>   lifetime up, limit up) emails every approver naming the actor and writes a warning
>   Event; and an
>   operator who wants it fixed sets the env var, which the tab cannot override. Turning the
>   gate ON is refused (409 `gate_enable_refused`) unless the actor's own browser is
>   registered and at least one approver has a registered browser.
> - **Idle expiry, not a fixed lifetime.** "Expire a browser not seen for (days)", default 30
>   (was 90). `expiresAt` slides on each touch (every 5 min); `resolveDevice` also refuses a
>   row whose `lastSeenAt + lifetime` has passed, so a lowered lifetime bites at once. The
>   hourly `expireIdleBrowsers` job marks them `revoked` / `revokeKind "expired"` and ends their
>   sessions in one batched DELETE. An expired browser stays in its owner's Browsers list,
>   greyed, until someone removes it (Remove flips the kind to `removed`). The cookie's maxAge
>   is a fixed 400 days: re-setting it on each touch could overwrite a token a racing request
>   had just rotated, and the server is what enforces expiry.
> - **Browser limit** (default 5) counts active, unexpired, not-idle rows. At the limit an
>   enrollment code (except the host CLI's), an emailed code and auto-registration are refused;
>   the screen says "Too many registered browsers" and offers only a request; approving needs
>   `replaceDeviceId`, the browser to de-register (least recently used preselected), which is
>   revoked as kind `replaced` and its owner emailed. Lowering the limit removes nothing.
> - **Self-Registration** adds "Email me a code": a one-time code to the account's OWN address
>   (never a typed one), rate-limited per account and address, a new code retiring earlier
>   ones; redeemed through `/auth/device/enroll` like any code. While it is on the approver list
>   is headed **Notify** (same list, same powers).
> - **Auto-Registration** registers a browser signing in from an internal address. Ranges:
>   RFC 1918 (default) or Custom, pre-filled from IP management's private networks with nested
>   ones dropped; `0.0.0.0/0` / `::/0` refused. The original spec still binds: "Never trust a
>   client-supplied header such as X-Forwarded-For for this. If you cannot prove a request is
>   internal, treat it as public." So it requires `req.secure`, never an Entra App Proxy session
>   or a request from App Proxy's trusted sources, and matches `req.ip` as Express derived it.
> - **The person always hears.** Waiting, registered (approved / code / self / auto), not
>   approved, their code, and "One of your browsers was de-registered" go to the account's own
>   address whatever the list says. The list gets waiting, registered, self-registered,
>   auto-registered (with an "Open jsmith's browsers" button) and settings changed (Setting / Was / Now).
> - **Wording.** Every user-facing "device" in this feature reads "browser". Internal names stay:
>   the `UserDevice` table, `/devices` and `/auth/device*` paths, `npm run device:enroll-code`,
>   the `POLARIS_DEVICE_*` variables, the `auth.device.new` action.
>
> Settings are stored in the `deviceGate` Setting (`deviceGateSettingsService`), cached 10 s
> per process (a change reaches the other roles within that); a failed read falls back to the
> last good value, else gate ON (fail closed); env still wins.

> **212(c) amended again, 2026-12-10 — Choose Roles, and each approver's own delivery.** The
> owner asked first for a role-editor permission for approving, then withdrew it: "instead of
> listing the roles here, add a button that says Choose Roles … when roles are chosen, show the
> pills here. Administrators is selected by default. with this setup, we don't need the
> permission added to the role permissions slide-in, the permission will be given here when the
> role is chosen. readonly and restricted need to be removed as options. if a role is created
> and then assigned to an API, then that option needs to be removed." Asked how approvers should
> hear, they chose each person's own email / push preference (rule 39). The tab's wording became
> "Select Browser Registration Approvers. At least one selection must be made.", and the
> Nobody self-approval hint was removed. "A role cannot both be assigned to an API and to a
> user" was confirmed as an app-wide rule to enforce separately.

> **212(c) amended, 2026-12-10 — any approver, any role.** An administrator's browser request
> was emailed to an approver in a lower role, who was then refused by rule 48's privilege
> check. The owner: "i need to allow anyone that gets an approval email to be able to approve
> a browser registration, regardless of their role". Approve and reject dropped the check;
> the list is the authority, as the email already implied. Revoke and enrollment codes keep
> it: they act on an account that is already in (ending its sessions, or minting a way in
> for whoever holds the code), which approving a request the owner made does not.

> **212(c), 2026-12-08 — device approvers and their emails.** The owner's request: "when there
> is a waiting approval thing, send an email to the admins … when a device registration is
> successful then send an email saying who approved it. in the email saying that an approval
> is waiting, include a button to open a page to perform the approval process that works on
> mobile as well." A per-role checkbox in the role editor was proposed and refused: "no, don't
> put it here because then it seems like it's all devices need registration instead of the
> admin devices accessing the GUI. instead in users > authentication > … a new tab called
> Device Registration. then put which roles or tags or specific users can do the device
> registration approvals. Also, rename the button from Authentication to Settings and the
> Settings tab in the modal to Authentication." Decisions on the canvas: the list DECIDES who
> approves (so the one-day-old `devices` key is retired, its holders carried onto the list);
> tags are picked with a **Choose tags** chooser and people with the address book limited to
> Polaris accounts; the approved email has no "Approved for" row ("i don't think i need the
> approved for in the email"); and "allow deselect of administrators. require that at least 1
> person will be emailed before it can be saved though". The link is a plain page URL: the
> reader signs in normally, on an approved device of their own, and approving is a POST, so a
> mail gateway's prefetch never approves anything (the alert-ack precedent, rule 25). Without
> `POLARIS_PUBLIC_URL` the email has no button.

> **212(b), 2026-12-08 — the registered-device gate (the parked approval).** The owner's
> request: "After a person signs in (by any method the app supports), they can do nothing and
> see no data unless the device they are on is registered. This is a second layer on top of
> authentication, not a replacement for it. It applies to requests that arrive over the
> public internet. Enforce it on the server; hiding screens in the UI is not enough." It
> specified the token (32 random bytes, base64url, an HttpOnly Secure SameSite=Lax `__Host-`
> cookie for 90 days, only the SHA-256 stored), deny-by-default with one
> `device_not_registered` code that never says which case it was, pending requests approved
> by an administrator under a capability of their own, one-time enrollment codes, renewal at
> half-life with several previous hashes so a race or a lost response cannot lock a device
> out, revoke ending every session at once, rows never deleted, and env-var settings.
>
> **Internal vs public cannot be told apart.** Behind a proxy `req.ip` comes from
> X-Forwarded-For, and prod's chain is NetScaler → nginx → Node; worse, Entra App Proxy
> delivers PUBLIC users from its internal connector's address. So every request is gated;
> `POLARIS_DEVICE_GATE_INTERNAL_EXEMPT` ships off, and even when an operator turns it on an
> App Proxy session or a request from the App Proxy's trusted sources is never exempt.
>
> **Owner decisions (2026-12-08).** (1) Off by default: Polaris is FOSS and a stranger who
> upgrades must not be locked out; an install opts in with `POLARIS_DEVICE_GATE=on`.
> (2) Existing devices are **grandfathered** as active (each expires 90 days after it was
> last seen), so turning the gate on locks out nobody who used Polaris recently; the docs
> advise reviewing each user's Devices first. (3) First chosen as a Devices tab on the Users
> page; on the design canvas the owner replaced it: "there's already a devices slide-in, if
> there is a device pending approval, then show a flashing yellow dot next to the username.
> also show this flashing yellow dot next to the Users navigation in the nav bar." So
> approval, rejection and enrollment codes live in the existing per-user Devices slide-over,
> and the dot (the app's alert strobe dot in the warning colour; the nav's yellow dot) marks
> where to look. 212's "per-user slide-over only" stands. `GET /devices` (every account's
> devices) remains as API only. The PHONE has no approval surface yet: its More tab's
> My devices lists only the caller's own devices (a phone "Device requests" sheet was proposed
> 2026-12-08 as a follow-up, unbuilt). An admin's phone must itself be approved first, from
> desktop or the host CLI.
> (4) No per-role or per-group scoping: when on, the gate applies to everyone. (5) No in-app
> off switch: turning it off needs the host, which a stolen web login never has; the way
> back in is the host command `npm run device:enroll-code -- <username>`.
>
> **Shapes that follow.** A device belongs to one account: a browser carrying another
> account's token gets a fresh token when it registers, never a shared one. Remove now
> revokes (kind `removed`) instead of deleting. The thumbprint (212(a)) is stored at creation,
> because renewal replaces the token it used to be derived from (the owner asked whether a
> browser update changes it — it does not; only losing the cookie does). The gate needs HTTPS
> as Express sees it: a `__Host-` cookie cannot exist otherwise, and a request Polaris
> believes is plain HTTP is refused with a one-time server warning naming `TRUST_PROXY`,
> while the device screen shows a server-configuration notice instead of the request form.
>
> **Limits, stated to operators.** The token is a secret kept by the browser. It stops a
> stolen password from being used on another machine. It does not prove the hardware, and
> software running on a registered device could copy it. Where devices are company-managed,
> Entra Conditional Access with a compliant-device requirement is stronger and should be
> preferred.

> **212(a), 2026-12-08 — thumbprint and network.** The owner asked "is there a device
> thumbprint or something that could be added to the Devices slide-in?" Two rows reading
> "Chrome on Windows" could not be told apart, so a person could not say which one was the
> laptop in front of them. The answer is the device's own token hash, cut to eight hex digits
> (`a3f9-1c22`): stable for as long as the browser keeps its cookie, and harmless to show,
> since eight digits of a SHA-256 say nothing about the token. It is a property of a browser
> profile, not of hardware: clearing cookies, a private window or another browser is a new
> thumbprint. Rejected: browser fingerprinting (screen, fonts, canvas; drifts with updates,
> easy to fake, and a privacy question for a FOSS install), and the Entra device id (hardware-
> backed, but only on Entra sign-ins under Conditional Access, and SAML rarely carries it).
> The owner's layout: the thumbprint in a hover card on the device's name, copied on click;
> the last address copied on click. The new-device Event carries the thumbprint too
> (`deviceThumbprint`), so an alert can be matched to its row.
>
> **Network column → Asset column (same day).** A first cut showed a **Network** column (the
> managed network holding the last address). The owner replaced it: "remove the network
> column. If the IP belongs to a managed network and the IP belongs to an asset, then have a
> column that shows the asset and allow the user to click on the asset to open the asset
> details." The managed network is now a CONDITION, never shown: an address Polaris does not
> manage names no asset, even if some asset lists it. Lookup is gate-less
> (`subnetService.networksForAddresses`), because RFC1918 space repeats across sites and an
> address two sites' networks both contain must name no one rather than the wrong one. Among
> the live (non-decommissioned) assets holding the address, the one whose primary
> `ipAddress` it is beats one that only lists it (`AssetAssociatedIp`); a remaining tie is
> settled by the network's gate against `Asset.learnedLocation`, else the cell stays empty.
> The column names and opens assets, so it rides on `assets:read`, in a user's own My
> devices too. The name is a `.dep-tree-link` button opening `PolarisPanels.openAsset`, not
> a `.row-menu-trigger`: a right click on a trigger replays a click on IT, which would open
> the asset instead of the row's menu.

**The ask (2026-12-07, owner).** "For the users, I want to add device registration. So a user logs in with their phone or laptop and I can see that session in users. I can revoke that session and force them to login again. I want to be able to create an automation for when a user logs in with a new device."

**Decisions (owner, 2026-12-07).**

1. **Two verbs.** *Sign out* ends the device's sessions and keeps the device known; *Remove device* also forgets it, so its next sign-in counts as new and raises `auth.device.new` again.
2. **An account's first device is flagged, not suppressed.** The event carries `firstDeviceForAccount`; the wizard preset skips it by default (otherwise every new user and every install's first login would alert). The level is info for the first device, warning otherwise.
3. **Self-service.** "My devices" in the account menu, desktop and phone, with rename, sign out, remove, and sign out all others.
4. **Per-user slide-over only.** The Users page row menu opens a Devices slide-over; there is no Devices page tab.
5. **Approval is parked** ("let's just do device registration for now"). The `status` column exists for it and is always `active`. *(Built as 212(b), 2026-12-08: `pending` / `active` / `revoked`.)*

**Why the middleware, not the login handler.** All five auth paths meet in `stampLoginSession`, but the SAML ACS callback is a cross-site POST: a `SameSite=Lax` cookie is not sent on it, so a returning device would look new on every SAML login. The first same-site authenticated request after any login carries the cookie, so registration happens there. Setting the cookie on the callback would also be lost for the same reason.

**Why the advisory lock.** A fresh sign-in loads a page that fires several API calls at once, each without `session.deviceId` yet. Without the per-user `pg_advisory_xact_lock` and the `lastSessionId` lookup, each would create its own device and raise its own event.

**Identity is the cookie, not the browser string.** A user agent is not unique (two laptops on the same Chrome build look identical) and changes on every browser update. The label ("Chrome on Windows") is guessed from it for display only. Clearing cookies or a private window therefore reads as a new device; that is the honest answer. The installed iPhone app and Safari on iPhone cannot be told apart server-side.

**Automation.** No new trigger type: the event trigger already matches an action pattern and `detailsMatch` (compared as text, so `false` matches the boolean). The wizard gains a "Start from a common event" picker whose one entry fills it in. Narrowing to one account is a `username` detail row; a real user / role filter step was drawn on the design canvas and is not built. A device filter (rule 46) never matches a `user` event, so the automation must be left on all assets.
