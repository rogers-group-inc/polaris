/**
 * tests/unit/inventoryLocality.test.ts
 *
 * The locality gate on FortiOS device-inventory sightings: a ZTNA access
 * proxy session creates an inventory entry on the gate the user connects
 * THROUGH, so an entry may only LOCATE a device on positive local evidence —
 * FortiSwitch/FortiAP attribution on the row, or an ARP binding for the same
 * MAC on the same gate this cycle.
 */

import { describe, it, expect } from "vitest";
import {
  buildArpMacDeviceIndex,
  inventorySightingIsLocal,
  inventorySwitchAttribution,
  parseInventoryClient,
  buildArpIpsByMacDevice,
  arpContradicts,
  arpMultiHomed,
  INVENTORY_QUERY_FORMAT,
} from "../../src/utils/inventoryLocality.js";

describe("buildArpMacDeviceIndex", () => {
  it("keys on normalized MAC + lowercased device", () => {
    const idx = buildArpMacDeviceIndex([
      { fortigateDevice: "POPLAR-1801F-1", mac: "68-34-21-b9-49-d7" },
    ]);
    expect(idx.has("68:34:21:B9:49:D7|poplar-1801f-1")).toBe(true);
  });

  it("skips rows missing either half, and tolerates null/undefined input", () => {
    const idx = buildArpMacDeviceIndex([
      { fortigateDevice: "GATE-1", mac: null },
      { fortigateDevice: null, mac: "AA:BB:CC:DD:EE:FF" },
    ]);
    expect(idx.size).toBe(0);
    expect(buildArpMacDeviceIndex(null).size).toBe(0);
    expect(buildArpMacDeviceIndex(undefined).size).toBe(0);
  });
});

describe("inventorySightingIsLocal", () => {
  const empty = new Set<string>();

  it("FortiSwitch attribution is local by definition", () => {
    expect(inventorySightingIsLocal(
      { device: "GATE-1", macAddress: "AA:BB:CC:DD:EE:FF", switchName: "ELMSMA-148F-1", apName: "" },
      empty,
    )).toBe(true);
  });

  it("FortiAP attribution is local by definition", () => {
    expect(inventorySightingIsLocal(
      { device: "GATE-1", macAddress: "AA:BB:CC:DD:EE:FF", switchName: "", apName: "POPLAR3RD-431F-3" },
      empty,
    )).toBe(true);
  });

  it("an ARP binding on the SAME gate makes a bare row local", () => {
    const idx = buildArpMacDeviceIndex([
      { fortigateDevice: "Poplar-1801F-1", mac: "aa:bb:cc:dd:ee:ff" },
    ]);
    expect(inventorySightingIsLocal(
      { device: "POPLAR-1801F-1", macAddress: "AA-BB-CC-DD-EE-FF", switchName: "", apName: "" },
      idx,
    )).toBe(true);
  });

  it("an ARP binding on a DIFFERENT gate does not vouch for this one", () => {
    const idx = buildArpMacDeviceIndex([
      { fortigateDevice: "POPLAR-1801F-1", mac: "AA:BB:CC:DD:EE:FF" },
    ]);
    // The ZTNA shape: fresh entry, no switch/AP, no ARP on the reporting gate.
    expect(inventorySightingIsLocal(
      { device: "TAMARACKSTONE-61F-1", macAddress: "AA:BB:CC:DD:EE:FF", switchName: "", apName: "" },
      idx,
    )).toBe(false);
  });

  it("a bare row with no MAC or no device can never prove locality", () => {
    expect(inventorySightingIsLocal({ device: "GATE-1", macAddress: "", switchName: "", apName: "" }, empty)).toBe(false);
    expect(inventorySightingIsLocal({ device: "", macAddress: "AA:BB:CC:DD:EE:FF", switchName: "", apName: "" }, empty)).toBe(false);
  });
});

describe("inventorySwitchAttribution", () => {
  it("reads the legacy field names", () => {
    expect(inventorySwitchAttribution({ switch_fortilink: "SW-1", switch_port: 7 }))
      .toEqual({ switchName: "SW-1", switchPort: "7" });
    expect(inventorySwitchAttribution({ fortiswitch: "SW-2", switch_port: "12" }))
      .toEqual({ switchName: "SW-2", switchPort: "12" });
  });

  it("reads the 7.x fortiswitch_* field names", () => {
    expect(inventorySwitchAttribution({
      fortiswitch_id: "ELMSMA-148F-1",
      fortiswitch_port_id: 43,
      fortiswitch_port_name: "port43",
    })).toEqual({ switchName: "ELMSMA-148F-1", switchPort: "43" });
  });

  it("strips a port_name's own 'port' prefix so the render can't double it", () => {
    expect(inventorySwitchAttribution({ fortiswitch_id: "SW-3", fortiswitch_port_name: "port43" }))
      .toEqual({ switchName: "SW-3", switchPort: "43" });
  });

  it("empty when the row carries no switch attribution", () => {
    expect(inventorySwitchAttribution({})).toEqual({ switchName: "", switchPort: "" });
  });

  it("the shared format list requests every field the fallback chains read", () => {
    for (const f of [
      "switch_fortilink", "fortiswitch", "fortiswitch_id",
      "switch_port", "fortiswitch_port_id", "fortiswitch_port_name",
      "ap_name", "fortiap", "is_online", "last_seen",
    ]) {
      expect(INVENTORY_QUERY_FORMAT.split("|")).toContain(f);
    }
  });
});

/**
 * parseInventoryClient — one parse for both collectors. The 7.x row below is
 * the shape a FortiGate returned in prod (2026-10-10), values synthetic: the
 * address is in `ipv4_address`, and a parser reading only `ip` handed
 * discovery an empty address for every detected device, so business rule
 * 101's strongest claim never fired.
 */
describe("arpContradicts", () => {
  const rows = [
    { fortigateDevice: "GW-1", mac: "aa-bb-cc-00-00-01", ip: "10.0.0.5" },
    { fortigateDevice: "GW-1", mac: "AA:BB:CC:00:00:01", ip: "10.0.0.6" },
    { fortigateDevice: "GW-2", mac: "AA:BB:CC:00:00:01", ip: "10.9.9.9" },
  ];
  const index = buildArpIpsByMacDevice(rows);

  it("is true when the gate has the MAC bound, and not to this address", () => {
    expect(arpContradicts(index, "AA:BB:CC:00:00:01", "GW-1", "192.0.2.15")).toBe(true);
  });

  it("is false for an address the gate does bind the MAC to — a secondary included", () => {
    expect(arpContradicts(index, "AA:BB:CC:00:00:01", "GW-1", "10.0.0.5")).toBe(false);
    expect(arpContradicts(index, "aa-bb-cc-00-00-01", "gw-1", "10.0.0.6")).toBe(false);
  });

  it("absence is never a contradiction: a MAC the gate's ARP doesn't hold, or a gate with no ARP rows", () => {
    expect(arpContradicts(index, "AA:BB:CC:00:00:02", "GW-1", "192.0.2.15")).toBe(false);
    expect(arpContradicts(index, "AA:BB:CC:00:00:01", "GW-3", "192.0.2.15")).toBe(false);
    expect(arpContradicts(new Map(), "AA:BB:CC:00:00:01", "GW-1", "192.0.2.15")).toBe(false);
  });

  it("arpMultiHomed: true only when ONE gate binds the MAC to several addresses", () => {
    // A card with secondary addresses — the detected-device row can't say
    // which is the primary.
    expect(arpMultiHomed(index, "AA:BB:CC:00:00:01", "GW-1")).toBe(true);
    expect(arpMultiHomed(index, "aa-bb-cc-00-00-01", "gw-1")).toBe(true);
    expect(arpMultiHomed(index, "AA:BB:CC:00:00:01", "GW-2")).toBe(false); // one address there
    expect(arpMultiHomed(index, "AA:BB:CC:00:00:02", "GW-1")).toBe(false);
    expect(arpMultiHomed(new Map(), "AA:BB:CC:00:00:01", "GW-1")).toBe(false);
  });

  it("another gate's binding does not contradict this gate's row", () => {
    expect(arpContradicts(index, "AA:BB:CC:00:00:01", "GW-2", "10.9.9.9")).toBe(false);
    expect(arpContradicts(index, "AA:BB:CC:00:00:01", "GW-2", "10.0.0.5")).toBe(true);
  });
});

describe("parseInventoryClient", () => {
  const ROW_7X = {
    ipv4_address: "10.40.25.235",
    mac: "aa:bb:cc:4c:45:40",
    hardware_type: "Unknown",
    os_name: "Windows",
    os_version: "10/11",
    hostname: "PC-TEST01",
    unauth_user: "svc_test",
    last_seen: 1791665249,
    is_online: true,
    fortiswitch_id: "SW-TEST-124F",
    fortiswitch_port_id: 3,
    fortiswitch_port_name: "port3",
    detected_interface: "PlantLan",
  };

  // Business rule 91(h): a managed FortiSwitch's own management traffic is
  // not an endpoint. The row shape FortiOS reported for one in prod.
  const SWITCH_ROW = {
    ipv4_address: "172.31.58.129",
    mac: "d4:b4:c0:84:d9:7e",
    hostname: "SITE-148F-1",
    os_name: "FortiSwitch OS",
    os_version: "7.6.8 Build 1164",
    hardware_vendor: "Fortinet",
    hardware_family: "FortiSwitch",
    last_seen: 1791665249,
    is_online: true,
  };

  it("drops a row whose hardware family is FortiSwitch, in any case and padding", () => {
    expect(parseInventoryClient(SWITCH_ROW, "GW-1")).toBeNull();
    expect(parseInventoryClient({ ...SWITCH_ROW, hardware_family: " fortiswitch " }, "GW-1")).toBeNull();
  });

  it("keeps a row the switch merely attributes (an endpoint behind a FortiSwitch port)", () => {
    expect(parseInventoryClient(ROW_7X, "GW-1")).not.toBeNull();
    expect(parseInventoryClient({ ...SWITCH_ROW, hardware_family: "FortiAP" }, "GW-1")).not.toBeNull();
    expect(parseInventoryClient({ ...SWITCH_ROW, hardware_family: "" }, "GW-1")).not.toBeNull();
  });

  it("requests hardware_family, so the drop can see it", () => {
    expect(INVENTORY_QUERY_FORMAT.split("|")).toContain("hardware_family");
  });

  it("reads a 7.x row: ipv4_address, os_name, detected_interface, unauth_user", () => {
    const p = parseInventoryClient(ROW_7X, "GW-1")!;
    expect(p).toMatchObject({
      device: "GW-1",
      macAddress: "aa:bb:cc:4c:45:40",
      ipAddress: "10.40.25.235",
      hostname: "PC-TEST01",
      os: "Windows",
      osVersion: "10/11",
      interfaceName: "PlantLan",
      switchName: "SW-TEST-124F",
      switchPort: "3",
      user: "svc_test",
      isOnline: true,
    });
    expect(p.lastSeen).toBe(new Date(1791665249 * 1000).toISOString());
  });

  it("still reads an older row's ip / os / interface / user", () => {
    const p = parseInventoryClient({
      mac: "aa:bb:cc:00:00:01", ip: "10.1.1.1", os: "Linux", interface: "internal", user: "bob",
      last_seen: 1700000000, is_online: false, ap_name: "AP-1",
    }, "GW-2")!;
    expect(p).toMatchObject({ ipAddress: "10.1.1.1", os: "Linux", interfaceName: "internal", user: "bob", apName: "AP-1", isOnline: false });
  });

  it("prefers the 7.x name when a row carries both", () => {
    expect(parseInventoryClient({ mac: "aa", ipv4_address: "10.0.0.2", ip: "10.0.0.9", last_seen: 1 }, "G")!.ipAddress).toBe("10.0.0.2");
  });

  it("drops a row with neither MAC nor address, or no last_seen", () => {
    expect(parseInventoryClient({ hostname: "x", last_seen: 1 }, "G")).toBeNull();
    expect(parseInventoryClient({ mac: "aa:bb:cc:00:00:01" }, "G")).toBeNull();
  });

  // Business rule 125: IPv6 rides its own field and never becomes the claim.
  it("reads ipv6_address into ipv6Address, canonicalised, leaving ipAddress IPv4", () => {
    const p = parseInventoryClient({ ...ROW_7X, ipv6_address: "2001:DB8:1:0::10" }, "GW-1")!;
    expect(p.ipAddress).toBe("10.40.25.235");
    expect(p.ipv6Address).toBe("2001:db8:1::10");
    expect(parseInventoryClient({ ...ROW_7X, ipv6_address: "fe80::1" }, "GW-1")!.ipv6Address).toBeUndefined();
    expect(INVENTORY_QUERY_FORMAT.split("|")).toContain("ipv6_address");
  });

  it("moves an IPv6 an old build put in `ip` out of the address claim", () => {
    const p = parseInventoryClient({ mac: "aa:bb:cc:00:00:01", ip: "2001:db8:1::11", last_seen: 1 }, "G")!;
    expect(p.ipAddress).toBe("");
    expect(p.ipv6Address).toBe("2001:db8:1::11");
  });

  it("asks FortiOS for both spellings of every renamed field", () => {
    const fields = INVENTORY_QUERY_FORMAT.split("|");
    for (const f of ["ipv4_address", "ip", "os_name", "os", "detected_interface", "interface", "unauth_user", "user"]) {
      expect(fields).toContain(f);
    }
  });
});
