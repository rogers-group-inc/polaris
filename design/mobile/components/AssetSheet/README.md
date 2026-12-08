# AssetSheet

The asset detail sheet: a bottom sheet that peeks above the navigation bar and expands to
the full record.

Markup is a `.scrim.asset-scrim` and a `.sheet.asset-sheet`. The sheet holds a handle, an
`.asset-sheet-header` in two rows — an `.asset-sheet-toolbar` (the page history's back and
forward `.icon-btn`s, an `.asset-sheet-toolbar-gap`, then refresh with id
`asset-sheet-refresh` and close) and an `.asset-sheet-title-row` (status `.dot` and the
`.asset-sheet-name-btn` holding `.asset-sheet-name`, the full width; on any other page an
`.asset-sheet-page` with `.asset-sheet-page-title` over `.asset-sheet-page-sub`) — an `.asset-hero` (`.hero-name` with its dot, `.hero-sub`), then
sections — each an `.asset-sect-header` button (`.sect-title`, `.sect-sub`) over a
`.sect-body`, hidden with the `hidden` attribute when collapsed. Detail rows are
`.kv-row`; charts sit in `.chart-wrap`.

- **One Views button.** The hero carries a single `.btn.btn-tonal.btn-block.asset-views-btn`
  — an icon, the `.views-label` ("Views"), a `.views-count` of the views this device has
  (hidden while empty) and a down chevron. It opens the [ViewsSheet](../ViewsSheet/README.md):
  Dependency Tree, SD-WAN, IPsec, Translations, the gate's FortiAP / FortiSwitch tables, the ARP / MAC /
  Wireless tables. There is no row of separate "View …" buttons.
- **Sections that need data.** Hardware Sensors, Interfaces and
  [Storage](../StorageSection/README.md) each sit in an `.asset-sect-group` drawn `hidden`
  and revealed only when the device reports something for it; the header's `.sect-sub`
  then summarises it ("46 up of 52", "3 sensors"). A failed read reveals all three with
  "Couldn't load" (`.sect-sub.bad`), so a failure never reads as "none".
- The sheet shows one PAGE at a time — the asset, or a page opened from it (a view, an
  interface, the alerts list, a volume, a drive, another asset). Opening one goes
  forward; back and forward walk the list, a disabled one at `.38` opacity. Back returns
  to the asset page **exactly as it was left** — scroll, open sections, open arrays —
  with nothing re-read; the refresh button is the way to re-read.
- Add `.peek` to collapse it to its header; the app's script sets `--asset-peek-y` to say
  how far. The refresh button hides while peeking.
- Unlike an ordinary sheet it stops at `navbar-h` and tucks *under* the navigation bar
  (901 against 950), so the tabs stay usable.
- Charts are drawn by the app's script; this preview shows `.chart-empty`, the
  no-data state.
