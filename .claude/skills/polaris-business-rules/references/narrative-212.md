# Business rule 212 — full narrative

<a id="rule-212"></a>

## Rule 212 — Device registration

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
