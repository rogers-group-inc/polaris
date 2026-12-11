# UI canon — kit mapping, shared utils, theme-paired assets, gated controls, alert indicator

Verbatim from UI-CANON.md. Each pattern: **What it is** / **Canonical implementation** (`path/file.js → symbol()`, no line numbers) / **Key conventions** / **When adding a new instance**. Read `design/POLARIS-UI-GUIDE.md` first for the portable contract these implement.

## Kit API → Polaris equivalent

Polaris predates parts of the kit runtime, so where Part I names a kit API,
this repo's equivalent is:

| Part I names | Polaris has | Where |
|---|---|---|
| `polaris-ui.js` (the runtime) | `app.js` (+ `api.js` for fetch/escapeHtml) | `public/js/` |
| `renderSidebar()` | `renderNav()` | `public/js/app.js` |
| `renderStatusPanel()` / `setSidebarUpdate()` | `renderQueryStatus()` + the per-concern `.query-status` panels | `public/js/app-sidebar.js` |
| `getTheme` / `setTheme` / `getCurrentTheme` / `advanceTheme` | `_getTheme` / `_setTheme` / `_getCurrentTheme` / `advanceTheme` (same `THEMES` / `TRANSIT_THEMES` / `THEME_BAND_POS` / `DEFAULT_THEME` / `isLightTheme`; `openThemeMenu` and `toggleTheme` survive only as aliases of `advanceTheme` — there is no theme menu to open) | `public/js/theme-core.js` (the engine and the catalogue) + `public/js/app.js` (the sidebar band's host) |
| `brandLogoSrc` / `applyBrandLogo` / `watchBrandLogo` | `PolarisBrandLogo.resolve` / `.applyTo` / `.onThemeChange` (adds custom logos, the accent composite, favicons) | `public/js/brand-logo.js` |
| `createWizard()` | hand-rolled steppers — the Automations 6-step builder is the canonical (see "Wizard (stepper modal)" below) | `public/js/automations-wizard.js` |
| `polaris-ui.css` | `styles.css` | `public/css/` |

Everything else in Part I (`openModal`, `showConfirm`, `showFormModal`,
`openIntegrationModal`, `tabbedBodyHTML`/`wireModalTabs`, the form parts,
`renderPageControls`, `showRowMenu`, `revealOverlay`, `syncSelectedRows`,
`TableSF` + `setupColumnLayout`, `initPanelLock`, toasts) exists in Polaris
under the same names.

---

## Shared frontend utils

**What it is:** A handful of small helpers that every page is expected to reuse rather than re-declare. Re-rolling these locally is the most common source of subtle frontend drift (an un-escaped value, a date that formats differently on one page, two color palettes for the same status).

**Canonical helpers:**
- **`public/js/theme-core.js`** — the ONE theme engine: `THEMES` / `TRANSIT_THEMES` / `DEFAULT_THEME` / `THEME_BAND_POS` / `THEME_FADE_MS` / `THEME_LEG_MS` / `GLOW_MS`, `isLightTheme`, `_getTheme` / `_getCurrentTheme`, `_applySavedTheme`, and `createThemeEngine({ track, control, measure?, onApply })`. Loaded right before `app.js` on every app page, before `dash-boot.js` on dash.html and before `mobile/app.js` on mobile.html (`tests/unit/themeBandParity.test.ts` checks every page). A surface with a theme control builds an engine and passes only what differs — the track/control selectors, a `measure` (the wallboard's rotated ribbon uses layout widths), an `onApply` side effect; never re-declare positions, leg lengths or the travel loop. `theme-init.js` stays a separate tiny pre-CSS file for pages that load none of this (login, setup).
- **`jsArg(v)`** (business rule 109) — the ONLY way to put a value into an inline handler: `onclick="fn(' + jsArg(name) + ')"`. It emits a JSON string literal with its own quotes, then HTML-escapes it. `escapeHtml` inside a handler's JS string is the exact bug that ran script from a certificate filename: `&#39;` is decoded back to `'` before the handler compiles. `tests/unit/jsArgHandlers.test.ts` fails on any `\'' + x + '\'` handler argument. `_csvRow` (same file) neutralises formula cells for every export.
- **`escapeHtml(s)`** + **`mobileFormatDate(iso)`** — both live in [public/js/api.js](public/js/api.js), which is loaded first on every page (desktop **and** mobile, via `<script src="/js/api.js">`) and exports them onto `window`. Use these everywhere a dynamic value lands in an HTML string or a timestamp needs the short human form — never hand-roll a local copy. **Exception:** [public/js/setup.js](public/js/setup.js) keeps its own self-contained `escapeHtml` (with a comment marking why) because `setup.html` does **not** load `api.js` — the first-run wizard is a standalone bundle. **Second sanctioned class — standalone-tested shared modules:** about fourteen modules (`condition-builder`, `favorites`, `saved-tree`, `quiet-time-editor`, `recurrence-editor`, `graph-export`, `assistant-markdown`, `appmap`, `alert-ack-view`, `mobile/charts`, the `server-settings-*` panels…) keep a local escaper or a `typeof escapeHtml` guard because their unit tests `eval` the file WITHOUT `api.js` (or `recurrence-editor.js`, `mobile/auth.js`). Folding those copies onto the page global failed 83 tests at once (2026-11-04, `docs/CODE-QUALITY-LEDGER.md` CQ-F011 / F014–F016, wontfix). In those files keep the local copy, make it escape `&<>"'` exactly as `api.js` does, and never remove a shared global from a `public/` script on the strength of a grep — run the FULL unit suite. **`api` is a reserved name in `public/`:** [tests/unit/apiClientReferences.test.ts](tests/unit/apiClientReferences.test.ts) reads every `api.<name>` in these files as a call on the REST client and fails on the ones that do not exist, so a local `var api = window.SomethingElse` breaks the full suite (and only the full suite — the page's own tests pass). Name the local anything else.
- **`debounce(fn, ms)`** — the generic debounce lives in [public/js/table-sf.js](public/js/table-sf.js). It's available wherever `table-sf.js` is loaded (the desktop list pages). **Mobile is not covered:** `mobile.html` loads `api.js` but **not** `table-sf.js`, so the mobile SPA has its own local **`debounceSearch`** in [public/js/mobile/tabs.js](public/js/mobile/tabs.js) for the search box. Don't reach for `table-sf.js`'s `debounce` from mobile code — it isn't on the page.
- **`window.PolarisPlaceholderMac`** — the placeholder-MAC generator in [public/js/placeholder-mac.js](public/js/placeholder-mac.js), loaded by `ipam.html`, `subnets.html` and `mobile.html`. Every "Generate" button on a reservation MAC field goes through it. This one exists BECAUSE it was duplicated: `ip-panel.js` and `mobile/subnet-detail.js` each carried a byte-for-byte copy, and the drift showed up as the mobile EDIT sheet having no Generate button at all. It also mirrors `normalizePlaceholderPrefix` from [src/utils/mac.ts](src/utils/mac.ts) — if you change the prefix rules server-side, change them here too.
- **`window.PolarisReservationNotes`** — the FortiGate reservation-notes budget in [public/js/reservation-notes.js](public/js/reservation-notes.js), loaded by `ipam.html`, `subnets.html` and `mobile.html`. `budgetFor(hostname, createdBy)` and `hintFor(notes, hostname, createdBy)` answer how much of a note fits in the device's 255-character `reserved-address` description once Polaris's `Polaris/<user>: … [<hostname>]` wrapper is paid for (business rule 74), and every reservation form with a Notes field renders the live counter from them — the four IP-panel modals and both mobile sheets. It mirrors `reservationNotesBudget` in [src/services/reservationPushService.ts](src/services/reservationPushService.ts), which is the half that actually REFUSES an over-length save; [tests/unit/reservationNotesBudgetDom.test.ts](tests/unit/reservationNotesBudgetDom.test.ts) asserts the two agree. Show the counter only where `subnet.pushEligible` is true — off a pushing network the field has no device behind it and a budget would be a limit Polaris invented.
- **`window.PolarisAssetShared`** ([public/js/asset-shared.js](public/js/asset-shared.js)) **and `window.PolarisChartShared`** ([public/js/chart-shared.js](public/js/chart-shared.js)) — the pure helpers the desktop asset slide-over (`assets.js`) and the phone's asset sheet (`mobile/asset-detail.js`, `mobile/charts.js`, `mobile/telemetry-charts.js`) both need. The phone never loads `assets.js` (~1.6 MB), so until 2026-11-06 each of these lived twice under a "change one, change both" / "port of … keep in step" comment, and four pairs had drifted (the phone's booking time had lost its year and zone, its memory bands coerced numeric strings, its interface rates keyed `ts`, the desktop's rates threw on a null sample list; ledger CQ-F024). Asset helpers: `arpAgeLabel`, `ipsecIsRemoteAccess`, `ipsecUptimeLabel`, `childFilterMatches`, `buildWirelessTree`, `fwLocalInputValue` / `fwWhenText` / `fwParseEmails`, `storageHealthState` / `poolMemberUnhealthy` / `poolScanText`, `sdwanMemberColor`. Chart helpers: the four verdict hexes + `chartPointColor`, `medianCadenceMs` / `seriesReportedThrough` / `outageMarkers`, `inChartWindow`, `derivePerIntervalSeries`, the memory band tables + `memAgentBandsFor` / `memBandsFor`. On desktop, `assets.js` keeps each `_name` as a three-line wrapper (other files and the function-slicing tests call them by name) and aliases the constants AT LOAD, so the two modules must come before `assets.js` on every page that loads it AND in app.js's on-demand asset bundle (`_PANEL_SCRIPT_BUNDLES.asset`); `mobile.html` loads them before `mobile/charts.js`. `tests/unit/assetSharedModules.test.ts` pins every helper and that script order. A test that evals a consumer standalone calls `loadSharedModules()` from `tests/unit/_sharedModules.ts` first. **Only words, numbers, verdicts and data structures belong here** — markup stays with the surface (e.g. `_storageHealthCell` and the phone's `healthClass` each paint `storageHealthState` their own way). The phone's `SOURCE_LABELS` stays a copy of `_assetSourceLabels` (app.js, which the phone does not load) and the same test holds them equal. Not shared, on purpose: `wirelessBandLabel` (the phone says "2.4 GHz", the desktop column "2G") and the Device Map's cluster rollup (the phone's map paints no dependency-down state at all — a feature gap, not a helper drift). The path endpoint colour is `PolarisTopologyRender.endpointNodeColor` (topology-render.js), already loaded by both maps.
- **`tagFieldHTML(selected, opts)` / `getTagFieldValue()` / `wireTagPicker()`** — the registry tag picker in [public/js/app-tags.js](public/js/app-tags.js), rendered by every form that can tag something (asset edit, blocks, subnets, the IPAM block panel). Call `_ensureTagCache()` before rendering. **Below `tags:write` (`canManageTags()`) it renders static chips carrying hidden checked inputs plus a hint**, so the form posts the record's tags back unchanged — the server's `assertTagChangeAllowed` 403s a change — because tagging is an administrator's act (2026-11-03, business rule 141). **Its catalogue read must sit at a gate every consuming form holds** — it reads the auth-only `GET /server-settings/tags/catalog`, NOT the registry's own `GET /server-settings/tags` + `/tags/settings`, which sit behind the blanket `serverSettingsSystem:read` floor that every non-admin built-in role is seeded `none` on. Reading the gated pair meant the picker 403'd for `user` / `assetsadmin` / `networkadmin` / `readonly`, and because `_ensureTagCache` swallows the failure it rendered "No tags defined yet" at an install with a full registry — the failure looks like empty data, not like a permission problem, which is why nobody saw it. Same class of bug as the schema-route note under Nested condition tree, and the same fix: a lean, low-gate read of just what the control needs. Two corollaries the picker now holds: the **"+ Add Tag" row is gated on `serverSettingsSystem:write`** (the gate `POST /tags` actually carries — everyone else got a button whose only outcome was a 403 toast), and a **failed read says so** (`_tagCache.failed`) rather than claiming the registry is empty. **Every selected tag renders as a chip**: one with no registry row (discovery's `azurearc` / `auto-discovered` / `arc-*` / `fortiswitch`…, or anything when the catalogue read failed) goes ticked under a "Not in tag list" group — `getTagFieldValue` reads only rendered checkboxes and the edit form's PUT replaces `tags` wholesale, so a tag with no chip was silently stripped on every save (2026-10). `azure:` tags get NO chip at all (2026-10-08): `_ensureTagCache` drops their registry rows and `_renderTagChips` skips them in the unlisted group (`isPickerHiddenTag`), so they are absent from `getTagFieldValue` — the server's `withArcOwnedTags` is what keeps them through the save. The picker is the ONLY surface that hides them; the read-only `tagFieldHTML` mode and every list, detail and filter show them. Pinned by `tests/unit/tagPickerUnlistedTags.test.ts`.
- **Status / health color palettes** — the monitor-state pill palette is **`MONITOR_STATE_COLORS`** (`up` / `down` / `warning`) in [public/js/assets.js](public/js/assets.js); the topology-node palette is **`HEALTH_NODE_COLORS`** in [public/js/topology-render.js](public/js/topology-render.js). These are intentionally two palettes — the topology palette adds node-specific states (unmonitored, dependency-suppressed/unknown) the flat status pill doesn't model. Reuse the matching one for the surface you're building; don't introduce a third. **Every map draws site / device health in the health palette** (`window.POLARIS_HEALTH_COLORS`, api.js): the Site Map page's pins (map.css `.fg-marker.monitor-*`), the Device Map's nodes, and the dashboard Status Map widget (`widgets/siteMap.js` reads it at load; its down-site pulse ring, tooltip border and leader line follow `down`). The widget painted brighter `#00c853` / `#ffd600` / `#ff1744` pins until 2026-11-05 (operator decision: same colours on every map) — those three are the dark theme's `--color-success/warning/danger`, right for thresholds and badges, never for map health.

**When adding a new instance:**
- **`window.PolarisRecipientPicker`** ([public/js/recipient-picker.js](public/js/recipient-picker.js), 2026-11-09) — the ONE To / Cc / Bcc recipient picker. Lifted out of the automations wizard's closure so the firmware-upgrade and reboot dialogs (desktop and phone) use the same control rather than a second one that drifts: `create(ctx)` binds a picker to a host's catalogues through getters (`scopeOptions`, `contactEmails`, `pushDevices`), `notifyEditor({ prefix, defaults, spec, withBook })` renders the three boxes plus the **Send through** email-channel list and reads them back as the server's notify spec (stateless over the DOM, so a pure HTML function and its opener build it alike), `bookingNotifySpec` shows a booking's own recipients. `notifyEditor({ noChannels: true })` drops the channel list; `channelsLabel` renames it (the Assets Settings modal's always-notify list calls it **Delivery**, rule 217, 2026-12-10); `notifyEditor({ lockPolicy: true })` (the single-device reboot and upgrade dialogs, desktop and phone; rule 217, 2026-12-11) renders the policy's Always notify list first in each To / Cc / Bcc box as `.tag-chip.na-locked` pills — grey (styles.css / mobile.css), no ×, not draggable, skipped by Backspace, `pillsOf` and so `read()`; an own pill the list holds is dropped; `ready()` is true with only locked pills in the To (the server's `prepareNotify` books with the list). Not used by the split-booking dialog (it `exclude`s the list instead) or the settings editor. `policyLocksNotify(defaults)` reads `defaults.policy` so every dialog locks **Email notifications** on (no note under it: the dialogs carry no explanation text, owner 2026-12-11). The phone styles it in `mobile.css` and gets no Address book button. A new surface that names recipients uses this, never a text field of addresses.
- Writing a helper the phone ALSO needs (a label, a verdict, a series shaper)? Put it in `asset-shared.js` / `chart-shared.js`, call it from both surfaces, add it to `tests/unit/assetSharedModules.test.ts`. Never paste a "change one, change both" copy into `mobile/` — that is how CQ-F024's four drifts happened.
- An absolute instant is rendered with `api.js formatDateTime` (or `formatShortDateTime`), which applies the operator's display timezone — never a bare `new Date(x).toLocaleString()`, which renders in the browser's zone. A standalone-tested module uses `typeof formatDateTime === "function" ? formatDateTime(x) : new Date(x).toLocaleString()`; `tests/unit/dateFormatterTimezone.test.ts` fails on an unguarded bare call (CQ-F017). A site that keeps its own shape (`toLocaleString(undefined, {…})`, any `toLocaleDateString` / `toLocaleTimeString`, bare ones included) merges the zone into its options — `Object.assign({…}, timeZoneOpts())`, or `var tz = typeof timeZoneOpts === "function" ? timeZoneOpts() : {}` in a standalone-tested module — and judges "today" / "same day" in that zone too (compare `toLocaleDateString("en-CA", tz)`, never `toDateString()`); the same test fails on one without it. `timeZoneOpts()` answers `{}` for a zone the browser's ICU cannot apply, so spreading it never throws. **Time axes are calendar arithmetic, and that is in the display zone too:** a chart's ticks, midnight lines, tooltips and caption go through `chart-shared.js → zoneParts` / `zoneMidnight` / `addZoneDays` / `zoneDayKey` (Intl-based; on "auto" they ARE the browser-local `Date` calls), never `setHours(0,0,0,0)` / `getHours()` / `setDate(+1)` — the desktop axis did until 2026-11-09 and every tooltip had to stay on the browser clock to agree with it (`tests/unit/chartTimeTicks.test.ts` pins it on Asia/Kolkata and across a DST change). Its `ZONE_EXEMPT` list is the deliberate exceptions, each with a reason: the table-sf date-filter label (a typed calendar date), and the Server Settings NTP card (the server's clock). Zone-less wall-clock editors (recurrence, maintenance, ops-calendar) are the exception (CQ-F014).
- Reuse `escapeHtml` / `mobileFormatDate` from `api.js` directly — they're global. Only fork a copy if your page genuinely doesn't load `api.js` (the setup wizard), or the module is a shared one its tests load standalone (the second class above), and leave a comment saying why.
- **"A dynamic value" includes attribute values, and includes ids you wrote yourself and read back.** The renderer that builds a `data-*` attribute, then a handler that pulls it out with `getAttribute` and feeds it to the next render, is a round trip that looks internal and isn't — CodeQL calls it `js/xss-through-dom`, and it caught exactly that in the chassis-diff panel in [public/js/events.js](public/js/events.js), where every cell was escaped and the `data-chassis-migrate` id on the button was not. Escaping the write side is enough and does not double-escape: the parser decodes the attribute, so `getAttribute` still returns the original value.
- Need a debounce on a desktop list page? Use `table-sf.js`'s `debounce`. On mobile, follow `debounceSearch` in `mobile/tabs.js`.
- Coloring a status surface? Pick the existing palette (`MONITOR_STATE_COLORS` for flat pills, `HEALTH_NODE_COLORS` for graph nodes) instead of minting new hex values.
- Putting a Notes field on a reservation form? Render the counter from `window.PolarisReservationNotes.hintFor(...)` and re-render it on hostname keystrokes as well as notes ones — both spend from the same 255. Never a fixed `maxlength`: the budget moves with the username and the hostname.
- Generating a MAC for a reservation? Call `window.PolarisPlaceholderMac.generate(prefix)` and pass the prefix off the IP-panel payload (`subnet.macPlaceholderPrefix`). Never hand-roll one — a MAC outside the configured prefix is invisible to discovery's adoption pass, which is the whole point of generating it.

---

## Active-alert indicator

**What it is:** "This device has something firing on it", in the colour of the worst active alert, on every surface that lists devices. Two shapes, one vocabulary: a **dot** where a row is tight (the desktop Assets list's Name column, the desktop search dropdown, the phone's search results) and a **word** where there is room to be explicit (the phone's asset cards and its asset-detail hero, both reading `Alerts` with a count). The desktop asset slide-over strobes its whole **Alerts tab** instead, which is the same statement in the shape that surface had available.

**Canonical implementations:** `alertSummaryDotHTML(summary)` in [public/js/app-search.js](public/js/app-search.js) — with `assetAlertDotHTML(asset)` delegating to it for callers holding a row, and `assetAlertStrobeColor` / `_alertSevRank` beside them. On the phone: `flagHTML` / `dotHTML` in [public/js/mobile/alerts.js](public/js/mobile/alerts.js). CSS is `.alert-strobe-dot` + `.page-tab.alert-strobe` in [public/css/styles.css](public/css/styles.css) and `.alert-flag` + `.alert-dot` in [public/css/mobile.css](public/css/mobile.css).

**Key conventions:**
- **Surfaces that draw it:** the Assets list Name column, the search dropdown, and each row of the asset-details Dependency Tree (`_depTreeNodeRow` in `public/js/assets.js`, beside the monitor-state pip, which it never replaces — the pip is STATE, the dot is ALERTS; pinned by `tests/unit/assetDepTreeAlertDotDom.test.ts`). And the asset-details Interfaces table's Neighbor cell (`_lldpNeighborInlineCell` in `public/js/assets.js`), beside the matched neighbor's name, from the `matchedAsset.alert` summary `GET /assets/:id/system-info` stamps in ONE `activeAlertSummaryByAsset` query — the first neighbor only, the one the cell names; pinned by `tests/unit/assetInterfacesTableDom.test.ts`. The tree row is a flex row, so `.dep-tree-row .alert-strobe-dot` zeroes the dot's own left margin.
- **It lives in `app.js`, not `assets.js`.** The search dropdown draws it and renders on every page, half of which never load `assets.js`. Anything new that needs it should call the `app.js` copy rather than guarding on `typeof`.
- **It strobes only while something is UNACKNOWLEDGED.** An acknowledged alert is still active and still marked — `.is-handled` — it has just stopped asking. A wallboard of pulsing dots nobody can quiet is a wallboard people stop looking at.
- **The colour is one vocabulary in three copies**, and they are pinned to each other: `ALERT_SEVERITY_RANK` in [src/utils/alertSeverity.ts](src/utils/alertSeverity.ts) (which also picks WHICH alert a multi-alert device is marked for, via `activeAlertSummaryByAsset`), `_alertSevRank` + the `--color-sev-*` tokens on the desktop, and `sevRank` + the `--md-sev-*` tokens on the phone. Changing the ladder is a three-file change; [tests/unit/assetAlertIndicator.test.ts](tests/unit/assetAlertIndicator.test.ts) and [tests/unit/mobileAssetAlerts.test.ts](tests/unit/mobileAssetAlerts.test.ts) exist to catch a device that reads amber on one surface and red on another.
- **The severity PALETTE is five tokens, one per level: `--color-sev-notice` / `-informational` / `-warning` / `-serious` / `-critical`** (styles.css `:root` + the daylight `:is(morning, noon, afternoon)` block), mirrored on the phone as `--md-sev-notice` / `-info` / `-warning` / `-serious` / `-critical`. EVERY browser surface that colours a severity reads them: the chart severity bands (`SEV_COLOR` in `chart-severity.js`), the `.badge-level-*` pills (text, fill and border all derived from one `--sev-c` per level), severity-referenced registry tags (`TAG_SEVERITY_COLORS` in `app-tags.js`), this dot (`assetAlertStrobeColor`), the acknowledge card (`SEVERITY_VAR` in `alert-ack-view.js`), the automations wizard and `.sev-select`. **Never paint a severity with `--color-accent` / `--color-warning` / `--color-danger` directly** — on the daylight themes the accent is the theme's amber or rust and the warning token sits a few degrees from serious, which made Informational, Warning and Serious read as three oranges (and the badges carry blue borders around amber text) until 2026-10-12. The dark family resolves to the theme's own accent / warning / danger; the daylight block pins five literals (slate / blue / red 0° · orange 24° · gold 47°), and the phone's daylight values equal the desktop's. [tests/unit/severityPaletteTokens.test.ts](tests/unit/severityPaletteTokens.test.ts) pins all three properties. Not part of it: the alert EMAIL / Teams hexes (`utils/severityStyle.ts`, no theme there) and the Down-state colours (`DOWN_SEV_COLOR`, deliberately apart from the miss amber).
- **An unknown severity falls back to the DANGER colour, never to none.** Polaris is still asserting something is wrong, and a colourless indicator understates it — the posture business rule 36 takes on an unresolved severity.
- **`prefers-reduced-motion` drops the animation on every copy** and keeps the colour, which carries the whole meaning. Both the desktop and mobile stylesheets do this; a new copy must too.
- **The dot is never a tap target.** In a search row or a table cell it sits inside something already clickable, and a second target a few pixels from the first is a mis-tap. Only the phone's `Alerts` WORD is interactive, because it is placed with room around it and it opens the alerts sheet.

## Capability-gated control (a verb the caller's role can't reach)

**What it is:** Withholding a control from an operator whose click could only 403 — and, for the ownership-dimensioned keys, withholding it PER ROW. Three shapes, one vocabulary: a `canX()` helper for a JS branch, a `data-*` attribute for markup that is gated wholesale, and a `canEditX(row)` predicate for a table whose rows have different answers.

**Canonical implementations:** `permAtLeast(key, level)` in [public/js/app.js](public/js/app.js) is the base check; every `canX()` shim beside it derives from it (`canManageAssets`, `canDeployAgent`, `canQuarantineAssets`, …). The attribute gates are applied in one loop in the same file (`[data-manage-assets]`, `[data-quarantine-assets]`, `[data-deploy-agent]`, `[data-perm-any="key:level,…"]` for the multi-key case). Per-row: `canEditSubnet(subnet)` / `canEditReservation(reservation)` / `canEditCredential(cred)` — all three the same three lines (fullwrite → true, below write → false, else `createdBy === currentUsername`). Row-level rendering reference: the Stored Credentials table in [public/js/server-settings-credentials.js](public/js/server-settings-credentials.js) (`_credsWritable` / `_credEditable` → per-row `disabled` + a `title` naming the owner).

**Key conventions:**
- **One key per act, not one key per page.** A control that pushes a MAC block reads `canQuarantineAssets()`, one that deploys the agent reads `canDeployAgent()` — never `canManageAssets()`, even though all three live on the assets page. When a route's gate moves (agent deploy → `agentDeploy` via `canDeployAgent()`, merge → `canMergeAssets()`, clear → `canClearAlerts()`, tagging → `canManageTags()` / `data-manage-tags` — business rules 43 and 141). **And one verdict per ROW where the key is tag-scoped (rule 141 (e)):** the server computes `canEdit` / `canQuarantine` / `canMaintain` on each asset, `canAcknowledge` / `canClear` on each alert, `canResolve` / `canRelease` (+ per-binding `inScope`) on each conflict, `canEdit` on windows, networks, reservations and stale alerts, `canEditLayout` on a site, `canMaintain` + each covering schedule's `canEdit` on `GET /assets/:id/maintenance-info`, the network's and each reservation's `canEdit` on `GET /subnets/:id/ips`; the page reads it through `canEditAsset(a)` / `canQuarantineAsset(a)` / `canMaintainAsset(a)` in app.js (Full Read-Write short-circuits; a row without the flag counts as reachable), `canEditSubnet` / `canEditReservation` prefer `row.canEdit` over the creator comparison, and `assets.js` goes through the `_canEditAsset` / `_canQuarantineAsset` shims so the by-name DOM harnesses (which eval single functions) keep working. The bulk bar greys its editing verbs with the reason when the selection holds an out-of-reach row (`_assetsUpdateBulkBar`); a conflict card says "Not yours to resolve"; a maintenance row "Not yours to change". Never re-derive tag matching in the browser. **The phone reads the same verdicts** (2026-11-04): `mobile/asset-detail.js` and `mobile/asset-edit.js` each carry a local `scopedVerb(key, flag, asset)` mirroring app.js `_scopedVerb` (the edit menu's `_ctx.asset`, the sheet's `_openAsset` as the default row), the alert lists check each row's `canAcknowledge` / `canClear` on top of the role, and `reservation-actions.js → canModify` prefers `row.canEdit` — a new per-device verb on either screen reads the flag there too, or the two screens drift., the client helper is the single place that follows it.
- **A SHORTENED ladder moves the client gate too, and forgetting is silent.** When a key loses its top rung, every `permAtLeast(key, "fullwrite")` in `public/` becomes a test no role can ever pass — the control simply stops rendering for everybody, including admin, with no 403 to notice. The 2026-09-22 catalogue sweep (rule 43d) moved 13 such calls across `app.js`, `assets.js`, `automations.js` and `automations-wizard.js` for `automationManagement`, `automationScripts` and `maintenanceManagement`. Grep `public/` for the key's name beside `"fullwrite"` as part of the same change, never after it.
- **A gate that names ANOTHER page's key is the same bug pointing the other way, and it is silent.** Too-loose gating announces itself — the operator clicks and gets a 403 toast. Too-strict gating, or gating on an orthogonal key, produces no error at all: the control simply is not rendered, and the role that *should* hold it never learns the feature exists. The MAC column's remove **×** in `macCellHTML` (`public/js/assets.js`) shipped gated on `canManageNetworks()` (`subnets:fullwrite`) against a route gated `assets:write`, so the built-in **assetsadmin** — the one role whose job is correcting a wrong MAC association — could call `DELETE /assets/:id/macs/:mac` all day and never saw the button, while the fix looked like a missing feature rather than a gate. When you write a `canX()` into a template, open the route it calls and read its `requirePermission` line; when a control is reported missing for a role, suspect the client gate before the route.
- **Disable and explain; don't silently vanish a row's verb.** A whole control an operator will never have goes away (the attribute gates hide). A verb they hold on OTHER rows stays visible and `disabled` with a `title` saying whose row it is — a button that disappears on some rows of one table reads as a rendering bug.
- **A read-only viewer still sees the state.** The credentials list renders for anyone at `read`; the agent panel's diagnostic rows render at `assets=read` and only the action strip is withheld. Seeing what is configured is not the same grant as changing it.
- **A verb gated on another surface's key — the firmware card is the example.** The Repository's own key (`firmware`) is read / write: `read` renders the tab, `write` renders upload / delete / make-primary / purge / Set login. The asset card's ONE verb, "Upgrade firmware to …", is NOT on that key: it checks `permAtLeast("assets", "write")` (operator decision 2026-09-26 — whoever may edit an asset may upgrade it), its facts render at `assets:read` like the rest of the slide-over, and `firmware:read` only decides whether the card links to the Repository. The hint names the rung it withholds ("needs Read-Write on Assets"). Business rules 43(g), 87.
- **The client gate is UX, never enforcement.** Every one of these has a route-layer twin (`requirePermission` / `requireOwnership` + `assertOwnership`), and the pair must be edited together — the same rule `NAV_ITEMS` and `pageRequiredPermission` follow.
- **Never gate on the role NAME.** `isAdmin()` and friends survive for the few places that genuinely display a role identity; a capability check on a name is wrong for every custom role and silently wrong after a rename.

## Floating-surface tokens (glass, elevation)

**What it is:** The one vocabulary every surface that floats above the page paints itself
with — modal, slide-over, context menu, button dropdown — plus the elevation shadows for
chrome that merely sits ON the page. Added 2026-09 when those surfaces went translucent;
before that each rule picked its own background and shadow.

**Canonical implementation:** the token block at the top of
[public/css/styles.css](public/css/styles.css). `--panel-glass-bg` (modal + slide-over body; 70% in every theme),
`--panel-glass-chrome` (their header/footer bands), `--menu-glass-bg` (every menu — the one exception is a `showRowMenu` opened ON a map canvas — `opts.overMap`, or any anchor inside `[data-menu-glass="map"]` such as the Device Map topology modal → `.row-context-menu.is-over-map` — which takes `--map-glass-bg` (70%), the same material as that modal's legend and Mouse controls panel, because 30% over bright OSM tiles read as a milky wash; anchor such a menu to the marker / shape, never the map element, or a click on the map can't dismiss it),
`--panel-glass-blur` (the `backdrop-filter` value all of them share), `--shadow-panel` (a
frosted surface floating free of a screen edge), `--shadow-control` (buttons, page search
and filter fields, anything small resting on the page), `--shadow-card` (the big opaque
content surfaces resting on the page — every card, the dashboard widgets, the map and graph
canvases, and `.chart-box`, the plot surface every SVG chart in the asset slide-over is drawn
into), `--shadow-pill` (badges and widget pills, nothing else) and `--shadow-tab-idle` (an
unselected page tab).

**Key conventions:**
- **Six elevation tokens, one per kind of surface — pick by what the surface IS.**
  `--shadow-panel` floats free over a scrim; `--shadow-md` floats over the page (menus,
  dropdowns, `.table-wrapper`); `--shadow-control` is small chrome resting on it;
  `--shadow-card` is a big opaque box resting on it; `--shadow-pill` is the tightest of
  them, for `.badge` and `.widget-pill` only (except the three daylight severity widget pills,
  which take no shadow — see § The pill family). A pill is not a control — it takes far less
  lift than `--shadow-control`, because at 0.72rem in a dense table anything blurrier
  reads as a smudge. It is also the one elevation defined per FAMILY rather than per
  theme (`:root` and the daylight base), since separating a tinted chip from the surface
  under it is the same job in every theme. **Page tabs** (`.table-tab`, `.page-tabs-glass
  .page-tab`, `.dashboard-tab` — every page-level strip, never the plain `.page-tabs` a modal
  or slide-over uses) all carry a drop shadow since 2026-10-08, by the user's call: the
  selected tab takes `--shadow-control`, every other tab `--shadow-tab-idle`, roughly half
  that weight, so an unselected tab reads as a chip and the selected one still sits above its
  peers. `--shadow-tab-idle` is per FAMILY like `--shadow-pill` (`:root` with a faint inset
  rim, the daylight base without). Each strip carries `padding: 6px 6px 0` for it: the
  strips scroll horizontally, so they clip to their padding box, and without that room the
  shadow above and beside the end tabs is cut; the bottom stays flush so the tabs sit on the
  strip's rule. `--shadow-sm` is retired — nothing in
  `public/` paints it, and it survives in the token block only because the portable kit
  declares it. A new card takes `--shadow-card`; reaching for `--shadow-sm` reproduces
  exactly the bug that retired it (a 4px blur at .10 alpha under a 300px-wide box is
  invisible on the daylight pair, so every card read as a flat cutout beside buttons and
  tables that clearly floated).
- **A wide surface needs two drop layers.** Across a card the 32px halo alone only tints the
  ground; the tight second layer is what draws the edge. `--shadow-panel` and `--shadow-card`
  both carry the pair for this reason, `--shadow-control` does not because at 20-36px tall a
  wide halo just muddies the ground.
- **Derive, never hardcode a new background.** The glass tokens are `color-mix()` declared
  ONCE on `:root`; a custom property substitutes `var()` at the element it is declared on, and
  every theme block also targets the root element, so each theme's own `--color-bg-*` values
  are what get mixed. A new theme inherits the glass for free — and a new surface takes
  `--menu-glass-bg` + `--panel-glass-blur` + `--shadow-panel` rather than inventing a mix.
  `.widget-export-menu` mixed its own `--color-bg-elevated` for exactly one commit, which was
  enough for it to silently ignore the next change to the shared token.
- **One glass mix for all three themes** (panels 70%, header/footer bands 40%, rail and cards
  30%, menus 30%, all on `:root`; the phone's nav bar 30%, cards 30%, sheets 40%). Nightfall used
  to run 8-10 points heavier, on the theory that dark glass needs more colour to hide what is
  behind it, and the daylight base re-declared thinner mixes; by the user's call (2026-10-06)
  nightfall matches morning and noon and the re-declarations are gone. The ONE per-family glass
  left is the selected chip (`--chip-glass-bg`), because it mixes a different COLOUR per family,
  not a different amount — see the chip bullet below.
- **An overlay wrapping a frosted surface must reach opacity EXACTLY 1.** Any value below it
  makes the overlay a backdrop root, and the child's `backdrop-filter` then samples nothing but
  the scrim. This binds every standalone overlay a stacking surface builds for itself, not just
  the shared `#modal-overlay`.
- **`backdrop-filter` makes an element a containing block for `position: fixed` descendants.**
  It was free to add to `.modal` and `.slideover` only because both already carry a transform
  for their reveal animation, so the fixed popovers mounted inside them
  (`.sf-multi-popover` in a TableSF header, `.monitor-confirm-popover`) were already resolving
  against the panel. Dropping either transform now moves those popovers.
- **`box-shadow` replaces, it does not compose.** Every `:focus` rule on an element carrying
  `--shadow-control` re-states the shadow after the focus ring, or the field visibly flattens
  the moment it is focused.
- **In the dark family the drop shadow is the inset rim.** The nightfall ground is `#0d0d1c`.
  Lightening nightfall's background family toward white was tried on 2026-10-15, at 20% and then
  at 5%, and rejected both times; so was a slight electric-blue tint on its glass. Leave nightfall's
  background values alone unless asked. So a black shadow has almost nothing to darken and stays invisible however far its alpha is
  pushed; `--shadow-control`'s and `--shadow-card`'s third layer is a 1px inset top highlight,
  and that is what actually reads as raised. Any future elevation token for the dark themes
  needs the same. It is worth saying plainly that a card in the dark family reads as raised
  only just — that is the ceiling, not a tuning miss, and the answer to "make it stronger" is
  a brighter rim, never a blacker drop.
- **A transparent box inside a frosted panel becomes a window.** `.tag-picker` declared a
  border and no background, which was invisible while modals were opaque and showed the
  blurred page through the tag chips the moment they were not. When adding a container inside
  a panel, name a background token even when the panel's own colour looks right.
  The Device Map topology modal's details aside (`.topology-info`) was the second case and
  the more visible one: a whole 320px column of detail rows read through the glass while the
  graph half beside it painted an opaque `--color-bg-secondary`, so the two halves of one
  modal looked like different materials. It now mixes `--color-bg-primary` at 90% — a pane
  that holds text wants a near-solid ground, not the panel's own 50/40% glass. The same
  modal's header band followed for the same reason (`#topology-overlay .modal-header`, 90%
  of `--color-bg-tertiary`): `--panel-glass-chrome` is the shared header value and it is fine
  over a modal's own scrolling body, but this header stands in front of a full-bleed graph, so
  the title, the endpoint search box and the icon row read through it. Both rules lift only the
  opacity of the theme's own token — never a literal colour — so a new theme keeps its palette.
- **The page ground carries a glow; nothing full-width may paint over it opaquely.** Since
  2026-10-06 the glow is painted by ONE fixed layer, `html::before` (`position: fixed; inset: 0;
  z-index: -1`), over the ground colour (`body`'s `--color-bg-secondary`, which propagates to the
  canvas; on the phone `html` paints `--md-surface` and `body` is transparent, or its own
  background would cover the layer). **Performance rule, measured:** every glow part is an
  `@property` with `inherits: false`, pulled onto that layer alone with an explicit `inherit`,
  and `--page-glow` / `--night-glow` are declared ON the layer, never on `:root`. When the parts
  inherited (and the tokens sat on `:root`), every frame of a 2-2.5 s glow turn restyled every
  element — on a 100-row Assets list (~4,200 elements) ~12 ms a frame, 1.6-2 s of style
  recalculation per turn; now 0.15-0.25 s and a steady 60 fps. `themeBandParity.test.ts` fails
  if a part inherits or a token returns to `:root`. Before 2026-10-06 `body` painted it
  (`background-attachment: fixed`). The glow is `--page-glow-color`
  (the theme's accent, except nightfall — whose glow is the sliding night layer below, moonlight blue `#6d97ff` at 25% — and noon, which takes sunlight yellow `#ffc928` because a terracotta
  wash on its near-white ground reads as rust) at `--page-glow-strength` (17.6% dark family, 12.3% nightfall, 11.2%
  daylight base, 24% noon; a wide horizontal ellipse, 140% × 60% of the viewport). **The glow is
  built from eleven `@property`-registered parts** (`--page-glow-y` / `-w` / `-h`, colours
  `-c0`..`-c3`, stops `-p1`..`-p3`, `-end`; registered at the top of styles.css AND mobile.css),
  because a gradient cuts on a theme change while typed custom properties interpolate.
  `:root` derives the four colour stops from `--page-glow-color` / `--page-glow-strength` on the
  straight line to transparent, so a theme that sets only those two paints the same two-stop
  wash as before. The parts are SET, transitioned and animated on `<html>`; only the layer reads them.
  **`html[data-glow-turn]` transitions the parts, on its own 2 s clock** — keyed on the attribute
  only a theme change sets (`_markGlowTurn`), NEVER on bare `html`: the app pages apply the saved
  theme from app.js at the end of `<body>`, after a first style pass with no `data-theme`, so an
  always-on transition played the dark base's glow into the real one on every page load (sky blue
  fading to noon's yellow; the night glow sliding in on nightfall) — user-reported, then measured
  live with a page-load sampler. The noon / morning / afternoon rules only narrow the list or set a
  duration, which does nothing without it (ease-in-out,
  no phase easing), NOT `html[data-theme-fading]` and not the 800 ms crossfade: at 800 ms the
  light moved while the whole page swung from white to indigo and could not be seen, and the
  fading attribute comes off at 880 ms, which would CANCEL a longer transition (a property
  leaving `transition-property` jumps to its end). So the palette and the band land together and
  the light drifts on after them. Verified live in the dev app over CDP, not only in a frozen
  mock. **Morning
  sets the parts, never a whole `--page-glow`: a sunrise rising from the BOTTOM centre**
  (y 100%, 140% × 75%, a warm-white core through gold into an orange haze that is gone by
  mid-screen; lightness is what reads on its mid-tone parchment, and the accent, a vivid orange
  alone and pale gold all vanished into it). So the turn to noon climbs the sun from the bottom
  edge to noon's top wash over the glow's 2 s, and ROUNDS on the way: morning's oval → a
  circle by 12.5% (0.25 s), HELD round to 75% (1.5 s), at CONSTANT width — only `--page-glow-h`
  moves, up to the oval's own width (`140vw`; a `65vmin` circle read as the glow narrowing) — → noon's oval, as the `page-glow-round` keyframe animation on
  `html[data-glow-turn="morning-noon"]`. A transition only runs start → end, so a mid-point shape
  needs keyframes. **Morning's red band (`--page-glow-c2` / `-c3`) lasts 1 s of that climb**
  (by the user's call, 2026-10-16): the second animation on the same rule, `page-glow-band-fade`
  (2 s, linear), holds morning's colours to 30% (0.6 s) and eases them to noon's by 50% (1 s);
  `html[data-glow-turn="morning-noon"][data-theme="noon"]` drops c2 / c3 from the noon list for
  the turn, for the same outranking reason, and the end frame is noon's own value (`#ffc928` at
  24% × 0.629 / 0.286), so nothing jumps. The theme script (`_markGlowTurn`, both app.js files) holds `data-glow-turn`
  (`"<from>-<to>"`) for `GLOW_MS` = 2000, because `data-theme-fading` comes off at 880 ms and
  would cut the animation short; the noon rule leaves `--page-glow-w` / `-h` out of its
  transition list, because a running transition outranks an animation and would flatten the
  circle. **The main glow's size is in viewport units (`140vw 75vh` etc.), registered as
  `<length>`, never percentages**, though both paint the same oval: Chromium rejects a
  `radial-gradient` ellipse size that mixes percent and length (`calc(70% + 230px)`), which is
  what a %-to-vmin animation passes through, and it drops the WHOLE background to `none`, both
  glows gone for the turn. Caught live over CDP; a frozen-mock check never sees it. A theme that overrides `--page-glow` whole goes back to cutting.
  **Morning's dawn ring (2026-10-26, desktop only):** a third layer, `--dawn-ring`, the pre-dawn
  sky still in the corners — `--dawn-blue` `rgb(118,128,220)` (the theme band's pre-dawn stretch,
  just left of morning's gold, a violet slate ~235°, lightened for parchment) at 70% as
  `--dawn-ring-c`, ONE registered `<color>` part (transparent everywhere but morning, appended
  LAST to every glow transition list so it fades with the turn; its curve and duration are the
  lists' wrap-around first entries). It is the SUN's ellipse, not its own shape (by the user's
  call: "the same shape as the other glows"): sized `calc(var(--page-glow-w) * 0.78 + 250px)` ×
  `calc(var(--page-glow-h) * 0.78 + 250px)` at the sun's anchor, transparent at that size and
  full blue at `calc(var(--page-glow-w) * 1.38 + 250px)` along the ray — 250px past the line the
  warm glow clears (78%) and 250px past the sun's 138% line, the one through the top corners
  (`sqrt((50/140)² + (100/75)²) = 1.38`, vw and vh cancelling). Every size is a length, never a
  % mix (the blank-background trap above). It is the LAST layer of `--page-glow`, UNDER the
  sun's glow, so where they overlap the sunlight lies on the sky. The phone (mobile.css) has no
  dawn ring.
  **The standalone pages show the glow too** (2026-10-26): `login.html`, `signed-out.html`,
  `alert-ack.html` and `setup.html` load styles.css, so the layer paints, but their full-screen
  wrapper (`.login-wrapper` / `.ack-wrapper` / `.setup-wrapper`) used to fill
  `--color-bg-secondary` over it. The wrappers have NO fill: `body` already paints that ground
  under the layer. A new standalone page's wrapper stays unfilled.
  **Nightfall's glow is a second, SLIDING layer** (`--night-glow`, MOONLIGHT BLUE at 25%,
  `rgba(109,151,255,.25)` — `#6d97ff`, the electric `#2f6bff` with 30% white — with four registered
  parts: `--night-glow-x`, its size `--night-glow-w` / `--night-glow-h`, and `--night-glow-c`, ONE
  `<color>` that is that same blue EVERYWHERE — parked on noon (the `:root` default), at rest on
  nightfall and its afternoon waypoint, parked on morning — so the glow never changes colour and
  the turns move only its position and size (by the user's call, 2026-10-06). History, so it is
  not re-proposed: white 35% throughout (too bright at rest, replaced the same day); before that a
  white 35% slide-in cooling into this blue at a fainter 12.3%; before that an electric blue
  whitening to 50% on the way out. The colour
  stays registered and in the transition lists, so a future colour turn is one value per theme.
  Parked it is also HALF size (70vw × 30vh desktop, 90vw × 33vh phone, against 140vw × 60vh /
  180vw × 66vh). **Its SHAPE is a keyframe animation, after the sun's rounding:** a CIRCLE while
  it slides, an oval at rest (by the user's call, 2026-10-06). `night-glow-in` (2.5 s, on
  `html[data-glow-turn="noon-afternoon"], html[data-glow-turn="afternoon-nightfall"]` — ONE
  rule for both legs, so the waypoint's value change does not restart it) is a circle from the
  first frame, held to 75%, easing into nightfall's oval over the last quarter as it lands;
  `night-glow-out` (2 s, `nightfall-morning`) mirrors it, rounding over the first quarter and
  leaving as a circle. The circle keeps the width and the height matches it, as the sun's does;
  the width still grows half → full, its 75% / 25% frames on the sine the size used to
  transition on (129.8vw desktop, 166.8vw phone). Morning's literal 12.5% windows were
  rejected because the glow is on screen only from 27% of the slide-in and until 73% of the
  slide-out, so the change would be invisible. Two rules keep it working, both the sun's:
  `--night-glow-w` / `-h` are in NO transition list (a running transition outranks an
  animation; `themeBandParity.test.ts` checks every list), and they are viewport-unit `<length>`s,
  never percentages (a %-to-vw frame is the mixed calc() that blanks the background). A stronger
  blue was tried first and still
  read as nothing over the grounds crossed mid-turn. The colour takes a gentle sine curve
  (`cubic-bezier(0.37, 0, 0.63, 1)`), inert while it is one value everywhere (a
  late/early colour curve was tried and replaced at the user's call); position keeps the
  ease-in-out on the way in and takes its exact REVERSE on the way out
  (`cubic-bezier(0.8, 0, 0.6, 1)`, in the morning rule), so the exit is the entrance played
  backwards. On the same curve both ways the exit looked ~40% faster — big and already on screen,
  so you saw the fast middle, gone in 1.05 s against the entrance's 1.46 s on screen; mirrored,
  both are on screen 1.46 s. The curves are per-property lists in `transition-property` order with the night
  glow's colour LAST, because a rule with a shorter property list (noon's) cuts the
  inherited list to fit); nightfall turns the main glow off
  (`--page-glow-strength: 0%`) and centres it. It is parked just past an edge everywhere else:
  left on noon (−100% desktop / −130% phone) and right on morning (200% / 230%). **The afternoon
  waypoint carries NIGHTFALL's glow values** (main strength 0%, y 145% / 150%, night x 50%,
  strength 12.3%), never half-way ones: the turn from noon starts ONE glow transition on its
  first leg, and the second leg changes nothing, so it runs on unbroken. Its durations are a per-property list on `html[data-glow-turn][data-theme="afternoon"]`: the main glow's eleven parts take the palette's 1.6 s, so the sun is down and gone as the red turns to blue (by the user's call, 2026-10-16), and the night glow's two keep 2.5 s (the slide-in, which the user had lengthened from 2 s). A half-way value
  restarts the glow at 800 ms and lurches. "Just past"
  matters: the visible radius is 70% of the ellipse's horizontal radius (~98% of the width
  on desktop, ~126% on the phone), and parking further out spends the fast first half of the
  ease off-screen. The afternoon waypoint keeps noon's sunlight HUE (`#ffc928`), not its clay
  accent, so the fade never turns into a colour change — and noon's glow SINKS DOWN AND AWAY while
  it fades: nightfall (and afternoon) park the transparent main glow below the bottom edge
  (`--page-glow-y` 145% desktop / 150% phone, just clear of a visible half-height of 42% / 46%;
  until 2026-10-16 it rose away above the top edge, −45% / −50%). The night glow's HUE never changes during
  any of this; its position and strength move, and the ground under it is crossfading too. Two destination rules say
  what must NOT move, each a jump made while the jumping thing is invisible:
  `html[data-theme="noon"]` drops `--night-glow-x` (back from the right edge to the left; animated it
  would sweep the page), `html[data-theme="morning"]` keeps only `--page-glow-y`, the four colours and the
  night glow's two parts (keyed on the destination theme alone, since the transition outlives the
  fading attribute; a transition takes its property list from the after-change style). The transparent main glow takes the sunrise's shape at once and RISES from below the bottom edge (nightfall's parked 145%) to its 100%, ease-out (`cubic-bezier(0.22, 0.61, 0.36, 1)`, first in that rule's curve list), its colours and red band fading in as it comes, while the blue slides out right (by the user's call, 2026-10-16; it used to fade up in place). Because the glow is two layers, `body` sets
  `background-repeat` / `background-attachment` as LONGHANDS — in the shorthand, `no-repeat fixed`
  binds to the layer it follows and the other would scroll and tile. A sticky band pinned at the top of the page sits exactly where the
  glow is brightest, so `.page-top-sticky` (the wrapper that pins a page's header AND its tab
  strip together — Dashboard, /dash, Server Settings, Integrations; the header draws no rule of its own, the
  tab strip's bottom border is the bar's one line) is UNFILLED — it never paints a box of its own. It casts NO shadow
  either: a bottom-only `box-shadow` on it was tried and dropped on 2026-10-08 — its blur still
  outlined the bar as a faint box over the glow. Its CONTENTS carry the shadows instead. Since 2026-10-15 the
  page title, the global search field and the account badge (username, caret, avatar, role pill) carry the
  RAIL's lift, so the header sits at the same height as the sidebar and the Server Settings folder card:
  `--shadow-lift` (the sidebar's cast, halved in strength and blur to 12px / 2px, as a ring; spread stands in for the rail's sideways offset) on
  boxes and `--shadow-lift-text` on text. These are theme-independent like the rail's rgba, and declared on
  `:root`. **Since 2026-10-16 the CONTROLS take the lighter `--shadow-lift-control` / `--shadow-lift-control-text`** (6px blur / 3px spread — half the card ring): the global search (and its focus ring), the account badge's name, avatar, role pill and caret, and the page-level buttons below; the page title, cards and folder tabs keep `--shadow-lift`. The caret takes the same pair as `drop-shadow()`s. **Off-card shadow standard (2026-10-26):** everything on the page ground — in `.main` but outside the page card, a map canvas, a slide-over or a modal — lifts with the rail family (even rings, no offset, neutral), one step per kind, and sits ABOVE the card and its ring cast: **buttons** `--shadow-lift` (the card's own ring), **fields** (inputs, selects, the Application Map filter box) `--shadow-lift-control`, **loose text and checkboxes** `--shadow-lift-control-text` (its `drop-shadow()` pair on a checkbox or a bare icon's svg). The off-card clusters: `.page-header-actions` (a section's own header included, e.g. Users → Roles), `.page-actions-row`, `.table-head-controls`, `.appmap-toolbar`, `.map-toolbar` and a page-level `.main > .filter-bar`; each is positioned at `z-index: 1` (the pinned header is already at 1050, `.filter-bar` at 20). ON a surface — the card, tables, slide-overs (their `.filter-bar` included), modals, menus — controls keep `--shadow-control`; buttons on a map canvas keep the map's tight cast (`--map-btn-shadow`, `--topology-btn-shadow`). **Since 2026-10-27 buttons on a PAGE CARD take that same map cast** (`.card` / `.kpi-card` / `.folder-card` / `.settings-card` / `.integration-card` / `.empty-state-card` / `.dashboard-widget` `.btn`; `--map-btn-shadow` is declared on `:root` for them), declared before the off-card rules so a cluster on a card's edge still takes `--shadow-lift`; modals and slide-overs mount on `body` and keep `--shadow-control`. A neutral row verb (Edit, Resend) is `btn-secondary` — the Refresh button's tone — never a bare `.btn`, which has no fill and shows the browser's grey. Never mix the families within one off-card strip.
  This applies on every `.page-header`, frozen or not. `--shadow-text` is the general token for loose text and glyphs on the page ground
  (`--shadow-control`'s counterpart for things with no box); the Application Map toolbar uses it on
  its labels and status, and as `drop-shadow()` on its native checkboxes and icon-button svgs, and
  gives its select `--shadow-control`. Never `filter:
  drop-shadow()` on the bar or `.page-header` — that makes it the backdrop root of the frosted
  "Dashboards ▾" menu and doubles the buttons' own shadows. (`.dashboard-tabs[hidden]` needs its own
  `display: none`: the strip's `display: flex` beat `[hidden]`, so with one dashboard an empty strip
  drew its bottom border as a stray rule under the bar.) A 70% `--color-bg-secondary` tint was tried and rejected on 2026-10-04: it read as a
  dark box sitting on the glow. Since 2026-10-06 content scrolling under it VANISHES behind a
  **curtain**, `html[data-page-top-curtain]::after`: a second copy of the page's own ground (body
  colour + the glow layer's gradients, `background-attachment: fixed`), so it is invisible where
  nothing is under it. It is a plain `position: fixed` box with MEASURED insets — top of the
  viewport, the bar's height (`--page-top-h`) and the content column's left edge (`--page-top-l`),
  both set on `<html>` by `public/js/page-top-curtain.js` (ResizeObserver, re-measured on resize,
  NEVER on scroll; registered `inherits: false`), which also sets the `data-page-top-curtain`
  switch. It was first anchor-positioned to the bar, and Firefox — which scrolls on its
  compositor — moved the anchored curtain WITH the scroll until the main thread re-ran layout:
  content showed through the bar on every scroll and vanished a moment later (user-reported the
  same day it shipped; headless Edge, headless Firefox and a CDP screencast all failed to show
  it). Never put a scroll-linked position on it again; the bar does not move, so nothing has to
  follow it. z-index 1049 (one under the bar), and
  masked to a `--page-top-feather` (1.5rem) fade below the bar — inside the bar's own
  margin-bottom, so at rest it covers empty page. The exception is a bar holding a `.table-head-row` over a `.folder-card` (Server Settings). There the bar has no margin-bottom and the curtain is OFF: the card's panels scroll inside the card, so nothing ever passes under the bar, and the curtain would only hide the card's top cast (canon-tables-lists.md, "Table head row + folder tabs") (canon-tables-lists.md, "Table head row + folder tabs"). The curtain also has a short fade-in on its left edge so the
  sidebar's shadow is not cut. It lives on `<html>`, not the bar, because the glow's animated
  parts are `inherits: false` and only html's own pseudo-elements can `inherit` them; this way it
  turns with the theme frame for frame. The bar reaches up over all of `.main`'s top padding
  (`margin-top: -2rem; padding-top: 2rem`, 1rem at ≤700px) so its resting top IS its sticky top:
  reaching only half way made the header slide 1rem on the first scroll — and it is what lets a
  measured, unmoving curtain be correct at every scroll position. Without the script (or
  ResizeObserver) the curtain is off and the old fallback runs — a bare `blur(20px)` on the bar's
  `::before`, which the curtain switch turns off. That blur must NOT borrow `--panel-glass-blur`'s `saturate()`:
  saturation deepens the glow's colour under the bar and the box reappears with no fill at all.
  It is on the `::before`, never on the element: a `backdrop-filter` makes its element the
  backdrop root of everything inside it, and the frosted "Dashboards ▾" menu that drops out of
  that header would then blur only the header and go clear over the widgets. Any new sticky bar
  follows the same pattern. The phone still carries only the blur recipe (canon-mobile.md §
  Elevation and the page glow) — the curtain is desktop-only so far.
- **The sidebar is frosted glass** (since 2026-10-04): `--rail-glass-bg` (its own
  `--color-bg-tertiary` at 40%, 30% daylight — ten points under `--panel-glass-chrome`, a token of its own so the modal header bands are not moved with it) + `--panel-glass-blur`, so the page glow shows through
  the rail. The blur is on `.sidebar` ITSELF, the one exception to the `::before` rule, because
  the rail scrolls (`overflow-y: auto`) and an absolute pseudo-element would scroll away with the
  nav. That is safe only while nothing frosted or `position: fixed` mounts inside the sidebar —
  every menu, popover and tooltip appends to `body` today. A flyout added INSIDE the rail would be
  backdrop-rooted to it (its glass goes clear over the page) and positioned against it; mount it
  on `body` instead.
- **Cards wear the sidebar's glass** (since 2026-10-04): `.card`, `.kpi-card`,
  `.integration-card`, `.empty-state-card`, `.settings-card` and `.dashboard-widget` paint
  `--card-bg`, which is `var(--rail-glass-bg)`, so a change to the rail's tint moves the cards with it. The user asked for the cards to match the
  navigation rail, not the other way round. A one-commit attempt to paint the rail in the cards'
  `--color-bg-primary` was reverted. Cards take the TINT WITHOUT THE BLUR: behind them is only
  the page ground and the glow, and blurring a smooth gradient changes nothing. A
  `backdrop-filter` on a card would also make it the containing block and backdrop root for its
  widget menus and Leaflet panes. A new page-level card takes `--card-bg`. `.chart-box` does NOT,
  because it lives inside the frosted asset slide-over, where a translucent plot is a window onto
  the page (the `.tag-picker` / `.topology-info` lesson above).
- **List tables wear it too** (since 2026-10-04): `.table-wrapper` and `thead th` paint
  `--rail-glass-bg` (the two tints stack, so the header still reads a step denser than the
  rows). The wrapper takes the tint without a blur, for the same reasons as the cards. A sticky
  header needs a blur to hide the rows scrolling under it, and that blur lives on `thead::before`
  (canon-tables-lists.md § frozen header). Inside `.modal` / `.slideover` a table keeps its
  opaque `--color-bg-primary` / `--color-bg-tertiary` grounds.
- **A page-level table outside a folder card is FROSTED, not tint-only** (2026-10-27). The
  tint-only wrapper read as a paler material than the folder card beside it — the
  `--panel-glass-blur` `saturate()` is what warms the folder card and the rail — so the Users
  page's three tables sit in a `.glass-table-card` (styles.css): border, radius and
  `--shadow-lift` on the card, the glass + blur on its `::after` behind the content (the
  `.folder-card::after` idiom — never on an ancestor of the TableSF popovers), and the
  `.table-wrapper` inside dropping its own chrome. Use it for any new page-level table that is
  not in a `.folder-card`; do not reach for `.folder-card` itself on a page with several
  stacked sections (it makes the page a viewport-tall flex column).
- **An `.ip-table` header on the daylight family is `--color-bg-secondary`** (2026-10-27), the
  darkest page tone, because `--color-bg-primary` is the LIGHTEST there and the band read paler
  than the card it heads (the Capacity Advisor, the network IP list). Nightfall keeps
  `bg-primary`, already darker than its surface. Opaque either way — the header is sticky.
- **The lit bulk bar's buttons take `--map-btn-shadow`** (`.bulk-bar:not(.bulk-bar-idle) .btn`),
  the Device Map / Application Map cast, so "these will act now" reads at a glance; a
  disabled button stays flat.
- **So do the table's tabs and bulk bar.** The idle `.bulk-bar` and the `.table-tab:hover` /
  `.table-tab-add:hover` states take `--rail-glass-bg`. The active `.table-tab` and the selected
  `.bulk-bar` take `--chip-glass-bg` (`--color-bg-elevated` at 70% in the dark family; `--color-surface` at 55% on the daylight base, because the surface mix all but vanished on nightfall's near-black), so they still stand out. Active tabs add a `--color-border` hairline and an inset top rim, with `--panel-glass-blur`
  on top. The bulk bar is sticky and the table scrolls under it, so its blur is real; it lives
  on `.bulk-bar::before`, because the bar's Type / State / Monitoring menus are frosted and a
  `backdrop-filter` on the bar would backdrop-root them. A tab holds nothing frosted or fixed,
  so its blur is on the tab itself. A page's `.page-tabs` strip opts into the same look with
  the `.page-tabs-glass` modifier: rounded-top chips, glass on hover, and the frosted
  surface chip with the accent underline when active. The strip scrolls instead of wrapping.
  Every page-level strip wears it: Automations (`#auto-tabs`), Server Settings
  (`#settings-tabs`), IPAM (`#ipam-tabs`) and Integrations (`#integration-tabs`). The
  Dashboard's own `.dashboard-tab` strip (rendered by `dashboard.js`) copies the same rules
  rather than the modifier, because its tabs carry a grip, rename input and remove button. It
  is a modifier, not a change to `.page-tab`, because that class is also every modal's tab
  strip.

## The pill family (every status pill, one look) — and toasts

**What it is:** One shape and one colour recipe for every status pill in the app (2026-10-27).
Before it, `.badge` drew a 10–12% tint with a hand-picked border per class and per theme
family, `.hue-pill` (roles, tags, regions) an 18% tint with a border off a lightness-clamped
label, and a dozen other pill classes plus ~15 inline-styled spans in `assets.js` each drew
their own — 3px, 4px, 10px and 999px corners, outline-only or 30% fills, some with the pill
shadow and some without. A role pill and the Status pill beside it read as two objects, and a
bright label ("Missed" in `#f57f17`) all but vanished on daylight.

**Canonical implementation:** the "The pill family" block directly under `.badge` in
[public/css/styles.css](public/css/styles.css):
- **Shape** (the non-`.badge` classes; `.badge` carries it already): `border-radius: 99px`,
  1px solid border, `--shadow-pill`, weight 600, padding 2px 8px at 0.72rem, a small size
  1px 6px at 0.66rem (`.capacity-pill-sm`, `.vip-badge`, `.sfl-badge`, `.advisor-cold-badge`,
  `.address-primary-badge`). `.tag-chip` takes only the radius (it is a larger, removable chip).
- **Colour** — the `.hue-pill` recipe derived from each class's own LABEL colour
  (`currentColor`): an 18% fill, the glyphs repainted through `-webkit-text-fill-color` with
  their OKLCH lightness clamped into `--hue-label-l-min/-max` (≤ 0.5 daylight, ≥ 0.78
  nightfall — `-webkit-text-fill-color` because only outside `color` does `currentColor` mean
  the element's own colour), and a border at 45% of the clamped label. `:root` + `:not()` lift
  it above every per-class and per-theme rule wherever they sit, so those rules now supply only
  the label colour; their old `background` / `border-color` values no longer paint.
  **One deliberate exception (operator decision 2026-10-29):** on the daylight themes,
  `.widget-pill-orange` / `-amber` / `-red` (the dashboard's Serious / Warning / Critical) keep
  nightfall's label band (≥ 0.78) and draw the border at the FULL label instead of 45%, with no
  `--shadow-pill`. Warning's label is `#a67c00` with the clamp released. They are outranked only
  by a `:root:is(theme) .widget-pill.widget-pill-*` block in the widget-pill section of
  `styles.css`; polaris-ui-canon → canon-charts-widgets.md has the reasoning. Do not fold them
  back into the shared recipe.
- **Members:** `.badge` (every `badge-*`), `.capacity-pill`, `.advisor-pill`, `.widget-pill`,
  `.fw-pill` (+ `fw-binding-` / `fw-role-` / `fw-warn-` / `fw-orphan-` / `fw-engine-pill`),
  `.integration-type-badge`, `.vip-badge`, `.dep-tree-source-tag`, `.dep-tree-override-tag`,
  `.address-primary-badge`, `.sfl-menu .sfl-badge`, `.advisor-cold-badge`, and `.tag-chip`
  when it is not a `.hue-pill`. **Excluded:** `.hue-pill` (the same recipe from its raw
  `--hue`), `.badge-monitor-passive` (outline-only — its empty fill is the meaning), and things
  that are not status pills: `.mac-badge-count` (a solid count bubble), the calendar chips, the
  account badge.
- **A computed colour** (a chart line's colour, a state colour chosen in JS) is
  `class="badge hue-pill" style="--hue:…"` — the LLDP role / capability
  tags, "unmatched" / "overridden", the HA role / health and FortiLink / Authorization badges
  and the SD-WAN health-check / member chips in `assets.js` all are. Add `hue-strong` for the
  selected chip of a set, and `text-transform:none` when the label is an identifier (`.badge`
  capitalises its first letter).
- **Not pills:** the interfaces table's type tag beside a port name (`typeBadge` — Physical /
  Aggregate / VLAN / Member / Sub-interface / the bundle kinds) is `class="hue-pill
  iface-type-tag"`: the `.hue-pill` colours on a small 3px-radius rectangle, no `.badge`, no
  shadow, like `.vlan-pill`. The user asked for it back as a rectangle (2026-10-28); do not
  fold it into the pill family.
- **The Capacity Advisor's reason boxes** (`.capacity-reason-ok|watch|amber|red`) take the same
  recipe at box size: one `--cap-c` per severity, an 18% fill, the border at 45% of the clamped
  colour.

**Toasts** (`.toast-success|error|warning|info`, built by `showToast` in `api.js`) are the same
recipe on the floating-surface glass: one `--toast-c` per type, an 18% tint layered over
`--panel-glass-bg` with `--panel-glass-blur` on the toast itself (it holds no fixed children),
the text in the clamped colour, the border at 45% of it. `warning` and `info` had no rule before
and floated as bare text — every type `showToast` is called with needs a rule here.

**When adding a new instance:** reuse `.badge` + the closest colour class, or `badge hue-pill`
with `--hue` for a computed colour. Never an inline fill, border, radius or font size on a pill,
and never a new pill class — if one is truly needed, add it to BOTH selector lists of the
family block (shape and colour) in the same commit.

## Settings-card layout (one card, a fixed row, or a reflowing deck)

**What it is:** how the cards on a Server Settings tab are arranged. `.settings-card` is the
box itself (the `--shadow-card` surface above); three container classes decide whether cards
stack, sit in a fixed row, or reflow with the window.

**Canonical implementation:** the three containers in
[public/css/styles.css](public/css/styles.css), each built by a tab renderer in the Server Settings tab files —
[public/js/server-settings-ntp-web.js](public/js/server-settings-ntp-web.js) (the Web Server deck),
[public/js/server-settings-maintenance.js](public/js/server-settings-maintenance.js) (the Maintenance row of four):

| Container | Layout | Use it when |
|---|---|---|
| *(none — bare `.settings-card`)* | full-width, stacked | one card, or a card holding a wide table |
| `.settings-cards-row` | grid, exactly 2 columns, no reflow | two cards that belong side by side at every width |
| `.settings-cards-row-4` | grid, 4 columns → 2 under 1300px viewport (`minmax(0, 1fr)` so a long token cannot widen its column) | a fixed set of four short cards — the Maintenance tab's Backup / Restore / Backup History / Scheduled Backups |
| `.settings-cards-flow` | `columns: 360px 3` — up to 3 columns, min 360px each, count chosen by the browser | a deck of independent cards of differing height (the Web Server tab) |

**Settings card severity edge.** A settings card that can raise a problem adds
`severity-edge severity-edge-<ok|watch|amber|red>` (suffix from
`_capacitySeverityCssClass`): a 3px left border in accent / warning / danger for
watch / amber / red. **`ok` draws no edge** (2026-10-27, by request) — the plain
1px `--color-border` hairline all the way round, so a thick edge always means
something is happening; the ok rule comes after the width rule below so it wins
at equal specificity. Wearing it today: Database (`#capacity-card`), Capacity Advisor (amber
while it has changed rows), Platform Lifecycle, Scheduled Backups
(`#bksched-card`, toggled red by `loadBackupSchedule` on `lastError`) and the
HTTPS Certificate card (amber under 30 days, red under 7). A new card that grades
itself takes the same classes **and an `id`**: the Maintenance tab's
`renderCardAlertSummary` builds its **Needs attention** strip by querying the
amber/red edges on the page (only cards with an id count, so the strip never
counts itself), taking each card's `<h4>` as its name and scrolling to it on
click. A card that grades after an async load calls `renderCardAlertSummary`
again once it has set its class. The 3px width is restated as
`.settings-card.severity-edge` (2026-10-26): `.settings-card`'s later
`border: 1px solid` shorthand, at the same specificity, had been resetting the
edge to a 1px hairline while the two-class colour rules survived. The strip lies
flat in the folder card like the cards around it (`box-shadow: none`).

**Key conventions:**
- **A tab with more than three cards wants `.settings-cards-flow`, not a `-row` class.** The
  `-row` grids assign a card to a fixed slot, so a fourth card means another hand-written
  container and another breakpoint. `columns: <width> <count>` states the two things that
  actually matter — the narrowest a card may be, and the most columns worth having — and the
  browser derives the count from the space it has. That is one declaration instead of a
  media query per screen size, and it degrades to a single column on a phone for free.
- **Column flow, not grid, when the cards differ in height.** A grid row is as tall as its
  tallest member, so on the Web Server tab (nginx Proxy is roughly twice HTTPS Certificate)
  every short card in that row would trail a column of dead space. Multi-column flow packs
  vertically instead. The cost is reading order: cards fill down each column, not across, so
  only use it where the cards are genuinely independent — a deck of settings cards is, a
  numbered sequence is not.
- **Every card in a flow container needs `break-inside: avoid`** (and the `-webkit-` prefixed
  form, which Safari still reads). Without it a card taller than the balanced column height is
  sliced down the middle across two columns, header in one and buttons in the other.
- **A full-width banner stays outside the container.** The Web Server tab's
  not-Polaris-managed drift banner is concatenated ahead of the deck, not inside it, so it
  spans the tab instead of becoming a fourth card.
- `.settings-card`'s own `margin-bottom: 1rem` is the vertical gutter in a flow container and
  is zeroed inside the `-row` grids, which use `gap` instead. A new container class must pick
  one of the two, not both.

## Theme-paired image asset with one resolver
