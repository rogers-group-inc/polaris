# Business rules 36–43 — full narrative

Verbatim from BUSINESS-RULES.md: each rule records the decision *and the incident or constraint that forced it*. The invariant for each rule is in `invariants-12-29.md` / `invariants-30-43.md`; rule numbers are a stable citation key — never renumber.

- [Rule 36](#rule-36) — The automation decides what "down" means; a device no automation covers is never judged
- [Rule 37](#rule-37) — An automation only fires about a device Polaris is actually polling
- [Rule 38](#rule-38) — A device behind a dark parent is not accused, and it is not released on one packet
- [Rule 39](#rule-39) — How a person wants to be reached is theirs, not the automation's — but an automation that only offers one way still reaches them
- [Rule 40](#rule-40) — Two assets on one address is a conflict; one asset on a stale address is not
- [Rule 41](#rule-41) — A subnet dies with its FortiGate; the chassis, not the name, says which gate that is
- [Rule 42](#rule-42) — Some address space is not one network, and the way to say so is to exclude it
- [Rule 43](#rule-43) — A grant is only as narrow as the act it names

<a id="rule-36"></a>

## Rule 36 — The automation decides what "down" means; a device no automation covers is never judged

Down used to be a Monitor Settings value: `recordProbeResult` compared `consecutiveFailures` against a `failureThreshold` resolved through the (integration, assetType) tier hierarchy. That put the number that decides an outage in a settings card scoped by integration and asset type, while the thing operators think of as "my down alert" — the automation, with its device filter — could not touch it, and there was no way to say "core switches are down after 2 missed polls and page the NOC; workstations after 10 and stay in-app". Now a `monitorStatus == down` automation carries a **`missedPolls`** count and that count IS the definition of down for every device it covers (`downDetectionService.resolveDownThreshold`, called once per probe). **Where the operator states it (2026-09-17):** the trigger step's own **Sustained for (polls)** field — the same field every other trigger states a hold in, doing a third job. On a sole `monitor status is down` condition that field is the count and the rule stores no hold beside it (`forPolls` / `forDurationSec` zeroed), because a hold there would wait out the verdict the count itself declares and the operator's number would mean twice what it says. It lived in a separate `after N missed poll(s)` box on the condition row until then — two boxes for one number, of which only the row's was ever collected. **Precedence is business rule 18's existing ladder, not a second system**: all down automations share ONE `triggerSignature`, so the same most-specific-wins rule decides both whose count governs a device and which automation alerts on it — which is what makes overlapping device filters (the central use case) explainable, and what lets the wizard's existing carve-out warnings describe down-detection coverage with no new concept. On a same-rank TIE the **smaller count wins** (the more-sensitive definition — matching `getMetricSeverityTiers`' existing convention, and the safe direction: both tied automations still fire, so the smaller means neither fires later than its own config promised), then older `createdAt`, then lower `id` for a stable diagnostic identity. **A device covered by NO down automation reads `passive`** — the sixth `monitorStatus` value. It is still polled, still sampled, still charted; Polaris simply renders no verdict about a device nobody asked it to judge. Four things follow, and each is a place the naive reading breaks something: the counters **keep advancing** while passive (so a surface can tell "passive and answering" from "passive and dark" without a new column, and an asset that later gains coverage converges on its very next probe instead of restarting its run at zero); the heavy cadences run for a passive asset **whose last probe succeeded** (`runsHeavyCadences` — a bare `=== "up"` gate would stop telemetry/interfaces/storage for every passive device and every chart would silently go flat with nothing erroring); entering or leaving passive is a **CONFIGURATION edge** (`isConfigStatusEdge`) that writes no `monitor.status_changed` Event and fires no dependency propagation, because one rule save can move thousands of assets across that line at once and the rule-CRUD audit trail already records the cause; and anything testing `!== "up"` as a proxy for "unreachable" must exempt it — the DHCP-push deferral in `reservationService` would otherwise defer a passive FortiGate's pushes **forever**. **Deleting every down automation blinds the fleet, and the thing that would alert about that is what was deleted** — hence a one-shot `monitor.down_detection_absent` warning Event on the transition into a zero-rule fleet, a `passive` bucket in the NOC rollup (never folded into `unknown`, which renders as "never probed"), and the `polaris_down_detection_assets{coverage}` gauge. `failureThreshold` stays on the settings tiers as a **dormant** column read only by the V3 seed that mirrors each install's pre-cutover thresholds forward (the `fastConfirmIntervalSec` precedent — dropping it would cost an irreversible migration for no gain); the cadence and probe timeout still come from that hierarchy, which is what business rule 30 is about.

### The way back up (2026-08-29)

The cutover above gave the automation the way DOWN and left the way back to fall out of the leaky bucket: `missedPolls` doubled as the recovery threshold, so three misses cost three answers. That is a reasonable default and it is not what the wizard's own reset step appears to promise. The reset asks "must stay cleared for N **polls**" — the operator who writes "down after 3 missed, reset after 5 received" is describing a device coming back, watches the Assets pill go green on the third answer, and reasonably reads the difference as a bug. The asset's intermittency strip is where this surfaced: it replays the state machine cell by cell, so it went green at three while the alert it was raised by sat firing for another five minutes.

So the reset sustain now reaches the state machine as well as the alert row. `DownWinner.recoverySustainSec` rides the same down-detection snapshot as the threshold — the SAME automation must answer both directions, or the two could resolve onto different rules — and `recoveryPollsFor` resolves it to polls. Since 2026-08-29 the reset can state that count OUTRIGHT (`reset.sustainPolls`, alongside `recoverySustainPolls` on the snapshot — see rule 19), and a stated count is used as-is: no cadence, no division, no asset read. A rule authored before counts were stored still carries seconds only, and those are converted back at the asset's own `intervalSeconds` at probe time rather than trusting the frozen arithmetic the wizard did at authoring time — which is what keeps "5 polls" meaning five polls after someone changes the interval. That division ROUNDS rather than ceils, so a cadence that does not divide evenly hands the operator their own number back instead of quietly adding one.

Four decisions bound it.

**The drain is a floor, never a ceiling.** A reset asking for fewer answers than the bucket owes cannot make recovery faster — business rule 30's bucket still wants one answer per miss — so `recoveryPollsFor` takes `max(threshold, polls)`. An automation with no auto reset, or one that resets immediately, gets exactly the pre-change behavior, which is every automation authored before this existed. **Superseded in part on 2026-09-01**: the clause that used to close this paragraph — "and a deep outage that already out-drained the count is untouched" — was true and was the defect. The bucket now LOCKS at `max(threshold, recoveryPolls)` on the verdict miss, so the drain no longer out-runs the reset on exactly the long outages the count mattered most for. `max(threshold, polls)` survives unchanged as the cap itself.

**It needed one bit of memory, and the counters could not fake it — until the cap removed the question (RETIRED 2026-09-01; what follows is why the column exists and why it is now dormant).** At `consecutiveFailures == 0` a success run of N is ambiguous: either a bucket that drained from N, or a healthy device that has simply answered N times. The confirmation hold must apply to the first and never to the second. Inferring it from `consecutiveSuccesses >= threshold` paints two amber cells into every ordinary blip on a healthy device; inferring it from the previous status loses the memory the moment a mid-run miss parks the asset in `warning`, letting a flapping device out of its run on one answer. Hence `Asset.awaitingRecoveryConfirm` (migration `20260829000000_recovery_confirmation`): armed on the transition into `down`, cleared on the transition into `up`, carried through everything in between — including across the probe-patch buffer's merge, where the preserve-on-absent rule has to be `??`/COALESCE rather than truthiness, because `false` is a real value that must land. It defaults false, which is right for existing rows: an asset mid-outage at upgrade time recovers on the drain the way it always did, and its next `down` arms it.

**The engine must not charge the wait twice.** `monitorStatus == down` stops being met the instant the asset reads `recovering`, so plain `!meets` would clear the alert on the FIRST answered packet and then the engine's own `sustainSec` would add five more minutes on top of the five polls the machine just served. `downRecoveryConsumesSustain` settles both halves: `engineSustainSec` returns 0 for such a rule, and `recoveredMeets` holds the alert through `down`, `recovering` AND `warning` (`DOWN_ALERT_HOLDING_STATES`) so it ends when the device actually reads `up`. Warning is in that set deliberately — a device that answered once and then missed again is further from recovered than one that is climbing, and letting it clear the alert would reward flapping.

**Only an `auto` reset counts.** `manual` and `timed` say nothing about how many probes must answer, and a `condition` tree is already the sole recovery authority while an alert fires (business rule 32a) — a poll count layered underneath would be a second clock that disagrees with it. `downRecoverySustainSec` returns null for all four.

Two consequences worth stating. `recovering` can now occur at `cf == 0`, a state unreachable before, so `runsHeavyCadences` admits it: the asset is answering every probe and is amber only because its automation asked for more confirmations, which is not a thing that should decide how fresh its charts are. And the asset strip's client-side replay tracks the same fact by OBSERVING a down within the window rather than by the stored bit it cannot see — a bar whose first cells predate the outage would otherwise have to guess.

### The cap serves the count, so the memory is gone (2026-09-01)

The design above holds the asset in `recovering` at `cf == 0` until a success run reaches the reset count, and needs `Asset.awaitingRecoveryConfirm` to know which devices owe one. Business rule 30's bucket ceiling makes the whole arrangement unnecessary: the level now LOCKS at `max(missedPolls, recoveryPolls)` on the verdict miss, so a device that went down is already carrying exactly the debt the operator asked for, and the ORDINARY drain serves it. Five answers to `up` on a "reset after 5 received" automation, from a bucket that jumped to 5 — no hold at zero, no stored bit, and the ambiguity that bit resolved (at `cf == 0`, is this a drained bucket or a healthy device's success run?) cannot arise, because the debt itself carries the answer.

It also fixes what the floor left broken. Under the old shape a deep outage out-drained the reset — seven misses cost seven answers and a 5-poll reset added nothing on top — so the number the operator wrote down stopped applying at exactly the outages that mattered most. Now it always applies, and a four-minute outage and a four-day one cost the same climb.

`owesRecoveryConfirmation` is deleted from `utils/monitorStatus.ts` and `recordProbeResult` no longer writes the column. `Asset.awaitingRecoveryConfirm` survives **dormant** — the `cooldownSec` and `failureThreshold` precedent, dropping it costing an irreversible migration for no gain — and `jobs/clampFailureBucket.ts` zeroes it once fleet-wide so a stale `true` can never be mistaken for live state by a later reader. `consecutiveSuccesses` is left maintained and charted but now decides nothing anywhere. The probe-patch buffer keeps its optional `awaitingRecoveryConfirm` plumbing, written by nobody.

One thing this does NOT change: the engine still must not charge the wait twice. `downRecoveryConsumesSustain` and `DOWN_ALERT_HOLDING_STATES` are untouched, and they are also what keeps rule 30's answered-probe-is-always-`recovering` change from clearing a down alert early — `recovering` is a holding state, so the alert still ends only at `up`.

### The automation also decides what colour Down is (2026-09-01)

Every surface painted `down` red. Red was never a property of the state, though — it is what `critical` looks like, and `critical` is simply the default severity of every down automation Polaris seeds. An operator who rates outages on a device class `warning` has said something about how those outages should read, and the product overrode it everywhere at once.

So `DownWinner.severity` rides the same down-detection snapshot as the threshold and the reset count — the SAME automation answers all three, for the same reason the two counts already share it — and reaches the browser on the `downDetection` block of the effective-settings and monitor-history payloads as a severity NAME rather than a colour, because the palette belongs to whichever client is drawing. Four surfaces read it: the Last-30-min strip, the desktop response-time chart, the phone's, and the chart rasterized into the alert email.

The palette is duplicated by necessity — `downSeverityHex` in `utils/severityStyle.ts` for the email, `DOWN_SEV_COLOR` in `public/js/chart-severity.js` for the browser, nothing crossing that boundary — and `tests/unit/downSeverityColor.test.ts` pins the two to each other, because one outage drawn two different colours depending on where you read it is the failure this whole vocabulary exists to prevent.

Three decisions bound it. It is deliberately **not** the alert-wide `severityHex`: that colours a whole alert — an email's severity bar, a Teams card — where nothing competes with it, while these land on a chart already spending amber on a below-threshold miss (`#ffc107`), blue on a recovering probe (`#0288d1`) and grey on a dependency-explained one (`#9aa0a6`), so each value is pulled deliberately deeper than the neighbour it sits beside. **`critical` keeps `#d32f2f`**, the red every surface already used, so a default install is pixel-identical, and an absent or unrecognized severity — passive devices and unresolved automations both — falls back to it rather than understating a verdict Polaris is still asserting. And the **Status pill does not move**: its text already names the state, so the colour there is redundant, and recolouring it would make the Down and Missed badges the same colour in a list column where an operator reads them as a set.

The `warning` case is the honest limit. Its down colour (`#f9a825`) and the below-threshold miss amber are two shades of one yellow — the price of honouring the operator's rating on a chart that already spends amber on the climb toward that same verdict. They stay separable by the tooltip, which names the state and the running count, and by the pill above the chart. Deepening it far enough to be unmistakable would stop being the yellow the operator asked for.

---

<a id="rule-37"></a>

### Rule 36 — the invariant as stated in full until 2026-09-22
> Moved here verbatim from the invariants file on 2026-09-22, when the invariant layer was cut back to the contract alone; the short invariant now points here for the reasoning and the dated history. Nothing below was rewritten.

**The automation decides what "down" means; a device no automation covers is never judged** — a `monitorStatus == down` automation carries a **`missedPolls`** count, and that count IS the definition of down for every device it covers (`downDetectionService.resolveDownThreshold`, called once per probe); **it is the trigger's ONLY timing number** — the wizard states it in the trigger's own `Sustained for (polls)` field (there is no separate control, and none on the condition row) and zeroes `forPolls` / `forDurationSec` on a bare down trigger, because a hold beside the count would wait out the verdict the count itself declares and silently double the operator's number; precedence is rule 18's existing ladder — same-rank ties resolve to the **smaller count**, then older `createdAt`, then lower `id`. **A device covered by NO down automation reads `passive`**, the sixth `monitorStatus` value: still polled, still sampled, still charted — Polaris just renders no verdict. The counters keep advancing while passive; heavy cadences run for a passive asset whose last probe succeeded (`runsHeavyCadences`); entering/leaving passive is a **configuration edge** (`isConfigStatusEdge` — no `monitor.status_changed` Event, no dependency propagation); anything testing `!== "up"` as a proxy for "unreachable" must exempt it. A zero-rule fleet stamps a one-shot `monitor.down_detection_absent` warning Event. `failureThreshold` stays on the settings tiers as a dormant column read only by the V3 seed. **The same automation owns the way back UP** (2026-08-29): its reset hold — collected by the wizard in POLLS — holds the asset in `recovering` until that many probes have ANSWERED (`recoveryPollsFor`, which reads the STATED count `reset.sustainPolls` when there is one and falls back to dividing the `sustainSec` mirror by the asset's own cadence for a rule authored before counts were stored), so "down after 3 missed, reset after 5 received" describes the pill and not just the alert. **Since 2026-09-01 the DRAIN itself serves that count**: the bucket locks at `max(missedPolls, recoveryPolls)` on the verdict miss, so an outage owes exactly the operator's number of answers and no more — a four-minute outage and a four-day one cost the same climb. It was a FLOOR before, which meant a deep outage out-drained the reset and the number the operator wrote down stopped applying at exactly the outages it mattered most for. Two consequences: **`Asset.awaitingRecoveryConfirm` and `owesRecoveryConfirmation` are RETIRED** — the ambiguity that stored bit resolved (at `cf == 0`, a success run of N could be a drained bucket or a healthy device) cannot arise when the bucket carries the whole debt, so the column is dormant on the `cooldownSec` precedent and zeroed once by `jobs/clampFailureBucket.ts` — and the ENGINE must not charge the wait twice — `downRecoveryConsumesSustain` zeroes the engine-side sustain and makes `recoveredMeets` hold the alert through `down`/`recovering`/`warning` so it ends when the device reads `up` rather than on its first answered packet. Only `mode: "auto"` counts; a `condition` reset is its own recovery authority (rule 32a) and layering a poll count under it would be two clocks. **The automation also decides what colour Down is** (2026-09-01): `down` is painted in the covering automation's own `severity` on every surface — the Last-30-min strip, the desktop and phone response-time charts, and the chart rasterized into the alert email — through one palette duplicated by necessity in `downSeverityHex` (`utils/severityStyle.ts`, for the email) and `DOWN_SEV_COLOR` (`public/js/chart-severity.js`, for the browser), pinned to each other by `tests/unit/downSeverityColor.test.ts`. Red is what `critical` looks like, and critical is merely the default severity of a seeded down automation; an operator who rates an outage on a device class `warning` has said something about how it should read. `critical` keeps `#d32f2f` so a default install is unchanged, and an absent or unrecognized severity — passive devices and unresolved automations both — falls back to it rather than understating a verdict Polaris is still asserting. The palette is deliberately NOT `severityHex` (which colours a whole alert, where nothing competes): these land on charts already spending amber on a below-threshold miss, blue on a recovering probe and grey on a dependency-explained one, so each value is pulled deeper than the neighbour it sits beside. `warning` vs the miss amber is the closest pair and is a real limit rather than a bug — a warning-severity outage and the misses that built it are two shades of one yellow, separated by the tooltip and by the pill, which names the state outright. The **Status pill deliberately does NOT move**: its text already names the state, and recolouring it would make the Down and Missed badges the same colour in a list column where they are read as a set.


## Rule 37 — An automation only fires about a device Polaris is actually polling

Two facts had drifted apart: whether an automation *covers* a device (its scope matched) and whether Polaris *watches* that device (`monitored = true`). A scope is a device filter, so it deliberately selects on inventory attributes and says nothing about polling — and for the metric triggers that was harmless, because an unmonitored device produces no samples and therefore no readings. It was not harmless for the two trigger families that read something other than a sample.

**The incident shape.** `monitorStatus` is a stored column, and turning monitoring off does not clear it — `clampMonitoredState` resets the counters and leaves the last verdict standing, deliberately, so the assets table can show where a device was when polling stopped. The `asset_state` resolver reads that column straight off the scope row. So a device that was down when an operator shelved it kept its `monitorStatus = "down"`, kept matching a `monitorStatus == down` automation forever, and kept an alert firing about a device nobody had polled since. Nothing cleared it either: the vanished-state sweep only clears rows whose asset left the SCOPE, and the asset had not left the scope — it had left the fleet. The event and change tail had the mirror-image version: it fires on new `Event` rows and never looked at `monitored` at all, so a firmware change or a discovery failure on a decommissioned host raised an alert exactly as loudly as one on a production firewall.

**The decision is one gate, not a per-trigger-type judgement.** `assetCanTrigger(asset)` — `monitored` **and** not suppressed — is applied by every path: the threshold loop, the composite loop, the metric and state previews, and the event/change tail. It folds in business rule 16's maintenance/dependency suppression rather than sitting beside it, because the question an operator asks is singular ("will this alert on that box right now?") and answering it from two places is how the two halves drifted in the first place. The four lifecycle statuses that cannot carry monitoring at all — decommissioned / disabled / storage / quarantined — reach this gate through business rule 10 rather than being retested here; that is the whole point of clamping `monitored` at the DB layer instead of teaching every consumer the status list.

**Event and change triggers were the deliberate exception, and reversing that is the substance of this rule.** The prior reasoning was that those triggers fire on audit events rather than readings, so nothing about them requires a live poller — a discovery failure or an asset edit is real whether or not anyone is watching the device. That is true and still beside the point: an operator who turns monitoring off has said "stop telling me about this box", and honouring that for five trigger types and not two makes the setting mean nothing they can predict. The cost is accepted openly: an audit-worthy change to an unmonitored asset now produces an `Event` row (visible on the Events page, shipped by the syslog and SFTP archivers) and no alert.

**Two carve-outs inside the tail, both about not swallowing a real signal.** A **null** asset detail fires — the row is GONE, and the case that matters is `asset.deleted`, where refusing to alert because the asset can no longer be found would silence exactly the event worth hearing. **System-scoped** events (capacity, backups, updates, lockouts — the 12 seeded event automations are mostly these) carry no `assetId`, never reach the gate, and are unaffected.

**The monitored half is SQL, not a filter after the fact.** `scopeWhere(scope, monitoredOnly)` pushes `monitored: true` into the WHERE on every evaluation load, so the engine's per-tick read shrinks to the fleet it can actually judge instead of loading shelved inventory to discard it — which matters at 2000 assets on a 60-second tick. It is pushed in **after** the dimension count, so the gate can never make an otherwise-empty scope (`{}` = match nothing) look like it selected something. And because un-monitoring now takes a device out of the scope load, the existing vanished-state sweep **clears** its live alerts as `notification.out_of_scope` — the fix for the frozen alert falls out of the gate rather than needing its own sweep.

**The raw resolver survives, because three other surfaces ask a different question.** `loadScopeAssets` without the flag still exists for: the Step-2 device-list preview, which reports the unmonitored remainder as a separate count rather than hiding it (an operator has to be able to see that their filter covers 40 devices of which 12 will never alert); the dimension-value picker and mass pinning, which are about what devices *have*, not what they fire; and `Contact.assetCondition`, where ownership is an address-book fact — a contact still owns a device nobody polls, and the editor says so in as many words. Any new consumer has to answer which of those two questions it is asking before picking a form.

---

<a id="rule-38"></a>

### Rule 37 — the invariant as stated in full until 2026-09-22
> Moved here verbatim from the invariants file on 2026-09-22, when the invariant layer was cut back to the contract alone; the short invariant now points here for the reasoning and the dated history. Nothing below was rewritten.

**An automation only fires about a device Polaris is actually polling** — ONE gate, `assetCanTrigger` in `notificationEngine`, applied by EVERY trigger path: the asset must be `monitored` **and** not suppressed (maintenance window / dependency-suppressed — business rule 16, which this rule now subsumes rather than sitting beside). The monitored half is pushed into SQL for the threshold, composite and metric/state-preview loads (`scopeWhere(scope, monitoredOnly)`) and checked per row in the event/change tail off the `assetDetail` row. **Event and change triggers were the deliberate exception and no longer are**: firing about a device nobody polls made "an automation covers it" and "Polaris watches it" two different answers. The four statuses that cannot carry monitoring at all fold in through business rule 10 rather than being retested here. Three consequences: un-monitoring a device **clears** its live alerts through `clearVanishedStates` (`notification.out_of_scope`) the way leaving the scope does — which is the bug that forced the rule, since `monitorStatus` is NOT cleared when monitoring stops and a `monitorStatus == down` automation kept firing forever about a shelved device; a **null `assetDetail` still fires** (the asset row is GONE — an `asset.deleted` event must not be swallowed), as do system-scoped events, which carry no assetId; and the raw unfiltered scope resolver stays for the surfaces asking a different question — the device-list preview REPORTS the unmonitored remainder, and the dimension picker, mass pinning and `Contact.assetCondition` are not about firing.


## Rule 38 — A device behind a dark parent is not accused, and it is not released on one packet

Dependency suppression already answered "don't alert about a switch whose gate is down." Two things it did not answer turned out to matter as much: **when** the suppression ends, and what the charts say about the hours it covered.

**Releasing on `recovering` un-did the whole point.** The evaluator's parent test was `monitorStatus !== "down"`, which makes `recovering` a healthy parent. But `recovering` is the state a device enters on its FIRST successful probe after an outage and stays in until it has passed the covering automation's success threshold — one answered packet, and a failure drops it straight back to `down`. So a gate that answered once released every switch and AP behind it, all of which were still failing their own probes, all of which immediately started their own down runs, and the single upstream outage re-alerted device by device as exactly the storm suppression exists to prevent. Worse on a flapping gate, which could do it repeatedly.

The fix is **hysteresis: entering and leaving ask different questions.** Entering is unchanged — a parent has to be confirmed `down`, because `warning`/`recovering` flapping must never drag a healthy subtree into Dep. Down on one missed packet. Leaving asks the opposite question, and answers it strictly: is this parent genuinely BACK? Only `up` is, because `up` means the bucket has drained to zero, which is the number of answered polls the operator's own automation asked for. The child's own persisted `dependencySuppressed` selects the side of the asymmetry (`SuppressionAssetState.currentlySuppressed`). Note the release cascades one layer per pass rather than all at once, which is correct: a gate coming back does not mean the switch under it has, and the AP under THAT switch stays suppressed until its own parent is genuinely up.

**The release side is a whitelist, and `warning` had to come out of it (2026-09-14).** The states that release are `up`, `unknown` and `passive` — `RELEASES_SUPPRESSION` in `dependencyTreeService.ts`, a whitelist rather than a list of blockers so that a seventh monitor state added later holds a subtree until someone decides it means "back", instead of quietly leaking one. `unknown` (never probed) and `passive` (rule 36 — no automation renders a verdict on it) are in it because neither is a claim that the parent is unreachable, and gating release on them would strand a subtree in Dep. Down with nothing that could ever clear it. `warning` was originally in it on that same stranding argument, and the argument never applied to it. `warning` is the one state in which the parent has just MISSED a poll — the least plausible moment in the whole vocabulary to declare it recovered — and it can strand nothing, because it is transient by construction: keep missing and the bucket reaches the threshold and the state is `down`; keep answering and it drains and the state is `up`.

What it leaked was the original storm, through the one door left open. Reported from prod 2026-09-14: an operator watched a dark gate take one lucky packet, and the devices behind it came out of Dep. Down while it was still plainly not back. The path is in `nextFailureBucket`. A parent deep in an outage sits at the bucket cap; each answered probe drains one and reads `recovering`, which the hysteresis correctly holds on. But once the bucket has drained below `threshold - 1`, the next MISS raises it to something still under the threshold — so the parent reads `warning`, not `down`, and on the following reconciler tick the whole subtree was released mid-outage, every child immediately starting its own down run and re-alerting as plain Down. The parent's next miss put it back to `down` and the subtree re-suppressed a minute later, which is why it read as a flap rather than a bug. `down` → `recovering` → `recovering` → `warning` is now four states that all hold, and only `up` lets go.

**The charts were calling an explained gap an outage.** A suppressed asset is still probed — at half cadence, because it may answer over a redundant path or out-of-band management — and those probes fail. Every failure was written indistinguishable from a real one, so a device sat behind a dead gate for six hours and its charts drew the red dive that means *this device stopped answering and we don't know why*, in the one case where Polaris knew exactly why.

So the probe row carries the reason: `AssetMonitorSample.dependencyDown`, set by `recordProbeResult` from the asset row's own `dependencySuppressed` (never re-derived on the probe path — the reconciler owns that flag, and deciding it twice would give two answers), rolled up as `dependencyFailureCount`. `probeOutageService` classifies each window as an `OutageKind`, and every chart surface — desktop, phone, compare, alert email — draws `dependency` in grey. So does the one surface that is not a chart: the **Last-30-min strip** on the asset System tab reads the per-sample flag straight off the history payload and greys that cell, because it sits directly above the response-time chart and the pair describing one outage in two colours is the confusion this vocabulary exists to prevent. On the strip the grey is layered over the replay rather than being part of it — suppression never enters the leaky bucket — and only a MISS takes it: a probe that answered under a dark parent keeps its green or blue, being the one cell that proves the device is still there.

Four decisions inside that:

- **Same shape, different colour.** The line still dives to the baseline, because nothing was measured; only the accusation is dropped. It is deliberately not a band — bands mean "the gap is explained *and* expected", which is maintenance-window vocabulary (rule 16, UI-GUIDE section 15). A dependency outage is explained but nobody scheduled it.
- **A run splits at a change of kind.** Misses that were unexplained when they happened are not retroactively excused by the parent going down later, and a tail that keeps failing after the parent recovers goes back to red — that tail is a real outage, and it is the most important thing on the chart.
- **A rollup bucket must qualify WHOLE.** Grey only when `dependencyFailureCount >= failureCount`; a bucket mixing explained and unexplained misses stays red, because part of that hour is still unaccounted for. A NULL count — a bucket rolled up before the column existed — reads as zero, i.e. red, which is the safe direction.
- **The reason is stored, not reconstructed.** No table keeps a history of when each asset was suppressed, and inferring it after the fact from parent status history would be a second, disagreeing answer to a question the probe path could simply record.

The grey is duplicated in four places by design (`_CHART_DEP_COLOR` in `public/js/assets.js`, read by `assets-compare.js`; `DEP_COLOR` in `public/js/mobile/charts.js`; `DEP_COLOR` in `src/utils/sparklineSvg.ts`), the same way the failure red already is. Change one, change all of them, or one outage renders two ways.

### (c) A suppressed device keeps its own count, and leaves with its parent (2026-10-08)

The operator asked for this: when a gate comes back, the switches and APs behind it come back with it, so a device further down a dependency chain should not take longer to read healthy than the device above it. It did, for two reasons, and neither was a decision anyone would have made on purpose.

**The half-rate probe.** A suppressed asset was probed at 2× its interval, on the theory that it would not answer until its parent recovered. But its own leaky bucket never stopped counting under the suppression — `recordProbeResult` runs `nextFailureBucket` whatever `dependencySuppressed` says — and that bucket is the count the device leaves Dep. Down with. When a parent recovers, the devices behind it start answering at the same moment, and at half rate each one drained its bucket half as fast as the parent did. So the gate reached `up`, the switch was released still reading `recovering`, and the AP behind the switch was held until the switch caught up. Every layer added its own delay. The clamp is gone: `resolveProbeIntervalSec` now takes only the settings, so a per-asset slow-down cannot come back without changing its signature and failing the test that pins it. What the half rate saved was one probe per interval against a device behind a dark gate. ICMP is batched, and the steady-state fleet already pays that rate.

**The hook read the row from before its own edge.** `propagateAfterStatusChange` exists to release a subtree within a probe tick of the parent's →up edge instead of waiting for the 60 s reconciler. But `recordProbeResult` BUFFERS its status write (`probePatchBuffer`, a 2 s flush) and fires the hook straight away, and the reconcile read `monitorStatus` from the database. That was still the parent's `recovering`, so the hook held the subtree it was called to release, and the release waited for the 60 s tick. A child whose own count drained a probe later (its patch also buffered) held its children for one more tick, so a chain recovered about a minute per layer. The reconcile now overlays the buffer exactly as `recordProbeResult` does (`getPendingProbePatch`), one Map lookup per asset. The buffer is per-process, so on a role that does not probe the overlay is empty and the database answer stands.

What did NOT change is the release rule (a). The child still needs its PARENT genuinely back, and a child released while its own count reads `recovering` still holds its own children until it reaches `up` itself. Nothing here lets a device leave on a single packet. It only stops making each layer of the chain wait its turn at half speed and then wait again for the next tick.

The same day, the email that ends a dependency-down alert stopped redrawing the outage. See rule 78's narrative ("The all-clear draws the chain as it is now").

---

<a id="rule-39"></a>

### Rule 38 — the invariant as stated in full until 2026-09-22
> Moved here verbatim from the invariants file on 2026-09-22, when the invariant layer was cut back to the contract alone; the short invariant now points here for the reasoning and the dated history. Nothing below was rewritten.

**A device behind a dark parent is not accused, and it is not released on one packet** — two halves of dependency suppression that had been left implicit. (a) **Release is asymmetric.** Entering suppression still needs every effective parent confirmed `down` (`warning`/`recovering` flapping must never drag a healthy subtree in), but LEAVING it needs the parent genuinely BACK: only `up` releases, and every state short of it (`down`, `recovering`, `warning`) holds — a parent mid-recovery has answered ONE packet and is still short of the covering automation's success threshold, so releasing there un-suppresses a subtree whose own probes are all still failing and the outage re-alerts device by device as plain Down. The child's persisted `dependencySuppressed` selects the side (`SuppressionAssetState.currentlySuppressed`); the release side is a WHITELIST (`RELEASES_SUPPRESSION` — `up`, `unknown`, `passive`) so a state added later cannot leak a subtree by default. `unknown` and `passive` are in it because neither is a claim about reachability and gating release on them would strand a subtree in Dep. Down with nothing able to clear it. `warning` sat with them on that same argument until 2026-09-14, and the argument never applied to it: it is the one state in which the parent has just MISSED a poll — the least plausible moment to call it recovered — and it can strand nothing, being transient by construction (keep missing and the bucket reaches the threshold; keep answering and it drains to `up`). What it leaked was real: a parent flapping `down` → `recovering` → `recovering` → `warning` (a miss taken once the bucket has drained below threshold-1, per `nextFailureBucket`) put its whole subtree back on the air mid-outage one reconciler tick later, every child re-alerting as plain Down — the storm the rule exists to prevent, reached by the one door left open. Release cascades one layer per pass, which is correct — a gate coming back does not mean the switch under it has. (b) **A miss the upstream explains is GREY, not red.** A suppressed asset is still probed (half cadence — it may answer over a redundant path), and every failure used to be indistinguishable from a real one. `recordProbeResult` now stamps `AssetMonitorSample.dependencyDown` from the asset row's own flag (never re-derived — the reconciler owns it), the rollups carry `dependencyFailureCount`, and `probeOutageService` hands every chart an `OutageKind`. Same dive, no accusation; deliberately NOT a band (that vocabulary is maintenance's, rule 16). A run **splits at a change of kind**, a rollup bucket must qualify WHOLE (`dependencyFailureCount >= failureCount`; NULL reads as red), and the grey is duplicated in four places by design like the red already is.


## Rule 39 — How a person wants to be reached is theirs, not the automation's — but an automation that only offers one way still reaches them

Polaris could always send an alert by email and by web push. What it could not do was ask the person on the other end which they wanted. Two things followed from that, and both of them were bad.

**Enrollment was a per-browser switch pretending to be a preference.** "Enable push" lived in the account menu and on the Automations page, and it enrolled *that browser*. So an operator who turned push on at their desk did not have push on their phone, had no way to find that out except by not being paged, and had to remember to do it again on every device — including after a reinstall, a new laptop, or clearing site data. "I turned push on" and "my phone buzzes" were different facts, and only one of them was visible.

So the switch is gone. What the operator answers now is **how they want to be alerted** — Email (the default), Push, or both — and the answer lives on `User.notificationPreference`, not in the browser. Every client reads it at boot and reconciles *its own* subscription to it: choosing Push on the laptop enrolls the phone the next time it is opened, and switching back to Email un-enrolls every device the same way. Enrollment stopped being a decision and became the consequence of one.

The one thing that boot-time reconcile will not do is **prompt**. `Notification.requestPermission()` needs live user activation on Safari and a page load has none, so a browser that has never been asked stays un-enrolled until the operator picks the preference *there* — which is why the choice is a menu item and a bottom sheet rather than a dialog with a Save button several awaits away from the click, and why the row says which of those two states this device is in. Where permission is already granted the subscribe is silent, which covers every browser that has ever enrolled.

So the browser that has never been asked is **asked once** — see "The offer" below, which is what actually carries the preference onto a new device.

The preference is **saved even when the browser refuses the prompt**. It is an account-wide answer and the operator's other devices may honour it, so the toast reports what happened *here* rather than the save quietly not happening. The one exception is **iOS outside standalone**, where choosing push saves nothing and routes to the install steps instead: Apple grants Web Push only to a home-screen app, so a preference this phone cannot honour, chosen on this phone, is a promise Polaris would be breaking on the spot. For the same reason the chooser disables the push options **only when the SERVER has no Web Push channel** — an unsupported or permission-denied browser may not withhold a choice that belongs to the account.

**An action can now be plural, which is what makes the preference expressible at all.** A notify action carries `channelIds` — several channels, one recipient list — because "page the on-call by email and by push" was two actions with two copies of the same recipients, and a preference could not be stated across them. `channelId` survives as the primary and the lossless single-channel mirror every legacy reader still names a channel through; `assertActionRefs` refuses a payload where the two disagree rather than repairing it, because picking one of two answers is how an alert quietly goes to the wrong destination. `actionsToTargets` expands one action to one `DeliveryTarget` per channel, so nothing below that line knows an action can be plural.

**And then the gate, which is the whole rule.** A notify action may opt into `respectUserPreference`: deliver to each recipient only through the channel their own preference accepts. But it is consulted **only when the action group actually offers both methods** — otherwise the preference would *delete* the alert instead of routing it. An email-only automation whose recipient prefers push would reach nobody, silently, and nothing anywhere reports a recipient who was filtered out.

The group is the `actions[]` list being executed — the rule's own actions, one severity band's, the reset list, or a single escalation tier's — which is exactly the unit the wizard grays the checkbox on. A **multi-channel action counts on its own**: one action carrying an SMTP channel and a Web Push channel offers both methods by itself, and that is the shape the checkbox was really added for. The test lives in `automationActionService.actionsCarryBothMethods` (server) and `hostOffersBothMethods` (wizard) — same question, same answer, so the checkbox is never enabled on a group the server would ignore it for. `expandDeliveries` defaults `enforceUserPreference` to false, so a caller that never opts in behaves exactly as it did before the feature even if a stored target carries the flag.

Four smaller decisions carry it:

- **Only accounts are filtered.** A typed address and an address-book contact have no Polaris account and therefore no preference; withholding their copy on a preference they never expressed would be inventing one for them. Same posture as the acknowledge-capability split in rule 25: unknown means deliver.
- **A preference routes an alert; it never deletes one.** `preferenceWithholds` keeps a recipient on the channel they did NOT pick whenever the one they did pick cannot reach them — a push-preferring account with no enrolled device still gets the email, an email-preferring account whose `User.email` is null still gets the push, and an account neither can reach is kept on both rather than dropped from both. Without it the two halves cancel: the filter removes them from one channel and the other has nowhere to send, so they are simply absent from the alert and nothing anywhere reports an omitted recipient. The device count is one `groupBy`, read only when a filter is actually about to drop someone and memoized per notification.
- **A push that dies for good is re-routed to email at SEND time.** The drain is the only place the second signal arrives: a push service answering 404/410 means that subscription is dead, so `enqueuePushFallbacks` queues an email instead. Three guards keep it from mailing people who were reached perfectly well — it is per RECIPIENT rather than per row (`pushStillInPlay`: an account with three enrolled browsers has three delivery rows and two may have succeeded, and `pending` means a retry may still land it), it uses the ACTION'S OWN email channel (stamped into the push row's `meta.fallback` at expansion time, so no alert is re-routed through an SMTP config nobody picked for it, and a push-only action still has nowhere to go), and it never sends twice (`alreadyEmailedOnChannel`, a SUBSTRING test because a composed send is one row whose target is the whole joined To list). The body is cloned from a sibling email row on the same channel so a custom composition carries over. Its real value is bounded and worth stating: because a 410 also PRUNES the subscription, every later alert takes the fire-time path above instead — so this rescues exactly one alert per dead endpoint.
- **Reachability is the only thing Polaris can honestly check.** A subscription EXISTS or it does not. Whether the phone is on, online, or looked at is not knowable: a 201 from a push service means it accepted the message for later delivery, not that it arrived. A genuinely dead endpoint surfaces later still, at SEND time, when it answers 404/410 and `deliverNotifications` prunes it — too late to re-route that alert. So the fallback is deliberately pre-send and subscription-shaped; anything promising “fall back when the phone didn’t buzz” would be a lie.
- **An unrecognized preference means email, never nobody.** `normalizeNotificationPreference` degrades anything it does not know to `"email"`, the method everyone has. A plain TEXT column holding a value this build has not heard of must not un-address an alert.
- **The broadcast toggles stayed push-only.** "Send to All Users" / "All User Regions" live in the builder's push block and read as *tell every device*. On a mixed action they now apply to the push half alone (gated on `transport === "web_push"` in `expandDeliveries`), because letting them widen the email half would mail the whole roster off a control that never said so. Save-time validation loosened in step: broadcast is refused only when an action carries **no** push channel at all, since the toggles are renderable the moment one is selected.
- **The preference is audited.** `user.notification_preference.changed` is written on every change, because "I never got paged" has to be answerable from the Events tab.

### The offer: a browser that has never been asked (2026-09-22)

The reconcile covers every browser that has ever enrolled, because permission there is already granted and the subscribe is silent. It covers nothing else. An operator whose account prefers push, signing in on a new laptop, a second browser profile, a re-install or after clearing site data, sat at permission `default` — and the only thing that would move it was going into the account menu and re-picking a preference they had already picked, somewhere else, possibly months earlier. Nothing said so. The alert simply did not arrive on that machine, which is the same failure the per-browser switch was deleted for: "I turned push on" and "this laptop buzzes" were different facts again, just one step further back.

The prompt cannot be raised without a click. `Notification.requestPermission()` needs live user activation — Safari hard-requires it, Firefox requires it, and a page load has none. So the missing piece was never a smarter reconcile; it was a **question**, asked where a click is available.

`polarisPush.shouldOfferEnrollment(pref, { username, status })` decides whether to ask, and the two surfaces put the question in their own vocabulary: a dialog on the desktop (`_openPushOfferDialog`, off the `wireNotificationPrefs` boot chain, inside the alerts:read gate that row already applies) and a bottom sheet on the phone (`openPushOfferSheet`, off `initPushOnce`). Both call `enable()` as the FIRST statement of the click handler, before the dialog is torn down and before any await, for the same reason `_chooseNotifPref` does — an await burns the activation and Safari then refuses the prompt.

It asks only at permission **`default`**. `granted` belongs to the reconcile, which has already enrolled that browser silently. `denied` cannot be re-prompted from script at all, so a dialog there would be one whose Enable button provably does nothing — worse than silence, because it reads as a fault in Polaris rather than a setting in the browser. It also asks only when the account actually prefers push, when this browser holds no subscription, and when the SERVER has Web Push configured — the last read from the `status()` the desktop caller has already taken rather than fetching the VAPID key twice.

**iOS outside the installed app is not asked at all.** Apple grants Web Push only to a home-screen app while `"PushManager" in window` is true in plain Safari from 16.4, so the offer there is an Enable button that can only throw. That phone already has the More tab's row telling it to Add to Home Screen; the question is put to it once it is installed and opened as an app. Same carve-out, same reason, as the preference chooser's.

**The offer records itself when it is shown, not when it is answered.** The desktop dialog's other exits — the X, a click on the scrim, Escape — hand back no callback, and so does a swipe on the sheet; an offer that reopens on every page navigation until it is answered through one specific button is a nag, and a nag about notifications is how an operator learns to dismiss the thing that was supposed to page them. So it is asked once, however it ends, and the body says where to go afterwards: the Notifications row in the account menu, which has always been the way to enroll deliberately.

That record is a **browser** fact, in `localStorage`, keyed per account — deliberately not an account one. The preference belongs to the account and reaches every device (that is the whole rule); a "not now" on a shared kiosk must not disturb the laptop, and a second operator signing into the same browser is a different person who has not been asked. Where storage is blocked outright (private mode, blocked site data) the record falls back to memory, which keeps the offer to once per page load rather than once per browser — the alternative, treating a failed write as "already asked", is a silence nothing can lift.

---

---

<a id="rule-40"></a>

### Rule 39 — the invariant as stated in full until 2026-09-22
> Moved here verbatim from the invariants file on 2026-09-22, when the invariant layer was cut back to the contract alone; the short invariant now points here for the reasoning and the dated history. Nothing below was rewritten.

**How a person wants to be reached is theirs, not the automation's — but an automation offering one way still reaches them** — `User.notificationPreference` (`email` default | `push` | `any`) is an ACCOUNT setting, not a browser switch: the "Enable push" toggle is gone from the account menu, the mobile More tab and the Automations page, and every client instead reconciles ITS OWN subscription to the stored preference at boot (`polarisPush.syncToPreference`), which is what makes "prefer push" mean push on every device. That reconcile **never prompts** (no user activation at page load), so a browser that has never been asked cannot be enrolled by it; instead that browser is **asked once** — `polarisPush.shouldOfferEnrollment` gates a one-time dialog (desktop, `_openPushOfferDialog` off the `wireNotificationPrefs` boot chain) or bottom sheet (mobile, `openPushOfferSheet` off `initPushOnce`) whose Enable click is the activation the permission prompt needs. It offers only at permission **`default`** (`granted` is already the reconcile's, `denied` cannot be re-prompted from script), only when the account prefers push, the browser holds no subscription and the SERVER has Web Push configured, and **never on iOS outside the installed home-screen app**. The offer records itself in `localStorage` the moment it is SHOWN, not when a button is clicked — the scrim, the X and Escape hand back no callback, and a dialog that reopens until answered one specific way is a nag — so it is asked once per ACCOUNT per BROWSER and the account menu's Notifications row is the way back. That record is a browser fact and never an account one. The preference itself is **saved even when the browser refuses**, being account-wide. A notify action is now **plural** — `channelIds` carries several channels behind one recipient list, `channelId` survives as the primary and the lossless single-channel mirror (`notifyChannelIds` is the ONLY reader of the pair; `assertActionRefs` refuses a payload where the two disagree), and `actionsToTargets` expands one action to one DeliveryTarget per channel so nothing downstream knows an action can be plural. On top of that, `respectUserPreference` delivers to each recipient only through the channel their own preference accepts — consulted **ONLY when the action group offers BOTH methods** (`actionsCarryBothMethods` server-side, `hostOffersBothMethods` in the wizard, which grays the checkbox), since in a single-method group the preference would DELETE the alert rather than route it. Only ACCOUNTS are filtered (a typed address or an address-book contact expressed no preference — unknown means deliver, the rule 25 posture), and **a preference never deletes an alert**: `preferenceWithholds` keeps a recipient on the channel they didn't pick when the one they did pick can't reach them (no enrolled device, or a null `User.email`) — reachability meaning the SUBSCRIPTION EXISTS, since a 201 from a push service is not delivery and a dead endpoint only surfaces at send time, where `enqueuePushFallbacks` re-routes it to the action's own email channel behind three guards (per-recipient not per-row, the action's own channel, never twice) — worth exactly one alert per dead endpoint, since the 410 also prunes the subscription and every later alert takes the fire-time path, an unrecognized preference normalizes to `email` rather than to nobody, and the two broadcast toggles stayed push-only (applied on `transport === "web_push"` alone, so a mixed action never mails the whole roster off a control that never said so). Changes write `user.notification_preference.changed`.


## Rule 40 — Two assets on one address is a conflict; one asset on a stale address is not

Polaris has always refused to let two reservations sit on one address — one active reservation per IP per subnet, backed by a unique index (rule 3). Inventory has no such constraint, and cannot have one: two Asset rows carrying the same `ipAddress` is exactly the state discovery has to be able to REPRESENT in order for anyone to be told about it. A unique index there would make the second write fail somewhere in a discovery phase, which is how a duplicate address becomes a log line nobody reads instead of a queue entry somebody acts on.

So nothing noticed. A duplicated address is one of the few faults that breaks every layer at once — routing is ambiguous, whichever device answers first owns the monitoring verdict for both, a quarantine push isolates whichever one the gate's ARP cache happens to hold — and the two devices involved usually look individually fine, which is what makes it hard to find by hand. The fix is a sweep (`detectDuplicateIpAssets`, every 10 minutes) that raises a third `entityType="asset"` Conflict flavour, `duplicate-ip`, alongside a `conflict.detected` Event — the same action string the ip-override flavour already stamps, so the baseline **IP conflict detected** automation alerts on it with no new wiring.

**A sweep, not a write-time hook.** An asset's IP is staged by something like seventeen projection write sites — every discovery phase, the agent push, the sighting-driven update, the operator form. Hooking them all would be seventeen chances to miss one, and a duplicate is not a property of the write that created it: it is a property of the FLEET at a moment. One grouped query answers it for every address at once, its CTE narrowing to duplicated addresses before returning a single row, so a 2000-asset fleet hands back the collisions rather than the fleet. A clean fleet issues zero writes.

**The hard part was not finding duplicates — it was not reporting the fake ones.** DHCP reuses addresses constantly, and an Asset keeps the last address a writer staged on it until another write moves it. So a laptop that left the building three weeks ago still records `10.1.1.50`, the printer that got the lease next records `10.1.1.50` too, and a naive `GROUP BY "ipAddress" HAVING count(*) > 1` reports it as a conflict — along with hundreds of others, on a fleet where `decommissionStaleAssets` deliberately waits 30 days before touching a quiet row. A queue like that is worse than no queue, because the real duplicate is in it somewhere.

A member therefore counts only while its **claim** on the address is current, and the two ways a claim stays current are deliberately different in kind:

- **Operator-owned claims never expire.** `ipOverride` equal to the recorded address, or `ipSource="manual"`, is a person saying *this device is at this address*. There is no cadence behind it to go stale, so nothing may time it out.
- **A discovered claim must have been re-asserted** within `CLAIM_FRESH_DAYS` (7). The timestamp read is the `(asset, ip)` row in `AssetIpHistory`, not the asset's own `lastSeen` — the `db.ts` extension bumps that history row on EVERY asset write staging `ipAddress`, including one that stages the value unchanged, so it tracks the discovery/agent cadence rather than change. Seven days is generous because that cadence is the integration's `pollInterval`, which operators routinely set to hours.

Preferring the per-address timestamp over the device's presence is the whole point, and it is worth being explicit about why: a device that is demonstrably up (`lastSeen` fresh, because a probe or a presence check reached it) but whose *recorded* address nobody has re-asserted in months has a stale RECORD, not a duplicate address. Falling back to `Asset.lastSeen` at all is only for rows with no history at all — one predating the extension, or one pruned — where the asset's presence is the best evidence available and reporting the pair for review beats being silently blind to it.

**And it takes equipment somebody addressed on purpose.** The freshness gate keeps stale records out of the queue, but it says nothing about whether a *live* duplicate is worth a human's attention — and on a DHCP fleet most live duplicates are two endpoints trading a pool address between them, which is not a fault, it is DHCP working. So a group only raises when at least one claimant is a type whose address was CHOSEN: `CONFLICT_ELIGIBLE_ASSET_TYPES` — a switch, an access point, a FortiGate, or a server. Those four are statically addressed or DHCP-reserved, so two of them on one address is always a fault; a workstation, printer or handset is handed whatever the pool has free.

**One qualifying member is enough, and the others still ride the card.** The alternative — considering only those four types and ignoring every other claim — reads simpler and hides the case that matters most: an endpoint that DHCP'd onto an access point's static address is an outage on the access point, and Polaris would have shown a single uncontested claim and said nothing. So the scan still loads every network-present claim on a qualifying address, the endpoint appears in `members[]` with its type visible, and the operator usually resolves it by giving the ENDPOINT a new address. Eligibility is tested on the CURRENT claims rather than on everything the scan returned, so a departed switch's leftover record cannot license a conflict between two live laptops.

Two consequences worth naming. The list is a **constant, not a Setting** — it is a claim about which equipment has deliberate addressing, not a per-install preference, and a settings surface for it would need an asset-type picker nothing else in the conflict path has; operator-added custom types therefore fall outside it by design, the same way every other `assetType`-branching consumer treats them. And **narrowing it needs no migration**: a pending conflict whose members stop qualifying is retired by the reconcile's own auto-close path on the next pass, which is also what happens when an operator retypes a device. `hypervisor` (an ESXi host, which an operator saying "servers" may well have meant — VMs are typed `server`, hosts are not) and `router` are the two deliberately-omitted candidates, left out until somebody decides they belong rather than added on an assumption.

**The clause that asks about the address instead of the device.** The type list answers "does this DEVICE have deliberate addressing", and for a whole class of real duplicates the answer is no while the duplicate is perfectly real. The shape that forced the second clause: an operator with an asset holding an IP and no MAC, and a second asset at the same address holding the MAC — one physical workstation, recorded once by Entra/Intune/AD and once by FortiGate discovery, with nothing to cross-link them. `mergeDuplicateHostnameAssets` groups on exact `lower(hostname)` and the two names differed; `assetGhostMergeService` only absorbs endpoint ghosts into infrastructure; and rule 40(g) filed the pair under "two endpoints, DHCP working" and said nothing. Meanwhile the IP-upstream sweep (rule 45) had already resolved the address to the MAC through the owning gate's ARP cache and REFUSED to adopt it, precisely because another asset held it — `partitionAdoptableMacs` doing its job, leaving the merge to a human who was never told.

So a group may also qualify on the ADDRESS being deliberate plus the claimants coming from different integrations. Both halves matter, and each is doing distinct work. **Disjoint sources** (`groupHasDisjointSources`) means no `AssetSource.sourceKind` in common: the identity row carries `{ad, entra, intune}`, the FortiGate row carries `{fortigate-endpoint}`, and the absence of any shared kind IS the failed cross-link. A shared kind means one integration reported both rows, which is that integration's own identity resolution to fix rather than something to page an admin about; and a member with no source rows at all abstains rather than qualifying, since unknown provenance is not evidence that two integrations disagree — that keeps the clause off orphaned rows and Phase-1 backfill leftovers, which are the merge jobs' problem. **A deliberate address** (`addressIsDeliberate`) is what stops the clause from re-admitting exactly the noise (g) exists to exclude: on a leased address two genuinely different devices, each known to a different integration, may hold it days apart and both look current inside `CLAIM_FRESH_DAYS`. A reservation, a VIP, an interface IP or an operator's manual row means somebody CHOSE that address, and a device does not get handed a chosen address by accident.

Reading that last fact correctly is where the implementation is easy to get wrong, and rule 23 is the reason. Ownership (`sourceType`), how the gate serves the address (`dhcpBinding`) and the VIP itself (`vipInfo`) are three separate columns holding three separate facts, and discovery writes them independently: the Phase 3c VIP/DHCP collision path stamps `vipInfo` onto a row whose `sourceType` still says `dhcp_lease`, and Phase 5's binding writer sets `dhcpBinding` while deliberately never flipping `sourceType`. So `sourceType` alone is wrong in both directions — it misses a VIP behind a lease label, and it misses a gate-served reservation behind a `vip` label. All three are read, and `dhcp_lease` with nothing else is the only combination that fails.

What the clause reports is overwhelmingly one device recorded twice rather than two devices fighting, so the card leads with the merge instead of with renumbering, and `DuplicateIpGroup.qualifiedBy` carries which clause admitted the group through to `proposedAssetFields` so the explainer can say so. (g) is tested first and keeps the label when both apply — it is the older and broader statement about the group, and "two integrations' records of one device" is only the likelier story when nothing on the card is infrastructure. Conflicts raised before this shipped carry no `qualifiedBy`, which the card reads as the asset-type case.

One implementation constraint that is not optional: the clause's inputs — the per-asset source kinds and the deliberate-address set — are resolved by `loadCrossSourceContext` and must be passed by EVERY caller of `groupCurrentClaims` that can raise or close a conflict, not just the fleet scan. The single-address refresh path re-evaluates one address to decide whether a pending conflict still stands; without the context it re-derives a cross-source group as ineligible and auto-closes, every tick, fighting the scan that just raised it. The pure function takes an empty context by default so it stays testable with no database, and that default is exactly the footgun — which is why the reservation lookup and the source read live in one loader both callers use.

**It takes two devices, not two rows.** The other false positive is one physical device recorded twice: two Asset rows, same MAC, same address. That is a duplicate RECORD, which `mergeDuplicateHostnameAssets` or an operator merge fixes, and calling it an address conflict would send the operator to renumber something that does not need renumbering. `distinctDeviceCount` collapses members sharing one non-null MAC into a single device; a null MAC proves nothing about sameness, so each of those counts as its own device.

That check only catches the duplicate records that agree on a MAC, though — and the ones that reach the queue are exactly the ones that do not: two rows for one device whose MACs differ (a wired and a wireless NIC), or where one side never learned a MAC at all. So the card has to be able to say *these are the same device* as well as *one of these has to move*, which is why the conflict has **two resolution verbs and no single "resolve" button**.

Four decisions about the row itself:

- **One pending conflict per ADDRESS, never per pair.** A three-way collision is one card carrying every claimant in `proposedAssetFields.members[]`. Per-pair rows would mean three cards for three devices and a resolution on one of them silently invalidating the other two.
- **The row's `assetId` is the lowest-id member.** A `Conflict` needs its FK, and the FK's cascade is what makes deleting one of the assets clean up the conflict — so the pick has to be STABLE across refreshes rather than following whichever member was sighted most recently.
- **Accept is refused, because there is nothing to adopt.** Every other conflict flavour has a proposed value; this one has two rows that are both, factually, what Polaris was told. Accepting would mark the conflict resolved while both devices still answer to the address. There are two verbs instead, one per cause.
- **Two devices → `POST /conflicts/:id/reassign-ip`.** A new address typed on ONE member, written with the asset form's own pin semantics — `ipAddress` + `ipOverride` + `ipSource="manual"` in a single update, so the `db.ts` override guard defers to it and discovery converging on the same address later releases the pin by itself (rule 22's ip-override machinery, reused rather than re-implemented). It **refuses an address another network-present asset already records**, since that moves the duplicate instead of resolving it, and it closes the conflict only when fewer than two current claims remain — a three-way collision stays open on the survivors and takes two reassignments, which is honest about the work left.
- **One device recorded twice → `POST /conflicts/:id/merge`.** The same route as the per-field asset merge with a different body (`{ survivorAssetId, absorbAssetIds }`), because to an operator it is the same verb. It absorbs the named members into the survivor through `assetMergeService.mergeAssets` — the engine the asset page's Merge modal and `acceptAssetConflict`'s ghost absorb already use, so sources, MACs, IP history, sightings, the agent enrolment, dependency edges and the monitoring OR-carry all behave exactly as they do there rather than a fourth time. Three decisions inside it: it accepts **no field winners** (blank-fill is what every automatic absorb uses, and per-field control already exists on the Sources tab, which the confirm text points at); the survivor is **silently dropped from its own target list** rather than attempting a self-merge, and every id must be a member of THIS conflict, so nothing can reach an asset the card never showed (`resolveMergeTargets`, pure and unit-tested); and `Conflict.assetId` is **re-pointed at the survivor before the first merge**, because deleting an absorbed asset CASCADES to conflicts pointing at it and would otherwise destroy this row mid-operation, taking the audit trail of how the duplicate was resolved with it. The card's confirm NAMES every record about to be deleted rather than counting them — the absorbed row's monitoring history is permanently lost, and that is not a thing to summarize.
- **Reject means dismiss, and it is the dedup marker.** Some duplicates are known and tolerated. A rejected row suppresses the re-raise for exactly that member set; a changed set — a third device joining, one leaving — is a different fact and raises again.

And a duplicate that resolves itself (a device decommissioned, a discovery write moving one row onto its real address) **closes itself** on the next pass, as `rejected` by `system:auto-resolved` — the auto-resolution convention `resolveStaleReservationConflicts` and `resolvePendingIpOverrideConflicts` already use. Nothing may leave a resolved collision sitting in the queue, because a queue that keeps entries after the problem is gone stops being read.

One limitation, stated rather than papered over: the Event is asset-scoped (`resourceType: "asset"`), so an automation firing on it obeys rule 37 — an unmonitored asset triggers nothing. A duplicate between two assets neither of which Polaris polls still lands in the Conflicts queue and its badge, but it will not page anyone. That is the same trade the rest of the alerting surface makes, and the queue is the backstop.

### (i) The operator's own save is a trigger, and the operator's own address is a reason

Everything above was built around one fact: the sweep finds duplicates the fleet PRODUCES —
discovery phases, agent pushes, sightings, seventeen write sites nobody could hook one by one.
An operator typing an address into the asset form is not that. It is one write site, it is a
person, and they are standing right there. Telling them ten minutes later, through a badge on
another page, that the address they just typed already belonged to something was the wrong
shape for that moment.

So the two writes that put a device on an address by hand — `POST /assets`, and a `PUT
/assets/:id` that CHANGES `ipAddress` — now run the sweep's own reconcile, scoped to the
addresses they touched. Not a second implementation: `reconcileDuplicateIpConflicts` takes a
scope, and `reconcileDuplicateIpForAddresses` is that call with the one or two addresses a save
named. The card it raises is the card the sweep would have raised, with the same `members[]`,
the same dedup against a rejected row, the same `conflict.detected` Event the baseline
automation alerts on — just now. On a move both ends are re-evaluated, because a save that
takes a device OFF a contested address has resolved a collision and the card should close in
the same breath rather than sit in the queue until the next tick. And the response carries the
card as `ipConflict`, so the form can name it.

**Scoping is what makes this safe to call from a request.** A scoped pass neither reads nor
closes pending conflicts on addresses it did not look at. Without that, a save on `10.1.1.50`
would have loaded the fleet's pending duplicate-ip rows, found no group for `10.9.9.9` in its
one-address result set, and auto-closed a real conflict about a device it never examined.

**Imports are deliberately not triggers,** although they looked like the obvious third case.
`POST /assets/import` backdates `createdAt` from serial-and-date rows and writes no address at
all; `/import-pdf` creates assets as `status: "storage"`, which clause (a) excludes from being
network-present. Neither can create a claim. A `POST /assets/:id/merge` IS a trigger, in the
other direction: it changes who claims the survivor's address — usually from two rows to one —
so the survivor's address is re-evaluated fire-and-forget and the card the merge just resolved
closes without waiting.

**Then the clause that was missing.** With the trigger in place a problem surfaced that the
sweep alone had hidden: an operator creating a workstation on an address a live laptop already
held got no card, because neither device is in `CONFLICT_ELIGIBLE_ASSET_TYPES` and the address
had no IPAM reservation — (g) filed it under "two endpoints trading a lease, DHCP working", and
had the save raised a card anyway the sweep would have auto-closed it as ineligible on its next
pass. But (g)'s reasoning was never about the type; the type was a proxy for *did somebody
choose this address*. An operator typing an IP into a form is the least ambiguous instance of
choosing an address that exists. So a group also qualifies when one of its current claims is
operator-owned — `ipSource="manual"` or a pin equal to the address, the same
`claimIsOperatorOwned` that already makes such a claim never expire. It is the narrowest
clause and the newest, so it takes the `qualifiedBy` label (`"operator-addressed"`) only when
neither (g) nor (h) applies, and the card's explainer says what happened in those terms: a
person typed this address while something else already recorded it.

Two things it does not change. It still takes two DEVICES — an operator claim sharing the
other row's MAC is one device recorded twice, a merge's problem (c). And it still takes a
CURRENT counterpart: the operator's claim is current by definition, but a departed laptop's
leftover record beside it is the stale row (b) exists to ignore, not a collision. The scan's
SQL prefilter admits the clause as a third `bool_or` superset, tested again on current claims
in JS like the other two.

**The form asks before it writes.** `GET /assets/ip-check` answers "if I put THIS asset on THIS
address, is that a collision, and with whom?" — and the way it answers is the part worth
protecting. The row does not exist on the address yet, so `checkIpForIncomingClaim` SIMULATES
it: a synthetic operator-owned row (that is what a typed address becomes) is grouped with the
real claims through the same `groupCurrentClaims` the sweep and the save use. There is no
second opinion anywhere in the chain about what qualifies, which is the only way the dialog's
warning, the save's card and the sweep's steady state can be guaranteed to agree. The holders
it returns each carry `claimCurrent`, so a stale record can be SHOWN without being called a
conflict. A failed check never blocks the save: the save is the thing the operator asked for,
and a pre-flight that could refuse it on a network blip would be worse than none.

**What the dialog offers depends on who is asking.** Everyone gets *save and submit for
conflict review* — the save lands, the card exists, the queue is where it gets resolved by
whoever holds that responsibility. An operator who may MERGE additionally gets *save and review
merge*, which saves and opens the shared merge modal against the one current holder — the
answer for the case where the "collision" is one device recorded twice, offered only when there
is exactly one current holder because "merge with which one" is the card's question when there
are several. Whether the caller may merge is `canMerge` in the check's response, computed
server-side: the client renders what the server says rather than re-deriving the matrix, which
is the too-strict-client-gate trap this codebase has hit before.

**And what "may merge" means had to be decided, because it never had been.** A merge is editing
one asset and deleting another. The endpoint behind it gated on `assets:write` — the same level
as creating and editing — while the modal that reaches it opened for `isAdmin()` alone, so an
`assetsadmin` could merge through the API and never through the UI, and no custom role could be
granted it at all. It now takes `assets:fullwrite` everywhere: `POST /assets/:id/merge`, the
conflict verb's chained check, the merge modal and the card's merge verbs, all read off the
permission matrix. That is the level the key already uses for its other destructive act (agent
deploy), it is admin-only among the built-in roles (which is what the UI already enforced), and
it is a level a custom role can hold. The reassign verb stays at `write`: it edits an address
and deletes nothing.

### (j) An offline device has no new address to type, so it may be blanked (2026-10-07)

Reassign assumes the operator KNOWS where the moving device should go. The case that broke that
assumption: an access point in maintenance and an unmonitored endpoint both recorded on one
address through the same FortiGate, and the endpoint was simply off. Nobody knew its next
address — it would get whatever DHCP handed it when it came back — so the only honest answer
was "it is not on this address any more, and we will learn where it is".

So the card gains a third verb, `Clear`, on each member row: `POST /conflicts/:id/clear-ip`
writes `ipAddress = null` with no pin and remembers the blanked address in `Asset.ipCleared`.
The conflict closes on the same settle step reassign uses (fewer than two current claims).

**Why not just null the address and walk away.** The offline device's stale lease is still in
the gate's tables, and the next discovery run would re-stage it and re-raise the card within a
cycle — the blank would last minutes. So `ipCleared` is a HOLD, enforced in the `db.ts`
override guard on the same row read the IP pin already pays for (`applyIpCleared`):

- a write staging a **different** address passes through and releases the hold in the same
  write — this is the "discovery found it somewhere new" case the verb exists for, audited as
  `asset.ip_cleared.filled`;
- a write re-staging the **blanked** address is dropped (address and `ipSource` both) while
  another network-present asset still records it — the stale lease cannot walk the device back
  onto the contested address;
- the same re-staging is let through, releasing the hold, once **nothing else** holds the
  address — the collision is gone, so the address is legitimately the device's again. A hold
  that never expired would strand a device whose old address became free.

The "is it still contested" read fires only when a write re-stages exactly the blanked address
on a held row, so at 2000 assets it costs nothing on the hot paths.

**Why not a pin to null.** `ipOverride` is "the operator says it is HERE", and discovery
disagreeing raises a conflict. A blank is the opposite statement — "the operator does not know
where it is" — and discovery reporting a new address is the answer, not a disagreement, so it
fills silently (with an Event) rather than raising anything.

**The asset form had to learn it too.** The edit form re-sends its IP field on every save, and
a blank field means "release the pin and re-project from sources" — which, for a blanked row,
re-projects the stale lease and undoes the Clear the first time anyone edits the notes. A
blank on a row that is already blank and held is therefore a no-op; typing an address on the
form or reassigning ends the hold.

### 40(k) — a decommissioned asset holds no address (2026-11-02)

**The incident.** An operator replaced a switch, decommissioned the old record, and got an IP
conflict between the active replacement and the retired switch. Clause (a) already keeps a
decommissioned row out of the duplicate-IP sweep, but every other surface that reads
`Asset.ipAddress` (IP lookup, the asset form's ip-check, the IPAM IP panel, search) still saw
the retired switch on the address, and a decommissioned record sitting on a live address is a
claim nobody should have to explain away.

**The decision.** Decommissioning releases the address. The write that moves a row to
`decommissioned` clears `ipAddress` and every pin on it (`ipOverride`, `ipBlankPinned`,
`ipCleared`, the rule-102 primary-address pin): a pin left behind would hand the address
straight back on the next discovery write. The address is not forgotten: it stays in
`AssetIpHistory`. The hook inserts the row when it is missing and otherwise leaves its
firstSeen / lastSeen / source alone, because the address was last *seen* when it was last
seen, not when someone retired the record. An `asset.ip_released` Event names the address
and the actor (`statusChangedBy`).

**Why in `db.ts`.** Most decommissions are sweeps (FMG roster, directory absence rule 70,
workload hosts) and they write through `updateMany`, alongside the PUT route, the conflict
verbs and the AD create path. The extension is the one seam all of them pass, the same reason
`clampMonitoredForStatus` lives there. Discovery may also keep listing a retired device, so a
later write that stages an address on a decommissioned row without changing the status is
dropped. A write that stages a status passes through, because that is a reactivation and the
device is back.

**Edges.** A re-save of an already-decommissioned row is not a transition: no second Event,
and an operator may still type an address onto a retired record deliberately. A row CREATED
decommissioned (an AD-disabled computer) is created without an address, and the staged
address goes into its history. IPv6 (`ipv6Address`, rule 128) is out of scope: the
primary-IPv6 job would re-pick it, and it has never raised this conflict. Migration
`20261102120000_decommissioned_assets_release_ip` applied the rule to rows decommissioned
before it, with the same history-first, event, then clear order.

**The release it broke (found 2026-12-11).** Giving a decommissioned managed switch's or AP's
reservations back (`releaseInfraReservationsForAssets`, since 2026-08) read the asset's
`ipAddress`, and four of its five callers run after the decommissioning write. From the day
(k) landed that address was already null, so every one of those releases quietly found
nothing; the 6-hourly orphan reconcile, which matched devices by `ipAddress` too, then saw a
retired switch's pushed row as "no device here" and, by design, left it. The fix reads the
address back from what (k) itself records — the `asset.ip_released` Event, else the newest
history row — rather than reordering five callers, because the next decommission path would
make the same mistake.

### Rule 40(l) — a retired FortiGate's interface addresses go with it

An operator saw decommissioned gates still shown as **Interface** in their networks.
Discovery writes an `interface_ip` row for every address configured on a gate's own
interfaces and has never released one: a gate is the authority on its own interfaces, and a
gate that leaves the roster is never read again. The release route refuses the row type
(it is device configuration), so nothing could clear them, and an address the replacement
device should take stayed claimed.

The row names its gate by `hostname`, which discovery sets to the same device name it stamps
into the gate's `fortinetTopology.deviceName` — the gate's own key, not a name a client typed
(rules 91, 102(b)). So the release keys on that, with the FortiOS hostname as the second
spelling. It acts only when every firewall answering to the name is decommissioned:

- **A live gate with the same name keeps the row.** A replacement chassis under the old name,
  or a second integration's gate, still owns it, and its next read is the authority.
- **No gate answering keeps the row.** That is the weak "no device here" signal the orphan
  reconcile also refuses to act on for anything it cannot cheaply undo; a deleted gate's rows
  are not released for that reason — 40(m) hands them to the operator instead.
- **No device I/O.** An interface address is never pushed, so the release is a status flip
  in Polaris with one Event per row. If the gate returns, discovery re-creates the rows.

Other reservations of a decommissioned asset are not released by this clause. When it shipped
that was deliberate: a server's or endpoint's DHCP reservation lives on a gate, and releasing it
would delete gate configuration on the strength of a status change. The operator reversed that
the same day, and 40(n) now releases them.

### Rule 40(m) — an Interface row nothing vouches for becomes the operator's

Same day, the operator: "if a gate is deleted or an interface removed, then change the
reservation to Active so that the user can release it. right now if status Interface is on
then the user cannot release the IP at ALL". 40(l) covered only a gate that was
decommissioned. A gate deleted outright, and an address taken off one of a live gate's
interfaces, both left an `interface_ip` row that discovery never wrote again and the release
route refused — an address nobody could free.

Releasing those rows automatically was rejected. "No firewall answers to this name" is also
what a renamed gate, a half-synced inventory or a filter change looks like, and an interface
read can come back short. So the row is not released but **unlocked**: it becomes an ordinary
`manual` row, which the IP panel shows as Active and the normal release route accepts, so a
person decides. It carries `createdBy = system:interface-orphaned` so that discovery can tell
it apart from a reservation an operator typed, and takes it back — `sourceType` restored, no
conflict card — the next time a gate reports the address. That makes every false positive
self-healing.

Two guards keep the signal honest:

- **Interface removed** is judged only for a gate whose interface table was actually read this
  run. The management address is added to `interfaceIps` even when that read failed, so a
  read is proved by at least one non-management entry. An IPv6 row is judged only when the
  gate reported some IPv6 this run, because IPv6 collection can be off.
- **Gate deleted** is skipped while the inventory holds no firewall at all, which is what a
  fresh restore or a broken read looks like, not a fleet of deleted gates.

A decommissioned gate still goes through 40(l): its rows are released, not unlocked. Changing
the integration's interface or DHCP filters can also turn rows Active, because the gate no
longer reports them. That is accepted: the rows return to Interface when the filter does.
Who may release an unlocked row follows the write scope (rule 141(e)). Its creator is a
system string, so a Read-Write user reaches it only through tags, and Full Read-Write reaches
all of them.

### Rule 40(n) — a decommissioned asset gives back its DHCP reservations

Asked whether decommissioning should also release a server's or workstation's DHCP
reservations, the operator answered on 2026-12-11: "yes, decommissiong an asset should release
its DHCP reservation". This reverses the line 40(l) drew. A decommissioned device holds no
address (40(k)), so a reservation on the gate that still binds its MAC to an address only keeps
that address from the device that replaces it.

The release goes through `releaseReservation`, the operator's own verb. The entry is deleted on
the gate (by the pinned ids, or by address when DHCP writeback is on), any lease is revoked,
and the address is detached from the asset (102(b)). Each row writes its own
`reservation.released` Event, and each call writes one `reservation.decommission.released`
summary that says why.

The reservation is matched by MAC, never by address or hostname (102(b)). That needs a guard
on each side:

- **Every asset listing the MAC must be decommissioned.** A MAC that a live asset also lists
  is that asset's reservation. This happens when a NIC moves into a new chassis, or a VM's
  MAC is reused.
- **Fortinet infrastructure is left out.** Switch, AP and gate rows belong to rule 23 and
  40(l), and to their own release path.
- **A row Polaris cannot remove from the gate is left alone.** That is a learned
  `dhcp_reservation`, or a `synced` row with no push ids, when writeback is off. Releasing it
  only in Polaris would let the next read re-create it, every pass. This also covers a row
  pushed by an integration that has since been deleted (rule 160 leaves those on the device).
  The operator removes these on the gate.

Leases are not released: they expire by themselves.

The immediate triggers are the three decommission paths that already released infra rows: the
operator's status change, the stale-asset job and an integration delete. Every other writer of
`decommissioned` (directory and workload sweeps, a maintenance window ending in decommission)
is covered by the 6-hourly `reconcileInfraReservations` backfill. A per-call cap of 100,
four at a time, keeps a sweep that retires a whole site from hitting its gates all at once.
Deleting an asset does not use this path. After the delete the MAC owner is gone, and the
reservation no longer names anybody.

---

<a id="rule-41"></a>

### Rule 40 — the invariant as stated in full until 2026-09-22
> Moved here verbatim from the invariants file on 2026-09-22, when the invariant layer was cut back to the contract alone; the short invariant now points here for the reasoning and the dated history. Nothing below was rewritten.

**Two assets on one address is a conflict; one asset on a stale address is not** — `Asset.ipAddress` carries no uniqueness constraint (two rows holding one address is the state discovery has to be able to REPRESENT in order to report it, unlike the IPAM half's per-subnet unique index — rule 3), so the duplicate is found by a sweep (`detectDuplicateIpAssets`, 10m) and reported as the `duplicate-ip` Conflict flavour + a `conflict.detected` Event, which is what the baseline "IP conflict detected" automation alerts on. Seven decisions carry it. (a) **Only network-present assets count** — status NOT in `UNMONITORABLE_STATUSES` (business rule 10), i.e. `active` + `maintenance`; a shelved, disabled or decommissioned row is not on the wire. (b) **A stale record is not a duplicate.** DHCP reuses addresses constantly and an Asset keeps the last address a writer staged until another write moves it, so a departed device's row sits on an address its successor legitimately holds — reporting those would bury the real ones. A member counts only while its claim is CURRENT: operator-owned (`ipOverride` equals the address, or `ipSource="manual"`) never expires, and a discovered one must have been re-asserted within `CLAIM_FRESH_DAYS` (7) — measured on the `(asset, ip)` `AssetIpHistory` row, which the `db.ts` extension bumps on EVERY write staging `ipAddress` (so it tracks cadence, not change), with `Asset.lastSeen` as the fallback for a row that predates the extension. The per-address timestamp is preferred over the asset's presence on purpose: a device that is up but whose recorded address nobody has re-asserted in months is a stale RECORD. (c) **It takes two DEVICES, not two rows** — members sharing one non-null MAC are one device recorded twice, which is a merge's problem (`mergeDuplicateHostnameAssets`), not an address conflict; a null MAC proves nothing, so each counts as its own device. (d) **One pending row per ADDRESS, never per pair** — a three-way collision is one card carrying every claimant in `proposedAssetFields.members[]`, and the row's `assetId` is the lowest-id member so a refresh can't churn the FK its cascade rides on. (e) **Accept is refused, because there is nothing to adopt — there are TWO verbs instead, one per real cause.** Two devices: `POST /conflicts/:id/reassign-ip`, a new address typed on ONE member, written with the asset form's own pin semantics (`ipAddress` + `ipOverride` + `ipSource="manual"` in one update, so the override guard defers and discovery converging on it later releases the pin by itself) — and it **refuses an address another network-present asset already holds**, which would move the duplicate rather than resolve it. One device recorded twice: `POST /conflicts/:id/merge` with `{ survivorAssetId, absorbAssetIds }`, which absorbs the named members into the survivor through `assetMergeService.mergeAssets` — the same engine the asset page's Merge modal uses, so provenance/MACs/IP history/dependency edges/monitoring carry identically — accepting **no field winners** (blank-fill is what every automatic absorb uses; per-field control lives on the asset's Sources tab) and re-pointing `Conflict.assetId` at the survivor BEFORE the first merge, since deleting an absorbed asset cascades to conflicts pointing at it. Reject means dismiss, and the rejected row is the dedup marker: the SAME member set never re-raises, a changed one does. (f) **A duplicate that resolves itself closes itself**, as `rejected` by `system:auto-resolved` — nothing may leave a resolved collision sitting in the queue; that same path is what retires a conflict whose members stop qualifying, so narrowing (g) needs no migration. (g) **One claimant has to be equipment somebody ADDRESSED on purpose** — `CONFLICT_ELIGIBLE_ASSET_TYPES` (`switch` / `access_point` / `firewall` / `server`, the last covering vCenter VMs, which are typed `server`). Two endpoints trading a pool address is DHCP working, not a fault; an endpoint sitting on an access point's address is an outage. So ONE qualifying member raises the group and every other claimant still rides the card (the endpoint is what took the address, and the operator usually resolves it by moving the endpoint). Eligibility is tested on the CURRENT claims, so a departed switch's leftover record can't license a conflict between two live laptops. It is a constant, not a Setting — a claim about which equipment has deliberate addressing rather than a per-install preference — and `hypervisor` (an ESXi host) and `router` are deliberately outside it pending a call on whether they belong. (h) **OR the ADDRESS was assigned on purpose and the claimants came from different integrations** — the cross-source clause, a second, independent way past (g)'s bar, because (g) asks whether the DEVICE has deliberate addressing and this asks whether the ADDRESS does. Both halves are required. `groupHasDisjointSources`: two claimants whose `AssetSource.sourceKind` sets share NOTHING (the AD/Entra/Intune row carries `{ad, entra, intune}`, the FortiGate row carries `{fortigate-endpoint}`, and nothing cross-linked them) — a shared kind means one integration reported both rows, which is that integration's identity resolution to fix, and a member with NO source rows abstains rather than qualifying, since unknown provenance is not evidence that two integrations disagree. `addressIsDeliberate`: an active `Reservation` on the CONTAINING subnet (through `buildIpContexts`, so a reservation in an unrelated overlapping block cannot license anything) where `vipInfo` is non-null, `dhcpBinding = "reservation"`, or `sourceType` ∈ `DELIBERATE_RESERVATION_SOURCE_TYPES` (`manual` / `dhcp_reservation` / `interface_ip` / `vip`). **All three columns are read because rule 23 makes them three separate facts** — discovery Phase 3c stamps `vipInfo` on a row still labelled `dhcp_lease`, and Phase 5 writes `dhcpBinding` without ever flipping `sourceType`, so `sourceType` alone is wrong in both directions. A plain `dhcp_lease` is deliberately NOT deliberate: on a leased address two genuinely different devices may hold it days apart inside `CLAIM_FRESH_DAYS`, and reporting those would bury the real ones — the same reasoning that gave (g) its list. What (h) reports is overwhelmingly ONE device recorded twice, so the card leads with the merge rather than with renumbering. `DuplicateIpGroup.qualifiedBy` (`"asset-type"` | `"cross-source"`) records which clause admitted the group and rides onto `proposedAssetFields.qualifiedBy`; (g) is tested first and keeps the label when both apply, and a conflict raised before this clause shipped carries no value, which the card reads as `"asset-type"`. The inputs are resolved once per pass by `loadCrossSourceContext`, which EVERY caller of `groupCurrentClaims` that can raise or close must pass — omitting it on the single-address refresh path would auto-close the conflict the scan had just raised, every tick. (i) **OR an operator TYPED the address** (2026-09-22) — a third way past (g)'s bar: (g) asks whether the DEVICE has deliberate addressing, (h) whether the ADDRESS does, and this asks whether a PERSON did the addressing. A claim that is operator-owned (`claimIsOperatorOwned` — `ipSource="manual"` or a pin equal to the address) is an address somebody chose exactly as a reservation chooses one, so two workstations one of which was hand-addressed is a collision worth a card. Narrowest and newest: it takes the `qualifiedBy` label (`"operator-addressed"`) only when neither older clause applies, and the scan's SQL prefilter admits it as a third `bool_or` superset. It is what makes the WRITE-TIME check mean anything, because without it the sweep would auto-close the card a save had just raised. **The sweep is no longer the only trigger.** The two operator writes that put a device on an address — `POST /assets` and a `PUT /assets/:id` that CHANGES `ipAddress` — run the same reconcile SCOPED to the addresses they touched (`reconcileDuplicateIpForAddresses`: the new address, and on a move the old one too, so a collision the move just ended closes now rather than in ten minutes) and return the card as `ipConflict`; a `POST /assets/:id/merge` re-evaluates the survivor's address fire-and-forget. Scoping is what keeps this honest — a scoped pass neither reads nor closes pending conflicts on addresses it did not look at. Imports are deliberately NOT triggers: `POST /assets/import` writes no address and `/import-pdf` creates assets as `storage`, which (a) excludes. **Before the write, the form asks** (`GET /assets/ip-check`): `checkIpForIncomingClaim` SIMULATES the incoming claim as a synthetic operator-owned row grouped with the real claims through the SAME `groupCurrentClaims`, so what the dialog warns about is exactly what the save raises; a failed check never blocks a save (the sweep is the backstop). The dialog offers "save & submit for conflict review" to everyone and "save & review merge" only when the server says `canMerge`, computed as `assets:fullwrite`. **Merging takes `assets:fullwrite`** — it is editing one asset AND deleting another, the destructive tier the key already uses for agent deploy — on `POST /assets/:id/merge`, the conflict verb's chained check and the merge modal alike, read off the matrix rather than a role name (until this the UI opened it admin-only while the API accepted any `assets:write`); the reassign verb stays `write` because it deletes nothing.


## Rule 41 — A subnet dies with its FortiGate; the chassis, not the name, says which gate that is

**The invariant.** A discovered `Subnet` records the SERIAL of the chassis serving it (`Subnet.fortigateSerial`), tri-state: NULL is unknown and constrains nothing, a value is the chassis that last served it. Each run compares it against the reporting device's whole cluster serial set (`utils/chassisIdentity.ts:classifyChassis`) — absent-stored LEARNS, unreadable-discovered is UNKNOWN and never "different", a member of the same HA cluster is the SAME gate, and anything else raises the `chassis-replaced` Conflict. And a retired subnet MOVES to `ArchivedSubnet` / `ArchivedReservation` rather than sitting in `subnets` as `deprecated`, because a retired row still occupies `@@unique([blockId, cidr])`.

### What went wrong

An operator replaced a FortiGate with a different model, keeping the IP addressing. The old gate was decommissioned and its subnets went `deprecated`. The new gate's subnets never appeared in IPAM — and never would have, on any future run.

Two independent defects, and it took both to make the state permanent.

**The CIDR was unrecordable.** Discovery's Phase 1 builds `subnetByCidr` from NON-deprecated rows only, so the new gate's `10.x.0.0/24` found no match and fell through to the create path. `createSubnetRowChecked`'s committed-state overlap re-read counts EVERY row in the block, deprecated included, so it threw 409 and the subnet landed in `skipped`. Invisible to the update path, blocking to the create path — every run, forever, with the tell being a self-overlap message no one reads:

    Skipped subnet 10.x.0.0/24: Subnet 10.x.0.0/24 overlaps with existing subnet 10.x.0.0/24

It was never only the network, either. `findSubnetForIp` also skips deprecated rows, so every DHCP lease, DHCP reservation, VIP and interface IP the new gate reported inside that space was dropped with it.

**Phase 2 was deprecating live subnets.** Phase 1 re-points a matched subnet's `fortigateDevice` in a batched DB update but never mirrored the change onto the in-memory row; Phase 2 decides staleness by filtering that same in-memory array against the roster. So a subnet Phase 1 had just re-pointed at a renamed or replaced gate still carried the OLD name in memory, wasn't in the roster, and was deprecated by Phase 2 **in the same run that had just re-pointed it** — after which defect one made the state permanent. A plain gate rename was enough to trigger it. Phase 2a, the stale-FIREWALL sweep, had long since learned this class of lesson (`haStandbyOfUnreadCluster` — "absence of evidence is not evidence of absence"); the subnet sweep never got the same care.

### Why serial, not name

Both defects trace to one ambiguity: `fortigateDevice` is a NAME, and a name cannot distinguish a rename from a replacement. Those need opposite handling — a rename should re-point silently, a replacement must be reported — and the code had no way to tell them apart, so it did the wrong thing for both.

The name-only model also left a THIRD case entirely silent, and it is the common one. An RMA or warranty swap normally reuses the device name. Then the CIDR matches, the name matches the roster, Phase 2 leaves it alone, and the new chassis **silently inherits every reservation row of the old one** — including rows marked `pushStatus: "synced"` whose `pushedScopeId` / `pushedEntryId` address a DHCP entry inside a scope on a box that no longer exists. Nothing looks wrong, which makes it worse than the failure that started this.

Serial is chassis identity and is never renamed. The stale-firewall sweep already matched firewalls by serial first and hostname second; subnets simply never got the same treatment.

### The four decisions

**(a) Tri-state, in both directions.** A NULL stored serial means unknown and LEARNS on first sight — which is why the migration deliberately backfills nothing: every pre-existing row converges on its own, and a backfill could only have guessed chassis identity from a name. Symmetrically, an unreadable serial THIS run is unknown and applies no constraint. That second half is load-bearing: mapping it to "different" would let one failed CMDB read declare every subnet on the fleet replaced. The same discipline `AssetDependencyParent.managedSwitchSerials` uses.

**(b) The comparison is against a SET, per device.** A cluster has several chassis and FMG's device record flips its top-level `sn` to whichever member is active, so comparing against a single stored value would report a replacement on every failover — the largest false-positive risk in the feature. The test is membership in the reporting device's own chassis set (its serial plus every `ha_slave[]` member). Per DEVICE and not fleet-wide, because an old chassis re-registered in FMG under a different device entry — a gate repurposed to another site — genuinely IS a replacement for this subnet, and a fleet-wide set would call it unchanged.

**(c) Raising is additive; nothing is destroyed on an automatic detection.** The old chassis's subnet and reservations are COPIED into the archive and the live rows are left exactly as they are. No release, no re-push, no delete. The worst a false positive can cost is one conflict card and one archive row. Raising also deliberately does NOT re-point the stored serial: while the conflict is pending, `Subnet.fortigateSerial` still names the chassis Polaris last agreed served the space, which keeps the detection derivable from the subnet row itself rather than dependent on the conflict row surviving. Accepting is what moves it. Dedup is keyed on the (old, new) serial PAIR rather than the subnet, so a rejected row suppresses exactly that transition while a box swapped a second time raises again.

**(d) An archive, not a status — and it locks by construction.** Freeing the CIDR is the first reason: moving the row out of `subnets` is the only thing that releases the unique index, and no partial index was needed once the row simply left. The second reason is that a retired reservation is then unreachable BY CONSTRUCTION. There are ~50 `prisma.reservation.*` write sites across a dozen files; a "locked" status would need a guard at each one and a promise that no future writer forgets. An archived row is not in `reservations` at all. Compare `assertNotDeviceOwned`, which has to sit at the route layer precisely because discovery still writes the VIP rows it protects — here nothing legitimately writes a retired subnet, so the stronger mechanism is available and is the one used.

Three consequences of that choice, each deliberate. The archive carries **no foreign keys** out to `ip_blocks` or `integrations`: `Subnet.block` is `onDelete: Cascade`, so an FK would let deleting a block erase the archive — the exact opposite of what it is for. Block and integration identity are denormalized instead, the `DirectoryContactSource.integrationId` reasoning. The device-side push **pointers are not copied**, only push state: `pushedScopeId` / `pushedEntryId` / `pushedToId` address an entry inside a scope on a chassis that no longer exists, and carrying them forward would let a future restore or unpush aim a delete at whatever now occupies those ids on a different box — a loaded gun in a table whose purpose is review. And it is **not a retention entity**; nothing prunes it, because subnets number in the thousands at most and the point is posterity.

Archiving is also deliberately exempt from rule 4's active-reservation deletion protection. That protection exists to stop accidental DESTRUCTION; this preserves everything it moves.

### Retiring the dead row is discovery's job, not an API call

The first cut of this rule shipped the archive as an operator action and left it there. That was wrong, and it showed up immediately: an install that had already had a gate replaced ran a discovery on the fixed build and got **the same skipped-subnet event as before**.

The reason is where the chassis comparison sits. It lives inside Phase 1's `if (existing)` branch, and `existing` comes from `subnetByCidr` — which excludes deprecated rows. For a subnet that was ALREADY deprecated, which is every subnet on an install whose gate was swapped before the feature existed, the comparison never ran at all: the lookup missed, the create path was reached, and the committed-state overlap check refused it on the dead row. `classifyDeprecatedSupersede` being correct did not matter, because nothing called it. The only remedy was `POST /subnets/:id/archive`, an endpoint with no button behind it.

So Phase 1's create path now consults a second index of the deprecated rows (`deprecatedByBlockCidr`, keyed exactly as `@@unique([blockId, cidr])` is) and retires one in place when a live gate re-reports its range.

**It only fires when a DIFFERENT gate is serving that space**, because two very different situations reach this point:

- the subnet died with its gate and another box now serves the range — retire the dead row so the new one can be recorded. This is the case the rule exists for.
- an operator deliberately deprecated a subnet its gate STILL serves, to stop allocating from it. Discovery re-reports it every cycle, and archiving there would silently undo that decision and hand the range back as active.

Serial decides it where both sides have one; the device NAME is the fallback for rows predating the serial column, which is exactly the population that needs this. When the name matches and there is no stored serial the two cases are genuinely indistinguishable, and the answer is to KEEP — a wrongly-kept row is a skipped subnet somebody can archive by hand, while a wrongly-archived one silently reactivates a range somebody retired on purpose.

The skip that remains now **names the fix** (`a deprecated network still holds this range — archive it to free the address space`) instead of the bare `Subnet X overlaps with existing subnet X`. That self-overlap message was true, useless, and the reason this went unnoticed for a whole release.

Matching is **exact-CIDR only**. A deprecated `/23` partially overlapping a new `/24` is a different judgement — it is not the same address space coming back — so it still falls through to `createSubnetRowChecked` and is reported as the genuine overlap it is.

Ordering matters and is load-bearing: the excluded-address check (business rule 42) runs BEFORE this, so a CIDR an operator has declared out of scope never reaches the archiving path.

### What rule 23 keeps

A decommissioned managed device still gives its address back. The release happens while the subnet is live, exactly as before — archiving is a later, separate act, and it snapshots whatever state the reservations are in at that moment. Rule 23 is unchanged.

### The diff

`GET /conflicts/:id/chassis-diff` compares the archived old chassis against the live subnet, per address: `only-old` / `only-new` / `differs` / `same`. It is computed ON READ rather than snapshotted into the conflict row, because discovery syncs subnets in Phase 1 and reservations in Phases 3–5 — a payload built at detection time would compare the old chassis against itself — and reading it live also means the card can never show a diff that has since gone stale.

### Migration: the explicit act that writes

Raising archives a copy and stops. Carrying chosen addresses forward onto the new chassis is `migrateArchivedReservations` (`POST /conflicts/:id/migrate-reservations`), and five decisions shape it.

**Only two source types are migratable.** Migration answers "the new box does not know about an assignment somebody MADE", which is exactly `manual` (an operator reserved it) and `dhcp_reservation` (a MAC→IP binding configured on the old gate). Everything else is refused with a reason of its own, and the reasons are not interchangeable: `vip` / `interface_ip` are **device-owned** (read-only in Polaris everywhere else, and the new gate's own config states them — carrying one forward would write Polaris's memory of a dead box over a live device's truth); `dhcp_lease` / `dns_resolved` are **observed**, not assigned (a lease is a sighting of a client that may not even be there, and turning one into a reservation would invent an assignment nobody made); and `fortiswitch` / `fortinap` / `fortimanager` / `fortigate` are **device-managed** infrastructure whose devices are still on the wire, so the new gate re-discovers them within a cycle and migrating at best does nothing and at worst fights rule 23's give-the-address-back lifecycle. Refused lines are still SHOWN on the card — hiding one would leave an operator wondering where an address they remember went.

**A colliding line is UPDATED, not inserted.** An `only-old` address is created; a `same` or `differs` address already has a live row, so the migration overwrites that row in place. This is what "overwrite from the old subnet to the new one" has to mean anyway, and it is also what `@@unique([subnetId, ipAddress, status])` requires — an insert would violate it.

**Every migrated row lands `manual` with `dhcpBinding: null`**, whatever the archived row was, and the two reasons agree. Only a `manual` row is pushable at all (`pushReservations` pushes manual rows, and discovery flips one to `dhcp_reservation` when it later sees it on the device), so landing as `dhcp_reservation` would produce a row claiming the gate serves an address the gate has never heard of. And with push disabled the claim is Polaris's alone, which is precisely what `manual` + `dhcpBinding: null` states under rule 23's split — sourceType is who owns it, dhcpBinding is how the gate hands it out, and no gate is handing this out.

**The push is QUEUED, never inline.** Where the integration's DHCP push is on, the row is written `pushStatus: "pending"` with `pushQueuedAt` and `retryQueuedReservationPushes` drains it. A freshly-installed gate is exactly the device most likely to be unreachable for a few minutes, and an operator's migrate must not fail on that. The old chassis's push POINTERS are never carried — they aren't even archived — so a migrated row starts with `pushedScopeId` / `pushedEntryId` / `pushedToId` null and earns its own.

**Migrating does not close the conflict.** An operator may migrate a few lines, look again, and migrate more, so the diff has to stay reachable; adopting the chassis is the separate act that closes it (`adopt: true` on the same call does both in one round trip). The route carries a CHAINED gate — `discoveryConflicts:write` AND `reservations:write`, the `/reassign-ip` precedent — because resolving a queue entry and creating reservations are separable grants and this needs both.

One Event per batch (`subnet.chassis.reservations_migrated`, the `subnet.bulk-allocated` convention) rather than one per row, but it names every address migrated and every one skipped, so the audit trail stays specific.

### 41(a) — one swap, one decision (2026-10-06)

The first real swap through the feature: an operator replaced a FortiGate and
did FortiManager's serial swap, which keeps the device name. Polaris raised a
`chassis-replaced` card for each of the gate's networks — about ten, every one
saying "A was replaced by B" — and each needed its own adopt and, where
reservations mattered, its own copy. Then the old gate's asset had to be
decommissioned by hand.

The second half was a contradiction in the code, not a design gap. The Phase 3b
firewall fan-out's serial-mismatch guard said, in its comment, "an RMA'd chassis
keeping the old hostname is new hardware — Phase 2a retires the old asset by
serial", and refused to bind the new serial to the old row. Phase 2a did not.
Its match order was serial, then hostname, and the hostname fallback was an
unconditional keep — so the old row, whose serial had left the roster but whose
name had not, matched by name forever. A name cannot tell a rename from a
replacement; this rule's first sentence, applied to the asset instead of the
subnet.

The fix keeps the name fallback for what it was written for — a legacy row with
no serial — and for a gate nobody read this run (the tri-state of
`classifyChassis`: an unread gate is unknown, never different). Only when the
gate under that name WAS read, and its chassis set (the same per-device set
Phase 1 uses) does not hold the row's serial, is the row `replaced`. HA cannot
reach that branch: a failover leaves the old serial on the fleet roster, which
the first check already accepts.

A replaced gate must NOT cascade. The cascade finds a retired gate's switches
and APs by `fortinetTopology.controllerFortigate` — a NAME — and after a
same-name swap that name belongs to the new chassis. Cascading on it would
decommission every switch and AP the new gate manages.

The cards: the per-subnet rows stay, because two things on them really are per
subnet — the reservation diff, and the dismissal marker that suppresses exactly
that transition. What moves is the decision. The Events page folds pending rows
sharing an (old, new) pair into one card; the bulk verbs act on every pending
row of the pair; the nav badge counts the pair once.

Adopting can also merge the old gate's asset into the new one (ticked by
default, and gated on `assets:fullwrite` like every merge). The site keeps one
record — notes, location, monitoring settings, dependency children — instead of
a decommissioned twin. Two things the merge carries are wrong for new hardware
and are removed straight after it: the dead serial's `fortigate-firewall`
source, which would otherwise feed the projection a serial no box carries, and
the MAC rows from the old box. Monitoring history is not carried (the merge
engine never carries samples). Rejected alternative: merging automatically in
Phase 2a. Whether the new box is the same SITE as the old one is the operator's
call — a chassis re-registered under the same name at another site is possible
— so the sweep only retires, and the merge waits for the card.

### 41(b) — a renamed gate still answers for what it left behind (2026-10-26)

An operator moved a FortiGate to a new site and renamed it in FortiManager. The
switches and APs that went with it were re-stamped with the new
`controllerFortigate` on the next run. The ones that stayed at the old site, now
removed from the gate's config, kept the OLD name, and stayed `active` through
every later discovery.

Phase 2b judged a child only when its stamped controller NAME was in the run's
inventoried set. After the rename that set held only the new name, so the
stranded children were skipped as "controller unreachable, no fresh answer",
forever. Phase 2a's cascade did not help: the gate never left the roster (its
serial was still there), so nothing was decommissioned to cascade from. It is
the same mistake rule 41 corrects for subnets, a name standing in for a chassis.

The fix resolves the controller through `controllerSerial` first (stamped since
2026-08) against the serials of the gates processed this run, mapped to each
gate's CURRENT name, and judges the child there. The Event names the old name.
For a child stamped before 2026-08 (name only), or one whose gate was removed
outright, the sweep now asks whether the controller exists in the roster under
either identity. If it exists under neither, the child is an orphan and is
decommissioned with `reason: "controller-not-in-roster"`.

Two guards keep this from over-reaching:
- **Only on a run that read the whole roster** (Phase 2a's gate, never
  `finalize-scoped`). A scoped run's roster is one device, and would make the
  whole fleet look orphaned.
- **An orphan is spared by evidence from ANY gate** (`isSightedAnywhere`): live
  status, or another controller's CMDB roster. This is deliberately wider than
  `isVouchedManagedDevice`'s per-controller scope, because the orphan's own
  controller no longer exists to vouch for it. If another gate holds the device,
  that gate re-stamps it when it reports it. Rejected alternative: keeping the
  per-controller CMDB scope for orphans. It would decommission a device that is
  configured on its new gate but offline at the moment of the run.

Not changed: the Phase 2a cascade still matches the retired gate's hostname.
Where FortiManager's name differs from the hostname, the cascade misses, and
the orphan clause catches the child in the same run, except where a gate still
reports it.

---

<a id="rule-42"></a>

### Rule 41 — the invariant as stated in full until 2026-09-22
> Moved here verbatim from the invariants file on 2026-09-22, when the invariant layer was cut back to the contract alone; the short invariant now points here for the reasoning and the dated history. Nothing below was rewritten.

**A subnet dies with its FortiGate, and the chassis — not the name — says which gate that is** — a discovered `Subnet` records the SERIAL of the gate serving it (`Subnet.fortigateSerial`) alongside `fortigateDevice`'s name, because a name cannot tell a RENAME from a REPLACEMENT and those need opposite handling. **Tri-state in both directions** (`utils/chassisIdentity.ts:classifyChassis`): a NULL stored serial is unknown and LEARNS on first sight (so the migration backfills nothing — every existing row converges on its own), and an unreadable serial THIS run is unknown and applies no constraint, never "different", or one failed CMDB read would declare the whole fleet replaced. **The comparison is against a SET, per device** — the reporting gate's own serial plus every `ha_slave[]` member — because FMG flips a cluster's top-level `sn` to whichever member is active and comparing against one value would report a replacement on every failover; per DEVICE and not fleet-wide, since a chassis re-registered under another FMG device entry is genuinely a replacement for THIS subnet. Anything outside that set raises the `chassis-replaced` Conflict (`subnetChassisConflictService`, the first `entityType="subnet"` variant), which is **additive**: the old chassis's subnet + reservations are COPIED to the archive, nothing is released, re-pushed or deleted, and the stored serial is deliberately NOT re-pointed while the conflict is pending (the pending row IS the unresolved state; accepting moves it). Dedup is keyed on the (old, new) serial PAIR, so a rejected row suppresses exactly that transition while a second swap raises anew. This closes a case that was previously SILENT: a same-name RMA swap matched by CIDR, matched the roster, and let the new chassis inherit every reservation row of the old one, `pushStatus: "synced"` and dead device-side pointers included. **Discovery RETIRES a dead row itself**: Phase 1's create path consults a second index of the deprecated rows (`deprecatedByBlockCidr`, keyed exactly as the unique index is) and archives one when a live gate re-reports its range — but ONLY when a DIFFERENT gate is serving it (`classifyDeprecatedSupersede`), since an operator who deprecated a subnet its own gate still serves would otherwise have that decision silently undone. Serial decides where both sides have one; the device NAME is the fallback for rows predating the column, and a matching name with no stored serial is genuinely ambiguous and KEPT (a wrongly-kept row is a skipped subnet someone can archive by hand; a wrongly-archived one reactivates a retired range). Exact-CIDR only — a deprecated /23 partially overlapping a new /24 is a different judgement and is still reported as a real overlap. The remaining skip NAMES the fix rather than emitting the old self-overlap message, and the rule 42 excluded-address check runs BEFORE it so an out-of-scope CIDR never reaches archiving. This was the feature's blind spot on release: the chassis comparison sits inside the `if (existing)` branch and `existing` excludes deprecated rows, so on an install whose gate was already swapped it never ran at all and the operator saw the identical skipped-subnet event on the fixed build. **And a retired subnet MOVES to `ArchivedSubnet` / `ArchivedReservation` rather than going `deprecated`** — a deprecated row still holds `@@unique([blockId, cidr])` while being invisible to discovery's lookup index, so its CIDR became unrecordable rather than reusable (every run skipped it with a self-overlap message, and `findSubnetForIp` dropped every lease, DHCP reservation, VIP and interface IP inside it too); moving the row out is the only thing that frees the index, and it makes the retired rows **locked by construction** rather than by a guard at each of ~50 reservation write sites. Archiving is deliberately exempt from rule 4's active-reservation protection (that guards against destruction; this preserves). Rule 23 is unchanged — a decommissioned managed device still gives its address back, while the subnet is live. A second, independent defect fixed in the same change: Phase 1 re-pointed a matched subnet's `fortigateDevice` in the DB but never mirrored it onto the in-memory row Phase 2 filters, so a subnet re-pointed at a renamed or replaced gate was deprecated by Phase 2 **in the same run** — a plain gate rename was enough.


## Rule 42 — Some address space is not one network, and the way to say so is to exclude it

**The invariant.** A `SubnetExclusion` is a CIDR the operator has declared out of scope for the networks list. It is **global, not per block**; its `cidr` is its **identity**, normalized on write and **frozen after create** (the PUT takes `name` / `notes` only); it is **IPv4-only**; and it **covers itself and anything narrower, in that direction only**. Nothing may record excluded space and nothing may raise a conflict about it: `createSubnetRowChecked` — the one seam every subnet-creating path passes through — refuses it 409, the two allocators fold excluded ranges into their taken-space list so auto-allocate STEPS OVER them rather than failing on them, and discovery skips a covered scope WHOLE in Phase 1 (no create, no update, no chassis comparison) and exempts the row from the Phase 2 stale sweep. **Adding an exclusion destroys nothing** — networks already in the list that it covers are reported back (`matchCount` / `matches`) and left in place. Managed on IPAM → Networks → **Exclusions**, gated `subnets:read` to look and `subnets:fullwrite` to change.

### What went wrong

Polaris models a subnet as ONE row per CIDR — `@@unique([blockId, cidr])`, which is exactly right for address space an operator allocates and carves. But a large fleet has address space that is the *same at every site*: a management VLAN, an out-of-band range, the fixed subnet a vendor appliance ships with. Every site's FortiGate reports it as its own DHCP scope, so discovery arrives with the same CIDR from forty different gates.

Before rule 41 that was noise. The first site discovered created the row, every other site's copy matched by CIDR and fell into the update branch, and the row's `fortigateDevice` was re-stamped to whichever gate happened to be processed last — a subnet whose "Sources" column named an arbitrary site, and which therefore inherited an arbitrary site's `region:` tag through `mapRegionService`. Wrong, but quiet.

Rule 41 made it loud. The row now carries the serving chassis's SERIAL, and a serial that is neither the stored one nor a member of the reporting device's HA cluster is by definition a replacement. Forty sites means forty serials for one row, so:

- every discovery run reads `replaced` on the shared subnet — correctly, by the rule's own definition;
- each one archives a snapshot of the subnet plus its reservations (`snapshotSubnet`), so the archive fills with copies of a subnet nobody retired;
- each one raises a `chassis-replaced` Conflict, and because dedup is keyed on the (old, new) serial PAIR, a fleet cycling through forty gates raises a *different* pair each run — the dedup marker never matches, so the queue grows one card per run per site;
- and the card describes a chassis swap that never happened, which is the worst kind of alert: it is not a false positive in the mechanism, it is the mechanism working correctly on data that was never one subnet to begin with.

Rule 41 is not wrong. The premise it rests on — that a subnet row corresponds to one piece of address space served by one chassis — is simply not true of a subnet several sites serve identically, and no amount of chassis-identity logic can fix a row that should never have existed.

### Why an exclusion rather than a smarter conflict

Three alternatives were available and each is worse.

**Make the subnet key (blockId, cidr, gate).** This is the "model it properly" answer, and it is a schema change reaching every reservation, every push pointer, `findSubnetForIp`, the IP panel, utilization, region tags and rule 41 itself — to represent something the operator does not want represented at all. Nobody is asking to see forty copies of a management VLAN in the networks list. They are asking not to see it.

**Suppress the conflict when the CIDR looks shared.** Any heuristic here ("more than N gates report it") decides on Polaris' guess rather than the operator's statement, and it stays wrong for the case that matters: a genuinely shared /24 that TWO sites serve looks exactly like an RMA swap. The distinction is not in the data — it is in what the operator intends, so it has to be stated.

**Let the operator delete the row.** Deleting solves nothing, because the next discovery run recreates it. There was no way to say "and stay gone".

An exclusion is the operator's statement, and it is the smallest one that works: this CIDR is not one network, so do not try to record it.

### The decisions that carry it

**Global, not per block.** The entire reason a CIDR needs excluding is that several sites serve it; scoping the exclusion to one block would let the same CIDR be recorded through another block and reproduce the problem one level up.

**Containment is one-directional.** An exclusion covers itself and everything inside it, so excluding a /16 excludes the /24s within it — which is how an operator excludes a whole management range in one row. It deliberately does NOT cover a WIDER discovered CIDR: excluding one /24 must never silently swallow a /8 someone discovers, because that would remove far more address space from the list than the operator named, and it would do it invisibly. When several exclusions cover the same CIDR the MOST SPECIFIC one is reported, so the refusal names the row an operator would actually delete to let the subnet through.

**Excluded space is TAKEN space to an allocator, not a refusal.** `allocateNextSubnet`, `bulkAllocate` and `previewBulkAllocate` append the overlapping exclusions to the same list of taken CIDRs they already hand `findNextAvailableSubnet` / `packIntoAnchor`. A caller asking for "any free /24" gets the next one that is genuinely free; a 409 naming an exclusion would turn a policy into an obstacle the operator has to notice and route around by hand. The preview builds that list identically to the write, or it would show a plan the write then rejects — the same trap the two paths already share for sibling overlap.

**One enforcement seam for creation.** The check lives inside `createSubnetRowChecked` for exactly the reason the overlap re-read does: manual create, auto-allocate, bulk allocate and the discovery create all pass through it, so one check covers every path and a future path inherits it for free. Its `opts.exclusions` parameter exists so a caller that already loaded the set — discovery, once per run, in the same `Promise.all` as its other prologue reads — pays no round trip per created subnet. The scale reasoning is the usual one: at 100 assets nobody notices, at 2000 a per-row read inside a discovery phase is a phase that got slower for no reason.

**Discovery skips the entry WHOLE, and where that skip sits is the point.** It is placed ABOVE the existing-row branch, not just before the create, because the conflict this feature exists to prevent is raised by the UPDATE side. Skipping only creation would have left every site still re-stamping the shared row and still tripping the chassis check. Phase 2 exempts covered rows for a second-order reason: with Phase 1 no longer re-stamping them their `fortigateDevice` is frozen at whichever site claimed the row first, so the moment that ONE gate leaves the roster the stale sweep would deprecate a subnet the operator told discovery to leave alone — and `deprecated` is precisely the state rule 41 exists to keep subnets out of.

**Adding an exclusion never destroys anything.** A network already in the list that the exclusion covers is reported on the response (`matchCount`, plus up to twenty named `matches`) and left exactly where it is; the create Event says so too. An exclusion is a statement about what gets recorded from now on, not a delete. Retiring the row that is already there stays the operator's explicit `POST /subnets/:id/archive`, which is the verb that actually preserves its reservations — having a config write silently archive or delete address-space records as a side effect is how an operator loses data to a checkbox. The count is reported rather than hidden for the same reason the Network Discovery preview reports how many targets inventory already carries: "nothing happened" and "something happened that I did not tell you about" must not look alike.

**The CIDR is frozen; only the name moves.** Re-pointing an exclusion at different address space in place would un-exclude what the operator excluded and exclude something they never named, in one edit, with no trace beyond an audit line — so changing the range is a delete plus an add, two acts that each say what they do. The name is editable because a typo in a label is not a change in policy. The route schema carries no `cidr` at all, so this is a property of the API and not just of the dialog.

**IPv4 only, refused at the door.** The containment math is `netmask`-backed like everything in `utils/cidr.ts`, and the address space this exists for — site management VLANs published by FortiGate DHCP — is v4. Storing a v6 exclusion that could never match anything would look like it worked, which is worse than a 400 that says it is not supported.

### What it does not do

It does not hide an excluded CIDR from anything except the networks list and discovery's writers. An asset addressed inside excluded space is still an asset, `dns_resolved` reservations still cannot be created there (there is no subnet to hold them, which is the same answer as before), and `findSubnetForIp` simply finds nothing — leases, DHCP reservations, VIPs and interface IPs inside an excluded range are not recorded, which is the intended consequence of the range not being a network in Polaris.

It is also not a retention entity, not per-integration, and carries no FK to anything: an exclusion outlives the integration, block and gate that made it necessary.

---

<a id="rule-43"></a>

### Rule 42 — the invariant as stated in full until 2026-09-22
> Moved here verbatim from the invariants file on 2026-09-22, when the invariant layer was cut back to the contract alone; the short invariant now points here for the reasoning and the dated history. Nothing below was rewritten.

**Some address space is not one network, and the way to say so is to exclude it** — a `SubnetExclusion` is a CIDR the operator has declared out of scope for the networks list, managed on IPAM → Networks → **Exclusions**. It exists because a Polaris subnet is ONE row per CIDR while some address space is the SAME at every site (a management VLAN, an out-of-band range, an appliance's fixed subnet): the first site discovered claims the row, every other site collides with it, and since rule 41 that collision is a CONFLICT rather than noise — each site's gate answers with its own serial, so the shared row reads `replaced` on every run and raises a `chassis-replaced` card about a box nobody swapped, with a fresh (old, new) pair each time so dedup never catches it. **Global, not per block** (the CIDR needs excluding precisely because several sites serve it; a per-block exclusion would let it in through another block). **`cidr` is the IDENTITY** — normalized on write and FROZEN after create (the PUT and its Zod schema take `name`/`notes` only), because re-pointing an exclusion in place would un-exclude what the operator excluded and exclude what they never named, in one edit; changing the range is a delete plus an add. **Containment is ONE-directional**: an exclusion covers itself and anything narrower (so a /16 excludes the /24s in it) and deliberately NOT a wider discovered CIDR, or excluding one /24 would silently swallow a /8; the MOST SPECIFIC match is reported so a refusal names the row to delete. **One enforcement seam for creation** — `createSubnetRowChecked`, for the same reason rule 20a's overlap lock lives there: manual create, auto-allocate, bulk allocate and the discovery create all pass through it, and `opts.exclusions` lets a caller that already loaded the set (discovery, once per run) pay no read per row. **The ALLOCATORS treat excluded ranges as taken space, never as a refusal** — folded into the list handed to `findNextAvailableSubnet` / `packIntoAnchor`, so "any free /N" steps over an exclusion instead of 409-ing on it, and `previewBulkAllocate` must build that list identically or the preview shows a plan the write rejects. **Discovery skips a covered scope WHOLE** (Phase 1, ABOVE the existing-row branch — the conflict comes from the UPDATE side, so skipping only the create would fix nothing) and exempts the row from the **Phase 2** stale sweep, since its `fortigateDevice` is frozen at whichever site claimed it first and deprecating it when that one gate leaves the roster would put it in exactly the `deprecated` state rule 41 exists to avoid. **Adding an exclusion destroys NOTHING** — networks already listed that it covers come back as `matchCount`/`matches` and are left in place (retiring one stays `POST /subnets/:id/archive`, the verb that preserves reservations); a config write must not delete address-space records as a side effect, and the count is reported rather than hidden so "nothing happened" and "something happened I wasn't told about" don't look alike. IPv4-only, refused at the door rather than stored as a row that could never match. Reads `subnets:read`, mutations `subnets:**fullwrite**` (the archive's reasoning — fleet-wide, over discovered rows whose `createdBy` is null).


## Rule 43 — A grant is only as narrow as the act it names

**The invariant.** Three permission levels were describing acts they did not match, and each is fixed in the same direction — the level a route asks for is the level the act deserves.

1. **Deploying the Polaris Agent is its own key, `agentDeploy` (2026-11-03; `assets=fullwrite` from 2026-09-04 until then), not `assets=write`.** Every verb that pushes, replaces or removes the agent on a host (`POST /assets/:id/agent/install|retry|reinstall|upgrade`, `DELETE /assets/:id/agent`, `POST /assets/bulk-agent-install`) requires the top level of the assets key. Turning an integration class block's **`agentDeploy.enabled` ON is the same grant, CHAINED** onto `integrations=write` (`assertAgentDeployGrant`) — turning it OFF, and any save that leaves it unchanged, needs nothing extra. Reads (`GET /:id/agent`, `GET /agent-install-scripts`) stay at `read`.
2. **`assetsProbe` is a read-only key.** Its ladder is `none | read` (`levels` on `FunctionKeyDef`), and probe-now / SNMP walk / DNS lookup are gated at `read`. The one thing on that key that actually WROTE — the dependency-test outage simulation — moved to **`assetMonitorSettings=fullwrite`**. Read-only here means it changes nothing an operator configured: a probe still lands the readings it took, and `POST /assets/:id/refresh-system-info` (added 2026-09-16 for the Wireless / MAC Table / ARP Table tabs' Refresh button) still writes the current-state tables its one pass collected. What it deliberately does NOT write is **monitor state** — it runs `collectSystemInfo` + `recordSystemInfoResult` and never `recordProbeResult`, so no operator-initiated refresh can move `consecutiveFailures`, flip `monitorStatus`, or otherwise reach into business rule 30's bucket. That is the line the key's level is asking about, and it is what keeps a Refresh button off the down-detection path.
3. **`credentials` carries the ownership dimension.** `write` = create, plus edit / delete / **test-with** only the rows you created; `fullwrite` = any row. `Credential.createdBy` is stamped once at create and no update path rewrites it; `null` is UNOWNED (every row predating the column, deliberately not backfilled) and therefore fullwrite-only.

### What went wrong

**Deploying the agent was an inventory edit.** `assets=write` is the level that lets an operator fix a hostname, retype a serial, change an asset's type. It was also the level that let them run an installer on someone else's machine over a stored SSH or WinRM credential and leave a service behind — and, through an integration checkbox, do that unattended to every newly-discovered device of a class, on every discovery cycle. Those are not the same act, and the built-in roles show why the difference matters: `assetsadmin` exists to manage inventory and holds `assets=write`, so fleet deployment came free with the inventory job. `networkadmin` holds `assets=read` and could not deploy to one device — but holds `integrations=write`, which reached the auto-deploy toggle, so the narrow grant was bypassable through a route that never mentions assets at all. That is why the toggle is chained rather than merely documented: a capability with two doors has to be gated at both.

Only the ON transition is gated, and the asymmetry is deliberate. A role that inherits an integration with auto-deploy already enabled must still be able to turn it off; refusing the save in both directions would leave the more dangerous state as the only reachable one.

**The probe key had two levels nothing could ever ask for.** `assetsProbe` was gated at `write` everywhere it appeared, so `read` granted exactly nothing — a role set to Read-Only on Asset Probes could not probe — and no route asked for `fullwrite` at all. Two of the four radio buttons in the role matrix were decoration an admin could nonetheless click, and a third was the real switch under the wrong label. The honest shape is `none | read`, because a probe reads a device and changes nothing in Polaris, which is what the key's own description always claimed.

Levels are now declared per key (`levels` on `FunctionKeyDef`) and enforced three ways so the shape cannot drift: `normalizePermissions` clamps a stored or incoming value DOWN into the ladder (never up — a stored `fullwrite` on a read-only key means "as much as possible", so rounding up would be a silent grant while resolving it to `none` would be a silent revocation), `permissionOf` clamps on read so a session snapshot stamped before a ladder narrowed still resolves correctly, and the `requirePermission` factory **throws at module load** if a route asks for a level its key cannot hold. That last one matters more than it looks: such a route is permanently unreachable — nothing can grant the level — and it would present as an unexplainable 403 rather than a broken build.

The migration folds every stored matrix at or above `read` down to `read`, so no role loses the ability to probe. The one capability that would otherwise have been lost is the one that never belonged there: **dependency-test writes.** It stamps `Asset.dependencyTestUntil` and can briefly mask a real outage on every monitored child of its target, and its own code comment read "strictly admin-only — assets-admin and network-admin do NOT have access." The gate said `assetsProbe=write`, which `networkadmin`, `assetsadmin` and the plain `user` role all held; the comment had been wrong about the code for as long as both existed. Making the key read-only removed the last level that could express "admin" there, so the simulation moved to `assetMonitorSettings=fullwrite` — admin-only in every built-in seed, and the right neighbourhood for a control that changes how monitoring reads.

**A credential was a shared secret with no owner.** The store held one flat list: any `credentials=write` role could rename, re-point or delete a credential another operator created — including the SSH key half the fleet's agents were installed with. The dimension applied is the one `subnets`, `reservations` and `contacts` already carry, implemented with the same three pieces (`requireOwnership` on the route, `assertOwnership` once the row is loaded, `createdBy` stamped on create) rather than a new mechanism.

Two decisions inside it are not obvious. **`POST /credentials/test` is ownership-scoped when it names a stored `id`**, because that path merges the row's REAL secrets into the probe (`mergeConfigPreservingSecrets`) so an operator can retest without retyping a password. Left open, it would let a write-level caller aim a peer's credential at any host in inventory — a read-shaped route that lends out a secret. Testing an unsaved form (no `id`) stays open at `write`, since the secret in that body is one the caller typed. And **an unowned row is fullwrite-only.** `createdBy` is not backfilled, in either direction: inventing an owner for the credentials an install already had would hand a write-level operator every secret in the store, and the honest reading of a row nobody claims is that only a fleet-wide grant should touch it. The LIST stays readable at `read` throughout — the gate is on writes, not on knowing a credential exists, because the Asset Monitoring tab's picker needs the names.

### What it does not do

It did not create a function key at the time; agent deployment rode the level above `assets=write` rather than a key of its own, which keeps the matrix from growing a row for every dangerous verb — but it does mean an operator granted `assets=fullwrite` for any other reason can deploy. That separation arrived on 2026-11-03 (`agentDeploy`, beside `assetMerge` and `alertClear`, ahead of rule 141's release 2 turning the fullwrite rung into reach alone): a key was the next step, and the client-side gate (`canDeployAgent` / `data-deploy-agent`) is already the single place to repoint.

It does not retro-scope credentials. Nothing is reassigned, nothing is deleted, and an admin who wants a shared credential to stay shared changes nothing: at the time of this rule every built-in role sat at `credentials=read`, so the dimension only started mattering the moment someone was granted `write`. (`assetsadmin` was raised to `write` — own rows only — in the 2026-09-22 sweep below.)

And it does not change what a probe can reach. `assetsProbe=read` dials exactly what `assetsProbe=write` dialled — the narrowing is about which cells the matrix offers and which level the routes name, not about what the act does.

### The 2026-09-22 sweep — the same rule applied to the whole catalogue

Part (b) above found a key with two rungs nothing could ask for. It was not one key: **seventeen were carrying a rung no route and no frontend check ever named**, and an eighteenth key (`processControl`) had gated nothing at all since process control was removed with the Satellite posture. Migration `20260922000000_rbac_catalogue_hygiene` and the catalogue's `READ_ONLY` / `UP_TO_WRITE` / `WRITE_ONLY` constants settle it, and the resulting rule is the durable half:

**A rung exists only where it grants something the rung below it does not.** Fourteen keys lost `fullwrite`; four more (`serverSettingsData`, `maintenanceManagement`, `automationManagement`, `automationScripts`) had skipped `write` entirely and had their routes moved DOWN onto it. `fullwrite` now survives only where it lifts the ownership filter or reserves a named, more dangerous act — agent deployment, clearing an alert, the outage simulation, aborting a discovery, group mappings, admin-equivalence, deleting someone else's dashboard. `tests/unit/permissionLevelLadders.test.ts` → "no dead top rung" fails the build on any key that offers `fullwrite` without one of those reasons, so the catalogue cannot quietly re-grow dead cells.

Two more levels moved for the same reason part (a) moved agent deployment — the level did not match the act. **Downloading a backup is not a read**: the archive is the entire database, and it sat at `serverSettingsData=read`, one rung below backup and restore, which made "may look at the Data tab" and "may walk off with the database" the same grant. It is now `write`, and because every other read on that tab rides the mount's `serverSettingsSystem=read` floor, the key has no `read` rung left at all — it is the catalogue's only `none | write` ladder. And the **asset auto-decommission thresholds** moved off `events` onto `assetMonitorSettings`: the `events` key gates the audit log and where it is archived to, so someone trusted to configure syslog export was thereby deciding when devices leave the inventory. Its only UI, the Asset Monitoring Settings modal, already rides the key it now names.

One level was knowingly left wrong, flagged in that test rather than fixed in the sweep: `serverSettingsSystem=write` gated **only** the identity providers while `fullwrite` gated the other ~54 routes on the tab — so repointing every login at a different IdP sat a rung below changing the logo. It is fixed in the change below.

### The `authentication` key — 2026-09-23

Migration `20260923000000_authentication_function_key`. The System key was not carrying a dead rung; it was **divided in the wrong place**, which is the other way a level can fail to describe an act. Two jobs were sharing one key and neither could be delegated without the other: you could not hand someone branding and NTP without also handing them the login path, and you could not hand someone the login path without handing them read of every server setting there is.

The four providers' settings and test routes, the passkey policy and the password policy moved to **`authentication`** (`none | read | write` — read views the configuration, write changes it and dials the identity provider). That emptied the System key's `write` rung, so its ~54 `fullwrite` gates came down onto `write`, and it stopped being the test's named exception.

**The seeding is the part to be careful with, and it is derived rather than chosen.** A new key normally encodes a policy decision about who should get a new capability. This one moves an existing capability, so the only defensible seed is the one that leaves everybody where they were:

| Old `serverSettingsSystem` | New `authentication` | |
|---|---|---|
| `fullwrite` | `write` | unchanged — it reached all of this already |
| `read` | `read` | unchanged — it could read the passkey settings |
| `write` | **`read`** | the one tightening |

That last row is the whole point. A role on that rung could edit every identity provider, and an admin granting it was almost certainly delegating "some server settings", not the install's login path. It keeps sight of the configuration and loses the ability to repoint it. No built-in role sits there — only a custom role someone set deliberately — and an admin who wants the capability back grants `authentication=write`, which is now a decision instead of a side effect.

**The two statements are order-dependent in a way that fails silently.** Seeding reads `serverSettingsSystem`; folding rewrites it. Run the fold first and every admin-equivalent role looks like a plain `write` holder, gets seeded `authentication=read`, and the install quietly loses the ability to configure its own logins — with no error anywhere, on every install at once. `tests/unit/authenticationRbacLockstep.test.ts` pins the ordering and every arm of the derivation for that reason.

Two neighbours deliberately stayed put. **IdP group mappings** remain on `users=fullwrite`: a mapping decides which ROLE an IdP group receives, which is granting authority rather than configuring authentication, and it is already the documented path to admin outside the last-admin guard — it belongs where the escalation guards can see it. The **login-page source-IP restriction** remains on `serverSettingsSystem`: it governs who can reach a page over the network rather than how Polaris decides who someone is, and it lives under the `/server-settings` mount whose floor is that key in any case.

### The manufacturer alias fold — 2026-09-23

Migration `20260923010000_fold_manufacturer_aliases`. The inverse of the `authentication` split: not one key carrying two jobs, but **one job spread across two keys**. `manufacturerAliases` is folded into `manufacturerProfiles`, and the catalogue goes from 33 keys to 32.

An alias ("Fortinet, Inc." → "Fortinet") rewrites `Asset.manufacturer` on every matching row when it is saved, and `Asset.manufacturer` is what selects the device's manufacturer profile — its CPU, memory and temperature OIDs and its widgets. So a role that could edit aliases but only read profiles was already choosing which profile applied to a vendor's whole fleet; it just did it indirectly. No split of the two describes an act anyone could want to delegate separately. They had also drifted apart for no reason anyone could name: until the 2026-09-22 sweep every non-admin built-in held profiles at `read` and aliases at `none`.

The routes keep their URL, `/api/v1/manufacturer-aliases`. Only the gate changed: `manufacturerProfiles=read` on the mount to list, `write` on POST / PUT / DELETE.

**Seeding takes the lower of the two levels.** Two keys becoming one cannot be access-neutral for a role holding them apart, so the choice is between some roles gaining and some losing. It follows the `authentication` rule — nobody gains anything they could not already do:

| Stored profiles / aliases | Folded `manufacturerProfiles` |
|---|---|
| equal (every built-in: admin `write`/`write`, the other four `read`/`read`) | unchanged |
| `write` / `read` | `read` — loses profile editing |
| `read` / `write` | `read` — loses alias editing |
| either at `none` | `none` |
| no stored `manufacturerAliases` | the profiles level, untouched — an absent key is not a statement that the role holds `none` |

Only a custom role an operator deliberately set apart lands in the middle rows, and granting `manufacturerProfiles=write` gives the capability back as a decision.

**A trap that only a real database showed.** The migration defines `pg_temp.perm_rank`, as the hygiene migration does. `prisma migrate deploy` applies every pending migration in ONE session, and a `pg_temp` function lives for the session, not the file — so on any install reaching both migrations in the same update, a plain `CREATE FUNCTION` fails with 42723 ("function already exists") and the update stops there. Reading the SQL, and running it on its own in `psql`, both look fine. It must be `CREATE OR REPLACE`, and any later migration reusing a `pg_temp` helper must be too. `tests/unit/manufacturerAliasesFoldLockstep.test.ts` pins that, the lower-of-two comparison, the single statement, and every gate.

**A second invariant falls out of the same sweep: `readonly` is the FLOOR for every built-in role.** Nothing that exists to do more than look at Polaris should reach less of it than the look-only role does, and `networkadmin` and `assetsadmin` were both below that floor on three keys. The built-ins were corrected upward at the same time — `networkadmin` could run a Discovery but not adopt what answered (adopting chains `assets=write`), and `assetsadmin` could switch on SNMP monitoring for an asset but not create the credential monitoring needs. One exception is deliberate and must not be tidied away: `user` holds `networkScan=none` where `readonly` holds `read`, because that role exists for address-space self-service and an active sweep is IDS-visible.

None of it took a capability away. Every stored `fullwrite` on a shortened key folds to that key's surviving top rung, which is the level the grant always actually delivered, and the runtime clamps the same way on read and on write — so a session snapshot stamped before the deploy resolves correctly without a re-login.

### Rule 43 — the invariant as stated in full until 2026-09-22
> Moved here verbatim from the invariants file on 2026-09-22, when the invariant layer was cut back to the contract alone; the short invariant now points here for the reasoning and the dated history. Nothing below was rewritten; this is the text as `main` carried it at the 2026-09-23 merge, which had already gained clauses the branch had not seen.

**A grant is only as narrow as the act it names** — three permission levels described acts they did not match, and all three move the same way. (a) **Deploying the Polaris Agent is `assets=fullwrite`, not `write`**: install / retry / reinstall / upgrade / uninstall + `POST /assets/bulk-agent-install` all run an installer on someone else's host over a stored SSH/WinRM credential and leave a service behind, which is not the act `assets=write` (fix a hostname, retype a serial) describes — `assetsadmin` got fleet deployment free with the inventory job. Enabling an integration class block's **`agentDeploy.enabled` is the SAME grant, CHAINED** onto `integrations=write` (`assertAgentDeployGrant` in `api/routes/integrations.ts`), because a capability with two doors has to be gated at both: `networkadmin` holds `assets=read` and could not deploy to one device, but reached the fleet-wide checkbox through a route that never mentions assets. Only the ON transition is gated — a role that inherits an enabled block must still be able to switch it off. Reads stay at `read`; the client withholds the verbs through `canDeployAgent()` / `data-deploy-agent`, never `canManageAssets()`. (b) **`assetsProbe` is a READ-ONLY key** (`levels: ["none","read"]`): it was gated at `write` everywhere, so `read` granted nothing and `fullwrite` was asked for by no route — two dead radio buttons an admin could still click. The one thing on the key that WROTE, the dependency-test outage simulation (it stamps `Asset.dependencyTestUntil` and can mask a real outage), moved to **`assetMonitorSettings=fullwrite`** — the admin-only level its own code comment always claimed and the `assetsProbe=write` gate never delivered. (c) **`credentials` carries the ownership dimension**: `write` creates + reaches own rows, `fullwrite` reaches any, `POST /credentials/test` included whenever it names a stored `id` (that path merges the row's REAL secrets into the probe, so it lends a password rather than reading anything), and an unowned row — `createdBy` null, never backfilled — is fullwrite-only. Ladder narrowing is enforced by `normalizePermissions` (clamps DOWN, never up), `permissionOf` (clamps on read, for pre-deploy session snapshots) and `requirePermission` (throws at module load on an ungrantable level). (d) **Extended catalogue-wide 2026-09-22** (migration `20260922000000_rbac_catalogue_hygiene`): (b) was not one key — **a rung exists only where it grants something the rung below it does not**. Seventeen keys carried one that nothing asked for and `processControl` gated nothing at all, so it was removed; fourteen keys lost `fullwrite`, four (`serverSettingsData`, `maintenanceManagement`, `automationManagement`, `automationScripts`) had skipped `write` and had their routes moved DOWN onto it, and `fullwrite` now survives only on an ownership key or one of seven named acts — pinned by `tests/unit/permissionLevelLadders.test.ts` → "no dead top rung", which fails the build on a key offering it without a reason. Two levels moved because they misdescribed the act, exactly as (a) did: **downloading a backup is the whole database leaving the host, not a read**, so it is `serverSettingsData=write` and that key now has no `read` rung (its other reads ride the mount's `serverSettingsSystem=read` floor, making it the only `none | write` ladder); and the **asset auto-decommission thresholds** moved off `events` — the audit-log key — onto `assetMonitorSettings`, which its only UI already rides. (e) **The exception (d) recorded is now closed**, 2026-09-23, migration `20260923000000_authentication_function_key`: `serverSettingsSystem=write` gated ONLY the identity providers while `fullwrite` gated the other ~54 routes, so repointing every login sat a rung below changing the logo and neither half could be delegated without the other. The four providers' settings + test routes, the passkey policy and the password policy moved to a new **`authentication`** key (`none | read | write`), which emptied the System key's write rung and brought its `fullwrite` gates down onto `write` — so it too now tops out at write and is no longer excused in the "no dead top rung" test. Seeding is DERIVED from each role's old level rather than chosen (`fullwrite`→`write`, `read`→`read`, **`write`→`read`** — the one tightening, because that rung should never have carried IdP control; no built-in holds it), and the seed MUST precede the fold or every admin-equivalent role reads as a plain `write` holder and the install silently loses its own login configuration. Group mappings stay on `users=fullwrite` (a mapping grants a ROLE — authority, not authentication) and the login-page source-IP restriction stays on `serverSettingsSystem` (network reachability of a page, not a statement about identity). (f) **One act on two keys is the same defect inverted**, 2026-09-23, migration `20260923010000_fold_manufacturer_aliases`: `manufacturerAliases` is FOLDED into `manufacturerProfiles` (catalogue 33 → 32). An alias rewrites `Asset.manufacturer` fleet-wide on save and that value is what selects a device's profile, so a role holding alias write already chose which telemetry profile applied — the two could not be granted apart in any way that meant something. The routes keep `/api/v1/manufacturer-aliases` (read on the mount, write on POST / PUT / DELETE). Seeding takes the **LOWER** of the two stored levels — the (e) rule, nobody gains what they could not already do; every built-in holds the pair equal, so none moves. The migration's `pg_temp.perm_rank` MUST be `CREATE OR REPLACE`: `prisma migrate deploy` runs every pending migration in one session, pg_temp outlives each file, and the hygiene migration defines the same function — a plain CREATE fails 42723 on any install updating across both, which only a real database showed. Pinned by `tests/unit/manufacturerAliasesFoldLockstep.test.ts`. **Second invariant from the same sweep: `readonly` is the FLOOR for every built-in role** — nothing that exists to do more than look may reach less than the look-only role, with ONE deliberate exception (`user` holds `networkScan=none` where `readonly` holds `read`; that role is for address-space self-service and a sweep is IDS-visible). No capability was taken away: every stored `fullwrite` on a shortened key folds to that key's surviving top rung.

