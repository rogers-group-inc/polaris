/**
 * src/api/routes/firmware.ts — the firmware repository (business rule 87).
 *
 * Two routers:
 *
 *   firmwareRouter       mounted at /server-settings/firmware, ABOVE the
 *                        blanket serverSettingsSystem=read gate (the
 *                        /server-settings/manufacturer-profiles precedent) so
 *                        a role holding only `firmware` reaches it.
 *   firmwareAssetRouter  mounted at /assets/:id/firmware-upgrade, BEFORE
 *                        /assets so the literal path is never an asset id.
 *
 * The Repository gates on the `firmware` key: read = look, write = images
 * and bindings. The asset side gates on `assets` (rule 43(g)): read = the
 * card, write = flash it now or book a flash for later (rule 93). Handlers are
 * thin; every rule lives in firmwareRepositoryService /
 * firmwareUpgradeService / firmwareScheduleService.
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import { prisma } from "../../db.js";
import multer from "multer";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { requirePermission, credentialUseActor } from "../middleware/permissions.js";
import { resolveWriteScope, assertInWriteScope } from "../../services/writeScopeService.js";
import { scopeAssetParam, scopeAssetIds } from "../middleware/writeScope.js";
import { recordCredentialUse } from "../../services/credentialUseAuditService.js";
import { requestActor } from "../middleware/auth.js";
import { AppError } from "../../utils/errors.js";
import { FIRMWARE_INCOMING_DIR } from "../../utils/paths.js";
import {
  FIRMWARE_ASSET_TYPES,
  FIRMWARE_MAX_IMAGE_BYTES,
  FIRMWARE_BINDING_SOURCES,
  getFirmwareTree,
  listImages,
  getImage,
  getImageDownload,
  registerUploadedImage,
  recordImageUploadFailure,
  discardIncomingUpload,
  setPrimaryImage,
  deleteImage,
  purgeModelImages,
  listBindings,
  upsertBinding,
  deleteBinding,
  listRecentRuns,
  listAssetsForNode,
} from "../../services/firmwareRepositoryService.js";
import {
  getUpgradeAvailability,
  startFirmwareUpgrade,
  recordFirmwareCredentialUse,
  getRun,
  getRunForAsset,
  listRunsForAsset,
  listActiveFirmwareRuns,
  abortFirmwareRun,
} from "../../services/firmwareUpgradeService.js";
import { addRunNoteToAsset, RUN_NOTE_MAX } from "../../services/firmwareRunFollowUpService.js";
import {
  getPendingSchedule,
  listSchedulesForAsset,
  createSchedule,
  updateSchedule,
  cancelSchedule,
  normalizeRecipients,
  MAX_RECIPIENTS,
} from "../../services/firmwareScheduleService.js";
import { notifySpecSchema, prepareNotify, rememberNotifyFor, defaultNotifyFor, notifyDialogDefaults, enforceRunNotifyPolicy } from "../../services/operationNotifyService.js";
import {
  MAX_GROUP_SIZE,
  MAX_CONCURRENCY,
  MAX_SPLIT_SIZE,
  resolveGroupSources,
  planGroup,
  planSplitGroups,
  gateNamesFor,
  createGroupSchedule,
  createSplitGroupSchedules,
  recordGroupCredentialUse,
  cancelGroupSchedule,
  listGroupSchedules,
  getGroupSchedule,
  activeGroupForAsset,
} from "../../services/firmwareGroupService.js";

// ─── Schemas ──────────────────────────────────────────────────────────────────

const AssetTypeSchema = z.enum(FIRMWARE_ASSET_TYPES);

const NodeAssetsQuerySchema = z.object({
  manufacturer: z.string().trim().min(1),
  assetType: AssetTypeSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  // The tree's "(no model)" node — a flag, because a query string drops an empty model.
  noModel: z.enum(["1", "true"]).optional().transform((v) => v !== undefined),
})
  .refine((q) => (q.model === undefined && !q.noModel) || q.assetType !== undefined, { message: "model needs assetType" })
  .refine((q) => !(q.model && q.noModel), { message: "model and noModel are exclusive" });

const ImageListQuerySchema = z.object({
  manufacturer: z.string().trim().min(1).optional(),
  assetType: AssetTypeSchema.optional(),
  model: z.string().optional(),
});

// Parsed from req.body AFTER multer has read the multipart text fields.
const ImageUploadFieldsSchema = z.object({
  manufacturer: z.string().trim().min(1, "manufacturer is required"),
  assetType: AssetTypeSchema,
  model: z.string().trim().min(1, "model is required").max(200),
  notes: z.string().trim().max(2000).optional(),
});

const ModelScopeSchema = z.object({
  manufacturer: z.string().trim().min(1),
  assetType: AssetTypeSchema,
  model: z.string().min(1).max(200),
});

const BindingUpsertSchema = z.object({
  manufacturer: z.string().trim().min(1),
  assetType: AssetTypeSchema.optional().nullable(),
  model: z.string().max(200).optional().nullable(),
  credentialId: z.string().guid().nullable(),
  // "integration-token" binds the discovering integration's FortiOS API token
  // (a firewall scope only; credentialId is then null).
  source: z.enum(FIRMWARE_BINDING_SOURCES).optional(),
});

const RunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.enum(["queued", "running", "succeeded", "failed", "unverified"]).optional(),
});

// The operator's optional note (rule 93, 2026-12-11): folded to one line and
// capped at 500 by the service (utils/operationNote) — this only bounds the
// raw text. null / "" clears it on a booking change.
const NoteSchema = z.string().max(2000).nullable().optional();

// `notifyEmails` (optional, may be empty): who is emailed that the flash
// started and how it ended (rule 93) — the dialog's "Email me" box.
const StartUpgradeSchema = z.object({
  imageId: z.string().guid({ message: "imageId is required — approve the image to push" }),
  notifyEmails: z.array(z.string().trim().max(254)).max(MAX_RECIPIENTS).optional(),
  // The dialog's To / Cc / Bcc picker + email channels (2026-11-09); wins over notifyEmails.
  notify: notifySpecSchema.optional(),
  note: NoteSchema,
});

const AbortRunSchema = z.object({
  reason: z.string().trim().max(200).optional(),
});

const RunNoteSchema = z.object({
  text: z.string().trim().min(1, "A note needs some text").max(RUN_NOTE_MAX),
});

// An absolute instant (the browser converts its local pick to ISO with an
// offset), so the booking means the same moment whatever zone reads it.
const ScheduledForSchema = z.string().datetime({ offset: true, message: "scheduledFor must be an ISO date-time with a zone offset" });
const RecipientsSchema = z.array(z.string().trim().max(254)).max(MAX_RECIPIENTS);

const CreateScheduleSchema = z.object({
  imageId: z.string().guid({ message: "imageId is required — approve the image to push" }),
  scheduledFor: ScheduledForSchema,
  // Plain addresses (the original shape) or the dialog's picker spec — one is needed.
  notifyEmails: RecipientsSchema.optional(),
  notify: notifySpecSchema.optional(),
  note: NoteSchema,
});

const UpdateScheduleSchema = z.object({
  imageId: z.string().guid().optional(),
  scheduledFor: ScheduledForSchema.optional(),
  notifyEmails: RecipientsSchema.optional(),
  notify: notifySpecSchema.optional(),
  note: NoteSchema,
}).refine((v) => v.imageId || v.scheduledFor || v.notifyEmails || v.notify || v.note !== undefined, { message: "Nothing to change" });

const ScheduleListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

// ─── Group upgrades (business rule 122) ──────────────────────────────────────

const GroupAssetIdsSchema = z.array(z.string().guid()).min(1, "Select at least one device").max(MAX_GROUP_SIZE, `A group upgrade can select at most ${MAX_GROUP_SIZE} devices`);

const GroupSelectionSchema = z.object({ assetIds: GroupAssetIdsSchema });

// `scheduledFor` or `startNow` (2026-12-10: "Upgrade now" books this instant);
// `notifyEmails` or the picker's `notify` spec — the service refuses neither.
const GroupWhenFields = {
  scheduledFor: ScheduledForSchema.optional(),
  startNow: z.boolean().default(false),
  concurrency: z.number().int().min(1).max(MAX_CONCURRENCY).default(1),
  notifyEmails: RecipientsSchema.optional(),
  notify: notifySpecSchema.optional(),
};

const CreateGroupSchema = z.object({
  assetIds: GroupAssetIdsSchema,
  ...GroupWhenFields,
  // The operator saw the single-device bookings this group supersedes.
  cancelIndividual: z.boolean().default(false),
});

const SplitAssetIdsSchema = z.array(z.string().guid()).min(1, "Select at least one device").max(MAX_SPLIT_SIZE, `Select at most ${MAX_SPLIT_SIZE} devices`);

const SplitSelectionSchema = z.object({ assetIds: SplitAssetIdsSchema });

const CreateSplitSchema = z.object({
  assetIds: SplitAssetIdsSchema,
  ...GroupWhenFields,
  // The gates whose superseded single-device bookings the operator saw.
  cancelIndividualGateIds: z.array(z.string().guid()).max(MAX_SPLIT_SIZE).default([]),
});

const GroupListQuerySchema = z.object({
  gateAssetId: z.string().guid().optional(),
  status: z.enum(["pending", "running", "completed", "cancelled", "missed", "refused"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try { await fn(req, res); } catch (err) { next(err); }
  };
}

function firstIssue(err: z.ZodError): string {
  return err.issues[0]?.message ?? "Invalid request";
}

// ─── Upload storage ───────────────────────────────────────────────────────────

// Disk, never memory: an image is up to 300 MiB (a FortiGate). Into FIRMWARE_DIR/.incoming
// (not os.tmpdir()) so the service's final rename is on one filesystem and
// atomic. The ceiling here is the FortiSwitch upload endpoint's own; multer
// answers LIMIT_FILE_SIZE before the handler sees anything.
const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try { mkdirSync(FIRMWARE_INCOMING_DIR, { recursive: true }); cb(null, FIRMWARE_INCOMING_DIR); }
      catch (err) { cb(err as Error, FIRMWARE_INCOMING_DIR); }
    },
    filename: (_req, _file, cb) => cb(null, `firmware-upload-${Date.now()}-${randomBytes(6).toString("hex")}`),
  }),
  limits: { fileSize: FIRMWARE_MAX_IMAGE_BYTES, files: 1 },
  // Notes the file's name as its part opens: an upload interrupted part-way
  // never gets a req.file, and its failure Event should still say which file.
  fileFilter: (req, file, cb) => {
    if (req.res) req.res.locals.firmwareUploadName = file.originalname;
    cb(null, true);
  },
});

function uploadSingle(field: string) {
  const mw = imageUpload.single(field);
  return (req: Request, res: Response, next: NextFunction) => {
    mw(req, res, (err: unknown) => {
      if (!err) return next();
      const code = (err as { code?: string }).code;
      if (code === "LIMIT_FILE_SIZE") return next(new AppError(413, `Firmware images are limited to ${Math.round(FIRMWARE_MAX_IMAGE_BYTES / 1_048_576)} MiB`));
      if (code === "LIMIT_FILE_COUNT" || code === "LIMIT_UNEXPECTED_FILE") return next(new AppError(400, `Send exactly one file in the "${field}" field`));
      next(err);
    });
  };
}

// Every way the upload can fail after the permission check — multer (too big,
// interrupted), the fields, the service (not an image, a duplicate, a backup
// being flashed, an unexpected error) — is recorded as an Event, then handed on
// to the shared error handler unchanged. 401 / 403 are refusals, not failed
// uploads, and are not recorded.
function recordUploadFailure(err: unknown, req: Request, res: Response, next: NextFunction) {
  const status = err instanceof AppError ? err.httpStatus : 500;
  if (status === 401 || status === 403) return next(err);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const declared = Number(req.headers["content-length"]);
  recordImageUploadFailure({
    manufacturer: str(body.manufacturer),
    assetType: str(body.assetType),
    model: str(body.model),
    filename: req.file?.originalname ?? str(res.locals.firmwareUploadName),
    declaredBytes: Number.isFinite(declared) && declared > 0 ? declared : null,
    httpStatus: status,
    message: err instanceof Error ? err.message : String(err),
    // Aborted before the body's end — NOT `destroyed`, which every request is
    // once it has been read through, a completed upload included.
    interrupted: req.readableAborted,
    actor: requestActor(req) ?? null,
  }).finally(() => next(err));
}

// ─── /server-settings/firmware ────────────────────────────────────────────────

export const firmwareRouter: Router = Router();

firmwareRouter.get("/tree", requirePermission("firmware", "read"), handle(async (_req, res) => {
  res.json(await getFirmwareTree());
}));

// The asset-count slide-in on a tree node. Names devices, so it takes
// `assets:read` as well as the Repository's own key: a role that may see the
// tree's counts but not the inventory gets the counts only.
firmwareRouter.get("/assets", requirePermission("firmware", "read"), requirePermission("assets", "read"), handle(async (req, res) => {
  const q = NodeAssetsQuerySchema.safeParse(req.query);
  if (!q.success) throw new AppError(400, firstIssue(q.error));
  const list = await listAssetsForNode(q.data);
  // The FortiGate column: a device deleted between the two reads is not worth failing the list over.
  const gates = await gateNamesFor(list.assets.map((a) => a.id)).catch((): Record<string, string | null> => ({}));
  res.json({ ...list, assets: list.assets.map((a) => ({ ...a, gateName: gates[a.id] ?? null })) });
}));

firmwareRouter.get("/images", requirePermission("firmware", "read"), handle(async (req, res) => {
  const q = ImageListQuerySchema.safeParse(req.query);
  if (!q.success) throw new AppError(400, firstIssue(q.error));
  res.json({ images: await listImages(q.data) });
}));

firmwareRouter.post("/images", requirePermission("firmware", "write"), uploadSingle("file"), handle(async (req, res) => {
  if (!req.file) throw new AppError(400, "Missing 'file' upload");
  const fields = ImageUploadFieldsSchema.safeParse(req.body ?? {});
  if (!fields.success) {
    await discardIncomingUpload(req.file.path);
    throw new AppError(400, firstIssue(fields.error));
  }
  const result = await registerUploadedImage({
    tmpPath: req.file.path,
    originalName: req.file.originalname,
    sizeBytes: req.file.size,
    manufacturer: fields.data.manufacturer,
    assetType: fields.data.assetType,
    model: fields.data.model,
    notes: fields.data.notes ?? null,
    actor: requestActor(req) ?? null,
  });
  res.status(201).json(result);
}), recordUploadFailure);

firmwareRouter.get("/images/:id", requirePermission("firmware", "read"), handle(async (req, res) => {
  res.json({ image: await getImage(String(req.params.id)) });
}));

// The image bytes, as an attachment. `read`, not `write`: a role that may see
// the Repository may take a copy of what is in it (the MIB download precedent).
// Streamed from disk — an image is up to 300 MiB. `dotfiles: "allow"` because
// FIRMWARE_DIR may sit under a dot-directory (a worktree, a hidden data dir).
firmwareRouter.get("/images/:id/download", requirePermission("firmware", "read"), handle(async (req, res) => {
  const file = await getImageDownload(String(req.params.id));
  res.attachment(file.filename);
  await new Promise<void>((resolveSend, rejectSend) => {
    res.sendFile(file.absPath, { dotfiles: "allow", headers: { "Content-Type": "application/octet-stream" } }, (err) => {
      if (err && !res.headersSent) rejectSend(err); else resolveSend();
    });
  });
}));

firmwareRouter.post("/images/:id/make-primary", requirePermission("firmware", "write"), handle(async (req, res) => {
  res.json({ image: await setPrimaryImage(String(req.params.id), requestActor(req) ?? null) });
}));

firmwareRouter.delete("/images/:id", requirePermission("firmware", "write"), handle(async (req, res) => {
  await deleteImage(String(req.params.id), requestActor(req) ?? null);
  res.status(204).end();
}));

// Body, not path params: a model string carries spaces and slashes.
firmwareRouter.post("/models/purge", requirePermission("firmware", "write"), handle(async (req, res) => {
  const body = ModelScopeSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  res.json(await purgeModelImages(body.data, requestActor(req) ?? null));
}));

firmwareRouter.get("/bindings", requirePermission("firmware", "read"), handle(async (_req, res) => {
  res.json({ bindings: await listBindings() });
}));

firmwareRouter.put("/bindings", requirePermission("firmware", "write"), handle(async (req, res) => {
  const body = BindingUpsertSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const binding = await upsertBinding({ ...body.data, actor: requestActor(req) ?? null });
  // Rule 112: the login is now sent to every device in the binding's scope.
  if (body.data.credentialId) {
    const scope = [body.data.manufacturer, body.data.assetType, body.data.model].filter(Boolean).join(" › ");
    await recordCredentialUse(credentialUseActor(req), "firmware.binding", [
      { credentialId: body.data.credentialId, destination: `every ${scope} device flashed from the Repository` },
    ]);
  }
  res.json({ binding });
}));

firmwareRouter.delete("/bindings/:id", requirePermission("firmware", "write"), handle(async (req, res) => {
  await deleteBinding(String(req.params.id), requestActor(req) ?? null);
  res.status(204).end();
}));

firmwareRouter.get("/runs", requirePermission("firmware", "read"), handle(async (req, res) => {
  const q = RunsQuerySchema.safeParse(req.query);
  if (!q.success) throw new AppError(400, firstIssue(q.error));
  res.json({ runs: await listRecentRuns(q.data) });
}));

firmwareRouter.get("/runs/:id", requirePermission("firmware", "read"), handle(async (req, res) => {
  res.json({ run: await getRun(String(req.params.id)) });
}));

// ─── /assets/:id/firmware-upgrade ─────────────────────────────────────────────

export const firmwareAssetRouter: Router = Router({ mergeParams: true });

// The asset's Firmware card is part of the asset: every read here is
// `assets:read`, so whoever can open the asset — and so whoever may flash it —
// sees the card, its run history and a run's progress without also holding
// the Repository key. Flashing itself is `assets:write` (operator decision,
// 2026-09-26: whoever may edit an asset may upgrade it); the `firmware` key
// governs the repository, not the device.
firmwareAssetRouter.get("/", requirePermission("assets", "read"), handle(async (req, res) => {
  const assetId = String(req.params.id);
  const [availability, schedule, group] = await Promise.all([getUpgradeAvailability(assetId), getPendingSchedule(assetId), activeGroupForAsset(assetId)]);
  res.json({ ...availability, schedule, group });
}));

// Flashing a device. 202 — the run is watched, not awaited.
firmwareAssetRouter.post("/", requirePermission("assets", "write"), scopeAssetParam("assets", "upgrade the firmware of devices"), handle(async (req, res) => {
  const body = StartUpgradeSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const assetId = String(req.params.id);
  // Validated (channels, a To that reaches someone) BEFORE anything is flashed.
  // Rule 217: with the install's policy on, no recipients is refused or
  // filled from the policy's always-notify list.
  const who = await enforceRunNotifyPolicy(assetId, body.data.notify
    ? await prepareNotify(assetId, body.data.notify)
    : { notifyEmails: normalizeRecipients(body.data.notifyEmails ?? [], { allowEmpty: true }) });
  const run = await startFirmwareUpgrade({ assetId, imageId: body.data.imageId, actor: requestActor(req) ?? "unknown", note: body.data.note, ...who });
  // The caller's next upgrade dialog pre-fills this.
  if (body.data.notify) await rememberNotifyFor(req.session?.userId, "firmware", body.data.notify);
  await recordFirmwareCredentialUse(String(req.params.id), credentialUseActor(req));
  res.status(202).json({ run });
}));

firmwareAssetRouter.get("/runs", requirePermission("assets", "read"), handle(async (req, res) => {
  const q = RunsQuerySchema.safeParse(req.query);
  if (!q.success) throw new AppError(400, firstIssue(q.error));
  res.json({ runs: await listRunsForAsset(String(req.params.id), q.data.limit ?? 20) });
}));

// One run of THIS asset, with its log — what the card polls while a flash is
// live and what View log opens. 404 when the run belongs to another asset, so
// an assets:read caller cannot read any run by guessing an id.
firmwareAssetRouter.get("/runs/:runId", requirePermission("assets", "read"), handle(async (req, res) => {
  res.json({ run: await getRunForAsset(String(req.params.id), String(req.params.runId)) });
}));

// Stop a live flash (business rule 138) — the nav bar's Abort. `assets:write`,
// the grant that starts one. Answers once the run has ended (or the settle
// cap passed), with the run as it ended; 409 when it already had.
firmwareAssetRouter.post("/runs/:runId/abort", requirePermission("assets", "write"), scopeAssetParam("assets", "abort firmware upgrades on devices"), handle(async (req, res) => {
  const body = AbortRunSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const run = await abortFirmwareRun(String(req.params.runId), requestActor(req) ?? "unknown", { assetId: String(req.params.id), reason: body.data.reason });
  res.json({ run });
}));

// An operator's note about a run, appended to the ASSET's Notes (the General
// tab / edit modal field) with a header naming the run — the Recent Upgrades
// row menu's Add notes. `assets:write` + write scope: it edits the asset.
firmwareAssetRouter.post("/runs/:runId/note", requirePermission("assets", "write"), scopeAssetParam("assets", "add notes to devices"), handle(async (req, res) => {
  const body = RunNoteSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const out = await addRunNoteToAsset({ assetId: String(req.params.id), runId: String(req.params.runId), text: body.data.text, actor: requestActor(req) ?? "unknown" });
  res.json(out);
}));

// ─── /assets/firmware-runs (business rule 138) ───────────────────────────────

export const firmwareRunsRouter: Router = Router();

// Every queued / running flash — polled by the nav bar beside the running
// discoveries. `assets:read`: whoever can open the asset can watch its flash.
firmwareRunsRouter.get("/active", requirePermission("assets", "read"), handle(async (_req, res) => {
  res.json({ runs: await listActiveFirmwareRuns() });
}));

// ─── Scheduled upgrades (business rule 93) ───────────────────────────────────
// Booking, changing and cancelling are `assets:write` — the same grant as
// flashing now, because a booking IS a flash, approved by name, deferred.

firmwareAssetRouter.get("/schedules", requirePermission("assets", "read"), handle(async (req, res) => {
  const q = ScheduleListQuerySchema.safeParse(req.query);
  if (!q.success) throw new AppError(400, firstIssue(q.error));
  res.json({ schedules: await listSchedulesForAsset(String(req.params.id), q.data.limit ?? 20) });
}));

// What the upgrade dialog opens with: the caller's last recipients + channels
// (else themselves), and the picker's catalogue (regions, roles, tags, users,
// email channels) — at assets:write, the grant the dialog itself needs.
firmwareAssetRouter.get("/schedules/defaults", requirePermission("assets", "write"), handle(async (req, res) => {
  res.json({ ...(await notifyDialogDefaults(req.session?.userId ?? null, "firmware")), maxRecipients: MAX_RECIPIENTS });
}));

firmwareAssetRouter.post("/schedules", requirePermission("assets", "write"), scopeAssetParam("assets", "schedule firmware upgrades on devices"), handle(async (req, res) => {
  const body = CreateScheduleSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const schedule = await createSchedule({
    assetId: String(req.params.id),
    imageId: body.data.imageId,
    scheduledFor: new Date(body.data.scheduledFor),
    notifyEmails: body.data.notifyEmails,
    notify: body.data.notify,
    note: body.data.note,
    actor: requestActor(req) ?? "unknown",
  });
  await recordFirmwareCredentialUse(String(req.params.id), credentialUseActor(req));
  if (body.data.notify) await rememberNotifyFor(req.session?.userId, "firmware", body.data.notify);
  res.status(201).json({ schedule });
}));

firmwareAssetRouter.patch("/schedules/:scheduleId", requirePermission("assets", "write"), scopeAssetParam("assets", "change firmware schedules on devices"), handle(async (req, res) => {
  const body = UpdateScheduleSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const schedule = await updateSchedule({
    assetId: String(req.params.id),
    scheduleId: String(req.params.scheduleId),
    scheduledFor: body.data.scheduledFor ? new Date(body.data.scheduledFor) : undefined,
    notifyEmails: body.data.notifyEmails,
    notify: body.data.notify,
    imageId: body.data.imageId,
    note: body.data.note,
    actor: requestActor(req) ?? "unknown",
  });
  if (body.data.notify) await rememberNotifyFor(req.session?.userId, "firmware", body.data.notify);
  res.json({ schedule });
}));

firmwareAssetRouter.delete("/schedules/:scheduleId", requirePermission("assets", "write"), scopeAssetParam("assets", "cancel firmware schedules on devices"), handle(async (req, res) => {
  const schedule = await cancelSchedule(String(req.params.id), String(req.params.scheduleId), requestActor(req) ?? "unknown");
  res.json({ schedule });
}));

// ─── /assets/firmware-groups (business rule 122) ─────────────────────────────
// A group upgrade flashes devices, so booking and cancelling it are
// `assets:write` like a single-device flash (rule 43(g)); reading the grouping
// and a group's progress is `assets:read`. The preview is `assets:write`: it
// is the booking dialog's own read and names credential gaps.

export const firmwareGroupRouter: Router = Router();

// Which FortiGate each selected device sits under — the Assets bulk bar's
// Upgrade button turns red when the selection spans more than one.
firmwareGroupRouter.post("/sources", requirePermission("assets", "read"), handle(async (req, res) => {
  const body = GroupSelectionSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  res.json(await resolveGroupSources(body.data.assetIds));
}));

firmwareGroupRouter.post("/preview", requirePermission("assets", "write"), scopeAssetIds("assets", "upgrade the firmware of devices", (r) => ((r.body && r.body.assetIds) || [])), handle(async (req, res) => {
  const body = GroupSelectionSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  res.json({
    plan: await planGroup(body.data.assetIds),
    // The group dialog has no picker: the device-free addresses of the caller's last firmware recipients.
    defaults: { notifyEmails: (await defaultNotifyFor(req.session?.userId ?? null, "firmware")).notifyEmails, maxRecipients: MAX_RECIPIENTS, maxConcurrency: MAX_CONCURRENCY },
  });
}));

// The Repository device list's booking dialog (rule 122(i)): the selection
// split by FortiGate, a plan per gate, plus the recipient picker's defaults
// and the rule 217 policy the dialog shows read-only.
firmwareGroupRouter.post("/split-preview", requirePermission("assets", "write"), scopeAssetIds("assets", "upgrade the firmware of devices", (r) => ((r.body && r.body.assetIds) || [])), handle(async (req, res) => {
  const body = SplitSelectionSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const [split, notify] = await Promise.all([
    planSplitGroups(body.data.assetIds),
    notifyDialogDefaults(req.session?.userId ?? null, "firmware"),
  ]);
  res.json({ ...split, notify: { ...notify, maxRecipients: MAX_RECIPIENTS }, maxConcurrency: MAX_CONCURRENCY });
}));

// Books one group per FortiGate; each gate's outcome is reported on its own.
firmwareGroupRouter.post("/split", requirePermission("assets", "write"), scopeAssetIds("assets", "upgrade the firmware of devices", (r) => ((r.body && r.body.assetIds) || [])), handle(async (req, res) => {
  const body = CreateSplitSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const d = body.data;
  const result = await createSplitGroupSchedules({
    assetIds: d.assetIds,
    scheduledFor: d.scheduledFor ? new Date(d.scheduledFor) : undefined,
    startNow: d.startNow,
    concurrency: d.concurrency,
    notifyEmails: d.notifyEmails,
    notify: d.notify,
    cancelIndividualGateIds: d.cancelIndividualGateIds,
    actor: requestActor(req) ?? "unknown",
  });
  const booked = result.outcomes.filter((o) => o.group);
  if (booked.length) {
    await recordGroupCredentialUse(booked.flatMap((o) => o.includedAssetIds), credentialUseActor(req));
    if (d.notify) await rememberNotifyFor(req.session?.userId, "firmware", d.notify);
  }
  res.status(booked.length ? 201 : 200).json(result);
}));

firmwareGroupRouter.get("/", requirePermission("assets", "read"), handle(async (req, res) => {
  const q = GroupListQuerySchema.safeParse(req.query);
  if (!q.success) throw new AppError(400, firstIssue(q.error));
  res.json({ groups: await listGroupSchedules(q.data) });
}));

firmwareGroupRouter.post("/", requirePermission("assets", "write"), scopeAssetIds("assets", "upgrade the firmware of devices", (r) => ((r.body && r.body.assetIds) || [])), handle(async (req, res) => {
  const body = CreateGroupSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, firstIssue(body.error));
  const { group, plan } = await createGroupSchedule({
    assetIds: body.data.assetIds,
    scheduledFor: body.data.scheduledFor ? new Date(body.data.scheduledFor) : undefined,
    startNow: body.data.startNow,
    concurrency: body.data.concurrency,
    notifyEmails: body.data.notifyEmails,
    notify: body.data.notify,
    cancelIndividual: body.data.cancelIndividual,
    actor: requestActor(req) ?? "unknown",
  });
  await recordGroupCredentialUse(plan.included.map((m) => m.assetId), credentialUseActor(req));
  if (body.data.notify) await rememberNotifyFor(req.session?.userId, "firmware", body.data.notify);
  res.status(201).json({ group });
}));

firmwareGroupRouter.get("/:groupId", requirePermission("assets", "read"), handle(async (req, res) => {
  res.json({ group: await getGroupSchedule(String(req.params.groupId)) });
}));

// Cancel a pending group, or stop a running one (in-flight flashes finish).
firmwareGroupRouter.delete("/:groupId", requirePermission("assets", "write"), handle(async (req, res) => {
  // Business rule 141 (e): a group booking is its creator's (or Full Read-Write's).
  const scope = await resolveWriteScope(req, "assets");
  if (scope.kind !== "all") {
    const group = await prisma.firmwareGroupSchedule.findUnique({ where: { id: String(req.params.groupId) }, select: { createdBy: true } });
    if (group) assertInWriteScope(scope, { createdBy: group.createdBy, tags: [] }, "cancel group upgrades");
  }
  res.json({ group: await cancelGroupSchedule(String(req.params.groupId), requestActor(req) ?? "unknown") });
}));
