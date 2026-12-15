BEGIN;

-- FortiAP radio graphs: the per-radio client count beside the channel
-- utilization, and hourly / daily rollups of both.
--
-- 1. asset_ap_radio_samples gains "clientCount": the controller's client count
--    for the radio, off the same managed_ap row and the same poll as the
--    utilization. The table is a TimescaleDB hypertable with compression; a
--    plain nullable ADD COLUMN with no DEFAULT is metadata-only and safe on
--    compressed chunks (the uptimeSec / dependencyDown precedent). Existing
--    rows read NULL; there is no backfill.
--
-- 2. asset_ap_radio_samples_hourly / _daily: the "apRadio" source of
--    sampleRollupService (avg + max utilization and client count, last band
--    and channel, sampleCount), so the radio graphs can reach 7 and 30 days.
--    Created as PLAIN tables; ensureSampleHypertables (timescaleService.ts)
--    converts them to hypertables on "bucketStart" with compression at boot,
--    since the names are in ROLLUP_TABLES. No FK to "assets" (the
--    20260615000000 invariant). Composite PK (id, bucketStart) because
--    create_hypertable needs the partition column in the PK. Pruned on the
--    CPU & memory entity's hourly / daily windows (pruneTelemetrySamples).

-- AlterTable
ALTER TABLE "asset_ap_radio_samples" ADD COLUMN "clientCount" INTEGER;

-- CreateTable
CREATE TABLE "asset_ap_radio_samples_hourly" (
    "id"                TEXT             NOT NULL,
    "assetId"           TEXT             NOT NULL,
    "bucketStart"       TIMESTAMP(3)     NOT NULL,
    "radioIndex"        INTEGER          NOT NULL,
    "band"              TEXT,
    "channel"           INTEGER,
    "sampleCount"       INTEGER          NOT NULL,
    "avgChannelUtilPct" DOUBLE PRECISION,
    "maxChannelUtilPct" DOUBLE PRECISION,
    "avgClientCount"    DOUBLE PRECISION,
    "maxClientCount"    INTEGER,

    CONSTRAINT "asset_ap_radio_samples_hourly_pkey" PRIMARY KEY ("id","bucketStart")
);

-- CreateTable
CREATE TABLE "asset_ap_radio_samples_daily" (
    "id"                TEXT             NOT NULL,
    "assetId"           TEXT             NOT NULL,
    "bucketStart"       TIMESTAMP(3)     NOT NULL,
    "radioIndex"        INTEGER          NOT NULL,
    "band"              TEXT,
    "channel"           INTEGER,
    "sampleCount"       INTEGER          NOT NULL,
    "avgChannelUtilPct" DOUBLE PRECISION,
    "maxChannelUtilPct" DOUBLE PRECISION,
    "avgClientCount"    DOUBLE PRECISION,
    "maxClientCount"    INTEGER,

    CONSTRAINT "asset_ap_radio_samples_daily_pkey" PRIMARY KEY ("id","bucketStart")
);

-- CreateIndex
CREATE INDEX "asset_ap_radio_samples_hourly_assetId_bucketStart_idx" ON "asset_ap_radio_samples_hourly"("assetId", "bucketStart");
CREATE INDEX "asset_ap_radio_samples_hourly_assetId_radioIndex_bucketStar_idx" ON "asset_ap_radio_samples_hourly"("assetId", "radioIndex", "bucketStart");
CREATE UNIQUE INDEX "asset_ap_radio_samples_hourly_bucketStart_assetId_radioInde_key" ON "asset_ap_radio_samples_hourly"("bucketStart", "assetId", "radioIndex");

CREATE INDEX "asset_ap_radio_samples_daily_assetId_bucketStart_idx" ON "asset_ap_radio_samples_daily"("assetId", "bucketStart");
CREATE INDEX "asset_ap_radio_samples_daily_assetId_radioIndex_bucketStart_idx" ON "asset_ap_radio_samples_daily"("assetId", "radioIndex", "bucketStart");
CREATE UNIQUE INDEX "asset_ap_radio_samples_daily_bucketStart_assetId_radioIndex_key" ON "asset_ap_radio_samples_daily"("bucketStart", "assetId", "radioIndex");

COMMIT;
