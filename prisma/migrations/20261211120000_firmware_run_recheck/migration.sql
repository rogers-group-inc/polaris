-- Business rule 221: a firmware run that ended failed or unverified is
-- re-checked once a day against what the device now reports, until it
-- reports the run's target (the run becomes succeeded) or the target is no
-- longer the primary image for the device (the re-checks stop).
--
--   recheckLastAt     the last daily re-check; NULL = none yet (the first
--                     is due 24 h after finishedAt)
--   recheckEndedAt    when the re-checks stopped; NULL = still re-checked
--                     while the run is failed / unverified
--   recheckEndReason  why they stopped: reverified | primary-changed |
--                     superseded | no-version
BEGIN;

ALTER TABLE "firmware_upgrade_runs"
    ADD COLUMN "recheckLastAt" TIMESTAMP(3),
    ADD COLUMN "recheckEndedAt" TIMESTAMP(3),
    ADD COLUMN "recheckEndReason" TEXT;

COMMIT;
