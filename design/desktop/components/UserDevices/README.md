# UserDevices

The browsers an account has signed in from (business rule 212), drawn by
`public/js/user-devices.js` (`PolarisDevices`).

- **Where.** The Users page row menu's **Devices** opens it as a slide-over
  (`openForUser`): the header meta carries the sign-in path, the counts and a
  **Sign out everywhere** button (users Read-Write). The account menu's **My devices**
  opens the same table in a modal (`openMine`) with **Sign out all other devices** in
  the footer and no First seen column.
- **Table.** Device (the name is the `.row-menu-trigger`, plus a `device-menu` JS hook; a renamed device
  keeps its guessed label on hover; the current device gets a `.badge.badge-readonly`
  "This device"), Status (`.badge-active` Signed in / `.badge-released` Signed out, from
  live sessions), Last seen, Last address (`.mono`), First seen. Rows carry
  `data-row-menu-row`, so the standard row gestures apply.
- **Row menu.** Rename (a stacked dialog at z 1300), Sign out, a divider, Remove device
  (`.danger`, a stacked confirm). On the current device only Rename is live; on a
  signed-out device Sign out is greyed; a read-only viewer gets every item greyed.
- **Phone.** The phone's sheet is [MyDevices](../../../mobile/components/MyDevices/README.md).
