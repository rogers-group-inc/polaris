# EntityTable (table with history)

A manufacturer-profile widget that keeps every named row of a device's table over time (business rule 202). It has two screens, both inside the asset slide-over: a full-width list under the cards of the Custom MIB tab, and a page per row that replaces the tabs the way an interface's page does.

## The list

- **Heading row** — the widget's name as an `h4`, a `.hint` with the age of the last poll, and the sparkline range as `.btn.btn-sm` buttons on the right (the chosen one `.btn-primary`).
- **Filter row** — one text box (no dropdown pickers: name, state, address and firewall all go in it), then a `.widget-pill` per state and per level with its count, then a `.hint` on the right with "shown of total · sorted by …".
- **Table** — a plain `.table-wrapper > table`. Columns: Name, State, Address, Published by, each value column the profile marks "in list" (right-aligned, `.mono`), and the sparkline. Address and Published by are left out when the definition has no address column or no row has a firewall VIP.
- **State** is a badge: `.badge-active` healthy, `.badge-level-error` problem, `.badge-readonly` idle (switched off on purpose, so grey, never red), and a grey dash when the device returned no state.
- **A value at or past its level** wears `.widget-pill-orange` (warning) or `.widget-pill-red` (critical). An idle row is never marked.
- **A row the last poll did not return** stays, dimmed to 0.6, with "not reported" beside its name, until its history ages out.
- **Published by** is the firewall that holds a VIP on the row's address: its name (a link to that asset) and the outside address in `.mono`; "+N" when several.

## Gestures

Click a name to open the row's page. Click anywhere else on a row to select it. Click a column heading to sort (numbers largest first, text A to Z; a second click reverses). Right-click a row for its menu: Open, and Open firewall when one publishes it.

## The row page

- Title: the row's name. Meta line: "<widget> on <asset>", the state badge, "In this state for …", the address, and "Published by <firewall> as <outside address>".
- A `.kpi-grid` of `.kpi-card`s, one per value column, the column's levels in the label. A breached value is coloured `--color-sev-warning` or `--color-sev-critical`.
- One `.chart-box` per chart name. Columns that share a chart name are lines on one chart: first `--color-accent`, second `--color-success`. The axis starts at zero and carries the unit; a level is a dashed line in its severity colour. A poll with no reading breaks the line and is never drawn through.
- Range buttons 1h / 12h / 24h / 7d / 30d, remembered per user.

## Do not

- Do not draw a table with history as a card in the widget grid. Its card appears only in the tab's edit mode, where it carries the polling switch.
- Do not show a missing reading as 0. It is a dash in the list and a gap on the chart.
