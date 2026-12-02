## cross-cutting/asset-write-time-clamps-and-shadow-writes

**What it is:** Prisma extension in src/db.ts that automatically normalizes manufacturer, clamps acquiredAt, checks monitoring status, derives asset sources, and records IP history on every Asset create/update/upsert (see "Asset write-time clamps" in CLAUDE.md).

**Writers** (files that mutate or emit this state):
- `src/db.ts` — Extended client wraps asset.create/update/updateMany/upsert/delete with these hooks:
  - normalizeManufacturerInData() runs `Asset.manufacturer` through normalizeManufacturer()
  - normalizeOsInData() corrects `Asset.os` / `Asset.osVersion` for Windows CLIENTS — see cross-cutting/windows-os-name-correction
  - clampMonitoredForStatus() forces monitored=false + resets consecutiveFailures when status ∈ {decommissioned, disabled}
  - enforceOperatorOverrides() re-asserts operator pins over any write staging the pinned field without touching the pin columns, from ONE row read: `applyHostnameOverride`, `applyManufacturerOverride` (business rule 201), then for `ipAddress` `applyIpBlankPin` → `applyIpOverride` → `applyPrimaryAddressPin` → `applyIpCleared` (the primary-address pin is business rule 102 — rewrites to the pinned IP, or follows the pinned MAC to its single recent address; reads `AssetAssociatedIp` for (asset, pinned mac) only for a pinned asset). Follow-ups (conflict raise/close, `asset.primary_address.followed`) run fire-and-forget via fireIpOverrideFollowUp() — see cross-cutting/asset-source-projection
  - releaseAddressForDecommission() + recordDecommissionRelease() (create / update / updateMany / upsert) — business rule 40(k): a write that TRANSITIONS rows to `decommissioned` reads them first, strips the address fields from the write (`DECOMMISSION_ADDRESS_RELEASE` in utils/assetInvariants.ts — ipAddress, ipSource and every pin), and after the write inserts any missing `AssetIpHistory` row (`ON CONFLICT DO NOTHING`, one statement) and one `asset.ip_released` Event per asset (`logEventsBatch`). Inside enforceOperatorOverrides(), `dropAddressOnDecommissioned` drops an address staged on an already-decommissioned row by a write that stages no status. Tests: tests/unit/assetInvariants.test.ts, tests/integration/decommissionReleasesIp.test.ts
  - recordIpHistory() upserts AssetIpHistory on ipAddress change
  - shadowWriteAssetSources() derives and upserts AssetSource rows when identity fields change
  - fireDnsResolvedReconcile() schedules a fire-and-forget per-asset reconcile of `dns_resolved` reservations (gated on writes that touch ipAddress / status / hostname / dnsName / macAddress)
  - hostnameBeforeWrite() + fireAlertRenameFollow() (update / upsert staging `hostname`): read the name before the write, and when it changed rename the device's open alerts fire-and-forget via alertRenameService.followAssetRename() — business rule 134
  - fireDnsResolvedRelease() (delete branch only) releases any owned `dns_resolved` rows before the row is removed
- `src/utils/manufacturerNormalize.ts` — normalizeManufacturer() pure function (cached alias map, no DB access)
- `src/utils/osNormalize.ts` — normalizeOsInData() / normalizeWindowsOs() pure functions (no DB access, no row read — see the entry below for why)
- `src/utils/assetInvariants.ts` — clampAcquiredToLastSeen() logic (not an extension hook: every Asset writer that stages `acquiredAt` or `lastSeen` calls it — the asset routes, assetMergeService, conflictResolutionService and each discovery create/update path); the pure operator-pin appliers enforceOperatorOverrides() calls, including applyPrimaryAddressPin + PIN_FOLLOW_STALE_MS
- `src/utils/assetSourceDerivation.ts` — deriveAssetSources() pure function producing AssetSource rows from legacy tags
- `src/jobs/normalizeManufacturers.ts` — Every-boot startup: seeds default aliases, loads cache, backfills existing Assets

**Readers** (files that consume it):
- Any code path that writes to Asset (discovery, UI routes, jobs) gets the extension hooks applied automatically.
- `src/services/manufacturerAliasService.ts` — Manages the alias cache that normalizeManufacturer consults.
- `src/app.ts` — Warms the OUI / manufacturer alias cache at boot before any Asset writes occur.

**Invariants:**
- Every Asset create/update that touches manufacturer will have the value normalized by the alias map at write time (no raw "Fortinet, Inc." rows survive).
- clampAcquiredToLastSeen runs at the writers, not in the extension; the boot job that repaired pre-invariant rows (`clampAssetAcquiredAt`) was retired 2026-11-09 (CQ-B013), so a NEW Asset writer that stages `acquiredAt` must call it itself.
- IP history is fire-and-forget best-effort; a transient DB error doesn't block the underlying Asset write.
- **Fire-and-forget means UNORDERED, not just error-swallowing — and that is the half that bites.** `recordIpHistory()` is not awaited, so its `INSERT ... ON CONFLICT` is still in flight when the caller's `asset.create` / `update` has already resolved. Anything that reads or deletes `AssetIpHistory` immediately after an Asset write is racing it: `tests/integration/ipUpstreamChain.test.ts` deleted the row to model "no history for this address", WON the race, and the upsert then landed on top with `lastSeen = now`, which made a deliberately month-old claim read as FRESH and failed a test about rule 40 staleness for reasons nothing in the test could explain. The fix pattern is to wait for the row to APPEAR (proving the single in-flight upsert has landed) and only then write it, which `dropIpHistory()` in that file does. A bare `deleteMany` after an Asset write that carries an IP is never safe, and neither is asserting the row's absence. **Nor is a bare `updateMany`** — backdating the row to model a stale claim is the same race with the same tell, and it cost CI two red `Build and publish Polaris image` runs on 2026-09-18 before `tests/integration/ipamOwningGateUpstream.test.ts` grew `ageIpHistory()`, the update-shaped twin of `dropIpHistory()`. Both assert the row appeared rather than falling through on a timed-out poll: a poll that gives up and then writes nothing leaves the test green, the upsert lands a moment later, and the flake returns with nothing pointing here. Same shape as `fireDnsResolvedReconcile()` above — see cross-cutting/dns-resolved-reservations for the reservation-side version of the same race.
- shadowWriteAssetSources derives from the legacy tag / assetTag conventions (`deriveAssetSources`); updates only refresh metadata (syncedAt, lastSeen, integrationId), never overwrite observed JSON that came from discovery. (The boot backfill that ran the same derivation over pre-existing rows, `backfillAssetSources`, was retired 2026-11-09 — CQ-B013.)
- A decommissioned asset carries no `ipAddress` (rule 40(k)); a new decommission path needs nothing of its own as long as it writes through the extended client. Raw SQL that sets status bypasses it.
- updateMany doesn't trigger shadowWriteAssetSources (rare on identity fields; every discovery pathway upserts its own AssetSource rows, so the next run heals drift).
- Extension runs AFTER the query executes; result reflects the DB commit state, not pre-normalization input.

**When changing this:**
- New clamps must be added to BOTH normalizeManufacturerInData() (for manufacturer) AND clampMonitoredForStatus() branches, preserving order (normalize first, clamp second, then shadow-write).
- If bypass paths exist (raw SQL, stored procedures, external scripts), they MUST be audited and manually corrected via startup jobs (extension can't intercept).
- Test the order: create an asset with status=decommissioned, monitored=true, consecutiveFailures=5; verify monitored flips to false and counter resets.
- Verify alias cache is warmed: set a new alias, restart the app, create an asset with the old name; spot-check it got normalized.
- Check IP history on duplicate IP: same asset, new source; verify firstSeen was reset (CASE expression in SQL working) and lastSeen bumped.

---
