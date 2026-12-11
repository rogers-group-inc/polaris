/**
 * src/services/firmwareRepositoryService.ts — the firmware repository
 * (Server Settings → Repository; business rule 87).
 *
 * Owns three things and their invariants:
 *
 *   THE TREE. manufacturer › device type (switch / access_point / firewall) › model,
 *   built from the assets that exist plus the model nodes that hold images.
 *   A node with images and no assets is ORPHANED — flagged, never hidden, so
 *   the operator sees the images are still on disk.
 *
 *   IMAGES. One `.out` per row, bytes under FIRMWARE_DIR. A model node keeps
 *   TWO: a new upload becomes `primary`, the displaced primary becomes
 *   `backup`, and the displaced backup is removed by the rotation. The
 *   operator can swap the two. Identity — platform, version — is parsed from
 *   the image header; the model node is only where it is filed. Matching a
 *   device is by PLATFORM (the serial-prefix token), and only a PRIMARY image
 *   is offered unasked; the backup is offered as a named alternative when it
 *   is also strictly newer.
 *
 *   BINDINGS. Which device-admin login (an `http` Credential, authMode
 *   "form") signs in — or, on a FortiGate, which FortiOS API token: a
 *   `restapi` Credential, or the discovering integration's own token
 *   (`source: "integration-token"`) — at manufacturer, device-type or model scope; the most
 *   specific scope with a LIVE credential wins, and a binding whose credential
 *   was deleted falls through instead of shadowing a wider one (the rule-49
 *   posture: absent is not an error).
 *
 * Nothing here writes Asset. Nothing here talks to a device.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { normalizeManufacturer } from "../utils/manufacturerNormalize.js";
import { FIRMWARE_DIR, FIRMWARE_INCOMING_DIR } from "../utils/paths.js";
import {
  identifyFirmwareImage,
  formatFirmwareVersion,
  compareFirmwareVersions,
  isStrictlyNewer,
  parseFirmwareVersion,
  platformFromSerial,
  IMAGE_HEADER_BYTES,
  type FirmwareVersion,
} from "../utils/firmwareVersion.js";
import { getCredential } from "./credentialService.js";
import { isDeviceLoginCredential, type HttpAuthConfig } from "../utils/httpCheck.js";
import { restApiCredentialAuth } from "../utils/fortinetRestCredential.js";
import { logEvent } from "./eventLogService.js";
import { engineKindForType, engineFor } from "./firmwareEngines/index.js";
import { listAssetTypes } from "./assetTypeService.js";
import { logger } from "../utils/logger.js";

export const FIRMWARE_ASSET_TYPES = ["switch", "access_point", "firewall"] as const;
export type FirmwareAssetType = (typeof FIRMWARE_ASSET_TYPES)[number];
/**
 * Per device type: 100 MiB is the FortiSwitch upload endpoint's own ceiling
 * (and ample for a FortiAP); a FortiGate image runs to ~250 MB.
 */
const FIRMWARE_MAX_IMAGE_BYTES_BY_TYPE: Record<FirmwareAssetType, number> = {
  switch: 104_857_600,
  access_point: 104_857_600,
  firewall: 314_572_800,
};
/** The largest of the per-type ceilings — what the upload route accepts at all. */
export const FIRMWARE_MAX_IMAGE_BYTES = Math.max(...Object.values(FIRMWARE_MAX_IMAGE_BYTES_BY_TYPE));
type FirmwareImageRole = "primary" | "backup";

function isFirmwareAssetType(v: unknown): v is FirmwareAssetType {
  return v === "switch" || v === "access_point" || v === "firewall";
}

/**
 * What a binding signs in with. `credential` is a stored Credential — a
 * device-admin `form` login on any type, or a `restapi` token on a FortiGate;
 * `integration-token` is the FortiOS API token of the integration that
 * discovered the gate (FortiGate bindings only — a CHECK in the migration).
 */
export const FIRMWARE_BINDING_SOURCES = ["credential", "integration-token"] as const;
export type FirmwareBindingSource = (typeof FIRMWARE_BINDING_SOURCES)[number];
const INTEGRATION_TOKEN_LABEL = "Integration API token";

function mibLabel(bytes: number): string {
  return `${Math.round(bytes / 1_048_576)} MiB`;
}

// ─── Shapes ───────────────────────────────────────────────────────────────────

export interface FirmwareImageRow {
  id: string;
  manufacturer: string;
  assetType: string;
  model: string;
  platform: string | null;
  version: FirmwareVersion | null;
  versionLabel: string;
  build: number | null;
  parsedFrom: string;
  role: FirmwareImageRole;
  filename: string;
  sizeBytes: number;
  sha256: string;
  notes: string | null;
  uploadedBy: string | null;
  uploadedAt: Date;
  /** The bytes are gone from disk (a restore without data/firmware, a bad volume). */
  fileMissing: boolean;
  warnings: string[];
}

export interface FirmwareBindingRef {
  id: string;
  source: FirmwareBindingSource;
  credentialId: string | null;
  /** The credential's name, or "Integration API token". */
  credentialName: string | null;
  /** The credential was deleted; resolution skips this row. */
  stale: boolean;
}

export interface EffectiveBinding {
  source: FirmwareBindingSource;
  /** Null for an integration-token binding. */
  credentialId: string | null;
  credentialName: string;
  scope: "manufacturer" | "assetType" | "model";
}

interface FirmwareModelNode {
  model: string;
  assetCount: number;
  orphaned: boolean;
  images: FirmwareImageRow[];
  binding: FirmwareBindingRef | null;
  effectiveBinding: EffectiveBinding | null;
}

interface FirmwareTypeNode {
  assetType: string;
  label: string;
  engine: string | null;
  assetCount: number;
  binding: FirmwareBindingRef | null;
  effectiveBinding: EffectiveBinding | null;
  models: FirmwareModelNode[];
}

interface FirmwareManufacturerNode {
  name: string;
  assetCount: number;
  binding: FirmwareBindingRef | null;
  effectiveBinding: EffectiveBinding | null;
  assetTypes: FirmwareTypeNode[];
}

export interface FirmwareTree {
  manufacturers: FirmwareManufacturerNode[];
}

type ImageRecord = {
  id: string; manufacturer: string; assetType: string; model: string; platform: string | null;
  versionMajor: number | null; versionMinor: number | null; versionPatch: number | null; build: number | null;
  versionLabel: string; parsedFrom: string; role: string; filename: string; sizeBytes: number; sha256: string;
  storagePath: string; notes: string | null; uploadedBy: string | null; uploadedAt: Date;
};

type BindingRecord = {
  id: string; manufacturer: string; assetType: string | null; model: string | null; credentialId: string | null;
  source?: string | null;
  credential?: { id: string; name: string; type?: string } | null;
};

function sourceOf(b: BindingRecord): FirmwareBindingSource {
  return b.source === "integration-token" ? "integration-token" : "credential";
}

/** A binding that names something live — an integration token always does; a credential binding only while its credential exists. */
function bindingIsLive(b: BindingRecord): boolean {
  return sourceOf(b) === "integration-token" || (!!b.credentialId && !!b.credential);
}

function effectiveOf(b: BindingRecord, scope: EffectiveBinding["scope"]): EffectiveBinding {
  return sourceOf(b) === "integration-token"
    ? { source: "integration-token", credentialId: null, credentialName: INTEGRATION_TOKEN_LABEL, scope }
    : { source: "credential", credentialId: b.credentialId, credentialName: b.credential?.name ?? "", scope };
}

function versionOf(r: { versionMajor: number | null; versionMinor: number | null; versionPatch: number | null; build: number | null }): FirmwareVersion | null {
  if (r.versionMajor === null) return null;
  const v: FirmwareVersion = { major: r.versionMajor };
  if (r.versionMinor !== null) v.minor = r.versionMinor;
  if (r.versionPatch !== null) v.patch = r.versionPatch;
  if (r.build !== null) v.build = r.build;
  return v;
}

/** Warnings an image carries wherever it is shown — why it may never be offered. */
function imageWarnings(r: ImageRecord, platformsUnderModel?: Set<string>): string[] {
  const out: string[] = [];
  if (!r.platform) out.push("Only the file name was readable, so no platform is known — this image will not be offered to any device.");
  else if (platformsUnderModel && platformsUnderModel.size > 0 && !platformsUnderModel.has(r.platform)) {
    out.push(`No asset under this model carries serial prefix ${r.platform}.`);
  }
  return out;
}

function toRow(r: ImageRecord, fileMissing = false, platformsUnderModel?: Set<string>): FirmwareImageRow {
  return {
    id: r.id,
    manufacturer: r.manufacturer,
    assetType: r.assetType,
    model: r.model,
    platform: r.platform,
    version: versionOf(r),
    versionLabel: r.versionLabel,
    build: r.build,
    parsedFrom: r.parsedFrom,
    role: r.role === "backup" ? "backup" : "primary",
    filename: r.filename,
    sizeBytes: r.sizeBytes,
    sha256: r.sha256,
    notes: r.notes,
    uploadedBy: r.uploadedBy,
    uploadedAt: r.uploadedAt,
    fileMissing,
    warnings: imageWarnings(r, platformsUnderModel),
  };
}

function bindingRef(b: BindingRecord | undefined): FirmwareBindingRef | null {
  if (!b) return null;
  const source = sourceOf(b);
  return {
    id: b.id,
    source,
    credentialId: b.credentialId,
    credentialName: source === "integration-token" ? INTEGRATION_TOKEN_LABEL : (b.credential?.name ?? null),
    stale: source === "credential" && b.credentialId === null,
  };
}

function nodeKey(manufacturer: string, assetType: string | null, model: string | null): string {
  return [manufacturer, assetType ?? "", model ?? ""].join("\u0000");
}

// ─── Disk ─────────────────────────────────────────────────────────────────────

/** Absolute path of an image's bytes, refused when the stored path escapes FIRMWARE_DIR. */
export function resolveImagePath(storagePath: string): string {
  const abs = resolve(FIRMWARE_DIR, storagePath);
  if (abs !== FIRMWARE_DIR && !abs.startsWith(FIRMWARE_DIR + sep)) {
    throw new AppError(500, "Firmware image path escapes the repository directory");
  }
  return abs;
}

async function fileExists(p: string): Promise<boolean> {
  try { await stat(p); return true; } catch { return false; }
}

async function sha256OfFile(p: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    createReadStream(p).on("data", (c) => h.update(c)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });
}

async function readHead(p: string): Promise<Buffer> {
  const fh = await open(p, "r");
  try {
    const buf = Buffer.alloc(IMAGE_HEADER_BYTES);
    const { bytesRead } = await fh.read(buf, 0, IMAGE_HEADER_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

// ─── The tree ─────────────────────────────────────────────────────────────────

async function typeLabels(): Promise<Map<string, string>> {
  try {
    const defs = await listAssetTypes();
    return new Map(defs.map((d: { name: string; label: string }) => [d.name, d.label]));
  } catch {
    return new Map([["switch", "Switch"], ["access_point", "Access Point"], ["firewall", "Firewall"]]);
  }
}

/**
 * Whether a binding can sign in to a device of `assetType`. A form login fits
 * every type; a token — the integration's, or a `restapi` credential — only a
 * FortiGate (null type = a manufacturer-wide node, which a token never is).
 */
function bindingFitsType(b: BindingRecord, assetType: string | null): boolean {
  const isToken = sourceOf(b) === "integration-token" || b.credential?.type === "restapi";
  return !isToken || assetType === "firewall";
}

/**
 * The whole Repository tab in one read: two groupBys (assets, images) and one
 * small findMany (bindings). The fold is in memory; at 2000 assets the asset
 * groupBy returns a couple of hundred (manufacturer, type, model) rows.
 */
export async function getFirmwareTree(): Promise<FirmwareTree> {
  const [assetGroups, images, bindings, labels] = await Promise.all([
    prisma.asset.groupBy({
      by: ["manufacturer", "assetType", "model"],
      where: { assetType: { in: [...FIRMWARE_ASSET_TYPES] }, manufacturer: { not: null }, status: { not: "decommissioned" } },
      _count: { _all: true },
    }),
    prisma.firmwareImage.findMany({ orderBy: [{ role: "asc" }, { uploadedAt: "desc" }] }),
    prisma.firmwareCredentialBinding.findMany({ include: { credential: { select: { id: true, name: true, type: true } } } }),
    typeLabels(),
  ]);

  // Serial prefixes per model node, for the "no asset carries this prefix" warning.
  const platformsByNode = await platformsPerModelNode();

  const bindingByKey = new Map<string, BindingRecord>();
  for (const b of bindings) bindingByKey.set(nodeKey(b.manufacturer, b.assetType, b.model), b as BindingRecord);

  type MfrAcc = { name: string; types: Map<string, { models: Map<string, { assetCount: number; images: ImageRecord[] }> }> };
  const mfrs = new Map<string, MfrAcc>();
  const mfr = (name: string): MfrAcc => {
    let m = mfrs.get(name);
    if (!m) { m = { name, types: new Map() }; mfrs.set(name, m); }
    return m;
  };
  const model = (m: MfrAcc, type: string, name: string) => {
    let t = m.types.get(type);
    if (!t) { t = { models: new Map() }; m.types.set(type, t); }
    let md = t.models.get(name);
    if (!md) { md = { assetCount: 0, images: [] }; t.models.set(name, md); }
    return md;
  };

  for (const g of assetGroups) {
    if (!g.manufacturer) continue;
    // An asset with no model still needs a place to be counted — its images
    // would be filed under "(no model)" if the operator wanted them.
    const md = model(mfr(g.manufacturer), g.assetType, g.model ?? "");
    md.assetCount += g._count._all;
  }
  for (const img of images) {
    model(mfr(img.manufacturer), img.assetType, img.model).images.push(img as ImageRecord);
  }

  const effectiveFor = (manufacturer: string, assetType: string | null, modelName: string | null): EffectiveBinding | null => {
    const tiers: Array<[BindingRecord | undefined, EffectiveBinding["scope"]]> = [
      [modelName !== null && assetType !== null ? bindingByKey.get(nodeKey(manufacturer, assetType, modelName)) : undefined, "model"],
      [assetType !== null ? bindingByKey.get(nodeKey(manufacturer, assetType, null)) : undefined, "assetType"],
      [bindingByKey.get(nodeKey(manufacturer, null, null)), "manufacturer"],
    ];
    for (const [b, scope] of tiers) {
      // A token kind only signs in to a FortiGate: on a switch / AP node it
      // is skipped, exactly as resolveFirmwareCredential skips it.
      if (b && bindingIsLive(b) && bindingFitsType(b, assetType)) return effectiveOf(b, scope);
    }
    return null;
  };

  const manufacturers: FirmwareManufacturerNode[] = [];
  for (const m of Array.from(mfrs.values()).sort((a, b) => a.name.localeCompare(b.name))) {
    const assetTypes: FirmwareTypeNode[] = [];
    for (const type of FIRMWARE_ASSET_TYPES) {
      const t = m.types.get(type);
      if (!t) continue;
      const models: FirmwareModelNode[] = [];
      for (const [name, md] of Array.from(t.models.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
        const platforms = platformsByNode.get(nodeKey(m.name, type, name));
        models.push({
          model: name,
          assetCount: md.assetCount,
          orphaned: md.assetCount === 0 && md.images.length > 0,
          images: md.images
            .sort((a, b) => (a.role === b.role ? b.uploadedAt.getTime() - a.uploadedAt.getTime() : a.role === "primary" ? -1 : 1))
            .map((img) => toRow(img, false, platforms)),
          binding: bindingRef(bindingByKey.get(nodeKey(m.name, type, name))),
          effectiveBinding: effectiveFor(m.name, type, name),
        });
      }
      assetTypes.push({
        assetType: type,
        label: labels.get(type) ?? type,
        engine: engineKindForType(m.name, type),
        assetCount: models.reduce((n, x) => n + x.assetCount, 0),
        binding: bindingRef(bindingByKey.get(nodeKey(m.name, type, null))),
        effectiveBinding: effectiveFor(m.name, type, null),
        models,
      });
    }
    manufacturers.push({
      name: m.name,
      assetCount: assetTypes.reduce((n, x) => n + x.assetCount, 0),
      binding: bindingRef(bindingByKey.get(nodeKey(m.name, null, null))),
      effectiveBinding: effectiveFor(m.name, null, null),
      assetTypes,
    });
  }
  return { manufacturers };
}

/** Serial prefixes present under each (manufacturer, type, model) node — one select, tight columns. */
async function platformsPerModelNode(): Promise<Map<string, Set<string>>> {
  const rows = await prisma.asset.findMany({
    where: { assetType: { in: [...FIRMWARE_ASSET_TYPES] }, manufacturer: { not: null }, serialNumber: { not: null }, status: { not: "decommissioned" } },
    select: { manufacturer: true, assetType: true, model: true, serialNumber: true },
  });
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const p = platformFromSerial(r.serialNumber);
    if (!p || !r.manufacturer) continue;
    const k = nodeKey(r.manufacturer, r.assetType, r.model ?? "");
    let s = out.get(k);
    if (!s) { s = new Set(); out.set(k, s); }
    s.add(p);
  }
  return out;
}

// ─── Images ───────────────────────────────────────────────────────────────────

export async function listImages(filter: { manufacturer?: string; assetType?: string; model?: string } = {}): Promise<FirmwareImageRow[]> {
  const where: Record<string, unknown> = {};
  if (filter.manufacturer) where.manufacturer = normalizeManufacturer(filter.manufacturer);
  if (filter.assetType) where.assetType = filter.assetType;
  if (filter.model !== undefined) where.model = filter.model;
  const rows = await prisma.firmwareImage.findMany({ where, orderBy: [{ manufacturer: "asc" }, { assetType: "asc" }, { model: "asc" }, { role: "asc" }] });
  const out: FirmwareImageRow[] = [];
  for (const r of rows) out.push(toRow(r as ImageRecord, !(await fileExists(resolveImagePath(r.storagePath)))));
  return out;
}

export async function getImage(id: string): Promise<FirmwareImageRow> {
  const r = await prisma.firmwareImage.findUnique({ where: { id } });
  if (!r) throw new AppError(404, "Firmware image not found");
  return toRow(r as ImageRecord, !(await fileExists(resolveImagePath(r.storagePath))));
}

/**
 * Where an image's bytes are, for the Repository's Download verb (firmware:read).
 * 404 when the row is gone or its file has left disk — the row's "File missing" pill.
 */
export async function getImageDownload(id: string): Promise<{ absPath: string; filename: string; sizeBytes: number }> {
  const r = await prisma.firmwareImage.findUnique({ where: { id }, select: { storagePath: true, filename: true, sizeBytes: true } });
  if (!r) throw new AppError(404, "Firmware image not found");
  const absPath = resolveImagePath(r.storagePath);
  if (!(await fileExists(absPath))) throw new AppError(404, "The image file is missing from disk — upload it again");
  return { absPath, filename: r.filename, sizeBytes: r.sizeBytes };
}

export interface RegisterImageInput {
  tmpPath: string;
  originalName: string;
  sizeBytes: number;
  manufacturer: string;
  assetType: string;
  model: string;
  notes?: string | null;
  actor?: string | null;
}

export interface RegisterImageResult {
  image: FirmwareImageRow;
  /** The backup the rotation removed, if the node already held two. */
  rotatedOut: { id: string; versionLabel: string; filename: string } | null;
  /** The previous primary, now the backup. */
  demoted: { id: string; versionLabel: string } | null;
  warnings: string[];
}

async function activeRunsReferencing(imageIds: string[]): Promise<number> {
  if (imageIds.length === 0) return 0;
  return prisma.firmwareUpgradeRun.count({ where: { imageId: { in: imageIds }, status: { in: ["queued", "running"] } } });
}

/**
 * Resolve a multer temp path and prove it sits inside FIRMWARE_INCOMING_DIR,
 * or null. Every file operation on an upload goes through this first — a path
 * that fails it is never read, renamed OR deleted.
 */
function incomingPath(tmpPath: string): string | null {
  const tmp = resolve(tmpPath);
  return tmp.startsWith(FIRMWARE_INCOMING_DIR + sep) ? tmp : null;
}

/** Remove an upload the route refused before registering it. A path outside the incoming directory is left alone. */
export async function discardIncomingUpload(tmpPath: string): Promise<void> {
  const tmp = incomingPath(tmpPath);
  if (tmp) await rm(tmp, { force: true }).catch(() => undefined);
}

/** A stored image file is named for its row: `<uuid>.out`. Nothing else in FIRMWARE_DIR is ever swept. */
const IMAGE_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.out$/i;

/** An image file with no row is left this long: a registration renames the file before it stores the path. */
export const FIRMWARE_ORPHAN_GRACE_MS = 60 * 60 * 1000;
/** An upload still in the incoming directory is left this long: a slow upload of a large image is not a leftover. */
export const FIRMWARE_INCOMING_GRACE_MS = 24 * 60 * 60 * 1000;

export interface FirmwareSweepResult {
  /** `<uuid>.out` files no FirmwareImage row points at. */
  files: number;
  /** Uploads abandoned in the incoming directory. */
  incoming: number;
  /** Rows whose bytes never landed (`storagePath` still "pending"). */
  rows: number;
}

/**
 * Remove what a failed or interrupted upload, delete or restore left in the
 * firmware repository (business rule 158(b)).
 *
 * Three leftovers, none of them reachable from the Repository tab:
 *   - an image FILE no row points at — a delete whose `rm` failed, a process
 *     killed between the rename and the path write, or a database restored
 *     from before the upload;
 *   - an upload abandoned in `.incoming` — the process died, or the client
 *     dropped, before the route could discard it;
 *   - a ROW still at `storagePath: "pending"` — the process died between the
 *     insert and the rename. It lists as an image whose file is missing and,
 *     as the model's primary, would be offered to a flash that cannot read it.
 *
 * Files are judged by age so an upload in flight is never touched, and only
 * names this service mints are considered: anything else an operator put in
 * the directory is left alone. The row list is read BEFORE the directory, so
 * a file registered between the two reads is younger than the grace period
 * and is skipped. If the rows cannot be read this throws and deletes nothing.
 */
export async function sweepFirmwareFiles(now: Date = new Date()): Promise<FirmwareSweepResult> {
  const result: FirmwareSweepResult = { files: 0, incoming: 0, rows: 0 };
  const nowMs = now.getTime();

  const stuck = await prisma.firmwareImage.deleteMany({
    where: { storagePath: "pending", uploadedAt: { lt: new Date(nowMs - FIRMWARE_ORPHAN_GRACE_MS) } },
  });
  result.rows = stuck.count;

  const known = new Set((await prisma.firmwareImage.findMany({ select: { storagePath: true } })).map((r) => r.storagePath));

  const sweepDir = async (dir: string, graceMs: number, eligible: (name: string) => boolean): Promise<number> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return 0; // no directory yet: nothing was ever uploaded
    }
    let removed = 0;
    for (const name of names) {
      if (!eligible(name)) continue;
      const abs = resolve(dir, name);
      if (!abs.startsWith(dir + sep)) continue;
      try {
        const st = await stat(abs);
        if (!st.isFile() || nowMs - st.mtimeMs < graceMs) continue;
        await rm(abs, { force: true });
        removed++;
      } catch (err) {
        logger.warn({ err, file: name }, "firmware sweep could not remove a leftover file");
      }
    }
    return removed;
  };

  result.files = await sweepDir(FIRMWARE_DIR, FIRMWARE_ORPHAN_GRACE_MS, (name) => IMAGE_FILE_RE.test(name) && !known.has(name));
  // Everything in `.incoming` is a multer temp file; none of them is ever a stored image.
  result.incoming = await sweepDir(FIRMWARE_INCOMING_DIR, FIRMWARE_INCOMING_GRACE_MS, () => true);
  return result;
}

export interface ImageUploadFailureInput {
  /** The scoping fields as the request carried them; any may be missing (multer failed before they parsed). */
  manufacturer?: string | null;
  assetType?: string | null;
  model?: string | null;
  filename?: string | null;
  /** The size the client declared (Content-Length), when known. */
  declaredBytes?: number | null;
  httpStatus: number;
  message: string;
  /** The connection closed before the whole body arrived. */
  interrupted?: boolean;
  actor?: string | null;
}

/**
 * Record an upload the Repository did not take, as a warning Event. Only a
 * success wrote an Event before, and the reason for a failure lived only in
 * the browser that saw it: with several uploads running, the first to finish
 * redrew the tab and wiped the others' errors, leaving nothing anywhere to say
 * why they failed. The message is the server's own — for an unexpected error
 * that is the real cause, where the browser was only told "Internal server
 * error". Never throws: it runs on a request that is already failing.
 */
export async function recordImageUploadFailure(input: ImageUploadFailureInput): Promise<void> {
  try {
    const where = [input.manufacturer, input.model].filter((v) => typeof v === "string" && v.trim()).join(" ") || "an unknown model";
    const file = input.filename || "a firmware image";
    const reason = input.interrupted
      ? `the connection closed before the whole file arrived (${input.message})`
      : input.message;
    logger.warn({ ...input }, "firmware image upload failed");
    await logEvent({
      action: "firmware.image_upload_failed",
      resourceType: "firmware_image",
      resourceName: [input.manufacturer, input.assetType, input.model].filter(Boolean).join(" › ") || undefined,
      actor: input.actor ?? undefined,
      level: "warning",
      message: `Upload of ${file} to ${where} failed: ${reason}`,
      details: {
        manufacturer: input.manufacturer ?? null,
        assetType: input.assetType ?? null,
        model: input.model ?? null,
        filename: input.filename ?? null,
        declaredBytes: input.declaredBytes ?? null,
        httpStatus: input.httpStatus,
        interrupted: !!input.interrupted,
      },
    });
  } catch (err) {
    logger.warn({ err }, "could not record a failed firmware upload");
  }
}

/**
 * Register an upload that multer already wrote under FIRMWARE_INCOMING_DIR.
 * Identity from the header (filename fallback), sha256 by stream, then ONE
 * transaction rotates the node: the current backup is deleted, the current
 * primary becomes backup, the new row is primary. The rename to its final
 * name happens after the row exists; on any failure the temp file is removed
 * and nothing rotated.
 */
export async function registerUploadedImage(input: RegisterImageInput): Promise<RegisterImageResult> {
  const tmp = incomingPath(input.tmpPath);
  // Refused, NOT removed: a path that failed containment is not ours to delete.
  if (!tmp) throw new AppError(400, "Upload landed outside the firmware incoming directory");
  try {
    const manufacturer = normalizeManufacturer(input.manufacturer.trim());
    if (!manufacturer) throw new AppError(400, "manufacturer is required");
    if (!isFirmwareAssetType(input.assetType)) throw new AppError(400, "assetType must be switch, access_point or firewall");
    const model = input.model.trim();
    if (!model) throw new AppError(400, "model is required");
    if (input.sizeBytes <= 0) throw new AppError(400, "The uploaded file is empty");
    const cap = FIRMWARE_MAX_IMAGE_BYTES_BY_TYPE[input.assetType];
    if (input.sizeBytes > cap) throw new AppError(413, `${input.assetType === "firewall" ? "Firewall" : input.assetType === "access_point" ? "Access point" : "Switch"} firmware images are limited to ${cap} bytes (${mibLabel(cap)})`);

    const head = await readHead(tmp);
    const identity = identifyFirmwareImage(head, input.originalName);
    if (!identity) {
      throw new AppError(400, "This file is not a recognisable firmware image — no Fortinet header and no version in the file name");
    }
    const warnings: string[] = [];
    if (identity.parsedFrom === "filename") {
      warnings.push("Only the file name was readable, so no platform is known — this image will not be offered to any device.");
    }
    const filedAs = input.assetType === "access_point" ? "an access-point" : input.assetType === "firewall" ? "a firewall" : "a switch";
    if (identity.family === "switch" && input.assetType !== "switch") warnings.push(`The image header says this is a FortiSwitch image, but it is being filed under ${filedAs} model.`);
    if (identity.family === "ap" && input.assetType !== "access_point") warnings.push(`The image header says this is a FortiAP image, but it is being filed under ${filedAs} model.`);
    if (identity.family === "firewall" && input.assetType !== "firewall") warnings.push(`The image header says this is a FortiGate image, but it is being filed under ${filedAs} model.`);
    if (identity.platform) {
      const platforms = (await platformsPerModelNode()).get(nodeKey(manufacturer, input.assetType, model));
      if (platforms && platforms.size > 0 && !platforms.has(identity.platform)) {
        warnings.push(`No asset under this model carries serial prefix ${identity.platform} (they carry ${Array.from(platforms).sort().join(", ")}).`);
      }
    }

    const sha256 = await sha256OfFile(tmp);
    const dup = await prisma.firmwareImage.findUnique({ where: { sha256 } });
    if (dup) {
      throw new AppError(409, `This exact image is already in the repository under ${dup.manufacturer} › ${dup.assetType} › ${dup.model} (${dup.versionLabel})`);
    }

    // The pair this image joins: its PLATFORM's under the node (rule 87). A node can hold several
    // platforms — a standalone FortiGate integration files every gate under "FortiGate" — and a
    // per-node pair let one platform's upload demote, then delete, another's primary.
    const existing = await prisma.firmwareImage.findMany({ where: { manufacturer, assetType: input.assetType, model, platform: identity.platform } });
    const primary = existing.find((r) => r.role === "primary") ?? null;
    const backup = existing.find((r) => r.role === "backup") ?? null;
    if (backup && (await activeRunsReferencing([backup.id])) > 0) {
      throw new AppError(409, `The backup image (${backup.versionLabel}) is being flashed right now; the upload would remove it. Try again when that run finishes.`);
    }

    const versionLabel = formatFirmwareVersion(identity.version);
    const created = await prisma.$transaction(async (tx) => {
      if (backup) await tx.firmwareImage.delete({ where: { id: backup.id } });
      if (primary) await tx.firmwareImage.update({ where: { id: primary.id }, data: { role: "backup" } });
      return tx.firmwareImage.create({
        data: {
          manufacturer,
          assetType: input.assetType,
          model,
          platform: identity.platform,
          versionMajor: identity.version.major,
          versionMinor: identity.version.minor ?? null,
          versionPatch: identity.version.patch ?? null,
          build: identity.version.build ?? null,
          versionLabel,
          parsedFrom: identity.parsedFrom,
          role: "primary",
          filename: input.originalName.replace(/\\/g, "/").split("/").pop() ?? input.originalName,
          sizeBytes: input.sizeBytes,
          sha256,
          storagePath: "pending",
          notes: input.notes?.trim() || null,
          uploadedBy: input.actor ?? null,
        },
      });
    });
    const storagePath = `${created.id}.out`;
    await mkdir(FIRMWARE_DIR, { recursive: true });
    try {
      await rename(tmp, resolveImagePath(storagePath));
      await prisma.firmwareImage.update({ where: { id: created.id }, data: { storagePath } });
    } catch (err) {
      // Undo the row; the rotation already happened but the bytes never landed.
      await prisma.firmwareImage.delete({ where: { id: created.id } }).catch(() => undefined);
      throw err;
    }
    if (backup) await rm(resolveImagePath(backup.storagePath), { force: true }).catch(() => undefined);

    await logEvent({
      action: "firmware.image_uploaded",
      resourceType: "firmware_image",
      resourceId: created.id,
      resourceName: `${manufacturer} › ${input.assetType} › ${model} — ${versionLabel}`,
      actor: input.actor ?? undefined,
      level: "info",
      message: `Firmware ${versionLabel} (${identity.platform ?? "no platform"}) uploaded for ${manufacturer} ${model} as primary`
        + (primary ? `; ${primary.versionLabel} is now the backup` : "")
        + (backup ? `; ${backup.versionLabel} removed` : ""),
      details: { manufacturer, assetType: input.assetType, model, platform: identity.platform, versionLabel, sha256, sizeBytes: input.sizeBytes, parsedFrom: identity.parsedFrom, demoted: primary?.id ?? null, rotatedOut: backup?.id ?? null },
    });
    if (backup) {
      await logEvent({
        action: "firmware.image_deleted",
        resourceType: "firmware_image",
        resourceId: backup.id,
        resourceName: `${manufacturer} › ${input.assetType} › ${model} — ${backup.versionLabel}`,
        actor: input.actor ?? undefined,
        level: "warning",
        message: `Firmware ${backup.versionLabel} removed from ${manufacturer} ${model} by the upload of ${versionLabel} (each platform keeps two images)`,
        details: { manufacturer, assetType: input.assetType, model, sha256: backup.sha256, rotation: true },
      });
    }
    const row = toRow({ ...(created as ImageRecord), storagePath }, false);
    row.warnings = warnings;
    return {
      image: row,
      rotatedOut: backup ? { id: backup.id, versionLabel: backup.versionLabel, filename: backup.filename } : null,
      demoted: primary ? { id: primary.id, versionLabel: primary.versionLabel } : null,
      warnings,
    };
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Swap a node's primary and backup. */
export async function setPrimaryImage(id: string, actor?: string | null): Promise<FirmwareImageRow> {
  const r = await prisma.firmwareImage.findUnique({ where: { id } });
  if (!r) throw new AppError(404, "Firmware image not found");
  if (r.role === "primary") throw new AppError(400, "That image is already the primary");
  const current = await prisma.firmwareImage.findFirst({ where: { manufacturer: r.manufacturer, assetType: r.assetType, model: r.model, platform: r.platform, role: "primary" } });
  await prisma.$transaction(async (tx) => {
    // Through a neutral role so the partial unique on "primary" never sees two.
    await tx.firmwareImage.update({ where: { id: r.id }, data: { role: "swapping" } });
    if (current) await tx.firmwareImage.update({ where: { id: current.id }, data: { role: "backup" } });
    await tx.firmwareImage.update({ where: { id: r.id }, data: { role: "primary" } });
  });
  await logEvent({
    action: "firmware.image_promoted",
    resourceType: "firmware_image",
    resourceId: r.id,
    resourceName: `${r.manufacturer} › ${r.assetType} › ${r.model} — ${r.versionLabel}`,
    actor: actor ?? undefined,
    level: "info",
    message: `Firmware ${r.versionLabel} is now the primary image for ${r.manufacturer} ${r.model}` + (current ? ` (${current.versionLabel} is the backup)` : ""),
    details: { manufacturer: r.manufacturer, assetType: r.assetType, model: r.model, demoted: current?.id ?? null },
  });
  return getImage(r.id);
}

/** Delete one image. Deleting a primary promotes its platform's backup, so no platform has a backup alone. */
export async function deleteImage(id: string, actor?: string | null): Promise<void> {
  const r = await prisma.firmwareImage.findUnique({ where: { id } });
  if (!r) throw new AppError(404, "Firmware image not found");
  if ((await activeRunsReferencing([r.id])) > 0) throw new AppError(409, "That image is being flashed right now — wait for the run to finish");
  const backup = r.role === "primary"
    ? await prisma.firmwareImage.findFirst({ where: { manufacturer: r.manufacturer, assetType: r.assetType, model: r.model, platform: r.platform, role: "backup" } })
    : null;
  await prisma.$transaction(async (tx) => {
    await tx.firmwareImage.delete({ where: { id: r.id } });
    if (backup) await tx.firmwareImage.update({ where: { id: backup.id }, data: { role: "primary" } });
  });
  await rm(resolveImagePath(r.storagePath), { force: true }).catch((err) => logger.warn({ err, id }, "firmware image row deleted but its file could not be removed"));
  await logEvent({
    action: "firmware.image_deleted",
    resourceType: "firmware_image",
    resourceId: r.id,
    resourceName: `${r.manufacturer} › ${r.assetType} › ${r.model} — ${r.versionLabel}`,
    actor: actor ?? undefined,
    level: "warning",
    message: `Firmware ${r.versionLabel} deleted from ${r.manufacturer} ${r.model}` + (backup ? ` (${backup.versionLabel} promoted to primary)` : ""),
    details: { manufacturer: r.manufacturer, assetType: r.assetType, model: r.model, sha256: r.sha256, promoted: backup?.id ?? null },
  });
}

/** Delete every image under a model node — the orphaned-node verb. */
export async function purgeModelImages(input: { manufacturer: string; assetType: string; model: string }, actor?: string | null): Promise<{ deleted: number }> {
  const manufacturer = normalizeManufacturer(input.manufacturer.trim());
  if (!manufacturer) throw new AppError(400, "manufacturer is required");
  if (!isFirmwareAssetType(input.assetType)) throw new AppError(400, "assetType must be switch, access_point or firewall");
  const rows = await prisma.firmwareImage.findMany({ where: { manufacturer, assetType: input.assetType, model: input.model } });
  if (rows.length === 0) return { deleted: 0 };
  if ((await activeRunsReferencing(rows.map((r) => r.id))) > 0) throw new AppError(409, "An image under this model is being flashed right now — wait for the run to finish");
  await prisma.firmwareImage.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  for (const r of rows) await rm(resolveImagePath(r.storagePath), { force: true }).catch(() => undefined);
  await logEvent({
    action: "firmware.model_purged",
    resourceType: "firmware_image",
    resourceId: `${manufacturer}/${input.assetType}/${input.model}`,
    resourceName: `${manufacturer} › ${input.assetType} › ${input.model}`,
    actor: actor ?? undefined,
    level: "warning",
    message: `All firmware (${rows.map((r) => r.versionLabel).join(", ")}) deleted for ${manufacturer} ${input.model}`,
    details: { manufacturer, assetType: input.assetType, model: input.model, imageIds: rows.map((r) => r.id) },
  });
  return { deleted: rows.length };
}

// ─── Bindings ─────────────────────────────────────────────────────────────────

export interface BindingScope { manufacturer: string; assetType: string | null; model: string | null }

function assertBindingScope(input: { manufacturer: string; assetType?: string | null; model?: string | null }): BindingScope {
  const manufacturer = normalizeManufacturer((input.manufacturer ?? "").trim());
  if (!manufacturer) throw new AppError(400, "manufacturer is required");
  const assetType = input.assetType ? String(input.assetType) : null;
  const model = input.model !== undefined && input.model !== null ? String(input.model) : null;
  if (assetType !== null && !isFirmwareAssetType(assetType)) throw new AppError(400, "assetType must be switch, access_point or firewall");
  if (model !== null && assetType === null) throw new AppError(400, "A model binding needs its device type");
  return { manufacturer, assetType, model };
}

export async function listBindings(): Promise<Array<BindingScope & FirmwareBindingRef>> {
  const rows = await prisma.firmwareCredentialBinding.findMany({ include: { credential: { select: { id: true, name: true, type: true } } }, orderBy: [{ manufacturer: "asc" }, { assetType: "asc" }, { model: "asc" }] });
  return rows.map((b) => ({ manufacturer: b.manufacturer, assetType: b.assetType, model: b.model, ...bindingRef(b as BindingRecord)! }));
}

/**
 * Bind a login at one scope (upsert by scope). `source: "integration-token"`
 * binds the discovering integration's API token (a FortiGate scope only);
 * otherwise `credentialId` names a device-admin `form` login, or — on a
 * FortiGate scope — a `restapi` token credential. `credentialId: null` with
 * the default source removes the binding.
 */
export async function upsertBinding(input: { manufacturer: string; assetType?: string | null; model?: string | null; credentialId: string | null; source?: FirmwareBindingSource; actor?: string | null }): Promise<FirmwareBindingRef | null> {
  const scope = assertBindingScope(input);
  const source: FirmwareBindingSource = input.source ?? "credential";
  const existing = await prisma.firmwareCredentialBinding.findFirst({ where: { manufacturer: scope.manufacturer, assetType: scope.assetType, model: scope.model } });
  const scopeLabel = [scope.manufacturer, scope.assetType, scope.model].filter(Boolean).join(" › ");
  if (source === "credential" && input.credentialId === null) {
    if (existing) {
      await prisma.firmwareCredentialBinding.delete({ where: { id: existing.id } });
      await logEvent({ action: "firmware.binding_deleted", resourceType: "firmware_binding", resourceId: existing.id, resourceName: scopeLabel, actor: input.actor ?? undefined, level: "info", message: `Device login binding removed at ${scopeLabel}`, details: { ...scope } });
    }
    return null;
  }
  const include = { credential: { select: { id: true, name: true, type: true } } } as const;
  let data: { source: FirmwareBindingSource; credentialId: string | null };
  let what: string;
  if (source === "integration-token") {
    if (scope.assetType !== "firewall") throw new AppError(400, "The integration's API token can only sign in to FortiGates — bind it on a Firewall node");
    data = { source, credentialId: null };
    what = "the discovering integration's API token";
  } else {
    const cred = await prisma.credential.findUnique({ where: { id: input.credentialId! }, select: { id: true, name: true, type: true, config: true } });
    if (!cred) throw new AppError(400, "The selected credential no longer exists");
    const isLogin = cred.type === "http" && isDeviceLoginCredential((cred.config ?? {}) as HttpAuthConfig);
    const isToken = cred.type === "restapi";
    if (isToken && scope.assetType !== "firewall") throw new AppError(400, "A REST API token credential can only sign in to FortiGates — bind it on a Firewall node");
    if (!isLogin && !isToken) {
      throw new AppError(400, scope.assetType === "firewall"
        ? "A firewall binding needs an HTTP credential in \"Device admin login (form)\" mode or a REST API credential"
        : "A firmware binding needs an HTTP credential in \"Device admin login (form)\" mode");
    }
    data = { source, credentialId: cred.id };
    what = `${isToken ? "REST API token" : "device login"} "${cred.name}"`;
  }
  const row = existing
    ? await prisma.firmwareCredentialBinding.update({ where: { id: existing.id }, data, include })
    : await prisma.firmwareCredentialBinding.create({ data: { ...scope, ...data, createdBy: input.actor ?? null }, include });
  await logEvent({
    action: "firmware.binding_set",
    resourceType: "firmware_binding",
    resourceId: row.id,
    resourceName: scopeLabel,
    actor: input.actor ?? undefined,
    level: "info",
    message: `${what.charAt(0).toUpperCase()}${what.slice(1)} bound at ${scopeLabel}`,
    details: { ...scope, source, credentialId: data.credentialId, credentialName: row.credential?.name ?? null },
  });
  return bindingRef(row as BindingRecord);
}

export async function deleteBinding(id: string, actor?: string | null): Promise<void> {
  const b = await prisma.firmwareCredentialBinding.findUnique({ where: { id } });
  if (!b) throw new AppError(404, "Firmware binding not found");
  await prisma.firmwareCredentialBinding.delete({ where: { id } });
  const scopeLabel = [b.manufacturer, b.assetType, b.model].filter(Boolean).join(" › ");
  await logEvent({ action: "firmware.binding_deleted", resourceType: "firmware_binding", resourceId: id, resourceName: scopeLabel, actor: actor ?? undefined, level: "info", message: `Device login binding removed at ${scopeLabel}`, details: { manufacturer: b.manufacturer, assetType: b.assetType, model: b.model } });
}

export interface ResolvedFirmwareCredential extends EffectiveBinding {
  /** A form login's; empty on a token binding. */
  username: string;
  password: string;
  /** A token binding's FortiOS API token — sent as a bearer token. */
  bearerToken?: string;
  /** The token's own transport detail: verify TLS, and a non-default port. */
  verifyTls?: boolean;
  port?: number;
}

/** The asset fields resolution reads. */
export interface FirmwareCredentialAsset {
  manufacturer: string | null;
  assetType: string;
  model: string | null;
  /** The integration that discovered it — the source of an integration-token binding's token. */
  discoveredByIntegrationId?: string | null;
}

/**
 * The FortiOS API token of the integration that discovered `asset`, or why
 * there is none. A standalone FortiGate integration's own token; a
 * FortiManager's FortiGate token (the one its direct-mode monitoring uses —
 * FortiManager's own JSON-RPC login cannot flash a gate over its REST API).
 */
async function integrationTokenFor(asset: FirmwareCredentialAsset): Promise<{ token: string; verifyTls: boolean; port?: number } | { error: string }> {
  if (!asset.discoveredByIntegrationId) return { error: "the asset was not discovered by a FortiGate or FortiManager integration" };
  const integ = await prisma.integration.findUnique({ where: { id: asset.discoveredByIntegrationId }, select: { type: true, config: true } });
  if (!integ) return { error: "the integration that discovered the asset no longer exists" };
  const cfg = (integ.config ?? {}) as Record<string, unknown>;
  if (integ.type === "fortigate") {
    const token = String(cfg.apiToken || "").trim();
    if (!token) return { error: "the FortiGate integration has no API token" };
    const port = Number(cfg.port);
    return { token, verifyTls: cfg.verifySsl === true, ...(Number.isInteger(port) && port > 0 && port !== 443 ? { port } : {}) };
  }
  if (integ.type === "fortimanager") {
    const token = String(cfg.fortigateApiToken || "").trim();
    if (!token) return { error: "the FortiManager integration has no FortiGate API token (Monitoring tab)" };
    return { token, verifyTls: cfg.fortigateVerifySsl === true };
  }
  return { error: `a ${integ.type} integration has no FortiOS API token` };
}

/**
 * The login an upgrade signs in with: model › device type › manufacturer,
 * most specific LIVE binding wins. Secrets are revealed here and nowhere
 * else, and only the caller that is about to open a socket should ask.
 *
 * A binding that cannot sign in to THIS device falls through, never shadows:
 * a deleted credential, a token kind on a switch or AP, an integration-token
 * binding whose integration has no token (the rule-49 posture).
 */
export async function resolveFirmwareCredential(asset: FirmwareCredentialAsset, opts: { revealSecrets: boolean }): Promise<ResolvedFirmwareCredential | EffectiveBinding | null> {
  if (!asset.manufacturer) return null;
  const manufacturer = normalizeManufacturer(asset.manufacturer);
  const rows = await prisma.firmwareCredentialBinding.findMany({
    where: {
      manufacturer,
      OR: [
        { assetType: asset.assetType, model: asset.model ?? "" },
        { assetType: asset.assetType, model: null },
        { assetType: null },
      ],
    },
    include: { credential: { select: { id: true, name: true, type: true } } },
  });
  const pick = (pred: (b: BindingRecord) => boolean): BindingRecord | undefined =>
    (rows as BindingRecord[]).find((b) => pred(b) && bindingIsLive(b) && bindingFitsType(b, asset.assetType));
  const tiers: Array<[BindingRecord | undefined, EffectiveBinding["scope"]]> = [
    [pick((b) => b.model !== null), "model"],
    [pick((b) => b.model === null && b.assetType !== null), "assetType"],
    [pick((b) => b.assetType === null), "manufacturer"],
  ];
  for (const [b, scope] of tiers) {
    if (!b) continue;
    const eff = effectiveOf(b, scope);
    if (eff.source === "integration-token") {
      const t = await integrationTokenFor(asset);
      if ("error" in t) {
        logger.debug({ manufacturer, assetType: asset.assetType, reason: t.error }, "firmware: integration-token binding skipped");
        continue;
      }
      if (!opts.revealSecrets) return eff;
      return { ...eff, username: "", password: "", bearerToken: t.token, verifyTls: t.verifyTls, ...(t.port ? { port: t.port } : {}) };
    }
    if (!opts.revealSecrets) return eff;
    const full = await getCredential(b.credentialId!, { revealSecrets: true });
    if (full.type === "restapi") {
      const auth = restApiCredentialAuth(full.config);
      if ("error" in auth) continue; // a token that will not open is absent
      return { ...eff, username: "", password: "", bearerToken: auth.apiToken, verifyTls: auth.verifySsl, ...(auth.port ? { port: auth.port } : {}) };
    }
    const cfg = (full.config ?? {}) as HttpAuthConfig;
    if (!isDeviceLoginCredential(cfg) || typeof cfg.username !== "string" || typeof cfg.password !== "string" || !cfg.password) {
      // The credential lost its mode or its secret will not open — treat as
      // absent and fall through, exactly like a deleted one.
      continue;
    }
    return { ...eff, username: cfg.username, password: cfg.password };
  }
  return null;
}

/**
 * The stored credential the Repository's login binding hands each asset, for
 * the Stored Credentials usage count: one bindings read, folded in memory with
 * the same tier order and liveness / type-fit tests as resolveFirmwareCredential.
 * The binding is what a firmware flash signs with, and what a reboot tries
 * first. A winning integration-token binding names no stored credential, so
 * that asset maps to nothing; its rare fall-through (the token does not open)
 * is not followed here — it needs a secret read per asset.
 */
export async function firmwareBindingCredentialIds(
  assets: Array<FirmwareCredentialAsset & { id: string }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const eligible = assets.filter((a) => a.manufacturer && (FIRMWARE_ASSET_TYPES as readonly string[]).includes(a.assetType));
  if (eligible.length === 0) return out;
  const rows = (await prisma.firmwareCredentialBinding.findMany({
    include: { credential: { select: { id: true, name: true, type: true } } },
  })) as BindingRecord[];
  if (rows.length === 0) return out;
  for (const a of eligible) {
    const manufacturer = normalizeManufacturer(a.manufacturer!);
    const live = rows.filter((b) => b.manufacturer === manufacturer && bindingIsLive(b) && bindingFitsType(b, a.assetType));
    const b =
      live.find((r) => r.assetType === a.assetType && r.model !== null && r.model === (a.model ?? "")) ??
      live.find((r) => r.assetType === a.assetType && r.model === null) ??
      live.find((r) => r.assetType === null);
    if (b && sourceOf(b) === "credential" && b.credentialId) out.set(a.id, b.credentialId);
  }
  return out;
}

// ─── Candidates ───────────────────────────────────────────────────────────────

type CandidateReason = "ok" | "no-engine" | "no-serial" | "no-version" | "no-images" | "current" | "platform-unmatched";

export interface UpgradeCandidates {
  reason: CandidateReason;
  engine: string | null;
  platform: string | null;
  current: FirmwareVersion | null;
  /** The node's primary, when strictly newer and platform-matched. */
  primary: FirmwareImageRow | null;
  /** The same node's backup, when it too is strictly newer. */
  backup: FirmwareImageRow | null;
}

/** The node named by the asset's own model first, then the newest upload. */
function preferOwnModelNode<T extends { model: string; uploadedAt: Date }>(rows: T[], model: string | null): T[] {
  return rows.slice().sort((a, b) => {
    const aOwn = a.model === (model ?? "") ? 0 : 1;
    const bOwn = b.model === (model ?? "") ? 0 : 1;
    if (aOwn !== bOwn) return aOwn - bOwn;
    return b.uploadedAt.getTime() - a.uploadedAt.getTime();
  });
}

export type PrimaryImageLite = {
  manufacturer: string; assetType: string; model: string; platform: string | null;
  versionMajor: number | null; versionMinor: number | null; versionPatch: number | null; build: number | null;
  versionLabel: string; uploadedAt: Date;
};

/**
 * Every primary image that names a platform — ONE findMany over a table that
 * holds at most two rows per platform under a model node, for callers that compare a whole
 * fleet in memory (the `firmwareVsPrimary` automation field) rather than one
 * asset at a time.
 */
export async function loadPrimaryFirmwareImages(): Promise<PrimaryImageLite[]> {
  return prisma.firmwareImage.findMany({
    where: { role: "primary", platform: { not: null } },
    select: { manufacturer: true, assetType: true, model: true, platform: true, versionMajor: true, versionMinor: true, versionPatch: true, build: true, versionLabel: true, uploadedAt: true },
  });
}

export type FirmwareVsPrimary = "current" | "older" | "newer";
export type FirmwareVsPrimaryAsset = { assetType: string | null; manufacturer: string | null; model: string | null; serialNumber: string | null; osVersion: string | null };

/**
 * The primary image the Repository holds for THIS asset: same manufacturer
 * and device type, platform token == the serial's prefix, the asset's own
 * model node preferred when two nodes both hold one. null when the asset is
 * not a switch / access point, has no usable serial, or no primary names its
 * platform.
 */
export function primaryImageForAsset(asset: FirmwareVsPrimaryAsset, primaries: PrimaryImageLite[]): PrimaryImageLite | null {
  if (!asset.assetType || !(FIRMWARE_ASSET_TYPES as readonly string[]).includes(asset.assetType)) return null;
  if (!asset.manufacturer) return null;
  const platform = platformFromSerial(asset.serialNumber);
  if (!platform) return null;
  const manufacturer = normalizeManufacturer(asset.manufacturer);
  const matches = primaries.filter((p) => p.manufacturer === manufacturer && p.assetType === asset.assetType && p.platform === platform);
  return matches.length === 0 ? null : preferOwnModelNode(matches, asset.model)[0]!;
}

/**
 * How the asset's running firmware stands against the Repository's primary
 * for its platform (business rule 87) — the `firmwareVsPrimary` automation
 * field. null means NO READING, deliberately: not a switch / access point, no
 * usable serial, no readable version, or no primary image names its platform.
 * A reading of null would make `!= current` true of every device the
 * Repository knows nothing about, which is the inverse of what an operator
 * writing that rule means. "newer" is a reading too — an operator who made an
 * older image primary has devices that differ from it, and that is the fact
 * the field reports, not a judgement about which side is right.
 */
export function firmwareVsPrimary(asset: FirmwareVsPrimaryAsset, primaries: PrimaryImageLite[]): FirmwareVsPrimary | null {
  const current = parseFirmwareVersion(asset.osVersion);
  if (!current) return null;
  const primary = primaryImageForAsset(asset, primaries);
  if (!primary) return null;
  const target = versionOf(primary);
  if (!target) return null;
  const c = compareFirmwareVersions(current, target);
  return c === 0 ? "current" : c < 0 ? "older" : "newer";
}

/**
 * Which image(s) an asset may take. ZERO queries when no engine exists for
 * it; otherwise one indexed findMany on (manufacturer, assetType, platform).
 * Only a PRIMARY is offered unasked; the backup under the same model node is
 * named when it is also eligible. When two model nodes both hold a matching
 * primary (an FMG literal "FortiSwitch" node beside "FortiSwitch S108FF"),
 * the node named by the asset's own model wins, else the newest.
 */
export async function findUpgradeCandidates(asset: { manufacturer: string | null; assetType: string; model: string | null; serialNumber: string | null; osVersion: string | null }): Promise<UpgradeCandidates> {
  const engine = engineFor(asset.manufacturer, asset.assetType, asset.serialNumber);
  const platform = platformFromSerial(asset.serialNumber);
  const current = parseFirmwareVersion(asset.osVersion);
  const base = { engine: engine?.kind ?? null, platform, current, primary: null, backup: null };
  if (!engine) return { ...base, reason: "no-engine" };
  if (!platform) return { ...base, reason: "no-serial" };
  if (!current) return { ...base, reason: "no-version" };
  const manufacturer = normalizeManufacturer(asset.manufacturer!);
  const rows = await prisma.firmwareImage.findMany({ where: { manufacturer, assetType: asset.assetType, platform } });
  if (rows.length === 0) {
    const any = await prisma.firmwareImage.count({ where: { manufacturer, assetType: asset.assetType } });
    return { ...base, reason: any === 0 ? "no-images" : "platform-unmatched" };
  }
  const primaries = preferOwnModelNode(rows.filter((r) => r.role === "primary" && isStrictlyNewer(versionOf(r), current)), asset.model);
  if (primaries.length === 0) return { ...base, reason: "current" };
  const primary = primaries[0]!;
  const backup = rows.find((r) => r.role === "backup" && r.model === primary.model && isStrictlyNewer(versionOf(r), current)) ?? null;
  return {
    ...base,
    reason: "ok",
    primary: toRow(primary as ImageRecord),
    backup: backup ? toRow(backup as ImageRecord) : null,
  };
}

/** The device-list slide-in's cap. A manufacturer node on a large fleet can
 *  hold a couple of thousand switches and APs; the list is for finding one,
 *  and `total` still reports the true count. */
const FIRMWARE_NODE_ASSET_LIMIT = 2000;

export type FirmwareNodeAsset = {
  id: string; hostname: string | null; ipAddress: string | null; assetType: string; model: string | null;
  serialNumber: string | null; osVersion: string | null; status: string; monitored: boolean; monitorStatus: string | null;
  /** How this device stands against its platform's primary image; null = the Repository cannot place it. */
  firmwareVsPrimary: FirmwareVsPrimary | null;
};

/**
 * The devices behind one Repository tree node — a manufacturer, a device type
 * under it, or a model under that — for the node's asset-count slide-in.
 *
 * Counts EXACTLY what `getFirmwareTree` counts, or the list disagrees with the
 * number the operator clicked: switches and access points only, not
 * decommissioned, the stored manufacturer string, and the tree's "(no model)"
 * node meaning a null or blank model — asked for with `noModel`, never with an
 * empty `model`, which a query string drops on the way (the list would widen to
 * the whole device type without a word). Two queries (count + a capped,
 * tightly-selected findMany) and one for the primaries, compared in memory.
 */
export async function listAssetsForNode(input: { manufacturer: string; assetType?: string | null; model?: string | null; noModel?: boolean }): Promise<{ total: number; limit: number; assets: FirmwareNodeAsset[] }> {
  const types = input.assetType ? [input.assetType] : [...FIRMWARE_ASSET_TYPES];
  const where: Prisma.AssetWhereInput = {
    manufacturer: input.manufacturer,
    assetType: { in: types },
    status: { not: "decommissioned" },
  };
  if (input.assetType) {
    if (input.noModel) where.OR = [{ model: null }, { model: "" }];
    else if (input.model) where.model = input.model;
  }
  const [total, rows, primaries] = await Promise.all([
    prisma.asset.count({ where }),
    prisma.asset.findMany({
      where,
      orderBy: [{ hostname: "asc" }, { ipAddress: "asc" }],
      take: FIRMWARE_NODE_ASSET_LIMIT,
      select: {
        id: true, hostname: true, ipAddress: true, assetType: true, model: true, serialNumber: true,
        osVersion: true, status: true, monitored: true, monitorStatus: true, manufacturer: true,
      },
    }),
    loadPrimaryFirmwareImages(),
  ]);
  return {
    total,
    limit: FIRMWARE_NODE_ASSET_LIMIT,
    assets: rows.map((r) => ({
      id: r.id, hostname: r.hostname, ipAddress: r.ipAddress, assetType: r.assetType, model: r.model,
      serialNumber: r.serialNumber, osVersion: r.osVersion, status: r.status, monitored: r.monitored, monitorStatus: r.monitorStatus,
      firmwareVsPrimary: firmwareVsPrimary(r, primaries),
    })),
  };
}

/** Recent runs, fleet-wide, for the Repository tab. */
export async function listRecentRuns(opts: { limit?: number; status?: string } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  return prisma.firmwareUpgradeRun.findMany({
    where: opts.status ? { status: opts.status } : undefined,
    orderBy: { startedAt: "desc" },
    take: limit,
    select: {
      id: true, assetId: true, imageId: true, platform: true, fromVersion: true, toVersion: true, engine: true,
      status: true, stage: true, result: true, error: true, verifiedVersion: true, startedBy: true, startedAt: true, finishedAt: true,
      // Business rule 221: the Status cell says when a run is still re-checked daily.
      recheckLastAt: true, recheckEndedAt: true, recheckEndReason: true,
      asset: { select: { hostname: true, ipAddress: true, model: true } },
    },
  });
}
