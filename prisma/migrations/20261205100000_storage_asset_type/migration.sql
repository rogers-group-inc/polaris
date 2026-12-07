BEGIN;

-- Cohesity + Pure Storage integrations: the `storage` built-in asset type.
--
-- A Cohesity cluster or node and a Pure Storage FlashArray / FlashBlade are
-- storage systems, not hypervisors: they carry no VMs, run no Polaris Agent,
-- and are monitored through their integration's API. They ride the workload
-- sync (services/discovery/workloadSync.ts) as hosts with no guests, typed
-- `storage` (utils/workloadSources.ts -> assetTypeForWorkloadRole).
--
-- ON CONFLICT DO UPDATE adopts a pre-existing operator-created custom type of
-- the same name rather than failing the upgrade (same posture as
-- 20261007000000 for `container`).
--
-- LOCKSTEP: the name must ALSO be in src/utils/assetTypes.ts
-- (BUILT_IN_ASSET_TYPES), BUILT_IN_SEEDS in src/services/assetTypeService.ts,
-- the three browser lists in public/js/widgets/index.js, and both raw-SQL
-- sweeps' asset-type filters in src/services/monitorOverrideService.ts
-- (tests/unit/storageAssetTypeLockstep.test.ts).

INSERT INTO "asset_type_defs" ("id", "name", "label", "description", "is_built_in", "is_protected", "updatedAt") VALUES
  (gen_random_uuid()::text, 'storage', 'Storage', 'Storage system: a Cohesity cluster or node, a Pure Storage FlashArray or FlashBlade. Monitored through its integration''s API; it runs no Polaris Agent.', true, true, CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO UPDATE SET
  "label"        = EXCLUDED."label",
  "description"  = EXCLUDED."description",
  "is_built_in"  = true,
  "is_protected" = true,
  "updatedAt"    = CURRENT_TIMESTAMP;

COMMIT;
