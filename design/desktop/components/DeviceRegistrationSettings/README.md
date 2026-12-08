# DeviceRegistrationSettings

The **Device Registration** tab of the Users page's **Settings** modal (business rule
212(c)), drawn by `public/js/users-device-registration.js`
(`PolarisDeviceRegistrationSettings`). It edits WHO approves registered devices. That
is a list, not a role permission: the owner kept it out of the role editor because
there it read as "every device needs registration".

- **Status line.** An On / Off `.badge` for the gate and a sentence saying it is
  switched in the server's env (`POLARIS_DEVICE_GATE`), never here.
- **Approvers.** **Administrators** (admin-equivalent accounts, ticked by default,
  deselectable), then the other roles as a two-column grid of `.dr-row` ticks with
  member counts. Admin-equivalent roles are not listed separately.
- **Tags** and **Specific people** are `.badge.dr-chip` chips, each with a remove ×.
  Under each is a `.btn-sm` button: **Choose tags** opens a stacked `buildOverlay`
  (z 1300) of the tag-picker chips grouped by category, with OK / Cancel and a count.
  **Choose people** opens the address book's table look, limited to Polaris accounts:
  every enabled account, its role and email, "no email address" marked, a search box,
  click a row to select, and **Add**.
- **Summary.** `.dr-sum`, computed by the server (`POST /devices/approvers/preview`):
  "N approvers. M have no email address…". When nobody would be emailed it turns
  `.dr-err` (`role="alert"`) and the modal's **Save** is disabled. The server refuses
  that save too.
- Editing needs `authentication` Read-Write. With Read, the ticks are disabled and the
  choose / remove buttons are absent.

The approval page the emails link to is [DeviceApproval](../DeviceApproval/README.md).
