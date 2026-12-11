-- Rule 93: the operator's optional note on a firmware upgrade (run now or booked),
-- written into the upgrade's Events. Nullable, no default: a metadata-only ALTER.
BEGIN;

ALTER TABLE "firmware_upgrade_runs" ADD COLUMN "note" TEXT;
ALTER TABLE "firmware_upgrade_schedules" ADD COLUMN "note" TEXT;

COMMIT;
