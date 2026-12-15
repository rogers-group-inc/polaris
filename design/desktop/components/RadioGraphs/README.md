# RadioGraphs

One wireless radio of a FortiAP over time: its **channel utilization** (the share of airtime the radio found its channel busy) and its **connected clients** (business rule 204). A nested slide-over (built with `buildSlideover`, overlay hook class `slideover-nested`, which has no rule of its own), opened from a radio's name on the AP's Wireless tab and on its FortiGate's (WirelessTable). Drawn by `openApRadioDetailPanel` in `public/js/assets-detail-panels.js`; the data is one `GET /assets/:id/ap-radio-history`.

## Anatomy

- **Header** — title "Radio 2: 5 GHz · channel 36" (no channel for a radio in Monitor mode); meta line: the AP's name, "Controller <gate>", the channel width, "N clients now". The current radio row refreshes both when the history lands.
- **Channel utilization** — the section heading with the polling badge of the AP's **CPU & memory** stream (the readings ride that poll), the range buttons on the right of the same row (1h / 12h / 24h / 7d / 30d / Custom; the custom window opens a From / To row under it), the stats line (samples, Avg, Min, Max), then the chart: a fixed 0-100 % axis, the rotated y-axis title, clock-aligned time ticks with the date under the first on a window of a day or less, "Time" under them.
- **Connected clients** — an `h4` and its own stats line, then the same frame on a whole-number count axis.
- **Footer** — Close.

## The charts

- **Thresholds** — each automation that would alert for THIS radio draws its threshold as a dashed line in its severity's colour, captioned at the right ("warning > 70 %"), and the line takes that colour above it. Only automations on this radio's band count, and only the one that wins precedence when a model-specific automation overrides a fleet-wide one. Clients have no threshold.
- **Missed polls** dive to the baseline in red, as on every chart. **Maintenance windows** are the AP's own lavender bands, also when the panel was opened from the FortiGate.
- **On 7d and 30d** the line is each bucket's average, with the dashed hourly or daily peak and its Max chip; one choice drives both charts.
- **Stale** — one amber "Last successful update" banner, in the utilization chart only; the clients chart reads the same polls.
- Drag across either chart to apply that window to both. Hover shows each poll's reading. The camera at a chart's top right copies it.
- An empty range says "No channel utilization samples in this range yet." / "No client counts in this range yet." A FortiAP polled over SNMP has no readings at all.

## Do not

- Do not draw a missing reading as 0 %: a radio that reported nothing is a gap.
- Do not show the fleet-wide threshold beside a model's own: the chart shows the thresholds that page someone for this radio.
