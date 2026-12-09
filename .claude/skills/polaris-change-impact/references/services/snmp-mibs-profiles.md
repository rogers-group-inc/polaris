# Services — OID registry, MIB database, vendor telemetry and manufacturer profiles

Per-service touches (What it owns / Public API / Cross-service deps / Used by / Invariants / When changing this), verbatim from TOUCHES.md. Code references are `path/file.ts → symbolName()` — grep the symbol.

## services/manufacturerAliasService.ts

**What it owns:** Manufacturer alias CRUD (IEEE legal name → marketing name), in-memory alias map cache synced to Prisma extension, background backfill of normalized strings in Asset and MibFile rows, and idempotent default seed.

**Public API:** `listAliases`, `createAlias`, `updateAlias`, `deleteAlias`, `refreshAliasCache`, `seedDefaultAliases`, `applyAliasesToExistingRows`, `ManufacturerAliasRow`.

**Cross-service deps:** None (consumed by routes and jobs).

**Used by:** `src/api/routes/manufacturerAliases.ts — CRUD endpoints (gated on `manufacturerProfiles`, rule 43(f))`, `src/jobs/normalizeManufacturers.ts — startup seeding and backfill`, `src/db.ts — Prisma extension normalizer hook`.

**Invariants:**
- In-memory map (`setAliasMap()` in `manufacturerNormalize.ts`) must be refreshed after every mutation.
- `seedDefaultAliases()` is idempotent; only inserts missing rows (no overwrites). Aliases are stored lower-cased, so `DEFAULT_ALIASES` must hold no two entries that differ only in case (a unit test pins it).
- Alias == canonical (case-insensitive) is refused by `createAlias` AND `updateAlias`; a one-field update is compared against the stored other field (2026-11-16).
- `applyAliasesToExistingRows()` respects (manufacturer, model, moduleName) uniqueness; logs warnings when normalization would create duplicates.
- Prisma extension hooks `normalizeManufacturer()` on all Asset/MibFile create/update/upsert calls.

**When changing this:**
- Update `DEFAULT_ALIASES` constants when IEEE-registered names change or new vendor aliases are discovered.
- Verify `createAlias()` uniqueness check is case-insensitive (alias is lowercased).
- Test `applyAliasesToExistingRows()` backfill with duplicate-collapse edge cases (two rows collapsing to same canonical).
- Confirm `refreshAliasCache()` is called after every CRUD mutation (create/update do this; delete does not since no rows change).
- Inspect `src/db.ts` Prisma extension to ensure normalizer is wired to all manufacturer-write paths.

---

## services/manufacturerProfilePortabilityService.ts

**What it owns:** Export of a manufacturer profile to a portable JSON file (`polaris.manufacturer-profile` v1) and the two-step import (preview, then apply only the ticked items).

**Public API:** `exportProfile(profileId, { withIds })`, `saveProfileCode()`, `previewProfileImport()`, `applyProfileImport()`, `parseProfileFile()`, `ProfileFileSchema`, `PROFILE_FILE_FORMAT`, `PROFILE_FILE_VERSION`, types `ProfileFile`, `MibRef`, `ImportItem`, `ImportItemKind`, `ImportPreview`, `ImportResult`.

**Cross-service deps:** `manufacturerProfileService` (`getProfile`, `getProfileFor`, `createProfile`, `updateProfile`, `updateMetricRow`, `createOverride`, `updateOverride`, `createWidget`, `updateWidget`, `setWidgetLayout`, `refreshProfileCache`) — every write goes through the same functions the profile page uses; `prisma.mibFile` / `prisma.credential` (name resolution); `utils/manufacturerNormalize`; `eventLogService.logEvent`.

**Used by:** `src/api/routes/manufacturerProfiles.ts` (`GET /:id/export`, `GET`/`PUT /:id/code`, `POST /import/preview`, `POST /import`).

**Invariants:**
- The file carries NO install ids and NO secrets: uploaded MIBs as `{ moduleName, manufacturer, model }`, an HTTP check's credential as `{ name }`, the Manufacturer layout keyed by the file's own widget `key`. MIB files are NOT bundled. Per-asset widget switches (rule 130) are NOT exported — they name assets.
- A MIB resolves on import by module name under the TARGET profile's manufacturer, then the file's manufacturer, then a generic upload. A widget (non-http) whose MIB does not resolve is `blocked` in the preview and refused in apply — `createWidget` requires a MIB. A metric row imports with its MIB unset and reads unresolved.
- Matching for "replace": the profile by canonical manufacturer, a metric by `metricKey`, an override by its scope (`assetType` + `modelPattern`), a widget by NAME (case-insensitive). Everything else is created.
- `sensorColumns` (business rule 132) travels on every metric row and override, and is OPTIONAL in the schema so a file exported before the rule still parses. Import runs each row through `upgradeLegacySensorTable`: a Hardware Sensors `table` row naming `fgHwSensorTable` with no columns becomes `fgHwSensorEntValue` + `FORTIGATE_SENSOR_COLUMNS`, the rewrite the rule's migration applies to stored rows, so an old export still imports into a row that collects. View Code save passes `sensorColumns ?? null` (a full replace).
- Apply runs each ticked item independently and returns per-item `{ ok, error }`; one failure never aborts the rest. One `manufacturer_profile.imported` Event (warning when anything failed).
- **View Code save is a FULL replace, unlike import** (`saveProfileCode`, `PUT /:id/code`, the automations View Code idiom): the code view is the export plus each override's and widget's row `id` (and no `exportedAt`); a row keeping its id is updated in place (so a widget keeps its per-device switches and history), one without is created, and one LEFT OUT is deleted — a metric row left out is cleared to the built-in seed. The manufacturer, every metric key, every MIB and every credential name are checked BEFORE the first write; a row the service refuses part-way stops the save with "the changes before this point were saved" (the writers are not one transaction). One `manufacturer_profile.code_saved` Event. The client confirms the deletions it can see (`_profileCodeRemovals`) before saving, and the modal's Export strips the ids client-side (`_profileForExport`).

**When changing this:**
- A new profile / metric / override / widget field must be added to `ProfileFileSchema`, `exportProfile` AND the apply mapping, or it silently fails to travel. Bump `PROFILE_FILE_VERSION` only for an incompatible change.
- Pinned by `tests/unit/manufacturerProfilePortability.test.ts`.

---

## services/entityTableService.ts

**What it owns:** The two tables behind a table-with-history custom widget (business rule 202) — `asset_entity_rows` (current rows) and `asset_entity_samples` (history) — and every read of them. The rules of a reading are NOT here: `utils/entityTable.ts` decides state, level, rate and row identity.

**Public API:** `planEntityRowWrites` (pure; carries a reading's `index` as `rowIndex`), `buildWidgetTableRows` (pure: the rows of a layout table made of widgets alone), `EntityExtraColumn`, `persistEntityTablePass`, `persistEntityTables`, `pruneStaleEntityRows`, `getAssetEntityTable`, `getAssetEntityRow`, `entityRowsByAddress`.

**Cross-service deps:** `db.ts`; `entityRowLookupService → lookUpEntityRows` for the ticked Polaris lookups (rule 202(a)). It no longer takes a VIP list from the caller: Published by comes from `firewall_translations`, by address and port, only when the widget ticks it.

**Used by:**
- `services/monitoringService.ts → collectManufacturerWidgetSamples` builds an `EntityTablePass` per switched-on entityTable widget (one SNMP walk per column, `joinEntityRows`); `recordWidgetSampleSet` hands them to `persistEntityTables` after the scalar / state transaction.
- `services/monitoring/retentionPrune.ts → pruneSystemInfoSamples` — `asset_entity_samples` via `pruneTierByDays` on `interfaces.detail`; `pruneStaleEntityRows` on the same window (at least one day).
- `api/routes/assets/telemetry.ts` — `GET /assets/:id/entity-tables/:widgetId`, `…/row` (both pass `networks: hasPermission(req, "subnets", "read")`), and the `entityRows` annotation on `GET /assets/:id/vips` — `entityRowsByAddress` names only rows of widgets that tick **Published by**, so a VIP moves off the General tab only when the list will show it.

**Invariants:**
- **Single writer.** Only `persistEntityTablePass` writes either table, in one transaction: delete the reported row keys, re-create them, append the samples. `firstSeen` and `stateSince` are carried from the rows read just before.
- **A row the device did not report is not deleted by a poll.** It keeps its `lastSeen`, reads as `current: false`, and is pruned by age. Deleting on absence would lose a row's identity across one missed walk.
- **Rates are stored, not derived on read** — the opposite of interface samples. The previous counters live on the current row (`raw`, `rawAt`), so a pruned or first-seen row has no rate for one poll.
- **Timestamps in raw SQL are naive UTC literals** (`naiveUtc`), never `now()` or a tz-aware parameter: the columns are `timestamp(3)` written by Prisma in UTC, and the session zone is not UTC on every install.
- **The slot list is built from validated integers**, never from request text; `rowKey` is always a bound parameter.
- **No FK from `asset_entity_samples` to assets** (a cascade DELETE into a compressed chunk bloats it); `asset_entity_rows` is a plain table and does cascade.
- **A row's stored DNS name rides on its address** (rule 202(a)). `planEntityRowWrites` carries `dnsName` / `dnsAddress` / `dnsCheckedAt` only while `dnsAddress` equals the row's address; a moved or lost address writes them null, so the DNS pass asks again. The persist select and the re-create both name the three columns — leaving either out silently forgets every name each poll.

**When changing this:**
- A new value-column property goes in `utils/entityTable.ts` (normalize + problem + its test) first; the profile file carries `displayOptions` verbatim, so no file-format change — but record it in the `polaris-manufacturer-profiles` skill of `../polaris-toolbox`.
- More than eight columns means a migration adding slots to `asset_entity_samples` and to the insert in `persistEntityTablePass`.
- Adding rollups: follow "Tiered time-series rollups" — the slots are gauges (rates included), so avg / max per slot, no first / last.
- Scale check: a pass is one `findMany` + one transaction per widget; the list read is one `findMany` + one grouped query, plus at most three batched lookup queries when lookups are ticked. Neither grows with fleet size, only with rows per device (capped at 500).
- A new Polaris lookup: a key in `EntityLookups` (`utils/entityTable.ts`, normalize + problem), a branch in `entityRowLookupService → lookUpEntityRows`, a column in `assets-entity-table.js → _etLookupColumns`, a checkbox in `server-settings-profiles.js → _mfgEtLookupDefs`, and a line in the row page's lookup box.

## services/entityRowLookupService.ts

**What it owns:** What Polaris works out about a table-with-history row's address (business rule 202(a)) — the opt-in lookups DNS name, Published by, Network and Asset — and the DNS pass that fills the stored name.

**Public API:** `lookUpEntityRows` (read-time: Published by, Network, Asset for a set of rows), `translationsForRow` and `portSpecAdmits` (pure, port-aware matching), `pickDnsAddresses` (pure: which addresses the pass asks), `runEntityRowDnsLookups` (the job body).

**Cross-service deps:** `db.ts`; `subnetService → networksForAddresses` (most-specific network per address); `dnsService → getConfiguredResolver` (the operator's resolver, the same one reservations use); `utils/timeout → withTimeout`, `utils/concurrency → mapSettledWithConcurrency`.

**Used by:** `entityTableService → getAssetEntityTable` / `getAssetEntityRow`; `jobs/entityRowDnsLookups.ts`.

**Invariants:**
- **Nothing is looked up unless the widget ticks it** — `cfg.lookups`, all false by default and false without an address column. No migration turns one on.
- **Published by matches address AND port.** A VIP matches on `mappedIps` with `mappedport`; a virtual server on a real server's ip and port. A row or a translation with no port admits any port. The address need not be one of the asset's own IPs (that limit was why the old automatic column was often blank).
- **Network is only computed for a caller who may read networks** (`networks: false` → the key is absent, not null). Shown by name, CIDR when unnamed.
- **The DNS name is stored, the others are not.** The pass writes `dnsName` / `dnsAddress` / `dnsCheckedAt` with one `updateMany` per address; a blank answer, NXDOMAIN or timeout stores null and is not asked again until the address moves or a day passes. No `Event` — enrichment, not an audit-worthy change.

**When changing this:**
- Scale check: a read is one `firewallTranslation.findMany`, one `asset.findMany` (take 2000) and one network query per table, never per row. The pass reads only widgets that tick DNS, caps at 200 addresses, 8 at a time, 1.5 s each — so a slow resolver costs at most ~40 s a pass and cannot stall the monitors (the 2026-12-03 fping/DNS incident).
- A rename of a returned key is a change to `public/js/assets-entity-table.js` and its DOM tests in the same commit.

---

**Widgets as columns (rule 202, 2026-12-04):** `getAssetEntityTable` / `getAssetEntityRow` also answer for a layout table's id, and add `extras` to both answers. `layoutTableForAsset` reads the asset's profile from the CACHE (`widgetProfileForAsset`), so a process that never filled the profile cache sees no tables; members are read from `asset_custom_widget_samples` (kind `table`, newest sample) and `asset_state_samples` (newest sighting per row), and their row history by raw SQL over the same two tables. When changing this: the join key is the BARE index everywhere (`bareRowIndex`) — the entity row's `rowIndex`, a table sample's `index`, a state row's `rowKey`; a new kind of row-reading widget needs a branch in `loadExtraReadings` and `extraSeries` and admission in `manufacturerProfileService.layoutWidgetKinds`; the browser's preview in the Table dialog (`assets-snmp.js → _cmibWidgetReadings`) joins the same way and must be kept in step.


## services/entityRowReservationService.ts

**What it owns:** Business rule 218: a table-with-history row's address as a `virtual_server` reservation when its widget ticks **Reserve addresses**, the "address in use" card when another reservation holds the address, and that card's Accept.

**Public API:** `planVirtualServerReservations` (pure: create / update / stamp / release / unstamp / raise / retire lists), `runEntityRowReservations(now)` (the job body), `acceptAddressClaim(conflict, actor)` (the card's Accept). The source type and the one-hour freshness window are module constants.

**Cross-service deps:** `db.ts`; `subnetService → buildIpContexts` (the most specific network and the active holder per address; never discovery's first-match `findSubnetForIp`); `reservationService → releaseReservation` (Accept on a takeable holder, which also unpushes a pushed DHCP reservation); `dnsResolvedReservationService → releaseDnsResolvedAt` (the silent replace of a dns_resolved placeholder); `eventLogService → logEvent`.

**Used by:** `jobs/entityRowDnsLookups.ts` (after the DNS pass); `conflictResolutionService → acceptConflict` (the `addressClaim` branch).

**Invariants:**
- **Only a ticked widget reserves** (`cfg.reserveAddresses`, false by default and false without an address column). Unticking releases everything the widget reserved on the next pass.
- **One reservation per address**, holders listed in `serverInfo.holders` (an HA pair is co-holders, never a conflict). Hostname is the row's stored DNS name when it was looked up for this address, else the row label.
- **Holders:** `dns_resolved` / `observed` are replaced silently; a `vip`, or a `manual` row already naming the virtual server, is stamped (`serverInfo`), no card; `manual` / `dhcp_reservation` / `dhcp_lease` raise a takeable card; anything else (an `interface_ip`, an external IPAM's row) raises a card whose Accept is refused (409). A rejected card is not raised again for that holder.
- **Release only on evidence.** A row the table stops reporting is released, but nothing is released, unstamped or retired for a table whose newest row is over an hour old: the load balancer may simply be unreachable. A row over an hour behind its table's newest counts as gone.
- **A virtual_server row is device-owned** (`DEVICE_OWNED_SOURCE_TYPES`): PUT / DELETE / release by hand are 409; only this pass changes it.
- Every create, stamp, release, clear and card writes an `Event` (`reservation.virtual_server.*`, `conflict.detected` with `collisionReason: "address-in-use"`, `conflict.accepted`).

**When changing this:**
- Scale check: one `assetEntityRow.findMany` over the ticked widgets' rows, one `buildIpContexts` for all wanted addresses, one read of existing `virtual_server` / stamped rows and one of the cards; writes run 25 at a time, each in its own try/catch so one bad address never stops the pass.
- A new source type must be placed: replaced silently, stamped, takeable, or not takeable. The planner's sets are the list.
- A renamed `addressClaim` key is a change to `public/js/events.js → renderAddressClaimCard` and `widgets/conflictQueue.js` in the same commit.

---

## services/customWidgetEnablementService.ts

**What it owns:** Which manufacturer custom widgets POLL which assets (business rule 130) — the `AssetCustomWidgetEnable` rows. A widget applies to every asset its profile GOVERNS (business rule 131: keyed by the canonical manufacturer, else the profile's `matchPattern`) and whose model satisfies its `modelPattern`; it polls only where switched on. Also owns `widgetProfileForAsset`, the one answer to "which profile's widgets does this asset get" that the collector, the Manufacturer Profile tab and the switch share.

**Public API:** `widgetProfileForAsset()`, `widgetAppliesToModel()`, `enabledWidgetIdsForAsset()`, `assetIdsWithEnabledWidgets()`, `listWidgetCandidates()`, `setWidgetAssets()`, `setWidgetEnabledForAsset()`, types `WidgetCandidate`, `WidgetAssetIdentity`.

**Cross-service deps:** `prisma.assetCustomWidgetEnable` / `prisma.manufacturerCustomWidget` / `prisma.asset`; `profileResolver.findDbProfile` (rule 131); `manufacturerProfileService.refreshProfileCacheIfStale` (before a governing check); `utils/safeRegex.tryCompileSafeRegex` (rule 116); `eventLogService.logEventsBatch`.

**Used by:** `src/api/routes/assets.ts` (`GET /:id/custom-widgets` picks the profile with `widgetProfileForAsset` and reports each widget's `enabled`; `PUT /:id/custom-widgets/:widgetId/enabled`), `src/api/routes/manufacturerProfiles.ts` (`GET`/`PUT /:id/widgets/:widgetId/assets`), `src/services/monitoringService.ts` (`collectManufacturerWidgetSamples` picks the profile with `widgetProfileForAsset`; `runCustomWidgetsFor` reads the asset's enabled set; `runMonitorPass` loads `assetIdsWithEnabledWidgets` once per pass), `src/jobs/monitorAssets.ts` (`publishDueWork`, once per heavy tick).

**Invariants:**
- Switching ON is refused (400) for an asset the widget does not apply to — governed by another profile (or none), or a model the pattern excludes. Switching OFF is always allowed, so a row stranded by a model change can be cleared.
- "Applies" reads the WARM profile cache through `findDbProfile` (rule 131), which is null before it loads, so `loadWidget` calls `refreshProfileCacheIfStale()` first. On the web process the cache is warm and refreshed by every profile write, so that is one clock compare.
- Every change writes one `asset.custom_widget.enabled|disabled` Event per asset changed, batched into one `logEventsBatch` — never one awaited write per asset. "Changed" is real: `setWidgetEnabledForAsset` audits only when its insert (`createMany` skipDuplicates) or delete counted a row (2026-11-16), as `setWidgetAssets` does.
- The scheduler asks `assetIdsWithEnabledWidgets()` ONCE per tick (one `DISTINCT assetId` read), never per asset — at 2000 assets that is the difference between one query and 2000.
- `listWidgetCandidates` filters by the profile's canonical manufacturer in SQL when the profile has no `matchPattern` (asset manufacturers are alias-normalized on write by `db.ts`). With one it reads every non-decommissioned asset with a narrow select, because SQL cannot apply the pattern. Either way `findDbProfile` then decides, so an asset keyed to another profile is never offered. It is an on-demand picker, not a tick.

**When changing this:**
- A new place that decides whether a manufacturer widget polls must read this table — `collectManufacturerWidgetSamples` takes the enabled set as an argument and polls nothing without it.
- Generic API widgets (rule 100(i)) are deliberately outside this table; do not add them without a switch on their card too.

---

## services/manufacturerProfileService.ts

**What it owns:** CRUD + cached resolver for the editable per-manufacturer telemetry profiles (metric rows, per-metric overrides, custom widgets). A synchronous `getProfileFor` / `listCachedProfiles` pair serves the hot probe path after a boot warm-up.

**The cache is load-bearing since the Phase 4 resolver swap** — these rows are the ONLY source of vendor CPU / memory / temperature / storage OIDs, so a process with a cold cache collects no vendor telemetry at all. Two consequences, both wired in `app.ts → startBackgroundJobs`: the warm runs on **every role** (the seed job that used to be the only warmer is gated on `runsMigrations`, i.e. web/all, so a split-role MONITOR process — the one that walks devices — started empty), and a 30 s interval calls `refreshProfileCacheIfStale()` on every role, because the write paths refresh only the cache of the process that SERVED the write. That leaves every other process stale: the monitor consumers, and behind a load balancer or an HA pair the web replica that did not handle the request. The TTL is 60 s; a failed refresh keeps the previous copy (stale vendor OIDs collect, an empty cache collects nothing) and does not stamp the clock, so the next tick retries.

**Public API:** `MetricKey`, `Aggregate`, `MetricRowType`, `MetricOverrideRow`, `MetricRow`, `RowReadiness`, `CustomWidgetRow`, `StateProbeSummary`, `ProfileSummary`, `ProfileFull`, `ManufacturerSuggestion`, `ManufacturerSuggestionSource`, `UnprofiledManufacturer`, `listUnprofiledManufacturers` + pure `mergeUnprofiledManufacturers` (business rule 172 — SNMP-answering manufacturers with no profile, `coveredBy` an "Also applies when" match; never auto-creates), `refreshProfileCache`, `refreshProfileCacheIfStale`, `getProfileFor`, `listCachedProfiles`, `updateProfile`, `listProfiles`, `listStateProbes`, `listManufacturerSuggestions`, `mergeManufacturerSuggestions`, `getProfile`, `createProfile`, `updateMetricRow`, `createOverride`, `updateOverride`, `deleteOverride`, `createWidget`, `updateWidget`, `deleteWidget`, `deleteProfile`, `setWidgetLayout`, `sanitizeWidgetLayout`, `WidgetLayout`, `LAYOUT_WIDTHS`, `LAYOUT_HEIGHTS`, `annotateReadiness`, `readinessSummary`, `symbolWarnings`, `symbolWarningsForProfile`, `emitProfileReadinessEvents`, `STD_MIB_KEYS`, `METRIC_KEYS` Layout: `sanitizeWidgetLayout(raw, widgetIds, kinds?)` also admits `tables` (widgets as table columns, rule 202) when given `layoutWidgetKinds(widgets)`; both callers (the cached read and `setWidgetLayout`) pass it, and a caller that does not gets no tables.

**Readiness (2026-09):** a profile row names a SYMBOL; whether it resolves depends on which MIBs are loaded, and until 2026-09 the page could not tell the operator either way. `getProfile()` returns rows stamped with `readiness` (via `oidRegistry.symbolReadiness` at the manufacturer's scope, using the row's pinned `mibId` only to EXPLAIN an unresolved symbol); `listProfiles()` adds `ready / partial / unresolvedCount / unresolvedSymbols` to each summary; the write routes attach `symbolWarningsForProfile()` output as `warnings[]` (warn, never block — "type the symbol, then upload the MIB" is the natural order); and `emitProfileReadinessEvents()` writes one warning-level `manufacturer_profile.unresolved` Event per affected profile after the boot cache warm (called from the seed job's IIFE), which is what makes a seed removal visible in the Events log the moment the process is up. The cached row the probe path reads is NOT annotated — the probe resolves for itself.

**Cross-service deps:** `prisma`, `normalizeManufacturer`, transform/combiner-kind guards, `AppError`, `logger`, `stateProbes` (`normalizeStateMap` / `validateStateMap`), `ouiService.getOuiOverrides` (dynamic import, suggestions only).

**Used by:** `src/api/routes/manufacturerProfiles.ts` (full CRUD), `src/api/routes/assets.ts` (profile read + the Manufacturer Profile tab's state rows), `src/services/monitoringService.ts` (metric resolver + the state-probe collector), `src/services/notificationDimensionService.ts` + `src/api/routes/notificationRules.ts` (`listStateProbes` — probe names/labels for the automation builder), `src/jobs/seedManufacturerProfiles.ts`, `src/app.ts` (the every-role boot warm + the staleness interval), `src/services/profileResolver.ts` (`getProfileFor` + `listCachedProfiles` as `pickDbProfile`'s default lookups).

**Invariants:**
- Metric row type gates transform validity (double_scalar takes a combiner; scalar takes a unary transform only when `symbolTransforms.ts → metricRowTransforms(metricKey, type)` lists it — today `tenths_to_units` on temperature — and table takes none; widgets take the whole unary registry). Wiring a transform for another metric = the collector applies it AND it joins `METRIC_ROW_TRANSFORMS`, in one change; override rows always carry a symbol while metric rows may be unconfigured (null = use built-in seed).
- `defaultMibId` and `defaultMibStdKey` are mutually exclusive; `modelPattern` is operator regex (validated + length-capped).
- The cache `getProfileFor` reads is keyed by normalized-lowercase manufacturer and returns null until the boot warm-up completes.
- **State-probe fields track the EFFECTIVE widgetType, both directions.** `stateFieldsForWrite` requires a valid `stateMap` on a `widgetType="state"` write (a probe with no mapping has no definition of true and would silently record nothing) and forces both columns to NULL on every non-state write — so flipping a probe to a gauge clears the mapping rather than leaving a stale one for a later flip back to resurrect. On a PARTIAL update the type comes from the posted value else the stored one, so an edit that doesn't mention `widgetType` keeps the probe's mapping.
- **Sensor table columns track the EFFECTIVE row type too** (business rule 132). `sensorColumnsForWrite(metricKey, type, raw)` refuses columns on any metric but `temperature` (400, a typo the resolver would ignore), validates class / transform / alarm map, and CLEARS them on a temperature row that is not or no longer `table`; both update paths feed it the stored value when the edit did not mention the field. `readSensorColumns` is the never-throwing read half, used by both shapers. `rowReadiness` adds the name / alarm symbols as `columns`, `readinessParts` folds them into the summary and the boot Event, and the write routes warn on them via `sensorColumnSymbols`.
- **`shapeWidget` is the single shaping seam.** The cached read path (`shapeProfile`) and both write paths return through it, so a just-written row and the cache can't disagree. It reads `stateMap` through `normalizeStateMap` (which never throws) rather than trusting it verbatim — a row written before a mode existed, or hand-edited in SQL, must still yield a usable mapping on the telemetry hot path instead of throwing per scrape.
- **FIVE of the eight metric rows are read at probe time; the other three are descriptive.** `pickDbProfile` in `profileResolver.ts` plucks `model` / `cpu` / `memory` / `temperature` / `storage` and builds the runtime shape from them ALONE — since the Phase 4 swap nothing is layered over the hardcoded entry. (`model` joined the set in that phase, once `parsePattern` / `parseTemplate` made an identity parse expressible as a row.) `interfaces` / `lldp` / `wirelessStations` are deliberately absent — those are table walks with no symbol to swap. This is a hand-maintained claim about code elsewhere, exactly like `pollingCapability.ts`: the profile page renders all seven identically and validates all seven on save, so a row the runtime doesn't read is an operator edit that saves cleanly, reports success, and changes nothing. `storage` was in that state until 2026-08 — it seeded from the hardcoded `disk` block, matched it exactly, and was read by nothing, so nobody could tell. **Adding a row to the plucked set means `pickDbProfile` AND a `*QueryFromMetricPick` translator** (`diskQueryFromMetricPick` is the pattern: the row's combiner is interpreted, and a shape it can't express returns null so the hardcoded baseline survives a half-finished edit rather than being cleared).

**When changing this:**
- `touchProfile` (updatedAt bump) is best-effort and must not fail the operation.
- Adding a `StateMapMode` means `src/utils/stateProbes.ts` (evaluate + the needs-values set) AND the two client mirrors: `STATE_MODE_LABELS`/`STATE_MODES_WITH_VALUES`/`_stateMapSummary` in `public/js/server-settings-profiles.js`.
- `listManufacturerSuggestions` is the "+ Add Manufacturer" typeahead and must offer only values `createProfile` would actually store — every contributor goes through `normalizeManufacturer` and profiles that already exist are excluded. Adding a contributor means adding it to `mergeManufacturerSuggestions` (the pure half, unit-tested) and to `_MFG_SUGGEST_SOURCE_LABELS` in `public/js/server-settings-profiles.js` so the dropdown can say where a value came from. The raw IEEE OUI database is deliberately NOT a contributor (~35k legal names, none of them canonical).
- **The profile card's Symbol picker is a text box, not a `<select>`** (2026-10): `renderSymbolPicker` emits an `.aw-combo` input (`.mib-sym-combo`, carrying `data-mib-id` / `data-sym-side` / `data-initial`) once the MIB's list is cached, and one set of delegated document handlers filters it from `_mfgMibSymbolsCache`. The disabled "Loading symbols…" placeholder is still a `<select>`. A `<select>` used to drop a restored value its new list didn't offer, and `_mfgRestoreEditors` relied on that after a MIB / Type swap — it now asks `_symComboAccepts` instead. A new place that restores or sets a symbol must do the same, or a stale symbol from the previous MIB survives. Every manufacturer typeahead on the Identification tab — Add Manufacturer, MIB upload, Device Icons, both halves of a Manufacturer Alias, the static MAC override — and the Symbol box keep an exact match listed and first (`_filterSuggestRows`); dropping it made a correct name read as "no match". All but Add Manufacturer (whose rows come from `listManufacturerSuggestions`) are one implementation, `_wireManufacturerCountCombo` over `_manufacturerCountRows`, showing "· N devices" from `getMibFacets().assetCounts`; a new manufacturer field on the tab wires that rather than a `<datalist>`. Pinned by `tests/unit/mibSymbolCombo.test.ts`.
- `listStateProbes` reads the cache only, so it returns `[]` before the boot warm-up. That's deliberate (nothing has produced a sample yet either), but any new caller must degrade rather than assume a probe resolves — the wizard falls back to generic "true/false" wording.

---

## services/profileResolver.ts

**What it owns:** Which vendor telemetry shape (`VendorTelemetryProfile`) an asset gets, as a pure module with an INJECTED profile lookup. Extracted verbatim from `monitoringService.ts` in Phase 4 of uniform SNMP so both today's merge and its DB-only successor can be driven with in-memory rows by the parity test.

**Public API:** TWO resolvers, both callable during the swap. Outgoing: `pickVendorProfileMerged(manufacturer, os, model, assetType, lookup = getProfileFor)` + `resolveDbMetric(metricRow, model)`. Incoming (DB-only): `pickDbProfile(subject, lookup = getProfileFor, list = listCachedProfiles)`, `findDbProfile(subject, …)`, `resolveScopedMetric(metricRow, assetType, modelHaystack, skipTypeDefaults?)`, `modelIdentifiesDevice(profile, modelHaystack)`, `clearProfileRegexCache()`. Types: `DbMetricPick`, `ProfileSubject`, `ProfileLookup`, `ProfileList`.

**Cross-service deps:** `vendorTelemetryProfiles` (`pickVendorProfile`, `fortinetClassHint`, `diskQueryFromMetricPick`, the constant the OUTGOING resolver still falls back to), `manufacturerProfileService` (`getProfileFor` + `listCachedProfiles` as the default lookups; `Aggregate` / `MetricKey` / `MetricRow` / `MetricOverrideRow` / `ProfileFull` types), `utils/modelParse` (`applyModelParse`), `utils/assetTypes` (`normalizeAssetTypeName`). No Prisma, no I/O.

**Used by:** the four SNMP collectors that read a vendor profile — `collectTelemetrySnmp` / `collectSystemInfoSnmp` (`src/services/monitoring/snmpCollectors.ts`), `collectHardwareSensorsViaSnmpSession` (`monitoring/streamCollection.ts`), `collectStorageOnlySnmp` (`monitoringService.ts`), all of which now call `pickDbProfile`. `pickVendorProfileMerged` has NO production caller left: it survives only so `profileResolverParity.test.ts` can keep comparing the two, and goes when the constant does. The two telemetry/temperature collectors build their `ProfileSubject` through `monitoringService → profileSubjectFor()`, which applies the operator's per-stream MIB pin.

**Invariants:**
- Today's behaviour is pinned by `tests/unit/profileResolver.test.ts`; the swap's answer is pinned against it tuple by tuple in `tests/unit/profileResolverParity.test.ts`, whose `DELTAS` table is the ONLY licence for a field to differ — anything else that changes fails the run. The three declared deltas are Cisco memory `walkSubtree` (false → true; the merge hardcoded false on the double_scalar path, so a seeded Cisco did a scalar GET of a table column and fell to HOST-RESOURCES-MIB) and a FortiAP's temperature `sensorName` (dropped → "System"; the merge overwrote `temperature` with `{symbol, mode}` and lost the hardcoded label).
- **A device is ONE family.** `modelIdentifiesDevice` is asked once per device, not per metric: when a row states a model and NO device type and that model matches, the device-type tier is skipped for EVERY metric. Without this a mis-typed FortiAP reads cpu/memory/temperature as a FortiAP and then falls through to the SWITCH type default for storage, charting a flash partition it does not have. The hardcoded constant could not mix families because it picked one entry for the whole device; this preserves that.
- `matchPattern` is consulted ONLY when no profile is keyed by the asset's canonical manufacturer, so a profile's "also applies when" can never steal an asset from the profile keyed by its manufacturer.
- **`findDbProfile` is the ONE answer to "which profile governs this asset"** (business rule 131). Widgets reach it through `customWidgetEnablementService → widgetProfileForAsset`; a new reader of a profile goes through one of the two, never `getProfileFor` on the asset's manufacturer, which misses every matchPattern-routed asset.
- `pickDbProfile` stamps `profileManufacturer` (the governing profile's name) on its result. The collectors pass it as `ResolveScope.profileManufacturer`, the second resolve scope, so a profile's symbols resolve where its MIBs were uploaded (rule 131). A collector that builds its own scope must carry it.
- `fortinetClassHint` is still carried into the model haystack by `pickDbProfile` — for compatibility with a hand-made Fortinet profile whose model patterns the Phase 4 migration's `IN ('FortiSwitch','FortiAP')` backfill did not recognize, NOT because the resolver needs it. The device-type tier is its general replacement.
- Regexes are compiled once per pattern TEXT into a module-level cache, so an edited pattern is a new key and a stale entry can never be read; nothing invalidates it in production (a service → resolver import would be a cycle). `listCachedProfiles` returns the cached array itself — read-only, rebuilt per `refreshProfileCache`.
- **Operator patterns run on RE2 and every subject is clamped** (business rule 116). `profileResolver.compiled` and the override path use `safeRegex.tryCompileSafeRegex` (case-insensitive), so no pattern can backtrack; a stored pattern RE2 cannot compile (lookaround, backreferences) matches nothing and is reported by `jobs/auditStoredRegexes`. `clampRegexSubject` (utils/regexSafety.ts, 1024 chars) still caps the device-supplied subject. Write paths (`manufacturerProfileService.assertValidModelPattern`, `modelParse.validateModelParse`) refuse what RE2 cannot compile via `safeRegexProblem`. The shipped FortiSwitch parse seed is lookahead-free (rule 116(f)).

**When changing this:**
- Any change to what a tuple resolves to must appear in `profileResolver.test.ts` (before the swap) or `profileResolverParity.test.ts` (after) as an explicit expectation — this module decides which OIDs 2000 assets walk every tick.
- A new tier, or a change to tier precedence, changes what a mis-typed or modelless asset walks. Add the tuple to the parity table; do not rely on the unit cases alone.
- Anything added to the per-asset path here runs once per asset per pass at 2000 assets. Precompute per refresh (as `listCachedProfiles` does), never per call.
- A NEW place that compiles or runs an operator-supplied pattern uses `safeRegex` (business rule 116): `compileSafeRegex` / `safeRegexProblem` on the write path, `tryCompileSafeRegex` at match time, and `clampRegexSubject` on a device-supplied subject — never `new RegExp(operatorText)`. Add the source to `storedRegexAuditService` so a stored pattern RE2 cannot run is reported, not silently skipped.

## services/mibParserUtils.ts

**What it owns:** Shared ASN.1/SMI text helpers: the comment stripper (collapses comments to whitespace preserving line numbers, string-literal aware) and the IMPORTS-block reader `parseImportMap`, which returns symbol → module pairs (`fortinet FROM FORTINET-CORE-MIB`) — the only place a file states which module defines an anchor it leans on, and therefore what lets the UI name the module to upload. Tolerant: no block → `[]`, never throws.

**Public API:** `stripComments`, `parseImportMap`, `ImportBinding`

**Cross-service deps:** none.

**Used by:** `src/services/mibService.ts` and `src/services/oidRegistry.ts` (SMI text parsing).

**Invariants:**
- Comments become space/newline equivalents (not deleted) so line numbers stay correct for parser errors; both `--…<newline>` and `--…--` styles handled; `--` inside quoted strings is preserved.

**When changing this:**
- Test pathological cases: nested/escaped quotes, comment at EOF.

---

## services/mibService.ts

**No delete guard (business rule 173):** `deleteMib` refused while a `*MibId` stream column named the MIB (rule 167's MIB clause) until 2026-11-12. Those per-stream pins are retired, so nothing can hold a MIB and the guard is gone; a profile row that named the module reads `unresolved` afterwards (rule 68).

**…except a custom widget (2026-12-03).** `manufacturer_custom_widgets.mibId` has a foreign key with NO `ON DELETE` (unlike the profile metric and override keys, which `SET NULL`), so Postgres refuses to delete a MIB a widget or state probe names. `deleteMib` checks first and throws a 409 from `mibInUseMessage` naming each profile and up to five of its widgets; a widget saved between the check and the delete is still a 409 (`P2003`), only `P2025` is a 404, and any other error surfaces as itself. Before this every failure read "MIB not found" (prod, NS-ROOT-MIB under the Citrix profile). Pinned by `tests/unit/mibService.test.ts` and `tests/integration/deleteGuards.test.ts`.

**What it owns:** Parsing, validation, and CRUD for uploaded SNMP MIB modules. The light validator (`parseMib`) gates uploads (6 MiB cap via the exported `MIB_MAX_BYTES`, which the route also passes to multer as `fileSize` — vendors such as APC ship one ~3 MB module; an oversize file answers 413 naming the limit; rejects binaries, extracts moduleName + IMPORTS). The heavier peer (`parseMibStructured`) drives the Browse + MIB-aware Walk surface — extracts SYNTAX, INTEGER enum value labels, ACCESS, STATUS, DESCRIPTION, INDEX clauses, and SEQUENCE OF table structure. Per-(manufacturer, model, moduleName) uniqueness is enforced at create.

**Public API:** `parseMib`, `parseMibStructured`, `listMibs`, `getMib`, `createMib`, `deleteMib`, `getMibFacets`, `ParsedMib`, `ParsedMibStructured`, `MibSymbol`, `MibTable`, `MibBaseType`, `MibAccess`, `MibStatus`, `MibSymbolKind`, `MibEnumValue`, `MibSummary`, `MibUploadResult`, `MibFilter`, `CreateMibInput`. (`getProfileStatus` / `ProfileStatus` / `ProfileSymbolStatus` / `exampleManufacturerForProfile` were removed in 2026-09 — an orphaned chain that read the hardcoded constant for a UI pill that no longer existed; readiness lives in `manufacturerProfileService` now.)

**Cross-service deps:** `oidRegistry` (refreshRegistry, resolveSymbolsForMib, missingRootsForMib), `mibParserUtils` (stripComments).

**Used by:** `src/api/routes/mibs.ts — list/get/upload/delete + Browse `/structure` + MIB-aware `/walk``, `src/services/oidRegistry.ts — refreshes the symbol table on create/delete`, `src/services/monitoringService.ts — via oidRegistry for vendor profile matching`.

**Invariants:**
- SMI parser validates UTF-8 text only (rejects NUL and control chars <0x20 except tab/CR/LF).
- Module header required: `<NAME> DEFINITIONS ::= BEGIN`; footer required: `END`. The module-name regex tolerates **mixed-case** identifiers (`[A-Z][A-Za-z0-9-]*`) — RFC-canonical names like `SNMPv2-MIB`, `SNMPv2-SMI`, `SNMPv2-TC` carry a lowercase `v` for version segments, matching the same tolerance the IMPORTS-parser uses below. An uppercase-only regex would capture the trailing `MIB` after `SNMPv2-` as the module name.
- Duplicate check on (manufacturer, model, moduleName) tuple catches generics via explicit query (NULL handling).
- Successful create/delete always refreshes oidRegistry immediately.
- `MibFile.manufacturer` is alias-normalized on write by the Prisma extension in `src/db.ts` (as `Asset.manufacturer` is) — `createMib` only trims. A vendor MIB is offered to a profile (`renderMibSelect` in `public/js/server-settings-profiles.js`) and resolved by `oidRegistry` only on a case-insensitive exact manufacturer match, so an alias is the operator's fix for a vendor whose devices and MIB carry different names.
- `getMibFacets` counts devices with ONE `asset.groupBy(["manufacturer","model"])` (never a row load) and returns `assetCounts` alongside the name lists; the count is every asset carrying the name, the same figure `listManufacturerSuggestions` shows, so the two pickers' "· N devices" agree. Pinned by `tests/unit/mibFacets.test.ts`.
- A row entry's `MibSymbol` also carries `indexImplied` (its last INDEX object is IMPLIED) and `augments` (the entry it AUGMENTS), both omitted when absent; `mibIndexService` reads them to decode a table index (rule 210).
- `parseMibStructured` is a peer of `parseMib`, NOT a superset call. A regression in the structured parser must not be reachable from the upload hot path. Per-symbol parse failures degrade fields to null rather than dropping symbols.

**When changing this:**
- Verify `createMib` duplicate-check logic handles NULL fields in your test data.
- Confirm `parseMib` rejects binary/non-text files (test with fixture files).
- `createMib` AWAITS `refreshRegistry()` (it used to fire-and-forget) because the `MibUploadResult` readiness figures — `symbolCount`, `unresolvedCount`, `unresolvedRoots[{symbol, module}]` — are read out of the refreshed table; a refresh failure degrades to zeros rather than failing the upload the row already exists for. Check readiness after a parser change by uploading a leaf module without its core module and confirming the response names the core module.
- Update `DEFAULT_ALIASES` in `manufacturerAliasService.ts` if adding new vendor facets.
- Check `src/api/routes/mibs.ts` (NOT `serverSettings.ts`) for upload/list/delete endpoint compliance — the MIB routes were extracted there to take precedence over `/server-settings`'s blanket `requireAdmin`.
- Re-run `tests/unit/mibParseStructured.test.ts` — covers IF-MIB-style table detection, INTEGER enum extraction, multi-line DESCRIPTION, embedded `""` quote escapes, and comment-tolerant enum bodies.
- `stdMibLibrary.ts` re-uses `parseMibStructured` against bundled standard-MIB text files — any change to the parser must keep the 16 cases in `tests/unit/stdMibLibrary.test.ts` (SNMPv2-MIB / IF-MIB / HOST-RESOURCES-MIB / ENTITY-MIB / ENTITY-SENSOR-MIB / LLDP-MIB spot-checks) green.

---

## services/mibIndexService.ts

**What it owns:** Business rule 210 — decoding a table widget's OID index into its MIB's INDEX objects, so the Manufacturer Profile tab's table card shows one column per object instead of the raw suffix.

**Public API:** `indexColumnsForWidget(mibId, symbol)` → `IndexColumn[] | null`, `indexColumnsFromKnowledge(symbol, own, all)` (pure; the testable half), `decodeTableRows(rows, columns)` (copies, adds `indexParts` where the suffix fits).

**Cross-service deps:** `mibService` (`parseMibStructured`, `MibSymbol.indexNames` / `indexImplied` / `augments`), `mibParserUtils` (`stripComments`), `stdMibLibrary` (`STD_MIBS`, the bundled files), `utils/oidIndex`.

**Used by:** `src/services/assetTelemetryService.ts → getAssetCustomWidgets()` — `indexColumns` and `latest.value[].indexParts` on a manufacturer `table` widget.

**Invariants:**
- The widget's own MIB module is consulted first for the column, the row and every INDEX object and TEXTUAL-CONVENTION; then the first definition in any uploaded or bundled module (an INDEX object is often IMPORTed); then the well-known TC table in `utils/oidIndex.ts`. An uploaded definition always beats the well-known table.
- A widget's table is decoded only when EVERY row fits the columns exactly; otherwise `indexColumns` is null and the card falls back (never a half-decoded table, never bytes labelled with the wrong object).
- Parsed knowledge is rebuilt only when the uploaded MIB set changes (fingerprint of id, size, uploadedAt); one cheap `findMany` per Manufacturer-tab read that has a table widget.

**When changing this:** `tests/unit/oidIndex.test.ts` (the FDMI host-name row from the request, AUGMENTS, IMPLIED). A change to `parseMibStructured`'s INDEX handling reaches here.

---

## services/oidRegistry.ts

**Rule 116:** the whole-file scans (`ASSIGNMENT_RE`, `MODULE_NAME_RE`, and `mibParserUtils.parseImportMap`) run on RE2 via `execAll`, and `refreshRegistry` parses each stored MIB once per content hash (`parsedFor` / `pruneParsedCache`) instead of on every refresh.

**What it owns:** Per-asset scoped OID symbol resolution from MIBs (device → vendor → generic → **standard** → seed), layered SCOPED symbol caching with per-symbol provenance, the process-wide **standard layer** (the IETF/IEEE modules bundled under `src/services/stdMibs/`, read from disk once and resolved together), and lazy cache warmup at app startup. Also exports the low-level building blocks (`BUILT_IN_OIDS`, `parseObjectAssignments`, `tryResolveParts`) and the resolved standard table (`resolveStandardSymbols`) that `stdMibLibrary.ts` stamps `fullOid` from — so Browse/Walk and the probe path read one answer for a standard OID.

**Public API:** `resolveOid`, `resolveOidSync`, `ensureRegistryLoaded`, `refreshRegistry`, `resolveStandardSymbols`, `scopeCacheStats`, `symbolReadiness`, `missingRootsForMib`, `definingModulesFor`, `resolveSymbolsForMib`, `findUnresolvedRootSymbols`, `parseObjectAssignments`, `tryResolveParts`, `BUILT_IN_OIDS`, `ResolveScope`, `ResolvedSymbol`, `SymbolReadiness`, `MissingRoot`.

**Dependency naming (2026-09):** every loaded module — uploads and the standard layer — contributes its IMPORTS bindings (`parseImportMap`), so `definingModulesFor(symbol)` answers "which module defines `fortinet`?" from the operator's own files, and `missingRootsForMib(id)` returns each unresolved anchor of an upload paired with the module its own IMPORTS names. `symbolReadiness(manufacturer, symbol, pinnedMibId?)` is the synchronous per-row answer the profile page renders: resolved (module + layer) or unresolved with a hint — `imports` (the pinned MIB is missing `roots`) or `no-module` (nothing loaded defines it). Polaris ships no table of vendor module names; this is read off what the operator uploaded.

**Cross-service deps:** `mibService` (via import in mibService for refreshRegistry calls), `mibParserUtils` (stripComments), `node:fs` for the `stdMibs/` directory (the same files `stdMibLibrary` and `scripts/copy-build-assets.mjs` know about — a build that forgets to copy them leaves the standard layer empty with a warn, and `stdMibLibrary.test.ts` is what catches it).

**Used by:** `src/app.ts — startup warmup`, `src/services/monitoringService.ts — telemetry probe resolution`, `src/services/mibService.ts — profile status introspection`, `src/api/routes/mibs.ts — Browse modal OID resolution + MIB-aware walk symbol → numeric OID lookup`, `src/services/stdMibLibrary.ts — reads the standard table for fullOid stamps`.

**Invariants:**
- Resolution is scoped per (manufacturer, model) tuple; both cached and layer-resolved case-insensitively.
- **A second scope, the governing profile's** (business rule 131). `ResolveScope.profileManufacturer`, when set and different from `manufacturer`, is tried only after the asset's own scope misses (`lookupScoped`, used by both `resolveOid` and `resolveOidSync`). The asset's device- and model-scoped uploads therefore keep winning, and a symbol uploaded under the profile's name resolves for an asset that reached the profile through `matchPattern` or a pin. That is the same scope `symbolReadiness` reports at, so READY and collected agree. Pinned by `tests/unit/oidRegistryProfileScope.test.ts`.
- **Layer order is device → vendor → generic → standard → seed, higher overwrites lower.** An uploaded generic module of the same name as a bundled standard overrides it — an operator can carry a newer IF-MIB than Polaris ships. Every scope map starts from a COPY of the standard layer's resolved table; the standard layer itself is resolved once per process and never cleared by `refreshRegistry()` (the files cannot change at runtime).
- **The bundled standard modules resolve TOGETHER**, so a module anchored on a sibling's symbol (Q-BRIDGE-MIB on BRIDGE-MIB's `dot1dBridge`, RSTP-MIB on `dot1dStp`) sees it with nothing seeded by hand. Those two anchors left `BUILT_IN_OIDS` in 2026-09; `oidRegistry.test.ts` pins that they stay out.
- **A model with no device-scoped upload SHARES its manufacturer's scope map** (`hasDeviceScopedMibs` decides; `scopeCacheStats()` exposes the count). With ~1000 standard symbols in every map, this is what keeps a 2000-asset fleet across a hundred models at a handful of maps rather than a hundred. `oidRegistryStandardLayer.test.ts` pins the sharing and the distinct map a device-scoped upload still earns.
- Cache rebuilt entirely on any `refreshRegistry()` call (no partial updates).
- Built-in seed (BUILT_IN_OIDS) always acts as final fallback; vendor OIDs override generic MIBs.
- **The seed is SMI scaffolding only — nothing under `enterprises`.** Until 2026-09 it carried fifteen vendor anchor arcs and eighteen vendor telemetry leaves so the built-in profiles worked with no upload; Phase 3 of the uniform-SNMP plan removed them (cross-cutting/vendor-snmp-knowledge-boundary.md). A vendor's symbols resolve only once that vendor's MIB is uploaded — leaf AND core module, since FORTINET-FORTIGATE-MIB imports `fortinet` from FORTINET-CORE-MIB — and the readiness surfaces (upload response, profile rows, the boot `manufacturer_profile.unresolved` Event) say exactly what is missing. `oidRegistry.test.ts` pins that no enterprise arc returns; `noEnterpriseOids.test.ts` covers the file. Runbook: `polaris-monitoring-discovery` → runbooks/telemetry-unresolved-symbols.md.
- Seed also covers the **IEEE 802.1 anchor chain** (`std` 1.0, `iso8802` 1.0.8802, `ieee802dot1` 1.0.8802.1, `ieee802dot1mibs` 1.0.8802.1.1). LLDP-MIB does not need it (its anchor spells every arc with an inline number), but the IEEE8021-* family does: IEEE8021-MSTP-MIB anchors at `::= { ieee802dot1mibs 6 }` with that symbol IMPORTed from IEEE8021-TC-MIB. Without the seed the module ROOT is unresolvable and every symbol chained off it fails too — the operator-visible symptom is an uploaded MIB where **nothing** resolves, not a few gaps. Cross-checked against the bundled LLDP-MIB (`1.0.8802.1.1.2` == `ieee802dot1mibs.2`).
- `findUnresolvedRootSymbols(rawText, resolved)` reports the distinct EXTERNAL names a MIB references but nothing defines — the actionable cause behind an unresolved count. Locally-defined-but-unresolved names are skipped (symptoms, not causes). **`resolved` is the `resolveSymbolsForMib` shape, which keys every symbol with `null` for the unresolved ones — so resolution is `get(n) != null`, never `has(n)`.** A `has()` test reports zero root causes on exactly the broken MIBs the helper exists to explain; `tests/unit/oidRegistry.test.ts` pins that case.
- `resolveOidSync()` returns null until `ensureRegistryLoaded()` has completed and the scope has been accessed.
- `tryResolveParts` accepts three token shapes per OID part: pure integers (`"42"`), known symbols (looked up in the seed/scope map), and **ASN.1 named-number syntax** (`name(digit)` → uses the digit). The named-number form is required by LLDP-MIB's root anchor `{ iso std(0) iso8802(8802) ieee802dot1(1) ieee802dot1mibs(1) 2 }` and benefits any uploaded vendor MIB that uses the same idiom. Strict additive change — strings the legacy code resolved still resolve identically.

**When changing this:**
- Add coverage to BUILT_IN_OIDS if new standard SMI roots or vendor enterprise prefixes are needed.
- Test scope layering with overlapping (manufacturer, model) MIBs to verify override order.
- Verify cache key normalization (case-insensitive) handles mixed-case manufacturer input correctly.
- Run `symbolReadiness()` after updates to confirm vendor-floor symbol availability.
- Profile performance: cache rebuild is O(mibs × entries × resolution-passes); log timings on large uploads.
- Any change to `tryResolveParts` token-handling must keep `tests/unit/stdMibLibrary.test.ts` "resolves LLDP-MIB through ASN.1 named-number syntax" green AND not regress the 102 cases in `tests/unit/mibParseStructured.test.ts`.

---

## services/stdMibLibrary.ts

**What it owns:** Browse-tree + MIB-aware walk for the eleven bundled standard MIB files (SNMPv2-MIB, IF-MIB, HOST-RESOURCES-MIB, ENTITY-MIB, ENTITY-SENSOR-MIB, LLDP-MIB, POWER-ETHERNET-MIB, BRIDGE-MIB, Q-BRIDGE-MIB, RSTP-MIB, IP-MIB; IF-MIB backs both `std:interfaces` and `std:if-ext`, so twelve keys). Read-only — std MIBs are immutable at runtime. Loads each text file from `src/services/stdMibs/<MODULE>.txt` lazily on first request via `parseMibStructured`, stamps every symbol's `fullOid` from `oidRegistry.resolveStandardSymbols()` (the registry's own standard layer — same files, resolved together, the table the probe path reads), and caches the structured result module-level for the process lifetime.

**Public API:** `STD_MIBS`, `StdMibDef`, `listStdMibs`, `getStdMibDef`, `getStdMibStructure`. (`resolveStdSymbol` was a dead export — no caller in `src/` — and was removed in 2026-09; the walk route resolves through `structured.symbols.find()` inside `runMibWalk()`.)

**Cross-service deps:** `mibService` (parseMibStructured, types), `oidRegistry` (resolveStandardSymbols).

**Used by:** `src/api/routes/mibs.ts — GET /std, GET /std/:key/structure, POST /std/:key/walk routes`.

**Invariants:**
- The 12 dropdown keys (`std:system`, `std:interfaces`, `std:if-ext`, `std:host-resources`, `std:entity`, `std:entity-sensor`, `std:lldp`, `std:poe`, `std:bridge`, `std:q-bridge`, `std:rstp`, `std:ip`) are owned in BOTH the backend `STD_MIBS` constant AND the frontend `_SNMP_STANDARD_MIBS` constant in `public/js/assets.js`. The frontend hardcodes the dropdown today; `GET /std` is for tooling parity. Adding/removing/renaming a std key requires updating both lists in lockstep + the bundled text file in `stdMibs/` + `STD_MIB_KEYS` in `manufacturerProfileService.ts` + `STD_MIB_LABELS`/`STD_MIB_ORDER` in `public/js/server-settings-profiles.js` + the `MIBS` table in `scripts/fetch-std-mibs.mjs` + the `EXPECTED` table in `scripts/smoke-std-mibs.ts` + `tests/unit/stdMibLibrary.test.ts` (which asserts the module COUNT, so it fails loudly on a half-done addition).
- **A new module's IMPORTS resolve if the imported module is bundled too.** Since 2026-09 the registry's standard layer resolves every file in `stdMibs/` TOGETHER, so Q-BRIDGE-MIB finds BRIDGE-MIB's `dot1dBridge` and RSTP-MIB its `dot1dStp` with nothing seeded (before that each module resolved alone against `BUILT_IN_OIDS` and came out 0 of 129 / 9 of 19). A module that imports from a module Polaris does NOT bundle still resolves to nothing, silently and totally — `smoke-std-mibs.ts` catches it only if the new module carries `EXPECTED` entries, and `stdMibLibrary.test.ts`'s `unresolvedCount === 0` cases are the regression floor.
- `dist/` copy is by extension glob in `scripts/copy-build-assets.mjs` (`services/stdMibs`, `.txt`), so a new bundled file needs no change there — but a new file with a different extension would.
- `parseObjectAssignments` (re-imported from `oidRegistry`) is the canonical extractor — the structured parser drops some `OBJECT IDENTIFIER` shorthand assignments that the regex resolver picks up. The std resolver calls both extractors and intersects: structured parse for the displayed symbol tree; raw assignments for OID resolution.
- Cache is permanent (process lifetime). No invalidation API — files change only via redeploy.
- The `.txt` files are read at runtime relative to the COMPILED module location (`STD_MIBS_DIR` = `dirname(import.meta.url)/stdMibs`), i.e. `dist/services/stdMibs/` in a built install. `tsc` does NOT copy them — `scripts/copy-build-assets.mjs` (the second half of `npm run build`) mirrors them into `dist/`. A new `.txt` dropped in `stdMibs/` is auto-covered (the copy globs `*.txt`), but if you ever read a non-`.txt` asset from here, add its extension to that script. Dev (`npm run dev` via tsx) reads from `src/`, so a missing-from-`dist/` regression is invisible until you ship — see `cross-cutting/deployment`.
- Bundle refresh is operator-initiated via `node scripts/fetch-std-mibs.mjs` which writes SHA-256 + source URL into `stdMibs/SOURCES.md`. Commit the regenerated text files + SOURCES.md together so the audit trail stays in sync.

**When changing this:**
- Run `npx tsx scripts/smoke-std-mibs.ts` to verify all 27 spot-checks still pass.
- Run `npx vitest run tests/unit/stdMibLibrary.test.ts` for the formal 17 cases (includes a guard that every declared std MIB `.txt` exists on disk).
- If adding a new std MIB: extend `STD_MIBS`, drop the text file in `stdMibs/`, add it to `MIBS` in `scripts/fetch-std-mibs.mjs`, add 2-4 spot-checks to `EXPECTED` in the smoke script, add at least one resolved-OID assertion to the unit test, and add the matching `{ id, label, oid }` entry to `_SNMP_STANDARD_MIBS` in `public/js/assets-snmp.js` AND `STD_MIB_LABELS` / `STD_MIB_ORDER` in `public/js/server-settings-profiles.js`.
- **A label names its module before the RFC** — `Entity (ENTITY-MIB, RFC 4133)` — so it reads as the same MIB the polling-method box calls "Automatic (ENTITY-MIB)" (2026-11-12). The three copies of each label must be identical: `tests/unit/stdMibLabelParity.test.ts` pins the format and the parity.
- The IEEE LLDP-MIB carries an IEEE copyright header (preserved verbatim in the file). Re-read the header text on every refresh per the operator's "legal/compliance language requires human review" policy.

---

## services/vendorTelemetryProfiles.ts

**What it owns:** Built-in vendor telemetry profiles (Cisco, Juniper, Mikrotik, Fortinet FortiSwitch, Fortinet FortiAP, Fortinet FortiGate, HP-Aruba, Dell) matching assets by manufacturer + OS + model regex and exposing symbolic OID queries for CPU / memory / disk / temperature — plus, on FortiSwitch, a `model` identity query — via oidRegistry resolution.

**Public API:** `VENDOR_TELEMETRY_PROFILES`, `pickVendorProfile`, `memoryQueryToDoubleScalar`, `VendorTelemetryProfile`, `CpuQuery`, `MemoryQuery`, `DiskQuery`, `TemperatureQuery`, `ModelQuery` (symbol + parse fn + `rowParse`, the SAME rule in row shape — a function cannot be seeded, so without it the `model` metric row is created empty on a fresh install and the identity query exists only in code; FortiSwitch `fsSysVersion` → `utils/fortiswitchModel.ts` — consumed by `collectSystemInfoSnmp`, adopted onto `Asset.model` by `recordSystemInfoResult` only while the stored model is empty/generic; since Phase 4 this IS part of the editable ManufacturerProfile surface: the `model` metric row carries the symbol plus a declarative `parsePattern` / `parseTemplate`, and `pickDbProfile` builds `ModelQuery.parse` from them via `utils/modelParse.applyModelParse`. The hardcoded `parse` FUNCTION here is now seed material only). `memoryQueryToDoubleScalar(mem)` translates a hardcoded `MemoryQuery` into the editable Manufacturer Profile's double-scalar shape (`{type, symbol, symbolB, transform}` with the matching `CombinerKind`) — consumed by `seedManufacturerProfiles`. Returns null for empty memory blocks.

**Cross-service deps:** None (vendorTelemetryProfiles is leaf; consumed by monitoringService + mibService).

**Used by:** `src/services/monitoringService.ts — probe strategy selection for telemetry`, `src/services/mibService.ts — profile status reporting in MIB database UI`.

**Invariants:**
- `match` regex is tested against `"${manufacturer ?? ''} ${os ?? ''} ${model ?? ''}".trim()` (all three fields optional). **Its `.source` is also what `seedManufacturerProfiles` stamps as the profile's `matchPattern`**, which is why the migration's six literal UPDATEs and the seed agree without the list being typed twice — editing a `match` here changes what a fresh install's "also applies when" says.
- Entries ordered in priority; first match wins (no fallback after). Both FortiSwitch and FortiAP must precede the generic Fortinet entry because all three match `manufacturer="Fortinet"`; the model-specific regexes (`/fortiswitch/i`, `/fortiap/i`) sit before the broad `/fortinet|fortigate|fortios/i` so FortiSwitches/FortiAPs don't fall into the FortiGate OID tree.
- CPU/memory/temperature symbols resolve from one of three layers (in priority order): an uploaded MIB at the asset's scope, an entry in `oidRegistry`'s `BUILT_IN_OIDS` seed (currently covers Cisco / Juniper / HP-Aruba / Dell-RADLAN / Fortinet FortiGate + FortiSwitch + FortiAP — these vendors show "READY" out of the box), or — when neither resolves — the HOST-RESOURCES-MIB fallback inside the probe.
- `TemperatureQuery.mode` is `"scalar" | "table"`. `pickDbProfile` maps the manufacturer-profile `temperature` metric's `type`: `table` → `mode: "table"` with `columns` (business rule 132: `symbol` is the VALUE column; `columns` is the row's `SensorColumns`, an empty set when it named none), which `monitoringService → collectSensorTableSnmp` walks and `utils/hardwareSensors.ts → sensorTableRows` joins; `scalar` → `mode: "scalar"` (single `.0` reading, used by FortiAP `fapTemperature` after the table + ENTITY-SENSOR walks both come back empty). The FortiOS entry states fgHwSensorTable as `fgHwSensorEntValue` + `FORTIGATE_SENSOR_COLUMNS` (exported, and imported by the portability service's legacy-file upgrade); the migration writes the same JSON, and `seedManufacturerProfiles.test.ts` holds the two together.
- Profile selection is read-only; no runtime mutations. (The `model` identity query's DOWNSTREAM write — `recordSystemInfoResult` stamping `Asset.model` — is guarded: only while the stored model is empty or matches /^fortiswitch\b/i, so operator-typed models survive and a hardware swap self-heals.)
- The parsed model value must keep matching /fortiswitch/i (the `"FortiSwitch <token>"` prefix from `fortiswitchModelFromFsSysVersion`) — the profile `match` haystack includes the model and FortiSwitch assets carry no `os`, so a bare token would drop the asset into the generic Fortinet/FortiGate profile whose 12356.101 OIDs a FortiSwitch doesn't expose. The persisted ManufacturerProfile override's `modelPattern: "FortiSwitch"` regex relies on the same prefix.

**When changing this:**
- Verify new `match` regex pattern against real asset manufacturer/OS values (case-insensitive).
- Confirm CPU/memory/temperature symbol names match the MIB files referenced in CLAUDE.md SNMP stack section.
- Test `pickVendorProfile()` with mixed-case inputs and edge cases (null manufacturer with os set).
- Add model-specific profile entries (e.g. FortiSwitch, FortiAP) BEFORE the generic vendor entry — order is the precedence mechanism.
- Update CLAUDE.md narrative if renaming or reordering built-in profiles.
- If adding a new temperature query, ensure the matching OID is seeded into `oidRegistry.BUILT_IN_OIDS` or upload coverage is required from the operator.

---

## services/storedRegexAuditService.ts

**What it owns:** Business rule 116(e) — finding the operator regexes ALREADY stored that RE2 cannot compile. `findUnusableStoredPatterns()` reads every source (manufacturer profile `matchPattern`, override `modelPattern` / `parsePattern`, custom-widget `modelPattern`, asset-type `matchRules`, integration config auto-monitor blocks, HTTP-check credentials, path-check `http`, regex log-flag rules, the Application Map Setting) in one parallel batch; `regexPatternsIn(blob)` (pure) finds the stored shapes inside JSON; `countUnusableStoredPatterns()` is the 10-minute-cached count for the capacity card — `null` (unknown, uncached) when the read fails, never a false 0.

**Callers:** `jobs/auditStoredRegexes` (boot: one warning `regex.pattern_unusable` Event per new (source, row, pattern) key), `capacityService.unusableRegexReasonsSafe` (watch reason `regex_pattern_unusable`).

**When changing this:** a new place an operator types a regex adds its source here, or `regexPatternsIn` learns its shape — otherwise a pattern RE2 cannot run is skipped silently.
