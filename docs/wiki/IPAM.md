# IPAM — blocks, networks, addresses and reservations

The address registry, labelled **IP Management** in the sidebar and page header. Two tabs — **IP Blocks** and **Networks** — plus the
address panel you reach by opening a network.

![The IPAM page's Networks tab: each network's CIDR, parent block, purpose, VLAN, status, tags, reservation count and utilization bar.](https://raw.githubusercontent.com/rogers-group-inc/polaris/main/docs/img/screenshots/desktop-noon-ipam.png)

| Gate | Grants |
|---|---|
| `ipBlocks:read` / `subnets:read` | see the page |
| `ipBlocks:write` | add, edit and delete blocks |
| `subnets:write` | create, edit and move networks **you created or that carry one of your tags** |
| `subnets:fullwrite` | edit any network, plus archive and exclusions |
| `reservations:write` / `:fullwrite` | the same split on reservations |

`subnets` and `reservations` are **tag-scoped**: at `write` you reach rows you
created plus rows carrying one of your tags (a reservation also counts its
network's or device's tags). `contacts` and `credentials` are owner-only: at
`write` you reach only rows you created. A discovered row has no owner, and no
tags unless someone tags it, so only `fullwrite` is sure to reach it. That is deliberate, and it is why archiving a network is
`fullwrite`: retiring a site's address space is not an own-rows action.

---

## IP Blocks

A block is the outermost container — a CIDR you own.

**Columns:** favourite · Name · CIDR · Version (IPv4 / IPv6) · Description ·
Tags · Networks (count) · **Utilization** · Created.

**Utilization** is how much of the block's address space is already carved
into networks — a /22 holding two /24s is 50%. Sort on it to see which blocks
are nearly full. The bar uses the same colour bands as the Networks tab; a
block with any network in it never reads 0% (it shows **<1%**). The PDF and
CSV exports carry the same figure.

**+ Add Block** takes a name, CIDR, version, description and tags.

A block's name opens a menu; **Open** shows the networks inside it in a
slide-over. Click a network's name there to open that network's address table
over it. Both panels open from
any page — a search result for a block or a network opens them in place.

Both panels carry a **Share** button in the header that copies a link to
the block or network for another Polaris user. A shared network opens on a
phone in the [mobile app](Mobile-and-Dash). A shared block always opens the
desktop page, because the mobile app has no block view. See
[Sharing a device](Assets#sharing-a-device).

**Deleting a block is refused with a 409 while it still contains any network**
([rule 4](Business-Rules#rule-4)) — deprecated and empty networks count too.
Move the networks to another block ([Moving a network](#moving-a-network-to-another-block)),
archive or delete them first.

The same utilisation figure is what the Block Utilization dashboard widget
ranks on. **Deprecated networks are excluded** from it — an archived network
frees its space as far as this column is concerned.

---

## Networks

A network is a CIDR inside a block. This is the row that says a broadcast
domain exists.

**Columns:** favourite · Name · Network · Block · Purpose · VLAN · Status ·
Tags · **Sources** · Integration · Creator · **Reservations** · **Utilization**.

**Status** is `available`, `reserved` or `deprecated`.

**A network's tags reach the switches that carry it.** When a FortiGate
network (one discovered through FortiManager or a FortiGate integration, so it
knows its gate and its VLAN) carries a tag, every FortiSwitch behind that gate
gets the tag on each port that carries the VLAN, and the switch itself gets it
too. Only switches managed through the interface the VLAN sits on count, so
a gate with VLAN 30 on two FortiLinks keeps the two networks apart; a network
learns that interface on its next discovery run. A port carries the VLAN when
it's the port's native VLAN or one of its tagged VLANs. A trunk set to allow all VLANs (a FortiLink uplink) never
inherits, or it would pick up every network's tags. Any tag works, Priority
tags included, so a port on a **Priority Critical** network and a **Priority
Warning** one carries both, and a [Priority-severity
automation](Automation-Triggers#severity-from-the-priority-tag) alerts at
Critical. The `region:` and `azure:` tags and the `dhcp-discovered` /
integration markers stay on the network. A network learned from a DHCP server,
vCenter, a Generic API feed or typed by hand has no gate, so its tags stay on
the network. Take a tag off the network (or delete or deprecate the network)
and it comes off the switches and ports again. A copy you added by hand is
never removed. See [rule 137](Business-Rules#rule-137).

**Reservations** counts the addresses the network is holding right now —
reservations that are active and sit on an address. Released and expired
reservations are kept as history and are *not* counted, so on a busy
DHCP-discovered network this number is smaller than the number of rows the
address list has ever had. (Deleting a network still removes that history, and
the delete confirmation names the full row count it will take with it.)

A network holding active reservations cannot be deleted — the firewall's own
interface IP excepted — until they are released. A user whose role has **Full Read-Write on both
Users and Roles** instead sees
a second warning and can delete it anyway; see [rule 4](Business-Rules#rule-4).

**Utilization** is that count over the addresses the CIDR can hand out — a /24
has 254, network and broadcast excluded. It draws as a bar so a page of
networks reads as a shape: blue up to 50%, amber above it, red above 75%, the
same bands as the *Block utilization* dashboard widget. Click the column
heading to sort, and the networks about to run out come to the top. Hover a bar
for the exact figure ("200 of 254 usable addresses reserved (78.7%)"). A
network with something in it but under half a percent reads `<1%`, never `0%`.
IPv6 networks show an em dash — a /64 is not a thing anyone fills.

Both columns are in the PDF and CSV exports.

**Sources** is the same column the Assets page carries: `location ||
learnedLocation`, and which source supplies the learned half follows a fixed
order ([rule 22](Business-Rules#rule-22)). The order feeds the projection, not
just the rendering — the column's own filter, its sort, "behind FortiGate X"
criteria and Device Map narrowing all read it.

### The three rules that bind every network write

1. **Contained** — a network must sit inside its parent block.
2. **No overlap** — two networks may not overlap inside one block. Backed by a
   unique index on `(blockId, cidr)`.
3. **Normalised** — host bits are zeroed on write. `10.1.1.5/24` stores as
   `10.1.1.0/24`.

Overlap checking is check-then-insert, so every path that creates a network
takes a **per-block advisory lock** while it does so
([rule 20a](Business-Rules#rule-20)). This is why manual create, auto-allocate,
bulk allocate and discovery's own create all go through one function — and it
is why two operators adding a network to the same block at the same moment
cannot both win.

### Creating networks

| Button | Does |
|---|---|
| **+ Add Network** | type the CIDR yourself |
| **Auto-Allocate Next** | ask for "the next free /N in this block" and get it |
| **Exclusions** | manage the excluded-CIDR registry |
| **Import** | create many networks at once from a CSV or Excel file — with their IP assignments, if you list them |

**+ Add Network never asks for a block.** The network is placed in the **most
specific** block whose range contains its CIDR — with a `10.0.0.0/8` block and
a `10.90.0.0/16` block, `10.90.4.0/24` lands in the /16 and `10.91.0.0/24` in
the /8. The dialog's **Block** field shows the choice as you type and cannot be
edited; if no block contains the CIDR it says so, and saving is refused until a
covering block exists. The same holds for **Add Network** in a block's panel: a
CIDR that falls inside a narrower block nested in that one lands in the
narrower block. To put a network somewhere else afterwards, use
[Move to block](#moving-a-network-to-another-block).

Auto-allocation is **IPv4 only**. An allocator treats an
[excluded range](#exclusions) as *taken space*, not as a refusal — asking for
"any free /24" steps over an exclusion rather than 409-ing on it.

Bulk allocation packs into an **anchor** (default /24 when not stated) and is
all-or-nothing in one transaction. A single `subnet.bulk-allocated` audit Event
is written after the transaction commits, not one per network.

Integrations create networks too: FortiManager and FortiGate DHCP scopes,
Windows DHCP scopes, and the network queries of a
[Generic API](Integration-Generic-API#network-tab) integration. They follow the
same rules: a network lands only inside an existing block, never over an
overlapping, excluded or retired one. A Generic API integration never takes over
a network another integration discovered, and never writes addresses into one.

### Importing networks from a file

**Import → From CSV or Excel file** on the Networks tab reads a `.csv` or
`.xlsx` (one sheet, up to 8 MB) and creates the networks it lists. The same
file can also list each network's **IP assignments**: they become ordinary
manual reservations in that network. **Import → Download template** gives an
example file.

The file is one flat table, so it stays easy to edit in a spreadsheet. Each row
names a network in the **Network** column (a CIDR such as `10.20.30.0/24`), and
may also name one address in it:

| Column | Meaning |
|---|---|
| **Network** | the network's CIDR — required on every network row |
| Name, VLAN, Description | the network's details. Name defaults to the CIDR |
| Tags | the network's tags, separated by `;` |
| **IP Address**, **Hostname** | one IP assignment. Hostname is required with an address |
| MAC Address, Owner, Project, Notes | that assignment's details |

Rows that share a Network are one network, so list a network once and put its
addresses on the rows under it. A row with an address and a blank Network goes
to the narrowest network in the file that contains the address. Columns are
matched by their header (`CIDR` and `Subnet` work for Network, `IP` for IP
Address, and so on); other columns are ignored and named in the preview.

```
Network,Name,VLAN,Description,Tags,IP Address,Hostname,MAC Address,Owner,Notes
10.20.30.0/24,Bay 4 Office,30,Office LAN,site:bay4,,,,,
10.20.30.0/24,,,,,10.20.30.10,printer-01,00:11:22:33:44:55,jdoe,Front desk
10.20.30.0/24,,,,,10.20.30.11,badge-reader-01,,,
```

Nothing is created until you click **Import**. First you see a **preview**
that marks each network **New**, **Exists** or **Not imported** and lists every
problem by its row number. Rows with problems are skipped and the rest are
imported. The preview applies the same rules as **+ Add Network** and a manual
reservation:

- a new network lands in the most specific block that contains it. A network
  that no block contains, that overlaps a network already in its block (or an
  earlier row of the file), or that falls in an [excluded range](#exclusions)
  is not imported;
- a network that **already exists** is not changed: its name, VLAN,
  description and tags stay as they are. The file's addresses are added to it.
  A deprecated network takes none;
- an address that is not inside its network, is listed twice, or is already
  reserved is skipped. A DHCP lease or other observed address at that IP is
  taken over, the way a manual reservation takes it over;
- in a network discovered from a FortiGate with
  [reservation push](#pushing-reservations-to-the-gate) on, each new assignment
  is also written to the gate as a DHCP reservation, so it needs a MAC address.
  The preview says how many will be pushed.

Importing networks needs **Networks Read-Write**. Importing addresses also
needs **Reservations Read-Write**. Without it the preview says so and offers no
Import button, so remove the IP Address column to import the networks alone.
Tags on new networks need the Tags grant, like any other tag change. One file
holds at most 1,000 networks and 10,000 IP assignments.

If a row fails while importing (for example, someone else took the address
after the preview), the dialog lists it. Everything else stays imported.
Importing the same file again is safe: rows already imported show as existing
or already reserved. Each network and reservation writes its usual audit
Event, and one `subnet.imported` Event records the import as a whole.

### Moving a network to another block

**Move to block** in the row menu re-parents a network onto a different block.
The same permission as Edit applies (`subnets:write` moves networks you
created; `fullwrite` moves any). The network keeps its identity, so its
reservations, conflicts and history move with it, and an integration-managed
network stays managed — discovery finds networks by CIDR, not by block.

The dialog lists only blocks whose range contains the network's CIDR. A block
that already holds an overlapping network is shown greyed out, naming the
network in the way. The move is re-checked on the server under both blocks'
locks: containment and IP version are `400`, an overlap is `409`.

### Archiving a network

**Archive** in the row menu (`subnets:fullwrite`) moves the network and its
reservations to `ArchivedSubnet` / `ArchivedReservation`. This is not the same
as deprecating.

A *deprecated* row still holds the `(blockId, cidr)` unique index while being
invisible to discovery's lookup — so its CIDR is **unrecordable rather than
reusable**: every run skips it with a self-overlap message, and address lookups
drop every lease, DHCP reservation, VIP and interface IP inside it.
Moving the row out is the only thing that frees the index, and it makes the
retired rows locked by construction. See [rule 41](Business-Rules#rule-41).

Archiving is deliberately **exempt** from the active-reservation protection
that guards deletion: that rule guards against destruction, and this preserves.

### Seeing and deleting archived networks

An archived network is a decommissioned network that no longer holds its address
range. Polaris also archives a network by itself when a FortiGate is replaced and
the new one serves the same range.

To see them, set the **Status** column filter on **Networks** to *deprecated*.
Archived networks are listed with the deprecated ones and carry an **archived**
pill; hover it for when and why it was archived. They are left out of the
unfiltered list, because each would sit beside the live network that took over
its range.

An archived network is a record and cannot be edited. Its row menu has:

- **View** — the network as it stood, and every reservation it held.
- **Delete** (`subnets:fullwrite`) — removes the record and its reservations for
  good. Polaris refuses while an unresolved FortiGate-replacement conflict still
  refers to it; resolve the conflict first. See
  [rule 158](Business-Rules#rule-158).

### Exclusions

**Networks → Exclusions.** An exclusion is a CIDR you have declared out of
scope for the networks list. See [rule 42](Business-Rules#rule-42).

It exists because a Polaris network is one row per CIDR, while some address
space is genuinely the *same* at every site — a management VLAN, an
out-of-band range, an appliance's fixed subnet. The first site discovered
claims the row and every other site collides with it; that collision is raised
as a `chassis-replaced` **conflict** about a box nobody swapped, with a fresh
serial pair each run so dedup never catches it.

| Property | Behaviour |
|---|---|
| Scope | **global**, never per block — the CIDR needs excluding precisely because several sites serve it |
| Identity | the **CIDR**, normalised on write and **frozen after create**. The edit form takes name and notes only |
| Containment | **one-directional** — a /16 excludes the /24s inside it, and deliberately *not* a wider discovered CIDR. The most specific match is reported so a refusal names the row to delete |
| Effect on existing rows | **destroys nothing**. Networks already listed that it covers come back as a match count and are left in place |
| Version | IPv4 only, refused at the door |
| Permission | read at `subnets:read`, mutate at `subnets:**fullwrite**` |

Changing an exclusion's range is a delete plus an add. Re-pointing one in place
would un-exclude what you excluded and exclude what you never named, in one
edit.

---

## Addresses and reservations

Open a network to get the **address panel**: every address in the range, what
is on it, and what you can do about it.

The header's **Refresh** button re-reads the network's addresses from
Polaris — a reservation someone else just made, a discovery that finished in
the background. It asks no device anything, so every user who can open the
panel has it.

### Working in the address table

The table works like the Assets list:

- **Sort and filter on every column.** Click a heading to sort. Each text column
  has a filter box. **Status** is a tick-list of the statuses the network
  actually shows (Available, DHCP Lease, VIP / Reserved…). **Lease Expiry** takes
  a From / To date range. **Clear Filters** above the table removes them all.
  Your sort, filters, columns and page size are kept for next time.
- **Pages and columns.** Choose how many rows a page shows (25 to 500) above the
  table; the page buttons are below it. The table scrolls under a fixed header.
  Hover over the table and click the gear at its top-right corner to show, hide
  or reorder columns.
- **Rows.** Click a row to select it. Ctrl-click, Shift-click and drag select
  more. Click an address, or double-click its row, to open it: **Edit** for a
  reservation you can edit, otherwise **Reserve** for a free address, or the
  asset for an interface address. Right-click a row for everything else:
  Reserve, Retry push, Open asset, Copy IP / MAC / hostname, and **Release
  reservation** (or **Revoke lease**).
- **Several rows.** Select them, then right-click one of them: **Release (N)**
  releases every selected reservation you are allowed to release and leaves the
  rest alone. **Copy IP addresses** copies the whole selection.
- **Interface rows.** **Interface** means the address is configured on one of
  a FortiGate's own interfaces. Only FortiGates produce it. A switch, server or
  access point whose address is on its own interface shows how the gate hands
  that address out instead (DHCP reservation, lease, or Active). You cannot
  release an Interface row while its gate still reports it. It goes by itself
  when its FortiGate is decommissioned ([rule 40(l)](Business-Rules#rule-40)).
  If the FortiGate is deleted, or the address is removed from its interface,
  the row turns **Active** and you can release it
  ([rule 40(m)](Business-Rules#rule-40)).

The table holds a whole network up to a /18 (16,384 addresses). A larger
network shows one range at a time, with **Previous range** / **Next range**
buttons; sorting and filters apply to the range on screen.

### Discovering a network on demand

Where the network came from a FortiManager or FortiGate integration, the panel
header carries a **Discover** button. It queries that one gate for this one
network — its DHCP scope (reservations and live leases) and its firewall VIP
table — and reconciles the result, then updates the "Discovered N minutes ago"
line beside it. Manual reservations are not touched.

It is deliberately narrower than a full integration discovery: it does not
revisit assets, decommissions or map regions, which reconcile on the next full
cycle. If the gate answers for DHCP but refuses the firewall VIP table — an API
token scoped away from the firewall config is the usual reason — the DHCP half
still completes and the result says the VIPs were not read. That is never
reported as "there are no VIPs", so nothing already recorded is retired on a
failed read.

### What a reservation means

Three separate facts live on every row, and conflating them is the mistake this
design exists to prevent ([rule 23](Business-Rules#rule-23),
[rule 77](Business-Rules#rule-77)):

- **`sourceType` answers who owns the address.**
- **`dhcpBinding` answers how the gate hands it out** — `null`, `"lease"` or
  `"reservation"`.
- **`vipInfo` answers what the firewall translates for it.**

So a managed FortiAP's address can be `sourceType: fortinap` (a managed device
holds it) with `dhcpBinding: "lease"` (the gate hands it out dynamically). Those
are both true, and they call for different handling. In the same way an address
can carry a VIP *and* be leased to a client — which is why the Status column
reports two facts where two exist.

The Lease Expiry column shows when a lease-backed FortiAP or FortiSwitch
address's lease runs out, as of the last discovery. It is a display only:
Polaris never expires or releases a managed device's row on that clock. The
date moves forward each time the device renews, and it clears once the gate
holds a real reservation for the address.

### Which rows Polaris may overwrite

Only one **active** reservation may exist per address per network. Creating one
on an address that already shows something is either refused or a takeover,
depending on what is there:

| Existing row | Creating over it |
|---|---|
| `dhcp_lease` | **takeover** — the lease is observed presence, not a claim |
| `observed` | takeover — an IPv6 address the gate only saw in use ([rule 125](Business-Rules#rule-125)) |
| `dns_resolved` | takeover — it defers to everything |
| `fortiswitch` / `fortinap` **with `dhcpBinding: "lease"`** | takeover |
| `vip` | **takeover** — the VIP is kept, see below ([rule 77](Business-Rules#rule-77)) |
| `manual`, `dhcp_reservation`, `interface_ip`, `external` | **409** — authoritative |
| infra rows not backed by a lease | 409 |

A takeover is a plain **create** gated on your `reservations:write`, not a
release of someone else's row. On a push-enabled network the gate's lease is
expired for you as part of it; on a read-only network it is a pure database
release.

### `dns_resolved` reservations

Polaris auto-creates a reservation for any asset whose primary IP falls inside
a known, non-deprecated network with no active reservation on that address
([rule 11](Business-Rules#rule-11)). It carries the asset's hostname and MAC
where available.

These rows are deliberately meek: IPv4 only, **never pushed to a FortiGate**,
and they **never raise a conflict** — they defer silently to anything
authoritative.

### Virtual server reservations

A load balancer's virtual servers have their own addresses. When the table widget
that lists them has **Reserve each row's address** ticked
([Manufacturer profiles](Manufacturer-Profiles), [rule 218](Business-Rules#rule-218)),
Polaris reserves each one in the network that holds it, shown as **Virtual server**.
Its hostname is the address's DNS name, or the virtual server's name; its owner is
the load balancer (both of an HA pair). The row is the load balancer's, like an
interface address: it has no Edit or Release and is never pushed to a FortiGate. It
is released when the virtual server goes, or when the box is unticked, but not while
the load balancer is unreachable. An address someone else already holds raises an
[Address in use](Conflict-Resolution#address-in-use) card instead.

### Stale reservations

A DHCP reservation whose client has not held the address recently is a cleanup
candidate, and the Stale Reservations widget ranks them.

Polaris keeps statically-configured and ICMP-silent devices *out* of that list
using ARP evidence: when a gate's ARP table binds an active reservation's IP to
its **reserved MAC**, `lastSeenArp` is stamped
([rule 17](Business-Rules#rule-17)). MAC match is required, matching is scoped
per (gate, IP), and **absence of an ARP entry is never negative evidence**.

There is an optional cache-priming **ARP presence sweep** per Fortinet
integration. It is **off by default** because it fires a datagram at every
reserved address, which is IDS-visible.

### Bulk address allocation

The address panel can allocate **several addresses at once** (up to 64).
Contiguous allocation is **refused, never downgraded**: when no run of that
length exists, you get a 409 naming the largest run that does, rather than a
scattered set. A partial bulk allocation is not a success.

The taken set is **every active reservation regardless of source type** — a VIP,
an interface IP, a lease and an infra row are all simply never offered. An
address something answers on is not free.

---

## Addresses that carry a firewall VIP

A FortiGate virtual IP says what happens to traffic for an address. It does not
say the address is unavailable, and it is not the same fact as who holds the
address or how the gate hands it out ([rule 77](Business-Rules#rule-77)).

**You can reserve one.** The external address of a VIP, its mapped addresses and
a virtual server's realserver pool members are all reservable — the last two are
ordinary hosts, and a web server behind a DNAT is exactly the kind of thing that
wants a DHCP reservation. Saving one keeps the VIP: the address goes on
reporting it, and the Status column reads **VIP / Reserved**. What you still
cannot do from Polaris is **edit or release** a VIP row itself, because the
mapping belongs to the device. An **interface address** is different again and
stays refused: that address is live on an interface right now.

**Deleting the VIP on the gate clears it here.** On the next discovery, the
VIP drops off your reservation and off the VIP row of any asset at that address.
The reservation itself, and everything you typed on it, stays. This works in a
network you built by hand, such as a WAN, as well as in one discovery found.
When several VIPs share one external address, deleting one clears only that one.
A VIP is only cleared once its gate's VIP table has actually been read.

**The Status column reports both facts.** An address that carries a VIP shows
the VIP first and what is happening to the address second:

| Reads | Means |
|---|---|
| `VIP` | a VIP, and nothing is holding the address |
| `VIP / Leased` | a client is also holding it on a dynamic DHCP lease |
| `VIP / Reserved` | you reserved it, or the gate has a MAC-to-IP reservation for it |
| `VIP / Conflict` | a VIP, and a conflict that needs resolving |
| `VS / …` | the same, where the mapping is a load-balance virtual server |

Hovering the row names the VIP, the role the address plays in it, the gate it
lives on and its external address. The same wording is used in the PDF and CSV
exports of the address list.

---

## Pushing reservations to the gate

Where a network was discovered through a Fortinet integration and that
integration has **DHCP Push** enabled, creating a manual reservation writes a
real `reserved-address` entry on the FortiGate at create time.

- The transport follows the integration's proxy setting — via FortiManager's
  `/sys/proxy/json`, or direct to each FortiGate's REST API.
- The push is **verified by reading the entry back**. Any failure aborts the
  create entirely — **no row is persisted**. You do not end up with a Polaris
  reservation the gate has never heard of.
- A FortiGate holds one reservation per address and one per MAC in a DHCP
  scope, so a push whose IP or MAC is already reserved is refused. The error
  names the entry in the way, including the address a MAC is already
  reserved on, and says whether **Polaris wrote it**. If it did, that
  reservation is in Polaris at that address: release it there. If it did not,
  run discovery to bring it into Polaris, or remove it on the FortiGate.
- Releasing a reservation expires the gate's lease.
- **IPv6 reservations are never pushed.** FortiOS has no DHCPv6 reservations,
  so a reservation in an IPv6 network stays in Polaris only, and releasing an
  IPv6 lease does not contact the gate ([rule 125](Business-Rules#rule-125)).
  Polaris stores IPv6 addresses in their compressed lower-case form, so
  `2001:DB8::0005` and `2001:db8::5` are the same reservation.

### Reservation notes become the entry's description

On a pushing network the **Reservation notes** field is not a private Polaris
comment — it is the body of the entry's description on the FortiGate, written as

```
Polaris/<your username>: <your notes> [<hostname>]
```

so that a FortiGate admin can see which reserved addresses Polaris owns, who
created them and what device is meant to be there.

FortiOS holds **255 characters** of that field, wrapper included. Your username
and the hostname are spent out of the same 255, so the room left for notes moves
with them — the counter under the field tells you how much is left as you type,
and recounts when you edit the hostname. Go over it and the save is **refused**
with the number of characters to cut ([rule 74](Business-Rules#rule-74)); Polaris
does not quietly shorten the note on its way to the gate, because a comment cut
in half on a production firewall is a comment nobody can trust.

The limit applies only where Polaris actually writes to a device. On a network
with no DHCP Push, notes are ordinary free text and the counter does not appear.

Two further toggles ride on top of DHCP Push, both **off by default**:

- **Auto-reserve Fortinet infrastructure** — each discovery cycle pins the
  address a managed FortiSwitch or FortiAP is *already* holding by lease.
  Occupancy does not change. Off by default because every other DHCP write
  Polaris makes is one operator acting on one address, and this one runs on a
  schedule across a fleet.
- **Adopt discovered MAC** — replaces a synthetic placeholder MAC with the real
  MAC of whatever now answers at that address, and re-pushes the corrected
  binding. It only ever overwrites a MAC matching the configured **placeholder
  prefix** (default `02:0F:5E`); an operator-typed MAC is never touched. See
  [rule 26](Business-Rules#rule-26).

A generated MAC is a placeholder **until the network proves otherwise**, and the
prefix is the only marker — one that is visible on the gate's own
reserved-address table. The prefix must be a
locally-administered unicast address, so no factory MAC can fall inside it.
Changing it is not retroactive in either direction.

---

## Exporting

Both tabs export to **PDF** and **CSV**, at three scopes: the current page, all
filtered results, or the entire list.
