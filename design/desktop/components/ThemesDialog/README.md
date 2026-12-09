# ThemesDialog

The Themes dialog (business rule 216), drawn by `public/js/theme-picker.js`
(`PolarisThemePicker`) through `buildOverlay`. The preview is generated from the
picker's own `bodyHTML`, so the markup is the dialog's.

- **Opened from** the account menu's **Themes: …** row (`_themesMenuItem`) and a
  click on the nav `.theme-banner` (the words **Dark Theme**, **Light Theme** or
  **Custom Theme**, which replace the band for those sets).
- **Set cards.** `.theme-set-grid` of three `.theme-set-card` radios: Default,
  Erdtree, Custom; the chosen one is `.is-selected`.
- **Under the cards**, one `.form-group` per set: Default → Dark / Light buttons;
  Erdtree → Morning / Noon / Nightfall; Custom → a Dark / Light base, then five
  `.theme-ground-row`s (a native colour input, the ground's name and what it paints,
  its hex in `.theme-ground-hex`), a **Text** row with an **Automatic** box
  (`.theme-text-auto`, ticked = light text on dark panels, dark on light) and a
  contrast warning under 4.5:1 (`.theme-text-warn`), then **Reset to base**.
- **Live preview.** Every pick paints the page at once through `applyThemePref`
  (no persist). A colour input repaints on `input` without redrawing the dialog, so
  the picker stays open while dragging.
- **Leaving.** Cancel, ×, Escape and a click off the dialog all revert to what was
  showing (buildOverlay's `onClose`). Save calls `PUT /me/theme`, then persists.

The server-side twin is the **Default Theme** card on Server Settings →
Customization (`server-settings-customization.js`), which adds "Follow the device"
for the Default set.
