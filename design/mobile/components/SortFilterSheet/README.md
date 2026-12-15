# SortFilterSheet (filters first)

The **Sort & filter** bottom sheet of `PolarisListControls` (`public/js/mobile/list-controls.js`) in the variant the Wireless pages open (WirelessTree): the filter chip groups first, then the sort as one chip row. The list tabs (Assets, Networks, Alerts) keep the default order: the sort list with Ascending / Descending, then the filters.

## Anatomy

- `.sheet` over a `.scrim`: `.sheet-handle`, the `.sheet-title` "Sort & filter" and a close `.icon-btn`.
- **Filter groups** — a `.section-head` per group and a wrapping `.chip-row.wrap` of `.chip`s built from the values the table holds: SSID, Band, VLAN. Several chips can be on in a group; an on chip is `.selected` with a check. A group with no values is left out.
- **Sort** — a `.section-head` with the page's own heading ("Sort clients by"), then one chip per column (Name, Signal, IP, SSID). The chosen one is `.selected` and carries the `.list-sort-dir` arrow, turned for descending; tapping it again flips the direction.

## Options

`openSortSheet({ filtersFirst: true, sortHeading: "Sort clients by", sortAsChips: true, … })`, with `toolbarHTML({ dir: null })` for the chip that opens it. All three are opt-in; nothing changes for a caller that does not pass them.

## Behaviour

Choices apply as they are tapped; there is no Apply button. The sort is remembered per viewer; the picks belong to the page that opened the sheet.
