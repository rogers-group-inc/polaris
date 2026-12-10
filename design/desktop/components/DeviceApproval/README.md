# DeviceApproval

The approval page, `/device-approve.html` (business rule 212(c)), drawn by
`public/js/device-approve.js`. A "device waiting" email's **Review request** button
opens it at `?id=<deviceId>`. The URL holds no token: the reader signs in as usual, on
an approved device of their own, and the API decides whether they are an approver.

- **Shell.** The alert-ack page's shape: one centred card (460px max, full width on a
  phone) with a 4px accent top border, the branding mark, 44px touch targets. The facts
  table is the shared `.ack-facts`.
- **Waiting** (warning accent). A sentence, then the facts: user, device name, browser,
  requested, from address, sign-in method, expires. The **thumbprint** is large and
  dashed, with a line saying to match it against the person's screen. **Reject**
  (`.btn-secondary`) and **Approve** (`.btn-primary`) are POSTs. Loading the page never
  approves anything, because mail gateways prefetch links.
- **At the owner's browser limit** (rule 212(d)). Under the thumbprint, a radio list of
  their registered browsers (`.al-pick` rows: name, browser, last used), least recently
  used first and preselected. The primary button names the choice: **De-register Home PC
  and approve**. The Users page's Browsers slide-over shows the same list in its Approve
  confirmation.
- **Approved** (success accent). Approved just now, or already approved by someone else
  (named), or registered with an enrollment code (the issuer named). No button: the
  page ends there (an "Open <user>'s browsers" link was removed 2026-12-10 — it opened the
  approver's own session, which read as opening the other person's browser).
- **Rejected / revoked.** Says who, and that the person can ask again from the device.
- **Expired.** Offers **Issue enrollment code**. The code then shows once, large and
  selectable, with who to give it to.
- **Not an approver.** The API's 403, named plainly. **Not found** for a bad link.
- A failed action re-reads the device: if someone else acted first, that state shows.
  Otherwise the form returns with the reason under it.

The editor of the approver list is [DeviceRegistrationSettings](../DeviceRegistrationSettings/README.md).
