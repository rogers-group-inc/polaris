/**
 * src/services/controllerChildrenService.ts
 *
 * The FortiGate's view of its managed children: every FortiAP's wireless
 * clients and every FortiSwitch's forwarding database, read back from the
 * rows each child already holds (AssetWirelessStation, AssetMacTableEntry).
 * What feeds the firewall slide-over's Wireless and MAC Table tabs, so an
 * operator at the gate can ask "where is this MAC on the site" without
 * opening each switch and AP in turn.
 *
 * Children are found by the controller stamp through
 * utils/fortinetParentKey.ts (`controllerStampWhereOr`) — never by matching
 * `controllerFortigate` against the gate's hostname, which is the FMG device
 * name and silently misses on an install where the two differ.
 *
 * Read-only, per request. A fixed handful of queries however many children
 * the gate has: one for the children, one for their rows (an `IN` over the
 * child ids, which is bounded by one gate's FortiLink / CAPWAP fan-out), one
 * for the switches' port VLAN state and one for the gate's VLAN names.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { EXCLUDED_LIFECYCLE_STATUSES } from "../utils/assetInvariants.js";
import { controllerStampWhereOr, readFirewallDeviceName } from "../utils/fortinetParentKey.js";
import { fillAccessPortVlans, type PortVlanState } from "../utils/macForwarding.js";
import { getVlanNamesForAsset, portVlansFor, readPortVlans } from "./vlanNameService.js";
import { CHANNEL_UTIL_FRESH_MS } from "./apRadioService.js";

export type ControllerChildType = "access_point" | "switch";

export interface ControllerChild {
  id: string;
  hostname: string | null;
  ipAddress: string | null;
  model: string | null;
  serialNumber: string | null;
  monitored: boolean;
  monitorStatus: string | null;
  lastSystemInfoAt: Date | null;
}

const CHILD_SELECT = {
  id: true, hostname: true, ipAddress: true, model: true, serialNumber: true,
  monitored: true, monitorStatus: true, lastSystemInfoAt: true,
} as const;

const MATCHED_SELECT = { id: true, hostname: true, ipAddress: true, assetType: true } as const;

/**
 * The live (non-decommissioned, non-disabled) children of one gate of one
 * type, ordered by hostname. 404 when the gate does not exist; EMPTY when it
 * exposes no identity to match a stamp against.
 */
export async function listControllerChildren(
  gateId: string,
  assetType: ControllerChildType,
): Promise<ControllerChild[]> {
  const rows = await findChildren(gateId, [assetType], CHILD_SELECT);
  return rows.sort(byHostname);
}

/**
 * How many FortiAPs and FortiSwitches the gate controls — what decides
 * whether the slide-over draws the Wireless and MAC Table tabs at all, so a
 * gate with no managed children carries no tabs that can never fill. One
 * id-and-type query; the rows themselves load when a tab is clicked.
 */
export async function countControllerChildren(gateId: string): Promise<{ accessPoints: number; switches: number }> {
  const rows = await findChildren(gateId, ["access_point", "switch"], { assetType: true });
  let accessPoints = 0, switches = 0;
  for (const r of rows) {
    if (r.assetType === "access_point") accessPoints++;
    else switches++;
  }
  return { accessPoints, switches };
}

async function findChildren<S extends Record<string, true>>(
  gateId: string,
  assetTypes: ControllerChildType[],
  select: S,
) {
  const gate = await prisma.asset.findUnique({
    where: { id: gateId },
    select: { hostname: true, serialNumber: true, fortinetTopology: true },
  });
  if (!gate) throw new AppError(404, "Asset not found");
  const or = controllerStampWhereOr({
    hostname: gate.hostname,
    serialNumber: gate.serialNumber,
    deviceName: readFirewallDeviceName(gate.fortinetTopology),
  });
  // `OR: []` matches nothing in Prisma, but less obviously than this.
  if (or.length === 0) return [];
  return prisma.asset.findMany({
    where: {
      assetType: { in: assetTypes },
      status: { notIn: EXCLUDED_LIFECYCLE_STATUSES },
      AND: [{ OR: or as never }],
    },
    select,
  });
}

function byHostname(a: ControllerChild, b: ControllerChild): number {
  return String(a.hostname ?? a.id).localeCompare(String(b.hostname ?? b.id), undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Every wireless client on every FortiAP the gate controls. Each station
 * carries `apAssetId`; the AP list comes back alongside so an AP with no
 * clients is still listed (and an operator can tell "no clients" from "not
 * a child of this gate").
 */
export async function getControllerWireless(gateId: string) {
  const aps = await listControllerChildren(gateId, "access_point");
  if (aps.length === 0) return { accessPoints: aps, stations: [], radios: [] as ControllerApRadio[] };
  const apIds = aps.map((a) => a.id);
  const [stations, radios] = await Promise.all([
    prisma.assetWirelessStation.findMany({
      where: { apAssetId: { in: apIds } },
      orderBy: [{ ssid: "asc" }, { staMacAddr: "asc" }],
      select: {
        apAssetId: true, staMacAddr: true, staIpAddr: true, ssid: true, radioId: true,
        band: true, vlanId: true, bssid: true, signalStrength: true, lastSeen: true,
        matchedAsset: { select: MATCHED_SELECT },
      },
    }),
    readControllerApRadios(apIds),
  ]);
  return { accessPoints: aps, stations, radios };
}

/** One radio of one of the gate's FortiAPs, the middle level of the Wireless tree. */
export interface ControllerApRadio {
  apAssetId: string;
  radioIndex: number;
  band: string | null;
  mode: string | null;
  channel: number | null;
  bandwidthMhz: number | null;
  txPowerPct: number | null;
  txPowerOper: number | null;
  clientCount: number | null;
  /** Latest channel-utilization reading inside CHANNEL_UTIL_FRESH_MS, else null. */
  channelUtilPct: number | null;
  channelUtilAt: Date | null;
}

/**
 * Every radio of the given APs with its latest channel utilization. Two reads
 * however many APs the gate has (~780 APs / ~2,300 radios at the large end):
 * the inventory rows with a tight select, and ONE DISTINCT ON over the sample
 * hypertable for the newest reading per (AP, radio), bounded to the freshness
 * window so it touches only the last hour's chunk(s) and rides the
 * (assetId, radioIndex, timestamp) index.
 */
async function readControllerApRadios(apIds: string[]): Promise<ControllerApRadio[]> {
  if (apIds.length === 0) return [];
  const freshSince = new Date(Date.now() - CHANNEL_UTIL_FRESH_MS);
  const [rows, util] = await Promise.all([
    prisma.assetApRadio.findMany({
      where: { assetId: { in: apIds } },
      orderBy: [{ assetId: "asc" }, { radioIndex: "asc" }],
      select: {
        assetId: true, radioIndex: true, band: true, mode: true, channel: true,
        bandwidthMhz: true, txPowerPct: true, txPowerOper: true, clientCount: true,
      },
    }),
    prisma.$queryRawUnsafe<Array<{ assetId: string; radioIndex: number; channelUtilPct: number; timestamp: Date }>>(
      `SELECT DISTINCT ON ("assetId", "radioIndex") "assetId", "radioIndex", "channelUtilPct", "timestamp"
         FROM "asset_ap_radio_samples"
        WHERE "assetId" = ANY($1::text[]) AND "timestamp" >= $2 AND "channelUtilPct" IS NOT NULL
        ORDER BY "assetId", "radioIndex", "timestamp" DESC`,
      apIds, freshSince,
    ),
  ]);
  const latest = new Map<string, { pct: number; at: Date }>();
  for (const u of util) latest.set(`${u.assetId}|${u.radioIndex}`, { pct: u.channelUtilPct, at: u.timestamp });
  return rows.map((r) => {
    const u = latest.get(`${r.assetId}|${r.radioIndex}`);
    return {
      apAssetId: r.assetId,
      radioIndex: r.radioIndex,
      band: r.band,
      mode: r.mode,
      channel: r.channel,
      bandwidthMhz: r.bandwidthMhz,
      txPowerPct: r.txPowerPct,
      txPowerOper: r.txPowerOper,
      clientCount: r.clientCount,
      channelUtilPct: u?.pct ?? null,
      channelUtilAt: u?.at ?? null,
    };
  });
}

/**
 * Every forwarding-database entry on every FortiSwitch the gate controls,
 * each tagged with `switchAssetId`. VLAN-less rows on an access port take the
 * port's native VLAN (`vlanInferred`), exactly as the switch's own MAC Table
 * tab does. VLAN names are the GATE's — the switches' VLANs are FortiLink
 * VLANs the gate defines.
 */
export async function getControllerMacTable(gateId: string) {
  const switches = await listControllerChildren(gateId, "switch");
  if (switches.length === 0) {
    return { switches: [], entries: [], vlanNames: await getVlanNamesForAsset(gateId), portVlans: {} };
  }
  const ids = switches.map((s) => s.id);
  const rows = await prisma.assetMacTableEntry.findMany({
    where: { assetId: { in: ids } },
    orderBy: [{ assetId: "asc" }, { ifName: "asc" }, { macAddress: "asc" }],
    select: {
      assetId: true, macAddress: true, vlanId: true, basePort: true, ifName: true,
      status: true, lastSeen: true,
      matchedAsset: { select: MATCHED_SELECT },
    },
  });
  // Port VLAN state for every switch with rows, in one query: it fills the
  // VLAN-less rows AND is each port's configured native / tagged line.
  const withRows = [...new Set(rows.map((r) => r.assetId))];
  const [portsBySwitch, vlanNames] = await Promise.all([
    readPortVlans(withRows),
    getVlanNamesForAsset(gateId),
  ]);
  // fillAccessPortVlans decides "is there a tagged dimension" across ONE
  // switch's ports, so it runs per switch, never over the merged set.
  const bySwitch = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = bySwitch.get(r.assetId);
    if (list) list.push(r); else bySwitch.set(r.assetId, [r]);
  }
  const entries = [];
  // switch id → ifName → { nativeVlan, taggedVlans, trunksAllVlans }, for the
  // ports that carry entries and state something.
  const portVlans: Record<string, Record<string, PortVlanState>> = {};
  for (const [switchId, list] of bySwitch) {
    const ports = portsBySwitch.get(switchId);
    const filled = fillAccessPortVlans(list, ports ?? new Map());
    for (const { assetId, ...e } of filled) entries.push({ switchAssetId: assetId, ...e });
    const own = portVlansFor(ports, list.map((r) => r.ifName));
    if (Object.keys(own).length) portVlans[switchId] = own;
  }
  return { switches, entries, vlanNames, portVlans };
}
