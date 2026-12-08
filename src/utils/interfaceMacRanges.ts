/**
 * src/utils/interfaceMacRanges.ts
 *
 * Business rule 213: a MAC inside the contiguous run of interface MACs a
 * device reports about ITSELF (the interface-scrape fold's range rows —
 * `AssetMacAddress` with `source = "monitor-interface"` and `macEnd` set) is
 * that device's own port. When the device's gate sees the port as a DHCP
 * client or in its detected-device inventory, the sighting is the device
 * talking to its gate, not a new endpoint.
 *
 * Exact single-MAC rows are already identity in the discovery `AssetIndex`
 * (its `byMac` map); a range row used to be indexed only under its first MAC,
 * so every other port of the run matched nothing and Phase 7 minted an
 * endpoint "ghost" for it. This module is the range half of that lookup:
 * a sorted list searched by binary search — never expanded, so a fleet of
 * 2000 switches costs one entry per range, not one per port.
 *
 * Shared virtual-router MACs (VRRP, HSRP, GLBP) and multicast MACs are never
 * identity: an HA pair both answer for the same virtual MAC, so it names
 * neither of them. A MAC two different assets' ranges both contain resolves
 * to no one.
 */

import { INTERFACE_MAC_SOURCE, macToInt } from "./macAddresses.js";
import { normalizeMacOrNull } from "./mac.js";

/**
 * Ranges longer than this are not indexed. A real port run is tens to a few
 * hundred MACs (a chassis switch); a run of thousands is a reporting artefact,
 * and a lookup scans back at most this far from the binary-search point.
 */
export const MAX_INDEXED_RANGE_LEN = 4096;

/**
 * True for a MAC that several devices may answer for at once, or that names
 * a group rather than a card — never evidence of which device a sighting is:
 * multicast / broadcast (I/G bit), VRRP (00:00:5E:00:01:xx IPv4,
 * 00:00:5E:00:02:xx IPv6), HSRP v1 (00:00:0C:07:AC:xx), HSRP v2
 * (00:00:0C:9F:Fx:xx) and GLBP (00:07:B4:00:xx:xx).
 */
export function isSharedVirtualMac(mac: string | null | undefined): boolean {
  const norm = normalizeMacOrNull(mac);
  if (!norm) return false;
  const hex = norm.replace(/:/g, "");
  if ((parseInt(hex.slice(0, 2), 16) & 0x01) === 0x01) return true;
  if (hex.startsWith("00005E0001") || hex.startsWith("00005E0002")) return true;
  if (hex.startsWith("00000C07AC")) return true;
  if (hex.startsWith("00000C9FF")) return true;
  if (hex.startsWith("0007B400")) return true;
  return false;
}

/** One interface range row as the discovery asset rows carry it. */
interface MacEntryLike {
  mac?: string | null;
  macEnd?: string | null;
  source?: string | null;
}

/**
 * The interface-fold range rows of an asset's MAC list, as integer bounds.
 * Single-MAC rows (no `macEnd`) are left out — they are already exact
 * identity — and so are other sources and over-long ranges.
 */
export function interfaceRangesOf(entries: readonly MacEntryLike[] | null | undefined): Array<{ start: number; end: number }> {
  if (!Array.isArray(entries)) return [];
  const out: Array<{ start: number; end: number }> = [];
  for (const e of entries) {
    if (!e || e.source !== INTERFACE_MAC_SOURCE || !e.macEnd) continue;
    const s = normalizeMacOrNull(e.mac);
    const t = normalizeMacOrNull(e.macEnd);
    if (!s || !t) continue;
    const start = macToInt(s);
    const end = macToInt(t);
    if (end <= start || end - start + 1 > MAX_INDEXED_RANGE_LEN) continue;
    out.push({ start, end });
  }
  return out;
}

/**
 * The asset whose interface range contains a MAC. Keyed by asset id; `set`
 * replaces that asset's ranges (so the discovery index's reindex-by-add is
 * safe), `remove` drops them. The sorted list is rebuilt lazily on the first
 * lookup after a change.
 */
export class InterfaceMacRangeIndex<T> {
  private byKey = new Map<string, { asset: T; ranges: Array<{ start: number; end: number }> }>();
  private sorted: Array<{ start: number; end: number; key: string }> | null = null;

  set(key: string, asset: T, ranges: Array<{ start: number; end: number }>): void {
    const had = this.byKey.has(key);
    if (ranges.length === 0) {
      if (had) {
        this.byKey.delete(key);
        this.sorted = null;
      }
      return;
    }
    this.byKey.set(key, { asset, ranges });
    this.sorted = null;
  }

  remove(key: string): void {
    if (this.byKey.delete(key)) this.sorted = null;
  }

  /** The asset whose range holds `mac`; undefined when none, or when two assets' ranges do. */
  find(mac: string | null | undefined): T | undefined {
    const norm = normalizeMacOrNull(mac);
    if (!norm || isSharedVirtualMac(norm)) return undefined;
    if (this.byKey.size === 0) return undefined;
    const list = this.build();
    const x = macToInt(norm);
    // Upper bound: first index whose start > x.
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].start <= x) lo = mid + 1;
      else hi = mid;
    }
    let hitKey: string | null = null;
    for (let i = lo - 1; i >= 0; i--) {
      const r = list[i];
      if (x - r.start >= MAX_INDEXED_RANGE_LEN) break;
      if (r.end < x) continue;
      if (hitKey === null) hitKey = r.key;
      else if (hitKey !== r.key) return undefined;
    }
    return hitKey === null ? undefined : this.byKey.get(hitKey)?.asset;
  }

  private build(): Array<{ start: number; end: number; key: string }> {
    if (this.sorted) return this.sorted;
    const list: Array<{ start: number; end: number; key: string }> = [];
    for (const [key, { ranges }] of this.byKey) {
      for (const r of ranges) list.push({ start: r.start, end: r.end, key });
    }
    list.sort((a, b) => a.start - b.start);
    this.sorted = list;
    return list;
  }
}
