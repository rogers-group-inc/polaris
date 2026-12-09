/**
 * src/services/deviceGateNetworkService.ts — Auto-Registration's "Discovered
 * networks" scope (business rule 212(d)): the networks in IP management, all of
 * them or those a "Which networks?" filter selects, read when a browser signs in.
 *
 * Reads the Subnet registry (cidr + name, deprecated networks left out) and
 * caches one address matcher per filter for DISCOVERED_CACHE_MS, so a network
 * added in IP management counts within a minute and an unregistered browser's
 * repeated requests do not each read the registry. The tab's live count comes
 * from `previewDiscoveredNetworks`, which returns at most PREVIEW_LIST_MAX rows:
 * the Settings payload never carries the whole network list.
 */

import { prisma } from "../db.js";
import { NETWORK_FILTER_FIELD_OPS, type ScopeConditionGroup } from "./notificationTypes/scopeConditions.js";
import { scopeConditionMeta } from "./notificationTypes/builderVocabulary.js";
import { buildAddressMatcher, selectNetworks, type FilterNetwork } from "../utils/networkFilter.js";

const DISCOVERED_CACHE_MS = 60_000;
const PREVIEW_LIST_MAX = 200;

let registry: { at: number; nets: FilterNetwork[] } | null = null;
const matchers = new Map<string, { at: number; match: (ip: string | undefined) => boolean }>();

/** The non-deprecated networks in IP management (cidr + name), cached a minute. */
async function discoveredNetworks(now = Date.now()): Promise<FilterNetwork[]> {
  if (registry && now - registry.at < DISCOVERED_CACHE_MS) return registry.nets;
  const nets = await prisma.subnet.findMany({
    where: { status: { not: "deprecated" } },
    select: { cidr: true, name: true },
    orderBy: { cidr: "asc" },
  });
  registry = { at: now, nets };
  return nets;
}

/** Is `ip` inside a discovered network the filter selects (null = any)? */
export async function ipInDiscoveredNetworks(ip: string | undefined, filter: ScopeConditionGroup | null): Promise<boolean> {
  if (!ip) return false;
  const now = Date.now();
  const key = filter ? JSON.stringify(filter) : "*";
  let hit = matchers.get(key);
  if (!hit || now - hit.at >= DISCOVERED_CACHE_MS) {
    const nets = selectNetworks(await discoveredNetworks(now), filter);
    hit = { at: now, match: buildAddressMatcher(nets.map((n) => n.cidr)) };
    // One filter is live at a time; a handful of keys covers a settings change.
    if (matchers.size >= 8) matchers.clear();
    matchers.set(key, hit);
  }
  return hit.match(ip);
}

export interface DiscoveredPreview {
  /** Networks the filter selects. */
  count: number;
  /** Networks in IP management (deprecated left out). */
  total: number;
  /** The first PREVIEW_LIST_MAX selected networks. */
  matched: FilterNetwork[];
  /** Is `ip` (the administrator's own address) inside the selection? null without one. */
  ipInside: boolean | null;
}

/**
 * What the filter selects right now: the tab's live count and list (first
 * PREVIEW_LIST_MAX), or with `all` every selected network (the reported-changes check).
 */
export async function previewDiscoveredNetworks(
  filter: ScopeConditionGroup | null,
  opts: { all?: boolean; ip?: string } = {},
): Promise<DiscoveredPreview> {
  const nets = await discoveredNetworks();
  const selected = selectNetworks(nets, filter);
  return {
    count: selected.length,
    total: nets.length,
    matched: opts.all ? selected : selected.slice(0, PREVIEW_LIST_MAX),
    ipInside: opts.ip ? buildAddressMatcher(selected.map((n) => n.cidr))(opts.ip) : null,
  };
}

/**
 * The builder catalog for "Which networks?": the automations' subnet
 * operators on one field, Network, worded for networks rather than devices.
 */
export function networkFilterMeta() {
  const base = scopeConditionMeta(NETWORK_FILTER_FIELD_OPS);
  return {
    ...base,
    operatorLabels: { ...base.operatorLabels, inSubnetNamed: "is in network named", notInSubnetNamed: "is not in network named" },
    valuePlaceholders: { subnetName: "network name, * and ? wildcards (e.g. Plant-*)" },
  };
}

/** Tests only. */
export function resetDiscoveredNetworksForTests(): void {
  registry = null;
  matchers.clear();
}
