# Business rule 204 — full narrative

<a id="rule-204"></a>

## Rule 204 — A FortiAP radio's channel utilization is recorded on every CPU & memory poll, shown per radio on the Wireless tab, and alertable one radio at a time

**The ask (2026-12-03, owner).** "For access points, in asset details > wireless tab > can we add a column for channel utilization and see the radio utilization percent and then have an automation to alert when the utilization is high for a long period of time?"

**Where the number comes from.** The controlling FortiGate's `/api/v2/monitor/wifi/managed_ap` row carries a `radio[]` array, and each radio object carries `channel_utilization_percent` (other releases spell it `channel_utilization` / `chan_util`; `utils/fortiapMonitorRow.ts → parseFortiapRadioUtilization` reads every spelling). That row is already fetched on every FortiAP CPU & memory poll (`streamCollection.ts → collectTelemetryFortiapRest`, through the shared controller cache in `fortinetControllers.ts`), so the reading costs no extra controller call: the cache parses it into `apTelemetry.radioUtilization`, the collector hands it on as `TelemetrySample.apRadioUtilization`, and `pollStamps.ts → recordTelemetryResult` buffers one `AssetApRadioSample` row per radio (`sampleWriteBuffer` table `apRadio`).

**Decisions.**

1. **Its own time-series, never a column on `AssetApRadio`.** The radio inventory merges per column (a null never erases a value), which would show a radio's last figure forever after it stopped reporting; and the automation needs readings over time. `asset_ap_radio_samples` is a standalone detail-only hypertable (`STANDALONE_SAMPLE_TABLES`), no FK to assets, pruned on the CPU & memory detail window (`pruneTelemetrySamples`), capacity-projected measured-only. `band` and `channel` are snapshotted per row.
2. **A missing or impossible figure is no reading, never 0.** A radio with no utilization field, a value outside 0-100, or a radio whose mode is `disabled` is left out — 0 is a claim the channel is idle, and it would clear a live alert.
3. **The Wireless tab shows the latest reading per radio** (`apRadioService.getApRadioInventory` attaches `channelUtilPct` / `channelUtilAt`, newest row inside `CHANNEL_UTIL_FRESH_MS` = 1 hour), drawn with the canonical utilization bar (`app-rows.js → subnetUtilCellHTML`, the network list's colour bands); no fresh reading is an em dash with a tooltip naming the requirement. The phone's radio heading carries the same figure as "N% busy".
4. **The automation metric is `apChannelUtilPct`** (unit %, stream `cpuMemory`): one reading per RADIO (dimension key = radio index, so a channel change mid-alert keeps the same alert; label "Radio 2 (5 GHz, ch 36)"), optional `radioBand` dimension (closed enum 2.4GHz / 5GHz / 6GHz, narrowed in SQL). "High for a long period" is the ordinary hold — `> 70` sustained for N polls, or a count window — with no metric-specific machinery.

**Coverage, stated plainly.** Only a FortiAP whose CPU & memory stream is polled over REST API through its controller (FortiManager or standalone FortiGate integration) gets readings. An AP polled over SNMP gets none: FORTINET-FORTIAP-MIB `fapRadioTable` publishes no utilization object Polaris reads. FortiManager and standalone FortiGate share the controller fetch, so parity holds without a second path.

**Not built (yet).** No chart of a radio's utilization over time on the asset, and no chart in the alert email (`chartTokenForMetric` returns null for the metric). No hourly / daily rollups. No noise floor or interfering-AP count, though the same radio object carries them.

**Rejected.** Writing the reading on discovery (once per discovery cycle — far too coarse for "a long period"); storing it on `AssetApRadio` (decision 1); a fixed "high utilization" threshold in code (the automation's threshold is the operator's).
