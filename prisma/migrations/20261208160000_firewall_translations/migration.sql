BEGIN;

-- Business rule 215: a FortiGate's address translations (firewall/vip objects)
-- as configured, for the gate's Translations tab. A new, empty table: the
-- next discovery run of each FortiManager / FortiGate integration fills it.

CREATE TABLE "firewall_translations" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "device" TEXT NOT NULL,
    "vdom" TEXT NOT NULL DEFAULT 'root',
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "vipType" TEXT,
    "extip" TEXT NOT NULL,
    "extipRange" TEXT NOT NULL,
    "extintf" TEXT NOT NULL DEFAULT '',
    "mappedRanges" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mappedIps" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "protocol" TEXT,
    "portforward" BOOLEAN NOT NULL DEFAULT false,
    "extport" TEXT,
    "mappedport" TEXT,
    "serverType" TEXT,
    "ldbMethod" TEXT,
    "realservers" JSONB NOT NULL DEFAULT '[]',
    "realserverIps" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "comment" TEXT,
    "firstSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "firewall_translations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "firewall_translations_integrationId_idx" ON "firewall_translations"("integrationId");

CREATE INDEX "firewall_translations_extip_idx" ON "firewall_translations"("extip");

CREATE INDEX "firewall_translations_mappedIps_idx" ON "firewall_translations" USING GIN ("mappedIps");

CREATE INDEX "firewall_translations_realserverIps_idx" ON "firewall_translations" USING GIN ("realserverIps");

CREATE UNIQUE INDEX "firewall_translations_assetId_vdom_name_key" ON "firewall_translations"("assetId", "vdom", "name");

ALTER TABLE "firewall_translations" ADD CONSTRAINT "firewall_translations_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;


COMMIT;
