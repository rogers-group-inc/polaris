# DeviceRegistrationSettings

The **Browser Registration** tab of the Users page's **Settings** modal (business rules
212(c) and 212(d)), drawn by `public/js/users-device-registration.js`
(`PolarisDeviceRegistrationSettings`). Only admin-equivalent accounts (Full Read-Write on
Users and Roles) see the tab; the server refuses everyone else.

- **.env wins.** A setting fixed in the server's `.env` shows the value `.env` sets, disabled,
  with one `.dr-lock` line under it in a single wording for toggles and numbers alike: a lock,
  "Set in the server's .env file (", the variable, ")". A block, not a flex row, so a narrow
  column wraps it as text. One `.dr-info` banner above says what removing a line does: that
  setting goes back to its default (the tab never stores a value `.env` sets).
- **Require Browser Registration.** A `.dr-sw` toggle row with its `.dr-swt` label. No pill,
  no description, no section title.
- **Lifetimes and limits.** A `.dr-num` two-column grid of number fields: Expire a browser
  not seen for (days), Codes last (minutes), Registered browsers per person, Waiting
  requests per person, Old cookie still accepted for (seconds).
- **Self-Registration** and **Auto-Registration**, two more `.dr-sw` toggles. While
  Auto-Registration is on, a `.dr-auto` panel asks **Which addresses count as internal**,
  three radios:
  - **Private ranges (RFC 1918).**
  - **Discovered networks**: the networks in IP management, read at sign-in. An **All
    discovered networks** tick, or a **Which networks?** AND/OR condition builder
    (`PolarisConditionBuilder`) on one field, Network: is within CIDR, is within range, is in
    network named (wildcards), each with an "is not" form. Under it a `.dr-netcount` line
    ("N of M networks count as internal") and a `.dr-netlist` scroll list of `.ic-net` rows,
    from the server's preview, never the whole registry shipped to the page.
  - **Custom**: typed entries only, a list of `.ic-net` rows with an `.ic-x` remove and a
    `.dr-typed` field + **Add** (a CIDR, one address, or a range; at most 200; `/0` refused).
    No typeahead.
  Under the panel: "Polaris sees your address as X (inside / outside)".
- **Approvers / Notify.** The heading reads **Notify** while Self-Registration is on.
  The hint reads "Select Browser Registration Approvers. At least one selection must be
  made." and says each approver is notified their own way (email, push or both).
  **Administrators** (a `.dr-row` tick, on by default), then role, tag and people `.dr-chip`
  pills, and **Choose Roles** / **Choose Tags** / **Choose People** stacked choosers (z 1300)
  with **Reset to default**. Choose Roles never offers readonly, restricted, a role an API
  token uses, or an admin-equivalent role. The `.dr-sum` summary counts who is reached by email
  and by push; it turns `.dr-err` and the modal's Save is held while nobody on the list can be
  reached.
- **Approving their own browsers.** A `.dr-selfapp` fieldset of three radios under the
  summary: **Nobody** (default, no hint), **Administrators**, **Any approver**, with a hint
  for each of the last two.
  Moving off Nobody emails every approver.
- **Saving.** The tab saves first, without asking. A change that lets more in (gate off,
  Self-Registration on, wider Auto-Registration, a longer expiry, a higher limit,
  Self-approval widened) is emailed to every approver by the server. A refused gate-on
  opens **Can't turn the gate on yet** (a `.tr-list` of `.tr-ok` / `.tr-no` checks), and
  nothing else in the modal is written.

The approval page the emails link to is [DeviceApproval](../DeviceApproval/README.md); the
registration screen is [DeviceGate](../DeviceGate/README.md).
