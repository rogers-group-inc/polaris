/**
 * src/services/subnetImportService.ts — IP management's Import: networks from
 * a CSV / .xlsx, each with an optional list of IP assignments.
 *
 * Two steps over the same file, both stateless (the browser sends the file
 * again to import, so nothing half-planned is held on the server):
 *   - planNetworkImport  — the preview. Starts from the file-only draft
 *     (`utils/networkImport.ts`) and adds what only the database knows: the
 *     block a new network lands in (rule 2 — the most specific containing one,
 *     as the Add Network dialog does), an exclusion covering it (rule 42), an
 *     overlap with a network already in that block or with another new one in
 *     the file (rule 1), a network that already exists (its addresses are added
 *     to it; its name / VLAN / description / tags are left alone), an address
 *     already held by a row a create could not supersede (rule 3), and a
 *     FortiGate that takes reservations by MAC (push-eligible network, no MAC).
 *   - applyNetworkImport — creates what the plan marked `create`, and nothing
 *     else, through the ordinary seams: `subnetService.createSubnet` (the
 *     per-block lock and overlap re-check, rule 20a) and
 *     `reservationService.createReservation` (push, supersede, the notes
 *     budget, rule 74). Each create writes its own audit Event there; this
 *     adds one `subnet.imported` summary. A create that fails is reported on
 *     its row and the import goes on — the preview already listed what would
 *     be skipped, and an address whose network failed is skipped with it.
 *
 * Creates run one at a time on purpose: a reservation on a push-eligible
 * network is a FortiGate write, and rule 96 keeps requests to one gate few.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { buildCidrMatcher, detectIpVersion, isValidCidr, mostSpecificContaining } from "../utils/cidr.js";
import { findCoveringExclusion } from "../utils/subnetExclusion.js";
import { parseSpreadsheet } from "../utils/spreadsheetParse.js";
import {
  buildNetworkImportDraft,
  type DraftAssignment,
  type DraftNetwork,
} from "../utils/networkImport.js";
import { createSubnet } from "./subnetService.js";
import { createReservation, isSupersedableByCreate } from "./reservationService.js";
import { integrationPushEnabled } from "./reservationPushService.js";
import { loadExclusions } from "./subnetExclusionService.js";
import { logEvent } from "./eventLogService.js";

type ImportAction = "create" | "existing" | "error";

interface PlannedAssignment extends DraftAssignment {
  action: "create" | "error";
  /** True when creating it also writes a DHCP reservation to the network's FortiGate. */
  push: boolean;
}

interface PlannedNetwork extends Omit<DraftNetwork, "assignments"> {
  action: ImportAction;
  /** The existing network's id when `action` is "existing". */
  subnetId?: string;
  /** Where it lands (new) or lives (existing). */
  block?: { id: string; name: string; cidr: string };
  /** The FortiGate its reservations are pushed to, when it is push-eligible. */
  pushGate?: string;
  assignments: PlannedAssignment[];
}

export interface NetworkImportPlan {
  networks: PlannedNetwork[];
  rowErrors: Array<{ row: number; message: string }>;
  ignoredColumns: string[];
  /** Every tag a created network would carry — the route's tag-grant check reads it. */
  tags: string[];
  summary: {
    networksToCreate: number;
    networksExisting: number;
    networksWithErrors: number;
    assignmentsToCreate: number;
    assignmentsWithErrors: number;
    assignmentsToPush: number;
  };
}

export interface NetworkImportResult {
  networksCreated: number;
  assignmentsCreated: number;
  failures: Array<{ row: number; cidr: string; ip?: string; message: string }>;
  summary: NetworkImportPlan["summary"];
}

/** Read the uploaded file: a CSV, or the first worksheet with data of an .xlsx. */
export async function readNetworkImportFile(buf: Buffer) {
  const sheets = await parseSpreadsheet(buf);
  if (sheets.length > 1) {
    throw new AppError(400, `The workbook has ${sheets.length} sheets with data — put the networks on one sheet (or save it as .csv) and import again`);
  }
  return sheets[0];
}

/** The base address of a normalized CIDR. */
function baseOf(cidr: string): string {
  return cidr.split("/")[0];
}

/**
 * The preview: the file's draft with the database's verdict on every network
 * and address. Reads in a fixed number of queries whatever the file's size —
 * existing networks by CIDR, every block, the exclusions, the sibling CIDRs
 * of the blocks touched, and the active reservations at the listed addresses.
 */
export async function planNetworkImport(sheet: { columns: readonly string[]; rows: readonly string[][] }): Promise<NetworkImportPlan> {
  const draft = buildNetworkImportDraft(sheet);
  const networks: PlannedNetwork[] = draft.networks.map((n) => ({
    ...n,
    action: n.errors.length ? "error" : "create",
    assignments: n.assignments.map((a) => ({ ...a, action: a.errors.length ? "error" : "create", push: false })),
  }));

  const valid = networks.filter((n) => n.action !== "error" && isValidCidr(n.cidr));
  const cidrs = valid.map((n) => n.cidr);

  const [existingRows, blocks, exclusions] = await Promise.all([
    cidrs.length
      ? prisma.subnet.findMany({
          where: { cidr: { in: cidrs } },
          select: {
            id: true, cidr: true, status: true, fortigateDevice: true,
            block: { select: { id: true, name: true, cidr: true } },
            integration: { select: { type: true, config: true } },
          },
        })
      : Promise.resolve([]),
    prisma.ipBlock.findMany({ select: { id: true, name: true, cidr: true, ipVersion: true } }),
    loadExclusions(),
  ]);

  const existingByCidr = new Map<string, typeof existingRows>();
  for (const s of existingRows) {
    const list = existingByCidr.get(s.cidr) ?? [];
    list.push(s);
    existingByCidr.set(s.cidr, list);
  }

  // ── Existing networks: their addresses are added to them ──
  for (const n of valid) {
    const found = existingByCidr.get(n.cidr);
    if (!found?.length) continue;
    if (found.length > 1) {
      n.action = "error";
      n.errors.push(`${found.length} networks already exist with this CIDR (in blocks ${found.map((f) => f.block.name).join(", ")}) — add its addresses from the network's own panel`);
      continue;
    }
    const s = found[0];
    n.action = "existing";
    n.subnetId = s.id;
    n.block = s.block;
    if (n.name !== n.cidr || n.vlan !== undefined || n.purpose || n.tags.length) {
      n.warnings.push("This network already exists — its name, VLAN, description and tags are left as they are");
    }
    if (s.status === "deprecated") {
      n.action = "error";
      n.errors.push("This network already exists and is deprecated — it takes no new reservations");
      continue;
    }
    if (detectIpVersion(s.cidr) === "v4" && s.fortigateDevice && integrationPushEnabled(s.integration)) {
      n.pushGate = s.fortigateDevice;
    }
  }

  // ── New networks: block, exclusion, overlap ──
  const toCreate = valid.filter((n) => n.action === "create");
  for (const n of toCreate) {
    const version = detectIpVersion(n.cidr);
    const block = mostSpecificContaining(blocks.filter((b) => b.ipVersion === version), n.cidr);
    if (!block) {
      n.action = "error";
      n.errors.push(`No IP block contains ${n.cidr} — create a block that covers it first`);
      continue;
    }
    n.block = { id: block.id, name: block.name, cidr: block.cidr };
    const covering = findCoveringExclusion(n.cidr, exclusions);
    if (covering) {
      n.action = "error";
      n.errors.push(`${n.cidr} is inside the excluded range ${covering.cidr} (${covering.name})`);
    }
  }

  const blockIds = [...new Set(toCreate.filter((n) => n.action === "create").map((n) => n.block!.id))];
  if (blockIds.length) {
    const siblings = await prisma.subnet.findMany({
      where: { blockId: { in: blockIds } },
      select: { cidr: true, blockId: true },
    });
    for (const blockId of blockIds) {
      const mine = toCreate.filter((n) => n.action === "create" && n.block!.id === blockId);
      const theirs = siblings.filter((s) => s.blockId === blockId).map((s) => s.cidr);
      // Two ranges overlap exactly when one holds the other's base address;
      // matchers parse each CIDR once, so this stays linear in practice.
      const inExisting = buildCidrMatcher(theirs);
      const inNew = buildCidrMatcher(mine.map((n) => n.cidr));
      const newHitBy = new Map<string, string>();
      for (const c of theirs) {
        const hit = inNew(baseOf(c));
        if (hit && !newHitBy.has(hit)) newHitBy.set(hit, c);
      }
      for (const n of mine) {
        const clash = inExisting(baseOf(n.cidr)) ?? newHitBy.get(n.cidr);
        if (clash) {
          n.action = "error";
          n.errors.push(`${n.cidr} overlaps the existing network ${clash} in block ${n.block!.name}`);
        }
      }
      // Within the file: earlier rows win; a later network overlapping one is refused.
      // One compiled matcher per network, so the pairwise test is no re-parsing.
      const kept: Array<{ n: PlannedNetwork; holds: (ip: string) => string | null }> = [];
      for (const n of [...mine].sort((a, b) => a.row - b.row)) {
        if (n.action !== "create") continue;
        const holds = buildCidrMatcher([n.cidr]);
        const other = kept.find((k) => k.holds(baseOf(n.cidr)) || holds(baseOf(k.n.cidr)))?.n;
        if (other) {
          n.action = "error";
          n.errors.push(`${n.cidr} overlaps ${other.cidr} (row ${other.row}) in this file`);
          continue;
        }
        kept.push({ n, holds });
      }
    }
  }

  // ── Addresses ──
  const existingIds = networks.filter((n) => n.action === "existing").map((n) => n.subnetId!);
  const heldAt = new Map<string, { sourceType: string; dhcpBinding: string | null; hostname: string | null }>();
  if (existingIds.length) {
    const ips = networks
      .filter((n) => n.action === "existing")
      .flatMap((n) => n.assignments.filter((a) => a.action === "create").map((a) => a.ip));
    if (ips.length) {
      const held = await prisma.reservation.findMany({
        where: { subnetId: { in: existingIds }, status: "active", ipAddress: { in: [...new Set(ips)] } },
        select: { subnetId: true, ipAddress: true, sourceType: true, dhcpBinding: true, hostname: true },
      });
      for (const h of held) heldAt.set(`${h.subnetId}|${h.ipAddress}`, h);
    }
  }

  for (const n of networks) {
    for (const a of n.assignments) {
      if (a.action === "error") continue;
      if (n.action === "error") {
        a.action = "error";
        a.errors.push("Its network is not imported (see the network's errors)");
        continue;
      }
      if (n.action === "existing") {
        const h = heldAt.get(`${n.subnetId}|${a.ip}`);
        if (h && !isSupersedableByCreate(h)) {
          a.action = "error";
          a.errors.push(`${a.ip} is already reserved${h.hostname ? ` (${h.hostname})` : ""}`);
          continue;
        }
        if (n.pushGate) {
          if (!a.macAddress) {
            a.action = "error";
            a.errors.push(`A MAC address is required — this network's reservations are written to FortiGate ${n.pushGate}, which reserves by MAC`);
            continue;
          }
          a.push = true;
        }
      }
    }
  }

  const tags = [...new Set(networks.filter((n) => n.action === "create").flatMap((n) => n.tags))];
  const all = networks.flatMap((n) => n.assignments);
  return {
    networks,
    rowErrors: draft.rowErrors,
    ignoredColumns: draft.ignoredColumns,
    tags,
    summary: {
      networksToCreate: networks.filter((n) => n.action === "create").length,
      networksExisting: networks.filter((n) => n.action === "existing").length,
      networksWithErrors: networks.filter((n) => n.action === "error").length,
      assignmentsToCreate: all.filter((a) => a.action === "create").length,
      assignmentsWithErrors: all.filter((a) => a.action === "error").length + draft.rowErrors.length,
      assignmentsToPush: all.filter((a) => a.action === "create" && a.push).length,
    },
  };
}

/**
 * Create what the plan marked `create`. Never throws for one row: a failed
 * network or address is reported in `failures` and the rest go ahead.
 */
export async function applyNetworkImport(
  plan: NetworkImportPlan,
  who: { createdBy?: string; actor?: string },
): Promise<NetworkImportResult> {
  const failures: NetworkImportResult["failures"] = [];
  let networksCreated = 0;
  let assignmentsCreated = 0;

  for (const n of plan.networks) {
    let subnetId: string | undefined;
    if (n.action === "create") {
      try {
        const created = await createSubnet({
          blockId: n.block?.id,
          cidr: n.cidr,
          name: n.name,
          purpose: n.purpose,
          vlan: n.vlan,
          tags: n.tags,
          createdBy: who.createdBy,
          actor: who.actor,
        });
        subnetId = created.id;
        networksCreated++;
      } catch (err) {
        failures.push({ row: n.row, cidr: n.cidr, message: (err as Error).message });
        for (const a of n.assignments) {
          if (a.action === "create") failures.push({ row: a.row, cidr: n.cidr, ip: a.ip, message: "Skipped — its network was not created" });
        }
        continue;
      }
    } else if (n.action === "existing") {
      subnetId = n.subnetId;
    } else {
      continue;
    }

    for (const a of n.assignments) {
      if (a.action !== "create") continue;
      try {
        await createReservation({
          subnetId: subnetId!,
          ipAddress: a.ip,
          hostname: a.hostname,
          macAddress: a.macAddress,
          owner: a.owner,
          projectRef: a.projectRef,
          notes: a.notes,
          createdBy: who.createdBy,
        });
        assignmentsCreated++;
      } catch (err) {
        failures.push({ row: a.row, cidr: n.cidr, ip: a.ip, message: (err as Error).message });
      }
    }
  }

  void logEvent({
    action: "subnet.imported",
    resourceType: "subnet",
    actor: who.actor,
    level: failures.length ? "warning" : "info",
    message: `Imported ${networksCreated} network(s) and ${assignmentsCreated} IP assignment(s) from a file`
      + (failures.length ? ` — ${failures.length} row(s) failed` : ""),
    details: {
      networksCreated,
      assignmentsCreated,
      networksExisting: plan.summary.networksExisting,
      failed: failures.length,
      skippedInPreview: plan.summary.networksWithErrors + plan.summary.assignmentsWithErrors,
    },
  });

  return { networksCreated, assignmentsCreated, failures, summary: plan.summary };
}
