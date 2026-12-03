BEGIN;

-- FortiAP per-radio channel utilization (business rule 204).
--
-- One row per radio per telemetry poll of a controller-managed FortiAP: the
-- percentage of airtime the radio found the channel busy, read off the parent
-- FortiGate's /api/v2/monitor/wifi/managed_ap `radio[]` array on the same
-- controller-cache fetch the AP's CPU / memory poll already makes, so it costs
-- no extra API call.
--
-- Not a column on `asset_ap_radios`: that table is current-state inventory
-- whose upsert MERGES per column (a null never erases a value), which is the
-- wrong contract for a reading — a radio that stopped reporting utilization
-- would show its last figure forever. And the automation that alerts on high
-- utilization for a long period needs the readings over time.
--
-- Created as a PLAIN table; ensureSampleHypertables (timescaleService.ts)
-- converts it to a hypertable with compression at boot, since the name is in
-- STANDALONE_SAMPLE_TABLES. No FK to `assets` (the 20260615000000 invariant —
-- a cascade DELETE into a compressed chunk decompresses it into bloat); rows
-- of a deleted AP age out via drop_chunks. Composite PK (id, timestamp)
-- because create_hypertable needs the partition column in the PK.
--
-- Detail-only, no hourly/daily rollups; pruned on the CPU & memory detail
-- window (pruneTelemetrySamples), the stream that writes it.

-- CreateTable
CREATE TABLE "asset_ap_radio_samples" (
    "id"             TEXT             NOT NULL,
    "assetId"        TEXT             NOT NULL,
    "timestamp"      TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "radioIndex"     INTEGER          NOT NULL,
    "band"           TEXT,
    "channel"        INTEGER,
    "channelUtilPct" DOUBLE PRECISION,

    CONSTRAINT "asset_ap_radio_samples_pkey" PRIMARY KEY ("id","timestamp")
);

-- CreateIndex
CREATE INDEX "asset_ap_radio_samples_assetId_timestamp_idx" ON "asset_ap_radio_samples" ("assetId", "timestamp");
CREATE INDEX "asset_ap_radio_samples_assetId_radioIndex_timestamp_idx" ON "asset_ap_radio_samples" ("assetId", "radioIndex", "timestamp");

COMMIT;
