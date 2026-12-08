# Business rule 212 — full narrative

<a id="rule-212"></a>

## Rule 212 — Device registration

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
5. **Approval is parked** ("let's just do device registration for now"). The `status` column exists for it and is always `active`.

**Why the middleware, not the login handler.** All five auth paths meet in `stampLoginSession`, but the SAML ACS callback is a cross-site POST: a `SameSite=Lax` cookie is not sent on it, so a returning device would look new on every SAML login. The first same-site authenticated request after any login carries the cookie, so registration happens there. Setting the cookie on the callback would also be lost for the same reason.

**Why the advisory lock.** A fresh sign-in loads a page that fires several API calls at once, each without `session.deviceId` yet. Without the per-user `pg_advisory_xact_lock` and the `lastSessionId` lookup, each would create its own device and raise its own event.

**Identity is the cookie, not the browser string.** A user agent is not unique (two laptops on the same Chrome build look identical) and changes on every browser update. The label ("Chrome on Windows") is guessed from it for display only. Clearing cookies or a private window therefore reads as a new device; that is the honest answer. The installed iPhone app and Safari on iPhone cannot be told apart server-side.

**Automation.** No new trigger type: the event trigger already matches an action pattern and `detailsMatch` (compared as text, so `false` matches the boolean). The wizard gains a "Start from a common event" picker whose one entry fills it in. Narrowing to one account is a `username` detail row; a real user / role filter step was drawn on the design canvas and is not built. A device filter (rule 46) never matches a `user` event, so the automation must be left on all assets.
