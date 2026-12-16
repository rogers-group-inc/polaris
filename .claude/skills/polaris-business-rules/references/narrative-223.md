# Business rule 223 — full narrative

<a id="rule-223"></a>

## Rule 223 — A workload's state and its container's update flag are what its host platform last said, and a platform that could not say gives no reading

**Why (2026-12-16, owner).** The asset page of an Unraid container showed an **Update Available** badge, and the owner asked for an automation that says so. None could be written. The flag was stored (`Asset.virtualization.updateAvailable`, from Unraid's `isUpdateAvailable` and TrueNAS's `upgrade_available` / `image_updates_available`) and read by the asset page, the host's container list and the workload **Update** verb, but no automation input reached it:

- no `asset_state` field read the `virtualization` blob;
- no change type covered workloads;
- discovery wrote no Event when the flag flipped (the only workload Event is `asset.<platform>.moved`, and the `asset.discovery_updated` diff covers identity fields only).

A rule written against any of them would have validated and never fired. The same container was also **Stopped (Exited (1))** with autostart on, which no automation could name either: `monitorStatus` says the probe failed, not that the platform reported the container exited or paused.

**What was built.** Two state fields, `workloadState` and `containerUpdateAvailable`, read off the stored blob. A state field over an Event was chosen because an update that stays pending is a *condition*, not an instant: the alert should be open while the update is pending and clear by itself (the default condition reset) when the update is applied or the platform stops offering it. An Event trigger would have needed a counterpart Event to reset on and a discovery-side diff at write time.

**No reading, not false.** The `fortilinkStatus` / `firmwareVsPrimary` posture (rules 59, 87): a reading of `null` or `false` for a device that cannot answer would make `!= running` true of every switch in an all-assets scope and `== false` true of every Proxmox LXC, whose platform never reports updates. So `workloadFieldValue` returns null for anything but a VM / container blob with a state in the normalized four, or a container whose platform answered the update check. Discovery already keeps the last answer when a run could not check (`updateAvailable` carried from the prior blob), so a transient API failure does not clear the alert.

**The anchor and the cadence.** The blob is rewritten only by the workload discovery run, every `Integration.pollInterval` hours (1–24, default 4). The monitor probe for the `unraid` / `truenas` polling methods reads the live state each tick to decide up / down, but does not write the blob. A 60-second-tick anchor would have let "sustained for 3 polls" pass on one observation, so the reading's `readingAt` is the workload SOURCE ROW's `syncedAt`, which `bumpSourcesSeen` stamps on every run, changed or not. The `discovery` cadence stream converts holds and captions at the discovering integration's `pollInterval`, so the wizard does not promise minutes for a reading that refreshes every few hours. The practical consequence, accepted: a container-stopped alert through this field can be up to one discovery interval late. For a fast "it went down" alert, `monitorStatus == down` on containers polled by the workload method remains the tool.

**Hand-off.** Neither field is among the rule 29(i) hand-off set. A stopped container is often the very device that reads `down`, and the stopped alert must stay open through that outage rather than clear as superseded.

**Rejected.**
- *An edge-triggered `asset.<platform>.update_available` Event.* It needs a second Event to reset on, writes per change in the discovery hot path, and alerts once per flip rather than while the condition holds.
- *Adding `virtualization` to the engine's scope select.* A JSON blob on every scope row, for every automation, at 2000 assets, to serve two fields. The resolver's own narrow query reads only workload rows.
