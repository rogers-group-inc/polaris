/**
 * src/utils/operationNote.ts — the operator's optional note on a firmware
 * upgrade (business rule 93, 2026-12-11): the free text the upgrade dialog
 * offers, written into the upgrade's Events. The same shape as a reboot's
 * note (rule 115(d)): one line — control characters and newlines fold to a
 * space, runs of spaces collapse — and at most OPERATION_NOTE_MAX characters.
 */

import { AppError } from "./errors.js";

export const OPERATION_NOTE_MAX = 500;

/**
 * A note as stored: null when absent or blank, else the folded line.
 * 400 when it is not text or is too long after folding.
 */
export function normalizeOperationNote(note: unknown, noun = "note"): string | null {
  if (note === undefined || note === null) return null;
  if (typeof note !== "string") throw new AppError(400, `The ${noun} must be text`);
  const flat = note.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/ {2,}/g, " ").trim();
  if (!flat) return null;
  if (flat.length > OPERATION_NOTE_MAX) throw new AppError(400, `The ${noun} is ${flat.length} characters — keep it to ${OPERATION_NOTE_MAX}`);
  return flat;
}
