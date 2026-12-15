# WirelessTree

The asset sheet's **Wireless** pages: an access point's own (its radios, then their clients) and a FortiGate's (one group per access point it controls). The desktop's Wireless table on a phone: the tree, the filters and the sort are the same shared functions (`PolarisAssetShared.buildWirelessTable` / `filterWirelessTable` / `sortWirelessTable`). Drawn by `drawWirelessPage` in `public/js/mobile/asset-detail.js`; opened from the Views sheet's Wireless row.

## Anatomy

- **Header** — the sheet's page title "Wireless" over the asset's name.
- **Toolbar** — `.list-toolbar`: the filter field (funnel glyph; "Radio, client name, MAC or IP", or "AP, radio, client name, MAC or IP" on a FortiGate) and the **Sort & filter** chip, which carries no direction arrow and counts its picks ("Sort & filter · 1", `selected` while any pick is on). Opens SortFilterSheet.
- **Count line** — `.muted`, "5 clients on 3 radios" / "14 clients on 3 access points", "N of M" while filtering.
- **Access point group** (FortiGate only) — `.wl-group-head`: chevron, the AP's name as a link that opens it, `.wl-group-sub` client count; under it `.wl-ap-info` with address · model · "read … ago" (or "not monitored"). Starts collapsed unless a filter is on.
- **Radio group** — `.wl-group-head`: chevron, the radio's name as `.wl-radio-link` (opens RadioGraphs), then "· 5 GHz · ch 36 · 78% busy · 14 clients". The busy figure takes the desktop bar's bands: `--md-sev-warning` over 50 %, `--md-sev-critical` over 75 %. A radio in Monitor mode names the mode where the channel would be.
- **Client row** — `.list-item.two-line.wl-client`: the endpoint's name as an asset link, or the bare MAC in `.mono`; supporting line MAC · SSID · VLAN · IP · dBm.
- **More** — past 10 clients a radio shows a `.wl-more` "N more clients" row, which lists the rest when tapped. A filter lists every match.

## Behaviour

- The filter field matches a row's name (an AP by name, IP or model; a radio by "Radio 2"; a client by its name or a MAC fragment) or a client's IP or SSID. A match keeps its parents as headings; a match on a parent keeps everything under it.
- Back from a radio's graphs finds the page as it was left: the picks, the typed text and the open groups live on the page. The sort is remembered per viewer.

## Do not

- Do not count a radio's clients from the controller's own figure: the count is the rows under it.
- Do not add an SSID level: SSID is on the client row.
