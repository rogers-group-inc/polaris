# EntityTable (table with history)

A manufacturer-profile widget that keeps every named row of a device's table over time (business rule 202). It has two screens, both inside the asset slide-over: a full-width list under the cards of the Manufacturer tab, and a page per row that replaces the tabs the way an interface's page does.

## The list

- **Heading row** — the widget's name as an `h4`, a `.hint` with the age of the last poll, and on the right the standard list controls: **Clear Filters** (`.btn.btn-sm.btn-secondary`, empties the column filters and the text box) then the **N / page** select (15, 25, 50, 100; one choice per user for every such list).
- **Filter row** — one text box (no dropdown pickers: name, state, address and firewall all go in it), then a `.widget-pill` per state with its count, then a `.hint` on the right with "shown of total".
- **Table** — a `.table-wrapper > table` on the standard table kit: every heading sorts on click, the text columns carry a filter box under the heading, and the hover gear at the right of the heading row shows, hides, resizes and reorders columns (Name cannot be hidden). Columns: Name, State, Address, Published by, and each value column the profile marks "in list" (right-aligned, `.mono`). There is no chart in the list: history is the row page's. Address and Published by are left out when the definition has no address column or no row has a firewall VIP.
- **State** is a badge: `.badge-active` healthy, `.badge-level-error` problem, `.badge-readonly` idle (switched off on purpose, so grey, never red), `.badge-readonly` again for a row that is down by design (its name matches the profile's pattern), and a grey dash when the device returned no state.
- **A value is plain text**, never a pill and never coloured by its column's warning or critical level, whatever it reads. Colour on a value is an alert's: it will come from the severity of an automation on it.
- **A row the last poll did not return** stays, dimmed to 0.6, with "not reported" beside its name, until its history ages out.
- **Published by** is the firewall that holds a VIP on the row's address: its name (a link to that asset) and the outside address in `.mono`; "+N" when several.
- **Pages** — the shared page navigation (Prev, page numbers, Next, "N rows") centred under the table, and nothing at all when the list fits on one page. A new filter, sort or page size returns to the first page.

## Gestures

Click a name to open the row's page. Click anywhere else on a row to select it. Click a column heading to sort (a second click reverses; with nothing sorted the rows with a problem are first). Type under a heading to filter that column. Right-click a row for its menu: Open, and Open firewall when one publishes it.

## The row page

- Title: the row's name. Meta line: "<widget> on <asset>", the state badge, "In this state for …", the address, and "Published by <firewall> as <outside address>".
- A `.kpi-grid` of `.kpi-card`s, one per value column, the column's levels in the label. The value is plain text, never coloured by those levels.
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
