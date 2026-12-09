# Business rule 206 — full narrative

<a id="rule-206"></a>

## Rule 206 — A service is mapped only while it is monitored

**The ask (2026-12-04, owner).** On a RHEL host with the Polaris agent, the owner opened a service and found no journal lines. The panel was empty because the unit was not monitored: the agent reads a unit's log only when it is in `monitoredServices`. While fixing that path (the first-pass backfill and the on-demand Refresh, agent 0.30.0), the owner asked: "let's gray out the map button in the service table until monitor has been enabled. if a user has both monitor and map enabled on a service and they de-select monitor, then auto de-select map as well. so monitor is required for map to work."

**Decisions.**

1. **The server enforces it, not only the table.** Greying a checkbox stops one client. The asset PUT is also reached by the API, the assistant's tools and older browser tabs, so `updateAsset` applies the rule before anything else: the cascade (un-monitor → un-map) and the refusal (map without monitor → 400).
2. **The cascade goes through the input, not around it.** `applyServiceMapRequiresMonitor` rewrites `input.mappedServices` when it un-maps. The side effects that follow read the input: the `AssetProcessConnection` purge for unmapped units and `recordOperatorPinChanges`, which takes the asset off matching Application Map auto rules so the reconcile cannot pin back what was removed. An un-map applied straight to the row would have skipped both, leaving edges on the map until retention.
3. **Only the change is judged.** `resolveServiceMapPins` compares the write with the pins the asset already holds. It un-maps only units this write un-monitors, and refuses only units this write newly maps. A unit mapped-only before the rule existed, or written by a path that does not run this, is neither dropped nor refused when the operator ticks Monitor on some other unit.
4. **Existing data is brought into line by monitoring, not unmapping.** Migration `20261204120000_service_map_requires_monitor` adds every mapped-only unit to `monitoredServices`. The operator asked for those units on the Application Map; unmapping them would silently drop their connections. Monitoring them costs one journal or Event Log read per unit per minute. The Application Map auto rules already pinned both surfaces ("mapping implies monitoring, one way"), so most mapped units were already monitored.
5. **An already-mapped box stays clickable** even when the unit is not monitored, so a legacy pin can still be cleared from the table.
6. **Mass Pinning follows it too (2026-12-09).** The Assets Settings modal's Mass Pinning tab gained a Services facet that edits the same four arrays in bulk. `massPinService.computeFinalPinArrays` runs `resolveServiceMapPins` per asset: the cascade applies, and a unit newly mapped without its monitor pin skips that asset with a `rule 206` reason instead of a 400, so one host cannot veto a batch. The tab greys a device's unit Map box until its Monitor is on, and its row Map box counts only those devices; ticking Map never turns Monitor on, for the reason under Rejected.

**Rejected.** Making Map imply Monitor on the manual path (ticking Map silently ticks Monitor): the owner asked for the box to be greyed, which says what is needed without starting a collection the operator did not choose. Unmapping legacy mapped-only units in the migration: see decision 4.

**Not covered.** Processes (`monitoredProcesses` / `mappedProcesses`) keep independent boxes: the ask named the service table, and a process's Map pin (ports and connections) does not depend on its CPU / RAM / log collection.
