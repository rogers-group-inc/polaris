# Business rule 212 — full narrative

<a id="rule-212"></a>

## Rule 212 — Device registration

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
