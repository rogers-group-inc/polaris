/**
 * tests/unit/wirelessTable.test.ts — the Wireless table's pure half on
 * PolarisAssetShared (public/js/asset-shared.js): buildWirelessTable,
 * filterWirelessTable, sortWirelessTable, wirelessFilterOptions and the label
 * helpers. The desktop draws an AP's and a FortiGate's Wireless tab from
 * these, and the phone reuses them, so the rules are pinned here once:
 *  - a client is filed under the radio it joined (BSSID first, then the radio
 *    it names, then a radio grouped from clients when there is no inventory,
 *    then the one radio on its band), and a client that matches nothing is
 *    SHOWN under "Not matched to a radio", never dropped;
 *  - a client counts as its radio's band, and takes its SSID's VLAN when the
 *    controller did not state one;
 *  - a filter tests only the rows that have its column, a match keeps its
 *    parents as headings, a parent match keeps its children, and filters on
 *    two columns AND;
 *  - sorting is level by level, blanks last, the unmatched bucket last.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";
import { loadSharedModules } from "./_sharedModules.js";

loadSharedModules();
const AS = (globalThis as Record<string, any>).PolarisAssetShared;

/** A dual-band AP's radios, as system-info's `apRadios` reports them. */
function radios(): any[] {
  return [
    {
      radioIndex: 2, band: "5GHz", mode: "ap", channel: 149, bandwidthMhz: 80,
      txPowerPct: 100, txPowerOper: 17, txPowerConfig: 1, txPowerMax: 20, clientCount: 99,
      channelUtilPct: 83.4, channelUtilAt: "2026-12-15T10:00:00Z",
      vaps: [
        { ssid: "CORP", bssid: "AA:BB:CC:00:00:11", vlanId: 10 },
        { ssid: "GUEST", bssid: "AA:BB:CC:00:00:12", vlanId: 20 },
      ],
    },
    {
      radioIndex: 1, band: "2.4GHz", mode: "ap", channel: 6, bandwidthMhz: 20,
      txPowerPct: 70, clientCount: 99, channelUtilPct: null,
      vaps: [{ ssid: "CORP", bssid: "AA:BB:CC:00:00:01", vlanId: 10 }],
    },
  ];
}

function stations(): any[] {
  return [
    { staMacAddr: "11:11:11:11:11:11", bssid: "aa:bb:cc:00:00:12", ssid: "GUEST", radioId: 1, band: "2.4GHz",
      staIpAddr: "10.0.9.7", signalStrength: -71, matchedAsset: { id: "laptop-1", hostname: "LAPTOP-JD" } },
    { staMacAddr: "22:22:22:22:22:22", bssid: null, ssid: "CORP", radioId: 2, staIpAddr: "10.0.0.5", signalStrength: -52 },
    { staMacAddr: "33:33:33:33:33:33", bssid: null, ssid: "CORP", radioId: 1, vlanId: 99, signalStrength: -60 },
    { staMacAddr: "44:44:44:44:44:44", bssid: "DE:AD:BE:EF:00:01", ssid: "OLD", radioId: 9 },
  ];
}

const apTree = () => AS.buildWirelessTable({ radios: radios(), stations: stations() });
const macs = (rn: any) => rn.clients.map((c: any) => c.mac);
const radioLabels = (apn: any) => apn.radios.map((r: any) => r.label);

describe("labels", () => {
  it("names bands, channels, modes and counts the way every row reads them", () => {
    expect(AS.wirelessBandLabel("2.4GHz")).toBe("2.4 GHz");
    expect(AS.wirelessBandLabel("6GHz")).toBe("6 GHz");
    expect(AS.wirelessBandLabel("weird")).toBe("");
    expect(AS.radioChannelLabel({ channel: 36, bandwidthMhz: 40 })).toBe("36 · 40 MHz");
    expect(AS.radioChannelLabel({ channel: null, bandwidthMhz: null })).toBe("");
    expect(AS.radioModeLabel("ap")).toBe("");
    expect(AS.radioModeLabel("monitor")).toBe("Monitor");
    expect(AS.wirelessCountText(3, 3)).toBe("3 clients");
    expect(AS.wirelessCountText(1, 1)).toBe("1 client");
    expect(AS.wirelessCountText(1, 9)).toBe("1 of 9 clients");
  });

  // The MIB publishes no UNITS clause, so its integers never gain "dBm".
  it("shows power as each source reported it, never converted", () => {
    expect(AS.radioPowerLabel(radios()[0])).toBe("17 (cfg 1, max 20) · 100%");
    expect(AS.radioPowerLabel(radios()[1])).toBe("70%");
    expect(AS.radioPowerLabel({})).toBe("");
    expect(AS.radioPowerLabel(null)).toBe("");
    // The narrow cell's form: both sources' headline figures, unconverted.
    expect(AS.radioPowerShort(radios()[0])).toBe("17 · 100%");
    expect(AS.radioPowerShort(radios()[1])).toBe("70%");
    expect(AS.radioPowerShort({ txPowerMax: 20 })).toBe("max 20");
    expect(AS.radioPowerShort(null)).toBe("");
  });
});

describe("buildWirelessTable — an AP's own tab", () => {
  it("is one AP node with its radios in index order and keys without a prefix", () => {
    const t = apTree();
    expect(t.scope).toBe("ap");
    expect(t.aps).toHaveLength(1);
    expect(t.aps[0].key).toBe("ap");
    expect(t.aps[0].ap).toBeNull();
    expect(radioLabels(t.aps[0])).toEqual(["Radio 1", "Radio 2", "Not matched to a radio"]);
    expect(t.aps[0].radios[0].key).toBe("radio-1");
    expect(t.aps[0].radios[2].key).toBe("radio-unmatched");
  });

  it("files a client by BSSID before the radio it names", () => {
    // Says radio 1, but the BSSID is the 5 GHz GUEST VAP's.
    const [r1, r2] = apTree().aps[0].radios;
    expect(macs(r2)).toContain("11:11:11:11:11:11");
    expect(macs(r1)).not.toContain("11:11:11:11:11:11");
  });

  it("keeps a client that matches nothing under its own bucket, counted", () => {
    const t = apTree();
    const un = t.aps[0].radios[2];
    expect(un.unmatched).toBe(true);
    expect(macs(un)).toEqual(["44:44:44:44:44:44"]);
    expect(t.clientCount).toBe(4);
    // The bucket is not a radio.
    expect(t.radioCount).toBe(2);
  });

  // The controller's own tally (99) disagrees mid-roam with the list.
  it("counts clients from the rows filed below, never the controller's tally", () => {
    const [r1, r2] = apTree().aps[0].radios;
    expect(r1.clientTotal).toBe(1);
    expect(r2.clientTotal).toBe(2);
  });

  it("gives a client its radio's band, and its SSID's VLAN when it states none", () => {
    const [r1, r2] = apTree().aps[0].radios;
    const laptop = r2.clients.find((c: any) => c.mac === "11:11:11:11:11:11");
    // Reported 2.4GHz, but it is on the 5 GHz radio.
    expect(laptop.band).toBe("5GHz");
    expect(laptop.vlanId).toBe(20);
    expect(laptop.name).toBe("LAPTOP-JD");
    expect(r2.clients.find((c: any) => c.mac === "22:22:22:22:22:22").vlanId).toBe(10);
    // The station's own VLAN wins.
    expect(r1.clients[0].vlanId).toBe(99);
  });

  it("groups clients into radios from what they name when there is no inventory", () => {
    const t = AS.buildWirelessTable({
      radios: null,
      stations: [
        { staMacAddr: "a", band: "5GHz" },
        { staMacAddr: "b", radioId: 2, band: "5GHz" },
        { staMacAddr: "c", band: "2.4GHz" },
        { staMacAddr: "d" },
      ],
    });
    const rs = t.aps[0].radios;
    expect(rs.map((r: any) => r.label)).toEqual(["Radio 2", "2.4 GHz radio", "5 GHz radio", "Not matched to a radio"]);
    expect(rs.map((r: any) => r.key)).toEqual(["radio-2", "radio-band-2.4GHz", "radio-band-5GHz", "radio-unmatched"]);
    expect(rs[0].synthetic).toBe(true);
    expect(rs[0].radioIndex).toBe(2);
    expect(rs[0].channelUtilPct).toBeNull();
    expect(t.radioCount).toBe(3);
  });

  it("falls back to the one radio on a client's band", () => {
    const t = AS.buildWirelessTable({ radios: radios(), stations: [{ staMacAddr: "e", band: "2.4GHz" }] });
    expect(macs(t.aps[0].radios[0])).toEqual(["e"]);
  });
});

describe("buildWirelessTable — a FortiGate's tab", () => {
  const input = () => ({
    accessPoints: [
      { id: "ap-b", hostname: "FAP-B", ipAddress: "10.1.1.2", model: "FAP231F", monitored: true },
      { id: "ap-a", hostname: "FAP-A", ipAddress: "10.1.1.1", model: "FAP431F", serialNumber: "FP431FTF0001" },
    ],
    radios: [
      { apAssetId: "ap-a", radioIndex: 1, band: "2.4GHz", channel: 1, bandwidthMhz: 20, channelUtilPct: 40 },
      { apAssetId: "ap-a", radioIndex: 2, band: "5GHz", channel: 36, bandwidthMhz: 40, channelUtilPct: 75 },
    ],
    stations: [
      { apAssetId: "ap-a", staMacAddr: "01", radioId: 2, ssid: "CORP", vlanId: 10 },
      { apAssetId: "ap-b", staMacAddr: "02", radioId: 1, band: "2.4GHz", ssid: "GUEST" },
    ],
  });

  it("is one AP node per access point, in the order given, with prefixed keys", () => {
    const t = AS.buildWirelessTable(input());
    expect(t.scope).toBe("controller");
    expect(t.aps.map((a: any) => a.label)).toEqual(["FAP-B", "FAP-A"]);
    expect(t.aps[1].key).toBe("ap:ap-a");
    expect(t.aps[1].radios[1].key).toBe("ap-a|radio-2");
    expect(t.aps[1].radios[1].apId).toBe("ap-a");
    // AP B has no radio inventory: its client is grouped into a radio.
    expect(t.aps[0].radios[0].key).toBe("ap-b|radio-1");
    expect(t.aps[0].radios[0].synthetic).toBe(true);
    expect(t.clientCount).toBe(2);
  });

  it("reads an absent `radios` as no inventory, grouping every AP's clients", () => {
    const t = AS.buildWirelessTable({ ...input(), radios: undefined });
    expect(t.aps[1].radios.map((r: any) => r.label)).toEqual(["Radio 2"]);
    expect(t.aps[1].radios[0].synthetic).toBe(true);
  });
});

describe("wirelessFilterOptions", () => {
  it("offers the SSIDs and bands the table holds, bands in frequency order", () => {
    const o = AS.wirelessFilterOptions(apTree());
    expect(o.ssid).toEqual(["CORP", "GUEST", "OLD"]);
    expect(o.band).toEqual([{ value: "2.4GHz", label: "2.4 GHz" }, { value: "5GHz", label: "5 GHz" }]);
  });
});

describe("filterWirelessTable", () => {
  const f = (filters: Record<string, unknown>) => AS.filterWirelessTable(apTree(), filters);

  it("returns the tree unfiltered when no filter narrows anything", () => {
    const v = f({ ssid: [], name: "  ", vlan: "!" });
    expect(v.filtered).toBe(false);
    expect(v.shownClientCount).toBe(4);
  });

  it("keeps a matching client's radio as a heading, and drops the rest", () => {
    const v = f({ name: "laptop-jd" });
    expect(v.filtered).toBe(true);
    expect(radioLabels(v.aps[0])).toEqual(["Radio 2"]);
    expect(macs(v.aps[0].radios[0])).toEqual(["11:11:11:11:11:11"]);
    expect(v.aps[0].radios[0].match).toBe(false);
    // "1 of 2 clients" on the heading.
    expect(v.aps[0].radios[0].clientTotal).toBe(2);
    expect(v.shownClientCount).toBe(1);
  });

  it("matches a MAC fragment typed without separators", () => {
    expect(macs(f({ name: "333333" }).aps[0].radios[0])).toEqual(["33:33:33:33:33:33"]);
  });

  it("keeps every client of a radio the filter matches", () => {
    const v = f({ name: "radio 2" });
    expect(radioLabels(v.aps[0])).toEqual(["Radio 2"]);
    expect(v.aps[0].radios[0].match).toBe(true);
    expect(v.aps[0].radios[0].clients).toHaveLength(2);
  });

  // Channel exists only on a radio; the client rows inherit the radio's pass.
  it("tests a column only on the rows that have it", () => {
    const v = f({ channel: "6" });
    expect(radioLabels(v.aps[0])).toEqual(["Radio 1"]);
    expect(macs(v.aps[0].radios[0])).toEqual(["33:33:33:33:33:33"]);
  });

  it("is exact on a bare VLAN or channel number", () => {
    // 149 contains "4" and "49"; neither is channel 4 / 49.
    expect(f({ channel: "49" }).aps).toEqual([]);
    expect(macs(f({ vlan: "10" }).aps[0].radios[0])).toEqual(["22:22:22:22:22:22"]);
  });

  it("takes comparisons on numeric columns, utilization rounded", () => {
    expect(radioLabels(f({ util: ">80" }).aps[0])).toEqual(["Radio 2"]);
    // 83.4 reads (and compares) as 83.
    expect(f({ util: "=83" }).aps[0].radios).toHaveLength(1);
    expect(f({ util: ">83" }).aps).toEqual([]);
    const weak = f({ power: "<-65" });
    expect(weak.aps[0].radios.flatMap(macs)).toEqual(["11:11:11:11:11:11"]);
  });

  it("ANDs filters on two columns, across levels", () => {
    // CORP clients on the 5 GHz radio only.
    const v = f({ ssid: ["CORP"], band: ["5GHz"] });
    expect(v.aps[0].radios.flatMap(macs)).toEqual(["22:22:22:22:22:22"]);
  });

  it("counts a client as its radio's band", () => {
    // The laptop reported 2.4GHz, but rides the 5 GHz radio.
    const v = f({ band: ["2.4GHz"] });
    expect(v.aps[0].radios.flatMap(macs)).toEqual(["33:33:33:33:33:33"]);
  });

  it("supports exclusion, not-contains and empty / not-empty", () => {
    expect(f({ ssid: "!corp" }).aps[0].radios.flatMap(macs)).toEqual(["11:11:11:11:11:11", "44:44:44:44:44:44"]);
    expect(f({ ssid: { op: "not-contains", q: "corp" } }).shownClientCount).toBe(2);
    expect(f({ ip: { op: "empty" } }).aps[0].radios.flatMap(macs)).toEqual(["33:33:33:33:33:33", "44:44:44:44:44:44"]);
    expect(f({ ip: { op: "notempty" } }).shownClientCount).toBe(2);
  });

  it("matches an AP heading by name, IP, model or serial on a FortiGate's tab, keeping its subtree", () => {
    const t = AS.buildWirelessTable({
      accessPoints: [{ id: "a", hostname: "LOBBY", model: "FAP231F" }, { id: "b", hostname: "DOCK", model: "FAP431F" }],
      radios: [{ apAssetId: "a", radioIndex: 1, band: "5GHz" }, { apAssetId: "b", radioIndex: 1, band: "5GHz" }],
      stations: [{ apAssetId: "a", staMacAddr: "01", radioId: 1 }, { apAssetId: "b", staMacAddr: "02", radioId: 1 }],
    });
    const v = AS.filterWirelessTable(t, { name: "431" });
    expect(v.aps.map((a: any) => a.label)).toEqual(["DOCK"]);
    expect(v.aps[0].match).toBe(true);
    expect(v.aps[0].radios.flatMap(macs)).toEqual(["02"]);
    expect(v.aps[0].shownClientCount).toBe(1);
  });

  it("never mutates the tree it was given", () => {
    const t = apTree();
    AS.filterWirelessTable(t, { name: "laptop" });
    expect(t.aps[0].radios).toHaveLength(3);
    expect(t.filtered).toBe(false);
  });
});

describe("sortWirelessTable", () => {
  it("sorts the rows that have the column inside their parent, level by level", () => {
    const v = AS.sortWirelessTable(apTree(), "power", "asc");
    // Radios by their percentage (70 < 100), the unmatched bucket last.
    expect(radioLabels(v.aps[0])).toEqual(["Radio 1", "Radio 2", "Not matched to a radio"]);
    // Clients by signal inside radio 2.
    expect(macs(v.aps[0].radios[1])).toEqual(["11:11:11:11:11:11", "22:22:22:22:22:22"]);
    const d = AS.sortWirelessTable(apTree(), "power", "desc");
    expect(radioLabels(d.aps[0])).toEqual(["Radio 2", "Radio 1", "Not matched to a radio"]);
    expect(macs(d.aps[0].radios[0])).toEqual(["22:22:22:22:22:22", "11:11:11:11:11:11"]);
  });

  it("leaves the levels without the column in their natural order", () => {
    // SSID is a client column: radios stay in index order.
    const v = AS.sortWirelessTable(apTree(), "ssid", "desc");
    expect(radioLabels(v.aps[0])).toEqual(["Radio 1", "Radio 2", "Not matched to a radio"]);
    expect(macs(v.aps[0].radios[1])).toEqual(["11:11:11:11:11:11", "22:22:22:22:22:22"]);
  });

  it("puts blanks last both ways", () => {
    const asc = AS.sortWirelessTable(apTree(), "util", "asc");
    const desc = AS.sortWirelessTable(apTree(), "util", "desc");
    expect(radioLabels(asc.aps[0])[1]).toBe("Radio 1");
    expect(radioLabels(desc.aps[0])[1]).toBe("Radio 1");
  });

  it("orders access points by name on a FortiGate's tab, and returns an unsorted tree for no key", () => {
    const t = AS.buildWirelessTable({
      accessPoints: [{ id: "1", hostname: "FAP-10" }, { id: "2", hostname: "FAP-9" }],
      stations: [],
    });
    expect(AS.sortWirelessTable(t, "name", "asc").aps.map((a: any) => a.label)).toEqual(["FAP-9", "FAP-10"]);
    expect(AS.sortWirelessTable(t, null, "asc")).toBe(t);
  });
});

describe("wifiSignalSeverity", () => {
  it("leaves -65 dBm and better uncoloured", () => {
    expect(AS.wifiSignalSeverity(-40)).toBeNull();
    expect(AS.wifiSignalSeverity(-65)).toBeNull();
  });
  it("bands worse readings as warning, serious, critical", () => {
    expect(AS.wifiSignalSeverity(-66)).toBe("warning");
    expect(AS.wifiSignalSeverity(-72)).toBe("warning");
    expect(AS.wifiSignalSeverity(-73)).toBe("serious");
    expect(AS.wifiSignalSeverity(-80)).toBe("serious");
    expect(AS.wifiSignalSeverity(-81)).toBe("critical");
    expect(AS.wifiSignalSeverity("-90")).toBe("critical");
  });
  it("agrees with the Device Map's mesh-link bands (topology-render meshSignalClass) at every dBm", () => {
    const code = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../public/js/topology-render.js"), "utf8");
    const sandbox: { window: Record<string, any> } = { window: {} };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    const meshSignalClass = sandbox.window.PolarisTopologyRender.meshSignalClass;
    const map: Record<string, string | null> = { good: null, fair: "warning", weak: "serious", poor: "critical" };
    for (let dbm = -100; dbm <= -20; dbm++) {
      expect(AS.wifiSignalSeverity(dbm), dbm + " dBm").toBe(map[meshSignalClass(dbm)]);
    }
  });
  it("answers null for an absent or non-numeric reading", () => {
    expect(AS.wifiSignalSeverity(null)).toBeNull();
    expect(AS.wifiSignalSeverity(undefined)).toBeNull();
    expect(AS.wifiSignalSeverity("")).toBeNull();
    expect(AS.wifiSignalSeverity("n/a")).toBeNull();
  });
});
