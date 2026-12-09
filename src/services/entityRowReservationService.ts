/**
 * src/services/entityRowReservationService.ts
 *
 * Business rule 218: a table-with-history widget that ticks
 * `reserveAddresses` puts its rows' own addresses — a load balancer's virtual
 * servers — into IP management as `virtual_server` reservations.
 *
 *   - The address goes into the most specific non-deprecated network that
 *     holds it (`buildIpContexts`); an address in no network is skipped.
 *   - Its name is the row's DNS name (rule 202(a)) when one is stored for that
 *     address, else the row's label.
 *   - The same address reported by several rows (an HA pair, two ports on one
 *     address) is ONE reservation with several holders, never a conflict.
 *   - Who already holds the address decides the rest:
 *       dns_resolved / observed       replaced silently;
 *       vip, or a manual row naming   stamped (`serverInfo`), no card;
 *         the virtual server
 *       manual / dhcp_reservation /   an "address in use" card the operator
 *         dhcp_lease                    may Accept (the holder is released the
 *                                       normal way, unpushed from a gate)
 *       interface_ip / switch / AP /  an "address in use" card with no Accept:
 *         gate / external              the address is a device's or a feed's,
 *                                       and discovery would write it back.
 *     A card the operator rejected is not raised again for that holder.
 *   - Released when no holder reports the address any more: a row gone, or
 *     one whose lastSeen trails its table's newest row by over an hour. A
 *     table whose newest row is itself over an hour old (the load balancer is
 *     unreachable, or its widget switched off) releases nothing.
 *
 * Runs in the entityRowDnsLookups job, after the DNS pass so a new row is
 * named on its first reservation when the name server answered.
 */

import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { logger } from "../utils/logger.js";
import { AppError } from "../utils/errors.js";
import { chunkArray } from "../utils/chunk.js";
import { isValidIpAddress } from "../utils/cidr.js";
import { normalizeConflictValue } from "../utils/conflictValue.js";
import { ENTITY_TABLE_WIDGET_TYPE, normalizeEntityTableConfig } from "../utils/entityTable.js";
import { buildIpContexts } from "./subnetService.js";
import { releaseDnsResolvedAt } from "./dnsResolvedReservationService.js";
import { releaseReservation } from "./reservationService.js";
import { logEvent } from "./eventLogService.js";

const VIRTUAL_SERVER_SOURCE_TYPE = "virtual_server";
const SYSTEM_ACTOR = "system:virtual-server";
/** A row older than its table's newest by this much is no longer reported; a table this old is unknown. */
const ROW_FRESH_MS = 60 * 60 * 1000;
/** Holder source types replaced without a card. */
const REPLACED_SILENTLY = new Set(["dns_resolved", "observed"]);
/** Holder source types an Accept may release. */
const TAKEABLE = new Set(["manual", "dhcp_reservation", "dhcp_lease"]);
/** Source type labels for a card's "Held by now" column. */
const SOURCE_WORDS: Record<string, string> = {
  manual: "Manual reservation",
  dhcp_reservation: "DHCP reservation",
  dhcp_lease: "DHCP lease",
  interface_ip: "Interface IP",
  fortiswitch: "FortiSwitch",
  fortinap: "FortiAP",
  fortimanager: "FortiManager",
  fortigate: "FortiGate",
  external: "Another IPAM",
};

/** One table-with-history row that uses an address. */
export interface ServerHolder {
  assetId: string;
  assetName: string;
  widgetId: string;
  widgetName: string;
  rowKey: string;
  label: string;
  port: number | null;
}

interface ServerInfo {
  holders: ServerHolder[];
}

/** What an address in IP management should become. */
export interface AddressWant {
  address: string;
  hostname: string;
  holders: ServerHolder[];
}

/** The active reservation at an address, as the planner sees it. */
export interface HolderRow {
  id: string;
  subnetId: string;
  ipAddress: string;
  sourceType: string;
  hostname: string | null;
  serverInfo: ServerInfo | null;
}

/** An "address in use" card's payload (`Conflict.addressClaim`). */
interface AddressClaim {
  subnetId: string;
  ipAddress: string;
  hostname: string;
  holders: ServerHolder[];
  holderSourceType: string;
  holderLabel: string;
  canTake: boolean;
}

interface ClaimRow {
  id: string;
  reservationId: string | null;
  status: string;
  addressClaim: AddressClaim | null;
}

export interface PlanInput {
  wants: AddressWant[];
  /** `assetId|widgetId` of ticked tables whose newest row is over an hour old: nothing of theirs is released. */
  unknown: Set<string>;
  /** Address → its network and its active holder (null when free). */
  context: Map<string, { subnetId: string; holder: HolderRow | null }>;
  /** Active rows carrying `serverInfo` (virtual_server rows and stamps). */
  existing: HolderRow[];
  /** Address-in-use cards, pending or resolved. */
  claims: ClaimRow[];
}

export interface Plan {
  create: Array<{ subnetId: string; ipAddress: string; hostname: string; serverInfo: ServerInfo; replace: HolderRow | null }>;
  update: Array<{ id: string; ipAddress: string; hostname: string; serverInfo: ServerInfo }>;
  stamp: Array<{ id: string; ipAddress: string; serverInfo: ServerInfo; first: boolean }>;
  release: HolderRow[];
  unstamp: HolderRow[];
  raise: Array<{ holder: HolderRow; claim: AddressClaim; pendingId: string | null }>;
  retire: string[];
}

const holderKey = (h: { assetId: string; widgetId: string }) => `${h.assetId}|${h.widgetId}`;
const rowId = (h: ServerHolder) => `${h.assetId}|${h.widgetId}|${h.rowKey}`;

function sortHolders(list: ServerHolder[]): ServerHolder[] {
  return [...list].sort((a, b) =>
    a.assetName.localeCompare(b.assetName) || a.widgetName.localeCompare(b.widgetName) || a.rowKey.localeCompare(b.rowKey));
}

/** Holders of an existing row that a stale table still vouches for. */
function heldOver(info: ServerInfo | null, unknown: Set<string>): ServerHolder[] {
  return (info?.holders || []).filter((h) => unknown.has(holderKey(h)));
}

function sameHolders(a: ServerHolder[], b: ServerHolder[]): boolean {
  if (a.length !== b.length) return false;
  const x = sortHolders(a), y = sortHolders(b);
  return x.every((h, i) => rowId(h) === rowId(y[i]) && h.label === y[i].label && h.port === y[i].port && h.assetName === y[i].assetName && h.widgetName === y[i].widgetName);
}

/** A manual row already naming the virtual server is the operator's own record of it. */
function namesServer(holder: HolderRow, want: AddressWant): boolean {
  if (holder.serverInfo) return true;
  const name = normalizeConflictValue("hostname", holder.hostname);
  if (!name) return false;
  const names = new Set([want.hostname, ...want.holders.map((h) => h.label)].map((n) => normalizeConflictValue("hostname", n)));
  return names.has(name);
}

/**
 * What the pass does, decided without I/O. Exported for the unit tests.
 */
export function planVirtualServerReservations(input: PlanInput): Plan {
  const plan: Plan = { create: [], update: [], stamp: [], release: [], unstamp: [], raise: [], retire: [] };
  const wanted = new Map(input.wants.map((w) => [w.address, w]));
  const rejectedFor = new Set(input.claims.filter((c) => c.status === "rejected" && c.reservationId).map((c) => c.reservationId as string));
  const pendingFor = new Map(input.claims.filter((c) => c.status === "pending" && c.reservationId).map((c) => [c.reservationId as string, c]));
  const keptClaims = new Set<string>();

  for (const want of input.wants) {
    const ctx = input.context.get(want.address);
    if (!ctx) continue; // in no network
    const holder = ctx.holder;
    if (!holder || REPLACED_SILENTLY.has(holder.sourceType)) {
      plan.create.push({ subnetId: ctx.subnetId, ipAddress: want.address, hostname: want.hostname, serverInfo: { holders: want.holders }, replace: holder });
      continue;
    }
    if (holder.sourceType === VIRTUAL_SERVER_SOURCE_TYPE) {
      const holders = sortHolders([...want.holders, ...heldOver(holder.serverInfo, input.unknown).filter((h) => !want.holders.some((w) => rowId(w) === rowId(h)))]);
      if (holder.hostname !== want.hostname || !sameHolders(holders, holder.serverInfo?.holders || [])) {
        plan.update.push({ id: holder.id, ipAddress: want.address, hostname: want.hostname, serverInfo: { holders } });
      }
      continue;
    }
    if (holder.sourceType === "vip" || (holder.sourceType === "manual" && namesServer(holder, want))) {
      if (!sameHolders(want.holders, holder.serverInfo?.holders || [])) {
        plan.stamp.push({ id: holder.id, ipAddress: want.address, serverInfo: { holders: want.holders }, first: !holder.serverInfo });
      }
      continue;
    }
    if (rejectedFor.has(holder.id)) continue;
    const pending = pendingFor.get(holder.id) || null;
    if (pending) keptClaims.add(pending.id);
    const claim: AddressClaim = {
      subnetId: ctx.subnetId,
      ipAddress: want.address,
      hostname: want.hostname,
      holders: want.holders,
      holderSourceType: holder.sourceType,
      holderLabel: SOURCE_WORDS[holder.sourceType] || holder.sourceType,
      canTake: TAKEABLE.has(holder.sourceType),
    };
    const old = pending?.addressClaim;
    if (!old || old.hostname !== claim.hostname || old.canTake !== claim.canTake || old.holderSourceType !== claim.holderSourceType || !sameHolders(old.holders, claim.holders)) {
      plan.raise.push({ holder, claim, pendingId: pending ? pending.id : null });
    }
  }

  for (const row of input.existing) {
    // Still wanted, in the network that now holds the address: kept above.
    // A virtual_server row left in a wider network than the one that now
    // holds its address is released, so the address is reserved once.
    const now = input.context.get(row.ipAddress);
    const stranded = row.sourceType === VIRTUAL_SERVER_SOURCE_TYPE && !!now && now.subnetId !== row.subnetId;
    if (wanted.has(row.ipAddress) && !stranded) continue;
    if (!stranded && heldOver(row.serverInfo, input.unknown).length) continue;
    if (row.sourceType === VIRTUAL_SERVER_SOURCE_TYPE) plan.release.push(row);
    else plan.unstamp.push(row);
  }

  for (const c of input.claims) {
    if (c.status !== "pending" || keptClaims.has(c.id)) continue;
    if (c.addressClaim && heldOver({ holders: c.addressClaim.holders }, input.unknown).length) continue;
    plan.retire.push(c.id);
  }
  return plan;
}

// ─── The pass ────────────────────────────────────────────────────────────────

function notesFor(info: ServerInfo): string {
  const names = [...new Set(info.holders.map((h) => h.label))];
  const assets = [...new Set(info.holders.map((h) => h.assetName))];
  const ports = [...new Set(info.holders.map((h) => h.port).filter((p): p is number => p != null))];
  return `Virtual server ${names.map((n) => `"${n}"`).join(", ")} on ${assets.join(" and ")}` +
    (assets.length > 1 ? " (one address, several devices)" : "") +
    (ports.length ? `, port ${ports.join(", ")}` : "");
}

function rowFields(hostname: string, info: ServerInfo) {
  const assets = [...new Set(info.holders.map((h) => h.assetName))];
  return {
    hostname,
    owner: assets.join(", ").slice(0, 255),
    projectRef: `VS: ${assets[0] || "load balancer"}`.slice(0, 255),
    notes: notesFor(info),
    serverInfo: info as unknown as Prisma.InputJsonValue,
  };
}

/** The wants of every ticked widget, and the tables too stale to judge. */
async function loadWants(now: Date): Promise<{ wants: AddressWant[]; unknown: Set<string> }> {
  const widgets = await prisma.manufacturerCustomWidget.findMany({
    where: { widgetType: ENTITY_TABLE_WIDGET_TYPE },
    select: { id: true, name: true, displayOptions: true },
  });
  const ticked = new Map(widgets
    .filter((w) => normalizeEntityTableConfig(((w.displayOptions || {}) as Record<string, unknown>).entityTable).reserveAddresses)
    .map((w) => [w.id, w.name]));
  if (ticked.size === 0) return { wants: [], unknown: new Set() };

  const rows = await prisma.assetEntityRow.findMany({
    where: { widgetId: { in: [...ticked.keys()] } },
    select: {
      assetId: true, widgetId: true, rowKey: true, label: true, address: true, port: true,
      dnsName: true, dnsAddress: true, lastSeen: true,
      asset: { select: { hostname: true } },
    },
  });
  const newest = new Map<string, number>();
  for (const r of rows) {
    const k = holderKey(r);
    newest.set(k, Math.max(newest.get(k) || 0, r.lastSeen.getTime()));
  }
  const unknown = new Set([...newest].filter(([, t]) => now.getTime() - t > ROW_FRESH_MS).map(([k]) => k));

  const byAddress = new Map<string, { holders: ServerHolder[]; dns: string | null }>();
  for (const r of rows) {
    const k = holderKey(r);
    if (unknown.has(k)) continue;
    if ((newest.get(k) || 0) - r.lastSeen.getTime() > ROW_FRESH_MS) continue; // not reported any more
    const address = (r.address || "").trim();
    if (!address || address === "0.0.0.0" || address === "::" || !isValidIpAddress(address)) continue;
    const entry = byAddress.get(address) || { holders: [], dns: null };
    entry.holders.push({
      assetId: r.assetId,
      assetName: r.asset?.hostname || "unnamed asset",
      widgetId: r.widgetId,
      widgetName: ticked.get(r.widgetId) || "",
      rowKey: r.rowKey,
      label: r.label || r.rowKey,
      port: r.port ?? null,
    });
    if (!entry.dns && r.dnsName && r.dnsAddress === address) entry.dns = r.dnsName;
    byAddress.set(address, entry);
  }
  const wants = [...byAddress].map(([address, e]) => {
    const holders = sortHolders(e.holders);
    return { address, hostname: (e.dns || holders[0].label).slice(0, 255), holders };
  });
  return { wants, unknown };
}

const HOLDER_SELECT = { id: true, subnetId: true, ipAddress: true, sourceType: true, hostname: true, serverInfo: true } as const;

function asHolder(r: { id: string; subnetId: string; ipAddress: string | null; sourceType: string; hostname: string | null; serverInfo: unknown }): HolderRow {
  return { id: r.id, subnetId: r.subnetId, ipAddress: r.ipAddress || "", sourceType: r.sourceType, hostname: r.hostname, serverInfo: (r.serverInfo as ServerInfo | null) || null };
}

/**
 * The job body (business rule 218). Returns what it did, for the log and the
 * tests. Never throws on one row's failure: that row is logged and retried
 * on the next pass.
 */
export async function runEntityRowReservations(now: Date = new Date()): Promise<Record<keyof Plan, number>> {
  const { wants, unknown } = await loadWants(now);
  const existingRows = await prisma.reservation.findMany({
    where: { status: "active", serverInfo: { not: Prisma.DbNull } },
    select: HOLDER_SELECT,
  });
  const claimRows = await prisma.conflict.findMany({
    where: { proposedSourceType: VIRTUAL_SERVER_SOURCE_TYPE, addressClaim: { not: Prisma.DbNull } },
    select: { id: true, reservationId: true, status: true, addressClaim: true },
  });

  const ctx = await buildIpContexts(wants.map((w) => w.address));
  const holderIds = [...ctx.values()].map((c) => c.reservation?.id).filter((id): id is string => !!id);
  const holders = holderIds.length
    ? await prisma.reservation.findMany({ where: { id: { in: holderIds } }, select: HOLDER_SELECT })
    : [];
  const holderById = new Map(holders.map((h) => [h.id, asHolder(h)]));
  const context = new Map<string, { subnetId: string; holder: HolderRow | null }>();
  for (const [ip, c] of ctx) {
    context.set(ip, { subnetId: c.subnetId, holder: c.reservation ? holderById.get(c.reservation.id) || null : null });
  }

  const plan = planVirtualServerReservations({
    wants, unknown, context,
    existing: existingRows.map(asHolder),
    claims: claimRows.map((c) => ({ ...c, addressClaim: (c.addressClaim as AddressClaim | null) || null })),
  });
  await applyPlan(plan, now);
  const counts = Object.fromEntries(Object.entries(plan).map(([k, v]) => [k, (v as unknown[]).length])) as Record<keyof Plan, number>;
  if (Object.values(counts).some((n) => n > 0)) logger.info(counts, "Virtual server reservations");
  return counts;
}

/** Runs `fn` over `items`, 25 at a time; one item's failure is logged, never thrown. */
async function each<T>(items: T[], what: string, fn: (item: T) => Promise<void>): Promise<void> {
  for (const batch of chunkArray(items, 25)) {
    await Promise.all(batch.map(async (item) => {
      try { await fn(item); } catch (err) { logger.warn({ err, what }, "Virtual server reservation step failed"); }
    }));
  }
}

async function applyPlan(plan: Plan, now: Date): Promise<void> {
  await each(plan.create, "create", async (c) => {
    if (c.replace?.sourceType === "dns_resolved") await releaseDnsResolvedAt(c.subnetId, c.ipAddress);
    else if (c.replace) await prisma.reservation.deleteMany({ where: { id: c.replace.id, sourceType: c.replace.sourceType as never } });
    const row = await prisma.reservation.create({
      data: { subnetId: c.subnetId, ipAddress: c.ipAddress, status: "active", sourceType: VIRTUAL_SERVER_SOURCE_TYPE as never, createdBy: SYSTEM_ACTOR, ...rowFields(c.hostname, c.serverInfo) },
      select: { id: true },
    });
    void logEvent({
      action: "reservation.virtual_server.created",
      resourceType: "reservation",
      resourceId: row.id,
      resourceName: c.ipAddress,
      actor: "system",
      message: `Reserved ${c.ipAddress} for ${notesFor(c.serverInfo).toLowerCase()}`,
      details: { ipAddress: c.ipAddress, subnetId: c.subnetId, hostname: c.hostname, holders: c.serverInfo.holders, replaced: c.replace?.sourceType ?? null },
    });
  });

  await each(plan.update, "update", async (u) => {
    await prisma.reservation.update({ where: { id: u.id }, data: rowFields(u.hostname, u.serverInfo) });
  });

  await each(plan.stamp, "stamp", async (s) => {
    await prisma.reservation.update({ where: { id: s.id }, data: { serverInfo: s.serverInfo as unknown as Prisma.InputJsonValue } });
    if (!s.first) return;
    void logEvent({
      action: "reservation.virtual_server.stamped",
      resourceType: "reservation",
      resourceId: s.id,
      resourceName: s.ipAddress,
      actor: "system",
      message: `${s.ipAddress} is also ${notesFor(s.serverInfo).toLowerCase()}; the reservation keeps its own fields`,
      details: { ipAddress: s.ipAddress, holders: s.serverInfo.holders },
    });
  });

  await each(plan.release, "release", async (r) => {
    await prisma.$transaction([
      prisma.reservation.deleteMany({ where: { subnetId: r.subnetId, ipAddress: r.ipAddress, status: "released" } }),
      prisma.reservation.update({ where: { id: r.id }, data: { status: "released" } }),
      prisma.conflict.updateMany({ where: { reservationId: r.id, status: "pending" }, data: { status: "rejected", resolvedBy: "auto", resolvedAt: now } }),
    ]);
    void logEvent({
      action: "reservation.virtual_server.released",
      resourceType: "reservation",
      resourceId: r.id,
      resourceName: r.ipAddress,
      actor: "system",
      message: `Released ${r.ipAddress}: no virtual server reports it any more`,
      details: { ipAddress: r.ipAddress, holders: r.serverInfo?.holders || [] },
    });
  });

  await each(plan.unstamp, "unstamp", async (r) => {
    await prisma.reservation.update({ where: { id: r.id }, data: { serverInfo: Prisma.DbNull } });
    void logEvent({
      action: "reservation.virtual_server.cleared",
      resourceType: "reservation",
      resourceId: r.id,
      resourceName: r.ipAddress,
      actor: "system",
      message: `${r.ipAddress} is no longer a virtual server's address; the reservation stays`,
      details: { ipAddress: r.ipAddress, holders: r.serverInfo?.holders || [] },
    });
  });

  await each(plan.raise, "raise", async ({ holder, claim, pendingId }) => {
    const data = {
      proposedHostname: claim.hostname,
      proposedOwner: [...new Set(claim.holders.map((h) => h.assetName))].join(", "),
      proposedNotes: notesFor({ holders: claim.holders }),
      proposedSourceType: VIRTUAL_SERVER_SOURCE_TYPE,
      conflictFields: ["address"],
      addressClaim: claim as unknown as Prisma.InputJsonValue,
    };
    if (pendingId) {
      await prisma.conflict.update({ where: { id: pendingId }, data });
      return;
    }
    const conflict = await prisma.conflict.create({ data: { entityType: "reservation", reservationId: holder.id, ...data }, select: { id: true } });
    void logEvent({
      action: "conflict.detected",
      level: "warning",
      resourceType: "reservation",
      resourceId: holder.id,
      resourceName: claim.ipAddress,
      actor: "system",
      message: `Address in use: ${claim.ipAddress} is wanted by ${notesFor({ holders: claim.holders }).toLowerCase()}, but it is held by a ${claim.holderLabel.toLowerCase()}`,
      details: { collisionReason: "address-in-use", conflictId: conflict.id, ipAddress: claim.ipAddress, holderSourceType: claim.holderSourceType, canTake: claim.canTake, holders: claim.holders },
    });
  });

  if (plan.retire.length) {
    await prisma.conflict.updateMany({ where: { id: { in: plan.retire }, status: "pending" }, data: { status: "rejected", resolvedBy: "auto", resolvedAt: now } });
  }
}

// ─── Accept ──────────────────────────────────────────────────────────────────

/**
 * Accept on an "address in use" card: release the holder the normal way
 * (`releaseReservation` — a reservation pushed to a FortiGate is removed from
 * it), then reserve the address for the virtual server at once. A card whose
 * holder is a device's own address has no Accept.
 */
export async function acceptAddressClaim(conflict: { id: string; reservationId: string | null; addressClaim: unknown }, actor?: string): Promise<void> {
  const claim = conflict.addressClaim as AddressClaim | null;
  if (!claim || !conflict.reservationId) throw new AppError(500, "Address-in-use card is missing its payload");
  if (!claim.canTake) {
    throw new AppError(409, `${claim.ipAddress} is held by a ${claim.holderLabel.toLowerCase()}, which discovery writes back; fix the address on the device and dismiss this card`);
  }
  const holder = await prisma.reservation.findUnique({ where: { id: conflict.reservationId }, select: { status: true, ipAddress: true, subnetId: true } });
  if (holder && holder.status === "active") {
    if (holder.ipAddress !== claim.ipAddress) throw new AppError(409, "The reservation holding this address has moved; the card is out of date");
    await releaseReservation(conflict.reservationId, actor);
  }
  const taken = await prisma.reservation.findFirst({ where: { subnetId: claim.subnetId, ipAddress: claim.ipAddress, status: "active" }, select: { sourceType: true } });
  if (taken) {
    if (taken.sourceType !== VIRTUAL_SERVER_SOURCE_TYPE) throw new AppError(409, `${claim.ipAddress} was reserved again before the virtual server could take it`);
  } else {
    const info: ServerInfo = { holders: claim.holders };
    await prisma.reservation.create({
      data: { subnetId: claim.subnetId, ipAddress: claim.ipAddress, status: "active", sourceType: VIRTUAL_SERVER_SOURCE_TYPE as never, createdBy: SYSTEM_ACTOR, ...rowFields(claim.hostname, info) },
    });
  }
  void logEvent({
    action: "conflict.accepted",
    resourceType: "reservation",
    resourceId: conflict.reservationId,
    resourceName: claim.ipAddress,
    actor,
    message: `Address in use resolved: ${claim.ipAddress} released from the ${claim.holderLabel.toLowerCase()} and reserved for ${notesFor({ holders: claim.holders }).toLowerCase()}`,
    details: { collisionReason: "address-in-use", ipAddress: claim.ipAddress, holderSourceType: claim.holderSourceType, holders: claim.holders },
  });
}
