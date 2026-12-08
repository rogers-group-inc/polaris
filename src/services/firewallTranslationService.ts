/**
 * src/services/firewallTranslationService.ts — a FortiGate's address
 * translations (business rule 215): every firewall/vip object, as configured,
 * for the gate's Translations tab.
 *
 * Write side: discovery hands over the run's `DiscoveredVip[]` (FortiManager
 * or standalone FortiGate — `parseVipDetail` is shared, so both write the same
 * fields) and the gates whose VIP read ANSWERED. Each answering gate's rows are
 * upserted and the objects it no longer reports are deleted; a gate whose read
 * failed is left exactly as it was, so a timeout never empties the tab.
 *
 * The gate is resolved through its `fortigate-firewall` AssetSource serial —
 * FortiManager's DEVICE NAME is not the gate's hostname (utils/fortinetParentKey.ts).
 *
 * Read side: the rows plus two lookups Polaris makes — which inventory asset
 * holds each mapped / real-server address (Device), and which IPAM network it
 * sits in (Network, gate-aware through `networksForAddresses`, and only for a
 * caller who may read networks).
 */

import { prisma } from "../db.js";
import { logger } from "../utils/logger.js";
import { logEventsBatch, type LogEventInput } from "./eventLogService.js";
import { networksForAddresses, type AddressNetwork } from "./subnetService.js";
import { isValidIpv4, parseIpv4Range, parseRangeFirstIp } from "../utils/cidr.js";
import type { DiscoveredVip, VipRealServer } from "./fortimanagerService.js";

/** One row as discovery writes it (no id, no asset). */
export interface TranslationRow {
  device: string;
  vdom: string;
  name: string;
  kind: "vip" | "virtual-server";
  vipType: string | null;
  extip: string;
  extipRange: string;
  extintf: string;
  mappedRanges: string[];
  mappedIps: string[];
  protocol: string | null;
  portforward: boolean;
  extport: string | null;
  mappedport: string | null;
  serverType: string | null;
  ldbMethod: string | null;
  realservers: VipRealServer[];
  realserverIps: string[];
  comment: string | null;
}

/** Event names list at most this many objects; the rest are counted. */
const EVENT_NAME_CAP = 20;

/**
 * The run's VIPs as rows, bucketed by device name (lower-cased, the way FMG
 * payloads disagree on case). Pure. A name reported twice for one gate and
 * vdom keeps the first — the unique key could not hold both.
 */
export function translationRowsByDevice(vips: ReadonlyArray<DiscoveredVip>): Map<string, TranslationRow[]> {
  const out = new Map<string, TranslationRow[]>();
  const seen = new Set<string>();
  for (const v of vips) {
    if (!v?.device || !v?.name) continue;
    const d = v.detail;
    const vdom = d?.vdom || "root";
    const deviceKey = v.device.trim().toLowerCase();
    const dedupe = `${deviceKey}|${vdom}|${v.name}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const mappedRanges = d?.mappedRanges?.length ? d.mappedRanges : v.mappedips;
    const mappedIps = mappedRanges
      .map((r) => parseRangeFirstIp(r))
      .filter((ip): ip is string => !!ip);
    const realservers = d?.realservers ?? v.realservers.map((ip) => ({ ip, port: null, status: null }));
    const row: TranslationRow = {
      device: v.device,
      vdom,
      name: v.name,
      kind: v.isVirtualServer ? "virtual-server" : "vip",
      vipType: d?.vipType ?? null,
      extip: v.extip,
      extipRange: d?.extipRange || v.extip,
      extintf: v.extintf || "",
      mappedRanges,
      mappedIps,
      protocol: d?.protocol ?? null,
      portforward: d?.portforward ?? false,
      extport: d?.extport ?? null,
      mappedport: d?.mappedport ?? null,
      serverType: d?.serverType ?? null,
      ldbMethod: d?.ldbMethod ?? null,
      realservers,
      realserverIps: [...new Set(realservers.map((r) => r.ip))],
      comment: d?.comment ?? null,
    };
    const list = out.get(deviceKey) ?? [];
    list.push(row);
    out.set(deviceKey, list);
  }
  return out;
}

export interface TranslationPlan {
  upserts: TranslationRow[];
  deleteIds: string[];
  added: string[];
  removed: string[];
}

/**
 * What one answering gate's write does, against the rows it holds now. Pure.
 * Every reported object is upserted (its config may have changed); every held
 * object it no longer reports is deleted.
 */
export function planTranslationWrites(
  existing: ReadonlyArray<{ id: string; vdom: string; name: string }>,
  incoming: ReadonlyArray<TranslationRow>,
): TranslationPlan {
  const key = (vdom: string, name: string) => `${vdom}|${name}`;
  const held = new Map(existing.map((e) => [key(e.vdom, e.name), e]));
  const reported = new Set(incoming.map((r) => key(r.vdom, r.name)));
  const added = incoming.filter((r) => !held.has(key(r.vdom, r.name))).map((r) => r.name);
  const gone = existing.filter((e) => !reported.has(key(e.vdom, e.name)));
  return {
    upserts: [...incoming],
    deleteIds: gone.map((e) => e.id),
    added: added.sort(),
    removed: gone.map((e) => e.name).sort(),
  };
}

function namesText(names: string[]): string {
  const shown = names.slice(0, EVENT_NAME_CAP).join(", ");
  return names.length > EVENT_NAME_CAP ? `${shown} and ${names.length - EVENT_NAME_CAP} more` : shown;
}

export interface PersistTranslationsResult {
  gatesWritten: number;
  rowsWritten: number;
  unresolvedDevices: string[];
}

/**
 * Discovery's write (business rule 215). `answeredDevices` are the gates whose
 * VIP read succeeded this run — the only ones whose rows may be replaced.
 * `deviceSerials` maps FMG device name → gate serial. One read of the held
 * rows for every gate, then one transaction per gate; one Event per gate
 * whose set of objects changed. Never throws: a failure is logged and the
 * run's other work stands.
 */
export async function persistFirewallTranslations(opts: {
  integrationId: string;
  vips: ReadonlyArray<DiscoveredVip>;
  answeredDevices: ReadonlyArray<string>;
  deviceSerials: ReadonlyMap<string, string>;
  log?: (level: "info" | "warning" | "error", message: string) => void;
}): Promise<PersistTranslationsResult> {
  const { integrationId, vips, answeredDevices, deviceSerials, log } = opts;
  const empty: PersistTranslationsResult = { gatesWritten: 0, rowsWritten: 0, unresolvedDevices: [] };
  const answered = [...new Set(answeredDevices.map((d) => d.trim().toLowerCase()).filter(Boolean))];
  if (answered.length === 0) return empty;

  try {
    const serialByKey = new Map<string, string>();
    for (const [name, serial] of deviceSerials) if (name && serial) serialByKey.set(name.trim().toLowerCase(), serial);
    const serials = answered.map((k) => serialByKey.get(k)).filter((s): s is string => !!s);
    const sources = serials.length
      ? await prisma.assetSource.findMany({
          where: { integrationId, sourceKind: "fortigate-firewall", externalId: { in: serials } },
          select: { assetId: true, externalId: true, asset: { select: { hostname: true } } },
        })
      : [];
    const bySerial = new Map(sources.map((s) => [s.externalId, s]));

    const rowsByDevice = translationRowsByDevice(vips);
    const targets: Array<{ deviceKey: string; assetId: string; hostname: string | null; rows: TranslationRow[] }> = [];
    const unresolvedDevices: string[] = [];
    for (const deviceKey of answered) {
      const serial = serialByKey.get(deviceKey);
      const src = serial ? bySerial.get(serial) : undefined;
      if (!src) { unresolvedDevices.push(deviceKey); continue; }
      targets.push({ deviceKey, assetId: src.assetId, hostname: src.asset?.hostname ?? null, rows: rowsByDevice.get(deviceKey) ?? [] });
    }
    if (targets.length === 0) return { ...empty, unresolvedDevices };

    const held = await prisma.firewallTranslation.findMany({
      where: { assetId: { in: targets.map((t) => t.assetId) } },
      select: { id: true, assetId: true, vdom: true, name: true },
    });
    const heldByAsset = new Map<string, Array<{ id: string; vdom: string; name: string }>>();
    for (const h of held) {
      const list = heldByAsset.get(h.assetId) ?? [];
      list.push(h);
      heldByAsset.set(h.assetId, list);
    }

    const now = new Date();
    const events: LogEventInput[] = [];
    let gatesWritten = 0;
    let rowsWritten = 0;
    for (const t of targets) {
      const plan = planTranslationWrites(heldByAsset.get(t.assetId) ?? [], t.rows);
      const ops = plan.upserts.map((r) => {
        const data = {
          integrationId, device: r.device, kind: r.kind, vipType: r.vipType, extip: r.extip, extipRange: r.extipRange,
          extintf: r.extintf, mappedRanges: r.mappedRanges, mappedIps: r.mappedIps, protocol: r.protocol,
          portforward: r.portforward, extport: r.extport, mappedport: r.mappedport, serverType: r.serverType,
          ldbMethod: r.ldbMethod, realservers: r.realservers as unknown as object, realserverIps: r.realserverIps,
          comment: r.comment, lastSeen: now,
        };
        return prisma.firewallTranslation.upsert({
          where: { assetId_vdom_name: { assetId: t.assetId, vdom: r.vdom, name: r.name } },
          create: { assetId: t.assetId, vdom: r.vdom, name: r.name, ...data, firstSeen: now },
          update: data,
        });
      });
      try {
        await prisma.$transaction([
          ...(plan.deleteIds.length ? [prisma.firewallTranslation.deleteMany({ where: { id: { in: plan.deleteIds } } })] : []),
          ...ops,
        ]);
      } catch (err: any) {
        logger.warn({ phase: "firewall_translations.write", device: t.deviceKey, assetId: t.assetId, err: err?.message }, "Translations write failed");
        log?.("warning", `Translations: write failed for ${t.deviceKey}`);
        continue;
      }
      gatesWritten++;
      rowsWritten += plan.upserts.length;
      // The first write of a gate is a backfill, not a change: one line, no names.
      const firstFill = (heldByAsset.get(t.assetId)?.length ?? 0) === 0;
      if (firstFill && plan.added.length > 0) {
        events.push({
          action: "asset.translations.recorded", resourceType: "asset", resourceId: t.assetId, resourceName: t.hostname ?? t.deviceKey,
          actor: "system", message: `Recorded ${plan.added.length} address translation(s) configured on ${t.hostname ?? t.deviceKey}`,
          details: { integrationId, device: t.rows[0]?.device ?? t.deviceKey, count: plan.added.length },
        });
      } else if (plan.added.length || plan.removed.length) {
        const parts: string[] = [];
        if (plan.added.length) parts.push(`added ${namesText(plan.added)}`);
        if (plan.removed.length) parts.push(`removed ${namesText(plan.removed)}`);
        events.push({
          action: "asset.translations.changed", resourceType: "asset", resourceId: t.assetId, resourceName: t.hostname ?? t.deviceKey,
          actor: "system", message: `Address translations on ${t.hostname ?? t.deviceKey}: ${parts.join("; ")}`,
          details: { integrationId, added: plan.added, removed: plan.removed },
        });
      }
    }
    if (events.length) await logEventsBatch(events);
    if (gatesWritten > 0) log?.("info", `Translations: ${rowsWritten} object(s) recorded across ${gatesWritten} FortiGate(s)`);
    return { gatesWritten, rowsWritten, unresolvedDevices };
  } catch (err: any) {
    logger.warn({ phase: "firewall_translations.persist", err: err?.message }, "Translations persist failed");
    log?.("error", `Translations persist failed: ${err?.message || "Unknown error"}`);
    return empty;
  }
}

// ── Read ──────────────────────────────────────────────────────────────────────

/** A range wider than this is not expanded into addresses to count devices. */
const RANGE_DEVICE_CAP = 256;

interface DeviceRef { id: string; hostname: string | null }

interface TranslationAddress {
  ip: string;
  /** The inventory asset at this address, when there is exactly one. */
  device: DeviceRef | null;
  /** How many inventory assets sit in this range (ranges only; null for one address). */
  deviceCount: number | null;
  /** Undefined when the caller may not read networks; null when none contains it. */
  network?: AddressNetwork | null;
}

interface TranslationView {
  id: string;
  name: string;
  kind: "vip" | "virtual-server";
  vipType: string | null;
  vdom: string;
  device: string;
  extip: string;
  extipRange: string;
  extintf: string;
  protocol: string | null;
  portforward: boolean;
  extport: string | null;
  mappedport: string | null;
  serverType: string | null;
  ldbMethod: string | null;
  comment: string | null;
  /** One per configured mapped range, in order. */
  mapped: Array<TranslationAddress & { range: string }>;
  /** A virtual server's pool. */
  realservers: Array<TranslationAddress & { port: number | null; status: string | null }>;
  firstSeen: string;
  lastSeen: string;
}

export interface TranslationsResult {
  translations: TranslationView[];
  /** The newest lastSeen — when discovery last answered for this gate. */
  collectedAt: string | null;
  /** False when the caller may not read networks: Network is then not shown at all. */
  networksIncluded: boolean;
  /** The integration type that read them ("fortimanager" | "fortigate"), or null. */
  source: string | null;
}

function rangeAddresses(range: string): string[] | null {
  const r = parseIpv4Range(range);
  if (!r || r.first === r.last) return null;
  const toInt = (ip: string) => ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
  const a = toInt(r.first), b = toInt(r.last);
  if (b - a + 1 > RANGE_DEVICE_CAP) return null;
  const out: string[] = [];
  for (let n = a; n <= b; n++) out.push([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
  return out;
}

/**
 * The gate's translations with Polaris's lookups. Null when the asset is gone.
 * Three queries however many objects: the rows, the inventory assets at any
 * of their addresses (primary or associated), and the networks (one query).
 */
export async function readFirewallTranslations(assetId: string, opts: { includeNetworks: boolean }): Promise<TranslationsResult | null> {
  const asset = await prisma.asset.findUnique({ where: { id: assetId }, select: { id: true } });
  if (!asset) return null;
  const rows = await prisma.firewallTranslation.findMany({ where: { assetId }, orderBy: [{ name: "asc" }] });
  if (rows.length === 0) return { translations: [], collectedAt: null, networksIncluded: opts.includeNetworks, source: null };

  // Every address a lookup is made for, a range expanded when it is small.
  const lookupIps = new Set<string>();
  const expanded = new Map<string, string[] | null>();
  for (const r of rows) {
    for (const range of r.mappedRanges) {
      const first = parseRangeFirstIp(range);
      if (first) lookupIps.add(first);
      if (!expanded.has(range)) expanded.set(range, rangeAddresses(range));
      for (const ip of expanded.get(range) ?? []) lookupIps.add(ip);
    }
    for (const ip of r.realserverIps) lookupIps.add(ip);
  }
  const ips = [...lookupIps].filter((ip) => isValidIpv4(ip));

  // Inventory at those addresses: the primary address wins over an associated one.
  const assets = ips.length
    ? await prisma.asset.findMany({
        where: { OR: [{ ipAddress: { in: ips } }, { associatedIpRows: { some: { ip: { in: ips } } } }] },
        select: { id: true, hostname: true, ipAddress: true, associatedIpRows: { select: { ip: true } } },
      })
    : [];
  const primary = new Map<string, DeviceRef[]>();
  const associated = new Map<string, DeviceRef[]>();
  const push = (m: Map<string, DeviceRef[]>, ip: string, ref: DeviceRef) => {
    const list = m.get(ip) ?? [];
    if (!list.some((x) => x.id === ref.id)) list.push(ref);
    m.set(ip, list);
  };
  for (const a of assets) {
    const ref = { id: a.id, hostname: a.hostname };
    if (a.ipAddress && lookupIps.has(a.ipAddress)) push(primary, a.ipAddress, ref);
    for (const r of a.associatedIpRows) if (lookupIps.has(r.ip)) push(associated, r.ip, ref);
  }
  const devicesAt = (ip: string): DeviceRef[] => primary.get(ip) ?? associated.get(ip) ?? [];
  const oneDevice = (ip: string): DeviceRef | null => {
    const list = devicesAt(ip);
    return list.length === 1 ? list[0] : null;
  };

  // Networks, gate-aware: a mapped address is behind THIS gate.
  let networks = new Map<string, AddressNetwork | null>();
  if (opts.includeNetworks) {
    const entries: Array<{ ip: string; gate: string }> = [];
    for (const r of rows) {
      for (const ip of r.mappedIps) entries.push({ ip, gate: r.device });
      for (const ip of r.realserverIps) entries.push({ ip, gate: r.device });
    }
    networks = await networksForAddresses(entries);
  }
  const networkOf = (ip: string, gate: string) =>
    opts.includeNetworks ? (networks.get(`${ip}|${gate}`) ?? null) : undefined;

  let collectedAt: Date | null = null;
  const translations: TranslationView[] = rows.map((r) => {
    if (!collectedAt || r.lastSeen > collectedAt) collectedAt = r.lastSeen;
    const mapped = r.mappedRanges.map((range) => {
      const ip = parseRangeFirstIp(range) ?? range;
      const addrs = expanded.get(range);
      const count = addrs ? new Set(addrs.flatMap((a) => devicesAt(a).map((d) => d.id))).size : null;
      return {
        range,
        ip,
        device: addrs ? null : oneDevice(ip),
        deviceCount: count,
        network: networkOf(ip, r.device),
      };
    });
    const pool = Array.isArray(r.realservers) ? (r.realservers as unknown as VipRealServer[]) : [];
    const realservers = pool.map((rs) => ({
      ip: rs.ip,
      port: rs.port ?? null,
      status: rs.status ?? null,
      device: oneDevice(rs.ip),
      deviceCount: null,
      network: networkOf(rs.ip, r.device),
    }));
    return {
      id: r.id, name: r.name, kind: r.kind === "virtual-server" ? "virtual-server" : "vip", vipType: r.vipType,
      vdom: r.vdom, device: r.device, extip: r.extip, extipRange: r.extipRange, extintf: r.extintf,
      protocol: r.protocol, portforward: r.portforward, extport: r.extport, mappedport: r.mappedport,
      serverType: r.serverType, ldbMethod: r.ldbMethod, comment: r.comment,
      mapped, realservers,
      firstSeen: r.firstSeen.toISOString(), lastSeen: r.lastSeen.toISOString(),
    };
  });
  // The integration that last read them — what the tab's note names.
  const integration = await prisma.integration.findUnique({ where: { id: rows[0].integrationId }, select: { type: true } });
  return {
    translations,
    collectedAt: collectedAt ? (collectedAt as Date).toISOString() : null,
    networksIncluded: opts.includeNetworks,
    source: integration?.type ?? null,
  };
}
