/**
 * tests/unit/interfaceMacRangeIndex.test.ts
 *
 * Business rule 211: a MAC inside a device's own interface MAC range (the
 * interface-scrape fold's `monitor-interface` range rows) is that device's
 * port. The discovery `AssetIndex` used to hold only a range's first MAC, so
 * every other port of the run matched nothing and Phase 7 minted an endpoint
 * ghost for it (prod 2026-12-04: one core switch, three assets).
 *
 * Pins the range index (containment, ambiguity, shared virtual MACs, the
 * length cap, add / replace / remove), the `interface` rung of
 * `AssetIndex.findByEntryWithRung`, and `decideInterfaceMacGhost`.
 */

import { describe, it, expect } from "vitest";
import {
  InterfaceMacRangeIndex,
  MAX_INDEXED_RANGE_LEN,
  interfaceRangesOf,
  isSharedVirtualMac,
} from "../../src/utils/interfaceMacRanges.js";
import { AssetIndex } from "../../src/services/discovery/discoveryEngine.js";
import { decideInterfaceMacGhost, type InterfaceMacPairRow } from "../../src/services/assetGhostMergeService.js";
import { macToInt, intToMac } from "../../src/utils/macAddresses.js";

const RANGE = { mac: "1C:D1:1A:6D:90:34", macEnd: "1C:D1:1A:6D:90:3E", source: "monitor-interface" };

describe("isSharedVirtualMac", () => {
  it.each([
    ["00:00:5E:00:01:0A", "VRRP v4"],
    ["00:00:5e:00:02:01", "VRRP v6"],
    ["00:00:0C:07:AC:1F", "HSRP v1"],
    ["00:00:0C:9F:F0:01", "HSRP v2"],
    ["00:07:B4:00:01:02", "GLBP"],
    ["01:00:5E:00:00:FB", "multicast"],
    ["FF:FF:FF:FF:FF:FF", "broadcast"],
  ])("%s (%s) is shared", (mac) => {
    expect(isSharedVirtualMac(mac)).toBe(true);
  });

  it("a unicast port MAC is not", () => {
    expect(isSharedVirtualMac("1C:D1:1A:6D:90:35")).toBe(false);
    expect(isSharedVirtualMac("00:00:5E:00:53:2F")).toBe(false);
  });

  it("an unparseable value is not", () => {
    expect(isSharedVirtualMac(null)).toBe(false);
    expect(isSharedVirtualMac("nope")).toBe(false);
  });
});

describe("interfaceRangesOf", () => {
  it("keeps only monitor-interface rows that carry a macEnd", () => {
    const out = interfaceRangesOf([
      RANGE,
      { mac: "1C:D1:1A:6D:90:40", source: "monitor-interface" },
      { mac: "AA:BB:CC:00:00:01", macEnd: "AA:BB:CC:00:00:09", source: "dhcp-lease" },
    ]);
    expect(out).toEqual([{ start: macToInt(RANGE.mac), end: macToInt(RANGE.macEnd) }]);
  });

  it("drops an inverted range and one longer than the cap", () => {
    const start = macToInt("AA:00:00:00:00:00");
    expect(interfaceRangesOf([
      { mac: "AA:00:00:00:00:09", macEnd: "AA:00:00:00:00:01", source: "monitor-interface" },
      { mac: intToMac(start), macEnd: intToMac(start + MAX_INDEXED_RANGE_LEN), source: "monitor-interface" },
    ])).toEqual([]);
  });

  it("tolerates a missing list", () => {
    expect(interfaceRangesOf(undefined)).toEqual([]);
  });
});

describe("InterfaceMacRangeIndex", () => {
  const sw = { id: "sw" };
  const ranges = interfaceRangesOf([RANGE]);

  it("finds a MAC anywhere inside the range, bounds included", () => {
    const idx = new InterfaceMacRangeIndex<typeof sw>();
    idx.set("sw", sw, ranges);
    expect(idx.find("1C:D1:1A:6D:90:34")).toBe(sw);
    expect(idx.find("1c-d1-1a-6d-90-35")).toBe(sw);
    expect(idx.find("1C:D1:1A:6D:90:3E")).toBe(sw);
  });

  it("misses just outside the range", () => {
    const idx = new InterfaceMacRangeIndex<typeof sw>();
    idx.set("sw", sw, ranges);
    expect(idx.find("1C:D1:1A:6D:90:33")).toBeUndefined();
    expect(idx.find("1C:D1:1A:6D:90:3F")).toBeUndefined();
  });

  it("resolves to no one when two assets' ranges hold the MAC", () => {
    const other = { id: "other" };
    const idx = new InterfaceMacRangeIndex<{ id: string }>();
    idx.set("sw", sw, ranges);
    idx.set("other", other, interfaceRangesOf([{ mac: "1C:D1:1A:6D:90:30", macEnd: "1C:D1:1A:6D:90:36", source: "monitor-interface" }]));
    expect(idx.find("1C:D1:1A:6D:90:35")).toBeUndefined();
    expect(idx.find("1C:D1:1A:6D:90:3A")).toBe(sw);
    expect(idx.find("1C:D1:1A:6D:90:31")).toBe(other);
  });

  it("finds the right asset among many ranges", () => {
    const idx = new InterfaceMacRangeIndex<{ id: string }>();
    for (let i = 0; i < 2000; i++) {
      const base = 0x100000000000 + i * 0x100;
      idx.set(`a${i}`, { id: `a${i}` }, [{ start: base, end: base + 47 }]);
    }
    expect(idx.find(intToMac(0x100000000000 + 1234 * 0x100 + 20))?.id).toBe("a1234");
    expect(idx.find(intToMac(0x100000000000 + 1234 * 0x100 + 60))).toBeUndefined();
  });

  it("never resolves a shared virtual MAC, even inside a range", () => {
    const idx = new InterfaceMacRangeIndex<typeof sw>();
    idx.set("sw", sw, interfaceRangesOf([{ mac: "00:00:5E:00:01:00", macEnd: "00:00:5E:00:01:10", source: "monitor-interface" }]));
    expect(idx.find("00:00:5E:00:01:05")).toBeUndefined();
  });

  it("set replaces an asset's ranges and remove drops them", () => {
    const idx = new InterfaceMacRangeIndex<typeof sw>();
    idx.set("sw", sw, ranges);
    expect(idx.find("1C:D1:1A:6D:90:35")).toBe(sw);
    idx.set("sw", sw, interfaceRangesOf([{ mac: "AA:00:00:00:00:01", macEnd: "AA:00:00:00:00:05", source: "monitor-interface" }]));
    expect(idx.find("1C:D1:1A:6D:90:35")).toBeUndefined();
    expect(idx.find("AA:00:00:00:00:03")).toBe(sw);
    idx.remove("sw");
    expect(idx.find("AA:00:00:00:00:03")).toBeUndefined();
  });
});

describe("AssetIndex interface rung (rule 211)", () => {
  function switchAsset(over: Record<string, unknown> = {}) {
    return {
      id: "sw-1",
      hostname: "CORE-SWITCH",
      serialNumber: null,
      macAddress: "1C:D1:1A:6D:90:34",
      ipAddress: "172.22.153.130",
      macAddresses: [{ ...RANGE, lastSeen: new Date().toISOString() }],
      ...over,
    };
  }

  it("resolves a port MAC inside the range on the interface rung", () => {
    const idx = new AssetIndex([switchAsset()]);
    const hit = idx.findByEntryWithRung("1C:D1:1A:6D:90:35", "CORE-SWITCH", "172.22.153.130", { allowIpFallback: false, allowHostname: false, serialHostname: true });
    expect(hit?.asset.id).toBe("sw-1");
    expect(hit?.rung).toBe("interface");
  });

  it("an exact MAC still wins on the mac rung — over another asset's range", () => {
    const ghost = { id: "ghost", hostname: "X", serialNumber: null, macAddress: "1C:D1:1A:6D:90:3C", ipAddress: null, macAddresses: [] };
    const idx = new AssetIndex([switchAsset(), ghost]);
    const hit = idx.findByEntryWithRung("1C:D1:1A:6D:90:3C");
    expect(hit?.asset.id).toBe("ghost");
    expect(hit?.rung).toBe("mac");
  });

  it("a removed asset's range no longer resolves", () => {
    const a = switchAsset();
    const idx = new AssetIndex([a]);
    idx.remove(a);
    expect(idx.findByInterfaceMac("1C:D1:1A:6D:90:35")).toBeUndefined();
  });

  it("a reindexed asset picks up a range written this run", () => {
    const a = switchAsset({ macAddresses: [] });
    const idx = new AssetIndex([a]);
    expect(idx.findByInterfaceMac("1C:D1:1A:6D:90:35")).toBeUndefined();
    a.macAddresses = [{ ...RANGE, lastSeen: new Date().toISOString() }];
    idx.reindex(a);
    expect(idx.findByInterfaceMac("1C:D1:1A:6D:90:35")?.id).toBe("sw-1");
  });
});

describe("decideInterfaceMacGhost", () => {
  function row(over: Partial<InterfaceMacPairRow> = {}): InterfaceMacPairRow {
    return {
      id: "ghost", hostname: "CORE-SWITCH-6D9035", macAddress: "1C:D1:1A:6D:90:35",
      serialNumber: null, hostnameOverride: null,
      sources: [{ sourceKind: "fortigate-endpoint" }, { sourceKind: "manual" }],
      ...over,
    };
  }
  const device = row({ id: "sw", hostname: "CORE-SWITCH", macAddress: "1C:D1:1A:6D:90:34", sources: [{ sourceKind: "manual" }] });

  it("merges an endpoint placeholder into the one device whose range holds its MAC", () => {
    expect(decideInterfaceMacGhost(row(), [device])).toEqual({ kind: "merge", canonical: device });
  });

  it("refuses a ghost with an authoritative source", () => {
    expect(decideInterfaceMacGhost(row({ sources: [{ sourceKind: "fortigate-endpoint" }, { sourceKind: "polaris-agent" }] }), [device]).kind).toBe("skip");
  });

  it("refuses a ghost whose hostname an operator set", () => {
    expect(decideInterfaceMacGhost(row({ hostnameOverride: "my-name" }), [device]).kind).toBe("skip");
  });

  it("refuses a shared virtual-router MAC", () => {
    const d = decideInterfaceMacGhost(row({ macAddress: "00:00:5E:00:01:01" }), [device]);
    expect(d.kind).toBe("skip");
  });

  it("refuses when two devices' ranges hold the MAC", () => {
    const d = decideInterfaceMacGhost(row(), [device, { ...device, id: "sw2" }]);
    expect(d).toMatchObject({ kind: "skip" });
    expect((d as { reason: string }).reason).toContain("2 assets");
  });

  it("does not count another placeholder as the device", () => {
    const d = decideInterfaceMacGhost(row(), [row({ id: "other-ghost" })]);
    expect(d.kind).toBe("skip");
  });

  it("refuses conflicting usable serials", () => {
    const d = decideInterfaceMacGhost(row({ serialNumber: "S248EFTF18000111" }), [{ ...device, serialNumber: "S248EFTF18000222" }]);
    expect(d.kind).toBe("skip");
  });

  it("refuses a ghost with no MAC", () => {
    expect(decideInterfaceMacGhost(row({ macAddress: null }), [device]).kind).toBe("skip");
  });
});
