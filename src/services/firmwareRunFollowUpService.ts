/**
 * src/services/firmwareRunFollowUpService.ts
 *
 * What happens to a firmware run after it has ended:
 *
 *   - addRunNoteToAsset: the Recent Upgrades row menu's **Add notes** — an
 *     operator's addendum about the run, appended to the ASSET's Notes (the
 *     General tab's Notes, the edit modal's Notes field; rule 15 keeps that
 *     field operator-only) with a header naming the run, plus a line in the
 *     run's log and an Event.
 *
 *   - recheckFirmwareRuns (business rule 221): a run that ended `failed` or
 *     `unverified` is re-checked once a day against the version the device
 *     now reports on its asset record. It becomes `succeeded` (result
 *     `reverified`) when that version is the run's target; the re-checks
 *     stop for good when the device's primary image is no longer the target
 *     (`primary-changed`), when a later run on the same device exists
 *     (`superseded`), or when the target cannot be read (`no-version`).
 *     Every check — the ones that change nothing included — writes a line
 *     in the run's log.
 *
 * Both write the run's log through appendRunLog, under a row lock, so a note
 * and a re-check landing together never drop each other's line. Neither ever
 * touches a live (queued / running) run's log — the runner owns that.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { parseFirmwareVersion, compareFirmwareVersions, type FirmwareVersion } from "../utils/firmwareVersion.js";
import { logEvent } from "./eventLogService.js";
import { loadPrimaryFirmwareImages, primaryImageForAsset, type PrimaryImageLite } from "./firmwareRepositoryService.js";

/** The runner's cap on a run's log (firmwareUpgradeService LOG_CAP). */
const LOG_CAP = 500;
const RECHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Runs re-checked per job tick; the rest are due on the next tick. */
const RECHECK_BATCH = 500;
const RECHECK_CONCURRENCY = 8;
export const RUN_NOTE_MAX = 4000;
const RECHECKED_STATUSES = ["failed", "unverified"] as const;
const LIVE_STATUSES = new Set(["queued", "running"]);

type LogLine = { t: string; level: string; msg: string };

/**
 * Append lines to an ENDED run's log, under a row lock. Returns false (and
 * writes nothing) when the run is live — the runner rewrites the whole log on
 * every flush and would drop the line.
 */
async function appendRunLog(
  runId: string,
  lines: Array<{ level: "info" | "warn" | "error"; msg: string }>,
  data: Record<string, unknown> = {},
  now: Date = new Date(),
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM firmware_upgrade_runs WHERE id = ${runId} FOR UPDATE`;
    const run = await tx.firmwareUpgradeRun.findUnique({ where: { id: runId }, select: { status: true, log: true } });
    if (!run || LIVE_STATUSES.has(run.status)) return false;
    const log = ((run.log as LogLine[] | null) ?? []).slice();
    for (const l of lines) log.push({ t: now.toISOString(), level: l.level, msg: l.msg });
    if (log.length > LOG_CAP) log.splice(0, log.length - LOG_CAP);
    await tx.firmwareUpgradeRun.update({ where: { id: runId }, data: { ...data, log: log as object[] } });
    return true;
  });
}

// ─── Add notes ───────────────────────────────────────────────────────────────

function pad(n: number): string { return n < 10 ? "0" + n : String(n); }

/** `2026-12-11 14:03` in the server's zone (rule 170 keeps process.env.TZ). */
function localStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The addendum as it lands in Asset.notes: a header naming when, who and
 * which run, then the operator's text. Pure, for the test.
 */
export function runNoteAddendum(
  run: { fromVersion: string | null; toVersion: string; status: string; startedAt: Date },
  text: string,
  actor: string,
  now: Date,
): string {
  const header = `[${localStamp(now)} · ${actor}] Firmware upgrade ${run.fromVersion ?? "?"} → ${run.toVersion}` +
    ` (${run.status}, started ${localStamp(run.startedAt)})`;
  return header + "\n" + text;
}

/** Existing notes, a blank line, then the addendum. Pure. */
export function appendToNotes(existing: string | null, addendum: string): string {
  const prior = (existing ?? "").replace(/\s+$/, "");
  return prior ? prior + "\n\n" + addendum : addendum;
}

export async function addRunNoteToAsset(input: { assetId: string; runId: string; text: string; actor: string; now?: Date }): Promise<{ notes: string }> {
  const text = input.text.trim();
  if (!text) throw new AppError(400, "A note needs some text");
  if (text.length > RUN_NOTE_MAX) throw new AppError(400, `A note may be at most ${RUN_NOTE_MAX} characters`);
  const now = input.now ?? new Date();
  const run = await prisma.firmwareUpgradeRun.findUnique({
    where: { id: input.runId },
    select: { id: true, assetId: true, fromVersion: true, toVersion: true, status: true, startedAt: true },
  });
  // Another asset's run answers like a missing one (the getRunForAsset rule).
  if (!run || run.assetId !== input.assetId) throw new AppError(404, "Firmware upgrade run not found");
  const addendum = runNoteAddendum(run, text, input.actor, now);

  const asset = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM assets WHERE id = ${input.assetId} FOR UPDATE`;
    const a = await tx.asset.findUnique({ where: { id: input.assetId }, select: { notes: true, hostname: true, ipAddress: true } });
    if (!a) throw new AppError(404, "Asset not found");
    const notes = appendToNotes(a.notes, addendum);
    await tx.asset.update({ where: { id: input.assetId }, data: { notes } });
    return { ...a, notes };
  });

  const logged = await appendRunLog(run.id, [{ level: "info", msg: `note added to the asset's Notes by ${input.actor}: ${text}` }], {}, now)
    .catch((err) => { logger.warn({ err, runId: run.id }, "could not log a firmware run note on the run"); return false; });
  await logEvent({
    action: "firmware.run_note_added",
    resourceType: "asset",
    resourceId: input.assetId,
    resourceName: asset.hostname || asset.ipAddress || undefined,
    actor: input.actor,
    level: "info",
    message: `Note added to the asset's Notes about the firmware upgrade ${run.fromVersion ?? "?"} → ${run.toVersion} (${run.status})`,
    details: { runId: run.id, note: text, loggedOnRun: logged },
  });
  return { notes: asset.notes };
}

// ─── Daily re-check (business rule 221) ──────────────────────────────────────

function primaryVersion(p: PrimaryImageLite): FirmwareVersion | null {
  if (p.versionMajor === null) return null;
  const v: FirmwareVersion = { major: p.versionMajor };
  if (p.versionMinor !== null) v.minor = p.versionMinor;
  if (p.versionPatch !== null) v.patch = p.versionPatch;
  if (p.build !== null) v.build = p.build;
  return v;
}

export type RecheckVerdict =
  | { kind: "reverified"; reported: string }
  | { kind: "still"; reported: string | null; primaryLabel: string }
  | { kind: "primary-changed"; primaryLabel: string | null }
  | { kind: "superseded" }
  | { kind: "no-version" };

export type RecheckAsset = {
  osVersion: string | null; manufacturer: string | null; assetType: string; model: string | null; serialNumber: string | null;
};

/**
 * One run's re-check, pure. Order matters: a later run on the device makes
 * this one's outcome somebody else's (superseded) — without that, a failed
 * run followed by a successful retry would be "reverified" by the retry's
 * work. Then the device reaching the target wins over a changed primary: the
 * run did end up on its target.
 */
export function recheckVerdict(
  run: { toVersion: string },
  asset: RecheckAsset,
  primaries: PrimaryImageLite[],
  laterRunExists: boolean,
): RecheckVerdict {
  if (laterRunExists) return { kind: "superseded" };
  const target = parseFirmwareVersion(run.toVersion);
  if (!target) return { kind: "no-version" };
  const current = parseFirmwareVersion(asset.osVersion);
  if (current && compareFirmwareVersions(current, target) === 0) return { kind: "reverified", reported: asset.osVersion! };
  const primary = primaryImageForAsset(asset, primaries);
  const pv = primary ? primaryVersion(primary) : null;
  if (!primary || !pv || compareFirmwareVersions(pv, target) !== 0) return { kind: "primary-changed", primaryLabel: primary ? primary.versionLabel : null };
  return { kind: "still", reported: asset.osVersion, primaryLabel: primary.versionLabel };
}

/** The run's log line for a verdict. Pure. */
export function recheckLogLine(run: { toVersion: string }, v: RecheckVerdict): { level: "info" | "warn"; msg: string } {
  switch (v.kind) {
    case "reverified":
      return { level: "info", msg: `daily re-check: the device now reports ${v.reported} — the target ${run.toVersion}; marked succeeded, re-checks stopped` };
    case "still":
      return { level: "info", msg: `daily re-check: the device reports ${v.reported ?? "no readable version"}, not ${run.toVersion}; checking again in 24 h` };
    case "primary-changed":
      return { level: "warn", msg: `daily re-check: the primary image for this device is now ${v.primaryLabel ?? "none"}, not ${run.toVersion} — re-checks stopped` };
    case "superseded":
      return { level: "info", msg: "daily re-check: a later upgrade run on this device supersedes this one — re-checks stopped" };
    case "no-version":
      return { level: "warn", msg: `daily re-check: the target version "${run.toVersion}" cannot be read — re-checks stopped` };
  }
}

type DueRun = { id: string; assetId: string; toVersion: string; fromVersion: string | null; status: string; startedAt: Date };

async function applyVerdict(run: DueRun, v: RecheckVerdict, assetName: string | undefined, now: Date): Promise<void> {
  const line = recheckLogLine(run, v);
  const data: Record<string, unknown> = { recheckLastAt: now };
  if (v.kind === "reverified") {
    Object.assign(data, { status: "succeeded", result: "reverified", verifiedVersion: v.reported, error: null, recheckEndedAt: now, recheckEndReason: "reverified" });
  } else if (v.kind !== "still") {
    Object.assign(data, { recheckEndedAt: now, recheckEndReason: v.kind });
  }
  const wrote = await appendRunLog(run.id, [line], data, now);
  if (!wrote) return;
  if (v.kind === "reverified") {
    await logEvent({
      action: "firmware.upgrade_reverified",
      resourceType: "asset",
      resourceId: run.assetId,
      resourceName: assetName,
      actor: "system:firmware",
      level: "info",
      message: `Firmware upgrade ${run.fromVersion ?? "?"} → ${run.toVersion} re-checked: the device now reports ${v.reported}; the run (was ${run.status}) is now succeeded`,
      details: { runId: run.id, previousStatus: run.status, verifiedVersion: v.reported },
    });
  } else if (v.kind !== "still") {
    await logEvent({
      action: "firmware.recheck_stopped",
      resourceType: "asset",
      resourceId: run.assetId,
      resourceName: assetName,
      actor: "system:firmware",
      level: "info",
      message: `Daily re-checks of the ${run.status} firmware upgrade ${run.fromVersion ?? "?"} → ${run.toVersion} stopped: ${line.msg.replace(/^daily re-check: /, "")}`,
      details: { runId: run.id, reason: v.kind },
    });
  }
}

/**
 * The job's pass: every failed / unverified run whose re-checks have not
 * ended and whose last check (else its finish) is 24 h old. Three reads for
 * the whole batch — the runs, their assets, the later-run starts — plus the
 * primary images once; then one locked write per run, a few at a time.
 */
export async function recheckFirmwareRuns(now: Date = new Date()): Promise<{ checked: number; reverified: number; stopped: number }> {
  const cutoff = new Date(now.getTime() - RECHECK_INTERVAL_MS);
  const due: DueRun[] = await prisma.firmwareUpgradeRun.findMany({
    where: {
      status: { in: [...RECHECKED_STATUSES] },
      recheckEndedAt: null,
      finishedAt: { not: null },
      OR: [
        { recheckLastAt: null, finishedAt: { lte: cutoff } },
        { recheckLastAt: { lte: cutoff } },
      ],
    },
    select: { id: true, assetId: true, toVersion: true, fromVersion: true, status: true, startedAt: true },
    orderBy: { finishedAt: "asc" },
    take: RECHECK_BATCH,
  });
  if (due.length === 0) return { checked: 0, reverified: 0, stopped: 0 };

  const assetIds = [...new Set(due.map((r) => r.assetId))];
  const [assets, latest, primaries] = await Promise.all([
    prisma.asset.findMany({
      where: { id: { in: assetIds } },
      select: { id: true, hostname: true, ipAddress: true, osVersion: true, manufacturer: true, assetType: true, model: true, serialNumber: true },
    }),
    prisma.firmwareUpgradeRun.groupBy({ by: ["assetId"], where: { assetId: { in: assetIds } }, _max: { startedAt: true } }),
    loadPrimaryFirmwareImages(),
  ]);
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const latestStart = new Map(latest.map((l) => [l.assetId, l._max.startedAt]));

  let reverified = 0;
  let stopped = 0;
  for (let i = 0; i < due.length; i += RECHECK_CONCURRENCY) {
    await Promise.all(due.slice(i, i + RECHECK_CONCURRENCY).map(async (run) => {
      const a = assetById.get(run.assetId);
      if (!a) return; // the run cascades away with its asset
      const later = latestStart.get(run.assetId);
      const v = recheckVerdict(run, a, primaries, !!later && later.getTime() > run.startedAt.getTime());
      try {
        await applyVerdict(run, v, a.hostname || a.ipAddress || undefined, now);
        if (v.kind === "reverified") reverified++;
        else if (v.kind !== "still") stopped++;
      } catch (err) {
        logger.warn({ err, runId: run.id }, "firmware run re-check failed; it is tried again next tick");
      }
    }));
  }
  return { checked: due.length, reverified, stopped };
}
