/**
 * src/services/assetGhostMergeService.ts
 *
 * Merge a duplicate "fortigate-endpoint" ghost Asset into its canonical
 * infrastructure asset (managed FortiSwitch / FortiAP / firewall).
 *
 * The ghost pattern: a managed device's management interface pulls a DHCP
 * lease from its FortiGate, so the gate's DHCP / ARP / device-inventory
 * pathway learns the MAC independently and creates a separate endpoint
 * Asset (hostname = the device serial, sourceKind = "fortigate-endpoint").
 * Once the real infrastructure asset exists, discovery's serial match
 * resolves it FIRST every cycle, so the adoption fallbacks (MAC / hostname)
 * never run against the ghost — it is permanently shielded from the inline
 * dedup and just keeps getting freshened by the lease pathway.
 *
 * Callers: the inline ghost sweep in the FortiSwitch / FortiAP discovery
 * loops (`syncDhcpSubnets` in src/services/discovery/discoveryEngine.ts).
 *
 * Distinct from `assetMergeService.mergeAssets` (the operator-driven merge)
 * on purpose: that path RE-BINDS the ghost's AssetSource rows onto the
 * survivor (its ghosts carry genuinely different discovery sources) and
 * unions tags. An endpoint ghost's sources are stale placeholders that must
 * be DELETED — re-binding would staple a fortigate-endpoint / orphaned
 * manual source onto the infrastructure asset — and its
 * "device-inventory" tags would mislabel a switch. The low-level side-table
 * transfer is shared (`transferAssetSideTables`).
 *
 * What merging does (single transaction):
 *   - transfers AssetMacAddress / AssetAssociatedIp / AssetIpHistory /
 *     AssetFortigateSighting rows ghost → canonical (delete-on-conflict
 *     for unique violations — the canonical's row wins)
 *   - deletes the ghost's AssetSource rows (placeholders by definition —
 *     eligibility requires no authoritative source; see below)
 *   - stamps the ghost's primary MAC onto the canonical when the canonical
 *     has none
 *   - carries `monitored = true` over when the ghost was monitored and the
 *     canonical isn't (endpoint ghosts are never auto-monitored, so a
 *     monitored ghost reflects an explicit operator choice); the caller's
 *     post-transaction `recomputeMonitorOverrideForAssets` run keeps the
 *     override bit faithful to that carried-over intent
 *   - deletes the ghost row. Sample hypertables carry no FK to Asset
 *     (migration 20260615000000) so the ghost's samples are left orphaned
 *     and age out via drop_chunks — never row-deleted (compressed-chunk
 *     bloat, prod incident 2026-06-08).
 */

import { prisma } from "../db.js";
import { afterAssetMerged } from "./assetRemovalService.js";
import { logger } from "../utils/logger.js";
import { logEvent } from "./eventLogService.js";
import { absorbAssetRelations, transferAssetSideTables } from "./assetMergeService.js";
import { ALL_WORKLOAD_SOURCE_KINDS } from "../utils/workloadSources.js";
import { GENERIC_API_SOURCE_KIND } from "../utils/genericApiSource.js";
import { recomputeMonitorOverrideForAssets } from "./monitorOverrideService.js";
import { macHexKeyOrNull } from "../utils/mac.js";
import { bumpLastSeen } from "../utils/assetInvariants.js";
import { isGenericAssetType } from "../utils/assetTypes.js";
import { isUsableSerial } from "../utils/serialNumber.js";
import { normalizeSerialKey } from "../utils/fortinetParentKey.js";
import { isSharedVirtualMac } from "../utils/interfaceMacRanges.js";
import { normalizeMacOrNull } from "../utils/mac.js";

/**
 * Source kinds that mark an asset as having its own authoritative identity.
 * An asset carrying ANY of these is NOT a mergeable ghost — only pure
 * endpoint placeholders (fortigate-endpoint, plus at most the empty
 * "manual" row an operator edit stamps) qualify.
 */
// The inventory kinds (Arc, vCenter, the workload / storage platforms, a
// Generic API feed) are as authoritative as a directory: each is keyed on an
// id its own system minted, and a merge that deleted one would leave the next
// sync unable to find the device (business rule 91(k)).
const AUTHORITATIVE_SOURCE_KINDS: ReadonlySet<string> = new Set([
  "entra",
  "intune",
  "ad",
  "polaris-agent",
  "fortigate-firewall",
  "fortiswitch",
  "fortiap",
  "arc",
  "arc-k8s",
  "vcenter-vm",
  "vcenter-host",
  GENERIC_API_SOURCE_KIND,
  ...ALL_WORKLOAD_SOURCE_KINDS,
]);

/**
 * Pure eligibility check over an asset's AssetSource kinds: mergeable when
 * the asset has fortigate-endpoint provenance and no authoritative source.
 */
export function isMergeableGhostSourceKinds(kinds: string[]): boolean {
  if (!kinds.includes("fortigate-endpoint")) return false;
  return !kinds.some((k) => AUTHORITATIVE_SOURCE_KINDS.has(k));
}

/** DB-backed eligibility check for a single asset id. */
export async function isMergeableEndpointGhost(assetId: string): Promise<boolean> {
  const rows = await prisma.assetSource.findMany({
    where: { assetId },
    select: { sourceKind: true },
  });
  return isMergeableGhostSourceKinds(rows.map((r) => r.sourceKind));
}

export interface GhostMergeResult {
  /** MAC stamped onto the canonical (null when it already had one / ghost had none). */
  adoptedMac: string | null;
  /** True when the ghost's monitored=true was carried onto the canonical. */
  transferredMonitored: boolean;
}

/**
 * Merge `ghostId` into `canonicalId` and delete the ghost. Caller is
 * responsible for eligibility (isMergeableEndpointGhost) — this function
 * assumes the ghost is a placeholder and its sources are disposable.
 */
export async function mergeEndpointGhostIntoAsset(
  canonicalId: string,
  ghostId: string,
): Promise<GhostMergeResult> {
  const result = await prisma.$transaction(async (tx) => {
    const canonical = await tx.asset.findUniqueOrThrow({
      where: { id: canonicalId },
      select: { macAddress: true, monitored: true },
    });
    const ghost = await tx.asset.findUniqueOrThrow({
      where: { id: ghostId },
      select: { macAddress: true, monitored: true },
    });

    // Side tables (AssetMacAddress / AssetAssociatedIp / AssetIpHistory /
    // AssetFortigateSighting) — unique per (assetId, key): re-point
    // non-conflicting rows, delete conflicting ones (the canonical wins).
    await transferAssetSideTables(tx, ghostId, canonicalId);

    // Source rows on the ghost are all placeholders superseded by the
    // canonical's authoritative sources — drop them. Cannot re-point:
    // AssetSource is uniquely keyed on (sourceKind, externalId), and any
    // conflict would mean the canonical already has a row for that source.
    await tx.assetSource.deleteMany({ where: { assetId: ghostId } });

    const canonicalUpdate: Record<string, unknown> = {};
    const adoptedMac = !canonical.macAddress && ghost.macAddress ? ghost.macAddress : null;
    if (adoptedMac) canonicalUpdate.macAddress = adoptedMac;
    const transferredMonitored = ghost.monitored === true && canonical.monitored !== true;
    if (transferredMonitored) canonicalUpdate.monitored = true;
    if (Object.keys(canonicalUpdate).length > 0) {
      await tx.asset.update({ where: { id: canonicalId }, data: canonicalUpdate });
    }

    // Delete the ghost. Relational side tables not transferred above
    // (AssetLldpNeighbor, dependency edges, conflicts, overrides) cascade;
    // sample hypertables have no FK and their orphaned rows age out via
    // drop_chunks (see header comment).
    await tx.asset.delete({ where: { id: ghostId } });

    return { adoptedMac, transferredMonitored };
  });

  // Rule 157: whatever named the ghost without a foreign key now names the
  // canonical asset (or is dropped). After the commit; best-effort.
  await afterAssetMerged(ghostId, canonicalId);

  // Keep monitorOverride faithful after carrying operator monitoring intent
  // over — same post-write hook the operator asset-write paths use.
  if (result.transferredMonitored) {
    try {
      await recomputeMonitorOverrideForAssets(prisma, [canonicalId]);
    } catch {
      // Best-effort — an override recompute failure must not undo the merge.
    }
  }

  return result;
}

// ─── Duplicate-hostname merge (the mergeDuplicateHostnameAssets job) ────────
//
// Policy + executor for the periodic duplicate-hostname sweep. The job
// (src/jobs/mergeDuplicateHostnameAssets.ts — see its header for the full
// ghost taxonomy, cascade/orphan semantics, and dry-run workflow) finds the
// lower(hostname) groups and drives logging/cadence; the canonical-pick
// policy and the merge transaction live here so they're testable and
// reachable from other surfaces.

/** Canonical-pick priority (lower wins). See the job header for rationale. */
type SourceTier = 1 | 2 | 3 | 4 | 5 | 6 | 7;

const KIND_TIER: Record<string, SourceTier> = {
  entra: 1,
  intune: 1,
  ad: 1,
  "polaris-agent": 1,
  // Inventory kinds rank with the directories (rule 91(k)); unlisted they
  // ranked with "no sources at all", so an asset holding an Arc machine and a
  // vCenter VM lost to a bare AD record. The Generic API feed never outranks
  // a first-party source (rule 100), so it sits with the endpoint tier.
  arc: 1,
  "arc-k8s": 1,
  "vcenter-vm": 1,
  "vcenter-host": 1,
  ...Object.fromEntries(ALL_WORKLOAD_SOURCE_KINDS.map((k) => [k, 1 as SourceTier])),
  [GENERIC_API_SOURCE_KIND]: 5,
  fortiswitch: 2,
  fortiap: 3,
  "fortigate-firewall": 4,
  "fortigate-endpoint": 5,
  manual: 6,
};

export interface DuplicateHostnameAssetRow {
  id: string;
  hostname: string | null;
  ipAddress: string | null;
  macAddress: string | null;
  serialNumber: string | null;
  manufacturer: string | null;
  model: string | null;
  assetType: string | null;
  os: string | null;
  osVersion: string | null;
  assignedTo: string | null;
  notes: string | null;
  learnedLocation: string | null;
  acquiredAt: Date | null;
  lastSeen: Date | null;
  lastSeenSource: string | null;
  monitored: boolean;
  updatedAt: Date;
  tags: string[];
  sources: { sourceKind: string }[];
}

function tierForAsset(sourceKinds: string[]): SourceTier {
  if (sourceKinds.length === 0) return 7;
  let best: SourceTier = 7;
  for (const k of sourceKinds) {
    const t = (KIND_TIER[k] ?? 7) as SourceTier;
    if (t < best) best = t;
  }
  return best;
}

// Shared bare-hex matching key — rejects the all-zero MAC so two unrelated
// ghosts can't group into one merge candidate on 00:00:00:00:00:00.
const normMac = macHexKeyOrNull;

/**
 * Order a group best-canonical-first: source tier, then most-recent lastSeen,
 * then most-recent updatedAt. Shared by the hostname and serial passes so the
 * two can never disagree about which row of a group should survive.
 */
function rankBySourceTier(rows: DuplicateHostnameAssetRow[]) {
  const decorated = rows.map((r) => ({
    row: r,
    tier: tierForAsset(r.sources.map((s) => s.sourceKind)),
  }));
  decorated.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const at = a.row.lastSeen?.getTime() ?? 0;
    const bt = b.row.lastSeen?.getTime() ?? 0;
    if (at !== bt) return bt - at;
    return b.row.updatedAt.getTime() - a.row.updatedAt.getTime();
  });
  return decorated;
}

export type DuplicateGroupDecision =
  | { kind: "merge"; canonical: DuplicateHostnameAssetRow; ghosts: DuplicateHostnameAssetRow[]; tiers: number[] }
  | { kind: "skip"; reason: string };

/**
 * More same-named rows than one device could plausibly leave behind (wired +
 * Wi-Fi + a directory record) means the name is a shared default — "iPhone",
 * "espressif", a vendor's fixed DHCP name — not a pile of ghosts. Business
 * rule 91(f). The same reasoning, and the same figure, as the serial pass's
 * `MAX_PLAUSIBLE_DUPLICATES`; kept separate because the two may diverge.
 */
const MAX_PLAUSIBLE_HOSTNAME_DUPLICATES = 3;

/**
 * Pick the canonical row of a duplicate-hostname group by source-kind tier
 * (ties broken by most-recent lastSeen, then updatedAt). The whole group is
 * skipped for operator review when anything it carries says these are
 * different devices (business rule 91 / 91(f)): two usable serials that
 * differ, two primary MACs that differ — at ANY tier — or more rows than one
 * device could leave behind.
 */
export function decideDuplicateHostnameGroup(rows: DuplicateHostnameAssetRow[]): DuplicateGroupDecision {
  // A shared default name groups every device that ships with it. Refused
  // before ranking: no member of such a group is anyone's ghost by name alone.
  if (rows.length > MAX_PLAUSIBLE_HOSTNAME_DUPLICATES) {
    return {
      kind: "skip",
      reason: `${rows.length} assets share this hostname — more than one device could leave behind, so it is a shared name`,
    };
  }
  const decorated = rankBySourceTier(rows);
  const canonical = decorated[0];
  const rest = decorated.slice(1);

  // Two usable serials that differ are two devices, at ANY tier — a serial is
  // identity (rule 83) and a shared hostname is not (rule 91). A FortiLink
  // fleet that names the switch-id per site has an `IDF-1` behind every gate;
  // the MAC tie-break below only protects a pair that BOTH carry a MAC, and a
  // switch whose baseMac capture had not run yet would have been absorbed
  // into another site's switch as a ghost. Placeholder serials fall through
  // `isUsableSerial` and keep the old behaviour.
  const cSerial = isUsableSerial(canonical.row.serialNumber) ? normalizeSerialKey(canonical.row.serialNumber) : "";
  for (const g of rest) {
    const gSerial = isUsableSerial(g.row.serialNumber) ? normalizeSerialKey(g.row.serialNumber) : "";
    if (cSerial && gSerial && cSerial !== gSerial) {
      return {
        kind: "skip",
        reason: `conflicting serials (${cSerial} vs ${gSerial}) — two devices sharing a hostname`,
      };
    }
  }

  // Two primary MACs that differ are two network cards, and a shared hostname
  // does not say they sit in one device (rule 91(f)). This used to apply only
  // between rows tied at the same source tier, so an Intune "iPhone" absorbed
  // every DHCP-discovered "iPhone" in the fleet, MACs and addresses and all.
  // Compared across EVERY pair, not just against the canonical: a MAC-less
  // canonical must not become the bridge that fuses two cards together.
  // The cost is accepted: a docked laptop's wired and Wi-Fi rows stay two
  // assets until something with real evidence (a directory MAC, the agent)
  // links them.
  let firstMac = "";
  for (const d of decorated) {
    const mac = normMac(d.row.macAddress);
    if (!mac) continue;
    if (!firstMac) firstMac = mac;
    else if (mac !== firstMac) {
      return {
        kind: "skip",
        reason: `conflicting MACs (${firstMac} vs ${mac}) — a shared hostname is not an identity`,
      };
    }
  }

  return {
    kind: "merge",
    canonical: canonical.row,
    ghosts: rest.map((d) => d.row),
    tiers: [canonical.tier, ...rest.map((d) => d.tier)],
  };
}

/**
 * A record's name for the serial pass's two-hosts check: the short hostname,
 * lower-cased. A hostname that IS the serial (FortiOS names a managed switch's
 * DHCP client by it) is no name at all.
 */
function serialGroupName(row: DuplicateHostnameAssetRow): string {
  const name = (row.hostname ?? "").trim().toLowerCase().split(".")[0] ?? "";
  if (!name) return "";
  if (row.serialNumber && normalizeSerialKey(name) === normalizeSerialKey(row.serialNumber)) return "";
  return name;
}

/**
 * Pick the canonical row of a duplicate-SERIAL group. Same tier ordering as
 * the hostname pass, and deliberately WITHOUT its MAC tie-safety.
 *
 * That guard exists because a shared hostname has an innocent explanation —
 * two genuinely different devices named the same — so conflicting MACs at a
 * tied tier mean "don't guess". A shared serial has no such explanation: the
 * only innocent case is that the string is not really a serial, which
 * `isUsableSerial` and the vendor-default cap filter out BEFORE a group is
 * formed. Whatever survives those is one device recorded twice, which is the
 * same conclusion business rule 83's `duplicate-serial` card reaches when it
 * offers a merge as its only action. Two MACs on one chassis is ordinary
 * (a switch's baseMac beside a DHCP-learned mgmt MAC) and must not block it.
 *
 * Callers must therefore have filtered the group through `isUsableSerial` +
 * `MAX_PLAUSIBLE_DUPLICATES` first — this function trusts the grouping.
 *
 * The one refusal (rule 83(d)): a pair that differs in BOTH hostname and
 * address. See the comment in the body.
 */
export function decideDuplicateSerialGroup(rows: DuplicateHostnameAssetRow[]): DuplicateGroupDecision {
  // Two records that disagree on BOTH name and address are two hosts that
  // report one serial, not one device recorded twice (business rule 83(d)):
  // cloned virtual appliances do exactly that. Prod 2026-12-03: three
  // NetScaler VPX VMs answered the same sysHardwareSerialNumber and this pass
  // folded an HA pair and a DR appliance into one asset. One device recorded
  // twice agrees on at least one of the two; a pair that agrees on neither is
  // left to the duplicate-serial card, where a person decides.
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i], b = rows[j];
      const an = serialGroupName(a), bn = serialGroupName(b);
      const ai = (a.ipAddress ?? "").trim(), bi = (b.ipAddress ?? "").trim();
      if (an && bn && an !== bn && ai && bi && ai !== bi) {
        return {
          kind: "skip",
          reason: `different names and addresses (${an} at ${ai}, ${bn} at ${bi}) — two hosts reporting one serial`,
        };
      }
    }
  }
  const decorated = rankBySourceTier(rows);
  return {
    kind: "merge",
    canonical: decorated[0].row,
    ghosts: decorated.slice(1).map((d) => d.row),
    tiers: decorated.map((d) => d.tier),
  };
}

/** The two sides of a serial-hostname pair, as the job hydrates them. */
export interface SerialHostnamePairRow {
  id: string;
  hostname: string | null;
  serialNumber: string | null;
  sources: { sourceKind: string }[];
}

export type SerialHostnameDecision =
  | { kind: "merge"; canonical: SerialHostnamePairRow }
  | { kind: "skip"; reason: string };

/**
 * Should `ghost` — an asset whose HOSTNAME is a serial — be absorbed into the
 * asset that carries that string as its discovered SERIAL?
 *
 * The case (prod 2026-10-28, GAINESBOROPLANT-148F-1): a managed FortiSwitch's
 * mgmt port takes a DHCP lease from its gate, FortiOS reports the client with
 * the switch SERIAL as its hostname, and Phase 7 mints a "fortigate-endpoint"
 * asset under that name before the switch's own record has a MAC. The inline
 * Phase 3b sweep absorbs it only on a later run that re-processes the switch;
 * nothing periodic did, so the pair could sit side by side for days.
 *
 * A hostname that is exactly another asset's real serial names that device:
 * FortiOS reports the serial, the operator did not type it. Merges only a pure
 * endpoint placeholder (`isMergeableGhostSourceKinds`) into a canonical that
 * is NOT one itself, and refuses when the name is not a usable serial
 * (rule 84), when the ghost carries a different usable serial of its own, or
 * when more than one asset claims the serial (the serial pass's business).
 */
export function decideSerialHostnameGhost(
  ghost: SerialHostnamePairRow,
  candidates: SerialHostnamePairRow[],
): SerialHostnameDecision {
  const ghostKinds = ghost.sources.map((s) => s.sourceKind);
  if (!isMergeableGhostSourceKinds(ghostKinds)) {
    return { kind: "skip", reason: "not an endpoint placeholder" };
  }
  if (!isUsableSerial(ghost.hostname)) {
    return { kind: "skip", reason: "hostname is not a usable serial" };
  }
  const key = normalizeSerialKey(ghost.hostname);
  if (isUsableSerial(ghost.serialNumber) && normalizeSerialKey(ghost.serialNumber) !== key) {
    return { kind: "skip", reason: `ghost carries its own serial ${normalizeSerialKey(ghost.serialNumber)}` };
  }
  const matches = candidates.filter((c) =>
    c.id !== ghost.id
    && isUsableSerial(c.serialNumber)
    && normalizeSerialKey(c.serialNumber) === key
    && !isMergeableGhostSourceKinds(c.sources.map((s) => s.sourceKind)),
  );
  if (matches.length === 0) return { kind: "skip", reason: "no discovered asset carries the serial" };
  if (matches.length > 1) return { kind: "skip", reason: `serial ${key} is on ${matches.length} assets` };
  return { kind: "merge", canonical: matches[0] };
}

export interface SerialHostnameMergeStats {
  scanned: number;
  merged: number;
  skipped: number;
}

/**
 * The serial-as-hostname pass of the mergeDuplicateHostnameAssets job: find
 * every "fortigate-endpoint" asset whose hostname equals a live asset's
 * serial, decide each pair with `decideSerialHostnameGhost`, and absorb the
 * placeholder through `mergeEndpointGhostIntoAsset` — the discovery-time
 * sweep's executor, so the two paths leave identical results.
 *
 * The SQL is a coarse prefilter (a hash join on the two normalized
 * expressions; the placeholder set is small on any fleet); the policy
 * re-checks everything with `normalizeSerialKey`. Per-pair failures are
 * logged and retried next cycle.
 */
export async function mergeSerialHostnameGhosts(opts: { dryRun?: boolean } = {}): Promise<SerialHostnameMergeStats> {
  const stats: SerialHostnameMergeStats = { scanned: 0, merged: 0, skipped: 0 };
  const pairs = await prisma.$queryRaw<{ ghostId: string; canonicalIds: string[] }[]>`
    SELECT g.id AS "ghostId", array_agg(c.id) AS "canonicalIds"
    FROM assets g
    JOIN assets c
      ON upper(btrim(c."serialNumber")) = upper(btrim(g.hostname))
     AND c.id <> g.id
    WHERE g.hostname IS NOT NULL
      AND g."hostnameOverride" IS NULL
      AND c.status::text NOT IN ('decommissioned', 'disabled')
      AND EXISTS (
        SELECT 1 FROM asset_sources s
        WHERE s."assetId" = g.id AND s."sourceKind" = 'fortigate-endpoint'
      )
    GROUP BY g.id
    LIMIT 2000
  `;
  if (pairs.length === 0) return stats;

  const rows = await prisma.asset.findMany({
    where: { id: { in: [...new Set(pairs.flatMap((p) => [p.ghostId, ...p.canonicalIds]))] } },
    select: { id: true, hostname: true, serialNumber: true, sources: { select: { sourceKind: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));

  for (const pair of pairs) {
    const ghost = byId.get(pair.ghostId);
    if (!ghost) continue;
    stats.scanned++;
    const candidates = pair.canonicalIds
      .map((id) => byId.get(id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined);
    const decision = decideSerialHostnameGhost(ghost, candidates);
    if (decision.kind === "skip") {
      stats.skipped++;
      logger.debug({ ghostId: ghost.id, hostname: ghost.hostname, reason: decision.reason }, "serial-hostname-merge: skipping");
      continue;
    }
    const { canonical } = decision;
    if (opts.dryRun) {
      logger.info({ ghostId: ghost.id, hostname: ghost.hostname, canonicalId: canonical.id, dryRun: true }, "serial-hostname-merge: WOULD merge (dry-run)");
      continue;
    }
    try {
      const res = await mergeEndpointGhostIntoAsset(canonical.id, ghost.id);
      stats.merged++;
      logger.info(
        { ghostId: ghost.id, hostname: ghost.hostname, canonicalId: canonical.id, adoptedMac: res.adoptedMac },
        "serial-hostname-merge: merged",
      );
      await logEvent({
        action: "asset.duplicate_merged",
        resourceType: "asset",
        resourceId: canonical.id,
        resourceName: canonical.hostname ?? undefined,
        level: "info",
        message:
          `Duplicate cleanup — absorbed endpoint asset ${ghost.hostname} into ${canonical.hostname || canonical.id}, ` +
          `whose serial it is named after` +
          (res.adoptedMac ? `; adopted MAC ${res.adoptedMac}` : ""),
        details: {
          matchedOn: "serial-hostname",
          serial: ghost.hostname,
          canonicalId: canonical.id,
          ghostId: ghost.id,
          adoptedMac: res.adoptedMac,
          transferredMonitored: res.transferredMonitored,
        },
      });
    } catch (err) {
      logger.warn({ err, ghostId: ghost.id, canonicalId: canonical.id }, "serial-hostname-merge: failed (will retry next cycle)");
    }
  }
  return stats;
}

// ─── Interface-MAC ghost merge (business rule 213) ───────────────────────────

/** The two sides of an interface-MAC pair, as the pass hydrates them. */
export interface InterfaceMacPairRow {
  id: string;
  hostname: string | null;
  macAddress: string | null;
  serialNumber: string | null;
  hostnameOverride: string | null;
  sources: { sourceKind: string }[];
}

export type InterfaceMacDecision =
  | { kind: "merge"; canonical: InterfaceMacPairRow }
  | { kind: "skip"; reason: string };

/**
 * Should `ghost` — an endpoint placeholder whose primary MAC lies inside
 * another asset's interface MAC range — be absorbed into that asset?
 *
 * The case (prod 2026-12-04, a site core switch): an SNMP-polled switch
 * reports eleven sequential interface MACs, folded into one range row. Two of
 * those ports were also seen by the gate — one holding a DHCP reservation, one
 * in device inventory — and Phase 7 minted an endpoint asset for each, because
 * the asset index held only the range's first MAC. Rule 91(i) then named all
 * three apart by MAC, so neither the hostname pass nor the switch sweep could
 * see they were one device, and the duplicate-IP card put the three of them in
 * front of the operator.
 *
 * `candidates` are the live assets whose range holds the ghost's MAC. Merges
 * only a pure endpoint placeholder (`isMergeableGhostSourceKinds`, no
 * `hostnameOverride`) into the ONE candidate that is not a placeholder itself;
 * refuses a shared virtual-router or multicast MAC (an HA pair answers for it
 * together), two candidates, and a ghost carrying a usable serial that differs
 * from the device's.
 */
export function decideInterfaceMacGhost(
  ghost: InterfaceMacPairRow,
  candidates: InterfaceMacPairRow[],
): InterfaceMacDecision {
  if (!isMergeableGhostSourceKinds(ghost.sources.map((s) => s.sourceKind))) {
    return { kind: "skip", reason: "not an endpoint placeholder" };
  }
  if (ghost.hostnameOverride) return { kind: "skip", reason: "hostname set by an operator" };
  const mac = normalizeMacOrNull(ghost.macAddress);
  if (!mac) return { kind: "skip", reason: "no primary MAC" };
  if (isSharedVirtualMac(mac)) return { kind: "skip", reason: `${mac} is a shared virtual or multicast MAC` };
  const devices = candidates.filter((c) =>
    c.id !== ghost.id && !isMergeableGhostSourceKinds(c.sources.map((s) => s.sourceKind)),
  );
  if (devices.length === 0) return { kind: "skip", reason: "no discovered device reports the MAC as its own port" };
  if (devices.length > 1) return { kind: "skip", reason: `${mac} is inside the interface ranges of ${devices.length} assets` };
  const canonical = devices[0];
  const gSerial = isUsableSerial(ghost.serialNumber) ? normalizeSerialKey(ghost.serialNumber) : "";
  const cSerial = isUsableSerial(canonical.serialNumber) ? normalizeSerialKey(canonical.serialNumber) : "";
  if (gSerial && cSerial && gSerial !== cSerial) {
    return { kind: "skip", reason: `conflicting serials (${gSerial} vs ${cSerial})` };
  }
  return { kind: "merge", canonical };
}

export interface InterfaceMacMergeStats {
  scanned: number;
  merged: number;
  skipped: number;
}

/**
 * The interface-MAC pass of the mergeDuplicateHostnameAssets job (business
 * rule 213): find every "fortigate-endpoint" asset whose primary MAC lies in
 * another live asset's interface-fold range row (`source = monitor-interface`,
 * `macEnd` set — canonical colon-uppercase, so string order is numeric order),
 * decide each with `decideInterfaceMacGhost`, and absorb the placeholder
 * through `mergeEndpointGhostIntoAsset`, the discovery sweep's executor. The
 * ghost's MAC rows move onto the device as exact entries, so a reservation
 * naming that MAC keeps naming the device (rule 102(b)).
 *
 * The join reads only range rows (a handful per polled device) against the
 * placeholder set; per-pair failures are logged and retried next cycle.
 */
export async function mergeInterfaceMacGhosts(opts: { dryRun?: boolean } = {}): Promise<InterfaceMacMergeStats> {
  const stats: InterfaceMacMergeStats = { scanned: 0, merged: 0, skipped: 0 };
  const pairs = await prisma.$queryRaw<{ ghostId: string; canonicalIds: string[] }[]>`
    SELECT g.id AS "ghostId", array_agg(DISTINCT m."assetId") AS "canonicalIds"
    FROM assets g
    JOIN asset_mac_addresses m
      ON m.source = 'monitor-interface'
     AND m."macEnd" IS NOT NULL
     AND upper(g."macAddress") BETWEEN m.mac AND m."macEnd"
     AND m."assetId" <> g.id
    JOIN assets c ON c.id = m."assetId"
    WHERE g."macAddress" IS NOT NULL
      AND g."hostnameOverride" IS NULL
      AND c.status::text NOT IN ('decommissioned', 'disabled')
      AND EXISTS (
        SELECT 1 FROM asset_sources s
        WHERE s."assetId" = g.id AND s."sourceKind" = 'fortigate-endpoint'
      )
    GROUP BY g.id
    LIMIT 2000
  `;
  if (pairs.length === 0) return stats;

  const rows = await prisma.asset.findMany({
    where: { id: { in: [...new Set(pairs.flatMap((p) => [p.ghostId, ...p.canonicalIds]))] } },
    select: {
      id: true, hostname: true, macAddress: true, serialNumber: true, hostnameOverride: true,
      sources: { select: { sourceKind: true } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));

  for (const pair of pairs) {
    const ghost = byId.get(pair.ghostId);
    if (!ghost) continue;
    stats.scanned++;
    const candidates = pair.canonicalIds
      .map((id) => byId.get(id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined);
    const decision = decideInterfaceMacGhost(ghost, candidates);
    if (decision.kind === "skip") {
      stats.skipped++;
      logger.debug({ ghostId: ghost.id, mac: ghost.macAddress, reason: decision.reason }, "interface-mac-merge: skipping");
      continue;
    }
    const { canonical } = decision;
    if (opts.dryRun) {
      logger.info({ ghostId: ghost.id, mac: ghost.macAddress, canonicalId: canonical.id, dryRun: true }, "interface-mac-merge: WOULD merge (dry-run)");
      continue;
    }
    try {
      const res = await mergeEndpointGhostIntoAsset(canonical.id, ghost.id);
      stats.merged++;
      logger.info(
        { ghostId: ghost.id, mac: ghost.macAddress, canonicalId: canonical.id, adoptedMac: res.adoptedMac },
        "interface-mac-merge: merged",
      );
      const deviceName = canonical.hostname || canonical.id;
      await logEvent({
        action: "asset.duplicate_merged",
        resourceType: "asset",
        resourceId: canonical.id,
        resourceName: canonical.hostname ?? undefined,
        level: "info",
        message:
          `Duplicate cleanup — absorbed endpoint asset ${ghost.hostname || ghost.id} into ${deviceName}: ` +
          `its MAC ${ghost.macAddress} is one of the device's own interface ports`,
        details: {
          matchedOn: "interface-mac",
          mac: ghost.macAddress,
          canonicalId: canonical.id,
          ghostId: ghost.id,
          ghostHostname: ghost.hostname,
          adoptedMac: res.adoptedMac,
          transferredMonitored: res.transferredMonitored,
        },
      });
    } catch (err) {
      logger.warn({ err, ghostId: ghost.id, canonicalId: canonical.id }, "interface-mac-merge: failed (will retry next cycle)");
    }
  }
  return stats;
}

/**
 * Absorb one duplicate-hostname ghost into its canonical, in one transaction:
 * its sources, side tables, dependency edges and agent re-bound
 * (`absorbAssetRelations`, rule 91(k)), null-fill scalar
 * absorption + tag union (mirrors acceptAssetConflict), lastSeen adoption
 * through bumpLastSeen (business-rule-12 gates apply; unlabeled ghost
 * sightings are treated as discovery-origin), then the ghost cascade-delete
 * (sample hypertables have no FK and orphan by design — see the job header).
 */
export async function mergeDuplicateHostnameGhost(
  canonical: DuplicateHostnameAssetRow,
  ghost: DuplicateHostnameAssetRow,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // Rule 91(k): the ghost's sources are RE-BOUND onto the canonical, never
    // cascaded. A hostname sibling is often a real multi-source record (an
    // Arc machine + a vCenter VM on one row, an AD computer on the other);
    // deleting its rows left Arc — which carries no MAC to re-find the device
    // by — raising the same hostname Conflict after every Accept. Only the
    // ghost's own `manual` placeholder (externalId = the ghost's id) goes:
    // on the survivor it would name a row that no longer exists. Side tables,
    // dependency edges and an agent enrolment the canonical lacks move too.
    await absorbAssetRelations(tx, ghost.id, canonical.id);
    await tx.assetSource.deleteMany({
      where: { assetId: canonical.id, sourceKind: "manual", externalId: ghost.id },
    });

    const update: Record<string, unknown> = {};
    if (!canonical.macAddress && ghost.macAddress) update.macAddress = ghost.macAddress;
    if (!canonical.ipAddress && ghost.ipAddress) update.ipAddress = ghost.ipAddress;
    if (!canonical.serialNumber && ghost.serialNumber) update.serialNumber = ghost.serialNumber;
    if (!canonical.manufacturer && ghost.manufacturer) update.manufacturer = ghost.manufacturer;
    if (!canonical.model && ghost.model) update.model = ghost.model;
    // Type: the `other` catch-all counts as empty, so a canonical still filed
    // as "other" takes the ghost's specific type (mirrors acceptAssetConflict
    // and assetMergeService.fieldIsEmpty). Never the other way round.
    if (isGenericAssetType(canonical.assetType) && !isGenericAssetType(ghost.assetType)) {
      update.assetType = ghost.assetType;
    }
    if (!canonical.os && ghost.os) update.os = ghost.os;
    if (!canonical.osVersion && ghost.osVersion) update.osVersion = ghost.osVersion;
    if (!canonical.assignedTo && ghost.assignedTo) update.assignedTo = ghost.assignedTo;
    if (!canonical.notes && ghost.notes) update.notes = ghost.notes;
    if (!canonical.learnedLocation && ghost.learnedLocation)
      update.learnedLocation = ghost.learnedLocation;
    if (!canonical.acquiredAt && ghost.acquiredAt) update.acquiredAt = ghost.acquiredAt;
    if (ghost.lastSeen) {
      bumpLastSeen(update, canonical, ghost.lastSeen, ghost.lastSeenSource ?? "discovery");
    }
    const cTags = new Set(canonical.tags);
    const merged = [...canonical.tags];
    for (const t of ghost.tags) {
      if (!cTags.has(t)) {
        merged.push(t);
        cTags.add(t);
      }
    }
    if (merged.length > canonical.tags.length) update.tags = merged;

    if (Object.keys(update).length > 0) {
      await tx.asset.update({ where: { id: canonical.id }, data: update });
    }

    await tx.asset.delete({ where: { id: ghost.id } });
  });
  // Rule 157 — as mergeEndpointGhostIntoAsset.
  await afterAssetMerged(ghost.id, canonical.id);
}
