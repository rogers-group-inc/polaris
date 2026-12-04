-- Widgets as table columns (business rule 202).
--
-- A plain table widget or a state probe can now be shown as a COLUMN of a
-- "table with history". Its rows are keyed by the device's OID index, while a
-- table with history keys its rows by NAME, so the current-rows table also
-- keeps each row's index from the last poll to match on. Nullable: rows written
-- before this migration get it at the next poll, and until then the added
-- columns are blank for them.
--
-- One transaction (business rule 197): ADD COLUMN of a nullable column with no
-- default is a catalog change only; the brief ACCESS EXCLUSIVE lock it needs on
-- a table the monitor writes every pass waits under the updater's lock timeout.
BEGIN;

ALTER TABLE "asset_entity_rows" ADD COLUMN "rowIndex" TEXT;

COMMIT;
