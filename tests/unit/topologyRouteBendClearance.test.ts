/**
 * tests/unit/topologyRouteBendClearance.test.ts
 *
 * routeInterGroupEdges() in public/js/topology-render.js must never put a
 * bend inside either end device. Cytoscape cannot find where a segment that
 * starts inside a node leaves it, marks the edge badLine and draws nothing —
 * on the Device Map a cross-group link fanned 9 px off its target's row
 * (because another link already ran into that row) vanished, leaving only
 * its selection handles. Runs the vendored Cytoscape headless in a vm
 * context (inputs built inside the context — see topologyEdgeEditor.test.ts)
 * and rebuilds each routed line's bends from its segment style.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

type Pt = { x: number; y: number };
let sb: Record<string, any>;

beforeAll(() => {
  const here = dirname(fileURLToPath(import.meta.url));
  sb = { window: { addEventListener() {}, removeEventListener() {} }, setTimeout, clearTimeout, console };
  sb.self = sb.window;
  vm.createContext(sb);
  vm.runInContext(readFileSync(resolve(here, "../../public/js/vendor/cytoscape.min.js"), "utf8"), sb);
  vm.runInContext(readFileSync(resolve(here, "../../public/js/topology-render.js"), "utf8"), sb);
  vm.runInContext(
    "function route(j) {" +
    "  var R = window.PolarisTopologyRender; var spec = JSON.parse(j);" +
    "  var els = spec.nodes.map(function (n) { return { data: Object.assign({ role: 'fortiswitch', hasIcon: 1, nodeColor: '#2e7d32' }, n.data), position: n.position }; })" +
    // isInterGroup: 0 means the flag is ABSENT, as on a real link inside one
    // box — Cytoscape's [isInterGroup] matches any defined value, 0 included.
    "    .concat(spec.edges.map(function (e) { var d = Object.assign({ isIface: 1, isInterGroup: 1, taxiTurn: 40, label: '' }, e); if (!d.isInterGroup) delete d.isInterGroup; return { data: d }; }));" +
    "  var cy = cytoscape({ headless: true, styleEnabled: true, elements: els, layout: { name: 'preset' }, style: R.topologyStylesheet('dark', {}) });" +
    // The exported router re-places bent-edge labels AFTER routing, which
    // needs the renderer headless Cytoscape lacks — the routing is done by then.
    "  R.renderLocationGroups(cy);" +
    "  try { R.routeInterGroupEdges(cy); } catch (err) { if (!/getSourceEndpoint/.test(String(err))) throw err; }" +
    "  var out = cy.edges().map(function (e) { var s = e.source(), t = e.target();" +
    "    return { id: e.id(), curve: e.pstyle('curve-style').strValue, w: e.pstyle('segment-weights').strValue, d: e.pstyle('segment-distances').strValue," +
    "      S: { x: s.position('x'), y: s.position('y') }, T: { x: t.position('x'), y: t.position('y') }," +
    "      rS: s.outerWidth() / 2, rT: t.outerWidth() / 2 }; });" +
    "  cy.destroy(); return JSON.stringify(out); }",
    sb,
  );
});

type Routed = { id: string; curve: string; w: string; d: string; S: Pt; T: Pt; rS: number; rT: number };

function route(spec: unknown): Routed[] {
  return JSON.parse(sb.route(JSON.stringify(spec)));
}

// Inverse of the router's projection: weight along S→T, signed distance
// perpendicular to it.
function bends(r: Routed): Pt[] {
  const ws = String(r.w).split(/\s+/).map(parseFloat);
  const ds = String(r.d).split(/\s+/).map(parseFloat);
  const dx = r.T.x - r.S.x, dy = r.T.y - r.S.y;
  const norm = Math.hypot(dx, dy);
  return ws.map((w, i) => ({
    x: r.S.x + w * dx - (ds[i] * dy) / norm,
    y: r.S.y + w * dy + (ds[i] * dx) / norm,
  }));
}

function expectClear(r: Routed) {
  expect(r.curve).toBe("segments");
  for (const p of bends(r)) {
    expect(Math.hypot(p.x - r.S.x, p.y - r.S.y)).toBeGreaterThan(r.rS);
    expect(Math.hypot(p.x - r.T.x, p.y - r.T.y)).toBeGreaterThan(r.rT);
  }
}

const node = (id: string, x: number, y: number, loc: Record<string, string | undefined>) => ({ data: { id, label: id, ...loc }, position: { x, y } });

describe("routeInterGroupEdges keeps every bend outside both end devices", () => {
  it("a second link into an already-used target row (the fanned 9 px jog)", () => {
    const routed = route({
      nodes: [
        node("a", 100, 100, { locB: "b1", locBName: "B1" }),
        node("c", 100, 604, { locB: "b3", locBName: "B3" }),
        node("lake", 900, 600, { locB: "lake", locBName: "Lake" }),
      ],
      edges: [
        { id: "ie0", source: "c", target: "lake" },
        { id: "ie1", source: "a", target: "lake" },
      ],
    });
    expect(routed).toHaveLength(2);
    routed.forEach(expectClear);
  });

  it("three links fanned into one row, routed right to left", () => {
    const routed = route({
      nodes: [
        node("a", 900, 100, { locB: "b1" }),
        node("b", 900, 350, { locB: "b2" }),
        node("c", 900, 604, { locB: "b3" }),
        node("t", 100, 600, { locB: "t" }),
      ],
      edges: [
        { id: "ie0", source: "c", target: "t" },
        { id: "ie1", source: "a", target: "t" },
        { id: "ie2", source: "b", target: "t" },
      ],
    });
    routed.forEach(expectClear);
  });

  // The 2026-11-02 Device Map report: the FortiGate (no location box) linked
  // to D1, and the run into D1 came straight down D1's column — through A1,
  // stacked directly above it in the same building. Devices are obstacles
  // now, so the run takes a lane beside D1 and enters from the side.
  it("never runs a link through another device in the target's own box", () => {
    const [r] = route({
      nodes: [
        node("fg", 1170, 0, {}),
        node("a1", 0, 0, { locA: "mine", locAName: "Depot", locB: "b1", locBName: "B1" }),
        node("d1", 0, 95, { locA: "mine", locAName: "Depot", locB: "b1", locBName: "B1" }),
        // Gate House between the gate and D1's row, as on the reported site:
        // it blocks the straight-across corridor, so the run comes over the
        // top of Depot and down into D1.
        node("b1", 650, 95, { locA: "scale", locAName: "Gate House", locB: "office", locBName: "Office" }),
        node("d2", 650, 190, { locA: "scale", locAName: "Gate House", locB: "office", locBName: "Office" }),
      ],
      edges: [{ id: "ie0", source: "fg", target: "d1" }],
    });
    expectClear(r);
    const path = [r.S, ...bends(r), r.T];
    const a1 = { x: 0, y: 0 };
    // Distance from A1's centre to each drawn segment beats A1's radius.
    for (let i = 1; i < path.length; i++) {
      const p = path[i - 1], q = path[i];
      const dx = q.x - p.x, dy = q.y - p.y;
      const t = Math.max(0, Math.min(1, ((a1.x - p.x) * dx + (a1.y - p.y) * dy) / (dx * dx + dy * dy || 1)));
      const dist = Math.hypot(p.x + t * dx - a1.x, p.y + t * dy - a1.y);
      expect(dist, `segment ${i} passes through a1`).toBeGreaterThan(r.rT);
    }
  });

  // The second 2026-11-02 report: a mesh link between two APs drawn straight
  // down one column, through the switch between them. Not a cross-box link,
  // so the gutter router never touched it; detourStraightEdges bends it.
  function clearOf(r: Routed, p: Pt, radius: number) {
    const path = [r.S, ...(r.curve === "segments" ? bends(r) : []), r.T];
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
      expect(Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y), `segment ${i} passes through the device`).toBeGreaterThan(radius);
    }
  }
  for (const boxed of [false, true]) {
    it(`bends a straight link around a device it would pass through (${boxed ? "inside a box" : "no boxes"})`, () => {
      const loc = boxed ? { locA: "mine", locAName: "Depot" } : {};
      const routed = route({
        nodes: [
          node("ap1", 0, 0, loc),
          node("sw", 0, 200, loc),
          node("ap2", 0, 400, loc),
        ],
        edges: [{ id: "mesh", source: "ap1", target: "ap2", isIface: 0, isMesh: 1, isInterGroup: 0 }],
      });
      const r = routed.find((x) => x.id === "mesh")!;
      expect(r.curve).toBe("segments");
      expectClear(r);
      clearOf(r, { x: 0, y: 200 }, r.rT);
    });
  }

  it("leaves a straight link with nothing in its way straight", () => {
    const [r] = route({
      nodes: [node("a", 0, 0, {}), node("b", 400, 0, {})],
      edges: [{ id: "ab", source: "a", target: "b", isInterGroup: 0 }],
    });
    expect(r.curve).not.toBe("segments");
  });

  it("a source with no area or building box (room code only)", () => {
    const [r] = route({
      nodes: [
        node("ent", 100, 100, { locR: "rb", locRName: "Reader Board" }),
        node("lake", 900, 600, { locB: "lake" }),
      ],
      edges: [{ id: "ie0", source: "ent", target: "lake" }],
    });
    expectClear(r);
  });
});

describe("routeInterGroupEdges leaves a wide box through the side nearest the target", () => {
  // 2026-11-07: a device deep inside a wide area linked to a building just
  // below it. The router only knew the box's side facing the target, so the
  // link ran out Depot's far right wall, down, and all the way back.
  it("drops out the bottom of the source box when the target sits just below it", () => {
    const [r] = route({
      nodes: [
        node("mcc", 100, 100, { locA: "mine", locAName: "Depot", locB: "surface", locBName: "Surface" }),
        node("far", 1500, 100, { locA: "mine", locAName: "Depot", locB: "surface", locBName: "Surface" }),
        node("annex", 160, 500, { locB: "annex", locBName: "MCC Annex" }),
      ],
      edges: [{ id: "ie0", source: "mcc", target: "annex" }],
    });
    expectClear(r);
    // No bend anywhere near Depot's far side.
    for (const p of bends(r)) expect(p.x).toBeLessThan(400);
  });
});

/**
 * Bundling (operator sketch, 2026-11-07): links share a line only in the
 * middle — the links leaving one box in one direction ride ONE trunk and
 * peel off on their own lanes near their targets. Lines are separate where
 * they touch a device, and a link from another box never joins the trunk.
 */
describe("routeInterGroupEdges bundles only what belongs together", () => {
  function path(r: Routed): Pt[] { return [r.S, ...bends(r), r.T]; }
  // The x of a route's longest vertical run: its trunk.
  function trunkX(r: Routed): number {
    const p = path(r);
    let best = { len: -1, x: NaN };
    for (let i = 1; i < p.length; i++) {
      if (Math.abs(p[i].x - p[i - 1].x) < 0.5) {
        const len = Math.abs(p[i].y - p[i - 1].y);
        if (len > best.len) best = { len, x: p[i].x };
      }
    }
    return best.x;
  }
  const scale = { locB: "scale", locBName: "Gate House" };
  const spec = {
    nodes: [
      node("s1", 100, 600, scale),
      node("s2", 100, 700, scale),
      node("t1", 500, 100, { locB: "t1", locBName: "Tower 1" }),
      node("t2", 800, 100, { locB: "t2", locBName: "Tower 2" }),
      node("t3", 1100, 100, { locB: "t3", locBName: "Tower 3" }),
    ],
    edges: [
      { id: "a", source: "s1", target: "t1" },
      { id: "b", source: "s1", target: "t2" },
      { id: "c", source: "s2", target: "t3" },
      { id: "d", source: "s2", target: "t2" },
    ],
  };

  it("links leaving one box the same way share one trunk", () => {
    const routed = route(spec);
    routed.forEach(expectClear);
    const xs = routed.map(trunkX);
    for (const x of xs) expect(Math.abs(x - xs[0])).toBeLessThan(0.5);
  });

  it("keeps the lines separate where they leave and enter a device", () => {
    const byId = Object.fromEntries(route(spec).map((r) => [r.id, r]));
    // Two links out of s1: their first bends differ.
    const a0 = bends(byId.a)[0], b0 = bends(byId.b)[0];
    expect(Math.hypot(a0.x - b0.x, a0.y - b0.y)).toBeGreaterThan(8);
    // Two links into t2: their last bends differ.
    const bl = bends(byId.b).at(-1)!, dl = bends(byId.d).at(-1)!;
    expect(Math.hypot(bl.x - dl.x, bl.y - dl.y)).toBeGreaterThan(8);
  });

  it("never puts a link from another box on that trunk", () => {
    const other = { locB: "other", locBName: "Other Shed" };
    const routed = route({
      nodes: [...spec.nodes, node("o1", 100, 1000, other)],
      edges: [...spec.edges, { id: "z", source: "o1", target: "t1" }],
    });
    const byId = Object.fromEntries(routed.map((r) => [r.id, r]));
    expect(Math.abs(trunkX(byId.z) - trunkX(byId.a))).toBeGreaterThanOrEqual(20);
  });
});

