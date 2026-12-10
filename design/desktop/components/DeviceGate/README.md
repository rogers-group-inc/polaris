# DeviceGate

The registered-device screen, `/device.html` (business rule 212(b)), drawn by
`public/js/device.js`. With `POLARIS_DEVICE_GATE=on`, a signed-in browser that is
not an approved device of its account lands here: from the protected-page gate, or
from `api.js` when the API answers `403 {code:"device_not_registered"}`. In the
second case the page first drops what the browser holds: Cache Storage,
sessionStorage, and every localStorage key except the appearance ones.

- **Shell.** The standalone task page shape copied from `signed-out.html`: a
  `.login-wrapper` centring one `.login-card` (400px, full width on a phone, 44px
  touch targets, 16px inputs so a phone does not zoom). The branding mark is painted as
  on the login page. Desktop and phone share the page, and the phone app comes back to
  itself (`?app=mobile`).
- **Not registered.** A **Device name** `.form-group`, pre-filled with the browser and
  device the server reads from the User-Agent ("Safari on iPhone"), with **Request registration**
  (`.btn-primary`). Under an "or" rule, an **Enrollment code** field (`.mono`,
  `XXXXX-XXXXX`) with **Register with code** (`.btn-secondary`). Errors show inline,
  under the button. A failed code always reads the same, whatever the cause.
- **Pending.** A `.badge-reserved` **Pending approval** pill, then the request's name,
  time and **thumbprint** in a small facts box. The person reads the thumbprint to their
  administrator, who matches it in the Devices slide-over. **Check again** is a button,
  and the page also re-checks every 15 s while visible. The code field stays.
- **Self-Registration** (rule 212(d)). When it is on and the account has an address,
  **Email me a code** (`.btn-primary`) comes first, with a one-line hint, then an "or"
  rule and **Ask an administrator to approve it** (`.btn-secondary`). The code is sent to
  the account's own address; **Check your email** names the masked address and the
  minutes left, takes the code, offers "send a new code" (a `.dg-link` text button) and
  **Back**. An account with no address keeps **Request registration** with a hint saying
  why there is no code.
- **Too many registered browsers.** At the person's browser limit the title says so, the
  message names the limit, and the only button is **Ask an approver**; no code entry.
- **Server notice.** When the server does not see HTTPS (`TRUST_PROXY`), no `__Host-`
  cookie can exist. The page shows a left-accent warning note for the administrator in
  place of the forms.
- **Never says why.** Unknown, pending, revoked, expired and another account's device
  all reach this page alike. Only a browser's own pending request is described.
- **Sign out** is a text button in the card's foot ("Not you?").

The admin half lives in [UserDevices](../UserDevices/README.md): a pending row, Approve
/ Reject, the flashing dot, and the enrollment-code dialog.
