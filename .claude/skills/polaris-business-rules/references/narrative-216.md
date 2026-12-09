# Business rule 216 — full narrative

<a id="rule-216"></a>

## Rule 216 — An account's theme is the account's, and the install picks the default

**The gap.** Polaris had three themes, all of them the time-of-day set (morning, noon,
nightfall) with the moving band in the sidebar, and the choice lived only in the browser's
`localStorage`. An operator who wanted a plain dark or light screen had none, nobody could
choose their own colours, the phone and the desktop could disagree, and an install had no
way to say what a new account should see.

**The owner's decisions (2026-12-08).**

1. **Three sets.** *Default* is a new plain pair, Dark (dark grey / grey) and Light (white /
   light grey), with still grounds, no band and no page glow. *Erdtree* is the existing
   morning / noon / nightfall set and its band, kept as it is. *Custom* starts from the Dark
   or Light base: borders and status colours come from the base, and the five
   background tokens are the account's own.
7. **Text follows the backgrounds (2026-12-09).** A custom theme also has a text colour.
   By default it is automatic: light text on dark panels, dark text on light ones, so
   pale backgrounds on a Dark base can never leave light-on-light text. The account can
   pick its own instead (`colors.text`); the dialog warns below 4.5:1 contrast with the
   panels but does not refuse it. The quieter text tones and the phone's on-surface
   colours are mixed from the chosen text toward the panels, so one pick recolours all
   of them.
2. **On the account, not the browser.** `User.themePreference` stores the choice, `/auth/me`
   carries it, and the desktop and the phone both adopt it on boot. `localStorage` keeps a
   copy (`polaris-theme-pref`, `polaris-theme-vars`) only so the first paint, before
   `/auth/me` answers, is already right — `theme-init.js` reads it ahead of the CSS.
3. **The install picks the default.** Server Settings → Customization → Default Theme sets
   the Setting `ui.defaultTheme` (Default with Dark / Light / follow the device, Erdtree with
   a starting hour, or Custom). It applies to every account without a saved choice — not
   only to accounts created after it is set.
4. **Live preview, Cancel reverts.** Each pick in the Themes dialog paints at once. Cancel,
   ×, Escape and a click off the dialog all put back what was showing; only Save writes.
5. **The banner says which set.** The nav keeps the band for Erdtree and shows the words
   Dark Theme, Light Theme or Custom Theme otherwise. A click on the words opens the same
   dialog.
6. **The band still saves.** With Erdtree showing, stepping the band is a choice of hour, so
   it is saved to the account too — debounced, and not audited, because one click per Event
   would bury the Events tab.

**Why the plain ids need a preference.** The bare `polaris-theme` key existed before this
rule and is still written by the band. If it could name `default-dark`, a page loaded with
the Erdtree set showing could land on a plain theme with no band to leave it by. So
`_themeExists` still accepts only the band's themes, and the plain pair is reached only
through a preference (`themeIdForPref`).

**Why custom colours go inline on `<html>`.** The glass surfaces (modals, slide-overs,
menus) mix their colour from the grounds at `:root`. Overriding the grounds on any lower
element leaves those mixes on the base's colours — the canvas mock hit exactly that. On
`<html>` every derived token recomputes from the account's colours. The phone's Material
ladder (`--md-surface`, `--md-surface-cont-*`, `--status-bar-color`) is derived from the
same five colours in `themeCustomVars`.

**What is not covered.** The Dash wallboard is unauthenticated and keeps its own ribbon.
The phone has no Themes sheet: its More tab names the theme and says to change it on the
desktop. A phone sheet needs its own design canvas first.
