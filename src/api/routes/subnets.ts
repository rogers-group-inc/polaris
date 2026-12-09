/**
 * src/api/routes/subnets.ts
 */

import { intQuery, boolQuery } from "../../utils/queryParams.js";
import { Router, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { z } from "zod";
import * as subnetService from "../../services/subnetService.js";
import * as subnetImportService from "../../services/subnetImportService.js";
import { SHEET_LIMITS } from "../../utils/spreadsheetParse.js";
import { refreshSubnet } from "../../services/subnetRefreshService.js";
import * as subnetArchiveService from "../../services/subnetArchiveService.js";
import * as subnetExclusionService from "../../services/subnetExclusionService.js";
import {
  requirePermission,
  requireOwnership,
  assertTagChangeAllowed,
  callerIsAdminEquivalent,
  hasPermission,
} from "../middleware/permissions.js";
import { inWriteScope } from "../../services/writeScopeService.js";
import { resolveWriteScope, assertInWriteScope, reservationScopeRecord } from "../../services/writeScopeService.js";
import { requestActor } from "../middleware/auth.js";
import { AppError } from "../../utils/errors.js";

const router = Router();

// ─── Zod Schemas ──────────────────────────────────────────────────────────────

const CreateSubnetSchema = z.object({
  // Optional: omitted, the network lands in the most specific block containing
  // its CIDR (subnetService.resolveBlockForCidr). The Add Network dialog omits it.
  blockId:     z.string().guid().optional(),
  cidr:        z.string().min(1, "CIDR is required"),
  name:        z.string().min(1, "Subnet name is required"),
  purpose:     z.string().optional(),          // description / what it's for
  vlan:        z.number().int().min(1).max(4094).optional(),
  tags:        z.array(z.string()).max(500).optional(),
});

const AllocateNextSchema = z.object({
  blockId:      z.string().guid(),
  prefixLength: z.number().int().min(8).max(32),
  name:         z.string().min(1, "Subnet name is required"),
  purpose:      z.string().optional(),
  vlan:         z.number().int().min(1).max(4094).optional(),
  tags:         z.array(z.string()).max(500).optional(),
});

const BulkEntrySchema = z.object({
  skip:         z.boolean().optional(),
  name:         z.string().optional(),
  prefixLength: z.number().int().min(8).max(32),
  vlan:         z.number().int().min(1).max(4094).nullable().optional(),
}).refine((e) => e.skip === true || (typeof e.name === "string" && e.name.trim().length > 0), {
  message: "Each entry needs a name unless it is marked as a skip row",
});

const BulkAllocateSchema = z.object({
  blockId: z.string().guid(),
  prefix:  z.string().min(1, "Site/prefix name is required"),
  entries: z.array(BulkEntrySchema).max(10_000).min(1, "At least one entry is required"),
  tags:         z.array(z.string()).max(500).optional(),
  anchorPrefix: z.number().int().min(8).max(32).optional(),
});

// Subnet exclusions (business rule 42). Shape only — CIDR validity, IPv4-only
// and the already-excluded refusal live in subnetExclusionService, so an
// exclusion created by any caller passes exactly the same checks.
const CreateExclusionSchema = z.object({
  cidr:  z.string().min(1, "CIDR is required"),
  name:  z.string().min(1, "Exclusion name is required"),
  notes: z.string().nullish(),
});

// No `cidr` here on purpose — see the PUT's comment.
const UpdateExclusionSchema = z.object({
  name:  z.string().min(1, "Exclusion name is required").optional(),
  notes: z.string().nullish(),
});

const UpdateSubnetSchema = z.object({
  name:    z.string().min(1, "Name is required").optional(),
  purpose: z.string().optional(),
  status:  z.enum(["available", "reserved", "deprecated"]).optional(),
  vlan:    z.number().int().min(1).max(4094).nullable().optional(),
  tags:    z.array(z.string()).max(500).optional(),
  convertToManual: z.boolean().optional(),
  mergeIntegration: z.boolean().optional(),
});

const MoveSubnetSchema = z.object({
  blockId: z.string().guid(),
});

// ─── Routes ───────────────────────────────────────────────────────────────────

// GET /subnets?blockId=&status=&tag=&limit=&offset=
router.get("/", requirePermission("subnets", "read"), async (req, res, next) => {
  try {
    const { blockId, status, tag, createdBy } = req.query as Record<string, string>;
    const limit = intQuery(req.query.limit);
    const offset = intQuery(req.query.offset);
    const resolvedCreatedBy = createdBy === "me" ? (req.session?.username ?? undefined) : (createdBy || undefined);
    const page = await subnetService.listSubnets({ blockId, status: status as any, tag, createdBy: resolvedCreatedBy, limit, offset });
    // Rule 141 (e): `canEdit` per network — own, or carrying one of the caller's tags.
    const scope = await resolveWriteScope(req, "subnets");
    res.json({ ...page, subnets: (page as { subnets: Array<{ createdBy: string | null; tags: string[] }> }).subnets.map((s) => ({ ...s, canEdit: inWriteScope(scope, s) })) });
  } catch (err) {
    next(err);
  }
});

// POST /subnets/next-available  (must come before /:id)
router.post("/next-available", requireOwnership("subnets"), async (req, res, next) => {
  try {
    const { blockId, prefixLength, ...metadata } = AllocateNextSchema.parse(req.body);
    assertTagChangeAllowed(req, [], metadata.tags);
    const subnet = await subnetService.allocateNextSubnet(blockId, prefixLength, {
      ...metadata,
      createdBy: requestActor(req),
      actor: req.session?.username,
    });
    res.status(201).json(subnet);
  } catch (err) {
    next(err);
  }
});

// POST /subnets/import[?dryRun=true]  (must come before /:id)
// IP management's Import: one CSV / .xlsx file (multipart field "file") of
// networks, each optionally followed by rows of IP assignments. dryRun returns
// the plan — what would be created, what already exists, and every problem —
// and creates nothing; without it the same plan is worked out again from the
// re-sent file and everything marked `create` is created (the rest skipped).
// Gated like Add Network (subnets:write); a file that would create addresses
// also needs reservations:write — the gate POST /reservations carries — and a
// file whose new networks carry tags needs the tag grant (rule 141).
// 8 MB: the shipped nginx config's default client_max_body_size, so the app
// never accepts a file the proxy in front of it would refuse first. Well past
// what NETWORK_IMPORT_LIMITS' 10 000 assignments take as CSV.
const NETWORK_IMPORT_MAX_BYTES = Math.min(SHEET_LIMITS.maxBytes, 8 * 1024 * 1024);
const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: NETWORK_IMPORT_MAX_BYTES, files: 1, fields: 5 },
});

function uploadImportFile(req: Request, res: Response, next: NextFunction) {
  importUpload.single("file")(req, res, (err: unknown) => {
    if (!err) return next();
    const code = (err as { code?: string }).code;
    if (code === "LIMIT_FILE_SIZE") return next(new AppError(413, "The file must be 8 MB or smaller"));
    if (code === "LIMIT_FILE_COUNT" || code === "LIMIT_UNEXPECTED_FILE") {
      return next(new AppError(400, 'Send one file, in the "file" field'));
    }
    next(err);
  });
}

router.post("/import", requireOwnership("subnets"), uploadImportFile, async (req, res, next) => {
  try {
    if (!req.file) throw new AppError(400, 'Attach a CSV or .xlsx file in the "file" field');
    const dryRun = boolQuery(req.query.dryRun);
    const sheet = await subnetImportService.readNetworkImportFile(req.file.buffer);
    const plan = await subnetImportService.planNetworkImport(sheet);
    const canAssign = hasPermission(req, "reservations", "write");
    if (dryRun) {
      res.json({ ...plan, canAssign });
      return;
    }
    if (plan.summary.assignmentsToCreate > 0 && !canAssign) {
      throw new AppError(403, "This file lists IP assignments — creating them needs Reservations Read-Write. Remove the IP Address column or ask an administrator.");
    }
    assertTagChangeAllowed(req, [], plan.tags.length ? plan.tags : undefined);
    const result = await subnetImportService.applyNetworkImport(plan, {
      createdBy: requestActor(req),
      actor: req.session?.username,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// POST /subnets/bulk-allocate/preview  (must come before /:id)
// Lenient about missing names so the UI can show running totals while the
// user is still filling rows; the mutating /bulk-allocate endpoint enforces
// names via BulkEntrySchema.
const PreviewEntrySchema = z.object({
  skip:         z.boolean().optional(),
  name:         z.string().optional(),
  prefixLength: z.number().int().min(8).max(32),
  vlan:         z.number().int().min(1).max(4094).nullable().optional(),
});
router.post("/bulk-allocate/preview", requireOwnership("subnets"), async (req, res, next) => {
  try {
    const schema = z.object({
      blockId:      z.string().guid(),
      entries:      z.array(PreviewEntrySchema).max(10_000),
      anchorPrefix: z.number().int().min(8).max(32).optional(),
    });
    const input = schema.parse(req.body);
    res.json(await subnetService.previewBulkAllocate(input));
  } catch (err) {
    next(err);
  }
});

// POST /subnets/bulk-allocate  (must come before /:id)
router.post("/bulk-allocate", requireOwnership("subnets"), async (req, res, next) => {
  try {
    const input = BulkAllocateSchema.parse(req.body);
    assertTagChangeAllowed(req, [], input.tags);
    const result = await subnetService.bulkAllocate({
      ...input,
      createdBy: requestActor(req),
      actor: req.session?.username,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// ─── Subnet exclusions (business rule 42) ────────────────────────────────────
//
// A CIDR the operator has declared out of scope for the networks list — the
// address space several sites serve identically, which Polaris' one-row-per-CIDR
// model can only record once and which since rule 41 raises a `chassis-replaced`
// conflict on every run because each site's gate answers with its own serial.
//
// These MUST stay declared before `/:id`, or `/subnets/exclusions` is captured
// as a subnet id. Reads are `subnets:read` (any operator who can see the list
// can see what is excluded from it); the three mutations are `fullwrite`, the
// archive's reasoning — an exclusion is fleet-wide and applies to discovered
// rows nobody owns, so the ownership-aware `write` tier could never be the
// right gate for it.

// GET /subnets/exclusions — every exclusion + the live networks each covers.
router.get("/exclusions", requirePermission("subnets", "read"), async (_req, res, next) => {
  try {
    res.json(await subnetExclusionService.listExclusions());
  } catch (err) {
    next(err);
  }
});

// POST /subnets/exclusions
router.post("/exclusions", requirePermission("subnets", "fullwrite"), async (req, res, next) => {
  try {
    const input = CreateExclusionSchema.parse(req.body);
    const created = await subnetExclusionService.createExclusion({
      ...input,
      createdBy: requestActor(req),
      actor: req.session?.username,
    });
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

// PUT /subnets/exclusions/:id — name / notes only. The CIDR is the exclusion's
// identity: re-pointing one in place would silently un-exclude the space the
// operator excluded, so changing address space is a delete plus an add.
router.put("/exclusions/:id", requirePermission("subnets", "fullwrite"), async (req, res, next) => {
  try {
    const input = UpdateExclusionSchema.parse(req.body);
    const saved = await subnetExclusionService.updateExclusion(req.params.id as string, {
      ...input,
      actor: req.session?.username,
    });
    res.json(saved);
  } catch (err) {
    next(err);
  }
});

// DELETE /subnets/exclusions/:id
router.delete("/exclusions/:id", requirePermission("subnets", "fullwrite"), async (req, res, next) => {
  try {
    await subnetExclusionService.deleteExclusion(
      req.params.id as string,
      req.session?.username ?? undefined,
    );
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// ─── Archived subnets (business rule 41) ─────────────────────────────────────
//
// A retired subnet lives in its own table rather than as a `deprecated` status,
// because a retired row still holds `@@unique([blockId, cidr])` and so blocks a
// replacement gate's identical address space from ever being recorded. These
// two reads are the review surface; they MUST stay declared before `/:id`, or
// `/subnets/archived` is captured as a subnet id.

// GET /subnets/resolve-block?cidr= — the block a new network with this CIDR
// would be placed in (the most specific containing block), or `{ block: null }`.
// Feeds the Add Network dialog's read-only Block field. MUST stay declared
// before `GET /subnets/:id`, or "resolve-block" is captured as a subnet id.
router.get("/resolve-block", requirePermission("subnets", "read"), async (req, res, next) => {
  try {
    const cidr = typeof req.query.cidr === "string" ? req.query.cidr.trim() : "";
    const block = cidr ? await subnetService.resolveBlockForCidr(cidr) : null;
    res.json({ block: block ? { id: block.id, name: block.name, cidr: block.cidr } : null });
  } catch (err) {
    next(err);
  }
});

// GET /subnets/archived?cidr=&blockId=&fortigateSerial=&limit=&offset=
router.get("/archived", requirePermission("subnets", "read"), async (req, res, next) => {
  try {
    const result = await subnetArchiveService.listArchivedSubnets({
      cidr: typeof req.query.cidr === "string" ? req.query.cidr : undefined,
      blockId: typeof req.query.blockId === "string" ? req.query.blockId : undefined,
      fortigateSerial:
        typeof req.query.fortigateSerial === "string" ? req.query.fortigateSerial : undefined,
      limit: intQuery(req.query.limit),
      offset: intQuery(req.query.offset),
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// GET /subnets/archived/:id — one retirement with every reservation it held.
router.get("/archived/:id", requirePermission("subnets", "read"), async (req, res, next) => {
  try {
    res.json(await subnetArchiveService.getArchivedSubnet(req.params.id as string));
  } catch (err) {
    next(err);
  }
});

// DELETE /subnets/archived/:id — remove one archive entry and the reservations
// archived with it (business rule 158(d)). `fullwrite`, the level that creates
// an archive entry. Refused while a pending chassis-replacement conflict still
// reads it. MUST stay before `DELETE /:id`.
router.delete("/archived/:id", requirePermission("subnets", "fullwrite"), async (req, res, next) => {
  try {
    res.json(await subnetArchiveService.deleteArchivedSubnet(req.params.id as string, { actor: requestActor(req) ?? null }));
  } catch (err) {
    next(err);
  }
});

// POST /subnets/:id/archive — retire a subnet: snapshot it + its reservations
// into the archive, then delete the live row so its CIDR is free again.
//
// `fullwrite`, not the ownership-aware `write` every other mutation here uses:
// a discovered subnet carries `createdBy: null`, so an ownership-scoped caller
// could never archive one anyway, and retiring a site's address space is not an
// own-rows action. Deliberately NOT subject to business rule 4's active-
// reservation protection — that exists to stop accidental DESTRUCTION, and this
// preserves everything it moves.
router.post("/:id/archive", requirePermission("subnets", "fullwrite"), async (req, res, next) => {
  try {
    const result = await subnetArchiveService.archiveSubnet(req.params.id as string, {
      actor: req.session?.username ?? null,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /subnets/:id/refresh — Per-subnet "refresh from device" action used by
// the IP panel's Refresh button. Queries the originating FortiGate for ONE
// DHCP scope (CMDB reservations + live leases), reconciles against Polaris's
// reservation rows for the same subnet, and bumps subnet.lastDiscoveredAt.
// Requires user-or-above so the same role that can reserve IPs can also kick
// a per-subnet refresh; full-fleet discovery still requires networkadmin via
// /integrations/:id/discover.
router.post("/:id/refresh", requireOwnership("subnets"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    // Rule 141 (e): a refresh rewrites the network's rows, so it takes the
    // same own-or-tagged check as an edit (it took none until 2026-11-04).
    assertInWriteScope(await resolveWriteScope(req, "subnets"), await subnetService.getSubnet(id), "refresh networks");
    const result = await refreshSubnet(id, req.session?.username ?? null);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// GET /subnets/:id/ips?page=&pageSize=
router.get("/:id/ips", requirePermission("subnets", "read"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const page = intQuery(req.query.page, { fallback: 1, min: 1 })!;
    const pageSize = intQuery(req.query.pageSize, { fallback: 256, min: 1, max: 65536 })!;
    const [result, resScope, netScope, net] = await Promise.all([
      subnetService.getSubnetIps(id, page, pageSize),
      resolveWriteScope(req, "reservations"),
      resolveWriteScope(req, "subnets"),
      subnetService.getSubnetScopeRow(id),
    ]);
    // Rule 141 (e): `canEdit` per reservation — the caller's own, or on a
    // network carrying one of their tags (reservationScopeRecord) — and on the
    // network itself (what its Discover / refresh needs). The desktop network
    // panel and the phone's network sheet read them, so Edit, Free and
    // Discover are offered only where the click succeeds.
    const netTags = net?.tags ?? [];
    const ips = (result.ips as Array<{ reservation: { createdBy?: string | null } | null }>).map((ip) =>
      ip.reservation
        ? { ...ip, reservation: { ...ip.reservation, canEdit: inWriteScope(resScope, reservationScopeRecord({ createdBy: ip.reservation.createdBy ?? null, subnet: { tags: netTags } })) } }
        : ip);
    const subnet = result.subnet ? { ...result.subnet, canEdit: !!net && inWriteScope(netScope, net) } : result.subnet;
    res.json({ ...result, subnet, ips });
  } catch (err) {
    next(err);
  }
});

// GET /subnets/:id
router.get("/:id", requirePermission("subnets", "read"), async (req, res, next) => {
  try {
    res.json(await subnetService.getSubnet(req.params.id as string));
  } catch (err) {
    next(err);
  }
});

// POST /subnets
router.post("/", requireOwnership("subnets"), async (req, res, next) => {
  try {
    const input = CreateSubnetSchema.parse(req.body);
    // A network's tags reach its reservations, switches and ports (rules 137,
    // 141): the Tags key's grant, chained on the network edit.
    assertTagChangeAllowed(req, [], input.tags);
    const subnet = await subnetService.createSubnet({
      ...input,
      createdBy: requestActor(req),
      actor: req.session?.username,
    });
    res.status(201).json(subnet);
  } catch (err) {
    next(err);
  }
});

// PUT /subnets/:id
router.put("/:id", requireOwnership("subnets"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const input = UpdateSubnetSchema.parse(req.body);
    const before = await subnetService.getSubnet(id);
    assertInWriteScope(await resolveWriteScope(req, "subnets"), before, "edit networks");
    assertTagChangeAllowed(req, before.tags, input.tags);
    const subnet = await subnetService.updateSubnet(id, {
      ...input,
      vlan: input.vlan ?? undefined,
      actor: req.session?.username,
    });
    res.json(subnet);
  } catch (err) {
    next(err);
  }
});

// GET /subnets/:id/move-targets — blocks whose range can hold this network,
// each flagged with the sibling that would overlap (null = the move is allowed).
router.get("/:id/move-targets", requirePermission("subnets", "read"), async (req, res, next) => {
  try {
    res.json(await subnetService.listMoveTargets(req.params.id as string));
  } catch (err) {
    next(err);
  }
});

// POST /subnets/:id/move — re-parent the network onto another block. Same
// gate as an edit: write-level callers move only networks they created.
router.post("/:id/move", requireOwnership("subnets"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const { blockId } = MoveSubnetSchema.parse(req.body);
    const before = await subnetService.getSubnet(id);
    assertInWriteScope(await resolveWriteScope(req, "subnets"), before, "move networks");
    res.json(await subnetService.moveSubnet(id, blockId, req.session?.username));
  } catch (err) {
    next(err);
  }
});

// DELETE /subnets/:id[?force=true]
// `force` deletes a network that still holds active reservations. It is an
// admin-equivalent override (users + roles fullwrite), not a subnets rung: a
// subnets:fullwrite network operator still gets the 409.
router.delete("/:id", requireOwnership("subnets"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const force = boolQuery(req.query.force);
    if (force && !callerIsAdminEquivalent(req)) {
      throw new AppError(403, "Only an administrator can delete a network that holds active reservations");
    }
    if (req.permissionLevel !== "fullwrite") {
      const existing = await subnetService.getSubnet(id);
      assertInWriteScope(await resolveWriteScope(req, "subnets"), existing, "delete networks");
    }
    await subnetService.deleteSubnet(id, req.session?.username, { force });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
