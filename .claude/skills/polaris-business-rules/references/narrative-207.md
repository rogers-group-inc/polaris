# Business rule 207 — full narrative

<a id="rule-207"></a>

## Rule 207 — A device's own interface MAC is the device, not a new endpoint

**The incident (prod, 2026-12-04).** A duplicate-IP card listed three assets on one address: a core switch Polaris monitored over SNMP, and two "other" assets named after it with a MAC suffix (`<switch>-6D9035`, `<switch>-6D903C`). The switch's own Interfaces table listed eleven sequential port MACs, `…:90:34` to `…:90:3E`. One ghost carried `…:90:35`, which the gate held a DHCP reservation for. The other carried `…:90:3C`, from the gate's detected-device inventory. The owner asked: "the switch that is being monitored has the mac addresses of the other switches that were discovered. can these auto-merge or be superceded or something?"

**Why discovery minted them.** The interface scrape folds a device's port MACs into the asset's MAC list, coalescing a contiguous run into one range row (`AssetMacAddress` with `source = "monitor-interface"` and `macEnd` set) so a 48-port switch costs one row. The discovery `AssetIndex` keys MACs exactly, so a range row was indexed under its FIRST MAC only. Every other port in the run matched nothing in Phase 7, and an unmatched detected-device row becomes its own asset. Rule 91(i) then named the switch's DHCP-client identity apart by MAC, which is what hid the relationship from the two existing clean-ups:

- the switch sweep (`sweepEndpointGhostsInto`) looks only at the device's base MAC and at a record named exactly its serial;
- the hostname pass of `mergeDuplicateHostnameAssets` groups identical names, and since 91(f) refuses any group whose primary MACs differ.

**Decisions.**

1. **The evidence is the device's own report.** A MAC inside a contiguous run of interface MACs that the device itself returned from its interface table is one of its ports. The address and the name a DHCP client chose are not evidence (rules 91, 91(f)); the device saying "this is my port" is.
2. **Prevent first, then clean up.** `AssetIndex.findByEntryWithRung` gains an `interface` rung right after the exact `mac` rung, served by `utils/interfaceMacRanges.ts → InterfaceMacRangeIndex`. Phases 6 and 7 skip a row resolved on that rung, so nothing is minted. The 30-minute job gains pass 2b, `mergeInterfaceMacGhosts`, which absorbs the ghosts that already exist through `mergeEndpointGhostIntoAsset`, the discovery sweep's own executor.
3. **A port sighting writes nothing onto the device.** Adopting the row on the `interface` rung would add the port MAC to the device's list as a `dhcp-*` row and could change its primary MAC through `selectPrimaryMac`. The device's address and presence come from its own pathway: monitoring, or its Fortinet discovery loop. The skip leaves the device exactly as it was. Phase 7 reports the count in the run log.
4. **The merge keeps the MAC as an exact row.** `mergeEndpointGhostIntoAsset` moves the ghost's MAC rows onto the device. That is deliberate: rule 102(b) links a DHCP reservation to the one asset listing its MAC exactly, so the reservation that minted the first ghost keeps naming the switch. From then on the exact `mac` rung matches that port and the infra guards in Phase 6 apply, as for any other MAC the device lists.
5. **The index is not expanded.** A sorted range list with binary search; a lookup scans back at most `MAX_INDEXED_RANGE_LEN` (4096) MACs, and longer ranges are not indexed. Expanding every port into the MAC map would cost tens of thousands of entries at 2000 switches.
6. **Shared and ambiguous MACs name no one.** VRRP, HSRP and GLBP virtual MACs and multicast MACs (`isSharedVirtualMac`) are answered by an HA pair together. A MAC inside two different assets' ranges resolves to neither. Both refuse in the index and in `decideInterfaceMacGhost`.
7. **Only a placeholder is absorbed.** The ghost must be a pure `fortigate-endpoint` placeholder (`isMergeableGhostSourceKinds`) with no `hostnameOverride`. The device must be live (not decommissioned or disabled) and not a placeholder itself. Two usable serials that differ refuse.

**Rejected.**

- *Index every interface MAC, single rows included, on the new rung.* Single interface rows are already exact identity in `byMac`, and moving them would change today's adoption behaviour for every device. The gap was the range, so the rule is about the range.
- *Drop the ghost's MAC rows on merge because the range already covers them.* That orphans the DHCP reservation from its device (rule 102(b) links by an exact MAC row only).
- *Widen the switch sweep's candidates to the whole range.* It runs only on a pass that re-processes a FortiSwitch or FortiAP, and this switch was SNMP-monitored, not Fortinet-managed. The job pass covers every device on a 30-minute cadence.

**Scale.** Building the index is one pass over the asset rows already loaded for discovery. A lookup costs O(log R) for R ranges plus a short scan back. The job's SQL joins only range rows (a handful per polled device) to the endpoint placeholders, behind the same `LIMIT 2000` as pass 2.
