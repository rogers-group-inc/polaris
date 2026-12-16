# WirelessTable

The Wireless tab of the asset slide-over, on a FortiAP and on the FortiGate that controls it: one **Access point → Radio → Client** table, the same columns, filters and sort on both. An access point's own tab starts at its radios, because the tab is the AP. A FortiGate's tab adds one heading row per access point it controls, so it reads as many AP tabs stacked. Drawn by `_renderWirelessTree` in `public/js/assets-system.js` over the shared model in `public/js/asset-shared.js` (`buildWirelessTable` / `filterWirelessTable` / `sortWirelessTable`), which the phone's Wireless pages draw too.

## Anatomy

- **Strip** — `Wireless`, the counts ("17 clients on 3 radios"; "26 clients on 3 access points" on a FortiGate), the AP profile, the polling badge, the freshness stamp and **Poll** (an AP's tab only; on a FortiGate each AP heading carries its own freshness).
- **Table** — `table.wl-table` inside `.table-wrapper`, the standard header kit on every column: sort on click, a filter under the label, the hover gear at the right of the heading row (show, hide, resize, reorder; the name column cannot be hidden). There is no filter box above the table.
- **Columns** — `Name` (its tooltip says what the rows are), SSID, VLAN (hidden by default; the gear shows it), Band, Channel, `Ch. util`, IP, `Power`. Every column but Name has a declared width and no drag handle; Name takes the rest, so the table fits the default 672px slide-over and a FortiGate's collapsed first paint cannot freeze the widths. SSID and Band filter by checkbox lists of the values the table holds; the number columns take a comparison (`>70`, `<-70`, `=36`) and a bare number on VLAN or Channel is exact.
- **Cells** — tighter side padding than other tables; an empty cell is one muted em dash; MACs are `--font-mono` (`.wl-mac`, `.wl-mac-trigger`); Power reads "17 · 50%" with the mode ("auto" / "manual") as small secondary text and the full reading in the tooltip.
- **AP heading** (`tr.wl-ap-row`, FortiGate tab only) — one cell across the table on the tertiary ground: ▶ / ▼, the AP's name (opens the AP), `.wl-sub` address · model · client count, then "updated … ago", or "not monitored".
- **Radio row** (`tr.wl-radio-row`, the subtle fill) — ▶ / ▼, the radio's name in `.wl-name-strong` (opens its graphs: RadioGraphs), `.wl-sub` mode when it is worth naming (Monitor) and the client count; Band, "channel · width", the utilization bar (the network list's bar: blue, amber over 50 %, red over 75 %; an em dash when the last hour has no reading) and the transmit power as the source reported it.
- **Client row** — the tree elbow, then the endpoint's name over its MAC (`.wl-client-cell` > `.wl-client-name` + `.mono.wl-mac`) when Polaris knows the device, else the bare MAC in `.mono`; SSID, VLAN, Band (its radio's), IP, signal in dBm — a span with `data-sev` and an inline `color:var(--color-sev-warning)` / `-serious` / `-critical` when worse than −65 / −72 / −80 dBm (the Device Map's mesh-link bands), plain otherwise.

## Behaviour

- **A filter tests only the rows that have its column.** Channel and utilization are radio columns; SSID, VLAN and IP are client columns; Band and Power / Signal are on both. The name column matches an AP by name, IP, model or serial, a radio by "Radio 2", a client by its name or a MAC fragment.
- **A match keeps its parents as headings** ("1 of 3 clients"), and **a match on a parent keeps everything under it**: "Channel utilization >70" shows the busy radios with all their clients.
- **Sorting is level by level**: a column orders the rows that have it inside their parent; the other levels keep their order. Blanks sort last both ways.
- A filtered view opens everything it kept and hides the ▶ / ▼ toggles. Unfiltered, a FortiGate's APs start collapsed; what is opened or collapsed is remembered per user and per asset, and the filters, sort and column layout per user and per tab.
- Every row is a row-menu row: left click on a name does its first verb, right click anywhere on the row opens the menu. AP: Open access point. Radio: Open radio graphs (and Open access point on a FortiGate). Client: Open device when matched, Copy MAC address, Copy IP address.

## Do not

- Do not count a radio's clients from the controller's own tally: the count is the rows under it.
- Do not convert transmit power between % and dBm.
- Do not put a filter box or dropdown pickers above the table: filters live in the header.
