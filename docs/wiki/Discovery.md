# How discovery works

Discovery is how devices, networks, reservations and VIPs get into Polaris
without anyone typing them.

Thirteen integration types feed it. Every one is **optional and absent by
default**. An install with none still works: hand-entered assets, monitored
over SNMP / SSH / WinRM / ICMP or the agent. Integrations save you typing the
fleet in, and add the multi-source detail below.

| Type | Reads | Produces |
|---|---|---|
| **[FortiManager](Integration-Fortinet)** | many FortiGates via FMG | assets, networks, reservations, VIPs |
| **[FortiGate](Integration-Fortinet)** (standalone) | one device via REST | same |
| **[Entra ID / Intune](Integration-Directory)** | Microsoft Graph | assets |
| **[Active Directory](Integration-Directory)** | LDAP / LDAPS | assets |
| **[Windows Server](Integration-Windows-Server)** | WinRM DHCP | networks (from DHCP scopes) |
| **[VMware vCenter](Integration-vCenter)** | vSphere REST + two SOAP calls | assets, datastores |
| **[Azure Arc](Integration-Azure-Arc)** | Azure Resource Manager | assets |
| **[Unraid](Integration-Unraid)** | Unraid GraphQL API | host, VMs, containers |
| **[TrueNAS SCALE](Integration-TrueNAS)** | TrueNAS JSON-RPC WebSocket API | host, VMs, Apps |
| **[Proxmox VE](Integration-Proxmox)** | Proxmox VE REST API (read-only) | cluster nodes, VMs, LXC containers |
| **[Cohesity](Integration-Cohesity)** | the cluster's REST API (read-only) | the cluster and its nodes (Storage) |
| **[Pure Storage](Integration-Pure-Storage)** | each array's REST API, or the Pure1 cloud API | FlashArray / FlashBlade arrays (Storage) |
| **[Generic API](Integration-Generic-API)** | any REST API returning JSON, mapped field by field | assets, and optionally networks, leases and reservations |

Runs are triggered manually, or by the scheduler on each integration's
`pollInterval` (hours).

---

## The multi-source model

This is the idea that makes discovery safe, and it is worth understanding before
anything else.

**Discovery never writes straight over the asset.** Every pathway upserts an
`AssetSource` row — one report, from one system, keyed on
`(sourceKind, externalId)`. Then `projectAssetFromSources()` derives the Asset
row by **priority per field**:

```
polaris-agent          the host's own truth
  > vcenter-vm / vcenter-host
  > arc-FQDN > AD-FQDN > Intune > Entra > arc-short
  > FortiGate sources
```

For **OS, OS version, serial, manufacturer and model**, Azure Arc ranks
second — directly below the agent. The Connected Machine agent reads the
*running* OS and live SMBIOS **in-guest on every check-in**, whereas AD's
`operatingSystem` lags until the computer object re-registers, and VMware Tools
reports the *configured* guest-OS identifier.

So an asset that AD, Intune, Arc and a FortiGate all know about carries four
source rows, each with its own answer, and the Asset row shows the
highest-priority one per field. The asset's **Sources tab** shows all of them.
A FortiGate's OS guess from its detected-device list is recorded on the FortiGate
source and only reaches the asset when no better source has an answer
([rule 198](Business-Rules#rule-198)).

### Four operator pins freeze a projected field

| Pin | Set by | Cleared by |
|---|---|---|
| `hostnameOverride` | editing Hostname in the asset form | blanking it |
| `manufacturerOverride` | editing Manufacturer in the asset form | blanking it |
| `ipOverride` | editing IP | blanking it |
| manual coordinates | setting them by hand | — |

The hostname pin is enforced centrally: any write staging a hostname has the pin
re-asserted over it. Pinned assets are also excluded from the
duplicate-hostname ghost merge.

The manufacturer pin works the same way ([rule 201](Business-Rules#rule-201)).
Use it for a virtual appliance found through vCenter, which reports every guest
as "VMware": type the appliance's own vendor and that vendor's
manufacturer profile applies. The model is not pinned.

**The IP pin gets a vote from discovery.** A discovery write staging the
*same* IP as the pin **releases it** in that write (self-disabling, audited). A
*different* staged IP is re-asserted back to the pin and raises **one pending
conflict per asset** — accept adopts the discovered IP and releases the pin;
reject keeps it and suppresses re-raise for that same IP.

### How a device is re-found across runs

In order:

1. `AssetSource` on `(sourceKind, externalId)`
2. **on-prem SID match** — this is what links AD to Entra/Intune for a
   hybrid-joined device
3. **Ethernet MAC match** (Entra only)
4. **hostname collision** — which raises a **conflict**, never a silent merge

---

## A run reports what it could not read

**A device a run could not read keeps the data it already had — so it is
named** ([rule 53](Business-Rules#rule-53)).

Two counters that must never be summed into one "skipped" figure:

| Counter | Means |
|---|---|
| `skippedOffline` | **routine.** A staged gate awaiting deployment sits offline in FortiManager for weeks, and Polaris reads its cached configuration on purpose |
| `skippedError` | the device was **never reached** |

`unread` devices are additionally **named** in a warning Event, because the
alternative is silence. The Discovery Activity widget and the nav's status
panel render them as separate `· N offline` / `· N unread` parts.

> Why this matters more than it sounds. A FortiGate that direct-mode discovery
> cannot reach is not *partially* discovered — it is dropped from the run
> entirely. Every field discovery owns keeps its last value and keeps presenting
> it as current, because the projection writes are null-guarded precisely so an
> absent read never *blanks* a good value. The same guard means an absent read
> never *corrects* one either. Meanwhile monitoring dials a different address
> with a possibly different credential, so the gate polls green throughout:
> **"it is being monitored fine" is not evidence that anything has read it.**

---

## Post-sync passes

After the type-specific phases, a run performs up to four fleet-wide passes:

| Pass | Applies to | Default |
|---|---|---|
| **Agent auto-deploy** | AD / Entra / Arc workstation and server classes, and vCenter VMs | **off** |
| **Interface + storage auto-monitor** | same | off |
| **Network-presence verification** | AD / Entra / Arc / vCenter | **on** |
| **Directory (GAL) sync** | Entra / AD | **off** |

Unraid, TrueNAS, Proxmox VE, Cohesity and Pure Storage run none of them: their
class blocks carry no agent or auto-monitor settings, and the host's (or
cluster's, or array's) own answer is the presence signal. Generic API runs only
network-presence verification (on by default), because a record in a feed is
not evidence the device is online.

**Presence verification** establishes `Asset.lastSeen` for directory-sourced
assets, cheapest signal first: already-fresh lastSeen → agent heartbeat →
answering monitor probe → a single ICMP against the DNS name. **A failed ping
writes nothing**, and an answered ping moves Last Seen only on an unmonitored
asset — on a monitored one, polling decides presence.

Auto-monitor pins land the cycle *after* an agent first reports, since these
devices only report interfaces and mounts via the agent. That is self-healing,
not a bug.

Directory sync runs **last**, so a directory outage cannot affect the asset
passes.

Installed software is **not** one of these passes. It is read inside the
Entra ID / Intune and Azure Arc runs themselves, right after their devices are
written, and only when it is turned on for that integration — see
[Integration-Directory](Integration-Directory#installed-software) and
[Integration-Azure-Arc](Integration-Azure-Arc#installed-software). A failure
there is logged and never fails the run.

---

## `Asset.lastSeen` means verified network presence

One rule governs every writer ([rule 12](Business-Rules#rule-12)):

- It is written through **one function**, which never regresses it and stamps
  provenance.
- **Polling is authoritative for monitored assets.** When `monitored = true`,
  the discovery-origin sources — plain discovery, device inventory, DHCP lease,
  vCenter, Arc — are **refused**, so they cannot advance presence past what
  polling established.
- **A failed probe writes nothing.**
- Device inventory outranks the DHCP lease for unmonitored assets.
- Fortinet-discovery-owned infrastructure never takes client-sighting presence
  at all.

---

## Scoped (single-device) discovery

The asset slide-over's **Discover Now** button narrows a run to one device.
Polaris picks the right integration and the right scope:

| Asset | Scope |
|---|---|
| FortiGate | that device in FortiManager |
| FortiSwitch / FortiAP | its **controller gate** |
| Entra / Intune | a Graph device-id filter |
| AD computer | an LDAP `objectGUID` filter — keyed on the GUID because a DN changes when an object moves OU |
| vCenter VM / host | by managed-object reference |
| Arc machine | by ARM resource id |
| Unraid / TrueNAS host, VM or container | **not offered** — Discover Now is disabled on these; the integration's own Discover reads the whole host in one call |
| Proxmox VE node, VM or container | **not offered**, for the same reason — the integration's own Discover reads the whole cluster in one pass |
| Cohesity node, Pure Storage array | **not offered** — Cohesity reads the cluster and its nodes together, and Pure1 reads every array in one sweep |
| Generic API asset | **not offered** — a feed is a list endpoint with no "fetch one record" request, so the integration's own Discover is the refresh |

A scoped run:

- **never** stamps the integration's last-discovery time or feeds the duration
  baseline;
- **skips all four post-sync passes** — they read the database fleet-wide, and
  auto-deploy in particular would start agent installs across the whole fleet
  from one click;
- for vCenter, additionally suppresses the dependency-edge delete-replace, the
  datastore delete-replace, and the **disappearance sweep** (which
  decommissions assets, so it carries a second independent guard).

For Entra and AD, the opt-in disappearance sweep is refused on a scoped run as
well.

### Discover Now on a FortiGate

On a FortiManager-managed gate — or on one of its FortiSwitches or FortiAPs,
which runs the gate — Discover Now is **that gate's full discovery**: everything
the integration's own Discover does, limited to the gate and what sits behind
it ([rule 142](Business-Rules#rule-142)). It:

- refreshes the gate, its switches, access points, networks, reservations,
  leases and endpoints;
- retires a switch or access point the gate no longer manages, and an old
  FortiGate chassis replaced under the same name;
- applies the integration's interface auto-monitor selection to the gate and
  its switches and access points;
- looks up DNS names and MAC vendors for what the gate reported;
- **rebuilds the [dependency tree](Dependency-Suppression)**, so a swapped
  switch is placed under its gate as soon as the run finishes;
- re-applies region and criteria tags, reads management access, and runs
  description sync for the gate.

It never judges another gate: a FortiGate that has left FortiManager is retired
by the next full run, not by a Discover Now elsewhere.

Discover Now is discovery, not monitoring. CPU and memory, response time,
hardware sensors, interfaces, LLDP neighbours and MAC tables keep their own
polling schedules. The dependency tree is rebuilt from what those polls last
collected.

On a **standalone FortiGate** integration the integration *is* the one gate, so
Discover Now is an ordinary full run.

---

## Deciding what has gone away

Each integration answers "this device is no longer here" differently, and the
differences are deliberate.

| Integration | Decommission signal |
|---|---|
| FortiManager / FortiGate | absence from the roster, with HA-awareness and a CMDB vouching pass |
| vCenter | **absence, but only if nothing else claims the asset** |
| Entra / Intune / AD | the directory object's own **disabled** flag; plus, **only when *Decommission missing* is turned on** (off by default), absence from the directory — judged by which integration *manages* the asset, and refused on a partial, empty or suspiciously shrunken read ([rule 70](Business-Rules#rule-70)) |
| Azure Arc | a *Disconnected* agent never changes status. Only when **Decommission machines that leave Azure Arc** is turned on (off by default), deletion from Azure — refused on a partial, empty or implausibly large read ([rule 70a](Business-Rules#rule-70a)) |
| Unraid / TrueNAS | absence of a VM or container from the host, if nothing else claims the asset — skipped on a partial read, refused when one read loses more than max(50, 20%) of the host's workloads |
| Proxmox VE | the same rule across the cluster, plus **a node removed from the cluster** — nodes are checked against the same guard separately. A guest that migrated to another node is moved, not missing |
| Cohesity / Pure Storage | the same rule for a node removed from the cluster or an array that leaves the read, if nothing else claims the asset. An array a Pure1 name filter drops is left as it is |
| Generic API | only when **Decommission an asset when its record leaves the feed** is turned on (off by default): absence after a complete read, never an asset another integration still owns, refused when most records vanish at once |

**The vCenter rule is the one to internalise**: when a VM or host leaves the
inventory, the stale vCenter source rows are deleted — and an asset thereby left
with **no `AssetSource` row at all** is flipped to `decommissioned`. Any
surviving source — a directory record, an Arc row, a reporting agent, the
`manual` row of an operator-created asset — leaves the asset untouched.

And **absence only counts when the read was whole**: an incomplete inventory (a
per-host VM list failed) or an empty one skips the pass, deletes included. VMs
still present in the raw pre-filter listing are retained, so changing an
include/exclude filter **decommissions nothing**.

---

## Conflicts

Discovery raises a conflict rather than guessing. See
[Conflict resolution](Conflict-Resolution) for the whole queue.

| Flavour | Raised when |
|---|---|
| field conflict | a discovered value differs from an existing **manual** reservation |
| hostname collision | a new device's hostname matches an existing asset |
| `duplicate-ip` | two network-present devices claim one address |
| `chassis-replaced` | a network's serving FortiGate reports a different chassis serial |
| ip-override | discovery disagrees with an operator's IP pin |

---

## Running and watching a discovery

**Integrations** page → the row's **Discover** button, or the scheduler.

The **Discovery Activity** dashboard widget shows in-flight runs with per-run
progress and amber telemetry for slow runs. The sidebar carries a status panel
for the same thing.

Every run writes Events. A run that hit errors writes them at warning level with
the device names attached.

### Verbose logging

Every integration has a **Verbose Debug** section at the bottom of its General
tab. Turning it on makes the next discovery cycle — **and every monitor job for
assets owned by that integration** — emit step-by-step structured logs at info
level.

High volume. Flip it on to diagnose, flip it off when done.

### The Query API

Every integration type except Windows Server has a **Query API** button that
proxies a raw read to the upstream system. It is the operator's self-service way to answer *"why didn't
device X get discovered?"*.

On a FortiManager or FortiGate integration, **Saved Queries** lists every query
discovery sends, with the same fields and filters, so you can see exactly what
discovery read. On a FortiManager integration, pick the gate in the
**FortiGate** field: it suggests every FortiGate the integration has
discovered, by its name in FortiManager, and also takes a name you type. In
**FortiManager (JSON-RPC)** mode that name replaces `<device-name>` in the
params when you press **Send**; the params keep the placeholder, so the same
query works for the next gate you pick. Queries you save yourself are kept
when an update adds or changes the built-in ones. If you save a query under the
same name as a built-in one, the update replaces it with the built-in version.

When a FortiGate query cannot connect at all, the response reads
**Could not reach FortiGate at `<address>:<port>` — `<reason>`**, where the reason
is a timeout, a refused connection, no route, a TLS certificate rejection, or a
reply that was not JSON. On a FortiManager integration in **Directly to
FortiGate** mode the address is not one you typed: it is the device's
management IP as FortiManager reports it on the integration's **Management
Interface**, and the message says so. A device that is up but unreachable at
that address usually means the interface resolves to an IP Polaris cannot
route to, the gate's HTTPS admin port is not 443, or HTTPS admin access is off
on that interface. Try the same query in **FortiManager (JSON-RPC)** mode to
confirm the device itself answers.
