# ViewsSheet

The list the asset sheet's **Views** button opens: every other way to look at this device,
one row each. It is built like the Asset actions menu — a `.sheet.ae-sheet` over its own
`.scrim`, a pinned `.ae-head` (`.ae-head-text` with the `.sheet-title` "Views" over the
asset's name in `.ae-sub`, and a close `.icon-btn`), then an `.ae-menu` of
`.list-item.two-line.ae-menu-item` rows.

- Each row is a `.leading.tonal` icon, a `.content` with the view's name in `.headline`
  and a one-line summary in `.supporting` ("3 members · 4 rules", "Clients of 8
  FortiAPs"), and a chevron in `.trailing`.
- Order: Dependency Tree (every device), SD-WAN, IPsec, Translations (a gate's VIPs and
  virtual servers, [TranslationsPage](../TranslationsPage/README.md)), Wireless and MAC Table for a
  gate's FortiAPs and FortiSwitches, then the device's own ARP / MAC / Wireless table.
- A row whose check has not answered yet is `disabled` with "Checking" as its summary and
  fills in while the sheet is open; a check that answers "none" removes the row. The
  Views button's count follows the same rows.
- Picking a row closes the sheet and opens that view as a page of the
  [AssetSheet](../AssetSheet/README.md); Back returns to the asset page as it was left.
