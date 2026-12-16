/**
 * src/jobs/migrateMaintenanceFilterShape.ts
 *
 * One-shot startup migration: persist each maintenance schedule's device
 * filter as an `assetCondition` condition tree — the same shape the automation
 * wizard's Devices step, the address book and tag auto-assignment store — for
 * rows still carrying the flat `criteria` blob.
 *
 * The conversion is the SAME pure function every reader already folds through
 * (criteriaToCondition, via maintenanceFilterOf), so which assets a schedule
 * targets is identical before and after this job runs; persisting is what lets
 * the builder open an old schedule with its rules and what lets the legacy
 * predicate eventually go away. migrateTagFilterShape is the precedent,
 * including nulling the legacy column: exactly one shape is live per row.
 *
 * A schedule whose criteria carries a rule the tree cannot express
 * (`integration` / `source` — the old maintenance builder DID offer both) is
 * DELIBERATELY SKIPPED and left flat: converting it would silently widen which
 * devices the window pauses, and dropping the rule would silently narrow it.
 * Those schedules keep matching through the legacy predicate and are logged.
 *
 * No reconcile is triggered: the fold is match-equivalent by construction.
 *
 * Idempotency: marker key "maintenanceFilterConditionMigratedAt" in Setting,
 * plus the WHERE filter (safe to re-run after restores).
 * Recovery: delete the marker Setting and restart.
 */

import { logger } from "../utils/logger.js";
import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { runInstrumentedJob } from "./_metrics.js";
import { hasRunMarker, stampRunMarker } from "./_runOnce.js";
import { criteriaToCondition } from "../utils/criteriaToCondition.js";

const MIGRATED_KEY = "maintenanceFilterConditionMigratedAt";

(async () => {
  try {
    await runInstrumentedJob("migrateMaintenanceFilterShape", async () => {
      if (await hasRunMarker(MIGRATED_KEY)) return;

      // Only rows with a flat filter and no tree. Schedules are operator-made
      // (tens, not thousands), so this reads them all.
      const rows = await prisma.maintenanceSchedule.findMany({
        where: {
          assetCondition: { equals: Prisma.AnyNull } as never,
          NOT: { criteria: { equals: Prisma.AnyNull } as never },
        },
        select: { id: true, name: true, criteria: true },
      });

      let updated = 0;
      const skipped: Array<{ schedule: string; fields: string[] }> = [];
      for (const row of rows) {
        const { condition, unconvertible } = criteriaToCondition(row.criteria);
        if (unconvertible.length > 0) {
          skipped.push({ schedule: row.name, fields: unconvertible });
          continue;
        }
        if (!condition) continue; // a blob with nothing usable in it — leave as is
        try {
          await prisma.maintenanceSchedule.update({
            where: { id: row.id },
            data: { assetCondition: condition as never, criteria: Prisma.DbNull },
          });
          updated++;
        } catch (err: unknown) {
          // A schedule deleted between the read and this write (P2025) must not
          // abandon the fold for the remaining rows and leave the marker unset.
          if ((err as { code?: string })?.code !== "P2025") throw err;
          logger.debug({ scheduleId: row.id }, "migrateMaintenanceFilterShape: schedule vanished mid-fold, skipping");
        }
      }

      await stampRunMarker(MIGRATED_KEY, { rowsUpdated: updated, rowsSkipped: skipped.length });

      if (updated > 0) {
        logger.info({ rowsUpdated: updated }, "Folded maintenance schedule filters forward to condition trees");
      }
      if (skipped.length > 0) {
        logger.warn(
          { skipped },
          "Some maintenance schedule filters were left in the legacy shape: they use Integration or Source, which the device filter cannot express (they still match, but the builder cannot show them)",
        );
      }
    });
  } catch (err) {
    logger.error(
      { err },
      "maintenance device-filter startup migration failed — recovery: delete the maintenanceFilterConditionMigratedAt Setting and restart",
    );
  }
})();
