# Tech stack — frontend rendering libraries

The Tech Stack table cells CLAUDE.md used to carry in full (the screenshot and graph-layout cells moved verbatim 2026-09-06; the table now holds one line each).

## Mapping (Leaflet + OpenStreetMap tiles)

Every geographic surface draws its basemap from **one host, one URL**: `https://tile.openstreetmap.org/{z}/{x}/{y}.png`. The OSM tile usage policy permits that URL and no other — the older `{s}` a/b/c subdomain form spreads a single viewport across three hosts instead of one multiplexed HTTP/2 connection, and OSM's operators read it as a policy violation and answer with the "Access blocked" tile image in place of the map. Polaris shipped the subdomain form until 2026-09-15, when a personal install's maps came back blocked while the maintainers' production install — same code, different viewer egress IP — kept rendering.

**Satellite imagery is the one sanctioned second basemap, and it never reaches the browser as a second host.** OpenStreetMap has no aerial imagery, so the topology view's Topology canvas offers a Map | Satellite switch ONLY when an operator configures a provider — an ArcGIS integration's Basemap tab, which wins, or Server Settings → Customization → Satellite imagery (business rule 183; `satelliteTileService`). The browser loads those tiles from `/api/v1/map/satellite/{z}/{x}/{y}` on its own origin — the server fetches the provider with the operator's sealed key — so `imgSrc` is unchanged. Never add a provider host to the CSP or hardcode a satellite URL in a page.

Four files declare the URL and they move together: `public/js/map.js → applyBasemapTheme()` (Device Map), `public/js/mobile/map-tab.js → applyBasemapTheme()` (phone Map tab), and `public/js/widgets/deviceMap.js → applyBasemap()` + `public/js/widgets/siteMap.js → applyBasemap()` (the two dashboard widgets). `src/utils/securityHeaders.ts → buildHelmetOptions()` whitelists exactly that host in CSP `imgSrc`, deliberately **without** a `*.tile.openstreetmap.org` wildcard, so a reintroduced subdomain form fails loudly at the CSP instead of quietly earning another block.

**The gate is the `Referer` header, not the URL and not the IP.** Measured 2026-09-15 with curl from the corporate network: the same tile URL returns a real tile when a `Referer` is sent (on the `a.` subdomain too) and the "Access blocked" image, with an `x-blocked: Access denied` response header, when it is not — OSM blocks every referer-less request outright. Polaris does its part: `src/utils/securityHeaders.ts → buildHelmetOptions()` sends `Referrer-Policy: strict-origin-when-cross-origin` (on OSM's accepted list), every layer renders the `© OpenStreetMap contributors` attribution, and `public/sw.js` registers no fetch handler, so the PWA never re-requests a tile the browser has cached. So when an install on current code still shows blocked tiles, the Referer is being dropped between browser and OSM — almost always a **reverse proxy in front of Polaris appending its own `Referrer-Policy: same-origin` / `no-referrer`** (SWAG's `ssl.conf` hardening block, Nginx Proxy Manager advanced config, Traefik/Caddy/Cloudflare header rules; browsers apply the *last* Referrer-Policy value they receive, so the edge wins), less often a browser privacy extension, rarely an IP-level block. That is why `deploy/nginx/polaris.conf` and `polaris.conf.template` carry a comment forbidding a Referrer-Policy at the edge, and why `docs/INSTALL.md` has the operator-facing section "Map tiles come back as Access blocked". Diagnose with DevTools → Network → a tile request's `Referer` header, or `curl -sI <polaris>/login | grep -i referrer-policy` (one line, `strict-origin-when-cross-origin`). **Never** by pasting a tile URL into the address bar: an address-bar navigation carries no Referer and shows the blocked image on every network, including ones where the map works — the home install's first diagnosis went wrong on exactly that.

Dark mode is the same tiles under a CSS filter (`.polaris-basemap-dark` in `public/css/styles.css`, `.sitemap-dark` for the widget flavor), never a second tile source: CARTO's Dark Matter served the dark half until CARTO began requiring an API key on its basemap CDN. That history is why the rule is *one unkeyed host* — moving to a keyed provider, or making the tile URL an operator setting (offered and deferred 2026-09-15), is a design change across all four files plus the CSP, not a drop-in swap.

## DOM screenshots (html-to-image)

html-to-image (bundled under `public/js/vendor/`) — SVG-foreignObject capture of the asset-details active tab at a canonical 1100px width (independent of the operator's slide-over size), driven by a section-picker modal (per-section include/exclude via `data-shot-section` wrappers, hidden-interface reveal, temporary chart-range swap with guaranteed restore); CSP `connect-src` whitelists the Google Fonts hosts so webfonts embed into the PNG. The same capture backs the header's PDF button (`_saveCaptureAsPdf`, paginated letter-portrait via jsPDF). **A fixed-height scroll region inside the tab is captured at its visible size** (the clone freezes computed heights), so a region whose content must appear whole marks itself `data-shot-expand`: `_expandShotRegions(panel)` releases its inline height / max-height / overflow before the settle delay and the capture's `release()` restores them exactly, on success and failure alike. The Manufacturer cards carry it whenever they have a layout height. Any new fixed-height card or list whose rows matter in a screenshot should carry it too, never a stylesheet `!important` rule, which would also override the live layout. The Events tab swaps Screenshot + PDF for an asset-scoped CSV/PDF Export dropdown instead. The mobile SPA reuses html-to-image for the asset sheet's header Screenshot button (natural-width capture, share-sheet → clipboard → download delivery)

The per-table camera buttons use the same library (`_screenshotTableEl`), capturing the live `<table>` element — never its scroll wrapper, which would clip everything below the fold — at its current rendered width, on the backdrop of the first ancestor that actually paints, composed under a label + hostname title strip. A synthetic canvas that re-drew each cell's TEXT held that job until 2026-09-21 and survives as the fallback (`_screenshotTableElText`); the two paths and the `data-shot-text` / `data-shot-color` contract that only the fallback reads are in polaris-ui-canon → canon-tables-lists.md.

## Graph layout (Cytoscape.js column solver, dagre fallback)

Cytoscape.js for the Device Map topology modal; nodes positioned by a deterministic Dijkstra-weighted **column solver** (`computeTopologyColumns` in `topology-render.js`). Column **anchors** (FortiGate + switches + branch APs — mesh roots / bridged-switch parents) land on even columns by weighted depth; **leaves** (wired endpoints, wireless stations, and *terminal* managed APs) hang in the odd column right of their parent. Rows come in two passes: a **nearest-free-slot packing** pass over the anchors (first anchor child continues the parent's row so chains stay flat; every other anchor scans downward from just below its parent's row for the first lane where its whole footprint fits — its own cell, the spine chain that inherits its lane into later columns, each chain member's planned AP block, the **spine-edge cell** (leaf column, own row) every continuing member's links leave through, and the **corridor cells** a child four or more columns from its parent runs through along its own row — so rows pack tight near the spine and spread only where subtrees congest, instead of every subtree pre-claiming a disjoint band), then a leaf pass that slides each parent's leaves as one **contiguous window** starting at the parent's row (one below it when its spine continues), blocks ordered by parent row — so a switch's APs line up directly beneath it, grouped together, never split apart or interleaved by another switch's APs. **Fan-out edges** — any edge between two nodes two-plus columns apart on different rows (a switch to its non-spine child switches, a mesh root to its leaves) — are drawn orthogonally, not diagonally: an L hugging the shallow end — a turn in the gutter HALF a column along, then along the deep end's row through the leaf column. The turn sat at 1.5 columns until 2026-10-16, which ran the edge along the shallow row beside the switch's straight spine link, so two child switches read as hanging off one port; at 0.5 the spine's port label sits right of the L. Off the grid (the level layout, a saved layout, a drag) the 0.5-column turn can cut across the shallow switch's own AP lines (operator screenshot 2026-11-09: an uplink rising out of House MCC through the line to its AP), so the routing wrapper's `retuneFanOutTurns` slides any crossing turn to the nearest clear spot along the span, drawn as `segments`; a clear turn keeps its taxi. Where any bent or shared link's label goes is `refreshBentEdgeLabels` (below), not Cytoscape's midpoint. The leaf pass dodges the deep-row run through the leaf column (`edgeLaneAt` → `fanOutLaneAt`, which answers the deep row for every crossed column), and the anchor footprint reserves the corridor cells past it; `markFanOutEdges(cy, columns, {colSpacing, orientation})` stamps the matching `taxi` geometry (`isFanOut` / `fanOutDir` / signed `fanOutTurn`, measured from the shallow end) after the preset layout on both surfaces — `orientation` is `"horizontal"` on the desktop and `"vertical"` on the phone, which transposes the grid. Before this, a sibling's spine edge sliced through the row an earlier sibling's last AP was planned for and the leaf pass slid the whole AP block rows away from its switch. A **mesh / bridge leaf's** only bogus edge is the parent → leaf uplink (the same test `buildTopologyElements` drops by); its own downstream edges — a bridged switch's wired FortiAP, a switch chained behind it — stay, and physical verification flows through mesh and bridge edges, so nothing behind an AP is orphaned into the stray rows or exiled as a FortiLink fallback. **Location codes** (`a:`/`b:`/`f:`/`r:`/`jb:` = area/building/floor/room/junction-box, parsed from device descriptions/notes by `src/utils/locationCodes.ts`) additionally cluster non-spine sibling anchors sharing an area (then building, then floor, then room, then junction box — `stableBucketByTiers`; fallback-exile roots and each parent's leaf block are ordered through the same tier chain, so room/jb co-members take contiguous lanes and their hulls come out as tight bands) into adjacent row bands, and draw **grouping hulls** as synthetic bottom-layer Cytoscape nodes (nested rounded rectangles color-coded per level — area rose > building sky-blue > floor violet dashed > room green > jb amber dashed, fitted inside-out with a sibling-separation sweep so shapes never overlap; plain nodes, not compound parents, so `cy.png()` screenshots capture them); when any device carries `b:` or `f:`, the modal offers a one-row-per-level drill-down switcher (**Base** — the whole site, view key `flat` — alone on top; then the **area view** chips plus any area-less building, or just the **building views** on a site with no areas; under a selected area its buildings; under a selected building its **floor view** chips, per (area, building, floor); every chip on the selected path lit — `viewSwitcherRows`) with dashed **portal** stubs where a member's edge crosses views (tap → jump; `computeFloorViews` / `partitionElementsForFloor`) — the FortiGate itself appears only in Base and its own tagged views, a dashed `isRootPortal` stub (`→ Base: <FG>`) standing in for it, and rooting the solver, in a view where a member links to it DIRECTLY — only there (2026-11-07: a stub in a view whose switches reach the FortiGate through Gate House read as a direct link). Members with any link out of the view carry `viewEntry`. **Group stubs** (2026-11-07, operator: "each group should connect back to the group of the previous level and next level"): every member link leaving the view lands on ONE stub per neighbouring GROUP (`portal:group:<view key>`, `_groupRefFor`: the far end's group at the view's level, else its nearest coded group, else `flat` = "Base") — `isUpstreamPortal` + "← X" when the far end is shallower than the member on the WHOLE-site solver (`computeTopologyColumns(elements)` inside the partition), else "→ X"; one line per member link. `computeTopologyColumns` on a FortiGate-less view roots on an invisible `__view_anchor__` joined to every upstream stub and FortiGate stub (so they share the first column), else to the `viewEntry` members; a lone FortiGate stub still roots by itself. The anchor is excluded from the result. **Stubs in a saved layout** (operator exports, 2026-11-07): a view saved before group stubs existed placed a new stub at its EMPTY-map spot — meaningless in the saved frame, and twice exactly on a device — so `applySavedPositions` puts an unsaved stub two columns left (a "←" / FortiGate stub) or right (a "→" stub) of the saved devices it links to, on that device's row, and `separateNodes` now counts stubs as taking space (`_isLayoutDevice`). Evaluate layout changes against the operator's anonymised exports by REPLAY (rebuild the view from the export, lay it out fresh, route, re-export, measure) — a picture of a saved layout mixes old and new code. **Operator-drawn connection lines** (`public/js/topology-edge-editor.js` → `attach()`, desktop modal only): dragging a line adds a selected bend, clicking it shows bend dots + an end-point ring per device that slides around the device outline (an undrawn line shows the corners the router / fan-out gave it as bend dots — `renderedCorners`; moving or deleting one seeds the whole shape first via `seedFromRendered`, 2026-11-09), Delete removes the selected point; a drawn line is `customPath` and the inter-group router leaves it alone. The router (`routeInterGroupEdges`) never places a bend inside either end device (`_nodeClearance`: outer radius + 6 px): Cytoscape cannot find where a segment starting inside a node leaves it, marks the edge `badLine` and draws NOTHING, leaving only its selection handles. A run fanned a few px off its target's row therefore steps back to that row just before the target instead of jogging inside it (pinned by `tests/unit/topologyRouteBendClearance.test.ts`). Its geometry is saved in the view's layout blob as `edgepath:` entries keyed by kind + source + target (element ids are payload indices), so Save / Reset need nothing of their own; the handles are `noExport`, which `graph-export.js → readScene` skips. **The modal opens view-only**: a dashboard-style Edit button (pencil / Done check, `#topology-edit`) switches on dragging, line editing and the edit-only corner tools — Grid, Snap devices, Snap line points, and Save / Reset / Undo / Redo in a column under Edit (map.js → `_ensureTopologyCornerTools` / `_applyTopologyEditMode`; the full inventory is in polaris-change-impact → file-map/public-2.md). Lines are always straight between their points (a curved Photoshop-wing mode was built and removed 2026-10-26). **No two devices on one spot**: every device move — drag release (after snap), a box drag's `free`, Snap devices' re-snap (live view AND the arithmetic snap of other views' blobs), and the saved-position restore at `layoutstop` — runs `topology-render.js → separatePositions` / `separateNodes` (via map.js → `_separateDevices`): bodies (`width()` × `height()` — NOT outer: a selected device's thicker border grew its footprint 46 → 49 px and blocked a nudge; NO clearance — the snap cells are 65 px squares and any two devices on neighbouring cells must both fit) overlapping = one spot; the moved device steps to the nearest free offset in whole snap cells (snap on) or thin-line cells (snap off), the one already there and every unmoved device hold; boxes, portals and line handles are not devices. A new place a device can move must call it too. **Arrow keys** (edit mode, map.js → `_nudgeSelection`) move the selected devices — else the selected bend handles — by one 65 px snap cell (Snap devices) / one thin-line cell at the drawn split (Snap line points) / 1 px, Shift 10 px; a device step hops over occupied cells via `separatePositions`. The move runs the drag pipeline (`grab` → position → `free` → `dragfree` emitted by hand, so the edge editor carries bends and dragfree saves), then `_layoutHistoryFlush()` closes the undo step synchronously — the 0 ms `_layoutHistoryRecordSoon` timer folds two fast presses into one step otherwise (seen in Chromium). **Location-box names sit INSIDE the box, under the top wall** (2026-11-06; until then centred above it): stylesheet `node[isLocGroup]` keeps `text-valign: top` and pushes the label down with a positive `text-margin-y` (`LOC_LABEL_MARGIN_Y`), and `_layoutLocationGroups` tops each named box with `LOC_LABEL_BAND` + `LOC_LABEL_GAP` (34 px) INSTEAD of the level's padding — so nested walls step a uniform 34 px at the top, while sides and bottom keep the per-level pad (42/34/26/18/12) and widens a box narrower than its estimated name width (`_locLabelMinWidth`) — change the three together. The box fit still ignores DEVICE labels (`includeLabels: false`), so a nested box can start just under the name of a device above it. **Two Cytoscape traps** this surface hit, both invisible to headless unit tests: (1) never snap a GRABBED node's position inside its `position` handler — Cytoscape moves a grabbed node by the pointer delta since the last event, so per-event snapping discards every sub-half-cell move and the node freezes; accumulate the raw drag position and snap that (the editor's `dragRaw`); (2) a press on an EDGE that code turns into a drag is still a CLICK to Cytoscape on release (edges are not grabbable), so `selectionType: "single"` selects what is under the pointer and drops the rest — re-assert selection in a `setTimeout(0)` after `tapend`. Verify drag work with the CDP mouse harness in small steps, logging every step. Every site — coded or not, so the first code never switches layouts — gets the **level layout** (`computeGroupedLayout`, 2026-11-06; replaced the quotient layout, whose box order came from flat-solver LANES that tier clustering reshuffles on every code change and whose shelf packing wrapped at the tallest box, so one description edit moved everything). A device's level is its flat-solver `depth`; a box's level is its shallowest member's; boxes nest a > b > f > r > jb by the same scoped keys `renderLocationGroups` draws. Inside every box (and the site) items are placed branch by branch (BFS over the upstream tree, `_upstreamMap`: nearest strictly-shallower linked device, MCLAG excluded), each at x = its upstream device + one cell per level (global depth ranks, `_levelRankMemo`) and on the upstream's row, else the CHEAPEST free spot — cost = cells right + cells off the row (up costs a hair more than down) — past, below or above what blocks it. **No site-wide columns** (2026-11-07): with them, column x cleared the widest item of the column before, so one wide area pushed every deeper item on the map past its right edge, far from its uplink (operator screenshot: towers fed from Gate House strung out past Depot; 47.5 → 26 cells wide and total link length 371 → 173 on a synthetic site of that shape). Among one upstream's children the SPINE claim goes first (a child with children of its own, else one that skips a level), so a switch chain keeps one flat row; a straight same-row link becomes a CORRIDOR nothing may sit across, and a device that links OUT of its box keeps its row clear to its right (OUTBOUND), so no straight link runs through a device. Devices with no link at all go in a strip under the site. **The layout fits its window's shape** (2026-11-07, operator: a deep site came out as a tall column on a 16:9 screen): a cell off the row costs `rowWeight` cells right, and `computeGroupedLayout(elements, { aspect })` runs the whole layout once per `LEVEL_ROW_WEIGHTS` (1 … 9) and keeps the run whose device-centre span (+1 cell each way) is nearest `aspect` in log ratio, ties to the lighter weight (shorter links). Each surface passes its graph container's width / height through `layoutAspect(el)` — the desktop modal `#topology-graph`, the phone `#topo-graph` (portrait → tall), the widget its tile; none / a zero-size container → 16:9. Seven runs cost ~25 ms on 65 devices. `routeInterGroupEdges` scores a second route family besides out-the-side-facing-the-target: out the source box's TOP or BOTTOM (from the device's column or a lane beside it), so a target just below a wide box is a short drop, not a trip out the far wall and back. **Bundling** (operator sketch, 2026-11-07: "only stack in the middle, and only lines from roughly the same source to the same destination"): the router PLANS every inter-group edge first, then assigns geometry over all of them — a BUNDLE (source top box + exit kind (a top/bottom exit per source device) + left/right + up/down) shares ONE trunk x exactly; a different bundle's trunk or lane block that would come within `BUNDLE_GAP` (22 px) over a shared stretch steps away; inside a bundle, members whose corridors coincide take their own `LANE` (16 px), nearest target nearest the targets; the k-th link out of / into one device is fanned `END_FAN` (12 px) with a stub just outside the icon, so every line can be hovered at its device. The level layout keeps EVERY same-row link between placed devices as a corridor (not only the upstream link — `neighborsOf` / `linkedPlaced`) and marks a device OUTBOUND for any link leaving its box to a device as deep or deeper, and an item whose upstream is OUTSIDE its box INBOUND (its row reserved from the left: a second switch fed from the same outside switch otherwise landed on the first one's row with its link running through it — the operator's MIX57/PUG8), so no device sits on another link's straight line. Spacing is what boxes DRAW (`_levelSep`: two walls' reach + `LOC_GROUP_SIBLING_GAP`, rounded up to half cells — devices stay on the 65 px snap grid; `_levelLinkSep` for a link through a column). Nothing reads flat-solver lanes, so tagging one device moves only the boxes it joins/leaves and what stacks after them (browser-measured: tagging one switch into an area moved only that switch). Saved layouts go through ONE helper on all three surfaces: `applySavedPositions(cy, saved, elements)` pins saved devices and places an unsaved one at its level-layout offset from its nearest saved upstream ancestor; `renderLocationGroups(cy, { fixedIds })` then never pushes a box holding a pinned device. Change the layout and `markFanOutEdges` / `routeInterGroupEdges` together — both read the same {depth, lane} grid. dagre + cytoscape-dagre (bundled under `public/js/vendor/`) remain the fallback when there's no FortiGate root

**The graph's palette is APP-themed, and its stylesheet is not reactive.**
`topologyStylesheet(family)` in `topology-render.js` takes a theme FAMILY — `"dark"` or
`"light"`, never a theme id — and is evaluated once per render. Two rules follow. First,
the family must be the one the *canvas* is painted in: `.topology-graph` paints
`--color-bg-secondary`, an app-themed token, so the desktop modal derives it from
`isLightTheme()` (`appThemeFamily()` in `map.js`). It used to take the per-user **basemap**
preference on the theory that one toolbar toggle should drive the map and the modal
together — but the topology modal has no basemap, so a nightfall operator who preferred
light OpenStreetMap tiles got `#1a1a1a` node labels on a `#0d0d1a` pane. The basemap toggle
now leaves the modal alone. Second, because nothing re-reads the stylesheet, any palette
input that changes under an OPEN modal has to re-render it: `map.js`'s `data-theme`
observer calls `repaintOpenTopology()`, and the phone's topology tab does the same.
`topologyStylesheet` also resolves anything that isn't a family from the document's own
`data-theme` rather than falling through to the light branch, so a caller that passes an id
degrades to the right palette instead of the opposite one.

**Links are coloured by speed and signal, not by kind** (operator design 2026-11-06, approved
on the "Device Map link colors" canvas). Every link is `EDGE_COLORS[family].neutral` until it
has something to say. `markLinkClasses` (run by `buildTopologyElements`) stamps a wired link
`linkSpeed` = `linkSpeedClass(min of the two ends' srcIf/tgtIf.speedBps)` — `10g` (≥ 10 Gb,
aggregates included) / `5g` / `2g5` / `1g` / `100m` / `10m` / `unknown` — and a mesh link
`meshSignal` = `meshSignalClass(signalDbm)` — `good` ≥ −65 / `fair` ≥ −72 / `weak` ≥ −80 /
`poor` / `unknown` (no reading — the neutral dashed line, its own "Signal not reported"
legend row). The Wireless table's client dBm is coloured on the SAME bands
(`PolarisAssetShared.wifiSignalSeverity`: fair / weak / poor → warning / serious / critical,
frontend-shell.md); `tests/unit/wirelessTable.test.ts` holds the two equal — move a band
here and the client colouring moves with it. `good` is GREEN (`EDGE_COLORS.good`, `#22c55e` dark / `#16a34a` light — operator
request 2026-11-10; until then it was drawn neutral like `unknown`). The stylesheet has one rule per class
(colour + `LINK_SPEED_STYLE` weight; 10 Mb a round-capped dot pattern); how a link was found
(isIface / isLldp / isApLink / controller) no longer has a colour and lives in the tooltip.
**Signal hues are reserved for signal** — no speed may take green / yellow / orange / red
(the 1 Gb teal is the nearest; the palette test enforces the warm three). MCLAG stays dashed in its speed's colour; the ring halo is
`EDGE_COLORS.halo` (white / near-black — yellow was given to signal). The server side:
`attachIfDetails` covers bridge and MCLAG edges too, and a mesh leaf's station row carries
`signalDbm` / `noiseDbm` / `band` / `channel` / `channelWidthMhz`
(`topologyGraphService → meshLinkDetail`, the root AP's `AssetApRadio` for channel and width;
signal only exists where the controller's REST overlay ran). The tooltip
(`edgeTooltipHtml` → `_speedTipRows` / `_meshTipRows`) writes every value out in words, so
colour is never the only carrier.

**Device types and saved views (business rule 147).** `buildTopologyElements(data, { shownTypes })`
(desktop modal only — the phone and the widget call it without opts and keep the backbone)
drops a hidden switch / AP / cross-site type with its links and adds every payload `endpoints`
row of a shown type as a `role: "endpoint"` node (`assetId`, `assetType`, health colour,
location codes) linked from its `switchId` by an `isEndpointLink` edge labelled with the port;
the column solver already treats endpoints as leaves. `siteDeviceTypes(data)` feeds the
sidebar's Device types rows. In map.js the view on screen (`topoState.viewId`) scopes every
layout key through `_activeViewKey` → `_viewScopedKey` (`v:<id>` / `v:<id>|<location key>` for a
saved view, the legacy keys for the default), so save / load / checkpoint / reset need no view
logic of their own; "snap other views" only touches `_layoutKeyBelongsToCurrentView` keys. A
view-level change in edit mode is staged in `_editStaged.viewPatch` and lands as ONE
`PUT …/views/:id` in `_commitEditSession`; a Topology or Room view renders through
`_renderModeCanvas` → `window.PolarisTopologyPhysical` / `window.PolarisTopologyRoom`, handed
`_modeCanvasContext`. **The Room canvas (`topology-room.js`, rule 156)** is a host for two parts —
`topology-rack.js` (racks) and `topology-wall.js` (junction boxes) — mounted side by side in
`.topo-room-strip`, whose CSS takes the parts' own strips out of absolute positioning and scrolling.
It gives each part a copy of the context with `historyPushed` (one undo order across both: the
composite records which part changed and undoes that part) and `placedElsewhere` (a device in one
place), and builds the one Device List from each part's `whereIs`. A new Room-view feature that
needs both parts goes through those hooks, never by one part reaching into the other.

**The Topology canvas (`topology-physical.js`)** is Leaflet, not Cytoscape: one module owns a view's
map (OSM through the single tile host, or the uploaded image on `L.CRS.Simple`), its polygons,
placed markers and links, and reaches map.js only through the context. map.js routes the shared
corner tools to it (`_modeCornerTools`: the Layer 2 row minus grid / snapping, plus its edit-only
Background and Draw polygon buttons; Save, Load, Undo / Redo, Export and Mouse controls branch on
`_modeInstance()`), adds its Not placed / Placed lists to the details pane (`sidebarHtml` /
`wireSidebar`, HTML5 drag with the `application/x-polaris-asset` type), and commits through
`_commitModeCanvasSession`: `beforeCommit` (lands a polygon Reshape still open — its corners otherwise reach the polygon only on a map click, so the check mark saved the old shape until 2026-11-18 — then the OSM centre + zoom; leaving edit mode drops an open reshape), the rule-148 summary
(`_confirmLocationCodeChanges`, z 1300, "Save the view only" for a caller without `assets:write`),
`_commitEditSession`, then `POST …/location-codes` and a silent refresh. Export there is a
picture of the canvas (`captureMapCanvas(el)`), not the Cytoscape PDF / Visio writers.
The canvas opens on the view's saved OSM centre, else the FortiGate's latitude / longitude at
zoom 19, and a `ResizeObserver` on its map box calls `invalidateSize()` (rAF-debounced,
disconnected in `destroy`): Leaflet watches only the window, so a box that grew after mount (the
modal settling, the details pane filling) left the map pinned at its top-left and a new view
opened beside its gate, not on it (until 2026-11-24; `tests/unit/topologyPhysicalResize.test.ts`).
**The Wall canvas (`topology-wall.js`)** is plain SVG in inch units, one `<svg>` per wall with a
`viewBox` of the wall's inches (so geometry never converts), redrawn whole on each change. Two
traps it hit: a gesture must re-find its board on every pointer move (a redraw replaces the SVG and
a detached one measures 0 × 0, so every inch became Infinity), and every mode canvas must read
`window.PolarisTopologyRender` inside `render()`, never at file load (map.html loads it after the
canvases). A Room view's parts stage the room's codes plus the rack's `ra:` or the box's `jb:`
through `ctx.stageLocationCode` (with `levels`, rule 148(a)), the rule-148 Save summary.
**Floor layers** (`topology-physical.js`, rule 152) keep the canvas's code shape by making
`state.placements` a property accessor onto the CURRENT floor and `layerPolys()` the only
polygon list hit-testing reads; `state.background` is the GROUND (floor 0's background) only.
**Stacked floors (rule 152(a))**: levels are numbered from 0 internally, but every LABEL goes through `floorNumber(level)` (ground reads "Ground (floor 1)" / "floor 1 · ground", matching the `f:1` code), never the raw level. The ground is floor 0 too — `groundPanes()` (Leaflet's `tilePane`, plus the `ground_plan` pane the site-plan overlay is created in) get floor 0's look in `applyFloorLook` / `applyOrigins`; a new ground layer must go in one of those panes or it stays at 100 % on every floor. Every floor is drawn at once, each in its own Leaflet pane
(`floorPane`: an SVG renderer and a layer group per floor, z by level) so `applyFloorLook` fades
a whole floor with one CSS opacity (no zoom between floors since 2026-11-16: `floorLook` returns
`scale: 1`; the `scale()` / `screenOrigin` plumbing is left at identity). Changing floors never rebuilds the map
(`setLayer` eases the panes; `buildMap` runs only when the ground changes). A floor's plan is a
`PlanOverlay` (an `<img>` positioned by a CSS `matrix()` from three corners) and its devices /
polygons convert through `localToLatLng` / `latLngToLocal` (plan units ↔ ground: EPSG:3857 metres
on the map, map units on an image ground). Links between floors are drawn in the unscaled
`floor_links` pane through their bends (`linePoints` with `devCenter`, each end on its own floor) as 12 fading slices of the path (`slicePolyline`) plus one invisible hit line that carries the hover card and the same bend gestures as a same-floor link (`editableOn`: from either end's floor). Their paths are stored with the GROUND's placements (`CROSS_STORE` = 0 — every floor shares the ground's coordinates now floors don't zoom), so `savePaths` stages `allPlacements` when the viewed floor is another; `crossLive` carries a dragged path until it is saved. They are
redrawn per frame during a floor change (`tickCross`). The basemap switch is `setBaseMap` — a
second `setLayer` in the same scope once shadowed it. Layer 2 must skip the new
`topo|L<n>` layout keys (`_layoutKeyBelongsToCurrentView`), or a floor layer's placements
read as a Layer 2 layout.
**Room outlines and draw order** (`topology-physical.js → roomHulls / drawRoomHull`): the devices on
a floor whose codes share area|building|floor|room get a rounded convex hull (`roundedHull`, a
`HULL_PAD_PX` circle round each device), derived on every `drawFloor` (never stored, never
interactive, never a code write) and padded in screen pixels, so `zoomend` redraws the floors.
`drawFloor` sorts drawn polygons and outlines by SCREEN area, largest first, so a smaller shape
is always on top; anything that moves a device (`dragend`, `place`, `removePlacement`) redraws
its floor rather than one marker so the outlines follow.
**Room and junction-box polygons are containers** (rule 148(b); the picker draws only areas, buildings and rooms since 2026-11-18 and lists a room's occupied racks / junction boxes under it, unpickable — rule 148(d), `holdersFromData` / `pickerCodes`): `isContainer`, `containerFor` /
`containedIn` per floor draw (the innermost container holding the placement), `addMarker` skips a
contained device while viewing and marks it `.is-contained` (faint) while editing, `devCenter` ends
its links at `polygonMiddle`. A draw creates the Room view (`createContainerView` → `ctx.createView`)
and stores `viewId`; a view-mode `dblclick` on the shape opens it (`openContainerView` →
`ctx.openView`; the Device Map widget's read-only context has no `createView`, so it only opens).
**Nearby devices cluster while viewing** (operator request 2026-11-17, the Device Map's FortiGate
pattern): `drawFloor` gives each floor an `L.markerClusterGroup` (`makeCluster`, `clusterPane` the
floor's pane, `maxClusterRadius` `CLUSTER_PX` 30, no zoom-on-click; a click spiderfies and the
bubble is hidden under the fan) that the icon markers join (`clusterOf[level]`). The bubble takes
the worst member's health colour (`clusterIcon` → `worstColor` over `POLARIS_HEALTH_COLORS`) and
lists the names in its title. The name labels are not clustered: `syncClusterLabels` hides a
clustered device's name and moves a fanned-out one's to its leg's end, on `animationend` /
`spiderfied` / `unspiderfied`. Editing builds no cluster group (every device stays draggable);
`setEditing` redraws on a change of mode. The Device Map widget's read-only canvas clusters too.
**Device names on the Topology canvas** are markers of their own (`labels[id]`, `.topo-phys-label`
→ `.topo-phys-name`) in the device's floor pane, beside its icon marker (`markers[id]`) at the
same point: `zIndexOffset` `LABEL_Z` puts every name over every icon, and hovering a name or its
icon lifts that name to `LABEL_Z_HOVER`. A name is its device: both markers carry the same click /
dblclick / contextmenu / drag handlers, a drag of either moves both, and `paintSelected` /
`paintDragging` / `removePlacement` / `place` treat the pair together (operator request
2026-11-17). Inside the icon's element a name could never sit over a later icon, and it took no
mouse.
**What the Topology canvas shows while viewing** (the eye corner button, `viewOnly: true` →
`data-view-only`, hidden in edit mode by map.js → `_applyTopologyEditMode`; operator request
2026-11-17): `vis` holds Show for devices / groups (drawn polygons + room outlines) / links, Labels
for devices and groups, and `arcLabelsOff` per ArcGIS layer. It lives in localStorage
(`polaris.topology.visibility.<viewId>`, try/catch), a per-viewer convenience, never staged.
`visOn` / `labelsOn` / `arcLabelsOn` answer true while editing, so the edit session always sees
everything. Hiding a kind skips it in `drawFloor` / `addMarker` / `addLine` / `drawCrossLinks`.
Hiding labels is a class on the map element (`vis-no-device-labels` / `vis-no-group-labels`)
plus `.is-hover` on the hovered object's label: a device's via `lift`, a polygon's tooltip on
the shape's mouseover, a room outline's by `hoverOutlines`, a rAF point-in-ring test, because
outlines take no pointer. ArcGIS labels pass `labelsShown` into
`PolarisTopologyArcgisLayers.create`: off means the sticky hover tooltip. Its `layerList()` feeds
the panel, and showing or hiding a layer goes through `setShownArcgisLayers`, which is
session-only while viewing, as in the sidebar. The panel is a `.btn-dropdown-menu.open.topo-vis-panel` on
`<body>`, beside the button. Esc and an outside pointerdown close it, and so does any change
of edit mode.
**Ring outline**: `edgeLineStyle` returns `halo` (the Layer 2 `line-outline-color`, `EDGE_COLORS[…].halo`) for a link with `inLoop`; the canvas draws it as a line `width + 4` UNDER the link (`linkHalos[id]`, kept in step by the `setLatLngs` wrapper; links between floors get faded halo slices).
**Connection hit lines**: every same-floor link is a drawn line (not interactive) plus an
invisible hit line `HIT_PX` (18) wide (`linkHits[id]`) that carries the hover card, the press
and the click. `line.setLatLngs` is wrapped so the hit line follows every redraw. Links between
floors use the same width.
**Links on the Topology canvas** reuse Layer 2's pieces: the hover card is
`PolarisTopologyRender.edgeTooltipHtml` over a HEADLESS Cytoscape graph of the canvas's own
elements (`tipGraph`, built on first hover; `linkTipHtml` — both now topology-render.js's shared `linkTipGraph` / `linkTipHtml`, which the Room view's rack cables use too, with `linkHoverIds` for what a hover lights), shown with map.js's
`#topology-edge-tooltip` via `ctx.linkTip`. Never a stand-in object: `_loopTipRows` walks the
graph (`linkHoverSet` → `cy.collection()`), and a two-method stand-in threw on every wired link
on a ring, so those links showed no card while wireless ones did (fixed 2026-11-17; without
Cytoscape the stand-in remains, with `inLoop` dropped). Bends and end
points are Layer 2's `edgepath:<pathKey>:b<n>` / `:s` / `:t` keys (`PolarisTopologyEdgeEditor`
`assignPathKeys` / `parsePaths` / `serializePaths` / `insertIndex`) stored in the FLOOR's
placement blob: bends in plan units (so they follow `PlanOverlay` adjustments), ends as a unit
screen direction on a 17 px ring (`END_PX`; none stored = facing the next point). Every reader
of that blob must skip the keys: `placedIds` filters `edgepath:`, `setPlan` never converts
`:s`/`:t` (a direction, not a place). A line press disables map dragging and listens on
`window` pointer events; the click the browser fires after a drag is swallowed, and a line
click stops propagation, or the map's background click clears the selection.
**CAD floor plans (rule 182)** are ordinary plan images (`PlanOverlay` `<img>`) whose source is an SVG the server drew, so nothing new renders on the map. What is new is the maths: the image covers the drawing's extents exactly, so `cadToPlan` maps a drawing coordinate onto plan units by ONE factor (both y-up), and every placement — the drawing's GEODATA location (`geoPlan`, Web Mercator's 1/cos(lat) applied), another CAD floor's coordinates (`lineUpPlan`, two corners carried through that floor's plan) and two clicked pairs (`startPlacing`) — is `fitTwoPoints` (a uniform-scale similarity, no reflection: plan y is already up). The import dialog's preview is built with DOM calls from the server's thinned paths (never `innerHTML` of file content), one `<g data-cad-l>` per layer so a tick shows or hides it. While placing, the map's click handler hands the click to `onPlaceClick` before anything else. Adjusting (`startAdjust`) and placing (`startPlacing`) each end the other; while adjusting, `lookFor` lifts every other visible floor and the ground to `ADJUST_REF_OPACITY` (35 %), and a right-drag or a drag off the plan pans via `map.panBy` (Leaflet dragging stays off; the browser menu is suppressed while adjusting). `lookNow` reads `lookFor`, so the cross-floor links follow its opacity.
**The Rack canvas (`topology-rack.js`)** plugs into the same context and corner-tool routing
(no extra corner buttons); it is plain DOM with pointer-event gestures, and `U_PX` (20) must
match the `.topo-rack-rail span` / `.topo-rack-bay` row height in map.css.
**Rack cabling (rule 179)**: a rack is a frame — `.topo-rack-side` (two slots a side), `.topo-rack-core`
(`.topo-rack-trough` over `.topo-rack-mid`: manager, body, manager) — and its cables are ONE SVG
(`.topo-cable-layer`) appended to the rack strip, drawn from measured element boxes (`rel()` against
the strip, so the strip must be the layer's containing block: `.topo-room-strip .topo-rack-strip
{ position: relative }` must come AFTER the room rule that sets it static — the first build had it
before and every hit line sat 32px off). Only the transparent `.topo-cable-hit` lines take the
pointer; handles are `.topo-link-handle.topo-cable-handle` divs in the strip. Saved routes are strip
pixels checked by a `sig` of their ends' boxes, so the frame must never move with state: a manager or
trough turned off renders as an `.is-off` spacer, and both side slots are always laid out (blank when
viewing, dashed drop places when editing). `changed()` draws BEFORE staging so a route whose ends
moved is found stale and dropped in the same change.
**Selection and the info card** are shared by all three modes: `map.js → _selectTopologyAsset(id)`
repaints only `#topology-asset-card` (never the whole pane, so the Device List keeps its filter and
scroll) and mirrors the choice onto the canvas (`instance.setSelected`, or the Cytoscape
selection); canvases report clicks through `ctx.selectAsset`, and must ring the selection with a
class toggle, never a redraw — a redraw between the two clicks of a double-click swallows the
dblclick. A canvas's `placedIds()` limits the switch / AP lists below the card to what is on it.

Under each end's port line `_opticsTipRow` adds that port's
SFP readings (`srcIf` / `tgtIf.optics`, rule 143) — Rx at or below `OPTICS_RX_LOW_DBM` (−20,
the Interfaces table's `RX_LOW_DBM`; keep the two equal) in red, plus one line naming the end
receiving too little light; a port whose readings are all null (copper SFP, empty cage) gets
no line. Temperature goes through `PolarisTempUnit` when the page loaded it. Desktop page and widget only — the phone draws the same
colours but has no link tooltip.

**Link and location-box colours are per family** (since 2026-10-16). `EDGE_COLORS.dark` is
the 300/400 pastel set; on the daylight grounds those measured 1.3–2.4:1, so
`EDGE_COLORS.light` and `LOC_GROUP_KINDS[kind].colorLight` step each hue to its 600/700
shade — ≥ 3.2:1 on morning's `#e8d4ad`, ≥ 3.8:1 on noon's `#eae8e5` (WCAG non-text 3:1). The
neutral is the FAINTEST line in both families. Same hue per class in both families. `locGroupColor(kind, family?)` and `topologyLegendSpec(family?)` resolve the
family like the stylesheet does (`paletteFamily`, omitted → the document's), so the hulls,
their tooltip and the legend follow the canvas; `map.js`'s `data-theme` observer also
re-renders the legend body, which is otherwise filled once. Node health fills are the
monitor-state palette and are NOT remapped. `topologyColumns.test.ts` holds the stylesheet's
speed / signal rules equal to the legend's rows (colour and weight) in both families — add a
class to both or it fails. The legend's `edges` rows carry `section` (speed / signal / also),
`style` (solid / dashed / dotted) and `width`; `map.js`'s screenshot legend and export key
treat any non-solid row as a broken line.

**Port labels on bent and shared links** (operator rule, 2026-10-16). Cytoscape puts an
edge label at the path midpoint — on a taxi / routed link, a middle leg far from both
devices. `refreshBentEdgeLabels(cy)` in `topology-render.js` re-places them: one bend →
halfway along the second leg; two or more → halfway along the first leg plus a copy halfway
along the last; and never on a stretch another link runs along (within 3 px, parallel) — the
label takes the middle of the longest unshared run (≥ 24 px) of its leg, else the next leg
inward, else it is hidden (`label: ""`). Straight links keep the midpoint unless it is shared;
curved beziers are skipped. It writes per-edge bypasses (`text-margin-x/y` from the midpoint
— Cytoscape adds the margin before rotating, about the shifted point — an explicit
`text-rotation`, and `target-label` + `target-text-offset` for the copy) and keeps a
signature in `data(_bentLabel)` so an unchanged edge is never re-styled. Overlap lookup is an
axis-line bucket index, not a pass per edge pair: the pass runs once per frame while a node
is dragged (`wireBentEdgeLabels` — `position` + `layoutstop`, rAF-coalesced; both surfaces
wire it). Geometry changed by style alone must call it: the EXPORTED `routeInterGroupEdges`
does, and so does map.js's Locations-off branch that strips the routed bypasses. The PDF /
Visio export reads the shifted main label (it applies text-margin, printed horizontal) and
does not draw the target-label copy. Pinned by `tests/unit/topologyBentEdgeLabels.test.ts`.

**The side panel follows the boxes.** With the Locations chip on (`topoState.hasLocationCodes
&& _readShowLocations()`), `renderTopologyInfo` lists FortiSwitches and FortiAPs in the
boxes' nesting order — area › building › floor › room › junction box, numeric-aware names,
unlocated devices last — under one `li.topology-loc-group` heading per group
(`_sortByLocationGroups` / `_topologyLocationHeadings` in `map.js`); the chip re-renders the
panel. Chip off → the payload's order, unchanged.
