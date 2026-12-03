# Device Map

A geographic map of your FortiGates, and the topology graph behind each site.

Gated by **`deviceMap:read`** — the whole mount, not just the page.

Drawing regions needs `mapRegions`.

---

## The map

OpenStreetMap tiles with Leaflet. Pins are FortiGates, coloured by monitor
health and clustered at low zoom.

| Colour | |
|---|---|
| the automation's own severity | `down` — red is what `critical` looks like, not what Down means |
| amber | `warning` |
| **slate blue** | **dependency-suppressed** — suppression **outranks** the device's own state |
| purple | maintenance |
| green | up |

A cluster counts suppressed children as dep-down; a non-suppressed down or
degraded child still rolls the cluster up red or amber.

Click a pin for the site; click through for its **topology**.

**Clusters.** Hover a numbered circle to list the FortiGates inside it,
worst status first. Click a name in that list to open its topology. Click the
circle itself to zoom in until the gates separate. Gates that share a location,
or sit so close together that no zoom can separate them, fan out in a ring
instead. Each one gets a line back to a dot that marks the real location. Click
the map or zoom to fold them back. From zoom 11 a cluster forms only where pins
would overlap.

The sun / moon button in the map's top-left corner, above the zoom buttons, switches the **basemap** between
light and dark tiles independently of the app theme. It is remembered per user in
this browser; until you touch it, the map follows the app theme's family
(Morning and Noon light, Nightfall dark).

### Full screen, Refresh and Export

Three buttons sit in the map's top-right corner, to the right of the
[Regions](#regions) button:

- **Full screen** fills the screen with the map. Click it again, or press
  Esc, to come back. A FortiGate's topology and the asset details still open
  over it.
- **Refresh** reloads the FortiGates and their status without moving the map:
  your zoom and position stay where they are.
- **Export** exports **what is in view**, exactly as the map shows it: the
  area on screen at the current zoom, with the pins, clusters, any regions you
  are showing, the status legend and the map credit. Anything you have panned
  or zoomed out of view is not in it. **Copy screenshot** puts a PNG on the
  clipboard (or downloads it, where the browser will not allow the clipboard);
  **Export PDF** saves it on a letter page with the time it was taken.

### Where coordinates come from

Three tiers, highest first — see
[Fortinet discovery](Integration-Fortinet#geographic-coordinates). A manual
coordinate source **pins** them against discovery.

Coordinates are validated **as a pair**; a half-valid tier falls through rather
than mixing values.

### Tiles

> **A reverse proxy in front of Polaris must not add its own `Referrer-Policy`.**
> OpenStreetMap blocks referer-less tile requests, so a stripped `Referer` turns
> every tile into "Access blocked". This is the single most common map problem.

Tiles come from one host, and the OSM usage policy applies to your install.

---

## Regions

Polygons drawn on the map that **auto-tag the gates they enclose**. A region is
also a registry tag — `region:<name>` in a locked category.

**Regions nest, and the nesting is load-bearing.** Alert routing can address
"the device's own innermost region" (L1) or "the division containing it" (L2) —
see [Actions](Automation-Actions#level-scoped-region-routing).

### Show regions

The **Regions** button in the map's top-right corner, **ungated beyond viewing
the map** — how an install's regions nest is not privileged information.
Clicking it opens the **Regions** panel, which lists the regions **as their
nesting tree** — each region indented under the region that contains it, with
its colour and level; the panel's **×** folds it back into the button.

Open, it paints the polygons read-only, with a permanent label only on the outermost
ring of a nested set (fill opacity is held low because nesting stacks it), and
**hovering renders the containment tree**, each row badged with its derived
level. **Smaller regions always draw on top of the regions around them** (in
edit mode too), so an L1 inside an L2 is the one you click.

**Each row has an eye.** Click it to hide that region (the row dims and the
eye is struck through); click again to show it. Hiding a region:

- **hides every region nested inside it** — hide an L2 and its L1s go with it.
  Their rows dim too, with a greyed eye that says which region they are hidden
  with; showing the container brings them back;
- **takes the FortiGates inside it off the map** — every pin that lies within
  the hidden region, including ones in none of its L1s. This holds whether or
  not the Regions panel is open, and the status line says how many FortiGates
  hidden regions are holding back;
- **re-fits the map** to the FortiGates still shown, as it does on first load.

**Search still reaches a hidden FortiGate.** Picking one from the global
search opens its topology as usual; the map stays where it is and the status
line says the FortiGate is in a hidden region.

Anyone who can open the Device Map can do this, read-only roles included: it
changes only what **your** maps draw, never what you can see elsewhere. The
choice is saved to **your account**, so it follows you to any browser you sign
in on and to the [phone app](Mobile-and-Dash)'s map, which leaves out the same
FortiGates. Edit mode draws every region regardless, since you have to see
what you are reshaping.

### Nesting a region by dragging

In edit mode, drag a region's row in the panel onto another row to nest it
there. Only a region whose polygon **contains** it on the map accepts the drop
— this chooses between real containers, it does not override the map. The
case it exists for: a sub-region inside a state inside a division can be
nested **directly under the division**, and the levels re-compute (the state,
left with nothing inside it, drops to L1). A refused drop says why in the
status line. The change saves immediately, like a rename, and is recorded in
Events (`region.nesting_changed`, plus `region.levels_shifted` for the other
regions it moved). A region nested by hand shows its name in *italics*; drop it
back on its smallest container to return it to automatic nesting. If a later
reshape means the chosen region no longer contains it, it goes back under its
smallest container until the shape is restored. See
[Rule 121](Business-Rules#rule-121).

### Edit regions

Needs `mapRegions` at Read-Write: the **pencil** left of the Regions panel's
title, shown only to roles that hold it. Draw,
edit and delete polygons. While you edit, the panel's header holds the
controls:

| Control | |
|---|---|
| **✓** (where the pencil was) | save every reshaped region and leave edit mode |
| **Undo** / **Redo** (or Ctrl+Z / Ctrl+Y) | step back and forward through vertex drags, added points and deleted points |
| **×** | discard unsaved shape changes and leave edit mode; it asks first when there are any |

Undo covers only shape changes, which stay local until you save. Drawing,
renaming, recolouring and deleting a region are saved the moment you do
them, so undo cannot reverse them.

The two region layers **hand off rather than stack**: entering edit mode hides
the read-only overlay and disables the Regions button; leaving restores it and **drops
the memoised payload**, since an edit can have changed every level in the tree.

### What a rename or delete does to scopes

The columns holding region assignments on users, roles and group mappings hold
**bare names with no foreign key**. So:

- **A rename carries them with it.** Leaving them behind would revoke every
  scoped operator's region **in silence** — tag present, matching no region, and
  every name-resolving consumer quietly reaching nobody.
- **A delete never strips them.** There is no new name to move an assignment to,
  so the assignment survives and a **warning Event names who now holds a dangling
  one**.

### Retired names and orphaned tags

Renaming or deleting a region records the retired name, and a sweep strips
`region:<name>` from every asset and network still carrying it — **both halves
required** ([rule 54](Business-Rules#rule-54)).

Both halves are needed because the two existing strip paths are blind to this
case by design: the reconcile removes only pairs it recorded, keyed by **region
id**, which a rename does not change and a delete drops outright.

The obvious fix — strip every `region:` tag matching no region — is the one thing
this must **not** do, because manual attachments survive every reconciler forever
and an operator could hand-apply `region:Narnia` to a printer.

**A name that is live again is reclaimed, not stripped.**

> Why this matters beyond tidiness: an orphaned region tag makes an automation's
> **level-scoped routing abstain entirely** ([rule 58](Business-Rules#rule-58)),
> rather than promote the container. Switches tagged with a **misspelled**
> retired name resolve every down alert's L1 to the *division*, mailing the
> division's recipients while the people scoped to the site are never reached —
> and the automation looks "working" by every check the UI can offer.

---

## The topology graph

Opens from a site. A Cytoscape graph of the gates, switches and APs at that
site, with a column solver for layout and a dagre fallback. The gate sits at
the left and each switch one column further right than its uplink; a
switch's APs stack beneath it in the column to its right. A link that leaves
a switch for a child switch on another row turns up or down right next to the
switch and runs along the child's row, so it never shares a line with the
switch's straight link to the next switch along, and lines travel the gutters
instead of cutting across other devices. Once devices have moved (a saved
layout, a drag), that turn can land across the switch's own AP lines or another
straight link; the turn then slides along the link to the nearest spot that
crosses nothing. Drag anything to override the
layout; the positions are saved per site.

Decommissioned and disabled devices are never drawn, including as the far end
of a link that another device still reports (an LLDP neighbor, or an interface
named after it).

Port labels always name **physical ports**. An aggregate (the FortiGate's
`fortilink` interface, a FortiSwitch trunk, an LACP bundle) is a virtual
interface, so each end of a link shows the member port the cable lands on: the
aggregate's only member, otherwise the port LLDP saw on that link. A side
neither can resolve reads `unknown`. A switch whose trunk members Polaris
cannot read shows `unknown` on its side until LLDP reports the port.

**Only cables are drawn — the topology is a layer-2 map.** A FortiGate-to-switch
FortiLink uplink with no physical cable confirmed (by interface naming or
LLDP) is not drawn, and neither is a FortiGate-to-FortiAP link, which Polaris
only has when it does not know which switch port the AP is on. Such a device
stands unconnected in its location until its cable is found. A confirmed
firewall-to-switch uplink whose ports cannot be resolved reads `fortilink`.

**Link colors show speed and signal.** Every link starts as one neutral gray
line, whatever kind of link it is and however it was found. Then:

- **A cable takes the color of its speed**, and faster links are drawn
  thicker: violet 10 Gb (or faster), blue 5 Gb, cyan 2.5 Gb, teal 1 Gb, slate
  100 Mb, and a dotted slate line for 10 Mb. The speed is the slower of the
  two ports' reported speeds. When neither port reports a speed (Polaris does
  not know the port at one end, or its reading is more than an hour old) the
  line stays gray.
- **A wireless mesh link between two APs is dashed.** It is green while the
  signal is good (−65 dBm or better), then turns yellow (−66 to −72), orange
  (−73 to −80) and red (below −80) as the signal weakens. Signal strength comes
  from the firewall's REST API; a site polled over SNMP only has no reading, so
  its mesh links stay gray ("Signal not reported" in the legend).

Green, yellow, orange and red are only ever used for signal, so a slow cable never
looks like a failing radio. An MCLAG inter-chassis link is dashed, in its
speed's color, and a link that is part of a switch ring gets a white halo
(near-black on the light themes).

**Hover a link to see the details.** A cable's tooltip shows its ports, how it
was found ("found by interface naming", "found by LLDP"), its speed, and each
port's speed, status and error counts. Where a port holds an SFP transceiver
that reports its diagnostics (see the Interfaces table on [Assets](Assets)), a line
under that port adds its receive and transmit power, temperature, voltage and
laser bias current. A receive power of −20 dBm or lower is shown in red, and
the tooltip names the end that is receiving too little light. A copper SFP
reports no diagnostics, so it gets no line. A cable slower than 1 Gb also says
that this is usually a cable or speed-negotiation fault. A mesh link's tooltip shows
the signal in dBm and in words, the channel, band and channel width, the noise
and signal-to-noise ratio, the SSID, and when it was last seen. A link that is
part of a switch ring also lists the ring's other links under **Part of a ring**,
read around the ring from the link you are on: both devices, the port pair and
the speed of each, the same links the hover lights up. A large ring lists the
first eight and counts the rest. The legend has
a section for each: **Wired link speed**, **Wireless mesh signal**, and
**Also** (MCLAG, ring and last-known links). Devices are listed by asset type (Firewall,
Switch, Access Point).

**Last-known links.** A switch-to-switch link stays on the map while one of its
switches is dependency-down, down or recovering, drawn with long faded dashes. Polaris
stops fully polling such a switch, so nothing refreshes the evidence for its links; the
map keeps them where they were last seen, for up to seven days, and the link's tooltip
says when. Before this, those links disappeared about an hour after the switch went
dark and the site redrew as if every switch hung straight off the FortiGate. A link
between two switches Polaris still polls fully disappears an hour after its evidence
goes, as before.

A link between two location boxes runs in the gutters between boxes and never
through another device: when a switch sits in the target's column, the line
comes down a lane beside the target and enters from the side. Any other
straight link that would cross a device it does not connect (two APs meshed
across a switch between them, for example) steps sideways around it.

Port labels (`port8 ↔ port1`) on a link with bends sit near its ends: with
one bend, halfway along the part after the bend; with two or more, halfway
along the first part and again halfway along the last. A label is never put
where several links run along the same line, since it could belong to any of
them: it moves to a stretch only its own link uses, and a link that shares
its whole route shows no label.

On the light themes (morning and noon) the links and location boxes are drawn
in darker shades of the same colors, so they stay readable on the pale
background; the legend matches the theme you are using.

When devices carry location codes, the details pane lists the switches and APs in the same
nesting as the location boxes (area › building › floor › room › junction box),
under a heading per group, with devices that have no location last.

While editing the map (**Edit Map**), right-click a device to edit its
description in place; viewing the map never changes an asset. That is the quick way
to put it into a location box. The codes are `a:` area, `b:` building, `f:`
floor, `r:` room, `ra:` rack, `u:` rack unit and `jb:` junction box, written
anywhere in the description (`a:Depot b:Shop f:2 r:North Closet ra:R2 jb:112-305`);
each value runs until the next code. `u:` is the U a racked device sits on; the
Room view writes it and no location box is drawn for it. A rack sits inside a room, and a junction box can sit
inside a rack. Each level is a box inside the one above it, and the editor shows
that nesting as a small diagram in the map's own box colours. Skip any level
you don't need: `b:Shop f:2` puts a device in floor 2 of Shop with no area.
The asset **Edit** form's Description field shows the same diagram.

Boxes are kept as small as their contents allow. When a box holds exactly the
same devices as the one box inside it (a building with one floor that has one
room, say), only the innermost box is drawn, under its own name; hover it to
see the whole path (Building › Floor › Room). A box with no box inside it sits
close around its devices, and a device's name always stays inside its box.

**How the map places devices and boxes.** Every device has a level, which is
how many hops it is from the FortiGate. Every location box has the level of
the closest-to-the-FortiGate device inside it. Boxes and devices are laid out
at every depth of nesting (the areas on the map, the buildings inside each
area, and so on down), each one starting a cell per level to the right of the
device it connects to and on that device's row. When that spot is taken, it
goes to the nearest free spot beside, below or above whatever is in the way,
so it stays close to its uplink. A wide area pushes aside only what shares its
rows: a building fed from the same switch sits next to that switch, not past
the far side of the area. A chain of switches stays on one straight row, an
access point beside it moves off that row so that no link runs through a
device, and devices with no links at all sit in a row under the map.

The map is laid out to the shape of the window it opens in. On a wide screen,
a box that has to move out of the way moves sideways rather than down, so a
deep site spreads across the screen instead of stacking into a tall column; on
a phone held upright the same site comes out taller, and the dashboard widget
fits its own tile. The shape is decided when the layout is made, so it does not
change when you resize the window afterwards; **Load automatic layout** lays it
out again for the window as it is.

A link that leaves a location box goes out through whichever side is nearest
its target, including the top or bottom, so a building just below a wide area
is reached by a short drop, not a trip around the area.

**Links that travel together share one line, and only in the middle.** The
links leaving one box in the same direction run up (or across) as a single
trunk, then each turns off on its own lane near its target, the nearest
target first, so the branches never cross. Where a line meets a device it is
always on its own: several links leaving one switch fan out of it side by
side, and several links into one device come in side by side, so you can
hover each one right at the icon. A link from a different box never joins
another box's trunk; it gets its own channel, clearly apart. No device is
placed on the straight line between two other linked devices, so a chain of
links always reads as the chain it is.

Because each box is placed by its level and its uplink, not by its row in a
map-wide column, adding a location code to a device moves only the box that
device joins or leaves, plus what is placed after it nearby. If the map has a saved
layout, a code change never moves a device you placed: the new box is drawn
around the devices where they already are, even if two boxes then overlap.
A device the saved layout has no spot for is placed next to the device it
connects to. **Load layout** › **Load automatic layout** lays the whole map
out again from levels.

**Editing the layout.** The topology opens **view-only**: you can click,
select, pan, zoom, switch location views and export, but nothing moves.
Dragging anywhere pans the map, including on a device or a location box. While
editing, dragging moves the device or box instead; hold **Ctrl** to pan. Press
**Edit** (the pencil at the map's top right, as on the dashboard) to move
devices and location boxes, draw lines, and use **Save layout**, **Reset
layout** and the editing tools, which only show while editing. The check mark
ends editing; closing the topology ends it too.

The tools sit in a row at the map's top right. From the right: **Edit**,
**Export**, then, while editing, **Grid**, **Snap devices** and **Snap line
points**. Each one remembers its setting in this browser; the grid only ever shows while you are editing, and comes back
the next time you edit if you left it on.

- **Grid** draws two weights of line behind the map. The thick lines are
  where devices snap. They form squares, twice as close together as the
  automatic layout's spacing, so every automatically placed device sits on
  one, with a free line between any two neighbours. The thin lines split each cell in
  two, and in four once you zoom in to 100% or more. The thick lines stay
  where they are.
- **Snap devices** lands a dragged device on the thick lines, and lines up
  every device on the map when you turn it on.

No two devices can sit on the same spot. Drop a device on another one, or
snap two onto the same grid cell, and the one you moved steps to the nearest
free spot while the other stays where it was. With **Snap devices** on, it
moves to the nearest free grid cell. With it off, it moves just far enough to
clear the other device. When the map opens, a device added since the layout
was saved also steps aside if its automatic spot is now taken.
- **Snap line points** lands a dragged bend point on any line, thick or thin,
  so zooming in gives you the finer eight-way spacing to place points on.

**Drawing your own connection lines** (while editing). Drag any part of a line and a bend
point appears where you pressed, selected and following the pointer. Click a
line to show its points: a dot for each bend and a ring where it meets each
device. A line the map routed itself shows a dot on each of its corners straight
away; moving or deleting one makes the line yours, keeping its other corners. Drag a ring around the device's edge to attach the line at that spot;
it stays on the device's outline, so the line never comes loose. A bend stays
where you put it when you move one of the line's devices, and moves with the
line when you move both devices together. Select a point and press
**Delete** to remove a bend, or to put an end back on automatic. A line with
no points left goes back to its automatic shape. A click selects just the
device, line or location box you clicked; hold **Shift** to add to the
selection, or Shift-drag to box-select. Drawn lines are part of the
layout: **Save layout** and **Load layout** cover them, and each location
view keeps its own. Lines are always straight between their points.

**Moving with the arrow keys** (while editing). The arrow keys move the
selected devices. With no device selected, they move the selected bend
points instead. With **Snap devices** on, each press moves a device one grid
cell, and if that cell is taken it carries on to the next free one in the
same direction. With **Snap line points** on, a bend point moves to the next
line of the grid as it is drawn at your zoom. With snapping off, each press
moves 1 pixel, or 10 with **Shift** held. Each press is one undo step.

**Undo and redo** (while editing). **Ctrl+Z** undoes the last layout
change: a device or box moved, a bend added, moved or deleted, an end point
moved, or everything snapped. **Ctrl+Shift+Z** (or **Ctrl+Y**) redoes it.
The undo and redo arrows under the Edit button do the same and grey out when
there is nothing to step to. History lasts until you press the check mark,
and an undone change is saved like any other edit.

**Keeping or discarding changes.** Nothing you change while editing is saved
until you press the **check mark** (Done Editing) or **Save layout**. Close
the map while still editing and every change since the last check mark or
Save is discarded — reopening it shows the layout as it was. That covers
moved devices and boxes, drawn lines, snapping, and a **Load layout** pick.

| Control | |
|---|---|
| **Back / Forward** | the arrows beside the title, or Alt+← and Alt+→: step through the views and sites you've looked at since you opened the map, like a browser's back and forward. Opening a new view or site drops anything ahead of where you are; the history clears when you close the map. Not while editing — the tick or Save first |
| **Search** | find a node |
| **Show full** | the whole graph rather than the narrowed view |
| **Refresh** | re-read |
| **Edit** | top right of the map, left of Export: the pencil turns layout editing on, the check mark keeps your changes and turns it off. Closing the map while editing discards them |
| **Save layout** | while editing, under the Edit button (the disk). Keeps your changes so far and makes them the restore point. `deviceMap:write` — **shared across operators**; readers fall back to browser storage |
| **Undo / Redo** | while editing, under Load; also Ctrl+Z and Ctrl+Shift+Z (or Ctrl+Y) |
| **Load layout** | while editing, under Save (the open folder). A menu: **Load last save** (where a restore point exists) or **Load automatic layout** — the column solver's layout. Like any edit, it is kept only by the check mark or Save |
| **Grid** | while editing; per user; show or hide the two-weight grid (it hides whenever editing ends) |
| **Snap devices** | while editing; per user; lands device drags on the grid's thick lines and re-snaps everything on enable |
| **Snap line points** | while editing; per user; lands dragged bend points on any grid line |
| **Base / area / building / floor / room / junction box chips** | top left, only when a device carries a location code below area (`b:`, `f:`, `r:`, `ra:` or `jb:`). **Base** is the whole site; under it are the areas (plus anything tagged with no area), or the buildings when no area is tagged. Picking a chip shows its devices and lists the next level beneath it, whatever that is for each device: an area's buildings, a building's floors, a floor's rooms, a room's junction boxes. A device that skips a level shows up at the next level it has, so a room tagged straight into an area (`a:Depot r:North Closet`) is listed beside that area's buildings, and a junction box tagged straight into a building beside its floors. The FortiGate shows only in **Base** and in the views its own codes place it in. Elsewhere, a dashed **→ Base** stub stands in for it only when a device in that view links to it directly; tapping the stub takes you there. A view whose devices reach the FortiGate through other switches shows no firewall stub. Instead, every view shows a dashed stub for each neighbouring group: **← Gate House** for a group the view is fed from (drawn on the left, a line from each device that links to it) and **→ Depot** for a group it feeds (on the right). A neighbour with no location code at the view's level shows as its nearest coded group (a building with no area, in an area view), and one with no code at all as **Base**. Tap a stub to open that group's view. In a view with a saved layout, a stub the layout has no saved spot for is placed beside the devices it links to; **Reset to baseline** on that view lays everything out afresh. Each view keeps its own saved layout |
| **Fullscreen** | |
| **Export** | top right of the map: screenshots, PDF or Visio — see below |
| **Mouse controls** | the mouse button beside Export: how to pan, select and open devices. While editing it becomes a mouse with a pencil, listing the editing gestures instead (moving devices, bending lines, undo, grid and snap, right-click to edit a description). The panel stays open while you work the map, swaps its list when you start or finish editing, and closes only when you click the button again |

The **legend** button sits at the graph's bottom left; click it and the legend
opens to the right of the button, and click the button again (or the legend's
**×**) to close it. Hover a row of the legend to
light up what it stands for on the map: every switch, every device in a
health state, every link of that kind (each glowing in its own colour), or
every box of that location level. The edge between the graph and
the details pane hides the pane: hover the edge and click the arrow, and the
arrow at the right edge brings the pane back. Both remember your choice in
this browser. The Device Map's own status legend, the Application Map's and
the Status Map widget's fold into their button instead.

**Save** is an explicit checkpoint that writes the live layout **and** the
restore point in one statement, so a checkpoint can never be of a layout the
server has not stored.

### Exporting the topology

The **Export** button in the top-right corner of the map opens a menu.
Each choice exports **only what is in the viewer**: the part of the graph on
screen at your current zoom and position, in its current layout, including a
narrowed endpoint-search view. Zoom in, and whatever leaves the view leaves the
export too; a device cut by the edge of the view is cut at the same place on
the PDF, and the device and link count above it counts only what is in view.
To export the whole site, zoom out until all of it is in view first.

- **Copy map as image**: the graph in view, with the legend (monitor health,
  link types, location groups) in its bottom-left corner.
- **Copy screenshot (map + details)**: the graph, with the same legend, and the
  right-hand details panel as one image. Clipboard first, download as fallback.

  Neither screenshot shows a selected line's drag points.
- **Export PDF**: the graph drawn as vectors on white paper whatever theme you
  are using, so it prints sharp and its text is searchable. Choose the paper
  size, orientation and **minimum text size** (7 pt by default): **nothing on
  the printed graph is smaller than that**. A site that fits one sheet at that
  size prints on one. A bigger one prints **a page per location group**
  after an overview page that names the floors (or buildings) and outlines
  each group with its page number: the
  largest group (a floor, say) that fits one sheet at that size is one page; a
  group too big for a sheet is split into its rooms or racks, and small
  neighbouring groups share a sheet when they fit on it together. A room or
  rack that is still too big on its own is cut into overlapping sections. A
  device in no group prints with the device it links to. A link to a device on
  another page is drawn as a short stub ending in a tag that names the port
  pair, the device at the other end and its page, for example
  `port27 <-> port49 · to POPLAR-1801F-1 (p. 8)`. Every
  page carries the legend (health colours, link types, location groups) in a
  box at the bottom left.
  Characters the PDF fonts cannot print are simplified: `↔` prints as `<->`.
- **Export to Visio (.vsdx)**: one Visio page sized to the view, every device,
  location box and link a separate editable shape, health colours and link
  styles kept. Links are drawn lines, **not glued connectors** (moving a device
  in Visio does not drag its links), and text uses Visio's default font. A
  device the edge of the view cuts through comes across whole. The title and summary line sit above the graph, and
  the legend sits in a box at its bottom left, as on the PDF.
- **Export layout data (anonymised)**: a JSON file of the topology as drawn,
  for sharing a layout problem (with Polaris's developers, for example) without
  naming your site. Every device, location box and link is in it with its
  on-screen position, size, outline and routed bends, plus each link's kind,
  speed or mesh signal and port pair. Devices are renamed by type
  (`SW-3f9a2`, `AP-07c1e`) and location boxes by level (`AREA-…`, `BLDG-…`,
  `FLOOR-…`, `ROOM-…`, `JB-…`). A device or box keeps the same name in every
  view and every export from the same site, so several files can be read
  together, and the names mean nothing outside it. Hostnames, location names, IP and
  MAC addresses, serial numbers, asset ids and SSIDs are left out. Port names
  (`port49`, `lan1`) are kept. Look the file over before you share it.

The Application Map has the same menu ([Application Map](Application-Map#export)).

### HA clusters show one box

A standby member is **dropped from the graph**. It would otherwise hang off the
same switches as the primary and duplicate the cluster. The active member
represents it; the asset's own dependency panel shows the second box as a tagged
sibling row.

### Edges reflect physical cabling where possible

The dependency graph prefers the most physical signal available — mesh >
interface > LLDP > controller — and each kept edge records which put it there.

Two overrides worth knowing: a **mesh-leaf AP** depends on its root AP rather
than its controller, and a **FortiLink switch bridged behind a FortiAP** depends
on the AP.

Two switches that report each other over LLDP are joined by a line even when
neither one's interface names identify the other — a plain fiber link between
them, for example. The neighbor report must be from the last hour, so a link
you have unplugged disappears once the switches stop advertising it. Hover the
line to see which ports LLDP reported.

**Hovering any link** shows its two devices, their ports and the kind of link,
and lights it up: both devices get a blue ring, and the link glows in its own
colour (yellow when it carries a loop halo). A link on a **physical
loop** (drawn with a yellow halo) lights the **whole loop** instead: every
looped link reachable from it through the devices they share, and those
devices, so you can see which switches a ring runs through.

### Device types

**Device types** at the top of the details pane is a row of icons, one for
each kind of device at the site, with its count on the corner; hover an icon
to see its name. A shown type is outlined in the accent colour, a hidden one is
dimmed and struck through. Firewalls, routers, switches and access points are
shown by default; the firewall is the root of the map and is always shown.
Click the **Servers**, **Workstations**, **Printers** or any other icon to draw
those devices on the graph, each hung off the switch it was seen on with a link
labelled with the port; click it again to hide them. While you are only viewing the map, a toggle lasts until
you close it. While you are editing, it is saved with the view when you click
the tick or **Save**. A site with more than 2000 endpoints draws the 2000 most
recently seen.

**Fibre-channel links.** When a fibre-channel switch monitored over SNMP (a Cisco MDS) is
among the devices shown, usually under **Other**, its fibre-channel logins are drawn as **pink**
lines labelled with the FC port. Each line ends at the server the login matched (see
[Assets](Assets) and [rule 159](Business-Rules#rule-159)), as long as that server's type is
shown. A matched server appears even if it isn't under one of this site's Ethernet switches. A
login that matched no asset, such as a storage array's port, ends at a small dashed pink box
named for what it registered (for example *ARRAY01-ct0*). Hover a line for its port, VSAN, WWN
and how the server was matched. Hide the switch's type and its fibre-channel lines go with it
([rule 162](Business-Rules#rule-162)).

### Views

Every site has a default view, and you can save more. A view is a name, one
**mode** and the device types it shows:

- **Layer 2** — this graph, laid out automatically, with your own positions
  once you move things.
- **Topology** — a map or floor plan you place devices on, with polygons for
  your location groups.
- **Room** — one room's racks and junction boxes, side by side, that you put
  devices into.

The view button beside the site's name opens the view menu, which lists the
Layer 2 views first, then Topology, then Room. Pick a view to
switch to it, or choose **New view**, **View settings** (its name and mode) or
**Delete view** (the default view can't be deleted). Views are shared: everyone
who can open the Device Map sees the same views, and creating or changing them
needs Device Map Read-Write. Each view keeps its own layout, so moving devices
in one view never moves them in another. The [phone app](Mobile-and-Dash) shows
every view too, view only, with the same legend and eye.

**A Topology view** starts empty. In edit mode, two extra buttons appear in
the column under the tick:

- **Background** (the map icon): **OpenStreetMap** or **Upload image** (PNG,
  JPEG or WebP, up to 20 MB). On OpenStreetMap the map opens zoomed in on the
  site; pan and zoom to frame it, and the view you leave edit mode on is saved
  with the view. An image is shown at any resolution, scaled to fit. Switching
  between the two clears the polygons and placements drawn on the old one.
- **Map | Satellite** (under the zoom buttons, OpenStreetMap only): shown when
  an administrator has set up satellite imagery — on an [ArcGIS integration](Integration-ArcGIS)'s
  **Basemap** tab, or under [Satellite imagery](Server-Settings#satellite-imagery). An ArcGIS
  integration's imagery wins while it is on ([rule 183](Business-Rules#rule-183)).
  While you are viewing, switching is just a look; in edit mode the choice is
  saved with the view. Polygons and placements stay where they are, since both
  layers use the same coordinates.
- **Draw polygon**: pick the location group the polygon is for (a group the
  site's descriptions already name, or a new group inside one), then click to
  add points and click the first point to close it. While drawing, drag with
  the right mouse button to move the map; **Esc** stops drawing and leaves the
  Topology window open. Click or right-click a polygon to reshape it, change
  its group or delete it. After **Reshape**, drag the corners, then click the
  map outside the polygon or press the check mark to save; **×** throws the
  new shape away.

While you are **viewing** a Topology view, the eye button in the same column
opens **Show on the map**. It has a switch for each of these:

- **Devices**, **Groups** (drawn areas, buildings and rooms, and room outlines), and
  **Connections**;
- each ArcGIS layer that covers the map, and each type of a layer drawn by type.

Under Devices, Groups and each ArcGIS layer that has labels, **Labels** turns
off its labels. A hidden label still appears while you point at its device,
polygon, room or feature. Your choices are kept in your browser for that view
only. Nobody else sees them, and they are not saved with the view. The same
switches work while you edit, so you can thin out a crowded map to place a
device; a hidden device, group or connection cannot be dragged or reshaped until
you show it again. The eye turns the accent colour while anything is hidden.

Each device's name is drawn over every icon. Pointing at a name, or at its
device, brings that name to the front, and a click, right-click or drag on a
name acts on its device. Connections take the pointer a few pixels either side
of the line, so you don't have to hit the line exactly.

#### ArcGIS layers

When an [ArcGIS integration](Integration-ArcGIS#layers) lists feature layers —
fiber routes, pole lines, handholes, parcels — a Topology view can draw them
over the map or satellite imagery (never over an uploaded floor plan). Polaris
only reads them; edit them in ArcGIS ([rule 188](Business-Rules#rule-188)).

A view draws every layer whose area covers the map on screen, found
automatically, so each site gets its own region's layers with nothing to set
([rule 188(c)](Business-Rules#rule-188)). The eye button's **ArcGIS layers**
section lists those layers — a layer drawn by type has a box for each of its
types — and names the ones that cover somewhere else under *Not here*. Untick a
layer or a type to hide it. While editing, the eye button shows just this
section, and what you hide is saved with the view; otherwise it lasts until you
close the map. Each layer, or each type, has the colour, width and line style
set on the integration, and the **Legend** panel ends with an *ArcGIS layers*
section naming every one shown, with a by-type layer's types under its name.
Point at a line to see what it is: its type, its label and its layer. Polaris reads the features in view as you pan;
a layer with more features in view than one answer carries says *(partial)* —
zoom in. Labels appear when you zoom in close. Click a feature to see the
fields chosen for it, a line's length, the connections riding it, and
**Open in ArcGIS**.

**Routing a connection through a line.** While editing, press a connection
between two devices on the map and drag it onto an ArcGIS line: the line
lights up and a dashed line previews the route. Let go and the connection is
drawn through it — from each device to the nearest point on the line, along
it, and across to the next line if you add another. A routed connection shows
a round handle on each line it rides: drag it onto a different line to swap,
or off the line (or press Delete) to take the connection off it. Which
connections ride a line stays in Polaris, so it needs Device Map
**Read-Write**, like any other layout change. If a line is hidden on this
view, filtered out, or deleted in ArcGIS, the connection is drawn straight
again and the eye button's ArcGIS section shows **Route line missing** with
how many connections it affects.

The details pane's **Device List** names every device of a shown type, with a
filter box; it shows about five rows and scrolls past that. A device on the
map is highlighted, and in edit mode it has an **×** that takes it off the map
again (its codes stay). The FortiSwitch and FortiAP lists further down the pane
name only the devices on the map.

Drag a device from the **Device List** onto the map. Polygons stand for
areas, buildings and rooms; the floor comes from the floor you place the device
on, so the polygon picker offers no floors. A device dropped inside one takes
that group's `a:` / `b:` / `r:` codes in its description when you save, plus
the floor's `f:`; the innermost polygon wins, so a device in a room inside a
building gets both. Only the levels a polygon names change: a building polygon
leaves the device's room (`r:`) as it is, and no polygon touches its rack
(`ra:`) or junction box (`jb:`). A device whose codes are already right isn't
listed at all, and a device placed outside every polygon keeps its codes
([rule 148](Business-Rules#rule-148)). Racks and junction boxes are placed on
Room views. The polygon picker lists, under each room, the racks and junction
boxes that already have devices in them, each on its own line; they are there
to show what the room holds and can't be picked.

Devices sharing a room code get an automatic outline with the room's name. Draw
a Room polygon for that room (same area and building, on the same floor) and it
replaces the outline.

**Rooms can be containers.** After you draw a Room polygon, Polaris asks
whether to create a Room view for it, named after the room. (A Junction box
polygon drawn before 2026-11-18 works the same way, its view named after the
box; new ones can't be drawn.) Say no and the shape just groups its devices, which
stay on the map; you can create the view later from the shape's menu
(**Create Room view**). With a Room view, the devices inside the shape are not
drawn while you are viewing (they are in the Room view) and their connections end
at the shape's middle; double-click the shape to open its Room view. In edit
mode they show faintly inside it so you can still drag one out.

Deleting such a Room view asks whether to remove its shape from the Topology
view too. **Remove the shape** deletes it. **Keep the shape** keeps it as a plain
grouping, and puts the devices that were in the Room view back on the Topology
view inside the shape, unless they are already on that view.

**Devices close together join.** While you are viewing, devices that would
overlap are drawn as one numbered circle in the colour of the worst health
among them, as FortiGates do on the Device Map. Hover it for their names, and
click it to fan them out with legs back to where they are; click the map to
fold them again. Zooming in separates them too. In edit mode every device is
drawn on its own so you can drag it. Links between
placed devices draw themselves, in the same colours as the Layer 2 graph.
Right-click a placed device to remove it from the map (its codes stay), or
click it and press **Delete**: it goes back to the Device List.

**Click a device** — a node in Layer 2, a placed device in Topology, a device
in a Room view's rack or junction box, or a row in the Device List — and the details pane's info card
(serial, model, address, status, location…) shows that device instead of the
FortiGate. Click the canvas background, or the card's **×**, to go back to the
FortiGate.

When you click the tick or **Save**, Polaris lists the descriptions that will
change (codes now, codes after) before writing them. Writing descriptions
needs Assets Read-Write; without it the view saves and the code changes are
skipped. On a FortiSwitch or FortiAP the new description is also sent to the
device when description sync is on.

On a Topology view drawn on the map, saving also gives each placed device
**its place as its latitude and longitude**, on every floor
([rule 203](Business-Rules#rule-203)). The asset's details then show the
coordinates as *from the Device Map*, and discovery leaves them alone. Two
kinds of asset keep their own: firewalls (their coordinates are the site's),
and any asset whose coordinates were typed on its edit form. Taking a device
off the map keeps its last coordinates. A view whose ground is an uploaded
image writes no coordinates, because its positions are not on the map. Like
the descriptions, this needs Assets Read-Write. **Load** offers **Discard changes since
the last save**, and **Export** copies a picture of the map.

**A Room view** stands for one room and shows its **racks** and its
**junction boxes** side by side, racks first. A wall is just a big junction box
with no door, so there is no separate wall: give a junction box the size you
need (96 × 48 in by default, drawn as pegboard with a hole every inch). A rack
can't go in a junction box. In edit mode:

- Drag a device from the **Device List** onto a rack (it lands as a 1U block at
  the U under the pointer, or the nearest free U) or into a junction box (a
  12 × 8 in shape at the pointer, or the nearest free space). A device is in one
  place, and the Device List says where each one is, with an **×** to take it
  out. Dragging a placed device's row **moves** it: to another rack, another U,
  or from a rack into a junction box and back. You can also drag a device
  straight out of a junction box onto a rack: the rack outlines where it will
  land, and the room scrolls when you drag near its left or right edge. If the
  spot you drop on has no room, it stays where it was. An HA cluster's standby
  FortiGate is in the Device List too (marked **HA standby**), so you can rack
  it beside the primary. **Room items** adds
  **Cable management** and named **Third party** boxes (an ISP router, a patch
  panel), in a rack or a junction box, as many as you need.
- **In a rack:** drag a block's top or bottom edge to change its height, and its
  body to move it within a rack or to another rack, a U at a time. Everything
  you rack is **half depth** at first, so you can turn the rack round and rack
  another device in the same U on the back; right-click a block to make it
  **full depth**, move it to the other face, or remove it. The **Front** button
  turns the rack round and then reads **Back**. Double-click the rack's name to
  rename it and its **42U** to change its size; drag a rack by its header to
  move it among the racks.
- **In a junction box:** every item is a shape you edit like a map region: drag
  it to move it, drag a corner to reshape it, drag the **+** on an edge to add a
  corner, and right-click a corner to remove it. Corners snap to whole inches,
  and items can't overlap: a move that would cover another item is put back.
  Double-click a box's name to rename it and its size to change it. **Zoom in** /
  **Zoom out** draw the junction boxes larger or smaller.
- **Add rack** and **Add junction box** add one; the **×** on a header deletes
  it. Undo and redo cover both racks and junction boxes.

When you save, a device in a rack gets the room and that rack in its description
(`r:Wiring Closet ra:R1`) and loses any junction box; a device in a junction box
gets the room and that box (`r:Wiring Closet jb:JB-7`) and loses any rack. The
rest of its description stays, and you see the change first
([rule 156](Business-Rules#rule-156)). A rack or junction box's name is the
code, so renaming one in **Location regions** renames it here too.

A device's icon (Server Settings → Customization) is drawn on its shape in a
junction box, and beside its name in a rack.

**Floors are stacked on one map.** Every Topology view opens on **floor 1, the
ground** (floors run −2, −1, 1, 2, 3; there is no floor 0): its background (the map, satellite imagery or an uploaded site plan) is
always shown. The **Floor** control at the left edge steps up (**+**) and down
(**−**) through the view's floors; **Ground** jumps back. While editing, pressing
**+** or **−** past the last floor adds one (−1 and −2 are basements) and asks for
an optional name such as Basement; right-click the floor number to rename or
delete it.

All floors are drawn together, each at its true size and place. The floor you're on is
at full strength, the floor above it at 5 % and the one above that at 2 %; floors below
are hidden, except the ground. The ground map (or satellite, or site plan) is part of the
ground floor, which stays at 5 % under any floor above it, and on floor −1 it fades to 5 % as
the floor above. A device on the ground gets `f:1` when the view has other floors; on floor 2
it gets `f:2`. Devices whose codes still use the old numbering (when the ground was 0) are
renumbered the next time the view is saved, listed in the save's confirmation. Changing floors fades them smoothly. Only the floor you're on responds to clicks. A connection between two
floors fades from one floor's strength to the other's, and you can bend it in edit mode from
either end's floor like any other connection: drag it to add a corner, click it to show its
corners and ends, and select a corner and press Delete to remove it. Its corners stay where
you put them whichever floor you view.

**Each floor can have its own plan.** On a floor, the map button offers **Upload
floor plan** (PNG, JPEG or WebP), **Adjust floor plan** and **Remove floor plan**.
**Adjust floor plan** shows the plan with corner handles: drag to move it, drag a
corner to resize it (the opposite corner stays put and it keeps its shape), hold **Ctrl** while dragging a corner to stretch it freely, and
hold **Alt** while dragging to rotate it; **Done** or Esc finishes and **Reset**
puts it back. The floor's devices and polygons move with its plan, so they stay in
the same rooms.

**Rooms are outlined.** Devices on the same floor whose descriptions name the
same room (`r:`) get a dashed outline around them with the room's name at the
top. The outline follows the devices as you place and move them; you don't draw
it, and it never changes a description. Where shapes overlap — a room outline
inside a building polygon, or one polygon inside another — the smaller one is
drawn on top.

**Connections work as they do on Layer 2.** Hovering over a connection shows
the same card as Layer 2: the two devices, their ports, how the link was found,
its speed and the interface details. In edit mode:

- **Drag a connection** to add a bend there and move it.
- **Click a connection** to show its points: square handles for bends, round
  ones where it meets each device. Drag a bend to move it; drag an end point
  around its device to choose where the line attaches.
- **Select a point and press Delete** to remove a bend. A deleted end point goes
  back to facing the next point automatically.

Bends are saved with the floor, on Save or the tick like everything else, and
move with the floor's plan when you adjust it.

**A floor plan can be a CAD drawing.** On a floor, the map button also offers **Import CAD
drawing (DXF)**. The ground (floor 1) offers it too, under the map or site plan choices: the
drawing lies over the map, and **Adjust CAD drawing**, **Place with two points** and
**Remove CAD drawing** work as on a floor. Unlike a floor's plan, moving the ground's
drawing never moves the ground's devices or polygons; they stay where they are on the map. Save the drawing from AutoCAD as DXF (Save As → AutoCAD DXF, one file per
level); DWG files are not read. The import dialog shows:

- a preview of the drawing;
- its **units**, read from the file (change them only if the drawing says otherwise);
- its **layers** with how many shapes each holds. Untick the title block, border and
  anything else you don't want on the map; layers that look like sheet furniture start
  unticked. Only the ticked layers are kept, and the DXF file itself is not stored.

Hatching, dimensions and 3D objects are not drawn; the dialog lists what was skipped.

Then choose how to place it:

- **Use the drawing's location** — offered when the drawing carries its geographic location
  in longitude and latitude. It lands in place, north up, at its own scale.
- **Line up with** another floor — offered for every floor that already has a CAD drawing.
  It uses that floor's placement, which is right when both drawings share coordinates, as
  the levels of one mine survey do; the dialog shows how much the two drawings overlap.
  It is a one-time copy, not a link: adjusting that floor later doesn't move this one. To
  bring them back in line, open **Adjust floor plan** on this floor and press **Line up
  with <floor>** on its bar (a menu when several floors have drawings). Undo reverses it.
- **Keep this floor's placement** — when replacing a floor's CAD drawing with a newer one.
- **Line it up by hand** — the default when the drawing has no location of its own and no
  other floor to line up with. The drawing opens ready to adjust: drag to move it, drag a
  corner to resize it (the opposite corner stays put; it keeps its shape, Ctrl stretches freely), Alt + drag to turn it, and **right-drag** to
  move the whole map. Line a few features you can see on both (a portal, a shaft, a
  property corner) up with the floor above. While you adjust, the floor above and the
  ground show at 35 % instead of 5 % so you can see them.
- **Place with two points** — click a place you can find on both the drawing and the map
  (a portal, a shaft), then the same place on the map, and repeat for a second place as far
  away as you can. Satellite makes the map side easier. Polaris works out where the drawing
  goes and checks its scale against the drawing's own units ("your points make one unit
  1.003 ft, 0.3 % off"); a big difference usually means a point was clicked in the wrong
  place. **Done** keeps it, **Start over** or **Cancel** (or Esc) don't. The map button's
  **Place with two points** does it again later, and **Adjust floor plan** still works for
  fine-tuning.

A device is on one floor at a time: the Device List says which, and clicking it
takes you there. A device placed on a floor gets that floor's number as its `f:`
code when you save (and one placed on the ground loses any `f:`); it keeps its
other codes unless you drop it inside a polygon on that floor
([rules 152](Business-Rules#rule-152) and [168](Business-Rules#rule-168)).

**A Room view stands for a room.** When you create the view, or in **View
settings**, choose the room it is for: any room the site's descriptions already
name, or another one. Choosing a room never changes a description by itself, and
existing regions are never removed — a region is still just the codes in device
descriptions ([rule 150](Business-Rules#rule-150)). Topology and Layer 2 views
don't take a room; they draw the regions themselves.

**Racks come with cable management.** Every rack has a vertical cable manager down each
side and a trough across the top. Right-click a rack's header (in edit mode) to turn the left
manager, the right manager or the trough off or on. Turning one off leaves its space empty,
so nothing in the rack moves.

**Things can stand beside a rack.** Drag a device or **Third party** beside a rack, onto one
of the dashed places outside its cable manager, and it stands there the full height of the
rack, like a vertical PDU. It uses no rack units. Each side has two places: one next to the
cable manager and one outside it. Right-click it to open it, rename it (Third party), move
it to the other side or remove it. A device beside a rack takes that rack's `ra:` code, like
a racked one.

**Connections are drawn as cables.** When Polaris knows a connection between two devices
shown in the room's racks (the same connections Layer 2 draws), it draws it as a cable: out
of the side of the device into the nearer cable manager, up to the trough, along it (across
the bridge between neighbouring racks) and down the other rack's manager into the other
device. Within one rack the cable stays in the manager. With a trough turned off the cable
runs over the top of the racks. Hover over a cable for the same card as Layer 2: the two
devices, their ports, speed and optics. The cable and the two devices it joins light up while
you hover. A cable on a ring (a physical loop) has Layer 2's ring outline; hovering it lights
the whole ring, and the card lists the ring's other links. A cable is drawn only when both
devices show on the face you're looking at.

In edit mode you re-route cables the way you edit a Layer 2 link:

- **Drag a cable** to add a corner there and move it.
- **Click a cable** to show its ends (round) and corners (square). Drag a corner to move it;
  drag an end around its device to change the side it leaves from.
- **Select a corner and press Delete** to remove it. A deleted end goes back to automatic.
- **Right-click a cable → Reset route**, or right-click a rack's header → **Reset cable
  routes**, to go back to the automatic route.

A re-routed cable is saved with the view. If either of its devices moves (another U,
another rack, or the racks reordered), the cable goes back to its automatic route.

**Devices already in a rack or junction box are placed for you.** When you
create a Room view for a room (with **Start with: The room's racks and junction
boxes**, the default), or link a view to a room in **View settings** or from the
description prompt, every device whose description already names one of the
room's racks (`ra:`) or junction boxes (`jb:`) is placed: one rack per rack name,
each device a 1U block from the bottom up, and one junction box per box name. A
device naming both is racked. An empty placeholder rack or box takes the name of
the rack or box. Anything already in the view stays where it is, and a device
that doesn't fit is counted in the message rather than squeezed in. It
happens only when the region is set or changed, so a device you take out
stays out.

**Moving the site resets its Topology views.** A view remembers where you left it, and
everything on it is placed at real map positions. So when the FortiGate's latitude and
longitude change (on the asset, or from FortiManager / FortiGate), its Topology views on
the map re-centre on the new spot and their floor plans, placed devices and polygons are
cleared on every floor — the floors and their names stay, and you place the plans and
devices again ([rule 191](Business-Rules#rule-191)). Saving a new location on the asset
says what will be cleared and asks first. A view drawn on an uploaded site plan is not on
the map and is left as it is.

**Floors are numbers.** In **Location regions** a floor is a number plus an
optional name (Add region → Floor asks for both; ⋯ → Rename changes them). A
building has one floor per number. A description must give a floor as its number
(`f:-1`, `f:2`); an older text floor like `f:Surface` still works, is drawn on the
floor named Surface, and is listed under **Devices to check** with the number to
use ([rule 168](Business-Rules#rule-168)).

**Location regions: one name, one place.** **Location regions** in the view
menu shows the site's areas, buildings, floors, rooms, racks and junction boxes
as a tree. Each name is used once per site (a floor once per building), so a
description can say just `r:Closet` or `ra:rack1` and the map knows it is in
Depot › Shop › 1 › Closet. **Build from descriptions** fills the tree from the
codes the site's descriptions already carry; it only adds, never removes or
renames anything. Use **Add region**, and each region's **⋯** menu (Rename,
Move, Merge into, Delete), to keep the tree right. Renaming, moving or merging a
region lists the descriptions that name it the old way and offers to update them;
you can leave them as they are. Saved views, polygon groups and saved layouts
follow the change on their own. Alert emails' dependency-path pictures and the
new-region prompt read locations through the tree too. Devices whose codes disagree with the tree, name a
floor without its building, or name a region the tree doesn't have are listed
under **Devices to check** and drawn as their description says. Until a tree
is built, nothing about the map changes ([rule 153](Business-Rules#rule-153)).

**Saving a description that names a new region offers a view for it.** When
you save a device's description (in its Edit form, or with right-click on the
map) and it names a room that no Room view stands for yet, Polaris asks
whether to create a Room view for it, map it to one of the site's existing Room
views, or leave it unmapped. A new rack or junction box in a room that already
has a view asks nothing; open the view to place the device. **Don't map** is remembered in that browser. The description is saved
either way. This needs Read-Write on the Device Map, and in the Edit form it
works for FortiGates, FortiSwitches and FortiAPs (the map's own editor covers
every device).

**Rack and Wall views became Room views (2026-11).** If your install had them,
the update converted every one: a room's Rack and Wall views became one Room
view (with the oldest one's name), its walls became junction boxes, and a Rack
item that hung on a wall became a rack in the room. No description changed. The
**Events** page has one *Topology views converted* entry per Room view, naming
what was folded together and any device that had been placed twice (it keeps its
rack spot).

**Changing a view's mode resets it.** Polaris first shows what the change
removes: placed devices, group polygons, the uploaded background, racks and
junction boxes. If you accept, the view starts again in the new mode with the
default device types (a Room view with no racks or junction boxes yet). The name is kept, and location
codes already written to device descriptions stay
([rule 149](Business-Rules#rule-149)). Finish editing first: the change is
refused while the view has unsaved edits.

### Endpoints under a switch

Each switch's info panel lists the endpoints learned on its ports (a count and
the 25 most recently seen), and the search box finds an endpoint and pulses
its switch. A device is placed under the switch the dependency tree resolved
for it — so when several sites name a switch "IDF-1", each site's panel shows
only its own devices ([rule 91](Business-Rules#rule-91)). A device whose
switch name is shared and that nothing could settle is left off the panel
rather than shown under the wrong site.

The header search works the same way from any page. Search for a server,
workstation or printer and its Device Map entry opens the topology of the
FortiGate its **dependency tree** ends at — the same chain its asset page
shows. A device built at one site and shipped to another opens the site it
sits at now, even when its last DHCP lease came from the site it was built at.
Only a device with no dependency path to a gate falls back to the gate that
last gave it a DHCP lease. If the tree's gate is not pinned on the map, the
search opens the device's asset page instead.

---

## The Site Map widget

A different surface: the **Site Map** dashboard widget is a geographic map of
monitored **sites** with status dots and **live weather radar** (proxied
server-side, with a direct-CDN fallback).

The **Device Map** widget is the gate-level map: double-click a gate for its
read-only topology, or pick a single gate in the widget's gear to show only
that gate's topology ([Dashboard → Device Map widget](Dashboard#device-map-widget)).

On both widgets the sun / moon basemap button sits in the map's top-left
corner, above the zoom buttons, as on this page. The Site Map's **°F**,
**Radar** and **Loop** buttons, and fullscreen, are at the top right; a button
that is on looks pressed. Like the rest of the map's buttons and its legend,
they follow the app theme.
