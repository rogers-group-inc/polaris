-- Business rule 202(a): a table-with-history row's reverse-DNS name, looked up
-- by Polaris in the background and kept until the row's address changes.
BEGIN;
ALTER TABLE "asset_entity_rows" ADD COLUMN "dnsName" TEXT;
ALTER TABLE "asset_entity_rows" ADD COLUMN "dnsAddress" TEXT;
ALTER TABLE "asset_entity_rows" ADD COLUMN "dnsCheckedAt" TIMESTAMP(3);
COMMIT;
