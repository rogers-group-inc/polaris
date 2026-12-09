/**
 * src/services/massPinService.ts
 *
 * Backend for the Assets page's "Mass Pinning" tab (Settings modal): a manual
 * way to pin AND unpin fast-cadence monitoring targets — interfaces (incl.
 * FortiGate IPsec tunnels) and storage mounts — across many assets at once.
 * The operator filters devices with the automations condition-tree vocabulary,
 * loads the matched assets' inventory aggregated by name, stages pin/unpin
 * edits client-side, and applies them in one bulk request.
 *
 * Contrast with the integration auto-monitor apply passes
 * (autoMonitorInterfacesService / autoMonitorStorageService), which are
 * STRICTLY ADDITIVE by design — they run unattended on every discovery, so
 * stripping there would fight hand-pins forever. This surface is different:
 * every change is explicit operator intent on a specific (asset, name) pair,
 * so subtraction is safe here and only here.
 *
 * Two invariants carry the write path:
 *
 *  - DELTAS, not final arrays. The client sends {assetId, name, field}
 *    pin/unpin entries and the server read-modify-writes each asset's current
 *    arrays. A whole-array replace (the PUT /assets/:id shape) would clobber a
 *    concurrent hand-pin of an UNRELATED name on the same asset; the delta
 *    merge makes last-writer-wins apply only to the same (asset, name).
 *
 *  - The 64-per-array cap (mirrors UpdateAssetSchema in routes/assets.ts — an
 *    accidental select-all on a 200-port chassis can't saturate the device
 *    every probe interval) is re-enforced per asset: an overflowing asset is
 *    SKIPPED whole with a reason in the response, never a batch-wide 400 —
 *    one chassis must not veto pins on 400 other switches.
 *
 * Deliberate non-actions on an interface / tunnel / storage unpin:
 *  - Alert state: interface/tunnel/storage triggers all gate on the pin set
 *    (interfaceIsPinned / tunnelIsPinned / storageIsPinned), so readings stop
 *    and the engine's clearVanishedStates sweep closes any firing rows — which
 *    is what makes a bulk unpin here safe without an alert-cleanup path of its
 *    own. Storage was the exception until 2026-09; it no longer is.
 *  - monitorOverrideService recompute: it reads only `monitored`, never pins.
 *
 * The SERVICES facet (service units, and process programs when the operator
 * includes them) edits the four Services-tab pin arrays — monitoredServices /
 * mappedServices / monitoredProcesses / mappedProcesses — and runs what the
 * single-asset PUT runs for them (assetWriteService):
 *  - Rule 206: a unit is mapped only while monitored. Un-monitoring cascades
 *    the unmap; a map without the monitor pin skips the asset with a reason.
 *  - An unmap deletes the asset's accumulated AssetProcessConnection rows for
 *    that program / unit now, so the Application Map stops drawing them.
 *  - recordOperatorPinChanges: every flip updates the discovery AUTO rules, or
 *    the reconcile job would put back what this just removed.
 *  - NOT done, by rule 158(c): an un-monitored process's AssetProcessConfig is
 *    left for the daily sweep (7 days untouched), because a bulk unpin is not
 *    treated as the operator's decision about that one log path.
 */

import { chunkArray } from "../utils/chunk.js";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { resolveServiceMapPins } from "../utils/serviceMapPins.js";
import { logEvent } from "./eventLogService.js";
import { loadLatestInterfaces } from "./autoMonitorInterfacesService.js";
import { loadLatestStorage } from "./autoMonitorStorageService.js";
import { recordOperatorPinChanges, type OperatorPinChange } from "./appMapDiscoveryService.js";

// ─── Public types ───────────────────────────────────────────────────────────

export type MassPinFacet = "interfaces" | "storage" | "services";

/**
 * Which Asset array a delta targets. "interfaces" → monitoredInterfaces,
 * "ipsecTunnels" → monitoredIpsecTunnels, "storage" → monitoredStorage.
 * The client learns a row's field from the inventory response's
 * `isIpsecTunnel` flag (same provenance splitPinsByProvenance uses).
 * The services facet's four: "serviceMonitor" → monitoredServices,
 * "serviceMap" → mappedServices, "processMonitor" → monitoredProcesses,
 * "processMap" → mappedProcesses (a row's `kind` picks the pair).
 */
export type PinField =
  | "interfaces" | "ipsecTunnels" | "storage"
  | "serviceMonitor" | "serviceMap" | "processMonitor" | "processMap";

/** Asset column per services-facet field. */
const SERVICE_FIELD_COLUMN = {
  serviceMonitor: "monitoredServices",
  serviceMap: "mappedServices",
  processMonitor: "monitoredProcesses",
  processMap: "mappedProcesses",
} as const;
type ServicePinField = keyof typeof SERVICE_FIELD_COLUMN;
type ServicePinColumn = (typeof SERVICE_FIELD_COLUMN)[ServicePinField];

function isServicePinField(f: PinField): f is ServicePinField {
  return f in SERVICE_FIELD_COLUMN;
}

/**
 * Refuse the full inventory above this many matched assets rather than
 * truncating: the tri-state semantics ("pinned on ALL matched devices") are
 * only honest over the complete set, and a silently-cut device list would
 * make a "pin on all" click miss devices the operator believed were covered.
 */
export const MASS_PIN_MAX_ASSETS = 1000;

/** Total pin+unpin deltas accepted per apply call. */
export const MASS_PIN_MAX_DELTAS = 20000;

/**
 * Mirrors the per-array cap in routes/assets.ts UpdateAssetSchema. Keep the
 * two in lockstep — this one exists because the bulk path never goes through
 * that zod schema.
 */
export const MASS_PIN_ARRAY_CAP = 64;

interface PinInventoryDevice {
  /** Index into PinInventory.assets — hostnames/IPs are encoded once, not per row. */
  a: number;
  /** Services facet: the Monitor pin. */
  pinned: boolean;
  /** Services facet only: the Map pin. */
  mapped?: boolean;
}

interface PinInventoryRow {
  /** ifName, mountPath, unit name or process program name. */
  name: string;
  /** Services facet only: which pin pair the row's checkboxes write. */
  kind?: "service" | "process";
  /** Interfaces facet only; null for storage rows and unknown ifTypes. */
  ifType: string | null;
  /** True for synthetic IPsec tunnel rows — pins route to monitoredIpsecTunnels. */
  isIpsecTunnel: boolean;
  deviceCount: number;
  devices: PinInventoryDevice[];
}

export interface PinInventory {
  facet: MassPinFacet;
  /** Every matched asset, whether or not it reported any inventory. */
  assets: Array<{ id: string; hostname: string | null; ipAddress: string | null }>;
  /** Grouped by name, deviceCount desc then name asc. */
  rows: PinInventoryRow[];
}

/** One item of an asset's inventory, normalized across the facets. */
export interface InventoryItem {
  name: string;
  ifType?: string | null;
  isIpsecTunnel?: boolean;
  /** Services facet: a unit or a process program. */
  kind?: "service" | "process";
}

export interface MassPinAssetState {
  id: string;
  hostname: string | null;
  ipAddress: string | null;
  monitoredInterfaces: string[];
  monitoredStorage: string[];
  monitoredIpsecTunnels: string[];
  monitoredServices?: string[];
  mappedServices?: string[];
  monitoredProcesses?: string[];
  mappedProcesses?: string[];
}

// ─── Pure: inventory aggregation ─────────────────────────────────────────────

/** Which pin array answers "is this item pinned on this asset?" (Monitor, for the services facet). */
function pinnedIn(asset: MassPinAssetState, item: InventoryItem, facet: MassPinFacet): boolean {
  if (facet === "services") {
    const arr = item.kind === "process" ? asset.monitoredProcesses : asset.monitoredServices;
    return (arr ?? []).includes(item.name);
  }
  if (facet === "storage") return asset.monitoredStorage.includes(item.name);
  if (item.isIpsecTunnel) return asset.monitoredIpsecTunnels.includes(item.name);
  return asset.monitoredInterfaces.includes(item.name);
}

/** Services facet: the Map pin of the item on this asset. */
function mappedIn(asset: MassPinAssetState, item: InventoryItem): boolean {
  const arr = item.kind === "process" ? asset.mappedProcesses : asset.mappedServices;
  return (arr ?? []).includes(item.name);
}

/**
 * Group per-asset inventory items by name and stamp each device entry's
 * current pinned state from the provenance-correct array. Pure: no DB, no I/O.
 *
 * Assets with no items still appear in `assets[]` (the client renders the
 * matched count from it), they just contribute to no rows — a device whose
 * inventory is stale (>72h loader bound) is deliberately absent from the
 * checklist, since pinning a name on a device that stopped reporting it
 * would be a write nothing ever reads.
 */
export function buildPinInventory(
  assets: MassPinAssetState[],
  itemsByAsset: Map<string, InventoryItem[]>,
  facet: MassPinFacet,
): PinInventory {
  const indexById = new Map<string, number>();
  const outAssets: PinInventory["assets"] = assets.map((a, i) => {
    indexById.set(a.id, i);
    return { id: a.id, hostname: a.hostname, ipAddress: a.ipAddress };
  });

  const byName = new Map<string, PinInventoryRow>();
  for (const a of assets) {
    const items = itemsByAsset.get(a.id);
    if (!items || items.length === 0) continue;
    const idx = indexById.get(a.id)!;
    // A name should appear once per asset (both loaders dedupe), but guard
    // anyway — a duplicate device entry would double-count the tri-state math.
    const seen = new Set<string>();
    for (const item of items) {
      // Services facet: a unit and a process may share a name, and they write
      // different arrays — so the row key carries the kind.
      const key = facet === "services" ? (item.kind ?? "service") + "\u0000" + item.name : item.name;
      if (seen.has(key)) continue;
      seen.add(key);
      let row = byName.get(key);
      if (!row) {
        row = {
          name: item.name,
          ifType: item.ifType ?? null,
          isIpsecTunnel: item.isIpsecTunnel === true,
          deviceCount: 0,
          devices: [],
        };
        if (facet === "services") row.kind = item.kind ?? "service";
        byName.set(key, row);
      }
      // Prefer a non-null ifType when one shows up later (getInterfaceAggregate
      // precedent), and let ANY tunnel sighting mark the row — provenance must
      // be sticky or the client would route the pin to the wrong field.
      if (row.ifType === null && item.ifType != null) row.ifType = item.ifType;
      if (item.isIpsecTunnel === true) row.isIpsecTunnel = true;
      row.deviceCount += 1;
      row.devices.push(facet === "services"
        ? { a: idx, pinned: pinnedIn(a, item, facet), mapped: mappedIn(a, item) }
        : { a: idx, pinned: pinnedIn(a, item, facet) });
    }
  }

  // Services facet: units before processes (the Services tab's order), then
  // device count desc, then name.
  const kindRank = (r: PinInventoryRow) => (r.kind === "process" ? 1 : 0);
  const rows = Array.from(byName.values()).sort((x, y) => {
    if (kindRank(x) !== kindRank(y)) return kindRank(x) - kindRank(y);
    if (y.deviceCount !== x.deviceCount) return y.deviceCount - x.deviceCount;
    return x.name.localeCompare(y.name);
  });

  return { facet, assets: outAssets, rows };
}

// ─── DB: inventory for an arbitrary asset-id set ─────────────────────────────

/**
 * Load the matched assets + their facet inventory and aggregate. Interfaces
 * ride the current-state AssetInterface table (72h lastSeen bound) with IPsec
 * tunnels merged in when any matched asset is a firewall; storage rides the
 * 72h DISTINCT ON over asset_storage_samples. Both via the exported
 * auto-monitor loaders so the staleness contract can't drift between the
 * integration pickers and this one.
 */
export async function getPinInventoryForAssets(
  assetIds: string[],
  facet: MassPinFacet,
  opts: { includeProcesses?: boolean } = {},
): Promise<PinInventory> {
  if (assetIds.length === 0) return { facet, assets: [], rows: [] };
  const services = facet === "services";
  const assets = await prisma.asset.findMany({
    where: { id: { in: assetIds } },
    select: {
      id: true, hostname: true, ipAddress: true, assetType: true,
      monitoredInterfaces: true, monitoredStorage: true, monitoredIpsecTunnels: true,
      // Only the facet that reads them pays for the four extra arrays.
      ...(services ? { monitoredServices: true, mappedServices: true, monitoredProcesses: true, mappedProcesses: true } : {}),
    },
    orderBy: { hostname: "asc" },
  });
  const ids = assets.map((a) => a.id);

  const itemsByAsset = new Map<string, InventoryItem[]>();
  const push = (assetId: string, item: InventoryItem) => {
    let list = itemsByAsset.get(assetId);
    if (!list) { list = []; itemsByAsset.set(assetId, list); }
    list.push(item);
  };
  if (services) {
    // Both tables are current-state, replaced per report (a unit or program
    // that stopped is gone from them), so there is no staleness bound to add.
    // AssetService is agent-fed only, so every device a unit row lists can
    // honour its pins; AssetProcess is agent or agentless (ssh/winrm), and both
    // read the process pins. Two narrow selects; processes only when asked —
    // at the 1000-asset cap they are the large read (~100-200 programs a host).
    const [units, procs] = await Promise.all([
      prisma.assetService.findMany({ where: { assetId: { in: ids } }, select: { assetId: true, unit: true } }),
      opts.includeProcesses
        ? prisma.assetProcess.findMany({ where: { assetId: { in: ids } }, select: { assetId: true, name: true } })
        : Promise.resolve([] as Array<{ assetId: string; name: string }>),
    ]);
    for (const u of units) push(u.assetId, { name: u.unit, kind: "service" });
    for (const p of procs) push(p.assetId, { name: p.name, kind: "process" });
  } else if (facet === "interfaces") {
    const includeTunnels = assets.some((a) => String(a.assetType) === "firewall");
    const ifacesByAsset = await loadLatestInterfaces(ids, includeTunnels);
    for (const [assetId, ifaces] of ifacesByAsset) {
      itemsByAsset.set(assetId, ifaces
        // Dead-parent tunnels are unpinnable in the auto-monitor resolver for a
        // reason (the underlay can't carry them) — hide them here too.
        .filter((i) => i.parentDownNoIp !== true)
        .map((i) => ({ name: i.ifName, ifType: i.ifType, isIpsecTunnel: i.isIpsecTunnel === true })));
    }
  } else {
    const mountsByAsset = await loadLatestStorage(ids);
    for (const [assetId, mounts] of mountsByAsset) {
      itemsByAsset.set(assetId, mounts.map((m) => ({ name: m.mountPath })));
    }
  }

  return buildPinInventory(assets as MassPinAssetState[], itemsByAsset, facet);
}

// ─── Pure: apply one asset's deltas ──────────────────────────────────────────

interface PinDelta {
  assetId: string;
  name: string;
  field: PinField;
}

export interface MassPinChanges {
  pin: PinDelta[];
  unpin: PinDelta[];
}

export interface FinalPinArrays {
  changed: boolean;
  added: number;
  removed: number;
  /** Non-null when a final array would exceed MASS_PIN_ARRAY_CAP — caller skips the asset. */
  capField: PinField | null;
  /** Rule 206: units this write would map without monitoring — caller skips the asset. */
  unmonitoredMapped: string[];
  data: {
    monitoredInterfaces: string[];
    monitoredStorage: string[];
    monitoredIpsecTunnels: string[];
    monitoredServices: string[];
    mappedServices: string[];
    monitoredProcesses: string[];
    mappedProcesses: string[];
  };
  /** Only the arrays that differ from `current` — what the update writes. */
  writeData: Partial<FinalPinArrays["data"]>;
  /** Services-facet flips, in recordOperatorPinChanges' shape (assetId left blank). */
  pinChanges: Array<Omit<OperatorPinChange, "assetId">>;
}

export interface CurrentPinArrays {
  monitoredInterfaces: string[];
  monitoredStorage: string[];
  monitoredIpsecTunnels: string[];
  monitoredServices?: string[];
  mappedServices?: string[];
  monitoredProcesses?: string[];
  mappedProcesses?: string[];
}

function sameMembers(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

/**
 * Apply one asset's pin/unpin deltas to its current arrays. Pure.
 *
 * - Pins dedupe against the existing array (re-pinning is a no-op, not a
 *   duplicate entry) and trust the client-sent field — the client got the
 *   row's provenance from this server's own inventory response, the same
 *   trust level PUT /assets/:id extends to its verbatim arrays.
 * - Unpins of EITHER interface-family field remove the name from BOTH
 *   monitoredInterfaces and monitoredIpsecTunnels: provenance can drift
 *   between the inventory fetch and the apply (a tunnel re-classified by a
 *   fresher scrape), and "stop fast-polling this name" is what the operator
 *   meant either way. Storage unpins touch only monitoredStorage.
 * - Services facet: each field names its own array. Rule 206 is applied the
 *   way PUT /assets/:id applies it — un-monitoring a unit un-maps it, and a
 *   unit newly mapped but not monitored is reported in unmonitoredMapped.
 * - capField: any final array over MASS_PIN_ARRAY_CAP marks the whole asset
 *   for skipping — no partial field writes, so the asset's arrays stay
 *   mutually consistent.
 */
export function computeFinalPinArrays(
  current: CurrentPinArrays,
  pins: Array<{ name: string; field: PinField }>,
  unpins: Array<{ name: string; field: PinField }>,
): FinalPinArrays {
  const before: FinalPinArrays["data"] = {
    monitoredInterfaces: current.monitoredInterfaces,
    monitoredStorage: current.monitoredStorage,
    monitoredIpsecTunnels: current.monitoredIpsecTunnels,
    monitoredServices: current.monitoredServices ?? [],
    mappedServices: current.mappedServices ?? [],
    monitoredProcesses: current.monitoredProcesses ?? [],
    mappedProcesses: current.mappedProcesses ?? [],
  };
  const ifaces = new Set(before.monitoredInterfaces);
  const storage = new Set(before.monitoredStorage);
  const tunnels = new Set(before.monitoredIpsecTunnels);
  const svc: Record<ServicePinColumn, Set<string>> = {
    monitoredServices: new Set(before.monitoredServices),
    mappedServices: new Set(before.mappedServices),
    monitoredProcesses: new Set(before.monitoredProcesses),
    mappedProcesses: new Set(before.mappedProcesses),
  };
  let added = 0;
  let removed = 0;

  const setFor = (field: PinField): Set<string> => {
    if (isServicePinField(field)) return svc[SERVICE_FIELD_COLUMN[field]];
    return field === "storage" ? storage : field === "ipsecTunnels" ? tunnels : ifaces;
  };

  // Unpins first so a contradictory pin+unpin of the same name nets to the
  // pin (explicit intent to have it pinned wins over the removal half).
  for (const u of unpins) {
    if (u.field === "interfaces" || u.field === "ipsecTunnels") {
      const a = ifaces.delete(u.name);
      const b = tunnels.delete(u.name);
      if (a || b) removed += 1;
    } else if (setFor(u.field).delete(u.name)) {
      removed += 1;
    }
  }
  for (const p of pins) {
    const set = setFor(p.field);
    if (!set.has(p.name)) {
      set.add(p.name);
      added += 1;
    }
  }

  // Rule 206 — judged against what this write changes, through the same
  // helper PUT /assets/:id uses.
  const r206 = resolveServiceMapPins(
    { monitoredServices: before.monitoredServices, mappedServices: before.mappedServices },
    { monitoredServices: [...svc.monitoredServices], mappedServices: [...svc.mappedServices] },
  );
  if (r206.mappedServices) {
    const kept = new Set(r206.mappedServices);
    for (const u of [...svc.mappedServices]) {
      if (!kept.has(u)) { svc.mappedServices.delete(u); removed += 1; }
    }
  }

  const data: FinalPinArrays["data"] = {
    monitoredInterfaces: Array.from(ifaces),
    monitoredStorage: Array.from(storage),
    monitoredIpsecTunnels: Array.from(tunnels),
    monitoredServices: Array.from(svc.monitoredServices),
    mappedServices: Array.from(svc.mappedServices),
    monitoredProcesses: Array.from(svc.monitoredProcesses),
    mappedProcesses: Array.from(svc.mappedProcesses),
  };

  let capField: PinField | null = null;
  const capOrder: Array<[keyof FinalPinArrays["data"], PinField]> = [
    ["monitoredInterfaces", "interfaces"], ["monitoredIpsecTunnels", "ipsecTunnels"], ["monitoredStorage", "storage"],
    ["monitoredServices", "serviceMonitor"], ["mappedServices", "serviceMap"],
    ["monitoredProcesses", "processMonitor"], ["mappedProcesses", "processMap"],
  ];
  for (const [col, field] of capOrder) {
    if (data[col].length > MASS_PIN_ARRAY_CAP) { capField = field; break; }
  }

  const writeData: FinalPinArrays["writeData"] = {};
  for (const [col] of capOrder) {
    if (!sameMembers(before[col], data[col])) writeData[col] = data[col];
  }

  const pinChanges: FinalPinArrays["pinChanges"] = [];
  const diff = (col: ServicePinColumn, kind: "service" | "process", surface: "monitor" | "map") => {
    const was = new Set(before[col]);
    const now = svc[col];
    for (const n of now) if (!was.has(n)) pinChanges.push({ kind, name: n, surface, action: "added" });
    for (const n of was) if (!now.has(n)) pinChanges.push({ kind, name: n, surface, action: "removed" });
  };
  diff("monitoredServices", "service", "monitor");
  diff("mappedServices", "service", "map");
  diff("monitoredProcesses", "process", "monitor");
  diff("mappedProcesses", "process", "map");

  const changed = added > 0 || removed > 0 || Object.keys(writeData).length > 0;
  return { changed, added, removed, capField, unmonitoredMapped: r206.unmonitoredMapped, data, writeData, pinChanges };
}

// ─── DB: bulk apply ──────────────────────────────────────────────────────────

export interface MassPinResult {
  updatedAssets: number;
  pinsAdded: number;
  pinsRemoved: number;
  skipped: Array<{ assetId: string; reason: string }>;
}

/**
 * Apply staged pin/unpin deltas across many assets. Chunked
 * Promise.allSettled writes (the applyAutoMonitorForClass pattern) — per-asset
 * arrays differ so updateMany can't apply, and one failed write must not
 * block the rest. Each asset writes only the arrays that changed, so a
 * services-facet apply never rewrites (and so never races) the interface
 * arrays, and the reverse. One audit Event for the whole batch
 * (asset.updated's trackFields don't cover pin arrays, so this gets its own
 * action), plus the Application Map follow-ups for the services facet.
 */
export async function applyMassPins(changes: MassPinChanges, actor: string): Promise<MassPinResult> {
  const totalDeltas = changes.pin.length + changes.unpin.length;
  if (totalDeltas === 0) throw new AppError(400, "No pin changes supplied");
  if (totalDeltas > MASS_PIN_MAX_DELTAS) {
    throw new AppError(400, `Too many pin changes (${totalDeltas} > ${MASS_PIN_MAX_DELTAS})`);
  }

  const byAsset = new Map<string, { pins: PinDelta[]; unpins: PinDelta[] }>();
  const bucket = (assetId: string) => {
    let b = byAsset.get(assetId);
    if (!b) { b = { pins: [], unpins: [] }; byAsset.set(assetId, b); }
    return b;
  };
  for (const p of changes.pin) bucket(p.assetId).pins.push(p);
  for (const u of changes.unpin) bucket(u.assetId).unpins.push(u);

  if (byAsset.size > MASS_PIN_MAX_ASSETS) {
    throw new AppError(400, `Too many assets in one apply (${byAsset.size} > ${MASS_PIN_MAX_ASSETS})`);
  }

  const touchesServices = [...changes.pin, ...changes.unpin].some((d) => isServicePinField(d.field));
  const assetIds = Array.from(byAsset.keys());
  const assets = await prisma.asset.findMany({
    where: { id: { in: assetIds } },
    select: {
      id: true, hostname: true, ipAddress: true,
      monitoredInterfaces: true, monitoredStorage: true, monitoredIpsecTunnels: true,
      ...(touchesServices ? { monitoredServices: true, mappedServices: true, monitoredProcesses: true, mappedProcesses: true } : {}),
    },
  });
  const foundIds = new Set(assets.map((a) => a.id));

  const skipped: MassPinResult["skipped"] = [];
  for (const id of assetIds) {
    if (!foundIds.has(id)) skipped.push({ assetId: id, reason: "Asset not found" });
  }

  interface PendingUpdate {
    assetId: string;
    added: number;
    removed: number;
    writeData: FinalPinArrays["writeData"];
    pinChanges: OperatorPinChange[];
  }
  const pending: PendingUpdate[] = [];
  for (const a of assets) {
    const b = byAsset.get(a.id)!;
    const result = computeFinalPinArrays(a, b.pins, b.unpins);
    if (result.capField !== null) {
      skipped.push({
        assetId: a.id,
        reason: `Pin cap exceeded (${MASS_PIN_ARRAY_CAP} max for ${result.capField})`,
      });
      continue;
    }
    if (result.unmonitoredMapped.length > 0) {
      skipped.push({
        assetId: a.id,
        reason: `Monitor a service before mapping it (rule 206): ${result.unmonitoredMapped.join(", ")}`,
      });
      continue;
    }
    if (!result.changed) continue;
    pending.push({
      assetId: a.id,
      added: result.added,
      removed: result.removed,
      writeData: result.writeData,
      pinChanges: result.pinChanges.map((c) => ({ ...c, assetId: a.id })),
    });
  }

  const BATCH_SIZE = 50;
  let updatedAssets = 0;
  let pinsAdded = 0;
  let pinsRemoved = 0;
  const landed: PendingUpdate[] = [];
  for (const chunk of chunkArray(pending, BATCH_SIZE)) {
    const results = await Promise.allSettled(
      chunk.map((p) => prisma.asset.update({ where: { id: p.assetId }, data: p.writeData })),
    );
    for (let k = 0; k < results.length; k++) {
      const r = results[k];
      const p = chunk[k];
      if (!r || !p) continue;
      if (r.status === "fulfilled") {
        updatedAssets += 1;
        pinsAdded += p.added;
        pinsRemoved += p.removed;
        landed.push(p);
      } else {
        const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
        skipped.push({ assetId: p.assetId, reason: msg });
      }
    }
  }

  const pinChanges = landed.flatMap((p) => p.pinChanges);
  if (pinChanges.length > 0) await runServicePinFollowUps(pinChanges, actor);

  await logEvent({
    action: "asset.pins.bulk_updated",
    resourceType: "asset",
    actor,
    message:
      `Mass pinning: +${pinsAdded} pin(s) / -${pinsRemoved} unpin(s) across ${updatedAssets} asset(s)` +
      (skipped.length ? `; ${skipped.length} skipped` : ""),
    details: { pinsAdded, pinsRemoved, updatedAssets, skipped },
  });

  return { updatedAssets, pinsAdded, pinsRemoved, skipped };
}

/**
 * The services facet's follow-ups, run for the pins that LANDED:
 *  - an unmap deletes the asset's accumulated connection rows for that
 *    program (by processName) or unit (by unit) now — the PUT path's purge;
 *  - every flip goes to recordOperatorPinChanges, which mints, widens or trims
 *    the discovery auto rules so the reconcile job agrees with this write.
 * The purge is chunked OR deletes (one statement per 200 asset/name pairs, not
 * one per asset). Neither step can undo the pins, so a failure is logged.
 */
async function runServicePinFollowUps(pinChanges: OperatorPinChange[], actor: string): Promise<void> {
  const unmaps = pinChanges.filter((c) => c.surface === "map" && c.action === "removed");
  const byAssetKind = new Map<string, { assetId: string; kind: "service" | "process"; names: string[] }>();
  for (const c of unmaps) {
    const key = c.assetId + "\u0000" + c.kind;
    let e = byAssetKind.get(key);
    if (!e) { e = { assetId: c.assetId, kind: c.kind, names: [] }; byAssetKind.set(key, e); }
    e.names.push(c.name);
  }
  try {
    for (const chunk of chunkArray(Array.from(byAssetKind.values()), 200)) {
      await prisma.assetProcessConnection.deleteMany({
        where: {
          OR: chunk.map((e) => (e.kind === "process"
            ? { assetId: e.assetId, processName: { in: e.names } }
            : { assetId: e.assetId, unit: { in: e.names } })),
        },
      });
    }
  } catch (err) {
    logger.warn({ err }, "mass pinning: could not remove the connection rows of unmapped items");
  }

  try {
    const outcome = await recordOperatorPinChanges(pinChanges);
    if (outcome && outcome.changed) {
      const bits: string[] = [];
      if (outcome.createdRules.length) bits.push(`created ${outcome.createdRules.join(", ")}`);
      if (outcome.updatedRules.length) bits.push(`widened ${outcome.updatedRules.join(", ")}`);
      if (outcome.trimmedRules.length) bits.push(`trimmed ${outcome.trimmedRules.join(", ")}`);
      if (outcome.prunedRules.length) bits.push(`deleted ${outcome.prunedRules.join(", ")}`);
      await logEvent({
        action: "application_map.autorule.synced",
        resourceType: "application_map",
        resourceId: "discovery",
        actor,
        message: `Discovery auto-rules updated from mass pinning: ${bits.join("; ")}`,
        details: { changes: pinChanges.length, outcome } as Record<string, unknown>,
      });
    }
  } catch (err) {
    logger.warn({ err }, "mass pinning: discovery auto-rule bookkeeping failed");
  }
}
