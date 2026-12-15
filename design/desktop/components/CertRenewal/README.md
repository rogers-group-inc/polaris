# CertRenewal

The **Automatic renewal** card on Server Settings › Web Server (business rule 222). It is drawn by
`public/js/server-settings-cert-renewal.js` (`PolarisCertRenewal`) and sits second in the
`.settings-cards-flow` deck, after HTTPS Certificate. The card exists only in proxy mode. Anywhere
else it is a one-line "Unavailable:" card that gives the reason.

## The card

- **Header.** The `<h4>` and one pill:
  - `badge-disabled` **Off**
  - `badge-active` **On: ACME** or **On: watched folder**
  - `badge-level-warning` **Renewal failing**, which also turns the card's edge
    `severity-edge-amber`. This happens while a source is on and its last attempt failed.
- **Source** comes first, straight under the header: three radios, Off, Watched folder, ACME.
  - **Off shows nothing else** but Save (owner decision 2026-12-15): no explanation, no progress,
    no thresholds. Everything below lives in `#cr-body`, hidden while Off is chosen. Choosing Off
    with a change under way hides it until Off is saved (which asks first) or undone.
  - Each other choice shows only its own section and its own footer buttons.
- **Explanation.** One secondary paragraph on what the engine does.
- **Progress panel.** Shown only while a change is under way.
  - It is a `.stepper` of four steps: New certificate, Pin to agents, Live, Old pin
    retired. It sits left-aligned and wraps.
  - While the pin is staged, a `.util-bar-track` shows **Agents with the new pin** *n / m*. The
    fill is `var(--color-success)` (`.util-bar-fill` has no colour of its own; noon's red-orange accent read as an error).
  - Under the bar, the go-live time and how many agents have not reported the pin.
- **Failure panel.** A bold expiry line, then the latest error in a mono box, then when Polaris
  tries again.
- **Thresholds.**
  - Two number fields, **Renewal Threshold** and **Rollover Threshold**, both in days before
    expiry. The hint recommends half the renewal threshold.
  - Under them, one `.hint` line in `var(--color-warning)`. It says how many days agents have to
    pick up the pin, and that an agent offline for the whole window must be reinstalled.
  - There are no "wait for agents" or "keep old pin" fields.
- **Watched folder.** The path field and its hint: cert.pem + key.pem, checked every five
  minutes, with a status.json written beside them. A warning line appears when the folder is not
  writable.
- **ACME.**
  - The CA select (Let's Encrypt, its staging, or Custom). Custom adds the directory URL and the
    EAB key ID and HMAC.
  - The contact email.
  - Names as `.dr-chip` pills with an **Add a name** field. Enter adds a name. The default is the
    live certificate's DNS names, never an IP.
  - The terms checkbox.
  - Challenge radios.
  - **HTTP-01** shows the **Challenge port** and a line describing what nginx on this node is
    doing: active, static, needs-adopt or failed.
  - **DNS-01** shows:
    - the provider fields;
    - a write-only secret (a placeholder says one is saved, and a blank field keeps it);
    - the **Challenge alias domain**, with a stacked list of the CNAMEs to create (each name,
      then "CNAME pointing to" its target; a three-column table breaks apart in a deck column);
    - **ACME DNS lookups**, worded so it governs ACME's own checks only.
- **Test result.** A `.tr-list` of `.tr-ok` / `.tr-no` lines. Test repaints only this box, so
  unsaved edits in the form survive.
- **Footer.**
  - Test (ACME) or Check folder now (folder).
  - Renew now (ACME saved and chosen, after a confirm).
  - Save. Saving with Off while a source was on asks first.

## The HTTPS Certificate card while renewal is on

- The expiry pill stops using the fixed under-30 / under-7 day bands. With 45-day certificates,
  those bands would be amber all the time.
- Instead, the pill is green until the Rollover Threshold, amber past it with no new certificate
  live, and red in the last three days. A hint line explains this.
- The card also shows the live fingerprint and "Uploading a certificate by hand turns automatic
  renewal off."
- **Rotate certificate** first asks "Turn off automatic renewal?". If the operator agrees, the
  swap is sent with `disableAutomatic: true`.

## Two traps the first render found

- `.hint` is scoped to `.form-group .hint`. A note outside a form group (the progress line, the
  threshold note, the busy text) takes the same look inline: 0.72rem, `--color-text-tertiary`.
- `.badge` title-cases its text, so a name chip sets `text-transform:none`. Without it,
  `polaris.example.com` reads as "Polaris.Example.Com".

No label ends in an ellipsis.
