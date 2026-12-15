-- The start of the certificate's validity period (its notBefore) on an HTTPS
-- path check run, shown beside the expiry (tlsNotAfter) in the Latest result
-- panel.
--
-- asset_path_check_samples is a TimescaleDB hypertable with a compression
-- policy. Plain nullable ADD COLUMN is metadata-only and safe on compressed
-- chunks; a DEFAULT is not, and there is no backfill. Existing rows read NULL,
-- as do runs from an agent older than 0.31.1. The rollups do not carry it.

ALTER TABLE "asset_path_check_samples" ADD COLUMN "tlsNotBefore" TIMESTAMP(3);
