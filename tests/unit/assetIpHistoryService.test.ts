/**
 * tests/unit/assetIpHistoryService.test.ts
 *
 * Covers the pure batch-prep logic. The DB-touching writer
 * (recordIpHistoryEntries) is best-effort raw SQL exercised via integration.
 */

import { describe, it, expect } from "vitest";
import { prepareIpHistoryEntries, pickReleasedAddresses } from "../../src/services/assetIpHistoryService.js";

describe("prepareIpHistoryEntries", () => {
  it("returns an empty array for no entries", () => {
    expect(prepareIpHistoryEntries([], null)).toEqual([]);
  });

  it("drops blank / whitespace-only IPs and trims", () => {
    const out = prepareIpHistoryEntries(
      [
        { ip: "", source: "x" },
        { ip: "   ", source: "x" },
        { ip: null, source: "x" },
        { ip: undefined, source: "x" },
        { ip: " 203.0.113.5 ", source: "monitor-system-info" },
      ],
      null,
    );
    expect(out).toEqual([{ ip: "203.0.113.5", source: "monitor-system-info" }]);
  });

  it("skips the asset's primary IP (owned by the db.ts extension)", () => {
    const out = prepareIpHistoryEntries(
      [
        { ip: "10.0.0.1", source: "monitor-system-info" },
        { ip: "203.0.113.5", source: "monitor-system-info" },
      ],
      "10.0.0.1",
    );
    expect(out).toEqual([{ ip: "203.0.113.5", source: "monitor-system-info" }]);
  });

  it("keeps public IPs that are not the primary", () => {
    const out = prepareIpHistoryEntries(
      [{ ip: "8.8.8.8", source: "monitor-system-info" }],
      "192.168.1.1",
    );
    expect(out).toEqual([{ ip: "8.8.8.8", source: "monitor-system-info" }]);
  });

  it("dedupes within a batch, last source wins", () => {
    const out = prepareIpHistoryEntries(
      [
        { ip: "203.0.113.5", source: "first" },
        { ip: "203.0.113.5", source: "second" },
      ],
      null,
    );
    expect(out).toEqual([{ ip: "203.0.113.5", source: "second" }]);
  });

  it("defaults a blank source to monitor-system-info", () => {
    const out = prepareIpHistoryEntries(
      [
        { ip: "203.0.113.5", source: "" },
        { ip: "203.0.113.6", source: null },
        { ip: "203.0.113.7", source: undefined },
      ],
      null,
    );
    expect(out).toEqual([
      { ip: "203.0.113.5", source: "monitor-system-info" },
      { ip: "203.0.113.6", source: "monitor-system-info" },
      { ip: "203.0.113.7", source: "monitor-system-info" },
    ]);
  });
});

describe("pickReleasedAddresses (business rule 40(k) read-back)", () => {
  const t = (iso: string) => new Date(iso);

  it("takes the newest asset.ip_released Event per asset, whatever the input order", () => {
    const out = pickReleasedAddresses(
      [
        { assetId: "a", timestamp: t("2026-11-01T00:00:00Z"), details: { previousIpAddress: "10.0.0.1" } },
        { assetId: "a", timestamp: t("2026-12-01T00:00:00Z"), details: { previousIpAddress: " 10.0.0.2 " } },
        { assetId: "a", timestamp: t("2026-10-01T00:00:00Z"), details: { previousIpAddress: "10.0.0.3" } },
      ],
      [{ assetId: "a", ip: "10.9.9.9", lastSeen: t("2026-12-10T00:00:00Z") }],
    );
    expect(out.get("a")).toBe("10.0.0.2");
  });

  it("falls back to the most recently seen history address when no usable Event exists", () => {
    const out = pickReleasedAddresses(
      [{ assetId: "b", timestamp: t("2026-12-01T00:00:00Z"), details: { previousIpAddress: "" } }, { assetId: null, timestamp: t("2026-12-01T00:00:00Z"), details: {} }],
      [
        { assetId: "b", ip: "10.1.0.1", lastSeen: t("2026-11-01T00:00:00Z") },
        { assetId: "b", ip: "10.1.0.2", lastSeen: t("2026-12-01T00:00:00Z") },
      ],
    );
    expect(out.get("b")).toBe("10.1.0.2");
    expect(out.size).toBe(1);
  });
});
