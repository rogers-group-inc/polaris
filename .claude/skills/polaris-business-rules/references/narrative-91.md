# Business rule 91 — full narrative

> Written 2026-10-02 as its own file (one file per rule from 78 on). Rule numbers are a
> stable citation key — never renumber. 81 is a deliberate gap.

Verbatim from BUSINESS-RULES.md: each rule records the decision *and the incident or constraint that forced it*. The invariant is in `invariants-30-43.md`; rule numbers are a stable citation key — never renumber.

- [Rule 91](#rule-91) — A hostname is not an identity: a name several devices of one kind share is resolved by where the child sits, or not at all

<a id="rule-91"></a>

## Rule 91 — A hostname is not an identity: a name several devices of one kind share is resolved by where the child sits, or not at all

### The case

2026-10-02. The operator reviewed the asset-details Dependency Tree and reported that it had
drifted: endpoints and APs were hanging off the wrong switch. Not the wrong KIND of switch —
the wrong site's. On this fleet the FortiLink `switch-id` (which `Asset.hostname` is projected
from, `assetProjection → fortiswitch.switchId`) is renamed per site by convention, so the same
"IDF-1" exists behind every gate. The operator's own check: the ARP tables the firewalls
report and the MAC tables the switches report both placed the devices correctly, and the
`Last Seen Switch` / `Last Seen AP` strings on each asset were right. What had drifted was the
step that turns that string back into an asset.

Every one of those steps was **first-writer-wins on hostname**:

- `utils/fortinetParentKey.ts → buildInfraParentIndex` kept one candidate per hostname — the
  first the caller supplied (the recompute sorts by id, so a stable but arbitrary site). Its
  own comment said so: "a duplicate HOSTNAME absolutely can [exist] … so this must not throw
  or churn on one". It did not throw. It answered.
- `dependencyTreeService → resolveEndpointParent` resolved `lastSeenSwitch`'s name through
  that index, so every endpoint whose switch was called IDF-1 — at any site — was parented to
  one site's IDF-1. Under all-down semantics that is not cosmetic: when the wrong site's switch
  went down, these endpoints read **Dep. Down** and their alerts were retired behind a device
  they never sat under; when their own switch went down, they alerted as plain Down. Both
  directions wrong, both silent.
- `buildDependencyEdgesFromInputs` resolved an AP's `parentSwitch` stamp the same way, so APs
  at site B were drawn under site A's IDF-1 and the tree on site A's switch listed APs from
  three sites.
- `monitoringService → persistLldpNeighbors` matched an LLDP `systemName` through its own
  first-wins `byHostname` map and FROZE the answer as `matchedAssetId`, which the recompute
  then read as a cross-site LLDP adjacency. Controller membership (the gate rosters) rejects
  such an edge only when BOTH gates' rosters are known.
- `assetUpstreamService` (the General tab's clickable Last Seen Switch row) and
  `connectionPathService → findSwitchByName` (`findFirst` with an OR) each picked a switch
  without being able to say which.
- `mergeDuplicateHostnameAssets` was one missing `baseMac` away from absorbing one site's
  switch into another's: its tie-break skipped a group only when BOTH tied rows carried a MAC
  that disagreed. Two switches with two different serials and one hostname was a merge.

### What was built

**The name stays; the resolution learns where the child is.** The alternative — stamping the
serial instead of the name into `lastSeenSwitch` — was rejected: the string is read by nine
consumers (the General tab, the Device Map's per-switch endpoint counts, the connection
path, the connection-changed Event, the alert email, the mobile page, three parsers), it is a
display value an operator reads, and a FortiSwitch's switch-id is what every FortiOS table
reports. Changing the stamp would have been a migration of every consumer to fix one lookup.

**`InfraParentScope`** (`utils/fortinetParentKey.ts`). `buildInfraParentIndex` now keeps every
candidate per hostname (`byHostnameAll`) beside the first-writer map. `resolveInfraParentAsset`
filters the same-named set by the expected type FIRST — so a workstation ghost named after a
switch neither shadows the switch nor makes it ambiguous (the shadowing was real:
`assetUpstreamService` had been building one index per asset type to dodge it) — and, when
more than one remains, picks by scope:

1. `preferIds` — candidates the caller has DIRECT evidence for. For an endpoint that is the
   set of switches whose `AssetMacTableEntry` (the SNMP forwarding-table scrape) currently
   holds its MAC, `learned` rows within 48 h. An observation outranks knowing the site.
2. `gateIds`, most trusted first — the FortiGate(s) the child is known to sit under. For an AP:
   its own controller stamp, then the gate whose managed-AP roster lists it. For an endpoint:
   the gates that SIGHTED it (`AssetFortigateSighting`, freshest first), then the gate IPAM says
   owns its address (rule 55's resolver). The earliest gate that singles out exactly one
   candidate wins; a gate under which two same-named candidates sit is refused (a managed
   switch's `switch-id` is the gate's mkey, so this cannot happen for real data).

A candidate's gate is its own controller stamp resolved through the same index
(`controllerGateIdOf`, serial → FMG device name → hostname, memoized) — so a pre-2026-08 switch
row stamping only `controllerFortigate` still places. The name-as-serial step is allowed to
settle a name the hostname step found ambiguous, because a serial is definitive.

**Nothing decisive ⇒ null.** The resolver's contract was already "null means no parent, never
an error"; an ambiguous shared name now lands there too, and `resolveInfraParentAssetDetailed`
says so (`ambiguous`, `candidates`) for the callers that count. This is the safe direction the
endpoint half has always taken: an endpoint nothing can place never suppresses, and the ladder
moves on to the firewall tiers, which still place it at the right SITE by sighting. A dependency
edge to the wrong device is the one outcome worse than no edge.

**The endpoint sync loads the evidence tail-only.** `syncEndpointDependencyEdges` runs its
first pass with `EndpointResolutionStats`, collects the endpoints that HIT a shared name,
loads their MAC-table switches in one indexed query (`matchedAssetId`), resolves the IPAM gate
for the unplaced as before, and runs the final pass. A fleet with unique switch names pays
nothing new. Endpoints still unsettled are logged once per run
(`dependency.endpoints.ambiguous_name`).

**LLDP** (`utils/lldpHostnameMatch.ts`, pure). The match index carries every asset per
hostname plus the gate each Fortinet infra asset sits under (one JSON-path projection over the
infra rows, not the whole topology blob, every 60 s). A shared name matches only the candidate
under the SAME gate as the scraping asset — LLDP is one hop, a neighbour at another site is
impossible — and a firewall is its own gate. "Unique" means unique in the inventory, not merely
once the scraper is set aside: a switch that sees its own name has a twin elsewhere.

**The General tab and the connection path** scope the same way, loading the candidates'
controllers, the asset's MAC-table switches and its sightings only when a name actually
collides; the common case stays one query. **The duplicate-hostname merge** refuses two usable
serials that differ at ANY tier — a serial is identity (rule 83), a hostname is not, and
placeholder serials fall through `isUsableSerial` (rule 84) so two ghosts carrying
"To Be Filled By O.E.M." still merge.

**The tree says which one.** `GET /assets/:id/dependencies` now carries `serialNumber` and
`ipAddress` on every node, and `renderDependencyTreeBlock` tags every row whose hostname
another row in the SAME tree shares with its serial (or, failing that, its address), in the
pivot link's tooltip and in the "directly under X" subtitle too. A tree reading "IDF-1 → IDF-1"
is otherwise unreadable, and the operator opening a row has to know which site it goes to.

### What was deliberately NOT done

- **No fleet-wide MAC-table join.** The forwarding tables are the best evidence Polaris
  holds, but a switch holds an endpoint's MAC on every upstream trunk too, and the tables are
  thousands of rows per switch. They settle a tie among same-named candidates; they do not
  replace the port attribution discovery already made.
- **No change to what `lastSeenSwitch` stores**, for the reasons above.
- **No automatic renaming or merging of same-named switches.** Two switches sharing a
  hostname is a legitimate fleet convention, not a data error — the merge job now refuses to
  touch them.

### The Device Map (same day)

The topology payload's per-switch `endpointCount` / `endpoints[]` and the modal's search
(`topologyGraphService.buildSiteTopology`, `routes/map.ts → GET /map/sites/:id/topology/search`)
attributed endpoints by a `lastSeenSwitch` hostname PREFIX over the site's switch hostnames, so
every site's IDF-1 panel listed every site's IDF-1 endpoints. Both now read the attribution the
recompute already made — the endpoint's `source="endpoint"` / `detectedVia="switch-port"` row
pointing at a site switch — through `buildSiteEndpointAttribution` + the pure
`attributeEndpointToSiteSwitch`. The prefix is still honoured, but only for a hostname that is
UNIQUE among non-retired switches fleet-wide (one grouped query over the site's names): that keeps
an endpoint visible between discovery finalizes, and keeps a VM — which the endpoint half leaves
to its vCenter host edge — under the switch port its MAC was learned on. A shared name with no
edge stays OFF the panel rather than on the wrong site's switch. The count is the same rule in
SQL (`COALESCE(edge.parentAssetId, unique-name switch)`, `split_part` not LIKE), and the search
result's `switchHostname` is the RESOLVED switch's name.

### 91(a) — a shared name is not a duplicate across kinds or serials (2026-10-12)

The Conflicts queue offered an Entra device `CROSSPLAINS-CSR` and a FortiSwitch named
`CROSSPLAINS-CSR-DESK` as "Duplicate assets" with an **Apply merge** button. The Entra name is the
15-char NetBIOS form, so `lookupHostname` matched it against the switch's truncated index key
(`via: "netbios"`) and the Entra sibling check raised a `bothAssetsExist` card. One click would have
absorbed a switch into a laptop.

The match cascade trusts hostname as its LAST rung, after source row, SID, MAC and serial — which
is right only while nothing the two records already say contradicts it. Two things always do:
two usable serials that differ (the same refusal the duplicate-hostname merge job already makes
under rule 91), and a network-infrastructure type against a specific endpoint type. Directory,
vCenter and workload integrations enumerate computers, never switches, so the class split is a
statement of what those sources can contain, not a guess.

The guard lives in `lookupHostname` (an optional `incoming` argument) rather than in
`upsertAssetConflict`, because the non-sibling callers `continue` after queueing a card: a refusal
there would have left the device with no asset at all, every run. Refused at lookup, the caller
proceeds as if nothing shared the name and creates the record's own asset — exactly what an
operator's Reject would have done.

Rejected alternatives: requiring MAC/serial corroboration for every NetBIOS match (AD records
carry neither, and AD-`cn`-vs-Entra-full-name is the case truncation matching exists for);
refusing on any type difference (workstation vs server is an operator retype, not two devices);
deleting stale cards (marking them rejected by `system`, with a `conflict.rejected` Event naming
the reason, leaves the history explaining why the card went away).

### 91(b) — a DHCP hostname is the client's word (2026-10-14, scoped scan F2)

Rule 91(a) stopped a shared name from MERGING two records; it did not stop a lease from moving one. In `syncDhcpSubnets` a lease or detected-device row whose MAC no asset knows falls back to `byHostname`, and the hostname on a lease is whatever the client put in DHCP option 12. A device on any segment a discovered FortiGate serves (a guest SSID is enough) could send a monitored server's name: Phase 6 added its MAC — usually as primary, because the newest non-hardware MAC wins — and, a static-IP server holding no competing lease, its address won the run's claim and became the asset's `ipAddress`. From then on the MAC match kept the asset tied to it, and the monitor sent that asset's SNMP community, WinRM / SSH password or REST token to the claimant. Host-key and certificate pins are per host:port, so the new address was trusted on first use.

Owner decision 2026-10-14 (option a; b was a review Conflict for every such match): a hostname-only match against a monitored or credentialed asset records the sighting and moves nothing. Three things beyond the literal decision were needed for it to hold, and were kept: the recorded MAC carries its own source (`hostname-unverified`) and is never indexed as identity, or the NEXT run would match by MAC and move the address after all (and Phase 7.5 ARP / switch rows would re-address it through `findByMac`); `selectPrimaryMac` passes over that source while anything else is usable; and the device-inventory path's fingerprint, assetType, switch / AP and user writes are skipped too, since they describe the claimant, and an assetType change can alter monitoring. Option b was rejected because a docked laptop or a phone's randomised MAC on a monitored device would raise a Conflict every run.

The cost: a monitored device's genuinely new NIC stays `hostname-unverified` until something with real evidence (system info, the agent, a MAC match) records it. The warning event names it. Not covered: readers outside discovery that build their own MAC index (monitoringService's LLDP / FDB `byMac`, the quarantine target list) still see the row; none of them moves an address.

### 91(c) — a serial on its own address is the device (2026-10-21)

Prod 2026-10-21: a new FortiSwitch (NEWTON-108F-7, serial S108FFTV25010503) appeared twice — the `fortiswitch` asset, and a type-`other` `fortigate-endpoint` asset hostnamed `S108FFTV25010503` with MAC 48:3A:02:DA:54:54 on the switch's management address 172.23.33.130 — and the pair raised a Duplicate IP card. The switch's mgmt port takes a DHCP lease from its gate, and FortiOS lists that client in the lease table and the detected-device inventory with the SERIAL as its hostname. The switch record had no MAC (its `baseMac` cross-join had produced none) and is hostnamed by its switch-id, so Phase 7 found nothing by MAC or by hostname and created an asset. The ghost sweep (`sweepEndpointGhostsInto`, which does look up hostname == serial) runs in Phase 3b, BEFORE Phases 6 and 7, so it could only absorb the ghost on the next run. Every new switch or AP with an unknown MAC therefore produced one false conflict per first discovery.

Decision: Phases 6 and 7 look the hostname up in the serial index too, and accept the hit only when the row's address is the address Fortinet discovery recorded for that device. The hostname is still what the client sent (91(b)); a guest-SSID device sending "S108FF…" would otherwise put its MAC on a monitored switch. Requiring the switch's own mgmt IP means the claimant would have to hold that address, which is a duplicate-IP conflict (rule 40) whatever Polaris does with the name. The rung sits above `hostname` so an existing ghost (hostnamed the serial) no longer catches the row; the Phase 3b sweep still absorbs ghosts already in the database.

What the matched row writes is what a MAC match to Fortinet infrastructure already wrote: the MAC (source `device-inventory`, indexed, so the next run matches by MAC), blank-fill manufacturer / learnedLocation, switch / AP attribution. The infra guards keep the address, presence, OS / version and the `fortigate-endpoint` source off it, and the switch keeps its own hostname — FortiSwitch discovery owns it.

Rejected alternatives: running the ghost sweep again after Phase 7 (it would still mint and delete an asset every first run, with its events and a conflict card in between); matching the serial with no address check (re-opens 91(b) for every monitored switch and AP); also accepting the controller gate's name as corroboration (`controllerFortigate` is FMG's device name, the trap `utils/fortinetParentKey.ts` exists for). Firewalls are excluded: a gate does not report a downstream FortiGate by serial.

Not changed: the Phase 3b sweep's hostname candidate still merges an unprotected endpoint ghost hostnamed the serial with no address check, adopting its MAC only when the canonical has none.

### 91(d) — a ghost named after a serial merges on a schedule, not on the switch's next pass (2026-10-28)

Prod 2026-10-28: FortiSwitch GAINESBOROPLANT-148F-1 (serial S148FFTF25033194, no `baseMac`) sat beside a `fortigate-endpoint` asset hostnamed `S148FFTF25033194` holding its mgmt MAC. The ghost's IP history began at 192.168.1.99 — the switch's lease before its reservation — so the 91(c) rung refused it (not the switch's recorded address) and Phase 7 minted it. From then on the MAC rung found the ghost first on every run and refreshed it, while the FortiSwitch source stayed "Synced Oct 27": the Phase 3b sweep, the only thing that would absorb it, runs only when a discovery pass processes that switch. The duplicate-hostname job could not group the pair (different hostnames) and `mergeFortiswitchEndpointGhosts` is boot-only.

Owner decision: a hostname that is exactly another asset's discovered serial is enough to merge, into the asset that carries the serial. `mergeDuplicateHostnameAssets` gained a pass between serial and hostname (`assetGhostMergeService → mergeSerialHostnameGhosts`, policy `decideSerialHostnameGhost`): every 30 minutes, a placeholder with `fortigate-endpoint` provenance and no authoritative source, whose hostname is a usable serial (rule 84), is absorbed into the one live (not decommissioned / disabled) asset carrying that serial that is not itself a placeholder — through `mergeEndpointGhostIntoAsset`, the Phase 3b sweep's executor, so the result is the same as the sweep's. Refused: a pinned `hostnameOverride`, a ghost with a different usable serial of its own, a serial on two assets (the serial pass's business).

No address check, the same trust the Phase 3b sweep already extended. The 91(b) exposure is bounded the way the sweep's is: the claimant must have `fortigate-endpoint` provenance only, its MAC lands on the device only when the device has none, and the device keeps its own hostname, address and type. Not changed: 91(c)'s address requirement for re-addressing at discovery time.

### 91(e) — an AP with no MAC is matched through its own gate, never by address alone (2026-10-28)

Prod 2026-10-28: FortiAP FP234FTF23008269, unauthorized on ENNIS-61F-1 (controller state `discovered`, status `connecting`), sat beside a `fortigate-endpoint` asset `ENNIS-234F-1` (MAC 80:80:2C:AE:76:D8, OS "FortiAP OS", from the gate's detected-device inventory) on the same address, 192.168.1.2. The owner's question: "I feel like we could get enough information from the gate and FortiManager to know these assets are the same thing."

Why nothing paired them: an unauthorized AP's managed_ap row carries no base MAC, and its wtp name is its serial. The endpoint is named by the AP's OWN configured hostname, not the serial, so 91(c)'s serial rung and 91(d)'s serial-hostname merge never see it, and the FortiAP loop's MAC candidates were empty. The loop's last rung, `findByEntry(name, ip)`, fell to the fleet-wide `byIp` map — and 192.168.1.2 is the FortiAP factory default, held at many sites, so that rung was a lottery: whichever asset last indexed the address, at any gate, adopted if serial-less, refused by the serial guard otherwise. In prod it was refused; in the test it adopted an endpoint from another gate.

Decision: the controller's own tables are the pairing evidence. `fortiapGateMac` reads the AP's reported address in the AP's controller's online detected-device rows, dynamic leases and ARP (in that order, all must agree), and the MAC it yields feeds the existing MAC rung and ghost sweep, whose eligibility check (`isMergeableEndpointGhost`: `fortigate-endpoint` provenance, nothing authoritative) is unchanged. The bare-IP rung is dropped from the AP loop. Reservations and offline inventory rows are excluded: they say who held the address, not who is on it. An unauthorized AP on its static default often has no lease, so the detected-device row is usually the evidence that exists.

Found alongside: FortiManager direct mode remapped every gate-keyed result array to FMG's device name except `arpTable` and `switchMacTable`, so on a gate whose hostname differs from its FMG name, its ARP rows matched no `arpQueriedDevices` entry and no per-gate lookup. Both are now remapped.

Rejected alternatives: matching on address alone (the factory-default collision above); matching on address + "FortiAP OS" / Fortinet vendor (still cross-site); waiting for authorization (the AP may never be authorized, and the duplicate is what the operator sees meanwhile).

Same change, outside this rule: an AP whose controller state is `discovered` / `unauthorized` is `storage` (as an Unauthorized FortiSwitch already was), moved only between `active` and `storage` so an operator-set status survives.

### 91(f) — a DHCP hostname is never a match, and a shared name never merges (2026-11-04)

Prod 2026-11-04: the operator reported "many devices with the same hostname that are being merged together" — `KRONOS-INTOUCH-DX` (a time-clock model that names itself that), `espressif` (the ESP32 SDK default), `iPhone` — each showing as one asset holding, in places, a hundred IPs and MACs.

Two mechanisms, both treating the name as identity:

- **Phases 6 and 7 of `syncDhcpSubnets`.** A lease or detected-device row whose MAC no asset knew fell back to `AssetIndex.findByEntryWithRung`'s `hostname` rung. 91(b) had closed that rung for monitored and credentialed assets only; for any other asset the new MAC was added — usually as primary — and the address claimed. The MAC was then indexed as identity, so the next run matched by MAC and the fusion was permanent. One run per new device added one more card.
- **`mergeDuplicateHostnameAssets` pass 3.** `decideDuplicateHostnameGroup` skipped a group only when two rows were tied at the SAME source tier and both carried a primary MAC that disagreed. Across tiers — an Intune `iPhone` (tier 1) beside forty `fortigate-endpoint` `iPhone`s (tier 5) — or with a MAC-less row anywhere in the group, it merged everything into the canonical, and there was no cap on the group's size.

Owner decision (asked with three options: an automatic shared-name count, the count plus an operator list, or never match on hostname): **never match on hostname**, and **prevention only** — no automatic split of assets already fused.

What was built: `findByEntryWithRung` takes `allowHostname` (default `true`, so the FortiGate / FortiSwitch / FortiAP name fallbacks elsewhere are unchanged), and the three Phase 6 / 7 call sites pass `false`. The `serial` rung (c) stays — it is corroborated by the device's recorded address, not by the name alone. The merge policy compares primary MACs across every pair at every tier (a MAC-less canonical must not become the bridge that fuses two cards), and refuses a group of more than `MAX_PLAUSIBLE_HOSTNAME_DUPLICATES` (3) rows before ranking — the serial pass's figure and reasoning, a separate constant because the two may diverge. A MAC-less directory record beside ONE MAC-carrying endpoint still merges, which is the workstation-ghost case the job was written for.

The accepted cost, stated to the owner before the choice: a phone rotating a private MAC, or a docked laptop's wired and Wi-Fi cards, now appear as two assets until something with real evidence (a directory MAC, the agent, an operator merge) links them.

Not changed: the 91(b) `adoptRefused` branches in Phases 6 and 7 are unreachable from those phases now (nothing there matches on the rung they test) and were left in place as the backstop; removing them is a separate cleanup. The directory, vCenter, workload and Generic API hostname matches (`lookupHostname`) raise a Conflict, never a silent merge, and are out of scope. Assets already fused keep their MACs; the MAC rung will keep matching those cards to them until an operator removes the MACs (rule 79) or deletes the asset so discovery re-creates one per device.

Rejected alternatives: counting the distinct MACs that report a hostname in each run and disabling the rung only for names seen on more than three (keeps the docked-laptop match, but a shared name is fused for its first three devices and the count is per-run, so a fleet that sights devices on different runs never trips it); an operator list of names that are never identities (a setting to maintain, and it is always one product line behind); an automatic split of fused assets (nothing records which MAC was the asset's first, so a split would guess).

### 91(g) — a managed switch's MAC is what its own gate sees at its address (2026-11-04)

Prod 2026-11-04, the same day 91(f) shipped: FortiSwitch GAINESBOROPLANT-148F-1 (serial S148FFTF25033194, mgmt `connecting_from` 172.22.58.129, controller FGT61FTK22083255 behind PLVCORFMG1) sat beside a `fortigate-endpoint` asset with the same hostname and address, MAC D4:B4:C0:78:60:7E, OS "FortiSwitch OS 7.6.8 Build 1164" — the gate's `user/device/query` inventory row for the switch's own management traffic. The switch's Sources tab showed Base Mac "—". Before 91(f) the hostname rung had absorbed the row into the switch; with it gone, nothing could.

Why the switch had no MAC: FortiOS reports none for a managed switch. `managed-switch/status` carries serial, switch-id, `connecting_from`, state — no MAC. The 2026-08 "baseMac capture" read `switch-controller/detected-device` and took the row flagged `is_fortilink_peer` under the switch's `switch_id` as the switch's own MAC. The owner read that table on hardware and pointed out what it is: the MACs each switch LEARNED on its ports. The flagged row on a switch is the device at the far end of its FortiLink — the gate, or the switch upstream in a chain — never the switch. The same file's own comment on the MAC-table row said so ("the FortiGate's own MAC seen on managed-switch uplinks"). So the capture either found nothing (this switch) or handed a switch its neighbour's MAC.

Decision (the owner's: "dhcp and arp are probably the right way to go"): the switch pulls `connecting_from` from its controller by DHCP and talks to it from there, so the controller's own online inventory row, dynamic lease and ARP entry at that address name the switch's management MAC. This is exactly 91(e)'s lookup, so it reuses it: `buildGateMacIndex` now takes `switches`, `fortiswitchGateMac` reads gate + `connecting_from`, and the FortiSwitch loop stamps the answer onto `sw.baseMac` before it matches, so the MAC rung, the create seed, the source blob's `baseMac` and the ghost sweep all see it. One index serves both loops, so an address a switch and an AP on one gate both report identifies neither. The `is_fortilink_peer` stamping is deleted from `processDetectedDeviceRows`; the flag stays on the MAC-table rows, where consumers use it to skip the gate's own MAC.

Found alongside: the FortiSwitch update path reindexed the switch under its new MAC BEFORE calling `sweepEndpointGhostsInto(findByMac(mac))`, so the lookup returned the switch itself and an existing twin was never merged. The twin is now looked up before the reindex (`swMacTwin`). The FortiAP update path does not add the MAC before its reindex, so it was not affected.

Not done here: MACs the old capture already wrote (source `fmg-discovery`) stay on their switches — some may be a gate's or a neighbouring switch's MAC, and a primary MAC is not replaced once set. Clearing them needs an audit against prod data first. A FortiSwitch that takes DHCP on several VLANs (each lease from another interface MAC, named by its switch-id) still produces one endpoint asset per extra interface: pairing those needs a hostname match scoped to the switch's own controller, which is the owner's decision against 91(f).

Rejected alternatives (91(g)): keeping the `is_fortilink_peer` capture as a first choice with the gate lookup as fallback (it is wrong when it answers, not only when it is silent); matching the switch by address alone across gates (the 91(e) cross-site collision); asking the switch itself over SNMP / SSH (only switches Polaris polls, and a second source to reconcile — left as a possible later addition).

### 91(h) — a FortiSwitch in the gate's client list is not an endpoint (2026-11-04)

Same incident as 91(g), read from the other side. The owner ran `user/device/query` and `managed-switch/status` by hand: both report the managed switches, with the same address, serial and hostname, but only the client list carries a MAC — so discovery made the switch twice (a FortiSwitch asset from the status table, a `fortigate-endpoint` asset from the client list) and then raised a duplicate-IP conflict between them (rule 40).

Two fixes were offered: request the serial the client list reports and match it to the switch on serial + address (91(c)'s shape), or ignore the row. The owner chose: **if the hardware family is FortiSwitch, ignore it.** The switch's identity, address and state already come from `managed-switch/status`; its MAC from the gate's lease / ARP (91(g)). The client-list row adds nothing the switch needs and was the only source of the twin.

What was built: `hardware_family` added to `INVENTORY_QUERY_FORMAT` (it was not requested, so discovery could not see it), and `isFortiswitchInventoryClient` drops the row first thing in `parseInventoryClient` — the one parser both transports use — so no later phase sees it. The Saved Queries presets carry the widened format string (their test pins them to the constant).

Scope, deliberately narrow: only the "FortiSwitch" family. A FortiAP's own row is left alone — 91(e) pairs an unauthorized AP through that row's MAC, and the owner asked about switches. An endpoint behind a switch port (`fortiswitch_*` attribution fields) is unaffected: the drop reads the device's own family, not where it is plugged in.

Consequence: a twin minted before this change is never refreshed again. On the switch's next pass 91(g)'s ghost sweep absorbs it when the gate's lease or ARP gives the switch the same MAC; otherwise it stays until an operator deletes it (it will not be re-created).

Rejected alternative: matching the client-list row to the switch by serial + address. Sound, but it keeps a second, redundant record of the switch flowing through every endpoint phase for no gain, and needs the serial field's name confirmed per FortiOS build.

### 91(i) — devices that share a discovered name are named apart by MAC (2026-11-06)

After 91(f) stopped fusing every "iPhone" into one asset, each device became its own asset — and every one of them was named "iPhone". The owner asked that a device discovered under a name another asset already carries be named `<name>-<MAC>`, and that the first one be renamed the same way: one iPhone stays "iPhone"; the moment a second appears, both become `iPhone-F2BC27` / `iPhone-717C43`.

Decisions (owner, 2026-11-06): the suffix is the last three octets, upper-case, no separators (the full MAC only when two in one family collide). Randomized (private) MACs get no special treatment: they become assets like any other unless the integration's device filter excludes them. Only a name discovery gave is renamed — an operator's rename (`hostnameOverride`) or a name from Entra / AD / vCenter / the agent / a Generic API feed belongs to that source; renaming a server because a docked laptop's lease reused its name would be wrong.

Why after the flush, and why the in-memory row: the fortigate-endpoint AssetSource echoes `Asset.hostname` into its observed blob from the `AssetIndex` copy (Phase 10), and Phase 11 re-projects the hostname from that blob. Renaming only the database row would have the same run write the bare name back.

Scale: one `findMany` per 100 created hostnames, only on a run that created assets; at 2000 assets that is a handful of indexed lookups per run (`@@index([hostname])`).

Rejected alternatives: suffixing every detected-device asset (noise for the many names that are unique); a per-run shared-name count (a name shared across runs, the usual case, would never be seen); renaming in Phase 11's projection (it runs for every touched asset, not only the ones whose family changed).

Found while verifying (integration, same day): every new asset is born with a `manual` placeholder AssetSource, and a hand-made asset keeps only that row, so an empty-or-placeholder source list cannot say "discovery named this". The first cut treated it as eligible and would have renamed a hand-made asset sharing the name. Eligibility now needs a real `fortigate-endpoint` source, or creation by the asking pass (whose source Phase 10 stamps later).

Not done here: splitting assets fused before 91(f) — the per-MAC Split on the Sources tab — is designed on a canvas and follows separately.

### 91(j) — a MAC can be split off onto an asset of its own (2026-11-06)

91(f) stopped new fusing, but assets fused before it kept every MAC they had collected — one "iPhone" with a hundred phones' MACs and leases — and the MAC rung keeps matching those MACs to it. The owner asked for the Sources tab to show the different MACs so they could be split to their own assets, and for the split to name them apart the 91(i) way. The design was mocked on a canvas (the per-MAC table and the confirmation) and approved before it was built.

Why a new endpoint rather than the existing source Split: that one re-points a single AssetSource row and nothing else — no MAC, address or history — and the fortigate-endpoint source is keyed on the asset's PRIMARY MAC (one row), so a fused asset has nothing per-MAC to split by source.

Decisions: the primary MAC stays (it is what the original is); a MAC the device reports as its own (an interface port range, an agent / Intune / vCenter NIC) is never another device; a quarantined asset is refused because its MACs are pushed to the gate and a split would orphan them; IP history moves only for addresses nothing left on the original holds; the new asset's primary MAC must be the split MAC, because discovery's fortigate-endpoint upsert moves that source to whichever asset holds the MAC as primary and would otherwise pull it back. The original's primary MAC is NOT recomputed: `selectPrimaryMac` ranks hardware-reported MACs first, and a split recomputing it would quietly change what the original is known by (the integration test caught this on the first cut).

Rejected alternatives: extending the source Split (it has no per-MAC handle); recomputing the original's primary (above); moving sightings (they are per gate, not per MAC).

### 91(k) — a merge moves sources, it never deletes them (2026-12-09)

Prod, 2026-12-08/09: one RHEL VM (an AD computer, a vCenter VM, a FortiManager endpoint, an Azure Arc machine) raised the same Arc hostname Conflict four times in a day. Each Accept attached the Arc source; within half an hour it was gone and the next Arc run raised the card again. The Events showed the asset each Accept adopted no longer existed.

The cause was the duplicate-hostname pass of `mergeDuplicateHostnameAssets`. Two rows carried the name: the AD record, and the row FortiManager and vCenter had attached to (where the Arc source landed when that row was the one Arc's hostname lookup found). `KIND_TIER` knew only the directories, the agent and the Fortinet kinds, so `arc` and `vcenter-vm` ranked 7, with "no sources at all"; the AD record (tier 1) won, and `mergeDuplicateHostnameGhost` deleted the other row, cascading its source rows on the theory that "next discovery re-observes anything still live". vCenter and FortiManager did — by MAC, with a reset First seen (the tell on the Sources tab). Arc carries no MAC: with no `arc` row and no `vcenter-vm` row attached yet to seed the vmUuid index, it fell to the hostname step. The survivor had absorbed the Arc-stamped serial (`VMware-42 0a a4 13 …`), which the Arc sync ignored because its serial bridge reads only Polaris-agent serials.

Decisions: the hostname pass re-binds through `absorbAssetRelations`, the same re-bind the operator merge and the conflict ghost-absorb use, so no merge path deletes a source any more; only the ghost's `manual` placeholder is dropped (its externalId is the ghost's id). The inventory kinds rank with the directories, so the pick between two real records is the lastSeen tiebreak rather than "the one with an AD row". A VMware serial is the BIOS UUID byte for byte, so it identifies the VM as exactly as a `vcenter-vm` row's `biosUuid` and joins the vmUuid index — behind the source rows, guarded against an asset that already has an Arc machine and against a UUID two assets carry.

Rejected alternatives: matching Arc on any `Asset.serialNumber` (Intune's enrollment-time serial is why the bridge was agent-only; the VMware shape is self-describing, a free-form serial is not); excluding assets with an Arc source from the hostname pass (it leaves the duplicate standing and the next directory or vCenter card re-raises); a per-integration ordering so vCenter always runs before Arc (integrations run on their own schedules, and the card could still sit pending).
