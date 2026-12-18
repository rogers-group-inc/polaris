# Business rule 115 — full narrative

> Written 2026-10-13 as its own file (one file per rule from 78 on). Rule numbers are a
> stable citation key — never renumber. 81 is a deliberate gap.

Each rule records the decision *and the incident or constraint that forced it*. The invariant is in `invariants-30-43.md`; rule numbers are a stable citation key — never renumber.

- [Rule 115](#rule-115) — A device reboots only on an opt-in held where the authority lives, and a reboot Polaris sends is proved, not assumed

<a id="rule-115"></a>

## Rule 115 — A device reboots only on an opt-in held where the authority lives, and a reboot Polaris sends is proved, not assumed

### Where it came from

An operator request (2026-10-13): reboot FortiGates, FortiSwitches, FortiAPs and agent-managed servers and workstations from the asset, now or on a schedule, with every reboot on the record. Before this, nothing in Polaris rebooted a device on purpose — a firmware flash (rule 87) rebooted one only as a side effect, and the agent's process-control verbs had been removed outright (the Satellite posture). A reboot is the most disruptive thing Polaris can do to a device short of a flash: a FortiGate takes every network, tunnel and VPN user behind it down for minutes, a switch every port.

### The decision

**The opt-in sits with the thing that holds the authority, not with the button.** The `assets:write` grant decides WHO may press the button — the firmware precedent (rule 43(g)): whoever may edit an asset may take it down on purpose. WHETHER a device can be rebooted at all is decided where the power to do it lives:

- **A stored credential** carries `allowReboot` — only the three kinds that can reboot a Fortinet box (SSH: `execute reboot`; a REST API token: `system/os/reboot`; a device admin login, the firmware repository's `http` form login). SNMP and WinRM refuse the flag rather than store a promise nothing can keep, and an http credential switched off form login drops it with the login. Flipping it is named on the `credential.updated` Event at warning level.
- **The FortiManager / FortiGate integration** carries `allowReboot` for its own API token, identical on both dialogs (the parity convention). Without it, a fleet discovered through FortiManager — most of the managed estate, whose gates carry no per-device credential — could not be rebooted at all, and the alternative of a per-gate credential for every device was the burden the integration token exists to remove. (2026-12-18: a second, separate flag beside it, `allowPoeReset`, lets the same token power-cycle PoE on a managed switch port — rule 225. The grant check and the link are shared, `integrationActionGrant` / `integrationLinkFor`, parameterised by the flag; `allowReboot` does not imply it.)
- **An agent host** carries the opt-in ON THE HOST. The Linux agent runs as the hardened DynamicUser with NoNewPrivileges and no CAP_SYS_BOOT (`utils/agentUnit.ts`), deliberately unable to reboot anything. The opt-in grants exactly one thing through the mechanism the OS already has for it — a polkit rule letting the `polaris-agent` user (or unit) ask systemd-logind to reboot — plus a root-owned marker the agent requires before it acts. CAP_SYS_BOOT was rejected: `reboot(2)` is an immediate, unclean restart with no shutdown, and the capability cannot be scoped. A reinstall was rejected as the way to change it: the unit is untouched, so turning reboots on or off later is one short script over the stored install credential (`agentRebootPermissionService`). On Windows the service is LocalSystem and could reboot regardless, so the marker is the opt-in rather than a privilege boundary. `rebootCapable` is what the agent REPORTS (marker present and logind's `CanReboot` = `yes` for it), so the button is offered only when the host says the rule took.

The first opt-in that applies wins, in that order, and the run records which one (`RebootRun.authority`), so the Event says who could do it as well as who did.

**A managed switch or AP is restarted through its gate.** A FortiAP's own web UI is normally disabled once a FortiGate manages it, and a FortiLink switch's local login is rarely set up. The gate's `managed-switch/restart` and `managed_ap/restart` reach both. The gate's API is addressed by the child's `controllerFortigate` NAME (fortinetParentKey's header: an API call keeps the name); the gate asset is resolved only to find a stored credential and to label the run. The restart takes the switch's NAME (`mkey` = its switch-id), which a FortiLink fleet may rename away from the serial, so the run looks the device up on the gate by serial first — which also proves the gate manages it now. The gate's HA state is irrelevant there: only the child reboots.

**An HA FortiGate is refused** (the rule-87 posture): rebooting one member fails the cluster over, which Polaris does not orchestrate. Refused at the click from discovery's stamp, and again from the gate's own `system/ha` when the run starts — an unreadable HA mode is a refusal, not a guess.

**The device that answers must be the asset.** A direct reboot reads the box's serial first and refuses a mismatch — an address reassigned since discovery must not reboot whatever now holds it.

**Sent is not done.** A reboot request is the one call whose answer may never arrive: the box can drop the connection as it goes down. So the send distinguishes a clear refusal (an HTTP error, an auth failure, a CLI error — `failed`) from a lost answer (watch and see), and the run is `succeeded` only on PROOF the device cycled: its boot time moved (FortiOS `web-ui/state` → `utc_last_reboot`; the agent's reported `bootTime`), its controller saw it drop and rejoin (or its FortiLink `join_time` advanced), the SSH port closed and reopened, or monitoring's own uptime check moved `Asset.lastRebootAt` past the start. Accepted but never seen to go down is `unverified` — the operator is told to check the device rather than told it rebooted.

**Polaris causes the downtime, so it holds the alerts** (rule 80): a `device-reboot` hold, taken when the run starts, just before the request goes out (a booking takes nothing until it fires), extended while the run watches, kept until the device's own monitoring answers (`holdRecoveryWait`, shared with the firmware runner), released before the terminal Event so a failure can alert; since 115(a) it is kept until monitoring has RECORDED the reboot, and an agent's reattach no longer releases it; its 20-minute cap covers a run nothing is watching any more. The wait probes the device itself on every poll (`probeAsset` → `recordProbeResult` on a success, which is also what reads the uptime and stamps `lastRebootAt`), because the hold's own `maintenance` status keeps the scheduler off it — see narrative-87's 2026-10-13 follow-on.

**An unacknowledged agent command is withdrawn.** The agent polls; an offline host would pick up a queued reboot whenever it returned — hours later, at a time nobody chose. A command not picked up within `agentAckMs` is marked failed so it never ships, and the agent reports its acknowledgement BEFORE it takes the host down (there is no one left to say so afterwards).

**A booking is the rule-93 shape**: approved when booked (something may reboot the asset), judged when it fires (every gate again), on time or not at all (15 min late = missed), a related live reboot makes it wait, and its recipients hear the outcome either way.

### Alternatives rejected

- **A single `reboot` permission key.** It would decide who may press the button, which `assets:write` already does; it would not answer whether a given device may be rebooted, which is the question that needed answering per credential, integration and host.
- **Rebooting a managed switch or AP over its own login.** Fails exactly where a reboot is most often needed — a misbehaving AP whose local UI is off.
- **Trusting the 200.** A FortiGate accepts `system/os/reboot` and then, rarely, does not reboot; a lost answer is common because it does. Neither can be told apart without watching.

### Lab validation (2026-10-13)

FortiOS 7.6.7 build3704 and 8.0.1 build245 (the 5-gate lab): the three REST endpoints exist on both (405 to GET, from the gate's own `/api/v2/monitor/?action=schema`, which also gave the parameter names); the CLI forms `execute switch-controller switch-action restart swtp <switch-id>` and `execute wireless-controller reset-wtp <serial>` from the CLI's `?` help. Rebooted through Polaris, every one `succeeded` on proof: a FortiLink FortiSwitch (gate saw it go Idle → Connected) and a CAPWAP FortiAP (its `join_time_raw` advanced) through their HA gate with the integration token; a standalone FortiGate over REST with the integration token (`utc_last_reboot` moved), over the SSH CLI (its SSH port closed and reopened) and over the device admin login; a booked reboot fired by the job ~20 s after its time, its missing email channel recorded on the booking; the HA gate itself was refused. On a MONITORED gate the `device-reboot` hold put the asset in maintenance with a "Reboot" window the moment the run started. Two corrections the lab forced: a managed switch's `join_time` is a date STRING (an AP's `join_time_raw` is epoch seconds), and the admin-login link must sign in again after the reboot — the first run carried the dead pre-reboot session, read every refusal as "still down" and failed a gate that had come back. A lab gate's clock ran ~7 min behind, which is why proof compares the device's boot time with its OWN earlier value, never with Polaris's clock.

### 115(a) — the hold waits for monitoring to RECORD the reboot (2026-10-13)

The operator asked whether a reboot they pressed would raise the baseline "Device recently rebooted" automation. That automation is an event trigger on `device.reboot`, written by `monitoringService` on the first probe whose uptime dropped — a fact about the device, not about who caused it, so the Event itself is still written (it feeds the Recent Reboots widget, and an audit row should not depend on intent). What keeps it from ALERTING is rule 80a: the event tail drops an Event stamped inside a maintenance window.

The window used to end at the first successful monitor sample after the device came back. For a Fortinet target that was usually enough — the same probe that answers carries the uptime — but not when the first answer was a probe that reads no uptime. For an agent host it was wrong every time: `agentChannelService.attach` released `device-reboot` on reattach, and the agent's first uptime-bearing sample arrives AFTER it reattaches, so the Event landed just outside the window. So the recovery wait takes `rebootSince` (the run's start) and holds until `Asset.lastRebootAt` moves past it — stamped in the same tick as the Event and flushed through `probePatchBuffer` after it, so the Event is always inside — or, once monitoring has answered, until `lastUptimeSec` is null (monitoring reads no uptime for this device, so no Event can come). Capped at `recoveryWaitMs` as before; the cap's log line says an alert may follow. The reattach no longer releases `device-reboot` — the run owns that window; the 20-minute TTL (extended by the wait) and `failOrphanedRebootRuns` still cover a run nobody is watching.

Rejected: tagging the `device.reboot` Event "expected" when a RebootRun covers it. It would make an audit row's content depend on a second table's timing, and every other consumer (the widget, syslog, an operator's own event automation) would have to learn the tag. The window is the mechanism rule 80 already gives every Polaris-caused outage. The firmware flash still ends at the first answer (it passes no `rebootSince`); it reboots too, and moving it onto the same wait is a one-argument change if a flash is ever seen to alert.

### 115(b) — one booking per asset, and any other reboot cancels it (2026-10-13)

A booking exists to get the device rebooted. If it reboots first — an operator's reboot-now, or anything monitoring sees as an uptime reset (a crash, a power cut, a flash, a reboot from its own console) — firing the booking takes it down a second time for nothing. One booking per asset was already the case (the partial unique index on `reboot_schedules`, and a 409 at booking). Now `rebootScheduleCancel.cancelPendingRebootAfterReboot` cancels the pending booking, conditionally (a booking the scheduler has already claimed is running and is not touched), writing `asset.reboot_schedule_cancelled` with `automatic: true`, the cause and who rebooted it. Two callers: `runReboot` when a reboot-now SUCCEEDS (not when it starts — a reboot-now that fails leaves the booking worth keeping), and `monitoringService`'s reboot detection, lazily imported so the probe path loads it only on a reboot. A booking firing does not cancel itself: it is `started`, not `pending`, by then. No email goes to the booking's recipients, matching an operator's cancel.

Its own module because `monitoringService` must not import the booking service's email and delivery graph.

### 115(c) — an automation books a reboot; it never sends one (2026-10-13)

The operator wanted "when physical memory on a device goes over N, schedule a reboot". The trigger already existed (`asset_metric` on `memPct`); the action did not. A script action could reboot an agent host, but not a FortiGate, a switch or an AP, and it would bypass every opt-in above. So `reboot` is a fifth action type that calls `bookRebootFromAutomation`, which books through the same `createRebootSchedule` an operator's booking does: the opt-in, the HA refusal and the asset-kind check run at booking (a refusal is an `automation.action_error`), every gate runs again when it fires, the hold, the proof and the results email are the same. `when: "now"` books just past the one-minute booking lead; `"at"` books the next HH:MM on the server's clock (calendar-day stepping, the DST trap).

Two skips, each an info Event (`asset.reboot_automation_skipped`) and not a failure, because both mean the reboot is already handled: a booking is pending (one per asset — 115(b)), or the device rebooted, by Polaris (`RebootRun`) or on its own (`lastRebootAt`), within `minGapHours` (default 24). The gap is the loop guard: a leak that refills memory after every boot would otherwise reboot the device every time the alert re-fired.

Where it may sit: the alert's own actions, a severity band's, and an escalation tier ("nobody acknowledged the memory alert in 30 minutes — reboot it"). Refused on the reset list and a band's resolved list — a recovery is no reason to reboot. No per-action escalation (a booking is one-shot with its own email), not repeatable, skipped by every Test button. Export strips it like every other acting action and names it as a dependency, so an imported automation never reboots anything until someone re-adds it. Saving one needs `assets:write` (`assertScriptActionPermission`, rule 48: the saver delegates a power they must hold); the credential-use audit (rule 112) names the automation, with no username, so it always reads as borrowed — an automation is nobody's own login.

Who hears the result (2026-10-14). The action first took a typed address list (`notifyEmails`). The operator asked for the notify action's fields instead — To / Cc / Bcc, the address book, and above all "Asset's L1 Region Users", so the people who own the device that tripped hear its reboot without the automation naming them. The action now carries the notify action's recipient fields (minus the push-only broadcasts and the legacy scope region) and `cc` / `bcc`; `resolveRebootActionRecipients` resolves them when the automation FIRES, against the triggering device's region snapshot and contacts, through the same `usersAtDeviceRegionLevels` the notify expander uses, so the two cannot disagree about who "L1" is. The booking stores plain addresses, like an operator's: `notifyEmails` is the resolved To, `notifyCc` / `notifyBcc` the rest, each capped at `AUTOMATION_MAX_RECIPIENTS` (200) because a region's users were never typed one by one. A To that resolves to nobody fails the action and books nothing — the booking's invariant is that someone hears the outcome. A Cc or Bcc makes the results email one message to the whole To line in the install's zone, the notify action's contract for the same fields; without either it stays one message per reader in that reader's zone. A new action in the builder starts addressed to "Asset's L1 Region Users" on an install with map regions. Stored `notifyEmails` loads as address pills and is never written back.

Rejected: sending the reboot inline from the fire path (no proof, no results email, no second look at the gates, and an alert fan-out that blocks on a device); a "reboot" script template (agent hosts only, and outside every opt-in); a per-automation reboot permission key (assets:write already says who may reboot a device).

### 115(d) — a reboot says why (2026-10-26)

The operator asked for "a reboot note — why is a device being rebooted?". A reboot is the one verb Polaris sends that takes a device down on purpose, and its audit trail already said who, how, signed by what and whether it worked — but not why. Six months on, `asset.reboot_started … signed by "Lab FG"` on a core FortiGate answers nothing anyone reviewing an outage asks.

Asked whether the note should be required, the operator chose a Server Settings switch: optional by default, required when the install turns it on. Optional-by-default because the posture rule (Polaris is installed by strangers) says a lab or a home install must not have a mandatory field forced on it by an upgrade; a switch because a change-controlled shop wants the field to be non-negotiable — and a field the dialog merely nags about is negotiable through the API.

So the requirement lives in the service (`rebootSettingsService.resolveRebootNote`), not the dialog: the desktop dialog, the phone sheet and a bearer token all hit the same 400. The dialog learns whether to mark the field required from `GET /assets/:id/reboot → noteRequired`, not from the Server Settings route, because the people who reboot devices hold `assets:write`, not `serverSettingsSystem`.

When it is judged. At the moment a reboot is ASKED for — a reboot-now, a booking, a booking change that sends a note — and never when a booking fires. A booking is approved when booked (rule 93's shape); refusing one at 02:00 because someone switched the requirement on at 16:00 would turn a policy change into a missed maintenance, and the results email would blame the device. Bookings made before the switch run as booked.

Automations. The `reboot` action books (115(c)), so a required note would fail every automation that reboots — and an automation cannot type. Its booking carries `Automation "<rule name>"`, which is both true and what a reviewer needs to find the rule. The actor already says `automation:<name>`; the note repeats it on purpose, so a reader of the reason column never sees a blank row and wonders whether the requirement was bypassed.

A settings-read failure reads as not required. A reboot is often the remedy for the very trouble that makes a database read fail; the setting must not be the reason a device cannot be rebooted. That is the opposite posture from the password policy (which answers the strict default on failure), deliberately — the cost of erring is asymmetric the other way.

Shape. One line, ≤ 500 characters: control characters (newlines included) collapse to spaces, because the note lands in an Event message, a tooltip, a calendar chip and an email fact row, none of which want paragraphs. A change ticket belongs in the change system; the note is the sentence that points at it.

Rejected: a separate permission key for "reboot without a reason" (the switch is install policy, not a per-person grant — anyone who may reboot may type a sentence); requiring the note only on reboot-now and not on bookings (a booking is the change-controlled case); re-judging at fire time (above); a free-form multi-line field (above).

### 2026-11-09 — (e) every step is emailed, and a reboot now can be too

The operator, right after asking for the same on firmware upgrades (rule 93's 2026-11-09
section): "i also want to do the same stuff for rebooting assets". So the reboot dialog —
desktop and phone — gets the same **Email notifications** box (unticked for a reboot now,
ticked and locked while **Schedule for later** is), one **Email to** field with address-book
suggestions (`email-suggest.js` (removed the same day — see below)), and the same emails: booked / rescheduled / started
/ outcome for a booking, started / outcome for a reboot now (`RebootRun.notifyEmails`,
migration `20261109130000_reboot_run_notify_emails`; `POST /assets/:id/reboot` takes optional
`notifyEmails`).

Where it differs from firmware, and why:

- **The started notice reads the booking, not a copy.** A booking's recipients are not copied
  onto the run (`notifyEmails` stays empty on a booked run); `notifyRebootRunStarted` reads
  `run.schedule.notifyEmails`. Nothing else about a booked run needs them, and an automation
  booking's To list can be 200 long.
- **An automation's booking gets no notices.** It is booked a minute before it fires and the
  automation that booked it already sends its own notify action; adding "scheduled" and
  "started" would put three emails in front of the one the rule author asked for. It still gets
  its result, with its Cc / Bcc (115(c)) — unchanged.
- **One sender for all of it.** `sendRebootEmail` in `rebootScheduleService` keeps 115(c)'s
  contract: a Cc or Bcc means ONE message to the whole To line in the install's zone;
  otherwise one per reader in their own zone.

Pinned by `tests/unit/rebootEmailNotices.test.ts`, the notify cases in
`tests/unit/assetPanelHeaderActionsDom.test.ts` and `tests/unit/mobileUptimeReboot.test.ts`.

### 2026-11-09 (later) — the dialog remembers the last list

The operator: "let's remember the previous email lists in subsequent upgrades for that user".
`User.lastFirmwareNotifyEmails` / `lastRebootNotifyEmails` (migration
`20261109140000_user_last_notify_emails`) hold the normalized list the user last sent; the
routes call `firmwareScheduleService.rememberRecipientsFor` after a start, a booking, a change
that carried recipients, and (firmware) a group booking. `defaultRecipientsFor(userId, kind)`
returns it ahead of the profile email. Two lists, not one: the people told about a flash and
about a reboot are often different, and one shared list would make each overwrite the other.
An empty send (the box left unticked) does not clear the memory, and the **Email
notifications** box is still unticked by default for an action now — the list is remembered,
the decision to email is not. Stored on the user rather than in the browser so the phone and
the desktop pre-fill the same list.


### 2026-11-09 (latest) — the automations' picker and chosen email channels

Rule 93's same-day section applies to reboots unchanged: the reboot dialog and the phone sheet
use `PolarisRecipientPicker.notifyEditor`, a booking or a reboot now stores the picker spec
(`notifyRecipients`) and the email channels (`notifyChannelIds`) and resolves the spec at each
send, the remembered spec is `User.lastRebootNotify`, and the sender is
`operationNotifyService.deliverOperationEmail`. Changing an automation's booking from the
dialog shows its stored To / Cc / Bcc as address pills; saving it replaces them with the spec.
Pinned by the notify cases in `tests/unit/assetPanelHeaderActionsDom.test.ts` and
`tests/unit/mobileUptimeReboot.test.ts`.
**Where the switch lives (2026-12-08).** The owner moved "Require a reason for every reboot" from Server Settings → Customization (the Reboots card, `GET|PUT /server-settings/reboot` at `serverSettingsSystem:write`) to the Assets page Settings modal, beside rule 217's notification policy, in one **Reboots & Firmware Upgrades** section. It now saves through `PUT /assets/operation-notify-policy` (`requireNote` beside the policy fields) at `assetMonitorSettings:fullwrite` — the modal's own key — and the Server Settings route was removed rather than kept as a second way to change it. The Setting (`rebootConfig`) and `resolveRebootNote` are unchanged.

**The active alert as the reason (2026-12-10).** The owner: "when require a reason for every reboot is enabled, when a user schedules a reboot for a device, if that device has an active alert then pre-populate the reason with that alert." While `requireNote` is on, `GET /assets/:id/reboot` answers `suggestedNote` (`rebootSettingsService.suggestRebootNote` → `rebootNoteFromAlerts`): the device's live, non-test alerts, worst severity (`utils/alertSeverity`) then newest, as `Alert: <message>` with `(+N more)` for the rest, flattened and cut to `REBOOT_NOTE_MAX` so the server never refuses its own suggestion; a read failure suggests nothing. Both dialogs — desktop and phone, reboot now and booking — open a NEW reboot with it pre-filled and a hint saying where it came from; a booking change keeps its own note. Computed server-side so the two dialogs cannot disagree on which alert wins. It is a suggestion only: never stored by the GET, and what the operator submits is judged by `resolveRebootNote` like any typed note. Off while the reason is optional, at the owner's word ("when … is enabled"). The switch was renamed "Require Reboot Reason" the same day.

