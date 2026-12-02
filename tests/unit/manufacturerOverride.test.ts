/**
 * tests/unit/manufacturerOverride.test.ts
 *
 * Business rule 201 — the operator's manufacturer pin
 * (Asset.manufacturerOverride). applyManufacturerOverride is the pure
 * re-assertion guard the db.ts Prisma extension calls on every asset
 * update/upsert that stages `manufacturer`; it must rewrite the staged value
 * back to the pin in both Prisma data shapes and must never touch the
 * operator's own set/clear write (which stages `manufacturerOverride` itself).
 * The discovery change log must not report a move the guard undid.
 */

import { describe, it, expect } from "vitest";
import { applyManufacturerOverride } from "../../src/utils/assetInvariants.js";
import { computeMaterialAssetChanges, snapshotMaterialAssetFields } from "../../src/services/eventLogService.js";

describe("applyManufacturerOverride", () => {
  it("rewrites a plain staged manufacturer to the pin", () => {
    const data: Record<string, unknown> = { manufacturer: "VMware", model: "VMware Virtual Platform" };
    expect(applyManufacturerOverride(data, "Citrix")).toBe(true);
    expect(data.manufacturer).toBe("Citrix");
    expect(data.model).toBe("VMware Virtual Platform"); // untouched
  });

  it("rewrites the nested { set } shape in place", () => {
    const data: Record<string, unknown> = { manufacturer: { set: "VMware" } };
    expect(applyManufacturerOverride(data, "Citrix")).toBe(true);
    expect(data.manufacturer).toEqual({ set: "Citrix" });
  });

  it("rewrites a staged null (a source losing its opinion)", () => {
    const data: Record<string, unknown> = { manufacturer: null };
    expect(applyManufacturerOverride(data, "Citrix")).toBe(true);
    expect(data.manufacturer).toBe("Citrix");
  });

  it("is a no-op when the row has no pin", () => {
    for (const override of [null, undefined, ""] as const) {
      const data: Record<string, unknown> = { manufacturer: "VMware" };
      expect(applyManufacturerOverride(data, override)).toBe(false);
      expect(data.manufacturer).toBe("VMware");
    }
  });

  it("is a no-op when the write does not stage manufacturer", () => {
    const data: Record<string, unknown> = { model: "X" };
    expect(applyManufacturerOverride(data, "Citrix")).toBe(false);
    expect("manufacturer" in data).toBe(false);
  });

  it("leaves the operator's own set and clear alone", () => {
    const set: Record<string, unknown> = { manufacturer: "Dell", manufacturerOverride: "Dell" };
    expect(applyManufacturerOverride(set, "Citrix")).toBe(false);
    expect(set.manufacturer).toBe("Dell");
    const clear: Record<string, unknown> = { manufacturer: "VMware", manufacturerOverride: null };
    expect(applyManufacturerOverride(clear, "Citrix")).toBe(false);
    expect(clear.manufacturer).toBe("VMware");
  });

  it("tolerates a non-object", () => {
    expect(applyManufacturerOverride(null as unknown as Record<string, unknown>, "Citrix")).toBe(false);
  });
});

describe("the discovery change log on a pinned manufacturer", () => {
  it("does not report the vendor a sync staged and the guard put back", () => {
    const before = snapshotMaterialAssetFields({ manufacturer: "Citrix", manufacturerOverride: "Citrix", model: "A" });
    expect(before.manufacturerOverride).toBe("Citrix");
    expect(computeMaterialAssetChanges(before, { manufacturer: "VMware" })).toBeUndefined();
    // Other fields in the same write are still reported.
    expect(computeMaterialAssetChanges(before, { manufacturer: "VMware", model: "B" })).toEqual({ model: { from: "A", to: "B" } });
  });

  it("still reports a manufacturer change on an unpinned asset", () => {
    const before = snapshotMaterialAssetFields({ manufacturer: "Dell", manufacturerOverride: null });
    expect("manufacturerOverride" in before).toBe(false);
    expect(computeMaterialAssetChanges(before, { manufacturer: "VMware" })).toEqual({ manufacturer: { from: "Dell", to: "VMware" } });
  });
});
