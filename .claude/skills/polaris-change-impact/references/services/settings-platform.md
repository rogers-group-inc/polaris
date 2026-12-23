# Services — settings, branding, backup/update, events, nginx, dash, icons

Per-service touches (What it owns / Public API / Cross-service deps / Used by / Invariants / When changing this), verbatim from TOUCHES.md. Code references are `path/file.ts → symbolName()` — grep the symbol.

## services/appIconService.ts

**What it owns:** The PWA home-screen icon set, rasterized from the branding logo with `@resvg/resvg-js` (an SVG canvas of the target size embeds the source bitmap as a `data:` URI). Also owns `ICON_SPECS` — the allowlist `routes/pwa.ts` matches request paths against — and the icon-set version stamp used as the manifest's `?v=` cache-buster and the icon ETag.

**Public API:** `ICON_SPECS`, `findIconSpec`, `renderAppIcon`, `getIconSetVersion`, `resolveBrandingLogoFile`, `__resetIconCacheForTests`

**Cross-service deps:** `brandingService.getBranding` (source logo + defaults), `utils/imageMagic.detectImageMagic` (re-sniff on read), `utils/paths` (`UPLOADS_DIR`, `PUBLIC_DIR`), lazy `@resvg/resvg-js`.

**Used by:** `src/api/routes/pwa.ts` only (`GET /manifest.webmanifest` for the version, `GET /icons/:file` for the bytes).

**Invariants:**
- **Nothing here throws.** Every failure rung — unresolvable `logoUrl`, path outside `UPLOADS_DIR`, missing file, non-image bytes, WebP, resvg failure — degrades to the shipped `public/img/brand/polaris-symbol-dark.png` (the light-inked mark — the icon canvas is dark). A branding mistake must not break the manifest or the icon a push notification renders with.
- The cache key includes the logo file's **mtime**. The upload route writes a FIXED filename (`custom-logo.png`), so `logoUrl` never changes on re-upload — mtime is the only invalidation signal and is load-bearing.
- `resolveBrandingLogoFile` takes the **basename** and then asserts the resolved path is still inside `UPLOADS_DIR`. The `branding` Setting row is operator-writable and is the only untrusted input in this service.
- The `@resvg/resvg-js` import is **lazy** (inside `renderAppIcon`) so a missing per-platform native binding degrades to the raw logo instead of failing module load and taking every route in the process with it.
- resvg cannot decode an embedded **WebP**, and the branding upload route accepts WebP — that fallback is expected behavior, not an error.

**When changing this:**
- Adding a variant/size means adding to `ICON_SPECS` (the route allowlist) AND to the manifest's `icons` array in `routes/pwa.ts`. Never let the route accept a caller-supplied size — resvg would allocate an unbounded canvas.
- The cache is process-local and assumes `POLARIS_ROLE=web` stays single-instance (`deploy/polaris-web.service` is not a templated unit). If web ever becomes multi-replica, this is still correct — just N caches instead of one.

---

## services/brandLogoService.ts

**What it owns:** The composite of the operator's logo with the Polaris symbol on its bottom-right corner (`branding.logoAccent`) — the geometry, the rasterization, and the in-process cache. Same `@resvg/resvg-js` embed-a-bitmap-in-an-SVG technique as `appIconService`.

**Public API:** `accentGeometry` (pure), `normalizeBrandTheme` (pure), `renderAccentedLogo(theme)`, `ACCENT_SYMBOL_PATHS`, `ACCENT_FRACTION`, `MAX_RENDER_PX`, `BrandTheme`, `__resetBrandLogoCacheForTests`

**Cross-service deps:** `brandingService` (`getBranding`, `hasCustomLogo`), `appIconService.resolveBrandingLogoFile` (the basename + inside-UPLOADS_DIR assertion — one definition of "which file is the logo"), `utils/imageMagic.detectImageMagic`, `utils/imageSize.imageSize`, `utils/paths.PUBLIC_DIR`, lazy `@resvg/resvg-js`.

**Used by:** `src/api/router.ts` only — the PUBLIC `GET /server-settings/branding/logo-accent.png`, declared above `requireAuth` because the login page renders the mark with no session. The frontends reach it through `public/js/brand-logo.js`, never by building the path themselves.

**Invariants:**
- **Nothing here throws.** Accent off, default logo, missing/unreadable file, WebP, resvg failure, dimensions unparseable → `null`, and the route 302s to the plain `logoUrl`. This feeds an `<img>` on an unauthenticated login page; an accent is decoration and must never be why a login page renders without a mark.
- **Compositing is server-side on purpose.** A CSS overlay would need its own absolute positioning and its own fraction-of-what arithmetic on the desktop login, the mobile login, the sidebar and the settings preview — four chances to disagree. One PNG, one URL.
- The cache key is the logo's **and** the symbol's mtime **and the theme** — the upload route writes a FIXED filename, so mtime is the only invalidation signal (the `appIconService` rule, for the same reason), and the ETag is derived from that same key so the two theme variants can never revalidate into each other.
- **The symbol is theme-paired, so the render takes a theme — a FAMILY, not a theme id.** `normalizeBrandTheme` narrows to `light` | `dark`, and `public/js/brand-logo.js:currentTheme()` sends the current theme's family, which is what keeps the three browser themes (`morning` / `noon` / `nightfall`) mapping onto the two shipped art sets with no third asset and no server change. Its wedges are white on `polaris-symbol-dark.png` and navy on `polaris-symbol-light.png`; against the wrong background half the mark vanishes and the star reads as four loose arms. `normalizeBrandTheme` narrows the query value to the two known keys before it indexes `ACCENT_SYMBOL_PATHS` — this is an unauthenticated route selecting a filesystem path.
- `accentGeometry` clamps to half the SHORTEST side. Without it a wide banner logo would get an accent taller than the logo itself, since `ACCENT_FRACTION` (0.5) is measured on the longest side.
- Rendering caps at `MAX_RENDER_PX`. The route is unauthenticated, so the canvas size must not be a function of what an operator uploaded.

**When changing this:**
- Changing the geometry changes what operators already saved — `accentGeometry` is pure and unit-tested (`tests/unit/brandLogoService.test.ts`) precisely so the placement promise ("bottom-right, roughly half the logo") is a test, not a comment. The Customization tab's checkbox hint states the same number; move both together.
- The frontend's `logoAccent` → URL mapping lives in `public/js/brand-logo.js` (which appends `?theme=` and the `?v=`/`&v=` logo version — see brandingService's versioned-URL invariant), plus the Customization tab's preview `src` in `public/js/server-settings-customization.js`; a path or query change is a three-file change.
- WebP is deliberately unsupported (resvg can't decode it in an embedded `<image>`) — a WebP-branded install shows its logo un-accented, which is the same fallback `appIconService` already makes.

---

## services/brandingService.ts

**What it owns:** The `branding` Setting row — `appName` / `subtitle` / `logoUrl` / `logoAccent` / `logoOnLogin` / `logoOnSidebar` / `temperatureUnit` — plus `BRANDING_DEFAULTS` (subtitle "Monitoring and Asset Management" since 2026-12-22; migration `20261222120000_branding_subtitle_default` moves a stored row still holding the old default "Network Management Tool", and leaves an operator-chosen subtitle alone; the same string is hard-coded as the no-branding fallback in app-sidebar.js, app.js, login.html, signed-out.html and device.html, so change them together), `normalizeTemperatureUnit`, `normalizeBrandingFlag`, `hasCustomLogo` and `displayAppName`. Read-side only; the writers stay in the serverSettings routes.

**Public API:** `getBranding`, `BRANDING_DEFAULTS`, `normalizeTemperatureUnit`, `normalizeBrandingFlag`, `hasCustomLogo`, `displayAppName`, `getLogoVersion`, `logoVersionStamp` (pure), `logoCacheControl` (pure), the `BrandingSettings` + `TemperatureUnit` types

**Cross-service deps:** `prisma` (the `Setting` table), `utils/version.getAppVersion` (the `version` field on the response), lazy `appIconService.resolveBrandingLogoFile` + `fs.stat` (`getLogoVersion` — lazy because appIconService imports this module).

**Used by:** `src/api/routes/serverSettings.ts` (`GET|PUT /branding`, `POST|DELETE /branding/logo` — it also **re-exports `getBranding`** so the public `/branding` alias in `src/api/router.ts` keeps working via its dynamic import), `src/api/routes/pwa.ts`, `src/services/appIconService.ts`, `src/services/brandLogoService.ts`, `src/api/router.ts` (the accent route's `logoCacheControl`), `src/app.ts` (the `/uploads` mount's `logoCacheControl`, and the `/img/brand` mount's — the shipped brand art and the theme band's engraving, versioned with the running app version, so a stale version can never pin old art across an update). Browser-side, `public/js/brand-logo.js` is the only reader of the logo/placement fields — surfaces call it rather than branching on the payload themselves.

**Invariants:**
- Extracted from `routes/serverSettings.ts` precisely so services can read branding without importing a route module — do not reintroduce the reverse dependency.
- `getBranding` never throws on a missing row; it returns defaults.
- Writers (logo upload/delete, name/subtitle PUT) still live in the route and each **replaces the whole row**, so a writer that omits a field silently resets it — the logo upload/delete routes carry `temperatureUnit` AND the three logo flags forward for exactly that reason (the typechecker caught it when each field was added; keep every `BrandingSettings` field non-optional so it keeps catching it).
- **`appName` may be empty.** Read with a string check (a stored `null` or non-string falls back to the default, 2026-11-16), written without a `|| BRANDING_DEFAULTS.appName`: blanking it is how an operator whose uploaded logo already carries their wordmark says "no text beside the logo". Anything that must PRINT a name — page titles, the PWA manifest's `name`, the acknowledge page — goes through `displayAppName`, never `.appName` raw. `shortNameFor` in `routes/pwa.ts` already had its own fallback and keeps it.
- **The three logo flags are read through `normalizeBrandingFlag`, not `||`.** `logoOnLogin`/`logoOnSidebar` default ON, so a `||` would resurrect a stored `false` on every read and quietly re-enable a logo the operator had switched off for that surface. Only `undefined`/`null` take the default.
- `hasCustomLogo` is the single definition of "the operator uploaded something", surfaced on the GET payload as the derived `customLogo` so no frontend has to compare against a default path. It judges against `DEFAULT_LOGO_URLS` — the current default AND the retired `/logo.png`, which pre-cutover installs still have stored; comparing against the current default alone would read those rows as an operator upload and paint a 404 on every surface. The three write routes include it in their responses too — the Customization tab renders straight off the PUT/POST result.
- **The logo URL carries a VERSION, and only the current one is cached for good.** The upload is a fixed filename, so `getBranding` derives `logoVersion` (`getLogoVersion` → `logoVersionStamp(mtimeMs, size, appVersion)`; the app version covers the symbol the accent draws in) and `brand-logo.js` appends `?v=`. `logoCacheControl(requested, current)` answers `immutable` only on an exact string match — no `v`, a stale one, an array (repeated param) or no custom logo all get `no-cache`, so a stale URL can never pin old bytes for a year. Without this every page change revalidated the logo while the sidebar painted without it (user-reported: the custom logo popped in on each page change). The three write routes return `await getBranding()` rather than echoing `updated`, so they carry the new version.
- The placement + accent flags are **inert without a custom logo** and are deliberately NOT reset by `DELETE /branding/logo`: an operator who re-uploads gets their choices back verbatim.
- **`temperatureUnit` is DISPLAY-ONLY and rides this row deliberately.** Hardware-sensor samples are always stored, rolled up, and alerted on in Celsius (`SENSOR_CLASS_UNITS`); the frontends convert at render through `public/js/temp-unit.js` (`window.PolarisTempUnit`, unit-tested in `tests/unit/tempUnit.test.ts`). Branding is the only presentation channel every surface already has: the `/branding` alias is unauthenticated, `applyBranding` in app-sidebar.js mirrors the payload into `localStorage["polaris-branding"]` (which is what lets the converter be SYNCHRONOUS for the sync string-building renderers), `PolarisAuthFlow.fetchBranding` primes the same cache for the mobile SPA, and the Dash wallboard — no user identity, so a per-user preference could never reach it — serves the same route. Readers that must convert TOGETHER or a chart contradicts itself: `_hwReadingText` (the Hardware Sensors table), `_loadSensorHistoryFor` (series + stats + the °C automation thresholds behind the severity shading), the mobile asset sheet's sensor list, and `widgets/temperature.js` (rows AND its 80/65 °C color breakpoints). Conversion is gated on each reading's OWN stored unit, never its class, so fan RPM and voltage rails pass through untouched. Never plumb it into the automation builder or any threshold input — those stay °C.

**When changing this:**
- Adding a branding field means updating the route's PUT schema too — and consider whether it belongs in the PWA manifest (`buildManifest` in `routes/pwa.ts`).
- Changing `logoUrl` semantics (e.g. non-fixed filenames) breaks `appIconService`'s AND `brandLogoService`'s mtime-based cache keys — read those invariants first.
- Which mark each surface paints is `public/js/brand-logo.js`'s call, not the surface's: desktop login (`js/login.js`), mobile login (`js/mobile/auth.js`), the sidebar (`applyBranding` in `js/app.js`) and the Customization tab preview (`js/server-settings-customization.js`) all go through `PolarisBrandLogo.resolve/applyTo`. Adding a fifth surface means calling it too, not re-deriving the rule.
- The shipped art lives in `public/img/brand/` as one file per (orientation, theme) — those names are in `brand-logo.js`'s `ASSETS` map and nowhere else.

---

## services/certInfo.ts

**What it owns:** Single source of truth for the leaf cert nginx serves (`POLARIS_PROXY_CERT_PATH`). Layered cache (keyed on raw-file SHA-256) + last-known-good fallback tolerates the atomic-rename window during rotation. Exposes the SHA-256 fingerprint (agent pin), cert hostnames (URL inference), and expiry.

**Public API:** `getServerCertFingerprint`, `getServerCertHostnames`, `getServerCertExpiry`, `invalidateCache`, `__resetCertInfoCacheForTests`

**Cross-service deps:** none (node:fs, node:crypto, logger).

**Used by:** `src/api/routes/proxySettings.ts` + `src/api/routes/serverSettings.ts` (fingerprint/expiry display), `src/api/routes/assets.ts`, `src/services/agentInstallService.ts` + `src/services/agentAutoDeployService.ts` (stamp the pin into `agent.conf`), `src/services/nginxApplyService.ts` (post-rotate cache invalidation).

**Invariants:**
- All accessors are synchronous — 20+ callers rely on sync reads; never make them async.
- Read failures retry briefly and fall back to last-good so a transient read during rotation doesn't break agents mid-connection; repeat-failure warn logs are suppressed until success resumes.
- Fingerprint is `sha256:<hex>` of the cert DER, stable for agent pinning.

**When changing this:**
- If `POLARIS_PROXY_CERT_PATH` ever becomes mutable at runtime, the setter must call `invalidateCache`.
- `__resetCertInfoCacheForTests` is test-only — never call it from production code.

---

## services/deviceIconService.ts

**What it owns:** Operator-uploaded device icons (PNG/JPEG/WebP/SVG; 256KB cap raster, 32KB cap SVG; magic-byte check for raster, pattern-reject validation for SVG); bytes-in-DB storage. Every icon is keyed to (manufacturer, type-or-model); resolution priority is `manufacturer-model: <mfr>/<model>` → `manufacturer-type: <mfr>/<assetType>`. Manufacturer values canonicalized through `manufacturerAlias` map at both upload and resolution time.

**Public API:** `uploadIcon(), updateIconKey(), listIcons(), getIconImage(), deleteIcon(), loadIconResolutionCache(), resolveIconUrl()` (`validateUpload` is private — `uploadIcon` runs it)

**Cross-service deps:** `utils/manufacturerNormalize.normalizeManufacturer()` for alias-canonicalization of manufacturer values (both the standalone manufacturer scope and the manufacturer half of model:<mfr>/<model> keys).

**Used by:** `src/api/routes/deviceIcons.ts,56,83,105 — upload/list/delete CRUD + image serve`, `src/services/topologyGraphService.ts — icon resolution for topology switches/APs/firewalls/remote nodes (icon cache preloaded once per buildSiteTopology call)`

**Invariants:**
- **2026-11-16:** `deleteIcon` answers false only for not-found (P2025); any other failure (a DB outage) is thrown, never reported as "not found".
- **2026-11-14:** the WebP signature is the full `RIFF....WEBP` (bytes 4–7 a wildcard) — `RIFF` alone also accepted WAV / AVI declared as `image/webp`.
- Scope: "manufacturer-type" (asset type key — any name in the live asset-type registry, built-in or custom, checked by `utils/assetTypes.isKnownAssetType`) or "manufacturer-model" (vendor-specific chassis/model). Both require a manufacturer; standalone type/model/manufacturer uploads are not supported.
- **Upload upserts; re-key refuses.** `uploadIcon` upserts on `(scope, key)`, so uploading to a held key REPLACES that image (the intended "swap the logo" path). `updateIconKey` (PUT `/device-icons/:id`) changes scope/manufacturer/type-or-model and keeps the image, and answers 409 when another icon holds the target key (P2002 on a lost race included) — a re-key must never silently delete a different icon's image. Both go through the one `validateIconKey`, so an edited key meets exactly the upload's rules. Pinned by `tests/unit/deviceIconUpdateKey.test.ts`.
- Canonical key form: `"<canonicalManufacturer>/<typeOrModel>"`. Manufacturer half always runs through normalizeManufacturer (alias map). Type tail lowercased; model tail preserved as typed.
- Upload validation: mimeType must be PNG/JPEG/WebP/SVG; raster size ≤256KB, SVG size ≤32KB; raster requires magic-byte prefix matching declared mimeType; SVG is reject-on-pattern (refused if it contains <script>, <foreignObject>, <iframe>, <object>, <embed>, <!DOCTYPE>, <!ENTITY>, <?xml-stylesheet>, on*= event handlers, javascript: URLs, any non-#fragment href/xlink:href/src, @import, or external url()).
- SVG uploads that pass validation are **rasterized to a 512×512 PNG via `@resvg/resvg-js` (`rasterizeSvgToPng`)** before storage, and the row is written with mimeType `image/png` + a `.png` filename suffix. Background: Cytoscape's `background-image` pipeline loads SVGs via `new Image()` and design-tool exports (Adobe Illustrator etc.) typically omit `width`/`height` and declare only `viewBox`, so the browser falls back to a tiny default natural size and the topology icon visually anchors upper-left at a fixed pixel size at every zoom. Server-side rasterization gives the renderer a bitmap with intrinsic dimensions and side-steps the whole class of bug. (The boot backfill that converted pre-existing `image/svg+xml` rows was retired 2026-11-09 — CQ-B013.)
- Resolution is most-specific-wins: manufacturer-model → manufacturer-type → null (frontend leaves node as a plain status circle). Assets with no manufacturer resolve to null directly — no fallback to "any vendor".
- `resolveIconUrl()` is synchronous (used in hot topology path); operates against pre-loaded cache from `loadIconResolutionCache()`. Both call sites share `buildResolutionCandidates()` so the priority order can't drift between sync and async paths.
- Topology renderer overlays the icon at ~70% of the visual diameter centered. The recipe is `background-fit: contain` with NO `background-width`/`background-height` override (so Cytoscape scales the image to fill the model-space node bounds, maintaining aspect ratio AND scaling with zoom), and a per-role thick `border-width` so the colored ring eats the outer ~15% of the visual diameter on each side. Both percentage and pixel `background-width` were tried in earlier attempts and both have Cytoscape 3.30 quirks: percentage causes zoom-dependent overflow; pixel is treated as render pixels (icon stops scaling with zoom) and breaks centering. Letting contain do the work alone is the predictable recipe. See `public/js/topology-render.js` `node[hasIcon=1]` style + the per-role border-width selectors directly below it.
- Bytes stored as Uint8Array in DeviceIcon.data column; `/api/v1/device-icons/:id/image` serves raw bytes with Content-Type + Cache-Control. (Defense-in-depth: any `image/svg+xml` row — only legacy rows predating the rasterize-on-upload change, since new SVG uploads are stored as PNG — is served with X-Content-Type-Options: nosniff + a strict CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`.)

**When changing this:**
- Check magic-byte prefixes (PNG/JPEG/WebP) if adding new raster formats; ensure length matches actual file signatures.
- SVG_REJECT_PATTERNS is the security boundary — adding a new tag/attribute reject pattern is fine, but loosening one needs careful review (every entry maps to a known XSS / XXE / SSRF vector).
- Type validation reads the live AssetTypeDef registry (`isKnownAssetType`), and resolution keys on `asset.assetType` lowercased, so a custom type carries an icon like a built-in. The Device Icons card's type dropdown is drawn from the same registry (`_assetTypes` in `public/js/server-settings-identification.js`); its hardcoded `_deviceIconAssetTypes` is only the fallback when the registry did not load.
- Verify Prisma DeviceIcon schema: unique constraint on (scope, key), Bytes column type for data. Scope is a String column — no DB migration needed when adding new scope values.
- Review topologyGraphService.ts topology rendering (resolveIconUrl call sites) if icon resolution priority changes — but priority is built once in `buildResolutionCandidates()`, so updates land in both sync and async paths together.
- Ensure upload route multer fileSize limit (256KB) stays at or above the raster MAX_ICON_BYTES constant. SVG's tighter MAX_SVG_BYTES is enforced inside validateUpload after multer accepts.
- Image-serve route: any new mimeType added to ALLOWED_MIME_TYPES that could execute (script-bearing text formats) needs the same CSP/nosniff treatment as SVG.
- Topology renderer style for `node[hasIcon=1]` in `public/js/topology-render.js` fills the node interior with white (`background-color: #ffffff`) so vendor logos pop against any basemap, and carries the status signal via a 5px `border-color: data(nodeColor)` ring instead of the fill. If you change the icon to full-bleed, drop the white fill and restore `background-color: data(nodeColor)` so the status hue isn't lost.
- Per-role `border-width` for `node[hasIcon=1]` must stay roughly 15% of the role's node `width` so the visible image lands at ~70% of the overall visual diameter. Today: fortigate 10/64, fortiswitch+remote-asset 7/44, fortiap 6/36. Change one without the other and the colored ring is either invisibly thin or so thick the logo disappears.

---

## services/historyRetentionService.ts

**What it owns:** Business rule 158 — retention for the tables nothing ever deleted from, and the operator's alert-history period. Five prunes (cleared alerts + quiet-time summaries, idle automation state rows, discovery runs of deleted integrations, sightings past the quarantine window, old Discovery scan runs), two reference sweeps (hidden-region ids, tag provenance), the unpinned-process log-config sweep (`pruneUnpinnedProcessConfigs`, rule 158(c) — Prisma, not raw SQL, because `updatedAt` is naive UTC), and the call into the firmware repository's file sweep (rule 158(b); the sweep itself is `firmwareRepositoryService.sweepFirmwareFiles`).

**Public API:** `pruneHistory(now?)` (all of them; `{ result, errors }`, never throws); the individual `pruneAlertHistory`, `pruneIdleRuleStates`, `pruneDiscoveryRuns`, `pruneSightings`, `pruneNetworkScanRuns`, `pruneHiddenRegionIds`, `pruneOrphanTagAssignments`; `getAlertHistorySettings()` / `updateAlertHistorySettings(raw, actor?)` (400 outside 0 or 30–3650; writes `settings.alert_history_retention.updated`); pure `normalizeAlertHistoryDays(raw)` and `idleRuleStateWhere(cutoff)`; constants `DEFAULT_ALERT_HISTORY_DAYS`, `RULE_STATE_IDLE_DAYS`, `SCAN_RUN_DAYS`, `BATCH`, `MAX_BATCHES`.

**SD-WAN rule leftovers (rule 174):** `pruneStaleSdwanRules(now?)` — `AssetSdwanRule` rows untouched for `SDWAN_RULE_STALE_DAYS` on a gate nothing polls (`monitoringService.resolveSdwanPollIntervalForAsset` null, lazy import); `HistoryPruneResult.sdwanRules`.

**Directory contacts of a deleted integration (rule 158(e)):** `pruneDeadDirectoryContacts()` — provenance rows naming an integration that no longer exists, purged through `directorySyncService.purgeDirectoryContacts` (lazy import); `HistoryPruneResult.directoryContacts`.

**Unheld reserved networks (rule 175(a)):** `reportUnheldReservedNetworks()` — names, once each, networks marked `reserved` that no active whole-network reservation holds (`subnet.reserved_unheld` warning Event; the `unheldReservedNetworksReported` Setting remembers who was named); `HistoryPruneResult.unheldReservedNetworks`. Reports only, never changes a status.

**Cross-service deps:** `assetSightingService.getSightingSettings` (the sighting window is the quarantine window), `mapRegionService.listRegions`, `firmwareRepositoryService.sweepFirmwareFiles` (`result.firmwareLeftovers`), `eventLogService.logEvent`; `prisma` for `Notification`, `QuietTimeSummary`, `NotificationRuleState`, `DiscoveryRun`, `Integration`, `AssetFortigateSighting`, `NetworkScanRun`, `User`, `Tag`, `TagAutoAssignment`, `Setting`.

**Used by:** `src/jobs/pruneHistory.ts` (daily); `src/api/routes/events.ts` (`GET` / `PUT /events/retention-settings` merge the alert-history setting into the Event retention payload).

**Invariants:**
- **Only a CLEARED alert is history, and the clock starts at `clearedAt`.** Never prune by `triggeredAt`, and never a row with `cleared: false`.
- **`idleRuleStateWhere` is the whole definition of a deletable state row** and is re-asserted on the delete. Every column the engine uses to carry a hold between ticks is an arm; a new such column on `NotificationRuleState` MUST be added to it (the unit test pins the arm list), or the prune deletes a row mid-count.
- A blank alert-history field is refused, never read as 0: `0` means keep forever.
- Deletes are sliced (`BATCH` × `MAX_BATCHES` per table per run); a backlog drains over several daily runs.
- Cutoffs are `Date`s computed in Node — no `now()` in SQL.
- `DiscoveryRun` is one row per integration; the prune is by a missing integration, not by age.

**When changing this:**
- A new table that is only ever inserted into gets a prune here in the same change (or a stated reason it must be kept, in `narrative-158.md`).
- Do not add `Conflict` here: a rejected conflict is what stops the same finding being raised again (rule 139).
- A sweep that deletes FILES (the firmware one, rule 158(b)) must be stubbed in `tests/integration/historyRetention.test.ts`: that suite runs `pruneHistory` against a scratch database beside a real state directory, where every stored file looks unreferenced.
- The sighting retention follows `quarantine.sightingMaxAgeDays`; a reader that wants older sightings needs its own setting, not a longer window here.

## services/eventArchiveService.ts

**Input rule (business rule 107):** host, username, port, protocol and key path reach ssh / sftp / scp as arguments, so `assertSafeArchiveSettings` checks them in `updateArchiveSettings`, `testConnection` and `archiveAndExport` (a stored value from before the check must not reach an argv either), and every destination follows `--`. The routes parse the body with a Zod schema first (`ArchiveSettingsSchema` in `routes/events.ts`); the content check lives here. Pinned by `tests/unit/eventArchiveInjection.test.ts`.

**What it owns:** All outbound Event flows (syslog/SFTP archival), event retention/prune configuration, and asset auto-decommission settings. Events created anywhere flow through here via job (pruneEvents) + optional real-time forwarders.

**Public API:** `getArchiveSettings`, `updateArchiveSettings`, `testConnection`, `archiveAndExport`, `getSyslogSettings`, `updateSyslogSettings`, `testSyslogConnection`, `getRetentionSettings`, `getCachedRetentionSettings`, `updateRetentionSettings`, `getAssetDecommissionSettings`, `updateAssetDecommissionSettings`.

**Cross-service deps:** none (reads Settings, spawns sftp/scp/nc, uses prisma Event table).

**Used by:** `src/jobs/pruneEvents.ts,25 — scheduled archive/export`; `src/jobs/decommissionStaleAssets.ts — inactivity threshold`; `src/api/routes/events.ts — admin CRUD endpoints`; `capacityService.ts — capacity transition Event creation`. ~8 call sites.

**Invariants:**
- All successful Events are written to `prisma.event.create()` by callers (routes, services, jobs); eventArchiveService manages their export/retention and writes only its own settings audit: each of `updateArchiveSettings` / `updateSyslogSettings` / `updateRetentionSettings` / `updateAssetDecommissionSettings` takes the route's actor and logs one `<area>.settings_updated` Event naming the changed KEYS, never values (no password in the log) — added 2026-11-13 (CQ-T010 batch 7); `forgetArchiveHostKey` logs `event_archive.host_key_forgotten`. Both import `logEvent` lazily (eventLogService imports this module for retention). The canonical helper is `logEvent` in [src/services/eventLogService.ts](src/services/eventLogService.ts) (re-exported from `src/api/routes/events.ts` for legacy importers) — it consults `getCachedRetentionSettings().minLevel` to drop sub-threshold events, and stamps the numeric `levelRank` (0=info, 1=warning, 2=error) at write time so the Events list endpoint's `sortBy=level` can dispatch to `orderBy: { levelRank }` for severity-ordered sort. Direct `prisma.event.create()` callers must stamp `levelRank` themselves; nothing in-tree bypasses `logEvent` today.
- Archive export (SFTP/SCP) reads Events older than cutoff, writes JSON file, transfers via ssh/sftp spawn, then deletes from DB (via pruneEvents job).
- Retention cache (1 min TTL) avoids DB read on every Event write; callers using `getCachedRetentionSettings()` must accept stale data.
- Asset decommission threshold (0 = disabled) is in months; lastSeen older than that triggers `decommissioned` status in a separate 24h job. `updateAssetDecommissionSettings` keeps the current value for an omitted / blank / invalid `inactivityMonths` (like retention); only an explicit 0 disables (since 2026-11-14 — it used to write 0).
- Syslog: this service owns the `eventSyslog` SETTING; forwarding itself is `syslogForwarderService` (business rule 187). `updateSyslogSettings` calls `invalidateSyslogSettingsCache()`; `testSyslogConnection` formats a synthetic `event_syslog.test` Event with the forwarder's formatter and sends it through `sendSyslogOnce` (same framing and TLS verification as real forwarding).
- SFTP batch-file injection prevention: paths with quotes/newlines rejected before spawn.

**When changing this:**
- Test archiveAndExport with large Event payloads (>10k rows); verify SFTP/SCP progress.
- Verify retention cache doesn't mask rapid setting changes; 60s may be too long for some ops.
- Check asset decommission query doesn't accidentally mark live assets as stale (lastSeen >= cutoff).
- Confirm syslog test messages arrive with the right facility/severity/format.
- Validate SFTP injection prevention doesn't reject legitimate Windows paths with backslashes.

---

## services/syslogForwarderService.ts

**What it owns:** forwarding every written Event to the configured syslog server (business rule 187) — the bounded hand-off, the RFC 5424 / 3164 formatter, stream framing, TLS trust, the per-process UDP socket or persistent TCP / TLS connection, and the one-shot send the Test button uses.

**Public API:** `forwardEvents`, `invalidateSyslogSettingsCache`, `formatSyslogMessage`, `frameForStream`, `syslogPri`, `passesSeverity`, `truncateUtf8`, `buildTlsOptions`, `sendSyslogOnce`, `SYSLOG_FACILITIES`, `MAX_QUEUE`; test seams `_resetSyslogForwarderForTests`, `_flushSyslogForwarderForTests`.

**Cross-service deps:** `eventArchiveService.getSyslogSettings` (dynamic import — eventArchiveService imports this module statically; the `SyslogSettings` type is an `import type`), `serverSettingsService.listCertificates` (dynamic import, uploaded Trusted CAs).

**Used by:** `src/services/eventLogService.ts → logEvent / logEventsBatch — forwardEvents after the row is written`; `src/services/eventArchiveService.ts → testSyslogConnection (formatSyslogMessage + sendSyslogOnce), updateSyslogSettings (invalidateSyslogSettingsCache)`; `src/api/routes/events.ts → SyslogSettingsSchema (SYSLOG_FACILITIES)`.

**Invariants:**
- `forwardEvents` is synchronous, bounded (`MAX_QUEUE`, oldest dropped) and never throws — an Event write never waits on or fails because of syslog.
- Only rows that were WRITTEN are forwarded (after the retention `minLevel` drop); the syslog `severity` is a second floor applied at flush.
- Each process forwards its own Events; settings cached 30 s per process.
- TLS always verifies (`rejectUnauthorized: true`): `tlsCaPath` alone when set, else `tls.rootCertificates` + uploaded Trusted CA certs.
- RFC 5424 over TCP / TLS is octet-counted; RFC 3164 newline-framed; UDP ≤ 2048 bytes, stream ≤ 8192, cut on a UTF-8 boundary; `udp6` for an IPv6 server (rule 128).
- A forwarding failure is logged (≤ 1 warning a minute, with the drop count), never written as an Event.
- Sockets and timers are `unref`'d.

**When changing this:**
- Keep `forwardEvents` free of `await` — it runs inside every Event write.
- A new Event field worth indexing goes into the SD-ELEMENT params in `formatSyslogMessage`, escaped by `sdValue`.
- Scale: at 2000 assets Event volume peaks during discovery; the hand-off batches per tick and the stream sink writes with backpressure (`drain`), so no per-Event connection or query is added.
- Tests: `tests/unit/syslogForwarderService.test.ts`, and the Test button in `tests/unit/eventArchiveService.test.ts`.

---

## services/eventLogService.ts

**What it owns:** The shared audit-event writer. `logEvent` (never throws; drops rows below the operator-configured min level; stamps `levelRank` at write time), `buildChanges` (before/after diff for `.updated` events), `LogEventInput`. Plus the discovery per-asset audit helpers: `snapshotMaterialAssetFields` (capture material fields before a discovery branch mutates the in-memory asset), `computeMaterialAssetChanges` (pure diff over the material-field whitelist), `logDiscoveryAssetCreated` (`asset.discovered`), `logDiscoveryAssetUpdated` (`asset.discovery_updated` — fires only when a material field changed), `DiscoveryAuditContext`.

Plus the per-asset **change-event builders** (`computeFirmwareChange`, `buildFirmwareChangedEvent`, `buildConnectionChangedEvent`, `buildFirewallChangedEvent`, `AssetChangeEventContext`) behind `asset.firmware.changed` / `asset.switch_port.changed` / `asset.wireless_ap.changed` / `asset.gateway_firewall.changed`.

**Public API:** `logEvent`, `logEventsBatch`, `eventAssetIdOf`, `queryEventsPage`, `withAssetNames`, `eventDeviceFilter`, `eventMineFilter(assetIds, subnetIds)` (rule 141 (h), `GET /events?mine=1`: a where-fragment for events about those assets or filed `resourceType=subnet` on those networks; nothing to match → `id IN ()`, never everything), `listEventResourceTypes`, `buildChanges`, `LogEventInput`, `snapshotMaterialAssetFields`, `computeMaterialAssetChanges`, `logDiscoveryAssetCreated`, `logDiscoveryAssetUpdated`, `DiscoveryAuditContext`, `computeFirmwareChange`, `buildFirmwareChangedEvent`, `buildConnectionChangedEvent`, `buildFirewallChangedEvent`, `AssetChangeEventContext`.

**Cross-service deps:** `eventArchiveService.getCachedRetentionSettings` (cached min-level read).

**Used by:** ~42 modules across routes / services / jobs. Most import via the back-compat re-export in `src/api/routes/events.ts`; new code should import from here directly so services never depend on the route layer. The discovery audit helpers are called from every asset create/update site in `discoveryEngine.ts` (firewall / FortiSwitch / FortiAP / Entra / AD update + create, plus FortiGate device-inventory endpoint create).

**Invariants:**
- `logEvent` must never throw — event logging can't be allowed to break the operation it audits. Failures are swallowed.
- `levelRank` is stamped here (0=info, 1=warning, 2=error); the Events list endpoint's `sortBy=level` depends on it.
- **`Event.assetId` is stamped here too, by `eventAssetIdOf()`** — explicit `assetId`, else `resourceId` when `resourceType === "asset"`, else a non-blank string `details.assetId`. It is what the asset-details Events tab queries (`GET /events?assetId=`), and the only way an alert's fire / clear reaches it: alert events are filed `resourceType: "notification"` with the ALERT's id as `resourceId`, and before the column existed the tab (which asked for `resourceType=asset AND resourceId=<asset>`) never showed them. So **an Event about a device must name it in `details.assetId`** when it is filed under anything other than the asset — the `notification.auto_cleared` / `member_joined` / `member_recovered` / `reminders_paused` writers had to be taught it. Batch events spanning many alerts (`notification.acknowledged` / `.cleared` with `ids[]`, the timed / event-reset sweeps, the delivery and escalation summaries) carry no single asset and stay off the tab. The `20261001000000_event_asset_id` migration backfilled the retention window by the same rule; keep the two in step.
- **The Events page's Device column reads `Event.assetId`, never a stored name.** `queryEventsPage` stamps every row with `assetName` through `withAssetNames` — ONE `asset.findMany` over the page's distinct ids (hostname, else IP), so the column shows the device's CURRENT name and an existing row gains it without a backfill; a deleted device reads `null` (not a foreign key) and the page falls back to an asset row's own `resourceName`. Its filter (`device` / `deviceOp` on `GET /events`) goes through `eventDeviceFilter`, which resolves the text to matching asset ids first (an `IN` list bounded by the fleet, ≤ ~2000) — so the column cannot be SORTED server-side, and its header carries `data-sf-nosort`. The assistant's `list_events` tool reads the same `queryEventsPage`, so it sees `assetName` too.
- Sub-`minLevel` events are dropped silently (cached settings read, 60s TTL — accept staleness).
- `logEvent` is async and swallows its errors, so a bare `logEvent({...})` is fire-and-forget: the route can answer before the row exists. In an operator action (one-shot, already async) `await` it — an integration test that reads the audit Event right after the call otherwise fails intermittently, and the failure points at the test. CI lost two image builds to this on 2026-10-14 (`monitorSettingsService`, `primaryAddressService → releaseConfirmedPins`). Leave it un-awaited only on a hot per-asset path where the extra round-trip would matter.
- The discovery audit MATERIAL_ASSET_FIELDS whitelist is the flood guard: discovery bumps `lastSeen` / fetched-at / monitor stamp every cycle on nearly every asset, so diffing those would write an event per asset per cycle (catastrophic at 2000 assets vs. 7-day Event retention). Only identity/classification/location fields are diffed; an unchanged pass emits nothing. The endpoint **update** path is intentionally NOT instrumented (it reassigns `macAddress` to the most-recently-sorted MAC each cycle → spurious diffs); only endpoint **create** is.

**When changing this:**
- The events.ts re-export must stay in lockstep (same symbol names) until the legacy importers are migrated. (It deliberately does NOT re-export the change-event builders — new code imports them from here.)
- Anything that makes `logEvent` throw or block breaks every mutating route in the app — keep it best-effort.

---

## services/platformLifecycleService.ts

**What it owns:** Observing what this Polaris host is actually running (Node, PostgreSQL, TimescaleDB, Go, Java, nginx, the OS, PgBouncer, Prisma) and assembling that against the committed end-of-life dataset into the Platform Lifecycle card's answer. Also the transition record that decides when a lifecycle change is worth an Event.

**Public API:** `getPlatformLifecycle`, `observePlatformStack`, `loadPlatformEolDataset`, `lifecycleCapacityReasons`, `LIFECYCLE_REASON_FAMILY`, `recordPlatformLifecycleTransition`, `lifecycleFingerprint`, `lifecycleStateIsFresh`, `LIFECYCLE_STATE_SETTING_KEY`, `LIFECYCLE_CHANGED_ACTION`, `LIFECYCLE_RECOVERED_ACTION`, `LIFECYCLE_WATCH_MIN_AGE_MS`, `_resetDatasetCache`, `_resetLifecycleMemo` (test seams), plus the `ObservedComponent` / `LifecycleComponent` / `PlatformLifecycleResult` types.

**Cross-service deps:** `timescaleService.getDetectionState()` (cached boot state — no query), `agentBuildService.goAvailable()`, `utils/platformVersions` (all parsing), `utils/platformLifecycleGrade` (all grading), `utils/deploymentContext.runtimeIsContainer`, `utils/dbConnections.isPgbouncerMode`, `utils/version` for the informational rows. Spawns `java -version` and `nginx -v`; runs one `SHOW server_version`.

**Used by:** `src/api/routes/serverSettings.ts — GET /platform-lifecycle` and the card it feeds; `src/services/capacityService.ts — computeReasons()` via the lazy `lifecycleReasonsSafe()` import; `src/jobs/platformLifecycleWatch.ts — the daily transition check`.

**Invariants:**
- **`observePlatformStack()` never throws.** Every probe owns its try/catch and reports `probeStatus` (`ok` / `absent` / `error` / `undetectable`) instead. `getPlatformLifecycle()` additionally swallows a missing or malformed dataset into `datasetError` with an empty component list — the capacity snapshot and the whole Maintenance tab must keep rendering when the lifecycle data is the only broken thing.
- **`absent` is not `error`.** nginx, Go, Java and PgBouncer are legitimately missing on a supported install (Docker has Go but no nginx; a `-nodb` host may have neither). Treating absence as failure would put a permanent error on a healthy card.
- **No per-asset queries, ever.** The only new database work is one `SHOW server_version` — a GUC read, not the banner-building `SELECT version()`. The 2000-asset case must cost exactly what the 100-asset case costs.
- The whole assembly is memoized for six hours; `{force: true}` bypasses it. A 10-minute caller therefore pays the exec cost at most four times a day.
- **The nginx probe is gated on the managed config existing**, so an install that is not fronted by nginx never spawns a process. It reads STDERR (where `nginx -v` writes) and is deliberately NOT routed through the `polaris-nginx-apply` sudo wrapper — that wrapper's argument surface is the entire granted privilege and must not widen for a version read.
- **The OS row is relabelled inside a container.** Without that, the container's Debian os-release gets reported as the operator's RHEL host.
- **PgBouncer's version is `undetectable`, not unknown-by-accident.** It needs `SHOW VERSION` on the admin console with credentials Polaris does not hold; the card asks the operator to confirm the floor by hand.
- The service reads the dataset and never writes it. Refreshing `src/data/platformEol.json` is a human-reviewed task owned by `polaris-tech-lifecycle`.
- The grader sets `capacitySeverityCap: "warning"` on upstream EOL so it can never hold the non-dismissible sidebar alert open for months; `below_minimum` is uncapped and does reach it.
- **`unpatched` (a track's `securityFloor`, e.g. Node below 24.22.1 for CVE-2026-111497) is capped the same way as EOL**. Its card severity comes from the vendor ratings recorded on the floor: the worst advisory maps low → watch, medium → warning, high/critical → critical, one step higher when `securityExposed` (`unpatchedSeverity()` in `src/utils/platformLifecycleGrade.ts`). A low-rated floor on an unexposed component is therefore `watch` — card-only, no capacity reason, no email. The cap exists because the fix waits on the host's package repository, which can trail upstream by days, so the operator may be unable to clear it. Its capacity code is `platform_unpatched` and its suggestion names the patch release within the SAME track — never the `polarisTarget` major move, which is the wrong instruction. The card swaps the major-upgrade playbook for the advisory line on that row for the same reason. The comparison is the full observed version, not the track.
- **"Below our target" is not "nearing end of life", and the card must not say it is.** `aging` means the EOL clock is inside 180 days; `behind_target` means supported, not near its end, but below `polarisTarget`. Same `watch` severity, so alerting is identical — but the labels differ ("Aging" vs "Behind target") because an operator read "Aging" on a Java 17 with 386 days left as work that was due. Related dataset rule: do NOT set `polarisTarget` above the minimum without an operational reason. Java briefly targeted 21 for no reason beyond 21 being newer, which made every healthy install report a behind-target Java forever.
- **Every lifecycle reason shares `family: "platform_lifecycle"`.** `collapseReasonsByFamily()` therefore yields ONE capacity row, with the suppressed rows' suggestions merged onto it, and the per-component breakdown stays on the card. The cost is that one row understates breadth, which is why the winning message appends "+N other platform components need attention" — the collapse pass merges suggestions but not messages.
- **`watch`-severity rows never reach the capacity snapshot at all.** "Node 20 goes end-of-life in five months" is real but not yet actionable, and a capacity row would fire a severity-transition Event on every restart. That is the noise that teaches operators to ignore the channel.
- `lifecycleReasonsSafe()` in capacityService wraps the whole thing: a lifecycle failure must never take the capacity snapshot with it, because the snapshot drives the sidebar disk alert, which is the more urgent of the two signals.
- **No table, and that is deliberate.** The observed stack is derived on every read and the dataset is a committed file, so a table would cache something already free. The only state that must survive a restart is "what did we last tell the operator", which is one `Setting` row (`platformLifecycle.lastState`) holding `{severity, fingerprint, recordedAt}` — the same solution `recordCapacityTransition` uses. Every history question a samples table would answer is already answered better by the Event stream, which carries the full component list and already archives to syslog/SFTP.
- **Transitions fire on a change of severity OR fingerprint.** Severity alone would let an install already at `warning` for one component silently absorb a second component going EOL — same severity, no Event, nobody told.
- **Two Event actions, not one.** `resetEventSchema` accepts only `actionPattern` and `resourceType` (no `detailsMatch`), so a single-action design would have the seeded automation's event-mode reset match its own escalation and self-clear immediately. Emitting `platform.lifecycle_recovered` costs nothing and lets the automation genuinely clear when the operator finishes the upgrade. `capacityService` splits its verb the same way and for the same reason (`CAPACITY_CHANGED_ACTION` / `CAPACITY_RECOVERED_ACTION`, 2026-09-17) — it is the rule this entry used to cite as the one that settled for a timer. Both pairs write the recovery verb ONLY on a landing at the healthy state, so a partial recovery does not clear the alert, and both keep their two halves on the same subject or the clear misses.
- **`recordPlatformLifecycleTransition` is called ONLY by the daily job**, never by the route. See the route's own note.

**When changing this:**
- Adding a probe: give it its own try/catch, decide honestly between `absent` and `error`, and confirm the whole thing still resolves with that probe throwing.
- Adding a technology: it needs a dataset entry, a probe reporting under the same `id`, an inventory row and a checker family — see `polaris-tech-lifecycle` → eol-dataset.md.
- Anything that adds a query here needs the 2000-asset check; this runs on a schedule.
- Changing a severity or the cap changes what an operator gets woken for. Re-read the reasoning in `utils/platformLifecycleGrade.ts` before moving `capacitySeverityCap`.
- Real-host validation is not optional for the exec probes: the systemd unit's hardening, SELinux, `/etc/os-release` in-container versus on-host, and Windows all behave differently from a dev box.

## services/nginxApplyService.ts

**What it owns:** Orchestrator that combines config persistence, rendering, the privileged sysadmin wrapper, and cert-info invalidation into the operator-facing operations: apply config, rotate cert, bootstrap, and report drift.

**Public API:** `applyProxyConfig`, `rotateCertAndKey`, `preflightCertRotation`, `bootstrapProxyConfig`, `getDriftStatus`, `serverCertInstallMethod` / `installServerCert` (rule 222: the per-node install for the rotation engine — the wrapper when present, else a writable cert directory written `.new` + rename, key before cert; null / 503 when neither)

**Cross-service deps:** `nginxRenderer.renderNginxConfig`, `nginxConfigParser.parseNginxConfig`, `privilegedSysadmin` (stage + apply + wrapper-available), `proxyConfigService` (get/save/row-exists), `certInfo` (invalidate + fingerprint), `apiDocsAccessService` (`getApiDocsSettings` + `deriveApiDocsNginxAllow` — the /api docs allow block renders from that Setting, not proxyConfig).

**Used by:** `src/api/routes/proxySettings.ts` (apply / rotate-cert), `src/jobs/bootstrapProxyConfig.ts` (startup bootstrap), `src/api/routes/serverSettings.ts` (`PUT /server-settings/api-docs` best-effort re-apply — guarded on proxy mode + wrapper + managedMode + no drift, never failing the docs-scope save).

**Invariants:**
- Cert-pair validation is SPKI-only and happens before any graceful-reload attempt; the privileged wrapper owns the atomic rename + `nginx -t` + reload.
- The rendered config's SHA-256 is matched against `lastAppliedHash` for drift; `preflightCertRotation` is validation-only (touches no disk).
- `managedMode=false` blocks apply and surfaces the adopt-required flow.

**When changing this:**
- Unit tests: `tests/unit/nginxApplyService.test.ts` — wrapper/managed-mode refusals, hash recorded only after success, cert pair checks before staging, bootstrap unmanaged, drift.
- Hash computation must be byte-for-byte identical across platforms (CRLF normalization in the renderer).

---

## services/certRotationService.ts

**What it owns:** Business rule 222 — automatic HTTPS certificate rotation. Two Settings: `certRenewal` (source `off` | `folder` | `acme`, the `acme` block owned by acmeService, `renewalThresholdDays` default 14, `rolloverThresholdDays` default 7, `folderPath` null = `CERT_IMPORT_DIR`) and `certRenewalState` (phase `idle` → `staged` → `rolledOver` → `idle`; `pending` / `current` certificate with the private key sealed by secretBox; `replaces` captured at arrival; `previous`; `lastError`; `overdueWarnedFor`). The watched folder (cert.pem + key.pem) and `status.json` beside it.

**Public API:** `getCertRenewalConfig`, `validateCertRenewalConfig`, `saveCertRenewalConfig`, `computeRolloverAt`, `certNameCovers`, `uncoveredNames`, `getCertRenewalStatus`, `runCertRenewalTick`, `disableForManualRotation`, `acmeOrderDue`, `acmeRetryDelayMs`, `requestRenewNow`, `desiredAcmeHttp`, `liveConfigCarries`, `type CertRenewalConfigPatch`, `__resetCertRotationForTests`

**Cross-service deps:** `nginxApplyService` (`preflightCertRotation` for validation, `installServerCert` / `serverCertInstallMethod`, `applyProxyConfig` for the HTTP-01 listener), `proxyConfigService` (writes `acmeHttp` — the only writer), `privilegedSysadmin` (`isWrapperAvailable`), `certInfo` (the live cert before the engine has installed one; cache invalidation), `agentCertPinService` (`stageCertPin` at arrival, `retireCertPin` with `{rollover}` at old-cert expiry, `getCertPinSummary` for uptake), `settingsStore`, `eventLogService`, `utils/advisoryLock` (0x504c5256), `utils/secretBox`.

**Used by:** `src/jobs/certRenewal.ts` (every web node, 5 min), `src/api/routes/proxySettings.ts` (`GET|PUT /cert-renewal`, `POST /cert-renewal/check-now`, `POST /cert-renewal/renew-now`; `POST /cert/rotate` installs through `nginxApplyService.installServerCert` — the same install-shape dispatch the engine uses, so a container install with no wrapper can rotate by hand — and calls `disableForManualRotation` after a confirmed upload).

**Invariants:**
- The rollover is at a FIXED time — `rolloverThresholdDays` before the live cert expires — never earlier because agents confirmed: a load balancer that terminates agent TLS binds the same certificate on its own clock at the same threshold.
- A staged change follows the Rollover Threshold as it is NOW: `advanceLocked` recomputes `rolloverAt` from `replaces.notAfter` on every tick and, when it moved, saves it and raises `cert_renewal.rescheduled` (warning when the new moment has already passed — it then rolls over in the same tick). `saveCertRenewalConfig` runs a tick at once when the threshold changed while staged, so the card shows the new time; other HA nodes follow within the config cache's 30 s.
- A pin is staged before the certificate can go live; the old pin is retired only when the old certificate expires.
- State transitions run under the advisory lock (once per install); the local install runs on every web node and only while the source is not `off` — a manual upload switches the source off so the engine never overwrites it.
- A file that fails to parse is left alone for 2 min (mid-copy), then rejected: the cert kept as `rejected-<time>-cert.pem`, the key deleted. Accepted / duplicate files are deleted; the database holds the sealed key.
- status.json carries no key material.
- Thresholds: renewal 2–60, rollover 1–59, rollover < renewal.
- ACME orders (`maybeIssueLocked`, under the lock, before `advanceLocked`) only while idle, when `acmeOrderDue` says so: Renew now, the live cert inside the Renewal Threshold or of unknown expiry, or a configured name the live cert does not cover. A failed order backs off 1 h → 2 h → 4 h … 12 h (`acmeFailures`, `acmeNextAttemptAt`), raising `cert_renewal.renew_failed`; Renew now overrides the backoff. The folder-only `cert_renewal.overdue` warning is not raised for ACME.
- The HTTP-01 listener (`syncHttpChallengeListener`) runs on every tick of every web node BEFORE the source-off early return (switching ACME off must remove it), and from `saveCertRenewalConfig`. It writes `proxyConfig.acmeHttp` when it differs. A wrapper node in managed mode re-applies nginx only when its live file disagrees (`liveConfigCarries`). A failed apply is retried hourly, never per tick: each apply leaves a `.bak`. Cost per idle tick is one cached Setting read and one small file read.

**When changing this:**
- Unit tests: `tests/unit/certRotationService.test.ts` (schedule end to end against an in-memory Setting table), `tests/unit/proxySettingsCertRenewal.test.ts` (routes + manual-upload hand-back).
- Adding a source: call the same accept path under the lock (`acceptNewCertificateLocked`; only the folder source must cover the live names); extend `CertRenewalConfigSchema` in proxySettings.ts and `parseConfig`.
- A new phase or Event action: business rule 222 (narrative-222.md) and the Web Server card.

---

## services/acmeService.ts

**What it owns:** Business rule 222, the ACME half. The `acme` block inside the `certRenewal` Setting (directory URL, contact email, names, `termsAgreed`, EAB key ID + HMAC sealed, `http-01` | `dns-01`, the DNS provider with its secret sealed, `aliasDomain` + `aliasOverrides`, `dnsLookups` public | system | custom + `dnsLookupServers` 1-4 IPs — the ACME DNS lookups, used only by ACME's checks); the `acmeAccount` Setting (account key sealed, account URL, per directory URL — a new directory makes a new account); the `acmeHttpChallenges` Setting (live HTTP-01 tokens, 1 h TTL).

**Public API:** `ACME_DIRECTORY_PRESETS`, `ACME_DEFAULTS`, `parseAcmeConfig`, `mergeAcmeConfig` (secrets write-only: absent/empty keeps the stored one for the same provider, a new one is sealed), `maskAcmeConfig`, `validateAcmeConfig`, `looksLikeEmail` (the contact check: index tests, not a regex, CodeQL #149), `challengeRecords`, `putHttpChallenge` / `removeHttpChallenge` / `getHttpChallenge`, `issueCertificate`, `testAcmeSetup`, `isUnknownAccountError`, `probeAcmeDirectory`, `explainAcmeError`, `directoryUnreachable`, `type AcmeConfig`

**Cross-service deps:** `acmeDnsService` (writers, alias check, `waitForTxt`), `utils/secretBox`, `prisma.setting`, the `acme-client` package (only `Client.auto`, `createAccount`, `getAccountUrl`, `crypto.createPrivateKey`, `crypto.createCsr`).

**Used by:** `certRotationService` (parse / merge / mask / validate; `issueCertificate` from `maybeIssueLocked`), `src/api/routes/proxySettings.ts` (`POST /cert-renewal/test`), `src/app.ts` (`GET /.well-known/acme-challenge/:token` → `getHttpChallenge`).

**Invariants:**
- It only ISSUES; when to order, staging the pin and going live are certRotationService's.
- A new private key per order (`createCsr` without a key).
- `skipChallengeVerification: true` — Polaris checks DNS-01 itself against the authoritative servers of the record it actually wrote (alias-aware); acme-client's check would query the original name.
- A token outside `[A-Za-z0-9_-]{16,128}` is never looked up; token writes are serialized in-process (one issuer holds the rotation lock).
- No secret leaves this module unmasked; Events and the API get `maskAcmeConfig`.
- HTTP-01 refuses wildcard names; DNS-01 needs a provider with its secret set.
- Every order and Test first GETs the directory once (`probeAcmeDirectory`, node:https — the same trust store acme-client uses, with a `User-Agent`, which RFC 8555 §6.1 requires and Pebble enforces). An unreachable directory fails at once with the cause and an operator hint (an untrusted TLS certificate → add the CA under Trusted Certificate Authorities): acme-client 5.4 otherwise retries ~75 s and then throws `TypeError … reading 'config'`, which `explainAcmeError` also translates.
- A stored account the CA no longer knows (`accountDoesNotExist` / "Account … not found" — a CA rebuilt at the same URL, a deactivated account) is replaced ONCE per call: new key, new registration, recorded. Any other account error is thrown unchanged.

**When changing this:**
- Unit tests: `tests/unit/acmeService.test.ts` (acme-client, node:https and node:http mocked — no test reaches the network).
- Live test (done 2026-12-15): Pebble (`ghcr.io/letsencrypt/pebble`, `-dnsserver` pointed at a bind9 with TSIG-updatable zones) on the dev stack's podman network, a web container in proxy mode (`POLARIS_PROXY_CERT_PATH` + `POLARIS_PUBLIC_URL`, which binds 127.0.0.1 — relay it), Pebble's minica uploaded as a Trusted CA. Traps: the bind Pebble resolves through needs `recursion yes`, or a challenge-alias CNAME is answered without its TXT and the order fails while Polaris's own Test passes; a recreated Pebble forgets every account (the recovery above handles it).
- A new DNS provider: its secret field in `SECRET_FIELD`, a writer in acmeDnsService, a variant in `AcmeDnsProviderSchema` (proxySettings.ts).
- An acme-client major: re-check the five calls above (`src/data/dependencyTargets.json` note).

---

## services/acmeDnsService.ts

**What it owns:** DNS-01 record writes for rule 222: `createDnsWriter` for cloudflare (API token; zone found by walking the labels), azure (client-credentials token → ARM `dnsZones/<zone>/TXT/<relative>`, whole value set rewritten), route53 (`ChangeResourceRecordSets` signed by `utils/sigv4`, UPSERT the set, DELETE the exact last set), rfc2136 (`nsupdate -k <0600 key file> -t 30`, script on stdin). Challenge names (`challengeRecordName`, `aliasTarget`, `txtRecordFor`), `checkChallengeAlias`, `waitForTxt`, `nsupdateAvailable`.

**Public API:** `createDnsWriter`, `createDnsLookup`, `type AcmeLookupMode`, `challengeRecordName`, `aliasTarget`, `txtRecordFor`, `route53ChangeXml`, `nsupdateScript`, `checkChallengeAlias`, `waitForTxt`, `nsupdateAvailable`, `type AcmeDnsProvider`, `type DnsWriter`, `type DnsLookup`

**Cross-service deps:** `utils/sigv4`; node `fetch`, `node:dns/promises`, `node:child_process` (`nsupdate`).

**Used by:** `acmeService` (issuance + Test), `certRotationService` (`nsupdateAvailable` for the status).

**Invariants:**
- Every record name and value is checked before any provider call: names must be DNS names, values base64url ACME digests — nothing reaches a URL, an XML body or the nsupdate script unchecked. RFC 2136 settings (server, key name, base64 secret, zone) are validated when the writer is built.
- The TSIG secret goes in a 0600 temp file that is removed after every call, never on the command line.
- A writer's calls are serialized (apex + wildcard share one TXT name whose set Azure / Route 53 rewrite whole).
- The ACME DNS lookups setting (`createDnsLookup`) picks the resolvers for the alias check and for finding the zone's name servers, and nothing else in Polaris: `public` (default) = 1.1.1.1 / 8.8.8.8, then this server's resolver when they cannot be reached (a no-such-record answer is final) — right under split-horizon DNS, where an internal copy of the zone may lack the records; `system` = this server's resolver only; `custom` = the operator's 1-4 addresses. The TXT record is then asked of the zone's authoritative servers directly in every mode; when none is found, or three answers in a row are timeouts rather than no-such-record, `waitForTxt` waits a fixed 120 s instead of failing.

**When changing this:**
- Unit tests: `tests/unit/acmeDnsService.test.ts` (fetch stubbed, nsupdate runner injected, lookups injected).
- `nsupdate` comes from bind-utils (RHEL) / bind9-dnsutils (image); it is in knip's `ignoreBinaries`.

---

## services/nginxConfigParser.ts

**What it owns:** Best-effort regex parse of the six operator-settable directives from a live nginx config; used at bootstrap to seed `proxyConfig` and to detect customization beyond those six (drift markers). Deliberately does NOT parse the /api docs block's allow-list — `apiDocsConfig` is app-authoritative and never seeded from nginx.

**Public API:** `parseNginxConfig`, `parseNginxConfigText`

**Cross-service deps:** none (proxyConfig types only).

**Used by:** `src/services/nginxApplyService.ts` (bootstrap + drift status), `tests/unit/nginxConfigParser.test.ts`.

**Invariants:**
- Whole-line comments are stripped before matching so comment text doesn't trip drift detection; drift reports unknown `proxy_pass` targets, unknown `add_header` keys, or a location-block count ≠ `EXPECTED_LOCATION_BLOCKS` (12), plus `ACME_HTTP_LOCATION_BLOCKS` (2) when the rendered ACME HTTP-01 server block is present (rule 222). The HTTPS port is read from the first `listen <N> ssl`, so that block's plain `listen 80;` never shadows it.
- Missing file returns defaults with `managedMode=false`; `KNOWN_PROXY_PASS_PATTERNS` + `KNOWN_ADD_HEADERS` define the template's expected schema.
- `allow` lines are collected ONLY from `/metrics*` location blocks (`extractLocationBlocks`, brace-matched) — a file-global scan would merge the /api block's RFC1918 allows into `prometheusAllowIps` at bootstrap, silently widening the metrics allow-list. `tests/unit/nginxConfigParser.test.ts` pins this.

**When changing this:**
- Update the KNOWN_* sets in lockstep with the nginx template, and keep regexes tight to avoid false-positive drift.
- Any new location block carrying its own `allow` lines must keep the metrics-scoped collection honest — see cross-cutting/deployment's location-count rule.

---

## services/nginxRenderer.ts

**What it owns:** Renders `proxyConfig` + env-derived values + the API-docs allow posture into a complete nginx server config (from `deploy/nginx/polaris.conf.template`), with a deterministic SHA-256 so the updater and apply service can detect drift.

**Public API:** `renderNginxConfig`, `RenderInput`

**Injection guard:** `tlsProtocols` lands unquoted in `ssl_protocols`, so `renderSslProtocols` refuses (throws) anything but `TLSv1.2` / `TLSv1.3` — defence in depth behind `proxyConfigService`'s validation. Pinned by `tests/unit/proxyConfigTlsInjection.test.ts`. Same for `acmeHttp` (rule 222): `renderHttpChallengeServer` refuses a name that is not a plain DNS name (it lands unquoted in `server_name`) and a port that is out of range or equals `httpsPort`.

**`{{HTTP_CHALLENGE_SERVER}}`** sits inline after the `map` block's closing brace and renders empty when `acmeHttp` is null, so an install without HTTP-01 renders byte-identical to the template before it existed (no hash churn, no drift). When set: a second `server` block for the certificate's names, challenge path to `127.0.0.1:<polarisPort>`, everything else `301` to HTTPS (with `:<httpsPort>` when not 443). Every directive in it is already on the wrapper's allowlist; `tests/unit/nginxConfContentCheck.test.ts` renders each combination with and without it.

**Cross-service deps:** none (reads the on-disk template at runtime; the `apiDocsAllow` input is COMPUTED BY CALLERS via `apiDocsAccessService.deriveApiDocsNginxAllow` so the renderer stays I/O-free and deterministic).

**Used by:** `src/services/nginxApplyService.ts` (apply + drift status), `src/services/updateService.ts` (restart-time re-render), `tests/unit/nginxRenderer.test.ts`.

**Invariants:**
- Rendered bytes are identical for a given input (deterministic hash — no timestamps/random); CRLF is normalized at read time so Windows checkouts match Linux renders.
- Placeholders are `{{TOKEN}}` substituted by split/join (never regex); togglable directives are whole-line replacements.
- `RenderInput.apiDocsAllow` is REQUIRED so the compiler finds every call site — a new render caller that forgets it would ship a template with an unsubstituted `{{API_DOCS_ALLOW_BLOCK}}`. Disabled renders as `deny all;` alone (off means off at the edge too).

**When changing this:**
- Verify the template path resolves in both `src/` (tsx dev) and `dist/` (tsc prod) layouts; substitution token names must match the template exactly.

---

## services/haService.ts

**What it owns:** the `ha.config` Setting and everything the High Availability tab reads — the three nodes and their cluster addresses, the witness placement, the etcd certificate authority, Patroni's four credentials plus the etcd cluster token, the two file-sync keypairs, and the load-balancer figures used to estimate downtime. Also assembles the guidance card (`computeAdvisories`) and reads live cluster state from the local Patroni.

**Public API:** `getHaConfig`, `invalidateHaConfigCache`, `redactHaConfig`, `enableHa`, `disableHa`, `computeAdvisories`, `getClusterStatus`, `issueEtcdCert`, `detectLocalAddresses`, `measureRtt`, `HA_CONFIG_KEY`, `DEFAULT_TTL_SEC`, `SYNC_KEYGEN_ATTEMPTS`, and the `HaConfig` / `HaNode` / `HaRole` / `HaClusterStatus` / `HaAdvisories` types.

**Cross-service deps:** `settingsStore` (10s TTL), `haHeartbeatService` (`WAL_SAMPLES_KEY`), `utils/haAdvisories` (all the arithmetic), `utils/dbConnections`, `utils/proxyMode`, `utils/publicUrl`, `prisma` for `pg_database_size` / `pg_stat_replication` / `current_setting`. Shells out to `openssl` for the CA and member certificates, and to `id` / `rpm` / `chronyc` for host facts. Read by `haEnrollmentService`.

**Used by:** `src/api/routes/ha.ts` (every operator route), `haEnrollmentService` (config + `issueEtcdCert` when building a bundle).

**Invariants:**
- **The secret leaf names are the contract, not decoration.** `Setting.value` sealing walks the blob recursively and matches on the KEY name, so credentials are stored as `{ password }`, keys as `{ privateKey }` and the etcd token as `{ token }`. Renaming any of those to something more descriptive silently stores it in plaintext. This is why nothing was added to `SECRET_CONFIG_KEYS`.
- **`redactHaConfig` is the only shape that may reach a response.** It reports presence flags, never values. An integration test asserts no `privateKey` and no PEM header appears in `GET /ha/status`.
- **Re-enabling never rotates anything.** `enableHa` keeps existing credentials, CA and sync keys, because a node already holds certificates signed by them; re-running Enable to fix a typo in an address must not invalidate the cluster.
- **`getClusterStatus` is tolerant by design.** Before adoption there is no Patroni at all, and the tab has to render its build instructions in exactly that state — so an unreachable API is `available: false` with a reason, never a thrown error. It accepts both `master` (Patroni 3.x) and `primary` (4.x) as the leader role rather than pinning a version.
- **Patroni REST in either scheme (business rule 117(j)).** `patroniGet` tries `https://127.0.0.1:8008` through a userland-undici Agent with certificate checks off (loopback, GET-only, no credential), then `http://`, remembering which answered; `refreshPatroniScheme` (10-min cache) feeds `capacityService`'s `ha_patroni_rest_cleartext`. An operator-set `POLARIS_PATRONI_REST` is used as given and silences that reason.
- **`automaticFailover` is only true when no replica carries `nofailover`.** That tag is how the standby ships, and removing it is the deliberate act that arms failover after a rehearsal.
- **Advisories answer "unknown" rather than guessing.** Every probe is best-effort (the DB role may lack `pg_read_all_settings`, `rpm` may be absent), and a figure that could not be measured must read as unmeasured — a confident green tick that quietly meant "probably" is worse than a blank.
- **`generateSyncKeypair` retries.** ssh2's ed25519 generator intermittently emits a private key its own parser rejects (about one attempt in three on Node 20+); without the loop, one Enable in three would 500 after having already created the CA. The same bug is why `windowsSshOnboardingService.generateKeypair` retries — fix them together.

- **Host facts must not hardcode a PostgreSQL major.** `probeHostFacts` reads the Timescale version with `rpm -qa timescaledb-2-postgresql-*`, not `-q` against one major: the package name carries the major, so a literal reports "not installed" on every host that has moved. That figure is compared BETWEEN the two nodes to catch a skew that would stop a replica replaying the primary WAL, so a silent "none" on both sides reads as agreement — the worst available answer. A null reading means **"nothing to compare"**, never "no TimescaleDB on this host" — the extension is required (business rule 52), so the only way the probe's catch fires is `rpm` itself being unavailable. Note the null is not inert: `haEnrollmentService.ts` omits `shared_preload_libraries: timescaledb` from the generated standby Patroni config when it is absent. `enableHa` still carries `/usr/pgsql-17/bin` and `/var/lib/pgsql/17/data` as fallbacks for a host that was never probed; keep them in step with `PG_MAJOR` in `deploy/setup-rhel.sh` and `deploy/ha/setup-rhel-ha.sh`.

**When changing this:** adding a config field means deciding first whether it is a secret, and if so naming its leaf `password` / `privateKey` / `token`; then `redactHaConfig`, the rendered output in `haEnrollmentService`, and the `ha.config` entry in `polaris-domain-model` → platform.md. Changing `DEFAULT_TTL_SEC` changes both the downtime estimate and the Patroni template — they must move together, and docs/HA.md quotes the number to operators.

---

## services/haEnrollmentService.ts

**What it owns:** how a node joins the cluster — token minting, the pending/approve/deliver ladder, the node bundle, the bootstrap script and the teardown script. The only service reachable (in part) without a session.

**Public API:** `mintNodeToken`, `registerEnrollment`, `pollEnrollment`, `listEnrollments`, `approveEnrollment`, `rejectEnrollment`, `claimBundle(requestId, sourceIp)`, `expireStaleEnrollments`, `hashRequestId`, `buildNodeBundle`, `renderNodeScript`, `renderTeardownScript`, `renderPatroniYml`, `TOKEN_TTL_MS`, `APPROVAL_WINDOW_MS`, `CLAIM_WINDOW_MS`.

**Cross-service deps:** `haService` (config + `issueEtcdCert`), `certInfo` (`getServerCertFingerprint` for the script's pin), `utils/password` (argon2id), `utils/bearerToken` (the `polaris_<32>` format), `utils/tarWriter`, `utils/paths` (`ENV_FILE`), `utils/publicUrl`, `node:zlib`.

**Used by:** `src/api/routes/ha.ts` — `haRouter` for minting and approval, `haEnrollRouter` for the three unauthenticated node calls.

**Invariants:**
- **A token buys the right to ASK, never the bundle.** Registration records the source address and the SSH host keys presented and stops at `pending`; only an operator moves it to `approved`. This is the entire security model: a bundle contains `.env` (the key that decrypts every credential), the nginx private key and the database passwords, so a leaked script must surface as a request a human can reject.
- **The token is spent at registration, before approval.** A second attempt with the same token is refused, and the attempt is itself visible. Claiming is a conditional `updateMany` on `status`, so two simultaneous registrations cannot both win.
- **The bundle downloads exactly once.** `claimBundle` flips `approved` → `delivered` with a conditional update BEFORE building the archive. A build failure therefore burns the approval and the operator re-approves — the right way round, since a second copy of a bundle full of private keys is worse than a repeated click.
- **The poll handle is a credential (business rule 117(i), re-scan F86).** Only `hashRequestId(handle)` (SHA-256) is stored, in `requestIdHash`; `expireStaleEnrollments` runs before every register / poll / approve / claim (issued past `expiresAt`, pending past 30 min, approved past `CLAIM_WINDOW_MS` = 10 min) and keeps the digest so the script reads "expired"; `claimBundle` refuses a caller whose address is not `registeredFromIp` WITHOUT spending the approval, and its conditional update also requires `approvedAt` inside the claim window.
- **New clusters' Patroni REST API is TLS (117(j), F69/F83).** `renderPatroniYml` (and `deploy/ha/patroni.yml.example`) set `restapi.certfile` / `keyfile` to the node's etcd member cert and `ctl.cacert`; `listen` stays 0.0.0.0 (one listener — the loopback readers need it). Every loopback reader must try HTTPS (no cert check) then HTTP: `haService.patroniGet`, the drop-ins' ExecStartPre, `polaris-ha-role.sh patroni_code`, `update-linux.sh`, `setup-rhel-ha.sh`.
- **The witness bundle carries etcd material only.** No `.env`, no nginx key, no database credentials. A vote does not need to be able to impersonate the application.
- **Every rejection on the unauthenticated surface returns identical text.** A caller must not be able to tell "no such token" from "expired" from "already used".
- **The script carries the token and nothing else sensitive.** Asserted in `tests/unit/haEnrollmentService.test.ts` against every credential in the config. It pins the nginx leaf (`--pinnedpubkey`) and forces the route (`--resolve`) so a private-address install needs no second certificate and DNS is not trusted.
- **A database node's bundle refuses to build without `POLARIS_PROXY_CERT_PATH`, and refuses FIRST.** The standby must serve the identical leaf agents pin, so a bundle without it would build a node the whole fleet rejects. The check sits with the other 409s at the top of `buildNodeBundle`, above `issueEtcdCert` — not down in `readProxyCert` where the value is actually used. It was there until 2026-09-10, and being there meant it almost never fired: the `entries.push(...)` for a non-witness role evaluates `readEnvFile()` before `readProxyCert()` (arguments evaluate left to right), so on any host whose `.env` was unreadable the operator got a 500 about `.env` and could never reach the one message that names what they have to fix. It also minted a node certificate first and threw it away. Keep new preconditions up there for the same two reasons.

- **The teardown script follows THIS host, not the shipped default.** `renderTeardownScript` derives the PostgreSQL unit to unmask, enable and start from the major in `hostFacts.pgBinDir` / `pgdata` (`pgMajorFromPaths`), falling back to `DEFAULT_PG_MAJOR` only when neither was ever probed. A cluster built on 15 is torn down to `postgresql-15` even after the setup scripts moved to 17 — naming the wrong unit leaves the operator with a database that never starts and no clue why. Two unit tests pin both directions.

- **The bundle carries the peer's host-key fingerprints (business rule 117).** `buildNodeBundle` adds `sync/peer_host_fingerprints` from `peerHostFingerprints(cfg, role)` — the OTHER node's `nodes[peer].sshHostKeys` (recorded by `rememberNodeHostKeys` at its bundle download), well-formed `SHA256:` only; omitted when the peer has not enrolled. `polaris-ha-role pin-peer` pins only a matching key. `renderPatroniYml` writes `sslmode: verify-full` + `sslrootcert: /etc/polaris/pg-tls/ca.crt` under replication and rewind (new clusters serve the member's etcd cert to PostgreSQL).

**When changing this:** anything added to a bundle needs the witness exclusion re-checked (does a vote need it?) and `renderBundleReadme` updated, since that file is what the operator reads on the node. Changing the script's flow means changing the poll strings it greps for (`"ready":true`, `rejected`, `expired`, `delivered`) in lockstep with `pollEnrollment`. New file paths in a bundle must stay under 99 bytes — `tarWriter` refuses longer names rather than truncating them.

---

## services/haHeartbeatService.ts

**What it owns:** The active-instance heartbeat and the WAL-rate ring behind the active/standby HA deployment (docs/HA.md). Two Setting rows: `ha.activeInstance` = `{instanceId, hostname, pid, at}`, re-stamped every 30s by the scheduler role and deleted on a clean shutdown, and `ha.walSamples` = a 288-entry (24h, one per 5 min) ring of `pg_current_wal_lsn()` readings used to size the WAN link, `max_slot_wal_keep_size` and `maximum_lag_on_failover` BEFORE anyone enables HA. It also owns the install's identity file, `<STATE_DIR>/data/instance-id`.

**Public API:** `evaluateHeartbeat` (pure), `checkActiveInstanceConflict`, `stampActiveInstance`, `releaseActiveInstance`, `resolveInstanceId`, `getSelfIdentity`, `appendWalSample`, `isHeartbeatEnabled`, `__resetInstanceIdentityForTests`, `ACTIVE_INSTANCE_KEY`, `WAL_SAMPLES_KEY`, `INSTANCE_ID_FILE`, `HEARTBEAT_INTERVAL_MS`, `CONFLICT_WINDOW_MS`, `WAL_SAMPLE_EVERY_TICKS`, `WAL_SAMPLE_RING_SIZE`, `ActiveInstanceStamp`, `InstanceIdentity`, `WalSample`, `HeartbeatVerdict`.

**Cross-service deps:** `prisma` (settings), `src/utils/dbConnections.ts` (`getDirectDatabaseUrl` gates the WAL read), `src/utils/paths.ts` (`STATE_DIR` locates the identity file), `node:os`, `node:fs`, `node:crypto`. No other service.

**Used by:** `src/jobs/activeInstanceHeartbeat.ts` (the 30s tick, scheduler role only), `src/app.ts` (boot guard before `listen()`, gated on `cfg.runsSchedulers`, which increments `polaris_ha_active_instance_conflict_total` and exits 1 on a conflict; and the SIGTERM/SIGINT handler, which calls `releaseActiveInstance()` on the same role gate).

**Invariants:**
- **Identity is the INSTALL, not `os.hostname()`** (business rule 62). `resolveInstanceId()` returns `POLARIS_HA_INSTANCE_ID`, else a uuid persisted at `INSTANCE_ID_FILE` (`<STATE_DIR>/data/instance-id`), else — only when that file cannot be written — the hostname, with a warning. This is not cosmetic: a container's hostname is its container id, regenerated on every recreate, so the hostname rule made every Docker image upgrade look like a second host and refuse to boot. Never reintroduce a hostname comparison as the primary identity. The known cost is that copying a whole state directory to a second host clones the id; docs/HA.md §5 tells the operator to set `POLARIS_HA_INSTANCE_ID` there.
- **A stamp with no `instanceId` falls back to hostname comparison.** Those were written by a release predating the field; guessing "that's me" would open exactly the hole the guard closes. It costs one 90s wait on the upgrade that introduces the id, and nothing after.
- **The asymmetry is the whole design.** A FOREIGN stamp younger than `CONFLICT_WINDOW_MS` blocks a boot; this install's OWN stamp never does, whatever its age. Without that exception a systemd restart mid-tick would leave the app permanently refusing to start.
- **A clean shutdown releases the claim, a kill does not.** `releaseActiveInstance()` deletes the row only when the stored stamp is ours (never a peer's) and latches `released` so an in-flight tick cannot resurrect it; `stampActiveInstance()` returns null afterwards. `kill -9`, an OOM or a host reset leave the stamp, which is precisely when the 90s window should apply.
- **Not a lock.** A stale stamp expires (90s = three missed writes), so a legitimate failover is delayed by at most one systemd restart, never blocked. Do not add waiting, retrying-until-clear, or a longer window without re-reading why: this is the LAST guard, behind the Patroni lease, the systemd `ExecStartPre` role check, and `DATABASE_URL=localhost` on both nodes. It exists only for two hosts pointed at ONE database.
- **Falls open on anything it cannot parse.** A malformed stamp, an unparseable timestamp or a read error are all "no conflict" — a corrupt bookkeeping row must never be able to wedge the app, and the schema sanity check already fails loudly on a genuinely unusable database.
- A future-dated foreign stamp (peer clock skew) counts as LIVE. Erring toward "someone else is running" is the safe direction.
- Production only (`isHeartbeatEnabled`), so dev and the test suite never trip on it; `POLARIS_HA_HEARTBEAT=off` is the documented escape hatch.
- `appendWalSample` is advisory: it logs at debug and returns null when the role lacks WAL introspection or the query fails. Nothing depends on it to run.

**When changing this:** the window arithmetic is asserted in `tests/unit/haHeartbeatService.test.ts` (`CONFLICT_WINDOW_MS / HEARTBEAT_INTERVAL_MS === 3`, ring = 24h) — change the constants and those assertions together, and update docs/HA.md §5, which states the 30s/90s numbers to operators. That file also pins the container-recreate case (predecessor's fresh stamp, new hostname, same id ⇒ no conflict); keep it, it is the regression the identity change exists for. Any change to how identity is derived is an operator-visible change in three more places: `.env.example`, `.claude/skills/deploy/references/env-vars.md` and the Docker section of docs/INSTALL.md. If the stamp ever gains a reader beyond the boot guard (an HA status card, for example), state whether that reader tolerates a stale row before relying on it.

---

## services/settingsStore.ts

**What it owns:** The generic TTL-cached accessor for JSON-blob Setting rows — `createSettingStore<T>({key, ttlMs, parse})` returning `{get, peek, save, createIfAbsent, invalidate}`. The store owns the read cache, the row I/O, and cache priming on save; callers keep their parse (defaults merge) and write-side validation/merge rules.

**Public API:** `createSettingStore`, `SettingStore<T>`.

**Cross-service deps:** `prisma` (settings) only.

**Used by:** `azureAuthService` (key `sso`), `entraProxyAuthService` (key `entraProxy`), `dashSettingsService` (key `dashConfig`, 10s TTL = the cross-process propagation delay to the dash listener). Other Setting-blob sites still hand-roll the pattern — migrate them onto this as they're touched., `passwordPolicyService` (key `passwordPolicyConfig`, 10s TTL — but its `get` wrapper swallows a read error and answers the DEFAULT policy, because a settings outage must not lower the password bar) and `passkeyService` (key `passkeyConfig`, 10s TTL — whose wrapper swallows the same error and answers mode `off`, the opposite posture, because that row decides whether a credential may sign someone in)

**Invariants:**
- The cache is per-process, exactly like the hand-rolled copies it replaced — a write in one role propagates to other roles only after their ttlMs expires. Don't shorten a TTL without checking what read frequency it implies (dash consults its store on every request).
- `save` primes the cache with the written value (it does not invalidate) — callers that need a post-save DB re-read must call `invalidate()` themselves.
- `createIfAbsent` is the one-statement insert-if-absent (`createMany` + `skipDuplicates`) for a FIRST decision that must never overwrite one made meanwhile; a read-then-`save` races. It primes the cache when it wrote, drops it when a row was already there.
- `parse` runs on every cache miss and must be total (handle `undefined` = missing row).

**When changing this:** anything altering cache semantics changes every adopter at once — check each adopter's TTL expectation (auth gates, the dash listener's per-request read) before touching expiry behavior.

---

## services/dashSettingsService.ts

**What it owns:** Persistence of the Dash wallboard operator config — the `dashConfig` Setting row `{ enabled (default false), ipScope ("rfc1918"|"all"|"custom", default "rfc1918"), allowedCidrs (canonical IPv4 CIDRs for the custom scope) }` — with a ~10s TTL in-process cache. The TTL is the **cross-process propagation delay**: the web process writes the row (Server Settings → Web Server → Dash Wallboard), the dash process (`POLARIS_ROLE=dash`) reads it on every request through the cache, so a toggle lands within ~10s with no restart.

**Public API:** `getDashSettings`, `saveDashSettings`, `invalidateDashSettingsCache`, `defaultDashSettings`, `DASH_SETTING_KEY`, `DashSettings`, `DashIpScope`

**Cross-service deps:** `src/utils/cidr.ts` (`normalizeAllowlistCidr`), `AppError` (prisma otherwise).

**Used by:** `src/dash/dashServer.ts` (per-request kill-switch + `isSourceAllowed` scope decision), `src/api/routes/serverSettings.ts` (`GET/PUT /server-settings/dash`).

**Invariants:**
- `enabled` defaults FALSE — a new unauthenticated surface must never silently appear on upgrade; the operator flips it on once.
- Parsing is tolerant: a garbage/wrong-typed row falls back per-field to the safe defaults (never throws on read); a legacy `rfc1918Only` boolean migrates to `ipScope` (true→rfc1918, false→all). Invalid stored CIDRs are dropped on parse.
- `saveDashSettings` validates + normalizes custom CIDRs (throws 400 on an invalid entry) and REJECTS an enabled+custom+empty list (would lock every viewer out). Disabling is the way to turn the surface off.
- Writes invalidate the cache synchronously in the writing process; the OTHER process converges via TTL expiry — don't assume immediate cross-process visibility.

**When changing this:**
- New fields need a default + tolerant parse + merge handling, AND the Web-Server-tab card (`public/js/server-settings-ntp-web.js` `dashCardHtml`/`handleDashSave`) + the `PUT /server-settings/dash` Zod schema updated in lockstep.
- Don't lengthen the TTL casually — it's the operator-visible latency of the kill-switch.
- The gate DROPS unauthorized sources (socket destroy in dashServer, not a 403) — keep that stealth posture in mind when touching the scope decision.

---

## services/ipv6GateService.ts

**What it owns:** Whether IPv6 is ON for the install (business rule 128) — the `ipv6Config` Setting `{ enabled: boolean | null, setBy: "install" | "operator" | null, installHostAddresses }` — decided once at install from host detection, then an operator toggle; and whether this process can REACH IPv6.

**Public API:** `ipv6Enabled()` (sync, cached), `ipv6Dialable()` (sync, cached: on AND reachable — a routable address or `hasIpv6Route`), `getIpv6Status()`, `initializeIpv6Setting()`, `setIpv6Enabled(enabled, actor)`, `parseIpv6Config`, `routableHostIpv6(ifaces)`, `decideIpv6Enabled(stored, hosts)`, `decideIpv6Dialable`, `hasIpv6Route()`, `installIpv6DnsGate(waitMs?)`, `_resetIpv6GateForTests`, `Ipv6Config`, `Ipv6Status`

**Cross-service deps:** `settingsStore` (`createSettingStore`, 30s TTL), `eventLogService` (`settings.ipv6.initialized`, `settings.ipv6.updated`), `utils/cidr.ts` (`isIpamIpv6Address`), `utils/dnsFamilyGate.ts` (`installDnsFamilyGate`), `node:os` (`networkInterfaces`), `node:dgram` (the route check).

**Used by:** `src/index.ts` (`installIpv6DnsGate` before app.js loads, every configured role — rule 128(e)), `dnsService` (`ipv6Enabled()` gates the AAAA step of every forward lookup mode), `jobs/initIpv6Setting.ts` (the install-time decision), `api/routes/serverSettings.ts` (`GET|PUT /server-settings/ipv6`), `api/routes/auth.ts` (`/auth/me → ipv6Enabled`, `ipv6Dialable`), `fortigateService` / `fortimanagerService` (skip the dhcp6 / RA / IPv6 lease reads, `NO_INTERFACE_IPV6`), `discovery/discoveryEngine → syncDhcpSubnets` (`withoutIpv6`), `interfaceInventoryService` / `monitoringService` / `api/routes/agents.ts` (`splitInterfaceAddresses(…, ipv6Enabled())`), `monitoringService → dial()` and `jobs/monitorAssets.ts` (`assetDialAddress(…, ipv6Dialable())`, loss sweep), `primaryIpv6Service`, `api/routes/assets.ts` / `mibs.ts` / `credentials.ts` (SNMP walk, agent-install target).

**Invariants:**
- The switch moves only twice over an install's life: once at install (`initializeIpv6Setting`, which never overwrites a decision — the row is its marker; it writes with `store.createIfAbsent`, so an operator decision landing between its read and its write wins; only a legacy undecided row is replaced with `save`) and whenever an operator saves the toggle. The host gaining or losing IPv6 changes nothing; the card only says so.
- Undecided (no row yet — a monitor / discovery role booting before web) answers the same host detection the install-time decision writes.
- `ipv6Enabled()` / `ipv6Dialable()` never await — read on every interface write and probe target. A settings-read failure keeps the last answer.
- Each process role has its own cache: a toggle reaches monitor / discovery within ~60s + the store TTL.
- A refresh does not publish an answer that is older than a write: `writeGeneration` is bumped by every write (toggle, install decision, test reset), and a `getIpv6Status` that started before it returns its result to its caller but leaves the cache alone. The route probe can hold a refresh for a second, long enough to land after the writer's own refresh.
- Off stops new IPv6 writes; it does not purge IPAM (observed rows expire, others stay). `primaryIpv6Service` clears unpinned primaries.
- **Off sends no AAAA query (rule 128(e)).** `installIpv6DnsGate` wraps `dns.lookup` / `dns.promises.lookup` for the whole process (`utils/dnsFamilyGate.ts`): unspecified family → 4, explicit family 6 → ENOTFOUND with no query. That reaches every transport (fetch, undici, http(s), net, tls, ldapts, ssh2, net-snmp, pg) and every explicit `dns.lookup`. It does NOT reach the c-ares Resolver, DoH / DoT (dnsService gates those) or a spawned binary that resolves on its own (`icmpPing` adds `-4` for a name). Until the first settings read lands, host detection answers; `installIpv6DnsGate` waits up to 5 s for it.
- Dialling reads `ipv6Dialable()`, never `ipv6Enabled()`: on without reach (a container on an IPv4-only network) must leave an IPv6-only asset unpolled, not polled into down. `hasIpv6Route` is a UDP `connect()` to 2000::1 — a route lookup, no packet sent.

**When changing this:**
- A new IPv6 path (a collector, a discovery read, a UI surface) must read `ipv6Enabled()` (server) or `polarisIpv6Enabled` (browser, from `/auth/me`) — or it leaks IPv6 onto an install that switched it off. A new dial site reads `ipv6Dialable()`.
- A new DNS path: a system lookup is covered by the gate; a `dns.Resolver.resolve6` / `resolveAny`, a DoH / DoT AAAA query, or a spawned tool handed a NAME (`ping`, `fping`, `traceroute`) is not — gate it on `ipv6Enabled()` / pass `-4`, or hand the tool an address.
- The Server Settings card is `public/js/server-settings-ntp-web.js → ipv6CardHtml` / `handleIpv6Save`.

---

## services/dashRoleSnapshotService.ts

**What it owns:** The Dash wallboard's permission identity: loads the seeded built-in `readonly` Role and materializes it via `snapshotFromRole()` (60s TTL cache) so `dashServer` can stamp `req.roleSnapshot` and every existing `requirePermission` / `hasPermission` / `ensureRoleSnapshot` gate resolves the anonymous caller as a readonly user with zero changes to `permissions.ts`.

**Public API:** `getReadonlyRoleIdentity` (→ `{ snapshot, regionTags }`), `invalidateDashRoleSnapshotCache`, `DashRoleIdentity`

**Cross-service deps:** `src/api/middleware/permissions.ts` (`snapshotFromRole`, `SessionRoleSnapshot`).

**Used by:** `src/dash/dashServer.ts` (snapshot injector middleware + the synthetic `GET /dash/api/v1/auth/me`).

**Invariants:**
- The `readonly` role is `isProtected` (uneditable), so the 60s TTL is defense-in-depth, not a freshness requirement.
- Missing `readonly` row ⇒ AppError 500 ("mis-seeded") — never a silent empty-permission fallback.
- `resolveSnapshot()` in permissions.ts returns `req.roleSnapshot` when already set — that contract is what makes injection work; if permissions.ts ever stops short-circuiting on a pre-set `req.roleSnapshot`, the whole Dash permission model breaks.

**When changing this:**
- If Dash ever becomes role-configurable (not hardcoded `readonly`), route the choice through dashSettingsService and keep the snapshot provider injectable (dashServer's `identityProvider` test seam).

---

## services/proxyConfigService.ts

**What it owns:** Persistence + validation of the operator-settable `proxyConfig` (single Setting row) with a short-TTL in-process cache — httpsPort, TLS protocols, HTTP/3 toggle, HSTS, Prometheus allow-list, `managedMode`, and the ACME HTTP-01 listener `acmeHttp` (not operator-settable; rule 222).

**Public API:** `getProxyConfig`, `proxyConfigRowExists`, `saveProxyConfig`, `invalidateProxyConfigCache`

**Validation trap:** `saveProxyConfig` merges the request body WITHOUT `parseProxyConfig`'s allowlist, so `validateProxyConfig` must check every `tlsProtocols` element itself (and that `tlsProtocols` / `prometheusAllowIps` are arrays). A count-only check let a string such as `TLSv1.3; include …` reach the nginx template.

**Cross-service deps:** none (prisma, proxyConfig types, AppError).

**Used by:** `src/services/nginxApplyService.ts` (apply / bootstrap / drift), `src/api/routes/proxySettings.ts`.

**Invariants:**
- Single cached row per process with a short TTL; `invalidateProxyConfigCache()` clears it synchronously and writes always invalidate.
- Validation: httpsPort 1–65535, TLS protocols a non-empty subset of {TLSv1.2, TLSv1.3}, HTTP/3 requires TLSv1.3, allow-list entries parse as IPs; partial updates merge into current state.
- `acmeHttp` (rule 222): null, or `{ port, names }` with the port 1–65535 and not `httpsPort`, and 1–100 plain lower-case DNS names (no wildcard). It is written only by `certRotationService.syncHttpChallengeListener`. `refuseReservedProxyKeys` in proxySettings.ts refuses it on `PUT /` and `/apply`, next to `managedMode` and the apply bookkeeping.

**When changing this:**
- Port/IP/protocol validation is security-relevant; new fields need defaults + merge/validate handling. Don't change the Setting key without a migration.

---

## services/privilegedSysadmin.ts

**What it owns:** Thin TypeScript glue around the root `/usr/local/sbin/polaris-nginx-apply` shell script — stages files into `/run/polaris-nginx-stage` and runs the wrapper as root with bounded output capture. **Preferred path: START `polaris-nginx-apply@<op>.service`** (`deploy/polaris-nginx-apply@.service`, a root oneshot; instances `apply-config` / `rotate-cert` / `reload` / `verify-listening-<port>`, the only ones the polkit rule allows) and read the wrapper's output from `/run/polaris-nginx-stage/<op>.out`, which the unit writes (`StandardOutput=truncate:`). **Fallback** while that unit is not installed (the administrator has not approved the held root helper): `sudo -n` the wrapper, as before. The wrapper (not this module) is the entire privileged surface. Business rule 117(o).

**Public API:** `NginxApplySubcommand`, `WrapperResult`, `runNginxApply`, `stageNginxConfig`, `stageCertAndKey`, `isWrapperAvailable`

**Cross-service deps:** none (node spawn/fs, AppError, logger).

**Used by:** `src/services/nginxApplyService.ts` (config apply + cert rotation).

**Invariants:**
- All subcommand/arg validation lives in the shell script — this module only stages files + spawns; captured output is size-capped with a truncation flag. The `--apply-helpers` hint is appended after the cap with room reserved, so it survives a full 64 KB of output (2026-11-16).
- Stage dir/files are written with restrictive modes; `ensureStageDir` is a defensive fallback when systemd-tmpfiles didn't run.
- **The sudo path cannot work from a shipped `polaris-web.service`.** That unit is `ProtectSystem=strict`; a sudo inherits its mount namespace, so even root sees `/etc/nginx`, `/run` and `/var/log/nginx` read-only. The web unit lists `-/run/polaris-nginx-stage` in `ReadWritePaths` so THIS process can stage; root's half must run in the started unit. Every Save & Apply and every managed-mode update render failed on systemd installs from the split-role cutover (2026-05-27) until 2026-11-09.
- A stale `<op>.out` is removed before each start, so an earlier run's output is never read as this one's. A polkit refusal (start denied, no output file) and a read-only failure on the sudo path both come back with the `polaris-update-sync --apply-helpers` hint.

**When changing this:**
- `isWrapperAvailable()` lets route handlers short-circuit on dev boxes that lack the wrapper.
- A new wrapper subcommand needs: a `case` in `deploy/scripts/polaris-nginx-apply.sh` (one argument — a unit instance carries one), an instance in the polkit regex (`deploy/polkit/49-polaris.rules`), and `instanceFor` here — its result must match `^[a-z0-9-]+$`, which `runNginxApply` checks before the instance becomes a unit name or a path; the out-file path is then `posix.resolve`d and must still start with the stage dir. The containment check is the idiom CodeQL js/path-injection recognises; it does not count the regex (#124/#125 stayed open with only the regex, 2026-11-12). The source it traces is the operator's HTTPS port (`verify-listening-<port>`). `tests/unit/nginxApplyUnit.test.ts` evaluates the polkit rule and checks the web unit covers every `/run` path this module and `updateService` write.

---

## services/queueService.ts

**What it owns:** Monitor work queue mode dispatch (cursor vs. pg-boss) and pg-boss runtime lifecycle. Boot-time mode capture ensures the running process's queue strategy is frozen at startup despite subsequent Setting writes.

**Public API:** `detectPgboss`, `isPgbossInstalled`, `getQueueMode`, `setQueueMode`, `getBootTimeMode`, `initializeQueue`, `startPgbossWorkers`, `stopPgbossWorkers`, `isPgbossRunning`, `QUEUE_NAMES`, `QueueMode`, `publishDiscoveryJob`, `failActiveDiscoveryJobs`, `DISCOVERY_QUEUE_NAME`, `DISCOVERY_JOB_HEARTBEAT_SECONDS`.

**Cross-service deps:** `monitoringService.ts`.

**Used by:** `src/app.ts` — queue initialization and pg-boss worker lifecycle; `src/jobs/monitorAssets.ts` — queue mode dispatch and job publishing; `src/api/routes/serverSettings.ts` — queue mode write; `src/services/capacityService.ts` — capacity snapshot input (queue mode + pg-boss status).

**Invariants:**
- **Finished monitor jobs are kept 1 hour, not 1 day** (`MONITOR_JOB_DELETE_AFTER_SECONDS`, the monitor queues' `deleteAfterSeconds`). Monitor jobs number roughly assets × cadences per minute, so this window sets the size of `pgboss.job`: at 1 day, prod (~1,700 assets) held ~8.7M completed rows / 10 GB and job fetches took 7 s, with completions queued behind them (2026-11-24). 1 hour keeps the `failed` depth gauge meaning "failed in the last hour". Nothing reads a completed monitor job. Discovery and scan queues keep their day.
- **Boot-time mode capture:** mode read once at startup into `bootTimeMode`; `setQueueMode()` updates Setting + cache but never affects running process. New mode takes effect on next restart only.
- **Six queue names (Phase 2):** `polaris-monitor-probe`, `polaris-monitor-fastfiltered`, `polaris-monitor-telemetry`, `polaris-monitor-systeminfo`, `polaris-monitor-lldp`, `polaris-monitor-storage` (jobs prefixed `polaris-monitor-*`). LLDP and Storage each get their own dedicated worker pool (default 12 workers, env `POLARIS_MONITOR_LLDP_WORKERS` / `POLARIS_MONITOR_STORAGE_WORKERS`) running `runLldpFor` / `runStorageFor` from monitoringService. Floating priority order at Phase 2: probe > fastFiltered > lldp > storage > telemetry > systemInfo (current order below). The publisher in `monitorAssets.ts` gates LLDP/Storage on `Asset.lastLldpAt + lldpIntervalSeconds` / `Asset.lastStorageAt + storageIntervalSeconds`; the legacy `collectSystemInfo` still walks both as session-coalesced side effects on the same SNMP session and the persist paths are idempotent against double-walks. **SD-WAN (2026-09-23)** adds `polaris-monitor-sdwan` (`QUEUE_NAMES.sdwan`, `expireInSeconds` 150 — two small REST GETs under `systemInfoTimeoutMs`), dedicated pool `POLARIS_MONITOR_SDWAN_WORKERS` (default 8, slot prefix `sdwan` in `utils/workerSlotPool.ts`) running `runSdwanFor`; published from the LIGHT tick, and `FLOAT_PRIORITY` is now probe > fastFiltered > sdwan > lldp > storage > processes > eventLog > telemetry > systemInfo (sdwan sits with fastFiltered: a per-minute stream whose value is timeliness). **Custom widgets (2026-10-23, business rule 130)** add `polaris-monitor-customwidget` (`QUEUE_NAMES.customWidget`, `expireInSeconds` 180 — telemetry's family), dedicated pool `POLARIS_MONITOR_CUSTOMWIDGET_WORKERS` (default 8, slot prefix `customwidget`) running `runCustomWidgetsFor`; published from the HEAVY tick in both queue modes, only for assets with a widget switched on; `FLOAT_PRIORITY` is now probe > fastFiltered > sdwan > lldp > storage > processes > eventLog > customWidget > telemetry > systemInfo.
- **Stalled-worker watchdog:** monitors pgboss.job for >50 created jobs with 0 active (or heavy queues with 0 heavy active); auto-recovers up to 3 times per hour; logs every minute after cap hit. It counts and acts ONLY in the process running the monitor consumers (`monitorWorkersStarted`) — the table is shared, so a web (producer) or discovery process sees the same stall and must not stop its own boss. Recovery stops the one boss, CLEARS the `*Started` / `queuesEnsured` idempotency flags, and restarts every consumer this process ran (monitor, plus discovery / scan from the remembered `discoveryHandler` / `scanHandler`); until 2026-11-12 the flags were left set, so `startPgbossWorkers()` returned at once and a "completed" recovery left NO boss — all monitoring stopped until a restart (pinned in queueService.test.ts).
- **Singleton job policy:** queues are created with `policy: "singleton"` + `singletonKey: ${assetId}:${cadence}` on publish so duplicate `(assetId, cadence)` sends are absorbed while a job is queued or active. `publishDueWork()` can fire every tick without piling stale work, and distinct assetIds run in parallel up to `localConcurrency`. (An earlier iteration passed `policy: "exclusive"` here, which is not a documented pg-boss policy and silently capped each queue to ~1 active job globally regardless of `localConcurrency` — turning a 16-worker pool into a serial consumer and diluting effective probe/telemetry cadence by 10×+ on large fleets. If you see queue depth sustained in the hundreds with active count stuck at 1-2, check this value first.)
- **Two pools per queue:** dedicated `boss.work()` subscriptions own a flat 24 slots per queue (env `POLARIS_MONITOR_PROBE_WORKERS` / `_FAST_WORKERS` / `_HEAVY_WORKERS`); a single floating loop (`startFloatingWorkers`, default 32 via `POLARIS_MONITOR_FLOATING_WORKERS`) polls all four queues in `FLOAT_PRIORITY` order via `boss.fetch()` and dispatches manually with `boss.complete(name, id)` / `boss.fail(name, id, ...)`. Floating capacity flows to whichever queue has backlog. Singleton-key dedup at the publish layer prevents floating ↔ dedicated collisions on the same `(assetId, cadence)`. The loop is shut down via `floatingLoopRunning = false` in both `stopPgbossWorkers` and the auto-recovery path BEFORE calling `boss.stop()` so it doesn't try to fetch against a dead boss instance.
- **Per-queue handler timeout (`EXPIRE_BY_QUEUE`):** pg-boss kills handlers that exceed `expireInSeconds` with `handler execution exceeded Ns` and marks them failed before the in-handler try/catch can stamp an error. The values are sized per cadence to the worst-case real work — probe 30s (single network call), fastFiltered 60s (one collector round-trip), telemetry 180s (SNMP CPU/mem/sensor walks), systemInfo 300s (full interface + storage + IPsec + LLDP walk). A uniform 60s cap was killing telemetry/systemInfo jobs mid-walk on slow SNMP devices, producing queue backlog that workers couldn't drain (every kill re-published the job on the next tick, looking like worker shortage when actually each slot was burning 60s per zombie). Raising the cap doesn't add parallelism — it reduces it by letting slow jobs finish on the first attempt instead of cycling through worker slots.
- **Discovery / scan queue heartbeat:** both queues carry `heartbeatSeconds: DISCOVERY_JOB_HEARTBEAT_SECONDS` (60) in the options passed to `createQueue` AND `updateQueue`, so existing installs converge on boot (jobs take the queue's value at insert; jobs already in flight at upgrade keep none). `boss.work()` refreshes it every 30s and the supervisor fails a job whose heartbeat goes stale (`job heartbeat timeout`). Without it a job whose process died stays `active` until `expireInSeconds` and the singleton policy holds every later run for that key behind it (prod 2026-10-01, after a cancel-watchdog force-exit). A heartbeat lost under a LIVE run fails only the pg-boss job; the DiscoveryRun row (`isRunActive` in `triggerDiscovery`, `isDiscoveryRunning` in the scheduler) is what prevents a second concurrent run, so never drop that check on the theory that the singleton covers it. Verified against real pg-boss 12.34: a worker killed mid-job is failed by the heartbeat, the same kill without one stays `active`. `failActiveDiscoveryJobs(integrationId, message)` (findJobs by singletonKey, then fail the active ones) is the immediate release the cancel watchdog calls before force-exiting; 0 when pg-boss is off.
- **Discovery queue payload:** `DiscoveryJobPayload` is `{ integrationId, actor, scopeDeviceName? }` — the optional third field is the single-FortiGate scoped re-discovery (threaded `publishDiscoveryJob(id, actor, scope?)` → consumer → `DiscoveryJobHandler(id, actor, scope?)` → `runDiscovery`). `singletonKey` stays `integrationId` regardless of scope: a scoped run and a full run for the same integration must coalesce, never run concurrently (they'd double-write the same device's rows).

- **Workers wake on NOTIFY and drain (business rule 180):** monitor, discovery and scan queues carry `notify: true` (createQueue + updateQueue); a consuming process starts pg-boss with `useListenNotify` (`listenNotifyEnabled()` — `POLARIS_PGBOSS_LISTEN_NOTIFY`) — one connection outside the pool, added to the role capacity in `app.ts` and to `capacityAdvisorService`'s `max_connections` floor. Every worker is its own `boss.work` (`registerDrainingWorkers`, `localConcurrency: 1`, `notifyPollingIntervalSeconds: NOTIFY_BACKSTOP_SECONDS`) whose handler calls `notifyWorker(itsId)` after a non-empty batch — pg-boss waits the 30 s backstop after EVERY fetch otherwise. The floating loop's idle wait backs off 500 ms → 10 s and `runDedicatedWorker` wakes it (`wakeFloatingLoop`) when it takes a pool's last slot. A new queue or worker pool goes through `registerDrainingWorkers`, never a bare `boss.work` with `localConcurrency > 1`.

**When changing this:**
- Verify boot initialization runs before monitor ticks fire (happens in `app.ts` startup order).
- If tuning worker counts, check `POLARIS_MONITOR_*_WORKERS` env vars align with concurrency in `monitorAssets.ts`.
- Test pg-boss fallback to cursor when extension/role permissions fail silently.
- Ensure graceful pg-boss shutdown on SIGTERM drains in-flight jobs before process exit.

---

## services/serverSettingsService.ts

**What it owns:** the server timezone (business rule 170 — the zone Polaris's server-local clock runs in, applied to every role's process) and CA certificate management (upload, list, delete). Server-leaf certs are managed externally (nginx reads `POLARIS_PROXY_CERT_PATH`).

**Public API:** `getServerTimezone`, `setServerTimezone(override, actor?)`, `applyProcessTimezone(override)`, `refreshProcessTimezone`, `TIMEZONE_REFRESH_MS` (+ `ServerTimezone`), `listCertificates`, `addCertificate`, `deleteCertificate`.

**Cross-service deps:** userTimezoneService (`isValidTimeZone`), eventLogService (`logEvent` — `server.timezone.changed`).

**Used by:** `src/api/routes/serverSettings.ts — GET|PUT /timezone, CA upload/list/delete`; `src/app.ts → startBackgroundJobs` — `refreshProcessTimezone()` awaited before any job import in EVERY role, then re-run every `TIMEZONE_REFRESH_MS` (30 s, unref'd). Server-cert mutation routes (`POST /certificates` category=server, `DELETE` of a server cert) return 409 unconditionally — handled directly in the route handler, doesn't reach the service.

**Invariants:**
- The override persists as `{ override: string | null }` in the Settings table under `key: "timezone"` (migration `20261112130000_server_timezone_setting` carried `ntp.timezoneOverride` over and deleted the retired `key: "ntp"` row); certificates under `"certificates"`.
- Rule 170: the override is applied by assigning `process.env.TZ` — Node re-reads it for `Date` local getters and `Intl`'s resolved zone, so `userTimezoneService.serverTimeZone()`, `maintenanceRecurrence`, `notificationTemplate` and every other server-local reader follow it with no change of their own. Clearing assigns the HOST zone captured at module load (`HOST_TIME_ZONE`) — deleting `TZ` does NOT revert Node's zone. A zone this build's ICU cannot format in is refused on save (400) and read back as no override — never assigned, since Node turns an unknown `TZ` into "Etc/Unknown" = UTC silently.
- The host's clock, timezone and time service are never touched. The NTP servers / mode / enable flag and Test Sync were retired 2026-11-12 (nothing ever applied them; `utils/sntp.ts` deleted with them).
- Certificate store is a single JSON array in the "certificates" Setting; each cert carries id, category (ca/server), type (cert/key), PEM, and metadata. The route surface only handles `category="ca"`; the cleanup migration `20260608000000_drop_legacy_server_certs` strips any legacy `category="server"` entries on upgrade.
- Business rule 189: the CA records are READ by `trustedCaService` into every role's default TLS trust store. `addCertificate` / `deleteCertificate` (both take the route's `actor`) call `refreshTrustedCas()` at once for a CA and write `certificate.ca_added` / `certificate.ca_removed` (warning) — before 2026-11-16 nothing read the uploads and nothing audited them.
- Backup/restore flows NOT in this service (they live in updateService).

**When changing this:**
- A new server-local consumer needs nothing: read the process zone (`serverTimeZone()` / `Intl`), never a stored setting. Never set `process.env.TZ` anywhere else.
- The timezone: tests/unit/serverSettingsService.test.ts (process zone moved, restored, invalid fallback, refresh) + tests/integration/serverTimezoneRoute.test.ts; restore the zone in afterEach.
- Test CA upload validation (PEM parsing, magic-byte checks if added).
- Confirm cert list dedup handles UUID collisions.


---

## services/trustedCaService.ts

**What it owns:** business rule 189 — the CAs uploaded under Server Settings → Trusted Certificate Authorities, applied to THIS process's default TLS trust store, so every outbound TLS client that names no `ca` of its own (node:https, `tls.connect`, undici `fetch`, ldapts) trusts servers they signed.

**Public API:** `applyTrustedCas(pems)` → `{ added, skipped } | null`, `refreshTrustedCas()`, `usableCaPems(pems)`, `trustedCaSupported()`, `TRUSTED_CA_REFRESH_MS`; test seam `_resetTrustedCasForTests`.

**Cross-service deps:** `serverSettingsService.listCertificates` (dynamic import — serverSettingsService imports this module statically).

**Used by:** `src/app.ts → startBackgroundJobs` — `refreshTrustedCas()` awaited in EVERY role before any job import, then every `TRUSTED_CA_REFRESH_MS` (30 s, unref'd); `src/services/serverSettingsService.ts → addCertificate / deleteCertificate` — applied at once on a CA upload / removal.

**Invariants:**
- The store set is the ORIGINAL default (`tls.getCACertificates("default")`, captured once — Node's roots + `NODE_EXTRA_CA_CERTS`) plus the uploads: an upload only ADDS trust, and removing one really removes it.
- Each upload is parsed (`X509Certificate`) first; a malformed one is skipped, never passed to `setDefaultCACertificates` (which would throw and apply nothing). Deduplicated by SHA-256 fingerprint. An unchanged list is not re-applied.
- A connection with `rejectUnauthorized: false` is unaffected; a transport that passes its own `ca` (the syslog CA path) keeps it.
- Node without `tls.setDefaultCACertificates` (< 22.19 / 24.5) applies nothing and warns once; the floor in `package.json` is 22.12, production runs 24.
- `refreshTrustedCas` never throws.

**When changing this:**
- Never call `tls.setDefaultCACertificates` anywhere else — two writers would undo each other.
- A new outbound TLS client gets the uploads for free as long as it passes no `ca`; one that must pin a specific CA passes `ca` explicitly and opts out.
- Tests: `tests/unit/trustedCaService.test.ts` (node:tls mocked). A real before / after proof (node:https, fetch, tls.connect against a self-signed server) was run by hand on Node 24 on 2026-11-16.

---

## services/migrationGuardService.ts

**What it owns:** The in-app updater's `prisma migrate deploy` under business rule 197: the lock-timeout connection string, the retry of a migration that runs as one transaction, the lock-wait sampler and the timeout clean-up of the migrate backend.

**Public API:** `runGuardedMigrateDeploy(opts)` (never throws; returns `{ ok, attempts, blockers, summary }` or `{ ok: false, attempts, blockers, timedOut, error, note }`), the `MigrateDbProbe` interface (the default, module-private `createPgMigrateProbe`, runs on its own direct `pg.Client`: `blockers()` / `terminate()` / `close()`), and the pure helpers `guardedMigrateUrl`, `failedMigrationName`, `isLockTimeoutOutput`, `isFailedMigrationRecorded`, `isTransactionWrapped`, `describeBlockers`; the constant `MIGRATE_APPLICATION_NAME` (`polaris-migrate-update`); the lock timeout (`MIGRATE_LOCK_TIMEOUT_MS`, 10 s) is module-private, overridable per call through `lockTimeoutMs`.

**Cross-service deps:** `utils/dbConnections.ts → getDirectDatabaseUrl` (the migrate child and the probe both bypass PgBouncer), `utils/sleep.ts`, `pg`. Shells out only through the `exec` it is handed.

**Used by:** `src/services/updateService.ts → applyUpdate` — step 6, "Run migrations" (the probe is swappable through `_setMigrateProbeForTests`); `tests/unit/migrationsRunAsOneTransaction.test.ts` — `isTransactionWrapped` as the convention check.

**Invariants:**
- Only the updater path uses it. The boot-time `polaris-migrate` oneshot, `docker-entrypoint.sh`, the setup scripts and `deploy/update-linux.sh` migrate with the app stopped and keep the plain command: a lock timeout there would only stop the app from starting.
- A migration is retried ONLY when `isTransactionWrapped` holds. Prisma 7 runs a migration's statements one at a time with no transaction (measured 2026-11-24: the CREATE TABLE before a blocked FK stayed committed), so anything else may be half-applied after a failure.
- A wrapped migration is marked `--rolled-back` after EVERY failure, lock or not: it provably applied nothing, and leaving the P3009 row would block the next update.
- Prisma prints only "current transaction is aborted" when a wrapped migration fails, so the lock wait is recognised from the sampler (our application_name with `wait_event_type = 'Lock'`), not from the output. Do not drop the sampler on the theory that 55P03 is in the output.
- The probe's errors are swallowed (debug log): a probe that cannot connect reads as "no lock wait seen", which degrades to "not retried", never to a failed update that would have succeeded.

**When changing this:**
- Changing the lock timeout changes the longest stall live writers see per attempt; keep it well under the monitor's poll interval.
- A new failure shape from a Prisma upgrade: capture the real output (a held `LOCK TABLE assets IN ROW EXCLUSIVE MODE` in another session reproduces the lock case) and add it to the test's fixtures before changing a parser.
- The retry back-off and the 5-minute deadline (`MIGRATE_TIMEOUT_MS` in updateService) are one budget; lengthen the deadline rather than shortening the back-off.

---

## services/updateService.ts

**What it owns:** In-app software update check, availability detection (Docker vs git checkout), update application pipeline (backup→pull→npm ci→prisma generate→tsc→migrate→restart), and progress tracking.

**Public API:** `initUpdateStatus`, `getUpdateStatus`, `getUpdateActivity` (the redacted `{state, step?}` view behind the auth-only `GET /server-settings/updates/activity` in `router.ts` — the nav-bar update panel for users without `serverSettingsSystem:read`; never add step messages or commits to it), `isUpdateMechanismAvailable`, `clearUpdateStatus`, `checkForUpdates` (one check at a time: a call while one runs joins it, so the hourly job and the card share a fetch; `git fetch` / `git pull` get `GIT_FETCH_TIMEOUT_MS`, 15 min, because the first fetch after a history rewrite moves the whole repository), `cancelUpdateCheck` (aborts the fetch through its AbortSignal and restores the status from before the check, answered with `cancelled: true`; a cancelled check writes no status after the abort, since a newer check may own it), `applyUpdate`, `getRecentCommits`, `restartService`, the container-install trio `checkImageForUpdates` / `isImageUpdateMode` / `updateCheckIntervalMs` (+ `DEFAULT_UPDATE_IMAGE`), plus the two pure shell-safety predicates `isSafeGitRef` / `isSafeRepoUrl` (exported for tests/unit/updateTrain.test.ts) and the test seams `_setExecRunnerForTests` / `_resetApplyingForTests` / `_setRunningCommitForTests` / `_setMigrateProbeForTests` (tests/unit/updatePipeline.test.ts).

**Cross-service deps:** `services/backupService.ts` (`createBackup` for the pre-update dump), `services/eventLogService.ts` (the `server.update.*` audit trail), `services/migrationGuardService.ts` (step 6 runs `migrate deploy` through `runGuardedMigrateDeploy`, business rule 197 — lock_timeout, retry of a wrapped migration, the timeout terminate). Spawns git / npm / the project's own Prisma CLI by path (`PRISMA_CLI`, never `npx`), reads/writes `.update-status.json`.

**Used by:** `src/api/routes/serverSettings.ts,1143,1151,1159 — Application Updates card endpoints`; `src/api/routes/serverSettings.ts — POST /restart` (Capacity Advisor "Restart Polaris to apply" button uses `restartService` standalone, without the update pipeline; the route refuses with 409 in a container, where `restartService` would only exit and a restart-policy-"no" container stays down); `src/jobs/updateCheck.ts,31 — hourly check job`. ~7 call sites.

**Invariants:**
- **A container install checks the registry, never git, and never applies.** `_updateEnvironment.imageMode` (`/.dockerenv` + no `.git`) routes `checkForUpdates` to `checkImageForUpdates`, which compares this image's `POLARIS_BUILD_COMMIT_COUNT` with the published tag's (`POLARIS_UPDATE_IMAGE`, default `ghcr.io/rogers-group-inc/polaris:latest`, read through `utils/imageRegistry.ts`). Every result carries `updateMethod: "image"`; `available` / `up-to-date` mean what they say, and a registry failure or a missing count is `disabled` + `note` — never `failed`, which the card reads as a failed UPDATE. `available` stays false, so `applyUpdate` and `POST /updates/apply` still refuse. `getUpdateStatus` returns the last image check (not the bare disabled status) so the sidebar badge and the card show it between checks. The latest version is the published image's own `POLARIS_BUILD_VERSION`; an image built before 1.0 carries none, and then it reads the LOCAL major.minor + the remote count. Ordering is always by commit count: the patch restarts at every release. On a git install `computeTargetInfo` computes the target's version with `resolveReleasePatch(ref, …)` from `utils/version.ts`, so a release-train target that is a tag reads exactly X.Y.0. Pinned by `tests/unit/imageUpdateCheck.test.ts`.
- **Everything in this file shells out through `execAsync`, which runs a SHELL — so any value interpolated into a command is an injection site, and the refs here are NOT ours.** `latestReleaseTag()` reads tag names out of the update repository, and `POLARIS_UPDATE_REPO` exists so that repository can be a fork or an internal mirror; `resolveDefaultBranch()` reads a branch name the remote chose via `origin/HEAD`. Git's own `check-ref-format` permits `;`, `&`, `|`, `$`, a backtick and both quote characters in a ref, so a tag named ``v1.0.0`id` `` was legal, and it reached `git checkout --detach <tag>` on the highest-blast-radius path in the repo. **Quoting is not the fix** — `$(…)` and backticks expand inside double quotes on /bin/sh, which is what the `"${desired}"` around the repo URL made look safe. `isSafeGitRef()` (allowlisted charset, no `..`, which would also re-point the `HEAD..<ref>` range reads) and `isSafeRepoUrl()` gate the three sources: an unsafe tag is skipped for the next-highest, an unsafe default branch falls back to main/master, an unsafe `POLARIS_UPDATE_REPO` is ignored in favour of the existing origin. All three log an error — silently returning null reads to an operator as "no releases yet". **Validate at the source, so every downstream interpolation is safe by construction**; adding a new git shell-out means asking where its ref came from.
- **`checkForUpdates()` measures against the RUNNING build, not the checkout's HEAD.** `computeTargetInfo()` takes "current" from `utils/version.ts → getRunningCommit()` (HEAD's SHA captured when the process booted; falls back to HEAD when unknown, e.g. Docker) and reports the checkout's own HEAD separately as `checkoutCommit`. The pipeline pulls BEFORE it installs, builds and restarts, so an update that fails after the pull leaves HEAD ahead of the process serving requests — compared to HEAD that host read "up to date" with no Apply button while the old build kept running (prod, 2026-09-10, after the TLS-inspection failure at step 3). When `checkoutCommit !== currentCommit` the status carries a `note` saying the code is already on disk and Apply finishes the work; `renderUpdateAvailable` shows it. The boot SHA is interpolated into `git rev-list <sha>..<ref>`, so `runningCommit()` only returns a plain hex string — same posture as `isSafeGitRef`. Pinned by `tests/unit/updatePipeline.test.ts` ("measures against the RUNNING commit").
- **The pull step discards local changes to tracked files before it pulls (since 2026-09-10).** `discardLocalChanges()` runs `git status --porcelain --untracked-files=no` and, when anything is listed, `git reset --hard HEAD`; the paths land on the step message ("discarded local changes to N tracked files; …") and in the `server.update.failed` / `server.update.applied` Event as `discardedLocalChanges`. The install checkout is not an editing surface — `.env`, `data/` and the app user's caches are untracked and never touched — but it CAN be dirty: the fallback scripts' rollback used `git checkout <old> -- .`, which restores the old content and leaves HEAD at the new commit, so after a failed `update-linux.sh --force` prod read as 77 locally-modified files and `git pull --ff-only` refused ("Your local changes … would be overwritten by merge"). Both scripts now `git reset --hard "$OLD_COMMIT"` (pinned by `tests/unit/updateScriptsContract.test.ts`); the in-app reset is the belt for installs that rolled back on older script code. It subsumes the older `git checkout -- package-lock.json` special case. Pinned by `tests/unit/updatePipeline.test.ts` ("discards local changes to tracked files before pulling").
- **The registry-preflight refusal message states what THIS process knows about `NODE_EXTRA_CA_CERTS`** (`nodeExtraCaNote()`): unset → "NOT set in this process's environment … `systemctl restart polaris.target`" (systemd reads `.env` only at unit start, and the npm child inherits this process's environment — there is no npm process to restart); set to a missing file → says so with the path; set to a real file → "the variable is not the problem", the bundle lacks the CA. Prod 2026-09-10 had the line in `.env` and still failed here; which of the three it was is the whole diagnosis. Only the fast-refusal branch carries it (a hang is not a certificate problem). `docs/INSTALL.md` → "Still failing with the line in `.env`?" mirrors the three sentences.
- Update mechanism disabled in Docker (`/.dockerenv` present, `.git/` absent) or when no `.git/` checkout exists; `getUpdateStatus()` returns `state: "disabled"` with a human-readable reason.
- Status persists in `.update-status.json` at APP_DIR root; survives restarts.
- applyUpdate() runs background; only one apply in flight at a time (`_applying` flag).
- **The pipeline writes an audit trail (since 2026-09-09).** `server.update.started` (actor, train, from/to version + commit, whether proceed-without-backup was confirmed) → either `server.update.failed` (level error; the step name and index, the step's MEASURED duration, the pipeline duration, every step's status + duration) or `server.update.applied` (awaited before the restart timer — the process exits 1.5 s later) → `server.update.completed` from `initUpdateStatus()` on the other side of the restart. `POST /updates/dismiss` writes `server.update.dismissed` with what it cleared. Before this the updater wrote NO Event rows; `.update-status.json` was the only record and Dismiss deleted it, so a prod failure left nothing to answer "how long did the step take" or "has this happened before". The actor comes in as `applyUpdate(password, allowWithoutBackup, actor)` from `requestActor(req)`; the hourly job never applies, only checks.
- **Every step is timed.** `setStep("running")` stamps `startedAt`; done/failed stamp `durationMs`; `elapsed(idx)` feeds `stepFailureDetail(err, { timeoutMs, elapsedMs })`, so a timeout message reads "timed out after 47s (limit 45s)" — the clock, with the constant beside it — instead of asserting the constant. Both fields are additive on the `steps[]` items; the UI readers (`renderSteps`, `renderUpdateFailed`, the sidebar panel) use name/status/message only.
- Backup is optional (skippable via Setting "update.skip_backup"); pre-update backups registered in "backup_history" Setting.
- Encryption: backup password → AES-256-GCM ciphertext wrapped in `[POLARIS\0][salt][iv][authTag][ct]` envelope.
- **Seven-step pipeline (order is load-bearing):** (1) backup, (2) git pull, (3) **`npm ping` then `npm ci --include=dev`**, (4) **explicit `prisma generate` through the project's own CLI by path (`PRISMA_CLI` = `node node_modules/prisma/build/index.js`, never `npx prisma` — see `cross-cutting/schema-migrations-and-prisma-client-lifecycle`)**, (5) **clean `dist/` then `npm run build`** (= `tsc` + the post-tsc asset copy in `scripts/copy-build-assets.mjs`; never bare `npx tsc`, or the bundled std MIB `.txt` files never reach `dist/` and std SNMP-walks break), (6) `npx prisma migrate deploy`, (7) restart (systemd exit(1); the NSSM branch went away with Windows-as-a-host on 2026-09-11). Steps 4 + 5's `rm -rf dist` are defenses against the failure mode in `cross-cutting/schema-migrations-and-prisma-client-lifecycle` — never collapse them back into "trust npm ci postinstall."
- **Step 3 pings the registry BEFORE `npm ci`, and that ordering is a fix rather than a nicety.** `npm ci` deletes `node_modules` and only then discovers it cannot reach the registry, so an unreachable registry turns a healthy host into one that must not be restarted — which is exactly what a TLS-inspecting proxy did on 2026-09-09 (`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, because Node ignores the OS trust store; see `deploy` → env-vars.md `NODE_EXTRA_CA_CERTS`). On preflight failure the step fails with `node_modules` untouched and says the host is safe to restart, which is the operator's most important question. `npm ping` and not a fetch from this process: it goes through npm's own config, so it exercises the same registry URL, proxy and cafile that `npm ci` is about to use. Known trade-off, recorded in the code: an install whose cache already satisfies the whole lockfile could have completed offline and is now refused — whether the cache can satisfy the lockfile is not knowable cheaply, so this trades an occasional refused update for never leaving a host that cannot boot. **The ping is `npm ping --fetch-retries=0 --fetch-timeout=15000`, tried twice 3 s apart, and a 404 counts as reachable.** npm's defaults (5-minute fetch-timeout, 2 retries) are longer than the 45 s ceiling, so on a connection that DROPS the preflight could only ever report "timed out" with nothing of npm's own — which is what prod showed the day the preflight shipped (2026-09-09), on a host whose registry was fine and one connection stalled. Two fast attempts tell a stall from a block; the second attempt is what keeps a blip from failing an update. A 404 means the registry answered (Nexus/Artifactory/Verdaccio mirrors do not all serve `/-/ping`) and must not block an install `npm ci` would complete. The failure message branches on `isTimeoutKill`: a hang gets "a hang, not a refusal" and the firewall/proxy/DNS causes with the exact command to reproduce; a fast error gets the TLS/NODE_EXTRA_CA_CERTS list. Neither gets `npm ci`'s warm-cache re-run advice — `stepFailureDetail(err, { retryAdvice })` exists so a step with different economics can say its own.
- **`--include=dev`, not `--production=false`.** Production sets `NODE_ENV=production`, which makes npm omit devDependencies, and the build needs TypeScript; both flags clear `omit`, but npm 11 emits a deprecation notice for the second one that lands in the operator's error output and reads like part of the failure.
- **Update source repo is configurable.** `ensureUpdateRemote()` runs before the fetch in `checkForUpdates()` AND before the pull in `applyUpdate()`. When `POLARIS_UPDATE_REPO` (env) is SET it repoints the `origin` remote at that URL (idempotent — only rewrites when the URL differs; `git remote add`s if origin is missing; non-fatal). When UNSET it's a no-op — the install's existing `origin` is left as-is (updates come from wherever it was cloned). `getUpdateRepoInfo()` reports the active repo + source (`"env"` vs `"origin"`) and is exposed at `GET /server-settings/updates/repo` for the Application Updates card's "Update source" row. The fallback script (`deploy/update-linux.sh`) reads the same `.env` var and repoints origin only when set, in lockstep — keep both in sync when changing the env-var name or the set/unset semantics.
- **The unit sync migrates the PostgreSQL dependency into a drop-in before it overwrites a unit (since 2026-09-09).** The shipped units named `Requires=postgresql-15.service` inline; they now name no PostgreSQL unit, because the major is a HOST fact and `cp -f` re-asserts whatever is in `deploy/` onto every host at every update. So `restartService()` reads the installed unit first, and when it still carries an inline `Requires=postgresql*.service` writes that name to `<unit>.d/20-postgres.conf` — never over an existing drop-in (an operator-set name wins), and never on an HA node (`/etc/polaris/ha-node` or a `10-ha.conf`, whose `After=`/`Requires=` reset points at `patroni.service`; a later-sorting `20-` file would re-add postgres after that reset and race Patroni for the data directory). Lockstep with `preserve_postgres_dependency()` in `deploy/update-linux.sh` — the same block, in the language of each path. Without it the first update after the cutover silently drops the ordering and `polaris-migrate` races PostgreSQL at boot, which takes the whole target down.
- Generate-then-build-then-migrate order matters: client must be generated against the NEW schema BEFORE tsc compiles consumers, and migrations apply LAST so the client and DB are in sync at restart. Reversing any of these breaks the next start of the process.

- **`restartService()` is not only a restart — it is the only path that pushes shipped deploy artifacts onto an existing install.** It starts `polaris-update-sync.service` — business rule 117: a fixed root oneshot running the root-owned `/usr/local/sbin/polaris-update-sync` (source `deploy/scripts/polaris-update-sync.sh`), the only root unit the scoped polkit rule lets the polaris user start. A host without the helper gets it once through `bootstrapUpdateSyncScript` (a `systemd-run` under the OLD all-units grant, which the narrowed rule it installs withdraws). The helper snapshots every input (`cp -P` into a root-only dir) and validates the copy — app units / HA drop-ins on `ALLOWED_KEYS` + `User=polaris` + no `+`/`!` Exec prefix, sudoers `visudo -c` + one command, tmpfiles one entry, its own unit the fixed ExecStart — then syncs three sets before it kicks `polaris.target`: the shipped `deploy/polaris-*.service` + `polaris.target` unit files (install-if-missing, so a unit shipping for the first time lands on upgraded hosts); in proxy mode the rendered nginx config, validated with `nginx -t` and reloaded FIRST so new location blocks are live before the app returns; and, on a host with the `/etc/polaris/ha-node` marker, the HA artifacts that live outside the tree once installed (`/usr/local/sbin/polaris-ha-role`, the HA unit + timer, `patroni.service.d/10-polaris.conf`, the five `polaris-*.service.d/10-ha.conf` drop-ins) — those **refresh-only-if-present**, because `setup-rhel-ha.sh` decides which of them a node's role gets. Every one of the three is mirrored in `deploy/update-linux.sh` for the manual path and drifts silently if only one side is edited; the register is in `deploy` → cross-cutting-deployment.md.

**When changing this:**
- Test update path on both git-backed and Docker installs; verify "disabled" message is clear.
- Adding a shipped deploy artifact means editing the sync list in BOTH `restartService()` and `deploy/update-linux.sh`. An artifact installed outside `/opt/polaris` reaches a host through nothing else — the tree it lives in is not the copy that runs.
- Check backup encryption round-trip: verify restored backup is valid SQL.
- The per-step ceilings are named constants (`NPM_CI_TIMEOUT_MS` 15 min — 5 min SIGTERMed a cold-cache install on prod 2026-09-08; `NPM_PING_TIMEOUT_MS` 45 s; generate 2 min; build 5 min; migrate 5 min — across every attempt the migration guard makes, rule 197). A step that overruns is reported as a timeout with its measured duration, never as a command failure. Raise a ceiling rather than removing it.
- If you add a step, give it a `setStep(idx, "running")` before the work (that is what stamps its clock) and a `failUpdate` that names it — the Event trail and the timing are only as complete as the steps that go through those two functions.
- Test git pull fallback chain (origin/HEAD → origin/main → origin/master).
- Verify restart doesn't kill in-flight requests; 1.5s delay before exit(1) should be enough.
- **Do not reorder steps 3–6** without re-reading `cross-cutting/schema-migrations-and-prisma-client-lifecycle`. A reorder that puts migrate before generate-then-tsc reintroduces the failure mode where dropped columns crash the running client.
- The `rm -rf dist` between steps 4 and 5 is non-negotiable when Prisma client file layout could have changed between versions. Without it, stale `dist/generated/prisma/*.js` files can shadow the regenerated client and the running process selects columns the schema no longer has.

---

## services/backupService.ts

**What it owns:** The whole database backup + restore mechanism. Extracted from `src/api/routes/serverSettings.ts` (2026-08) so the routes are thin and the pipeline is testable.

**Public API:** `createBackup({password, kind, actor}) -> {record, path}`, `restoreBackup({filePath, password})`, `listBackups`, `getBackupRecord`, `deleteBackup`, `backupFilePath`, `isEncryptedBackupFile`, `timescaleInstalled`, `resolvePgTool(tool) -> PgToolResolution` (the chosen binary, its major vs the server's, and the operator sentence when it cannot work), `getBackupToolingStatus()` (both tools, for `GET /database/backup-tooling`), plus the format constants `BACKUP_MAGIC` / `ENCRYPTED_HEADER_LEN`.

**Cross-service deps:** `utils/pgEnv.ts` (libpq PG* env), `utils/pgClientTools.ts` (candidate paths by server major, `--version` parsing, the compatibility rule — rule 47), `utils/dbConnections.ts` (`getDirectDatabaseUrl`), `utils/paths.ts` (`BACKUP_DIR`), `utils/version.ts`, `services/eventLogService.ts`. Spawns `pg_dump` / `psql` by the RESOLVED path, never by bare name.

**Used by:** `src/api/routes/serverSettings.ts — POST /database/backup, POST /database/restore, GET /database/backups, DELETE /database/backups/:id, GET /database/backups/:id/download`; `src/services/updateService.ts — the pre-update backup step`; `src/jobs/scheduledBackup.ts — the automatic-backup cadence`. Three writers of `backup_history`, all through this service.

**Invariants:**
- **Nothing is buffered.** `pg_dump` stdout streams through gzip (and the cipher when encrypting) straight to disk, and the route streams the finished file to the client. Peak memory is a few stream watermarks regardless of database size. The pre-2026-08 version did `execSync` + `readFileSync` + `gzipSync` + in-memory cipher + `res.end(payload)` — three copies of a multi-GB dump in the heap, with the event loop blocked for the whole dump.
- **No wall-clock cap.** The old fixed 120 s `execSync` timeout failed a healthy dump the moment the database outgrew two minutes. A dump still emitting bytes is making progress; the watchdog (`NO_OUTPUT_TIMEOUT_MS`, 10 min) kills only a SILENT child.
- **The client is chosen by the server's major and verified before it is spawned (rule 47).** `resolvePgTool(tool)` reads `SHOW server_version_num`, resolves a per-major install dir through `utils/pgClientTools.ts` (newer major accepted, PATH last), runs `--version` on the result and compares. `createBackup` refuses a `pg_dump` older than the server and throws the SPECIFIC sentence — versions, path, fix — as the AppError; `restoreBackup` uses the resolved `psql` and only treats "cannot run it" as fatal (psql restores across majors). `getBackupToolingStatus()` exposes both resolutions for the Maintenance tab. Never reintroduce `spawn("pg_dump")` / `spawn("psql")` by bare name: on 2026-09-09 that resolved to RHEL's AppStream PostgreSQL 13 client in front of a PGDG 15 server, `command -v` and `alternatives --display` both said it was fine, and every backup on prod failed for months behind "see the server log".
- **The connection never appears in argv.** `pg_dump`/`psql` get PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE from the environment via `pgChildEnv`. Putting the URL on the command line exposed the DB password to `ps aux`, and (because the command was an interpolated shell string) Node's `Command failed: <command>` message was being returned in the HTTP response body. Child-process stderr is logged, never echoed to the caller.
- **`sslmode` is translated into libpq's vocabulary on the way, never copied (rule 51).** `DATABASE_URL` is a node-postgres URL; the wizard writes `sslmode=no-verify` for "Allow self-signed certificate" and libpq has no such value, so a verbatim copy killed `pg_dump` (and `psql`, hence restore) instantly on every wizard-created install with TLS to the database — manual, scheduled AND pre-update backups, all behind "see the server log" (2026-09-11). `utils/pgEnv.ts → libpqSslMode()` owns the mapping. The scripted RHEL/Ubuntu path never reproduced it: `deploy/update-linux.sh` dumps over a unix socket as the `postgres` OS user and builds no URL, so this is a remote-DB / container failure that a green scripted install and a plaintext CI service container are both blind to.
- **Restore is TimescaleDB-aware.** On a database with the extension, restore runs `SELECT timescaledb_pre_restore();` → the dump → `SELECT timescaledb_post_restore();` in THREE SEPARATE psql sessions (pre_restore sets the flag at database level and only affects sessions started afterwards). `post_restore` is in a `finally`: a database left in restoring mode rejects normal hypertable writes, which is worse than the failed restore that caused it. `timescaleInstalled()` fails toward TRUE — running the gates on a non-Timescale DB is a benign, detectable error; skipping them on a Timescale DB corrupts the restore.
- **Every connection is stale after a restore.** `--clean --if-exists` DROPs and recreates every table, so any connection opened before the restore holds cached relation OIDs that no longer exist and fails its next query with `XX000 could not open relation with OID <n>`. `restoreBackup` therefore recycles the pool (`prisma.$disconnect()`) in its `finally` — in the finally, not the success path, because a failure after the inner commit leaves the same situation. That is a MITIGATION, not a cure: a dump from a different schema version also leaves the process with a generated Prisma client that no longer matches the database, which reconnecting cannot fix, and the monitor/discovery roles have their own pools this call cannot touch. Hence `restartRequired: true` on the route response and the restart banner in the UI. Found by actually running the round trip against a real database — the pre-2026-08 code had the same defect and the route reported plain success.
- **File format is a compatibility contract.** `"POLARIS\0" | salt(32) | iv(16) | authTag(16) | AES-256-GCM(gzip(sql))`, unchanged across the rewrite so operators' existing `.enc.gz` files still restore. Pinned by `tests/unit/backupEnvelope.test.ts`.
- A failed backup deletes its partial file — never leave a truncated file masquerading as a usable backup. Cleanup runs only after BOTH the write pipeline and pg_dump have settled (`settleDump`, never `Promise.all`): an early rejection on pg_dump's exit ran the existsSync-then-unlink before the write stream had created its file, leaving a stray `.tmp-ct` (CI flake 2026-11-18). A write failure SIGKILLs a still-running pg_dump and reports the write error.
- Backup ids are server-generated (`bk-` / `bk-pre-update-` / `bk-scheduled-` + timestamp) but the delete/download routes accept them from the URL, so `backupFilePath` requires containment under `BACKUP_DIR` before any filesystem access.
- **The history is an index of `BACKUP_DIR`, not the list of backups (rule 158(a)).** It lives in the `backup_history` Setting row, capped at `HISTORY_LIMIT` (500). A history-write failure is logged but does NOT fail the backup, a restore replaces the row with the one in the dump, and the cap trims — so `listBackups`, `getBackupRecord` and `deleteBackup` also cover a file with no entry (`untracked: true`; kind and time from the id, encryption from the header, filename derived). Only names matching `BACKUP_ID_RE` are ever listed or deleted, and a file modified within `UNTRACKED_SETTLE_MS` is skipped as a dump in progress. `scheduledBackup.pruneScheduledBackups` reads `listBackups`, so an untracked scheduled backup counts toward the retain count. Pinned by `tests/unit/backupUntracked.test.ts`.

- **Backups are private files (business rule 117).** `BACKUP_DIR` goes through `utils/privateFiles.ensurePrivateDir` (0700, tightening existing files to 0600 once per process) and every backup, ciphertext and decrypted restore temp file opens with `PRIVATE_FILE_MODE`. The decrypted temp file stays (GCM authenticates only at the end, so streaming straight into psql would apply unauthenticated SQL).

**When changing this:**
- Run `tests/integration/backupRestore.test.ts` on a host with `pg_dump`/`psql` AND the timescaledb extension installed. It skips silently otherwise, so a green local run is not coverage of the Timescale gates — the test logs which branch it took.
- Never reintroduce `readFileSync` / `gzipSync` / `execSync` on this path, and never size a backup with `readFileSync(f).length` (use `statSync(f).size`).
- Every `runPgTool` call passes `binPath` from `resolvePgTool()`. If you add a new client invocation, resolve it the same way and extend `tests/unit/pgClientTools.test.ts` for any new layout; the shell twin is `resolve_pg_tool` in `deploy/update-linux.sh` (pinned by `tests/unit/updateScriptsContract.test.ts`) and must keep the same candidate order. Both twins scan the versioned dirs NEWEST-first when the server major is unknown (`pgToolCandidatesUnknownMajor` / `pg_versioned_dirs`), and the shell probe `pg_server_major` borrows each versioned `psql` when PATH's is missing — on 2026-09-10 a host that had removed AppStream 13 without `alternatives --auto` had no `psql` on PATH, the probe returned nothing, and the script stopped at "pg_dump not found" with `/usr/pgsql-15/bin/pg_dump` present.
- If you change the envelope layout, bump the magic header — do not silently reinterpret bytes, or every existing encrypted backup becomes unrestorable with no error the operator can act on.
- Keep `post_restore` in a `finally`. Any early return between `pre_restore` and it strands the database in restoring mode.

---

## services/backupScheduleService.ts

**What it owns:** The operator-configured automatic-backup cadence — the `backupSchedule` Setting row, its validation/merge rules, the pure due-check, and the off-host copy helper.

**Public API:** `getBackupSchedule` (full, INCLUDING the passphrase — internal callers only), `getBackupScheduleMasked` (API shape), `saveBackupSchedule`, `recordScheduledBackupOutcome`, `isScheduledBackupDue(schedule, now)` (pure), `copyBackupOffHost`, `defaultBackupSchedule`, plus the bounds constants.

**Cross-service deps:** `services/settingsStore.ts` (TTL-cached Setting accessor), `utils/secretMask.ts`, `utils/backupPassword.ts`.

**Used by:** `src/jobs/scheduledBackup.ts — the 5-minute tick`; `src/api/routes/serverSettings.ts — GET|PUT /database/backup-schedule`.

**Invariants:**
- **Default `enabled: false`.** Many sites already back this Postgres up with an enterprise product, and an in-app update must not start writing gigabytes unasked. Turning it on is an operator action.
- **Never-run means due immediately.** Enabling the feature must produce a recovery point now, not `intervalHours` later.
- A non-finite `hourUtc` on save (NaN, a string) keeps the current pin — it never pins hour 0 onto an unpinned schedule (2026-11-16).
- **A missed pinned hour is not skipped forever.** `hourUtc` holds an otherwise-due run until that hour, but past 2× the interval it runs anyway — a host that is down through 03:00 every night would otherwise never back up.
- `lastRunAt` advances only on SUCCESS, so a failing schedule keeps retrying rather than silently marking itself done. `lastError` carries the most recent failure for the settings card.
- Run bookkeeping (`lastRunAt`, `lastError`) is owned by the job, never by operator input — `saveBackupSchedule` preserves both.
- Passphrase handling follows the shared secret convention: masked on read, a masked echo preserves the stored value, an empty string clears it, a new value is strength-checked by `validateBackupPassword`.
- `copyToDir` must be ABSOLUTE. A relative path would resolve against the service's cwd, which is not something an operator can reason about.
- The off-host copy is best-effort: the local backup already succeeded, and a full or unmounted share must not mark the run failed (it writes a warning Event instead).
- Retention prunes ONLY `kind === "scheduled"` backups. A cadence must never delete the manual backup an operator took deliberately, or a pre-update recovery point.

- The copy to `copyToPath` is `makeFilePrivate`d after `copyFile` (business rule 117) — a share with no mode support just ignores it.

**When changing this:**
- `isScheduledBackupDue` is pure precisely so the cadence is testable without a clock — keep it that way and extend `tests/unit/backupSchedule.test.ts`.
- The passphrase lives in a Setting row, so it is covered by the secret-at-rest sealing in `db.ts` (`Setting.value`, key `passphrase`). Do not rename the field without adding the new name to `SECRET_CONFIG_KEYS`.
- If you add a cadence dimension, decide explicitly what it does when the host was down through the window — silently skipping is the failure mode this service is designed against.

---

## services/weatherProxyService.ts

**What it owns:** Server-side proxy + cache for the Status Map widget's weather overlay: RainViewer radar frame index (5 min TTL, serve-stale ≤30 min on upstream failure), radar tile PNGs (immutable per frame-id content hash → size-bounded FIFO cache, ~48 MB / 4000 entries, no TTL), and Open-Meteo current temperature (20 min TTL per 1.5° grid cell).

**Public API:** `getRadarFrames()`, `getRadarTile(frameId, z, x, y)`, `getTemperature(lat, lng)`, `__resetWeatherProxyCachesForTests()`.

**Cross-service deps:** None (global fetch to api.rainviewer.com / tilecache / api.open-meteo.com; `getAppVersion()` for the User-Agent). No DB, no Events — public weather data only.

**Used by:** src/api/routes/weather.ts (mounted on the main router at `/weather` under requireAuth AND on the Dash listener via its `/weather/` prefix allowlist + `dashWeatherLimiter`). The consumer is public/js/widgets/siteMap.js (proxy-first, direct-CDN fallback).

**Invariants:**
- Tile requests validate the frame id against the union of the last TWO index generations — grace so an animation started just before an index rotation keeps resolving, and a hard gate so the endpoint can't be used as an open proxy to arbitrary upstream paths.
- Frame ids are content hashes → a cached tile can never go stale; the route serves `Cache-Control: public, max-age=86400, immutable` (deliberately overriding the Dash listener's blanket no-store).
- Temperature grid rounding (1.5°) must match siteMap.js loadTemps' grid key, or every viewer becomes a cache miss.
- Transport failures throw AppError 502 and never poison any cache (geocoderService precedent); the widget interprets non-200 as "fall back to the CDN for this cycle/cell".
- Tile render options (256px, color scheme 6, "1_1") are hardcoded to match the widget's direct-CDN URL template — a mismatch would make proxy and fallback look different.
- In-flight dedupe on the index and per-tile fetches — a 14-frame layer add must not stampede upstream.
- The tile host is PINNED to `https://tilecache.rainviewer.com` (2026-11-24, CodeQL #143): an index naming any other `host` is a 502, and the tile URL is built from that literal origin + "/", never from the index's `host`. If RainViewer moves its tile CDN, change `RAINVIEWER_TILE_ORIGIN` and the literal in `getRadarTile` together (and the CSP fallback host if it leaves *.rainviewer.com).

**When changing this:**
- Keep the CSP fallback hosts (api.rainviewer.com / *.rainviewer.com / api.open-meteo.com in securityHeaders.ts) as long as the widget's CDN fallback exists.
- If tile URL options change, change siteMap.js's fallback template in the same commit.
- The dash rate limiter (`dashWeatherLimiter`, 4000/5min) is sized to radar bursts (~14 frames × viewport tiles); revisit if frame count or tile size assumptions change.
- Scale check: cache is per-process; in the split-role layout only the web + dash processes serve this (no monitor/discovery involvement).

---

## services/userThemeService.ts

**What it owns:** Business rule 216 — which theme an account paints with. The account's own choice is `User.themePreference` (JSONB, null = never chosen); the install default is the Setting row `ui.defaultTheme`. Three shapes: `{set:"default",variant:"dark"|"light"}` (the plain pair, `data-theme` `default-dark` / `default-light`), `{set:"erdtree",hour:"morning"|"noon"|"nightfall"}` (the time-of-day themes and the moving band) and `{set:"custom",base:"dark"|"light",colors:{…five #rrggbb grounds, optional text}}` (`colors.text` absent = automatic text, chosen by the browser from the panels' contrast; a present one must be `#rrggbb` or the whole theme is refused) (a plain base with the five background tokens overridden inline). The server default alone may also be `{set:"default",variant:"auto"}` — follow the device's dark/light preference.

**Public API:** `DEFAULT_THEME_SETTING_KEY`, `ThemePreference`, pure `normalizeThemePreference(v, {allowAuto})`, pure `describeThemePreference(p)`, pure `resolveTheme(stored, serverDefault)`, `getServerDefaultTheme()`, `setServerDefaultTheme(value, actor)`, `getUserTheme(userId)`, `setUserTheme(userId, username, value)`, `_resetDefaultThemeCache()` (tests).

**Cross-service deps:** `prisma` (User, Setting), `eventLogService.logEvent`, `AppError`.

**Used by:** `src/api/routes/userTheme.ts` (`GET|PUT /me/theme`), `src/api/routes/serverSettings.ts` (`GET|PUT /server-settings/default-theme`), `src/api/routes/auth.ts` (`/auth/me` carries the resolved `theme` + `themeSource` so the desktop and the phone adopt it on boot).

**Invariants:**
- **`normalizeThemePreference` is the ONE validator** — for the PUT bodies, the stored column and the stored Setting alike. A stored value that no longer parses reads as null (the account falls through to the server default), never a 500; a PUT that does not parse is a 400.
- **Resolution is own choice → server default → none.** `none` means the browser keeps whatever it last painted (the band's saved hour), which is exactly the pre-216 behaviour — an install that never touches the card changes nothing.
- **The server default is cached 30 s per process**, because `/auth/me` reads it on every page boot. A change propagates to other roles' processes within the TTL; the writing process primes it at once.
- **A band step is not an audited change.** With the Erdtree set showing, every band click saves the new hour to the account (the browser debounces it 1 s) — `setUserTheme` writes it but skips `user.theme.changed` for erdtree → erdtree, or the Events tab fills with clicks. Any other change, and every server-default change (`server.default_theme.changed`), is audited. An unchanged value writes nothing.

**When changing this:** the browser half is the account-theme section at the end of [public/js/theme-core.js](public/js/theme-core.js) (`normalizeThemePref` mirrors this normalizer — change both), the pre-CSS first paint in [public/js/theme-init.js](public/js/theme-init.js), the Themes dialog [public/js/theme-picker.js](public/js/theme-picker.js) and the Default Theme card in [public/js/server-settings-customization.js](public/js/server-settings-customization.js). A new custom colour key means `CUSTOM_COLOR_KEYS` (module-private) here, `THEME_CUSTOM_KEYS` + `themeCustomVars` there, theme-init's whitelist, and the phone's derived ladder.

---
