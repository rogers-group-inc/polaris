# RadioGraphs

A page of the asset sheet for one FortiAP radio (business rule 204): **Channel utilization** (the share of airtime the radio found its channel busy) over **Connected clients**. Opened from a radio's name on either Wireless page (WirelessTree). Drawn by `renderApRadioPage` / `loadApRadioCharts` in `public/js/mobile/asset-detail.js` over `PolarisCharts.lineChart`; one `GET /assets/:id/ap-radio-history` feeds both charts.

## Anatomy

- **Header** — "Radio 2 · 5 GHz · ch 36" over "AP · controller · N clients". The radio's current row refreshes it when the history lands.
- **One card** — `.card-filled.apradio-card`: the `.seg` range control (1h first; the range lives on the page and is not remembered), then each chart under an `.apradio-head` (title left, a `.muted` note right: the CPU & memory stream's polling method for utilization, "N now" for clients), the chart, and an `.apradio-sub` summary (avg · max). An `.apradio-rule` separates the two.
- **Utilization** — a fixed 0-100 % axis. Each automation that would alert for this radio's band draws a dashed line in its `--md-sev-*` colour with a `.chart-tier-label` caption at the right ("warning > 70%"), and the line is repainted in that colour above it; the summary repeats the key ("- - warning > 70%").
- **Clients** — a whole-number axis, no threshold.

## Behaviour

- Missed polls dive to the baseline, the AP's maintenance windows draw as bands, and on 7d / 30d the dashed bucket peak and its Max chip appear, as on every phone chart.
- Back returns to the Wireless page as it was left.

## Do not

- Do not draw a radio with no reading as 0 %.
