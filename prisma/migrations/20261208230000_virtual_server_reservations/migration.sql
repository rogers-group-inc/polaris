-- Business rule 218: a table-with-history widget can reserve its rows'
-- addresses in IP management (sourceType virtual_server). serverInfo names the
-- rows holding an address; addressClaim carries an "address in use" card.
-- ADD VALUE IF NOT EXISTS is idempotent; the value is not used in this
-- transaction, so it may run inside one (rule 197).
BEGIN;
ALTER TYPE "ReservationSourceType" ADD VALUE IF NOT EXISTS 'virtual_server';
ALTER TABLE "reservations" ADD COLUMN "serverInfo" JSONB;
ALTER TABLE "conflicts" ADD COLUMN "addressClaim" JSONB;
COMMIT;
