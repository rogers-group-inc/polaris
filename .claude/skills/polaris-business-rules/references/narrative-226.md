# Business rule 226 — full narrative

<a id="rule-226"></a>

## Rule 226 — An SD-WAN member is out of SLA when a reading is above its health check's own target, and that is alertable per (health check, member)

**Why (2026-12-18, owner).** The SD-WAN members table started telling the difference between a dead health check (red) and one over its SLA target (yellow): the Health Check Status strip and the Health Checks pills. The owner then asked for an alert on the yellow. None could be written:

- `sdwanMemberState` says only whether the check calls the member dead (`AssetPerfSlaSample.state`). A member at 214 ms against a 150 ms target is alive, so it reads `up`.
- `sdwanLatencyMs` / `sdwanJitterMs` / `sdwanPacketLoss` compare against ONE number typed into the automation. A gate's health checks each carry their own targets (Microsoft 150 ms, Primary WAN 100 ms, a VoIP check 30 ms jitter), so one threshold is wrong for most of them, and it does not move when someone edits the SLA on the FortiGate.

**What was built.** One `asset_state` field, `sdwanSlaState`, with a closed enum: `in-sla`, `out-of-sla`, `down`. It reads the same `AssetPerfSlaSample` rows as `sdwanMemberState` (newest per `(asset, healthCheck, link)`; `dimKey` `healthCheck|link`; `healthCheck` and `link` dimension filters, any-of on `|`). It is judged by the same function as the members table's yellow, `utils/sdwanDimensions.ts → sdwanSampleOutOfSla`. A reading is ABOVE the target (FortiOS fails the SLA above it, not at it), and a metric with no target set never breaches. So a rule written from what the operator sees on the strip cannot disagree with it. The targets travel on each sample row, so an SLA edited on the gate applies from the next scrape.

**`down` is its own value, not `out-of-sla`.** A dead member is not "over its targets": the FortiGate stops reporting latency / jitter / loss for it. `== out-of-sla` is the yellow and only the yellow, and it does not double-page alongside a member-state rule. `!= in-sla` is the "anything wrong with this path" rule, both colours.

**Inherited, not re-derived.** It sits in every list `sdwanMemberState` sits in:
- `FIELD_DIMENSIONS` / `STATE_FIELD_DIMENSIONS` (per-member alerts, a reset clears the one member);
- `SDWAN_MEMBER_IP_TARGETS` (rule 98);
- the rule 90 parent yield (an overlay is quiet while its underlay is out of SLA or dead);
- `SDWAN_TARGETS` (collection stopped);
- the `sdwan` cadence stream (a `forPolls` hold counts SD-WAN scrapes);
- the SD-WAN alert charts (`chart.sdwanLatency`, with the targets drawn dashed).

It is not in the rule 29(i) asset-down hand-off set, as member state is not.

**Rejected.**
- *A fourth value on `sdwanMemberState`.* Existing `!= up` rules would start paging on every SLA miss.
- *An "SLA target" choice inside the metric threshold field.* The comparison would change meaning per reading, and a mixed reset tree keys on the metric.
- *Severity tiers per health check.* The FortiGate already holds the targets; a second copy in Polaris drifts.
