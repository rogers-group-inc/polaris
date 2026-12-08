# Business rule 215 — full narrative

<a id="rule-215"></a>

## Rule 215 — A FortiGate's translations are stored as the gate configured them, and shown with Polaris's lookups beside them

**The gap.** FortiGate VIP discovery filled IP management: Phase 3c stamped each mapped
address's reservation with `vipInfo` (rules 23, 77). That was the only place a VIP lived.
A VIP whose address sat in no known network was dropped, a range kept only its first
address, and ports, protocol, interface and comment were never fetched. So there was no
answer to "what does this gate publish, and to what?", and the VIPs most worth seeing (the
ones pointing at addresses IP management does not know) were exactly the ones lost.

**The owner's decisions (2026-12-08).**

1. **One record per configured object, per gate.** `FirewallTranslation`, keyed
   `[assetId, vdom, name]`, `assetId` the gate (cascade). It keeps the whole object: kind
   (`vip` or `virtual-server`, from `type: server-load-balance`), external address and
   range, interface, every mapped range in order (`mappedRanges`, plus `mappedIps` with
   each range's first address for indexing), protocol, port forward, external and mapped
   ports, server type, load-balance method, the real-server pool (`realservers` JSON
   `{ip, port, status}` and `realserverIps`), comment, `firstSeen`, `lastSeen`.
2. **Parity.** FortiManager (`fmgStepVips`) and standalone FortiGate (`fgtChainVips`) read
   the same field list, `FIREWALL_VIP_FIELDS` in `fortigateService.ts`, and parse it with
   the same `parseVipDetail`. FortiManager returns some enum fields as integers; those are
   stored as null rather than guessed, except `portforward` (1 is enable).
3. **Replace only what answered.** Phase 7.5c (`persistFirewallTranslations`) writes only
   the gates in `result.vipInventoriedDevices`, the ones whose VIP read succeeded this run.
   For each, one transaction deletes the rows no longer configured and upserts the rest. A
   gate whose read failed keeps what it had. This is the same guard rule 77 uses before it
   clears a `vipInfo` stamp.
4. **The gate is found by serial.** The FortiManager device name maps to a serial through
   `result.devices`, and the serial to the asset through its `fortigate-firewall`
   `AssetSource`. A device name is never matched against `Asset.hostname` (the
   `fortinetParentKey` lesson). A name that resolves to no asset is counted in the run log
   and skipped.
5. **Audit.** `asset.translations.recorded` on a gate's first fill (a count only),
   `asset.translations.changed` afterwards, with the added and removed names capped at 20
   each. An unchanged read writes no Event.
6. **Polaris's lookups are marked as Polaris's.** The read (`readFirewallTranslations`,
   `GET /assets/:id/translations`, `assets:read`) adds, for every mapped and real-server
   address: the inventory asset there (the primary address wins over an associated one;
   two assets name neither), a device count across a range of up to 256 addresses, and,
   only for a `subnets:read` caller, the IP-management network that holds it, chosen
   gate-aware by `networksForAddresses` (overlapping RFC1918 space at two sites resolves to
   the right site). Without `subnets:read` the network is absent, not null, and the UI drops
   the column. The tab's note and the column titles say Device and Network are lookups.
7. **The gap is shown, not hidden.** A mapped address no network holds reads
   **Not in IP management** in the warning colour.
8. **Named "Translations".** The tab, the phone page, the route and the API say
   Translations, because a virtual server is not a VIP in the operator's vocabulary. The
   rows themselves still say VIP and Virtual server.
9. **Shown only where it applies.** The desktop tab (after IPsec) and the phone's Views row
   appear only on a firewall from FortiManager or a standalone FortiGate whose read
   returned at least one translation.

**What it does not change.** Phase 3c, `syncVipReservations`, `vipInfo` and the IP panel's
Status pill (rules 23 and 77) are unchanged: `DiscoveredVip.mappedips` and `realservers`
keep their first-IP shape, and the full record rides beside them as `detail`.

**Rejected.**

- *Hang the translations off the reservations.* An address no network holds has no
  reservation, which is the case the owner most wanted to see.
- *Clear a gate's rows when its read fails.* A transient FortiManager error would empty the
  tab and write a "removed everything" Event.
- *Show Network as null for a caller without `subnets:read`.* "Not in IP management" would
  then be a false claim about IP management to someone who cannot see it.

**Scale.** One `assetSource.findMany` and one `firewallTranslation.findMany` per run cover
every gate. Writes are one transaction per gate that answered. The read costs one asset
query over every looked-up address and one batched network lookup per tab open.

Pinned by `tests/unit/firewallTranslationService.test.ts`,
`tests/unit/fortiosDiscoveryFormats.test.ts`, `tests/unit/assetTranslationsTabDom.test.ts`,
`tests/unit/mobileAssetTranslations.test.ts`.
