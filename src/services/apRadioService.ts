/**
 * src/services/apRadioService.ts — FortiAP radio + broadcast-SSID inventory.
 *
 * The two levels ABOVE a wireless station: which radios an AP has (channel,
 * width, power, PHY) and which SSIDs each one broadcasts. Together with
 * AssetWirelessStation they render the Stations tab as a radio → SSID →
 * station tree, and AssetApVap is the inventory behind the "Broadcast SSID"
 * device-filter condition field.
 *
 * TWO SOURCES, one row per radio. The controller's
 * /api/v2/monitor/wifi/managed_ap `radio[]` array (source "fortios") reaches
 * every managed AP — including the many with SNMP disabled, which is why it
 * is the primary — and carries the SSIDs, the BSSIDs and a power PERCENTAGE.
 * The AP's own FORTINET-FORTIAP-MIB fapRadioTable (source "snmp") carries the
 * configured and maximum tx power the controller never publishes — as bare
 * integers the module states no unit for, which is why those columns are
 * named for what they are rather than for a unit nobody has confirmed.
 *
 * So the write MERGES per column rather than replacing the row: a null from a
 * source that does not collect a column never erases what the other source
 * established. The cost of that choice, stated plainly: a column cannot be
 * cleared back to null by a scrape — a stored tx-power ceiling survives until
 * some source reports a different one. That is the right trade for inventory
 * two sources describe from different angles, and the wrong one for a
 * reading, which is why nothing fluctuating (channel utilization, noise
 * floor) is stored here at all. Channel utilization has its own time-series,
 * AssetApRadioSample (business rule 204); getApRadioInventory attaches each
 * radio's latest reading from it.
 *
 * Radio IDENTITY is not merged. Both sources enumerate every radio, so a
 * radioIndex absent from a scrape is a radio that is genuinely gone and its
 * row (and its VAPs) are deleted. VAPs follow the codebase's usual
 * undefined-vs-empty contract one level down: a radio whose sample carries no
 * `vaps` field was not asked about its SSIDs and keeps the ones it has, while
 * an empty array means it was asked and is broadcasting nothing.
 *
 * VAP identity is where the two sources needed reconciling. The table keys on
 * `vapName`, but the sources do not agree on one: FortiOS publishes the VAP
 * OBJECT's name, the MIB publishes only the SSID. Keying on the name alone
 * would have each source insert its own row and delete the other's on every
 * pass — churn on a tree an operator is reading, with `firstSeen` reset each
 * time. They do agree on the BSSID, so that is matched FIRST and the name is
 * treated as an attribute of the matched row: the controller's name wins when
 * they differ (it is the operator's own), unless another VAP on that radio
 * already holds it.
 */

import { prisma } from "../db.js";
import type { ApRadioSample } from "../utils/fortiapMonitorRow.js";

export type ApInventorySource = "fortios" | "snmp";

/** One SSID as the API returns it. */
interface ApVapView {
  vapName: string;
  ssid: string | null;
  bssid: string | null;
  vlanId: number | null;
  clientCount: number | null;
  source: string;
  lastSeen: Date;
}

/** One radio with the SSIDs it broadcasts — the shape the API returns. */
export interface ApRadioWithVaps {
  radioIndex: number;
  radioType: string | null;
  band: string | null;
  mode: string | null;
  channel: number | null;
  bandwidthMhz: number | null;
  txPowerPct: number | null;
  txPowerOper: number | null;
  txPowerConfig: number | null;
  txPowerMax: number | null;
  txPowerMode: string | null;
  baseBssid: string | null;
  clientCount: number | null;
  countryCode: string | null;
  source: string;
  lastSeen: Date;
  /** Business rule 204: the radio's latest channel-utilization reading (0-100)
   *  and when it was taken — null when none arrived inside
   *  CHANNEL_UTIL_FRESH_MS (the AP's CPU & memory are not polled through the
   *  controller, the firmware publishes no figure, or polling stopped). */
  channelUtilPct: number | null;
  channelUtilAt: Date | null;
  vaps: ApVapView[];
}

/** How old a channel-utilization reading may be and still be shown as the
 *  radio's current figure. An hour covers the slowest CPU & memory cadence an
 *  operator is likely to set; past it the column reads "—" rather than
 *  presenting a stale number as what the radio is doing now. */
export const CHANNEL_UTIL_FRESH_MS = 60 * 60 * 1000;

/** The mergeable (nullable) columns of a radio row. */
const RADIO_MERGE_FIELDS = [
  "radioType", "band", "mode", "channel", "bandwidthMhz",
  "txPowerPct", "txPowerOper", "txPowerConfig", "txPowerMax", "txPowerMode",
  "baseBssid", "clientCount", "countryCode",
] as const;

/** The mergeable (nullable) columns of a VAP row. */
const VAP_MERGE_FIELDS = ["ssid", "bssid", "vlanId", "clientCount"] as const;

/** Radio addresses: matched case-blind, so they compare case-blind too — the
 *  stored spelling is kept when only the case differs (otherwise a source that
 *  reports lowercase rewrites the column on every pass). */
const CASE_BLIND_FIELDS = new Set<string>(["bssid", "baseBssid"]);

/**
 * Merge an incoming sample over a stored row: any non-null incoming value
 * wins, a null leaves the stored value in place. Returns only the columns
 * that actually change, so a steady-state scrape issues an UPDATE carrying
 * nothing but `lastSeen`.
 */
function mergeFields(
  incoming: Record<string, unknown>,
  stored: Record<string, unknown> | undefined,
  fields: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = incoming[f];
    if (v === null || v === undefined) continue;
    if (stored && stored[f] === v) continue;
    if (stored && CASE_BLIND_FIELDS.has(f) && typeof v === "string" && typeof stored[f] === "string"
      && (stored[f] as string).toUpperCase() === v.toUpperCase()) continue;
    out[f] = v;
  }
  return out;
}

/** Business key for a VAP within one asset. */
function vapKey(radioIndex: number, vapName: string): string {
  return `${radioIndex} ${vapName}`;
}

/** Key for matching a VAP across sources by the radio address it beacons. */
function vapBssidKey(radioIndex: number, bssid: string): string {
  return `${radioIndex} ${bssid.toUpperCase()}`;
}

/**
 * Persist one AP's radio inventory. An `undefined` radio list is not a valid
 * input — callers skip the call entirely when the source said nothing, exactly
 * as the system-info persist layer does for LLDP and stations.
 */
export async function persistApRadioInventory(
  assetId: string,
  radios: ApRadioSample[],
  source: ApInventorySource,
  now: Date = new Date(),
): Promise<{ radios: number; vaps: number; removedRadios: number }> {
  const [storedRadios, storedVaps] = await Promise.all([
    prisma.assetApRadio.findMany({ where: { assetId } }),
    prisma.assetApVap.findMany({ where: { assetId } }),
  ]);
  const storedRadioByIndex = new Map(storedRadios.map((r) => [r.radioIndex, r]));
  const storedVapByKey = new Map(storedVaps.map((v) => [vapKey(v.radioIndex, v.vapName), v]));
  // The BSSID index is what lets the two sources describe the same VAP without
  // each creating its own row. They do not agree on a NAME: FortiOS publishes
  // the VAP object's name ("corp-2g"), the MIB publishes only the SSID
  // ("CORP") — so keying on the name alone would have every SNMP scrape insert
  // an SSID-named row and delete the controller's, and every discovery run do
  // the reverse. They DO agree on the BSSID, which is the radio address that
  // VAP beacons, so that is the cross-source identity.
  const storedVapByBssid = new Map<string, (typeof storedVaps)[number]>();
  for (const v of storedVaps) {
    if (v.bssid) storedVapByBssid.set(vapBssidKey(v.radioIndex, v.bssid), v);
  }
  // Names already taken on each radio, so a rename can never collide with the
  // (assetId, radioIndex, vapName) unique constraint.
  const namesPerRadio = new Map<number, Set<string>>();
  for (const v of storedVaps) {
    const set = namesPerRadio.get(v.radioIndex) ?? new Set<string>();
    set.add(v.vapName);
    namesPerRadio.set(v.radioIndex, set);
  }

  const seenRadios = new Set<number>();
  const seenVaps = new Set<string>();
  const claimedVapIds = new Set<string>();
  const writes: any[] = [];
  let vapCount = 0;

  for (const radio of radios) {
    seenRadios.add(radio.radioIndex);
    const stored = storedRadioByIndex.get(radio.radioIndex);
    const merged = mergeFields(radio as unknown as Record<string, unknown>, stored ?? undefined, RADIO_MERGE_FIELDS);
    // A band guessed from a channel 6 GHz shares never replaces one already
    // stored: on a Wi-Fi 6E/7 radio the controller named it from the type.
    if (radio.bandGuessed && stored?.band) delete merged.band;
    if (stored) {
      writes.push(prisma.assetApRadio.update({
        where: { id: stored.id },
        data: { ...merged, source, lastSeen: now },
      }));
    } else {
      writes.push(prisma.assetApRadio.create({
        data: { assetId, radioIndex: radio.radioIndex, ...merged, source, firstSeen: now, lastSeen: now },
      }));
    }

    // A radio that reported no VAP list keeps the SSIDs it already has — the
    // source was not asked, which is not the same as "broadcasting nothing".
    if (radio.vaps === undefined) {
      for (const v of storedVaps) {
        if (v.radioIndex === radio.radioIndex) seenVaps.add(vapKey(v.radioIndex, v.vapName));
      }
      continue;
    }
    for (const vap of radio.vaps) {
      // BSSID first (the cross-source identity), then the name — but never a
      // stored row an earlier VAP of this scrape already claimed (until
      // 2026-11-14 the name fallback could re-claim one, merging two VAPs into
      // one row and losing the other).
      const unclaimed = <T extends { id: string }>(v: T | undefined) => (v && !claimedVapIds.has(v.id) ? v : undefined);
      const storedVap = unclaimed(vap.bssid ? storedVapByBssid.get(vapBssidKey(radio.radioIndex, vap.bssid)) : undefined)
        ?? unclaimed(storedVapByKey.get(vapKey(radio.radioIndex, vap.vapName)));
      if (storedVap) claimedVapIds.add(storedVap.id);
      // Book the row under the name it is STORED as — the delete pass below
      // walks stored rows, so a row matched by BSSID under a different name
      // has to be marked seen under that name or it would be deleted as stale.
      const key = storedVap
        ? vapKey(storedVap.radioIndex, storedVap.vapName)
        : vapKey(radio.radioIndex, vap.vapName);
      seenVaps.add(key);
      vapCount++;
      const mergedVap = mergeFields(vap as unknown as Record<string, unknown>, storedVap ?? undefined, VAP_MERGE_FIELDS);
      if (storedVap) {
        // The controller's name wins when the two sources disagree: it is the
        // operator's own object name, while the MIB only ever offers the SSID.
        // Refused when another VAP on the radio already holds that name — the
        // unique constraint is (assetId, radioIndex, vapName), and a duplicate
        // name is a worse outcome than a stale one.
        const taken = namesPerRadio.get(radio.radioIndex);
        const canRename = source === "fortios"
          && storedVap.vapName !== vap.vapName
          && !(taken?.has(vap.vapName));
        if (canRename) {
          taken?.delete(storedVap.vapName);
          taken?.add(vap.vapName);
        }
        writes.push(prisma.assetApVap.update({
          where: { id: storedVap.id },
          data: { ...mergedVap, ...(canRename ? { vapName: vap.vapName } : {}), source, lastSeen: now },
        }));
      } else {
        const taken = namesPerRadio.get(radio.radioIndex) ?? new Set<string>();
        // The name is still held by a row another VAP claimed (and could not
        // rename away from): a create would break the unique constraint and
        // fail the whole write, so this VAP waits for the next scrape.
        if (taken.has(vap.vapName)) { vapCount--; continue; }
        taken.add(vap.vapName);
        namesPerRadio.set(radio.radioIndex, taken);
        writes.push(prisma.assetApVap.create({
          data: {
            assetId,
            radioIndex: radio.radioIndex,
            vapName: vap.vapName,
            ...mergedVap,
            source,
            firstSeen: now,
            lastSeen: now,
          },
        }));
      }
    }
  }

  // A radio the scrape did not mention is gone — and so are its SSIDs, which
  // hang off (assetId, radioIndex) with no FK of their own to cascade from.
  const removedRadioIds = storedRadios.filter((r) => !seenRadios.has(r.radioIndex)).map((r) => r.id);
  const removedVapIds = storedVaps
    .filter((v) => !seenVaps.has(vapKey(v.radioIndex, v.vapName)))
    .map((v) => v.id);
  if (removedRadioIds.length > 0) {
    writes.push(prisma.assetApRadio.deleteMany({ where: { id: { in: removedRadioIds } } }));
  }
  if (removedVapIds.length > 0) {
    writes.push(prisma.assetApVap.deleteMany({ where: { id: { in: removedVapIds } } }));
  }

  // One transaction per AP: a handful of statements (a FortiAP carries two or
  // three radios), and the tree must never be read half-replaced.
  if (writes.length > 0) await prisma.$transaction(writes);
  return { radios: radios.length, vaps: vapCount, removedRadios: removedRadioIds.length };
}

/** The current-state fields the radio graphs title themselves with. */
export interface ApRadioSummary {
  radioIndex: number;
  band: string | null;
  channel: number | null;
  bandwidthMhz: number | null;
  mode: string | null;
  clientCount: number | null;
}

/**
 * One radio's current inventory row (AssetApRadio), for the radio graphs'
 * header — null when the AP has no such radio (never inventoried, or gone
 * since: its samples still chart until retention ages them out).
 */
export async function getApRadioSummary(assetId: string, radioIndex: number): Promise<ApRadioSummary | null> {
  return prisma.assetApRadio.findUnique({
    where: { assetId_radioIndex: { assetId, radioIndex } },
    select: { radioIndex: true, band: true, channel: true, bandwidthMhz: true, mode: true, clientCount: true },
  });
}

/**
 * One AP's radios with their SSIDs nested, ordered the way the tree renders:
 * radio index, then SSID. Returns [] for an asset with no radio inventory —
 * every non-AP asset, and any AP a discovery cycle has not reached yet.
 */
export async function getApRadioInventory(assetId: string): Promise<ApRadioWithVaps[]> {
  const [radios, vaps, utilRows] = await Promise.all([
    prisma.assetApRadio.findMany({ where: { assetId }, orderBy: { radioIndex: "asc" } }),
    prisma.assetApVap.findMany({
      where: { assetId },
      orderBy: [{ radioIndex: "asc" }, { ssid: "asc" }, { vapName: "asc" }],
    }),
    // Newest first, bounded: an AP has two to four radios, so the first few
    // dozen rows of the last hour always hold each radio's newest reading.
    prisma.assetApRadioSample.findMany({
      where: { assetId, timestamp: { gte: new Date(Date.now() - CHANNEL_UTIL_FRESH_MS) }, channelUtilPct: { not: null } },
      orderBy: { timestamp: "desc" },
      take: 64,
      select: { radioIndex: true, channelUtilPct: true, timestamp: true },
    }),
  ]);
  if (radios.length === 0) return [];
  const latestUtil = new Map<number, { pct: number; at: Date }>();
  for (const u of utilRows) {
    if (!latestUtil.has(u.radioIndex) && u.channelUtilPct != null) {
      latestUtil.set(u.radioIndex, { pct: u.channelUtilPct, at: u.timestamp });
    }
  }
  const byRadio = new Map<number, ApVapView[]>();
  for (const v of vaps) {
    const list = byRadio.get(v.radioIndex) ?? [];
    list.push({
      vapName: v.vapName,
      ssid: v.ssid,
      bssid: v.bssid,
      vlanId: v.vlanId,
      clientCount: v.clientCount,
      source: v.source,
      lastSeen: v.lastSeen,
    });
    byRadio.set(v.radioIndex, list);
  }
  return radios.map((r) => ({
    radioIndex: r.radioIndex,
    radioType: r.radioType,
    band: r.band,
    mode: r.mode,
    channel: r.channel,
    bandwidthMhz: r.bandwidthMhz,
    txPowerPct: r.txPowerPct,
    txPowerOper: r.txPowerOper,
    txPowerConfig: r.txPowerConfig,
    txPowerMax: r.txPowerMax,
    txPowerMode: r.txPowerMode,
    baseBssid: r.baseBssid,
    clientCount: r.clientCount,
    countryCode: r.countryCode,
    source: r.source,
    lastSeen: r.lastSeen,
    channelUtilPct: latestUtil.get(r.radioIndex)?.pct ?? null,
    channelUtilAt: latestUtil.get(r.radioIndex)?.at ?? null,
    vaps: byRadio.get(r.radioIndex) ?? [],
  }));
}
