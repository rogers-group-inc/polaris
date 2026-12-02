# Business rule 201 — full narrative

<a id="rule-201"></a>

## Rule 201 — A manufacturer the operator typed is kept until the operator clears it

**The ask (2026-12-02, owner).** Three load balancers run as virtual machines and were discovered through the vCenter integration. vCenter reports every guest as manufacturer "VMware", model "VMware Virtual Platform", and writes that on every discovery run. A manufacturer profile is chosen by `Asset.manufacturer` (rule 131), so the profile written for the appliance's own vendor could never attach: typing the vendor into the asset form held until the next run and no longer. "okay, let's pin the manufacturer then."

**Why a pin and not a ladder change.** The projection ladder ranks `vcenter-vm` above `snmp-identity` for manufacturer on purpose: for an ordinary guest, what the hypervisor says about the virtual hardware is the right answer, and a device's own SNMP agent is the weaker witness. A virtual appliance is the exception, and only the operator knows which guests are appliances. So the fix is the one `hostnameOverride` already established: the operator's typed value wins, per asset, until the operator takes it back.

**What it is.** `Asset.manufacturerOverride` (nullable text, migration `20261202120000_asset_manufacturer_override`). Set and cleared only by PUT `/assets/:id`, through `services/assetWriteService.ts → buildAssetUpdatePatch`:

- a Manufacturer that really differs from the row's (after `normalizeManufacturer`, so an alias spelling is not a change) writes both `manufacturer` and `manufacturerOverride`;
- an echo of the current value writes nothing — the edit form sends the field on every save, and saving another field must not pin;
- a blank clears the pin and sets `manufacturer` to what the sources project, which is null for an asset no source describes; a blank on an asset with neither a pin nor a manufacturer writes nothing.

**Enforcement is central.** `src/db.ts → enforceOperatorOverrides` re-asserts the pin over any `asset.update` / `asset.upsert` that stages `manufacturer` without staging `manufacturerOverride`, using the row read it already makes for the hostname pin (`utils/assetInvariants.ts → applyManufacturerOverride`, both the plain and the `{ set }` data shapes). None of the projection write sites know about the pin. `updateMany` is not guarded by the extension, so the two bulk writers handle it themselves: the OUI-override apply in `api/routes/serverSettings.ts` skips pinned rows for the manufacturer (the model still lands), and `manufacturerAliasService → applyAliasesToExistingRows` re-spells a pin together with the value, so a pin never holds a retired alias.

**Writers that would otherwise audit a move the guard undid.** `snmpSelfIdentityService`, `monitoring/systemInfoPersist.ts` and Phase 9a of the DHCP sync (`discovery/dhcp/dnsOui.ts`) do not offer a manufacturer to a pinned asset, and `eventLogService → computeMaterialAssetChanges` leaves `manufacturer` out of a discovery change record when the before-snapshot carries the pin. Without those, every run would log "manufacturer VMware" on an asset whose manufacturer never moved.

**What it deliberately does not do.** It does not pin the model: the profile is chosen by manufacturer, and a profile's own `model` row can then read the real model from the device. It does not raise a conflict when a source disagrees, unlike the IP pin: a wrong address has a cost a wrong vendor label does not, and the source's own answer stays visible on the Sources tab. It does not block a merge or change matching.

**Operator surface.** The Manufacturer field of the asset edit form (desktop and phone) carries the hostname field's hint — "Manually overridden — clear the field to resume the discovered manufacturer." when pinned, "Discovered — saving a change pins it as a manual override." otherwise — and the asset panel marks a pinned manufacturer "overridden".

**Scale.** The guard adds one column to a row read that already happens, and only on writes that stage `manufacturer` — discovery cadence, not the monitor's hot path. At 2000 assets nothing new runs per tick.

Pinned by `tests/unit/manufacturerOverride.test.ts` and `tests/integration/assetPutContract.test.ts`.
