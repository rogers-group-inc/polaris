/**
 * tests/unit/storageAssetTypeLockstep.test.ts
 *
 * The `storage` built-in (Cohesity clusters / nodes, Pure Storage arrays)
 * needs the same lockstep every built-in does — see arcAssetTypeLockstep.test.ts
 * for why a half-landed type is a silent no-op — plus the browser's three
 * lists and both raw-SQL sweeps' asset-type filters, which read its
 * addAsMonitored flag from the integration's hostMonitor block.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BUILT_IN_ASSET_TYPES } from "../../src/utils/assetTypes.js";
import { assetTypeForWorkloadRole } from "../../src/utils/workloadSources.js";
import { classBlockKeyForAssetType, getAddAsMonitoredFromConfig } from "../../src/services/monitorOverrideService.js";

const root = resolve(__dirname, "../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");

describe("storage asset-type lockstep", () => {
  it("is in BUILT_IN_ASSET_TYPES and the seed list", () => {
    expect(BUILT_IN_ASSET_TYPES as readonly string[]).toContain("storage");
    expect(read("src/services/assetTypeService.ts")).toContain('name: "storage"');
  });

  it("has an adopting, transaction-wrapped migration", () => {
    const sql = read("prisma/migrations/20261205100000_storage_asset_type/migration.sql");
    expect(sql).toContain("'storage'");
    expect(sql).toMatch(/ON CONFLICT \("name"\) DO UPDATE/);
    expect(sql.trimStart().startsWith("BEGIN;")).toBe(true);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
  });

  it("is in the browser's built-in, label and colour lists", () => {
    const js = read("public/js/widgets/index.js");
    expect(js).toMatch(/"storage",\s+\/\/ Cohesity/);
    expect(js).toContain('storage: "Storage"');
    expect(js).toMatch(/storage: "#[0-9a-f]{6}"/);
  });

  it("is covered by both raw-SQL sweeps' asset-type filters and every CASE", () => {
    const svc = read("src/services/monitorOverrideService.ts");
    const filters = svc.match(/AND a\."assetType" IN \([^)]*\)/g) ?? [];
    expect(filters.length).toBe(2);
    for (const f of filters) expect(f).toContain("'storage'");
    const arms = svc.match(/WHEN 'storage'\s+THEN \(i\."config" #>> '\{hostMonitor,addAsMonitored\}'\)::boolean/g) ?? [];
    expect(arms.length).toBe(3);
  });

  it("is what a storage platform's host is created as, read from hostMonitor", () => {
    expect(assetTypeForWorkloadRole("host", "cohesity")).toBe("storage");
    expect(assetTypeForWorkloadRole("host", "pure")).toBe("storage");
    expect(assetTypeForWorkloadRole("host", "proxmox")).toBe("hypervisor");
    expect(classBlockKeyForAssetType("storage")).toBe("hostMonitor");
    expect(getAddAsMonitoredFromConfig("pure", { hostMonitor: { addAsMonitored: true } }, "storage")).toBe(true);
    expect(getAddAsMonitoredFromConfig("cohesity", { hostMonitor: {} }, "storage")).toBe(false);
    expect(getAddAsMonitoredFromConfig("fortigate", { hostMonitor: { addAsMonitored: true } }, "storage")).toBeNull();
  });
});
