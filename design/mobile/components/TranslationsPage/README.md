# TranslationsPage

A page of the [AssetSheet](../AssetSheet/README.md) (page kind `translations`), opened from the
[ViewsSheet](../ViewsSheet/README.md)'s **Translations** row: a FortiGate's own VIPs and virtual
servers (business rule 215), as the last discovery run read them. Drawn by
`public/js/mobile/asset-detail.js` (`renderTranslationsPage` / `drawTranslationsPage`) from
`GET /assets/:id/translations`; the desktop's tab is [Translations](../../../desktop/components/Translations/README.md).

- **Views row.** Only on a firewall discovered by FortiManager or a standalone FortiGate
  whose read returned a translation; its line reads "6 VIPs · 1 virtual server". It reads
  "Checking" until the read answers and leaves the list when there are none.
- **Filter.** A search box at the top finds a translation by any of its words: name,
  VDOM, type, external address, interface, a mapped or real-server address, the device's
  name, the network. A filter opens every pool it matched.
- **Rows.** One `.list-item.two-line` per translation, a `.dot.passive` leading (a
  translation has no up / down of its own). Lines: the type (VIP · port forward · TCP,
  static NAT, range; or Virtual server · server type · method); the external address and
  interface; per mapped range "→ address · device · network"; the comment, muted.
- **Lookups.** The device is an `.asset-link` that opens it a page forward. The network is
  its CIDR; an address no network holds reads **Not in IP management** in the warning
  colour. Without `subnets:read` no network is shown.
- **Virtual servers.** A trailing `.btn.btn-text` toggle with the pool size opens the real
  servers, nested 20 px in; each has a `.dot.up` when active and `.dot.passive` when
  disabled. Closed at first, remembered for the page visit.
- **Footer.** A `.muted` line: read every discovery run, from which integration, how long
  ago, and which values Polaris looked up. The header Refresh re-reads the stored copy.
