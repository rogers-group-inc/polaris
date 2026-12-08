/**
 * src/services/entityRowLookupService.ts
 *
 * Polaris lookups on a table-with-history row's address (business rule
 * 202(a)). The device gives a row its name, state, address and values; these
 * are what POLARIS works out from that address, each switched on per widget
 * (`EntityTableConfig.lookups`) and shown under "Looked up by Polaris":
 *
 *   dns          reverse (PTR) name — slow and external, so looked up in the
 *                background (`runEntityRowDnsLookups`, the entityRowDnsLookups
 *                job) and kept on the row until its address changes;
 *   firewallVip  the gates' stored translations (rule 215) that publish it;
 *   ipam         the IP management network it falls in;
 *   owningAsset  another inventory asset that holds it.
 *
 * The last three are read when the list opens: one batched query each per
 * table, keyed on the rows' addresses, never one per row.
 */

import { prisma } from "../db.js";
import { logger } from "../utils/logger.js";
import { withTimeout } from "../utils/timeout.js";
import { mapSettledWithConcurrency } from "../utils/concurrency.js";
import { isValidIpAddress } from "../utils/cidr.js";
import { ENTITY_TABLE_WIDGET_TYPE, normalizeEntityTableConfig, type EntityLookups } from "../utils/entityTable.js";
import { networksForAddresses } from "./subnetService.js";
import { getConfiguredResolver } from "./dnsService.js";

// ─── Read-time lookups ──────────────────────────────────────────────────────

/** A firewall translation that publishes a row's address. */
export interface PublishedBy {
  /** The gate's asset. */
  gate: { id: string; hostname: string | null };
  /** FortiManager's device name for the gate. */
  device: string;
  name: string;
  kind: "vip" | "virtual-server";
  /** Outside address and port as configured ("203.0.113.40", "443"). */
  extip: string;
  extport: string | null;
  /** The inside port the translation sends to, when it names one. */
  port: string | null;
}

/** What Polaris looked up for one row; a key is absent when its lookup is not ticked or not readable. */
export interface EntityRowLookups {
  dnsName?: string | null;
  publishedBy?: PublishedBy[];
  /** The network's IP management name (its range when it has none); null when it is in no network. */
  network?: { id: string; name: string; cidr: string } | null;
  assets?: Array<{ id: string; hostname: string | null }>;
}

/** A row as the lookups see it. */
interface LookupRow {
  rowKey: string;
  address: string | null;
  port: number | null;
  dnsName: string | null;
  dnsAddress: string | null;
}

/** Does `spec` ("443", "8000-8010", "") admit `port`? An empty or unreadable spec admits any. */
export function portSpecAdmits(spec: string | null | undefined, port: number | null): boolean {
  if (port === null || !spec) return true;
  const s = String(spec).trim();
  if (!s || s === "0") return true;
  const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(s);
  if (!m) return true;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return port >= Math.min(a, b) && port <= Math.max(a, b);
}

interface TranslationHit extends PublishedBy {
  mappedIps: string[];
  mappedport: string | null;
  realservers: Array<{ ip: string; port: number | null }>;
}

/**
 * Pure: the translations that publish one row. A VIP matches on a mapped
 * address; a virtual server on a real-server address. When the row has a port
 * and the translation names one, they must agree — two services on one
 * address are published separately.
 */
export function translationsForRow(row: { address: string | null; port: number | null }, hits: readonly TranslationHit[]): PublishedBy[] {
  if (!row.address) return [];
  const out: PublishedBy[] = [];
  for (const h of hits) {
    let port: string | null = null;
    let match = false;
    if (h.mappedIps.includes(row.address) && portSpecAdmits(h.mappedport, row.port)) {
      match = true;
      port = h.mappedport;
    } else {
      const rs = h.realservers.find((r) => r.ip === row.address && (r.port === null || row.port === null || r.port === row.port));
      if (rs) { match = true; port = rs.port === null ? null : String(rs.port); }
    }
    if (match) out.push({ gate: h.gate, device: h.device, name: h.name, kind: h.kind, extip: h.extip, extport: h.extport, port });
  }
  return out.sort((a, b) => (a.gate.hostname ?? a.device).localeCompare(b.gate.hostname ?? b.device) || a.name.localeCompare(b.name));
}

/**
 * Polaris's lookups for a table's rows, keyed by rowKey. `access.networks`
 * is the caller's `subnets:read`: without it Network is left out. A row whose
 * stored DNS name was looked up for another address shows none.
 */
export async function lookUpEntityRows(
  assetId: string,
  rows: readonly LookupRow[],
  lookups: EntityLookups,
  access: { networks: boolean },
): Promise<Map<string, EntityRowLookups>> {
  const out = new Map<string, EntityRowLookups>();
  const addrs = [...new Set(rows.map((r) => r.address).filter((a): a is string => !!a && isValidIpAddress(a)))];
  const wantNetwork = lookups.ipam && access.networks;
  const needTranslations = lookups.firewallVip || wantNetwork;

  const [translations, assets] = await Promise.all([
    needTranslations && addrs.length
      ? prisma.firewallTranslation.findMany({
          where: { OR: [{ mappedIps: { hasSome: addrs } }, { realserverIps: { hasSome: addrs } }] },
          select: {
            name: true, kind: true, device: true, extip: true, extport: true, mappedport: true, mappedIps: true, realservers: true,
            asset: { select: { id: true, hostname: true } },
          },
        })
      : Promise.resolve([]),
    lookups.owningAsset && addrs.length
      ? prisma.asset.findMany({
          where: {
            id: { not: assetId },
            OR: [{ ipAddress: { in: addrs } }, { associatedIpRows: { some: { ip: { in: addrs } } } }],
          },
          select: { id: true, hostname: true, ipAddress: true, associatedIpRows: { where: { ip: { in: addrs } }, select: { ip: true } } },
          take: 2000,
        })
      : Promise.resolve([]),
  ]);

  const hits: TranslationHit[] = translations.map((t) => ({
    gate: { id: t.asset.id, hostname: t.asset.hostname },
    device: t.device, name: t.name, kind: t.kind === "virtual-server" ? "virtual-server" : "vip",
    extip: t.extip, extport: t.extport, port: null, mappedport: t.mappedport, mappedIps: t.mappedIps,
    realservers: (Array.isArray(t.realservers) ? t.realservers as Array<{ ip?: unknown; port?: unknown }> : [])
      .map((r) => ({ ip: String(r?.ip ?? ""), port: typeof r?.port === "number" ? r.port : null })),
  }));
  const published = new Map(rows.map((r) => [r.rowKey, translationsForRow(r, hits)]));

  // Networks, gate-aware: RFC1918 repeats behind different gates, so the gate
  // that publishes the address (when exactly one does) picks among overlaps.
  let networks = new Map<string, { subnetId: string; cidr: string; name: string } | null>();
  const gateOf = (rowKey: string): string | null => {
    const devices = [...new Set((published.get(rowKey) ?? []).map((p) => p.device))];
    return devices.length === 1 ? devices[0] : null;
  };
  if (wantNetwork && addrs.length) {
    networks = await networksForAddresses(rows.filter((r) => r.address).map((r) => ({ ip: r.address!, gate: gateOf(r.rowKey) })));
  }

  const byAddress = new Map<string, Array<{ id: string; hostname: string | null }>>();
  for (const a of assets) {
    const ips = new Set([...(a.ipAddress ? [a.ipAddress] : []), ...a.associatedIpRows.map((r) => r.ip)]);
    for (const ip of ips) {
      if (!addrs.includes(ip)) continue;
      const list = byAddress.get(ip) ?? [];
      list.push({ id: a.id, hostname: a.hostname });
      byAddress.set(ip, list);
    }
  }

  for (const r of rows) {
    const l: EntityRowLookups = {};
    if (lookups.dns) l.dnsName = r.address && r.dnsAddress === r.address ? r.dnsName : null;
    if (lookups.firewallVip) l.publishedBy = published.get(r.rowKey) ?? [];
    if (wantNetwork) {
      const n = r.address ? networks.get(`${r.address}|${gateOf(r.rowKey) ?? ""}`) ?? null : null;
      l.network = n ? { id: n.subnetId, name: n.name || n.cidr, cidr: n.cidr } : null;
    }
    if (lookups.owningAsset) {
      l.assets = (r.address ? byAddress.get(r.address) ?? [] : [])
        .sort((a, b) => (a.hostname ?? "").localeCompare(b.hostname ?? ""));
    }
    out.set(r.rowKey, l);
  }
  return out;
}

// ─── The background DNS pass (the entityRowDnsLookups job) ───────────────────

/** Most addresses one pass asks about. */
const DNS_PER_RUN = 200;
/** Lookups in flight at once. */
const DNS_CONCURRENCY = 8;
/** One reverse lookup's budget: a slow name server never holds the pass. */
const DNS_TIMEOUT_MS = 1500;
/** A row already looked up is asked again after this long. */
const DNS_RECHECK_MS = 24 * 60 * 60 * 1000;

/**
 * Pure: which addresses to ask about now. A row whose address differs from the
 * one its name was looked up for (new row, renumbered row) comes first, then
 * the oldest check past a day. Deduplicated by address and capped.
 */
export function pickDnsAddresses(
  rows: ReadonlyArray<{ address: string | null; dnsAddress: string | null; dnsCheckedAt: Date | null }>,
  now: Date,
  cap = DNS_PER_RUN,
): string[] {
  const due: Array<{ address: string; rank: number; at: number }> = [];
  for (const r of rows) {
    if (!r.address || !isValidIpAddress(r.address)) continue;
    if (r.dnsAddress !== r.address || !r.dnsCheckedAt) due.push({ address: r.address, rank: 0, at: 0 });
    else if (now.getTime() - r.dnsCheckedAt.getTime() >= DNS_RECHECK_MS) due.push({ address: r.address, rank: 1, at: r.dnsCheckedAt.getTime() });
  }
  due.sort((a, b) => a.rank - b.rank || a.at - b.at);
  const out: string[] = [];
  for (const d of due) {
    if (out.length >= cap) break;
    if (!out.includes(d.address)) out.push(d.address);
  }
  return out;
}

/** The widgets that tick the DNS name lookup. */
async function dnsWidgetIds(): Promise<string[]> {
  const widgets = await prisma.manufacturerCustomWidget.findMany({
    where: { widgetType: ENTITY_TABLE_WIDGET_TYPE },
    select: { id: true, displayOptions: true },
  });
  return widgets
    .filter((w) => normalizeEntityTableConfig((w.displayOptions as Record<string, unknown> | null)?.entityTable).lookups.dns)
    .map((w) => w.id);
}

/**
 * One pass: look up the rows that need a name and store the answers. A blank
 * answer, NXDOMAIN or a timeout stores no name, so the address is not asked
 * again until it changes or a day passes. Enrichment, not an audit-worthy
 * change: no Event.
 */
export async function runEntityRowDnsLookups(now: Date = new Date()): Promise<{ asked: number; named: number }> {
  const widgetIds = await dnsWidgetIds();
  if (widgetIds.length === 0) return { asked: 0, named: 0 };
  const cutoff = new Date(now.getTime() - DNS_RECHECK_MS);
  const rows = await prisma.assetEntityRow.findMany({
    where: {
      widgetId: { in: widgetIds },
      address: { not: null },
      OR: [{ dnsCheckedAt: null }, { dnsCheckedAt: { lt: cutoff } }, { dnsAddress: null }],
    },
    select: { address: true, dnsAddress: true, dnsCheckedAt: true },
    take: 5000,
  });
  // A renumbered row keeps a recent dnsCheckedAt, so the filter above misses
  // it: ask for those too (address differs from the one looked up).
  const moved = await prisma.$queryRaw<Array<{ address: string; dnsAddress: string | null; dnsCheckedAt: Date | null }>>`
    SELECT "address", "dnsAddress", "dnsCheckedAt" FROM "asset_entity_rows"
     WHERE "widgetId" = ANY(${widgetIds}::text[]) AND "address" IS NOT NULL
       AND "dnsAddress" IS NOT NULL AND "dnsAddress" <> "address"
     LIMIT 5000`;
  const addresses = pickDnsAddresses([...rows, ...moved], now);
  if (addresses.length === 0) return { asked: 0, named: 0 };

  const resolver = await getConfiguredResolver();
  const results = await mapSettledWithConcurrency(addresses, DNS_CONCURRENCY, async (ip: string) => {
    const records = await withTimeout(resolver.reverse(ip), DNS_TIMEOUT_MS, "entity row ptr lookup");
    const name = records.length ? String(records[0].name || "").trim().replace(/\.$/, "") : "";
    return name || null;
  });
  let named = 0;
  const updates = addresses.map((ip, i) => {
    const r = results[i];
    const name = r && r.status === "fulfilled" ? r.value : null;
    if (name) named++;
    return prisma.assetEntityRow.updateMany({
      where: { widgetId: { in: widgetIds }, address: ip },
      data: { dnsName: name, dnsAddress: ip, dnsCheckedAt: now },
    });
  });
  await prisma.$transaction(updates);
  logger.debug({ asked: addresses.length, named }, "Table-with-history DNS lookups");
  return { asked: addresses.length, named };
}
