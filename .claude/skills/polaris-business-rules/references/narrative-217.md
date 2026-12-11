# Business rule 217 — full narrative

<a id="rule-217"></a>

## Rule 217 — An install may require every reboot and firmware upgrade to email someone, and name who always hears

**The gap.** Rules 93 and 115(e) gave every booked reboot and firmware upgrade a recipient list
(a booking without one is refused), but whether anyone heard was still the booker's choice:
a reboot or flash started NOW emailed nobody unless the operator ticked **Email
notifications**, an automation's reboot booking sent only its result (never the scheduled or
started notice), and nothing let the install say "the change board hears about every one of
these". The owner asked (2026-12-08) for a setting an administrator sets once, in the Assets
page's Settings modal, that makes a reboot or firmware upgrade send an email.

**The owner's decisions (2026-12-08).**

1. **Both a switch and a list.** "Require an email for every reboot and firmware upgrade", plus
   an optional **Always notify** To / Cc / Bcc built with the same picker the dialogs use
   (users, addresses, roles, regions, tags, the device's region users and contacts).
2. **Every operation.** Booked by a person (single device or a group), started now, and booked
   by an automation's reboot action.
3. **Install-wide, in the Assets page Settings modal**, not per asset or per tag.
4. **The administrator sets it.** Gated at `assetMonitorSettings:fullwrite` — the key that
   already guards that modal, which the built-in admin role holds. The built-in networkadmin role
   holds only Read there; an install that wants it to edit the policy raises that key.

**How it is built, and why.**

- **Merged at send, not copied at booking.** Every reboot and firmware email already passed
  through `operationNotifyService.targetFor`, so the policy's recipients are resolved and
  merged there. One place covers operator bookings, run-now, automation bookings and the
  booking emails; a booking made before the policy was switched on hears it on its next email,
  and a role or region on the list reaches whoever holds it when each email goes.
- **Never into a send with no readers.** The merge skips a target whose To is empty, so the
  policy never starts an email the operation itself would not send; a run started now is made
  to have readers up front instead (`enforceRunNotifyPolicy`: the policy's To, or a 400 when
  the policy names nobody — "tick Email notifications and add a recipient").
- **One line per address.** An address already on the To is not repeated on the Cc or Bcc
  (rule 60: a footer must never name a Bcc, and a Bcc that is also on To would be named).
- **No channels of its own** — superseded 2026-12-10, below. The list rode each operation's
  chosen email channels; a second channel choice in the policy would have to win or lose
  against the operator's, and either answer surprises someone.
- **Automation bookings speak when required.** Rule 115(e) kept them quiet because their notify
  action speaks for them; while the policy is on they send the scheduled and started notices
  too, since "every reboot emails" is the point.
- **A group upgrade's summary** goes to the policy's addresses as well (each its own message,
  as the group's own recipients are). The group still sends only its summary.
- **A settings outage reads as OFF**, the `rebootSettingsService` precedent: a failed settings
  read must not be the reason a device cannot be rebooted or upgraded.

**Rejected.** A per-asset field (the owner chose the install-wide modal); a new permission key
(the owner named the administrator, who already holds the modal's key); merging at booking time
(would miss automation bookings' plain lists, freeze a role's membership, and leave bookings made
before the switch unchanged).

### 2026-12-10 — the list gets a Delivery

The owner, looking at the settings modal: "this modal needs to include which Delivery the user
wants to use." So the policy now stores `channelIds` — the email channels the Always notify
list's copy goes through (`assertNotifyChannels`: ≤ 5 enabled SMTP / Microsoft 365; empty = the
default email channel; omitted on a PUT = kept, so an API client that predates the field does
not wipe it).

The win-or-lose question the original "no channels of its own" bullet feared was put to the
owner, with three answers: a separate copy, the policy's channel only as a fallback, or one
message through the union of both. The owner chose **a separate copy**: when the send's own
channels (an empty list compared as the default channel's id) equal the policy's, the list is
merged into the one message as before; when they differ, `withPolicyRecipients` puts the list on
`NotifyTarget.also` (`separatePolicyCopy`: whoever the send already reaches dropped, a
Cc/Bcc-only list moved to the To) and `deliverOperationEmail` sends it after the main message.
Every caller of `targetFor` gets this without change. A run the policy alone addresses
(`enforceRunNotifyPolicy`) stores the policy's channels; the group summary sends the policy's
addresses through them. Rejected: fallback-only (the Delivery would be silently ignored on most
sends); union (everyone on a two-channel send receives two copies).

The same day the switches were relabelled "Require Reboot Reason" and "Require Email
Notification for Reboot and Firmware Upgrades" and their explanatory text removed, at the owner's
request; the wiki carries the explanation.

### 2026-12-11 — the list is shown, locked, in the dialogs

The owner set the policy, opened an upgrade dialog, and found the box locked on but filled with
addresses they had typed the night before — nothing showed the Always notify list, and every pill
could be removed. Asked for: the list "in the To field or CC or BCC field … locked and not
removable, make it gray and remove the X from the pill", while the operator can still add.

`notifyEditor({ lockPolicy: true })` (the single-device reboot and upgrade dialogs, desktop and
phone) renders the policy's To / Cc / Bcc first in each box as `.tag-chip.na-locked` — grey, no
×, not draggable, skipped by Backspace and by `pillsOf`, so `read()` returns only the operator's
own pills; an own pill the list already holds is dropped rather than shown twice; `ready()` is
true with only locked pills in the To. The server adds the list at each send as before
(`targetFor`), so nothing new is stored for it. Because the dialog may now send an empty To,
`prepareNotify` falls back to the policy when the operator's own To reaches nobody and the list
reaches someone: the booking stores the policy's To (as resolved now; a Cc-only list's readers
move to the To), the operator's own Cc / Bcc, and the policy's Delivery when it names one
(the operator added nobody, so this is the list's email). Not locked: the Repository's split
booking dialog (it already shows the list read-only and refuses its members) and the settings
modal's own editor. The dialogs' explanatory text under the recipients was removed the same day.
