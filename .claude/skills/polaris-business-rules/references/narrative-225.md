# Business rule 225 — full narrative

<a id="rule-225"></a>

## Rule 225 — A switch port's PoE is reset only through its controlling FortiGate, on that gate integration's own opt-in

**Why (2026-12-18, owner).** Power-cycling a PoE device (an access point, a camera, a phone) is the first thing an operator tries when it hangs. Polaris already showed each port's PoE state (POWER-ETHERNET-MIB, `utils/poePorts.ts`). It could restart a whole managed FortiSwitch through its gate (rule 115). It could not cut power to one port, so the operator left Polaris and signed in to the FortiGate. The owner asked for an option on the FortiManager / standalone FortiGate integrations that enables it.

**What was built.**
- **The opt-in.** An **Allow PoE resets** checkbox sits under **Allow reboots** in the General tab's Device Actions section, identical on both dialogs (the parity convention). It is stored as `config.allowPoeReset`, off by default. Turning it on or off is named on the `integration.updated` Event at warning level, as `allowReboot` is.
- **Where it is offered.** On the desktop it is the **Reset PoE** item in an Interfaces-table row menu, on a port that reports a PoE status, behind a confirm. On the phone it is a **Reset PoE** button on a PoE port's interface page, behind a confirm sheet. Both ask `GET /assets/:id/poe-reset` only when they are about to show it. A device it can never apply to (not a FortiSwitch, no controller) gets no phone button; the desktop item is shown disabled with the server's reason.
- **The send.** `poeResetService.resetPoePort` runs the plan, then the live-work blockers. It then requires the port to be an `AssetInterface` of the switch with `poeStatus`. It builds the integration's link at send time and lists the gate's managed switches to find the switch-id for the asset's serial. Then it posts `{mkey, port}`. One warning `asset.poe_reset` Event records every attempt that reached the send: sent, uncertain (the answer was lost, 202) or failed (502 with the gate's message).

**Why the integration, and only the integration.** The request was for an integration option, and the integration token is what reaches a FortiManager-managed fleet, whose gates carry no per-device credential. That is rule 115's reasoning for `allowReboot` on the integration. Reusing a stored credential's `allowReboot` was rejected: a reboot opt-in is not consent to cut power to ports, and one flag meaning two acts is how grants widen unnoticed. The check and the link come from rebootService's `integrationActionGrant` / `integrationLinkFor`, parameterised by the flag, so "the integration's token works" has one definition for both acts.

**Endpoint.** Read from HUB1-a's own `GET /api/v2/monitor/?action=schema` on FortiOS 7.6.9 build3752 (2026-12-18): `switch-controller / managed-switch / poe-reset`, POST, parameters `mkey` ("Name of managed FortiSwitch") and `port` ("Name of port to reset PoE on"), `access_group: wifi`. The admin profile therefore needs WiFi & Switch read-write. `mkey` is the switch-id, which a fleet may rename away from the serial, so the service looks the switch up by serial first. That lookup also proves the gate still manages it (the reboot runner's approach). A live reset against the lab's switches was not run: their PoE inventory needs SNMP the lab does not yet route.

**Gate.** `assets:write` + `scopeAssetParam`, the reboot gate (rule 43(g)). Whoever may edit a switch may take one of its ports down for a moment, and the opt-in that makes it possible is held on the integration. A firmware run or a reboot in flight on the switch refuses it (409), as does a rule-10 status.

**Rejected.**
- *A CLI form over SSH.* No integration link is SSH, and no CLI form was verified on a gate, so an unverified CLI line was not worth carrying. `sshOps.poeReset` refuses.
- *A run row, a hold or a proof watch like a reboot.* A PoE reset drops one port for seconds and does not take the switch down. The port's PoE status on the next poll is the confirmation, and the Event is the record.
- *An automation action ("reset PoE on a PoE fault").* The owner chose the manual action only. An automated power-cycle needs its own guard rails (a cooldown, one try per fault) and its own rule.
