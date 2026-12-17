/**
 * src/services/conflictRecheckService.ts — run the conflict sweeps on demand.
 *
 * The three sweeps that raise AND close the system-detected conflict flavours
 * (duplicate-ip, rule 40; duplicate-reservation, rule 139; the two serial
 * flavours, rule 83) run on the scheduler role every 10 / 10 / 30 minutes. An
 * operator who fixed the cause (re-addressed a device, released a binding,
 * removed a device from a gate's roster) used to watch the card sit in the
 * Events Alerts panel until the next pass. The panel's Refresh calls this, so a
 * card that no longer applies closes as `system:auto-resolved` at once, and a
 * new one is raised, exactly as the scheduled pass would.
 *
 * Safe from the web role beside the scheduler's own pass: each reconciler keeps
 * the OLDEST pending row per key and closes any extra, so two passes racing
 * cannot leave a duplicate card. One pass runs at a time per process; callers
 * that arrive during it share it, and for RECHECK_COOLDOWN_MS after it the last
 * result is returned instead of scanning again (many tabs, one Refresh each).
 *
 * Discovery-value conflicts (a hostname or MAC that disagrees with a manual
 * record) and chassis replacements are not swept: only a discovery run can say
 * whether they still apply. The push queue and stale reservations are read live
 * already; see reservationStaleService → countStaleReservations for the count.
 */

import { logger } from "../utils/logger.js";
import { reconcileDuplicateIpConflicts } from "./duplicateIpConflictService.js";
import { reconcileDuplicateReservationConflicts } from "./duplicateReservationConflictService.js";
import { reconcileSerialConflicts } from "./duplicateSerialConflictService.js";
import { invalidateStaleReservationCount } from "./reservationStaleService.js";

export const RECHECK_COOLDOWN_MS = 10_000;

export interface ConflictRecheckResult {
  /** Pending conflicts closed because what they describe no longer holds. */
  closed: number;
  /** Conflicts raised (or re-raised) by this pass. */
  raised: number;
  /** Sweeps that failed; the others still ran. */
  failed: string[];
  /** When the pass that produced this result finished. */
  checkedAt: string;
}

const SWEEPS: Array<{ name: string; run: () => Promise<{ closed: number; raised: number }> }> = [
  { name: "duplicate-ip", run: () => reconcileDuplicateIpConflicts() },
  { name: "duplicate-reservation", run: () => reconcileDuplicateReservationConflicts() },
  { name: "serial", run: () => reconcileSerialConflicts() },
];

let inFlight: Promise<ConflictRecheckResult> | null = null;
let last: { at: number; result: ConflictRecheckResult } | null = null;

async function runPass(): Promise<ConflictRecheckResult> {
  const settled = await Promise.allSettled(SWEEPS.map((s) => s.run()));
  const result: ConflictRecheckResult = { closed: 0, raised: 0, failed: [], checkedAt: "" };
  settled.forEach((outcome, i) => {
    if (outcome.status === "fulfilled") {
      result.closed += outcome.value.closed;
      result.raised += outcome.value.raised;
    } else {
      result.failed.push(SWEEPS[i].name);
      logger.error({ err: outcome.reason, sweep: SWEEPS[i].name }, "On-demand conflict recheck sweep failed");
    }
  });
  // The Alerts panel's view labels read the stale-reservation count too; drop
  // its 30 s memo so the same Refresh shows a current figure there as well.
  invalidateStaleReservationCount();
  result.checkedAt = new Date().toISOString();
  return result;
}

/** Re-run the conflict sweeps now, or share the pass in flight / just finished. */
export function recheckConflicts(now: number = Date.now()): Promise<ConflictRecheckResult> {
  if (inFlight) return inFlight;
  if (last && now - last.at < RECHECK_COOLDOWN_MS) return Promise.resolve(last.result);
  const pass = runPass()
    .then((result) => {
      last = { at: Date.now(), result };
      return result;
    })
    .finally(() => {
      inFlight = null;
    });
  inFlight = pass;
  return pass;
}

/** Tests only: forget the in-flight pass and the cooldown. */
export function _resetConflictRecheckForTests(): void {
  inFlight = null;
  last = null;
}
