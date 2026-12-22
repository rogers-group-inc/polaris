/**
 * public/js/topology-physical.js — the Device Map topology's TOPOLOGY mode
 * (business rules 147-148): a physical canvas for one saved view.
 *
 *   window.PolarisTopologyPhysical.render(host, ctx) → instance
 *
 * The canvas is a Leaflet map: an OpenStreetMap basemap (the single tile host
 * every map surface uses), or an uploaded floor plan on `L.CRS.Simple`, its
 * natural width × height scaled to a fixed extent so any resolution behaves
 * the same (no grid, no snapping). On it:
 *   - group POLYGONS, each standing for one location group (its a:/b:/f:/r:/jb:
 *     codes, kept in display casing), drawn with leaflet-draw after the
 *     operator picks the group;
 *   - PLACED devices, dragged in from the details pane (nothing is placed by
 *     default); a device dropped inside a polygon stages that group's codes
 *     for its description (the innermost polygon wins), and one dropped
 *     outside every polygon stages nothing (rule 148);
 *   - LINKS between placed devices, drawn automatically from the same edge
 *     set and colours as the Layer 2 graph.
 *
 * map.js owns the edit session; this module only stages through `ctx`
 * (stageViewPatch / stagePlacements / stageLocationCode) and never writes to
 * the server itself, except the background image upload (which does not
 * change the view until the session commits).
 */
(function () {
  "use strict";

  var IMAGE_EXTENT = 1000;    // the long side of an uploaded image, in map units
  var DEFAULT_OSM_ZOOM = 19;  // a site, not a city (operator: "zoomed in much further")
  var OSM_NATIVE_MAX = 19;    // tile.openstreetmap.org's deepest tiles
  var OSM_MAX_ZOOM = 22;      // overzoom past the tiles for indoor placement
  // The optional satellite basemap (an ArcGIS integration's, else Server
  // Settings → Customization — business rule 183), proxied
  // through Polaris so the CSP keeps its one tile host. Asked once per page;
  // null until the answer arrives. The tile template comes from api.js so it
  // follows the API base: the /dash wallboard's Device Map widget draws this
  // canvas too, and its tiles come from /dash/api/v1.
  function satelliteTileUrl() {
    return typeof api !== "undefined" && api.map && api.map.satelliteTileUrl
      ? api.map.satelliteTileUrl() : "/api/v1/map/satellite/{z}/{x}/{y}";
  }
  var _satelliteStatus = null;
  var _satellitePending = null;
  function loadSatelliteStatus() {
    if (_satelliteStatus) return Promise.resolve(_satelliteStatus);
    if (!_satellitePending) {
      _satellitePending = (typeof api !== "undefined" && api.map && api.map.satellite ? api.map.satellite() : Promise.reject(new Error("no api")))
        .then(function (s) { _satelliteStatus = s || { available: false }; return _satelliteStatus; },
              function () { _satelliteStatus = { available: false }; return _satelliteStatus; });
    }
    return _satellitePending;
  }
  var HISTORY_MAX = 100;
  var DRAG_MIME = "application/x-polaris-asset";

  var CODE_FIELDS = [
    { field: "area", key: "a", kind: "area", word: "Area" },
    { field: "building", key: "b", kind: "building", word: "Building" },
    { field: "floor", key: "f", kind: "floor", word: "Floor" },
    { field: "room", key: "r", kind: "room", word: "Room" },
    { field: "rack", key: "ra", kind: "ra", word: "Rack" },
    { field: "junctionBox", key: "jb", kind: "jb", word: "Junction box" },
  ];
  // A Topology view's polygons stand for areas, buildings, rooms and junction
  // boxes (the floor comes from the floor layer). Rooms and junction boxes
  // joined on 2026-11-17 (operator requests): a room or junction-box polygon
  // is a CONTAINER — it replaces the outline round its devices, hides them
  // while viewing, and opens its Room view on a double-click. A rack is never
  // a polygon (racks live in Room views). Since 2026-11-18 the picker draws
  // only areas, buildings and rooms (rule 148(d)): a junction-box polygon
  // drawn before then still works, and a room's racks and boxes are listed
  // under it there, never picked.
  var POLY_FIELDS = CODE_FIELDS.filter(function (f) { return f.field !== "rack"; });
  function polyCodes(c) {
    var n = normCodes(c);
    var out = emptyCodes();
    POLY_FIELDS.forEach(function (f) { out[f.field] = n[f.field]; });
    return out;
  }
  function polyHasCodes(c) { var n = polyCodes(c); return POLY_FIELDS.some(function (f) { return n[f.field] !== null; }); }
  // ── Stacked floors (rules 152, 168) ─────────────────────────────────
  // A floor's plan image sits on the ground (floor 0's background) by
  // {cx, cy, sx, sy, rot}: its centre in GROUND units, ground units per plan
  // unit on each axis, and a rotation in degrees. Ground units are map units
  // on an image ground and EPSG:3857 metres on OpenStreetMap — both planar,
  // y up. A floor's devices and polygons are stored in its PLAN's units, so
  // moving, stretching or rotating the plan carries them with it.
  function planExtent(bg) {
    var m = Math.max(bg.width || 1, bg.height || 1);
    return { w: IMAGE_EXTENT * (bg.width || 1) / m, h: IMAGE_EXTENT * (bg.height || 1) / m };
  }
  function planToGround(plan, ext, x, y) {
    var dx = (x - ext.w / 2) * plan.sx, dy = (y - ext.h / 2) * plan.sy;
    var a = plan.rot * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a);
    return [plan.cx + dx * c - dy * sn, plan.cy + dx * sn + dy * c];
  }
  // A corner drag while lining up a plan: the OPPOSITE corner stays put and
  // only the grabbed one follows the pointer (operator request 2026-11-17;
  // it stretched about the centre, moving every corner). `ci` indexes the
  // corners [0,0] [w,0] [w,h] [0,h]; `g` is the pointer in ground units.
  // keepShape scales both axes by one factor (the default; Ctrl = free).
  function cornerDragPlan(start, ext, ci, g, keepShape) {
    var cs = [[0, 0], [ext.w, 0], [ext.w, ext.h], [0, ext.h]];
    var A = cs[(ci + 2) % 4], D = cs[ci];
    var ag = planToGround(start, ext, A[0], A[1]);
    var a = start.rot * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a);
    var dx = g[0] - ag[0], dy = g[1] - ag[1];
    // The pointer from the anchor, in the plan's own (rotated) axes.
    var vx = dx * c + dy * sn, vy = -dx * sn + dy * c;
    var nsx = Math.max(Math.abs(vx) / ext.w, 1e-6), nsy = Math.max(Math.abs(vy) / ext.h, 1e-6);
    if (keepShape) {
      var r = (nsx / start.sx + nsy / start.sy) / 2;
      nsx = start.sx * r; nsy = start.sy * r;
    }
    // The centre sits halfway from the anchor to the dragged corner.
    var hx = (D[0] > A[0] ? 1 : -1) * ext.w * nsx / 2, hy = (D[1] > A[1] ? 1 : -1) * ext.h * nsy / 2;
    return { cx: ag[0] + hx * c - hy * sn, cy: ag[1] + hx * sn + hy * c, sx: nsx, sy: nsy, rot: start.rot };
  }
  function groundToPlan(plan, ext, gx, gy) {
    var a = -plan.rot * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a);
    var dx = gx - plan.cx, dy = gy - plan.cy;
    return [(dx * c - dy * sn) / plan.sx + ext.w / 2, (dx * sn + dy * c) / plan.sy + ext.h / 2];
  }
  // ── CAD drawings (rule 182) — pure ─────────────────────────────────────
  // A CAD floor plan's image covers its drawing's extents exactly, so a
  // drawing coordinate maps onto plan units by one factor (both y-up).
  function cadToPlan(bg, ext, d) {
    var c = bg.cad.ext;
    var f = ext.w / (c.maxX - c.minX);
    return [(d[0] - c.minX) * f, (d[1] - c.minY) * f];
  }
  // The plan (centre, uniform scale, rotation) that puts plan points p1 and
  // p2 on ground points g1 and g2. Null when either pair is one point.
  function fitTwoPoints(p1, p2, g1, g2, ext) {
    var vpx = p2[0] - p1[0], vpy = p2[1] - p1[1], vgx = g2[0] - g1[0], vgy = g2[1] - g1[1];
    var lp = Math.sqrt(vpx * vpx + vpy * vpy), lg = Math.sqrt(vgx * vgx + vgy * vgy);
    if (!(lp > 1e-9) || !(lg > 1e-9)) return null;
    var k = lg / lp;
    var a = Math.atan2(vgy, vgx) - Math.atan2(vpy, vpx);
    var c = Math.cos(a), sn = Math.sin(a);
    var dx = (p1[0] - ext.w / 2) * k, dy = (p1[1] - ext.h / 2) * k;
    var rot = a * 180 / Math.PI;
    rot = ((rot % 360) + 540) % 360 - 180;
    return { cx: g1[0] - (dx * c - dy * sn), cy: g1[1] - (dx * sn + dy * c), sx: k, sy: k, rot: rot };
  }
  // How much two drawings' extents overlap, as a share of the smaller one.
  function overlapShare(a, b) {
    var w = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
    var h = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
    if (w <= 0 || h <= 0) return 0;
    var area = function (e) { return (e.maxX - e.minX) * (e.maxY - e.minY); };
    return (w * h) / Math.min(area(a), area(b));
  }
  // 12345 -> "12,345" (a count, not a date: no locale call).
  function fmtCount(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
  var CAD_UNITS = [
    [0, "Unitless", ""], [1, "Inches", "in"], [2, "Feet", "ft"], [21, "US survey feet", "US ft"], [10, "Yards", "yd"],
    [3, "Miles", "mi"], [4, "Millimeters", "mm"], [5, "Centimeters", "cm"], [14, "Decimeters", "dm"], [6, "Meters", "m"], [7, "Kilometers", "km"],
  ];
  var CAD_UNIT_METRES = { 1: 0.0254, 2: 0.3048, 3: 1609.344, 4: 0.001, 5: 0.01, 6: 1, 7: 1000, 10: 0.9144, 14: 0.1, 21: 1200 / 3937 };
  // Layers that are usually sheet furniture, left unticked on import.
  var CAD_SHEET_LAYER = /title|border|frame|viewport|defpoints|sheet|legend/i;

  // How a floor looks from the floor being viewed (d = its level − the
  // viewed one): itself at 100 %, one up 5 %, two up 2 %, anything higher or
  // lower hidden. Every floor is drawn at its true size and place: no zoom
  // between floors, so no parallax (operator decision 2026-11-16, after
  // trying both). `scale` stays 1 so the panes' transform code is identity.
  var FLOOR_OPACITY = { 0: 1, 1: 0.05, 2: 0.02 };
  function floorLook(d) {
    return {
      opacity: d >= 0 && FLOOR_OPACITY[d] !== undefined ? FLOOR_OPACITY[d] : 0,
      scale: 1,
    };
  }
  // Floor numbers (operator request 2026-11-17): the ground is floor 1 and
  // there is no floor 0 — −2, −1, 1, 2, 3. Levels are stored as before (the
  // ground is level 0, the floor above it level 1); only what is shown and
  // the f: code written follow the building's numbering.
  function floorNumber(level) { return level >= 0 ? level + 1 : level; }
  // The f: code a level writes. The ground writes f:1 only when the view has
  // other floors; a single-floor view writes none (rule 168).
  function floorCodeFor(level, hasFloors) {
    if (level === 0) return hasFloors ? "1" : null;
    return String(floorNumber(level));
  }
  // A cluster of devices takes its worst member's health colour, as the
  // Device Map's FortiGate clusters do: down, degraded, unknown / dep-down,
  // passive, maintenance, unmonitored, up. `palette` is POLARIS_HEALTH_COLORS.
  var CLUSTER_RANK = ["down", "degraded", "unknown", "passive", "maintenance", "unmonitored", "up"];
  function worstColor(colors, palette) {
    var best = null, bestRank = Infinity;
    (colors || []).forEach(function (c) {
      var rank = CLUSTER_RANK.length;
      if (palette) CLUSTER_RANK.forEach(function (k, i) { if (rank === CLUSTER_RANK.length && String(palette[k] || "").toLowerCase() === String(c || "").toLowerCase()) rank = i; });
      if (rank < bestRank || best === null) { best = c; bestRank = rank; }
    });
    return best;
  }
  // A link between floors fades from one end's opacity to the other's.
  function fadeSteps(a, b, n) {
    var out = [];
    for (var i = 0; i < n; i++) out.push(a + (b - a) * (i + 0.5) / n);
    return out;
  }
  // The link hover card reads a headless Cytoscape graph of the canvas's own
  // elements, so a wired link on a ring lists the ring's other links
  // (_loopTipRows walks the graph) exactly as Layer 2 does. The two-method
  // stand-in it replaces threw on every ringed link, and the card never
  // showed (operator report 2026-11-17). `cyFactory` is window.cytoscape.
  // Shared with the Room view's rack cables: topology-render.js → linkTipGraph
  // / linkTipHtml (loaded after this file, so looked up at call time).
  function tipGraph(elements, nodeById, cyFactory) {
    return window.PolarisTopologyRender.linkTipGraph(elements, nodeById, cyFactory);
  }
  function linkTipHtml(R, g, e) {
    if (!R || !R.linkTipHtml) return null;
    return R.linkTipHtml(g, e);
  }
  var FADE_MS = 300;

  function esc(s) {
    return typeof escapeHtml === "function" ? escapeHtml(String(s == null ? "" : s))
      : String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return "&#" + c.charCodeAt(0) + ";"; });
  }
  function emptyCodes() { return { area: null, building: null, floor: null, room: null, rack: null, junctionBox: null }; }
  function normCodes(c) {
    var out = emptyCodes();
    if (!c) return out;
    CODE_FIELDS.forEach(function (f) {
      var v = c[f.field];
      if (v != null && String(v).trim() !== "") out[f.field] = String(v).trim().replace(/\s+/g, " ");
    });
    return out;
  }
  function codesKey(c) {
    var n = normCodes(c);
    return CODE_FIELDS.map(function (f) { return (n[f.field] || "").toLowerCase(); }).join("|");
  }
  function codesEqual(a, b) { return codesKey(a) === codesKey(b); }
  function hasCodes(c) { var n = normCodes(c); return CODE_FIELDS.some(function (f) { return n[f.field] !== null; }); }
  function codesLabel(c) {
    var n = normCodes(c);
    var parts = CODE_FIELDS.filter(function (f) { return n[f.field] !== null; }).map(function (f) { return f.key + ":" + n[f.field]; });
    return parts.length ? parts.join(" ") : "no codes";
  }
  // The innermost level a set of codes names — what a polygon is "for".
  function deepestField(c) {
    var n = normCodes(c);
    var hit = null;
    CODE_FIELDS.forEach(function (f) { if (n[f.field] !== null) hit = f; });
    return hit;
  }
  function groupName(c) {
    var f = deepestField(c);
    return f ? f.word + " " + normCodes(c)[f.field] : "No group";
  }

  // ── Geometry (pure) ──────────────────────────────────────────────────────
  // Points are [x, y]: x = longitude / image x, y = latitude / image y.
  function pointInRing(pt, ring) {
    var x = pt[0], y = pt[1], inside = false;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      var xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function ringArea(ring) {
    var a = 0;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
    return Math.abs(a / 2);
  }
  // Convex hull (monotone chain) of [x, y] points, counter-clockwise.
  function convexHull(points) {
    var pts = points.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    if (pts.length < 3) return pts;
    function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
    var lower = [], upper = [];
    pts.forEach(function (p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); });
    for (var i = pts.length - 1; i >= 0; i--) {
      var p = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    upper.pop(); lower.pop();
    return lower.concat(upper);
  }
  // A rounded outline around points: the hull of a circle of radius r around
  // each one, so one device still gets a ring and two get a capsule.
  function roundedHull(points, r, steps) {
    var n = steps || 16, ring = [];
    points.forEach(function (p) {
      for (var i = 0; i < n; i++) {
        var a = 2 * Math.PI * i / n;
        ring.push([p[0] + r * Math.cos(a), p[1] + r * Math.sin(a)]);
      }
    });
    return convexHull(ring);
  }
  // The smallest polygon containing the point — the group a drop lands in.
  function innermostPolygon(polygons, pt) {
    var best = null, bestArea = Infinity;
    (polygons || []).forEach(function (p) {
      if (!p || !Array.isArray(p.points) || p.points.length < 3) return;
      if (!pointInRing(pt, p.points)) return;
      var a = ringArea(p.points);
      if (a < bestArea) { best = p; bestArea = a; }
    });
    return best;
  }

  // Every location group the site's devices already name, as code chains
  // (each prefix of a device's chain is a group of its own), outermost first.
  function groupsFromData(data) {
    var seen = {};
    var out = [];
    function addChain(loc) {
      var n = normCodes(loc);
      var chain = emptyCodes();
      CODE_FIELDS.forEach(function (f) {
        if (n[f.field] === null) return;
        chain = Object.assign({}, chain);
        chain[f.field] = n[f.field];
        var k = codesKey(chain);
        if (!seen[k]) { seen[k] = true; out.push(chain); }
      });
    }
    if (!data) return out;
    if (data.fortigate) addChain(data.fortigate.location);
    (data.switches || []).forEach(function (s) { addChain(s.location); });
    (data.aps || []).forEach(function (a) { addChain(a.location); });
    (data.endpoints || []).forEach(function (e) { addChain(e.location); });
    return out.sort(function (a, b) { return codesKey(a).localeCompare(codesKey(b)); });
  }
  // Rule 148(d): the racks and junction boxes the site's devices sit in, by
  // the group above them (cut to area / building / room) — shown under their
  // room in the polygon picker, never picked. Only a rack or a box a device's
  // codes name: one made in a Room view with nothing in it yet is left out.
  // Each is its OWN entry ("Rack 1", "JB 1"): a device in both
  // gives one of each, never "Junction box … Rack …".
  function pickerCodes(c) {
    var n = polyCodes(c);
    n.floor = null; n.junctionBox = null; n.rack = null;
    return n;
  }
  function holdersFromData(data) {
    var byParent = {};
    function add(loc) {
      var n = normCodes(loc);
      // The kind's word goes in front unless the name already says it
      // ("Rack 1", "JB 1" stand as they are; a rack "A3" reads "Rack A3").
      [["rack", "Rack", /^rack\b/i], ["junctionBox", "Junction box", /^(jb|junction box)\b/i]].forEach(function (k) {
        if (n[k[0]] === null) return;
        var key = codesKey(pickerCodes(n));
        var list = byParent[key] = byParent[key] || [];
        var label = k[2].test(n[k[0]]) ? n[k[0]] : k[1] + " " + n[k[0]];
        if (!list.some(function (x) { return x.label.toLowerCase() === label.toLowerCase(); })) list.push({ kind: k[0], label: label });
      });
    }
    if (!data) return byParent;
    if (data.fortigate) add(data.fortigate.location);
    (data.switches || []).forEach(function (s) { add(s.location); });
    (data.aps || []).forEach(function (a) { add(a.location); });
    (data.endpoints || []).forEach(function (e) { add(e.location); });
    Object.keys(byParent).forEach(function (k) {
      byParent[k].sort(function (a, b) { return a.kind === b.kind ? a.label.localeCompare(b.label, undefined, { numeric: true }) : (a.kind === "rack" ? -1 : 1); });
    });
    return byParent;
  }
  function groupDepth(c) {
    var d = -1;
    var n = normCodes(c);
    CODE_FIELDS.forEach(function (f, i) { if (n[f.field] !== null) d = i; });
    return d;
  }

  function newId(prefix) {
    var s = (window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
    return prefix + "-" + s;
  }

  // ── The canvas ───────────────────────────────────────────────────────────
  function render(host, ctx) {
    var L = window.L;
    var R = window.PolarisTopologyRender;
    if (!L || !R) {
      host.innerHTML = '<div class="empty-state topology-mode-empty">The map library did not load.</div>';
      return { destroy: function () {} };
    }
    var data = ctx.data || {};
    var view = ctx.view || {};
    var staged = ctx.stagedViewPatch() || {};
    var state = {
      editing: !!ctx.editing,
      polygons: (staged.polygons || view.polygons || []).map(function (p) {
        return { id: p.id, codes: normCodes(p.codes), points: p.points.map(function (q) { return [q[0], q[1]]; }), layer: p.layer || 0, viewId: p.viewId || undefined };
      }),
      // Floor layers (rule 152): layer 0 is the view itself; the others are
      // listed with their floor name and their own background.
      layers: JSON.parse(JSON.stringify(staged.layers || view.layers || [])),
      layer: 0,
      history: { entries: [], index: -1 },
    };
    // Floor 0's background is the GROUND (map, satellite or a site plan),
    // always drawn at 100 % under every floor; a floor's own background is a
    // plan image placed on it (layer.background + layer.plan).
    var background0 = staged.background !== undefined ? staged.background : (view.background || null);
    // The ground's CAD drawing (operator request 2026-11-17) rides the layer
    // list as a level-0 entry carrying only a drawing: held apart here so it
    // is never a floor, and put back in front whenever the layers are staged.
    // It sits on the ground like a floor's plan, but the ground's devices and
    // polygons stay in ground units — adjusting the drawing never moves them.
    var groundDrawing = state.layers.filter(function (l) { return l.level === 0; })[0] || null;
    state.layers = state.layers.filter(function (l) { return l.level !== 0; });
    function layersOut() {
      return groundDrawing && groundDrawing.background ? [groundDrawing].concat(state.layers) : state.layers;
    }
    function layerObj(level) {
      if (level === 0) return groundDrawing;
      return state.layers.filter(function (l) { return l.level === level; })[0] || null;
    }
    Object.defineProperty(state, "background", {
      get: function () { return background0; },
      set: function (v) { background0 = v; },
    });
    // Placements per layer, loaded the first time a layer is shown.
    var byLayer = {};
    function placementsOf(level) {
      if (!byLayer[level]) byLayer[level] = Object.assign({}, ctx.loadPlacements(level) || {});
      return byLayer[level];
    }
    state.layers.forEach(function (l) { placementsOf(l.level); });
    placementsOf(0);
    Object.defineProperty(state, "placements", {
      get: function () { return placementsOf(state.layer); },
      set: function (v) { byLayer[state.layer] = v; },
    });
    function layerPolys() { return state.polygons.filter(function (p) { return (p.layer || 0) === state.layer; }); }
    // The layer a device is placed on, or null.
    function layerOfDevice(id) {
      var found = null;
      Object.keys(byLayer).forEach(function (k) { if (byLayer[k][id] && found === null) found = Number(k); });
      return found;
    }

    // Nodes and links from the same builder as the Layer 2 graph, so a
    // switched-on endpoint type and every link class match (rule 147).
    var elements = R.buildTopologyElements(data, { shownTypes: ctx.shownTypes });
    var nodeById = {};
    var edges = [];
    elements.forEach(function (el) {
      var d = el.data;
      if (d.source) edges.push(d); else nodeById[d.id] = d;
    });
    var edgesByNode = {};
    edges.forEach(function (e) {
      (edgesByNode[e.source] = edgesByNode[e.source] || []).push(e);
      (edgesByNode[e.target] = edgesByNode[e.target] || []).push(e);
    });
    // Each device's current codes in display casing (the payload's location).
    var currentCodes = {};
    function note(n) { if (n && n.id) currentCodes[n.id] = normCodes(n.location); }
    note(data.fortigate);
    (data.switches || []).forEach(note);
    (data.aps || []).forEach(note);
    (data.endpoints || []).forEach(note);
    // Placements of devices no longer drawn (a type switched off, a device
    // retired) are kept in the blob but not shown.

    host.innerHTML = '<div class="topo-phys-map"></div>';
    var mapEl = host.firstChild;
    var map = null;
    var markers = {};       // nodeId → L.marker
    var labels = {};        // nodeId → its name label (a marker of its own, above every icon)
    var linkHits = {};      // edge id → its wide invisible hit line (what the pointer takes)
    var linkHalos = {};     // edge id → the yellow outline under a link on a ring
    var hullsDrawn = {};    // level → [{ latlngs, marker }] room outlines and their name markers
    var clusterOf = {};     // level → its L.markerClusterGroup while viewing (none while editing)
    // What the map shows (the eye button; operator request 2026-11-17):
    // devices, groups (drawn polygons and room outlines) and connections on or
    // off, and each one's labels on or only on hover. ArcGIS layers' labels
    // too. The same switches while editing (operator request 2026-11-24 —
    // editing used to show everything, so a crowded map could not be thinned
    // out to place one device). Kept per viewer and per view in the browser —
    // a convenience, never shared, never saved with the view.
    var VIS_KEY = "polaris.topology.visibility." + ((ctx.view && ctx.view.id) || "default");
    var vis = (function () {
      var d = { devices: { show: true, labels: true }, groups: { show: true, labels: true }, links: { show: true }, arcLabelsOff: {} };
      try {
        var s = JSON.parse(window.localStorage.getItem(VIS_KEY) || "null");
        if (s && typeof s === "object") {
          ["devices", "groups", "links"].forEach(function (k) { if (s[k] && typeof s[k] === "object") Object.assign(d[k], s[k]); });
          if (s.arcLabelsOff && typeof s.arcLabelsOff === "object") d.arcLabelsOff = s.arcLabelsOff;
        }
      } catch (err) { /* no storage: defaults */ }
      return d;
    })();
    function saveVis() { try { window.localStorage.setItem(VIS_KEY, JSON.stringify(vis)); } catch (err) { /* no storage */ } }
    function visOn(k) { return vis[k].show !== false; }
    function labelsOn(k) { return vis[k].labels !== false; }
    function arcLabelsOn(id) { return !vis.arcLabelsOff[id]; }
    function visAnyHidden() {
      return ["devices", "groups", "links"].some(function (k) { return vis[k].show === false || vis[k].labels === false; }) ||
        Object.keys(vis.arcLabelsOff).some(function (k) { return vis.arcLabelsOff[k]; });
    }
    var linkLines = {};     // edge id → L.polyline
    var polygonShapes = {}; // polygon id → L.polygon
    var drawHandler = null;
    // The polygon reshape in progress: { finish(keep) }. The check mark keeps
    // it (beforeCommit), × and leaving edit mode drop it — the corners used to
    // reach the polygon only on a map click, so a reshape saved with the check
    // mark was thrown away.
    var reshaping = null;
    var listFilter = "";        // the Device List's filter text, kept across pane redraws
    var selectedId = ctx.selectedId ? ctx.selectedId() : null;
    var baseLayer = null;
    var layerSwitch = null;
    var satelliteErrorShown = false;
    // While VIEWING, Map / Satellite is just a look (like a rack's Front /
    // Back); while editing it is staged into the view's background.
    var viewLayer = null;

    function family() { return typeof isLightTheme === "function" && isLightTheme() ? "light" : "dark"; }

    // Which basemap the map shows: the view's saved choice, a viewer's
    // transient pick over it, and plain Map whenever satellite is not
    // (or no longer) configured.
    function currentLayer() {
      var bg = state.background;
      var want = viewLayer || (bg && bg.kind === "osm" && bg.layer === "satellite" ? "satellite" : "map");
      return want === "satellite" && _satelliteStatus && _satelliteStatus.available ? "satellite" : "map";
    }
    function applyBaseLayer() {
      if (!map) return;
      if (baseLayer) { map.removeLayer(baseLayer); baseLayer = null; }
      if (currentLayer() === "satellite") {
        baseLayer = L.tileLayer(satelliteTileUrl(), {
          maxNativeZoom: _satelliteStatus.maxNativeZoom || OSM_NATIVE_MAX,
          maxZoom: OSM_MAX_ZOOM,
          attribution: esc(_satelliteStatus.attribution || ""),
        });
        baseLayer.on("tileerror", function () {
          if (satelliteErrorShown) return;
          satelliteErrorShown = true;
          ctx.toast("Some satellite tiles did not load — the imagery provider may be refusing them (" +
            (_satelliteStatus && _satelliteStatus.source === "arcgis"
              ? "Integrations → the ArcGIS integration → Test Connection"
              : "Server Settings → Customization → Test") + ")", "error");
        });
      } else {
        baseLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
          maxNativeZoom: OSM_NATIVE_MAX,
          maxZoom: OSM_MAX_ZOOM,
          crossOrigin: "anonymous",
          attribution: "© <a href=\"https://www.openstreetmap.org/copyright\">OpenStreetMap</a> contributors",
        });
      }
      baseLayer.addTo(map);
      baseLayer.bringToBack();
      mapEl.classList.toggle("is-satellite", currentLayer() === "satellite");
      paintLayerSwitch();
    }
    // The Map | Satellite switch, under the zoom bar (bottom-left is the
    // legend button's corner), only when an
    // operator configured satellite imagery and the view is not an image.
    function addLayerSwitch() {
      if (!map || layerSwitch || (state.background && state.background.kind === "image")) return;
      var Ctl = L.Control.extend({
        options: { position: "topleft" },
        onAdd: function () {
          var el = L.DomUtil.create("div", "topo-phys-layer-switch");
          el.setAttribute("role", "group");
          el.setAttribute("aria-label", "Basemap");
          el.innerHTML =
            '<button type="button" data-layer="map">Map</button>' +
            '<button type="button" data-layer="satellite">Satellite</button>';
          L.DomEvent.disableClickPropagation(el);
          L.DomEvent.disableScrollPropagation(el);
          el.addEventListener("click", function (e) {
            var b = e.target.closest("[data-layer]");
            if (b) setBaseMap(b.getAttribute("data-layer"));
          });
          return el;
        },
      });
      layerSwitch = new Ctl();
      layerSwitch.addTo(map);
      paintLayerSwitch();
    }
    function paintLayerSwitch() {
      var el = layerSwitch && layerSwitch.getContainer ? layerSwitch.getContainer() : null;
      if (!el) return;
      var on = currentLayer();
      Array.prototype.forEach.call(el.querySelectorAll("[data-layer]"), function (b) {
        var is = b.getAttribute("data-layer") === on;
        b.classList.toggle("is-on", is);
        b.setAttribute("aria-pressed", is ? "true" : "false");
      });
    }
    // Map | Satellite. Named apart from the floor switcher: when both were
    // `setLayer`, the floor one replaced this and the switch did nothing.
    function setBaseMap(layer) {
      if (layer !== "map" && layer !== "satellite") return;
      if (state.editing) {
        // Staged with the framing the operator sees, like Done editing does.
        var c = map.getCenter();
        state.background = { kind: "osm", center: [Number(c.lat.toFixed(7)), Number(c.lng.toFixed(7))], zoom: map.getZoom(), layer: layer };
        viewLayer = null;
        changed("background");
      } else {
        viewLayer = layer;
      }
      applyBaseLayer();
    }

    function imageGround() { return !!(background0 && background0.kind === "image"); }
    function toGround(ll) {
      if (imageGround()) return [ll.lng, ll.lat];
      var p = L.CRS.EPSG3857.project(ll);
      return [p.x, p.y];
    }
    function fromGround(g) {
      if (imageGround()) return L.latLng(g[1], g[0]);
      return L.CRS.EPSG3857.unproject(L.point(g[0], g[1]));
    }
    // A plan with no saved placement: on an image ground it lands where the
    // old per-floor image drew (same units); on the map, centred on the site.
    function defaultPlan(ext) {
      if (imageGround()) return { cx: ext.w / 2, cy: ext.h / 2, sx: 1, sy: 1, rot: 0 };
      var fg = data.fortigate || {};
      var b = background0 && background0.kind === "osm" && Array.isArray(background0.center) ? background0.center : null;
      var c = fg.latitude != null && fg.longitude != null ? [fg.latitude, fg.longitude] : b || (map ? [map.getCenter().lat, map.getCenter().lng] : [0, 0]);
      var g = toGround(L.latLng(c[0], c[1]));
      return { cx: g[0], cy: g[1], sx: 0.1, sy: 0.1, rot: 0 };
    }
    // A plan sized to most of what is on screen, centred there (a new upload).
    function framedPlan(ext) {
      if (!map) return defaultPlan(ext);
      var b = map.getBounds();
      var w = Math.abs(toGround(b.getNorthEast())[0] - toGround(b.getSouthWest())[0]) * 0.6;
      var c = toGround(map.getCenter());
      var k = w / ext.w;
      return { cx: c[0], cy: c[1], sx: k, sy: k, rot: 0 };
    }
    function floorPlan(level) {
      var l = layerObj(level);
      var bg = l && l.background;
      if (!bg || bg.kind !== "image") return null;
      var ext = planExtent(bg);
      return { layer: l, bg: bg, ext: ext, plan: l.plan || defaultPlan(ext) };
    }
    // Floor 0 keeps ground units: its drawing, if any, carries nothing.
    function localToLatLng(level, x, y) {
      var fp = level === 0 ? null : floorPlan(level);
      if (!fp) return L.latLng(y, x);
      return fromGround(planToGround(fp.plan, fp.ext, x, y));
    }
    function latLngToLocal(level, ll) {
      var fp = level === 0 ? null : floorPlan(level);
      if (!fp) return { x: ll.lng, y: ll.lat };
      var g = toGround(ll);
      var q = groundToPlan(fp.plan, fp.ext, g[0], g[1]);
      return { x: q[0], y: q[1] };
    }

    // One Leaflet pane per floor: its plan, polygons, devices and links, so
    // the floor fades and scales as one (applyFloorLook). Higher floors on top.
    var floorPanes = {};
    var crossGroup = null, crossRenderer = null;
    var dropWired = false;
    function paneName(level) { return "floor_" + (level < 0 ? "m" + (-level) : level); }
    function floorPane(level) {
      if (floorPanes[level]) return floorPanes[level];
      var name = paneName(level);
      var pane = map.getPane(name) || map.createPane(name);
      pane.style.zIndex = String(410 + level + 20);
      pane.classList.add("topo-floor-pane");
      floorPanes[level] = { name: name, pane: pane, renderer: L.svg({ pane: name, padding: 1 }), group: L.layerGroup().addTo(map) };
      return floorPanes[level];
    }
    function dropLayer(layer) {
      if (!layer) return;
      Object.keys(floorPanes).forEach(function (k) { if (floorPanes[k].group.hasLayer(layer)) floorPanes[k].group.removeLayer(layer); });
      Object.keys(clusterOf).forEach(function (k) { if (clusterOf[k] && clusterOf[k].hasLayer(layer)) clusterOf[k].removeLayer(layer); });
    }
    // ── Devices close together join while VIEWING (operator request
    // 2026-11-17), like the Device Map's FortiGates: one numbered circle in
    // the worst member's health colour; a click fans them out on legs to
    // where they are. Editing never clusters — every device stays draggable.
    // A device's name hides while it is inside a cluster and follows it when
    // fanned out.
    var CLUSTER_PX = 30;
    function makeCluster(level, f) {
      if (state.editing || typeof L.markerClusterGroup !== "function") return null;
      var cg = L.markerClusterGroup({
        clusterPane: f.name,
        showCoverageOnHover: false,
        maxClusterRadius: CLUSTER_PX,
        zoomToBoundsOnClick: false,
        spiderfyOnMaxZoom: false,
        spiderfyDistanceMultiplier: 3,
        spiderLegPolylineOptions: { weight: 2, opacity: 0.85, className: "topo-spider-leg", pane: f.name },
        iconCreateFunction: clusterIcon,
      });
      cg.on("clusterclick", function (e) { e.layer.spiderfy(); });
      // markercluster leaves the bubble at 30 % under the fan; hide it (it
      // restores the bubble itself on unspiderfy), as the Device Map does.
      cg.on("spiderfied", function (e) { e.cluster.setOpacity(0); });
      cg.on("animationend spiderfied unspiderfied", function () { syncClusterLabels(level); });
      return cg;
    }
    function clusterIcon(cluster) {
      var kids = cluster.getAllChildMarkers();
      var color = worstColor(kids.map(function (m) { return nodeColor(nodeById[m._topoId] || {}); }), window.POLARIS_HEALTH_COLORS);
      var names = kids.map(function (m) { var d = nodeById[m._topoId]; return d ? (d.label || m._topoId) : ""; }).filter(Boolean);
      return L.divIcon({
        className: "topo-phys-cluster",
        html: '<div class="topo-phys-cluster-dot" style="border-color:' + esc(color || "#64748b") + '" title="' + esc(names.join(", ")) + '">' + kids.length + "</div>",
        iconSize: [36, 36], iconAnchor: [18, 18],
      });
    }
    function syncClusterLabels(level) {
      var cg = clusterOf[level];
      if (!cg || !map) return;
      Object.keys(labels).forEach(function (id) {
        var m = markers[id], lab = labels[id];
        if (!m || !cg.hasLayer(m)) return;
        var shown = cg.getVisibleParent(m) === m;
        var el = lab.getElement && lab.getElement();
        if (el) el.style.display = shown ? "" : "none";
        // A fanned-out device sits at the end of its leg; its name goes with it.
        if (shown) lab.setLatLng(m.getLatLng());
      });
    }
    // A floor's plan image, drawn with a CSS matrix from three of its corners
    // so it can be moved, stretched and rotated on the ground.
    var PlanOverlay = L.Layer.extend({
      initialize: function (url, fp, pane) { this._url = url; this._fp = fp; L.setOptions(this, { pane: pane }); },
      onAdd: function (m) {
        var img = this._img = L.DomUtil.create("img", "topo-floor-plan leaflet-zoom-hide");
        img.alt = "";
        img.draggable = false;
        img.src = this._url;
        this.getPane().appendChild(img);
        m.on("zoomend viewreset", this._update, this);
        this._update();
      },
      onRemove: function (m) { L.DomUtil.remove(this._img); m.off("zoomend viewreset", this._update, this); },
      _update: function () {
        var fp = this._fp, e = fp.ext;
        var iw = fp.bg.width || 1, ih = fp.bg.height || 1;
        var A = map.latLngToLayerPoint(fromGround(planToGround(fp.plan, e, 0, e.h)));
        var B = map.latLngToLayerPoint(fromGround(planToGround(fp.plan, e, e.w, e.h)));
        var C = map.latLngToLayerPoint(fromGround(planToGround(fp.plan, e, 0, 0)));
        var st = this._img.style;
        st.position = "absolute"; st.left = "0"; st.top = "0";
        st.width = iw + "px"; st.height = ih + "px";
        st.transformOrigin = "0 0";
        st.transform = "matrix(" + [(B.x - A.x) / iw, (B.y - A.y) / iw, (C.x - A.x) / ih, (C.y - A.y) / ih, A.x, A.y].join(",") + ")";
      },
    });

    function buildMap() {
      if (map) { map.remove(); map = null; }
      baseLayer = null; layerSwitch = null;
      floorPanes = {}; crossGroup = null;
      markers = {}; labels = {}; linkLines = {}; linkHits = {}; linkHalos = {}; hullsDrawn = {}; clusterOf = {}; polygonShapes = {};
      var bg = background0;
      if (bg && bg.kind === "image") {
        map = L.map(mapEl, { crs: L.CRS.Simple, minZoom: -5, maxZoom: 5, zoomSnap: 0.25, attributionControl: false });
        var ext = planExtent(bg);
        var bounds = [[0, 0], [ext.h, ext.w]];
        // The site plan in a pane of its own, so it fades and scales with floor 0.
        map.createPane("ground_plan").style.zIndex = "200";
        L.imageOverlay(ctx.backgroundUrl(bg.imageId), bounds, { pane: "ground_plan" }).addTo(map);
        map.fitBounds(bounds, { padding: [20, 20] });
        // Room to pan around the plan, sized by its LONG side in both directions:
        // bounds that follow the image's own width left a tall plan no sideways
        // room, and Leaflet re-centres a view wider than its bounds.
        var room = 3 * Math.max(ext.w, ext.h);
        map.setMaxBounds(L.latLngBounds([[-room, -room], [ext.h + room, ext.w + room]]));
      } else {
        map = L.map(mapEl, { maxZoom: OSM_MAX_ZOOM, zoomSnap: 0.5 });
        applyBaseLayer();
        loadSatelliteStatus().then(function (s) { if (map && s.available) { applyBaseLayer(); addLayerSwitch(); } });
        var center = bg && bg.kind === "osm" && Array.isArray(bg.center) ? bg.center : null;
        var fg = data.fortigate || {};
        if (!center && fg.latitude != null && fg.longitude != null) center = [fg.latitude, fg.longitude];
        if (center) {
          map.setView(center, bg && bg.kind === "osm" ? bg.zoom : DEFAULT_OSM_ZOOM);
        } else {
          map.setView([20, 0], 2);
          ctx.toast("This site has no coordinates — pan and zoom to it, then Done editing to keep that view");
        }
      }
      map.on("click", function (ev) {
        if (placing) { onPlaceClick(ev.latlng); return; }
        if (linkSel) { linkSel = null; clearHandles(); }
        if (!drawHandler && !adjust && selectedId) select(null);
      });
      var cp = map.createPane("floor_links");
      cp.style.zIndex = "650";
      cp.style.pointerEvents = "none";
      crossRenderer = L.svg({ pane: "floor_links", padding: 1 });
      crossGroup = L.layerGroup().addTo(map);
      // Parallax: the floors scale about the middle of the screen, so a pan
      // moves the bigger floors above faster than the ground.
      map.on("move zoomend", function () { applyOrigins(); drawCrossLinks(); });
      // Room outlines are padded in pixels: redraw them for the new zoom.
      map.on("zoomend", function () { if (!adjust) { allLevels().forEach(drawFloor); paintSelected(); } });
      drawAll();
      wireDrop();
    }

    function allLevels() {
      var seen = {};
      levels().forEach(function (l) { seen[l] = true; });
      Object.keys(byLayer).forEach(function (k) { seen[Number(k)] = true; });
      return Object.keys(seen).map(Number).sort(function (a, b) { return a - b; });
    }
    function drawAll() {
      if (!map) return;
      Object.keys(floorPanes).forEach(function (k) { floorPanes[k].group.clearLayers(); });
      markers = {}; labels = {}; linkLines = {}; linkHits = {}; linkHalos = {}; hullsDrawn = {}; clusterOf = {}; polygonShapes = {};
      allLevels().forEach(drawFloor);
      applyFloorLook(false);
      drawCrossLinks();
      paintSelected();
      if (arcgisLayers) arcgisLayers.draw();
    }
    function drawFloor(level) {
      var f = floorPane(level);
      f.group.clearLayers();
      clusterOf[level] = makeCluster(level, f);
      if (clusterOf[level]) f.group.addLayer(clusterOf[level]);
      var fp = floorPlan(level);
      if (fp) f.group.addLayer(new PlanOverlay(ctx.backgroundUrl(fp.bg.imageId), fp, f.name));
      // Drawn polygons and room outlines, largest first, so a smaller one
      // (a room inside a building, a polygon inside another) is on top.
      var shapes = [];
      hullsDrawn[level] = [];
      if (visOn("groups")) {
        state.polygons.filter(function (p) { return (p.layer || 0) === level; }).forEach(function (p) {
          var lls = p.points.map(function (q) { return localToLatLng(level, q[0], q[1]); });
          shapes.push({ area: screenArea(lls), draw: function () { drawPolygon(p, level, f); } });
        });
        roomHulls(level).forEach(function (h) {
          shapes.push({ area: screenArea(h.latlngs), draw: function () { drawRoomHull(h, f, level); } });
        });
      }
      shapes.sort(function (a, b) { return b.area - a.area; }).forEach(function (sh) { sh.draw(); });
      Object.keys(placementsOf(level)).forEach(function (id) {
        if (!nodeById[id]) return;
        var box = containerFor(id, level);
        if (box) containedIn[id] = { poly: box, level: level }; else delete containedIn[id];
        addMarker(id, level);
      });
      edges.forEach(function (e) {
        if (layerOfDevice(e.source) === level && layerOfDevice(e.target) === level) addLine(e, level);
      });
      if (clusterOf[level]) setTimeout(function () { syncClusterLabels(level); }, 0);
    }

    function screenArea(lls) {
      if (!map || !lls.length) return 0;
      return ringArea(lls.map(function (ll) { var c = map.latLngToContainerPoint(ll); return [c.x, c.y]; }));
    }
    // Room outlines: the devices placed on a floor whose codes name the same
    // room (area / building / floor / room) get one outline around them,
    // derived on every draw: never stored, never a click target, never a
    // code write (rule 148 is the drawn polygons' job). Padded in screen
    // pixels, so the map redraws them on zoom.
    var HULL_PAD_PX = 30;
    // A drawn Room polygon on this floor naming the same area, building and
    // room (case- and space-blind; the floor is the layer's) stands for that
    // room: its automatic outline is not drawn (operator request 2026-11-17).
    function roomKey(c) {
      return ["area", "building", "room"].map(function (k) { return String((c && c[k]) || "").toLowerCase().replace(/\s+/g, " ").trim(); }).join("|");
    }
    // Room and junction-box polygons are containers (rule 148(b)): a device
    // placed inside one on its floor is hidden while viewing (it lives in the
    // Room view), drawn faint while editing so it can still be dragged out,
    // and its links end at the container's middle.
    function isContainer(p) { return !!(p && p.codes && (p.codes.room || p.codes.junctionBox)); }
    // A container hides its devices only while its Room view exists: one drawn
    // without a view (the operator declined, 2026-11-17), or whose view was
    // deleted, leaves its devices on the map.
    function hasRoomView(p) {
      if (!isContainer(p) || !p.viewId) return false;
      if (!ctx.listViews) return true;
      return ctx.listViews().some(function (v) { return v.id === p.viewId; });
    }
    var containedIn = {};   // device id → its innermost container polygon (refreshed per floor draw)
    function containerFor(id, level) {
      var pl = placementsOf(level)[id];
      if (!pl) return null;
      var polys = state.polygons.filter(function (p) { return (p.layer || 0) === level && hasRoomView(p); });
      return polys.length ? innermostPolygon(polys, [pl.x, pl.y]) : null;
    }
    function polygonMiddle(p, level) {
      var lat = 0, lng = 0;
      p.points.forEach(function (q) { var ll = localToLatLng(level, q[0], q[1]); lat += ll.lat; lng += ll.lng; });
      return L.latLng(lat / p.points.length, lng / p.points.length);
    }
    function drawnRooms(level) {
      var out = {};
      state.polygons.forEach(function (p) {
        if ((p.layer || 0) === level && p.codes && p.codes.room) out[roomKey(p.codes)] = true;
      });
      return out;
    }
    function roomHulls(level) {
      if (!map) return [];
      var groups = {};
      var drawn = drawnRooms(level);
      Object.keys(placementsOf(level)).forEach(function (id) {
        var c = currentCodes[id], m = nodeById[id], p = placementsOf(level)[id];
        if (!m || !p || !c || !c.room) return;
        if (drawn[roomKey(c)]) return;
        var key = ["area", "building", "floor", "room"].map(function (k) { return String(c[k] || "").toLowerCase(); }).join("|");
        var g = groups[key] || (groups[key] = { key: key, name: c.room, pts: [] });
        var cp = map.latLngToContainerPoint(localToLatLng(level, p.x, p.y));
        g.pts.push([cp.x, cp.y]);
      });
      return Object.keys(groups).map(function (k) {
        var g = groups[k];
        var ring = roundedHull(g.pts, HULL_PAD_PX);
        return { key: g.key, name: g.name, latlngs: ring.map(function (q) { return map.containerPointToLatLng(L.point(q[0], q[1])); }) };
      });
    }
    function drawRoomHull(h, f, level) {
      var color = R.locGroupColor("room", family());
      f.group.addLayer(L.polygon(h.latlngs, {
        color: color, weight: 1.5, dashArray: "4 4", fillColor: color, fillOpacity: 0.07,
        interactive: false, pane: f.name, renderer: f.renderer, className: "topo-room-hull",
      }));
      // The room's name at its top edge.
      var top = h.latlngs.reduce(function (a, b) { return map.latLngToContainerPoint(b).y < map.latLngToContainerPoint(a).y ? b : a; });
      var name = L.marker(top, {
        pane: f.name, interactive: false, keyboard: false,
        icon: L.divIcon({ className: "topo-room-hull-label", html: '<span style="border-color:' + esc(color) + '">' + esc(h.name) + "</span>", iconSize: null, iconAnchor: [0, 0] }),
      });
      f.group.addLayer(name);
      // An outline takes no clicks; hoverOutlines finds the one under the
      // pointer when group labels show only on hover.
      (hullsDrawn[level] = hullsDrawn[level] || []).push({ latlngs: h.latlngs, marker: name });
    }

    // Each floor's opacity and scale (floorLook), eased when the floor
    // changes; only the floor being viewed takes clicks.
    var trans = null;
    function easeInOut(k) { return k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2; }
    function lookNow(level) {
      var to = lookFor(level);
      if (!trans) return to;
      var k = easeInOut(Math.min(1, (performance.now() - trans.t0) / FADE_MS));
      var fr = baseLook(level, trans.from);
      return { opacity: fr.opacity + (to.opacity - fr.opacity) * k, scale: fr.scale + (to.scale - fr.scale) * k };
    }
    function screenOrigin() {
      var size = map.getSize();
      return map.containerPointToLayerPoint(L.point(size.x / 2, size.y / 2));
    }
    // The ground itself — the map / satellite tiles or the site plan — is
    // floor 0: it fades and scales with floor 0's devices and links.
    function groundPanes() {
      if (!map) return [];
      return [map.getPane("tilePane"), map.getPane("ground_plan")].filter(Boolean);
    }
    function applyOrigins() {
      if (!map) return;
      var o = screenOrigin();
      Object.keys(floorPanes).forEach(function (k) { floorPanes[k].pane.style.transformOrigin = o.x + "px " + o.y + "px"; });
      groundPanes().forEach(function (pane) { pane.style.transformOrigin = o.x + "px " + o.y + "px"; });
    }
    // While a plan is adjusted, the floors it is lined up against (the ones
    // above it that show at all, and the ground) are drawn at this strength
    // instead of 10 % / 2 % (operator request 2026-11-16).
    var ADJUST_REF_OPACITY = 0.35;
    // Viewing a floor above the ground, the ground (floor 0: its devices and
    // the map / satellite / site plan) stays faintly in sight at this strength,
    // instead of vanishing like any other floor below (operator request
    // 2026-11-17). While a plan is adjusted it is a reference like the rest.
    var GROUND_UNDER_OPACITY = 0.05;
    function baseLook(level, cur) {
      var look = floorLook(level - cur);
      if (level === 0 && cur > 0 && look.opacity < GROUND_UNDER_OPACITY) look = { opacity: GROUND_UNDER_OPACITY, scale: 1 };
      return look;
    }
    // While a plan is lined up the floors it is matched against show stronger.
    function lookFor(level) {
      var look = baseLook(level, state.layer);
      if (adjust) look = { opacity: level !== state.layer && look.opacity > 0 ? Math.max(look.opacity, ADJUST_REF_OPACITY) : look.opacity, scale: 1 };
      return look;
    }
    function applyFloorLook(animate) {
      if (!map) return;
      var o = screenOrigin();
      Object.keys(floorPanes).forEach(function (k) {
        var level = Number(k), f = floorPanes[k], look = lookFor(level), st = f.pane.style;
        st.transition = animate ? "opacity " + FADE_MS + "ms ease-in-out, transform " + FADE_MS + "ms ease-in-out" : "none";
        st.transformOrigin = o.x + "px " + o.y + "px";
        st.transform = "scale(" + look.scale + ")";
        st.opacity = String(look.opacity);
        f.pane.classList.toggle("is-faint", level !== state.layer);
      });
      var g = lookFor(0);
      groundPanes().forEach(function (pane) {
        var st = pane.style;
        st.transition = animate ? "opacity " + FADE_MS + "ms ease-in-out, transform " + FADE_MS + "ms ease-in-out" : "none";
        st.transformOrigin = o.x + "px " + o.y + "px";
        st.transform = g.scale === 1 ? "" : "scale(" + g.scale + ")";
        st.opacity = String(g.opacity);
      });
    }
    function visualLatLng(level, ll) {
      var sc = lookNow(level).scale;
      if (sc === 1) return ll;
      var size = map.getSize(), c = L.point(size.x / 2, size.y / 2);
      var cp = map.latLngToContainerPoint(ll);
      return map.containerPointToLatLng(c.add(cp.subtract(c).multiplyBy(sc)));
    }
    // Links between floors: from one end to the other through the bends the
    // operator gave it, fading from one end's opacity to the other's
    // (operator requests 2026-11-12, 2026-11-16). Its path is stored with the
    // GROUND's (floor 0) placements: floors no longer zoom, so every floor
    // shares the ground's coordinates and a bend stays put on any floor.
    var CROSS_STORE = 0;
    // The path of a cross-floor link being dragged, before it is saved.
    var crossLive = null;   // { pk, path }
    function isCross(e) {
      var la = layerOfDevice(e.source), lb = layerOfDevice(e.target);
      return la !== null && lb !== null && la !== lb;
    }
    // The stretch of a polyline (container points) between two fractions of its length.
    function slicePolyline(cps, f0, f1) {
      var lens = [0];
      for (var i = 1; i < cps.length; i++) lens.push(lens[i - 1] + cps[i].distanceTo(cps[i - 1]));
      var total = lens[lens.length - 1] || 1;
      function at(f) {
        var d = f * total;
        for (var k = 1; k < cps.length; k++) {
          if (lens[k] >= d) {
            var seg = lens[k] - lens[k - 1] || 1;
            return cps[k - 1].add(cps[k].subtract(cps[k - 1]).multiplyBy((d - lens[k - 1]) / seg));
          }
        }
        return cps[cps.length - 1];
      }
      var out = [at(f0)];
      for (var j = 1; j < cps.length - 1; j++) if (lens[j] > f0 * total && lens[j] < f1 * total) out.push(cps[j]);
      out.push(at(f1));
      return out;
    }
    function drawCrossLinks() {
      if (!crossGroup || !map) return;
      crossGroup.clearLayers();
      if (!visOn("links")) return;
      edges.forEach(function (e) {
        var la = layerOfDevice(e.source), lb = layerOfDevice(e.target);
        if (la === null || lb === null || la === lb || !nodeById[e.source] || !nodeById[e.target]) return;
        var oa = lookNow(la).opacity, ob = lookNow(lb).opacity;
        if (oa < 0.005 && ob < 0.005) return;
        var pk = pathKeyById[e.id];
        var path = crossLive && crossLive.pk === pk ? crossLive.path : pk ? pathsOf(CROSS_STORE)[pk] : null;
        var pts = linePoints(e, CROSS_STORE, path);
        var cps = pts.map(function (ll) { return map.latLngToContainerPoint(ll); });
        var st = R.edgeLineStyle(e, family());
        var N = 12, ops = fadeSteps(oa, ob, N);
        for (var i = 0; i < N; i++) {
          if (st.halo) {
            L.polyline(slicePolyline(cps, i / N, (i + 1) / N).map(function (c) { return map.containerPointToLatLng(c); }), {
              color: st.halo, weight: st.width + 4, opacity: ops[i] * 0.9, interactive: false,
              pane: "floor_links", renderer: crossRenderer, lineCap: "butt",
            }).addTo(crossGroup);
          }
          L.polyline(slicePolyline(cps, i / N, (i + 1) / N).map(function (c) { return map.containerPointToLatLng(c); }), {
            color: st.color, weight: st.width, opacity: ops[i], dashArray: st.dash, interactive: false,
            pane: "floor_links", renderer: crossRenderer, lineCap: "butt",
          }).addTo(crossGroup);
        }
        // One invisible line along the whole path takes the pointer: Layer 2's
        // hover card, and in edit mode the same bend gestures as a same-floor link.
        var hit = L.polyline(pts, {
          color: st.color, weight: Math.max(HIT_PX, st.width + 12), opacity: 0, interactive: true,
          pane: "floor_links", renderer: crossRenderer, baseWeight: st.width,
        }).addTo(crossGroup);
        wireLinkTip(hit, e);
        hit.on("mousedown", function (ev) { onLinePress(ev, e, CROSS_STORE); });
        hit.on("click", function (ev) {
          if (!state.editing || adjust || !pk || !editableOn(e, CROSS_STORE)) return;
          L.DomEvent.stopPropagation(ev);
          linkSel = { id: e.id, level: CROSS_STORE, handle: null };
          drawHandles();
        });
      });
    }
    function tickCross() {
      drawCrossLinks();
      if (trans && performance.now() - trans.t0 < FADE_MS + 20) { requestAnimationFrame(tickCross); return; }
      trans = null;
      drawCrossLinks();
    }

    // ── Polygons ────────────────────────────────────────────────────────
    function polygonColor(p) {
      var f = deepestField(p.codes);
      return R.locGroupColor(f ? f.kind : "building", family());
    }
    function drawPolygons() { drawAll(); }
    function drawPolygon(p, level, f) {
      var color = polygonColor(p);
      var dashed = (deepestField(p.codes) || {}).kind === "floor" || (deepestField(p.codes) || {}).kind === "jb";
      var shape = L.polygon(p.points.map(function (q) { return localToLatLng(level, q[0], q[1]); }), {
        color: color, weight: 2, fillColor: color, fillOpacity: 0.12, dashArray: dashed ? "6 4" : null,
        pane: f.name, renderer: f.renderer,
      });
      shape.bindTooltip(esc(groupName(p.codes)) + ' <span class="topo-phys-codes">' + esc(codesLabel(p.codes)) + '</span>',
        { permanent: true, direction: "center", className: "topo-phys-polygon-label", pane: f.name });
      // A click or a right-click opens the polygon's menu (Reshape, Change
      // group, Delete) — right-click added on operator request 2026-11-17.
      function polyMenu(e) {
        if (!state.editing || level !== state.layer || adjust || drawHandler) return;
        L.DomEvent.stopPropagation(e);
        if (e.originalEvent && e.type === "contextmenu") e.originalEvent.preventDefault();
        openPolygonMenu(p, e.originalEvent, shape.getElement());
      }
      shape.on("click", polyMenu);
      shape.on("contextmenu", polyMenu);
      if (isContainer(p)) {
        shape.on("dblclick", function (e) {
          if (state.editing) return;
          L.DomEvent.stopPropagation(e); // not the map's double-click zoom
          openContainerView(p);
        });
      }
      function hoverLabel(on) {
        var tip = shape.getTooltip && shape.getTooltip();
        var el = tip && tip.getElement && tip.getElement();
        if (el) el.classList.toggle("is-hover", on);
      }
      shape.on("mouseover", function () { hoverLabel(true); });
      shape.on("mouseout", function () { hoverLabel(false); });
      f.group.addLayer(shape);
      polygonShapes[p.id] = shape;
    }
    // The menu is anchored to the shape / marker element, never to mapEl:
    // showRowMenu ignores a pointerdown INSIDE its anchor, so a mapEl anchor
    // meant a click anywhere on the map could never dismiss the menu.
    function openPolygonMenu(p, ev, anchorEl) {
      if (typeof showRowMenu !== "function") return;
      showRowMenu(anchorEl || ev.target, [
        { heading: groupName(p.codes) },
        { label: "Reshape", onSelect: function () { reshapePolygon(p); } },
        { label: "Change group", onSelect: function () { pickGroup(function (codes) { p.codes = codes; changed("polygons"); drawPolygons(); restageAllCodes(); }, p.codes); } },
      ].concat(isContainer(p) && !hasRoomView(p) && typeof ctx.createView === "function" && ctx.canEdit
        ? [{ label: "Create Room view", onSelect: function () { createContainerView(p, p.layer || 0); } }] : []).concat([
        { label: "Delete polygon", danger: true, onSelect: function () {
          state.polygons = state.polygons.filter(function (q) { return q.id !== p.id; });
          changed("polygons"); drawPolygons(); restageAllCodes();
        } },
      ]), { menuAt: { x: ev.clientX, y: ev.clientY }, label: "Polygon", overMap: true });
    }
    function reshapePolygon(p) {
      var shape = polygonShapes[p.id];
      if (!shape || !shape.editing) { ctx.toast("Reshaping needs the drawing tools", "error"); return; }
      endReshape(true); // another polygon's reshape keeps what it has
      shape.editing.enable();
      ctx.toast("Drag the corner points; click the map outside the polygon or the check mark when done");
      var level = state.layer;
      var onClick = function () { finish(true); };
      var finish = function (keep) {
        if (reshaping !== session) return;
        reshaping = null;
        map.off("click", onClick);
        try { shape.editing.disable(); } catch (e) { /* shape already gone */ }
        if (!keep) return;
        var ring = shape.getLatLngs()[0] || [];
        if (ring.length < 3) return;
        p.points = ring.map(function (ll) { var q = latLngToLocal(level, ll); return [q.x, q.y]; });
        changed("polygons");
        drawPolygons();
        restageAllCodes();
      };
      var session = { finish: finish };
      reshaping = session;
      setTimeout(function () { if (reshaping === session) map.on("click", onClick); }, 0);
    }
    function endReshape(keep) { if (reshaping) reshaping.finish(keep); }
    function startDrawing() {
      if (!state.editing) return;
      if (!L.Draw || !L.Draw.Polygon) { ctx.toast("The drawing tools did not load", "error"); return; }
      pickGroup(function (codes) {
        if (drawHandler) { try { drawHandler.disable(); } catch (e) {} }
        var color = polygonColor({ codes: codes });
        drawHandler = new L.Draw.Polygon(map, { shapeOptions: { color: color, weight: 2, fillOpacity: 0.12 }, showArea: false, allowIntersection: false });
        map.once(L.Draw.Event.CREATED, function (e) {
          var ring = (e.layer.getLatLngs()[0] || []).map(function (ll) { var q = latLngToLocal(state.layer, ll); return [q.x, q.y]; });
          drawHandler = null;
          if (ring.length < 3) return;
          var poly = { id: newId("poly"), codes: codes, points: ring, layer: state.layer };
          state.polygons.push(poly);
          changed("polygons");
          drawPolygons();
          restageAllCodes();
          // A room or junction box gets its Room view now (operator request 2026-11-17).
          if (isContainer(poly) && typeof ctx.createView === "function" && ctx.canEdit) {
            var drawnOn = state.layer;
            askCreateRoomView(poly).then(function (yes) { if (yes) createContainerView(poly, drawnOn); });
          }
        });
        drawHandler.enable();
        ctx.toast("Drawing " + groupName(codes) + " — click to add points, click the first point to close, right-drag moves the map, Esc cancels");
      });
    }

    // A container's Room view: its own (viewId), else a Room view that stands
    // for the same room (rule 150). Missing, it is created where the viewer
    // may (Device Map write), else the viewer is told.
    function containerRegion(p, level) {
      var r = Object.assign(emptyCodes(), polyCodes(p.codes));
      r.floor = floorCodeFor(level, state.layers.length > 0);
      r.rack = null; r.junctionBox = null;
      return r;
    }
    function viewForContainer(p) {
      var views = ctx.listViews ? ctx.listViews() : [];
      return (p.viewId && views.filter(function (v) { return v.id === p.viewId; })[0]) || null;
    }
    // A Room view that already stands for this room (rule 150) — linked
    // rather than duplicated when the operator asks for one.
    function roomViewByRegion(p, level) {
      var views = ctx.listViews ? ctx.listViews() : [];
      if (p.codes.junctionBox) return null; // a box's view is only ever its own
      var want = containerRegion(p, level);
      return views.filter(function (v) { return v.mode === "room" && v.region && codesEqual(polyCodes(v.region), polyCodes(want)) && String(v.region.floor || "") === String(want.floor || ""); })[0] || null;
    }
    function containerViewName(p) {
      return p.codes.junctionBox ? "JB " + p.codes.junctionBox : String(p.codes.room);
    }
    async function createContainerView(p, level) {
      if (typeof ctx.createView !== "function" || !ctx.canEdit) return null;
      var existing = viewForContainer(p) || roomViewByRegion(p, level);
      if (existing) { if (p.viewId !== existing.id) { p.viewId = existing.id; changed("polygons"); drawAll(); } return existing; }
      var base = containerViewName(p), names = [base];
      if (p.codes.building) names.push(base + " (" + p.codes.building + ")");
      for (var n = 2; n <= 5; n++) names.push(base + " " + n);
      for (var i = 0; i < names.length; i++) {
        try {
          var created = await ctx.createView({ name: names[i], mode: "room", region: containerRegion(p, level) });
          p.viewId = created.id;
          changed("polygons");
          drawAll(); // its devices now live in the view: hidden while viewing
          ctx.toast("Room view “" + created.name + "” created — double-click the shape while viewing to open it");
          return created;
        } catch (err) {
          var msg = err && err.message ? err.message : String(err);
          if (!/already exists/i.test(msg)) { ctx.toast("Room view not created — " + msg, "error"); return null; }
        }
      }
      ctx.toast("Room view not created — every name tried is taken", "error");
      return null;
    }
    async function openContainerView(p) {
      if (typeof ctx.openView !== "function") return;
      var v = viewForContainer(p);
      if (v) ctx.openView(v.id);
      else ctx.toast(containerViewName(p) + " has no Room view — edit the map and choose Create Room view on the shape to make one");
    }
    // "Create a Room view for …?" — asked after a room or junction-box polygon
    // is drawn (operator request 2026-11-17). Resolves true / false.
    function askCreateRoomView(p) {
      return new Promise(function (resolve) {
        if (typeof buildOverlay !== "function") { resolve(true); return; }
        var settled = false;
        var name = containerViewName(p);
        var body = '<p style="margin:0">Create a Room view for <strong>' + esc(name) + '</strong>? Its devices then live in that view: hidden here while viewing, and a double-click on the shape opens it.</p>' +
          '<p class="hint" style="margin:8px 0 0">Without one, the shape only groups its devices, and they stay on this map. You can create it later from the shape’s menu.</p>';
        var footer = '<button type="button" class="btn btn-secondary" data-cv="no">No, keep the devices here</button>' +
          '<button type="button" class="btn btn-primary" data-cv="yes">Create Room view</button>';
        var dlg = buildOverlay(1300, "Create a Room view?", body, footer, function () { if (!settled) { settled = true; resolve(false); } });
        dlg.overlay.querySelector('[data-cv="no"]').addEventListener("click", function () { settled = true; resolve(false); dlg.close(); });
        dlg.overlay.querySelector('[data-cv="yes"]').addEventListener("click", function () { settled = true; resolve(true); dlg.close(); });
      });
    }

    // The "Draw polygon for which group?" dialog: the groups the site's
    // descriptions already name, plus a new group inside any of them.
    function pickGroup(onPick, current) {
      if (typeof buildOverlay !== "function") return;
      // Areas, buildings and rooms only, each group cut back to those levels:
      // a device's floor comes from the floor it is placed on (rule 168), so a
      // floor group here would decide nothing (operator request 2026-11-17),
      // and a rack or a junction box is not drawn as a polygon — it is listed
      // under its room, not offered (rule 148(d), operator request 2026-11-18).
      var pickCodes = pickerCodes;
      var holders = holdersFromData(data);
      var groups = [];
      groupsFromData(data).concat(state.polygons.map(function (p) { return p.codes; })).forEach(function (g) {
        var c = pickCodes(g);
        if (polyHasCodes(c) && !groups.some(function (x) { return codesEqual(x, c); })) groups.push(c);
      });
      groups.sort(function (a, b) { return codesKey(a).localeCompare(codesKey(b)); });
      var drawn = {};
      layerPolys().forEach(function (p) { drawn[codesKey(pickCodes(p.codes))] = true; });
      var rows = groups.map(function (g, i) {
        var f = deepestField(g);
        var color = R.locGroupColor(f ? f.kind : "building", family());
        var checked = current ? codesEqual(pickCodes(current), g) : i === 0;
        return '<label class="topo-phys-group" style="margin-left:' + (groupDepth(g) * 18) + 'px">' +
          '<input type="radio" name="topo-pg" value="' + i + '"' + (checked ? " checked" : "") + '>' +
          '<span class="topo-phys-swatch" style="background:' + color + '"></span>' +
          '<span>' + esc(groupName(g)) + '</span>' +
          (drawn[codesKey(g)] ? ' <span class="badge badge-readonly">drawn</span>' : '') +
          '<span class="topo-phys-codes">' + esc(codesLabel(g)) + '</span></label>' +
          (holders[codesKey(g)] || []).map(function (h) {
            return '<div class="topo-phys-group is-holder" style="margin-left:' + ((groupDepth(g) + 1) * 18 + 22) + 'px">' +
              '<span class="topo-phys-swatch" style="background:' + R.locGroupColor(h.kind === "rack" ? "ra" : "jb", family()) + '"></span>' +
              '<span>' + esc(h.label) + '</span></div>';
          }).join("");
      }).join("");
      var parentOptions = '<option value="-1">Nothing — a group of its own</option>' + groups.map(function (g, i) {
        return '<option value="' + i + '">' + esc(codesLabel(g)) + '</option>';
      }).join("");
      var body =
        '<p class="hint" style="margin:0 0 8px">Areas, buildings and rooms from the location codes in device descriptions. A device dropped inside the polygon takes these codes when you save, and its floor from the floor it is on. A room gets its own Room view: its devices are hidden on this map while viewing, and a double-click on the shape opens the view. The racks and junction boxes listed under a room are its Room view\u2019s; they can\u2019t be drawn.</p>' +
        '<div class="topo-phys-groups">' + (rows || '<p class="hint">No device has location codes yet — make a new group below.</p>') + '</div>' +
        '<label class="topo-phys-group topo-phys-group-new"><input type="radio" name="topo-pg" value="new"' + (groups.length ? "" : " checked") + '> <strong>New group</strong></label>' +
        '<div class="topo-phys-new" style="display:grid;grid-template-columns:150px 1fr;gap:8px;margin-top:6px">' +
          '<select id="topo-pg-kind" aria-label="Kind">' + POLY_FIELDS.filter(function (f) { return f.field !== "floor" && f.field !== "junctionBox"; }).map(function (f) { return '<option value="' + f.field + '">' + f.word + '</option>'; }).join("") + '</select>' +
          '<input id="topo-pg-name" type="text" maxlength="64" placeholder="Name, e.g. Shipping" aria-label="Name">' +
          '<label for="topo-pg-parent" style="align-self:center;font-size:0.82rem">Part of</label>' +
          '<select id="topo-pg-parent">' + parentOptions + '</select>' +
          '<p class="hint" style="grid-column:1 / -1;margin:0">The group this one sits within. A Building "Shop" that is part of <code>a:Depot</code> gives a device <code>a:Depot b:Shop</code>; with Nothing it gets only <code>b:Shop</code>.</p>' +
        '</div>';
      var footer = '<button type="button" class="btn btn-secondary" data-pg="cancel">Cancel</button>' +
        '<button type="button" class="btn btn-primary" data-pg="ok">' + (current ? "Use this group" : "Start drawing") + '</button>';
      var dlg = buildOverlay(1100, current ? "Change the polygon's group" : "Draw polygon for which group?", body, footer);
      dlg.overlay.querySelector('[data-pg="cancel"]').addEventListener("click", dlg.close);
      dlg.overlay.querySelector("#topo-pg-name").addEventListener("input", function () {
        var nw = dlg.overlay.querySelector('input[name="topo-pg"][value="new"]');
        if (nw) nw.checked = true;
      });
      dlg.overlay.querySelector('[data-pg="ok"]').addEventListener("click", function () {
        var pick = dlg.overlay.querySelector('input[name="topo-pg"]:checked');
        if (!pick) return;
        var codes;
        if (pick.value === "new") {
          var field = dlg.overlay.querySelector("#topo-pg-kind").value;
          var name = dlg.overlay.querySelector("#topo-pg-name").value.trim().replace(/\s+/g, " ");
          var parentIdx = Number(dlg.overlay.querySelector("#topo-pg-parent").value);
          if (!name) { ctx.toast("Give the new group a name", "error"); return; }
          if (/(?:^|\s)(?:jb|ra|a|b|f|r|u):/i.test(name)) { ctx.toast("A group name can't contain another location code", "error"); return; }
          var parent = parentIdx >= 0 ? normCodes(groups[parentIdx]) : emptyCodes();
          var fieldIdx = CODE_FIELDS.findIndex(function (f) { return f.field === field; });
          if (fieldIdx <= groupDepth(parent)) {
            ctx.toast("A " + CODE_FIELDS[fieldIdx].word.toLowerCase() + " can't sit inside " + groupName(parent), "error");
            return;
          }
          codes = Object.assign({}, parent);
          codes[field] = name;
        } else {
          codes = normCodes(groups[Number(pick.value)]);
        }
        dlg.close();
        onPick(codes);
      });
    }

    // ── Devices ─────────────────────────────────────────────────────────
    function nodeColor(d) { return d.nodeColor || "#64748b"; }
    function iconHtml(d) {
      var t = R.nodeAssetType(d) || "";
      // No vendor logo: the type's default icon, white on the health
      // colour — the same icon the Layer 2 graph draws.
      if (!d.iconUrl) {
        return '<div class="topo-phys-node is-type-icon" style="border-color:' + esc(nodeColor(d)) +
          ';background:' + esc(nodeColor(d)) + '">' + R.typeIconSvg(t, 16, "#ffffff") + '</div>';
      }
      return '<div class="topo-phys-node" style="border-color:' + esc(nodeColor(d)) + '"><img src="' + esc(d.iconUrl) + '" alt=""></div>';
    }
    // A device's name is a marker of its own in the floor's pane, so every
    // name sits over every icon (z-offset LABEL_Z), and the one under the
    // mouse — or whose icon is under it — comes to the front. A label is its
    // device: click, double-click, the menu and a drag all act on the icon
    // (operator request 2026-11-17).
    var LABEL_Z = 1000000, LABEL_Z_HOVER = 2000000;
    function drawMarkers() { drawAll(); }
    function addMarker(id, level) {
      var d = nodeById[id];
      var p = placementsOf(level)[id];
      if (!d || !p || !visOn("devices")) return;
      // Inside a room / junction-box polygon: hidden while viewing.
      if (containedIn[id] && !state.editing) return;
      var f = floorPane(level);
      var ll = localToLatLng(level, p.x, p.y);
      var m = L.marker(ll, {
        icon: L.divIcon({ className: "topo-phys-marker", html: iconHtml(d), iconSize: [34, 34], iconAnchor: [17, 17] }),
        draggable: state.editing && level === state.layer,
        keyboard: false,
        title: d.label || "",
        pane: f.name,
      });
      var lab = L.marker(ll, {
        icon: L.divIcon({ className: "topo-phys-label", html: '<div class="topo-phys-name">' + esc(d.label || d.id) + '</div>', iconSize: [0, 0], iconAnchor: [0, 0] }),
        draggable: state.editing && level === state.layer,
        keyboard: false,
        pane: f.name,
        zIndexOffset: LABEL_Z,
      });
      function lift(on) {
        lab.setZIndexOffset(on ? LABEL_Z_HOVER : LABEL_Z);
        var el = lab.getElement && lab.getElement();
        if (el) el.classList.toggle("is-hover", on); // shown while labels are hover-only
      }
      [m, lab].forEach(function (mk) {
        var other = mk === m ? lab : m;
        mk.on("mouseover", function () { lift(true); });
        mk.on("mouseout", function () { lift(false); });
        mk.on("drag", function () {
          other.setLatLng(mk.getLatLng());
          placementsOf(level)[id] = latLngToLocal(level, mk.getLatLng());
          drawLinksFor(id);
        });
        mk.on("dragend", function () {
          placementsOf(level)[id] = latLngToLocal(level, mk.getLatLng());
          changed("placements");
          stageCodesFor(id);
          // The room outlines follow (this redraws the floor, the marker included).
          setTimeout(function () { drawFloor(level); drawCrossLinks(); paintSelected(); }, 0);
        });
        mk.on("click", function () { select(id); });
        mk.on("dblclick", function () { ctx.openAsset(d.assetId || id); });
        mk.on("contextmenu", function (e) {
          if (!state.editing || level !== state.layer || typeof showRowMenu !== "function") return;
          showRowMenu(m.getElement() || e.originalEvent.target, [
            { heading: d.label || "Device" },
            { label: "Open", onSelect: function () { ctx.openAsset(d.assetId || id); } },
            { label: "Remove from map", danger: true, onSelect: function () { removePlacement(id); } },
          ], { menuAt: { x: e.originalEvent.clientX, y: e.originalEvent.clientY }, label: "Device", overMap: true });
        });
      });
      m._topoId = id;
      (clusterOf[level] || f.group).addLayer(m);
      f.group.addLayer(lab);
      if (containedIn[id]) {
        // Editing: drawn faint inside its container, still draggable out.
        [m, lab].forEach(function (x) { var el = x.getElement && x.getElement(); if (el) el.classList.add("is-contained"); });
      }
      markers[id] = m;
      labels[id] = lab;
      paintSelected();
    }
    function place(id, latlng) {
      if (!state.editing || !nodeById[id]) return;
      // A device is on one layer at a time (rule 152): placing it here takes
      // it off any other layer.
      Object.keys(byLayer).forEach(function (k) {
        if (Number(k) !== state.layer && byLayer[k][id]) {
          delete byLayer[k][id];
          ctx.stagePlacements(Object.assign({}, byLayer[k]), Number(k));
        }
      });
      state.placements[id] = latLngToLocal(state.layer, latlng);
      if (markers[id]) { dropLayer(markers[id]); delete markers[id]; }
      if (labels[id]) { dropLayer(labels[id]); delete labels[id]; }
      Object.keys(floorPanes).forEach(function (k) { if (Number(k) !== state.layer) drawFloor(Number(k)); });
      drawFloor(state.layer);
      changed("placements");
      stageCodesFor(id);
      drawLinksFor(id);
      ctx.refreshSidebar();
    }
    // Removing a placement never touches codes (rule 148) — but a change
    // this session staged for it no longer has a drop behind it.
    // The selected device: its marker is ringed and map.js fills the details
    // pane's info card with it. A click on the map's background clears it.
    function select(id) {
      selectedId = id || null;
      paintSelected();
      if (typeof ctx.selectAsset === "function") ctx.selectAsset(selectedId);
    }
    function paintSelected() {
      [markers, labels].forEach(function (set) {
        Object.keys(set).forEach(function (mid) {
          var el = set[mid].getElement && set[mid].getElement();
          if (el) el.classList.toggle("is-selected", mid === selectedId);
        });
      });
    }

    function removePlacement(id) {
      delete state.placements[id];
      if (markers[id]) { dropLayer(markers[id]); delete markers[id]; }
      if (labels[id]) { dropLayer(labels[id]); delete labels[id]; }
      ctx.stageLocationCode(nodeById[id] ? (nodeById[id].assetId || id) : id, null);
      changed("placements");
      drawFloor(state.layer);
      drawLinksFor(id);
      ctx.refreshSidebar();
    }
    // Rule 148: inside a polygon → that group's area / building / floor
    // (rule 148(a): only the levels the polygon sets; the room, rack and
    // junction box are never touched); outside every polygon → nothing.
    function stageCodesFor(id) {
      var d = nodeById[id];
      var p = state.placements[id];
      if (!d || !p) return;
      var assetId = d.assetId || id;
      var poly = innermostPolygon(layerPolys(), [p.x, p.y]);
      var want = poly ? polyCodes(poly.codes) : emptyCodes();
      // Rule 152 / 168: a floor layer gives its floor NUMBER (the ground is
      // 1 when the view has floors; on a single-floor view it gives none and
      // clears an old one).
      want.floor = floorCodeFor(state.layer, state.layers.length > 0);
      touchedCodes[id] = true;
      var levels = POLY_FIELDS.map(function (f) { return f.field; }).filter(function (k) { return want[k] !== null || k === "floor"; });
      var cur = normCodes(currentCodes[id]);
      var same = levels.every(function (k) { return String(want[k] || "").toLowerCase() === String(cur[k] || "").toLowerCase(); });
      if (!levels.length || same) { ctx.stageLocationCode(assetId, null); return; }
      ctx.stageLocationCode(assetId, want, {
        name: d.label || assetId,
        from: currentCodes[id] || emptyCodes(),
        levels: levels,
      });
    }
    function restageAllCodes() { Object.keys(state.placements).forEach(stageCodesFor); }
    // Floor numbers moved (the ground became floor 1, 2026-11-17), or a floor
    // was added or deleted: every placed device whose f: code no longer
    // matches its floor gets a floor-only change staged, listed in the save's
    // "descriptions will change" confirmation. A device already changed in
    // this session is restaged whole on the floor in view. A single-floor
    // view never clears floor codes in bulk.
    var touchedCodes = {};
    function restageFloorCodes() {
      if (!state.editing) return;
      var hasFloors = state.layers.length > 0;
      levels().forEach(function (level) {
        if (level === 0 && !hasFloors) return;
        var want = floorCodeFor(level, hasFloors);
        Object.keys(placementsOf(level)).forEach(function (id) {
          var d = nodeById[id];
          if (!d) return;
          if (touchedCodes[id]) { if (level === state.layer) stageCodesFor(id); return; }
          var cur = normCodes(currentCodes[id]);
          if (String(cur.floor || "").toLowerCase() === String(want || "").toLowerCase()) return;
          ctx.stageLocationCode(d.assetId || id, Object.assign(emptyCodes(), { floor: want }), {
            name: d.label || d.assetId || id,
            from: currentCodes[id] || emptyCodes(),
            levels: ["floor"],
          });
        });
      });
    }

    // ── Links ───────────────────────────────────────────────────────────
    // ── Links: Layer 2's hover tooltip, and its bends and end points ────
    // A link's hover card is Layer 2's (topology-render.js → edgeTooltipHtml),
    // fed through a two-method adapter so it reads the same element data.
    var EE = window.PolarisTopologyEdgeEditor || null;
    var pathKeyById = {};
    if (EE) EE.assignPathKeys(edges).forEach(function (k, i) { pathKeyById[edges[i].id] = k; });
    // Built on the first hover (tipGraph).
    var tipCy = null;
    // `line` takes the pointer; `look` (default `line`) is the drawn line
    // that thickens while hovered.
    function wireLinkTip(line, e, look) {
      look = look || line;
      line.on("mouseover", function (ev) {
        if (!tipCy) tipCy = tipGraph(elements, nodeById, window.cytoscape);
        var html = linkTipHtml(R, tipCy, e);
        if (!html || !ctx.linkTip) return;
        look.setStyle({ weight: (look.options.baseWeight || 2) + 2 });
        ctx.linkTip.show(html, ev.originalEvent.clientX, ev.originalEvent.clientY);
      });
      line.on("mousemove", function (ev) { if (ctx.linkTip) ctx.linkTip.move(ev.originalEvent.clientX, ev.originalEvent.clientY); });
      line.on("mouseout", function () { look.setStyle({ weight: look.options.baseWeight || 2 }); if (ctx.linkTip) ctx.linkTip.hide(); });
    }
    // A connection's pointer target: an invisible line HIT_PX wide along the
    // drawn one, so hovering, clicking and bending it needs no pixel-perfect
    // aim (operator request 2026-11-17).
    var HIT_PX = 18;
    // A floor's hand-drawn paths live in that floor's placement blob under
    // Layer 2's own keys (edgepath:<pathKey>:b<n> / :s / :t): bends in the
    // floor's plan units, end points as a unit direction on screen.
    var END_PX = 17;
    function pathsOf(level) { return EE ? EE.parsePaths(placementsOf(level)) : {}; }
    function savePaths(level, paths) {
      var pl = placementsOf(level);
      Object.keys(pl).forEach(function (k) { if (k.indexOf("edgepath:") === 0) delete pl[k]; });
      Object.assign(pl, EE.serializePaths(paths));
      // A cross-floor link's path lives on the ground's floor even while another floor is viewed.
      changed(level === state.layer ? "placements" : "allPlacements");
      if (crossLive) { crossLive = null; drawCrossLinks(); }
    }
    // An end point sits on a ring round its device: along the stored
    // direction, or (automatic) facing the next point of the line.
    function endLatLng(center, dir, toward) {
      var c = map.latLngToContainerPoint(center);
      if (!dir) {
        var t = map.latLngToContainerPoint(toward);
        var dx = t.x - c.x, dy = t.y - c.y, len = Math.sqrt(dx * dx + dy * dy);
        if (len < 1e-6) return center;
        dir = { x: dx / len, y: dy / len };
      }
      return map.containerPointToLatLng(L.point(c.x + dir.x * END_PX, c.y + dir.y * END_PX));
    }
    // Rule 188(a): a floor-0 link that rides ArcGIS lines is drawn through them
    // (cable-run-geometry.js), ignoring its bends and end directions. `alt`
    // previews a drag: { add: run } joins one more, { without: id } drops one.
    var G = window.PolarisCableRunGeometry || null;
    var SNAP_PX = 12;
    function routedRuns(e, level, alt) {
      if (level !== 0 || !arcgisLayers || !G || !arcgisLayers.visible()) return null;
      var pk = pathKeyById[e.id];
      var rs = pk ? arcgisLayers.linkRuns(pk) : [];
      if (alt && alt.without) rs = rs.filter(function (r) { return r.id !== alt.without; });
      if (alt && alt.add && rs.indexOf(alt.add) === -1) rs = rs.concat([alt.add]);
      return rs.length ? rs : null;
    }
    function isRouted(e, level) { return !isCross(e) && !!routedRuns(e, level); }
    function lngLat(ll) { return [ll.lng, ll.lat]; }
    // Where a device is drawn: on its own floor (a link between floors has its
    // ends on two), falling back to `level`.
    function devCenter(id, level) {
      var lv = layerOfDevice(id);
      if (lv === null) lv = level;
      // A device hidden in a container: its links end at the container.
      var box = containedIn[id];
      if (box && !state.editing && box.level === lv) return visualLatLng(lv, polygonMiddle(box.poly, lv));
      var p = placementsOf(lv)[id];
      return visualLatLng(lv, localToLatLng(lv, p.x, p.y));
    }
    // A link can be edited from the floor it is on — for a link between
    // floors, from either end's floor.
    function editableOn(e, level) {
      if (!isCross(e)) return level === state.layer;
      return layerOfDevice(e.source) === state.layer || layerOfDevice(e.target) === state.layer;
    }
    function redrawLink(e, level, path) {
      if (isCross(e)) { crossLive = { pk: pathKeyById[e.id], path: path }; drawCrossLinks(); return; }
      if (linkLines[e.id]) linkLines[e.id].setLatLngs(linePoints(e, level, path));
    }
    function linePoints(e, level, path, alt) {
      var S = devCenter(e.source, level), T = devCenter(e.target, level);
      var rs = isCross(e) ? null : routedRuns(e, level, alt);
      if (rs) {
        var r = G.route(lngLat(S), lngLat(T), G.orderRuns(lngLat(S), lngLat(T), rs));
        var via = r.slice(1, -1).map(function (p) { return L.latLng(p[1], p[0]); });
        return [endLatLng(S, null, via.length ? via[0] : T)].concat(via, [endLatLng(T, null, via.length ? via[via.length - 1] : S)]);
      }
      var mid = ((path && path.bends) || []).map(function (q) { return localToLatLng(level, q.x, q.y); });
      return [endLatLng(S, path && path.s, mid.length ? mid[0] : T)].concat(mid, [endLatLng(T, path && path.t, mid.length ? mid[mid.length - 1] : S)]);
    }
    var linkSel = null;      // { id, level, handle: "b<n>" | "s" | "t" | null }
    var handleLayers = [];
    function addLine(e, level) {
      var a = placementsOf(level)[e.source], b = placementsOf(level)[e.target];
      if (!a || !b || !nodeById[e.source] || !nodeById[e.target] || !visOn("links")) return;
      var f = floorPane(level);
      var st = R.edgeLineStyle(e, family());
      var pk = pathKeyById[e.id];
      var pts = linePoints(e, level, pk ? pathsOf(level)[pk] : null);
      var line = L.polyline(pts, {
        color: st.color, weight: st.width, dashArray: st.dash, interactive: false, pane: f.name, renderer: f.renderer,
        baseWeight: st.width, baseDash: st.dash,
      });
      var hit = L.polyline(pts, {
        color: st.color, weight: Math.max(HIT_PX, st.width + 12), opacity: 0, interactive: true, pane: f.name, renderer: f.renderer,
      });
      // A link on a ring: the Layer 2 graph's yellow outline, drawn underneath.
      var halo = st.halo ? L.polyline(pts, {
        color: st.halo, weight: st.width + 4, opacity: 0.9, interactive: false, pane: f.name, renderer: f.renderer, lineCap: "round", lineJoin: "round",
      }) : null;
      // The hit line and the outline follow every redraw of the drawn one.
      var setLls = line.setLatLngs;
      line.setLatLngs = function (lls) { hit.setLatLngs(lls); if (halo) halo.setLatLngs(lls); return setLls.call(line, lls); };
      wireLinkTip(hit, e, line);
      hit.on("mousedown", function (ev) { onLinePress(ev, e, level); });
      hit.on("click", function (ev) {
        if (!state.editing || level !== state.layer || adjust || !pk) return;
        L.DomEvent.stopPropagation(ev); // not a background click
        linkSel = { id: e.id, level: level, handle: null };
        drawHandles();
      });
      if (halo) { f.group.addLayer(halo); linkHalos[e.id] = halo; }
      f.group.addLayer(line);
      f.group.addLayer(hit);
      linkLines[e.id] = line;
      linkHits[e.id] = hit;
      if (linkSel && linkSel.id === e.id) drawHandles();
    }
    // Press a line in edit mode: a drag past a few pixels drops a new bend
    // under the pointer and moves it; a plain click selects the line and
    // shows its handles (Layer 2's gestures).
    function onLinePress(ev, e, level) {
      if (!state.editing || !editableOn(e, level) || adjust || !EE || ev.originalEvent.button !== 0) return;
      var pk = pathKeyById[e.id];
      if (!pk) return;
      var cross = isCross(e);
      L.DomEvent.stop(ev.originalEvent);
      map.dragging.disable();
      var start = map.mouseEventToContainerPoint(ev.originalEvent);
      var bendAt = null;
      var paths = pathsOf(level);
      // Rule 188(a): over an ArcGIS line the drag previews the link routed
      // through it (no bend); a link already riding lines never takes bends.
      var routed = isRouted(e, level);
      var moved = false;
      var hit = null;
      function onMove(mv) {
        var cp = map.mouseEventToContainerPoint(mv);
        if (!moved && cp.distanceTo(start) < 4) return;
        moved = true;
        hit = !cross && level === 0 && arcgisLayers && G ? arcgisLayers.hitRun(cp, SNAP_PX) : null;
        if (arcgisLayers) arcgisLayers.highlight(hit ? hit.key : null);
        if (hit || routed) {
          if (bendAt !== null) { paths[pk].bends.splice(bendAt, 1); bendAt = null; linkSel = null; }
          previewRoute(e, level, hit ? { add: hit.run } : null);
          return;
        }
        previewRoute(e, level, null, true);
        if (bendAt === null) {
          var path = paths[pk] || (paths[pk] = { bends: [] });
          path.bends = path.bends || [];
          if (path.bends.length >= EE.MAX_BENDS) return;
          var pts = linePoints(e, level, path).map(function (ll) { var c = map.latLngToContainerPoint(ll); return { x: c.x, y: c.y }; });
          bendAt = EE.insertIndex(pts[0], pts[pts.length - 1], pts.slice(1, -1), { x: start.x, y: start.y });
          path.bends.splice(bendAt, 0, latLngToLocal(level, map.containerPointToLatLng(start)));
          linkSel = { id: e.id, level: level, handle: "b" + bendAt };
        }
        paths[pk].bends[bendAt] = latLngToLocal(level, map.containerPointToLatLng(cp));
        redrawLink(e, level, paths[pk]);
      }
      function onUp() {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        map.dragging.enable();
        if (arcgisLayers) arcgisLayers.highlight(null);
        if (!moved) return; // a plain click: the line's click handler selects it
        // The click the browser fires after this release would reach the
        // map's background click and drop the selection: swallow it.
        var eat = function (ce) { ce.stopPropagation(); ce.preventDefault(); };
        window.addEventListener("click", eat, true);
        setTimeout(function () { window.removeEventListener("click", eat, true); }, 0);
        if (hit) { attachRun(e, level, hit, null); return; }
        if (bendAt === null) { previewRoute(e, level, null); return; }
        savePaths(level, paths);
        drawHandles();
      }
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
    }
    // A drag's preview of a link: `alt` (see routedRuns) draws it through one
    // more run, or without one, dashed; `styleOnly` just restores its look.
    function previewRoute(e, level, alt, styleOnly) {
      var line = linkLines[e.id];
      if (!line) return;
      var previewing = !!(alt && (alt.add || alt.without));
      line.setStyle({ dashArray: previewing ? "5 4" : (line.options.baseDash || null) });
      if (!styleOnly) line.setLatLngs(linePoints(e, level, pathsOf(level)[pathKeyById[e.id]], alt));
    }
    // Rule 188(a): drop a link onto an ArcGIS line (or move a line handle onto
    // another): the link rides it from now on.
    function attachRun(e, level, hit, replaceId) {
      var pk = pathKeyById[e.id];
      var ids = arcgisLayers.linkRunIds(pk).filter(function (x) { return x !== replaceId; });
      if (ids.indexOf(hit.id) === -1) ids.push(hit.id);
      if (!arcgisLayers.setLinkRuns(pk, ids)) previewRoute(e, level, null);
      linkSel = { id: e.id, level: level, handle: null };
      drawHandles();
    }
    function detachRun(e, runId) {
      var pk = pathKeyById[e.id];
      arcgisLayers.setLinkRuns(pk, arcgisLayers.linkRunIds(pk).filter(function (x) { return x !== runId; }));
    }
    // Lines loaded or a link's lines changed: redraw
    // every floor-0 line from its routes.
    function refreshRoutedLinks() {
      if (!map) return;
      edges.forEach(function (e) {
        var line = linkLines[e.id];
        if (!line || layerOfDevice(e.source) !== 0 || layerOfDevice(e.target) !== 0) return;
        line.setStyle({ dashArray: line.options.baseDash || null });
        line.setLatLngs(linePoints(e, 0, pathsOf(0)[pathKeyById[e.id]]));
      });
      if (linkSel && linkSel.level === 0) drawHandles();
    }
    function describeLink(pk) {
      var e = edges.filter(function (x) { return pathKeyById[x.id] === pk; })[0];
      if (!e) return "A link no longer on this view";
      var name = function (id) { return (nodeById[id] && (nodeById[id].label || nodeById[id].hostname)) || id; };
      return name(e.source) + " ↔ " + name(e.target);
    }
    // A routed link's handles: one on each run it rides, at the middle of its
    // stretch. Drag one onto another run to swap runs, or off every run to
    // leave it (the link goes straight when it rides nothing).
    function drawRunHandles(e, level) {
      var a = placementsOf(level)[e.source], b = placementsOf(level)[e.target];
      var S = lngLat(localToLatLng(level, a.x, a.y)), T = lngLat(localToLatLng(level, b.x, b.y));
      var ordered = G.orderRuns(S, T, routedRuns(e, level));
      ordered.forEach(function (run, i) {
        var mid = G.rideMidpoint(S, T, ordered, i);
        if (!mid) return;
        var part = "r" + run.id;
        var m = L.marker(L.latLng(mid[1], mid[0]), {
          draggable: true, keyboard: false, pane: "floor_links",
          icon: L.divIcon({ className: "topo-link-handle is-run" + (linkSel.handle === part ? " is-selected" : ""), iconSize: [14, 14], iconAnchor: [7, 7] }),
          title: "Drag onto another ArcGIS line, or off the line to leave it",
        });
        var over = null;
        m.on("click", function (ev) { L.DomEvent.stop(ev); linkSel.handle = part; drawHandles(); });
        m.on("dragstart", function () { linkSel.handle = part; });
        m.on("drag", function () {
          over = arcgisLayers.hitRun(map.latLngToContainerPoint(m.getLatLng()), SNAP_PX);
          arcgisLayers.highlight(over ? over.key : null);
          previewRoute(e, level, over && over.id === run.id ? null : { without: run.id, add: over ? over.run : null });
        });
        m.on("dragend", function () {
          arcgisLayers.highlight(null);
          if (over && over.id === run.id) { previewRoute(e, level, null); drawHandles(); return; }
          if (over) { attachRun(e, level, over, run.id); return; }
          linkSel.handle = null;
          detachRun(e, run.id);
        });
        m.addTo(map);
        handleLayers.push(m);
      });
    }
    // The selected line's handles: every bend (drag to move) and one end
    // point on each device (drag round the device to attach the line there).
    function clearHandles() { handleLayers.forEach(function (x) { x.remove(); }); handleLayers = []; }
    function drawHandles() {
      clearHandles();
      if (!linkSel || !state.editing || !map) return;
      var e = edges.filter(function (x) { return x.id === linkSel.id; })[0];
      var pk = e && pathKeyById[e.id];
      if (!e || !pk || (!isCross(e) && !linkLines[e.id])) { linkSel = null; return; }
      if (!editableOn(e, linkSel.level)) return;
      if (isRouted(e, linkSel.level)) { drawRunHandles(e, linkSel.level); return; }
      var level = linkSel.level, paths = pathsOf(level), path = paths[pk] || { bends: [] };
      var pts = linePoints(e, level, path);
      function handle(ll, part, round) {
        var on = linkSel.handle === part;
        var m = L.marker(ll, {
          draggable: true, keyboard: false, pane: "floor_links",
          icon: L.divIcon({ className: "topo-link-handle" + (round ? " is-end" : "") + (on ? " is-selected" : ""), iconSize: [12, 12], iconAnchor: [6, 6] }),
        });
        m.on("click", function (ev) { L.DomEvent.stop(ev); linkSel.handle = part; drawHandles(); });
        m.on("dragstart", function () { linkSel.handle = part; });
        m.on("drag", function () {
          var p = paths[pk] || (paths[pk] = { bends: [] });
          if (round) {
            var who = part === "s" ? e.source : e.target;
            var centre = devCenter(who, level);
            var c = map.latLngToContainerPoint(centre);
            var at = map.latLngToContainerPoint(m.getLatLng());
            var dx = at.x - c.x, dy = at.y - c.y, len = Math.sqrt(dx * dx + dy * dy);
            if (len < 1e-6) return;
            p[part] = { x: dx / len, y: dy / len };
            m.setLatLng(endLatLng(centre, p[part]));
          } else {
            p.bends[Number(part.slice(1))] = latLngToLocal(level, m.getLatLng());
          }
          redrawLink(e, level, p);
        });
        m.on("dragend", function () { savePaths(level, paths); drawHandles(); });
        m.addTo(map);
        handleLayers.push(m);
      }
      handle(pts[0], "s", true);
      (path.bends || []).forEach(function (b, i) { handle(pts[i + 1], "b" + i, false); });
      handle(pts[pts.length - 1], "t", true);
    }
    // Delete on a selected handle: a bend goes; an end point returns to automatic.
    function deleteSelectedHandle() {
      if (!linkSel || !linkSel.handle || !state.editing) return false;
      var e = edges.filter(function (x) { return x.id === linkSel.id; })[0];
      var pk = e && pathKeyById[e.id];
      if (!pk) return false;
      // Rule 188(a): Delete on a run handle takes the link off that run.
      if (linkSel.handle.charAt(0) === "r" && arcgisLayers) {
        var runId = linkSel.handle.slice(1);
        linkSel.handle = null;
        detachRun(e, runId);
        return true;
      }
      var paths = pathsOf(linkSel.level), path = paths[pk];
      if (!path) return false;
      if (linkSel.handle === "s" || linkSel.handle === "t") delete path[linkSel.handle];
      else path.bends.splice(Number(linkSel.handle.slice(1)), 1);
      linkSel.handle = null;
      savePaths(linkSel.level, paths);
      drawLinksFor(e.source);
      drawHandles();
      return true;
    }
    function drawLinks() { drawAll(); }
    function drawLinksFor(id) {
      (edgesByNode[id] || []).forEach(function (e) {
        if (linkLines[e.id]) { dropLayer(linkLines[e.id]); delete linkLines[e.id]; }
        if (linkHits[e.id]) { dropLayer(linkHits[e.id]); delete linkHits[e.id]; }
        if (linkHalos[e.id]) { dropLayer(linkHalos[e.id]); delete linkHalos[e.id]; }
        var la = layerOfDevice(e.source), lb = layerOfDevice(e.target);
        if (la !== null && la === lb) addLine(e, la);
      });
      drawCrossLinks();
    }

    // ── Drag in from the details pane ───────────────────────────────────
    function wireDrop() {
      if (dropWired) return;
      dropWired = true;
      mapEl.addEventListener("dragover", function (e) {
        if (!state.editing) return;
        var DLd = window.PolarisTopologyDeviceList;
        if (DLd && DLd.carries(e, DRAG_MIME)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        }
      });
      mapEl.addEventListener("drop", function (e) {
        if (!state.editing) return;
        var DLd = window.PolarisTopologyDeviceList;
        var id = DLd ? DLd.token(e, DRAG_MIME) : (e.dataTransfer && e.dataTransfer.getData(DRAG_MIME));
        if (!id) return;
        e.preventDefault();
        place(id, map.mouseEventToLatLng(e));
      });
    }

    // ── Background ──────────────────────────────────────────────────────
    function hasDrawing() { return layerPolys().length > 0 || Object.keys(state.placements).length > 0; }
    async function confirmClear(kindWord) {
      if (!hasDrawing()) return true;
      return typeof showConfirm === "function"
        ? showConfirm("Changing to " + kindWord + " clears the polygons and device placements drawn on the current background. Continue?")
        : false;
    }
    function clearDrawing() {
      Object.keys(state.placements).forEach(function (id) { ctx.stageLocationCode(nodeById[id] ? (nodeById[id].assetId || id) : id, null); });
      state.placements = {};
      state.polygons = state.polygons.filter(function (q) { return (q.layer || 0) !== state.layer; });
    }
    function openBackgroundMenu(anchor) {
      if (!state.editing || typeof showRowMenu !== "function") return;
      // One corner popover at a time: the menu drawn over the open Mouse
      // controls panel read as two-tone glass.
      if (typeof ctx.closePopovers === "function") ctx.closePopovers();
      if (state.layer !== 0) { openPlanMenu(anchor); return; }
      var bg = state.background;
      var isImage = bg && bg.kind === "image";
      showRowMenu(anchor, [
        { heading: "Ground (floor 1)" },
        { label: (isImage ? "" : "✓ ") + "OpenStreetMap", onSelect: async function () {
          if (!isImage) return;
          if (!(await confirmClear("the map"))) return;
          clearDrawing();
          state.background = null;
          dropPlans();
          changed("background", "polygons", "placements", "layers");
          buildMap();
          ctx.refreshSidebar();
        } },
        { label: isImage ? "Replace site plan" : "Upload site plan", onSelect: function () { chooseImage(); } },
      ].concat(groundCadItems()), { label: "Background", align: "end", overMap: true });
    }
    // A CAD drawing over the ground (operator request 2026-11-17): imported,
    // placed and adjusted like a floor's, drawn over the map or site plan.
    function groundCadItems() {
      var fp = floorPlan(0);
      var items = [{ separator: true },
        { label: fp ? "Replace CAD drawing (DXF)" : "Import CAD drawing (DXF)", onSelect: function () { chooseCad(0); } }];
      if (fp) {
        items.push({ label: "Place with two points", onSelect: function () { startPlacing(0); } });
        items.push({ label: "Adjust CAD drawing", onSelect: startAdjust });
        items.push({ label: "Remove CAD drawing", danger: true, onSelect: function () { setPlan(0, null, null); } });
      }
      return items;
    }
    // The floors' plans sit in ground units; a new ground starts them again
    // at their default place (their devices follow, staying on their plans).
    function dropPlans() {
      state.layers.forEach(function (l) { delete l.plan; });
      if (groundDrawing) delete groundDrawing.plan;
    }
    // A floor's plan: upload / replace, adjust (move, stretch, rotate), remove.
    function openPlanMenu(anchor) {
      var level = state.layer;
      var fp = floorPlan(level);
      var items = [{ heading: layerName(level) + " plan" },
        { label: fp ? "Replace floor plan" : "Upload floor plan", onSelect: function () { choosePlan(level); } },
        { label: fp && fp.bg.cad ? "Replace CAD drawing (DXF)" : "Import CAD drawing (DXF)", onSelect: function () { chooseCad(level); } }];
      if (fp && fp.bg.cad) items.push({ label: "Place with two points", onSelect: function () { startPlacing(level); } });
      if (fp) {
        items.push({ label: "Adjust floor plan", onSelect: startAdjust });
        items.push({ label: "Remove floor plan", danger: true, onSelect: function () { setPlan(level, null, null); } });
      }
      showRowMenu(anchor, items, { label: "Floor plan", align: "end", overMap: true });
    }
    // Changing a floor's plan keeps every device and polygon on it where it
    // is on the map: their plan coordinates are re-expressed in the new plan.
    function setPlan(level, background, plan) {
      var l = layerObj(level);
      if (!l && level === 0 && background) l = groundDrawing = { level: 0, name: "", background: null };
      if (!l) return;
      var pl = placementsOf(level);
      var spots = {};
      Object.keys(pl).forEach(function (id) {
        if (/^edgepath:.*:[st]$/.test(id)) return; // an end point is a direction, not a place
        spots[id] = localToLatLng(level, pl[id].x, pl[id].y);
      });
      var rings = {};
      state.polygons.forEach(function (p) {
        if ((p.layer || 0) === level) rings[p.id] = p.points.map(function (q) { return localToLatLng(level, q[0], q[1]); });
      });
      l.background = background;
      if (plan) l.plan = plan; else delete l.plan;
      if (level === 0 && !background) groundDrawing = null;
      Object.keys(spots).forEach(function (id) { pl[id] = latLngToLocal(level, spots[id]); });
      state.polygons.forEach(function (p) {
        if (rings[p.id]) p.points = rings[p.id].map(function (ll) { var q = latLngToLocal(level, ll); return [q.x, q.y]; });
      });
      changed("layers", "polygons", "placements");
      drawAll();
    }
    function choosePlan(level) {
      var input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/jpeg,image/webp";
      input.addEventListener("change", async function () {
        var file = input.files && input.files[0];
        if (!file) return;
        ctx.toast("Uploading the floor plan…");
        try {
          var img = await ctx.uploadBackground(file);
          if (!img || !img.id) throw new Error("no image returned");
          var bg = { kind: "image", imageId: img.id, width: img.width, height: img.height };
          var old = floorPlan(level);
          // A replacement keeps the old plan's place and size; a first plan
          // is framed to the screen.
          var plan = old ? Object.assign({}, old.plan) : framedPlan(planExtent(bg));
          if (old) { var oe = old.ext, ne = planExtent(bg); plan.sx = plan.sx * oe.w / ne.w; plan.sy = plan.sy * oe.h / ne.h; }
          setPlan(level, bg, plan);
          ctx.toast("Floor plan uploaded — Adjust floor plan to line it up; it is saved with the view when you save");
        } catch (err) {
          ctx.toast("Floor plan not uploaded — " + (err && err.message ? err.message : String(err)), "error");
        }
      });
      input.click();
    }

    // ── CAD drawings (rule 182) ─────────────────────────────────────────
    function cadFloors(exceptLevel) {
      return (groundDrawing ? [groundDrawing] : []).concat(state.layers)
        .filter(function (l) { return l.level !== exceptLevel && l.background && l.background.cad; });
    }
    // Where a drawing with a geographic location (longitude / latitude) goes:
    // its design point on that spot, its north up, at its own scale.
    function geoPlan(bg) {
      var geo = bg.cad && bg.cad.geo;
      if (!geo || imageGround() || !geo.metresPerUnit) return null;
      var ext = planExtent(bg);
      var L1 = Math.max(bg.cad.ext.maxX - bg.cad.ext.minX, bg.cad.ext.maxY - bg.cad.ext.minY);
      var d1 = geo.design, d2 = [geo.design[0] + geo.north[0] * L1, geo.design[1] + geo.north[1] * L1];
      var g1 = toGround(L.latLng(geo.lat, geo.lng));
      // Web Mercator metres stretch by 1 / cos(latitude).
      var g2 = [g1[0], g1[1] + L1 * geo.metresPerUnit / Math.cos(geo.lat * Math.PI / 180)];
      return fitTwoPoints(cadToPlan(bg, ext, d1), cadToPlan(bg, ext, d2), g1, g2, ext);
    }
    // A drawing in the same coordinates as another floor's: the same drawing
    // point lands on the same spot (two corners of the new drawing, carried
    // through the other floor's placement).
    function lineUpPlan(bg, refLevel) {
      var ref = floorPlan(refLevel);
      if (!ref || !ref.bg.cad) return null;
      var ext = planExtent(bg), c = bg.cad.ext;
      var d1 = [c.minX, c.minY], d2 = [c.maxX, c.maxY];
      var g = [d1, d2].map(function (d) { var q = cadToPlan(ref.bg, ref.ext, d); return planToGround(ref.plan, ref.ext, q[0], q[1]); });
      return fitTwoPoints(cadToPlan(bg, ext, d1), cadToPlan(bg, ext, d2), g[0], g[1], ext);
    }
    function chooseCad(level) {
      var input = document.createElement("input");
      input.type = "file";
      input.accept = ".dxf";
      input.addEventListener("change", async function () {
        var file = input.files && input.files[0];
        if (!file) return;
        ctx.toast("Reading the drawing…");
        try {
          var a = await ctx.analyzeCad(file);
          if (!a || !a.layers) throw new Error("the drawing could not be read");
          openCadDialog(level, file, a);
        } catch (err) {
          ctx.toast("Drawing not read — " + (err && err.message ? err.message : String(err)), "error");
        }
      });
      input.click();
    }
    function openCadDialog(level, file, a) {
      if (typeof buildOverlay !== "function") return;
      var old = floorPlan(level);
      var unitOpts = CAD_UNITS.map(function (u) {
        var mine = u[0] === a.units.code && u[0];
        return '<option value="' + u[0] + '"' + (u[0] === a.units.code ? " selected" : "") + ">" + esc(u[1]) +
          (mine ? (a.unitsGuessed ? " (guessed)" : " (from the drawing)") : "") + "</option>";
      }).join("");
      var layerRows = a.layers.map(function (l) {
        var on = !CAD_SHEET_LAYER.test(l.name);
        return '<li><label><input type="checkbox" data-cad-layer="' + esc(l.name) + '"' + (on ? " checked" : "") + '>' +
          '<span class="topo-cad-layer-name">' + esc(l.name) + '</span><span class="topo-cad-layer-count">' + fmtCount(l.count) + "</span></label></li>";
      }).join("");
      // Placement: the drawing's own location, another CAD floor's coordinates, this floor's last drawing, or two points.
      var places = [];
      if (a.geo && !imageGround()) places.push({ v: "geo", t: "Use the drawing's location", d: "It carries a geographic location: it lands in place, north up, at its own scale." });
      if (old && old.bg.cad) places.push({ v: "lineup:" + level, t: "Keep this floor's placement", d: "Same coordinates as the drawing it replaces (" + esc(old.bg.cad.file) + ")." });
      cadFloors(level).forEach(function (l) {
        var share = Math.round(overlapShare(a.ext, l.background.cad.ext) * 100);
        places.push({ v: "lineup:" + l.level, t: "Line up with " + esc(layerName(l.level)), d: "Uses its placement: right when both drawings share coordinates, as levels from one survey do. They overlap " + share + " %." });
      });
      places.push({ v: "hand", t: "Line it up by hand", d: "Drag, stretch and turn it until it lines up with the floor above; right-drag moves the map." });
      places.push({ v: "two", t: "Place with two points", d: "Click two places on the drawing, then the same two on the map." });
      var placeHtml = places.map(function (p, i) {
        return '<label class="topo-cad-place-opt"><input type="radio" name="topo-cad-place" value="' + esc(p.v) + '"' + (i === 0 ? " checked" : "") + '>' +
          '<span><strong>' + p.t + '</strong><span class="hint" style="display:block;margin:2px 0 0">' + p.d + "</span></span></label>";
      }).join("");
      var skipped = Object.keys(a.skipped || {}).filter(function (k) { return a.skipped[k]; });
      var body =
        '<div class="topo-cad">' +
          '<div class="topo-cad-main">' +
            '<div class="topo-cad-file"><strong>' + esc(file.name) + '</strong><span class="hint" style="margin:0">' +
              (file.size >= 1048576 ? (file.size / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(file.size / 1024)) + " KB") + " · " + fmtCount(a.shapes) + " shapes" + (a.version ? " · " + esc(a.version) : "") + "</span></div>" +
            '<div class="topo-cad-preview" data-cad-preview></div>' +
            (skipped.length ? '<div class="hint" style="margin:0">Not drawn: ' + esc(skipped.map(function (k) { return a.skipped[k] + " " + k; }).join(", ")) + ".</div>" : "") +
            (a.truncated ? '<div class="hint" style="margin:0;color:var(--color-warning)">The drawing is very large: only the first part is shown and kept.</div>' : "") +
          "</div>" +
          '<div class="topo-cad-side">' +
            '<div class="form-group" style="margin:0"><label for="topo-cad-units">Drawing units</label><select id="topo-cad-units">' + unitOpts + "</select>" +
              '<div class="hint">' + (a.unitsGuessed
                ? "The drawing doesn’t say its units; this is a guess from its " + (a.units.code === 6 ? "metric" : "imperial") + " setting. State plane drawings are usually US survey feet."
                : "How long one drawing unit is. Read from the file; change it only if the drawing says otherwise.") + "</div></div>" +
            '<div><div class="card-title" style="margin:0 0 6px">Layers</div><ul class="topo-cad-layers">' + layerRows + "</ul>" +
              '<div class="hint">Untick the title block, border and anything you don’t want on the map. Only ticked layers are kept.</div></div>' +
            '<div><div class="card-title" style="margin:0 0 6px">Placement</div>' + placeHtml + "</div>" +
          "</div>" +
        "</div>";
      var footer =
        '<span class="topo-cad-note" style="margin:0 auto 0 0">Polaris keeps the drawing of the ticked layers, not the DXF file.</span>' +
        '<button type="button" class="btn btn-secondary" data-cad="cancel">Cancel</button>' +
        '<button type="button" class="btn btn-primary" data-cad="ok">Import</button>';
      var dlg = buildOverlay(1100, "Import CAD drawing — " + layerName(level), body, footer, null, true);
      drawCadPreview(dlg.overlay.querySelector("[data-cad-preview]"), a);
      var box = dlg.overlay;
      function ticked() {
        return Array.prototype.filter.call(box.querySelectorAll("[data-cad-layer]"), function (c) { return c.checked; })
          .map(function (c) { return c.getAttribute("data-cad-layer"); });
      }
      box.addEventListener("change", function (e) {
        var cb = e.target.closest && e.target.closest("[data-cad-layer]");
        if (cb) {
          var name = cb.getAttribute("data-cad-layer");
          box.querySelectorAll("[data-cad-preview] g[data-cad-l]").forEach(function (g) {
            if (g.getAttribute("data-cad-l") === name) g.style.display = cb.checked ? "" : "none";
          });
        }
      });
      box.querySelector('[data-cad="cancel"]').addEventListener("click", dlg.close);
      box.querySelector('[data-cad="ok"]').addEventListener("click", async function () {
        var layers = ticked();
        if (!layers.length) { ctx.toast("Tick at least one layer", "error"); return; }
        var units = Number(box.querySelector("#topo-cad-units").value);
        var pick = (box.querySelector('input[name="topo-cad-place"]:checked') || {}).value || "two";
        var btn = this;
        btn.disabled = true;
        try {
          var img = await ctx.importCad(file, layers, units);
          if (!img || !img.id || !img.cad) throw new Error("no drawing returned");
          var bg = { kind: "image", imageId: img.id, width: img.width, height: img.height, cad: img.cad };
          var plan = null;
          if (pick === "geo") plan = geoPlan(bg);
          else if (pick.indexOf("lineup:") === 0) plan = lineUpPlan(bg, Number(pick.slice(7)));
          var two = pick === "two" && !plan;
          var hand = !plan && !two;
          if (!plan) plan = framedPlan(planExtent(bg));
          dlg.close();
          setPlan(level, bg, plan);
          if (two) {
            startPlacing(level);
            ctx.toast("Drawing imported — now place it: click a place on the drawing, then the same place on the map");
          } else if (hand) {
            startAdjust();
            ctx.toast("Drawing imported — drag it into place; Done when it lines up");
          } else {
            ctx.toast("Drawing imported and placed — it is saved with the view when you save");
          }
        } catch (err) {
          btn.disabled = false;
          ctx.toast("Drawing not imported — " + (err && err.message ? err.message : String(err)), "error");
        }
      });
    }
    // The dialog's preview: the server's thinned paths, one group per layer
    // (so a layer's tick shows or hides it), drawn with DOM calls only.
    function drawCadPreview(holder, a) {
      if (!holder || !a.preview) return;
      var NS = "http://www.w3.org/2000/svg";
      var W = a.ext.maxX - a.ext.minX, H = a.ext.maxY - a.ext.minY;
      var k = 1000 / Math.max(W, H);
      var vw = W * k, vh = H * k;
      var svg = document.createElementNS(NS, "svg");
      svg.setAttribute("viewBox", "-10 -10 " + (vw + 20) + " " + (vh + 20));
      svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
      svg.setAttribute("aria-hidden", "true");
      var flip = document.createElementNS(NS, "g");
      flip.setAttribute("transform", "matrix(1 0 0 -1 0 " + vh + ")");
      svg.appendChild(flip);
      var groups = {};
      function group(i) {
        if (groups[i]) return groups[i];
        var g = document.createElementNS(NS, "g");
        g.setAttribute("data-cad-l", a.preview.layerIndex[i]);
        if (CAD_SHEET_LAYER.test(a.preview.layerIndex[i])) g.style.display = "none";
        flip.appendChild(g);
        return (groups[i] = g);
      }
      a.preview.paths.forEach(function (p) {
        var pts = [];
        for (var i = 0; i + 1 < p.p.length; i += 2) pts.push(p.p[i] + "," + p.p[i + 1]);
        var el = document.createElementNS(NS, "polyline");
        el.setAttribute("points", pts.join(" "));
        group(p.l).appendChild(el);
      });
      a.preview.texts.forEach(function (t) {
        var el = document.createElementNS(NS, "text");
        el.setAttribute("transform", "translate(" + t.x + " " + t.y + ") scale(1 -1) rotate(" + (-t.r) + ")");
        el.setAttribute("font-size", String(Math.max(2, t.h)));
        el.textContent = t.t;
        group(t.l).appendChild(el);
      });
      holder.appendChild(svg);
    }

    // Two-point placing: a place on the drawing, the same place on the map,
    // twice. The plan follows live; Done keeps it, Cancel / Esc puts it back.
    var placing = null;
    function startPlacing(level) {
      var fp = floorPlan(level);
      if (!fp || !state.editing || !map) return;
      endAdjust();
      endPlacing(false);
      placing = { level: level, saved: fp.layer.plan ? Object.assign({}, fp.layer.plan) : null, pts: [], pins: [], bar: document.createElement("div") };
      placing.bar.className = "topo-plan-bar topo-cad-place";
      placing.bar.addEventListener("click", function (e) {
        if (e.target.closest('[data-place="done"]')) { changed("layers"); endPlacing(true); }
        else if (e.target.closest('[data-place="cancel"]')) endPlacing(false);
        else if (e.target.closest('[data-place="over"]')) { restorePlaced(); placing.pts = []; clearPins(); renderPlacing(); }
      });
      host.appendChild(placing.bar);
      host.classList.add("is-placing");
      renderPlacing();
    }
    function clearPins() { placing.pins.forEach(function (m) { m.remove(); }); placing.pins = []; }
    function restorePlaced() {
      var l = layerObj(placing.level);
      if (!l) return;
      if (placing.saved) l.plan = Object.assign({}, placing.saved); else delete l.plan;
      drawAll();
    }
    function endPlacing(keep) {
      if (!placing) return;
      if (!keep) restorePlaced();
      clearPins();
      if (placing.bar.parentNode) placing.bar.parentNode.removeChild(placing.bar);
      host.classList.remove("is-placing");
      placing = null;
    }
    function onPlaceClick(ll) {
      if (!placing) return;
      var n = placing.pts.length; // 0..3: drawing, map, drawing, map
      if (n >= 4) return;
      var pair = Math.floor(n / 2) + 1;
      var onMap = n % 2 === 1;
      if (onMap) placing.pts.push(toGround(ll));
      else { var q = latLngToLocal(placing.level, ll); placing.pts.push([q.x, q.y]); }
      placing.pins.push(L.marker(ll, {
        interactive: false, keyboard: false, pane: "floor_links",
        icon: L.divIcon({ className: "topo-cad-pin" + (onMap ? " is-map" : "") + (pair === 2 ? " is-second" : ""), html: "<span>" + pair + "</span>", iconSize: [24, 24], iconAnchor: [12, 12] }),
      }).addTo(map));
      if (placing.pts.length === 4) {
        var fp = floorPlan(placing.level);
        var plan = fp && fitTwoPoints(placing.pts[0], placing.pts[2], placing.pts[1], placing.pts[3], fp.ext);
        if (!plan) {
          ctx.toast("Pick two places further apart", "error");
          placing.pts.length = 2;
          placing.pins.splice(2).forEach(function (m) { m.remove(); });
        } else {
          fp.layer.plan = plan;
          drawAll();
        }
      }
      renderPlacing();
    }
    // The scale the two points imply against the drawing's own units — a
    // large difference is usually a point clicked in the wrong place.
    function scaleCheck(level) {
      var fp = floorPlan(level);
      var cad = fp && fp.bg.cad;
      if (!cad || imageGround() || !cad.units || !cad.units.metres) return null;
      var lat = fromGround([fp.plan.cx, fp.plan.cy]).lat;
      var W = cad.ext.maxX - cad.ext.minX;
      var metres = fp.plan.sx * Math.cos(lat * Math.PI / 180) * fp.ext.w / W;
      var ratio = metres / cad.units.metres;
      var short = (CAD_UNITS.filter(function (u) { return u[0] === cad.units.code; })[0] || [0, "", ""])[2];
      return { ratio: ratio, text: "The drawing is in " + cad.units.name.toLowerCase() + "; your points make one unit " + ratio.toFixed(3) + " " + short +
        " (" + (Math.abs(ratio - 1) * 100).toFixed(1) + " % off)." };
    }
    function renderPlacing() {
      if (!placing) return;
      var fp = floorPlan(placing.level);
      var n = placing.pts.length;
      var status = function (pair) {
        var d = n > (pair - 1) * 2, g = n > (pair - 1) * 2 + 1;
        return "drawing " + (d ? "✓" : "…") + " · map " + (g ? "✓" : "…");
      };
      var next = n >= 4 ? "Done keeps this placement." : n % 2 === 0 ? "Click a place you can find on both — on the drawing." : "Now click the same place on the map.";
      var chk = n >= 4 ? scaleCheck(placing.level) : null;
      placing.bar.innerHTML =
        "<strong>Place " + esc(layerName(placing.level)) + "</strong>" +
        '<span class="hint" style="margin:0">' + esc(fp && fp.bg.cad ? fp.bg.cad.file : "") + "</span>" +
        '<span class="topo-cad-step"><span class="topo-cad-dot">1</span>' + status(1) + "</span>" +
        '<span class="topo-cad-step"><span class="topo-cad-dot is-second">2</span>' + status(2) + "</span>" +
        "<span>" + esc(next) + "</span>" +
        (chk ? '<span class="topo-cad-scale' + (Math.abs(chk.ratio - 1) > 0.05 ? " is-off" : "") + '">' + esc(chk.text) + "</span>" : "") +
        '<button type="button" class="btn btn-secondary btn-sm" data-place="over">Start over</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-place="cancel">Cancel</button>' +
        '<button type="button" class="btn btn-primary btn-sm" data-place="done"' + (n >= 4 ? "" : " disabled") + ">Done</button>";
    }

    // ── Adjusting a floor's plan ────────────────────────────────────────
    // Drag = move; drag a corner = resize keeping its shape; Ctrl + corner =
    // stretch freely (operator decision 2026-11-16); Alt + drag = rotate.
    // Done or Esc finishes.
    var adjust = null;
    function planCorners(fp) {
      return [[0, 0], [fp.ext.w, 0], [fp.ext.w, fp.ext.h], [0, fp.ext.h]].map(function (q) {
        return fromGround(planToGround(fp.plan, fp.ext, q[0], q[1]));
      });
    }
    function startAdjust() {
      var fp = floorPlan(state.layer);
      if (!fp || !state.editing || !map) return;
      if (!fp.layer.plan) fp.layer.plan = Object.assign({}, fp.plan);
      endPlacing(true);
      adjust = { level: state.layer, bar: document.createElement("div"), shapes: [] };
      adjust.bar.className = "topo-plan-bar";
      adjust.bar.innerHTML = '<strong>Adjusting ' + esc(layerName(state.layer)) + "'s plan</strong>" +
        '<span class="hint" style="margin:0">Drag to move it · drag a corner to resize · Ctrl + corner stretches freely · Alt + drag rotates · right-drag moves the map</span>' +
        lineUpButtonHtml(fp) +
        '<button type="button" class="btn btn-secondary btn-sm" data-plan="reset">Reset</button>' +
        '<button type="button" class="btn btn-primary btn-sm" data-plan="done">Done</button>';
      host.appendChild(adjust.bar);
      adjust.bar.addEventListener("click", function (e) {
        var lu = e.target.closest('[data-plan="lineup"]');
        if (lu) { pickLineUp(lu); return; }
        if (e.target.closest('[data-plan="done"]')) endAdjust();
        else if (e.target.closest('[data-plan="reset"]')) {
          var l = layerObj(adjust.level);
          if (!l) return;
          l.plan = framedPlan(planExtent(l.background));
          changed("layers");
          drawFloor(adjust.level); drawCrossLinks(); drawAdjustShapes();
        }
      });
      map.dragging.disable();
      map.doubleClickZoom.disable();
      mapEl.addEventListener("pointerdown", onAdjustDown, true);
      // Right-drag pans: the browser's menu would open on release.
      mapEl.addEventListener("contextmenu", noMenu, true);
      host.classList.add("is-adjusting");
      applyFloorLook(true);
      drawCrossLinks();
      drawAdjustShapes();
    }
    // "Line up with <floor>" on the adjust bar (operator request 2026-11-17):
    // the import's line-up (lineUpPlan) on demand, so a floor follows an
    // edit to the one it was lined up with without a re-import. A one-off
    // copy, never a link: nothing moves unless the operator asks. Offered
    // only for a CAD floor while another floor has a CAD drawing.
    function lineUpButtonHtml(fp) {
      if (!fp.bg || !fp.bg.cad) return "";
      var others = cadFloors(adjust.level);
      if (!others.length) return "";
      var word = others.length === 1 ? "Line up with " + layerName(others[0].level) : "Line up with";
      return '<button type="button" class="btn btn-secondary btn-sm" data-plan="lineup"' +
        ' title="Place this drawing by another floor’s drawing: right when both share coordinates">' + esc(word) + "</button>";
    }
    function pickLineUp(btn) {
      if (!adjust) return;
      var others = cadFloors(adjust.level);
      if (others.length === 1) { lineUpWith(others[0].level); return; }
      if (typeof showRowMenu !== "function") return;
      showRowMenu(btn, [{ heading: "Line up with" }].concat(others.map(function (l) {
        return { label: layerName(l.level), onSelect: function () { lineUpWith(l.level); } };
      })), { label: "Line up with", overMap: true });
    }
    function lineUpWith(refLevel) {
      var l = adjust && layerObj(adjust.level);
      var ref = layerObj(refLevel);
      if (!l || !l.background || !l.background.cad || !ref || !ref.background || !ref.background.cad) return;
      var plan = lineUpPlan(l.background, refLevel);
      if (!plan) { ctx.toast("That floor's drawing can't be lined up with", "error"); return; }
      l.plan = plan;
      changed("layers");
      drawFloor(adjust.level); drawCrossLinks(); drawAdjustShapes();
      var share = Math.round(overlapShare(l.background.cad.ext, ref.background.cad.ext) * 100);
      ctx.toast(share < 50
        ? "Lined up with " + layerName(refLevel) + ", but the drawings overlap only " + share + " %: check they share coordinates"
        : "Lined up with " + layerName(refLevel), share < 50 ? "warning" : undefined);
    }
    function noMenu(e) { e.preventDefault(); e.stopPropagation(); }
    function endAdjust() {
      if (!adjust) return;
      mapEl.removeEventListener("pointerdown", onAdjustDown, true);
      mapEl.removeEventListener("contextmenu", noMenu, true);
      adjust.shapes.forEach(function (x) { x.remove(); });
      if (adjust.bar.parentNode) adjust.bar.parentNode.removeChild(adjust.bar);
      host.classList.remove("is-adjusting");
      adjust = null;
      if (map) { map.dragging.enable(); map.doubleClickZoom.enable(); applyFloorLook(true); drawCrossLinks(); }
    }
    function drawAdjustShapes() {
      if (!adjust) return;
      adjust.shapes.forEach(function (x) { x.remove(); });
      var fp = floorPlan(adjust.level);
      if (!fp) { endAdjust(); return; }
      var corners = planCorners(fp);
      var accent = "#38bdf8";
      adjust.shapes = [L.polygon(corners, { color: accent, weight: 2, dashArray: "6 4", fill: false, interactive: false, pane: "floor_links", renderer: crossRenderer }).addTo(map)]
        .concat(corners.map(function (ll) {
          return L.circleMarker(ll, { radius: 6, color: accent, weight: 2, fillColor: "#ffffff", fillOpacity: 1, interactive: false, pane: "floor_links", renderer: crossRenderer }).addTo(map);
        }));
    }
    function onAdjustDown(e) {
      if (!adjust || (e.button !== 0 && e.button !== 2) || e.target.closest(".topo-plan-bar, .leaflet-control")) return;
      var fp = floorPlan(adjust.level);
      if (!fp) return;
      var l = fp.layer;
      var cp = map.mouseEventToContainerPoint(e);
      var corners = planCorners(fp).map(function (ll) { return map.latLngToContainerPoint(ll); });
      var ci = -1;
      corners.forEach(function (c, i) { if (ci < 0 && c.distanceTo(cp) < 12) ci = i; });
      var ring = corners.map(function (c) { return [c.x, c.y]; });
      // Left-drag works the plan; right-drag (or a drag off the plan) moves the
      // whole map (operator request 2026-11-16; Leaflet dragging is off while adjusting).
      var mode = e.button === 2 ? "pan" : e.altKey ? "rotate" : ci >= 0 ? "scale" : pointInRing([cp.x, cp.y], ring) ? "move" : "pan";
      e.preventDefault();
      e.stopPropagation();
      var g0 = toGround(map.containerPointToLatLng(cp));
      var start = Object.assign({}, l.plan);
      var pending = false;
      function redraw() { pending = false; if (!adjust) return; drawFloor(adjust.level); drawCrossLinks(); drawAdjustShapes(); }
      var last = cp;
      function onMove(ev) {
        if (mode === "pan") {
          var now = map.mouseEventToContainerPoint(ev);
          map.panBy(last.subtract(now), { animate: false });
          last = now;
          return;
        }
        var g = toGround(map.containerPointToLatLng(map.mouseEventToContainerPoint(ev)));
        var p = l.plan;
        if (mode === "move") {
          p.cx = start.cx + g[0] - g0[0];
          p.cy = start.cy + g[1] - g0[1];
        } else if (mode === "rotate") {
          var a0 = Math.atan2(g0[1] - start.cy, g0[0] - start.cx), a1 = Math.atan2(g[1] - start.cy, g[0] - start.cx);
          p.rot = start.rot + (a1 - a0) * 180 / Math.PI;
        } else {
          var nxt = cornerDragPlan(start, fp.ext, ci, g, !(ev.ctrlKey || ev.metaKey));
          p.sx = nxt.sx; p.sy = nxt.sy; p.cx = nxt.cx; p.cy = nxt.cy;
        }
        if (!pending) { pending = true; requestAnimationFrame(redraw); }
      }
      function onUp() {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        if (mode === "pan") return;
        changed("layers");
      }
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
    }
    function chooseImage() {
      var input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/jpeg,image/webp";
      input.addEventListener("change", async function () {
        var file = input.files && input.files[0];
        if (!file) return;
        if (!(await confirmClear("an image"))) return;
        ctx.toast("Uploading the background…");
        try {
          var img = await ctx.uploadBackground(file);
          if (!img || !img.id) throw new Error("no image returned");
          clearDrawing();
          state.background = { kind: "image", imageId: img.id, width: img.width, height: img.height };
          dropPlans();
          changed("background", "polygons", "placements", "layers");
          buildMap();
          ctx.refreshSidebar();
          ctx.toast("Background uploaded — it is saved with the view when you save");
        } catch (err) {
          ctx.toast("Background not uploaded — " + (err && err.message ? err.message : String(err)), "error");
        }
      });
      input.click();
    }
    // The OSM view the operator framed becomes the view's background on
    // commit (operator request: "when they exit edit mode it saves the zoom
    // and coordinates").
    function captureOsmView() {
      if (!map || (state.background && state.background.kind === "image")) return;
      var c = map.getCenter();
      var cur = state.background;
      var layer = cur && cur.kind === "osm" && cur.layer === "satellite" ? "satellite" : "map";
      var next = { kind: "osm", center: [Number(c.lat.toFixed(7)), Number(c.lng.toFixed(7))], zoom: map.getZoom(), layer: layer };
      if (cur && cur.kind === "osm" && cur.zoom === next.zoom && cur.center[0] === next.center[0] && cur.center[1] === next.center[1] && (cur.layer || "map") === layer) return;
      state.background = next;
      ctx.stageViewPatch({ background: next });
    }

    // ── Staging + history ───────────────────────────────────────────────
    function snapshot() {
      return JSON.stringify({ background0: background0, layers: state.layers, groundDrawing: groundDrawing, polygons: state.polygons, byLayer: byLayer,
        arcgisLayers: arcgisLayers ? arcgisLayers.snapshot() : null });
    }
    function stageAll(fields) {
      fields.forEach(function (f) {
        if (f === "polygons") ctx.stageViewPatch({ polygons: state.polygons });
        if (f === "background") ctx.stageViewPatch({ background: background0 });
        if (f === "layers") ctx.stageViewPatch({ layers: layersOut() });
        if (f === "placements") ctx.stagePlacements(Object.assign({}, state.placements), state.layer);
        if (f === "allPlacements") Object.keys(byLayer).forEach(function (k) { ctx.stagePlacements(Object.assign({}, byLayer[k]), Number(k)); });
      });
    }
    function changed() {
      var fields = Array.prototype.slice.call(arguments);
      stageAll(fields);
      var h = state.history;
      h.entries = h.entries.slice(0, h.index + 1);
      h.entries.push(snapshot());
      if (h.entries.length > HISTORY_MAX) h.entries.shift();
      h.index = h.entries.length - 1;
      ctx.historyChanged();
      if (fields.indexOf("placements") !== -1) paintLayerCtl();
    }
    function applySnapshot(s) {
      var o = JSON.parse(s);
      var before = JSON.stringify(state.background);
      background0 = o.background0;
      state.layers = o.layers;
      groundDrawing = o.groundDrawing || null;
      state.polygons = o.polygons;
      byLayer = o.byLayer;
      if (state.layer !== 0 && !layerObj(state.layer)) state.layer = 0;
      ctx.stageViewPatch({ background: background0, layers: layersOut(), polygons: state.polygons });
      stageAll(["allPlacements"]);
      paintLayerCtl();
      if (adjust) endAdjust();
      if (JSON.stringify(state.background) !== before) buildMap(); else drawAll();
      if (arcgisLayers && o.arcgisLayers) arcgisLayers.restore(o.arcgisLayers);
      restageAllCodes();
      ctx.refreshSidebar();
      ctx.historyChanged();
    }
    function resetHistory() {
      state.history = { entries: [snapshot()], index: 0 };
      ctx.historyChanged();
    }

    function paintDragging() {
      [markers, labels].forEach(function (set) {
        Object.keys(set).forEach(function (id) {
          var m = set[id];
          if (!m.dragging) return;
          if (state.editing && layerOfDevice(id) === state.layer) m.dragging.enable(); else m.dragging.disable();
        });
      });
    }
    function setEditing(on) {
      var wasEditing = state.editing;
      state.editing = !!on;
      if (viewLayer) { viewLayer = null; applyBaseLayer(); }
      paintDragging();
      if (!on && drawHandler) { try { drawHandler.disable(); } catch (e) {} drawHandler = null; }
      if (!on) { endReshape(false); endAdjust(); endPlacing(false); linkSel = null; clearHandles(); }
      host.classList.toggle("is-editing", !!on);
      closeVisPanel();
      paintVisClasses();
      if (wasEditing !== state.editing && map) { drawAll(); if (arcgisLayers && visAnyHidden()) arcgisLayers.draw(); }
      if (arcgisLayers) {
        arcgisLayers.setEditing(!!on);
        // Leaving edit mode drops (or has just committed) the session: show the
        // server's routes and the view's layers again, not the working copy.
        if (!on && wasEditing) arcgisLayers.load();
      }
      if (on) resetHistory();
      if (on && !wasEditing) { touchedCodes = {}; restageFloorCodes(); }
      paintLayerCtl();
    }

    // The details pane: what can be dragged on and what is already placed.
    // ── Floor layers (rule 152) ─────────────────────────────────────────
    // Layer 0 is the flat view. + / − step through the listed layers; while
    // editing, stepping past the last one offers to add a layer there.
    var layerCtl = document.createElement("div");
    layerCtl.className = "topo-layer-ctl";
    layerCtl.setAttribute("role", "group");
    layerCtl.setAttribute("aria-label", "Floor layer");
    host.appendChild(layerCtl);
    function levels() { return [0].concat(state.layers.map(function (l) { return l.level; })).sort(function (a, b) { return a - b; }); }
    // Rule 168: a floor is its number; its name is a label ("-1 Basement").
    function layerName(level) { var l = layerObj(level); return level === 0 ? "Ground" : (l && l.name ? l.name : "Floor " + floorNumber(level)); }
    function countOn(level) { return Object.keys(placementsOf(level)).filter(function (id) { return nodeById[id]; }).length; }
    function paintLayerCtl() {
      var lv = levels();
      var i = lv.indexOf(state.layer);
      var canUp = i < lv.length - 1 || state.editing;
      var canDown = i > 0 || state.editing;
      var n = countOn(state.layer);
      layerCtl.innerHTML =
        '<span class="topo-layer-cap">Floor</span>' +
        '<button type="button" class="btn btn-secondary btn-sm topo-layer-step" data-layer-step="1"' + (canUp ? "" : " disabled") + ' aria-label="Up a layer">+</button>' +
        '<span class="topo-layer-now" aria-live="polite"' + (state.editing && state.layer !== 0 ? ' title="Right-click to rename or delete this layer"' : "") + '>' +
          '<strong>' + floorNumber(state.layer) + '</strong><span>' + esc(layerName(state.layer)) + '</span><span class="topo-layer-n">' + n + ' device' + (n === 1 ? "" : "s") + '</span></span>' +
        '<button type="button" class="btn btn-secondary btn-sm topo-layer-step" data-layer-step="-1"' + (canDown ? "" : " disabled") + ' aria-label="Down a layer">−</button>' +
        (state.layer !== 0 ? '<button type="button" class="btn btn-secondary btn-sm topo-layer-zero" data-layer-zero>Ground</button>' : "");
    }
    function setLayer(level) {
      if (level === state.layer) return;
      endAdjust();
      endPlacing(false);
      linkSel = null;
      clearHandles();
      var from = state.layer;
      state.layer = level;
      selectedId = null;
      if (map) {
        if (!floorPanes[level]) drawFloor(level);
        paintDragging();
        trans = { from: from, t0: performance.now() };
        applyFloorLook(true);
        requestAnimationFrame(tickCross);
      }
      paintLayerCtl();
      ctx.refreshSidebar();
    }
    layerCtl.addEventListener("click", function (e) {
      if (e.target.closest("[data-layer-zero]")) { setLayer(0); return; }
      var step = e.target.closest("[data-layer-step]");
      if (!step) return;
      var dir = Number(step.getAttribute("data-layer-step"));
      var lv = levels();
      var i = lv.indexOf(state.layer);
      var next = lv[i + dir];
      if (next !== undefined) { setLayer(next); return; }
      if (state.editing) addLayer(dir > 0 ? lv[lv.length - 1] + 1 : lv[0] - 1);
    });
    layerCtl.addEventListener("contextmenu", function (e) {
      if (!state.editing || state.layer === 0 || !e.target.closest(".topo-layer-now") || typeof showRowMenu !== "function") return;
      e.preventDefault();
      var level = state.layer;
      showRowMenu(e.target.closest(".topo-layer-now"), [
        { heading: layerName(level) },
        { label: "Rename", onSelect: function () { nameLayer(level, false); } },
        { label: "Delete layer", danger: true, onSelect: function () { deleteLayer(level); } },
      ], { menuAt: { x: e.clientX, y: e.clientY }, label: "Layer", overMap: true });
    });
    function addLayer(level) { nameLayer(level, true); }
    function nameLayer(level, isNew) {
      if (typeof buildOverlay !== "function") return;
      var l = layerObj(level);
      var body = '<div class="form-group"><label for="tl-name">Name (optional)</label>' +
        '<input id="tl-name" type="text" maxlength="64" placeholder="e.g. ' + (level < 0 ? "Basement" : "Mezzanine") + '" value="' + esc(isNew ? "" : (l ? l.name : "")) + '">' +
        '<div class="hint">Floor ' + floorNumber(level) + '. A device placed on it gets <code>f:' + floorNumber(level) + '</code> when you save; the name is only a label.</div></div>';
      var footer = '<button type="button" class="btn btn-secondary" data-tl="cancel">Cancel</button>' +
        '<button type="button" class="btn btn-primary" data-tl="ok">' + (isNew ? "Add layer" : "Apply") + '</button>';
      var dlg = buildOverlay(1100, isNew ? "Add floor " + floorNumber(level) : "Rename floor " + floorNumber(level), body, footer);
      var input = dlg.overlay.querySelector("#tl-name");
      function apply() {
        var name = input.value.trim().replace(/\s+/g, " ");
        if (/(?:^|\s)(?:jb|ra|a|b|f|r|u):/i.test(name)) { ctx.toast("A floor name can't contain another location code", "error"); return; }
        var clash = name && state.layers.some(function (x) { return x.level !== level && (x.name || "").toLowerCase() === name.toLowerCase(); });
        if (clash) { ctx.toast("Another layer is already called " + name, "error"); return; }
        if (isNew) state.layers.push({ level: level, name: name, background: null });
        else if (l) l.name = name;
        state.layers.sort(function (a, b) { return a.level - b.level; });
        dlg.close();
        changed("layers");
        if (isNew) { setLayer(level); restageFloorCodes(); } else { paintLayerCtl(); Object.keys(state.placements).forEach(stageCodesFor); }
      }
      dlg.overlay.querySelector('[data-tl="cancel"]').addEventListener("click", dlg.close);
      dlg.overlay.querySelector('[data-tl="ok"]').addEventListener("click", apply);
      input.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); apply(); } });
      setTimeout(function () { try { input.focus(); input.select(); } catch (_) { /* closed */ } }, 0);
    }
    async function deleteLayer(level) {
      var n = countOn(level), polys = state.polygons.filter(function (q) { return (q.layer || 0) === level; }).length;
      var what = [n ? n + " placed device" + (n === 1 ? "" : "s") : "", polys ? polys + " polygon" + (polys === 1 ? "" : "s") : ""].filter(Boolean).join(" and ");
      var ok = typeof showConfirm === "function"
        ? await showConfirm("Delete " + layerName(level) + (what ? " and its " + what : "") + "? Codes already written to descriptions are not changed.")
        : false;
      if (!ok) return;
      Object.keys(placementsOf(level)).forEach(function (id) { ctx.stageLocationCode(nodeById[id] ? (nodeById[id].assetId || id) : id, null); });
      byLayer[level] = {};
      ctx.stagePlacements({}, level);
      state.polygons = state.polygons.filter(function (q) { return (q.layer || 0) !== level; });
      state.layers = state.layers.filter(function (x) { return x.level !== level; });
      state.layer = 0;
      changed("layers", "polygons");
      restageFloorCodes();
      drawAll();
      paintLayerCtl();
      ctx.refreshSidebar();
    }

    // The details pane's Device List (topology-device-list.js): every shown
    // device, the ones on the map highlighted with an × to take them off.
    function sidebarHtml() {
      var DL = window.PolarisTopologyDeviceList;
      if (!DL) return "";
      var rows = Object.keys(nodeById).map(function (id) {
        var d = nodeById[id];
        var t = R.nodeAssetType(d) || "";
        var codes = currentCodes[id];
        var on = layerOfDevice(id);
        return {
          id: id,
          label: d.label || id,
          // A device on ANOTHER layer says which; selecting it goes there.
          meta: on !== null && on !== state.layer ? (on === 0 ? "floor 1 · ground" : "floor " + floorNumber(on) + (layerObj(on) && layerObj(on).name ? " · " + layerObj(on).name : ""))
            : hasCodes(codes) ? codesLabel(codes) : String(t).replace(/_/g, " "),
          inUse: on === state.layer,
          title: on !== null && on !== state.layer ? "Placed on floor " + on : "",
        };
      }).sort(function (a, b) {
        return String(a.label).localeCompare(String(b.label), undefined, { numeric: true, sensitivity: "base" });
      });
      return DL.html({
        title: "Device List",
        hint: state.editing ? "Drag device from list to map." : "Edit the map to place devices.",
        rows: rows,
        editing: state.editing,
        filter: listFilter,
        selectedId: selectedId,
        removeLabel: "Remove from the map",
      });
    }
    function wireSidebar(pane) {
      var DL = window.PolarisTopologyDeviceList;
      if (!pane || !DL) return;
      DL.wire(pane, {
        dragMime: DRAG_MIME,
        onFilter: function (f) { listFilter = f; },
        onRemove: function (id) { if (state.editing && state.placements[id]) removePlacement(id); },
        onSelect: function (id) {
          var on = layerOfDevice(id);
          if (on !== null && on !== state.layer) setLayer(on);
          select(id);
          // A placed device is brought into view; one not on the map just
          // fills the info card.
          if (markers[id] && map) map.panTo(markers[id].getLatLng());
        },
      });
    }

    // Esc cancels what the canvas is in the middle of — drawing a polygon,
    // lining up a plan, placing by two points — and ONLY that: it is caught
    // in the capture phase and stopped, so map.js's Esc-closes-the-modal
    // listener never sees it (operator request 2026-11-17). With nothing
    // under way, Esc still closes the modal.
    function onKey(e) {
      if (e.key === "Escape" && visPanel) { e.preventDefault(); e.stopPropagation(); closeVisPanel(); return; }
      if (e.key !== "Escape" || !(drawHandler || adjust || placing)) return;
      e.preventDefault();
      e.stopPropagation();
      if (drawHandler) { try { drawHandler.disable(); } catch (x) {} drawHandler = null; }
      if (adjust) endAdjust();
      if (placing) endPlacing(false);
    }
    document.addEventListener("keydown", onKey, true);
    // While drawing a polygon a right-button drag moves the map, as it does
    // while lining up a plan (operator request 2026-11-17). Leaflet.draw never
    // sees the right button, so it drops no point, and no browser menu opens.
    function onDrawRightDown(e) {
      if (!drawHandler || e.button !== 2 || !map) return;
      e.preventDefault();
      e.stopPropagation();
      var last = map.mouseEventToContainerPoint(e);
      function mv(ev) {
        var now = map.mouseEventToContainerPoint(ev);
        map.panBy(last.subtract(now), { animate: false });
        last = now;
      }
      function up() {
        document.removeEventListener("pointermove", mv, true);
        document.removeEventListener("pointerup", up, true);
      }
      document.addEventListener("pointermove", mv, true);
      document.addEventListener("pointerup", up, true);
    }
    function blockDrawRight(e) {
      if (drawHandler && e.button === 2) { e.preventDefault(); e.stopPropagation(); }
    }
    function noDrawMenu(e) { if (drawHandler) { e.preventDefault(); e.stopPropagation(); } }
    mapEl.addEventListener("pointerdown", onDrawRightDown, true);
    mapEl.addEventListener("mousedown", blockDrawRight, true);
    mapEl.addEventListener("mouseup", blockDrawRight, true);
    mapEl.addEventListener("contextmenu", noDrawMenu, true);

    // ── The eye button's panel: what the map shows while viewing ──────────
    var visPanel = null;
    function paintVisClasses() {
      mapEl.classList.toggle("vis-no-device-labels", !labelsOn("devices"));
      mapEl.classList.toggle("vis-no-group-labels", !labelsOn("groups"));
      var btn = document.getElementById("topology-visibility");
      if (btn) btn.classList.toggle("is-active", visAnyHidden());
    }
    // Room outlines take no pointer: while group labels are hover-only, the
    // outline under the pointer shows its name.
    var hoverFrame = 0, hoverEv = null;
    function hoverOutlines() {
      hoverFrame = 0;
      if (!map || !hoverEv) return;
      var cp = map.mouseEventToContainerPoint(hoverEv);
      (hullsDrawn[state.layer] || []).forEach(function (h) {
        var ring = h.latlngs.map(function (ll) { var c = map.latLngToContainerPoint(ll); return [c.x, c.y]; });
        var el = h.marker.getElement && h.marker.getElement();
        if (el) el.classList.toggle("is-hover", pointInRing([cp.x, cp.y], ring));
      });
    }
    mapEl.addEventListener("mousemove", function (e) {
      if (labelsOn("groups")) return;
      hoverEv = e;
      if (!hoverFrame) hoverFrame = requestAnimationFrame(hoverOutlines);
    });
    function closeVisPanel() {
      if (!visPanel) return;
      document.removeEventListener("pointerdown", onVisOutside, true);
      if (visPanel.el.parentNode) visPanel.el.parentNode.removeChild(visPanel.el);
      visPanel = null;
    }
    function onVisOutside(e) {
      if (!visPanel) return;
      if (visPanel.el.contains(e.target) || (visPanel.anchor && visPanel.anchor.contains(e.target))) return;
      closeVisPanel();
    }
    function visPanelHtml() {
      function row(k, word, hint, withLabels) {
        var on = vis[k].show !== false;
        return '<label class="topo-vis-row"><input type="checkbox" data-vis-show="' + k + '"' + (on ? " checked" : "") + '> <span>' + word + '</span>' +
          (hint ? ' <span class="topo-vis-hint">' + hint + '</span>' : '') + '</label>' +
          (withLabels ? '<label class="topo-vis-row topo-vis-sub"><input type="checkbox" data-vis-labels="' + k + '"' +
            (vis[k].labels !== false ? " checked" : "") + (on ? "" : " disabled") + '> <span>Labels</span></label>' : '');
      }
      // The same switches viewing or editing. Which ArcGIS layers and types
      // the view hides is saved with it while editing (rule 188(c)); the
      // rest is this browser's own.
      var html = '<div class="dropdown-heading">Show on the map</div>' +
        row("devices", "Devices", "", true) +
        row("groups", "Groups", "areas, buildings and rooms", true) +
        row("links", "Connections", "", false);
      var arc = arcgisLayers ? arcgisLayers.layerList() : [];
      var away = arcgisLayers ? arcgisLayers.notHere() : [];
      if (arc.length || away.length) {
        html += '<div class="dropdown-divider"></div><div class="dropdown-heading">ArcGIS layers</div>';
        arc.forEach(function (l) {
          html += '<label class="topo-vis-row"><input type="checkbox" data-vis-arc="' + esc(l.id) + '"' + (l.shown ? " checked" : "") + '> ' +
            l.swatch + '<span>' + esc(l.title) + '</span></label>';
          if (l.hasLabels) {
            html += '<label class="topo-vis-row topo-vis-sub"><input type="checkbox" data-vis-arc-labels="' + esc(l.id) + '"' +
              (vis.arcLabelsOff[l.id] ? "" : " checked") + (l.shown ? "" : " disabled") + '> <span>Labels</span></label>';
          }
          (l.types || []).forEach(function (t) {
            html += '<label class="topo-vis-row topo-vis-sub"><input type="checkbox" data-vis-arc-type="' + esc(t.key) + '"' +
              (t.shown ? " checked" : "") + (l.shown ? "" : " disabled") + '> ' + t.swatch + '<span>' + esc(t.label) + '</span></label>';
          });
        });
        if (!arc.length) html += '<p class="topo-vis-hint topo-vis-note">No ArcGIS layer covers this part of the map.</p>';
        if (away.length) html += '<p class="topo-vis-hint topo-vis-note">Not here: ' + away.map(esc).join(", ") + '.</p>';
        var broken = arcgisLayers.brokenCount();
        if (broken) {
          html += '<p class="topo-vis-hint topo-vis-note"><span class="badge badge-expired">Route line missing</span> ' + broken + ' connection' +
            (broken === 1 ? " rides" : "s ride") + ' a line that is hidden, filtered out or gone from ArcGIS, and ' + (broken === 1 ? "is" : "are") + ' drawn straight there.</p>';
        }
        if (imageGround()) html += '<p class="topo-vis-hint topo-vis-note">ArcGIS layers draw over the map or satellite, not over a floor plan.</p>';
        html += '<p class="topo-vis-hint topo-vis-note">' + (canSaveArcgisLayers() ? "Layers and types: saved with this view."
          : "Layers and types: just for you until you close the map. Edit the map to save them with the view.") + '</p>';
      }
      html += '<p class="topo-vis-hint topo-vis-note">A hidden label shows when you point at its object.' +
        (state.editing ? " Hiding is just for you: it is not saved with the view." : "") + '</p>';
      return html;
    }
    // The ArcGIS section follows the map: the layers covering it change as it moves.
    function repaintVisPanel() { if (visPanel) visPanel.el.innerHTML = visPanelHtml(); }
    function openVisPanel(anchor) {
      if (visPanel) { closeVisPanel(); return; }
      var el = document.createElement("div");
      el.className = "btn-dropdown-menu open topo-vis-panel";
      el.setAttribute("role", "dialog");
      el.setAttribute("aria-label", "Show on the map");
      el.innerHTML = visPanelHtml();
      document.body.appendChild(el);
      var r = anchor.getBoundingClientRect();
      el.style.top = Math.max(8, r.top) + "px";
      el.style.right = Math.max(8, window.innerWidth - r.left + 8) + "px";
      visPanel = { el: el, anchor: anchor };
      setTimeout(function () { if (visPanel && visPanel.el === el) document.addEventListener("pointerdown", onVisOutside, true); }, 0);
      el.addEventListener("change", function (e) {
        var t = e.target;
        var k = t.getAttribute("data-vis-show"), kl = t.getAttribute("data-vis-labels");
        var a = t.getAttribute("data-vis-arc"), al = t.getAttribute("data-vis-arc-labels");
        if (k) {
          vis[k].show = t.checked;
          var sub = el.querySelector('[data-vis-labels="' + k + '"]');
          if (sub) sub.disabled = !t.checked;
          saveVis(); paintVisClasses(); drawAll();
        } else if (kl) {
          vis[kl].labels = t.checked;
          saveVis(); paintVisClasses();
        } else if (t.getAttribute("data-vis-arc-type") && arcgisLayers) {
          arcgisLayers.setHidden(t.getAttribute("data-vis-arc-type"), !t.checked);
        } else if (a && arcgisLayers) {
          arcgisLayers.setHidden(a, !t.checked);
          Array.prototype.forEach.call(el.querySelectorAll("[data-vis-arc-type]"), function (x) {
            if (x.getAttribute("data-vis-arc-type").indexOf(a) === 0) x.disabled = !t.checked;
          });
          var asub = el.querySelector('[data-vis-arc-labels="' + a + '"]');
          if (asub) asub.disabled = !t.checked;
        } else if (al && arcgisLayers) {
          if (t.checked) delete vis.arcLabelsOff[al]; else vis.arcLabelsOff[al] = true;
          saveVis(); paintVisClasses(); arcgisLayers.draw();
        }
      });
    }

    // ArcGIS layers (rule 188), read only: drawn on floor 0's ground over the
    // map / satellite (an uploaded plan has no latitude / longitude). Rule
    // 188(c): every layer covering the map is drawn; the view keeps only what
    // it HIDES (`<layerId>`, `<layerId>:<type>`, `<layerId>#other`) — a staged
    // edit, else this session's toggles, else the view's own list.
    var arcHiddenOverride = null;
    function hiddenArcgis() {
      var patch = ctx.stagedViewPatch ? ctx.stagedViewPatch() : {};
      if (patch && Array.isArray(patch.arcgisHidden)) return patch.arcgisHidden;
      if (arcHiddenOverride) return arcHiddenOverride;
      return (ctx.view && Array.isArray(ctx.view.arcgisHidden)) ? ctx.view.arcgisHidden : [];
    }
    function canSaveArcgisLayers() { return !!(state.editing && ctx.canEdit); }
    function setHiddenArcgis(keys) {
      if (canSaveArcgisLayers() && ctx.stageViewPatch && ctx.stageViewPatch({ arcgisHidden: keys })) changed();
      else arcHiddenOverride = keys;
    }
    var arcgisLayers = window.PolarisTopologyArcgisLayers && ctx.fetchArcgisLayers
      ? window.PolarisTopologyArcgisLayers.create({
          L: L,
          map: function () { return map; },
          pane: function () { return floorPane(0); },
          editing: function () { return state.editing; },
          visible: function () { return !imageGround(); },
          fetchLayers: ctx.fetchArcgisLayers,
          fetchFeatures: ctx.fetchArcgisFeatures,
          fetchLinks: ctx.fetchCableRunLinks,
          hidden: hiddenArcgis,
          labelsShown: arcLabelsOn,
          setHidden: setHiddenArcgis,
          canSaveShown: canSaveArcgisLayers,
          // The ArcGIS layers' section of the map's Legend panel (map.js).
          paintLegend: function (html) { if (ctx.setArcgisLegend) ctx.setArcgisLegend(html); },
          // The layers covering the map changed as it moved: repaint the eye menu.
          onCoverChange: function () { repaintVisPanel(); },
          // Rule 188(a): which lines each link rides — the view gate's, staged apart.
          stageLinks: function (changes) { if (ctx.stageCableRunLinks) ctx.stageCableRunLinks(changes); },
          onRoutesChanged: function () { refreshRoutedLinks(); },
          describeLink: describeLink,
          onChange: function () { changed(); },
          toast: function (m, k) { ctx.toast(m, k); },
        })
      : null;

    buildMap();
    setEditing(state.editing);
    paintVisClasses();
    // A redraw keeps the viewer's Map | Satellite pick: the Device Map widget
    // re-mounts this canvas on its minute poll, and the pick reverted each time.
    // After setEditing, which drops a viewer's pick. Never while editing, where
    // the switch stages the view's own background instead.
    if (!state.editing && ctx.initial && (ctx.initial.basemap === "map" || ctx.initial.basemap === "satellite")) {
      viewLayer = ctx.initial.basemap;
      applyBaseLayer();
    }
    // A host that redraws the canvas (the Device Map widget's refresh) hands
    // back where the viewer was: the floor, the centre and the zoom.
    if (ctx.initial && map) {
      var ini = ctx.initial;
      if (ini.layer && allLevels().indexOf(ini.layer) !== -1) setLayer(ini.layer);
      if (ini.center && typeof ini.zoom === "number") map.setView(ini.center, ini.zoom, { animate: false });
    }
    if (arcgisLayers) arcgisLayers.load();
    // Leaflet measures its container on creation; the modal may still be
    // animating in.
    setTimeout(function () { if (map) map.invalidateSize(); }, 60);
    // …and the box keeps changing after that: the modal settling, the device
    // list pane filling, a widget going full screen. Leaflet only watches the
    // window, so an unnoticed resize left the map pinned at its top-left and a
    // new view opened beside its FortiGate, not on it (operator report
    // 2026-11-24). invalidateSize() keeps the centre through every resize.
    var resizeFrame = 0;
    var resizeObs = typeof ResizeObserver === "function" ? new ResizeObserver(function () {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(function () { resizeFrame = 0; if (map) map.invalidateSize(); });
    }) : null;
    if (resizeObs) resizeObs.observe(mapEl);

    return {
      mode: "topology",
      setEditing: setEditing,
      sidebarHtml: sidebarHtml,
      wireSidebar: wireSidebar,
      // The devices on the map — map.js lists only these under the info card.
      placedIds: function () {
        var o = {};
        Object.keys(byLayer).forEach(function (k) { Object.keys(byLayer[k]).forEach(function (id) { if (id.indexOf("edgepath:") !== 0) o[id] = true; }); });
        return o;
      },
      // Rule 203: every placed device's latitude / longitude, on every floor —
      // none when the ground is an image (its x / y are not on the earth).
      placedCoordinates: function () {
        if (imageGround()) return [];
        var out = [], seen = {};
        Object.keys(byLayer).forEach(function (k) {
          var level = Number(k);
          Object.keys(byLayer[k]).forEach(function (id) {
            var p = byLayer[k][id], d = nodeById[id];
            var assetId = d ? (d.assetId || id) : null;
            if (!p || !assetId || seen[assetId] || !/^[0-9a-f-]{36}$/.test(assetId)) return;
            var ll = localToLatLng(level, p.x, p.y);
            if (!ll || !isFinite(ll.lat) || !isFinite(ll.lng) || Math.abs(ll.lat) > 90 || Math.abs(ll.lng) > 180) return;
            seen[assetId] = true;
            out.push({ assetId: assetId, latitude: Number(ll.lat.toFixed(7)), longitude: Number(L.Util.wrapNum(ll.lng, [-180, 180], true).toFixed(7)) });
          });
        });
        return out;
      },
      setSelected: function (id) { selectedId = id || null; paintSelected(); },
      // The Delete key (map.js): the selected placed device comes off the map.
      deleteSelected: function () {
        if (deleteSelectedHandle()) return true;
        if (!state.editing || !selectedId || !state.placements[selectedId]) return false;
        var id = selectedId;
        select(null);
        removePlacement(id);
        return true;
      },
      // The check mark: a reshape still open lands first, so it is saved.
      beforeCommit: function () { endReshape(true); captureOsmView(); },
      // map.js, once the session's routed-link PUT has answered.
      reloadCableRuns: function () { if (arcgisLayers) arcgisLayers.load(); },
      cornerButtons: function () {
        return [
          { id: "topology-background", label: "Background", tip: "Choose the map or upload a floor-plan image",
            icon: '<polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/>',
            onClick: openBackgroundMenu, editOnly: true },
          { id: "topology-draw-polygon", label: "Draw polygon", tip: "Draw a polygon for a location group",
            icon: '<polygon points="12 2 22 9 18 21 6 21 2 9 12 2"/>', onClick: startDrawing, editOnly: true },
          // Shown while editing too: there it holds only the ArcGIS layers, whose hiding is saved with the view.
          { id: "topology-visibility", label: "Show on the map", tip: "Show or hide devices, groups, connections and ArcGIS layers and types, and their labels",
            icon: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>', onClick: openVisPanel },
        ];
      },
      canUndo: function () { return state.history.index > 0; },
      canRedo: function () { return state.history.index < state.history.entries.length - 1; },
      undo: function () { if (state.history.index > 0) { state.history.index--; applySnapshot(state.history.entries[state.history.index]); } },
      redo: function () {
        if (state.history.index < state.history.entries.length - 1) { state.history.index++; applySnapshot(state.history.entries[state.history.index]); }
      },
      resize: function () { if (map) map.invalidateSize(); },
      // Where the viewer is, for a host to pass back as ctx.initial.
      viewState: function () {
        if (!map) return null;
        var c = map.getCenter();
        // basemap: the viewer's Map | Satellite pick (null = the view's own);
        // visOpen: the eye panel is open, for the host to reopen it.
        return { layer: state.layer, center: [c.lat, c.lng], zoom: map.getZoom(), basemap: viewLayer, visOpen: !!visPanel };
      },
      captureElement: function () { return mapEl; },
      destroy: function () {
        closeVisPanel();
        if (resizeObs) resizeObs.disconnect();
        if (resizeFrame) cancelAnimationFrame(resizeFrame);
        if (hoverFrame) cancelAnimationFrame(hoverFrame);
        endAdjust();
        document.removeEventListener("keydown", onKey, true);
        if (drawHandler) { try { drawHandler.disable(); } catch (e) {} }
        if (arcgisLayers) arcgisLayers.destroy();
        if (map) { map.remove(); map = null; }
      },
    };
  }

  window.PolarisTopologyPhysical = {
    render: render,
    // Pure helpers, exported for tests.
    _pointInRing: pointInRing,
    _innermostPolygon: innermostPolygon,
    _polyCodes: polyCodes,
    _planToGround: planToGround,
    _groundToPlan: groundToPlan,
    _cornerDragPlan: cornerDragPlan,
    _floorLook: floorLook,
    _fadeSteps: fadeSteps,
    _worstColor: worstColor,
    _floorNumber: floorNumber,
    _floorCodeFor: floorCodeFor,
    _holdersFromData: holdersFromData,
    _pickerCodes: pickerCodes,
    _tipGraph: tipGraph,
    _linkTipHtml: linkTipHtml,
    _cadToPlan: cadToPlan,
    _fitTwoPoints: fitTwoPoints,
    _overlapShare: overlapShare,
    _planToGround: planToGround,
    _convexHull: convexHull,
    _roundedHull: roundedHull,
    _groupsFromData: groupsFromData,
    _codesLabel: codesLabel,
    _codesEqual: codesEqual,
  };
})();
