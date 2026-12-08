# MyDevices

**More → My devices** (business rule 212): the browsers the signed-in account is using,
drawn by `public/js/mobile/more-tab.js → openMyDevicesSheet`. A `.sheet` over a `.scrim`.

- One `.list-item.two-line` per device, `.list-divider` between them. The headline is the
  device's name; the supporting line is "This device" (for the phone in hand), Signed in
  or Signed out, the last address (with the name of the asset it belongs to in brackets when
  the caller can read assets), the device's thumbprint and how long ago it was seen.
- The trailing slot is the one verb that makes sense: the current device shows a
  `.status-pill.up` and no verb; another signed-in device a `.btn.btn-tonal` **Sign out**;
  a signed-out one a `.btn.btn-text` **Remove** (forget it, so its next sign-in is new).
- `.btn.btn-outlined.btn-block` **Sign out all other devices** closes the sheet's content.
- Results are reported with the snackbar. Rename is desktop-only.
