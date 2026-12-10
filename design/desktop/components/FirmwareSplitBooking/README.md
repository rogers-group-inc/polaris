# FirmwareSplitBooking (device list → one group upgrade per FortiGate)

Server Settings → Repository → a model's device count opens a slide-in that lists the devices behind that node. Its row menu books firmware upgrades for a selection that may span many FortiGates, as one group upgrade per FortiGate (business rule 122(i)).

## The slide-in

- A `.slideover` whose body is a flex column: the controls row, then the table, which scrolls inside the panel, then the pager, which stays visible under it. With 100 rows on a page the page buttons do not move.
- **Controls row**, right-aligned: **Clear Filters** (`.btn.btn-sm.btn-secondary.sf-clear-btn`, disabled while nothing is filtered), then the `N / page` select (`width:auto`; 15 / 25 / 50 / 100).
- **Table**: `.table-wrapper.table-wrapper-sticky` with the standard per-column sort and filter. The columns are Device, IP address (`.mono`), Serial (`.mono`), Firmware (the version and its standing pill: Current / Behind primary / Ahead of primary), and FortiGate. Firmware filters on a list of values, FortiGate on a pick list. A device with no controlling FortiGate shows a dash.
- **Rows** carry the standard gestures: click selects, the name (`.row-menu-trigger`) opens the device, a double click opens it, and a right click shows the menu.
- **Pager**: the shared page navigation, centred, with "N devices".
- No filter box above the table, no selection bar and no hint line.

## The row menu

- One row: **Open** (primary: what a click on the name does), a divider, **Upgrade now**, **Schedule upgrade**.
- Right-click on a row inside a selection of several: a `.dropdown-heading` "N selected", **Open <name>**, a divider, then the two verbs, which act on the whole selection.
- The two verbs need Read-Write on Assets; without it the menu is Open alone.

## The booking dialog

- `.modal.modal-large`, titled "Upgrade firmware — N devices on M FortiGates". No intro paragraph.
- **When**: Now / At radios and a `datetime-local`, enabled only for At. Upgrade now opens with Now chosen, Schedule upgrade with At.
- **FortiGates (M)**: one `<details>` card per FortiGate that will be booked (the first open), summary "name · integration · N to upgrade · M dropped" and the stage table inside: Stage, Device, Type, Firmware (from → **to**), Notes. A FortiGate whose devices have their own upgrades booked gets an `.fws-warn` callout with a checkbox to cancel them; unticked, that FortiGate is not booked. A FortiGate that is left out (a group already booked there, nothing to upgrade) is a warning-bordered card that says why, with **Open it** when there is a group to open.
- **Not under a FortiGate Polaris can name (N)**: one warning-bordered card per device, with **Open**.
- **Settings**: "At once, per FortiGate" (1–10), then **Email notifications**. When Assets › Settings requires an email, an **Always notified** box (`--color-fill-subtle`) lists its To / Cc / Bcc as plain chips with no remove button, labelled "Required by Assets › Settings · cannot be changed here", and the picker below is headed **Also notify**. The picker's typeahead greys out anyone already notified ("already notified (Assets › Settings)") and refuses them.
- The reboot warning and the "I have checked the devices, versions and order above" checkbox.
- Footer: Cancel, then **Start N group upgrades** or **Schedule N group upgrades**. N counts only the FortiGates that will be booked.

## The result

- `.modal.modal-wide` titled "Group upgrades — 2 started, 1 refused, 1 left out".
- A table with one row per FortiGate: name, outcome badge (`badge-active` Started / Scheduled, `badge-conflict` Refused, `badge-disabled` Left out) with the reason under it as a `.hint`, the device count, and the action: **Open** for a booked group, **Try again** for a refused one, **Open it** for an existing group.
- Footer: **Done**.

## Do not

- Do not book one group across FortiGates. Each FortiGate is its own group, and one refusal does not undo the others.
- Do not put a selection bar or a filter box above the table.
- Do not let a policy recipient be removed or added a second time.
