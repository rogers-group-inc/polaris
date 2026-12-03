-- Table-with-history custom widgets (business rule 202).
--
-- A manufacturer profile widget can now name an SNMP table's columns so every
-- row is kept over time (a load balancer's virtual servers, a PDU's outlets).
-- The definition rides on manufacturer_custom_widgets.displayOptions, so that
-- table does not change. Two new tables:
--
--   asset_entity_rows     the CURRENT rows, one per (asset, widget, named row):
--                         what the asset's list reads, what a firewall VIP is
--                         matched against, and where the collector finds the
--                         previous counter readings to turn into a rate.
--   asset_entity_samples  the history, one row per named row per poll. Created
--                         PLAIN here; ensureSampleHypertables converts it at
--                         boot once it is in STANDALONE_SAMPLE_TABLES. No FK to
--                         assets (a cascade DELETE into a compressed chunk
--                         bloats it); composite PK because create_hypertable
--                         needs the partition column in it.
--
-- One transaction (business rule 197): both tables are new, so nothing here
-- waits on a lock another session holds.
BEGIN;

CREATE TABLE "asset_entity_rows" (
    "id"         TEXT         NOT NULL,
    "assetId"    TEXT         NOT NULL,
    "widgetId"   TEXT         NOT NULL,
    "rowKey"     TEXT         NOT NULL,
    "label"      TEXT         NOT NULL,
    "address"    TEXT,
    "port"       INTEGER,
    "state"      INTEGER,
    "stateRaw"   TEXT,
    "stateSince" TIMESTAMP(3),
    "level"      TEXT         NOT NULL DEFAULT 'none',
    "values"     JSONB        NOT NULL DEFAULT '{}',
    "raw"        JSONB        NOT NULL DEFAULT '{}',
    "rawAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "firstSeen"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeen"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "asset_entity_rows_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "asset_entity_rows_assetId_widgetId_rowKey_key" ON "asset_entity_rows" ("assetId", "widgetId", "rowKey");
CREATE INDEX "asset_entity_rows_assetId_address_idx" ON "asset_entity_rows" ("assetId", "address");
CREATE INDEX "asset_entity_rows_widgetId_idx" ON "asset_entity_rows" ("widgetId");

ALTER TABLE "asset_entity_rows" ADD CONSTRAINT "asset_entity_rows_assetId_fkey"
    FOREIGN KEY ("assetId") REFERENCES "assets" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "asset_entity_rows" ADD CONSTRAINT "asset_entity_rows_widgetId_fkey"
    FOREIGN KEY ("widgetId") REFERENCES "manufacturer_custom_widgets" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "asset_entity_samples" (
    "id"        TEXT         NOT NULL,
    "assetId"   TEXT         NOT NULL,
    "widgetId"  TEXT         NOT NULL,
    "rowKey"    TEXT         NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "state"     INTEGER,
    "v1"        DOUBLE PRECISION,
    "v2"        DOUBLE PRECISION,
    "v3"        DOUBLE PRECISION,
    "v4"        DOUBLE PRECISION,
    "v5"        DOUBLE PRECISION,
    "v6"        DOUBLE PRECISION,
    "v7"        DOUBLE PRECISION,
    "v8"        DOUBLE PRECISION,

    CONSTRAINT "asset_entity_samples_pkey" PRIMARY KEY ("id", "timestamp")
);

CREATE INDEX "asset_entity_samples_assetId_widgetId_rowKey_timestamp_idx" ON "asset_entity_samples" ("assetId", "widgetId", "rowKey", "timestamp");
CREATE INDEX "asset_entity_samples_assetId_timestamp_idx" ON "asset_entity_samples" ("assetId", "timestamp");

COMMIT;
