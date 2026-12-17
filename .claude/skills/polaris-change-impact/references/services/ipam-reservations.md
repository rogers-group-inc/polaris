# Services — blocks, subnets, reservations, network scans, IP conflicts

Per-service touches (What it owns / Public API / Cross-service deps / Used by / Invariants / When changing this), verbatim from TOUCHES.md. Code references are `path/file.ts → symbolName()` — grep the symbol.

## services/allocationTemplateService.ts

**What it owns:** Named saved multi-subnet allocation templates backed by Setting table.

**Public API:** listTemplates, saveTemplate, deleteTemplate.

**Used by:** src/api/routes/allocationTemplates.ts (all CRUD operations).

**Invariants:**
- Templates stored as JSON blob in Setting.networkAllocationTemplates
- Prefix length must be [8, 32] per entry
- Non-skip entries require a name; skip entries reserve space only
- VLAN, when present, must be [1, 4094]
- Template name uniqueness (case-insensitive) enforced
- anchorPrefix optional, defaults to 24 if omitted when used

**When changing this:**
- Verify saveTemplate's name-collision detection (idempotent update vs new insert)
- Check prefix length validation matches subnetService expectations
- Test that VLAN validation in allocationTemplateService is consistent with route schema

---

## services/ipContextService.ts

**What it owns:** The one-address cross-reference behind the manual Add Asset form -- what Polaris already knows about an IP, gathered from tables other services write.

**Public API:** `lookupIpContext(ip, { includeSubnets, includeReservations })`, the pure `pickNamedGate(subnetGate, sightingGate)` and `buildSuggestions({mac, reservation, firewall})`, plus the `IpContext*` result types.

**Cross-service deps:** `subnetService` (`buildIpContexts` -- containment), `utils/cidr` (`isValidIpAddress`), `utils/fortinetParentKey` (`buildInfraParentIndex` / `resolveInfraParentAsset`).

**Reads:** `Subnet` (+ its `IpBlock` and `Integration`), `Reservation`, `AssetArpEntry`, `AssetFortigateSighting`, `AssetMacTableEntry`, `AssetWirelessStation`, `Asset` (+ `AssetAssociatedIp` via `associatedIpRows`).

**Writes:** nothing. No device I/O, no Events, no rows -- it is a lookup, and every mutation stays in the operator's hands.

**Used by:**
- `src/api/routes/assets.ts` -> `GET /assets/ip-context` -- the only caller. Gated `assets:read`, with `includeSubnets` / `includeReservations` resolved per request from `hasPermission(req, "subnets"|"reservations", "read")`.
- `public/js/assets-ipcontext.js` -- renders the result under the Add Asset form's IP field.

**Invariants:**
- **Containment goes through `buildIpContexts`, never a fresh `cidr >>= ip` query.** That helper is documented as the single implementation of the most-specific-containing-subnet SQL (`masklen DESC`); a second copy would let this surface disagree with the assets table's View-Lease button and the dns_resolved reconciler about which subnet an address belongs to.
- **A gate NAME resolves through `utils/fortinetParentKey.ts`, never against `Asset.hostname`.** `Subnet.fortigateDevice` and `AssetFortigateSighting.fortigateDevice` both hold FortiManager's device name, and the hostname match is exactly the conflation that module exists to prevent. A name that resolves to no asset still NAMES the gate -- "behind CENTRALFMG1" is useful without an asset row, and dropping it would silently answer "no firewall".
- **The gate ranking is by how directly the source observed THIS address:** ARP (live, and its gate is already an asset -- no name resolution at all) > subnet (config truth, and the only source that answers for an address nothing has ever seen) > sighting (historical; survives the device moving or the address being re-issued). The subnet-over-sighting half is the pure `pickNamedGate` so the ranking is stated once and tested.
- **The subnet is resolved even for a caller without `subnets:read`** -- it is how the reservation is found and one of the three gate sources. Only the EMITTED `subnet` block is gated. The gate name it contributes is the same value `Asset.learnedLocation` already shows to any `assets:read` caller, so this leaks nothing new; the reservation, by contrast, is not queried at all without `reservations:read`.
- **`visibility` must keep reporting which halves were consulted.** A hidden section has to render as "not shown"; collapsing it into an absent one would have the panel assert "no network contains this address" to a role that never looked.
- **Suggestions are advisory and never applied server-side**, and only ever carry a value some row actually supplied -- so an empty block means "nothing known". MAC prefers ARP over the reservation for the same reason placeholder-MAC adoption does (business rule 26): a live L2 binding is what the wire says, a reservation MAC is what somebody typed. Coordinates come from the GATE, because a gate's coordinates are the site's.
- **Row caps are per source (`ROW_CAP` = 10).** An address resolving to more rows than that in any of these tables is itself a duplicate-address finding; the cap keeps a pathological one from filling the panel.
- **The AP station lookup (`apStations`) has two ways in, and the second needs no MAC.** Stations are matched by the resolved MAC (`staMacAddr`) OR by the address the AP itself recorded for the station (`staIpAddr`), each row saying which (`matchedBy`). The switch-port line can only ever follow a MAC; the AP line is the one source here that can place a device nothing wired has ever seen. The same two paths drive the `ipUpstreamChainService` sweep's `lastSeenAp` stamp.

**When changing this:** the frontend's `buildFindings` reads every field name in `IpContextResult` -- adding a source means a finding line in `public/js/assets-ipcontext.js` and a case in `tests/unit/ipContextDom.test.ts`. A new source that can name a gate belongs in the ranking (`pickNamedGate` or `resolveFirewall`), not in a fourth ad-hoc branch. Any new table joined by IP needs an index on its IP column -- this runs from a debounced keystroke handler (`asset_fortigate_sightings_ipAddress_idx`, migration `20260820000000_sighting_ip_index`, was added for exactly that). Pure halves are covered by `tests/unit/ipContextService.test.ts`.

---

## services/blockService.ts

**What it owns:** IP block CRUD and metadata (name, tags, description), plus the `block.created` / `block.updated` / `block.deleted` audit Events (emitted in-service after each mutation resolves; create/update inputs carry `actor?`, deleteBlock takes `(id, actor?)`).

**Public API:** listBlocks, getBlock, createBlock, updateBlock, deleteBlock.

**Cross-service deps:** subnetService (`lockBlockForSubnetWrites` — deleteBlock takes the per-block subnet write lock, rule 20a).

**Used by:** src/api/routes/blocks.ts (all CRUD operations), src/services/subnetService.ts (block parent lookups, overlap validation).

**Invariants:**
- Block deletion forbidden while the block holds ANY subnet, whatever its status (business rule 4) — the count and the delete share one transaction under `lockBlockForSubnetWrites(tx, blockId)`, so a create or move into the block cannot land between them and be cascaded away (`Subnet.block` is `onDelete: Cascade`). The 409 message tells the operator to move, archive or delete the networks first
- CIDR must be normalized and unique
- IP version immutable after creation (v4 vs v6)
- Tags are optional arrays, filtered client-side in listBlocks
- listBlocks returns `utilizationPercent` per block — the share of its address space carved into NON-deprecated networks, via `utils/cidr.ts → cidrAllocationPercent()` (BigInt, exact for IPv6, any carved space floors at 0.01 so it renders "<1%"). It reads only the child CIDRs and strips them from the response. It is the same figure the Block utilization widget ranks on (utilizationService), and drives the IP Blocks list's Utilization column + its PDF/CSV exports (public/js/blocks.js)
- Exactly ONE audit Event per mutation, fired `void` after the write resolves — never from the route layer (double-logging) and never before/inside the write (phantom on failure). `tests/integration/blocks.test.ts` asserts the one-per-mutation + zero-on-validation-failure contract.

**When changing this:**
- Keep deleteBlock's network-count check inside the locked transaction — moving it out reopens the cascade race
- Test CIDR normalization in createBlock (e.g., 10.1.1.5/24 → 10.1.1.0/24)
- Check block-listing performance if tag filtering is optimized

---

## services/dnsService.ts

**What it owns:** Reverse (IP → PTR) and forward (hostname → A/AAAA) DNS lookup via three modes (standard/UDP, DoT/TLS, DoH/HTTPS); per-asset TTL caching; resolver configuration storage.

**Public API:** DnsSettings, PtrRecord, ARecord, ResolverLike, DnsTestTarget, DnsBreaker, getDnsSettings, updateDnsSettings, createResolver, getConfiguredResolver, parseDnsTestTarget, isDnsUnreachableError, createDnsBreaker.

**Used by:**
- src/api/routes/assets.ts — GET /assets/:id, resolve PTR names for associated IPs
- src/services/discovery/discoveryEngine.ts — resolve PTR during discovery (dispatched from POST /integrations/discover)
- src/api/routes/serverSettings.ts — GET/PUT /server-settings/dns, CRUD DNS config + test endpoint (`parseDnsTestTarget`: an IP runs a PTR lookup; a hostname, host:port or full URL runs an A/AAAA lookup — the Test DNS Lookup card accepts an integration URL pasted as-is)
- src/services/discovery/integrationDns.ts + discovery/dhcp/dnsOui.ts — the rule 11(b) pass: forward `lookup` + PTR `reverse`, sharing one `createDnsBreaker` (dnsOui's `reverseDnsForAssets` takes it as an optional third argument; Phase 8 passes none)
- src/services/discovery/workloadSync.ts — `getConfiguredResolver().lookup` resolves an Unraid / TrueNAS host (or a Proxmox node whose cluster IP is a name) configured by name

**Invariants:**
- Three modes (standard, dot, doh): standard falls back to system DNS, returns null TTL; DoT connects to port 853 (configurable), parses TCP wire format; DoH uses JSON API (Cloudflare/Google/Quad9).
- **2026-11-16:** DoT AAAA answers are returned in RFC 5952 form (`canonicalIp`), as DoH and standard return them; DoT `lookup` throws the last error when no server answered at all (like standard mode's), and returns `[]` only when a server answered with no records.
- Standard mode cannot retrieve TTL from Node's DNS API; callers apply a sensible default (3600s).
- Per-asset PTR caching lives on AssetAssociatedIp.ptrName/ptrTtl/ptrFetchedAt (separate call path for bulk DNS job).
- IPv6 PTR queries use fully-expanded form with nibble reversal (e.g., 2001:db8::1 → 1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa).
- DoH and DoT timeouts are 5 seconds. TLS verification on the DoH/DoT connection is operator-controlled via `DnsSettings.verifyTls` (Server Settings → DNS) — read-side is `verifyTls === true`, so a stored setting with no flag keeps the prior no-verify behavior (migrate-safe; 2026-06-03 review M3). Threaded from `createResolver` → `dohFetchJson(url, verifyTls)` / `sendTlsQuery(host, port, query, verifyTls)`.
- Standard mode resolver is constructed with `{ timeout: 5000, tries: 1 }` to keep one unresponsive upstream from compounding into ~20s of per-host wall-clock (c-ares defaults to 4 tries) — critical for the rule 11(b) DNS pass which can fan out thousands of names.
- **2026-12-09: `lookup` asks AAAA only when A could not settle it by an answer.** Standard: only after `ENODATA` (name exists, no A) — a timeout, refusal or `ENOTFOUND` is rethrown. DoH: an A `DOH_TIMEOUT` is thrown and an A `Status: 3` (NXDOMAIN) returns at once; other A errors still skip to AAAA. DoT: no server answered A → throw the last error; A RCODE 3 → `[]`. Asking AAAA after a dead A doubled every dead name's cost. DoT timeouts carry `code: "DOT_TIMEOUT"`.
- **Rule 128(e): no AAAA while IPv6 is off.** `lookup` reads `ipv6GateService.ipv6Enabled()` on every call — standard mode never calls `resolve6` (ENODATA on A is rethrown), DoH asks `type=A` only, DoT sends QTYPE 1 only. These resolvers are c-ares / DoH / DoT, which the process-wide `utils/dnsFamilyGate.ts` does NOT reach, so a new forward-lookup mode must gate its AAAA step the same way.
- `isDnsUnreachableError` = `ETIMEOUT` / `ECONNREFUSED` / `DOH_TIMEOUT` / `DOT_TIMEOUT` — the resolver did not answer. `ENOTFOUND` / `ENODATA` are ANSWERS and reset `createDnsBreaker`'s run; keep it that way, or an AD full of stale computer objects trips the breaker on a healthy resolver.

**When changing this:**
- Test all three modes end-to-end; verify TTL handling (null for standard, numeric for DoT/DoH).
- Test IPv6 expansion and nibble reversal separately.
- Verify DoT socket cleanup on timeout (don't leak TLS connections).
- Check DoH JSON parse for missing/malformed responses; filter by type number (1=A, 28=AAAA, 12=PTR).

---

## services/duplicateIpConflictService.ts

**What it owns:** The `duplicate-ip` Conflict flavour end to end (business rule 40) — detection, the raise/refresh/auto-close lifecycle, and BOTH resolution verbs (reassign one member to a new address; merge members that are one device recorded twice). Sibling of `ipOverrideService` (same JSON-path dedup pattern, same auto-resolution convention), but detection-driven rather than write-driven.

**Public API:** pure — `claimIsOperatorOwned(row)`, `claimIsCurrent(row, cutoff)`, `distinctDeviceCount(members)`, `groupCurrentClaims(rows, cutoff, ctx?)`, `memberSetKey(members)`, `pickPrimaryMemberId(members)`, `groupHasEligibleType(members)`, `addressIsDeliberate(reservation)`, `groupHasDisjointSources(members, sourceKindsByAsset)`, `resolveMergeTargets(members, survivorId, rawAbsorbIds)`, `toStoredMember(row)`, `duplicateIpRejectMessage(conflict)`; DB — `loadDuplicateIpClaims()`, `loadCrossSourceContext(rows)`, `reconcileDuplicateIpConflicts()` (the job's entry point), `reassignDuplicateIpAsset(conflict, assetId, rawIp, actor)`, `mergeDuplicateIpAssets(conflict, survivorAssetId, absorbIds, actor)`, `logDuplicateIpDismissal(conflict, actor)`, `logScanFailure(err)`. Constants `DUPLICATE_IP_COLLISION_REASON`, `CLAIM_FRESH_DAYS`, `CONFLICT_ELIGIBLE_ASSET_TYPES`, `DELIBERATE_RESERVATION_SOURCE_TYPES`, `EMPTY_CROSS_SOURCE_CONTEXT`. **Write-time check (rule 40(i), 2026-09-22):** `reconcileDuplicateIpConflicts(scope?)` now takes an optional `{ ips }` scope; `repointDuplicateIpConflicts(fromAssetId, toAssetId)` moves pending duplicate-ip cards off an asset a merge is about to delete (the cascade would otherwise drop them unaudited — `mergeDuplicateIpAssets` does the same for its own row); `reconcileDuplicateIpForAddresses(ips)` is the scoped call the asset routes make and returns the open conflict per address (`WriteTimeIpConflict`: `conflictId`, `ip`, `qualifiedBy`, `members`); `DuplicateIpReconcileResult.conflicts` carries the same for every pass. `checkIpForIncomingClaim(incoming)` (DB) and `simulateIncomingClaim(rows, incoming, cutoff, ctx?, now?)` (pure) answer the form's pre-save question by grouping a synthetic operator-owned row (`INCOMING_CLAIM_ID`) with the real claims; `IpCheckResult` / `IpHolder` / `IncomingClaim` are the shapes.

**Cross-service deps:** `prisma`, `logEvent` + `buildChanges` (eventLogService), `UNMONITORABLE_STATUSES` (utils/assetInvariants), `isValidIpAddress` (utils/cidr), `resolvePendingIpOverrideConflicts` (ipOverrideService), `mergeAssets` (assetMergeService — the merge verb delegates rather than re-implementing an absorb), `buildIpContexts` (subnetService — subnet containment for the cross-source clause's reservation lookup, the same single implementation `ipUpstreamChainService` uses).

**Used by:** `src/jobs/detectDuplicateIpAssets.ts` (10-min sweep, scheduler role), `src/services/conflictRecheckService.ts` (the full sweep on demand, web role), `src/api/routes/assets.ts` (`GET /ip-check` → `checkIpForIncomingClaim`; `POST /` and `PUT /:id` → `reconcileDuplicateIpForAddresses` on the address written / moved, awaited, returned as `ipConflict`; `POST /:id/merge` → `repointDuplicateIpConflicts` before the merge, then the same on the survivor's address AND the absorbed asset's old one, awaited), `src/services/duplicateSerialConflictService.ts` (`absorbDuplicateSerialGroup`, the automatic serial merge — same repoint + reconcile), `src/api/routes/conflicts.ts` (`POST /:id/reassign-ip`, `POST /:id/clear-ip` → `clearDuplicateIpAsset` (rule 40(j), the blank whose hold lives in the `src/db.ts` guard on `Asset.ipCleared`) + the duplicate-IP branch of `POST /:id/merge`), `src/services/conflictResolutionService.ts` (imports `DUPLICATE_IP_COLLISION_REASON` + `logDuplicateIpDismissal` for the accept-refusal and reject branches). Frontend reader: `renderDuplicateIpConflictCard` in `public/js/events.js` + the reason label in `public/js/widgets/conflictQueue.js`.

**Invariants:**
- ONE pending conflict per ADDRESS (never per pair) — a three-way collision is one row, every claimant in `proposedAssetFields.members[]`.
- `Conflict.assetId` is the LOWEST-id member. Stable on purpose: it is the FK whose cascade cleans the conflict up when an asset is deleted, and following the most-recent sighting would churn it every refresh.
- Only statuses NOT in `UNMONITORABLE_STATUSES` participate (`active` + `maintenance`) — derived from that constant, never a hardcoded status list.
- A member counts only while its claim is CURRENT: operator-owned (pin == address, or `ipSource="manual"`) never expires; a discovered claim needs the `(asset, ip)` `AssetIpHistory.lastSeen` (or `Asset.lastSeen` when there is no history row) within `CLAIM_FRESH_DAYS`.
- Members sharing one non-null MAC are ONE device (`distinctDeviceCount`); a null MAC counts as its own.
- A group qualifies through ONE of THREE clauses, and `DuplicateIpGroup.qualifiedBy` records which (`"asset-type"` | `"cross-source"` | `"operator-addressed"`), carried onto `proposedAssetFields.qualifiedBy` so the card can pick its explainer. Precedence when several apply: asset-type, then cross-source, then operator-addressed (oldest and broadest first).
- **(i) operator-addressed** — at least one CURRENT claimant is operator-owned (`claimIsOperatorOwned`: `ipSource="manual"` or a pin equal to the address). A typed address is a chosen address whatever the device type. Still needs two devices (c) and a current counterpart (b) — an operator claim is current by definition, so it can never be the stale side. The SQL prefilter admits it as a third `bool_or`.
- **A scoped reconcile neither reads nor closes pending conflicts outside its addresses.** `reconcileDuplicateIpConflicts({ ips })` loads claims for those addresses only (`loadClaimsForIps`, no "at least two" and no eligibility pre-filter — the JS decides) and filters the pending set to them BEFORE the stranded-row and auto-close passes. Drop that filter and a save on one address auto-closes every real conflict on every other.
- **The pre-save simulation and the save's reconcile share `groupCurrentClaims`.** `simulateIncomingClaim` adds one synthetic row (`INCOMING_CLAIM_ID`, `ipSource="manual"`, current) to the real claims and asks the same function the reconcile asks. That is the whole guarantee that the dialog's warning, the raised card and the sweep's steady state agree; a second qualification path here would let them drift.
- **(g) asset-type** — at least ONE claimant whose `assetType` is in `CONFLICT_ELIGIBLE_ASSET_TYPES` (switch / access_point / firewall / server), with every other claimant still in `members[]`, since an endpoint that took an AP's address is what the card has to name. Tested on the CURRENT claims, so a stale switch record can't license an endpoint-only conflict. Checked FIRST and wins the label when both clauses apply.
- **(h) cross-source** — `groupHasDisjointSources` (two claimants whose `AssetSource.sourceKind` sets share nothing; a member with NO source rows abstains rather than qualifying) AND `addressIsDeliberate` for the address. This is the one-device-two-integrations case, whose answer is a merge rather than a renumber.
- `addressIsDeliberate` reads all THREE reservation columns (business rule 23): `vipInfo` non-null, `dhcpBinding === "reservation"`, or `sourceType` in `DELIBERATE_RESERVATION_SOURCE_TYPES`. Reading `sourceType` alone is wrong in both directions — discovery Phase 3c stamps `vipInfo` on a row still labelled `dhcp_lease`, and Phase 5 writes `dhcpBinding` without ever flipping `sourceType`. A plain `dhcp_lease` is deliberately NOT deliberate: two devices may legitimately trade a leased address inside the freshness window.
- The scan's SQL prefilters on BOTH clauses — `bool_or` over `CONFLICT_ELIGIBLE_ASSET_TYPES`, OR a join against the `deliberate` CTE — and is a SUPERSET of each (it cannot see the freshness verdict, the source sets, or subnet containment). `groupHasEligibleType` / `groupHasDisjointSources` + `addressIsDeliberate` in JS are the decisions. Keep them in step — the SQL reads the same exported constants, so don't inline either list into the query.
- `loadCrossSourceContext` resolves the clause's two inputs and MUST be called by every caller of `groupCurrentClaims` that can raise or close (both `reconcileDuplicateIpConflicts` and `evaluateIp` do). Without it the refresh pass re-derives a cross-source group as ineligible and auto-closes the conflict the scan just raised, and the two fight every tick. The default `EMPTY_CROSS_SOURCE_CONTEXT` falls back to the asset-type clause alone, which is what keeps the pure function testable with no database.
- The reservation lookup goes through `buildIpContexts` (containment, most-specific subnet wins) rather than matching `Reservation.ipAddress` alone — a reservation in an unrelated overlapping block must not license a conflict.
- Narrowing that list needs no migration: a pending conflict whose members stop qualifying is retired by the reconcile's own auto-close path.
- Accept is REFUSED for this flavour (`acceptAssetConflict` throws 400) — nothing to adopt.
- A REJECTED row with the SAME member set suppresses re-raise; a changed set raises again.
- `reassignDuplicateIpAsset` writes `ipAddress` + `ipOverride` + `ipSource="manual"` in ONE update so the `db.ts` override guard defers, and refuses a target another network-present asset already records (409).
- `mergeDuplicateIpAssets` re-points `Conflict.assetId` at the survivor BEFORE the first merge — deleting an absorbed asset cascades to conflicts pointing at it, which would destroy this row (and the audit trail) mid-operation.
- The merge verb takes NO field winners: blank-fill is what every automatic absorb uses, and per-field control lives on the asset Sources tab. It delegates to `mergeAssets` — never a private absorb — and writes one `asset.merged` Event per absorbed row, mirroring the `POST /assets/:id/merge` Event shape.
- Both resolution verbs close the conflict only when fewer than two CURRENT claims remain; a three-way collision stays open on the survivors.
- Auto-close convention matches `resolveStaleReservationConflicts` / `ipOverrideService`: `status="rejected"`, `resolvedBy="system:auto-resolved"`.
- Reconcile is idempotent — a fleet with no duplicates issues zero writes.

- **Rule 111(c) (2026-10-13, re-scan F1).** `reassignDuplicateIpAsset(…, actor, { canManageIntegrations })` refuses a new address on a Fortinet-managed member without integrations:write — the default `false` fails closed for any new caller. `mergeDuplicateIpAssets(…, { canManageIntegrations })` pre-checks every ghost with `assertMergeTokenSafe`.

**When changing this:**
- The `proposedAssetFields` shape is read by `renderDuplicateIpConflictCard` (events.js), the `conflictQueue` widget subtitle, `reassignDuplicateIpAsset`'s member check and `resolveMergeTargets` — change all five together.
- The card's three action wirings (`[data-dupip-apply]`, `[data-dupip-merge]` and `[data-dupip-review]`) are handlers in events.js's conflicts block (`onDupIpApply` / `onDupMerge` / `onDupReview`), dispatched by ONE delegated click listener on the panel body through its `CARD_ACTIONS` selector table (CQ-F042), not in the renderer — a new action needs both halves: the markup and a `CARD_ACTIONS` row. `[data-dupip-review]` opens the shared merge modal (`public/js/asset-merge-modal.js`) rather than calling a conflict endpoint, so it resolves the ASSETS and lets the next sweep auto-close the card.
- `qualifiedBy` is absent on conflicts raised before the cross-source clause shipped; the card treats a missing value as `"asset-type"`. Don't make it required without a backfill. A new value needs a lead sentence in `renderDuplicateIpConflictCard` (events.js) or the card falls through to the generic asset-type explainer.
- The write-time triggers are the two operator IP writes (`POST /assets`, `PUT /assets/:id` on a CHANGED address) plus `POST /assets/:id/merge` (and the automatic serial merge). A merge must call `repointDuplicateIpConflicts` BEFORE `mergeAssets` and reconcile BOTH addresses after — the survivor's and the absorbed asset's old one, since a survivor that kept its own address leaves the card on the absorbed row's. A new route that stages `ipAddress` by operator hand should call `reconcileDuplicateIpForAddresses` on the addresses it touched (old and new on a move) and, if it has a form, `GET /assets/ip-check` before the write. Discovery-origin writes stay the sweep's business — do NOT hook them (rule 40's "a sweep, not a write-time hook" still holds for the seventeen projection sites).
- Merge is `assetMerge:write` on every path (`POST /assets/:id/merge`, the conflict verb's chained check, `openAssetMergeModal`, the card's merge verbs via `canMerge = permAtLeast("assetMerge","write")`, and `GET /assets/ip-check`'s `canMerge`). Change the key in all six places or the UI and API disagree again.
- The scan's SQL names raw columns (`assets`, `asset_ip_history`); a rename in `prisma/schema.prisma` needs a matching edit here (it bypasses the Prisma client, and therefore also bypasses the secret-at-rest and override extensions — do not add asset WRITES to it).
- Adding a status to `UNMONITORABLE_STATUSES` (business rule 10) automatically narrows this sweep — intended, but re-read rule 40(a) before assuming it.
- Adding an asset type to `CONFLICT_ELIGIBLE_ASSET_TYPES` widens what raises (`hypervisor` and `router` are the two deliberately-omitted candidates — business rule 40(g)); operator-added custom types are outside it by design, per the `assetType`-branching convention in CLAUDE.md.
- Adding a `ReservationSourceType` value means deciding whether it belongs in `DELIBERATE_RESERVATION_SOURCE_TYPES` (business rule 40(h)). The question is not "is it discovered" but "did somebody choose this address" — a pool hand-out is the only thing that must stay out. `external` (an allocation made in another IPAM, written by a Generic API network query — rule 100(j)) is IN: somebody chose it, just not here.
- Keep the raise Event on `conflict.detected`: the baseline "IP conflict detected" automation subscribes to that action string, and a new action would silently un-alert the feature.
- The JSON path filter (`proposedAssetFields.path ["collisionReason"]`) requires PostgreSQL; keep it in step with `DUPLICATE_IP_COLLISION_REASON`.

---

## services/duplicateReservationConflictService.ts

**What it owns:** The `duplicate-reservation` Conflict flavour (business rule 139) — an asset holding two or more DHCP bindings (reservations and held leases) with a reservation among them: detection, raise / refresh / auto-close, the dismissal dedup, and the two resolution verbs (keep one and release the rest; release one).

**Public API:** pure — `isDhcpReservation(row)`, `isDhcpBinding(row)`, `bindingsConflict(rows)`, `groupDuplicateReservations(reservations, owners, gateAssetIds?)`, `reservationSetKey(reservations)`; DB — `reconcileDuplicateReservationConflicts()` (the job's entry point), `keepOneReservation(conflict, keepReservationId, actor, mayRelease)`, `releaseOneReservation(conflict, reservationId, actor, mayRelease)` (`ReleaseOneOutcome`), `logDuplicateReservationDismissal(conflict, actor)`, `logScanFailure(err)`. Constant `DUPLICATE_RESERVATION_COLLISION_REASON`; shapes `HeldReservation`, `DuplicateReservationGroup`, `ReservationRow`, `MacOwnerRow`, `KeepReservationOutcome`.

**Cross-service deps:** `prisma`, `logEvent`, `releaseReservation` (reservationService — every release goes through it, so the gate unpush, lease release and rule 102(b) detach come with it), `normalizeMacOrNull` / `isAllZeroMac` (utils/mac), `buildInfraParentIndex` / `parentAssetWhereOr` / `resolveInfraParentAsset` (utils/fortinetParentKey — each row's gate → its firewall asset, one candidate query per sweep).

**Used by:** `src/jobs/detectDuplicateReservations.ts` (10-min sweep, scheduler role), `src/services/conflictRecheckService.ts` (the same sweep on demand, web role), `src/api/routes/conflicts.ts` (`POST /:id/keep-reservation`, `POST /:id/release-reservation`), `src/services/conflictResolutionService.ts` (accept refusal + reject branch). Frontend: `renderDuplicateReservationConflictCard` + the `[data-dupres-keep]` / `[data-dupres-release]` / `.dupres-network-link` / `.dupres-gate-link` / MAC copy wiring in `public/js/events.js`, the reason label in `public/js/widgets/conflictQueue.js`.

**Invariants:**
- A DHCP binding is an ACTIVE reservation — `sourceType` `dhcp_reservation` (learned from the gate) or `pushStatus` `synced` (a Polaris row the gate confirmed) — or a held `dhcp_lease`. A manual row never pushed, an infra row and a VIP are not. A set conflicts only with two or more bindings AND a reservation among them (`bindingsConflict`): two leases on one device are DHCP working, and the same test closes the card (sweep or `releaseOneReservation`).
- A binding reaches an asset only through a single-MAC `AssetMacAddress` row (`macEnd` null). Every MAC of the asset counts — a wired and a Wi-Fi reservation on one laptop are two, and Reject is the operator's "deliberate". A MAC two assets list is skipped (a duplicate-record problem, not this one), as is the all-zero MAC (rule 97).
- Decommissioned / disabled assets and Fortinet infra (`firewall` / `switch` / `access_point`) never raise.
- ONE pending conflict per asset (`Conflict.assetId` = the asset); the oldest wins and extras are closed. Refreshed only when `proposedAssetFields` changed — a steady fleet issues zero writes.
- A set an operator REJECTED (any `rejected` row whose `resolvedBy` is not `system:auto-resolved`) suppresses re-raise for the same `reservationSetKey`; a changed set raises again.
- `keepOneReservation` runs `mayRelease` (the route's ownership check) on EVERY row before releasing any, so a refusal releases nothing; it accepts the conflict only when every release succeeded, else leaves it pending with a `conflict.resolve_failed` warning Event.
- `releaseOneReservation` refuses a row not in the set (400) or no longer active (409), runs `mayRelease`, releases it, then accepts the conflict when the still-active rest no longer conflicts — otherwise it stays pending with the released row dropped from `reservations[]` (`conflict.updated` Event).
- Each `HeldReservation.gateAssetId` is resolved at sweep time through the shared parent-key resolver (`withGateAssets`), never `Asset.hostname` — the card links the FortiGate by it and leaves an unresolved gate as text.
- Accept is REFUSED (400) — which reservation stays is the decision, and Accept names none. Auto-close is `status="rejected"`, `resolvedBy="system:auto-resolved"`.

**When changing this:**
- The `proposedAssetFields` shape (`collisionReason`, `hostname`, `assetIpAddress`, `reservations[]`) is read by `renderDuplicateReservationConflictCard` (events.js), the conflictQueue widget subtitle and `keepOneReservation` — change all three together.
- `keep-reservation` and `release-reservation` take the reservation RELEASE gate (`assertDuplicateReservationRelease` + `releaseOwnershipCheck` in the route) — `reservations:write`, below Full RW only rows the caller created — on top of `discoveryConflicts:write`; keep it in step with `DELETE /reservations/:id`.
- A new `ReservationSourceType` that is a MAC-to-IP binding on a gate belongs in `isDhcpBinding`.
- Keep the raise Event on `conflict.detected` — the baseline conflict automation subscribes to it.

---

## services/conflictRecheckService.ts

**What it owns:** Running the conflict sweeps on demand — the Events Alerts panel's Refresh and its open. `recheckConflicts()` runs `reconcileDuplicateIpConflicts()` (rule 40), `reconcileDuplicateReservationConflicts()` (rule 139) and `reconcileSerialConflicts()` (rule 83) together, so a card whose cause the operator already fixed closes as `system:auto-resolved` at once instead of on the scheduler's next 10 / 10 / 30-minute pass, and a new one is raised as the pass would.

**Public API:** `recheckConflicts(now?)` → `ConflictRecheckResult` `{ closed, raised, failed: string[], checkedAt }`; `RECHECK_COOLDOWN_MS` (10 s); `_resetConflictRecheckForTests()`.

**Cross-service deps:** the three reconcilers above; `invalidateStaleReservationCount` (reservationStaleService — drops the 30 s count memo so the same Refresh shows a current stale figure); `logger`.

**Used by:** `src/api/routes/conflicts.ts` (`POST /recheck`). Frontend: `recheckAlerts()` in the Alerts panel block of `public/js/events.js`, via `api.conflicts.recheck`.

**Invariants:**
- Runs on the WEB role beside the scheduler's own pass. That is safe only because every reconciler keeps the OLDEST pending row per key and closes any extra; a new sweep added here must hold the same property.
- One pass at a time per process: callers during a pass share it, and for `RECHECK_COOLDOWN_MS` after it they get the last result without a scan — many open tabs pressing Refresh cost one pass. At 2000 assets each sweep is a grouped scan (one SQL read for duplicate-IP, two queries for duplicate-reservation), and writes happen only on change.
- `Promise.allSettled`: one failing sweep is named in `failed` and logged; the others still count.
- NOT swept: discovery-value conflicts and chassis replacements (only a discovery run can say whether they still apply), the push queue (`retryPendingReservations` has no per-row claim, so a second process could push one reservation twice — it stays on its 60 s job) and stale reservations (already evaluated live on every read).

**When changing this:**
- A new system-detected conflict flavour with a reconciler belongs in `SWEEPS` if the reconciler is race-tolerant.
- The route gate is `discoveryConflicts:read` (the same as the list); the pass does only what the scheduler does, so it needs no write gate.

---

## services/ipOverrideService.ts

**What it owns:** Side effects of the operator IP pin (`Asset.ipOverride`) around discovery writes — the pin's ONLY writer besides the assets PUT route. The pure decision (release-on-match / reassert-on-mismatch) lives in `applyIpOverride` (`src/utils/assetInvariants.ts`), executed inside the `enforceOperatorOverrides` guard in `src/db.ts`; this service handles what happens next, invoked fire-and-forget AFTER the guarded write lands.

**Public API:** `handleIpOverrideReleased(assetId, ip)` (release path: auto-close pending ip-override conflicts + `asset.ip_override.released` Event), `raiseIpOverrideConflict(assetId, discoveredIp, ipSource?)` (mismatch path: create/refresh the asset's single pending Conflict), `resolvePendingIpOverrideConflicts(assetId, resolvedBy)` (close pending rows; returns count), `IP_OVERRIDE_COLLISION_REASON`.

**Cross-service deps:** `prisma` (db.ts — imported lazily FROM db.ts via dynamic import to break the cycle), `logEvent`.

**Used by:** `src/db.ts` (`fireIpOverrideFollowUp` after asset update/upsert), `src/api/routes/assets.ts` (PUT calls `resolvePendingIpOverrideConflicts` when the operator sets/clears the pin). Resolution UI path: `src/services/conflictResolutionService.ts` (`acceptIpOverrideConflict` / `rejectIpOverrideConflict` branch on `proposedAssetFields.collisionReason === "ip-override"`).

**Invariants:**
- At most ONE pending ip-override conflict per asset — repeat sightings refresh it (re-pointing `proposedAssetFields.ipAddress` when the discovered IP moves again) and keep `existingAssetSnapshot` current while pending.
- A REJECTED conflict with the same proposed IP suppresses re-raising (the rejected row IS the dedup marker); a new discovered IP raises a fresh conflict.
- `proposedAssetFields` shape: `{ collisionReason: "ip-override", ipAddress, ipSource, overrideIp, hostname }` — no `proposedDeviceId` / AssetSource identity; `hostname` is there for the conflictQueue widget subtitle.
- Race-guarded: re-reads the asset and no-ops when the override was cleared (or moved onto the discovered IP) between the guarded write and the follow-up.
- Auto-resolution convention matches `resolveStaleReservationConflicts`: `status="rejected"` + `resolvedBy` ("auto" for discovery-convergence, actor for operator pin changes).
- Everything is best-effort (errors logged + swallowed) — runs after the asset write already landed and must never break it.

**When changing this:**
- Unit tests: `tests/unit/ipOverrideService.test.ts` — one pending conflict per asset, rejection dedup, race guards, blank pin, auto-close on release.
- Keep the accept/reject handlers in `src/services/conflictResolutionService.ts` in sync with the `proposedAssetFields` shape (accept reads `ipAddress`/`ipSource`/`overrideIp`).
- Keep the events.js `renderIpOverrideConflictCard` reading the same keys.
- If the dedup model changes (e.g. per-IP instead of per-asset pending rows), revisit `resolvePendingIpOverrideConflicts` callers — the PUT route assumes "close everything pending for this asset."
- The JSON path filter (`proposedAssetFields.path ["collisionReason"]`) requires PostgreSQL; keep it in sync with `IP_OVERRIDE_COLLISION_REASON`.
- Sibling flavour: `services/duplicateIpConflictService.ts` (`duplicate-ip`) copies this dedup/auto-resolve pattern and CALLS `resolvePendingIpOverrideConflicts` when its reassign writes a new pin — a change to that function's contract touches both.

---

## services/reservationService.ts

**What it owns:** Reservation creation, updates, release, expiry, and DHCP push orchestration — including ALL the reservation audit Events: the push-lifecycle detail rows AND the top-level `reservation.created` / `reservation.updated` / `reservation.released` CRUD rows (createReservation is a thin wrapper around the internal flow that emits the one created-Event with the final push outcome in its message; `via: "auto-allocate"` discriminates the nextAvailableReservation message; releaseReservation takes `(id, actor?)` and emits after its transaction commits).

**Public API:** listReservations, getReservation, createReservation, updateReservation, releaseReservation, findNextAvailableIps, nextAvailableReservation, expireStaleReservations, releaseInfraReservationsForAssets, reconcileOrphanedInfraReservations, releaseInterfaceIpsOfRetiredGates, unlockInterfaceIpRows (business rules 40(l), 40(m)), releaseDhcpReservationsOfDecommissionedAssets, reservationsOfDecommissionedAssets (business rule 40(n)), isSupersedableByCreate (exported for subnetImportService's preview, so it judges a held address exactly as the create's collision check does). `findNextAvailableIps(subnetId, count, contiguous)` is the picker BOTH the single auto-allocate and the IP panel's multiple-IP preview go through (`nextAvailableReservation` is now `findNextAvailableIps(id, 1, false)` + `createReservation`), so there is one definition of "next available" and one set of guards. Selection itself is the pure `utils/ipAllocation.ts`; this function owns the subnet guards, the paged walk (256/page, `SCAN_CEILING` 65536 addresses), and the 409 wording. `MAX_BULK_ALLOCATE` (64) is exported and mirrored by `ALLOC_MAX` in `public/js/ip-panel.js` — change one, change both.

**Cross-service deps:** reservationPushService (pushReservation, updatePushedReservation, unpushReservation, releaseDhcpLease, normalizeMac); assetAddressService (`detachReleasedAddress`, rule 102(b)); assetIpHistoryService (`releasedAddressesOf`, rule 40(k) read-back).

**Used by:** src/api/routes/reservations.ts (all CRUD + next-available), src/services/subnetImportService.ts (`createReservation` per imported assignment, `isSupersedableByCreate` in the preview), src/jobs/expireReservations.ts (expireStaleReservations every 15 min), src/services/duplicateReservationConflictService.ts (`keepOneReservation` releases through `releaseReservation`, rule 139); the decommission paths — `discovery/dhcp/staleFirewalls.ts`, `discovery/dhcp/staleManagedDevices.ts`, `assetWriteService.ts` (operator status change + deletes), `jobs/decommissionStaleAssets.ts`, `integrationDetachService.ts` — call `releaseInfraReservationsForAssets`, and the firewall-retiring ones also `releaseInterfaceIpsOfRetiredGates`; `jobs/reconcileInfraReservations.ts` runs `reconcileOrphanedInfraReservations` + `releaseInterfaceIpsOfRetiredGates` every 6 h.

**Invariants:**
- **Expiry mirrors release (rule 175).** `expireStaleReservations` frees a network held by a lapsed whole-network reservation inside its transaction; `unpushExpiredReservations` (exported for the job) removes pushed device entries afterwards, bounded and retried. A new thing `releaseReservation` learns to clean up must be considered for the expiry path as well.
- MAC address required when push eligible (subnet discovered by FMG/FortiGate with pushReservations=true)
- The all-zero MAC is refused with a 400 (business rule 97): `createReservationFlow` checks before loading the subnet; `updateReservation` refuses it only when it CHANGES the stored MAC, so a row already holding zero (pre-rule, or mirrored from the gate) stays editable when the form echoes it. Discovery's reservation mirror is not gated.
- Full-subnet reservation (ipAddress=null) → subnet.status = "reserved"; per-IP → remains available
- No duplicate active reservations (unique constraint on subnetId, ipAddress, status="active")
- Subnet must not be deprecated (409 if status="deprecated")
- The taken-set for auto-allocate is EVERY active reservation regardless of `sourceType` — so a `vip`, an `interface_ip`, a lease and an infra row are all simply never offered as "available". Nothing filters by source type here, and nothing should: an address someone else answers on is not free.
- **Device-owned rows are read-only, and the guard lives in the ROUTE, not here.** A `vip` / `interface_ip` reservation cannot be edited or released from Polaris (`assertNotDeviceOwned` in `api/routes/reservations.ts`, 409). It is deliberately NOT a service-layer check, because discovery's own reconcile calls `releaseReservation` on exactly these rows when a VIP disappears from the gate — moving it down here would strand every retired VIP as an active reservation forever.
- **But a VIP address may be CLAIMED** (business rule 77). `vip` is in `isSupersedableByCreate`, so a create at its address supersedes it instead of 409-ing; `releaseSupersededDhcpLeaseAt` releases it with no device I/O (no push pointers, not `dhcp_lease`, so neither unpush branch nor the lease-expiry branch fires) and RETURNS its `vipInfo`, which `persistReservationRow` stamps onto the new row — the address keeps reporting its VIP and the panel reads "VIP / Reserved". `interface_ip` is still refused: that address is live on an interface. The two types part company here and nowhere else, which is why `DEVICE_OWNED_SOURCE_TYPES` (edit/release refusal, and business rule 41's chassis diff) still holds both.
- **Contiguous is refused, never downgraded.** When no run of `count` consecutive free addresses exists, `findNextAvailableIps` throws 409 naming the largest run that does, rather than falling back to scattered addresses or returning a short list. A partial bulk allocation is not a success, and silently scattering defeats the reason an operator asked for a run.
- Push failure rolls back the Polaris reservation (fail-on-failure semantics)
- **On a push-eligible subnet the notes are the device's description, so they are budgeted at save time** (business rule 74). `createReservationFlow` calls `assertReservationDescriptionFits` in phase 3 — beside the MAC and deviceName checks, before the row exists — and `updateReservation` calls it before the MAC branch, so neither refusal has touched a device. The edit judges what the update will STORE (`undefined` means "not changing that field") and only when it TOUCHES `hostname` or `notes`: a row whose note predates the rule, or came from discovery, must stay editable, or every save on it 400s and the row is stranded. Nothing off a push-eligible subnet is judged — `notes` is `@db.Text` with no device field behind it
- `listReservations` decorates every row with `pushEligible: boolean` (true when integration is fortimanager/fortigate AND `config.pushReservations === true` AND `ipAddress` is non-null) and strips the raw integration config from the response — callers only need the flag and config can carry credentials. Nothing on the phone reads it from this list any more — the Reservations tab that did was retired 2026-09-23; the mobile network sheet reads the SUBNET-level `pushEligible` from `/subnets/:id/ips` instead.
- updateReservation accepts an optional `macAddress`; on push-eligible subnets a MAC change pushes a PUT to the FortiGate via reservationPushService.updatePushedReservation BEFORE the Polaris write — device-side failure throws and Polaris stays untouched. Clearing the MAC on a push-eligible subnet is rejected with 400 (DHCP reservations are MAC→IP).
- Both createReservation and updateReservation auto-stamp `owner` with the caller's username when the operator didn't type one (create: `input.owner || input.createdBy`; update: `input.owner === undefined` → actor). Pairs with the discovery sync's MAC-aware owner-preservation rule in `discovery/dhcp/dhcpMacAssociation.ts` (`syncDhcpSubnets` Phase 6) — discovery only overwrites owner with `asset.assignedTo` when the discovered MAC differs from `reservation.macAddress`, so a Polaris-stamped owner survives across discovery cycles for stable reservations.
- Released reservations clear pushedTo* fields and drop historical released rows (unique constraint relief)
- `expireStaleReservations` applies the SAME unique-constraint relief for `expired`: inside one `$transaction` it first DELETEs (set-based `DELETE…USING` self-join) any stale `expired` row sharing (subnetId, ipAddress) with an active row about to expire, THEN runs the active→expired `updateMany`. Without the pre-delete a reserve→expire→re-reserve→expire cycle leaves a colliding `expired` row, and since the flip is one bulk updateMany a single P2002 aborts the whole batch (job fails every 15 min, nothing expires). NULL ipAddress (full-subnet) never collides (NULL distinct) and is excluded by the `=` join.
- Discovered dhcp_lease release attempts bestEffort via releaseDhcpLease (failure does not block Polaris release) — **IPv4 only**: `releaseLeaseBestEffort` returns before any device call for an IPv6 address (business rule 125), so a DHCPv6 lease is released in Polaris alone.
- **An IPv6 reservation is never pushed** (business rule 125 — FortiOS has no DHCPv6 reservations). All three push-eligibility sites refuse it: `resolvePushEligibility` (create), the `pushEligible` computation in `updateReservation`, and the `listReservations` decoration (`subnetService`'s panel flag already did). Before this, a manual reservation in a discovered IPv6 network on a push-enabled integration found no IPv4 scope (`findScopeIdForCidr` 409), failed permanently and rolled the create back.
- **`createReservationFlow` canonicalises an IPv6 `ipAddress`** (`utils/cidr.ts → canonicalIp`, RFC 5952) before anything compares it, because discovery writes the canonical spelling and the collision check + unique index compare strings.
- **`observed` rows (rule 125) are supersedable by a create** — in `isSupersedableByCreate` and `releaseSupersededDhcpLeaseAt` beside `dhcp_lease`; the release is DB-only (no push pointers, and the lease-expiry branch keys on `dhcp_lease`).
- Releasing a dhcp_reservation (non-pending) deletes the device-side reserved-address (unpushReservation — pinned ids for Polaris-pushed, resolve-by-CIDR/IP for discovered when pushReservations=true) AND drops the IP's active lease (releaseDhcpLease). Both best-effort; neither blocks the Polaris release.
- **A release that reached the gate detaches the binding from its asset** (business rule 102(b)). `sentToGate` is set when either unpush branch or the lease-release branch ran (an attempt, not a success); after the transaction commits and the `reservation.released` Event, `assetAddressService.detachReleasedAddress({ ip, gate: subnet.fortigateDevice, macAddress, actor })` drops the asset's discovered address rows at the IP and moves an unpinned endpoint off it. A Polaris-only release (writeback off, or a row with no gate) does NOT detach — the gate still holds the binding and the next read restores it. Best-effort: a failure is logged and never fails the release. Discovery's own VIP release and `releaseInfraReservations` reach it too, and detach nothing (no gate send; infra kept by `judgeReleasedAddress`).

- **A decommissioned asset has no `ipAddress` (rule 40(k)), and every decommission caller but `integrationDetachService` releases AFTER the decommissioning write.** So `releaseInfraReservationsForAssets` resolves a decommissioned row with no address through `assetIpHistoryService.releasedAddressesOf` (the decommission's `asset.ip_released` Event, else its newest history row), and `reconcileOrphanedInfraReservations` matches decommissioned switches / APs the same way. Until 2026-12-11 both read `ipAddress` alone, which made every post-write release a silent no-op from 2026-11-02 and left a retired switch's pushed row "no device here" (skipped) for good. Any new release-on-decommission code must read the address the same way.
- **A retired gate's `interface_ip` rows are released locally (business rule 40(l)).** `releaseInterfaceIpsOfRetiredGates` releases an active `interface_ip` row when every firewall answering to its `hostname` (the gate's device name, or its FortiOS hostname, case-blind — `utils/infraDhcpBinding.ts → interfaceRowsOfRetiredGates`) is decommissioned, and at least one does. No device I/O and not through `releaseReservation` (the row type is device-owned); one transaction per 1000 rows that first deletes a colliding historical `released` row (the unique-index relief above), closes the rows' pending conflicts and flips them; one `reservation.interface_ip.released` Event per row. A live gate with the name, or no gate at all, keeps the row.
- **An `interface_ip` row nothing vouches for is unlocked, not released (business rule 40(m)).** `unlockInterfaceIpRows(rows, {why, reason, actor})` flips active `interface_ip` rows to `sourceType: "manual"` with `createdBy = INTERFACE_ORPHAN_ACTOR` (`utils/infraDhcpBinding.ts`), one `reservation.interface_ip.unlocked` Event per row (`details.why`), never throws. Callers: `releaseInterfaceIpsOfRetiredGates` (rows no firewall answers to — `interfaceRowsOfMissingGates` — skipped while there are no firewalls; so also asset delete of a firewall in `assetWriteService` and every `reconcileInfraReservations` tick) and `discovery/dhcp/interfaceIpReservations.ts → reserveInterfaceIps` (`interfaceRowsGoneFromGates`: a read gate no longer reporting the address). `reserveInterfaceIps` reclaims a manual row carrying the marker when a gate reports the address again (back to `interface_ip`, no conflict card). Changing the marker string orphans every unlocked row from that reclaim.
- **A decommissioned asset's DHCP reservations are released (business rule 40(n)).** `releaseDhcpReservationsOfDecommissionedAssets({assetIds?, reason, actor, limit?})` reads every active DHCP reservation (`dhcp_reservation` or a push state), the assets listing their MACs (`Asset.macAddress` + single-MAC `AssetMacAddress`, chunked by 1000) and the subnets' integrations' writeback flag, decides with the pure `reservationsOfDecommissionedAssets` (every MAC owner decommissioned, none Fortinet infra, a gate-held row only when pinned or writeback is on), then releases through `releaseReservation` — 100 per call, 4 at a time — with one `reservation.decommission.released` summary Event. Callers: `assetWriteService` (operator decommission, any type), `decommissionStaleAssets`, `integrationDetachService` (scoped) and `reconcileInfraReservations` (unscoped backfill). Never throws. Scale: the unscoped read is one row per active DHCP reservation, narrow select.

**When changing this:**
- Test createReservation's push eligibility detection and MAC validation order
- Verify releaseReservation's transaction scope (unpush, lease release, subnet status reset)
- Check expireStaleReservations is called every 15 min via jobs/expireReservations.ts
- Audit the atomic create-and-push path for rollback edge cases (orphaned device entries)
- Exactly ONE top-level CRUD Event per mutation, in-service (route layer emits nothing) — `tests/integration/reservations.test.ts` asserts the contract. A queued release intentionally writes TWO rows (`reservation.released` top-level + `reservation.push.queued.released` detail) — historical behavior, preserved.

---

## services/networkScanService.ts

**What it owns:** The saved network **Discovery** (`NetworkScan`) — CRUD, validation, run dispatch, cancellation, target preview, adoption, and (since 2026-09) the private/public **visibility** scope. Owns the operator-facing caps (`MAX_SCAN_TARGET_ROWS` 50, `MAX_CREDENTIALS_PER_METHOD` 10, `MAX_ADOPT_PER_CALL` 500, `SCAN_RUN_STALE_MS` 3 min) and the `ScanAutoMonitor` shape (auto-monitor selection keyed by POLLING METHOD).

**Public API:** `listScans(viewerId)` / `getScan(id, viewerId)` / `getScanForWrite(id, viewerId)` / `createScan(input, viewer)` / `updateScan(row, input, viewer)` / `deleteScan`, `triggerScan(id, viewer)` / `cancelRun(runId, viewer)` / `getRun(runId, viewerId)` / `isScanRunning`, `previewTargets`, `adoptHits(runId, addresses, viewer)`, plus the pure `validateScanInput` / `assetTypeForHit` / `methodKeyForHit` / `normalizeVisibility` / `ownsScan` / `scanVisibleTo`. Note `updateScan` takes the ROW, not an id — the route has already loaded it to run its ownership check, and reading it twice is how the two would drift.

**Reads:** `NetworkScan`, `NetworkScanRun`, and (via `loadKnownAddresses` in the runner) `Asset.ipAddress` + `AssetAssociatedIp.ip`.

**Writes:** `NetworkScan` rows, `NetworkScanRun` rows (queued), `Asset` (adoption ONLY), and `network_scan.created|updated|deleted|cancel_requested|adopted` Events.

**Used by:** `src/api/routes/networkScans.ts` exclusively. The wizard (`public/js/assets-discovery.js`) talks to those routes.

**Invariants:**
- **Running creates nothing.** `triggerScan` writes a run row and hands it to a worker — no Asset, no AssetSource, no pin. That is what lets a `networkScan`-only role sweep a range, and it is why `adoptHits` is the single asset writer here (route-chained on `assets:write`).
- **`validateScanInput` lives here, not in the route.** An imported `.discovery.json` must pass the same checks, and the caps are properties of the feature. It EXPANDS the targets, so an over-cap CIDR is refused when typed rather than by a run that fails minutes later.
- **Dispatch mirrors `triggerDiscovery` exactly** — publish, else run in-process detached. pg-boss is NOT always on (`Setting.monitor.queueMode` defaults to cursor), so the fallback is mandatory rather than a nicety, and the route answers 202 either way.
- **Adoption re-checks inventory at ADOPT time**, not scan time: hours may have passed and another operator (or a discovery run) may have created the device. The in-loop `known.add(address)` additionally guards one call against a duplicate selection.
- **No `network-scan` sourceKind.** Assets are created like the manual `POST /assets` path so the `db.ts` extension mints the `manual` AssetSource row; `projectAssetFromSources` has zero rules for a kind outside its union, so a scan-kind row would project nothing.
- **Pins resolve through the SAME pure resolvers** the integration auto-monitor pass uses (`resolvePinnedInterfaces` → `splitPinsByProvenance`, `resolvePinnedStorage`), against the inventory the scan collected — so a selection means the same thing here as on the Integrations tab.
- `ScanAutoMonitor` is keyed by polling METHOD because what can be pinned depends on what answered; one flat selection would mean something different per group.
- `assetTypeForHit` is deliberately shallow — only a device saying what it is in as many words gets a type. Guessing from a vendor name is right often enough to look correct and wrong the rest of the time.
- `deleteScan` refuses while a run is in flight (a stalled heartbeat does not count as in flight); the run rows cascade, being history OF this Discovery.
- **Visibility is the service's job; ownership is the route's** (business rule 34g). Every by-id read goes through `loadVisible` → `assertScanVisible`, which throws **404, not 403** — a private Discovery's name is a site name. Owner-or-fullwrite for EDIT/DELETE lives in `networkScans.ts` because it needs `req.permissionLevel`, which the service has no access to.
- **`triggerScan` checks visibility, never ownership.** Running somebody else's SHARED Discovery is the entire point of publishing one; gating the run on ownership would make the feature do nothing.
- **A run inherits its Discovery's visibility** (`loadVisibleRun`, used by `getRun` / `cancelRun` / `adoptHits`). The hits ARE the recon material, so a run id must not be a way around a private row.
- **`normalizeVisibility` fails closed** — anything that is not literally `"public"` is private, so a typo, a half-applied migration or a future third value can never open a Discovery up.
- **A NULL `ownerId` is owned by NOBODY** — in particular not by the next caller who also has no id, which is how a bearer token would otherwise have inherited every orphan. Two consequences guard the "a row nobody can see is a row nobody can fix" case: a viewer with no id may not create a PRIVATE Discovery, and an orphan may not be made private.
- **Names are unique per OWNER** (`assertNameFree`), checked against the ROW's owner on update so an admin editing someone else's Discovery can't collide it with their own.

**When changing this:**
- Rule 157(d): `scanVisibleTo(row, viewerId, housekeeping)` — a PRIVATE Discovery with NO owner (its user was deleted; `owner` is `onDelete: SetNull`) is visible to `networkScan:fullwrite` (`ScanViewer.housekeeping`, set in `routes/networkScans.ts → viewer`). One that still has an owner stays that owner's at every level. Every visibility read takes the flag (`listScans`, `getScan`, `getScanForWrite`, `getRun`, and the `ScanViewer` paths); a new read that omits it re-strands orphans.
- Keep `validateScanInput` the single authority for semantics — the route's Zod is shape only, and the import path has no route at all.
- If adoption grows a field, check it against the manual `POST /assets` create rather than inventing a second convention, and do NOT add an AssetSource kind without also adding projection rules (see the invariant above).
- Never widen the adopt route to a single gate. "May scan" and "may create assets" being separable is the reason the `networkScan` key exists.
- Any NEW by-id read or run-scoped verb must go through `loadVisible` / `loadVisibleRun` rather than a bare `findUnique`. That is the only thing keeping a private Discovery private, and a bare read fails open.
- Do NOT move publishing to `fullwrite` to match saved filters/dashboards. Those mounts sit at `read` and spend `write` on the publish; this one is already at `write` for any change, and `networkadmin` / `assetsadmin` hold `write` — the escalation would put sharing out of reach of the roles that author Discoveries.
- Keep `visibility` out of the `.discovery.json` export (`stripForExport` whitelists fields, so this holds by construction). It is an ownership fact about one install; an import lands private.

---

## services/networkScanRunner.ts

**What it owns:** Execution of ONE network **Discovery** (business rule 34) — expand the operator's targets, subtract what inventory already has, ICMP for liveness, then the enabled methods in the operator's order for identification. Owns the run row's transitions (`running` → `completed` / `aborted` / `error`), its counters, its heartbeat, and the `hits` blob the wizard's Results step reads. Owns the pacing constants (`SCAN_PING_CONCURRENCY` 64 / `SCAN_PING_TIMEOUT_MS` 1500 / `SCAN_PING_ATTEMPTS` 2 — a silent address gets an immediate second echo because the first to a quiet host on a routed subnet is lost to the gateway's ARP, and a ping that couldn't RUN (`isNoReply` false) is counted apart and lands on the completed run's `error` / `SCAN_IDENTIFY_CONCURRENCY` 12 / `SCAN_WALK_MAX_ROWS` 800 / `SCAN_MAX_HITS` 2000 / `SCAN_PROGRESS_FLUSH_MS` 2000) — constants rather than env vars because a Discovery is an explicit, cancellable, progress-visible action with no steady-state tuning problem.

**Public API:** `runScan(runId, actor)` (never throws — a failed run is a `status:"error"` row, because the row IS the wizard's view of it), `identifyAddress(address, methods, creds, opts)` (the per-address method/credential cascade; returns null when nothing answered), `parseStoredTargets` / `parseStoredMethods` (JSON-column normalizers), `loadKnownAddresses`, `SCAN_METHODS`, and the pacing constants. Types `ScanMethod` / `ScanMethodType` / `ScanHit`.

**Reads:** `NetworkScan` + `NetworkScanRun` (its own row), `Asset.ipAddress` + `AssetAssociatedIp.ip` (the known-address set — note the column on that table is `ip`, not `ipAddress`), `Credential` via `credentialService.getCredential(id, {revealSecrets:true})`.

**Writes:** `NetworkScanRun` (counters / status / hits / heartbeat), `NetworkScan.lastRunAt`, and `network_scan.started|completed|aborted|error` Events. **Creates no assets** — adoption is a separate operator action on a separate route with `assets:write` chained.

**Depends on:** `utils/cidr.expandScanTargets` (all IP math lives there), `utils/icmpPing.pingHost`, `utils/concurrency.mapSettledWithConcurrency` (the ONE bounded mapper — do not hand-roll a sixth), `monitoringService.probeCredentialAgainstHost` + `snmpWalkRaw`, `utils/snmpIdentity` (which itself reads `utils/snmpDescrIdentity` for the vendors whose sysDescr layout is documented — adding a vendor there is what gives a hit a `model` / `osVersion`, and `adoptHits` writes both), `utils/snmpInventory`.

**Invariants:**
- **Nothing calls `withSnmpGate` here, and that is correct** — both `probeCredentialAgainstHost("snmp")` and `snmpWalkRaw` acquire the per-(host, port) gate internally, so the scan already FIFOs behind the monitor loop on any host Polaris polls. Wrapping again would deadlock against a gate the callee also wants.
- **Known addresses are subtracted BEFORE any packet.** "New addresses only" means the scan has no reason to touch a device Polaris already knows; not probing it is cheaper and quieter, and `skippedKnownCount` is what keeps "nothing new" distinguishable from "nothing there".
- **The operator's method order is a PRIORITY order.** The first method that answers with a credential owns the identity; later methods record that they answered but never overwrite it. Credentials within a method stop at the first success.
- **An address that answered something keeps the other methods' failure reasons** (`ScanHit.errors`) — "answered ICMP, refused every community" is the most common shape and names the credential to fix. A method with no credential says so rather than reading as silent.
- A per-address failure is a recorded nothing, never an aborted sweep; a failed WALK costs detail, never the responder.
- **The counters mean ONE thing for the whole run.** `totalTargets` is the address count after exclusions, written once and never rewritten; `scannedCount` counts addresses FULLY processed so it rises monotonically to `totalTargets`; `hitCount` counts responders. That matters because the two stages cover different sets: a dead address is fully processed the moment its ping fails, a live one only after identification, so stage 1 counts the dead and stage 2 counts the live. An earlier shape re-pointed the counters at the identification pass — resetting `totalTargets` to the live count — which made the wizard's "N of M" jump backwards mid-run and left a sweep where nothing answered reading "0 of 0 scanned" after covering a whole /29 (caught by an end-to-end run, not by a test).
- **Progress is throttled** (`SCAN_PROGRESS_FLUSH_MS`), and the cancel check rides the same tick — a /16 must not become 65k UPDATEs plus 65k SELECTs on a row the wizard polls every 2s.
- The cancel clock is **per run**, not module-scope: two concurrent Discoveries must not share it.
- `hits` is capped at `SCAN_MAX_HITS` with a **loud** warn — a silently truncated responder list would read as a smaller network.

**When changing this:**
- Scale-check at both ends: a /29 (6 addresses) and the `SCAN_MAX_TARGETS` ceiling of 65536. The ping stage's concurrency is what decides whether a /16 of empty space takes ~25 minutes or four hours; the identify stage's is what decides how loud the scan is.
- If a new method is added, add it to `SCAN_METHODS`, to `probeCredentialAgainstHost`'s union, and to the wizard's step 3 — and decide whether it can supply an identity (only SNMP does today).
- Never make the runner create or update an Asset. Adoption is `networkScanService` + a route chaining `assets:write`; keeping the sweep read-only is what lets a `networkScan`-only role run it.

---

## services/arpPrimeService.ts

**What it owns:** The ARP-priming presence sweep — fire-and-forget UDP datagrams at reserved IPs so a FortiGate is forced to ARP-resolve each target right before discovery reads its ARP table. Owns the sweep constants (port 33434, batch 256 / pause 25ms, cap 4096, `ARP_SETTLE_MS` 2s). Sends packets; never reads or writes the DB.

**Public API:** `planSweepBatches(ips, batchSize?, maxTargets?)` (pure: dedupe / IPv4-validate / cap / chunk), `primeArpCache(ips)` (paced send, never throws), `ARP_SETTLE_MS`, `ARP_SWEEP_PORT`, `ARP_SWEEP_BATCH_SIZE`, `ARP_SWEEP_MAX_TARGETS`.

**Used by:** `fortimanagerService.discoverDhcpSubnets` Step 3d.54 (proxy mode, per-device, targets from the `arpSweepTargets` map param) and `fortigateService.discoverDhcpSubnets` Chain D Step 3e.54 (standalone + FMG-direct, targets from `FortiGateConfig.arpSweepIps`). Targets are built by `buildArpSweepTargets` in `src/services/discovery/discoveryEngine.ts` (active dhcp_reservation IPs grouped per FortiGate device) only when `Integration.config.arpPresenceSweep === true`.

**Invariants:**
- Fire-and-forget: no replies expected, per-datagram errors swallowed, function never throws — a failed sweep degrades to "no priming," never blocks discovery
- Per-gate targeting only (each FortiGate is swept with its own subnets' reserved IPs immediately before ITS table read) — never a fleet-wide blast; FortiOS GCs unreferenced neighbor-cache entries in ~60–90s so sweep → settle → read must stay contiguous
- Callers await the send (socket close drops queued datagrams behind the implicit bind) and then settle `ARP_SETTLE_MS` before the ARP query
- Over-cap overflow is logged (never silent); malformed/non-IPv4 entries are skipped silently (never sweepable)
- Opt-in per integration (default off — IDS-visible traffic); the Phase 7.6 lastSeenArp stamping is NOT gated by the toggle (passive ARP bindings are equally valid evidence)

**When changing this:**
- Keep the settle window well inside the FortiOS neighbor-cache GC window (~60s floor) — if you raise `ARP_SETTLE_MS`, remember proxy-mode FMG devices serialize, so N devices pay N × settle per cycle
- Scale-check pacing at 2000+ reservations per gate (batch × pause math) and confirm the socket send path stays awaited before close
- If sweep targets gain a new source, keep the per-gate grouping — a global sweep at discovery start ages out before late devices' reads

---

## services/reservationStaleService.ts

**What it owns:** Stale DHCP-reservation detection, alerting, and alert management (snooze, ignore) — including the lifecycle audit Events (`reservation.stale-settings.updated` / `reservation.stale.snoozed` / `reservation.stale.ignored` / `reservation.stale.unignored`), emitted in-service with the route passing `actor`.

**Public API:** getStaleSettings, updateStaleSettings, listStaleReservations, countStaleReservations, invalidateStaleReservationCount, snoozeReservation, setStaleIgnored, flagStaleReservations.

**Used by:** src/api/routes/reservations.ts (list/snooze/ignore endpoints), src/jobs/flagStaleReservations.ts (flagStaleReservations every 6 hours).

**Reads (cross-signal):** Asset.lastSeen, AssetMacAddress.mac, AssetAssociatedIp.ip — `buildAssetPresenceResolver` correlates each candidate reservation to an Asset (MAC first via `normalizeMacOrNull`, then IP) so a statically-addressed device that never pulls a DHCP lease but is still on the network is NOT flagged stale. Three batched, indexed findMany calls per scan (bounded by candidate-reservation count); no per-row queries. Also reads `Reservation.lastSeenArp` — written by `syncDhcpSubnets` Phase 7.6 (discoveryEngine.ts) when the owning FortiGate's ARP table binds the reserved IP to the reserved MAC; the opt-in `Integration.config.arpPresenceSweep` toggle makes `arpPrimeService` prime the gate's ARP cache (per-gate UDP sweep) right before each table read so ICMP-silent static devices resolve too.

**Invariants:**
- Stale threshold (staleAfterDays) defaults to 60 days, 0 = disabled
- Cold-start grace: effective baseline = max(createdAt, detectionStartedAt) to avoid flooding on first run
- Effective last signal = freshest of {lastSeenLeased, lastSeenArp, matched Asset.lastSeen}; baseline is a fallback used only when NONE exists (not a floor — a real but old signal still flags during cold-start)
- lastSeenArp is stamped only on an exact (device, ip, MAC) match — a different MAC answering the reserved IP is not presence; absence of an ARP entry is never negative evidence (sweep reach depends on routing + firewall policy)
- A row is stale if effectiveLastSignalMs < (now − threshold) AND (threshold > 0)
- Active list/count exclude reservations on DEPRECATED subnets (decommissioned-firewall networks) via `where.subnet.status != "deprecated"`; the ignored review list is NOT filtered by subnet status
- MAC correlation wins over IP (DHCP reservations are MAC→IP, the stable identity); entry carries assetLastSeen + assetPresenceMatch ("mac" | "ip" | null)
- Snooze extends alert by staleAfterDays from now (not from threshold); clears staleNotifiedAt
- Ignored rows stay suppressed regardless of threshold; detectionStartedAt persists across runs
- flagStaleReservations emits one reservation.stale Event per fresh transition (staleNotifiedAt null → timestamp)
- Discovery clears staleNotifiedAt on re-sighting (re-arms alert for future silence) — both the lease path (Phase 5) and the ARP path (Phase 7.6) clear staleNotifiedAt + staleSnoozedUntil

- **The badge count is memoised (efficiency audit group 2):** `countStaleReservations()` — behind `GET /reservations/alerts/count`, polled every 30 s by the sidebar dot, the Events page and the widget from every tab — evaluates `listStaleReservations("active")` at most once per 30 s per process and shares an evaluation in flight; the count is not write-scoped, so one value serves every caller. `updateStaleSettings`, `snoozeReservation` and `setStaleIgnored` call `invalidateStaleReservationCount()`; a new operator mutation that changes the active list must too. Discovery-driven changes show within the TTL.

**When changing this:**
- Verify staleAfterDays threshold propagates to all callers (threshold=0 should disable all alerts)
- Test cold-start grace window (rows pre-dating detectionStartedAt get full threshold window)
- Check flagStaleReservations only fires on active dhcp_reservation rows (not discovered dhcp_lease)
- Audit snooze idempotency: repeated snooze clicks should extend from "now" not from prior snooze
- effectiveLastSignalMs is pure + exported — extend its unit test when changing evidence precedence
- Keep the presence resolver batched (no per-row asset lookups) — scale-check at 2000 assets

---

## services/dnsResolvedReservationService.ts

**What it owns:** Auto-creation, update, and release of `sourceType="dns_resolved"` Reservation rows that mirror Assets whose primary `ipAddress` isn't covered by an authoritative reservation. Plays no part in DHCP push, conflict raising, or asset writes themselves — strictly a downstream observer of the Asset table.

**Public API:** `reconcileDnsResolvedForAsset(assetId)`, `reconcileDnsResolvedForAllAssets()`, `releaseDnsResolvedForAsset(assetId)`, `releaseDnsResolvedAt(subnetId, ipAddress)`, `ReconcileResult` interface.

**Used by:** `src/db.ts` Prisma extension (per-asset reconcile on create/update/upsert; release on delete); `src/jobs/reconcileDnsResolvedReservations.ts` (periodic sweep); `src/services/discovery/discoveryEngine.ts` `syncDhcpSubnets` + `src/api/routes/integrations.ts` `registerFortinetHost` (inline `releaseDnsResolvedAt` before each authoritative create); `src/services/reservationService.ts:createReservation` (same inline release for manual creates).

**Invariants:**
- **The periodic sweep is two passes** (rule 11(a)): per asset WITH an address, then `releaseRowsOfIneligibleOwners` from the reservation side, for owners a bulk decommission retired (their address is gone, so pass one never scans them). `rowsOfIneligibleOwners` is the pure decision and is exported for its test.
- `sourceType="dns_resolved"` + `createdBy="system:dns-resolved"` is the system-actor signature — both are required to identify a row as system-owned.
- Identity match for "is this asset's existing row?" = `createdBy=SYSTEM_ACTOR AND sourceType=dns_resolved AND status=active AND (macAddress=asset.macAddress OR hostname=asset.hostname)`. Reservation has no `assetId` FK so this is the proxy.
- Eligible asset statuses: `active | maintenance | storage | quarantined`. `decommissioned | disabled` always release-without-creating.
- IPv4 only (gated by `detectIpVersion(ip) === "v4"`).
- Defers silently to ANY non-released non-dns_resolved active reservation at the same `(subnetId, ipAddress)`. Never raises a Conflict.
- Never pushes to FortiGate — writes go through `prisma.reservation.create` directly, not `reservationService.createReservation`.
- All public functions are best-effort: they log at warn and never throw out of the public surface so a transient DB error can't break the asset write that called them.
- Events emitted: `reservation.dns_resolved.created`, `reservation.dns_resolved.updated`, `reservation.dns_resolved.released` (info level).

- **The periodic sweep skips settled assets** (efficiency audit group 3): `reconcileDnsResolvedForAllAssets` reads identities, the active system rows, every containing subnet (`buildIpContexts`) and the active rows at the assets' IPs once, and `assetsNeedingReconcile` hands to `reconcileDnsResolvedForAsset` only the assets that could create, update or release something — everything else is a provable no-op under the same rules. A change to what the per-asset reconcile decides MUST change `assetsNeedingReconcile` with it, or the sweep stops catching that drift; tests/integration/dnsResolvedReservation.test.ts makes drift behind the write hooks (raw SQL) to pin it.

**When changing this:**
- Adding a new authoritative `sourceType`? Add a `releaseDnsResolvedAt(subnetId, ip)` call in `discoveryEngine.ts` next to the new create, and (if it can be created from the manual UI) in `reservationService.createReservation`. The activeResMap exclusion already covers the discovery read path.
- Adding a new column to the eligibility check? Update `assetEligible()` and ensure the periodic job's `findMany` scope still surfaces rows that need release-without-create. The job intentionally scans even ineligible-by-status assets so they can release stale rows.
- Switching to a real `Reservation.assetId` FK? Replace `findOwnedSystemRows`'s identity-match SQL with a direct join, and the per-asset reconcile becomes trivially correct (no more "hostname or MAC" heuristic).
- Verify the unique-on-active constraint: create an authoritative reservation at an IP that has a dns_resolved row; the release MUST run before the create (the order matters — Postgres can't have two active rows at the same `(subnetId, ipAddress)`).
- Performance check at 2000 monitored assets: the periodic sweep should complete in seconds. If it slows, raise BATCH from 25; the inner work is one `findContainingSubnet` + one upsert per asset, both index-friendly.

---

## services/subnetRefreshService.ts

**What it owns:** Per-subnet "discover from device" reconciler — the action behind the **Discover** button in the IP panel slide-in (the button read **Refresh** until 2026-09-21; the route, this service, its Event action and this entry's function name keep that spelling because they are citation keys). Queries the originating FortiGate for ONE DHCP scope (CMDB reservations + live leases) AND the gate's whole `firewall/vip` table, reconciles both against Polaris's rows on the same subnet, and bumps `Subnet.lastDiscoveredAt`. Manual / interface-IP rows are left alone; `vip` rows are NOT (business rule 77 — see the invariants).

**Public API:** refreshSubnet(subnetId, actor) → { lastDiscoveredAt, created, updated, released, skipped, vipsStamped, vipsCleared, vipError }.

**Cross-service deps:** reservationPushService (buildTransportForIntegration, findScopeIdForCidr, listReservedAddresses, callFortiOs, normalizeMac), utils/vipAddressFacts (parseVipRow, vipIpRoles, vipInfoSnapshot, vipInfoDiffers, decideVipDhcpBinding), utils/cidr (ipInCidr), events.logEvent.

**Used by:** src/api/routes/subnets.ts (POST /subnets/:id/refresh route handler — user-or-above).

**Invariants:**
- Only works on subnets whose `discoveredBy` integration is type fortimanager or fortigate, AND `fortigateDevice` is set; 400 otherwise.
- CMDB reservations win on overlap with a live lease for the same IP (matching syncDhcpSubnets' source-of-truth ordering).
- Manual / interface-IP rows on the same subnet are skipped — the next full integration discovery is where Polaris raises hostname/owner conflicts on those rows via upsertConflict.
- **A `vip` row is not skipped: it LEARNS the DHCP fact** via `decideVipDhcpBinding`, which writes `dhcpBinding` and a fill-only `macAddress` and never `sourceType` or `expiresAt` (business rules 23 and 77). This is what puts "VIP / Leased" in the panel's Status column.
- **The VIP read is settled, never awaited alongside the DHCP reads.** A gate that answers for DHCP and refuses `firewall/vip` (an API token scoped away from the firewall CMDB) still completes its DHCP reconcile; the failure rides back as `vipError` and EVERY VIP decision is skipped for the pass. "Could not read" must never collapse into "there are none" (business rule 53) — that would retire every VIP fact on the subnet.
- **VIP retirement is scoped to snapshots naming THIS gate** (`vipInfo.device === subnet.fortigateDevice`). RFC1918 space repeats behind different FortiGates, the same reason business rule 17 scopes ARP evidence per device.
- A retired VIP takes one of three paths: a non-`vip` row keeps its own sourceType and only loses `vipInfo`; a `vip` row with a DHCP entry at the same address converts in place (the narrow form of discovery Phase 5's succession, one `reservation.vip.replaced` Event); a `vip` row nothing else claims is released (`reservation.vip.released`).
- The VIP pass re-reads the subnet's active rows after the DHCP flush, so a row created by the SAME pass can receive its VIP snapshot without a second click.
- Releases dhcp_*-sourced active rows whose IPs are no longer on the device (operator removed them on the FortiGate). Does NOT touch reservations on other subnets.
- Bumps `Subnet.lastDiscoveredAt` only on success (so the IP panel's "Discovered N minutes ago" updates).

**When changing this:**
- Unit tests: `tests/unit/subnetRefreshService.test.ts` — every invariant above, with the FortiGate faked at the reservationPushService helpers.
- Keep the scope narrow: don't reach into asset sightings / decommissions / map regions — those are owned by `syncDhcpSubnets` and reconcile on the next full integration cycle.
- If the read shape from FortiOS `/api/v2/monitor/system/dhcp` changes, update both `fetchLiveLeasesForScope` here AND the corresponding shape in fortimanagerService.ts / fortigateService.ts so the partial discover and full discovery stay in sync.
- The VIP read goes through `utils/vipAddressFacts.ts → parseVipRow()`, which accepts all three encodings a `firewall/vip` row arrives in. Never hand-parse the row here — the two full-discovery readers in fortimanagerService.ts and fortigateService.ts each handle a different subset, and that divergence is what dropped proxy-mode mapped IPs once already.
- Clearing `vipInfo` needs `Prisma.DbNull`, not a JS `null`.
- Description-to-hostname extraction (`extractHostnameFromDescription`) is the inverse of `buildDescription` in reservationPushService — keep them paired.

---

## services/subnetArchiveService.ts

**What it owns:** Retiring a subnet into the archive tables (business rule 41) — the `ArchivedSubnet` / `ArchivedReservation` writes, the `subnet.archived` Event, and the two review reads.

**Public API:** `snapshotSubnet(subnetId, {reason, actor}, tx?)` (COPY only — live rows untouched; accepts a transaction client so the chassis-replacement path archives and re-points in one commit), `archiveSubnet(subnetId, {actor, reason?})` (snapshot + DELETE the live subnet), `getArchivedSubnet(id)`, `listArchivedSubnets(filter)`, `ArchiveReason`, `SnapshotResult`.

**Delete (rule 158(d)):** `deleteArchivedSubnet(id, {actor})` removes one entry (its `ArchivedReservation` rows cascade), writes `subnet.archive_deleted`, and answers 409 while a pending subnet `Conflict` has `proposedSubnetFields.archivedSubnetId` equal to it — `buildChassisDiff` and `acceptChassisReplacement` read the entry. Never add an age-based prune here: the archive has no natural expiry.

**Cross-service deps:** eventLogService (`subnet.archived`, `subnet.archive_deleted`), utils/chunk (`chunkArray`).

**Used by:** `src/api/routes/subnets.ts` (`GET /subnets/archived`, `GET /subnets/archived/:id`, `POST /subnets/:id/archive` — surfaced as **Archive** in the Networks row menu, `public/js/subnets.js:confirmArchiveSubnet`), `src/services/discovery/dhcp/subnetSync.ts` (syncDhcpSubnets Phase 1) (BOTH entry points: `snapshotSubnet` from the Phase 1 chassis-replacement pass, and `archiveSubnet` from the create path when a live gate re-reports a DEPRECATED row's range), `src/services/subnetChassisConflictService.ts` (`getArchivedSubnet` for the diff's old side).

**Invariants:**
- **`archiveSubnet` is what frees the CIDR.** A `deprecated` row still holds `@@unique([blockId, cidr])`; moving it OUT is the entire point. `tests/integration/subnetArchive.test.ts` pins BOTH halves — that a deprecated row still 409s a same-CIDR create, and that archiving lets it through.
- **Discovery calls it too, and that path is the one that matters in practice.** Phase 1 retires a dead row when a DIFFERENT gate re-reports its range; `tests/integration/subnetSupersedeDeprecated.test.ts` drives the REAL `syncDhcpSubnets` for it, because the bug that shipped lived entirely in the wiring — `classifyDeprecatedSupersede` was correct and simply unreachable, which no unit test could have caught.
- **`snapshotSubnet` is additive and must stay so.** The chassis-replacement path calls it on an automatic detection; deleting or releasing anything there would make a false positive cost data.
- **No FKs out of the archive to `ip_blocks` or `integrations`.** `Subnet.block` is `onDelete: Cascade`, so an FK would let deleting a block erase the archive. Block/integration identity is denormalized (`blockCidr`/`blockName`/`integrationName`) instead — the `DirectoryContactSource.integrationId` reasoning.
- **Push POINTERS are never copied** (`pushedScopeId`/`pushedEntryId`/`pushedToId`). They address an entry inside a scope on a chassis that no longer exists; a future restore or unpush carrying them forward would aim a delete at whatever now occupies those ids on a different box. Push STATE (`pushStatus`/`pushedAt`) is kept.
- **Business rule 4's active-reservation protection deliberately does NOT apply.** It guards against accidental destruction; this preserves everything it moves.
- **Not a retention entity.** Nothing prunes these tables, by design.
- Reservation copies go through `createMany` in `COPY_CHUNK` batches — never a per-row await (a /16 scope can hold a lot).

**When changing this:**
- Adding a column to `Reservation` that a reviewer would want? Add it to `RESERVATION_SELECT` **and** `ArchivedReservation` — the copy is explicit, not a spread, so a new column is silently dropped otherwise.
- If a RESTORE path is ever added, it must not resurrect push pointers (they aren't stored) and must refuse when the CIDR is occupied in that block.
- Keep `snapshotSubnet` transaction-capable; the discovery path depends on it.

---

## services/conflictResolutionService.ts

**What it owns:** The Conflict review queue's reads and the per-row resolution dispatcher — `listConflicts`, `countPendingConflicts` (the nav badge), `loadPendingConflict`, and `acceptConflict` / `mergeAssetConflict` / `rejectConflict`, which dispatch on `entityType` (`reservation` | `asset` | `subnet`) to the variant's handler and then stamp the row's `status` / `resolvedBy` / `resolvedAt`. Its header carries the full conflict-variant table. Also `dismissLinkedIdentityConflicts(integrationId?)` — business rule 198(a): closes `accepted` by `system` a pending identity card (`untagged-collision` / `duplicate-registration` / `mac-collision`, not `bothAssetsExist`) whose device's `(sourceKind, externalId)` — `conflictIdentityKey`, Accept's own casing — is already on the card's asset, one `conflict.accepted` Event each — and `assetConflictSourceDescriptor(proposed)` (`kind` / `platform` / `device` / `column`), which `listConflicts` attaches as `source` to identity cards so `public/js/events.js` labels the card by the integration that raised it.

**Cross-service deps:** subnetChassisConflictService (`acceptChassisReplacement`, `rejectChassisReplacement`, `chassisSwapKey`), duplicateSerialConflictService, duplicateIpConflictService, agentHostPinService (`acceptDecommissionedAgentConflict`, `logDecommissionedAgentDismissal` — the `decommissioned-agent-checkin` flavour, business rule 123), assetMergeService (the ghost absorb), eventLogService.

**Used by:** `src/api/routes/conflicts.ts` (every route except the variant-specific verbs); `src/services/discovery/discoveryEngine.ts` (`dismissLinkedIdentityConflicts` at the start of every discovery run, beside `dismissRefusedHostnameConflicts`).

**Invariants:**
- **An `address in use` card (business rule 218, a reservation conflict with `addressClaim` set) dispatches before `acceptReservationConflict`.** Accept → `entityRowReservationService → acceptAddressClaim` (409 when `canTake` is false; otherwise release the holder, then reserve the address for the virtual server); reject → the ordinary `rejectReservationConflict`. Without this branch the merge-mode accept would rewrite the holder to `vip`.
- **`decommissioned-agent-checkin` (business rule 123) dispatches before the generic asset paths.** Accept → `acceptDecommissionedAgentConflict` (reactivate to `active`, reinstate the archived pins); reject → `logDecommissionedAgentDismissal` only — the rejected row itself is the silencing marker for that decommission. Neither touches `AssetSource` or the Entra/AD accept logic. The route adds the `assets:write` gate (`assertCanReactivate`) before calling in, on accept AND merge; a new verb reaching this flavour needs the same gate.
- **The badge counts decisions, not rows (rule 41(a)).** `countPendingConflicts` counts pending `chassis-replaced` rows once per (old, new) serial pair via `chassisSwapKey` — the same fold `public/js/events.js` → `groupChassisSwaps` applies to the cards. The extra read is bounded by pending subnet rows, not fleet size. A change to either fold must change the other, or the badge and the panel disagree.
- **The swap-level verbs do NOT go through the dispatcher.** `adoptChassisSwap` / `rejectChassisSwap` stamp their rows' status themselves in one `updateMany` (the dispatcher's per-row stamp would be N round trips and N transactions), so a new per-row side effect added to `acceptConflict`'s subnet branch must be mirrored there.

**When changing this:**
- Rule 157: the ghost absorb on accept calls `assetRemovalService.afterAssetMerged(ghost, target)` after its transaction commits.
- Rule 141 (g): `countPendingConflicts(types, { onlyTouchingTags })` (the account's stored `User.conflictScope`, read / written by `getConflictScope` / `setConflictScope`, `normalizeConflictScope`) and `listConflicts(..., { onlyTouchingTags })` narrow through `conflictIdsTouchingTaggedAssets` — the asset references it reads are `assetId` + `proposedAssetFields.members[].assetId`. A new conflict flavour that names its assets anywhere else must be read there too, or its cards never appear under My conflicts.

## services/subnetChassisConflictService.ts

**What it owns:** The `chassis-replaced` Conflict flavour (business rule 41) — the first and only `entityType="subnet"` variant. Raise/refresh/suppress, the per-address diff, and the accept/reject handlers plus their `subnet.chassis.adopted` / `subnet.chassis.dismissed` Events.

**Public API:** `raiseChassisReplacedConflict(input)` → `"raised" | "refreshed" | "suppressed"`, `buildChassisDiff(conflict)`, `diffReservationLines(oldRows, newRows)` (pure), `notMigratableReasonFor(sourceType)` (pure), `migrateArchivedReservations(conflict, ips, opts)`, `acceptChassisReplacement`, `rejectChassisReplacement`, the swap-level verbs `chassisSwapKey(old, new)` (pure), `findChassisAssets(old, new)`, `adoptChassisSwap(old, new, { mergeOldAsset, actor })` → `AdoptSwapOutcome`, `rejectChassisSwap(old, new, actor)`, `CHASSIS_REPLACED_COLLISION_REASON`, `MIGRATABLE_SOURCE_TYPES`, and the `ChassisReplacedPayload` / `DiffSide` / `ChassisDiffLine` / `LineVerdict` / `NotMigratableReason` / `MigrateOutcome` types.

**Cross-service deps:** subnetArchiveService (`getArchivedSubnet`), reservationService (`DEVICE_OWNED_SOURCE_TYPES`), reservationPushService (`integrationPushEnabled`), assetMergeService (`mergeAssets`, for the swap adopt), utils/chassisIdentity (`normalizeSerial`), utils/chunk (`chunkArray`), eventLogService.

**Used by:** `src/services/discovery/dhcp/subnetSync.ts` (syncDhcpSubnets Phase 1) (raise, from the Phase 1 pass), `src/services/conflictResolutionService.ts` (the `entityType === "subnet"` branch of `acceptConflict` / `rejectConflict`), `src/api/routes/conflicts.ts` (`GET /conflicts/:id/chassis-diff`, `POST /conflicts/:id/migrate-reservations`, `POST /conflicts/chassis-swap/adopt` and `/reject`), `conflictResolutionService.countPendingConflicts` (`chassisSwapKey`, so the badge counts a swap once).

**Invariants:**
- **One swap is one decision (rule 41(a)).** The rows stay one per subnet (the diff and the dismissal marker are per subnet), but the Events page groups pending rows by the pair and the swap verbs act on every pending row of it. `adoptChassisSwap`'s optional merge removes the dead serial's `fortigate-firewall` source and the old MAC rows from the survivor AFTER `mergeAssets` re-binds them — leaving either would feed the new hardware's record an identity no box carries. It also deletes `AssetControllerClaim` rows keyed on the old serial (rule 83(c)).
- **Dedup is keyed on the (oldSerial, newSerial) PAIR, not the subnet.** A pending row for the same pair refreshes, a REJECTED row for the same pair suppresses, and a different pair — the box swapped twice — raises anew.
- **Raising never re-points `Subnet.fortigateSerial`.** The pending conflict is the unresolved state, and the stored serial is what keeps the detection derivable from the subnet row rather than dependent on the conflict row surviving. `acceptChassisReplacement` is what moves it; `verdictWritesSerial` returns null for `replaced` to enforce the same thing on the discovery side.
- **The diff is computed ON READ, never snapshotted.** Discovery syncs subnets in Phase 1 and reservations in Phases 3–5, so a payload built at detection time would compare the old chassis against itself.
- **Only `manual` and `dhcp_reservation` are migratable** (`MIGRATABLE_SOURCE_TYPES`) — the two source types that represent an assignment somebody MADE and the new box is missing. The three refusals carry DISTINCT reasons and must not be collapsed: `device-owned` (`vip`/`interface_ip`, from the shared `DEVICE_OWNED_SOURCE_TYPES` — the new gate's own config states them), `observed` (`dhcp_lease`/`dns_resolved` — a sighting is not an assignment), `device-managed` (the four Fortinet infra types — still on the wire, re-discovered within a cycle, and migrating fights rule 23). Refused lines are still returned by the diff, because hiding one leaves an operator hunting for an address they remember.
- **A colliding address is UPDATED, never inserted.** `@@unique([subnetId, ipAddress, status])` makes an insert at a live address a constraint violation, so `same`/`differs` lines update the live row in place — which is also what "overwrite old onto new" means.
- **Every migrated row lands `manual` with `dhcpBinding: null`.** Only a `manual` row is pushable (discovery flips it to `dhcp_reservation` once it sees it on the device), and with push off the claim is Polaris's alone — rule 23's split, stated exactly.
- **The push is QUEUED, never inline** (`pushStatus: "pending"` + `pushQueuedAt`, drained by `retryQueuedReservationPushes`), and the dead chassis's push POINTERS are never carried. A freshly-installed gate is the device most likely to be briefly unreachable; a migrate must not fail on that.
- **Migrating does not close the conflict.** An operator migrates in passes, so the diff has to stay reachable; `adopt: true` on the route runs the normal accept alongside.
- **The dispatcher owns the conflict's status.** These handlers must NOT stamp `status`/`resolvedBy`/`resolvedAt` — `conflictResolutionService.acceptConflict`/`rejectConflict` do it after every handler returns, as for the reservation and asset variants.
- Raise refuses equal or blank serials outright, so a caller cannot manufacture a self-conflict.

- `adoptChassisSwap(…, { canManageIntegrations })`: with `mergeOldAsset`, the asset merge is checked under rule 111(c) BEFORE the subnet adoption transaction — the asset carrying the new serial could be a hand-made record at a typed address. A real RMA swap (the new gate's discovered address survives) passes.

**When changing this:**
- Adding a compared field to the diff? It goes in `COMPARED_FIELDS`, and `tests/unit/chassisDiff.test.ts` has a table-driven case per field — extend it.
- A second `entityType="subnet"` flavour must add its own `collisionReason` and its own branch in the two dispatchers; `CHASSIS_CONFLICT_WHERE` filters on the reason, not the entity type alone.
- Adding a source type to `MIGRATABLE_SOURCE_TYPES` is a claim that the new gate is MISSING an assignment somebody made — check it against the three refusal reasons first, and extend the table-driven cases in `tests/unit/chassisDiff.test.ts`.
- The carried-field list is spelled out inline in `migrateArchivedReservations` (`hostname` / `owner` / `projectRef` / `notes` / `macAddress` / `expiresAt`), deliberately not a spread of the archived row — a spread would carry `status` and the push columns too. A new operator-meaningful `Reservation` column has to be added there by hand.

---

## services/subnetExclusionService.ts

**What it owns:** The exclusion registry (business rule 42) — `SubnetExclusion` CRUD, the `subnet.exclusion.created` / `.updated` / `.deleted` Events, and `assertNotExcluded`, the 409 every subnet-creating path meets.

**Public API:** `listExclusions()` (rows decorated with the live networks each covers), `loadExclusions()` (bare — THE read for enforcement paths), `assertNotExcluded(cidr, known?)`, `createExclusion`, `updateExclusion` (name/notes only), `deleteExclusion`, plus the `SubnetExclusionRow` / `SubnetExclusionDto` / `ExclusionMatch` types.

**Cross-service deps:** eventLogService, utils/cidr (`isValidCidr` / `normalizeCidr` / `detectIpVersion`), utils/subnetExclusion (the pure containment half).

**Used by:** `src/api/routes/subnets.ts` (`GET|POST /subnets/exclusions`, `PUT|DELETE /subnets/exclusions/:id`), `src/services/subnetService.ts` (`assertNotExcluded` inside `createSubnetRowChecked`; `loadExclusions` + `exclusionsOverlapping` in `allocateNextSubnet` / `bulkAllocate` / `previewBulkAllocate`), `src/services/discovery/discoveryEngine.ts` (reads `prisma.subnetExclusion` directly into its own per-run Promise.all and matches with `findCoveringExclusion` — Phases 1 and 2), `public/js/subnets.js` (the Networks → Exclusions dialog).

**Invariants:**
- **`createSubnetRowChecked` is the single enforcement seam for creation.** Manual create, auto-allocate, bulk allocate and the discovery create all pass through it, which is what makes "an excluded CIDR is never added to the networks list" true of all of them from one check. A new subnet-creating path that bypasses that seam bypasses this too — the same trap business rule 20a describes for the overlap lock.
- **Excluded space is TAKEN space to an allocator, never a refusal.** `allocateNextSubnet` / `bulkAllocate` / `previewBulkAllocate` append the overlapping exclusions' CIDRs to the taken list handed to `findNextAvailableSubnet` / `packIntoAnchor`, so the allocator steps over the range. A caller asking for "any free /N" must not get a 409 naming an exclusion — that turns a policy into an obstacle the operator has to notice and route around. The preview must use the SAME list as the write, or it shows a plan the write then refuses.
- **Containment is one-directional and lives in `utils/subnetExclusion`.** An exclusion covers itself and anything narrower; a WIDER discovered CIDR is not excluded (excluding one /24 must not swallow a /8). The allocator's question is different and uses plain overlap. Never collapse the two.
- **Adding an exclusion destroys nothing.** Live networks it covers are reported (`matchCount` / `matches`) and left in place; retiring one stays `subnetArchiveService.archiveSubnet`. A config write must not delete address-space records as a side effect.
- **`cidr` is the identity and is frozen after create.** `updateExclusion` accepts name/notes only and the route schema carries no `cidr` — re-pointing an exclusion in place would silently un-exclude the space the operator excluded. Changing the range is a delete plus an add.
- **Discovery skips a covered entry WHOLE, not just the create.** The conflict this feature exists to stop (rule 41's `chassis-replaced`, raised because every site's gate reports a different serial for the shared row) comes from the UPDATE side, so the Phase 1 skip sits ABOVE the existing-row branch. Phase 2's stale sweep skips them too: their `fortigateDevice` is frozen at whichever site claimed the row first.
- **IPv4 only**, refused at the door. The containment math is netmask-backed, so a stored v6 exclusion would match nothing while looking like it worked.
- Mutations are gated `subnets:fullwrite`, reads `subnets:read` — the `POST /subnets/:id/archive` reasoning: an exclusion is fleet-wide and covers discovered rows whose `createdBy` is null, so the ownership-aware `write` tier could never be the right gate.

**When changing this:**
- Adding a subnet-creating path? Route it through `createSubnetRowChecked` (or call `assertNotExcluded` yourself) — and pass an already-loaded exclusion list where the path is a loop, the way discovery does, so the check costs no read per row.
- Making exclusions per-block would defeat the feature: the CIDR needs excluding precisely because several sites serve it.
- If a "retire the networks this covers" action is ever added, it belongs on the exclusion's own row as an explicit verb — not on create.
- `tests/integration/subnetExclusions.test.ts` pins the four load-bearing claims (seam refuses, allocators skip, existing rows survive and are counted, CIDR frozen); `tests/unit/subnetExclusion.test.ts` pins the containment asymmetry.

---

## services/subnetImportService.ts

**What it owns:** IP management's Import — networks from a CSV / .xlsx, each optionally with rows of IP assignments — and its one `subnet.imported` summary Event (warning when any row failed). The per-row creates write their own `subnet.created` / `reservation.created` Events in subnetService / reservationService.

**Public API:** readNetworkImportFile (`utils/spreadsheetParse.ts → parseSpreadsheet`, one sheet only), planNetworkImport, applyNetworkImport; types NetworkImportPlan, NetworkImportResult.

**Cross-service deps:** subnetService (`createSubnet`), reservationService (`createReservation`, `isSupersedableByCreate`), reservationPushService (`integrationPushEnabled`), subnetExclusionService (`loadExclusions`); pure halves in `utils/networkImport.ts`, `utils/subnetExclusion.ts → findCoveringExclusion`, `utils/cidr.ts → mostSpecificContaining / buildCidrMatcher`.

**Used by:** src/api/routes/subnets.ts (`POST /subnets/import[?dryRun=true]`); browser: public/js/network-import.js (the Networks tab's Import dialog).

**Invariants:**
- **Stateless two-step.** The preview (`dryRun`) and the import each re-read the uploaded file and re-plan it; nothing half-planned is held server-side, so the import judges the database as it is when Import is clicked, not when the preview was drawn.
- **The plan mirrors the create seams, never replaces them.** Block = most specific containing block (rule 2, as the Add Network dialog does); exclusion (rule 42); overlap with a network in that block or an earlier row of the file (rule 1); an address held by a row `isSupersedableByCreate` refuses (rule 3); a push-eligible network needs a MAC. `createSubnet` (per-block lock, rule 20a) and `createReservation` still make the final call, and a create they refuse is a per-row failure.
- **An existing network is never changed.** A CIDR that already exists takes the file's addresses; its name / VLAN / description / tags stay (a warning says so). Deprecated → refused; a CIDR existing in two blocks → refused (ambiguous).
- **Creates run one at a time** — a reservation on a push-eligible network is a FortiGate write (rule 96). A failed network skips its addresses; any other failure is reported and the rest go on.
- **Fixed query count.** The plan reads existing networks by CIDR, every block, the exclusions, the sibling CIDRs of the touched blocks and the active reservations at the listed addresses — five reads whatever the file size; overlap tests parse each CIDR once.
- **Caps** (`NETWORK_IMPORT_LIMITS`): 1 000 networks, 10 000 assignments, refused past with the count; the route's upload cap is 8 MB (the shipped nginx default `client_max_body_size`).

**When changing this:**
- A new check in `createSubnet` / `createReservationFlow` should get a matching plan check here, or the preview promises rows the import then fails.
- A new column: add its aliases to `NETWORK_IMPORT_HEADERS` (the first spelling is the template's header) and `TEMPLATE_HEADER` in public/js/network-import.js — `networkImportDom.test.ts` fails when the template carries a header the server does not read.

---

## services/subnetService.ts

**Address → network for the asset panel (2026-11-03):** `networksForAddresses(entries, fallbackGate)` (one raw query: every non-deprecated subnet with `cidr >>= ip` for the batch) and its pure pick `pickAddressNetwork(candidates, gate, fallbackGate)` → `AddressNetwork { subnetId, cidr, name, vlan, gate }` — narrowest containing network; a range that repeats behind several gates goes to the row's gate, then the asset's, else no answer. Gate-aware where `buildIpContexts` is not. Read by `GET /assets/:id` (`associatedIps[].network`) and `GET /assets/:id/ip-history` (`vlan`, `network`). Pinned by `tests/unit/addressNetworkPick.test.ts` and `tests/integration/assetAddressNetworks.test.ts`.

**What it owns:** Subnet creation, allocation, bulk templates, and lifecycle (manual vs discovered), plus the `subnet.created` / `subnet.updated` / `subnet.deleted` / `subnet.moved` / `subnet.bulk-allocated` audit Events (emitted in-service; inputs carry `actor?`, and `via: "auto-allocate"` discriminates the allocateNextSubnet message from a manual create).

**Public API:** listSubnets, getSubnet, getSubnetScopeRow (the network's `createdBy` + `tags` alone — what `routes/subnets.ts` `GET /:id/ips` judges the network's and each reservation's `canEdit` on, business rule 141 (e)), createSubnet, allocateNextSubnet, bulkAllocate, previewBulkAllocate, resolveBlockForCidr (most specific containing block, same IP version, via `utils/cidr.ts → mostSpecificContaining()`), updateSubnet, listMoveTargets + moveSubnet (re-parent onto another block), getSubnetIps, deleteSubnet, buildIpContexts + IpContext (batched IP → most-specific containing subnet — id, cidr, name — + active-reservation summary; THE single implementation of the `cidr >>= ip` / `masklen DESC` containment SQL).

**Cross-service deps:** subnetExclusionService (`assertNotExcluded` inside `createSubnetRowChecked`; `loadExclusions` + `exclusionsOverlapping` in the two allocators — business rule 42).

**Used by:** src/api/routes/subnets.ts (all operations), src/services/subnetImportService.ts (`createSubnet` per imported network), src/api/routes/assets.ts (buildIpContexts — per-row `ipContext` for the asset table's View Lease button and its default-hidden Network column, which prints `subnetName`), src/services/dnsResolvedReservationService.ts (buildIpContexts — target-subnet resolution in the reconciler), src/services/ipContextService.ts (buildIpContexts — the containing network behind the Add Asset IP cross-reference; deliberately reuses this rather than re-implementing the `cidr >>= ip` / `masklen DESC` query), src/services/reservationService.ts (subnet lookups, status checks), src/services/utilizationService.ts (subnet status grouping), src/services/discovery/dhcp/subnetSync.ts (`createSubnetRowChecked` — Phase 1's create of a discovered network, handed the run's exclusion set). Browser-side consumers of `listSubnets`' rows: public/js/subnets.js (the IPAM → Networks list, its row menu's delete/archive confirmations and both exports) and public/js/block-panel.js (the block drill-in panel's network table).

**Invariants:**
- **`listSubnets` counts reservations TWICE, and the two counts answer different questions** (business rule 69). `_count.reservations` is FILTERED to `status: "active"` with an `ipAddress` — addresses actually held, which is what the Networks list's Reservations column shows and what its `utilizationPercent` is a percentage of. `totalReservations` (a `groupBy` scoped by the same WHERE) is every row whatever its status, which is what a cascade delete removes and what the delete / archive confirmations must quote. Released and expired reservations are kept forever (reservationService soft-releases; only `cleanupStaleDnsResolvedReleased` prunes any of them), so the unfiltered count read 300 reservations on a /24 once a DHCP-leased network had churned. A whole-subnet reservation (`ipAddress` null) is excluded from the filtered count deliberately — it holds no individual address and already shows as status `reserved`. The numerator matches the IP panel's footer bar; the two agree or neither is trusted
- `usableHosts` / `utilizationPercent` are `null` for IPv6 and for any CIDR `usableHostCount` refuses — never 0, which the cell would draw as an empty bar (a positive claim that the network is free)
- Subnet must be contained within parent block CIDR
- **`deleteSubnet`'s 409 counts active reservations EXCEPT `interface_ip`** (rule 4) and takes `{ force }`; the service trusts the flag, so the admin-equivalent check lives in the route (`callerIsAdminEquivalent`). A forced delete is a cascade — no per-row `releaseReservation`, so nothing is unpushed from a FortiGate — and its `subnet.deleted` Event is `warning` with `details.forced`.
- **`createSubnet` with no `blockId` places the network in the most specific containing block** (`resolveBlockForCidr`) and 400s when none contains it; a named `blockId` is honoured unchanged. The resolve runs before `createSubnetRowChecked` takes the per-block lock — a block created or deleted between the two is the same window a named `blockId` already had. Returns the row plus `block: { id, name, cidr }` so a caller that named none learns where it landed; both Add Network dialogs (`subnets.js`, `block-panel.js`) rely on that for their toast and preview the choice through `GET /subnets/resolve-block`
- No overlapping sibling subnets in the same block (checked before create)
- **`moveSubnet` re-parents in place** — the row keeps its id, so reservations / conflicts / history follow it. It re-runs every create-time check against the destination (containment, IP version, overlap), the overlap test under the destination's lock; it locks BOTH blocks, sorted by id so two opposite moves cannot deadlock, so a concurrent deleteBlock of the source cannot miscount. A moved discovered subnet stays its integration's row, because discovery keys existing subnets by CIDR (`subnetByCidr`), not by block. `listMoveTargets` does the containment math server-side so the browser never does IP math; blocks with an overlapping sibling come back flagged, not filtered
- IPv4-only for auto-allocation (allocateNextSubnet, bulkAllocate)
- Subnet status = "deprecated" rejects new reservations — but it does NOT release the CIDR. A deprecated row still holds `@@unique([blockId, cidr])` and is still counted by `createSubnetRowChecked`'s overlap re-read, while discovery's `subnetByCidr` index skips it: no update path and no create path, so the address space becomes unrecordable rather than reusable. Retiring a subnet so its CIDR can be re-used is `subnetArchiveService.archiveSubnet`, not a status change (business rule 41)
- Full-subnet reservation (ipAddress=null) sets subnet status → "reserved"
- **`getSubnetIps`' `toReservationDto` is the ONLY shape the IP panel sees, so a column missing from it is a dead feature in the browser, not a degraded one.** It withheld `vipInfo` and all four push columns until 2026-09: the panel's VIP badge had therefore never rendered for anyone, and its "Queued for push" / "Push failed" rungs and the Retry button they gate could not fire, so a reservation queued against an unreachable gate drew as an ordinary active row. Both were found by reading the DTO, not by anything failing. Adding a Status-column or row-action behaviour to `public/js/ip-panel.js` means checking this function first.
- **A big `getSubnetIps` page never sends one huge `IN` list (2026-12-11).** The network slide-over loads up to 16 384 addresses per fetch (it sorts, filters and pages the whole network in the browser) and the export asks for every address. Above `SUBNET_IPS_IN_LIMIT` (4 096) addresses the page reads the network's reservations by `subnetId` and keeps the page's in memory, and asks for assets in slices of that size in parallel. A single `IN` of tens of thousands of addresses is a slow plan, and past 65 535 it is a Postgres bind-parameter error, which is what an export of a /16 used to hit. Pinned by `tests/unit/subnetIpsPage.test.ts`.
- **Each `getSubnetIps` row carries `assetId` AND `assetHostname` (the linked asset's own hostname), on both the v4 page path and the v6 all-rows path.** The panel has no View Asset button: the row's hostname IS the link to the asset, rendered from the reservation's hostname, else `assetHostname`. A row linked by `Asset.ipAddress` alone often has no reservation hostname (or no reservation), so dropping `assetHostname` leaves the link reading a bare "Asset". It costs nothing — the asset lookup already selects `hostname`. Pinned by `tests/integration/subnets.test.ts` ("names the linked asset on each row"). The link is `Asset.ipAddress` = the address, else — for an ACTIVE reservation only — the ONE asset whose single-MAC `AssetMacAddress` rows hold the reservation's MAC (`linkReservationsByMac`, pure and exported; `reservationAssetsByMac` is its one read per page, run beside the IP lookup in a `Promise.all`). **Never the reservation's hostname** (business rule 102(b), 2026-11-03): a typed name is not an identity (rule 91), and the old hostname fallback put the link on whichever asset first carried the name. A MAC two assets list, no MAC or the all-zero MAC links nothing; a released row links by IP only. The MAC-linked asset's own hostname rides `assetHostname`. Pinned by `tests/unit/reservationMacLink.test.ts` and `tests/integration/subnets.test.ts` ("links a live reservation by its MAC, never by hostname").
- Prefix length must be [8, 32] for IPv4
- **First-claim parity (discovery side, lives in `src/services/discovery/dhcp/subnetSync.ts`, syncDhcpSubnets Phase 1):** when a discovery cycle's CIDR matches a manual subnet (`existing.discoveredBy == null`), the row gets brought into parity with a freshly-discovered subnet — `name` rewritten to `DHCP: <scope> (<fortigate>)`, `status` reset to `available`, `tags` union-merged with `["dhcp-discovered", <integrationType>]`, `purpose` stamped only when blank. Subsequent passes see `discoveredBy` set and skip the claim branch (operator can rename/retag after claim and edits survive). One `subnet.claimed` Event per first-claim.
- **Name follows a gate rename (same file, update branch):** later passes re-point `fortigateDevice`, and the name's trailing `(<device>)` follows it — `utils/discoveredSubnetName.ts`: `renameDeviceSuffix` swaps the suffix when the stored device name changes this run (keeps an operator edit to the rest of the name), `rebuildStaleGeneratedName` heals a name that is still exactly `<origin>: <interface> (<other device>)` (rows re-pointed before the fix). A name that no longer ends in the generated suffix is never touched. One `subnet.updated` Event (`details.reason: "device-renamed"`) per renamed row.

**When changing this:**
- **Adding a field to `listSubnets`' rows costs one query for the whole page, or 2000.** Its three queries (rows, total, the `totalReservations` groupBy) are each one round trip whatever the page size, and the default limit is 10000 — a per-row count or a per-row `usableHostCount` inside a loop that hits the DB turns one aggregate into a query per network. Scope an aggregate with a relation filter (`where: { subnet: where }`) rather than an `IN` list of the page's ids, which at the max limit is 10000 UUIDs in one statement
- Test allocateNextSubnet's findNextAvailableSubnet logic (concurrent allocations must not race)
- Verify bulkAllocate's anchor-aligned packing (all-or-nothing transaction)
- Check updateSubnet does not allow status changes that violate reservation constraints
- Review overlapping-sibling check performance for large blocks
- **`createSubnetRowChecked` is also where the exclusion list is enforced** (business rule 42), for the same reason the overlap lock lives there: it is the one seam manual create, auto-allocate, bulk allocate and the discovery create all pass through, so one check covers every path. Its `opts.exclusions` escape hatch exists so a loop that already loaded the set (discovery, once per run) pays no read per created subnet. The two ALLOCATORS treat excluded ranges as taken space instead — appended to the list handed to `findNextAvailableSubnet` / `packIntoAnchor` — because a caller asking for "any free /N" must be stepped past an exclusion, not refused by it; `previewBulkAllocate` must build that list identically or the preview shows a plan `bulkAllocate` rejects
- **`createSubnetRowChecked`'s sibling re-read is status-BLIND on purpose** — it counts deprecated rows, which is what makes them block a same-CIDR create. Do not add a status filter to make room for a replacement subnet; that is the archive's job, and filtering here would leave two live rows racing the unique index instead
- **bulkAllocate's single `subnet.bulk-allocated` Event must stay AFTER the `$transaction` resolves** (an event from inside would be a phantom on rollback), and the per-subnet `tx.subnet.create` calls must stay event-free — `tests/integration/subnets.test.ts` asserts one-bulk-event + zero-per-subnet-events. allocateNextSubnet delegates to createSubnet, so it must keep passing `via: "auto-allocate"` rather than emitting its own event.

---

## services/utilizationService.ts

**What it owns:** Aggregates subnet usage statistics (blocks, subnets, reservations) for dashboards.

**Public API:** getGlobalUtilization, getBlockUtilization, getRecentManualReservations.

**Used by:** src/api/routes/utilization.ts (GET / for dashboard, GET /blocks/:id for per-block drill-down). `src/api/routes/dashboard.ts` (`/dashboard/summary` consumes `getGlobalUtilization` for `blockUtilization` and `getRecentManualReservations` for `recentReservations`).

**Invariants:**
- Global utilization counts all blocks, subnets, and active reservations in one query set
- IPv6 block addresses capped at Number.MAX_SAFE_INTEGER to avoid precision loss — in the `blockAddresses` / `allocatedAddresses` counts ONLY. `usedPercent` comes from `utils/cidr.ts → cidrAllocationPercent()` (exact BigInt) so a capped pair never divides an IPv6 block to 100%; it must stay the same helper blockService.listBlocks uses, or the widget and the IP Blocks Utilization column disagree
- Deprecated subnets excluded from allocatedAddresses calculation (and from usedPercent)
- Subnet status grouping: available, reserved, deprecated
- `getRecentManualReservations(limit, sourceTypes?)` — default `sourceTypes=undefined` filters to `["manual"]` (back-compat); explicit array narrows or broadens; empty array disables the filter entirely. Caller (the dashboard route) validates source-type values against the known enum before passing through.

**When changing this:**
- Unit tests: `tests/unit/utilizationService.test.ts` — status buckets, used-percent (IPv6 exact), the Recently Reserved filter, and `getBlockUtilization`'s `activeReservations` counting only status "active" rows (it counted released ones until 2026-11-09).
- Test large fleet performance (blocks query with full subnet tree may be slow with 100k+ subnets)
- Verify usagePercent calculation (allocatedAddresses / blockAddresses) matches business intent
- Check that deprecated subnets are correctly filtered from block capacity

---
