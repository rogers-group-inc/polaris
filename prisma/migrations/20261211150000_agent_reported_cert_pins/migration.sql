-- Agent pin pickup is confirmed by the agent itself: agent 0.32.0 reports the
-- pin set it trusts on every heartbeat. missedCertChangeAt marks an agent an
-- automatic certificate rollover left behind (must be reinstalled).
-- Metadata-only ALTERs: a constant default and two nullable columns.
BEGIN;

ALTER TABLE "managed_agents" ADD COLUMN "reportedCertPins" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "managed_agents" ADD COLUMN "reportedCertPinsAt" TIMESTAMP(3);
ALTER TABLE "managed_agents" ADD COLUMN "missedCertChangeAt" TIMESTAMP(3);

COMMIT;
