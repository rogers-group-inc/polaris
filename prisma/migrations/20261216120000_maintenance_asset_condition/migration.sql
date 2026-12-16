BEGIN;

-- Maintenance schedules move from the flat `criteria` blob to the shared nested
-- AND/OR device-filter condition tree (the shape automations, contacts and tags
-- already store), so the maintenance builder and the automation wizard ask
-- "which devices?" in one language.
--
-- Additive only, the tag cutover's precedent (20260828020000): `criteria`
-- stays and is still READ until the migrateMaintenanceFilterShape one-shot
-- folds a row forward (which nulls it, so exactly one shape is live per row).
-- A blob carrying a rule the tree cannot express (`integration` / `source`) is
-- left flat rather than half-converted.
ALTER TABLE "maintenance_schedules" ADD COLUMN "assetCondition" JSONB;

COMMIT;
