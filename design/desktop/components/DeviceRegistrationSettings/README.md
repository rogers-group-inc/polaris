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
  Auto-Registration is on, a `.dr-auto` panel asks **Which addresses count as internal**:
  Private ranges (RFC 1918) or Custom. Custom is a list of `.ic-net` rows (range, name,
  `.ic-src` "IP management" or "typed", an `.ic-x` remove), started from IP management's
  private networks, and an `.ic-combo` typeahead on the shared `.aw-suggest` list that
  filters known networks by range or name; Enter adds the first, an unknown range is added
  as typed, `0.0.0.0/0` is refused. Under it: "Polaris sees your address as X".
- **Approvers / Notify.** The heading reads **Notify** while Self-Registration is on.
  **Administrators**, the other roles as `.dr-row` ticks, tag and people `.dr-chip` chips,
  **Choose tags** / **Choose people** stacked choosers (z 1300), and **Reset to default**.
  The `.dr-sum` summary turns `.dr-err` and the modal's Save is held while nobody on the list
  has an email address.
- **Saving.** The tab saves first. A weakening change opens **Weaken browser
  registration?** (a `.cw-list` of "Setting: was → now", a `.btn-danger` **Save changes**);
  a refused gate-on opens **Can't turn the gate on yet** (a `.tr-list` of `.tr-ok` /
  `.tr-no` checks). Either way nothing else in the modal is written.

The approval page the emails link to is [DeviceApproval](../DeviceApproval/README.md); the
registration screen is [DeviceGate](../DeviceGate/README.md).
