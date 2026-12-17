# Services — Entra / AD / Arc / vCenter / Windows Server discovery

Per-service touches (What it owns / Public API / Cross-service deps / Used by / Invariants / When changing this), verbatim from TOUCHES.md. Code references are `path/file.ts → symbolName()` — grep the symbol.

## services/vcenterService.ts

**What it owns:** VMware vCenter discovery + monitoring client — vSphere Automation REST session client (inventory: clusters, hosts, per-host VM lists, per-VM detail + VMware Tools guest identity/networking) plus SOAP property-collector calls against `/sdk` for everything REST won't answer: batched VM quickStats (CPU/RAM, the memory breakdown, power state, uptime, `guest.disk`, `guest.net`), batched ESXi host stats + virtual networking paired with the datastore fetch in one session (`fetchVcenterHostSnapshot`, shared with discovery's Phase 2), datastore summary/host-mounts/backing, and a **PerformanceManager** pass for per-core CPU and a host's balloon/swap (`fetchVcenterPerfSamples`). Plus the NAA-prefix array-vendor map (`vendorFromNaa`) and the pure vMotion-safe dependency-edge builder.

**Public API:** testConnection, proxyQuery (REST surface only — rejects non-`/api/` paths), discoverInventory, fetchVcenterQuickStats, fetchVcenterHostSnapshot, fetchVcenterPerfSamples, parsePerfCounterIds, parsePerfResponse, pickVmExternalId, hostExternalId, buildVcenterDependencyEdges, vcenterSweepBlockedReason, partitionStaleVcenterSources, matchesVmWildcard, filterVms, vendorFromNaa, backingLabelFor, extractObjectBlocks / parseObjRef / parsePropValue / parseQuickStatsBlock / parseGuestDisks / parseGuestNics / parseHostPnics / parseHostVnics / parseHostVswitches / parseHostProxySwitches / parseHostPortgroups / parseHostStatsBlock / parseDatastoreBlock (SOAP parsers), parseVmDetail, VcenterConfig + Discovered* + VcenterHost* types.

**Scoped (single-device) discovery:** `discoverInventory` takes a 4th arg `scope?: { kind: "vm" | "host"; moref }` — the asset slide-in's Discover Now. The moref comes from `Asset.virtualization` (`vmMoref` / `hostMoref`), NOT from the source row, whose externalId is the instanceUuid. It keeps Phases 1/2/5/6 (bounded by HOST count) and drops the expensive part — Phase 4's 3–4 REST calls PER VM. Phase 1 is NOT optional on a VM scope: placement is derived from the per-host listing and a VM written without its host would clobber `virtualization.hostAssetId`, so a VM-scoped run still asks each host for that one moref (`vms=` filter → 0 or 1 rows). A host-scoped run skips VM listing and returns only the target host. The result is marked `scoped: true` AND `inventoryComplete: false`, and `vcenterSweepBlockedReason` refuses on either — `scoped` first, so the reason is accurate rather than the misleading "a per-host VM list failed".

**Cross-service deps:** dnsService.getConfiguredResolver (host FQDN → resolvedIp; REST exposes no host mgmt IP).

**Used by:** src/api/routes/integrations.ts — test connection (create-form), Query API proxy branch. src/services/discovery/discoveryEngine.ts — preflight test + discovery dispatch (`discoverInventory` → `syncVcenterDevices`). src/services/monitoringService.ts — `fetchVcenterQuickStats` and `fetchVcenterHostSnapshot` behind two per-integration warm caches (`fetchVcenterQuickStatsCached` / `fetchVcenterHostSnapshotCached`, 30s TTL + promise-singleton each) that back the "vcenter" polling method's FOUR streams (response-time, cpuMemory, interfaces, storage) for VMs and ESXi hosts alike. Both caches pass `withPerCoreCpu: true`; discovery deliberately does not.

**Invariants:**
- VM externalId = `instanceUuid` (survives vMotion), fallback `${integrationId}:${moref}`; host externalId = `${integrationId}:${hostMoref}` ALWAYS (morefs repeat across vCenters). Sync + conflict resolution + telemetry cache all key on these — change them in lockstep or existing AssetSource rows orphan.
- VM lists are fetched PER HOST (`?hosts=<moref>`) — that's what pins VM→host placement AND sidesteps the 4000-item global list cap. Don't "optimize" to one global list.
- Every SOAP surface degrades to nulls independently; datastores fall back to the REST list (no mounts/backing/provisioned) when `/sdk` is unreachable. Guest calls are per-call try/caught (Tools-off returns 503).
- `buildVcenterDependencyEdges`: clustered VM → one edge per cluster-member host (all-down suppression = whole-cluster-dark → vMotion-safe); standalone → single edge; skips hosts with no asset; dedupes; never self-parents. Edges land with `source="vcenter"` / `detectedVia="hypervisor"` — never `"computed"` (the Fortinet recompute deletes that scope).
- The disappearance sweep is **claim-based, and only reads a WHOLE inventory**. `syncVcenterDevices` decommissions an asset that lost its vcenter source ONLY when no other `AssetSource` row remains (directory / arc / polaris-agent / the `manual` row all veto it). `vcenterSweepBlockedReason` skips the sweep AND the source deletes on an incomplete (`inventoryComplete=false`) or empty inventory; `partitionStaleVcenterSources` retains rows whose moref is still in `presentVmMorefs` so a `vmInclude`/`vmExclude` change never decommissions. Both are pure and live here — keep them here rather than inlining the logic back into the engine, because they are the only unit-testable part of that pass.
- `discoverInventory` must keep populating `presentVmMorefs` (raw pre-filter, pre-detail VM morefs) and `inventoryComplete` (false when ANY per-host VM list threw). A new early-return or a new swallowed failure in the inventory read has to set `inventoryComplete=false` too, or the sweep will read that gap as deleted devices.
- REST session: one automatic re-auth on a mid-run 401, logout in `finally`. SOAP session likewise logged out best-effort.
- quickStats cache entries are keyed by BOTH externalId forms so the per-asset lookup matches whatever the sync stored. Host cache entries key on `${integrationId}:${moref}`, which is the only form `hostExternalId` produces.
- **`null` is not `[]` on any guest or host inventory array.** `parseGuestDisks` / `parseGuestNics` / `parseHostPnics` / `parseHostVnics` return `null` when the property is ABSENT (Tools not running; a disconnected host publishes no config) and an array when it was read. The monitor path turns `null` into an empty list, which `recordSystemInfoResult` SKIPS rather than treating as a wipe — return `[]` from a parser and a VM with Tools off empties its own interface inventory.
- `parseHostPnics` reads the live `<linkSpeed>` from the entry PREFIX only (everything before `<validLinkSpecification>` / `<spec>`). Both of those carry `<speedMb>` elements describing what the NIC SUPPORTS or is CONFIGURED for, and ESXi omits `linkSpeed` entirely on a down port — so a whole-entry match reports 10 Gb on a dark uplink. `splitAtSpec` generalizes the same head-vs-spec split for the vSwitch and port-group parsers, whose `numPorts`/`mtu` also appear on both sides.
- **vSwitch uplinks are DEVICE names, read from the spec.** `vswitch.pnic[]` / `proxySwitch.pnic[]` hold opaque keys (`key-vim.host.PhysicalNic-vmnic0`); `spec.bridge.nicDevice[]` and `spec.backing.pnicSpec[].pnicDevice` carry `vmnic0` directly, which is what lets `buildVcenterSystemInfo` join onto the interface rows without a key-mapping table. The NIC-teaming policy is read from inside `<nicTeaming>`, because `spec.policy` is ALSO an element named `policy` (it survives only because the outer one has child elements rather than a text value — too subtle to leave untested, so `vcenterService.test.ts` pins it).
- A distributed switch's own configuration (its port groups, their VLANs, host span) is a per-vCenter object and is deliberately NOT read here. `parseHostProxySwitches` reports only what the HOST's end knows — DVS name, uuid, and this host's uplinks — and leaves `teamingPolicy` null rather than guessing.
- **The PerformanceManager is a separate surface with three rules of its own.** (1) **Real-time only.** `intervalId` is pinned to 20 because per-INSTANCE series — the individual cores — are collected at the real-time interval regardless of configuration, while the historical rollups are gated on the vCenter statistics level (1 on a default install, aggregate only). Query a historical interval and you get one series on most installs, which reads as a code bug. (2) **Counter ids are per-vCenter**, so `cpu.usage.average` is resolved by group+name+rollup out of `QueryPerfCounterByLevel` and memoized for 6h keyed by `host:port` — the table is ~150 KB and immutable for a vCenter build, so re-fetching it beside every 30-second cache refresh would be the most expensive thing in the file. (3) **It degrades to nulls on its own**, like every other SOAP surface here: a service account without the Performance privilege is the common real-world case, and `attachPerCoreCpu` swallows the failure rather than costing the caller CPU, memory, power state and the whole interface table. The AGGREGATE series (empty instance) is discarded — quickStats already has a better one computed against the entity's real clock rate, and two aggregates a rounding step apart read as the average line having lost its own cores. Chunked at 200 entities and run SEQUENTIALLY: a vCenter is one appliance, and every other fetch here is serial against it.
- **A VM's memory bands cost nothing; a host's cost a perf query.** The five VM bands are scalars on the quickStats property set already being fetched, so they ride it. `HostListSummaryQuickStats` publishes only `overallMemoryUsage`, so a host's balloon and swap come from the perf pass — which is why `fetchVcenterPerfSamples` takes `wantMemory` and only the host caller sets it. Asking perf for a VM's balloon would be a second answer to a question quickStats already answered.
- `fetchVcenterHostSnapshot` reports its two halves' failures SEPARATELY (`hostError` / `datastoreError`) and throws only on a failed login. A vCenter role can be granted host properties and refused datastores or the reverse, so the caller decides which half it cannot proceed without: the monitor cache THROWS on `hostError` (an empty host map would read as "this host left the inventory" and fail the probe, where the honest answer is `unreachable` -> skip), while discovery treats `datastoreError` as its REST-fallback trigger and a `hostError` as "vSwitches stay null this run".

**When changing this:**
- Field shapes are verify-on-real-vCenter (7.x/8.x): REST VM detail (`identity`, `nics`, `disks.backing.vmdk_file` bracket format), Tools guest endpoints, SOAP quickStats/datastore-info property paths. The SOAP parsers are regex-based over shapes we request — update tests/unit/vcenterService.test.ts fixtures with real captures.
- Adding a projected field → also add the `vcenter-vm`/`vcenter-host` rule in `src/utils/assetProjection.ts` (directly below polaris-agent) and mirror the observed-blob key in `buildVcenterVmObservedBlob` / `buildVcenterHostObservedBlob` (discoveryEngine.ts).
- Changing quickStats or host-stats fields → update `readVcenterAsset` / `collectTelemetryVcenter` / `buildVcenterSystemInfo` (monitoringService) + the parser fixtures in tests/unit/vcenterService.test.ts. A new TELEMETRY column is a longer lockstep: `TelemetrySample` + `collectTelemetryVcenter` + `recordTelemetryResult` (monitoringService), `TelemetrySampleRow` (sampleWriteBuffer), the agent push path's explicit nulls (routes/agents.ts), `TelemetryHistoryRow` + both tier branches (sampleHistoryService), both rollup statements (sampleRollupService), the schema + a migration, and the chart's band table (public/js/assets.js). Adding a STREAM the method serves is a five-place lockstep: `VCENTER_STREAMS` (pollingCompatibility.ts), `defaultPollingForSource` (monitoringService), the collector, the `assets.ts` PUT guard, and the `_VCENTER_STREAMS` + `_polarisSourceDefaultPolling` mirrors in public/js/polling-methods.js.
- New datastore fields → `VcenterDatastore` model + migration + the `/assets/:id/virtualization` serializer + assets-system.js `_assetVirtualizationHTML`. Note the General-tab block is INVENTORY only: anything that is a reading over time (guest filesystems moved out in 2026-08) belongs on the `vcenter` storage/interfaces streams so the System tab charts it. New HOST blob fields sourced from SOAP must be carried forward from the prior blob when absent (`priorVirt` in `syncVcenterDevices`) — the rest of that blob comes from REST, so writing null on a SOAP-half failure would mix fresh and blanked facts in one object.
- New per-class monitor knobs → `VcenterConfigSchema` (`vmMonitor`/`hostMonitor`) + `monitorOverrideService` block-key maps + `pickClassStreamsBlock` + the integrations-monitoring.js `vms`/`hosts` subtabs and save readers.
- VMs are typed `server` (the `virtual_machine` built-in was retired by migration 20260722000000). The auto-monitor/deploy **klass** name stays `virtual_machine` (queries pair it with `discoveredByIntegrationId`), but nothing writes that asset type anymore. `server` → block-key resolution is integration-type-dependent everywhere it happens (`monitorOverrideService.getAddAsMonitoredFromConfig` / `classBlockKeyForAssetType(assetType, integrationType)` / both raw-SQL sweeps, `monitoringService.pickClassStreamsBlock`): vcenter → `vmMonitor`, directory → `serverMonitor`. VM-class behaviors (dependencyLayer=2, vmMonitor sweep) gate on `discoveredByIntegrationId` ownership, not on the type.
- Every hostname-collision lookup, in every integration (Entra, AD, Arc, vCenter, workloads, Generic API), passes the record's own `{ assetType, serialNumber }` as `lookupHostname`'s third argument (rule 91(a), `utils/hostnameCollisionGuard.ts`): a pair with differing serials or infrastructure-vs-endpoint types is no match. A new call site that omits it silently restores the switch-vs-laptop "Duplicate assets" card. `dismissRefusedHostnameConflicts` (start of `runDiscovery`) reads `proposedAssetFields.assetType` / `serialNumber`, so a new collision flavour must carry both there.
- Both the VM pass and the host pass raise a `bothAssetsExist` sibling Conflict when the device has its own asset AND a hostname-twin non-vCenter asset exists (so operators merge from the Conflicts queue). If you change the collision proposedAssetFields shape, keep `conflictResolutionService.ts` `conflictSourceFor` + `rejectAssetConflict`'s `alreadyOwned` short-circuit + the events.js `bothAssetsExist` card branch in lockstep.

---

## services/unraidService.ts

**What it owns:** The Unraid integration's client — Unraid 7.2+'s built-in GraphQL API (`POST /graphql`, `x-api-key` header; HTTPS by default, plain HTTP when `useTls: false`). One query (`UNRAID_INVENTORY_QUERY`) answers the host (info.os / system / baseboard / versions), its live usage (metrics.cpu / memory / network), the array + cache pools and their disks (with temperatures), Docker containers (state, image, `isUpdateAvailable`, network mode + settings, LAN ports) and VM domains (id, name, state — Unraid publishes NO vCPU / memory / guest IP for a VM). Per-container CPU / memory exists only as the `dockerContainerStats` SUBSCRIPTION, so `sampleUnraidContainerStats` opens a `graphql-transport-ws` socket (the `ws` package), collects one event per running container for `statsWindowMs` (default 4 s, max 15 s, resolves early once every running container reported) and closes. Output is the shared `WorkloadDiscoveryResult` / `WorkloadSnapshot` (services/discovery/workloadSync.ts). Also the write side: `containerAction` (start / stop / restart / `updateContainer`), `vmAction` (start / stop / reboot), `refreshUpdateChecks` (`refreshDockerDigests`).

**Public API:** testConnection, discoverInventory, fetchUnraidSnapshot, proxyQuery (queries only — mutations / subscriptions refused), containerAction, vmAction, refreshUpdateChecks, unraidGraphql, sampleUnraidContainerStats, UNRAID_INVENTORY_QUERY, UNRAID_STORAGE_QUERY, UNRAID_IFACE_QUERIES; pure parsers parseUnraidInventory / parseUnraidHostUsage / parseUnraidPools / parseUnraidDisks / applyUnraidStorageLayout / parseUnraidIfaceAddressing / applyUnraidIfaceAddressing / normalizeUnraidContainerUsage / parseDockerSize / parseDockerMemUsage / containerOwnIp / containerOwnNetwork / unprefixId; UnraidConfig, UnraidContainerStat.

**Cross-service deps:** discovery/workloadSync (types + `normalizeWorkloadState`).

**Used by:** src/api/routes/integrations.ts — both test-connection handlers + the Query API branch. src/services/discovery/discoveryEngine.ts — preflight + dispatch (`discoverInventory` → `syncWorkloadDevices`). src/services/workloadMonitorService.ts — `fetchUnraidSnapshot` behind the per-integration workload snapshot cache (the `unraid` polling method, dispatched from monitoringService). src/services/workloadActionService.ts — `containerAction` / `vmAction` / `refreshUpdateChecks` (rule 94).

**Invariants:**
- A top-level field that comes back as a GraphQL error (Docker service stopped, VM manager off, or the key's role lacks it) marks the read INCOMPLETE (`dockerFailed` / `vmsFailed` → `inventoryComplete: false`) — never an empty list. The sweep would otherwise read "Docker is off" as every container deleted.
- Container name = `names[0]` without the leading `/`; that name is the identity (`${integrationId}:ctr:<name>`). The PrefixedID (`<server>:<id>`) is the ACTION handle only — it changes on recreate.
- `containerOwnIp` gives a container an IP only when it is REACHABLE: on Unraid's LAN networks (`br0` / `eth0` / `bond0` / `wg0`, + `.vlan`) or listed in its `lanIpPorts`. Host / none / `container:` / `bridge` / a user-defined bridge (a NATed 172.x) get none — two assets must never claim one IP, and ICMP to a NATed address would call a running container down.
- `containerOwnNetwork` returns that same network's `MacAddress` with the IP (normalized, all-zero dropped) and becomes `WorkloadContainer.macs`. Docker randomizes a macvlan MAC on every recreate, so it is re-read every sync; a NATed bridge's MAC never reaches the wire and is never returned.
- docker's `CPUPerc` is 100 % PER CORE and the API passes it through: `normalizeUnraidContainerUsage` divides it by the host's thread count before it leaves this file (`WorkloadUsage.cpuPct` is a share of the host). `netIO` is cumulative "received / sent" → one interface row named after the network; none on the host's stack (docker reports 0 / 0 there).
- `metrics.network` is TRAFFIC ONLY — no IP, MAC or speed. The host's interface addressing is a separate read per snapshot (`UNRAID_IFACE_QUERIES`, run alongside the stats window): `info.networkInterfaces` (IP / MAC / speed / VLAN), else the older `info.devices.network` (MAC + speed). The tier that works is remembered per host for 6 h; only a REFUSAL (an "Unraid API error" with no data) demotes a tier — a timeout returns nothing for that tick and remembers nothing. Docker / libvirt plumbing (`docker0`, `br-<id>`, `veth`, `virbr`, `vnet`, `shim-`) and link-local keep their MAC but record NO address: interface IPs become associated IPs (IP history, path-check hops, the application map), and `docker0`'s 172.17.0.1 is on every Docker host.
- `UNRAID_STORAGE_QUERY` is a separate, best-effort read: an older API that refuses a field costs the pool layout only (a validation error fails a WHOLE GraphQL query). An aborted discovery still throws.
- Host memory in use = total − available (Unraid's `used` counts reclaimable cache). A disk temperature of 0 is a spun-down / absent disk → null, never charted as 0 °C.
- SMBIOS "To Be Filled By O.E.M."-style system fields fall back to the baseboard; the projection's serial rule still refuses placeholders (rule 84).

- **The Query API tool runs queries only (business rule 117).** `proxyQuery` refuses unless every top-level operation is a query (`utils/graphqlOperations.isQueryOnlyGraphql` — a lexer, so a leading comma, a comment or a fragment before `mutation` no longer slips past the old prefix regex); the Unraid branch of the integrations query route logs `integration.query` with the query text.

**When changing this:**
- Field shapes are from the published schema (`unraid/api` → `api/generated-schema.graphql`); verify on a real 7.2 box (Settings → Management Access → API → GraphQL sandbox) and refresh tests/unit/unraidService.test.ts fixtures.
- A new projected field → the `workloadRule` entries in `src/utils/assetProjection.ts` + the shared observed builders in workloadSync — both platforms at once.

---

## services/discovery/workloadSync.ts

**What it owns:** The asset sync SHARED by the Unraid, TrueNAS SCALE and Proxmox VE integrations, plus the normalized shapes all three services return (`WorkloadDiscoveryResult`, `WorkloadSnapshot`, `WorkloadHost` / `WorkloadHostUsage` / `WorkloadVm` / `WorkloadContainer` / `WorkloadPool` / `WorkloadDisk` / `WorkloadUsage`). The contract is MULTI-HOST: `WorkloadDiscoveryResult.hosts[]` (Unraid / TrueNAS return one entry, Proxmox every cluster node, online or not) and `WorkloadSnapshot.hosts` is a `Map` keyed by `workloadHostUsageKey(key)` (`""` for the single host). `syncWorkloadDevices` runs Pass A hosts (one loop iteration per host) → B VMs → C containers → D placement edges → E stale sweep; see polaris-monitoring-discovery → discovery-directory-vcenter-arc.md § Unraid / TrueNAS SCALE / Proxmox VE for the passes.

**Public API:** syncWorkloadDevices, applyWorkloadFilters, passesNameFilter, workloadSweepBlockedReason, buildWorkloadDependencyEdges, resolveWorkloadHostAddress, staleContainerIps; re-exports normalizeWorkloadState, workloadContainerKey, workloadHostUsageKey + the externalId builders from utils/workloadSources.ts; the Workload* types.

**Cross-service deps:** discoveryEngine (exported `indexHostname` / `lookupHostname` / `normalizeMacKey` / `upsertAssetConflict`), dnsService.getConfiguredResolver (host-name resolution, with `node:dns/promises.lookup` as the fallback), eventLogService, discovery/syncLog.makeSyncLog (the sync-pass log writer), monitorOverrideService (`getAddAsMonitoredFromConfig` / `buildMonitoredSweep`), discovery/syncSteps (`loadAssetsForSync` — the asset preload; `decommissionUnclaimedAssets` — Pass E's decommission tail), macAddressService.reconcileMacAddresses; utils `mergeObservedMacs` / `copyProjectedFields` (the steps shared with vCenter and the Generic API, CQ-B036).

**Used by:** src/services/discovery/discoveryEngine.ts (runDiscovery's unraid / truenas / proxmox branch). The services and collectors import only its TYPES (runtime imports of it from a service would cycle through discoveryEngine).

**Invariants:**
- Identity: a host with no `key` (the single host of Unraid / TrueNAS) is `${integrationId}:host`; a keyed host (a Proxmox cluster node) is `${integrationId}:node:<key>` — `workloadHostExternalId(integrationId, hostKey?)`, so the single-host identity never changed and Unraid / TrueNAS needed no data migration. VM = UUID (not all-zero) else `${integrationId}:vm:<name>`; container `${integrationId}:ctr:<workloadContainerKey(c)>` where the key is `identityKey ?? name` (Proxmox LXC sets `identityKey` = VMID, because LXC hostnames need not be unique; the observed blob carries `identityKey` when set, and the sweep matches identityKey'd containers by key, the rest by name). Containers are never MAC-MATCHED, but a LAN container's MAC is RECORDED (source `<platform>-container`; VMs keep `<platform>-vnic`). After matching, `absorbMacGhosts` merges a FortiGate endpoint ghost holding one of the workload's current MACs into it (assetGhostMergeService eligibility; skipped when the holder carries any workload source), Event `asset.duplicate_merged`, then reloads the asset's MAC rows so the pass's full-replace `reconcileMacAddresses` keeps the transferred ones. A hostname is never an identity (rule 91) — an unlinked name match is a pending Conflict.
- Placement is per host: each VM / container lands on the host its `hostKey` names (absent = the single host) — the dependency edge and `virtualization.hostAssetId` / `hostName`; a keyed host's `virtualization` also carries `hostKey` + `online`, and `vmCount` / `containerCount` count that host's workloads only.
- A workload whose prior `virtualization.hostAssetId` differs from this run's logs `asset.<platform>.moved` (`VM "x" moved from <label> host A to B`; details `{ integrationId, integrationName, fromHostAssetId, toHostAssetId }`) — a live migration or HA restart moves the edge and therefore its alert suppression.
- A host the platform reports OFFLINE (`online === false`, a cluster node its peers say is down) is synced with `present: false` — its `lastSeen` is NOT bumped — and, when it reports no pools (it cannot be asked), its prior `virtualization.pools` are carried forward. An ONLINE host reporting no pools clears them.
- The sweep never runs on a scoped / incomplete / empty-after-populated read, is refused past `absenceExceedsGuard`, and retains rows for names still in the pre-filter lists. Pass E also sweeps HOST rows (`kinds.host` externalIds not among this run's hosts — a node removed from the cluster), guarded against `priorHostCount` separately from the workloads' `priorWorkloadCount`; a single-host platform's `:host` row is always current, so it is never swept. The decommission Event names the role with `workloadContainerNoun(platform)` ("App" on TrueNAS, else "Container"), "VM", or "Host".
- The host's `ip` arrives as the integration's configured host, which may be a NAME. `resolveWorkloadHostAddress` resolves it (configured resolver, then the system resolver — what the integration's own connection used) before Pass A: Asset.ipAddress only ever receives an address, the name fills a blank `dnsName` (create, or update when blank — the vCenter FQDN pattern), and an unresolvable name leaves ipAddress null on create and clears a stored non-IP value on update (hosts synced before this fix carried the name there).
- Edges are delete-replaced only on full runs, scoped to `source = platform` and this integration's prior + current children.
- A container that reports no address of its own (`ip: null`) has a stale `ipAddress` CLEARED on update — only the host's address or the one this platform last reported (`staleContainerIps`, computed from the PRIOR source row before the upsert replaces it); an operator-typed address stays. Without it a container moved onto host networking kept its old address and ICMP stayed aimed at it.
- A container's `networkMode` and own `ip` ride both the observed blob and `virtualization`; the host's `virtualization.pools` carries the pool LAYOUT (`filesystem` / `healthDetail` / `scan` / `groups`) when the platform published it — read by the asset details Storage table and Pool devices block.
- `virtualization` is rewritten each run, so anything another writer stamps on it (today `monitoringPausedByStop`, rule 94) must be carried forward here; a container's `updateAvailable` is carried when the platform could not answer this run.

**When changing this:**
- A new role field: the shared observed builder here + the `workloadRule` projection rules + the `/assets/:id/virtualization` workload branch + `_assetWorkloadHTML` in public/js/assets.js.
- A new workload platform: polaris-change-impact → cross-cutting/integration-type-onboarding.md (the Proxmox VE worked example is the multi-host one). A platform with several hosts sets `WorkloadHost.key` and the workloads' `hostKey`; one whose container names are not unique sets `identityKey`.
- Extend tests/unit/workloadSync.test.ts (pure parts) and tests/integration/workloadSync.test.ts (the DB round trip).

---

## services/truenasService.ts

**What it owns:** The TrueNAS SCALE integration's client — the versioned JSON-RPC 2.0 over WebSocket API (`wss://<host>/api/current`, TrueNAS 25.04+; REST is deprecated in 25.10 and gone in 26.04), authenticated per socket with `auth.login_with_api_key`. `TrueNasSession` is one authenticated socket: `call` (id-matched request/response, per-call timeout), `firstEvent` (`core.subscribe` → the first `collection_update` for that collection, or null after a window), `waitForJob` (polls `core.get_jobs` every 2 s — every App / VM action is a JOB that returns an id immediately). Discovery reads `system.info` (required — it is the connection check) plus `pool.query`, `app.query`, `vm.query`, `disk.temperatures`, `disk.query` in parallel, each degrading on its own. A snapshot adds the `reporting.realtime` (host CPU per core, memory, link state) and `app.stats` (per-App CPU / memory) events on the same socket, plus a best-effort `interface.query` for the host interfaces' addressing (IP / MAC / VLAN — the realtime event carries none). Normalized to the shared workload shapes. A TrueNAS "container" asset is an APP (a compose project) — the unit TrueNAS starts, stops and upgrades.

**Public API:** testConnection, discoverInventory, fetchTrueNasSnapshot, proxyQuery (read methods only — `isProxyReadMethod`: `.query` / `.get_instance` / `.config` / `.info` / `.status` / `.upgrade_summary` / `.temperatures` + an explicit list), appAction (start / stop / restart = `app.redeploy` / update = `app.upgrade` to latest when the catalog offers one, else `app.pull_images` with redeploy), vmAction (start / graceful stop with force-after-timeout / restart), refreshUpdateChecks (`catalog.sync`, best-effort), TrueNasSession, RateCounters (re-exported — the class lives in src/utils/rateCounters.ts since Proxmox shares it); pure parsers parseTrueNasHost / parseTrueNasPools / parseZfsTopology / trueNasDiskFacts / parseTrueNasDisks / parseTrueNasVms / parseTrueNasApps / appNetworkNames / parseTrueNasRealtime / parseTrueNasAppStats / parseTrueNasIfaceAddressing / applyTrueNasIfaceAddressing / truenasVersion; TrueNasConfig, TrueNasDiskFacts.

**Cross-service deps:** discovery/workloadSync (types + `normalizeWorkloadState`), utils/workloadSources (`reportableWorkloadIp`), utils/rateCounters (`RateCounters`, `RATE_COUNTER_MAX_GAP_MS`).

**Used by:** src/api/routes/integrations.ts — both test-connection handlers + the Query API branch. src/services/discovery/discoveryEngine.ts — preflight + dispatch (`discoverInventory` → `syncWorkloadDevices`). src/services/workloadMonitorService.ts — `fetchTrueNasSnapshot` behind the per-integration workload snapshot cache (the `truenas` polling method, dispatched from monitoringService). src/services/workloadActionService.ts — `appAction` / `vmAction` / `refreshUpdateChecks` (rule 94).

**Invariants:**
- An `app.query` or `vm.query` that fails (Apps service unconfigured, a key without APPS_READ / VM_READ) marks the inventory INCOMPLETE, never empty — the sweep must not read it as deletions.
- `system.info.model` is the CPU; the machine model is `system_product`.
- `vm.query.memory` is MiB. VM MACs come only from `devices[]` with `dtype: "NIC"`.
- `reporting.realtime` interface figures and `app.stats` `networks[]` are RATES (bytes/s), not counters — never written as a counter. `RateCounters` (src/utils/rateCounters.ts) INTEGRATES them into running counters (one instance per host, process-lifetime, monitor role only; a gap over `RATE_COUNTER_MAX_GAP_MS` = 5 min restarts at 0, which the interface pipeline reads as a reset). Errors / drops stay null: TrueNAS does not report them.
- Host interface IP / MAC / VLAN come from `interface.query` (one address per row, IPv4 first — `state.aliases` INET, then the configured `aliases` — and only then the first routable INET6, never `fe80::` link-local; `state.link_address`, then `permanent_link_address`), merged onto the realtime rows by name. A bridged host carries its address on `br0`, which keeps it; Docker / libvirt plumbing (`docker0`, `br-<id>`, veth, vnet) keeps only its MAC (`reportableWorkloadIp`, shared with Unraid). A failed `interface.query` leaves the rows unaddressed and the snapshot otherwise intact.
- `app.stats` `cpu_usage` is ALREADY a share of the host (TrueNAS divides by its core count) — never divided again; only Unraid's docker figure is.
- Host memory follows TrueNAS's dashboard: `arc_size` → `memCachedBytes` (ZFS Cache), `physical_memory_available` → `memFreeBytes`, used = the rest (Linux does not count the ARC as available, so total − available alone read every NAS as nearly full). Bands clamped to sum to the total.
- A pool's layout (`parseZfsTopology`) is written only when `pool.query` carried a `topology`; a top-level DISK vdev is a one-disk stripe.
- TrueNAS REVOKES an API key used over plain HTTP: `useTls: false` exists for lab installs behind a TLS-terminating proxy, and the form says so.
- One socket, one login per discovery / snapshot / action, closed in `finally`. Not persistent across ticks: the snapshot cache bounds how often a socket opens.

**When changing this:**
- Method and field shapes are from the published docs (api.truenas.com/v25.10); verify on a real 25.10 box and refresh tests/unit/truenasService.test.ts (which also runs the session against a stub JSON-RPC server — extend the stub with any new method).
- A new projected field → the `workloadRule` entries in `src/utils/assetProjection.ts` + the shared observed builders in workloadSync.

---

## services/proxmoxService.ts

**What it owns:** The Proxmox VE integration's client — REST over HTTPS (`/api2/json`, default port 8006) with an API token (`Authorization: PVEAPIToken=<user@realm!name>=<secret>`; config keys `apiTokenId` + the sealed `apiToken` — NOT `tokenId`, which an llm integration's config uses for a Polaris token), GET only. The one CLUSTERED workload platform: every node is a host (`WorkloadHost.key` = node name, `online` from `/cluster/status`), every guest names its node (`hostKey`), and an LXC carries `identityKey` = its VMID. `proxmoxGet` tries each configured address (`host` + `fallbackHosts`) in order, starting with the last one that answered; only a CONNECTION failure (`EndpointUnreachable`) moves on — any HTTP answer, a 401 included, is the cluster's verdict and is thrown. Discovery (`readCluster` with storage + guest refresh) reads `/cluster/status` + `/cluster/resources`, `/cluster/ceph/status` (an error = no Ceph), per online node `status` + the last RRD row + `storage` + `disks/zfs` (+ `disks/zfs/<pool>` detail) + `disks/list`, and per guest its `config` plus — when running — the guest agent's `network-get-interfaces` (QEMU, only when `agent` is enabled) or `interfaces` (LXC). A snapshot reads only status + resources + per-node status/RRD; guest detail is cached per integration (30 min, refreshed by every discovery; a tick reads only guests it has not seen) and pools are cached (a tick re-reads storage only when the cache is over 5 min old).

**Public API:** testConnection, discoverInventory, fetchProxmoxSnapshot, proxmoxGet, proxmoxEndpoints, proxyQuery + isProxyReadPath (a path allow-list regex: version, cluster status/resources/HA/ceph, node status/network/storage/disks/rrddata, guest config/status/interfaces/agent network + osinfo — never `/access`, never an action), ProxmoxApiError; pure parsers parseProxmoxClusterStatus / parseProxmoxResources / parseProxmoxNetConfig / parseProxmoxGuestDetail / firstGuestIpv4 / buildProxmoxGuests / parseProxmoxZfsGroups / parseProxmoxZfsScan / parseProxmoxPools / parseProxmoxCephHealth / parseProxmoxDisks / proxmoxVersion / lastRrdRow / proxmoxNodeUsage / proxmoxGuestUsage / buildProxmoxHost; ProxmoxConfig.

**Cross-service deps:** discovery/workloadSync (types only), utils/workloadSources (`normalizeWorkloadState`, `workloadHostUsageKey`), utils/rateCounters (`RateCounters` — node traffic), utils/concurrency.mapWithConcurrency (6 node / guest reads in flight per integration).

**Used by:** src/api/routes/integrations.ts — both test-connection handlers + the Query API branch. src/services/discovery/discoveryEngine.ts — preflight + dispatch (`discoverInventory` → `syncWorkloadDevices`). src/services/workloadMonitorService.ts — `fetchProxmoxSnapshot` behind the per-integration workload snapshot cache (the `proxmox` polling method). NOT workloadActionService: Proxmox is read-only (`platformHasActions`).

**Invariants:**
- Templates (`template: 1` in `/cluster/resources`) are dropped — they never run.
- `/cluster/resources` lists every guest on every node, online or not, so the guest LIST is complete whenever it answered; a guest whose config could not be read sets `inventoryComplete: false` (its identity could fall back to its name) so the sweep holds.
- A VM's identity is its `smbios1` UUID; an LXC's is its VMID (`identityKey`) — LXC hostnames need not be unique across a cluster.
- Guest address: the guest agent's / container's live first usable IPv4 (never loopback or link-local), else the config's static one (QEMU cloud-init `ipconfigN`, LXC `netN ip=`); `dhcp` is not an address.
- Node memory: Proxmox's `used` is total − available and INCLUDES the ZFS ARC; the ARC (RRD `arcsize`, rounded) is carved out into `memCachedBytes`, `memFreeBytes` = total − used — used + cached + free = total. Verified against the kernel on PVE 9.2.
- Guest CPU is a share of the guest's OWN vCPU allotment (`cpu` × 100), the figure the guest itself would report. Guest network is one cumulative row ("all interfaces", from `netin`/`netout`), only while running. The node has NO per-NIC counters in the API: its RRD node-wide rate is integrated by `RateCounters` into one row.
- Pools: each ZFS pool once (layout from `disks/zfs/<pool>`, scan from its `scan:` line), every other ACTIVE storage as a capacity row; a `zfspool` storage is not repeated. Ceph health (`HEALTH_*` + first check summaries) rides `rbd` / `cephfs` storage rows. Shared storage appears on every node that mounts it.
- The API publishes no sensors and no hardware identity: no temperature stream (`PROXMOX_STREAMS`), and node serial / manufacturer stay null (`model` is the CPU model).

**When changing this:**
- Shapes were captured from a live two-node PVE 9.2 cluster (the WSL lab); refresh tests/unit/proxmoxService.test.ts from a real capture, not from the docs. Ceph was NOT available in the lab — its shapes come from the API docs and are unverified.
- A new projected field → the `workloadRule` entries in `src/utils/assetProjection.ts` + the shared observed builders in workloadSync.

---

## services/cohesityService.ts

**What it owns:** The Cohesity integration's client (business rule 209) — HTTPS GET to the cluster's REST API (`/irisservices/api/v1/public/*` and `/v2/*`, port 443). Auth is either the `apiKey` header (the key in the sealed `apiToken`) or a user name + password (+ `domain`, blank = LOCAL) exchanged at `POST /irisservices/api/v1/public/accessTokens` for a Bearer token cached 20 h (`cohesityGet` re-signs once on a 401). A storage platform: hosts only. The cluster is the host keyed `cluster` (its VIP as `ip`, capacity + storage domains as pools, the 30-second I/O window, open alerts and the last 24 h of protection runs as sensors); each node is a host keyed by its node id (address, serial — the chassis serial only when the node has none —, model, capacity, disk health and SSD wear, interfaces). One read (`readCluster`) takes cluster + nodes (required), alerts, local disks and interfaces (optional — a failure leaves them out); storage domains and the protection-run summary are a slow read cached 5 min per cluster.

**Public API:** testConnection, discoverInventory, fetchCohesitySnapshot, proxyQuery + isProxyReadPath (a path allow-list regex: cluster, nodes, node status, alerts, interface, viewBoxes, stats, protection jobs / runs, the v2 cluster / chassis / disks / interfaces / alerts-summary / protection-groups reads — never accessTokens, users or an action); pure parsers cohesityEnumWord / parseCohesityCluster / parseCohesityNodes / countCohesityAlerts / parseCohesityLastRunStats / parseCohesityDisks / parseCohesitySpeedMbps / parseCohesityInterfaces / parseCohesityStorageDomains / cohesityClusterSensors / cohesityNodeSensors / buildCohesityHosts; CohesityConfig.

**Cross-service deps:** discovery/workloadSync (types only), utils/workloadSources (`workloadHostUsageKey`), utils/hardwareSensors (type only).

**Used by:** src/api/routes/integrations.ts — both test-connection handlers + the Query API branch (audited `integration.query`). src/services/integrationAdapters.ts — the `cohesity` adapter. src/services/discovery/discoveryEngine.ts — dispatch (`discoverInventory` → `syncWorkloadDevices`). src/services/workloadMonitorService.ts — `fetchCohesitySnapshot` behind the per-integration snapshot cache (the `cohesity` polling method).

**Invariants:**
- Sensor rows use the closed `HardwareSensorClass`: performance, alert and protection-run rows are `other`; disk rows `disk` (rule 209).
- 429 and 5xx are `CohesityUnreachable` (the host probe fails — the cluster's own API not answering is the finding); a 401 / 403 is a credential error naming the path.
- Read-only: no workload actions (`platformHasActions` is false for every storage platform).

**When changing this:**
- Every shape was written from Cohesity's API documentation, never captured from a cluster: `/public/interface`'s shape, whether `usagePerfStats` I/O figures are window counts or rates, and API-key support on the v1 endpoints are unverified. Refresh tests/unit/cohesityService.test.ts from a real capture when one exists.
- A new projected field → the `workloadRule` entries in `src/utils/assetProjection.ts` + the shared observed builders in workloadSync.

---

## services/pureStorageService.ts

**What it owns:** The Pure Storage integration's client (business rule 209), over one of two transports (`pureTransport(config)`, default `direct`). **direct**: one FlashArray / FlashBlade's REST 2.x — `GET /api/api_version` (FlashArray answers `version`, FlashBlade `versions`; `pickRestVersion` takes the newest 2.x), log in with the `api-token` header (FlashArray `POST /api/2.N/login`, FlashBlade `/api/login`), then the returned `x-auth-token` on every call (re-login once on a 401), paging on `continuation_token`. **pure1**: every array in the organization from `api.pure1.purestorage.com` (`PURE1_HOST`, fixed) — an RS256 JWT (`buildPure1Jwt`: iss = the application ID in `clientId`, signed with the RSA private key in the sealed `clientSecret`, passphrase in the sealed `password`) exchanged at `/oauth2/1.0/token` for a Bearer token, then `/api/1.7` lists plus `/metrics` (catalogue, cached 6 h) and `/metrics/history` (grouped by resolution, ≤ 32 series a call). Both normalize into one `PureArray` model; each array becomes a host keyed `pureArrayKey(name)` (lower-cased name — the same on both transports). A Pure1 read is cached 5 min per (clientId, filters) because Pure1's data moves no faster.

**Public API:** testConnection, discoverInventory, fetchPureSnapshot, proxyQuery + isProxyReadPath (a resource allow-list: arrays / space / performance, controllers, hardware, drives, blades, network-interfaces, ports, alerts, volumes, hosts, file-systems, buckets, metrics[/history], subscriptions, fleets), pureTransport, PURE1_HOST, PureCloudUnavailable; pure pieces pickRestVersion / buildPure1Jwt / pure1QuotedList / productFromOs / parsePureComponents / parsePureControllers / countPureAlerts / parsePurePerf / parsePureNics / pureManagementIp / parsePure1Catalogue / latestPure1Values / passesArrayFilter / pureArrayKey / pureArraySensors / buildPureHost / pureInterfaceRows; PureConfig, PureArray.

**Cross-service deps:** discovery/workloadSync (types only), utils/workloadSources (`workloadHostUsageKey`), utils/integrationFilter (`matchesWildcard`), utils/hardwareSensors (type only).

**Used by:** src/api/routes/integrations.ts — both test-connection handlers, `PURE1_HOST` in the config schema and the PUT path, the Query API branch. src/services/integrationAdapters.ts — the `pure` adapter. src/services/discovery/discoveryEngine.ts — dispatch. src/services/workloadMonitorService.ts — `fetchPureSnapshot` (the `pure` polling method).

**Invariants:**
- **A Pure1 outage is not an array outage**: Pure1 5xx / 429 / connection failure throws `PureCloudUnavailable` (`intermediary = true`), which `readWorkloadAsset` turns into an `unreachable` reading with no role, so the probe SKIPS every array (rule 209). A direct read failing is `PureUnreachable` and fails the probe.
- An array whose Pure1 `_as_of` is over an hour old is `online: false` with an `offlineReason` naming the gap; a fresh one is `online: null` (no verdict — the probe's own read decides).
- Pure1's array filter (`arrayInclude` / `arrayExclude`, include wins) narrows the read, and the result carries `presentHostKeys` (every array Pure1 listed) so the sweep never decommissions a filtered array.
- Sensor rows use the closed `HardwareSensorClass`: performance, controller, chassis / blade / shelf and alert rows are `other`; temperature / fan / power / disk keep theirs.
- Read-only: no workload actions.

**When changing this:**
- Written from Pure's documentation only: FlashArray NIC `speed` units (treated as Gbit/s on direct FlashArray), Pure1 metric names beyond the confirmed ones (`PURE1_METRICS` lists preferences, intersected with the catalogue), Pure1 list quoting and `_as_of` semantics are unverified. Refresh tests/unit/pureStorageService.test.ts from a real capture when one exists.
- `transport` is a destination key (utils/secretDestination.ts, rule 111): a new transport-like field must join it.

---

## services/genericApiService.ts

**What it owns:** The Generic API ("build your own") integration's client and mapper (business rule 100). It reads an operator-described REST endpoint and maps each record onto asset fields through JSON paths (utils/jsonPath.ts). The request is host + port + origin-relative path, GET or POST (with a JSON body), extra headers, and one of six auth types: none, bearer, a key in a header, a key in the query string, Basic, or OAuth 2.0 client credentials (`fetchOauthToken`, one token per run, never cached). Pagination is one of five modes (`none` / `page` / `offset` / `cursor` / `link`). The record list sits at `recordsPath`, and `fieldMap` maps paths onto 21 fields (`GENERIC_API_FIELDS`: the identity / network / hardware / OS / type / location eleven, then assetTag, department, assignedTo, description, tags, acquiredAt, warrantyExpiry, purchaseOrder, latitude, longitude). Up to five **detail queries** (`detailQueries`, rule 100(f)) make one more request per record from a `{{json.path}}` template and map fields from that response (`GENERIC_API_DETAIL_FIELDS`: every field but `id`). The mapper reads them as layers, the last query first, then the list record. One of four identity fields keeps a record on one asset (`id` / `serialNumber` / `macAddress` / `hostname`, normalized by `identityKeyFor`), always read from the LIST record. The service also owns the asset-type translation table and the default type and manufacturer. Inventory only: it neither monitors, pushes, nor writes to the source.

**Public API:** testConnection, previewGenericApi, discoverGenericApi, discoverGenericApiNetwork, previewGenericApiNetwork, mapNetworkSubnet, mapNetworkAddress, findInvalidNetworkQuery, GENERIC_API_NETWORK_KINDS / _FIELDS / _LIMITS, GENERIC_API_ADDRESS_SOURCE_TYPE, fetchGenericApiRecords, fetchGenericApiDetails, fetchDetailsForRecord, mapGenericRecord, fetchOauthToken, buildRequestHeaders; pure pieces: buildRequestUrl (optional path override), buildAuthHeaders, endpointOrigin, isSafeRequestPath, resolveSameOriginUrl, parseNextLink, identityKeyFor, passesDeviceFilter, findInvalidPath, detailPlaceholders, fillDetailTemplate, parseLooseDate, GENERIC_API_FIELDS, GENERIC_API_DETAIL_FIELDS, GENERIC_API_LIMITS; test seam `_setRequestImplForTests`; types GenericApiConfig, GenericApiDetailQuery, GenericApiDetailLayer, GenericApiMappedRecord, GenericApiDiscoveryResult, GenericApiPreview.

**Cross-service deps:** none. Utils only: netGuard (`assertOutboundHostAllowed`), jsonPath, mac (`normalizeMacsDistinct`), serialNumber (`usableSerialOrNull`), cidr (`isValidIpAddress`), integrationFilter (`matchesWildcard`), geo (`isValidGeoCoord`), concurrency (`mapWithConcurrency`).

**Used by:** src/services/discovery/genericApiNetworkSync.ts takes `discoverGenericApiNetwork`'s results (types only; discoveryEngine makes the call). src/api/routes/integrations.ts uses it for both test-connection handlers, `POST /integrations/generic-api/preview`, and the config schema's `isSafeRequestPath` / `findInvalidPath` refinements. src/services/discovery/discoveryEngine.ts uses it for the preflight (`runPreflightTest`) and for runDiscovery's genericapi branch (`discoverGenericApi` → `syncGenericApiDevices`). src/services/discovery/genericApiSync.ts imports only its types.

**Invariants:**
- Every outbound request goes through `send()`: the scheme check and `assertOutboundHostAllowed` run BEFORE the transport, for the endpoint, an OAuth token URL and every next-page URL alike. A Link-header or cursor URL is accepted only on the endpoint's own origin (`resolveSameOriginUrl`); the request path must be origin-relative (`isSafeRequestPath`). Redirects are reported, never followed.
- An incomplete read is reported as incomplete (`complete: false`), never as a short feed. That covers a later page that failed, the page or record cap, a next URL off-origin, a source that answers the same page twice (`fingerprint` of the first record), and a cancelled run. A FIRST page that fails throws instead, so the run errors and writes nothing.
- Page / offset paging without a page-size parameter keeps asking until an empty page; with one, a short page is the last.
- A page body over `GENERIC_API_LIMITS.maxPageBytes` (25 MB) is refused, never truncated into JSON.parse.
- Mapping drops the all-zero MAC (rule 97) and refuses a placeholder serial (rule 84); a value in the IP field that is not an address is ignored. A record without a usable identity is counted (`unmapped`, first five reasons kept), never silently skipped; a repeated identity keeps the first record (`duplicates`).
- `presentIdentities` is the identity set BEFORE the device filter (rule 70(b)): a filtered-out record still exists.
- Secrets live only under the sealed keys `apiToken` / `password` / `clientSecret`; custom headers are not sealed.
- Detail queries run only after the list is mapped for identity and de-duplicated (`discoverGenericApi` pass 1, then `fetchGenericApiDetails`, then the full map and the device filter). A detail failure lands in that record's `failures` and the run's warnings; it never drops the record, changes `presentIdentities` or touches `complete`. A placeholder value is URL-encoded into the path (JSON-escaped into a body), `.` / `..` refused, and the request goes through `buildRequestUrl(config, path)` + `send()`. One OAuth token serves the list and every detail request (`buildRequestHeaders`, passed in as `opts.headers`). Concurrency `detailConcurrency` (default 4, max 16); at most `maxDetailRequests` (20 000) a run, split across the queries.

- **`discovery/genericApiSync.ts` writes only what changed** (efficiency audit): an unchanged record's source row is bumped (`syncSteps.bumpSourcesSeen`) instead of upserted, its asset write drops unchanged keys (`utils/assetWritePrune`, first write per asset per pass), and updates + MAC reconciles are flushed concurrently after the loop, merged per asset, BEFORE the missing-record sweep reads the source rows. A new field in `genericApiObserved` is compared by `syncSteps.observedUnchanged` automatically; a new per-run field other than `syncedAt` would defeat the skip and must be excluded there.

**When changing this:**
- A new mapped field must land in these places together: `GENERIC_API_FIELDS` (the route's `GenericApiFieldMapSchema` is built from it), `GenericApiMappedRecord` + `mapGenericRecord`, `_GENERIC_API_FIELDS` in public/js/integrations-generic-api.js, the observed blob in genericApiSync, and EITHER a `generic-api` projection rule (a column another source projects) OR `GENERIC_API_FEED_FIELDS` (a column nothing projects, rule 100(g)).
- A new auth type or pagination mode must also be added to the route schema enum, the dialog's pickers (`data-ga-auth` / `data-ga-page`), and the tests in tests/unit/genericApiService.test.ts. Each pagination mode has a fake-transport case there; the SSRF guard refuses loopback, so the tests cannot run a local server.

---

## services/discovery/genericApiSync.ts

**What it owns:** The Generic API asset sync. `syncGenericApiDevices` turns a `GenericApiDiscoveryResult` into assets with one `generic-api` AssetSource row per record, externalId `${integrationId}:${identity}` (utils/genericApiSource.ts). It also runs the opt-in missing-record sweep. See polaris-monitoring-discovery → discovery-directory-vcenter-arc.md § Generic API.

**Public API:** syncGenericApiDevices, genericApiObserved, resolveGenericAssetType, genericApiSweepBlockedReason, genericApiFeedFieldUpdates, mergeGenericFeedTags, GENERIC_API_FEED_FIELDS, GenericApiSyncSummary.

**Cross-service deps:** discoveryEngine (exported `indexHostname` / `lookupHostname` / `normalizeMacKey` / `upsertAssetConflict`), assetTypeService.listAssetTypes, eventLogService, discovery/syncLog.makeSyncLog (the sync-pass log writer), discovery/syncSteps (`loadAssetsForSync`; `decommissionUnclaimedAssets` with `ownedOnly` — rule 70), macAddressService.reconcileMacAddresses; utils `mergeObservedMacs` (`keepSource`) / `copyProjectedFields` (serial `fillOnly`).

**Used by:** src/services/discovery/discoveryEngine.ts (runDiscovery's genericapi branch).

**Invariants:**
- It never writes `Asset.lastSeen` (rule 12). The source row's own `lastSeen` is "the feed listed it", which is projection freshness only. Presence comes from the post-sync presence pass (`generic-api` is a presenceVerificationService candidate kind).
- It never writes `monitored`: it calls no `buildMonitoredSweep` and has no class block. monitorOverrideService's recompute and sweep exclude `genericapi` integrations, so a monitored generic asset never reads as an override.
- The match cascade is own source row → MAC → unique serial (`indexUniqueBy`) → hostname collision → pending Conflict (`sourceType: "genericapi"`, `genericObserved` = the full blob) → create. A MAC or serial hit on an asset that already carries a DIFFERENT record of this integration is refused and falls through.
- On update it claims an UNOWNED asset only (`discoveredByIntegrationId`), retypes only from `other`, fills the serial only when blank, and otherwise writes the projection, where `generic-api` ranks below every first-party source. Coordinates come from the projection too, never over `coordSource: "manual"`.
- The columns no source projects (`GENERIC_API_FEED_FIELDS`: department, assignedTo, purchaseOrder, description, assetTag, acquiredAt, warrantyExpiry) go through `genericApiFeedFieldUpdates` (rule 100(g)): filled when blank, changed only while the asset still holds the value of this record's PREVIOUS observed blob (read from its own source row before the upsert), never cleared. No description on an asset another integration owns; an asset tag another asset holds is left off and logged (`assetIdByTag`, preloaded once). Tags: `mergeGenericFeedTags` adds the feed's, drops the ones the previous blob listed and this one does not.
- An asset type is the mapped type if the AssetTypeDef registry knows it, else the integration default if known, else `other` (`resolveGenericAssetType`). The registry refuses unknown types at write time.
- The sweep is off unless `decommissionMissing`. It is refused on an incomplete read and on an empty read against a populated integration (`genericApiSweepBlockedReason`), and past `absenceExceedsGuard`. It decommissions only assets no other inventory source claims AND that this integration owns or nothing owns (rule 70); otherwise only this feed's row goes.

**When changing this:**
- A new observed key: `genericApiObserved` + its projection rule + the conflict fallback blob in conflictResolutionService (`upsertConflictAssetSource`).
- Extend tests/unit/genericApiSync.test.ts (pure parts + projection placement) and tests/integration/genericApiSync.test.ts (the DB round trip).

---

## services/discovery/genericApiNetworkSync.ts

**What it owns:** The Generic API integration as a NETWORK source (business rule 100(j)). `syncGenericApiNetwork` writes the results of `genericApiService.discoverGenericApiNetwork` into IPAM: subnets, then addresses (leases → `dhcp_lease`, reservations → `dhcp_reservation`, assignments → `external`), then the sweeps. A dedicated writer, deliberately NOT `syncDhcpSubnets`: that one preloads every asset and source row, runs the Fortinet asset phases and re-points subnet ownership every run.

**Public API:** syncGenericApiNetwork, GenericApiNetworkSummary, GENERIC_API_FEED_SOURCE_TYPES, defaultLeaseExpiry, pickSubnetForIp, dedupeFeedAddresses.

**Cross-service deps:** subnetService.createSubnetRowChecked (the per-block lock + overlap + exclusion seam), dnsResolvedReservationService.releaseDnsResolvedAt, discoveryEngine (exported `upsertConflict` / `computeConflictFields`), eventLogService, discovery/syncLog.makeSyncLog (the sync-pass log writer); utils cidr, subnetExclusion, directoryAbsence.

**Used by:** src/services/discovery/discoveryEngine.ts — runDiscovery's genericapi branch, after the device sync (skipped when `readDevices: false`), only when `networkQueries` is non-empty; its counts feed the run summary (subnets created / claimed / deprecated).

**Invariants:**
- Subnets: created only inside an existing block (`mostSpecificContaining` over v4 blocks) through `createSubnetRowChecked` with the exclusions; an excluded, overlapping, deprecated-here or block-less CIDR is skipped and named. A live subnet with the CIDR: its own is refreshed (VLAN, lastDiscoveredAt); an unowned one is CLAIMED (discoveredBy, tag `genericapi`, purpose / VLAN only if blank — name and purpose kept, `subnet.claimed`); one another integration owns is never touched. `fortigateDevice` / `fortigateSerial` are never written. New subnets log `subnet.created`.
- Addresses go only into subnets this integration owns (most specific live one). A feed with no subnet query claims the unowned subnet an address falls in; one with a subnet query skips addresses in subnets it does not own. Never into a subnet another integration owns.
- Existing active row at the address: `manual` → `upsertConflict` with a proposal carrying the existing value for every field the feed lacks and the existing projectRef (no card over a label or a blank), skipped when a push is in flight; a feed type (`dhcp_lease` / `dhcp_reservation` / `external`) → updated in place; `dns_resolved` → released then recreated; anything else (vip, interface_ip, infra) → left alone. Conflicts are raised against manual rows ONLY (accept on any other kind merges it into a VIP).
- Leases carry `expiresAt` (the feed's, else `defaultLeaseExpiry`: max(24 h, 2 × pollInterval)); an already-expired lease is not written; leases are never swept. Creates are `createMany({ skipDuplicates })` in chunks of 500 (a concurrent writer at the same address wins quietly); updates are `$transaction` chunks of 200.
- Release (`releaseMissingAddresses`, default on): `dhcp_reservation` / `external` rows in owned subnets that a run did not report, only when every query of that kind is complete and within `absenceExceedsGuard`; pre-deletes an older released row at the address (the unique key); one `reservation.genericapi.released` Event each. Subnet deprecation (`deprecateMissingSubnets`, default off): owned, non-excluded subnets not listed, on a complete read of every subnet query, guarded, `subnet.deprecated` with reason `missing-from-generic-api-feed`.
- `lastSeenLeased` is never written (a feed row is not presence, rule 100(a)); nothing is pushed (`pushReservations` cannot be stored on the type).

**When changing this:**
- A new address kind = `GENERIC_API_NETWORK_KINDS` / `_FIELDS` / `GENERIC_API_ADDRESS_SOURCE_TYPE` (genericApiService), `KIND_PRECEDENCE` here, the route's `GenericApiNetworkQuerySchema`, `_GA_NETWORK_KINDS` in public/js/integrations-generic-api.js, and — for a new sourceType — the enum migration plus every label list (ip-panel, assets-ipcontext, events.js, recentReservations, mobile reservation-actions, dashboard `RESERVATION_SOURCE_TYPES`) and the `DELIBERATE_RESERVATION_SOURCE_TYPES` decision.
- Extend tests/unit/genericApiNetworkSync.test.ts (pure parts) and tests/integration/genericApiNetworkSync.test.ts (the IPAM round trip).

---

## services/activeDirectoryService.ts

**What it owns:** On-prem Active Directory device discovery via LDAP/LDAPS client (computer objects, OU filtering, SID/GUID identity, disabled-account handling).

**Public API:** testConnection, proxyQuery, discoverDevices, adSweepBlockedReason, ActiveDirectoryConfig, DiscoveredAdDevice, AdDiscoveryResult, AdDiscoveryProgressCallback.

**Scoped (single-object) discovery:** `discoverDevices` takes a 4th arg `scope?: { objectGuid }` — the asset slide-in's Discover Now. It ANDs `(objectGUID=\xx\xx…)` into the computer-object filter, still searching from `config.baseDn` at the configured scope (so an object moved out of the base DN correctly returns nothing — the same answer a full run gives). Keyed on the GUID, NOT the DN: a computer object that moves OU keeps its GUID and changes its DN, so a DN-based search would silently find nothing for exactly the machines most likely to need a refresh. The escaped-byte form comes from `ldapGuidFilterValue` (`src/services/discovery/discoveryScope.ts`), which is the exact inverse of `decodeObjectGuid` — both are wire-order, no byte-swapping — and a malformed GUID throws 400 rather than building a filter that matches the wrong object.

**Cross-service deps:** `src/services/discovery/discoveryScope.ts -> ldapGuidFilterValue` (pure). Otherwise a pure LDAP client; no service-to-service calls.

**Used by:** src/api/routes/integrations.ts — discovery trigger, test connection, manual LDAP proxy query. src/services/discovery/discoveryEngine.ts — sync path syncActiveDirectoryDevices.

**Invariants:**
- LDAP simple bind (no Kerberos); default port 636 (LDAPS) or 389 (plain LDAP).
- Device identity: AD `objectGUID` (lowercased hex) → `Asset.assetTag = "ad:{guid}"` (legacy) and `AssetSource.externalId` with `sourceKind="ad"`.
- Cross-link via `objectSid` (string SID) == Entra's `onPremisesSecurityIdentifier` → `tags` stamped with `sid:{SID}` (uppercase) for hybrid-join matching.
- Disabled accounts (userAccountControl & 0x2) → `decommissioned` status when includeDisabled=true (default); skipped entirely when false.
- `ouInclude`/`ouExclude` filters match against full distinguishedName with wildcard support (e.g., `*OU=Workstations*`).
- `lastLogonTimestamp` replicates ~14 days; use as coarse "last seen" signal only.
- Paged subtree search under baseDn with filter `(&(objectCategory=computer)(objectClass=computer))`; hard cap 10,000 results.
- proxyQuery is LDAP search pass-through (filter/baseDn/scope/attributes/sizeLimit configurable).
- `AdDiscoveryResult` carries the disappearance sweep's inputs alongside `devices`: `presentObjectGuids` + `disabledObjectGuids` are the RAW read (before `ouInclude`/`ouExclude` and before the `includeDisabled=false` skip), `inventoryComplete` is false when the parse loop was cancelled or the 10,000-object cap was hit, `scoped` when the run was narrowed. A new early return, a new swallowed failure or a new exclusion in the read must keep those honest or the sweep reads the gap as deleted devices — the same contract `discoverInventory` has to `presentVmMorefs`. `adSweepBlockedReason` is pure and lives here for the same reason vCenter's does: it is the only unit-testable part of that pass (business rule 70).

**When changing this:**
- Verify LDAP bind connection + TLS options (verifyTls flag) still work for LDAPS.
- Test OU filtering (ouInclude/ouExclude wildcard match) against distinguishedName.
- Confirm disabled-account tagging (`ad-disabled` tag) and status logic (decommissioned).
- Check SID cross-link stamping `sid:{SID}` (uppercase) for hybrid-join asset deduplication.
- Validate syncActiveDirectoryDevices creates correct AssetSource rows with sourceKind="ad".
- Test paged search (page size 1000) doesn't miss assets with large OU hierarchies.
- syncActiveDirectoryDevices in discoveryEngine.ts runs a forward-DNS pre-pass (via dnsService.getConfiguredResolver) to fill Asset.ipAddress for new + IP-less existing assets. Gate is `!existing.ipAddress` — never overwrites a non-empty IP from FortiGate/Entra/operator. ipSource stamped "activedirectory-dns".
- Adding a config field that NARROWS what the search returns (a new filter, a scope knob, a skip) → decide whether the disappearance sweep must treat it as innocent absence, and if so snapshot the raw set BEFORE it, the way `ouInclude`/`includeDisabled` are handled. Getting this wrong decommissions whatever the new knob excludes.

---

## services/ldapClient.ts

**What it owns:** Shared `ldapts` connection helpers (TLS, bind/unbind lifecycle, AbortSignal, RFC-4515 escaping, objectGUID decode) — one code path used by both on-prem AD discovery and LDAP user auth.

**Public API:** `buildLdapUrl`, `newLdapClient`, `withBoundLdapClient`, `escapeLdapFilterValue`, `decodeObjectGuid`, `formatLdapError`

**Cross-service deps:** none (ldapts, node:crypto).

**Used by:** `src/services/ldapAuthService.ts` and `src/services/activeDirectoryService.ts` (bind + search helpers).

**Invariants:**
- Single TLS decision: `rejectUnauthorized = !!config.verifyTls`; default ports 389/636; bounded connect + general timeouts.
- No referral chasing (referrals surface as non-results, not recursive binds).
- `escapeLdapFilterValue` runs on every user-supplied filter value — order: backslash first, then `*`, `(`, `)`, null.

**When changing this:**
- Don't add referral chasing without threat-modeling attacker-influenced server binding; don't weaken the filter escape.

---

## services/intunePublishService.ts

**What it owns:** Publishing the Windows SSH onboarding pair to Intune as a Remediation (`deviceHealthScript`), and the Graph API-version probe that finds where the tenant serves that collection.

**Public API:** `INTUNE_POLICY_NAME`, `IntunePublishTarget`, `IntunePublishResult`, `listPublishTargets`, `publishOnboardingScripts`, `_resetResolvedBase`.

**Cross-service deps:** `entraIdService.graphApiRequest`, `windowsSshOnboardingService.getOnboardingScript`, `eventLogService`, `db` (prisma).

**Used by:**
- src/api/routes/serverSettings.ts — `GET /agents/script-publish/targets`, `POST /agents/script-publish/intune`
- public/js/agent-ssh-onboarding.js — the Publish pane

**Invariants:**
- **NEVER calls `/assign`.** Assignment is the human review gate for a script that grants fleet-wide administrative SSH. Two tests (create AND update paths) assert no request URL contains `/assign` or `assignments`. Adding one is a product decision with a security review attached, not a missing feature.
- Upsert is by `displayName`, so **renaming `INTUNE_POLICY_NAME` strands the published policy** and the next publish creates a second one.
- The version probe treats **404 as "wrong API version, try the next"** and **403 as "this version exists, permission missing"**. Falling through on a 403 would report the wrong problem and publish to the wrong base. It depends on `graphApiRequest`'s 403 message wording — the graphRequest test pins that string.
- Opt-in per integration (`publishToIntune`); refuses with a message naming the checkbox, and reaches the tenant zero times when off.
- **The Graph scope this needs is `DeviceManagementScripts.ReadWrite.All`**, observed against a live tenant 2026-09-08 — NOT the `DeviceManagementConfiguration.*` the v1.0 reference lists for `deviceHealthScripts`. Which one a tenant enforces tracks the API version it answers the collection on, which is what the version probe is for. Operator-facing copy (the integration modal's Script Publishing tab, README, INSTALL) names the Scripts scope and tells the reader the 403 text is the authority. Do not "fix" this back to a single scope from the docs alone.
- **The version-probe cache is keyed by `tenantId`, never process-global.** Which API version serves `deviceHealthScripts` is a property of the TENANT, so one shared string would let the first tenant probed decide for every other one — an install with two Entra integrations (prod + test, or a post-acquisition pair) would publish against the wrong base and fail confusingly. `resolvedBaseByTenant` + `_resetResolvedBase()` (test seam, clears all); two tests pin it — a second tenant gets its own probe, and a repeat publish to the SAME tenant re-probes zero times.

**When changing this:**
- Tests: `tests/unit/intunePublish.test.ts` (20) + `tests/unit/graphRequest.test.ts` (14, the transport).
- Route gate is chained: `serverSettingsSystem:write` (that key's top rung) **AND** `integrations:fullwrite` — `integrations:write` is the blanket gate on that whole router and must not confer tenant writes.

---

## services/arcPublishService.ts

**What it owns:** Running the SSH onboarding script on Azure Arc machines — target listing, roster re-resolution, dispatch orchestration and the batch audit. The ARM write itself lives in `azureArcService.dispatchRunCommand`.

**Public API:** `ARC_RUN_COMMAND_NAME`, `ArcPublishTarget`, `ArcPublishResult` (now with `agentInstall: { requested, following, reason? }`), `ArcPickerMachine`, `RunOnboardingOptions` (`installAgent`), `ArcAgentInstallState`, `listPublishTargets`, `listMachines`, `runOnboardingOnMachines`, `getMachineResult`, `getAgentInstallState`, `_resetRosterCacheForTests`, `_awaitFollowUpsForTests`, `_setFollowUpTimingForTests`.

**Cross-service deps:** `azureArcService` (`dispatchRunCommand` / `listRunCommandTargets` / `readRunCommandResult`), `windowsSshOnboardingService` (`getOnboardingScript`, and `getOnboardingState` for the managed credential ids), `agentInstallService` (`agentInstallPreflight`, `bulkInstallAgents` — dynamically imported), `eventLogService`, `db` (prisma).

**Used by:**
- src/api/routes/serverSettings.ts — `/agents/script-publish/arc{,/machines,/result}`
- public/js/agent-ssh-onboarding.js — the Publish pane's Arc machine picker and its Run results dialog

**Invariants:**
- **Outcomes are read until the SCRIPT finishes, not the resource.** `getMachineResult` returns `azureArcService.readRunCommandResult`'s `executionState` (Pending / Running / Succeeded / Failed / TimedOut / Canceled) beside `provisioningState`, which is only the ARM resource's lifecycle ("Creating" while it is set up). `exitCode` is null until `executionState` is terminal: Azure reports 0 before the script has run, and showing it painted "Creating (exit 0)" green. The Run results dialog (`showArcResults` → `classifyArcOutcome`) re-reads every row not yet terminal, on Check outcomes and on its own timer (5 s, then every 10 s, for up to 15 minutes, stopping when the dialog closes), and never re-reads a finished row. Pinned by `tests/unit/arcRunCommand.test.ts` and `tests/unit/arcRunResultsDom.test.ts`.
- **The poll's roster read is cached per integration for 60 s** (`cachedRoster`). Each result call re-resolves its armId against the roster, and without the cache one dialog pass over N machines cost N full Arc listings. A failed listing is not cached.
- **Arc has NO inert state.** A run command executes on creation, so unlike Intune there is nothing to hand a reviewer after the fact. The review gate is the operator's explicit selection — never add an "all machines" or filter-expanding affordance to this path.
- **ARM ids are re-resolved against the live roster**, case-insensitively. The subscription / resourceGroup / region that reach ARM must come from Azure, not from a request body a caller could point elsewhere. Ids not in the roster are dropped and recorded in the audit `unknownArmIds`.
- Capped at 200 targets per call, so a slip in the picker cannot become a fleet-wide event.
- **Both platform scripts are sent**; `dispatchRunCommand` routes per `osType` and SKIPS an undeterminable OS rather than guessing — guessing wrong runs PowerShell through a shell as root.
- Per-item tolerant: one machine's failure never aborts the batch, and the result reports dispatched / skipped / failed separately (a successes-only view cannot distinguish "42 onboarded" from "42 attempted, 30 skipped").
- **One warning-level Event per batch**, not per machine — 200 targets would bury the Events page.
- Opt-in per integration (`allowRunCommand`), enforced in BOTH this service and `dispatchRunCommand` itself, so the low-level write is safe even if a future caller forgets.
- `listMachines` marks each roster machine with the Polaris Agent already on it (`agent`: install status, version, last seen — or null). The join is the machine's `arc` AssetSource (externalId = the LOWERCASED ARM id, as discovery's `arcSourceUpsert` writes it) → Asset → `ManagedAgent`, in ONE `assetSource.findMany` with an IN over the roster, never a per-machine query. A machine discovery has not linked to an asset yet reads null. Display only: dispatch never consults it — the picker's header tick box skips active-agent rows, but an operator may still tick one by hand.
- **Install after onboarding (business rule 224).** With `installAgent`, a dispatch starts `followAndInstall`: it reads every dispatched run command each 15 s (4 concurrent ARM reads) until terminal, and installs ONLY on Succeeded + `exitCode` 0, through the same `arc` AssetSource join as `listMachines` (one query per ready set) and one `bulkInstallAgents` call per platform with that platform's managed SSH credential — never WinRM. `agentInstallPreflight` runs BEFORE dispatch, so a server that cannot install says so in the response. The route adds `agentDeploy:write` for the flag. State is an in-process map keyed integration + lowercased ARM id, owned by the newest batch (an older batch never installs off a run command it no longer owns), pruned 2 h after it settles, lost on restart; `GET …/arc/result` returns it as `agentInstall`. 30-min ceiling. One `arc.onboarding_agent_install` Event per follow-up. Scale: ≤ 200 machines per batch by the dispatch cap; a pass is ≤ 200 ARM GETs at concurrency 4. Installs are capped at five concurrent overall by `agentInstallService.withBulkInstallSlot`, whatever the number of passes and platforms.

**When changing this:**
- Tests: `tests/unit/arcOnboardInstall.test.ts` (the rule-224 follow-up: no install before exit 0, per-platform credential, no-asset / installer skips, preflight refusal, ceiling, summary Event) + `tests/unit/arcPublish.test.ts` (13, orchestration) + `tests/unit/arcRunCommand.test.ts` (19, the ARM write — OS routing, skips, partial failure — plus `listRunCommandTargets` over raw ARG and fallback rows, and `readRunCommandResult` withholding the exit code until the script is terminal) + `tests/unit/arcRunResultsDom.test.ts` (the Run results dialog's re-check and poll). The second exists because the first mocks `dispatchRunCommand` AND `listRunCommandTargets`, which is where the safety-critical logic lives — the roster read going unnormalized is exactly what the mock hid.
- The required Azure grant is an **RBAC role assignment** (`Microsoft.HybridCompute/machines/runCommands/write`), NOT a Graph permission. `README.md`'s "Reader is sufficient" guidance is now conditional.

---

## services/entraIdService.ts

**What it owns:** Microsoft Entra ID (Azure AD) + Intune device discovery via OAuth2 Graph API client (device registration, Intune enrollment, compliance, user assignment).

**Public API:** testConnection, proxyQuery, discoverDevices, entraSweepBlockedReason, planEthernetMacFetch, KnownEthernetMac, fetchIntuneDetectedApps, IntuneDetectedApp, fetchIntuneLoggedOnUsers, IntuneLogon, resolveUserPrincipalNames, EntraIdConfig, DiscoveredEntraDevice, EntraDiscoveryResult, EntraDiscoveryProgressCallback.

**Scoped (single-device) discovery:** `discoverDevices` takes a 4th arg `scope?: { deviceId }` — the asset slide-in's Discover Now (see `discovery/discoveryScope.ts` for the scope union and `assetDiscoveryScope.ts` for how an asset resolves to one). It swaps `$top=999` for `$filter=deviceId eq '<guid>'` on `/devices` and `$filter=azureADDeviceId eq '<guid>'` on `/deviceManagement/managedDevices`; the deviceId is GUID-validated before interpolation and a malformed one throws 400 rather than reaching an OData string. Everything downstream is untouched — the Intune merge, deviceInclude/deviceExclude and includeDisabled all still apply, so a scoped run on an excluded device correctly returns zero devices instead of smuggling one past the filter.

**Cross-service deps:** None (pure Graph API client; no service-to-service calls).

**Used by:** src/api/routes/integrations.ts — discovery trigger, test connection, manual Graph proxy query. src/services/discovery/discoveryEngine.ts — sync path syncEntraDevices. src/services/softwareInventoryService.ts — `syncIntuneSoftware` calls `fetchIntuneDetectedApps` for the Software tab's Intune list. src/services/loggedOnUserService.ts — `syncIntuneLoggedOnUsers` calls `fetchIntuneLoggedOnUsers` + `resolveUserPrincipalNames` for the last logged-on user (business rule 186).

**Invariants:**
- OAuth2 client-credentials flow; tokens cached in-memory by tenantId:clientId until expiry ≥60s buffer.
- **A 403 on a CACHED token re-mints once and retries; a 403 on a fresh token does not.** An app-only token freezes its `roles` claim at issuance, so a permission granted after the cached token was minted is invisible for up to an hour — the operator fixes the grant, clicks again, and gets a byte-identical 403. `getAccessToken` returns `{token, fromCache}` for exactly this decision; the `fromCache` guard is what keeps a genuinely unauthorized app from paying a token fetch per attempt. Three cases in `tests/unit/graphRequest.test.ts` pin all three outcomes.
- Device identity: Entra `deviceId` (GUID) is stable key → `AssetSource.externalId` with `sourceKind="entra"` or `"intune"`.
- When enableIntune=true, both `/v1.0/devices` and `/v1.0/deviceManagement/managedDevices` are fetched & merged on azureADDeviceId ↔ deviceId; Intune data wins on shared fields.
- Hybrid-joined devices carry `onPremisesSecurityIdentifier` (SID) → cross-link to activeDirectoryService via `sid:{SID}` tags.
- Disabled devices (accountEnabled=false) → `decommissioned` status when `includeDisabled=true` (default). `includeDisabled` reached `EntraIdConfigSchema` only in 2026-09; before that `z.object`'s strip dropped what the modal posted and the checkbox did nothing.
- `EntraDiscoveryResult` carries the disappearance sweep's inputs alongside `devices`: `presentDeviceIds` + `disabledDeviceIds` are the RAW `/devices` read (before `deviceInclude`/`deviceExclude` and before the `includeDisabled=false` skip), `presentIntuneDeviceIds` + `intuneRead` are the Intune half (the two source kinds are swept against their OWN endpoint — an Intune-only device is absent from `/devices` without having gone anywhere, and a failed or switched-off Intune read must leave every intune row alone), `inventoryComplete` is `graphPage`'s `meta.complete` (false on cancellation or the 10,000-device cap — a page FAILURE throws, so only those two produce a silently short list), `scoped` when the run was narrowed. `entraSweepBlockedReason` is pure and lives here for the same reason vCenter's does: it is the only unit-testable part of that pass (business rule 70).
- **`ethernetMacAddress` never comes from the list call** — Graph returns it null on every managedDevices LIST row. `discoverDevices` takes a 5th arg `knownEthernetMacs?` (azureADDeviceId → stored `{ethernetMacAddress, ethernetMacSyncedAt}`, built by `discoveryEngine.knownEthernetMacsFromIntuneRows`) and `resolveEthernetMacs` reads the rest per device through `POST /v1.0/$batch` (20 per call, 4 in flight), skipping devices whose `lastSyncDateTime` equals the stored stamp (`planEthernetMacFetch`, pure, exported). Results surface as `DiscoveredEntraDevice.ethernetMacAddress` + `ethernetMacSyncedAt`; the latter is persisted on the intune observed blob and is the next run's skip key. A failed read keeps the stored MAC and OLD stamp (retried next run); a `$batch` outage never fails the run. Managed-device ids are GUID-checked before they reach a URL. Pinned by `tests/unit/entraEthernetMac.test.ts`.
- **One `$batch` runner for every per-device read**: the private `graphBatchGet(config, "v1.0" | "beta", ids, pathFor, signal)` (20 sub-requests per call, 4 calls in flight, per-sub-response 429 retry) was factored out of `fetchEthernetMacs` and serves it, `fetchIntuneDetectedApps`, `fetchIntuneLoggedOnUsers` and `resolveUserPrincipalNames` (`/users/{id}`). A further per-device read goes through it too — never a fresh loop.
- **`fetchIntuneDetectedApps(config, managedDeviceIds, signal)` is GRAPH BETA** — the `detectedApps` navigation on `managedDevice` exists only on `/beta`. It takes Intune's OWN managedDevice id (`DiscoveredEntraDevice.intuneManagedDeviceId`, carried from the list row's `id`, which is not the Entra `deviceId` and is deliberately NOT written to the observed blob), skips non-GUID ids, follows `@odata.nextLink` per device (cap 5000 apps), and returns a map in which **a device ABSENT from the result FAILED** — the caller keeps its stored list rather than wiping it. Same permission as the device list (`DeviceManagementManagedDevices.Read.All`). Gated by `EntraIdConfig.pullSoftware` (default false) on top of `enableIntune`. Intune lists unmanaged (discovered) apps only on CORPORATE-owned devices; a personal device reports managed apps alone.
- **`fetchIntuneLoggedOnUsers(config, managedDeviceIds, signal)` is GRAPH BETA too** (business rule 186) — `usersLoggedOn` (`[{userId, lastLogOnDateTime}]`) does not exist on v1.0, so it is NEVER added to the v1.0 list's `$select` (an unknown property fails the whole Intune read); it is a per-device `$select=id,usersLoggedOn` GET through `graphBatchGet`. Absent from the result = failed. `resolveUserPrincipalNames(config, ids, known, signal)` names user object ids: `known` (each device's `intuneUserId` + `userPrincipalName` — `userId` was added to the v1.0 `$select` for this) costs nothing, the rest are `/v1.0/users/{id}` reads that need `User.Read.All`; an unreadable id is counted in `unresolved`, never raised. Names are cached per tenant+app for 24 h (module-level `upnCache`).
- Asset type is MEANT to come from Intune `chassisType` (desktop/laptop → workstation; other → other), but `chassisType` is beta-only and absent from the v1.0 `$select`, so it is always undefined and inference sees only the OS; Entra-only defaults to workstation.
- `deviceInclude`/`deviceExclude` filters match against displayName with wildcard support.
- proxyQuery is read-only Graph API pass-through (GET only, /v1.0/ or /beta/ prefix required).

**When changing this:**
- A scoped run must stay a strict SUBSET of a full run's behavior for that device. If you add a phase that reads the whole tenant, gate it on the scope being absent.
- Test OAuth2 token caching + refresh 60s before expiry; verify no mid-request expirations, and that the 401/403 re-mint paths still retry exactly once.
- Verify Intune merge logic on shared fields (Intune data must win over Entra).
- Check hybrid-join SID cross-link still tags assets correctly for AD ↔ Entra matching.
- Validate deviceInclude/deviceExclude wildcard matching against displayName.
- Confirm syncEntraDevices in integrations.ts creates AssetSource rows with correct sourceKind ("entra"/"intune") based on sources array.
- A change to the `$batch` runner (`graphBatchGet`) moves both the Ethernet MAC read and the detected-apps read; `tests/unit/entraEthernetMac.test.ts` and `tests/unit/softwareReaders.test.ts` together cover it.
- Adding a config field that NARROWS what Graph returns (a new filter, a `$filter` clause, a skip) → decide whether the disappearance sweep must treat it as innocent absence, and if so snapshot the raw set BEFORE it, the way `deviceInclude`/`includeDisabled` are handled. Getting this wrong decommissions whatever the new knob excludes.
- A change to the `usersLoggedOn` read or the UPN resolution is pinned by `tests/unit/intuneLoggedOnReaders.test.ts`; the pass that uses them by `tests/unit/loggedOnUserService.test.ts`.
- `syncEntraDevices` still does NOT stamp `Asset.discoveredByIntegrationId` (the AD, Windows-Server and Arc paths do). Every Entra-discovered asset is therefore unowned, which is why business rule 70's ownership test counts "managed by nothing" as this directory's. Stamping it would also let Entra assets inherit the integration's per-class monitoring block — worth doing, but it is a monitoring-config change with its own blast radius.

---

## services/loggedOnUserService.ts

**What it owns:** The Intune half of the last logged-on user (business rule 186): the post-sync pass of an Entra/Intune discovery run that reads each device's `usersLoggedOn`, names the accounts and merges them into `Asset.associatedUsers` as `intune` sightings at Intune's `lastLogOnDateTime`.

**Public API:** syncIntuneLoggedOnUsers, planIntuneLogonFetch, intuneLogonSightings, IntuneLogonCandidate, INTUNE_LOGONS_SCRAPE_KIND, INTUNE_LOGONS_MAX_AGE_MS.

**Cross-service deps:** entraIdService (fetchIntuneLoggedOnUsers, resolveUserPrincipalNames); utils/associatedUsers (mergeUserSightings).

**Used by:** src/services/discovery/discoveryEngine.ts — the `entraid` collector branch, right after `syncIntuneSoftware`.

**Invariants:**
- Runs only when `enableIntune` is on and `intuneRead === "ok"`; never throws (a failure is a `discover.intune.logons` progress-log error and the device sync stands). No config toggle: it needs no permission the device read lacks.
- Re-reads a device only when its `lastSyncDateTime` moved since the last read or `INTUNE_LOGONS_MAX_AGE_MS` (7 days) passed — `AssetInventoryScrape` kind `logons:intune`, stamp = that lastSync; a scoped Discover Now forces the read. The stamp is written even when an account could not be named (re-reading an unchanged device would not name it either).
- Writes `associatedUsers` only through `mergeUserSightings` and only when it `changed`; never writes `assignedTo` (that stays Intune's primary user). Writes go in `$transaction` chunks of 100 per 200-device fetch round.
- Scale: first run at 2000 devices ≈ 100 `$batch` calls + one tight `findMany` per round; afterwards only devices that synced. UPN reads are cached for a day.
- `associatedUsers` is read-modify-write JSON shared with Phase 7 of DHCP discovery (`discovery/dhcp/deviceInventory.ts`); simultaneous Entra and FortiGate runs on one asset can drop one side's sighting until its next run.

**When changing this:**
- A new user source merges through `mergeUserSightings` with its own `source` label, and the label goes in `_USER_SOURCE_LABELS` (`public/js/assets-panel.js`).
- Keep the source's own time on every sighting — never the run time (rule 186).

---
## services/azureArcService.ts

**What it owns:** Azure Arc (Arc-enabled servers) discovery via Azure Resource Manager — `Microsoft.HybridCompute/machines`. The Connected Machine agent runs in the guest, so this source carries host truth (running OS SKU, real FQDN, live SMBIOS data, heartbeat status) rather than a directory record.

**Absence evidence (rule 70a):** `discoverMachines` returns `absence: ArcAbsenceEvidence`; `arcSweepBlockedReason(result)` and `arcResourceWasRead(armId, subscriptionsRead)` are what `discoveryEngine.sweepArcAbsence` judges by. A new filter or early-return in `discoverMachines` must leave `absence.machineIds` the RAW read, and a new way to lose part of the roster must show up in `subscriptionsRead` or `complete` — otherwise the sweep reads it as deleted machines.

**Scoped (single-machine) discovery:** `discoverMachines` takes a 4th arg `scope?: { resourceId }` (the `arc` source's externalId — an ARM resource id). Applied CLIENT-SIDE beside the resource-group/name/tag filters, deliberately NOT pushed into the Resource Graph KQL: only GUID-validated subscription ids are ever interpolated there, and there is nothing to gain — Arc discovery is a fixed ~3 queries regardless of fleet size, so scoping buys "only this asset is written", not fewer calls. A scoped run also skips the connected-Kubernetes cluster query (clusters are separate assets). No sync-side mode is needed: `syncArcDevices` has NO fleet-absence passes — it never writes `status` and issues no bulk delete/update (audited 2026-09-08).

**Public API:** `testConnection(config)`, `proxyQuery(config, method, path, query?, body?)`, `discoverMachines(config, signal?, onProgress?, scope?)`, plus the pure helpers the unit tests drive: `normalizeSubscriptionId`, `buildArcMachinesQuery`, `buildArcVmInstancesQuery`, `buildArcSqlInstancesQuery`, `buildArcClustersQuery`, `normalizeArcCluster`, `buildArcClusterObservedBlob`, `normalizeVmUuid`, `vmUuidFromVmwareSerial`, `swapVmUuidEndianness`, `parseArmResourceId`, `parentMachineIdFromExtensionId`, `normalizeArcMachine`, `normalizeArcVmInstance`, `normalizeArcSqlInstance`, `extractIpAddresses`, `inferArcAssetType`, `arcStatusIsConnected`, `matchesTagFilter`, `azureTagsToAssetTags`, `filterArcMachines`, `arcHostnameCandidates`, `buildArcObservedBlob`, `describeAadTokenError`, `extractArmError`, `throttleDelayMs`. Installed software (Change Tracking via Log Analytics): `fetchArcSoftware(config, signal?, onProgress?)`, the pure `buildArcSoftwareMachinesQuery`, `buildArcSoftwareQuery`, `logAnalyticsRows`, type `ArcSoftwareRow`. Run Command: `listRunCommandTargets(config, signal?)` (the picker's roster — the same ARG→per-subscription read and `normalizeArcMachine` pass discovery uses, minus the enrichment), `dispatchRunCommand`, `readRunCommandResult`. Types `AzureArcConfig` / `DiscoveredArcMachine` / `ArcVmInstance` / `ArcSqlInstance` / `ArcDiscoveryResult` / `ArcRunCommandTarget` / `ArcRunCommandDispatch`.

**Cross-service deps:** `src/utils/tagNormalize.ts -> AZURE_TAG_PREFIX`, `src/utils/entraClientCredentials.ts` (the SAME token-request builder the Graph client uses — only the scope differs, at `https://management.azure.com/.default`; do not fork it), `src/utils/integrationFilter.ts -> matchesWildcard`, `src/utils/errors.ts -> AppError`.

**Used by:** `src/api/routes/integrations.ts` (config schema, `/:id/test`, pre-save `/test`, `/:id/query`), `src/services/discovery/discoveryEngine.ts` (`runPreflightTest`, the dispatch branch, and `syncArcDevices`), `src/services/softwareInventoryService.ts` (`syncArcSoftware` → `fetchArcSoftware`).

**Invariants:**
- Token cached PER SCOPE: ARM keeps the `tenantId:clientId` key, every other audience is `tenantId:clientId:scope`; `getAccessToken` / `invalidateToken` take the scope. Invalidated on 401 with exactly one retry. `testConnection` always invalidates first so it exercises the freshly-typed secret.
- **The installed-software read is a SECOND transport, to Log Analytics** (`api.loganalytics.io`, scope `https://api.loganalytics.io/.default`, 401 re-mint, 429 backoff; a 403 names the missing **Log Analytics Reader** role on the workspace, which is needed on top of Reader). Gated by `AzureArcConfig.pullSoftware` + `logAnalyticsWorkspaceIds` (≤ 20 GUIDs). Per workspace: one query listing the Arc machines that have a software snapshot, then the software itself in chunks of 100 machines over a `P3D` window (`ConfigurationData`, `SoftwareType != "Update"`, `arg_max` per machine / name / version / architecture) — so an uninstalled program can stay listed for up to three days. **Only ids matching a strict Arc-machine resource-id regex are quoted into KQL**; anything else is dropped, never escaped. A failed workspace is counted (`failedWorkspaces`), and `syncArcSoftware` clears absent machines only when that count is zero.
- **ONLY GUID-validated subscription ids are interpolated into the Resource Graph query.** Every other filter (resource group, machine name, tags) is applied client-side in `filterArcMachines` specifically so free-form operator wildcards never reach the query language. Do not "optimize" those into KQL without adding escaping and tests.
- `normalizeVmUuid` REJECTS the all-zero (and all-F) GUID. Some BIOSes report it; if those collapsed onto one map key every such machine would mass-merge into a single asset.
- `vmUuidFromVmwareSerial` decodes a `VMware-xx xx … xx-xx … xx` serial (16 bytes) back to the BIOS UUID it is built from, through `normalizeVmUuid` (so the all-zero serial is refused). `syncArcDevices` seeds its vmUuid index with it from `Asset.serialNumber` — after the source rows, never for an asset already carrying an Arc source, never for a UUID two assets spell out (rule 91(k)).
- `swapVmUuidEndianness` is involutive and BOTH variants must be indexed at match time. Windows, `dmidecode` and VMware disagree about byte-swapping the first three SMBIOS UUID fields, so the same machine can present either form — index one only and every Arc-on-VMware machine silently duplicates instead of merging.
- ARG and per-subscription rows must normalize IDENTICALLY (`normalizeArcMachine`); a unit test locks this. Drift means the two read paths mint different assets for the same machine.
- **Every reader of the machine roster goes through `normalizeArcMachine` — discovery AND `listRunCommandTargets`.** Both fetchers return RAW ARM rows typed `any[]`, so handing one straight to `filterArcMachines` type-checks while `osType` (really `properties.osType`), `armId` (`id`) and `azureRegion` (`location`) all read undefined. That shipped once: the run-command picker showed every machine's name and no OS, disabled all 206 rows, and its callout blamed the Connected Machine agent. `tests/unit/arcRunCommand.test.ts` feeds raw rows through `listRunCommandTargets` on both read paths to pin it.
- `proxyQuery` is host-pinned to `management.azure.com`, requires an `api-version`, and permits POST only to `/providers/Microsoft.ResourceGraph/resources`.
- API versions are module-level consts and are **verify-on-real-tenant**, as is the `detectedProperties` bag — its key names vary by Connected Machine agent version, so every read of it is optional-chained and case-tolerant.
- Azure resource tags reach `Asset.tags` only through `azureTagsToAssetTags` (opt-in `importAzureTags`, `azureTagKeys` key wildcards), always under the Arc-owned `azure:` prefix — see [cross-cutting/asset-tag-mutators](#cross-cuttingasset-tag-mutators). Never mirror them unprefixed: the per-run strip is safe only because the prefix marks what Arc wrote.
- `fetchNetworkProfile` is ONE GET PER MACHINE: default off, concurrency-capped, deadline-bounded, and it reports what it skipped rather than silently truncating.
- The extension-resource enrichment (`enableVmInstances` / `enableSqlServer`) is **Resource-Graph-only and creates no assets**. Both fold into the owning machine's record. If you ever add a resource-provider fallback for them, remember why there isn't one: ARG costs one query for the tenant, the RP costs one GET per machine. The two parent links are NOT the same shape — VM instances nest under the machine id, SQL instances point at it via `properties.containerResourceId`.
- An extension row whose parent machine isn't in this run's result set is ORPHANED, not an error — the machine may simply have been filtered out.
- The serial bridge (`src/utils/hardwareIdentity.ts`) is what lets an Arc machine merge onto an AD-discovered asset — those two sources share NO definitive key otherwise. Matching on a raw serial is unsafe: `normalizeHardwareSerial` rejects vendor placeholders, and `indexUniqueBy` must ALSO drop serials claimed by two assets. The motivating case was our own agent — its Windows collector reported `SystemSKU` (a model SKU) because the registry publishes no serial at all — and **agent 0.20.1 fixed that end** by reading the raw SMBIOS table (`agent/internal/collectors/smbios.go` → `readSMBIOSDMI()`). The uniqueness guard is NOT retired with it: an asset stamped by an older agent keeps the SKU until that agent upgrades and reports again, cloned VMs duplicate a template's serial, and a placeholder the list has not met behaves identically. Never match on a serial without both guards; the failure mode is merging a whole model line into one asset, which is silent.
- Connected Kubernetes clusters (`enableKubernetes`) are the ONE Arc entity that becomes an asset in its own right — `assetType: "kubernetes_cluster"`, `sourceKind: "arc-k8s"`, synced by `syncArcClusters`. Adding that asset type is a THREE-WAY lockstep (migration + `BUILT_IN_ASSET_TYPES` + `BUILT_IN_SEEDS`); `seedBuiltInAssetTypes` skips seeds not in the built-in list, so two-of-three is a silent no-op on fresh volumes and restored backups. `tests/unit/arcAssetTypeLockstep.test.ts` guards it.
- Because the cluster class is a NEW asset type rather than a reused workstation/server one, it needs a `classBlockKeyForAssetType` arm, an `AddAsMonitoredAssetType` member, a `pickClassStreamsBlock` branch and **all three raw-SQL CASE expressions** in `monitorOverrideService`. That is the whole cost difference between Phase 4 and Phases 1–3.

**When changing this:**
- **`syncArcDevices` batch writes are lock-ordered and replayed.** Its `flush()` writes the queued AssetSource upserts (sorted by ARM id) and Asset updates (sorted by asset id) in 200-row `$transaction` chunks, each under `retryOnDeadlock` — a chunk holds row locks the monitor passes also want, and an unordered chunk failed whole runs with Prisma P2034 ("write conflict or a deadlock"). The queue holds plain data, not PrismaPromises, so a replay builds fresh queries. The absence sweep's Azure-tag strip follows the same shape.
- A new PROJECTED field needs three things in lockstep: the key in `buildArcObservedBlob`, an `arc` rule in `src/utils/assetProjection.ts` at a justified rank, and the `syncArcDevices` line that copies it out of the projection.
- A new per-class knob needs `AzureArcConfigSchema` in `src/api/routes/integrations.ts` + the readers in `public/js/integrations-forms.js -> getArcFormConfig()`.
- A change to the software KQL (`buildArcSoftwareQuery`) is verify-on-real-tenant like the ARM shapes: Change Tracking's `ConfigurationData` columns are read by name through `logAnalyticsRows`, and `tests/unit/softwareReaders.test.ts` pins the quoting guard.
- Arc reuses the `workstationMonitor` / `serverMonitor` block names DELIBERATELY — most downstream registries key on the block name, not the integration type, which is why `monitorOverrideService`'s raw-SQL CASE expressions and `classToBlockKey` needed no change. Renaming those blocks would fan out across all of them.
- Field shapes are unverified against a live tenant. Capture a real response, **scrub it to synthetic all-zero GUIDs**, and freeze it as a fixture before trusting any new field.

**Related:** [cross-cutting/integration-type-onboarding](#cross-cuttingintegration-type-onboarding), `services/entraIdService.ts` (the shape this file mirrors), `services/vcenterService.ts` (the vmUuid cross-link counterpart).

---

## services/presenceVerificationService.ts

**What it owns:** Post-discovery network-presence verification for AD/Entra/Intune assets — a cheapest-first signal cascade (already-fresh → agent heartbeat → answering monitor probe → single ICMP) that establishes `Asset.lastSeen`, with bounded ICMP concurrency and a hard pass deadline.

**Public API:** `PresenceCandidate`, `PresenceSignal`, `PresenceVerificationSummary`, `classifyPresenceSignal`, `runPresenceVerification`

**Cross-service deps:** `prisma`, `logger`, `logEvent`, `bumpLastSeen`, `pingHost`.

**Used by:** `src/services/discovery/discoveryEngine.ts` — discovery post-sync pass / `verify-presence` (integration `config.verifyPresence` toggle).

**Invariants:**
- A failed ping writes NOTHING (Windows hosts commonly drop ICMP; no pong ≠ absence) — `lastSeen` advances only on positive evidence via `bumpLastSeen`.
- An answered ping writes `lastSeen` only on an UNMONITORED asset: `bumpLastSeen` defers source `ping` for a monitored one like the discovery sources (rule 12, polling is authoritative), so a monitored asset whose probe says down keeps its last polled presence.
- ICMP is concurrency-capped with a per-ping timeout and a hard pass deadline; `lastSeen` writes are batched in chunked transactions.
- Ping target priority is dnsName > hostname > ipAddress, each trimmed so a whitespace-only value falls through to the next (stored ipAddress is often stale on directory-discovered assets).

**When changing this:**
- Agent-heartbeat and monitor-probe steps are best-effort; keep the no-write-on-ping-failure rule.

---

## services/windowsServerService.ts

**What it owns:** Windows Server DHCP discovery via WinRM PowerShell remoting (DHCP scopes, subnets, include/exclude filtering).

**Public API:** testConnection, discoverDhcpScopes, WindowsServerConfig, DiscoveredDhcpScope.

**Cross-service deps:** None (WinRM client; no service-to-service calls).

**Used by:** src/api/routes/integrations.ts — discovery trigger, test connection. src/services/discovery/discoveryEngine.ts — subnet sync.

**Invariants:**
- WinRM simple auth (HTTP/HTTPS, default port 5985/5986); no Kerberos.
- PowerShell Get-DhcpServerv4Scope query returns ScopeId (MAC + subnet); mapped to DiscoveredDhcpScope shape (cidr/name/fortigateDevice/dhcpServerId).
- `fortigateDevice` field repurposed to hold DHCP server hostname for compatibility with FMG/FortiGate discovery result shape.
- `dhcpInclude`/`dhcpExclude` scope filtering applied server-side before returning.
- Results fed to same syncDhcpSubnets pipeline as FMG/FortiGate (produces Subnet rows, no device inventory).
- No per-device iteration; single WinRM call returns all scopes on that server.

**When changing this:**
- Unit tests: `tests/unit/windowsServerService.test.ts` — the WinRM exchange against a fake endpoint, scope → CIDR, include/exclude, and no timer or abort listener left behind when the shell create fails (it was, until 2026-11-09: the create sat outside the try).
- Verify WinRM URL construction (scheme + port based on useSsl flag).
- Check PowerShell query still works on target Windows versions (Server 2016+).
- Confirm dhcpInclude/dhcpExclude filtering still matches scope IDs/names correctly.
- Test DiscoveredDhcpScope mapping (cidr/name/fortigateDevice/dhcpServerId) feeds syncDhcpSubnets correctly.
- Validate error messages for auth failures, service not running, connection timeouts.

---
