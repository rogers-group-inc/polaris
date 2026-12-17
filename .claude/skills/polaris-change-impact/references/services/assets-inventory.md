# Services — asset identity, merge, type, quarantine, pins, dependency tree, tags

Per-service touches (What it owns / Public API / Cross-service deps / Used by / Invariants / When changing this), verbatim from TOUCHES.md. Code references are `path/file.ts → symbolName()` — grep the symbol.

## services/macAddressService.ts

**What it owns:** The two AssetMacAddress side-table WRITERS (moved from utils/macAddresses 2026-08 — utils stay pure): `reconcileMacAddresses(assetId, macs)` (discovery's in-memory-list sync — bulk INSERT…ON CONFLICT, mac-sorted for deterministic lock order, deadlock-retried) and `reconcileInterfaceMacs(assetId, macs, now?)` (the interface-scrape fold into `[mac, macEnd]` range rows, source-scoped full-replace with the occupied-key slide).

**Public API:** `reconcileMacAddresses`, `reconcileInterfaceMacs`.

**Cross-service deps:** `prisma` (asset_mac_addresses), `utils/dbRetry.retryOnDeadlock`, and the pure surface in `utils/macAddresses` (INTERFACE_MAC_SOURCE, foldMacsToRanges, macToInt/intToMac, MacJsonEntry/MacRangeEntry).

**Used by:** `discovery/discoveryEngine` (every asset-write site that rebuilt a mac list), `api/routes/agents.ts` (interfaces push + sample-merge), `monitoringService` (system-info interface scrape).

**Invariants:**
- Ownership split: rows with `source="monitor-interface"` (the only rows that may carry `macEnd`) belong to `reconcileInterfaceMacs`; `reconcileMacAddresses` filters them from its input AND scopes its deletes away from them. Neither writer may churn the other's rows.
- When another source holds a would-be range's start key, the range starts one past it (the occupied row keeps its richer discovery metadata).
- **2026-11-16:** `reconcileMacAddresses` normalizes each MAC to colon-upper and dedupes (the freshest `lastSeen` wins) before the INSERT, defaults an unparseable `lastSeen` to now, and runs the stale-row delete and the bulk upsert in ONE transaction, after the params are built — a bad date can no longer leave the asset with its old rows deleted and no new ones.
- The all-zero MAC is never written (business rule 97): `reconcileMacAddresses` filters it with `isAllZeroMac`, and `foldMacsToRanges` normalizes strictly. Because the reconcile deletes rows not in the new set, a zero row stored before the rule disappears on the asset's next reconcile.
- All writes ride `retryOnDeadlock`; the discovery reconcile sorts by mac asc so ~50 parallel reconciles acquire index-page locks in deterministic order.

**When changing this:** search behavior depends on canonical colon-uppercase storage (string order == numeric order for range containment — see searchService); anything changing the stored MAC shape breaks range lookup.

---

## services/assetAddressService.ts

**What it owns:** The DISCOVERY half of an asset's address list (business rule 102) — the `AssetAssociatedIp` rows whose source is one of `DISCOVERED_ADDRESS_SOURCES` (`dhcp-lease` / `dhcp-reservation` / `device-inventory` / `arp`): one row per (asset, IP) with the MAC it is bound to, the reporting gate (`device`) and the medium (`wired` / `wireless` / null). Current-state PER GATE.

**Public API:** `DISCOVERED_ADDRESS_SOURCES`, `DISCOVERED_ROW_MAX_AGE_MS` (30 days), `reconcileDiscoveredAddresses(sightings, scope, now?)` → `{ upserted, pruned }`; pure helpers `collapseSightings` (one row per (asset, ip): strongest source — device-inventory > dhcp-reservation > dhcp-lease > arp — freshest `seenAt`, a known medium beats unknown) and `prunableSourcesFor(device, scope)`; types `AddressSighting`, `AddressReadScope`; test seam `_resetAgeSweepForTests`. IPAM cross-check (business rule 102(a)): `reconcileAddressesWithIpam(assetId, actor?)` → `{ removed[], relabelled }` and its pure verdict `judgeDhcpAddressAgainstIpam(row, covered, reservation)`. Release detach (business rule 102(b)): `detachReleasedAddress({ ip, gate, macAddress, actor? })` → `DetachedAddress[]` and its pure verdict `judgeReleasedAddress(asset, releasedIp, remainingSourcesAtIp)` (`ReleasedAddressVerdict`: move, or keep for `not-primary` / `pinned` / `infra` / `device-reports-it`). Also the wire shape of the address list: `ASSOCIATED_IP_SELECT` + `shapeAssociatedIps(rows)` project `associatedIpRows` back into the `associatedIps: [...]` JSON array the browser and API clients expect (moved from routes/assets in CQ-B062 slice 2; read by `assetListService` and `GET /assets/:id`).

**Cross-service deps:** `prisma` (asset_associated_ips, raw bulk `INSERT … ON CONFLICT`), `utils/dbRetry.retryOnDeadlock`, `utils/chunk.chunkArray`, `utils/dhcpClaimFreshness` (`AddressMedium`), `utils/cidr.mostSpecificContaining`, `utils/mac.normalizeMacOrNull`, `eventLogService.logEvent`, `primaryAddressService.bestListedAddress` (the release detach's next address); READS `subnets` + `reservations` for the IPAM cross-check; the release detach also writes `assets.ipAddress` / `ipSource`.

**Used by:** `discovery/dhcp/switchArpEnrichment.ts → enrichFromSwitchMacAndArp` (syncDhcpSubnets Phase 7.5) — ONE call at the end of Phase 7.5, with sightings gathered in Phase 6 (held DHCP leases / reservations), Phase 7 (online local detected-device rows) and Phase 7.5 (ARP rows), Fortinet infra skipped; scope = `result.dhcpLeasesInventoriedDevices` / `inventoryDevices` / `arpQueriedDevices`. `DISCOVERED_ADDRESS_SOURCES` is also read by `monitoringService → persistAssocIpMirror` (delete scope) and `api/routes/assets.ts` (`DELETE /assets/:id/macs/:mac` drops the MAC's discovered rows). `reconcileAddressesWithIpam` is called by `GET /assets/:id` before the read, failure logged and swallowed. `detachReleasedAddress` is called by `reservationService.releaseReservation` after a release that reached the gate (also failure-swallowed).

**Invariants:**
- Three writers share the table and each owns its own rows: `manual` (never touched here), the interface table — `monitor-system-info` from a scrape, or `agent-interface` from the asset's own agent push (`monitoringService → persistAgentAddressRows`, rule 103(e)); both go through `persistAssocIpMirror` and replace each other — (never overwritten here — ON CONFLICT keeps its source and only fills a null MAC), discovered (this file). The interface writer takes over a discovered row whose IP it reports and otherwise leaves discovered rows alone.
- Prune is per gate AND per kind, only for reads that SUCCEEDED this run — a gate whose DHCP read failed keeps its lease rows. A binding is kept while ANY of this run's sightings on that gate still reports the (asset, ip).
- Prune is read-then-delete-by-id (chunks of 1000), never one `NOT (OR …)` predicate per sighting — a busy gate reports thousands of bindings.
- Upserts are sorted by (assetId, ip) and deadlock-retried (the macAddressService lock-order lesson); 500 rows per statement.
- The 30-day age sweep (rows of a gate nobody reads any more) runs at most hourly per process.
- The IPAM cross-check judges only `dhcp-lease` / `dhcp-reservation` rows, per gate (`Subnet.fortigateDevice` = row `device`), only where IPAM has a covering subnet; it removes or re-labels, never adds (a reservation nobody holds is not an address). An IPAM writer that changes what counts as "active" at an address changes what this drops. Cost per detail read: one indexed read of the asset's rows and, only when it has DHCP rows, one subnet read for its gates plus one reservation read; writes only on a difference.
- Readers that depend on currency: reservation staleness, LLDP matching, network-scan exclusion, search, IP lookup, the primary-address pin guard — a recycled binding must not linger on the asset that used to hold it.
- **The release detach (102(b)) finds its asset by the binding's MAC alone** (2026-11-03 — never hostname, never `learnedLocation`): the ONE asset whose single-MAC `AssetMacAddress` rows hold the normalized MAC, and only when it carries the address — its `ipAddress` is the IP, or it has a discovered row at (ip, `device` = gate). No MAC, the all-zero MAC, or a MAC two assets list → nothing detached (`[]`). Two indexed reads per release. It deletes every DISCOVERED row at that (asset, ip) — there is one row per (asset, ip), so this is the DHCP binding or the ARP entry learned from it — and moves `ipAddress` only when `judgeReleasedAddress` says move: never a pin of any kind, never Fortinet infra, never an address an interface-scrape / agent / manual row still holds. The next address is `bestListedAddress` over what remains (IPv4 only), else null; `AssetIpHistory` keeps the old one (the asset write records it). One `asset.address_released` Event per asset touched. A handful of assets per release, so the per-asset writes are fine at any fleet size.

**When changing this:** scale — at 2000 assets a gate's sightings are one bulk upsert per 500 rows plus one indexed read (`@@index([device])`) and chunked deletes per gate; never add a per-row await. A new discovered kind needs a `DISCOVERED_ADDRESS_SOURCES` entry, a `SOURCE_RANK`, a scope list in `AddressReadScope` (the prune must know when that read succeeded), and review of `persistAssocIpMirror`'s delete scope. Changing the source strings is a data migration (existing rows carry them).

---

## services/primaryIpv6Service.ts

**What it owns:** An asset's PRIMARY IPv6 (business rule 128) — `Asset.ipv6Address` / `ipv6Pinned` / `ipv6PinnedAt` / `ipv6PinnedBy`. Shown beside the IPv4; the dial address of an asset with no IPv4 (`utils/assetDialAddress.ts`). Never writes `Asset.ipAddress` (rule 126(d)).

**Public API:** `pickPrimaryIpv6(candidates)` (pure), `reconcilePrimaryIpv6(now?)`, `pinPrimaryIpv6({assetId, ip, actor})`, `unpinPrimaryIpv6({assetId, actor})`, `Ipv6Candidate`

**Cross-service deps:** `ipv6GateService` (`ipv6Enabled`), `addressConfidenceService` (`buildAddressConfidence`), `eventLogService` (`logEvent`, `logEventsBatch`), `utils/cidr.ts` (`canonicalIp`, `isIpamIpv6Address`, `isIpv6Address`).

**Used by:** `jobs/reconcilePrimaryIpv6.ts`, `api/routes/assets/addresses.ts` (`PUT|DELETE /assets/:id/primary-ipv6`).

**Invariants:**
- The reconcile never touches a pinned value, and writes only assets whose choice changed (one `$transaction` per 200) — the steady state is one read and no writes at 2000 assets.
- While IPv6 is off: reconcile clears every unpinned value with one `updateMany`, keeps pins; a pin is refused 409.
- Candidates and the `buildAddressConfidence` map (keyed by the STORED spelling) are both looked up in canonical form (`canonicalIp`) — until 2026-11-16 a non-canonically stored address scored 0.
- Tie-break is deterministic (score, newest `lastSeen`, smallest address) so equal candidates do not swap each run.

**When changing this:**
- The candidate source is the address list (`AssetAssociatedIp`, rule 126(c)); a new IPv6 source reaches the primary only by landing there.
- The UI is `public/js/assets.js → _ipv6LineHTML` / `_handlePrimaryAddressClick` (`.primary-ipv6-set` / `.primary-ipv6-unpin`).

---

## services/primaryAddressService.ts

**What it owns:** The operator-pinned PRIMARY ADDRESS (business rule 102) — `Asset.primaryAddressMac` / `primaryAddressIp` / `primaryAddressPinnedAt` / `primaryAddressPinnedBy` / `primaryAddressContestedAt`: one (MAC, IP) pair from the asset's `AssetAssociatedIp` rows that the asset is monitored on. The pure enforcement lives in `applyPrimaryAddressPin` (`utils/assetInvariants.ts`), executed inside the `enforceOperatorOverrides` guard in `src/db.ts`; this service sets / clears the pin and audits.

**Public API:** `pinPrimaryAddress({assetId, mac, ip, actor})`, `unpinPrimaryAddress({assetId, actor})` (business rule 103(b): clears the pin and moves `ipAddress` to the LISTED address — the asset's `AssetAssociatedIp` rows — with the highest `evidenceScore` (no operator weight; polling counts) via `bestListedAddress` (exported for the rule 102(b) release detach in `assetAddressService`), ties keeping the current address, then the lowest IP string; `ipSource` = that row's gate, else "discovery". Only an EMPTY list falls back to re-projecting from the `AssetSource` rows, where an asset no source has an opinion on keeps its address. The Event's details carry `chosenBy: "address-confidence" | "projection"` and `evidenceScore`), `releaseConfirmedPins(now?)` (business rule 103(a): releases every pin whose address's discovery confidence reaches 50 and beats every other address, considering only pins with no `primaryAddressContestedAt` inside `PIN_CONTEST_WINDOW_MS` (3 days, `utils/assetInvariants.ts`) — run by `jobs/releaseConfirmedPins.ts`; reads `addressConfidenceService.buildAddressConfidence`, keeps the address, conditional `updateMany`, `asset.primary_address.released` Event), `handlePrimaryAddressFollowed(assetId, fromIp, ip)` (best-effort audit, called fire-and-forget by the db.ts guard), `gateForPinnedAddress(ip, candidates)` (business rule 101(b): the gate whose IPAM network holds a pinned address — `pinPrimaryAddress` and the PUT route's typed address write it to `learnedLocation`; one read of the gate-owned subnets per operator pin), `CLEAR_PRIMARY_ADDRESS_PIN` (the data spread by routes that set another pin; nulls all five columns). Also `loadIntegrationTokenTarget(assetId)` — the `{ ipAddress, discoveredByIntegration.type }` the rule 111(c) guard judges a pin against (the guard reads the caller's permission, so it stays in the route; CQ-B062 slice 2).

**Cross-service deps:** `prisma`, `AppError`, `utils/mac.normalizeMacOrNull`, `utils/assetInvariants.PIN_CONTEST_WINDOW_MS`, `utils/assetProjection.projectAssetFromSources` (unpin's empty-list fallback only), `addressConfidenceService.buildAddressConfidence` (unpin's pick and the release sweep), `eventLogService.logEvent`, `ipOverrideService.resolvePendingIpOverrideConflicts`.

**Used by:** `api/routes/assets.ts` (`PUT` / `DELETE /assets/:id/primary-address`; `CLEAR_PRIMARY_ADDRESS_PIN` in `PUT /assets/:id` and `DELETE /assets/:id/macs/:mac`, which inlines the release inside its `$transaction`), `src/db.ts → fireIpOverrideFollowUp` (lazy import, `handlePrimaryAddressFollowed`), `assetAddressService.detachReleasedAddress` (`bestListedAddress`).

**Invariants:**
- Refuses with 409 Fortinet infra (`firewall` / `switch` / `access_point` with `fortinetTopology` — monitored on the management IP its own discovery owns) and a (mac, ip) pair absent from the asset's `AssetAssociatedIp` rows. The IP is matched in canonical form on both sides (an uppercase or differently-compressed IPv6 matches, 2026-11-16) and the pin stores the row's own spelling.
- Pinning writes `ipAddress` = the pinned IP with `ipSource="pinned"` and clears `ipOverride` / `ipBlankPinned` / `ipCleared`, closing pending ip-override conflicts. The three operator IP pins are mutually exclusive: `PUT /assets/:id` typing an IP, blanking it, or `ipRevertToDiscovered` each clear this pin.
- The guard reasserts the pin over any write staging `ipAddress` without touching the `primaryAddress*` columns, even when the card goes quiet. Only exception ("followed"): pinned IP unseen for `PIN_FOLLOW_STALE_MS` (24h) and the pinned MAC has exactly ONE address seen within 24h — the pin moves in the same write.
- `Asset.macAddress` (the identity MAC) is never moved by a pin.
- **No automatic path moves the asset onto a listed IPv6** (business rule 126 — the address list now carries each card's IPv6 beside its IPv4): `bestListedAddress` (the unpin re-projection) filters to IPv4; the db.ts follow guard filters the card's rows to the PINNED address's family before `applyPrimaryAddressPin`; `utils/addressConfidence.ts → pinReleaseVerdict` compares a pin only within its family. An operator's explicit pin of an IPv6 is allowed and then follows within IPv6.
- A pin discovery is still trying to move is never auto-released. The guard stamps `primaryAddressContestedAt` whenever a write staged a DIFFERENT address than the pin (not on a follow, not on a staged clear); `releaseConfirmedPins` filters on it in the `findMany` (null, or older than `PIN_CONTEST_WINDOW_MS`), and `pinPrimaryAddress` / `CLEAR_PRIMARY_ADDRESS_PIN` null it. Without the condition a release hands the address straight back to the choice the operator overrode (prod: a pin released on ARP evidence, and the next discovery put the asset back on the detected-device address). The window is longer than any sane discovery interval, so "no contest inside it" means discovery ran and agreed, not that it has not run.
- Events: `asset.primary_address.pinned`, `asset.primary_address.unpinned`, `asset.primary_address.followed`, `asset.primary_address.released`.

**When changing this:** the guard's extra read (`AssetAssociatedIp` for (asset, pinned mac)) happens only for a PINNED asset's IP-staging write, so the cost scales with pinned assets, not the fleet — keep it that way. Anything else that writes `ipAddress` as an operator action must spread `CLEAR_PRIMARY_ADDRESS_PIN` or the guard rewrites it back. Discovery Phase 11 re-projection skips `ipAddress` while pinned; a new projection writer needs the same skip.

---

## services/agentAddressService.ts

**What it owns:** Business rule 195 — the host's own Polaris agent deciding the asset's primary address. The pure decision is `utils/agentAddress.ts → confirmAgentAddress`; the ranking is the `polaris-agent` row of `utils/assetProjection.ts → IP_ADDRESS_RULES` (`confirmedIp`, `maxAgeMs` = `AGENT_ADDRESS_FRESH_MS`).

**Public API:** `confirmedAgentAddress(assetId, sourceIp, primaryIp)` (reads the asset's `agent-interface` `AssetAssociatedIp` rows; null without a source address), `applyAgentAddress(assetId, now?)` (re-projects and writes `ipAddress` + `ipSource: "polaris-agent"` only when the agent's answer won and differs; returns the new address or null), `loadAgentHeldAddressAssetIds(now?)` (asset ids with a fresh polaris-agent row carrying `confirmedIp`).

**Cross-service deps:** `prisma`, `eventLogService.logEvent`, `utils/agentAddress`, `utils/assetProjection.projectAssetFromSources`.

**Used by:** `api/routes/agents.ts` (`POST /agents/system-info`: `confirmedAgentAddress` before the AssetSource upsert, `applyAgentAddress` after the identity write-back), `discovery/discoveryEngine.ts → syncDhcpSubnets` (`loadAgentHeldAddressAssetIds` once per run onto the claim state; read by `discovery/dhcp/dhcpMacAssociation.ts`, `deviceInventory.ts`, `switchArpEnrichment.ts`).

**Invariants:**
- `applyAgentAddress` never writes an asset carrying `ipOverride`, `ipBlankPinned` or `primaryAddressIp` — the 5-minute push must not keep reopening an ip-override conflict; discovery's projection pass still casts that vote.
- It writes only when `provenance.ipAddress === "polaris-agent"`; any other winner is discovery's write on its own run.
- The source address is `req.ip || req.socket.remoteAddress` — the same expression the bearer middleware stamps `ManagedAgent.lastSeenIp` with, so `trust proxy` governs both. Behind a proxy without `trust proxy` it is loopback and nothing is confirmed (rule 101 decides, as before).
- Events: `asset.address.agent` (from / to).

**When changing this:** `loadAgentHeldAddressAssetIds` is one query per discovery run over polaris-agent rows (assetId + the small identity blob); keep it out of per-gate or per-asset loops. A new pathway that stages `ipAddress` for endpoints in `syncDhcpSubnets` must honour `claims.agentHeldAddress`, or the asset flaps between the gate's address and the agent's every run.

---
## services/addressConfidenceService.ts

**What it owns:** The ADDRESS CONFIDENCE score (business rule 103) — a 0–100 figure for each address on an asset, computed on read and never stored. This file gathers the evidence; the pure scoring (`EVIDENCE_KINDS` weight / half-life table, `scoreAddress`, bands, penalty factors, `pollingRunStart`, `pollingHoursFor`) is `utils/addressConfidence.ts`. Evidence per address: its `AssetAssociatedIp` row (interface / `agent-interface` (rule 103(e), 0.97) / detected-online / held reservation / held lease / ARP; a `manual` row = operator), the gates' own ARP tables (`AssetArpEntry` by `macAddress` ∈ the asset's MACs — its MAC rows, identity MAC and address-row MACs — seen within `ARP_EVIDENCE_WINDOW_MS`, 24 h: an `arp` piece, `device` = the gate's hostname, for ANY address ARP binds one of the asset's MACs to, whatever source names the address row), an active `dhcp_reservation` Reservation whose MAC is one of the asset's (configured always + held decaying from `lastSeenLeased`), every `AssetSource` kind that carries an address, through the `SOURCE_ADDRESS_KINDS` table (the same fields `utils/assetProjection.ts → IP_ADDRESS_RULES` projects from): `fortigate-firewall` / `fortiswitch` / `fortiap` mgmtIp → `controller`, `vcenter-vm` guestIp and `vcenter-host` resolvedIp → `vcenter`, the unraid / truenas / proxmox host, VM and container `ip` → `hypervisor`, `arc` ipAddresses → `arc`, `fortigate-endpoint` ipAddress → `endpoint-sighting`, `generic-api` ip → `generic-api` (before 2026-10-11 only the vcenter-vm / arc / generic-api rows were read, so every FortiAP — no interface table, kept off the address list by discovery — scored 0), the polling run (`Asset.ipConfirmedFor` / `ipConfirmedSince`), and the operator (pinned primary or `ipOverride`). Penalties: alive-elsewhere (primary down while a `device-inventory` row for another IP was seen within 1h), claimed-elsewhere (another network-present asset's `ipAddress` is this IP, seen more recently than this IP's best evidence) and arp-elsewhere (`ARP_ELSEWHERE_FACTOR` 0.5: the address rests on detected-online / endpoint-sighting evidence, has no ARP evidence, and a gate has the row's MAC at a different address within `ARP_CONTRADICT_WINDOW_MS`, 4 h — absence from ARP alone is never held against an address). Detected-online / endpoint-sighting evidence is re-kinded `detected-ambiguous` when ARP shows that MAC with more than one address within the same 4 h: the gate's row only says which of a card's addresses it last saw traffic from.

**Public API:** `buildAddressConfidence(assetIds, {now?, extraIps?})` → `AddressConfidenceMap` (assetId → Map<ip, ConfidenceResult>); `checkAddressConfidence(assetId, ip, {probe?})` → `AddressCheckResult` `{ip, evidenceScore, evidenceBand, score, band, parts, penalties, warn, warnBelow, probe: {answered, error} | null}` (400 invalid IP, 404 unknown asset); `confidenceToJson(map)`; `seedPollingRuns()` → rows updated, the ONE write here: a single SQL UPDATE that, for monitored, not-down assets with an `ipAddress`, no run yet (`ipConfirmedSince` null) and at least one successful `asset_monitor_samples` row in the last `POLLING_SEED_LOOKBACK_DAYS` (30), sets `ipConfirmedFor = ipAddress` and `ipConfirmedSince = GREATEST(oldest sample in the lookback, last failed sample in the lookback, AssetIpHistory.firstSeen for that IP)` — idempotent, never touches a row that has a run.

**Cross-service deps:** `prisma` (assets, asset_associated_ips, asset_mac_addresses, reservations, asset_sources, asset_arp_entries, managed_agents (`lastSeenIp` / `lastSeenAt` of a non-revoked bearer → an `agent-source` piece through `agentSourceCounts`, rule 103(e)) — read only; `seedPollingRuns` also reads asset_monitor_samples + asset_ip_history and writes assets.ipConfirmed*), `AppError`, `utils/cidr.isValidIpAddress`, `utils/icmpPing.pingHost` (the optional single echo), `utils/mac.normalizeMacOrNull`, `utils/assetInvariants.UNMONITORABLE_STATUSES`, `utils/addressConfidence`.

**Used by:** `api/routes/assets.ts` — `GET /assets/:id` (`addressConfidence: {[ip]: ConfidenceResult}`, full breakdown), the list enrichment behind `GET /assets` (compact `{score, band}` per address), `POST /assets/:id/address-check`; `primaryAddressService` (`unpinPrimaryAddress`'s pick, `releaseConfirmedPins`); `jobs/seedAddressPollingRuns.ts` (`seedPollingRuns`, one-shot at startup). The polling-run columns it reads are written by `monitoringService → recordProbeResult` (through `probePatchBuffer`) via `pollingRunStart`.

**Invariants:**
- **2026-11-14:** polling credit goes only to the current primary: `pollingHoursFor` returns 0 when `ipAddress` is given and differs from `ipConfirmedFor` (an agent-driven run never restarts, so the old address kept its credit after the primary moved).
- Read only and informational: apart from `seedPollingRuns` (which only fills an EMPTY polling run from history), nothing here writes, alerts, gates an automation or refuses a pin / `PUT`. The browser asks before applying a candidate below `CONFIDENCE_WARN_BELOW` (50); the server never blocks.
- Only the strongest piece of each evidence kind counts; `score` includes the operator kind, `evidenceScore` excludes it (the check endpoint judges a candidate on `evidenceScore`, so an operator's own pin cannot vouch for itself).
- Batched: one call for N assets is a fixed handful of queries regardless of N — never per asset or per address.
- Polling credit only while the run's `ipConfirmedFor` equals the current `ipAddress` and the asset is not down; agent-reported successes never start a run.
- Sustained freshness: while polling is answering on an address (a polling piece with hours > 0), none of that address's evidence is aged in `score` / `evidenceScore` and the result carries `sustained: true` (the hover breakdown prints "Polling is answering here, so this evidence is not aged"). `discoveryScore` keeps ordinary decay — it is what `releaseConfirmedPins` compares addresses on, and only the primary is ever polled.

**When changing this:** scale — the list page calls it for every row on the page, so a new evidence source must join the existing batched reads (one `IN` query), never a per-asset await. A new address-carrying `AssetSource` kind needs a `SOURCE_ADDRESS_KINDS` row here, or it is invisible to the score. A new evidence kind needs an `EVIDENCE_KINDS` row (weight + half-life + the `label` the hover breakdown in `public/js/assets.js → _confidenceBreakdownHTML` prints), a gather step here, and a unit case in `tests/unit/addressConfidence.test.ts`. Changing the bands or the warn line changes the chip colours and the warn-before-apply prompt together.

---

## services/assetTagListService.ts

**What it owns:** The Assets list's **Tags** column on the server side — the filter (the column's pick menu: `any_of` / `all_of` over EXACT names sent as a JSON array, plus `tagsUntagged=1`; and the older text ops `contains` / `not_contains` / `empty` / `is_not_empty`, matching any single tag by case-insensitive substring, still honoured for saved views written before the menu) and the sort (alphabetically-first tag, untagged rows last in both directions). `Asset.tags` is a `String[]`, and Prisma can neither substring-match inside a scalar list nor order by one; that gap is the reason this service exists.

**Public API:** `findAssetIdsByTagSubstring(term)` (one raw `EXISTS (… unnest(tags) … ILIKE …)` query, LIKE wildcards escaped); the pure `buildTagFilter(value, op, matchingIds, includeUntagged?)`, `parseTagPickValue(value)` + `TAG_PICK_MAX`, `tagFilterNeedsLookup(value, op)`, `tagSortKey(tags)`, `sortIdsByTags(rows, dir, favoriteIds?)`; `pageAssetIdsByTags(where, dir, offset, limit, favoriteIds?)`; `listAssetsWithTag(tag)` → `{ total, assets }` — EXACT match (`tags: { has }`), six-column select, hostname order, capped at `ASSETS_WITH_TAG_LIMIT`; `listAllAssetTags()` — every distinct tag, sorted, NOT filtered by `monitored` (GET /assets/tags, the assets-page filter autocomplete; tagAssignmentService.listAssetTags is the monitored-only builder list).

**Cross-service deps:** `prisma.$queryRaw` on `assets`; `prisma.asset.findMany` with `select: { id, tags }`.

**Used by:** `src/services/assetListService.ts → listAssetsPage` (GET /assets) — `resolveTagMatches` resolves the term's ids before `buildAssetListWhere` (the same pre-resolve shape as the discovered-hostname ids), and `sortBy=tags` takes the `pageAssetIdsByTags` branch instead of `buildAssetOrderBy`. `GET /assets/by-tag` → `listAssetsWithTag` (the tag registry chip's slide-in).

**Invariants:**
- `sortBy=tags` keeps the favorites-first contract: starred rows lead, each bucket sorted the same way.
- `not_contains` keeps untagged rows; a term matching nothing makes it a no-op rather than `notIn []`.
- A typed `%` / `_` is literal.
- `any_of` / `all_of` never throw on a bad `tags` value: anything but a JSON array of strings is no filter (`parseTagPickValue`); `tagsUntagged` widens `any_of` only — `all_of` ignores it, as a row cannot be untagged and carry every tag. Matching is exact and case-sensitive by design: the values come from `GET /assets/tags`.

**When changing this:** the Tags sort reads `id, tags` for EVERY row matching the active filters and sorts in memory, then fetches only the page's rows. At 2000 assets that is one narrow scan per page load (the same scan `GET /assets/tags` does); at 100 it is trivial. If fleets grow an order of magnitude past that, move the ordering into SQL (a raw ordered id query) rather than widening the select. The `contains` path's `id IN (…)` list is bounded by the number of tagged assets matching the term.

## services/assetListService.ts

**What it owns:** The assets list engine behind `GET /api/v1/assets`, moved out of `routes/assets/list.ts` (CQ-B062 slice 2): the query contract (`AssetListQuerySchema` — kept here, not beside the route, because `buildAssetListWhere` is typed by it), the sort whitelist (`ASSET_SORT_COLUMNS`) and operator-aware text columns, the where builder (`monitorClause`, the server / location filter, the IP Address column's `in_networks`, tag, discovered-hostname and Monitored Via pre-resolves), ordering, favorites-first two-bucket paging, the tags-sort path, and the per-row enrichment (`enrichAssetList`: monitoring methods, active-alert summary, management access, HA, address confidence, MACs, associated IPs). The route parses the query and adds the caller's per-row `canEdit` / `canQuarantine` / `canMaintain` flags (rule 141(e)), which need the request.

**Public API:** `AssetListQuerySchema`, `listAssetsPage(q, raw, actor)` → `{ enriched, total, limit, offset }`. Each row also carries `sources` (`[{ sourceKind, integrationName }]`, module-private `shapeListSources`) for the Sources column.

**Cross-service deps:** assetTagListService (tag filter + tags sort), discoveredHostnameService, subnetService (`buildIpContexts`), monitoringService (`resolveMonitorSettings`), fortinetManagementAccessService (`shapeManagementAccessForClient`), notificationService (`activeAlertSummaryByAsset`), addressConfidenceService, assetAddressService (`shapeAssociatedIps`, `ASSOCIATED_IP_SELECT`), utils/prismaTextFilter, utils/cidr, utils/macAddresses.

**Used by:** `src/api/routes/assets/list.ts → GET /assets` — the only caller.

**Invariants:**
- `orderBy` never takes a user string: only `ASSET_SORT_COLUMNS` keys reach Prisma; `tags` sorts in memory through `pageAssetIdsByTags`.
- `ASSET_SORT_COLUMNS` and `monitorClause`'s cases are the server half of the phone's sort sheet and status chips; `tests/unit/mobileAssetsSortFilter.test.ts` reads both from this file and fails on a key the server would 400.
- Enrichment is batched per page (one query per concern for the page's ids), never per row — this is the hot read at 2000+ assets.
- The Location (`_server`) filter's contains / not_contains term is pre-resolved by `resolveSourceMatches`: one `$queryRaw` over `asset_sources` (LEFT JOIN `integrations`) matching each `LOCATION_CONTRIBUTORS` observed key, the catalogue label, the raw `sourceKind` and the integration name, ILIKE with wildcards escaped; contains ORs the ids onto the `location`/`learnedLocation` match, not_contains excludes them. The cell shows only the priority winner; the filter searches every source regardless of rank (operator request 2026-11-23). A new contributor or observed key in `utils/assetSourceLocation.ts` is picked up automatically.
- Each row's `sources` (the Sources column, business rule 199) is the `sources` relation selected with the Sources tab's tie-break order and reduced by `utils/assetSourceOrder.orderAndCollapseSources` — the SAME helper `assetSourceService.listAssetSourcesForDisplay` uses, so the column never counts a row the tab collapses. Only kind + integration name ship. The column's filter, `sources=<csv>`, is `buildSourcesFilter` (relation `some` on `sourceKind`, any-of; `none` = no source row) — keep its option list (assets.html) equal to `_assetSourceLabels` (app.js); `assetSourcesCellDom.test.ts` holds them equal.
- The `monitoredVia` filter (the Monitored Via column's dropdown) is pre-resolved by `resolveMonitoredViaMatches`: one tight-select `findMany` of every monitored asset, reduced by the SAME `computeMonitoringMethods` the cell renders (any-of; a "Multiple" row matches each of its methods), then `id IN (…)` in the where. Only when the param is set. The column is `data-sf-nosort` — the summary is not a column the server can order by. Change the reducer and the filter moves with it; never filter on a second copy.

**When changing this:** a new list column → `ASSET_LIST_SELECT` (tight select; every column costs at 2000 rows), the sort whitelist if sortable, `ASSET_TEXT_COLUMNS` if text-filterable, and the browser's column spec; keep [server-side-list-tables](../cross-cutting/server-side-list-tables.md) current.

---

## services/assetBulkMonitorService.ts

**What it owns:** `POST /assets/bulk-monitor`'s write, moved out of `routes/assets/list.ts` (CQ-B062 slice 2). One `updateMany` over the selection with a uniform `monitored` / credential / cadence, after `clampMonitoredState`.

**Public API:** `bulkSetMonitored(body, credentialActor, actor)` → `{ updated, errors: [{ id, error }] }`; `BulkMonitorInput`.

**Cross-service deps:** credentialService (`assertCredentialAssignments`, existence only), monitorOverrideService (`recomputeMonitorOverrideForAssets`), credentialUseAuditService (`recordCredentialUse`, rule 112), eventLogService, utils/assetInvariants (`clampMonitoredState`, `statusAllowsMonitoring`).

**Used by:** `src/api/routes/assets/list.ts → POST /assets/bulk-monitor` — the only caller.

**Invariants:**
- One statement for the batch, never a per-row loop; `monitorOverride` is recomputed for the touched ids in one SQL UPDATE afterwards.
- A missing id or a status that cannot carry monitoring (rule 10) is reported per id and the rest still go through; an unknown credential id fails the whole call (400), since it applies to every row.
- The credential use is recorded only for assets that did not already carry it.

**When changing this:** keep `tests/unit/assetBulkMonitorService.test.ts` and `tests/integration/monitorableStatusClamp.test.ts` green.

---

## services/assetWriteService.ts

**What it owns:** Creating and updating an asset, moved out of `routes/assets/write.ts` (CQ-B062 slice 2): the body schemas (`CreateAssetSchema`, `UpdateAssetSchema`, `AssetAddressSchema`, `PollingMethodEnum` — here because the pipeline is typed by them), the create path, the PUT pipeline, and resetting a monitor-override pin. The route keeps only the checks that read the request — `assertTagChangeAllowed` (the Tags key) and `assertIpChangeMayRetargetIntegrationToken` (rule 111(c)) — and runs them in the original order between parse and the service call.

**Public API:** `CreateAssetSchema`, `UpdateAssetSchema`, `validateAssetCreate(input)` (quarantine-status guard + coordinate pair), `createAsset(input, actor, credentialActor)` → the asset + `ipConflict`, `loadAssetForUpdate(id)`, `updateAsset(id, existing, input, actor, credentialActor)` → the asset + `ipConflict`, `resetMonitorOverrideToIntegrationDefault(id, actor)`. Also the deletes: `bulkDeleteAssets(ids, actor)` → count (409 for the whole call when any id is quarantined; infra reservations released BEFORE the one `deleteMany`; `asset.bulk_deleted`) and `deleteAsset(id, actor)` (404 / 409; a switch's or AP's reservation released first; `azure:` registry resync only when the asset carried one; `asset.deleted`).

**Cross-service deps:** credentialService (`assertCredentialAssignments`), credentialUseAuditService (rule 112), duplicateIpConflictService (rule 40(i) write-time check), assetQuarantineService (`assertQuarantineStatusUntouched`), monitorOverrideService (`recomputeMonitorOverrideForAssets`, `getAddAsMonitoredFromConfig`), mapRegionService, tagAssignmentService, descriptionSyncService, ipOverrideService, agentHostPinService, pathCheckService (`dropDecommissionedPathCheckSources`, rule 85(g)), maintenanceScheduleService, reservationService, appMapDiscoveryService, primaryAddressService, eventLogService, utils/assetInvariants, utils/pollingCompatibility.

**Used by:** `src/api/routes/assets/write.ts` (POST /, PUT /:id, POST /:id/monitor-override/reset).

**Invariants:**
- `UpdateAssetSchema` is `CreateAssetSchema.partial()` with every field create DEFAULTS re-declared as plain `.optional()` (`assetType`, `status`). Zod 4 applies a `.default()` inside `.partial()`, so a defaulted field left inherited is re-sent on every PUT that omits it — that reset assets to type "other" / status "active" until 2026-11-12. A new defaulted create field gets the same line; `tests/unit/assetUpdateSchemaDefaults.test.ts` pins it.
- The PUT phases keep their order: validate (the only guard that queries is `assertCredentialAssignments`, last) → build the patch → one `asset.update` → side effects → credential record → the duplicate-ip re-check of BOTH ends of a moved address.
- The reset lives here and not in monitorOverrideService: db.ts imports that module, which must not import prisma back.
- Business rule 206: `updateAsset` first runs `applyServiceMapRequiresMonitor` (`utils/serviceMapPins.resolveServiceMapPins`) — un-monitoring a service un-maps it (folded into `input.mappedServices`, so the connection-row purge and the auto-rule pin bookkeeping see the unmap), and mapping a service the write leaves unmonitored is a 400. Processes (`monitoredProcesses` / `mappedProcesses`) are not covered.

**When changing this:** `tests/integration/assetPutContract.test.ts` pins the guards, pin / override semantics, status stamps and the unmap side effect; `tests/unit/assetWriteService.test.ts` the request-free pieces. A new PollingMethod also widens `PollingMethodEnum` here ([polling-method-resolver](../cross-cutting/polling-method-resolver.md)).
- Rule 157: `deleteAsset` and `bulkDeleteAssets` call `assetRemovalService.afterAssetsDeleted` after the delete; the bulk path also releases each asset's `dns_resolved` reservations first, because `deleteMany` runs no `src/db.ts` hook. A new delete path here must do both (`tests/unit/assetRemovalCoverage.test.ts`).

---

## services/assetLiveActionService.ts

**What it owns:** The asset details buttons that reach a device or start a run, moved out of `routes/assets/detail.ts` (CQ-B062 slice 2): Poll now (probe-now), the system-info Refresh, Discover now (rediscover) and the SNMP Walk tab, plus their shared gate `resolveIntegrationFilterBlock` (the originating integration's device filter — AD's own `ouPath`, a VM's / workload's own name — evaluated before any traffic leaves the box). The route keeps the Zod body, the gates and the request-bound inputs (the caller's `assets:write`, the credential-use actor).

**Public API:** `LiveActionResult` (`{ status, body }` — what probe-now / refresh / rediscover send, since each can answer 409 or 202), `pollAssetNow(id, actor)`, `refreshAssetSystemInfo(id, actor)`, `rediscoverAsset(id, actor)`, `snmpWalkAsset(id, { credentialId, oid, maxRows }, canWriteAssets, credentialActor, actor)`.

**Cross-service deps:** monitoringService (the probe / collectors / recorders, `runSdwanFor`, `snmpWalkRaw`), discovery/assetDiscoveryScope, discovery/discoveryEngine (`triggerDiscovery`), discoveryRunState, assetCredentialScopeService (rule 112(e)), credentialService, credentialUseAuditService (rule 112), eventLogService, utils/integrationFilter, utils/assetDialAddress, ipv6GateService.

**Used by:** `src/api/routes/assets/detail.ts` (POST /:id/probe-now, /:id/refresh-system-info, /:id/rediscover, /:id/snmp-walk).

**Invariants:**
- An asset outside its integration's filter is refused 409 with an `asset.refresh` / `asset.rediscover` warning Event before any probe, collector or run.
- Every operator-initiated action leaves an Event whatever the outcome; Refresh writes no monitor state (it cannot mark a device down or clear a miss).
- The SNMP walk at read level may use only a credential the asset already uses (rule 112(e)); the use is recorded (rule 112); a device failure is a 502.

**When changing this:** `tests/unit/assetLiveActionService.test.ts`; integration coverage in `currentStateRefresh`, `secretFollowsDestinationPhase10` and `writeScope`.

---

## services/assetLookupService.ts

**What it owns:** The asset lookups and imports, moved out of `routes/assets/lookups.ts` (CQ-B062 slice 2): the fleet PTR sweep and the per-asset PTR / forward (A/AAAA) lookup, the OUI vendor lookup (fleet and per asset), and the two imports — CSV serial + date (back-dates `createdAt`) and PDF invoice rows (create or update by serial). The route keeps the gates, the body checks, and the rule 111(c) retarget guard, which reads the caller's permission and is handed in as `assertRetarget`.

**Public API:** `RetargetGuard`, `bulkDnsLookup(actor)`, `assetDnsLookup(id, actor)`, `assetForwardLookup(id, actor, assertRetarget)`, `bulkOuiLookup(actor)`, `assetOuiLookup(id, actor)`, `importFirstSeenDates(rows, dryRun, actor)`, `importPdfAssets(rows, dryRun, actor, assertRetarget)`.

**Cross-service deps:** dnsService (`getConfiguredResolver`), ouiService, assetQuarantineService (`assertQuarantineStatusUntouched`), eventLogService (incl. `logEventsBatch`, `buildFirmwareChangedEvent`), utils/concurrency, utils/chunk, utils/assetInvariants, utils/mac.

**Used by:** `src/api/routes/assets/lookups.ts` (POST /dns-lookup, /:id/dns-lookup, /:id/forward-lookup, /oui-lookup, /:id/oui-lookup, /import, /import-pdf).

**Invariants:**
- Fleet scale: the PTR sweep looks up through a bounded pool (`DNS_SWEEP_LOOKUP_CONCURRENCY`) and writes in chunked transactions; the OUI sweep writes one statement per vendor; the CSV import resolves every serial in one read and writes chunked. None is a per-row await loop.
- A forward-lookup address and a PDF row's address are typed addresses by another route: the rule 111(c) guard runs before the write; a PDF row may not enter or leave quarantine by status.
- The CSV import only moves first-seen EARLIER; a dry run writes nothing.

**When changing this:** `tests/unit/assetLookupService.test.ts`, `tests/integration/assetsImportBackdate.test.ts`.

---

## services/assetSystemTabService.ts

**What it owns:** The asset details System-tab family's reads, moved out of `routes/assets/system.ts` (CQ-B062 slice 2): the System tab itself (latest telemetry, interfaces with tags / optics / alerts, storage, hardware sensors, reported + peer-inferred LLDP neighbours, wireless stations, physical entities, IPsec tunnels, AP radios, probe outages), the process list, the MAC table (VLAN fill, VLAN names, per-port configured VLANs) and the ARP table (ranges, retention, interface counts), each with its freshness pair, the service inventory, and the Fibre Channel tab's read sources (`getAssetFibreChannel`: `getFibreChannelForAsset` plus `readBy` — per switch its effective `interfacesPolling` + tier and system-info cadence, the vCenter integration's discovery interval or the agent's system-info cadence for a host's HBA rows — and `pollIntervalSec`, the shortest). The route keeps the gates and the query parsing.

**Public API:** `getAssetSystemInfo(id)`, `getAssetProcesses(id)`, `getAssetMacTable(id)`, `getAssetArpTable(id, range)`, `getAssetServices(id)`, `getAssetFibreChannel(id)` (+ `FcReadSource`).

**Cross-service deps:** sampleRetentionService (`getArpEntryRetentionDays`), monitoring/monitorSettings (`resolveCurrentStateIntervalSec`), vlanNameService, interfaceTagService, ipsecConnectionService, apRadioService, peerInferredLldpService, probeOutageService, notificationService (`activeAlertSummaryByAsset`), fibreChannelService (`getFcByInterface` — each interface's `fc`: an FC switch port's counters and logins, beside `AssetInterface.wwn`, rule 159a; `getFibreChannelForAsset` for the Fibre Channel tab), assetDetailReadService (`getEffectiveMonitorSettings` — one per FC switch the tab names, for its resolved method and tier), utils/sfpOptics.

**Used by:** `src/api/routes/assets/system.ts` (GET /:id/system-info, /:id/processes, /:id/mac-table, /:id/arp-table, /:id/services, /:id/fibre-channel).

**Invariants:**
- The ARP `current` view is the newest read only — rows within `ARP_CURRENT_TOLERANCE_MS` of the asset's max `lastSeen` — never every retained row; the "" interface sentinel leaves the API as null.
- The MAC table's `pollIntervalSec` takes no discovery fallback (only the system-info pass writes the FDB); the ARP table's does (discovery writes ARP too).

**When changing this:** `tests/unit/assetSystemTabService.test.ts`; integration `arpTable` and `currentStateRefresh`.

---

## services/assetTelemetryService.ts

**What it owns:** The asset details telemetry family's data, moved out of `routes/assets/telemetry.ts` (CQ-B062 slice 2): the Manufacturer widgets with their latest samples, interface history, the operator's interface comment (with Description Sync), the manual port-tag read a tag save is judged against, the SD-WAN Performance SLA links and rules, path-check traceroutes, MCLAG peers, virtualization (a VM's host, a host's guests, datastores), process / service logs, and the pinned-process log config (rule 107). The route keeps the gates, the query / body parsing and the request-bound inputs (the actor, the caller's Agent Deploy grant).

**Public API:** `ProcessLogConfigInput`, `getAssetCustomWidgets(id)` (its `pollingInfo` is the next one's answer), `getCustomWidgetPolling(id)` (`CustomWidgetPolling`: method, credential NAME, interval and its tier for the manufacturer-widget pass, resolved as `collectManufacturerWidgetSamples` does through the shared `monitoringService.pickWidgetSnmpCredential`; the badge on a table-with-history row's charts and the Manufacturer Profile tab's hint; change the collector's credential order and this follows, change anything else about how the pass picks its transport and this must be changed with it), `getInterfaceHistory(id, ifName, since, until, rangeLabel)`, `setInterfaceComment(id, ifName, trimmed, actor)`, `listManualInterfaceTags(id, ifName)`, `getPerfSlaLinks(id)`, `getSdwanRules(id)`, `getPathCheckTraceroutes(id, checkId, limit)`, `getMclagPeers(id)`, `getAssetVirtualization(id)`, `getProcessLogs(id, name, limit, since, onlyFlagged)`, `getServiceLogs(id, unit, limit, since, onlyFlagged)` (also answers `monitored` — whether the unit is in `monitoredServices` now, for the empty panel's wording), `requestServiceLogCollect(id, unit, now?)`, type `ServiceLogCollectResult`, `setProcessLogConfig(id, name, body, canDeployAgents, actor)`.

**Cross-service deps:** sampleQueryRouter, sampleHistoryService, descriptionSyncService (`syncDescriptionsOnSave`), manufacturerProfileService, utils/logPathGlob, eventLogService, agentCommandWake (`publishServiceLogCollect`), utils/version (`versionAtLeast`).

**Used by:** `src/api/routes/assets/telemetry.ts` (the custom-widgets, interface-history, interface comment / tags, perf-sla-links, sdwan-rules, path-check-traceroutes, mclag-peers, virtualization, process-logs, service-logs and process config routes).

**Invariants:**
- A CHANGED process log glob is shape-checked and needs Agent Deploy (`canDeployAgents`): the agent reads that path as a privileged user (rule 107). Resaving the current glob, or clearing it, needs neither.
- A manufacturer `table` widget is returned with `indexColumns` (its MIB's INDEX object names) and `indexParts` on each row of `latest.value`, decoded by `mibIndexService` — only when every row decodes, else `indexColumns: null` (rule 210). `latest` is a copy; the stored sample is untouched.
- An empty interface comment deletes the override and does not push to the device; a non-empty one upserts and asks Description Sync.
- `requestServiceLogCollect` nudges the host's agent only for a unit in `monitoredServices`, only for an agent ≥ `SERVICE_LOG_COLLECT_MIN_AGENT` (0.30.0), and at most once per asset per 5 s in this process; otherwise it answers `requested: false` with the reason (`not-monitored` / `no-agent` / `agent-too-old` / `cooldown`). `requested: true` means the NOTIFY went out, not that lines arrived.

**When changing this:** `tests/unit/assetTelemetryService.test.ts`, `tests/unit/logPathGlob.test.ts`.

---

## services/assetBulkTagService.ts

**What it owns:** The bulk tag edit behind the Assets bulk bar's **Tags** button — one tag set applied to many assets in one of three modes (`add` / `remove` / `replace`), and the list of managed namespaces a replace keeps.

**Public API:** `bulkEditAssetTags({ ids, mode, tags })` → `{ updated, unchanged, notFound, tags }`; the pure `computeBulkTags(mode, existing, tags)` and `normalizeBulkTags(tags)`; `REPLACE_PRESERVED_PREFIXES`; `BulkTagMode`. `normalizeBulkTags` drops Arc-owned `azure:` tags and replace keeps them (`isAzureTag`), so no bulk mode can add or remove one.

**Cross-service deps:** `mapRegionService.assertAddedRegionTagsNameARegion` (the PUT's `region:` guard, asked once per batch); `utils/chunk.ts → chunkArray`; `prisma.asset` (`select: { id, tags }` read, per-row `update` in 50-row `$transaction`s).

**Used by:** `src/api/routes/assets/list.ts → POST /assets/bulk-tags` — the only caller; writes the `asset.bulk_tags` Event.

**Invariants:**
- Replace never strips `region:`, `prev-entra:` or `prev-ad:` tags (case-insensitive prefix). Remove does strip one the caller names.
- Add / remove with an empty tag list is a 400; replace with an empty list is legal (clears everything but the preserved namespaces).
- Only rows whose tag array changes are written — a repeat call is silent.
- Writes go through the extended client (not `updateMany` / raw SQL), so db.ts's asset-source shadow write fires on every changed row.

**When changing this:** a new managed tag prefix (see [asset-tag-mutators](../cross-cutting/asset-tag-mutators.md)) decides whether a bulk replace may strip it — add it to `REPLACE_PRESERVED_PREFIXES` and to the modal hint in `openBulkTagsModal` if not. Scale: one `findMany` over the selection and ≤ N/50 transactions; at 2000 selected that is 40 transactions of 50 single-row updates.

---

## services/tagRenameCarryService.ts

**What it owns:** Business rule 169 — carrying a renamed tag's new name into everything that SELECTS by the name (the registry service itself rewrites what CARRIES it).

**Public API:** `carryTagRename(from, to)` → `TagRenameCarry` counts per holder; `rewriteTagRefs(node, from, to)` (pure; same reference back when nothing matched); `summarizeTagCarry(counts)`.

**Cross-service deps:** `prisma` (`User`, `GroupMapping`, `NotificationRule`, `AlertGroup`, `QuietTimeSchedule`, `PathCheck`, `Tag`, `Contact`); `appMapDiscoveryService` (`getConfig` / `saveConfig`); `utils/jsonEqual`.

Also `carryRegionRename(from, to)` / `rewriteRegionRefs` (rule 169(a)): the `region:<name>` tag in conditions and `ifTag`, the bare name in `recipientRegions`; both renames share `carryFilterHolders`.

**Used by:** `tagRegistryService.updateTag` — on a rename only, after its own rewrites; `src/api/routes/mapRegions.ts` (the region rename, beside `renameRegionInPrincipalScopes`).

**Invariants:**
- **Three shapes, wherever they sit:** `{ field: "tag", value }`, `recipientTags: string[]`, `dimensionFilter.ifTag` ("|" list). Whole-name, case-insensitive — the readers' own comparison.
- Only rows that name the tag are written; an untouched row keeps its `updatedAt`.
- Post-commit and best-effort per holder: a failure is logged, never thrown — the rename already happened.
- A delete does not call this (the string stays on hand-tagged devices).

**When changing this:**
- A new table or Setting that stores a device filter or recipient lists is added to `carryFilterHolders` (both renames then cover it); a new tag-SCOPE list goes in `carryTagRename`. Add a row to the integration test.
- A new SHAPE that stores a tag name (a fourth) is added to `rewriteTagRefs`, with a unit case.
- A new condition FIELD whose value is a tag name must be handled beside `field === "tag"`.

## services/tagRegistryService.ts

**What it owns:** The tag registry (`Tag` rows) and the `tagSettings` Setting, extracted from `src/api/routes/tags.ts` (CQ-B044, 2026-11-06). Create / rename / recolour / move / re-filter / delete a tag, with every guard and audit Event that used to live in the route.

**Public API:** `listTagRegistry`, `createTag(body, actor)`, `updateTag(id, body, actor)`, `deleteTag(id, actor)`, `getTagSettings`, `updateTagSettings(enforce, actor)`.

**Cross-service deps:** tagAssignmentService (`normalizeTagCondition`, `normalizeCriteria`, `reconcileTag`, `tagIsManaged`, `stripTagAssignments`, `tagFilterView`), mapRegionService (`REGION_TAG_CATEGORY`), notificationTypes (`scopeConditionStats`), `utils/tagNormalize.ts`, eventLogService.

**Used by:** `src/api/routes/tags.ts` (mounted at /server-settings/tags, gated on the `tags` key).

**Invariants:**
- `region:` names (any category, case-insensitive) and the Map Regions category belong to the Device Map; `azure:` names belong to the Arc sync and a mirrored row is read-only; a built-in Priority tag keeps its name, category and colour (rule 136) and cannot be deleted.
- A rename rewrites the string across `ip_blocks`, `subnets`, `assets`, `asset_interface_tags` (rule 133) and `network_tag_assignments` (rule 137); the last two drop the old row where the new name already exists on the same key.
- A filter change or rename re-runs `reconcileTag` best-effort; the periodic job is the safety net.

**When changing this:** a new guard belongs here, not in the route; keep the 409 messages — the registry UI shows them verbatim.

## services/tagAssignmentService.ts

**What it owns:** Filter-based tag auto-assignment ("managed sync"). Both device-filter contracts on `Tag` — the CURRENT `assetCondition` condition tree (the automations / address-book shape) and the LEGACY flat `criteria` blob it superseded — the asset-matching engines behind each, and the diff-based reconcile that keeps every filter-bearing tag synced onto matching assets via the `TagAutoAssignment` provenance table. **Since 2026-10-26 also the `auto` rows of `AssetInterfaceTag` (business rule 133):** a tag whose filter asserts a native VLAN (`positiveNativeVlans`) is applied to the matched devices' PORTS on that VLAN, with `tagId` as provenance — every reconciler runs this port half beside the device half (`expectedTaggedPorts` → `applyPortDelta`; `reconcilePortTagsForAsset` on the per-asset path). Never writes block/subnet tags.

**Public API:** Filter shape — `TagFilter` / `TagFilterView` types, `tagFilterOf` (the ONE normalizer every reader goes through), `tagIsManaged`, `normalizeTagCondition` (validate a POSTED tree), `tagFilterView` (the editor projection), `resolveTagFilterAssetIds`. Legacy shape — `TagCriteria` / `CriteriaRule` types, `normalizeCriteria`, `buildPrefilterWhere`, `assetMatchesCriteria` (pure predicate, test-only convenience), `resolveMatchingAssetIds`. Reconcile + preview — `reconcileTag`, `reconcileAllTags`, `reconcileTagsForAsset` (each returns `portsAdded` / `portsRemoved` too), `previewTagFilter` (+ `portCount`), `countTaggedPorts`, `stripTagAssignments` (also deletes the tag's auto port rows). Azure registry — `syncAzureTagRegistry()` → `{ added, removed }`: mints a "Azure Tags" `Tag` row for every `azure:` name some asset carries and deletes every `azure:` row none does (one DISTINCT unnest over `assets`; never throws). Moved here from `discoveryEngine` 2026-10-16 so the job and the asset-delete routes can call it without importing the engine. Also `listAssetTags` (the `tag` value list behind either device-filter builder) and `listTagCatalog` (the REGISTRY as a picker needs it — id/name/category/colour + the `enforce` flag).

**Cross-service deps:** `mapRegionService.randomTagColor` + `utils/tagNormalize.ts` (`AZURE_TAG_PREFIX` / `AZURE_TAG_CATEGORY`) for `syncAzureTagRegistry`; `deviceFilterConditionSchema` / `evaluateScopeCondition` / `scopeConditionStats` / `conditionFields` / `conditionNeedsInterfaces` from `notificationTypes/scopeConditions.ts` (the tree contract + evaluator); `resolveDeviceFilterAssetIds` / `deviceFilterSelect` from `deviceFilterService.ts` (fleet-wide tree resolution); `criteriaToCondition` from `utils/criteriaToCondition.ts` (the fold-forward); `compileWildcard` from `autoMonitorInterfacesService.ts` (pattern compile); `isValidCidr` / `isValidIpAddress` from `utils/cidr.ts`; `isKnownAssetType` / `normalizeAssetTypeName` from `utils/assetTypes.ts`; `prisma.asset` (tags[] read-modify-write), `prisma.tag` (criteria read), `prisma.tagAutoAssignment` (provenance), one raw inet `>>=` query for subnet membership; `scopeRelationIndex.decorateSubnetNameHits` (`reconcileTagsForAsset` stamps the `subnet` "is in subnet named" leaves onto the one asset before evaluating — an undecorated row reads "in no such subnet").

**Used by:**
- `src/api/routes/tags.ts` (the registry, moved out of serverSettings.ts 2026-11-03; key `tags`) — `normalizeTagCondition` + `normalizeCriteria` (validate on POST/PUT via the local `readPostedTagFilter`), `tagFilterView` (decorates `GET /tags` so the editor can open a legacy tag in the builder), `tagIsManaged` (whether DELETE has provenance to strip), `reconcileTag` (inline after create/edit), `stripTagAssignments` (on delete), `previewTagFilter` (`POST /server-settings/tags/preview-criteria`), plus `listAssetTags` for `GET /server-settings/tags/filter-schema`.
- `src/services/contactService.ts` — `normalizeCriteria` / `assetMatchesCriteria` / `resolveMatchingAssetIds` / `cidrsContainingIp` / `collectCidrs` / `SINGLE_ASSET_CANDIDATE_SELECT` for contacts still on the legacy blob, and `listAssetTags` for the address book's filter schema.
- `src/services/discovery/discoveryEngine.ts` Phase 13.65 — `reconcileAllTags()` at end of FMG/FortiGate discovery.
- `src/api/routes/assets.ts` POST/PUT — `reconcileTagsForAsset(id)` (best-effort) on create + on update when a criteria-relevant field changed.
- `src/jobs/reconcileTagAssignments.ts` — 6h safety-net tick calls `reconcileAllTags()`, then `syncAzureTagRegistry()` (Event `tag.azure_pruned` when it removed any).
- `syncAzureTagRegistry()` callers — `discoveryEngine` (end of every Azure Arc run), `routes/assets.ts` (`DELETE /assets/:id` when the asset carried an `azure:` tag, and the bulk `DELETE /assets`; fire-and-forget), and the job above. It is the ONLY remover of an `azure:` registry row: `serverSettings.ts → assertNotMirroredAzureRow` refuses every PUT and DELETE of one.
- `src/api/router.ts` — `listTagCatalog` behind `GET /server-settings/tags/catalog`, declared ABOVE the blanket `serverSettingsSystem:read` mount so it is auth-only. That route exists because the shared tag picker (`tagFieldHTML` in `public/js/app-tags.js`) is rendered by every form that can tag something — asset edit, blocks, subnets, the IPAM block panel — and none of those roles hold `serverSettingsSystem`: every non-admin built-in is seeded `none`, so the picker's read of `GET /tags` + `/tags/settings` 403'd and `_ensureTagCache`'s swallowed failure made it render "No tags defined yet" at an install with a full registry. `public/js/users.js` `loadTagList` reads the same route (it used to skip the read entirely for a user administrator without the grant).

**Invariants:**
- **The prefilter is a strict SUPERSET of the predicate.** `buildPrefilterWhere` may only ever loosen: exact→insensitive-equals, contains→insensitive-contains, pattern→`startsWith(literalPrefix)` ONLY when every value in the rule has a prefix (else the rule contributes no DB clause); subnet rules are always predicate-only. Never tighten — a candidate dropped by the prefilter is silently never matched.
- **The flat shape's relation fields are `integration`, `source` and `fortigate`.** `integration` and `source` are exact-only; `source` takes `AssetSource.sourceKind` slugs (validated by `SOURCE_KIND_RE`, lowercased) and is what the Maintenance editor's Source rule writes. Both are full predicates in `buildPrefilterWhere` (`sources: { some: … }`), and either one makes `buildCandidateSelect` load `sources { integrationId, sourceKind }`. Both are UNCONVERTIBLE to the condition tree (`utils/criteriaToCondition.ts`), so a legacy contact carrying one keeps its flat blob.
- **Managed sync touches only engine-owned copies.** A tag is removed from an asset only when a `TagAutoAssignment` row exists for that (tag, asset). A hand-applied copy of the same tag name on a non-matching asset (no provenance) is preserved forever. This is the manual-vs-auto collision defense — keep the provenance check on every remove path.
- **Decommissioned assets are ineligible unless the filter mentions `status`** — on BOTH paths. Implicit in `buildPrefilterWhere` for the flat shape; stated explicitly for the tree in `tagEligibilityWhere` (fleet) / `tagAssetIsEligible` (single asset), ANDed OUTSIDE the tree so it stays sound under `or` / `none` / `notAll` groups. The shape cutover would otherwise have quietly begun auto-tagging retired inventory.
- **An EMPTY condition tree is NO filter, never "all devices."** `and([])` is true for every asset by boolean identity — which is exactly what `Contact` means by it, as the stored form of an explicit All-devices checkbox. A tag has no such control (just an Auto-assign toggle), so an empty tree could only arrive from a half-built form and honoring it would tag the whole fleet on save. `normalizeTagCondition` collapses it to null, and the browser posts an explicit `assetCondition: null` rather than the empty tree.
- **Exactly ONE filter shape is live per row.** A write of either column clears the other, so a row can never carry two answers to "which devices?". Readers must go through `tagFilterOf` and never branch on a column directly.
- **A stored tree that no longer validates drops to null, it does not throw** — one bad row must not 500 the tag list or wedge the reconcile job.
- Subnet membership goes through the family-aware inet query (`cidrContainmentMap`), NOT the v4-only `Netmask`/`ipInCidr` path — IPv6 CIDRs must work.
- Neither column set (`tagIsManaged` false — an ordinary manual tag) makes the tag invisible to the engine: it is never added or removed.
- **The "Map Regions" category is locked to the Device Map**, enforced in `serverSettings.ts` (`assertNotRegionCategory` + the filter check in `readPostedTagFilter`), not here: creating a tag in it is refused, MOVING one in is refused (the same act), and a tag in it may not carry an auto-assign filter — `RegionTagAssignment` already manages those tag NAMES, and `TagAutoAssignment` on the same name would be a second reconciler stripping the first's work every cycle.
- Reconcile writes are idempotent + batched (chunks of 50 in `$transaction`); skip when the tags array doesn't change. Scale-checked: fleet passes are bounded to (#managed tags) prefilter queries; per-asset path is O(#managed tags) + one inet round-trip.
- **Port tags (business rule 133) follow the device collision defense one level down.** `applyPortDelta` adds only to a port where NO `AssetInterfaceTag` row of the tag's name sits (a manual row occupies it) and removes only `auto` rows carrying its own `tagId`. The fleet pass reads ports BY VLAN (`nativeVlan IN (…)`), never by a 2000-id asset IN list; the per-asset path reads nothing when no managed tag tags ports and the asset holds no auto row. `reconcileAllTags` ends with a sweep of auto rows whose `tagId` is no longer a managed tag. Only VLANs the tree asserts PRESENT tag ports — `positiveNativeVlans` flips under `none` / `notAll`.

- `previewTagFilter`'s `sample` names devices; `POST /server-settings/tags/preview-criteria` blanks it (`sampleHidden: true`) for callers without `assets:read` (rule 114(l)). Counts and the diff stay.

- **`reconcileAllTags` shares its reads** (efficiency audit group 3): every tree-shaped tag is resolved through `deviceFilterService.resolveDeviceFilterAssetIdsMany` (one fleet read, eligibility = `tagAssetIsEligible`) and provenance is read once; `reconcileTag(tagId, precomputed)` takes the sets. A tag whose filter changed since the shared read (`conditionKey` mismatch) is resolved afresh; the legacy criteria shape keeps its prefiltered `resolveMatchingAssetIds`; a failed shared read falls back to the per-tag path. tests/integration/tagAssignment.test.ts pins the shared pass to the per-tag result.

**When changing this:**
- Adding a field to the CURRENT (tree) vocabulary is a change to `DEVICE_FILTER_FIELD_OPS` in `notificationTypes/scopeConditions.ts`, not here — see that service's entry; the tag surface picks it up for free through `GET /server-settings/tags/filter-schema`. Remember the asset-write hook's field list in `assets.ts`, which decides when a PUT re-runs `reconcileTagsForAsset`.
- Adding a field to the LEGACY (flat) vocabulary: don't. It exists only to keep un-migrated rows matching. If you must, extend `STRING_FIELDS`/`ENUM_FIELDS` (+ domain validation), add the column to `CANDIDATE_SELECT`, keep `buildPrefilterWhere` a superset, AND teach `utils/criteriaToCondition.ts` to fold it — an unfoldable field pins every row carrying it on the legacy predicate forever.
- Relation-backed fields (`RELATION_FIELDS` = `integration`, `fortigate` — added for the maintenance asset filter, which moved to the shared condition tree on 2026-12-16; a legacy schedule criteria naming `integration` is now the only maintenance caller) match discovery provenance, not Asset columns: `integration` (exact-only Integration ids) = `discoveredByIntegrationId` OR any `AssetSource.integrationId`; `fortigate` (string ops) = `learnedLocation` OR any `AssetFortigateSighting.fortigateDevice`. Their relations are loaded only when referenced (`buildCandidateSelect`); their prefilter must OR across BOTH surfaces (narrowing on one would drop predicate matches from the other). They're deliberately NOT in the assets.ts write-hook field list — operator PUTs can't change provenance; the periodic reconcile covers discovery-side drift. The maintenance builder surfaces them; the Tags UI doesn't yet.
- The browser no longer parses either shape by hand: `public/js/server-settings-identification.js` renders the tag filter through the shared `PolarisConditionBuilder` (`_tagFilterSectionHTML` / `_collectTagFilter` / `_wireTagFilterBuilder`), so there is nothing to keep in sync beyond the vocabulary the schema route serves. `server-settings.html` must keep loading `/js/condition-builder.js`.
- **The editor omits BOTH shape keys to mean "leave the filter alone."** A tag whose legacy blob can't be folded (`assetFilterUnconvertible` non-empty) renders the toggle ON with an empty builder and a warning; saving without building anything must not post `assetCondition: null`, which would clear a live filter the operator was only warned about. `_collectTagFilter(builder, stuck)` is where that lives.
- Criteria tags are normal registry tags, fully editable in the manual tag picker. (`region:` tags are too, since 2026-08 — the picker's protected-prefix machinery is gone; provenance is what protects hand-edits now, for both engines.)
- **`listTagCatalog` must stay LEAN, and its route must stay above the mount.** A `Tag` row also carries `assetCondition` / `criteria` — the auto-assignment device filter, which is registry-management detail and belongs behind the `serverSettingsSystem` gate. What a picker needs (name, category, colour) is what every asset, block and subnet row already shows anyone with read on that page, which is what makes the auth-only gate right. If you add a column to the projection, ask which of those two it is. And if you ever need the catalogue at a THIRD surface, read this route rather than adding a fourth workaround — `GET /automations/scope-options`' `tagCatalog` field and `GET /server-settings/tags/filter-schema`' `tags` already exist because this route didn't.
- See cross-cutting **Asset.tags** for the full writer list (this service is now one of them).
- `reconcileAllTags` and `reconcileTagsForAsset` END with `networkTagInheritanceService.reconcileNetworkTags` (fleet / that asset), after the filter tags, so a tag a filter now owns on a switch is seen as owned; the summary carries `networkAdded` / `networkRemoved` / `networkPortsAdded` / `networkPortsRemoved`. A failure there is logged, never thrown. The orphan sweep deletes `auto` rows only — never `network` ones; keep it that way.

---

## services/networkTagInheritanceService.ts

**What it owns:** Network tags inherited by FortiSwitches and their ports (business rule 137). A tag on a non-`deprecated` network that has a `vlan` and a gate stamp (`Subnet.fortigateSerial` / `fortigateDevice`) lands on every port of that gate's switches that carries the VLAN natively or tagged (never a `trunksAllVlans` port) as an `AssetInterfaceTag` row with source `network`, and on the switch in `Asset.tags` with `NetworkTagAssignment` provenance. Every tag except `region:` / `azure:` and `NETWORK_SYSTEM_TAGS` (`dhcp-discovered`, `fortimanager`, `fortigate`).

**Public API:** `reconcileNetworkTags({ assetId? })` → `{ assetsAdded, assetsRemoved, portsAdded, portsRemoved }` (fleet, or one switch); `scheduleNetworkTagReconcile(actor?)` (fire-and-forget, coalesced, Event `tag.network_inherited` when anything moved); pure `planNetworkTagInheritance(input)`, `portCarriesVlan`, `isInheritableNetworkTag`, `NETWORK_SYSTEM_TAGS`.

**Matching key:** gate asset id + the network's `fortigateVlanParent` (case-insensitive) = the switch's `fortinetTopology.uplinkInterface` + VLAN number. A network with no parent yet hands nothing down; a switch with no `uplinkInterface` inherits nothing.

**Cross-service deps:** `utils/fortinetParentKey.ts` (`buildInfraParentIndex`, `resolveInfraParentAsset` for the network's gate, `controllerGateIdOf` for the switch's) — never a string compare of `fortigateDevice` against a hostname; `utils/tagNormalize.ts` (`REGION_TAG_PREFIX`, `isAzureTag`); `prisma.subnet` (read), `prisma.asset` (firewalls + switches read, `tags` read-modify-write), `prisma.assetInterface` (ports by VLAN), `prisma.assetInterfaceTag`, `prisma.networkTagAssignment`, `prisma.tag` + `prisma.tagAutoAssignment` (filter ownership on remove); `eventLogService.logEvent`.

**Used by:** `tagAssignmentService` (`reconcileAllTags` → discovery end + the 6 h `reconcileTagAssignments` tick; `reconcileTagsForAsset` → asset writes and `interfaceInventoryService`'s `portVlanSignature` edge trigger); `subnetService` (`scheduleNetworkTagReconcile` from `updateSubnet` when tags / VLAN / status changed or `convertToManual`, and from `deleteSubnet`). `routes/serverSettings.ts` tag rename rewrites `network_tag_assignments.tag`.

**Invariants:**
- **Owns only what it wrote.** A port where any row of the tag name sits is occupied; only `network` rows are ever removed. A switch tag with no provenance row is someone else's and is never claimed; one of ours missing from `Asset.tags` was removed by hand and is not put back; ours ending keeps the tag when a `TagAutoAssignment` row for the same name on that switch exists.
- **Never `auto`.** `tagAssignmentService.reconcileAllTags` sweeps every `auto` row whose `tagId` is not a managed Tag; a network row has no Tag behind it.
- **The match is per gate.** VLAN ids repeat across sites; a network hands down only to switches whose controller resolves to the SAME gate asset.
- Scale: one pass reads the gated networks with tags, every firewall and switch (5 columns), and the ports BY VLAN (`nativeVlan IN … OR taggedVlans && …`, `trunksAllVlans = false`), never an IN of every switch; writes chunked at 50; a steady state writes nothing. Network edits coalesce into at most one rerun.

**When changing this:** a new network source that knows its device must stamp the same gate fields (or this needs a second resolution path); a new system marker stamped on networks must join `NETWORK_SYSTEM_TAGS`; a new reader of port tags should decide whether `network` rows count (the automation engine counts all sources).

---

## services/interfaceTagService.ts

**What it owns:** Tags on individual interfaces (business rule 133) — the READ that decorates the Interfaces table and interface slide-over, and the operator's WRITE of the hand-applied set on one port. Storage is `AssetInterfaceTag` (keyed by ifName, not by the delete-replaced `AssetInterface` row). It writes only `source: "manual"` rows; the `auto` rows are `tagAssignmentService`'s and the `network` rows `networkTagInheritanceService`'s (rule 137) — a manual save naming either converts that row, and the read reports which engine applied an auto tag as `via`.

**Public API:** `listInterfaceTags(assetId)` → `Map<ifName, InterfaceTagView[]>` (`{ name, color, auto, via? }`, manual first, registry colour joined in one read); `setInterfaceTags(assetId, ifName, tags, actor)` → the port's full list afterwards; `normalizeInterfaceTags(input)` (pure: `normalizeTags` + refuses `region:` / `azure:`); type `InterfaceTagView`.

**Cross-service deps:** `prisma.assetInterfaceTag` / `prisma.assetInterface` / `prisma.asset` / `prisma.tag`; `utils/tagNormalize.ts` (`normalizeTags`, `isAzureTag`, `REGION_TAG_PREFIX`); `eventLogService.logEvent`.

**Used by:** `src/api/routes/assets.ts` → `GET /assets/:id/system-info` (`listInterfaceTags` → `interfaces[].tags`) and `PUT /assets/:id/interfaces/:ifName/tags` (`setInterfaceTags`). The table it writes is also READ by the automation engine (`notificationEngine.loadInterfaceTagFilter`, rule 133(g)) — a manual save changes which ports an `ifTag`-filtered automation reads on its next tick, and a port that loses the tag has its open alert cleared.

**Invariants:**
- **A manual save replaces the MANUAL set only.** Auto rows are left alone unless the operator names their tag, which converts the row to `manual` (`tagId` null) so it survives the filter. Diffed, not delete-all-then-insert.
- 404 only for a port that is neither in the inventory nor already tagged — a port absent from the last scrape keeps (and may edit) its tags; that is the point of keying by name.
- `region:` / `azure:` are refused (400): both namespaces tag DEVICES and are owned by other reconcilers.
- One `asset.interface.tags_updated` Event per save that changed anything.

**When changing this:** a new writer of `AssetInterfaceTag` must pick a `source` and respect the other writer's rows (see `tagAssignmentService` → port tags). A registry rename / delete in `routes/serverSettings.ts` must keep rewriting / stripping this table.

---

## services/assetIpHistoryService.ts

**What it owns:** Asset IP history reads, Settings-backed retention policy, pruning sweep, and the batch writer for *associated* interface IPs (`recordIpHistoryEntries`). The primary-IP rows are still written by the Prisma query extension in `src/db.ts` (`recordIpHistory`).

**Public API:** `getIpHistory(), recordIpHistoryEntries(), prepareIpHistoryEntries(), pruneOldHistory(), getHistorySettings(), updateHistorySettings(), releasedAddressesOf(), pickReleasedAddresses()`

**Cross-service deps:** None. (`recordIpHistoryEntries` is called by `monitoringService.recordSystemInfoResult`.)

**Used by:** `src/api/routes/assets.ts — fetch IP history for asset detail modal`, `src/api/routes/assets.ts — prune endpoint (manual trigger)`, `src/services/monitoringService.ts — recordIpHistoryEntries() after the asset_associated_ips persist`, `src/services/reservationService.ts — releasedAddressesOf() to resolve a decommissioned asset's address (releaseInfraReservationsForAssets, reconcileOrphanedInfraReservations)`

**Invariants:**
- History has two writers: (1) the `src/db.ts` Prisma extension on every Asset write that touches the primary `ipAddress`; (2) `recordIpHistoryEntries()`, called from the systemInfo scrape persist with the asset's interface IPs (incl. public WAN / secondary addresses). The batch writer **skips the asset's primary `ipAddress`** (already owned by writer 1) so the two never flip `source` back and forth and churn `firstSeen`.
- `recordIpHistoryEntries()` is best-effort (swallows DB errors) and fire-and-forget — it must never block or fail the scrape. Single multi-row `INSERT … ON CONFLICT` per call (one round-trip regardless of interface count — scale-safe at thousands of assets). `prepareIpHistoryEntries()` is the pure (testable) dedupe/skip-primary half.
- Retention is Setting-backed (`retentionDays`, default 0 = keep forever); `getIpHistory()` filters on read, stored rows never auto-delete unless `pruneOldHistory()` is called.
- `pruneOldHistory()` is a manual operation (not yet hooked to a background job); operator triggers via Server Settings → Maintenance → Prune old IP history.
- Setting persists across app restarts; read-time filtering is applied client-side by `getIpHistory()` calls.

- `releasedAddressesOf(assetIds)` answers "which address did this asset hold when it was decommissioned" — rule 40(k) clears `ipAddress` on that very write, so code acting after it cannot read the row. Newest `asset.ip_released` Event's `details.previousIpAddress` per asset, else the asset's most recently seen history row (an install whose event retention level drops info Events writes no such Event); two reads per 1000 ids. `pickReleasedAddresses` is its pure half. agentHostPinService's single-asset `releasedAddressOf` (rule 123(g)) reads the Event only.
- `refreshIpHistoryLastSeen(rows)` is db.ts `recordIpHistory`'s upsert for many (asset, ip, source) rows per statement (chunks of 1000, joined to `assets` so a deleted asset is skipped). It exists for the discovery writes that no longer stage an unchanged IP (utils/assetWritePrune.ts): their history must still advance. Keep its ON CONFLICT clause identical to `recordIpHistory`'s and `recordIpHistoryEntries`' — three writers, one semantics.

**When changing this:**
- If adding background prune job (jobs/pruneIpHistory.ts), ensure it respects the Setting key "assetIpHistorySettings".
- Verify Prisma extension in `src/db.ts` still writes `AssetIpHistory` on Asset.ipAddress changes.
- Check assets.html History tab UI for retentionDays Setting control + prune button.
- Ensure Prisma schema AssetIpHistory._unique_ constraint on (assetId, ip) handles re-sight updates (lastSeen bump).

---

## services/assetRemovalService.ts

**What it owns:** Business rule 157 — everything that names an asset WITHOUT a foreign key, at the moment the asset row goes. Two post-commit entry points: `afterAssetsDeleted(ids)` (prune / purge) and `afterAssetMerged(fromId, toId)` (re-point the operator's intent to the survivor, then purge what is left of the absorbed id).

**Public API:** `afterAssetsDeleted(ids)`, `afterAssetMerged(fromId, toId)` (both resolve with `AssetReferenceCounts`, or `null` after logging a failure — never throw); pure helpers `repointIdList`, `pruneIdList`, `pruneMayWiden`.

**Cross-service deps:** `appMapDiscoveryService.getConfig` / `saveConfig` (the Application Map rules live in a Setting); `prisma` for `PathCheck`, `Contact`, `MaintenanceSchedule`, `NotificationRule`, `LogFlagRule`, `AssetProcessConfig`, `AssetProcess`, `AssetService`, `AssetSdwanRule`, `AssetInventoryScrape`, `AgentCommand`, `AutomationScriptRun`, `ManagedAgent`.

**Used by:** `assetWriteService → deleteAsset`, `bulkDeleteAssets`; `assetMergeService → mergeAssets`; `assetGhostMergeService → mergeEndpointGhostIntoAsset`, `mergeDuplicateHostnameGhost`; `conflictResolutionService` (the ghost absorb on accept).

**Invariants:**
- **Called after the commit, never inside the caller's transaction and never from a `src/db.ts` hook.** None of these rows cascade, so they are still there after the commit; a re-point inside a transaction that rolled back would move intent off a record that still exists. A hook on `asset.delete` would also fire for the merges' `tx.asset.delete` and run on the base client mid-transaction.
- **Never widen a target (157(a)).** `NotificationRule.scope.assetIds` is re-pointed on a merge and left untouched on a delete, because an empty list means no device restriction. An Application Map rule with `scope: null` and no pins means every monitored asset: an auto rule is deleted with its last device, a manual one keeps the dead id. The three string-array pin lists are safe to empty.
- Best-effort and silent to the caller: a failure is `logger.warn`ed and the references are merely stale.
- A merge moves `LogFlagRule` and `AssetProcessConfig` (operator intent) and purges `AssetProcess` / `AssetService` / `AssetSdwanRule` / `AssetInventoryScrape` (the survivor has its own). On a config-name clash the survivor's row wins.

**When changing this:**
- **A new table, array or JSON field that stores an asset id without a foreign key joins this service** — in the same commit that adds it — and the clean-up migration's pattern if existing installs can already hold leftovers. Decide prune-vs-leave by asking what an EMPTY value means to its reader.
- **A new code path that deletes an asset row must call it**; `tests/unit/assetRemovalCoverage.test.ts` scans `src/` for `asset.delete(` / `asset.deleteMany(` and fails on a file without a call, and on fewer calls than deletes.
- Decommissioning is not deletion — nothing here runs for it (rules 40(k) and 123 own that).
- Scale: cost follows what referenced the removed assets, not the fleet — three `hasSome` reads, one JSON-path read on a merge, one Setting read, one batched transaction per 500 ids.

## services/assetGhostMergeService.ts

**What it owns:** Automated ghost merging, two flavors: (1) the endpoint-ghost merge — collapses a duplicate `fortigate-endpoint` placeholder Asset (created when a managed FortiSwitch/FortiAP's mgmt interface pulled a DHCP lease and the FortiGate's DHCP/device-inventory pathway learned its MAC as an ordinary client; hostname = the device serial) into the canonical infrastructure asset, then deletes the ghost; and (2) the duplicate-hostname policy + executor behind the mergeDuplicateHostnameAssets sweep (moved from the job 2026-08 so they're unit-testable): `decideDuplicateHostnameGroup` picks the canonical by source-kind tier (identity-tagged — entra / intune / ad / polaris-agent and, since rule 91(k), arc / arc-k8s / vcenter-vm / vcenter-host / every workload + storage kind — 1 > fortiswitch 2 > fortiap 3 > firewall 4 > endpoint 5 (and generic-api, rule 100) > manual 6 > orphan 7; lastSeen/updatedAt tiebreak; a group skips for operator review when two primary MACs differ at ANY tier, two usable serials differ, or it has more than `MAX_PLAUSIBLE_HOSTNAME_DUPLICATES` (3) rows — rule 91(f)) and `mergeDuplicateHostnameGhost` runs the per-ghost transaction (`assetMergeService.absorbAssetRelations` re-binds the ghost's sources, retired sources, side tables, dependency edges and an agent the canonical lacks — rule 91(k) — then the ghost's own `manual` placeholder is deleted off the survivor; null-fill scalar absorption + tag union, bumpLastSeen-gated lastSeen adoption, ghost delete). `decideDuplicateSerialGroup` (2026-09) is the serial-keyed sibling for the same sweep's first pass: identical tier ordering via the shared `rankBySourceTier`, and deliberately NO MAC tie-break — that guard exists because a shared hostname can mean two different devices, which a shared real serial rules out, and two MACs on one chassis (baseMac beside a DHCP-learned mgmt MAC) must not block the merge. It TRUSTS its caller's grouping, so a caller must filter through rule 83's `isUsableSerial` + `MAX_PLAUSIBLE_DUPLICATES` first. (3) The serial-as-hostname pass (business rule 91(d), 2026-10-28): `decideSerialHostnameGhost` (pure) pairs a `fortigate-endpoint` placeholder whose HOSTNAME is a usable serial with the one non-placeholder asset carrying it as SERIAL, and `mergeSerialHostnameGhosts` runs the grouping query (a self-join of `assets` on `upper(btrim(serialNumber)) = upper(btrim(hostname))`, live canonicals only, `hostnameOverride` excluded) and executes through `mergeEndpointGhostIntoAsset`, writing an `asset.duplicate_merged` Event with `details.matchedOn: "serial-hostname"`. (4) The interface-MAC pass (business rule 213, 2026-12-04): `decideInterfaceMacGhost` (pure) pairs a `fortigate-endpoint` placeholder (no `hostnameOverride`) whose primary MAC lies in another asset's `monitor-interface` range row with the ONE live non-placeholder asset holding that range (refusing shared virtual / multicast MACs, two candidates, differing usable serials), and `mergeInterfaceMacGhosts` runs the range-containment join (`upper(macAddress) BETWEEN mac AND macEnd` over range rows only) and executes through `mergeEndpointGhostIntoAsset`, `details.matchedOn: "interface-mac"`.

**Public API:** `isMergeableGhostSourceKinds` (pure), `isMergeableEndpointGhost`, `mergeEndpointGhostIntoAsset`, `GhostMergeResult`, `decideDuplicateHostnameGroup` (pure), `MAX_PLAUSIBLE_HOSTNAME_DUPLICATES`, `decideDuplicateSerialGroup` (pure), `mergeDuplicateHostnameGhost`, `DuplicateHostnameAssetRow`, `DuplicateGroupDecision`, `decideSerialHostnameGhost` (pure), `mergeSerialHostnameGhosts`, `SerialHostnamePairRow`, `SerialHostnameDecision`, `SerialHostnameMergeStats`, `decideInterfaceMacGhost` (pure), `mergeInterfaceMacGhosts`, `InterfaceMacPairRow`, `InterfaceMacDecision`, `InterfaceMacMergeStats`

**Cross-service deps:** `prisma`, `eventLogService.logEvent` (the serial-as-hostname and interface-MAC passes), `utils/interfaceMacRanges.ts → isSharedVirtualMac`, `assetMergeService.transferAssetSideTables` (shared side-table transfer), `monitorOverrideService.recomputeMonitorOverrideForAssets` (after a monitored carry-over).

**Used by:** `src/services/discovery/dhcp/managedSwitchesAps.ts` — the `sweepEndpointGhostsInto` helper called from the FortiSwitch + FortiAP loops of `syncDhcpSubnets` Phase 3b (both update and create branches; candidates = base-MAC lookup + hostname==serial lookup, never bare IP), and `syncEntraDevices → absorbEthernetMacGhost` (existing-asset branch; the one candidate is the asset holding the device's Intune Ethernet MAC — so a workstation, not only infrastructure, can be the canonical); `src/jobs/mergeDuplicateHostnameAssets.ts` — serial pass, then `mergeSerialHostnameGhosts` (pass 2), then `mergeInterfaceMacGhosts` (pass 2b), then the hostname pass; `mergeDuplicateHostnameGhost` is the HOSTNAME pass's executor only. The serial pass executes through `duplicateSerialConflictService.absorbDuplicateSerialGroup` (→ `assetMergeService.mergeAssets`) since 2026-09-22, for the operator merge's field-winner, quarantine and agent-orphan handling. Until 2026-12-09 `mergeDuplicateHostnameGhost` let the delete cascade the ghost's `AssetSource` rows and `ManagedAgent`; rule 91(k) made it re-bind them too, after an Arc machine + vCenter VM on a losing hostname sibling were deleted with it and Arc (no MAC to re-find the device by) re-raised its hostname Conflict after every Accept.

**Invariants:**
- Eligibility is provenance-based, never assetType-based: the ghost must carry a `fortigate-endpoint` AssetSource and NO authoritative source (`fortiswitch` / `fortiap` / `fortigate-firewall` / `ad` / `entra` / `intune` / `polaris-agent`). The empty `manual` row an operator edit stamps does NOT disqualify. Hand-created assets and real discovered devices can never be absorbed.
- Ghost AssetSource rows are DELETED, not re-bound — deliberately different from `assetMergeService.mergeAssets` (see that entry): re-binding would staple a stale fortigate-endpoint / orphaned manual source onto the infra asset. Tags are NOT unioned for the same reason.
- The duplicate-hostname merge null-fills scalars from the ghost (mirrors `acceptAssetConflict`'s ghost block) and treats `assetType = "other"` as null (`isGenericAssetType`): a canonical still filed as `other` adopts the ghost's specific type, never the reverse, and one specific type never replaces another — the canonical was chosen by source tier. The job's `select` must keep carrying `assetType` for this to fire.
- **Two usable serials that differ are two devices, at ANY tier (business rule 91).** `decideDuplicateHostnameGroup` skips the whole group (`conflicting serials`) before the MAC tie-break runs, through `isUsableSerial` + `normalizeSerialKey` so placeholder serials (rule 84) still merge. The MAC tie-break only protected a pair that BOTH carried a MAC; a FortiLink fleet naming its `switch-id` per site has an "IDF-1" behind every gate, and a switch whose `baseMac` capture had not run would have been absorbed into another site's switch as a ghost.
- Since business rule 91(c) the common ghost is not minted at all: Phase 6 / Phase 7 resolve a row hostnamed a managed switch's / AP's serial on its recorded mgmt address to that device (`AssetIndex` `serial` rung). The Phase 3b sweep runs BEFORE those phases, so it remains the clean-up for ghosts already in the database and for rows on another address — but only on a run that re-processes that switch / AP. Rule 91(d) adds the scheduled clean-up: `mergeSerialHostnameGhosts` in the 30-min job absorbs the same ghost with no discovery run needed. A ghost that already holds the device's MAC outranks the 91(c) serial rung (the MAC rung comes first), so before 91(d) it could survive indefinitely between switch passes.
- **A shared hostname is never enough to merge (business rule 91(f), 2026-11-04).** `decideDuplicateHostnameGroup` refuses a group of more than `MAX_PLAUSIBLE_HOSTNAME_DUPLICATES` (3) rows before ranking, and any group in which two rows carry different primary MACs — compared across every pair, at every tier, so a MAC-less canonical cannot bridge two cards. The old same-tier-only check let an Intune "iPhone" absorb every DHCP-discovered "iPhone". Accepted cost: a docked laptop's wired and Wi-Fi rows stay two assets until real evidence (a directory MAC, the agent) links them.
- **A device's own interface MAC is not a new endpoint (business rule 213).** `AssetIndex.findByEntryWithRung` resolves a MAC inside an asset's `monitor-interface` RANGE row on the `interface` rung (after exact `mac`; `utils/interfaceMacRanges.ts → InterfaceMacRangeIndex`, kept in step by `add` / `remove`), and Phases 6 / 7 skip that row, so the ghost is not minted. Before the rule `byMac` held only a range's first MAC. Pass 2b (`mergeInterfaceMacGhosts`) cleans up ghosts minted before it, or before the device's interface scrape first ran; the ghost's MAC rows move as exact rows so a reservation keeps naming the device (rule 102(b)).
- The ghost's MAC is adopted only when the canonical has none; `monitored=true` carries over only when the ghost was monitored and the canonical wasn't (endpoint ghosts are never auto-monitored, so that flag is operator intent), followed by a best-effort `recomputeMonitorOverrideForAssets`.
- Ghost sample hypertable rows are orphaned (no Asset FK since migration `20260615000000`) and age out via `drop_chunks` — never row-deleted (compressed-chunk bloat).

**When changing this:**
- Rule 157: both `mergeEndpointGhostIntoAsset` and `mergeDuplicateHostnameGhost` call `assetRemovalService.afterAssetMerged` after the commit. It adds awaited queries between the ghost's delete and the caller's (fire-and-forget) `logEvent` — a test that reads that Event must `waitForEventCount`, as `entraEthernetMacGhost.test.ts` does.
- Keep `AUTHORITATIVE_SOURCE_KINDS` in sync with the AssetSource `sourceKind` vocabulary — a new authoritative kind that isn't listed makes its assets eligible for absorption.
- The discovery-side caller updates the in-memory `AssetIndex` (`remove(ghost)` + `reindex(canonical)`) after each merge — later phases in the same sync would otherwise write to the deleted ghost.
- **`AssetIndex` normalizes EVERY identity key, and `add` / `remove` / `find*` must agree** (`services/discovery/discoveryEngine.ts`, exported for tests). MAC upper-cases, hostname lower-cases, and serial goes through `utils/fortinetParentKey.ts → normalizeSerialKey` (trim + upper) — the same key rule 83's duplicate-serial sweep groups on. Serial was the ONE key stored verbatim until 2026-09, and the cost is not a failed lookup but a DUPLICATE ASSET: the FortiSwitch/FortiAP/firewall loops try serial FIRST, their next rung is MAC (on a FortiSwitch, the MAC its controller sees at `connecting_from` — rule 91(g); null when the gate has no single answer), and a miss on all three rungs creates a second row for a device Polaris already had. Prod carried exactly that — one switch on two Asset rows, the older holding no `AssetSource` because the newer one's claim on the unique `(fortiswitch, serial)` key re-bound it away. The three Fortinet RMA guards (firewall HA member / switch / AP: "matched by name but carries a DIFFERENT serial ⇒ don't bind") use the same helper, because comparing them with a bare `.toUpperCase()` while the index trims would let a padded serial match the index and then fail the guard — landing back on a fresh asset. Adding a new identity key, or a new serial comparison anywhere in discovery, means using these helpers rather than an inline `.toUpperCase()`.

---

## services/assetMergeService.ts

**What it owns:** Operator-driven asset merge (inverse of split) — re-binds an absorbed ("ghost") asset's multi-source discovery rows + side tables onto a survivor ("canonical") asset, applies per-field winners, then deletes the ghost.

**Public API:** `MERGEABLE_FIELDS`, `MergeableField`, `FieldWinner`, `MergeAssetsResult`, `mergeAssets`, `transferAssetSideTables`, `SideTableTransferCounts`, `absorbAssetRelations`, `AbsorbedRelationCounts`, `transferDependencyEdges`, `DependencyParentWinner`, `DependencyTransferCounts`, `resolveMonitoringCarry`, `CONCATENATED_FIELDS`, `combineAssetNotes`, `NotesSide`

**Cross-service deps:** `prisma`, `AppError`, `clampAcquiredToLastSeen`, `monitorOverrideService.recomputeMonitorOverrideForAssets` (after a monitored carry-over).

**Used by:** `src/api/routes/assets/sources.ts` — `POST /assets/:id/merge`; `assetGhostMergeService.ts` (imports `transferAssetSideTables`).

**Invariants:**
- The survivor keeps its owner; an ownerless survivor takes the absorbed record's `createdBy` (business rule 141 (e), 2026-11-04) so a merge never turns an owned device into a Full Read-Write-only one. The merge itself is `assetMerge` (any two) — rule 141 (a).
- Canonical and ghost must be distinct IDs; all transfers run in a single `$transaction`.
- **Quarantine state follows the merge (rule 165(a)).** `transferAssetSideTables` ends by calling `carryQuarantineState(tx, from, to)` — so the operator merge, the conflict absorb and both ghost merges all carry it: stranded gates union onto the survivor; a quarantined absorbed row hands over its targets and, to a survivor not already quarantined, the quarantine (the survivor's own status / `monitored` parked). `mergeAssets` deletes a `status` field winner when either row is quarantined. A new merge path MUST go through `transferAssetSideTables` before deleting a row, and a test's mock `tx` needs `asset.findMany`.
- Ghost `AssetSource` rows re-bind to canonical (global `(sourceKind, externalId)` uniqueness means no collision); `AssetMacAddress` / `AssetAssociatedIp` / `AssetIpHistory` / `AssetFortigateSighting` delete-on-conflict when duplicates exist.
- `ManagedAgent` transfers only if the survivor has none; `lastSeen` keeps the more recent value; tags union; `acquiredAt` clamped to stay ≤ `lastSeen`.
- **An empty value never overwrites a populated one, whatever `fieldWinners` says — and for `assetType` the `other` catch-all counts as empty** (`fieldIsEmpty`, built on `utils/assetTypes.isGenericAssetType`). Default: a survivor filed as `other` takes the ghost's specific type. Explicit: a `ghost` winner whose value is `other` is refused when the survivor holds a specific type; two specific types still go to whichever side the body names. Mirrored by `_mergeFieldIsEmpty` in `public/js/asset-merge-modal.js` (radio defaults + the review-step preview), and applied identically by `assetGhostMergeService.mergeDuplicateHostnameGhost` and `conflictResolutionService.acceptAssetConflict`.
- **`monitored` is OR-ed, not "survivor wins"** — either side monitored ⇒ the survivor is monitored (`carriedMonitoring` in the result; same intent as `assetGhostMergeService.transferredMonitored`). ON-flip only: an unmonitored ghost never turns a monitored survivor off, and a survivor that was already monitored keeps its own config untouched. When the flip happens the ghost's monitoring CONFIG rides along — `MONITOR_CONFIG_FIELDS` (per-stream polling methods, credentials, MIB pins, interval/timeout overrides; ghost's non-null wins, survivor keeps its own where the ghost has none) and `MONITOR_PIN_FIELDS` (monitored/mapped interface / storage / tunnel / process / service arrays; UNIONed) — because enabling the flag alone would leave a monitored asset resolving streams off empty overrides. `monitorStatus` resets to null + failure/success counters to 0 (the ghost's samples are orphaned, so no history backs a carried status), then `recomputeMonitorOverrideForAssets` runs post-transaction.
- Business rule 10 outranks the carry-over: the merged status (`fieldWinners`-resolved, not just the survivor's current) landing on `decommissioned`/`disabled` skips it entirely. Resolved in-service because the `db.ts` clamp only fires when a write stages `status`, which a status-preserving merge doesn't.
- **Dependency edges survive the merge** (`transferDependencyEdges`, shared with the conflict-absorb path): edges where the ghost is the PARENT always re-point to the survivor (self-edges and rows whose child already holds the same (child, survivor, source) edge are left to cascade); the ghost's own parent links blank-fill onto a survivor with none, and when BOTH sides have parent rows `dependencyWinner` decides WHOLESALE (default "canonical" keeps the survivor's) — never a union, because one physical device has one real upstream and unioning parent sets weakens all-down suppression. The merge modal shows the conflict (a "Dependency parents" row with Keep A/B radios when both sides' effective parent sets differ) and passes the pick as the merge body's `dependencyWinner`. `lastSeenSwitch`/`lastSeenAp` carry with lastSeen-recency semantics so the endpoint edge can re-derive.
- Ghost's TimescaleDB sample rows are orphaned (no FK) and age out via `drop_chunks` — never row-deleted here.
- **`notes` is COMBINED, not won** (`CONCATENATED_FIELDS` — currently just that one field). Every other mergeable field names a single fact about the device, so a winner is the right verb and the loser's value is redundant; notes are an accumulated operator record where each side was written by somebody who did not know the other row existed, and a merge is irreversible. `combineAssetNotes` labels each block with its asset (`[hostname]`), orders survivor-first, and writes nothing at all in the cases where combining would manufacture noise: one side empty (the other passes through UNLABELED), identical text, or the survivor already containing the absorbed text — that last one is the idempotence guard that stops a second merge stacking the same block twice. Identical hostnames (the duplicate-hostname merge) disambiguate with a short id. `notes` stays in `MERGEABLE_FIELDS` so the list remains the one vocabulary the route validates and `ASSET_SELECT` derives from; a `fieldWinners` entry naming it is accepted and IGNORED rather than refused, so an older client and the conflict-card merge (which sends no winners) cannot fail on it.

- **Rule 111(c), either side (2026-10-13).** `mergeAssets({ canManageIntegrations })` — set by every operator merge, left undefined by system merges — refuses, before any write, a merge that would leave a Fortinet-managed member's API token following an address no managed member holds. `assertMergeTokenSafe({ canonicalId, ghostId, ipWinner?, canManageIntegrations })` applies the same ipAddress rule as the merge (explicit winner, else blank-fill) and is what conflict merges and the chassis adoption run for every ghost BEFORE their own writes. A new operator merge path MUST pass `canManageIntegrations`.

**When changing this:**
- **Rule 157: `mergeAssets` calls `assetRemovalService.afterAssetMerged(ghost, survivor)` after its transaction commits** — pins, automation scope, Application Map rules, log-flag rules and per-process log config that named the absorbed record move to the survivor. `absorbAssetRelations` moves only what has a foreign key; anything new that names an asset WITHOUT one belongs in `assetRemovalService`, not here.
- Keep `MERGEABLE_FIELDS` in sync with the comparison UI in `public/js/asset-merge-modal.js` (`_mergeCompareFields`; `combine: true` marks the concatenated ones).
- The comparison UI defaults the survivor to the side with the longer polling history (`GET /assets/:id/polling-history` → `sampleHistoryService.readPollingHistorySummary`; span first, sample count as tiebreak) precisely because the ghost's samples are orphaned here — if the merge ever starts carrying sample history over, retire that auto-select + the confirm-step "deleting the longer record" warning in `public/js/asset-merge-modal.js`.
- A new per-asset monitoring override column (polling method / credential / cadence / pin array) belongs in `MONITOR_CONFIG_FIELDS` or `MONITOR_PIN_FIELDS`, or a merge will enable monitoring without it. `ASSET_SELECT` derives from both lists, so adding it there is enough.
- The merge modal's review step mirrors the carry-over client-side (`monitoringCarried` in `_buildMergePlan`, `public/js/asset-merge-modal.js`) — keep the rule 10 exclusion in sync so the preview can't promise a flip the server refuses.
- **The per-field winner RADIOS default from the learned-location source order** (fixed since 2026-11-24, rule 22), not from "A wins" (`_mergeSourceRank` / `_mergePreferredSide` / `_mergeDefaultWinner` in `public/js/asset-merge-modal.js`, fed by `GET /assets/source-priority`). Two rows that are really one device were learned by different integrations, and that list is where the operator already said which of those they trust. Client-side only: the service still applies exactly the `fieldWinners` the body carries, so nothing here changes if the modal stops sending them. Three things not to break — the empty-value rule OUTRANKS the priority in both directions (an empty winner can never overwrite a value here, so defaulting to one renders a radio that does nothing; emptiness is per field via `_mergeFieldIsEmpty`, which reads a Type of `other` as empty); a `combine: true` field never reaches it, since those render no radios at all; and the survivor radio keeps defaulting on POLLING HISTORY rather than on source rank, because that choice is about which sample history is destroyed, not about which row is more trustworthy.
- `combineAssetNotes` is mirrored by `_mergeCombineNotes` in `public/js/asset-merge-modal.js` so the modal can PREVIEW what will be written. There is no build step to share one implementation; `tests/unit/mergeNotesMirror.test.ts` evaluates the browser file in a vm and asserts identical output across every shape decision, so a one-sided change fails there. Fix the mirror rather than the assertion — a preview that disagrees with the write is worse than none on an irreversible action.
- Adding a field to `CONCATENATED_FIELDS` needs the same three edits: the combine function, the `combine: true` flag in `_mergeCompareFields`, and the mirror test's case list.

---

## services/assetTypeService.ts

**What it owns:** CRUD + in-memory cache for the `AssetTypeDef` registry (replaces the retired `AssetType` enum). Built-in types (the eight historical + vCenter's `hypervisor` + Azure Arc's `kubernetes_cluster` + Unraid / TrueNAS's `container` (also Proxmox LXC's), migration 20261007000000, pinned by `tests/unit/containerAssetTypeLockstep.test.ts`) are protected; custom types support transactional rename and use-checked delete. The `virtual_machine` built-in was retired by migration 20260722000000 (vCenter VMs are typed `server`) — keep it out of `BUILT_IN_SEEDS` / `BUILT_IN_ASSET_TYPES` or the boot self-heal resurrects it.

**Public API:** `AssetTypeRow`, `listAssetTypes`, `getAssetType`, `createAssetType`, `updateAssetType`, `deleteAssetType`, `refreshCache`, `seedBuiltInAssetTypes`, `previewMatchRules`, `applyMatchRules`, `MatchPreviewRow`, `MatchPreviewResult`

**Cross-service deps:** `prisma`, `AppError`, `setAssetTypeRegistry` + asset-type validate/normalize helpers + `BUILT_IN_ASSET_TYPES` (utils/assetTypes), plus `utils/assetTypeMatch` (`setAssetTypeMatchRegistry`, `validateMatchRules`, `validateMatchContexts`, `normalizeMatchRules`, `explainAssetType`, `DEFAULT_TYPE_MATCHING`) — the pure resolver behind the matching columns. Since the 2026-09 tree cutover `matchConditionMeta()` there also publishes the condition-builder catalog served by `GET /asset-types/match-schema`.

**Used by:** `src/api/routes/assetTypes.ts` (registry CRUD), `src/jobs/seedAssetTypes.ts` (boot seed). Frontend readers of `GET /asset-types` (`api.assetTypes.list()`): `public/js/assets.js` (`_loadAssetTypeOptions` → `ASSET_TYPE_OPTIONS` + `ASSET_TYPE_LABELS`, which drive the Type column filter, the create/edit + PDF-import Type selects, and the row/bulk type menus — **every option list reads `ASSET_TYPE_OPTIONS`, never `ASSET_TYPE_LABELS`**: the labels map is seeded with the built-ins and only ever GAINS keys from the registry, so a menu built off it offers a type an operator deleted and, when built before the fetch resolves, offers ONLY the built-ins. That second half is what hid custom types from the bulk-bar Type menu until 2026-09 — `_wireBulkBarDropdowns()` runs at init well before `_loadAssetTypeOptions()` is awaited, so `_renderBulkTypeMenu()` is split out and called AGAIN from `_loadAssetTypeOptions`; the row pill menu and the edit form escaped it only by building at click/open time. A menu showing one asset's current type keeps that value as an option when the registry no longer carries it, `assetTypeOptionsHTML`'s rule, so opening it can't silently retype the row), `automations-wizard.js`, `appmap-rules-wizard.js`, `assets-maintenance.js`, `server-settings-identification.js` (tag criteria).

**Invariants:**
- Built-in rows (`isBuiltIn` + `isProtected`) can't be renamed, relabelled, re-described or deleted; reserved built-in names are preserved across operator edits. **`isProtected` guards IDENTITY only** — since the match-rules cutover `updateAssetType` scopes its 403 to a name/label/description change and lets `matchRules` / `matchContexts` / `matchPriority` through on every row, because code branches on the literal names but nothing branches on how a device got into a bucket.
- Custom rename is atomic: every `Asset.assetType` rewrite happens in the same transaction as the registry row update (Asset.assetType is a String, not a relation).
- Delete refuses with 409 when any Asset references the type; cache refreshed on every write and at boot.
- **`refreshCache()` installs BOTH caches in one call** — `setAssetTypeRegistry` (for `isKnownAssetType`) and `setAssetTypeMatchRegistry` (for the resolver). They must never be separately warm: a rule edit that reached the DB but not the resolver leaves discovery typing devices by the previous rules with nothing on any surface saying so.
- **The match cache distinguishes never-loaded from loaded-and-empty.** An operator clearing every rule is a real answer and is honoured; a `null` cache means this process has not asked yet and falls back to `DEFAULT_TYPE_MATCHING`. This is load-bearing in the split-role layout: `seedAssetTypes` runs only where `runsMigrations` is true (web / all), so the DISCOVERY process — the one that types devices — reaches the resolver cold, and answering "nothing matches" there would file a whole run under Other. `startBackgroundJobs` warms it on every role and `runDiscovery` re-reads it per run (the `refreshProjectionPriority` pattern, same process split, same reason).
- **Preview and apply are bounded to assets typed `other`**, which is the same guard the discovery engine has always applied before re-typing an existing asset — so preview, apply and discovery cannot disagree about what is eligible, and a type an authoritative source or an operator set is never overwritten. Apply is one `updateMany` per TARGET TYPE in one transaction (bounded by registry size, ~10-15, not by the fleet) and re-asserts `assetType: "other"` in each WHERE, so a discovery run landing between the read and the write is a no-op rather than a clobber.
- **A draft preview substitutes into the live registry, never evaluates alone** — a clause only matters relative to the types that outrank it, so a draft judged in isolation over-reports every device a higher-priority type would have claimed first.
- **`toRow` is the ONLY place the stored rule shape is decided.** Every read goes out through it, so `normalizeMatchRules` folds the pre-2026-09 flat `{clauses}` list — leaf `op`, `starts_with`/`ends_with`, `negate: true` — forward to the current tree, and nothing downstream (route, preview, resolver, editor) knows a legacy row from a current one. There is no migration and there deliberately isn't one: the fold is total and lossless, so a rewrite would buy nothing an operator could observe, and a row keeps its old shape until the next save from the editor. Two consequences to keep: `validateMatchRules` must keep ACCEPTING the legacy shape (read-side normalization gates on it, so refusing it would blank every seeded built-in's rules on read), and the write paths take `MatchRulesInput` — the union — rather than `MatchRules`.
- **`previewMatchRules` / `applyMatchRules` supply facts through one helper (`factsOf`)**, including `osVersion`, so a rule on any OFFERED field is previewed against the same input the resolver gets. `chassis` is the one match field with no Asset column (it exists only on an Entra/Intune record mid-sync), so a rule using it previews as no-match — which is honest, not a gap to paper over.

**When changing this:**
- Built-in type names are hardcoded in branch logic elsewhere (dependency tree, topology, polling defaults) — don't rename them.
- **The shipped matching lives in TWO places that cannot share source, and since 2026-09 not even a SHAPE.** Migration `20260901010000_asset_type_match_rules` is where EXISTING installs get their rules and it wrote the flat `{clauses}` list; `DEFAULT_TYPE_MATCHING` (`src/utils/assetTypeMatch.ts`) is what `seedBuiltInAssetTypes` stamps on a row it has to CREATE from scratch (a `prisma migrate reset`, a nuked volume) and what the resolver falls back to on a cold cache, and it now spells the OR tree the fold produces. One is SQL, so they are transcriptions of each other through `normalizeMatchRules`. `tests/unit/assetTypeMatch.test.ts` pins the BEHAVIOUR both must produce rather than the text: it reimplements the two retired predicates (`inferAssetTypeFromOs`, `assetTypeForHit`) as oracles and holds the resolver against them over a corpus. If you change one, change the other and check that test still passes — a drift here re-types a fleet on its next discovery run with nothing in the UI explaining why.
- **The self-heal seed only stamps matching on rows it creates.** An existing row's rules are the operator's even when they are EMPTY — re-asserting a default over a deliberately cleared rule set is how a boot job silently undoes a configuration change.
- **The editor is the shared condition builder now, so a change to the tree grammar is a THREE-way lockstep**: `utils/assetTypeMatch.ts` (shape + validation + evaluation + `matchConditionMeta`), the recursive Zod union in `api/routes/assetTypes.ts`, and the `_dt*` half of `public/js/server-settings-identification.js` (which mirrors the read-side fold in `_dtRulesTree` and the prune in `_dtPruneTree` so a legacy row opens with its rule intact and the previewed draft equals the stored row). What must stay shared with the device filter is the group operators, the leaf key (`operator`, never `op`), the six overlapping operator NAMES and their LABELS, and the depth cap; what must stay divergent is documented in polaris-ui-canon → Nested condition tree. `tests/unit/assetTypeMatch.test.ts` pins the label + group-operator parity against `scopeConditionMeta`, and `tests/unit/deviceTypesCardDom.test.ts` pins the editor's half.
- **Adding a built-in type is a SIX-way lockstep, and the dashboard widgets are the half that gets forgotten.** The backend three are the migration, `BUILT_IN_ASSET_TYPES` (`src/utils/assetTypes.ts`) and the `BUILT_IN_SEEDS` entry (`seedBuiltInAssetTypes` skips any seed whose name isn't in the built-in list, so two of the three is a silent no-op). The frontend three all live in `public/js/widgets/`: `BUILTIN_ASSET_TYPES`, `ASSET_TYPE_LABELS` and `ASSET_TYPE_COLORS` in `index.js`. **The widget maps are the SEED, not the whole vocabulary, since 2026-09** — the gear's asset-type grid and the Assets-by-type hide list paint the built-in maps synchronously and then repaint from `PolarisWidgets.getAssetTypeOptions()`, which rides the one memoized `/dashboard/filter-options` fetch (built-ins + every custom type the registry carries, registry-labelled — present-in-the-fleet until 2026-09, which left a just-created type with no checkbox). So a name missing from the static maps is no longer invisible — it is unordered, uncoloured, and absent until that fetch lands (and absent for good on a page with no API client). `ASSET_TYPE_COLORS` has no registry source at all: an unknown type gets a name-derived hue. `tests/unit/widgetAssetTypes.test.ts` asserts the parity and names the missing type when it breaks; it is the cheapest way to find out you only did three of the six.
- **The filter names what to HIDE, and that is what made custom types filterable.** `?hideAssetTypes=` carries the grid's switched-off names (stored as `config.assetTypesOff`) and `resolveFilteredAssetIds` (`nocDashboardService.ts`) excludes exactly those. The older `?assetTypes=` — the ENABLED built-ins, from which the hidden set is derived as (built-ins − enabled) — is still accepted and UNIONED with it, because stored configs and cached bundles still send it. That derivation is why an operator-added type could not be filtered at all before 2026-09: a custom name was never in the built-in list, so it was never in `hidden`, so it showed through every widget. It is also why a name the widget's list has but the SERVER's lacks would be silently excluded instead — `nocDashboardService` imports `BUILT_IN_ASSET_TYPES` rather than re-listing it precisely because its own private copy is what fell behind (`hypervisor` and `kubernetes_cluster` were unfilterable from the day each was added until 2026-08).
- **Stored widget configs are the migration hazard.** The filter is persisted as the enabled list, so a config saved before a new built-in existed simply doesn't name it — shape-identical to an operator having switched it off. `effectiveAssetTypes` in `widgets/index.js` resolves that in favour of showing data: a stored list carrying all eight LEGACY types is read as "everything was on when this was saved" and widens to every current built-in, which makes the all-on test suppress the query param entirely. Without it, adding a built-in flips every already-all-on widget from unfiltered (8 of 8) to a strict subset (8 of 10) and the server starts hiding the new types. If you add a built-in, leave `LEGACY_ASSET_TYPES` alone — it is a historical marker, not a mirror of the current list. A config the grid has saved since 2026-09 carries `assetTypesOff` as well, and `hiddenAssetTypes(config)` folds both shapes into the one hidden set: the off-list needs no widening (a type nobody switched off is not in it), which is what retires the widening rule's known limit — unchecking ONLY the newer built-ins used to store an all-eight-legacy enabled list that read as all-on and widened straight back.
- Anything that renders a type NAME should tolerate one it doesn't know: `PolarisWidgets.assetTypeLabel(t)` is the one place that decides (static map → registry label once fetched → humanized snake_case), used by the Down Assets / Down Interfaces rows and CSV exports, which printed `network_camera` verbatim until 2026-09. The Assets-by-type widget iterates its rows and adds a name-derived hue, because it used to map over the label map's keys and drop unknown types from the drawing while still counting them in the total (a pie missing a wedge, with every other percentage reading low).

---

## services/quarantineStrandedService.ts

**What it owns:** Business rule 165 — the quarantine block that outlived its release: reading and shrinking `Asset.quarantineStranded`. (`assetQuarantineService.releaseQuarantine` WRITES the list, through `utils/quarantineStranded.ts`.)

**Public API:** `retryStrandedQuarantine(assetId, { actor, fortigateDevice?, tokenIntegrationIds?, onlyDue? })` → `{ assetId, cleared, remaining }`; `dismissStrandedQuarantine(assetId, { actor, fortigateDevice?, tokenIntegrationIds? })`; `retryAllStrandedQuarantine(now?)` (the job's pass) → `{ assets, cleared, failed, skipped }` — `failed` counts only entries that were due and are still listed (or an asset whose retry threw); an entry inside its backoff is `skipped` (until 2026-11-16 it counted as failed).

**Cross-service deps:** `assetQuarantineService.unpushQuarantineFromFortigate`, `reservationPushService.buildTransportForIntegration`, `eventLogService.logEvent` (`asset.quarantine.stranded_cleared`, `asset.quarantine.stranded_dismissed`), `utils/quarantineStranded.ts`.

**Used by:** `src/api/routes/assets/quarantine.ts` (`POST /:id/quarantine/stranded/retry`, `DELETE /:id/quarantine/stranded`); `src/jobs/retryStrandedQuarantine.ts`.

**Invariants:**
- **This module imports `assetQuarantineService`; that service must never import this one** (a cycle). Anything the quarantine service needs about the list is a pure helper in `utils/quarantineStranded.ts`.
- The retry re-reads the row before it writes and folds its outcome into what is stored THEN — a dismiss or a second release that landed mid-attempt is not overwritten.
- An entry whose integration no longer exists is kept and reported, never silently dropped: only a dismiss removes it.
- Dismiss never calls a device and always writes a warning Event.
- A scoped bearer token may only retry or dismiss gates reached through its own integrations (rule 114(d)).

**When changing this:**
- FortiManager and standalone FortiGate share this path through `buildTransportForIntegration` — never branch on the integration type here.
- The job runs where schedulers run (web / all); it calls devices, so it must not be registered under another role.
- `Asset.quarantineStranded` is NOT cleared when the asset is deleted or merged away (`docs/ORPHAN-AUDIT-LEDGER.md`, D.3) — a delete path that should record it reads `parseStranded` first.

## services/assetQuarantineService.ts

**What it owns:** Push/pull FortiGate MAC quarantine via persistent `user.quarantine.targets` CMDB tree; orchestrates multi-FortiGate best-effort with per-device all-or-nothing atomicity.

**Public API:** `quarantineAsset(), releaseQuarantine(), verifyAssetQuarantine(), getQuarantineStatus(), recordQuarantineDrift(), assertQuarantineStatusUntouched(next, current)` (the write-time guard every asset create / PUT / PDF import runs: status may enter or leave `quarantined` only through the quarantine verbs) `, getQuarantinePushAvailability(), buildTransportForIntegration(), pushQuarantineToFortigate(), unpushQuarantineFromFortigate(), normalizeMac(), quarantineTargetName()`

**Cross-service deps:** `assetSightingService.ts` (for candidate targeting).

**Used by:** `src/api/routes/assets/quarantine.ts — quarantine/release/verify endpoints`, `src/api/routes/assets/list.ts — GET /assets/quarantine-availability`, `src/services/discovery/dhcp/dhcpMacAssociation.ts — auto-quarantine post-discovery on new FortiGate sighting (syncDhcpSubnets Phase 6)`

**Availability probe readers (the UI gate):** `public/js/assets.js` (`_quarantinePushAvailable()` — row menu, bulk-bar Quarantine button, asset-details tab visibility), `public/js/mobile/asset-detail.js` (`quarantinePushAvailable()` — hero button), `public/js/api.js` (`api.assets.quarantineAvailability`)

**Invariants:**
- Infrastructure assets (firewall/switch/access_point) rejected at `quarantineAsset()` entry; release does NOT enforce type guard (operator can orphan old entries).
- Per-FortiGate is all-or-nothing (partial failures roll back); across-FortiGate is best-effort (failed targets recorded as `status: "failed"` in `quarantineTargets[]`).
- MAC reconcile is a single multiplexed call, not per-MAC loops: a new target is created with all MACs in one POST; an existing target is reconciled with one `PUT` of the full desired `macs` array (FortiOS CMDB replaces the child table → adds + removes atomically), guarded by a `needsReconcile` diff so a matching set is a no-op. Per FMG API Best Practices Guide (multiplex into one request). `callFortiOs` carries the PUT body on both transports, so FMG↔FortiGate parity holds. Read-back verification still follows the write.
- `statusBeforeQuarantine` preserved on quarantine → release restores it (null → "active" fallback), and `monitoredBeforeQuarantine` does the same for `Asset.monitored` (null → not-monitored). **Both restore in ONE write**, because "quarantined" is one of the four statuses that cannot carry monitoring (business rule 10): the quarantine write trips the db.ts clamp and turns polling off, so without the park a release would hand the device back to the network unwatched — and staging monitored in a SEPARATE write from the status would have the clamp judge it against "quarantined" and refuse.
- Standalone FortiGate + FMG (proxy/direct) both supported via `buildTransportForIntegration()` parity.
- **There is ONE write mechanism: `PUT /api/v2/cmdb/user/quarantine` carrying the whole `targets` array.** `user.quarantine` is a COMPLEX (single) object with `targets` as a child table, so that child table has no collection resource: `POST /api/v2/cmdb/user/quarantine/targets` answers **405**, and `DELETE /targets/<entry>` is equally unreal — which is why create, release AND rollback were all broken by the same fact and none could be fixed alone. FortiOS exposes POST/DELETE on a child table only when the parent is itself a table and the URL carries the parent mkey (`/firewall/policy/1/srcaddr`). A partial PUT naming only `targets` leaves `quarantine` / `traffic-policy` / `firewall-groups` untouched.
- **That table is shared, so the write is read-modify-write with three guards.** The gate's own Quarantine Host action, NAC policies and automation stitches write entries there, and a full-array PUT deletes whatever it omits. So: foreign entries pass through VERBATIM minus device-owned readonly fields (`parent`, `q_origin_key` — FortiOS refuses them on write); the read-back verifies every foreign entry SURVIVED, not just that ours landed; and rollback restores the exact array that was read rather than deleting our entry, so a failure can never leave the table shorter than it started. **Known limitation:** no ETag/CAS exists on FortiOS CMDB, so a lost-update window remains — `withQuarantineLane` serializes per gate within a process, but split-role means a web-role push and a discovery-role auto-quarantine can still interleave; the foreign-entry check turns silent entry loss into a failed push with the table restored.
- **A push into a disabled feature is refused, not written.** The object's own `quarantine` flag (schema default `enable`) gates the push: an entry written while it is `disable` would leave the asset reading `quarantined` while the gate forwarded its traffic. An ABSENT flag reads as enabled — refusing because an older build does not publish it would be the wrong way to be careful.
- **The write matches the table's own schema, and the schema is the authority — `GET /api/v2/cmdb/user/quarantine/targets?action=schema` on any gate.** Four facts it settles, every one of which was wrong in the shipped code and silent when wrong: (1) the mkey is **`entry`**, not `name` — the create POST carried `name`, so it went up with no mkey and FortiOS answered **500**, on every install and both transports, from the day the service shipped; the local interface had modelled `entry` all along and no writer used it. (2) `macs[].drop` defaults to **`disable`**, glossed by the schema as "Sends quarantined device traffic to FortiGate" — so an omitted `drop` lists the MAC and blocks nothing: a containment action that reads as success. Polaris sets `drop: "enable"` explicitly on every MAC. (3) Both `description` fields are size **63**; the cap was 64. (4) `access_group` is **`wifi`** (WiFi & Switch Controller), NOT the User & Device the tree's name suggests — which is what the Quarantine Push tab's access-profile copy now states. Do not add a field to either body without reading the schema first; `tests/unit/quarantineRequestShape.test.ts` captures the JSON through a fake Transport and pins all of it.
- **Every string this service writes into a CMDB field is printable ASCII** (`asciiForDevice`). The target description carried an em dash (U+2014) from the day the service shipped and the per-MAC description takes the asset hostname as typed, so a push could put non-ASCII bytes into a device config string. The cost of a refused write is asymmetric: `pushQuarantineToFortigate` rolls a newly created target back and the asset never reaches `quarantined`, so a containment action fails on a decoration. Sanitize BEFORE the 64-char cap (the cap must count what is actually sent), and give every caller a fallback — a hostname made entirely of non-ASCII sanitizes to "". Description SYNC is deliberately not sanitized: there the text is the operator's intent, not our phrasing.
- `quarantineTargets` JSON tracks per-target status: `"synced"` (verified), `"drift"` (missing on later verify), `"failed"` (push error); only `"synced"` eligible for drift-flip on verify.
- Token-scoped quarantine (bearer token) filters sightings by integration before push; release refuses outright if quarantine touches out-of-scope integrations (no partial release).
- **Push is per-integration and OFF by default** (`config.pushQuarantine`, the Quarantine Push tab on both Fortinet integration types), and `quarantineAsset()` silently SKIPS every sighting whose integration has it off. With it off fleet-wide the run lands on zero targets and throws `502 … 0/0 FortiGate(s) accepted the push` — a device-shaped error for a feature that was never enabled. `getQuarantinePushAvailability()` is the frontends' pre-check so the verb is withheld instead: install-wide (never per-asset — the row menu asks per row over a 2000-asset table), so on a mixed install it is the OPTIMISTIC answer and the push stays the authority.
- **Release is never gated on that toggle**, and no UI surface may gate it: `releaseQuarantine()` unpushes from the targets recorded on the ASSET without consulting the integration config, so a device quarantined before an operator switched push off must stay releasable (the desktop tab likewise stays visible for an already-quarantined asset so Release + the recorded targets are reachable). The availability gate is also FAIL-OPEN — an unanswered or failed probe reads as available, since hiding a containment verb on a transient error is worse than surfacing the push's own error.

**When changing this:**
- Audit `fortigateService.ts` + `fortimanagerService.ts` transport compatibility if FortiOS version bumps or endpoint changes.
- Changing either write path: `pushQuarantineToFortigate` and `unpushQuarantineFromFortigate` share `readQuarantineObject` / `writeQuarantineTargets` / `withQuarantineLane` and must stay on them — a new caller that reaches for POST or a child-path DELETE is writing to a resource that does not exist, and will only find out on a device. `tests/unit/quarantineRequestShape.test.ts` fakes the gate at the `callFortiOs` seam and echoes writes back, so the foreign-entry guard, the rollback and the idempotent no-op are exercised rather than asserted.
- Diagnosing a refused push: the per-target `error` on `Asset.quarantineTargets[]` and the `asset.quarantine.failed` Event's `details.targets` carry the transport's message, which since 2026-08-31 includes FortiOS's own `cli_error` + numeric CLI code (`fgErrorDetail` in fortigateService — the direct path used to discard the response body on a non-2xx while the FMG-proxy path always relayed it, so "FortiGate returned HTTP 500" was the whole story). A 404 from the target GET is SWALLOWED as "not present", so an install whose FortiOS does not expose `user/quarantine/targets` surfaces on the POST, not the read.
- Check infrastructure-asset type list (firewall/switch/access_point) against the `BUILT_IN_ASSET_TYPES` constant in `src/utils/assetTypes.ts` + discovery source-kind tagging. (Custom operator-added AssetTypeDef rows DO NOT receive infrastructure special-casing — they fall through to "other"-like generic behavior.)
- Verify `getSightingSettings()` Settings key and max-age filter alignment with caller expectations.
- Adding another surface that STARTS a quarantine: gate it on `canQuarantineAssets()` (the `assetsQuarantine` key, seeded `write` for the built-in `assetsadmin` and `fullwrite` for `admin`) AND on the availability probe; `tests/unit/assetQuarantineGates.test.ts` + `tests/unit/assetRowMenu.test.ts` pin both, including that Release stays ungated.
- Review rollback/error-logging in event payload (event action names: asset.quarantine.succeeded/partial/failed/released/unpush.failed).

---

## services/assetSourcePriorityService.ts

**What it owns:** The read-only view of the fixed learned-location source order — which discovery source's "where was this learned?" answer wins in the Assets table's **Location** column when an asset is known to several. The order itself is `LOCATION_CONTRIBUTORS`' declaration order in `utils/assetSourceLocation.ts`; the projection builds its rules from it once (`DEFAULT_LEARNED_LOCATION_RULES` in `utils/assetProjection.ts`).

**Public API:** `getSourcePrioritySettings()` — `{ order[], contributors[{kind,label,mode,describe,fortinetDevice}] }`, a fresh copy per call.

**Cross-service deps:** `utils/assetSourceLocation` (the catalogue).

**Used by:** `src/api/routes/assets/list.ts — GET /assets/source-priority` (read by `public/js/asset-merge-modal.js` for source labels and the per-field winner defaults).

**Invariants:**
- The order feeds `Asset.learnedLocation` through the projection, **not just rendering**. The Location column, its sort, "behind FortiGate X" tag/maintenance criteria and the Device Map's per-site narrowing all read `learnedLocation` — deciding the winner at render time would make the column disagree with everything that filters on it.
- **Not operator-editable** (business rule 22, 2026-11-24): the Settings → Sources list, `PUT /assets/source-priority`, the `assetSourcePriority` Setting, the integration-name prefix and `refreshProjectionPriority()` are gone. A stored Setting row from an older install is ignored. Don't bring back module state in `assetProjection.ts` to serve one field's order.
- The order is **closest-to-a-place first**: sighting FortiGate > label-only cloud sources (arc / intune / entra / arc-k8s) > vCenter cluster > AD's OU path > fortiswitch / fortiap. `tests/unit/assetSourceLocation.test.ts` pins the list verbatim — changing it re-labels every asset in every install on its next discovery run.
- **A source blob may never hold the projection's own OUTPUT.** `fortigate-endpoint`'s observed blob is stamped from `Asset.learnedLocation`, which the projection wrote; `contributedLocation` strips any `<integration>:` prefix an older install's prefix setting left behind.
- **A Fortinet infra source suppresses the `fortigate-endpoint` location rule** (`LOCATION_SUPPRESSING_INFRA_SOURCES` in `assetProjection.ts`: fortigate-firewall / fortiswitch / fortiap). A managed device's site label is its own identity or its controller, not the gate that sighted it pre-adoption.

**When changing this:**
- Unit tests: `tests/unit/assetSourcePriorityService.test.ts` (catalogue order, copy per call), `tests/unit/assetSourceLocation.test.ts` (the pinned order).
- **The order has a second consumer**: the merge modal ranks each asset's sources by it to pre-select the per-field winners (see the `assetMergeService` entry).
- Adding a source kind: add it to `LOCATION_CONTRIBUTORS` in `utils/assetSourceLocation.ts` (declaration order IS the priority; its position decides what every install's Location column shows) and to the `learnedLocation` row of the projection priority table in `polaris-monitoring-discovery` → discovery-fortinet.md.
- Adding a **field**-mode contributor: confirm the observed key is actually written by the discovery path that mints the source row. A contributor whose key never appears is a silent no-op.
- Any change to what a source contributes is a change to `Asset.learnedLocation`: re-check the "behind FortiGate" matchers in `tagAssignmentService` / maintenance criteria (`utils/integrationFilter.ts` reads AD's `ouPath` off learnedLocation as a fallback).

---

## services/integrationDetachService.ts

**What it owns:** Business rule 160 — what deleting an integration does to everything it discovered. `previewIntegrationDetach` (the delete dialog's numbers) and `detachIntegration` (run BEFORE the integration row is deleted). Never deletes the integration, an asset or a network.

**Public API:** `previewIntegrationDetach({ id, name, type })` → `{ sourcedAssets, soleSourceAssets, soleSourceMonitored, networks, pushedReservations, azureTaggedAssets }`; `detachIntegration({ id, name, type }, { decommission, actor })` → `IntegrationDetachResult`; pure `detachSummary(result)` (the text on the `integration.deleted` Event).

**Cross-service deps:** `eventLogService.logEvent` (`integration.dhcp_entries_left`) + `eventLogService.logEventsBatch` (`asset.integration_deleted.decommissioned`, one batched insert for every retired asset); `tagAssignmentService.syncAzureTagRegistry`; `maintenanceScheduleService.releaseAssetsForDecommission`; `reservationService.releaseInfraReservationsForAssets`; `dependencyTreeService.recomputeDependencyTree`; `utils/assetProjection.ENRICHMENT_SOURCE_KINDS`; `utils/tagNormalize.isAzureTag`.

**Used by:** `src/api/routes/integrations.ts` — `GET /:id/delete-preview` and `DELETE /:id`.

**Invariants:**
- **Runs before `prisma.integration.delete`.** Afterwards the FK has nulled the integration id on everything and nothing can find its rows — that is the bug this service exists for.
- **A row with NO integration is a claim.** The sole-source query is `OR: [{ integrationId: null }, { integrationId: { not: id } }]`. `NOT: { integrationId }` drops null rows in SQL, and the operator's `manual` row and the agent's row have no integration — the first version decommissioned hand-made assets.
- Ownership decides who may be decommissioned (rule 70): owned by this integration or by nothing, never by another.
- Pushed DHCP reservations are never un-pushed here (operator decision); they are listed in one Event, capped at 500 entries in `details` with the true count in the message.
- A failure throws; the caller has not deleted the integration yet.

**When changing this:**
- **A new integration type that writes something keyed to itself joins this service**: a source kind is covered by the `integrationId` delete, but a tag namespace needs a strip, a placement-edge `source` needs an entry in `PLACEMENT_SOURCE_BY_TYPE`, and a new per-integration table needs a delete. If its source kind is ALWAYS written with an integration id, add it to the kind list a future clean-up migration would use (`20261111140000_orphan_integration_sources` is the pattern).
- Anything added here that should be visible to the operator first also goes in `previewIntegrationDetach` and `public/js/integrations.js → _integrationDeleteBodyHTML`.
- Scale: chunked by 500 asset ids, batched writes, once per operator click; a 2000-VM vCenter is four chunks.

## services/assetSourceAbsenceService.ts

**What it owns:** Business rule 200 — what a disappearance sweep leaves behind for the Sources tab when a source no longer finds a device. Two shapes, chosen so nothing but the tab changes behaviour: a stamp on a row the sweep leaves LIVE (`AssetSource.missingSince`), and a copy of a row the sweep DELETES (`AssetSourceRetired`).

**Public API:** `markSourcesMissing(ids, at)`, `markAssetSourcesMissing(assetIds, kinds, integrationId, at)`, `clearSourcesMissing(ids)`, `retireSourceRows(ids, at)`, `listShownRetiredSources(assetId)`.

**Cross-service deps:** none (prisma + `utils/chunk`).

**Used by:** `discovery/discoveryEngine.ts → sweepDirectoryAbsence` (AD / Entra / Intune / Arc: mark + clear with the sweep off, retire with it on) and the vCenter Pass E sweep (retire); `discovery/workloadSync.ts` (Unraid / TrueNAS / Proxmox stale-source sweep, retire); `discovery/genericApiSync.ts` (mark + clear off, retire on); `discovery/dhcp/staleFirewalls.ts` (Phase 2a gates + their cascaded switches / APs) and `discovery/dhcp/staleManagedDevices.ts` (Phase 2b) — `markAssetSourcesMissing`; `assetSourceService.listAssetSourcesForDisplay` (`listShownRetiredSources`).

**Invariants:**
- Display only. A stamped row keeps counting everywhere it counted; a retired copy is read by nothing but the Sources tab. Never add a reader that treats either as a claim — or as NOT a claim — without revisiting rule 200.
- `markSourcesMissing` keeps the FIRST time (only `missingSince: null` rows are stamped); `retireSourceRows` carries that stamp into the copy, else uses the sweep's time.
- One copy per (sourceKind, externalId): a re-retirement deletes the old copy first. Copy + delete commit together per 500-row chunk.
- A copy is hidden while a live row with its identity exists anywhere.

**When changing this:**
- A new disappearance sweep: retire (if it deletes rows) or mark (if it leaves them), and clear on reappearance; behind the same guards as its decommission.
- Keep `tests/integration/assetSourceAbsence.test.ts`, `tests/integration/genericApiSync.test.ts` and the `sweepArcAbsence` cases in `tests/unit/discoveryEngine.test.ts` green.

---

## services/assetSourceService.ts

**What it owns:** The server half of the asset details **Sources** tab, moved out of `routes/assets/sources.ts` (CQ-B062 slice 2): the per-discovery-source view, splitting one source off into a new asset, and the operator-driven merge with its audit Event and conflict settling. The route keeps only Zod validation and the merge body's "this" / "other" -> canonical / ghost translation.

**Public API:** `listAssetSourcesForDisplay(id)`, `splitAssetSource(id, sourceId, actor)`, `mergeAssetsAudited({ canonicalId, ghostId, fieldWinners, dependencyWinner, canManageIntegrations, actor })`.

**Cross-service deps:** assetMergeService (`mergeAssets`), duplicateIpConflictService (`repointDuplicateIpConflicts`, `reconcileDuplicateIpForAddresses`), duplicateSerialConflictService (`repointDuplicateSerialConflicts`, `settleDuplicateSerialConflictsAfterMerge`), assetDetailReadService (`assertAssetExists`), assetSourceAbsenceService (`listShownRetiredSources`, rule 200), eventLogService (`logEvent`), utils/assetProjection (`projectAssetFromSources`), utils/assetSourceState (`deriveAssetSourceState`), utils/workloadSources.

**Used by:** `src/api/routes/assets/sources.ts — GET /assets/:id/sources, POST /assets/:id/sources/:sourceId/split, POST /assets/:id/merge`.

**Invariants:**
- The source view sorts identity-first (entra, intune, ad, the Fortinet kinds, snmp-sysdescr, fortinet-live), unknown kinds at 50, `manual` last, and collapses rows to one per (sourceKind, integrationId), keeping the newest — a churned `fortigate-endpoint` MAC must not render as several cards. Both halves live in `utils/assetSourceOrder.ts`, shared with the Assets table's Sources column (`assetListService.shapeListSources`, rule 199): change them there, never locally.
- Rule 200: a row stamped `missingSince` reads `state: "missing"` (`missingSourceState`) in place of its own verdict; `AssetSourceRetired` copies (`listShownRetiredSources`) follow the live rows with `retired: true`, skipped when a live card of the same (kind, integration) is shown. A retired entry's id is not an AssetSource id — it cannot be split, and the merge dialog filters them out of its ranking.
- A split refuses a `manual` source and an asset's only source (409); the new asset and the moved source are one transaction, so no AssetSource is ever left pointing at an asset that was never created. Writes `asset.split`.
- The merge moves the duplicate-serial and duplicate-ip cards off the absorbed row BEFORE `mergeAssets` deletes it (rules 83 and 40(i)), writes `asset.merged`, then settles both card kinds AWAITED; a settle failure is logged and never fails a merge that already committed.
- The merge orchestration lives here, not in assetMergeService, because both conflict services import assetMergeService.

**When changing this:**
- A new source kind: give it a place in the view's ORDER table and a branch in the split's assetType / tag mapping, or it sorts at 50 and splits as `other`.
- Keep `tests/unit/assetSourceService.test.ts` and `tests/integration/assetMerge.test.ts` green; the second is the HTTP contract.

---

## services/assetSightingService.ts

**What it owns:** Records DHCP-only (asset, FortiGate) sightings to drive quarantine fan-out targeting.

**Public API:** `recordSightings(), computeFreshestGateChanges(), getSightingsForAsset(), getSightingsForDisplay(), getQuarantineCandidates(), getSightingSettings(), updateSightingSettings()`

**Cross-service deps:** `eventLogService` (`buildFirewallChangedEvent` + `logEventsBatch` — the `asset.gateway_firewall.changed` audit row), `utils/assetSourceLocation.bareFortinetDeviceName` (device-name normalization), `assetUpstreamService.resolveFirewallRefsByName` + `utils/cidr.cidrContains` (`getSightingsForDisplay` only).

**Used by:** `src/services/discovery/dhcp/dhcpMacAssociation.ts — batch-record sightings after DHCP discovery sync (syncDhcpSubnets Phase 6)`, `src/api/routes/assets/sources.ts — GET /assets/:id/sightings via getSightingsForDisplay (the Sources tab's Firewall Sightings table and the Quarantine tab's copy)`, `src/services/assetQuarantineService.ts — fan-out targeting within quarantineAsset()`

**Invariants:**
- Sightings are keyed by `(assetId, fortigateDevice, source)` (migration `20261103090000_sightings_per_binding_kind`): a gate holding both a lease and a reservation for the device keeps a row for each, so Firewall Sightings shows both. Within a batch the latest `seenAt` per key wins. Until 2026-11-03 the key was (asset, gate) and `dhcp_reservation` won a tie, which hid the lease — often the address the device was actually using.
- Readers that want "the gate" must take the freshest row PER GATE: `getQuarantineCandidates` collapses by gate (one quarantine push per gate; the gate key is `computeFreshestGateChanges`' — integration prefix stripped, case folded — so "fmg:GATE" and "GATE" are one gate, 2026-11-16), and the dependency / search / upstream readers already order by `lastSeen`. `assetMergeService`'s side-table move keys sightings on `["fortigateDevice", "source"]`.
- `getSightingsForDisplay()` decorates each row with its network (`subnetName` / `vlan` / `subnetId` / `subnetCidr`: the network on the SAME gate whose CIDR holds the row's IP — the VLAN cell's Open network passes the row's IP as `focusIp` plus `subnetCidr` so the panel lands on that row) and `fortigateAsset` (the gate name resolved through `fortinetParentKey`, or null) — three queries whatever the row count. The table's FortiGate and VLAN cells open those; an unresolved one stays text.
- `getQuarantineCandidates()` filters by `sightingMaxAgeDays` Setting (default 180; 0 = no filter); stored rows never auto-prune.
- Only DHCP evidence qualifies (transit via System tab interface scrape intentionally excluded per design).
- Every caller of `recordSightings()` must dedupe + normalize before passing; batch upsert handles dedup again for safety.
- **Gateway-change audit** (`computeFreshestGateChanges`, pure + unit-tested): "freshest" is max `lastSeen` across the asset's rows — the SAME rule `syncEndpointDependencyEdges` uses to pick an endpoint's parent gate, so the event tracks the value that drives dependency suppression. A gate move INSERTS a row (the unique key includes `fortigateDevice`) and nothing prunes the old one; two rows on one gate fold to that gate's max before the comparison, which is why the question is "which row is freshest" rather than "which exists". Three deliberate silences: no prior rows = first sighting, not a move; device names compare through `bareFortinetDeviceName` + case-fold; and the **takeover guard** — nothing is reported while the incumbent gate is ALSO refreshed in the same batch, because a device holding live leases on two gates has both rows stamped to ~now every run and would otherwise tie-flip an event every cycle forever. Cost of the guard: a real move reports once the old gate stops handing out the address, up to the old lease's life later.
- `SightingInput.assetHostname` is supplied by the CALLER (which already holds the asset row) purely to name the audit event — this service must never query assets to label them.
- Detection is wrapped in its own try/catch on both halves (pre-read and emit): `recordSightings` never throws, and an audit failure must not change that.

**When changing this:**
- Check `assetQuarantineService.ts` `quarantineAsset()` for sighting-filter logic (max-age, integration scoping).
- Verify the `dhcp/dhcpMacAssociation.ts` (syncDhcpSubnets Phase 6) call site still matches expected SightingInput shape.
- Review Settings UI (assets.html) sighting age control and max-age tooltip.
- Ensure `pruneOldHistory` job (if added) respects Setting-backed retention separately from max-age filter.

---

## services/duplicateSerialConflictService.ts

**What it owns:** Both serial Conflict flavours end to end (business rule 83) — `serial-two-controllers` (one managed device on the roster of two controller FortiGates) and `duplicate-serial` (one serial on two Asset rows) — plus the write path that makes the first one detectable at all (`recordControllerClaims`, the `AssetControllerClaim` rows discovery re-asserts per pass). Sibling of `duplicateIpConflictService` (same sweep shape, same raise/refresh/auto-close lifecycle, same dedup-on-dismissal convention); it lives here rather than with the IPAM services because its subject is asset identity, not address space.

**Public API:** pure — `isUsableSerial(raw)` (RE-EXPORTED from `utils/serialNumber.ts`, which now owns the list, the length floor and the repeated-character shape; this service was the first caller and is no longer the only one), `controllerKeyFor(claim)`, `claimFoldKey(claim, ctx)`, `groupContestedSerials(claims, cutoff, ctx?)`, `claimantSetKey(claimants)`, `groupDuplicateSerialAssets(rows)`, `memberSetKey(members)`, `pickPrimaryMemberId(members)`, `resolveMergeTargets(members, survivorId, rawAbsorbIds)`, `freshnessCutoff(now?)`, `conflictSerialOf(conflict)`, `conflictClaimantsOf(conflict)`, `conflictMembersOf(conflict)`, `serialClaimRejectMessage(conflict)`, `duplicateSerialRejectMessage(conflict)`; DB — `recordControllerClaims(inputs)`, `pruneStaleControllerClaims(now?)`, `loadFreshControllerClaims(cutoff)`, `loadControllerContext(claims)`, `loadDuplicateSerialAssets()`, `reconcileSerialConflicts(now?)` (the job's entry point), `mergeDuplicateSerialAssets(conflict, survivorAssetId, absorbIds, actor)`, `repointDuplicateSerialConflicts(fromAssetId, toAssetId)` + `settleDuplicateSerialConflictsAfterMerge({ survivorAssetId, absorbedAssetId, survivorLabel, actor })` (the two hooks `POST /assets/:id/merge` calls around `mergeAssets`), `absorbDuplicateSerialGroup(canonical, ghosts, actor)` (the automatic serial merge's executor), `logSerialClaimDismissal(conflict, actor)`, `logDuplicateSerialDismissal(conflict, actor)`, `logScanFailure(err)`. Constants `SERIAL_CLAIM_COLLISION_REASON`, `DUPLICATE_SERIAL_COLLISION_REASON`, `CLAIM_FRESH_DAYS`, `CLAIM_PRUNE_DAYS`, `CLAIM_EXCLUDED_STATUSES`, `MAX_PLAUSIBLE_DUPLICATES`, `EMPTY_CONTROLLER_CONTEXT`.

**Cross-service deps:** `prisma`, `logEvent` (eventLogService), `mergeAssets` (assetMergeService — the merge verb delegates rather than re-implementing an absorb), `repointDuplicateIpConflicts` + `reconcileDuplicateIpForAddresses` (duplicateIpConflictService — the automatic merge settles a rule 40(i) card the same way the route does), `utils/fortinetParentKey` (`buildInfraParentIndex` / `resolveInfraParentAsset` / `normalizeSerialKey` / `normalizeNameKey` — controller resolution goes through the shared resolver, never a hostname compare).

**Used by:** `src/jobs/detectSerialConflicts.ts` (30-min sweep, scheduler role), `src/services/conflictRecheckService.ts` (`reconcileSerialConflicts` on demand, web role), `src/services/discovery/dhcp/managedSwitchesAps.ts` (`syncDhcpSubnets` Phase 3b — the FortiSwitch and FortiAP loops collect claims through a local `noteControllerClaim` and flush once with `recordControllerClaims` before Phase 4), `src/api/routes/conflicts.ts` (the duplicate-serial branch of `POST /:id/merge`), `src/api/routes/assets.ts` (`POST /:id/merge` — repoint before, settle after), `src/jobs/mergeDuplicateHostnameAssets.ts` (the serial pass → `absorbDuplicateSerialGroup`), `src/services/conflictResolutionService.ts` (imports both reason constants + both dismissal loggers for the accept-refusal and reject branches). Frontend readers: `renderSerialClaimConflictCard` / `renderDuplicateSerialConflictCard` in `public/js/events.js` and the reason labels in `public/js/widgets/conflictQueue.js`.

**Invariants:**
- ONE pending conflict per SERIAL per flavour, never per pair; extra pending rows on one serial are auto-closed as stranded (the duplicate-IP convention).
- `AssetControllerClaim` is evidence, never a projection input — `projectAssetFromSources` does not read it and no claim decides which controller wins. Discovery's last-writer-wins stamp is deliberately untouched (rule 83's report-only scope).
- Claims are written ONCE PER PASS in batched `$transaction` chunks of 200, not per device — the switch/AP loops already carry several awaits per device and 2000 managed devices must not add 2000 more.
- Recording a claim is best-effort: `recordControllerClaims` swallows and logs a chunk failure, and the discovery call site wraps it again. A run that reports inventory must never fail because a report's evidence could not be stored.
- A claim counts only while fresh (`CLAIM_FRESH_DAYS` = 2). That is what auto-closes a completed device move, and it is SHORTER than duplicate-IP's 7 on purpose — a controller claim is re-asserted by every discovery pass, an address claim is not.
- **A retired controller is not a claimant (rule 83(c))**: `loadControllerContext` also returns `statusByAssetId` (one `findMany` over the resolved controller assets — bounded by firewall count), and `groupContestedSerials` drops a claim whose controller asset is `decommissioned` / `disabled` before the fold. The field is optional so hand-built contexts apply no filter.
- **HA folds to one claimant**: claimants are grouped by the firewall ASSET they resolve to (`claimFoldKey`), because every cluster member serial maps to one asset through its own `fortigate-firewall` AssetSource row. The same fold absorbs a gate re-registered under a second FMG device entry. Resolution order is `loadControllerContext`: the AssetSource serial map first, then `resolveInfraParentAsset` for name-keyed claims — never `Asset.hostname` matching (see `cross-cutting/fortinet-parent-key-resolution.md`).
- `controllerKey` is the upper-cased controller serial, else `name:<lower-cased device name>`. The prefix is load-bearing: without it a name could collide with a serial.
- Status filter is `CLAIM_EXCLUDED_STATUSES` (`decommissioned` / `disabled`) — deliberately NARROWER than duplicate-IP's `UNMONITORABLE_STATUSES`, because a `storage` or `quarantined` device still holds map placement and region tags and still changes owner. Do not "fix" this to match rule 40(a).
- A serial only counts when `isUsableSerial` accepts it (SMBIOS placeholders, < 4 chars, single repeated character) — the SAME test `utils/assetProjection.ts` applies to every `SERIAL_RULES` pick and the agent applies before it sends, so by the time this sweep runs a placeholder should never have become an `Asset.serialNumber` in the first place; this remains the backstop for rows written before that guard existed and for any source that bypasses the projection. A duplicate group larger than `MAX_PLAUSIBLE_DUPLICATES` (8) is treated as a vendor default rather than a device recorded nine times.
- Accept is REFUSED for both flavours (`acceptAssetConflict` throws 400). `serial-two-controllers` has NO resolution verb at all — the fix is on the gates; `duplicate-serial`'s verb is the merge.
- Re-raise suppression: a REJECTED row suppresses the same CLAIMANT set (contested) or the same MEMBER set (duplicate); a changed set raises anew.
- Auto-close convention matches the sibling sweeps: `status="rejected"`, `resolvedBy="system:auto-resolved"`.
- `mergeDuplicateSerialAssets` re-points `Conflict.assetId` at the survivor BEFORE the first merge — deleting an absorbed asset cascades to conflicts pointing at it — takes NO field winners, and delegates to `mergeAssets`.
- **A merge made anywhere else must settle the card too.** The card's own *Review & merge* opens the asset Merge modal, which merges through `POST /assets/:id/merge`, not the conflict verb — and until 2026-09-22 that left the card listed, showing the deleted record, until the next 30-minute sweep closed it as `system:auto-resolved` (or cascade-deleted it outright, unaudited, when the card was filed on the absorbed asset). The route now calls `repointDuplicateSerialConflicts` BEFORE `mergeAssets` and AWAITS `settleDuplicateSerialConflictsAfterMerge` after it, which closes a card whose serial no longer groups as `accepted` by the operator (the merge WAS the resolution) and refreshes the member snapshot of a 3+ group that still stands. Both verbs share the private `settleDuplicateSerialConflict`, so they cannot disagree about when a card is resolved. A new merge entry point needs the same two calls.
- **The serial pass refuses two hosts reporting one serial** (rule 83(d), 2026-12-03): `decideDuplicateSerialGroup` returns `skip` when any two rows differ in both short hostname and `ipAddress` (cloned virtual appliances; three NetScaler VPX VMs were folded into one on prod). The job logs `duplicate-serial-merge: skipped` and the card is left for the operator.
- **The automatic serial merge goes through `mergeAssets`, never `mergeDuplicateHostnameGhost`** (`absorbDuplicateSerialGroup`, 2026-09-22). The serial pass shipped using the hostname pass's placeholder-ghost executor, whose delete cascades the ghost's `AssetSource` rows and its `ManagedAgent`; a duplicate-serial group is usually two AUTHORITATIVE records (Entra/Intune beside a Polaris Agent), so that stripped a directory identity and unenrolled the agent. It also repoints and settles both card flavours (actor `system:duplicate-serial-merge`). When both records carry a `ManagedAgent`, the absorbed one's still cascades — `mergeAssets` moves an enrolment only onto a survivor that has none.
- Reconcile is idempotent: a fleet with no serial trouble issues zero writes beyond the claim prune.

- `mergeDuplicateSerialAssets(…, actor, { canManageIntegrations })` runs `assertMergeTokenSafe` for every ghost before writing (rule 111(c)): a hand-made record typed with a firewall's serial cannot absorb it and keep its own address. `absorbDuplicateSerialGroup` (the hostname-merge job) is a system merge and unchecked.

**When changing this:**
- The `proposedAssetFields` shapes are read by both card renderers in `events.js`, the `conflictQueue` widget subtitles and `resolveMergeTargets` — change them together.
- The duplicate-serial card reuses the duplicate-IP merge WIRING in `events.js` (`[data-dupip-merge], [data-dupserial-merge]` in one `querySelectorAll`, wording switched off the attribute). A new action needs both the renderer and that block.
- Merge is `assetMerge:write` on every path (its own key from 2026-11-03), matching rule 40's level and `POST /assets/:id/merge`.
- Adding a `sourceKind` to the claim write (a third managed-device kind) means adding it to the discovery call sites AND to the card's kind label.
- Both flavours stamp `conflict.detected`; the baseline "IP conflict detected" automation subscribes to that action string, so its seeded description names them. A new action string would silently un-alert the feature.
- The duplicate-serial scan's SQL names raw columns (`assets`); a rename in `prisma/schema.prisma` needs a matching edit here. Reads only — never add writes to it (it bypasses the `db.ts` extensions).
- `CLAIM_FRESH_DAYS` is the auto-close clock. Lengthening it keeps finished moves on the queue; shortening it below a slow install's discovery interval closes real conflicts between passes.

---

## services/assetUpstreamService.ts

**What it owns:** `resolveAssetUpstream(assetId, {includeFirewall, includeSubnetGate})` — turning the three UPSTREAM device NAMES the asset-details General tab renders (Last Seen Switch / AP / Firewall) into the Asset rows behind them, so those rows can carry verbs (open the device, open its HTTPS UI, SSH to it) instead of being text an operator re-finds by hand in the Assets list. Since 2026-09 it also answers the firewall row for a device NO gate has ever sighted, from IPAM (business rule 55). Since 2026-11-04 a managed FortiSwitch / FortiAP's firewall row is its CONTROLLER gate, and a sighting whose gate is gone is passed over.

**Public API:** `resolveAssetUpstream`, `resolveFirewallRefsByName(names)` (gate device names → firewall `UpstreamAssetRef`s in one candidate query; an unresolved name is absent from the map — used by `assetSightingService.getSightingsForDisplay`), the pure `splitLastSeenSwitch` and `pickFirewallEntry`, and the `AssetUpstream` / `UpstreamEntry` / `UpstreamAssetRef` types.

**Cross-service deps:** `utils/fortinetParentKey.ts` (`parentAssetWhereOr` + `buildInfraParentIndex` + `resolveInfraParentAsset` — the shared precedence, never a bare hostname match), `fortinetManagementAccessService.shapeManagementAccessForClient` (the four fields the client's remote-access gate reads), `ipUpstreamChainService.resolveOwningGateContexts` (the IPAM fallback — the same resolver the rule 45 sweep and the endpoint dependency tier use). Reads `Asset` + `AssetFortigateSighting` + (via that resolver) `Subnet` directly; writes nothing.

**Used by:** `src/api/routes/assets.ts — GET /api/v1/assets/:id/upstream` (gated `assets:read`, `includeFirewall` from `hasPermission(req, "assetsQuarantine", "read")`, `includeSubnetGate` from `hasPermission(req, "subnets", "read")` — two DIFFERENT grants, because the two answers come from two tables) and `services/assetDetailReadService.ts → connections` (the AI assistant's asset read, same two gates). `public/js/assets.js → _mountAssetViewAsyncSections` is the UI consumer.

**Invariants:**
- **2026-11-14 (CQ-T010 batch 8):** a firewall gets `{ switch: null, ap: null, firewall: null }` even when its own `lastSeenSwitch` / `lastSeenAp` are set; and a shared switch / AP name's scope (rule 91) puts the device's OWN controller first in `gateIds` (then the sighted gate, then the IPAM gate) — before, a controller-managed device's scope had no gates at all.
- **2026-11-16:** switch / AP candidates exclude `decommissioned` / `disabled` (`EXCLUDED_LIFECYCLE_STATUSES`, as `interfaceTopologyService`), so a replaced unit's retired same-name twin no longer forces the rule-91 collision path; a controller that resolves to a decommissioned firewall is answered with `asset: null` (the stamped name stays); and with `includeSubnetGate` false the IPAM owning gate is not read as collision scope either.
- **A managed FortiSwitch / FortiAP is answered by its controller** (`assetType` `switch` / `access_point` with a `fortinetTopology.controllerSerial` / `controllerFortigate` stamp): resolved serial-first through `fortinetParentKey`, `source: "controller"`, no `lastSeen`. No sighting or IPAM query runs for it, and it needs no `assetsQuarantine` grant (the stamp is on the asset row), so `visibility.firewall` is true for it regardless. Why: sightings come only from DHCP bindings and are never pruned, so a statically-addressed AP under a replaced gate named the deleted gate forever while its Location already showed the new one.
- **The sighting half names the newest sighting whose gate Polaris still holds** (`pickFirewallEntry`): walk newest first, stop at the first `fortigateDevice` that resolves to a non-`decommissioned` firewall Asset; none ⇒ the IPAM entry; no IPAM entry either ⇒ the newest name, unresolved (the pre-2026-11-04 answer, so an install whose gates are not Assets reads as before). A newer sighting still always outranks an older live one; an unresolved name is skipped only because the alternative is naming a gate that no longer exists. Scans at most `SIGHTING_SCAN_LIMIT` (50) rows — an asset carries one per gate × binding kind.
- **Unresolved is a state, not an error** — `{name, asset: null}`. An unadopted switch, a gate another integration hasn't discovered yet and a decommissioned AP all land there legitimately, and the UI keeps rendering the name as plain text.
- **Resolution rides `fortinetParentKey`, and it has to.** The sighting carries FortiManager's DEVICE NAME, which is under no obligation to match the gate's own hostname; hostname-only matching is the failure that silently unparented every switch on this install once.
- **One index over every candidate, and a SHARED name is scoped (business rule 91).** The resolver filters same-named candidates by type before counting, so a switch sharing a gate's hostname no longer shadows it (the reason this used to build one index per asset type). When the switch / AP name collides — several candidates of that type carry it, the per-site `switch-id` of a FortiLink fleet — the service loads, in one `Promise.all` and only then, the candidates' controller gates (`parentAssetWhereOr` over their `controllerSerial` / `controllerFortigate` stamps), the switches whose `AssetMacTableEntry` holds this asset's MAC (`learned`, 48 h), and the IPAM owning gate even when a sighting exists (as SCOPE only — the firewall ROW keeps its evidence-over-inference rule). Scope = `{ preferIds: MAC-table switches, gateIds: [sighted gate, IPAM gate] }`. Nothing decisive ⇒ `asset: null` and the row stays text — never the first row returned.
- **Never resolves to the asset being viewed** (`id: { not: assetId }`) — a switch whose own `lastSeenSwitch` reflects itself must not link to its own page.
- **All three are null for an `assetType: "firewall"`** and no sighting query runs: a gate is the thing doing the sighting, and the General tab hides the rows for one.
- **One candidate query for all three names**, each branch type-scoped — never a query per name, and never `findFirst` with an OR (which gives no control over which match comes back).
- `visibility.firewall` says whether the sighting half was consulted, so a caller without `assetsQuarantine:read` reads "not shown" rather than a confident "no gate has ever seen this device" (the `/ip-context` precedent); `visibility.subnetGate` does the same for the IPAM fallback, which rides `subnets:read` instead.
- **The IPAM fallback is a FALLBACK, and is labelled** (business rule 55). It is ANSWERED only when no sighting names a gate Polaris still holds, and only for a non-firewall, non-controller-managed asset with an address — it is QUERIED whenever such an asset has an address, since any sighted gate may turn out to be gone (one extra lookup on a slide-over open). The entry carries `source: "subnet"` + the containing `subnetCidr` and deliberately NO `lastSeen` — an inference has no moment, and a row headed "Last Seen" must not print one for a device nothing has seen. A sighting-sourced entry now carries `source: "sighting"` explicitly rather than by omission.
- **The fallback yields nothing when the gate has no Asset row.** The row exists to carry verbs; with no row there is neither a verb nor a name worth printing (unlike the sighting half, which always has FMG's device name to show). It resolves by id in the SAME candidate query as the other branches, not a second round trip.
- **`ipContextService.pickNamedGate` ranks these two sources the OPPOSITE way** (subnet above sighting) and that is deliberate, not drift: that panel answers "what is at this address today", where the serving gate wins; this row answers "where was this last seen", where evidence wins. One shared resolver underneath so the gate-identification precedence cannot diverge.

**When changing this:**
- If `lastSeenSwitch`'s `"<switch>/<port>"` format ever shifts, update `splitLastSeenSwitch` here (which `connectionPathService`'s `parseLastSeenSwitch` delegates to) AND `switchNameFromLastSeenSwitch` in `dependencyTreeService.ts` — two parsers of one column.
- Adding a fourth upstream row means one more type-scoped branch in the same query, not a second round trip.
- The firewall row now has THREE sources (controller, sighting, subnet). Anything that changes which one wins is a business rule 55 change — amend the rule, not just the code, and keep the `source` field on the wire: `public/js/assets.js → _upgradeUpstreamRow` renders the "(owns <cidr>)" suffix off it, and a row that silently loses the label reads as evidence it isn't.
- If the shape of `UpstreamAssetRef` grows, remember the browser gates verbs through `_assetMgmtAccess` — add the field there rather than branching on `assetType` in the row renderer.

**Tests:** `tests/integration/assetUpstream.test.ts` (resolution against a real DB: switch by serial, AP by hostname, firewall by FMG device name with a mismatched hostname; unresolved; self-link refusal; the firewall gate; an AP answered by its controller over a deleted gate's sighting; a switch's controller by serial; a newer sighting on a gone gate passed over), `tests/integration/ipamOwningGateUpstream.test.ts` (the IPAM fallback: it answers when nothing sighted the device, a sighting outranks it, the `subnets:read` withholding, an unknown address, and a gate with no Asset row), `tests/unit/assetUpstream.test.ts` (the splitter; `pickFirewallEntry`'s gone-gate / decommissioned / IPAM / unresolved ranking), `tests/unit/assetUpstreamRowsDom.test.ts` (the rows + menus).

---

## services/assetVipService.ts

**What it owns:** `resolveAssetVips(assetId)` — the firewall VIPs and load-balance virtual servers that PUBLISH one asset, for the asset-details General tab's VIP rows: the external address the device answers on, and the gate the VIP is configured on. Before it, the external address of a published server was reachable only by finding its reservation in Networks and reading the VIP badge's tooltip.

**Public API:** `resolveAssetVips(assetId)`, the pure `parseVipInfo(raw)`, and the `AssetVips` / `AssetVipEntry` / `AssetVipRole` types.

**Cross-service deps:** `subnetService` (`buildIpContexts` — containment + the active reservation per address), `utils/fortinetParentKey` (`parentAssetWhereOr` + `buildInfraParentIndex` + `resolveInfraParentAsset`).

**Reads:** `Asset` (+ `AssetAssociatedIp` via `associatedIpRows`), `Subnet` (through `buildIpContexts`), `Reservation.vipInfo`.

**Writes:** nothing — no device I/O, no rows, no Events. Every fact is one discovery already stamped (syncDhcpSubnets Phase 3c, `discovery/dhcp/vipReservations.ts`, writes `Reservation.vipInfo` = `{ name, device, extip, role, isVirtualServer }` for the VIP's external IP, each mapped IP and each virtual-server realserver).

**Used by:**
- `src/api/routes/assets/telemetry.ts → GET /api/v1/assets/:id/vips` — the only caller. Gated `assets:read` AND `reservations:read`, chained (the `/assets/:id/contacts` precedent: reading it exposes IPAM content).
- `public/js/assets.js → _mountAssetViewAsyncSections` + `assetVipRowsHTML` — the General-tab rows.

**Invariants:**
- **Containment goes through `buildIpContexts`, never a fresh `cidr >>= ip` query** — the same rule `ipContextService` states, for the same reason: a second implementation would let this row disagree with the View-Lease button about which reservation belongs to an address. The reservation IDS that helper returns are what the `vipInfo` read is keyed on, which is also what stops a same-address reservation in a subnet that does NOT contain the asset's address from contributing a row.
- **The gate NAME resolves through `utils/fortinetParentKey.ts`, never against `Asset.hostname`.** `vipInfo.device` is FortiManager's device name (discovery copies it straight off the VIP's owning device), so the hostname match is exactly the conflation that module exists to prevent.
- **Unresolved is a state, not an error** — `asset: null` with the name kept. A VIP on a gate Polaris holds no Asset row for is still worth naming, and the row renders the name as plain text.
- **The DISPLAYED gate name is the VIP config's spelling**, not the resolved asset's hostname (which rides the link's `title`) — the `assetUpstreamService` posture, and what an operator comparing the row against the FortiGate config needs.
- **ASSOCIATED addresses count, not just the primary one.** A multi-homed server can be a VIP target on one interface and a virtual-server pool member on another; each address contributes its own entry, and the entry names the address it was found on so the rows stay readable.
- **One reservation per (subnet, address) means ONE VIP per address** — a server published through several VIPs on one address shows the most recently discovered one, because that is all the schema records. Not a bug to work around here: fixing it means a VIP table, not a second lookup. That table now exists (`FirewallTranslation`, rule 215, `firewallTranslationService`); this row still reads the stamp.
- **`parseVipInfo` rejects a stamp missing the VIP name or the gate name** (the two halves the row exists to answer) and tolerates a missing `extip`; an unrecognized `role` falls back to `"mapped"`, the reading that understates rather than asserting something about the device's exposure that nothing checked.
- **One query per stage, never per address or per gate** — the asset + its associated IPs, one containment join, one `vipInfo` read, one candidate query over every distinct gate name.

**When changing this:** a new `vipInfo` field means `parseVipInfo` AND the row renderer — the blob is written in three places in `discoveryEngine.ts` Phase 3c (create, VIP-rename refresh, DHCP-collision update) and all three must stamp it or the row shows it only for VIPs discovered since. If the VIP badge in `public/js/ip-panel.js` and this row ever disagree about what a stamp means, they are reading the same column and one of them is wrong. A caller that wants the gate's VERBS (Open HTTPS / SSH) needs `shapeManagementAccessForClient` on the ref, the way `assetUpstreamService` does it — the row deliberately carries only a link today.

**Tests:** `tests/integration/assetVips.test.ts` (against a real DB: the gate resolved by FMG device name with a mismatched hostname, an unresolved gate, associated addresses, a same-address reservation in a non-containing subnet, the `reservations:read` gate, 404), `tests/unit/assetVipService.test.ts` (`parseVipInfo`), `tests/unit/assetVipRowsDom.test.ts` (the rows).

---

## services/firewallTranslationService.ts

**What it owns:** a FortiGate's own VIPs and virtual servers as stored rows (business rule 215) — the write discovery makes each run and the read behind the asset Translations tab. Before it a VIP lived only as a `Reservation.vipInfo` stamp, so one whose address sat in no known network was lost, and ports / protocol / interface were never kept.

**Public API:** `translationRowsByDevice(vips)` (pure: discovery's `DiscoveredVip[]` → rows bucketed by lower-cased device name; a repeated vdom|name keeps the first; no `detail` falls back to the first-IP shape), `planTranslationWrites(existing, incoming)` (pure: `{ upserts, deleteIds, added, removed }`), `persistFirewallTranslations({ integrationId, vips, answeredDevices, deviceSerials, log })` → `{ gatesWritten, rowsWritten, unresolvedDevices }`, `readFirewallTranslations(assetId, { includeNetworks })` → `{ translations, collectedAt, networksIncluded, source }` or null; types `TranslationRow`, `TranslationPlan`, `PersistTranslationsResult`, `TranslationsResult` (the row shapes inside it stay module-private).

**Cross-service deps:** `subnetService` (`networksForAddresses` — the gate-aware network per `ip|gate`), `eventService` (`logEventsBatch`), `fortimanagerService` (the `DiscoveredVip` / `VipDetail` / `VipRealServer` types), `utils/cidr` (`parseIpv4Range`, `parseRangeFirstIp`, `isValidIpv4`).

**Reads:** `AssetSource` (`sourceKind = "fortigate-firewall"`, externalId = serial), `FirewallTranslation`, `Asset` + `AssetAssociatedIp` (the device at each address), `Integration.type` (the read's `source`).

**Writes:** `FirewallTranslation` (one `$transaction` per answered gate: `deleteMany` of the names gone + an `upsert` per row on `assetId_vdom_name`); `Event` `asset.translations.recorded` (a gate's first fill, count only) / `asset.translations.changed` (added / removed names, 20 each).

**Used by:**
- `services/discovery/discoveryEngine.ts` Phase 7.5c — right after `persistRunArpTables`, Fortinet integration types only, when `vipInventoriedDevices` is non-empty; `deviceSerials` built from `result.devices`.
- `src/api/routes/assets/telemetry.ts → GET /api/v1/assets/:id/translations` (`assets:read`; `includeNetworks` = the caller holds `subnets:read`).
- `public/js/assets-network.js → _renderAssetTranslations` and `public/js/mobile/asset-detail.js → drawTranslationsPage`, through that route.

**Invariants:**
- **Replace only gates that answered.** `answeredDevices` is `vipInventoriedDevices`; a gate whose VIP read failed is never touched, the rule-77 guard.
- **The gate resolves device name → serial → `fortigate-firewall` source, never by hostname** (`utils/fortinetParentKey.ts` explains why). An unresolved name is counted, not an error.
- **Never throws** — a failed write is logged and the run goes on; one gate's failure does not stop the rest.
- **Device and network are read-time lookups, never stored.** The primary address wins over an associated one; two assets at one address name neither; a range of up to 256 addresses is expanded for a device count only.
- **Network is absent, not null, without `subnets:read`** — null means "no network holds it" and the UI says *Not in IP management*.
- **Scale:** two fleet-wide reads per run (sources, held rows), then one transaction per answered gate; the read is one asset query over every address and one batched network lookup.

**When changing this:** a new VIP field means `FIREWALL_VIP_FIELDS` (fortigateService, shared by both transports), `parseVipDetail`, the model + a migration, `translationRowsByDevice` and both renderers; update the FortiGate / FMG presets in `public/js/integrations-query.js` (`fortinetQueryPresets.test.ts` pins them). Phase 3c and `vipInfo` are separate — keep `DiscoveredVip.mappedips` / `realservers` in their first-IP shape.

**Tests:** `tests/unit/firewallTranslationService.test.ts`, `tests/unit/fortiosDiscoveryFormats.test.ts`, `tests/unit/assetTranslationsTabDom.test.ts`, `tests/unit/mobileAssetTranslations.test.ts`.

---

## services/vlanNameService.ts

**What it owns:** VLAN NAMES for one asset — what lets the Interfaces table's Native / Tagged VLAN columns, the interface slide-over's VLAN card and the MAC Table show `Users_VL30` as a pill instead of `30` (the number rides the pill's hover). And the MAC Table's VLAN fill for rows the switch reported without one.

**Public API:** `getVlanNamesForAsset(assetId)` → `Record<string, string>` (id as string → name; an unnamed id is absent), `fillMacTableVlans(assetId, entries, ports?)` → the entries with `vlanId` filled where it can be and `vlanInferred` on each (`ports` = preloaded port state, so a caller that already read it costs no second query), `readPortVlans(assetIds)` → asset id → ifName → `PortVlanState` in ONE `IN` query (every port — the fill's tagged-dimension test needs all of them), `portVlansFor(ports, ifNames)` → the MAC Table's per-port configured-VLAN line, for the named ports that state something.

**Cross-service deps:** `utils/vlanNames` (`vlanNamesFromInterfaces`, `mergeVlanNames`), `utils/macForwarding` (`fillAccessPortVlans`), `utils/fortinetParentKey` (`readControllerStamp` + `parentAssetWhereOr` + `buildInfraParentIndex` + `resolveInfraParentAsset`).

**Reads:** `Asset.fortinetTopology` (the controller stamp), `AssetInterface` (`ifType = "vlan"` rows of the asset and of its controller FortiGate; every row's `nativeVlan` / `taggedVlans` / `trunksAllVlans` for the fill).

**Writes:** nothing — read-only, per request.

**Used by:**
- `src/api/routes/assets.ts → GET /api/v1/assets/:id/system-info` (`vlanNames`) and `GET /api/v1/assets/:id/mac-table` (`vlanNames` + the filled `entries` + `portVlans`).
- `services/controllerChildrenService.ts → getControllerMacTable` (the GATE's names for the gate's merged MAC Table; `readPortVlans` once for every switch, then its own per-switch fill with `fillAccessPortVlans` and `portVlansFor` per switch, rather than calling `fillMacTableVlans` once per switch).
- `public/js/assets.js → _vlanPillHTML` / `_vlanOptionLabel` (Interfaces columns + filter options, `_ifaceVlanBlockHTML`, the MAC Table cell), `public/js/mobile/asset-detail.js → loadMacSheet`.

**Invariants:**
- **A VLAN is named after the interface carrying it.** Nothing Polaris collects names a VLAN otherwise; on a FortiLink switch the VLANs ARE the controller FortiGate's VLAN interfaces, which is why a switch reads its gate's rows. The asset's OWN VLAN interfaces win per id.
- **The gate resolves through `utils/fortinetParentKey.ts`, never by matching `controllerFortigate` against a hostname.**
- **A tie is never guessed.** One id under several parents with different names (VLAN 30 on the FortiLink and on port5) takes the FortiLink-parented name, and otherwise stays unnamed — the UI shows "VLAN 30".
- **The MAC fill is access-ports-only.** The BRIDGE-MIB forwarding table (the only one a FortiSwitch answers) has no VLAN at all; an access port carries exactly its native VLAN, so its rows take it, marked `vlanInferred` (dashed pill, "(inferred)" on mobile). A trunk's rows stay null. And a switch where NO port reports a tagged VLAN or trunk-all fills nothing: that is a switch whose member bitmaps were not read, where every uplink would look like an access port.
- **Stored rows are never rewritten** — the fill is presentation-time, so `persistMacTable`'s `(asset, mac, vlan)` keying is untouched.
- **Two different VLANs on a MAC Table, never merged:** the entry's VLAN (what the address was LEARNED in, possibly `vlanInferred`) and the port's CONFIGURED native / tagged set (`portVlans`, from `AssetInterface`). The UI prints the second on the port (`public/js/assets.js → _portVlansHTML`, the phone's `portVlansText`) and the first in the VLAN column; a surface that collapsed them would show a trunk's tagged list as if every MAC behind it were in all of those VLANs.

**When changing this:** a new VLAN-name source (Q-BRIDGE `dot1qVlanStaticName` for a non-Fortinet switch, IPAM `Subnet.name` by `vlan`) is a new layer passed to `mergeVlanNames` — decide its precedence against the two here. A new surface that prints a VLAN id should take the same map and `_vlanPillHTML`, not print the number.

**Tests:** `tests/unit/vlanNameService.test.ts` (own-rows-first, firewall-only gate lookup, no stamp, unknown asset, the fill skipping its query), `tests/unit/vlanNames.test.ts`, `tests/unit/macForwarding.test.ts` (`fillAccessPortVlans`), `tests/unit/assetInterfacesTableDom.test.ts` (the pills + option labels).

---

## services/controllerChildrenService.ts

**What it owns:** A FortiGate's view of its managed children — the wireless clients of every FortiAP it controls and the forwarding database of every FortiSwitch it controls, read back from the rows each child already holds. Feeds the firewall slide-over's **Wireless** / **MAC Table** tabs and the phone's **View Wireless** / **View MAC Table** pages, so "where is this MAC on the site" is answerable from the gate without opening each switch and AP.

**Public API:** `listControllerChildren(gateId, "access_point" | "switch")` → `ControllerChild[]` (hostname-ordered, natural sort); `countControllerChildren(gateId)` → `{ accessPoints, switches }`; `getControllerWireless(gateId)` → `{ accessPoints, stations, radios }` (`radios` from the file-private `readControllerApRadios(apIds)`, every controlled AP's radios with their SSIDs and latest utilization — the gate's Wireless table, business rule 204(a)); `getControllerMacTable(gateId)` → `{ switches, entries, vlanNames }`.

**Cross-service deps:** `utils/fortinetParentKey` (`controllerStampWhereOr` + `readFirewallDeviceName`), `utils/assetInvariants.EXCLUDED_LIFECYCLE_STATUSES`, `utils/macForwarding.fillAccessPortVlans`, `vlanNameService.getVlanNamesForAsset` (the gate's names), `vlanNameService.readPortVlans` + `portVlansFor`.

**Reads:** `Asset` (the gate's identity; the children by stamp), `AssetWirelessStation`, `AssetApRadio` + `AssetApVap`, `AssetApRadioSample` (one `DISTINCT ON (assetId, radioIndex)` bounded to `CHANNEL_UTIL_FRESH_MS`), `AssetMacTableEntry`, `AssetInterface` (port VLAN state for every switch with rows, via `vlanNameService.readPortVlans` — the fill AND the per-port `portVlans` line).

**Writes:** nothing — read-only, per request.

**Used by:**
- `src/api/routes/assets.ts → GET /api/v1/assets/:id/child-counts`, `/child-wireless`, `/child-mac-table`.
- `public/js/assets.js → _loadAssetChildWireless` / `_loadAssetChildMacTable` (via `childCountsP` in the panel open, which decides whether the tabs are drawn), `public/js/mobile/asset-detail.js → loadChildTablesGate` / `loadChildWirelessSheet` / `loadChildMacSheet`.

**Invariants:**
- **Children are found by the controller stamp, never by matching `controllerFortigate` against `Asset.hostname`** — `controllerStampWhereOr` (serial, FMG device name, hostname), the same filter the Device Map and peer-inferred LLDP use, so the three cannot disagree about who a gate's children are. An empty OR (a gate with no identity) returns no children without querying.
- **A fixed number of queries per request, however many children** — the children, one `IN (…)` over their rows, one port-state read, the gate's VLAN names; on the wireless side one radio read with a tight select and ONE `DISTINCT ON` over the last hour of radio samples (a gate with ~780 APs is a few thousand radio rows, never a query per AP). No per-child loop. Bounded by one gate's FortiLink / CAPWAP fan-out.
- **The VLAN fill runs PER SWITCH.** `fillAccessPortVlans` decides whether a switch reports a tagged dimension across that switch's ports; over the merged set one switch's trunks would license filling another switch's uplink rows.
- **No gate freshness stamp.** The rows are the children's; each carries its own `lastSystemInfoAt`, and polling the gate re-reads none of them (so neither surface offers a Poll button).

**When changing this:** a new child kind (a FortiExtender) is a new `ControllerChildType` and a new row source. A new column the tables show goes in the `select` here AND in the one matcher both UIs call (`PolarisAssetShared.childFilterMatches` in `public/js/asset-shared.js` — `_childFilterMatches` in `assets-network.js` wraps it, `tableFilterMatches` in `mobile/asset-detail.js` aliases it) and in each UI's call sites.

**Tests:** `tests/unit/controllerChildrenService.test.ts` (stamp OR + live-only + sort, 404, no-identity short-circuit, one-query counts, one IN query per table, the per-switch fill, the radios read), `tests/unit/wirelessTable.test.ts` (the shared tree both UIs draw), `tests/unit/mobileAssetTableSheets.test.ts` (the phone buttons + pages), `tests/unit/assetWirelessTreeDom.test.ts` (`_childFilterMatches`), `tests/unit/assetSharedModules.test.ts` (the shared matcher).

---

## services/ipUpstreamChainService.ts

**What it owns:** The IP-keyed upstream chain (business rule 45): for an asset that has an address and NO MAC, derive `lastSeenSwitch` / `lastSeenAp` by walking IP → containing subnet's owning FortiGate → THAT gate's `AssetArpEntry` → MAC → `AssetMacTableEntry` (lowest-cardinality learned port) / `AssetWirelessStation` (by MAC, or by the station's own recorded address). Every other writer of those two columns is keyed by MAC, so an asset from AD / Azure Arc / a vCenter cluster / an active scan / the operator form could never acquire them — this service reads the current-state tables those writers leave behind and joins the chain. No device I/O.

**Public API:** `resolveIpUpstreamForMaclessAssets(now?)` → `IpUpstreamChainResult` counts; `resolveOwningGateContexts(ips)` → `Map<ip, OwningGate>` (the shared "which gate owns this address" resolver — three consumers, see below); the pure `claimIsFresh`, `pickArpMac`, `pickBestSwitchPort`, `switchPortLabel`, `portKey`, `stampChanged`, `macKey`, `partitionAdoptableMacs`; `loadMaclessClaims`; `EVIDENCE_FRESH_MS`, `ADOPTED_MAC_SOURCE`.

**Cross-service deps:** `subnetService.buildIpContexts` (containment — the single most-specific-subnet SQL), `utils/fortinetParentKey` (`buildInfraParentIndex` / `resolveInfraParentAsset` — the subnet's `fortigateSerial` first, its FMG device NAME second, never a hostname match), `duplicateIpConflictService.claimIsOperatorOwned` + `CLAIM_FRESH_DAYS` (rule 40's claim model, imported rather than re-stated), `eventLogService.buildConnectionChangedEvent` + `logEventsBatch`, `utils/dbRetry.retryOnDeadlock`, `utils/chunk.chunkArray`, `utils/assetInvariants.UNMONITORABLE_STATUSES`.

**Used by:** `src/jobs/resolveIpUpstreamChain.ts` (boot + 90s, then every 10 min; scheduler role). `resolveOwningGateContexts` additionally by `src/services/assetUpstreamService.ts` (the Last Seen Firewall IPAM fallback) and `src/services/dependencyTreeService.ts` (the fourth endpoint-parent tier) — business rule 55. Keep it ONE function: three consumers re-deriving the subnet → gate precedence is the exact drift rule 41 exists to prevent.

**Invariants:**
- **MAC-less assets ONLY** (`macAddress IS NULL`). A MAC-bearing asset is already served by discovery Phase 7.5 and the FortiAP station scrape, whose label format (`<switchId>/<portName>`) differs from this one (`<hostname>/<ifName>`); a second writer would ping-pong the column every tick and audit both halves as changes forever. This job writes only what no other writer can.
- **Fortinet infrastructure is excluded** (`firewall` / `switch` / `access_point`) — their topology lives on `fortinetTopology`, the Phase 7.5 exclusion.
- **The ARP lookup is scoped to the owning gate.** With a gate resolved, only its rows count; with none, rows are accepted only when exactly ONE gate reports the address — two gates answering is the overlapping-RFC1918 case (the Phase 7.6 / rule 26 `(gate, ip)` scoping). `pickArpMac` is the pure statement of this.
- **Two MACs at one address is `"ambiguous"`, not a pick** — a duplicate on the wire is not evidence (rule 26's ARP rule).
- **Two freshness gates.** The asset's claim on the address must be current per rule 40 (`claimIsFresh`: operator-owned never expires; a discovered claim needs its `(asset, ip)` `AssetIpHistory.lastSeen`, or `Asset.lastSeen` when no history row, within `CLAIM_FRESH_DAYS`); ARP / FDB / station rows must have `lastSeen` within `EVIDENCE_FRESH_MS` (24h) — the tables are delete-replaced per scrape, so an older row means its writer stopped answering.
- **Port rank is lowest MAC cardinality** (`pickBestSwitchPort`, Phase 7.5's rule: an access port sees one MAC, the trunk above it sees fifty), then freshest, then a stable name order so ties can't flip the stamp between ticks. Cardinality comes from ONE `groupBy` bounded to the switches involved, never the fleet.
- **The derived MAC IS adopted onto the asset** (2026-09, business rule 45 as amended). Safety is `partitionAdoptableMacs`, not a Setting: the wire-level ambiguities are already refused by `pickArpMac` and the two freshness gates, so the only duplicate left to manufacture is a MAC already spoken for — refused when another asset carries it, and refused for BOTH when two candidates in one pass resolve to the same MAC (rule 40's duplicate-IP conflict is an operator decision, not a silent merge). A refusal drops the ADOPTION only; the switch/AP stamps from the same MAC still land, because a stamp is reversible and a merge is not. Adopted in the same `$transaction` as the stamps, audited as `asset.mac.adopted` (naming the address), and mirrored into `AssetMacAddress` with source `ADOPTED_MAC_SOURCE` ("ip-upstream-arp", NOT a hardware source) after the commit, bounded by `MAC_ROW_CONCURRENCY`. Adoption also ENDS eligibility — the candidate query is `macAddress IS NULL`, so a placed row leaves the candidate set rather than being re-derived every tick. **Residual, deliberate:** a gate misresolved under rule 41 or an address recycled inside `CLAIM_FRESH_DAYS` still adopts; the collision check only sees a duplicate whose other half is already in inventory.
- **Stamps are never cleared** — absence of evidence is not a move — and written only on change (`stampChanged`, case-insensitive like the station scrape's compare).
- **Writes are sorted by asset id inside `$transaction` chunks under `retryOnDeadlock`** (the documented `lastSeenAp` 3-way deadlock fix), and the `asset.switch_port.changed` / `asset.wireless_ap.changed` Events (actor `system:upstream-chain`, source `ip-upstream-chain`) are batched AFTER each commit, never inside it.
- **Set-based end to end**: one claim query (`LIMIT` `CANDIDATE_CAP`), one containment query, one firewall load, IN-chunked ARP / FDB / station queries, one device-name query, chunked updates. No per-asset awaits.

**When changing this:**
- Widening the sweep to MAC-bearing assets means first reconciling the two label formats with Phase 7.5 (`discovery/dhcp/switchArpEnrichment.ts`) and the SNMP `persistMacTable` path, or every tick emits change Events in both directions.
- **Adoption is live.** Anything that widens which rows reach it — relaxing `pickArpMac`, widening the freshness gates, accepting an unscoped gate — widens what can be merged by `mergeDuplicateHostnameAssets` and Entra's MAC cross-link. Re-read those tie rules before touching either gate, and keep `partitionAdoptableMacs` between the derivation and the write.
- Changing `resolveOwningGateContexts` changes THREE surfaces at once (this sweep's ARP scoping, the Last Seen Firewall row, endpoint dependency parents — rule 55). The last of those decides which devices suppress, so a widened match there silences alerts.
- If `lastSeenSwitch`'s `"<switch>/<port>"` shape shifts, `switchPortLabel` here joins the three parsers listed under `assetUpstreamService`.
- A fourth evidence table (e.g. a DHCP client table) goes in as another `load*Rows` + a pure picker, and its freshness rides `EVIDENCE_FRESH_MS`.

**Tests:** `tests/unit/ipUpstreamChain.test.ts` (the pure pickers and both freshness rules), `tests/unit/ipamOwningGateUpstream.test.ts` (`macKey`, every `partitionAdoptableMacs` refusal, the four-tier endpoint precedence), `tests/integration/ipUpstreamChain.test.ts` (gate scoping by FMG device name, the other-gate refusal, the two-MAC refusal, the stale claim, the MAC-bearing exclusion, the station-by-IP path, the adoption + its audit row, the held-MAC refusal that still stamps the port, and the second pass finding no candidates), `tests/integration/ipamOwningGateUpstream.test.ts` (both rule 55 consumers).

---

## services/connectionPathService.ts

**What it owns:** `resolveConnectionPath(assetId)` — endpoint → switch → … → FortiGate connection-path resolver. Walks the upward dependency chain so the Device Map topology overlay can dim everything off-path.

**Public API:** `resolveConnectionPath`, plus the `ConnectionPath` / `ConnectionPathHop` / `ConnectionHopKind` types.

**Cross-service deps:** Reads `Asset` rows directly + `AssetDependencyParent` (the same source-of-truth `dependencyTreeService` writes). Falls back to `Asset.fortinetTopology` when the dependency tree is empty.

**Used by:** `src/api/routes/assets.ts — GET /api/v1/assets/:id/connection-path`. Total 1 call site today.

**Invariants:**
- **2026-11-14:** a switch hop reached through the `fortinetTopology` fallback carries `uplinkInterface` like any other switch hop; an AP whose `parentSwitch` names no switch Polaris holds falls through to its controller instead of ending the path.
- Firewall start short-circuits: `hops = [self]`, `siteId = self.id`, `alternateUplinks = 0`.
- Switch / AP start: walk begins at self.
- Endpoint start (workstation / server / printer / other): parse `Asset.lastSeenSwitch = "<switchId>/<port>"`; resolve the switch by hostname OR serialNumber under `assetType="switch"` — `findMany`, never `findFirst`. ONE candidate is the switch. SEVERAL (business rule 91 — a per-site `switch-id`) are settled by `fortinetParentKey.resolveInfraParentAsset` with a scope loaded only then: the candidates' controller gates, the switches whose `AssetMacTableEntry` holds the endpoint's MAC (`preferIds`), and the gates that sighted the endpoint freshest-first (`gateIds`). Nothing decisive ⇒ no switch hop, and the walk never starts from a guess.
- Upward walk reads `AssetDependencyParent` rows; `source="override"` set takes precedence over `source="computed"` per the existing dependency convention. Empty override set is NOT modeled here — the resolver just sees zero parents and falls through to fortinetTopology.
- MCLAG / dual-homed parents pick the one with `monitorStatus="up"` AND most-recent `lastMonitorAt`; remaining parent count is summed across hops into `alternateUplinks`.
- Fallback to `fortinetTopology.controllerFortigate` (switch → firewall) and `.parentSwitch` (AP → switch) only when `AssetDependencyParent` returns zero rows for the cursor — covers fresh installs before `backfillDependencyTree` runs and freshly-discovered switches awaiting recompute.
- Cycle / pathological-data guard: walk cap of 16 hops + a `seen` set so a self-referential override row can't infinite-loop the resolver.
- `endpointPort` lives only on the first switch hop after an endpoint (parsed from `lastSeenSwitch`); `uplinkInterface` lives on every switch / AP hop (from `fortinetTopology.uplinkInterface`).

**When changing this:**
- If MCLAG parent-preference rules change, update both the sort and the `alternateUplinks` accumulation in lock-step.
- `parseLastSeenSwitch` delegates to `assetUpstreamService.splitLastSeenSwitch` (2026-11-16), so an empty switch half (`"/port9"`) is no switch on both surfaces; `findSwitchByName` excludes `decommissioned` / `disabled` switches (`EXCLUDED_LIFECYCLE_STATUSES`), so a retired same-name twin cannot force the rule-91 collision path. Discovery writes both `hostname` and `serialNumber` forms today; both are matched by `findSwitchByName`.
- Keep the fortinetTopology fallback rules aligned with how FMG / FortiGate discovery stamps these fields — see fortimanagerService.ts FortiSwitch / FortiAP write paths.
- Don't include `dependencyLayer` in hops — the resolver runs even when the layer is null (e.g. fresh switches between recomputes), and the consumer doesn't need it.
- AssetDependencyParent DOES contain endpoint rows since 2026-08 (`source="endpoint"`, one leaf edge per endpoint from `dependencyTreeService.syncEndpointDependencyEdges`). This resolver predates them and still parses `lastSeenSwitch` itself for the endpoint's first hop rather than reading that row — harmless duplication (same signal, same precedence), but if the endpoint-half precedence changes, decide deliberately whether this walk should read the row instead. Note the resolver's own upward walk filters `source === "computed"` literally, so it never picks up an `endpoint`/`vcenter` parent mid-chain; that only matters if an endpoint ever becomes a non-leaf.

---

## services/assetDependencyService.ts

**What it owns:** The asset Dependencies tab's server half, moved out of `routes/assets/dependencies.ts` (CQ-B062 slice 2): the dependency view (effective / computed / override parents, infra children with grandchildren under `DEP_INFRA_CHILD_CAP` / `DEP_GRANDCHILD_CAP`, the HA peer, active-alert summaries), the operator parent override, and the Dependency Test simulation. The suppression engine itself stays in dependencyTreeService; this module is its operator surface.

**Public API:** `getAssetDependencies(id)`, `setDependencyOverride(id, { parentAssetIds })`, `clearDependencyOverride(id)`, `startDependencyTest(id, durationMinutes, actor)`, `clearDependencyTest(id, actor)`.

**Cross-service deps:** dependencyTreeService (`propagateAfterStatusChange`, `FORTINET_INFRA_ASSET_TYPES`), notificationService (`activeAlertSummaryByAsset`), eventLogService.

**Used by:** `src/api/routes/assets/dependencies.ts` (GET /:id/dependencies, PUT + DELETE /:id/dependencies/override, POST + DELETE /:id/dependency-test). `GET /:id/connection-path` calls connectionPathService directly.

**Invariants:**
- An override parent must exist, be a firewall / switch / access_point, not be the asset itself, and not lead back to it through the effective parents (override set when present, else computed) — refused 400 before anything is written; the edge swap is one transaction.
- Both downward layers of the view are infra-only and capped (a site FortiGate's child set is fleet-sized).
- A Dependency Test applies only to Fortinet infra; clearing one that is not running is a no-op with no Event.

**When changing this:** `tests/integration/assetDependenciesContract.test.ts` pins the view; `tests/unit/assetDependencyService.test.ts` the override refusals and the test's branches. See [dependency-aware-monitoring-suppression](../cross-cutting/dependency-aware-monitoring-suppression.md).

---

## services/dependencyTreeService.ts

**What it owns:** Dependency-DAG computation and multi-parent suppression semantics — assigns layers via BFS from FortiGate roots, prefers the most-physical edge per (child,parent) pair, hangs every non-infra asset off that tree as a leaf, and reconciles `Asset.dependencySuppressed` on the reconciler cadence.

**Public API:** `DependencyDetectedVia`, `DependencySource`, `FORTINET_INFRA_ASSET_TYPES`, `ENDPOINT_DEPENDENCY_SOURCE`, `DepAsset`, `DependencyEdge`, `LayerAssignment`, `buildDependencyEdgesFromInputs`, `assignLayers`, `evaluateSuppression`, `blameFromGraph` / `resolveDependencyBlame` / `resolveDependencyBlameMany` / `newBlameLoadCache` / `BLAME_MAX_HOPS` (+ `DependencyBlame`, `DependencyBlameNode`, `DependencyBlameReason`, `BlameNodeState`, `BlameLoadCache` — business rule 78), `DepEndpoint`, `EndpointParentResolution`, `switchNameFromLastSeenSwitch`, `resolveEndpointParent`, `buildEndpointDependencyEdges`, `syncEndpointDependencyEdges`, `recomputeDependencyTree`, `reconcileDependencySuppression`, `propagateAfterStatusChange`, `SuppressionAssetState`

**Cross-service deps:** `prisma`, `interfaceTopologyService`, `probePatchBuffer.getPendingProbePatch` (the reconcile's read-your-writes overlay on `monitorStatus`, business rule 38(c)), `logEvent`, `logger`, `utils/assetInvariants.EXCLUDED_LIFECYCLE_STATUSES`, `utils/assetSourceLocation.bareFortinetDeviceName`, `utils/fortinetParentKey`, `ipUpstreamChainService` (`resolveOwningGateContexts` + `claimIsFresh`, for the fourth endpoint tier), `duplicateIpConflictService.CLAIM_FRESH_DAYS`.

**Used by:** `src/api/routes/integrations.ts` + `src/api/routes/assets.ts` (dependency test / admin endpoints), `src/services/monitoringService.ts` (suppression queries), `src/jobs/dependencyReconciler.ts` (reconciler tick), `src/jobs/backfillDependencyTree.ts` (migration), `src/services/notificationService.ts` (`resolveDependencyBlameMany`, lazily imported by `clearSuppressedAlerts` — business rule 16).

**Invariants:**
- All-down semantics: an asset suppresses only when ALL effective parents are down/suppressed; unmonitored parents are transparent (walk continues to grandparents).
- **Unmonitored HA-standby parents are IGNORED, not transparent** (`SuppressionAssetState.isHaStandby`, populated by `reconcileDependencySuppression` from a narrow `fortinetTopology->>'haRole'='secondary'` firewall query): filtered from every parent set (top-level + the transparent-walk recursion) so a switch LLDP-cabled to both HA members suppresses on the primary's confirmed-down alone. The transparent rule's "no monitored ancestor = ok" would otherwise permanently veto suppression sitewide, since standbys are unmonitored by design (the flip-off sweep in `discovery/dhcp/firewallAssets.ts → buildFortigateMonitorStamp`). A MONITORED standby (operator opt-in) evaluates normally. Standby-only parent sets never suppress (safe post-failover transient).
- The dependency DAG has NO edge between HA members — both are layer-1 roots, so member↔member LLDP edges are same-layer and pruned. The asset-details tree panel shows the cluster's second box via the display-only `haPeer` field on `GET /assets/:id/dependencies` (resolved from `fortinetTopology.haPeerSerial`), NOT via a graph edge.
- Only a confirmed-down edge propagates — warning/recovering flapping does not.
- **Release is asymmetric (hysteresis, 2026-08).** Entering suppression still needs a parent confirmed `down`; LEAVING it needs a parent that is genuinely back, so `recovering` counts as down for a child that is ALREADY suppressed (`SuppressionAssetState.currentlySuppressed` selects the side). A recovering parent has answered once and is still short of the covering automation's success threshold — releasing there un-suppresses the whole subtree on one packet, every child's own probes are still failing, and the outage re-alerts device by device as plain Down. Only `down` and `recovering` are asymmetric: `unknown`, `passive` and `warning` stay ok on both sides, or a subtree could strand in Dep. Down with nothing able to clear it.
- Operator override rows take precedence over computed rows; the admin Dependency-Test overlay (`dependencyTestUntil`) is a what-if that auto-expires + emits an Event.
- A `status="maintenance"` parent counts as down (test-overlay semantics, no grandparent walk-through) — UNLESS its schedule opted out (`MaintenanceSchedule.suppressChildren=false` → `SuppressionAssetState.maintenanceSuppressChildren=false`, OR-ed across the asset's open windows by `reconcileDependencySuppression`; a deleted-schedule window or a manual maintenance status with no windows defaults to suppressing), in which case the parent falls through to its frozen `monitorStatus`.
- **The blame walk names WHO silenced a device, and it is not `evaluateSuppression`'s boolean** (business rule 78). `blameFromGraph(states, parentsByChild, assetId)` takes `evaluateSuppression`'s inputs plus a hostname: a parent is blamed as `dependency_test` / `maintenance` (a schedule that opted out of `suppressChildren` is NOT blamed) / `suppressed` / `down` — in THAT order, so a switch that is both suppressed and reading `down` under a dark gate is blamed as `suppressed` and the walk carries on to the gate, which is the ROOT CAUSE; `down` is reserved for a node dark in its own right. Unmonitored parents are transparent, unmonitored HA standbys ignored, a definitive reason outranks `suppressed` among redundant parents and hostname breaks ties. Bounded by `BLAME_MAX_HOPS` (16) and marked `truncated` on the cap or a cycle. `resolveDependencyBlame(assetId, cache)` loads the ancestor closure hop by hop (edges, then parent states; open maintenance windows and `haRole` only for the parents that need them) into a `BlameLoadCache` the engine renews per tick, so 300 PLCs behind one switch load the switch and gate once; the engine runs those walks CONCURRENTLY (`suppressionOwedToMaintenance` is a `Promise.all`), so `loadBlameLayer` keeps an `inflight` promise per id — settled only once the id's edges AND its parents' states are cached — and a walk that meets a loading id awaits it, and one that meets a loaded id carries on up through its cached parents instead of stopping (before 2026-11-23 it stopped, read the graph before the gate's state arrived, missed the maintained gate, and an opted-in automation looped fire → sweep-clear every few minutes); it never throws — a failed read yields null and the alert goes out unnamed. It also returns `maintenance` — the first node blamed `maintenance` found breadth-first up EVERY blamed-or-unmonitored parent (a branch stops at a healthy monitored node), because the one-parent chain stops at the first node down in its own right and so hid a maintained gate behind a flapping switch (2026-11-23); every "is this owed to maintenance?" reader asks that field, never `chain`. Deliberately NOT `connectionPathService.resolveConnectionPath` (its tie-break prefers an `up` parent — the wrong bias for blame) and NOT the reconciler Event's `parentAssetIds` (the whole set, never past layer 1).
- **`resolveDependencyBlameMany(assetIds)` is the batched blame walk** (2026-09-30): one shared `BlameLoadCache`, one `loadBlameLayer` query per graph LAYER for the whole set (bounded by `BLAME_MAX_HOPS`), then `blameFromGraph` per asset — never one walk per child, which is what a 60s sweep over hundreds of suppressed children needs. An unresolvable asset maps to null, and a failed load maps EVERY asset to null (callers must read null as "unknown", not "no outage"). Its reader is `notificationService.clearSuppressedAlerts`, which reads `DependencyBlame.maintenance` to tell a maintained parent from an outage (rule 16). Keep its output identical to `resolveDependencyBlame` per asset.
- `assignLayers` keeps only parent-edges (`parent.layer === child.layer - 1`); preferred edge is interface > lldp > mesh > controller.
- **Endpoint half (2026-08).** Every asset whose type is NOT in `FORTINET_INFRA_ASSET_TYPES` gets AT MOST ONE parent, written with `source="endpoint"` by `syncEndpointDependencyEdges`. Before it, an endpoint had zero parents and "no parents" means "never suppressed" — a camera-station server behind a dead FortiGate alerted as plain Down while every switch and AP behind that gate correctly read "Dep. Down".
  - Precedence, most-specific first: `Asset.lastSeenSwitch` (→ `detectedVia="switch-port"`) → `Asset.lastSeenAp` (→ `"wireless"`) → the freshest `AssetFortigateSighting.fortigateDevice` that resolves (→ `"sighting"`) → **the FortiGate that owns the network the endpoint's address sits in, per IPAM** (→ `"subnet"`, business rule 55). Nothing resolves ⇒ no row ⇒ alerting unchanged, which is the safe direction.
  - **The fourth tier is an inference and is bounded as one.** It is resolved in a SECOND pass over only the endpoints the three observed tiers left unplaced (`resolveIpamGatesForEndpoints` → `ipUpstreamChainService.resolveOwningGateContexts`), so the placed majority never pays for the containment query or the firewall load. Because an unplaced endpoint had NO parent, this tier can only ADD suppression, never move an existing edge: the failure mode is a missed alert, never a false one, and entering suppression still needs the gate confirmed `down`. The endpoint's claim on its address must be current under rule 40 (`claimIsFresh`) — a recycled DHCP address would otherwise parent a departed device to whoever serves that range today.
  - **SINGLE parent, deliberately not a union.** The evaluator's multi-parent rule is all-down (built for redundant uplinks), but a switch and the gate above it are in SERIES: listing both would let a dead access switch with a healthy gate satisfy "some parent is ok" and keep the endpoint alerting. The series behavior comes for free from the switch being suppressed by its own gate.
  - Parent resolution goes through `fortinetParentKey` (serial → FMG device name → hostname), never a bare hostname match. `AssetFortigateSighting.fortigateDevice` holds FMG's DEVICE NAME.
  - **A switch / AP name several sites share is settled by scope, or skipped (business rule 91).** `resolveEndpointParent` resolves `lastSeenSwitch` / `lastSeenAp` with no scope first; only an AMBIGUOUS name (several candidates of that type — the per-site `switch-id` of a FortiLink fleet) is retried with `InfraParentScope`: `preferIds` = `DepEndpoint.macTableSwitchIds` (the switches whose `AssetMacTableEntry` holds the endpoint's MAC), `gateIds` = the sighted gates freshest-first then `ipamGateAssetId`. Still ambiguous ⇒ that tier is skipped like any unknown device and the ladder continues to the firewall tiers, which still place the endpoint at the right SITE; `EndpointResolutionStats.ambiguous` counts it (`dependency.endpoints.ambiguous_name`, one log line per run). `syncEndpointDependencyEdges` is now THREE steps, the middle one tail-only like the IPAM tier: first pass collecting `sharedNameEndpointIds` → `loadMacTableSwitchesForEndpoints` for exactly those (`learned` rows within `MAC_TABLE_FRESH_MS` 48 h, over the indexed `matchedAssetId`) + the IPAM gates for the unplaced → final pass. A fleet with unique switch names pays nothing. The infra half scopes an AP's `parentSwitch` the same way, by the AP's own controller stamp and the gate whose roster lists it.
  - An asset already carrying a `source="vcenter"` row (VM→ESXi placement) is SKIPPED — the hypervisor is the more specific truth, and unioning the two would break the existing vCenter suppression under all-down (host down + switch up would stop suppressing).
  - Fleet-wide and NOT narrowed by `integrationId`, because most endpoints belong to an AD / Entra / vCenter integration that never calls `recomputeDependencyTree`; a scoped pass would leave them permanently unparented. Writes are DIFFED (insert missing / delete gone / update a changed `detectedVia`) rather than delete-replaced, so a steady fleet writes zero rows and two integrations finalizing at once can't churn each other's. `Asset.dependencyLayer` is stamped parent-layer + 1 (null when the parent is unlayered), also only where it differs.
  - Refreshed on the discovery-finalize cadence only (plus the boot backfill), so a device that moves ports carries a stale parent until the next cycle. Both the stale and fresh parent are upstream of it in practice; the failure mode is a missed suppression, not a false one.
  - Exceptions to endpoint edges are the two the reconciler already honors: decommissioned/disabled assets are excluded from the pass entirely, and an operator `source="override"` row wins as always.

**When changing this:**
- `propagateAfterStatusChange` is a latency optimization; `reconcileDependencySuppression` is the source of truth.
- Anything that resolves "the effective parent set" must treat every NON-`override` source as computed — `loadEffectiveParents` does, and `loadBoundChildRows` + the parents shaping in `GET /assets/:id/dependencies` (both in `assetDependencyService.ts`) were fixed in 2026-08 to match (they tested `source === "computed"` literally, which hid both `endpoint` and `vcenter` rows from the asset-details tree while the reconciler was suppressing on them).
- The endpoint half makes a site FortiGate's child set fleet-sized. `GET /assets/:id/dependencies` keeps BOTH downward layers infra-only and capped (`DEP_INFRA_CHILD_CAP` / `DEP_GRANDCHILD_CAP`); any new consumer that walks children downward needs its own type filter and its own bound. Suppression itself is unaffected — the reconciler reads every edge regardless of what the tree displays.

---

## services/ouiService.ts

**What it owns:** IEEE OUI database download and CSV parsing; lazy in-memory lookup map; admin-editable overrides (prefix → manufacturer+device); cache persistence via Setting table.

**Public API:** lookupOui, lookupOuiOverride, refreshOuiDatabase, getOuiStatus, OuiOverride, getOuiOverrides, setOuiOverride, deleteOuiOverride.

**Used by:**
- src/api/routes/assets.ts — GET /assets/:id, look up MAC OUI (vendor name)
- src/services/discovery/discoveryEngine.ts — tag assets with vendor during discovery
- src/api/routes/serverSettings.ts — GET/PUT /server-settings/oui, CRUD overrides + trigger refresh
- src/jobs/ouiRefresh.ts — Weekly cron job, refresh database and log entries/size

**Invariants:**
- **2026-11-14:** `normalizeMacPrefix` needs at least 3 whole HEX bytes — `lookupOuiDetailed` / `setOuiOverride` / `deleteOuiOverride` no longer zero-pad ("AB" answered for AB:00:00, "zz:zz:zz" for ZZ:ZZ:ZZ, and the override 400 could never fire); empty input is malformed too.
- IEEE database is downloaded from standards-oui.ieee.org/oui/oui.csv; stored as JSON in Setting table; loaded on-demand into module-level in-memory map (singleton pattern, reset only on refresh). An EMPTY map (no row yet) is re-read after 5 minutes (2026-11-16), so a refresh another process ran is seen; a loaded map is kept for the process lifetime.
- Prefix format: "AABBCC" (6 hex chars); input normalization handles colon/dash/mixed-case (AA:BB:CC, aa-bb-cc, etc.).
- Overrides take priority over IEEE DB; back-compat layer supports legacy bare-string overrides (migrate to {manufacturer, device?} shape on load).
- refreshOuiDatabase() runs at startup (skip if <6 days old) and weekly; on 30s HTTP timeout, entire refresh fails (not incremental).

**When changing this:**
- Test MAC normalization (colon/dash/mixed-case input) and prefix extraction.
- Verify override priority (override lookup before IEEE DB).
- Test batch lookup (multiple MACs in one call).
- Check CSV parser for quoted fields (commas inside quotes should not split).
- Ensure refresh doesn't block startup; use timeout so network failures don't hang boot.

---

## services/assetMacSplitService.ts

**What it owns:** Business rule 91(j) — splitting MACs off an asset onto assets of their own (the recovery for devices fused before 91(f)).

**Public API:** `splitMacsToNewAssets({ assetId, macs, actor })` → `{ originalAssetId, created[], renamed[] }`; pure `macSplitRefusal(row, primaryMac)` and `hostnameBase(hostname)`. Also `removeAssetMac(id, normalizedMac, actor)` — DELETE /assets/:id/macs/:mac (rule 79: one-shot, no tombstone; one transaction drops the row, its discovery addresses (rule 102) and a pin on it, and re-picks `Asset.macAddress` through `selectPrimaryMac`; writes `asset.mac_removed`), moved from routes/assets/addresses.ts (CQ-B062 slice 2). Integration coverage: `tests/integration/assetMacRemove.test.ts`.

**Cross-service deps:** prisma (`asset`, `assetMacAddress`, `assetAssociatedIp`, `assetIpHistory`, `assetSource`) in one `$transaction`; `primaryAddressService` (`CLEAR_PRIMARY_ADDRESS_PIN`, `bestListedAddress`); `hostnameMacSuffixService.planHostnameMacSuffixes` (naming, after the transaction); `utils/macAddresses.ts` (`HARDWARE_MAC_SOURCES`, `INTERFACE_MAC_SOURCE`, `selectPrimaryMac`); `eventLogService.logEvent` (`asset.mac_split`, `asset.renamed_by_mac`).

**Used by:** `api/routes/assets.ts` — `POST /assets/:id/macs/split`; `public/js/assets.js` → `_assetMacSplitSectionHTML` / `openMacSplitConfirm` on the Sources tab.

**Invariants:**
- **The new asset's `macAddress` is the split MAC.** `upsertFortigateEndpointSource` re-binds by primary MAC; anything else lets the next discovery run pull the moved source back.
- **The original keeps its primary MAC** (only an asset with none gets one from `selectPrimaryMac`) — recomputing would let a hardware-reported NIC take over what the asset is known by.
- History moves only for addresses no remaining address row holds; sightings and quarantine never move; a quarantined asset is refused.
- Renames are single-row `asset.update`s so rule 134 (open alerts follow a rename) fires.

**When changing this:**
- A new per-MAC side table (anything with `assetId` + a MAC column) must be moved here too, and named in rule 91(j).
- Keep `macSplitRefusal` and the client's `_macSplitRefusal` in `public/js/assets.js` in step (the client hides the button; the server refuses).

---

## services/hostnameMacSuffixService.ts

**What it owns:** Business rule 91(i) — telling apart devices that share a discovered hostname. Given the hostnames a discovery pass just created, it reads each name's live family (the bare name and its MAC-suffixed forms) and returns the renames that give every bare-named, discovery-named member a `<name>-<last 3 MAC octets>` suffix.

**Public API:** `planHostnameMacSuffixes(created: {id, hostname}[])` (one `asset.findMany` per 100 names; returns `PlannedRename[]`, writes nothing), `planFamilyRenames(base, members)` (pure), `isSuffixEligible(member)` (pure). Name math in `utils/hostnameMacSuffix.ts` (`macNameSuffix`, `suffixedHostname`, `isHostnameFamilyMember`).

**Cross-service deps:** prisma.asset (read, with `sources.sourceKind`). No writes — the caller applies the renames.

**Used by:** `services/discovery/discoveryEngine.ts` — Phase 7 of `syncDhcpSubnets`, after its deferred writes flush: applies each rename to the row AND the in-memory `AssetIndex` copy, logs `asset.discovery_updated`.

**Invariants:**
- **Only discovery's own names move.** `hostnameOverride` set, no primary MAC, or no real `fortigate-endpoint` source (the `manual` placeholder every asset is born with does not count — a hand-made asset carries only that) ⇒ never renamed; the family still counts it, so a new device beside it is still suffixed. An asset the calling pass created is eligible before Phase 10 stamps its source — the caller passes `{ id, hostname }` so the service can tell.
- **A family of one is left alone**, and an already-suffixed member is never renamed again. A suffix another member holds falls back to the full 12-hex MAC; if that is taken too, nothing.
- **The in-memory rename is load-bearing.** Phase 10 builds the fortigate-endpoint observed blob from the `AssetIndex` row and Phase 11 projects the hostname from it; renaming only the DB row is undone in the same run.
- Decommissioned assets are outside every family.

**When changing this:**
- Adding a source kind whose name may be suffixed: extend `SUFFIXABLE_SOURCE_KINDS` and check `assetProjection.ts` ranks it below every directory source.
- Calling it from another creation path (a split, another integration): pass only the hostnames created, and rename the caller's in-memory copies the same way.
- Rule 134 (open alerts follow a rename) fires from the `asset.update` — keep the writes as single-row updates, not `updateMany`.

---

## services/discoveredHostnameService.ts

**What it owns:** The answer to "what hostname would this asset have if the operator pin were cleared?" — a batched read of `AssetSource.observed` run through `projectAssetFromSources`, keyed by assetId. It exists because `Asset.hostnameOverride` makes the pinned value THE `hostname` column (the assets PUT writes both, the src/db.ts guard re-asserts the pin over every projection write), so the discovered name is persisted nowhere on the Asset row.

**Public API:** `projectHostnamesFromSourceRows(rows)` (pure — groups by assetId + projects each group), `getDiscoveredHostnames(assetIds)`, `getDiscoveredHostname(assetId)`

**Cross-service deps:** `utils/assetProjection.ts` (`projectAssetFromSources`) + prisma.assetSource. No writes at all.

**Used by:** `services/assetListService.ts` — `enrichAssetList` (list rows, ids filtered to those carrying `hostnameOverride`) and `GET /assets/:id` (only when the row is pinned). Both surface it as the wire field `hostnameDiscovered`; `public/js/assets.js` `hostnameOriginalLineHTML()` renders it as the subdued second line in the Hostname cell and in the slide-over Hostname row.

**Invariants:**
- **Read-only and never called for unpinned rows.** The caller filters the id set, so a page with no overridden hostnames issues no extra query; otherwise it is ONE indexed `assetId IN (...)` scan of `asset_sources` per request.
- **Deliberately uncapped id set.** The bound is how many hostnames an operator has hand-pinned (a per-device manual act), and a silent top-N would blank the sub-line on arbitrary rows — the "no silent caps" rule.
- **Computed, not stashed.** A `hostnameDiscovered` column written by the db.ts guard was the alternative; projecting on read keeps the value LIVE (what discovery says today, not what it said when the pin was typed) and makes it retroactive for assets pinned before the feature, with no migration and no backfill job.
- Null means "there is no original" (manually created asset, or only `inferred` phase-1 skeleton sources) and an id with no source rows is simply absent from the map. The frontend renders nothing in both cases, and also when the projection AGREES with the pin — a duplicate line says nothing.
- Same projection function as the pin-clear path in `assets.ts` (`loadProjection().projected.hostname`), so what the sub-line shows is exactly what clearing the pin would write.

**When changing this:**
- Hostname priority rule changes in `assetProjection.ts` change what this prints — the two are the same function on purpose; don't fork it.
- Adding a caller: pass only pinned ids (the query cost is proportional to the id set), and keep `hostnameDiscovered` as the wire field name — the frontend helper keys on it plus `hostnameOverride`.
- `ASSET_LIST_SELECT` must keep `hostnameOverride`: it is both the render gate and the id filter.

---
