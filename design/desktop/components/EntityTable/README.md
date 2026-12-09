# EntityTable (table with history)

A manufacturer-profile widget that keeps every named row of a device's table over time (business rule 202). It has two screens, both inside the asset slide-over: a full-width list under the cards of the Manufacturer Profile tab, and a page per row that replaces the tabs the way an interface's page does.

## The list

- **Heading row** — the widget's name as an `h4`, a `.hint` with the age of the last poll, and on the right the standard list controls: **Clear Filters** (`.btn.btn-sm.btn-secondary`, empties the column filters and the text box) then the **N / page** select (15, 25, 50, 100; one choice per user for every such list).
- **Filter row** — one text box (no dropdown pickers: name, state, address and every lookup's text go in it), then a `.widget-pill` per state with its count, then a `.hint` on the right with "shown of total".
- **Table** — a `.table-wrapper > table` on the standard table kit: every heading sorts on click, the text columns carry a filter box under the heading — State a checkbox list of its states (Up, Not up, Out of service, and Down by design when the profile has a down-by-design pattern, in the profile's own labels) — and the hover gear at the right of the heading row shows, hides, resizes and reorders columns (Name cannot be hidden). Columns: Name, State, Address, and each value column the profile marks "in list" (right-aligned, `.mono`), then the ticked Polaris lookups. There is no chart in the list: history is the row page's. Address is left out when the definition has no address column.
- **Two header bands** (business rule 202(a)) — when any lookup is ticked, a `tr.et-band-row` (`data-band-row`) above the headings: `th.et-band` "From the device" over the device's columns and `th.et-band.et-band-polaris` "Looked up by Polaris" (accent, uppercase) over the lookups. Lookup headings and cells carry `.et-lookup`, a 6 % accent tint, so Polaris's columns read as Polaris's all the way down. The bands are redrawn over the columns as they stand after a move or a hide. No lookup ticked: no band row.
- **State** is a badge: `.badge-active` healthy, `.badge-level-error` problem, `.badge-readonly` idle (switched off on purpose, so grey, never red), `.badge-readonly` again for a row that is down by design (its name matches the profile's pattern), and a grey dash when the device returned no state.
- **A value is plain text**, never a pill and never coloured by its column's warning or critical level, whatever it reads. Colour on a value is an alert's: it will come from the severity of an automation on it.
- **A row the last poll did not return** stays, dimmed to 0.6, with "not reported" beside its name, until its history ages out.
- **The lookups**, each only when the widget ticks it, in this order: **DNS name** (`.mono`; "no DNS name" in tertiary text), **Published by** (the firewall's name as a link and the outside `address:port` in `.mono`, "+N" when several; "not published"), **Network** (the IP management network's NAME as a link that opens it, its CIDR on hover, the CIDR only when the network has no name; "Not in IP management" in `--color-warning` when no network holds the address; drawn only for a user who may read networks), **Asset** (another asset with the address, linked by name). Nothing found is said in words, dimmed — never a blank cell.
- **Pages** — the shared page navigation (Prev, page numbers, Next, "N rows") centred under the table, and nothing at all when the list fits on one page. A new filter, sort or page size returns to the first page.

## Gestures

Click a name to open the row's page. Click anywhere else on a row to select it. Click a column heading to sort (a second click reverses; with nothing sorted the rows with a problem are first). Type under a heading to filter that column. Right-click a row for its menu: Open, then Open firewall, Open network and Open <asset> when the lookups found one.

## The row page

- Title: the row's name. Meta line: "<widget> on <asset>", the state badge, "In this state for …", and the address.
- A `.kpi-grid` of `.kpi-card`s, one per value column, the column's levels in the label. The value is plain text, never coloured by those levels.
- Under the cards, when any lookup is ticked, an `.et-lookup-box` headed "Looked up by Polaris" (`.et-band-polaris`) with an `.et-lookup-list` (`dt` / `dd`): one line per ticked lookup, Published by naming the translation (VIP or virtual server) and its ports.
- One `.chart-box` per chart name, on the standard chart pattern. Columns that share a chart name are lines on one chart: first `--color-accent`, second `--color-success`. The Y axis is titled with the chart's name and unit and starts at zero; the X axis is titled "Time"; a level is a dashed line in its severity colour. A poll with no reading breaks the line and is never drawn through. 240px tall, drawn at the box's width.
- Beside each chart's name, the polling badge every chart in the panel carries: method (credential name) · every N · where the interval is set. Under it, the stats bar: samples, then average and maximum per line.
- The camera at a chart's top right copies it as an image. Dragging across a chart zooms the page to that window ("Custom window: … to …" beside the last reading, no range button marked) until a range is picked.
- Range buttons 1h / 12h / 24h / 7d / 30d, remembered per user.

## Columns from other widgets

- A profile widget that reads rows (a plain table widget or a state probe) can be shown as a column of a table instead of as a card. Added columns come after the table's own and behave like them: sort, per-column filter, width drag, the gear.
- A number is right-aligned mono with its unit; a state probe shows its own word as a pill, `badge-level-error` on the side the profile calls the problem, `badge-active` on the other. No reading for a row is a dash.
- A table can also be made of such widgets alone. It is listed like a table with history, with a Name column and no state, address or count pills.
- On the row's page each added column is one more card and one more chart, after the table's own.
- The Table button lives on the widget's card in the tab's edit mode: outlined when the widget is not in a table, filled when it is, beside an "In table: name" pill. Its dialog picks an existing table or names a new one, sets the column heading and previews the first rows with the new column tinted `--color-hover-tint` under an accent top rule. Remove from table is the danger button at the footer's far left.
- Outside edit mode a widget that is in a table has no card.

## Do not

- Do not draw a table with history as a card in the widget grid. Its card appears only in the tab's edit mode, where it carries the polling switch.
- Do not show a missing reading as 0. It is a dash in the list and a gap on the chart.
- Do not put anything Polaris worked out among the device's columns, or show it without its widget's tick. It goes under the "Looked up by Polaris" band.
