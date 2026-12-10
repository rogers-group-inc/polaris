# UserDevices

The browsers an account has signed in from (business rule 212), drawn by
`public/js/user-devices.js` (`PolarisDevices`).

- **Where.** The Users page row menu's **Devices** opens it as a slide-over
  (`openForUser`): the header meta carries the sign-in path, the counts and a
  **Sign out everywhere** button (users Read-Write); the header's action group starts
  with a **Refresh** glyph button (`.btn-glyph-refresh`) that re-reads the list in place. The account menu's **My devices**
  opens the same table in a modal (`openMine`) with **Sign out all other devices** in
  the footer and no First seen column.
- **Table.** Device (the name is the `.row-menu-trigger`, plus a `device-menu` JS hook; the
  current device gets a `.badge.badge-readonly` "This device"), Status (`.badge-active`
  Signed in / `.badge-released` Signed out, from live sessions), Last seen, Last address
  (a `.mono.copy-cell`: click to copy), Asset (only when the caller can read assets: the
  asset the last address belongs to when it sits in a managed network, a `.dep-tree-link`
  button that opens the asset slide-over; not a `.row-menu-trigger`, so a right click still
  opens the row's menu), First seen. Rows carry
  `data-row-menu-row`, so the standard row gestures apply.
- **Hover card.** Hovering the name for 300 ms shows a `.mac-tooltip` (on `<body>`, the
  Assets MAC card's look) with the device's **thumbprint** as a `.copy-cell` (rule 212(a)),
  and for a renamed device the label it was detected as. The pointer can move into it; it
  closes 100 ms after leaving both.
- **Row menu.** Copy thumbprint (live for read-only viewers too), Rename (a stacked dialog at z 1300), Sign out, a divider, Remove device
  (`.danger`, a stacked confirm). On the current device only Copy thumbprint and Rename are live; on a
  signed-out device Sign out is greyed; a read-only viewer gets every item greyed.
- **Registered devices required (rule 212(b), `POLARIS_DEVICE_GATE=on`).**
  - **The flashing dot.** While a device waits for approval, a flashing dot appears in
    the warning colour, for a device approver (rule 212(c)). In the Users list it is an
    `.alert-strobe-dot` with `--strobe-color: var(--color-warning)` beside the username,
    and the Devices cell reads "N · M pending". In the nav it is the yellow
    `.nav-conflict-dot` beside Users, refreshed every 30 s from
    `GET /devices/pending-count`.
  - **The slide-over.** Pending requests sort first. Status reads `.badge-reserved`
    Pending, or `.badge-expired` Request expired. A Thumbprint column replaces First
    seen.
  - **A pending row's menu.** Approve is the primary item, so a click on the name runs
    it. It opens a stacked confirmation that repeats the thumbprint to match against the
    device screen. Then Copy thumbprint, a divider, and Reject (`.danger`, confirmed).
    For anyone off the approver list both are greyed. An expired request cannot be approved.
  - **Issue enrollment code.** In the header meta, for a device approver: a confirmation,
    then the code shown ONCE in a `.device-enroll-code` box with Copy code and Done.
- **Phone.** The phone's sheet is [MyDevices](../../../mobile/components/MyDevices/README.md).
