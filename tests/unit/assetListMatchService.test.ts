/**
 * tests/unit/assetListMatchService.test.ts — rule 205: matching an attached
 * asset list against the inventory.
 *
 * Pinned: column detection by header AND values; normalization (case, MAC
 * format, IPv6 form, DOMAIN\host, trailing dot, vendor placeholder serials);
 * the six results and how identifiers combine (intersection → found /
 * ambiguous / conflict, partial only when nothing hit exactly); the
 * difference notes; the summary counts; the prompt note and CSV safety.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

import {
  detectIdentifierColumns, buildAssetIndex, matchRow, matchRows, normHost, normIp, normMac, normSerial,
  shortHost, sheetPromptNote, csvCell, type IndexedAsset,
} from "../../src/services/assetListMatchService.js";

const asset = (over: Partial<IndexedAsset> & { id: string }): IndexedAsset => ({
  hostname: null, dnsName: null, ipAddress: null, macAddress: null, serialNumber: null, assetTag: null,
  assetType: "server", status: "active", ...over,
});

const idx = buildAssetIndex(
  [
    asset({ id: "A", hostname: "SW-NSH-01", dnsName: "sw-nsh-01.corp.local", ipAddress: "10.1.1.10", macAddress: "AA:BB:CC:00:00:01", serialNumber: "FS1E48T0001", assetTag: "RG-001" }),
    asset({ id: "B", hostname: "fw-hub-1", ipAddress: "10.1.1.1", serialNumber: "FGT60F0002", status: "decommissioned" }),
    asset({ id: "C", hostname: "printer", ipAddress: "10.2.2.2", serialNumber: "To be filled by O.E.M." }),
    asset({ id: "D", hostname: "printer", ipAddress: "10.2.2.3" }),
    asset({ id: "E", hostname: "web01.corp.local", ipAddress: "2001:db8::10" }),
  ],
  [{ assetId: "A", mac: "aa:bb:cc:00:00:99" }],
  [{ assetId: "B", ip: "192.168.50.1" }],
);

const COLS = ["Hostname", "IP", "MAC", "Serial", "Tag"];
const MAP = { Hostname: "hostname", IP: "ip", MAC: "mac", Serial: "serial", Tag: "assetTag" } as const;
const row = (o: Partial<Record<(typeof COLS)[number], string>>) => COLS.map((c) => o[c] ?? "");

describe("normalizers", () => {
  it("hostnames: case, trailing dot, DOMAIN\\ prefix", () => {
    expect(normHost("CORP\\SW-01.")).toBe("sw-01");
    expect(normHost("n/a")).toBeNull();
    expect(shortHost("sw-01.corp.local")).toBe("sw-01");
    expect(shortHost("10.0.0.1")).toBe("10.0.0.1");
  });
  it("IPs: a /prefix dropped, IPv6 compressed", () => {
    expect(normIp("10.0.0.1/24")).toBe("10.0.0.1");
    expect(normIp("2001:DB8:0:0::10")).toBe("2001:db8::10");
    expect(normIp("server")).toBeNull();
  });
  it("MACs in any format, never all-zero", () => {
    expect(normMac("aabb.cc00.0001")).toBe("AA:BB:CC:00:00:01");
    expect(normMac("00-00-00-00-00-00")).toBeNull();
  });
  it("serials: placeholders are not identities", () => {
    expect(normSerial(" fs1e 48t0001 ")).toBe("FS1E48T0001");
    expect(normSerial("To be filled by O.E.M.")).toBeNull();
    expect(normSerial("Default string")).toBeNull();
  });
});

describe("detectIdentifierColumns", () => {
  it("reads header hints confirmed by values, and values alone for IP / MAC", () => {
    const columns = ["Device Name", "Mgmt", "NIC", "S/N", "Asset Tag", "Owner Name", "Location"];
    const rows = [
      ["sw-01", "10.0.0.1", "aa:bb:cc:dd:ee:01", "123456789012", "RG-1", "Pat Lee", "Nashville"],
      ["sw-02", "10.0.0.2", "aa:bb:cc:dd:ee:02", "123456789013", "RG-2", "Sam Roe", "Knoxville"],
    ];
    expect(detectIdentifierColumns(columns, rows)).toEqual({
      "Device Name": "hostname", Mgmt: "ip", NIC: "mac", "S/N": "serial", "Asset Tag": "assetTag",
    });
  });
  it("a serial header wins over hex-looking values", () => {
    expect(detectIdentifierColumns(["Serial Number"], [["aabbccddeeff"], ["112233445566"]])).toEqual({ "Serial Number": "serial" });
  });
  it("a Name column of people is not a hostname column", () => {
    expect(detectIdentifierColumns(["Name"], [["Pat Lee"], ["Sam Roe"]])).toEqual({});
  });
});

describe("matchRow", () => {
  it("found on one identifier, any case / format", () => {
    expect(matchRow(row({ Hostname: "sw-nsh-01" }), COLS, MAP, idx)).toMatchObject({ r: "found", a: "A", on: ["Hostname"] });
    expect(matchRow(row({ MAC: "AABB.CC00.0099" }), COLS, MAP, idx)).toMatchObject({ r: "found", a: "A" });
    expect(matchRow(row({ IP: "2001:DB8::10" }), COLS, MAP, idx)).toMatchObject({ r: "found", a: "E" });
    expect(matchRow(row({ Hostname: "sw-nsh-01.corp.local." }), COLS, MAP, idx)).toMatchObject({ r: "found", a: "A" });
  });

  it("several identifiers that agree are all named", () => {
    expect(matchRow(row({ Hostname: "SW-NSH-01", Serial: "fs1e48t0001", Tag: "rg-001" }), COLS, MAP, idx))
      .toMatchObject({ r: "found", a: "A", on: ["Hostname", "Serial", "Tag"] });
  });

  it("notes an identifier Polaris holds differently", () => {
    const m = matchRow(row({ Hostname: "sw-nsh-01", Serial: "OTHER123", IP: "10.9.9.9" }), COLS, MAP, idx);
    expect(m).toMatchObject({ r: "found", a: "A" });
    expect(m.n).toContain("Serial in Polaris: FS1E48T0001");
    expect(m.n).toContain("IP in Polaris: 10.1.1.10");
  });

  it("ambiguous when one identifier fits several assets", () => {
    expect(matchRow(row({ Hostname: "printer" }), COLS, MAP, idx)).toMatchObject({ r: "ambiguous", k: 2, c: ["C", "D"] });
  });

  it("a second identifier settles an ambiguous one", () => {
    expect(matchRow(row({ Hostname: "printer", IP: "10.2.2.3" }), COLS, MAP, idx)).toMatchObject({ r: "found", a: "D" });
  });

  it("conflict when identifiers point at different assets", () => {
    const m = matchRow(row({ Hostname: "sw-nsh-01", Serial: "FGT60F0002" }), COLS, MAP, idx);
    expect(m.r).toBe("conflict");
    expect(m.c?.sort()).toEqual(["A", "B"]);
    expect(m.n).toMatch(/Hostname matches SW-NSH-01; Serial matches fw-hub-1/);
  });

  it("partial on a short name or a former address, only when nothing hit exactly", () => {
    expect(matchRow(row({ Hostname: "web01" }), COLS, MAP, idx)).toMatchObject({ r: "partial", a: "E" });
    const held = matchRow(row({ IP: "192.168.50.1" }), COLS, MAP, idx);
    expect(held).toMatchObject({ r: "partial", a: "B" });
    expect(held.n).toContain("an address it held before");
    // An exact hit elsewhere wins over the partial one.
    expect(matchRow(row({ Hostname: "web01", IP: "10.1.1.1" }), COLS, MAP, idx)).toMatchObject({ r: "found", a: "B" });
  });

  it("a placeholder serial never matches", () => {
    expect(matchRow(row({ Serial: "To be filled by O.E.M." }), COLS, MAP, idx)).toEqual({ r: "no_identifier" });
  });

  it("not found / no identifier", () => {
    expect(matchRow(row({ Hostname: "nope" }), COLS, MAP, idx)).toEqual({ r: "not_found" });
    expect(matchRow(row({ Hostname: "n/a", IP: "" }), COLS, MAP, idx)).toEqual({ r: "no_identifier" });
  });
});

describe("matchRows + the prompt note", () => {
  it("counts every result, matched-on kinds, decommissioned and differences", () => {
    const rows = [
      row({ Hostname: "sw-nsh-01" }),
      row({ IP: "10.1.1.1" }), // B, decommissioned
      row({ Hostname: "printer" }),
      row({ Hostname: "ghost" }),
      row({}),
      row({ Hostname: "sw-nsh-01", Serial: "ZZZ999" }),
    ];
    const { results, summary } = matchRows(COLS, rows, MAP, idx, new Date("2026-12-03T12:00:00Z"));
    expect(results.map((r) => r.r)).toEqual(["found", "found", "ambiguous", "not_found", "no_identifier", "found"]);
    expect(summary.counts).toMatchObject({ found: 3, ambiguous: 1, not_found: 1, no_identifier: 1, partial: 0, conflict: 0 });
    expect(summary.matchedOn).toEqual({ hostname: 2, ip: 1 });
    expect(summary.decommissioned).toBe(1);
    expect(summary.withDifferences).toBe(1);

    const note = sheetPromptNote({
      id: "s1", messageId: "m1", fileName: "list.xlsx", sheetName: "Assets", columns: COLS, rowCount: rows.length,
      summary, createdAt: new Date(),
    });
    expect(note).toContain('"list.xlsx", sheet "Assets" (sheetId s1) — 6 rows');
    expect(note).toContain("Found 3, Ambiguous 1, Not found 1, No identifier 1");
    expect(note).toContain("1 matched asset(s) are decommissioned");
  });

  it("the note says when no column was recognized", () => {
    const { summary } = matchRows(["X"], [["a"]], {}, idx);
    const note = sheetPromptNote({ id: "s", messageId: "m", fileName: "f.csv", sheetName: null, columns: ["X"], rowCount: 1, summary, createdAt: new Date() });
    expect(note).toMatch(/NO column was recognized.*rematch_sheet/);
  });
});

describe("csvCell", () => {
  it("quotes and neutralizes formulas, leaves numbers", () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-12")).toBe("-12");
    expect(csvCell(null)).toBe("");
  });
});
