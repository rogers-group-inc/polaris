# Business rule 221 — full narrative

<a id="rule-221"></a>

## Rule 221 — A flash that ended failed or unverified is re-checked once a day until the device reports its target, and stops when the target is no longer what the device should run

**Why (2026-12-11, owner).** A run ends `unverified` when the device came back but its version could not be read back in time, and `failed` when the engine lost the device part-way, including an abort that came after the device had been told to flash (rule 138). In both cases the device often finishes the flash on its own, and the record keeps saying "failed" long after the device runs the target. The owner asked: "if an upgrade is unverified or failed, then every 24 hours check the status again to see if it's moved to succeeded from unverified or failed. If the upgrade was from 7.2.7 to 7.4.10, but now the primary firmware for that asset changed to something other than 7.4.10, whether higher or lower, then no longer perform 24 hour checks. These checks should be reflected in the logs."

**What the check reads.** The asset's `osVersion`, never a new connection to the device. Rule 87 says a flash never records a version it has not read back, and the asset record is a read-back: the `fortinet-live` source refreshes it from the device's own monitor path (FortiLink sweep, FortiOS REST probe). A re-check that signed in to every failed device daily would be a second upgrade engine with none of the gates.

**When it stops.** The owner's condition: the device's primary image (the Repository's primary for its platform, `primaryImageForAsset`) is no longer the run's target, whether higher or lower, or there is no primary at all. Two stops were added in the implementation and are reported to the owner:
- **superseded**: a later run exists on the same asset. Without it, a failed run followed by a successful retry to the same version would be "reverified" by the retry's work, and the history would show two successes for one flash.
- **no-version**: the run's target cannot be parsed, so no reading could ever match it.

A device that reaches the target is checked BEFORE the primary-changed stop, because the run did end on its target even if the Repository has since moved on.

**Logs.** Every check, including the ones that change nothing, appends a line to the run's log ("daily re-check: the device reports 7.2.7, not 7.4.10; checking again in 24 h"). The status change and the stop are Events as well, so they reach syslog (rule 187) and the asset's history.

**Add notes (same change).** The Recent Upgrades row menu (View log, Open asset, Add notes) lets an operator record something about a run after the fact. The owner placed the note in the asset's own Notes ("an addendum to asset details > General > Notes section, which is also in the edit modal") rather than on the run, so the knowledge stays with the device. The addendum is headed with the time, the author and the run (`[2026-12-11 14:03 · dana] Firmware upgrade 7.2.7 → 7.4.10 (failed, started …)`), appended under a row lock so two notes never overwrite each other, and also logged on the run.

**Rejected.** A per-run notes column: the owner wanted the asset's Notes. Probing the device on the re-check: see above. Re-checking forever: bounded by the owner's primary-changed stop, and in practice by superseded.
