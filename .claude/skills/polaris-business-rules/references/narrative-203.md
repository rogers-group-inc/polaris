# Business rule 203 — full narrative

<a id="rule-203"></a>

## Rule 203 — A device placed on a map-based Topology view takes its place as its latitude / longitude, on Save

**The ask (2026-12-03, owner).** "When an asset is placed on the topology map, could we update its longitude/latitude?" On the owner's install the firewalls are, in practice, the only assets with coordinates: FortiGate discovery reads them from the gate (the Phase 11.5 projection, geocoded sysLocation), and nothing else supplies any. A Topology view drawn on the map basemap already knows where each placed switch, AP or server stands, because a ground placement is stored as longitude / latitude (`{x: lng, y: lat}` under `…|topo`), and a floor's placement is a point on a plan that is itself placed on the map.

**Decisions taken with the owner.**

1. **A third `coordSource`, `"topology"`, held from discovery like `"manual"` — and manual wins.** Discovery may not move coordinates an operator set by placing a device, any more than ones typed on the form; the shared test is `utils/coordSource.ts → coordsHeldByOperator`, used by both discovery writers (`firewallAssets.ts`, `genericApiSync.ts`). A placement never overwrites `"manual"`: the asset form is the more deliberate act, and a device's place on a map view is often approximate (a floor drawn at the wrong scale, a device dropped near the right room). Changing the coordinates on the form stamps `manual`; clearing them resets to null, as before.
2. **Firewalls are never written.** A firewall's coordinates are its site's: a real change re-centres every map view of the site and clears what is placed on them (rule 191), and they decide its map-region tags. Writing them from a placement on the site's own view would wipe the view being saved. Every Device Map site, region and search reader filters `assetType: "firewall"`, so a placed switch or server with coordinates never becomes a site.
3. **On Save, not on every drag** — the edit session's commit is the only write, matching rule 148's location codes. Closing without saving discards, as everywhere else in the edit session. Every placed device is sent, not just the moved ones, so devices placed before this rule get coordinates on the next Save; the server writes only real changes (more than the 7-place rounding, or a source that is not yet `topology`).
4. **Removing a placement keeps the last coordinates.** Taking a device off the map is not evidence that it moved.

**Image grounds.** A view whose ground (layer 0) is an uploaded image has x / y in image units, not on the earth: the client sends nothing and the server refuses with 400. A floor layer WITH a plan image on a map ground is fine — `localToLatLng` maps the plan point through the plan's placement onto the map.

**Audit.** One `asset.updated` Event per changed asset (`via: "topology-view"`, `viewId`, `changes` from `buildChanges` over latitude / longitude / coordSource), written in one batch — the asset's own history should say where its coordinates came from.

**Rejected.** Writing on drop (would write coordinates the operator then discards); skipping only the site's own firewall (another site's gate placed on this view would still trigger that site's rule-191 reset); clearing coordinates on removal.

**Side effects.** The NOC dashboard averages coordinates per location over monitored assets; placed devices now pull that average toward their real position.
