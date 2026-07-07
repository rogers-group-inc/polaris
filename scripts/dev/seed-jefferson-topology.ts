/**
 * scripts/dev/seed-alderwood-topology.ts — ALDERWOOD demo site for the
 * Device Map quotient layout.
 *
 * Recreates the real-world ALDERWOOD-101F-1 site shape (one FortiGate, ~28
 * managed FortiSwitches daisy-chained across Gate House / QC Lab / Hoist /
 * Pugmill / Depot buildings, ~25 FortiAPs, three FortiLink-fallback switches)
 * with a:/b:/f:/r:/jb: location codes in each asset's description, so the
 * topology modal exercises grouping hulls, floor views, and the quotient
 * layout against a realistic fleet.
 *
 * Edge mechanics (matching what real discovery produces):
 *   - FG→switch + switch→switch links = AssetInterfaceSample rows whose
 *     ifName encodes the PEER's serial fragment ("<serial13>-0"), which
 *     interfaceTopologyService.inferInterfaceTopology resolves into
 *     interface edges. NOTE: the inference only reads samples < 1 hour old —
 *     re-run this script when the map goes edge-less.
 *   - AP uplinks = fortinetTopology.parentSwitch/parentPort.
 *   - Wireless mesh (Hoist, Wash Plant) = an AssetWirelessStation row on the
 *     mesh ROOT AP matched to the leaf AP + meshUplink:"mesh" on the leaf.
 *   - The three fallback switches carry only the controller link (no
 *     samples), so they exile to the negative columns like the real ones.
 *
 * Idempotent: wipes assets tagged `alderwood-demo` first. Dev-only.
 *
 * Run (containerized dev stack):
 *   podman compose -p polaris -f compose.dev.yml exec app \
 *     node --env-file=.env --import tsx/esm scripts/dev/seed-alderwood-topology.ts
 */

import { prisma } from "../../src/db.js";

if (process.env.NODE_ENV === "production") {
  console.error("Refusing to seed demo topology with NODE_ENV=production.");
  process.exit(1);
}

const FG_NAME = "ALDERWOOD-101F-1";
const DEMO_TAG = "alderwood-demo";

type SwitchDef = {
  name: string;
  desc: string;          // location codes
  parent?: string;       // upstream switch (or FG) — becomes an interface-inferred link
  fallback?: boolean;    // FortiLink fallback: controller edge only, no samples
  model?: string;
};
type ApDef = {
  name: string;
  desc: string;
  parent?: string;       // wired uplink switch
  port?: string;
  meshParent?: string;   // mesh ROOT AP name (wireless backhaul instead of wired)
  model?: string;
};

const SWITCHES: SwitchDef[] = [
  // ── Gate House ──
  { name: "ALDERWOOD-248E-1", desc: "b:Gate House r:Wiring Closet", parent: FG_NAME, model: "FortiSwitch-248E" },
  { name: "ALDERWOOD-248E-3", desc: "b:Gate House r:Wiring Closet", parent: FG_NAME, model: "FortiSwitch-248E" },
  { name: "ALDR-112D-11", desc: "b:Gate House r:Outside jb:Entrace Reader Board", parent: "ALDERWOOD-248E-1" },
  { name: "ALDERWOOD-108F-1", desc: "b:Gate House r:Outside jb:Scale", parent: "ALDERWOOD-248E-1", model: "FortiSwitch-108F" },
  { name: "ALDERWOOD-108E-1", desc: "b:Gate House r:Control Room", parent: "ALDERWOOD-248E-3", model: "FortiSwitch-108E" },
  // ── Pugmill ──
  { name: "ALDERWOOD-112D-1", desc: "b:Pugmill r:Building", parent: "ALDERWOOD-248E-3" },
  { name: "ALDERWOOD-112D-2", desc: "b:Pugmill r:Scale", parent: "ALDERWOOD-112D-1" },
  // ── Depot / Surface ──
  { name: "ALDERWOOD-108F-3", desc: "b:Depot f:Surface r:Aaron Saline's Office", parent: "ALDERWOOD-248E-3", model: "FortiSwitch-108F" },
  { name: "ALDERWOOD-112D-7", desc: "b:Depot f:Surface r:Fuel Station", parent: "ALDERWOOD-108F-3" },
  { name: "ALDERWOOD-108F-SMCC", desc: "b:Depot f:Surface r:MCC", parent: "ALDERWOOD-112D-7", model: "FortiSwitch-108F" },
  { name: "ALDERWOOD-112F-2", desc: "b:Depot f:Surface r:Tower 1", parent: "ALDERWOOD-108F-SMCC", model: "FortiSwitch-112F" },
  { name: "ALDERWOOD-108E-3", desc: "b:Depot f:Surface r:Shop", parent: "ALDERWOOD-108F-SMCC", model: "FortiSwitch-108E" },
  { name: "ALDERWOOD-112F-7", desc: "b:Depot f:Surface jb:Cow Lake", parent: "ALDERWOOD-108E-3", model: "FortiSwitch-112F" },
  { name: "ALDERWOOD-112D-3", desc: "b:Depot f:Surface r:Behind DGA Tunnel", parent: "ALDERWOOD-248E-3" },
  { name: "ALDR-112D-15", desc: "b:Depot f:Surface r:Cinderblock Building", parent: "ALDERWOOD-112D-3" },
  { name: "ALDR-112D-12", desc: "b:Depot f:Surface jb:UG1 Head", parent: "ALDR-112D-15" },
  { name: "ALDERWOOD-112F-MIXPLANT", desc: "b:Depot f:Surface jb:Wash Plant", parent: "ALDR-112D-12", model: "FortiSwitch-112F" },
  { name: "ALDERWOOD-112F-1", desc: "b:Depot f:Surface jb:Wash Plant MCC", parent: "ALDERWOOD-112F-MIXPLANT", model: "FortiSwitch-112F" },
  { name: "ALDERWOOD-112D-9", desc: "b:Depot f:Surface jb:Mud Lake", parent: "ALDR-112D-12" },
  // ── Depot / Slope ──
  { name: "ALDR-112D-19", desc: "b:Depot f:Slope jb:Switchback", parent: "ALDR-112D-15" },
  { name: "ALDR-112D-18", desc: "b:Depot f:Slope jb:Slope", parent: "ALDR-112D-19" },
  { name: "ALDR-112D-14", desc: "b:Depot f:Slope jb:Tail of 5", parent: "ALDR-112D-18" },
  // ── Depot / Camp Nelson ──
  { name: "ALDR-112D-17", desc: "b:Depot f:Camp Nelson jb:Fuel Station", parent: "ALDR-112D-15" },
  { name: "ALDR-112D-16", desc: "b:Depot f:Camp Nelson jb:Valke Shack", parent: "ALDR-112D-17" },
  { name: "ALDR-112D-21", desc: "b:Depot f:Camp Nelson r:Crusher Booth", parent: "ALDR-112D-16" },
  { name: "ALDR-112D-13", desc: "b:Depot f:Camp Nelson r:Office", parent: "ALDR-112D-21" },
  { name: "ALDR-112D-22", desc: "b:Depot f:Camp Nelson jb:Main", parent: "ALDR-112D-13" },
  { name: "ALDR-112D-20", desc: "b:Depot f:Camp Nelson jb:Buffalo Pump", parent: "ALDR-112D-13" },
  // ── FortiLink fallbacks (controller edge only — exile to negative columns) ──
  { name: "ALDERWOOD-112F-4", desc: "", fallback: true, model: "FortiSwitch-112F" },
  { name: "ALDERWOOD-124E-1", desc: "", fallback: true, model: "FortiSwitch-124E" },
  { name: "ALDERWOOD-112F-3", desc: "", fallback: true, model: "FortiSwitch-112F" },
];

const APS: ApDef[] = [
  { name: "ALDERWOOD-222E-6", desc: "b:Gate House r:Wiring Closet", parent: "ALDERWOOD-248E-1", port: "port10", model: "FortiAP-222E" },
  { name: "ALDERWOOD-231F-1", desc: "b:Gate House r:Wiring Closet", parent: "ALDERWOOD-248E-1", port: "port44", model: "FortiAP-231F" },
  { name: "ALDERWOOD-432F-1", desc: "b:Gate House r:Outside jb:Rear Building", parent: "ALDR-112D-11", port: "port9", model: "FortiAP-432F" },
  { name: "ALDERWOOD-234F-3", desc: "b:QC Lab", parent: "ALDR-112D-11", port: "port7", model: "FortiAP-234F" },
  { name: "ALDERWOOD-222E-4", desc: "b:Hoist", meshParent: "ALDERWOOD-432F-1", model: "FortiAP-222E" },
  { name: "ALDERWOOD-222E-7", desc: "b:Depot f:Surface r:Aaron Saline's Office", parent: "ALDERWOOD-108F-3", port: "port6", model: "FortiAP-222E" },
  { name: "ALDERWOOD-222E-3", desc: "b:Depot f:Surface r:MCC", parent: "ALDERWOOD-108F-SMCC", port: "port8", model: "FortiAP-222E" },
  { name: "ALDERWOOD-23JF-2", desc: "b:Depot f:Surface r:MCC", parent: "ALDERWOOD-108F-SMCC", port: "port2", model: "FortiAP-23JF" },
  { name: "ALDERWOOD-222E-8", desc: "b:Depot f:Surface r:Shop", parent: "ALDERWOOD-108E-3", port: "port6", model: "FortiAP-222E" },
  { name: "ALDERWOOD-234F-4", desc: "b:Depot f:Surface jb:Cow Lake", parent: "ALDERWOOD-112F-7", port: "port5", model: "FortiAP-234F" },
  { name: "ALDERWOOD-234F-1", desc: "b:Depot f:Surface r:Cinderblock Building", parent: "ALDR-112D-15", port: "port8", model: "FortiAP-234F" },
  { name: "ALDERWOOD-432F-2", desc: "b:Depot f:Surface jb:UG1 Head", parent: "ALDR-112D-12", port: "port1", model: "FortiAP-432F" },
  { name: "ALDR-432F-WASH", desc: "b:Depot f:Surface jb:Wash Plant", meshParent: "ALDERWOOD-432F-2", model: "FortiAP-432F" },
  { name: "ALDERWOOD-231K-2", desc: "b:Depot f:Surface jb:Wash Plant MCC", parent: "ALDERWOOD-112F-1", port: "port5", model: "FortiAP-231K" },
  { name: "ALDERWOOD-222E-9", desc: "b:Depot f:Surface jb:Mud Lake", parent: "ALDERWOOD-112D-9", port: "port7", model: "FortiAP-222E" },
  { name: "ALDERWOOD-224E-2", desc: "b:Depot f:Slope jb:Switchback", parent: "ALDR-112D-19", port: "port2", model: "FortiAP-224E" },
  { name: "ALDERWOOD-224E-1", desc: "b:Depot f:Slope jb:Slope", parent: "ALDR-112D-18", port: "port8", model: "FortiAP-224E" },
  { name: "ALDERWOOD-224E-3", desc: "b:Depot f:Slope jb:Tail of 5", parent: "ALDR-112D-14", port: "port1", model: "FortiAP-224E" },
  { name: "ALDERWOOD-234F-2", desc: "b:Depot f:Camp Nelson jb:Fuel Station", parent: "ALDR-112D-17", port: "port2", model: "FortiAP-234F" },
  { name: "ALDERWOOD-224E-5", desc: "b:Depot f:Camp Nelson jb:Valke Shack", parent: "ALDR-112D-16", port: "port1", model: "FortiAP-224E" },
  { name: "ALDERWOOD-224E-6", desc: "b:Depot f:Camp Nelson jb:Service Bay", parent: "ALDR-112D-16", port: "port2", model: "FortiAP-224E" },
  { name: "ALDERWOOD-23JF-1", desc: "b:Depot f:Camp Nelson r:Crusher Booth", parent: "ALDR-112D-21", port: "port8", model: "FortiAP-23JF" },
  { name: "ALDERWOOD-224E-7", desc: "b:Depot f:Camp Nelson r:Office", parent: "ALDR-112D-13", port: "port8", model: "FortiAP-224E" },
  { name: "ALDERWOOD-231F-2", desc: "b:Depot f:Camp Nelson jb:Main", parent: "ALDR-112D-22", port: "port1", model: "FortiAP-231F" },
  { name: "ALDERWOOD-224E-8", desc: "b:Depot f:Camp Nelson jb:Buffalo Pump", parent: "ALDR-112D-20", port: "port5", model: "FortiAP-224E" },
];

// 13-char uppercase serials — the peer-aggregate interface name is
// "<serial>-0" (15 chars, inside the ifname limit) and inferInterfaceTopology
// resolves it via serialMatchesPeerInterface (endsWith, case-insensitive).
const serialOf = new Map<string, string>();
function assignSerial(name: string, i: number): string {
  const s = "DEMOSITE" + String(i).padStart(6, "0");
  serialOf.set(name, s);
  return s;
}
function peerIfName(peer: string): string {
  return serialOf.get(peer)! + "-0";
}
function macOf(i: number): string {
  const hex = i.toString(16).padStart(4, "0").toUpperCase();
  return `DE:AD:5F:00:${hex.slice(0, 2)}:${hex.slice(2)}`;
}

async function main() {
  console.log("Seeding ALDERWOOD demo topology…");

  // Idempotent wipe: everything tagged alderwood-demo (cascades cover the
  // side tables that matter; interface samples are hypertable rows keyed by
  // assetId only — the new asset ids won't match, and the 1-hour inference
  // window ages the old rows out anyway).
  const stale = await prisma.asset.findMany({ where: { tags: { has: DEMO_TAG } }, select: { id: true } });
  if (stale.length) {
    await prisma.asset.deleteMany({ where: { id: { in: stale.map((a) => a.id) } } });
    console.log(`  wiped ${stale.length} previous demo assets`);
  }

  let serialIdx = 1;
  let ipIdx = 10;
  const idOf = new Map<string, string>();

  // FortiGate
  const fgSerial = assignSerial(FG_NAME, serialIdx++);
  const fg = await prisma.asset.create({
    data: {
      hostname: FG_NAME,
      ipAddress: "10.90.0.1",
      assetType: "firewall",
      status: "active",
      manufacturer: "Fortinet",
      model: "FortiGate-101F",
      serialNumber: fgSerial,
      description: "b:Gate House r:Wiring Closet",
      // Coordinates so the Device Map renders a clickable site pin.
      latitude: 38.1934,
      longitude: -85.7096,
      fortinetTopology: { role: "fortigate" },
      tags: [DEMO_TAG],
      notes: "ALDERWOOD quotient-layout demo (seed script)",
    },
  });
  idOf.set(FG_NAME, fg.id);

  for (const sw of SWITCHES) {
    const serial = assignSerial(sw.name, serialIdx++);
    const a = await prisma.asset.create({
      data: {
        hostname: sw.name,
        ipAddress: `10.90.1.${ipIdx++}`,
        assetType: "switch",
        status: "active",
        manufacturer: "Fortinet",
        model: sw.model || "FortiSwitch-112D",
        serialNumber: serial,
        description: sw.desc || null,
        fortinetTopology: {
          role: "fortiswitch",
          controllerFortigate: FG_NAME,
          uplinkInterface: "fortilink",
        },
        tags: [DEMO_TAG],
      },
    });
    idOf.set(sw.name, a.id);
  }

  for (const ap of APS) {
    const serial = assignSerial(ap.name, serialIdx++);
    const a = await prisma.asset.create({
      data: {
        hostname: ap.name,
        ipAddress: `10.90.2.${ipIdx++}`,
        assetType: "access_point",
        status: "active",
        manufacturer: "Fortinet",
        model: ap.model || "FortiAP-224E",
        serialNumber: serial,
        description: ap.desc || null,
        fortinetTopology: {
          role: "fortiap",
          controllerFortigate: FG_NAME,
          ...(ap.parent ? { parentSwitch: ap.parent, parentPort: ap.port || "port1", peerSource: "lldp" } : {}),
          ...(ap.meshParent
            ? { meshUplink: "mesh", parentApSerial: serialOf.get(ap.meshParent) }
            : { meshUplink: "ethernet" }),
          uplinkInterface: "lan1",
        },
        tags: [DEMO_TAG],
      },
    });
    idOf.set(ap.name, a.id);
  }

  // Interface samples for the switch fabric: each chained device carries an
  // aggregate named for its parent's serial, and the parent carries the
  // reciprocal — inferInterfaceTopology then draws one verified edge per
  // link (and the FG→chain-head edges dedupe into verified controller edges).
  const now = new Date();
  const samples: Array<{ assetId: string; ifName: string; timestamp: Date; ifType: string; operStatus: string }> = [];
  for (const sw of SWITCHES) {
    if (!sw.parent || sw.fallback) continue;
    samples.push({ assetId: idOf.get(sw.name)!, ifName: peerIfName(sw.parent), timestamp: now, ifType: "aggregate", operStatus: "up" });
    samples.push({ assetId: idOf.get(sw.parent)!, ifName: peerIfName(sw.name), timestamp: now, ifType: "aggregate", operStatus: "up" });
  }
  await prisma.assetInterfaceSample.createMany({ data: samples });

  // Mesh backhauls: leaf AP appears as a matched wireless station on its
  // root AP → the renderer draws the violet mesh edge root → leaf.
  let macIdx = 1;
  for (const ap of APS) {
    if (!ap.meshParent) continue;
    await prisma.assetWirelessStation.create({
      data: {
        apAssetId: idOf.get(ap.meshParent)!,
        staMacAddr: macOf(macIdx++),
        matchedAssetId: idOf.get(ap.name)!,
        ssid: "RGMesh",
        source: "seed",
        firstSeen: now,
        lastSeen: now,
      },
    });
  }

  console.log(`  created 1 FortiGate, ${SWITCHES.length} switches, ${APS.length} APs, ${samples.length} interface samples`);
  console.log("Done. Open the Device Map and click the ALDERWOOD-101F-1 site.");
  console.log("(Interface-inferred edges read samples < 1h old — re-run this script if the map loses its switch links.)");
}

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(() => prisma.$disconnect());
