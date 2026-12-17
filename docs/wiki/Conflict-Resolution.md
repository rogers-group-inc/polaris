# Conflict resolution

A **conflict** is something discovery found that it refuses to resolve on its
own. It queues for a human.

The design rule underneath all of them: **discovery values differing from an
existing manual record create a conflict rather than overwriting**
([rule 7](Business-Rules#rule-7)). An automatic merge that silently loses an
operator's decision is worse than a queue nobody has cleared.

Reached from the **Alerts** button on the **Events** page (its **Conflicts**
views; it opens on pending conflicts whenever there are any) and the **Conflict
Queue** dashboard widget. Everyone who can see the queue sees every flavour.

A selector beside the status choice switches between **All conflicts** and
**My conflicts** — only the conflicts naming a device that carries one of your
tags ([rule 141](Business-Rules#rule-141)). Your choice is kept on your
account, in every browser, and the conflict count follows it: with **My
conflicts**, the Alerts badge, the red dot beside **Events** in the sidebar and
the Conflict Queue widget count only your conflicts. It narrows what you see,
never what you may resolve.

**Opening the panel, or its Refresh, checks the conflicts again.** The
duplicate-IP, duplicate-reservation and serial checks otherwise run every 10
to 30 minutes. After you fix a cause (re-address a device, release a binding,
take a device off a gate's roster), Refresh closes the card as auto-resolved
straight away. Conflicts that discovery raised from a disagreeing value wait for
the next discovery run.

On every card, **click an IP address to copy it**. **Click an asset's name** to
open the asset over the panel, or **right-click it** for the same menu its row
has on the Assets list (Open, Edit, remote access, quarantine, Delete — each
shown only where your role and the device allow it).

| Gate | |
|---|---|
| `discoveryConflicts:read` | see the queue |
| `discoveryConflicts:read` | see the conflicts — including the duplicate-reservation cards, which Reservations Read-Write resolves (below) |
| `discoveryConflicts:write` | accept / reject / adopt / dismiss — at Read-Write only a conflict with a member you added or that carries one of your tags ([rule 141](Business-Rules#rule-141)); Full Read-Write any |
| **plus `assets:write`** | **chained**, for the duplicate-IP verbs that change an asset's address (*Apply* a new address, *Clear*), and for accepting a **decommissioned agent** check-in, which reactivates the asset |
| **plus `assetMerge:write`** | **chained**, for the duplicate-IP and duplicate-serial merge verbs and a chassis swap's *merge the old asset* — they delete a record |
| **`reservations:write`** (not `discoveryConflicts:write`) | *Keep* and *Release* / *Revoke lease* on a duplicate-reservation card — a reservations task. Below Full read-write at least one binding must be yours or on a network / device carrying your tag; then every binding in the conflict may be released, on any FortiGate |

---

## The flavours

| Flavour | Entity | Raised when |
|---|---|---|
| **Field conflict** | reservation | a discovered value differs from a **manual** reservation, or a VIP row could take a value a DHCP entry for the same address carries |
| **Hostname collision** | asset | a device found by Entra ID / Intune, Active Directory, vCenter, Azure Arc, Unraid, TrueNAS or Proxmox VE has the same hostname as an existing asset |
| **`duplicate-ip`** | asset | two network-present devices claim one address |
| **IP override** | asset | discovery disagrees with an operator's IP pin |
| **Decommissioned agent** | asset | the Polaris Agent on a **decommissioned** asset checks in again |
| **`serial-two-controllers`** | asset | one managed FortiSwitch/FortiAP is on **two FortiGates'** rosters |
| **`duplicate-serial`** | asset | two asset records carry the **same serial number** — usually merged automatically, see below |
| **`duplicate-reservation`** | asset | one device holds **two or more DHCP reservations, or a reservation and a lease** |
| **`chassis-replaced`** | subnet | a network's serving FortiGate answers with a different chassis serial |
| **Address in use** | reservation | a load balancer's virtual server wants an address another reservation holds |

---

## Field conflicts on reservations

Two shapes. The fields compared are hostname, owner and
project reference.

**A manual reservation.** Discovery finds a DHCP entry, VIP, FortiGate
interface, FortiSwitch or FortiAP on an address an operator reserved by hand,
and its hostname, owner or project reference differs. (A FortiSwitch or FortiAP
on the address *you reserved for it* is not a conflict.) Values that read the
same are not a difference: leading, trailing, doubled or invisible spaces are
ignored, and a hostname is compared without regard to case. A card raised
before this rule closes on the next discovery run or restart.

| Verb | Does |
|---|---|
| **Accept** | writes the discovered values over the fields that differ and takes the discovered source type — the row stops being `manual` |
| **Reject** | keeps your values unchanged |

**A VIP and a DHCP entry on one address** (neither side manual). Accept is a
**merge that only fills blanks**: the VIP row keeps every value it already has,
takes the other side's value for any field it left empty, and stays a VIP. Such
a card is only raised when the VIP row actually has a blank to fill.

A card whose fields have since come back into agreement — you edited the
reservation, or the device changed — closes itself on the next discovery run.
A reservation Polaris itself pushed to the gate never raises one: the device is
only echoing back what Polaris wrote.

---

## Hostname collisions

A device found by Entra ID / Intune, Active Directory, vCenter, Azure Arc,
Unraid, TrueNAS or Proxmox VE whose hostname matches an existing asset raises a conflict
rather than merging. Names also match when one side is the 15-character NetBIOS
truncation of the other; on Accept the longer name wins. The card snapshots
both sides — what was proposed, and what the existing asset looked like when
the conflict was raised — and **◀ / ▶** between the columns pick the winning
value per field (the defaults are the plain-Accept behaviour).

A matching name is not raised when the two records contradict each other: both
carry serial numbers and they differ, or one is a switch, router, firewall or
access point and the other is a computer, server, printer, virtual-machine host
or container. The device gets its own asset instead, and any card already
pending for such a pair is rejected by the system on the next discovery run
([rule 91(a)](Business-Rules#rule-91)).

A card whose device has since been linked to the card's own asset — an earlier
card for the same device was accepted, a serial number tied them together, or
the two were merged — has nothing left to decide. It is closed as accepted by
the system at the start of that integration's next discovery run, with an Event
on the asset saying so ([rule 198(a)](Business-Rules#rule-198)). The card's
header and right-hand column name the integration that raised it (Entra ID,
Active Directory, vCenter, Azure Arc, Unraid, TrueNAS SCALE, Proxmox VE or
Generic API).

| Card | Means | **Apply merge** | **Reject (keep separate)** |
|---|---|---|---|
| *Hostname collision* | the existing asset has no link to this source | the existing asset becomes this device's record | a separate asset is created for the device |
| *Duplicate registration* | another record from the **same** source, under a different ID, has this name — a re-enrolment, re-image or re-join | merged into the existing record, which takes the new ID; the old ID is kept as a `prev-…` tag | kept as separate assets |
| *Duplicate assets* | the device **already has** its own asset, and another asset shares its name | the device's duplicate is absorbed and removed | both assets stand; nothing is created or deleted |

Assets **pinned** with a hostname override are excluded from the automatic
duplicate-hostname merge entirely.

---

## Duplicate IP — the long one

`Asset.ipAddress` carries **no uniqueness constraint**, deliberately: two rows
holding one address is a state discovery has to be able to **represent** in order
to report it. (Contrast the IPAM side, where a per-network unique index makes a
duplicate reservation impossible.)

So duplicates are found by a **sweep every 10 minutes** and reported
([rule 40](Business-Rules#rule-40)). The seeded "IP conflict detected"
automation alerts on it.

The decisions below shape what gets reported — rule 40's lettered clauses (the
tenth, (j), is the *Clear* verb under (e)).

### (a) Only network-present assets count

Status must not be one of the four unmonitorable ones — so `active` and
`maintenance` only. A shelved, disabled or decommissioned row is not on the
wire.

### (b) A stale record is not a duplicate

DHCP reuses addresses constantly, and an asset keeps the last address a writer
staged until another write moves it. So a departed device's row sits on an
address its successor legitimately holds — and **reporting those would bury the
real ones**.

A claimant counts only while its claim is **current**:

| Claim | Expires? |
|---|---|
| operator-owned — an IP override, or a manual IP source | **never** |
| discovered | must have been **re-asserted within 7 days** |

Freshness is measured on the per-`(asset, ip)` history row, which is bumped on
**every** write staging an IP — so it tracks **cadence, not change**. That is
preferred over the asset's own presence on purpose: a device that is up but whose
recorded address nobody has re-asserted in months is a **stale record**.

### (c) It takes two devices, not two rows

Claimants sharing one non-null MAC are **one device recorded twice** — which is
a merge's problem, not an address conflict. A null MAC proves nothing, so each
such row counts as its own device.

### (d) One pending row per address, never per pair

A three-way collision is **one card** carrying every claimant, not three cards.

### (e) Accept is refused — there are two verbs instead

There is nothing to adopt, so the card offers the verb matching the real cause:

| Cause | Verb |
|---|---|
| **Two devices** | **Reassign IP** — type a new address on **one** claimant's row and click *Apply*. Written with the asset form's own pin semantics, and it **refuses an address another network-present asset already holds**, which would move the duplicate rather than resolve it |
| **Two devices, one offline** | **Clear** — blank that claimant's address when you don't know where it will turn up. The next discovery run that reports it on a **different** address fills the blank in. Its old address is held off while the other device still has it, so a stale lease can't put it back; once nothing else holds the old address it may return. Typing an address on the asset form ends the hold |
| **One device recorded twice** | **Merge into this** on the row to keep absorbs the others, or **Review & merge** compares two records field by field first. It runs the same engine the asset page's Merge modal uses, so provenance, MACs, IP history, dependency edges and monitoring carry identically |

Merge accepts **no field winners** — blank-fill is what every automatic absorb
does, and per-field control lives on the asset's Sources tab.

**Reject means dismiss**, and the rejected row is the dedup marker: the **same
claimant set** never re-raises, while a **changed** one does.

### (f) A duplicate that resolves itself closes itself

Auto-resolved as rejected by the system. Nothing may leave a resolved collision
sitting in the queue.

One common case resolves without anyone clicking. A device Polaris polls, such as a switch,
reports its port MACs, and the gate sees one of those ports as a DHCP client or a detected
device. Polaris used to record that port as a separate "other" asset on the device's address,
which raised a card. Discovery now recognises the port as the device's own, and the 30-minute
duplicate clean-up merges any port asset already created into the device
([rule 213](Business-Rules#rule-213)). The card then closes itself.

### (g) One claimant has to be equipment somebody addressed on purpose

Eligible types: **switch · access point · firewall · server** (the last covering
vCenter VMs, which are typed `server`).

Two endpoints trading a pool address is DHCP working, not a fault. **An endpoint
sitting on an access point's address is an outage.** So **one** qualifying member
raises the group, and every other claimant still rides the card — the endpoint is
usually what took the address, and moving the endpoint is usually the fix.

Eligibility is tested on the **current** claims, so a departed switch's leftover
record cannot license a conflict between two live laptops.

It is a constant, not a setting — a claim about which equipment has deliberate
addressing, not a per-install preference. `hypervisor` and `router` are
deliberately outside it pending a decision.

### (h) Or the address was assigned on purpose, and the claimants came from
different integrations

A second, independent way past (g). **(g) asks whether the *device* has
deliberate addressing; this asks whether the *address* does.** Both halves are
required:

**Disjoint sources** — two claimants whose source-kind sets share **nothing**.
A shared kind means one integration reported both rows, which is that
integration's identity resolution to fix. A claimant with **no** source rows
abstains rather than qualifying: unknown provenance is not evidence that two
integrations disagree.

**A deliberate address** — an active reservation on the containing network that
is a VIP, a `dhcpBinding = "reservation"`, or a source type in
`manual` / `dhcp_reservation` / `interface_ip` / `vip`.

> **All three columns are read, because [rule 23](Business-Rules#rule-23) makes
> them three separate facts.** Discovery stamps VIP information on a row still
> labelled `dhcp_lease`, and the DHCP-binding phase writes the binding without
> ever flipping the source type — so the source type alone is wrong in *both*
> directions.

A plain `dhcp_lease` is deliberately **not** deliberate: on a leased address two
genuinely different devices may hold it days apart inside the 7-day window.

What (h) reports is overwhelmingly **one device recorded twice**, so the card
leads with the merge rather than with renumbering. The card records which clause
admitted it.

### (i) Or an operator typed the address

The third way a pair qualifies. (g) asks whether the *device* has deliberate
addressing and (h) whether the *address* does; this asks whether a **person**
did the addressing. An IP you typed into the asset form — or pinned — is an
address somebody chose, exactly as a reservation is, so two workstations one of
which was hand-addressed is a conflict even though neither device's type would
qualify it on its own. The card says so in those terms.

It still takes two devices (a shared MAC is one device recorded twice — merge
it) and a *current* counterpart (a departed device's leftover record is not a
collision with the one you just addressed).

### Checked when you save, not just every ten minutes

Creating an asset with an IP, or changing an asset's IP in the edit form, checks
that address **before** the write. If another network-present asset already
records it, a dialog names the holder — type, status, when the address was last
confirmed, whether it is pinned — and offers:

- **Save & submit for conflict review** — the save lands and the Duplicate IP
  card is raised immediately, with the `conflict.detected` event your
  automations already alert on. This is the choice for everyone.
- **Save & review merge with …** — shown only when you hold Assets **full
  read-write** and there is exactly one current holder. It saves, then opens the
  merge review between your record and the holder — the answer when the
  "collision" is one device recorded twice. With several holders, merge from the
  conflict card instead.
- **Cancel** — nothing is written.

A record whose claim is **stale** is listed but does not count as a collision;
saving over it raises nothing. If the check itself fails (a network blip), the
save proceeds — the ten-minute sweep is the backstop, and a pre-flight that could
block a save would be worse than none.

Changing an asset **off** a contested address closes that card on the same save
rather than on the next sweep. Merging two assets re-checks the survivor's
address the same way.

CSV and PDF imports do not trigger this: the CSV import writes no address, and
PDF-imported assets are created in `storage`, which (a) excludes.

---

## IP override conflicts

An operator pins an asset's IP; discovery then stages a **different** one.

The pin is re-asserted, and **one** pending conflict is raised per asset.
The asset's name on the card links to the asset, so you can check its sources
and IP history before you decide.

| Verb | Does |
|---|---|
| **Accept** | adopts the discovered IP and **releases the pin** |
| **Reject** | keeps the pin, and suppresses re-raise **for that same IP** |

Note the self-disabling case that is *not* a conflict: a discovery write staging
the **same** IP as the pin **releases** the pin in that write, audited. The pin
did its job.

**An asset whose IP an operator cleared** raises the same card. The card shows
the pinned side as *no address (cleared)*, and any address discovery reports
raises it. **Accept** gives the asset the discovered address; **Reject** keeps
it with no address. A blank pin never releases itself; only an operator ends
it.

---

## Decommissioned agent checked in

Decommissioning a host that runs the Polaris Agent archives the SSH host key
and TLS certificate Polaris pinned for it, so its address can go to another
machine without that machine being refused
([business rule 123](Business-Rules#rule-123); see
[Assets](Assets#two-columns-worth-explaining)). If the agent on that host then
**authenticates again**, the host evidently is not gone, and Polaris asks rather
than guessing: it raises **one** pending conflict on the asset. Later check-ins
refresh the card — the address it called from, when, the agent version — rather
than adding more. The agent keeps working meanwhile; nothing is refused.

The card is badged **Decommissioned Agent** and lists the archived pins.

| Verb | Does |
|---|---|
| **Reactivate & reinstate thumbprint** (Accept) | sets the asset back to `active` and puts the archived SSH host key / TLS certificate back. Monitoring stays **off** — turn it on when you are ready. A pin that another machine has since been given on the same address is left alone and named in the event |
| **Reject** | keeps the asset `decommissioned` and the pins archived. The agent goes on reporting until you uninstall it from the asset's Agent card |

Accepting changes the asset's state, so it needs **`assets:write`** as well as
`discoveryConflicts:write` — without it the button is disabled. Setting the
asset back to an active state from the edit form does the same thing and closes
the card for you.

---

## Two FortiGates claim one device

A FortiSwitch or FortiAP is discovered through the FortiGate that manages it,
and that gate becomes the device's owner: its parent for
[dependency suppression](Dependency-Suppression), its placement on the
[Device Map](Device-Map), the source of its region tags, and the gate a
description sync writes to.

When **two** gates carry the same device on their managed roster, whichever
integration runs discovery last owns the record — and the other one takes it
back on its next run. This card is Polaris telling you it is happening.

The card lists each claiming gate with **when it last reported the device**,
which is the column that tells the two causes apart:

| What you are looking at | What it means |
|---|---|
| Both gates reporting recently | the device was moved and the **old gate still has it configured**, or two integrations cover the same equipment |
| One gate's "last confirmed" going stale | the move is settling; the card will close itself |

**Polaris changes nothing on the FortiGates, and does not pick a winner.**
Remove the device from the roster of the gate that no longer owns it, and once that gate stops reporting it for **two days** the conflict closes
itself as auto-resolved. **Acknowledge** dismisses the card and changes nothing; the
same pair of gates will not raise it again, but a different pair will.

An HA cluster is one gate, not two — the cluster's members are recognised as the
same FortiGate and never raise this card between themselves.

---

## Two records, one serial number

Two assets carry the same serial. Nearly always one device recorded twice:
two integrations found it and nothing cross-linked the records, or a record
outlived a re-enrolment.

**Polaris usually merges these for you.** Because a shared real serial leaves
no room for doubt — it is one device — a background pass absorbs these groups
automatically, every 30 minutes — the same merge the card's buttons perform, so both
records' sources and any agent enrolment are kept — into whichever record has the stronger
provenance. So you will rarely see this card, and one that *does* appear is a
group the automatic pass declined: a serial shared by more assets than any one
device could have, or a merge that failed. The verbs below are for those.

| Verb | Does |
|---|---|
| **Merge into this** | keeps the row you clicked, absorbs and **deletes** the others |
| **Review & merge** | opens the full [comparison](Conflict-Resolution#merging-assets-by-hand) first; the card closes as soon as that merge completes |
| **Reject** | they really are different units; the same set will not re-raise |

Merging needs **full read-write on Assets** — it deletes a record.

Polaris ignores serials that identify nothing rather than reporting them: the
placeholders some hardware ships (`To Be Filled By O.E.M.`, `Default string`,
`System Serial Number`, `Not Specified` — in any capitalisation, spacing or
punctuation — and any serial that is one character repeated), anything under
four characters, and any serial shared by **more than three** assets — past that count the serial is the problem, not the assets.

Both serial conflicts are swept every 30 minutes and are covered by business
rule [83](Business-Rules#rule-83).

---

## Address in use

A table widget that reserves its rows' addresses
([rule 218](Business-Rules#rule-218)) wanted an address that another reservation
holds. The card shows the address, its network, what holds it now and the virtual
server that wants it.

- **Held by a manual reservation, a DHCP reservation or a DHCP lease:** **Accept**
  releases that reservation (and removes it from the FortiGate when it was pushed
  there), then reserves the address for the virtual server. **Reject** keeps the
  reservation, and the card is not raised again for it.
- **Held by another device's own address** (an interface, a managed switch or AP,
  a FortiGate, another IPAM): one of the two devices is configured wrongly, and
  discovery would write the address back, so the card only explains. **Dismiss**
  it once the device is fixed, or to stop seeing it.

A card closes by itself when the virtual server stops using the address.

## Two DHCP reservations on one device

A DHCP reservation says which address a device gets, so two on one device
usually means one was left behind: the device was re-addressed and the old
entry stayed on the FortiGate, or it moved sites and the old site's
reservation still holds an address. Polaris checks every 10 minutes and raises
one **Duplicate reservations** card per device.

A reservation counts when it is on a FortiGate: learned from the gate, or made
in Polaris and confirmed pushed. A lease the device holds counts too, but only
beside a reservation: the card needs two or more of these with at least one
reservation, so a device holding two leases (a wired and a Wi-Fi card) is never
reported. A Polaris reservation that was never pushed does not count. Each
belongs to the device through any of the device's MAC addresses, so a wired
and a Wi-Fi reservation on one laptop are two. Decommissioned and disabled devices, FortiGates, FortiSwitches and
FortiAPs are never reported, and neither is a MAC two assets both list.

The card lists each one: its address (click it to copy; the device's primary address carries the
same **★ Primary** pill as the asset's address list, under it), network (click it to open the network), FortiGate (click it to open
the gate, right-click for its menu), MAC (click it to copy), its kind (a reservation from the gate, one
pushed by Polaris, or a lease), and when it was created.

| Verb | Does |
|---|---|
| **Keep** | keeps the row you clicked and **releases** every other one, exactly as *Release* in the network's IP table does: a reservation is deleted from its FortiGate, and a lease revoked, when DHCP Push is on for that integration, and the device stops being linked to the address ([rule 102](Business-Rules#rule-102)). *Keep* on a lease keeps the lease and removes the reservations |
| **Release** / **Revoke lease** | removes just that reservation or lease the same way and keeps the others; the card closes once what is left is no longer a conflict |
| **Reject** | every reservation is deliberate; the same set will not re-raise, a changed one will |

There is no Accept. *Keep* and *Release* need read-write on Reservations as
well as on conflicts. Below Full read-write you can only release reservations you
created, and Polaris checks every one before releasing any. If a release fails,
the card stays open and the event log says which one. The card closes itself
when what the device holds is no longer a conflict. Business rule
[139](Business-Rules#rule-139).

---

## Chassis replaced

A network records the **serial** of the gate serving it. When the gate answers
with a serial that is neither the stored one nor any member of its cluster, the
physical FortiGate was swapped ([rule 41](Business-Rules#rule-41)). Without
the serial, a same-name RMA swap would match by CIDR and by roster, and the new
chassis would silently inherit **every reservation row of the old one** —
marked synced, with dead device-side pointers.

The conflict is **additive and destroys nothing**:

- the old chassis's network **and its reservations are copied to the archive**;
- nothing is released, re-pushed or deleted;
- the stored serial is **deliberately not re-pointed while the conflict is
  pending** — the pending row *is* the unresolved state. Accepting moves it.

Dedup is keyed on the **(old, new) serial pair**, so a rejected row suppresses
exactly that transition while a second swap raises anew.

### One swap, one card

A gate serves many networks, so one swap raises one conflict per network. They
are shown as **one card per swap** — the old and new serial once, every network
listed underneath with its own **Review reservations**, and the decision once:

- **Adopt for all N networks** — every network takes the new chassis.
- **Merge the old gate's asset into the new one** (ticked by default; needs
  Assets full read-write) — the new gate's record keeps the old one's notes,
  location, monitoring settings and dependent devices. The old box's serial
  source and MAC addresses are dropped, since they belong to hardware that is
  gone. Monitoring history is not carried.
- **Dismiss all** — each network keeps its own dismissal.

The nav badge counts the swap once. A swap with a single network keeps the
single-network card, whose verbs are **Adopt new chassis**, **Review
reservations** and **Dismiss**.

**Review reservations** lists every address either gate reports for that
network — *Missing on the new gate*, *New gate only*, *Differs* or *Matches* —
with the old gate's reservations ticked where the new gate lacks or disagrees
with them. **Copy selected to the new gate** writes the ticked ones onto the
live network; they are queued for push when DHCP push is enabled. VIPs and
interface addresses cannot be copied, because the new gate's own configuration
states those.

You do not need to decommission the old gate yourself: when FortiManager (or
the standalone FortiGate) lists the same name with a different serial, discovery
retires the old gate's asset. It does **not** take the old gate's switches and
APs with it — after a same-name swap they belong to the new gate.

### Why the comparison is careful

| Case | Handling |
|---|---|
| **null** stored serial | *unknown* — **learns** on first sight. Nothing is backfilled; every row converges on its own |
| **unreadable** serial this run | *unknown* — applies **no constraint**, never "different". One failed read must not declare the fleet replaced |
| **HA cluster** | compared against a **set**: the reporting gate plus every cluster member. FMG flips the top-level serial to whichever member is active, so a single-value comparison would report a replacement on **every failover** |
| a chassis re-registered under another FMG device entry | genuinely a replacement **for this network** — the comparison is per device, not fleet-wide |

### If you see this about a box nobody swapped

You almost certainly have **address space that is the same at every site** — a
management VLAN, an out-of-band range, an appliance's fixed subnet. Each site's
gate answers with its own serial, so the one shared row reads "replaced" on every
run, with a fresh pair each time so dedup never catches it.

The fix is a [network exclusion](IPAM#exclusions), not a rejection.

---

## Merging assets by hand

The **Sources** tab's merge modal, or **Merge** in the Assets selection's menu
(right-click one of exactly two selected rows) — or, from the asset form's duplicate-address dialog, *Save & review
merge*.

**Merging requires Assets full read-write.** A merge edits one record and
deletes another, so it takes the same level as deploying the agent, on every
path: the modal, the Duplicate IP and Duplicate Serial cards' *Merge into this* and
*Review & merge* buttons, and the API. Reassigning an address from the card needs only Assets
write — it deletes nothing.

Per-field winners are pre-selected from the
[Sources priority order](Assets#sources), with the winning column badged
*higher-ranked source* and one line naming which two sources decided it — so an
operator who disagrees with the defaults is pointed at that list rather than
re-picking every row.

Two rules **outrank** the order:

- **An empty value never overwrites a filled one**, in either direction.
- **For Type, the `other` catch-all counts as empty.** A specific type on either
  side wins, and **no merge path** — operator merge, conflict accept, or the
  automatic duplicate-hostname absorb — writes `other` over a real type.

The **survivor** radio is unaffected by all of that: it follows the longer
polling history.

---

## A rejected conflict is a decision

Rejecting is not "dismiss and forget" — the rejected row is what stops the same
finding re-raising forever. That is why the dedup keys are so specific:

| Flavour | Re-raises when |
|---|---|
| duplicate IP | the **claimant set** changes |
| duplicate serial | the **set of records** changes |
| two FortiGates claim one device | a **different pair of gates** claims it |
| chassis replaced | a **different (old, new) serial pair** appears |
| IP override | a **different** discovered IP is staged |
| decommissioned agent | the asset is **decommissioned again** (a new archive) and its agent checks in |
| field conflict from a DHCP entry or VIP | not for **30 days** after either Accept or Reject on that reservation |
| field conflict from an interface, FortiSwitch or FortiAP | after a Reject, the next discovery run — if the values still differ |

The last row is the one exception: rejecting a device's claim on an address you
reserved by hand does not stop it re-raising. To end it for good, accept it,
or change the reservation so it agrees.

So reject deliberately, and re-open the queue after a real change.
