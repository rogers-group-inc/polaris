/**
 * tests/unit/spreadsheetParse.test.ts — rule 205: reading an uploaded asset
 * list (.xlsx or .csv) into a header and text rows.
 *
 * Pinned: the type comes from the bytes (zip = workbook, old .xls refused,
 * anything else decoded as CSV); a zip that declares a huge inflated size is
 * refused before it is unpacked; the title row above a table is skipped;
 * numbers keep their digits; the row cap refuses rather than cuts.
 */

import { describe, it, expect } from "vitest";
import writeXlsxFile from "write-excel-file/node";
import {
  parseSpreadsheet, parseCsv, cellText, findHeaderRow, uniqueColumns, tabulate, zipInflatedSize, SHEET_LIMITS,
} from "../../src/utils/spreadsheetParse.js";

describe("parseCsv", () => {
  it("reads quoted fields with commas, quotes and newlines", () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi""\nthere"\r\n')).toEqual([["a", "b"], ["x, y", 'say "hi"\nthere']]);
  });
  it("detects ; and tab delimiters from the first line", () => {
    expect(parseCsv("Host;IP\nsw1;10.0.0.1")).toEqual([["Host", "IP"], ["sw1", "10.0.0.1"]]);
    expect(parseCsv("Host\tIP\nsw1\t10.0.0.1")).toEqual([["Host", "IP"], ["sw1", "10.0.0.1"]]);
  });
  it("stops at maxRows", () => {
    expect(parseCsv("a\nb\nc\nd", 2)).toEqual([["a"], ["b"]]);
  });
});

describe("cellText", () => {
  it("keeps a large integer's digits and dates as ISO", () => {
    expect(cellText(123456789012)).toBe("123456789012");
    expect(cellText(1.5)).toBe("1.5");
    expect(cellText(new Date("2025-03-04T00:00:00Z"))).toBe("2025-03-04");
    expect(cellText(true)).toBe("TRUE");
    expect(cellText(null)).toBe("");
    expect(cellText("  x\u0001 ")).toBe("x");
  });
  it("cuts a very long cell", () => {
    expect(cellText("a".repeat(SHEET_LIMITS.maxCellChars + 50))).toHaveLength(SHEET_LIMITS.maxCellChars);
  });
});

describe("header row + columns", () => {
  it("skips a title line above the table", () => {
    const rows = [["Asset export May", "", ""], ["", "", ""], ["Host", "IP", "Serial"], ["a", "1", "x"]];
    expect(findHeaderRow(rows)).toBe(2);
  });
  it("names empty headers and makes repeats unique", () => {
    expect(uniqueColumns(["Name", "", "name", " IP  addr "])).toEqual(["Name", "Column 2", "name (2)", "IP addr"]);
  });
  it("trims to the used width and drops empty rows", () => {
    const t = tabulate([["Host", "IP", ""], ["a", "1", ""], ["", "", ""], ["b", "", ""]], null);
    expect(t.columns).toEqual(["Host", "IP"]);
    expect(t.rows).toEqual([["a", "1"], ["b", ""]]);
  });
  it("refuses past the row cap instead of cutting", () => {
    const cells = [["Host"], ...Array.from({ length: SHEET_LIMITS.maxRows + 1 }, (_, i) => [`h${i}`])];
    expect(() => tabulate(cells, null)).toThrow(/more than/);
  });
  it("refuses a header with no data", () => {
    expect(() => tabulate([["Host", "IP"]], null)).toThrow(/no data rows/);
  });
});

describe("parseSpreadsheet", () => {
  it("reads a CSV (with a BOM) and a Windows-1252 one", async () => {
    const utf8 = await parseSpreadsheet(Buffer.from("﻿Host,IP\nsw1,10.0.0.1\n", "utf-8"));
    expect(utf8).toMatchObject({ sheetName: null, columns: ["Host", "IP"], rows: [["sw1", "10.0.0.1"]] });
    const cp1252 = await parseSpreadsheet(Buffer.from([...Buffer.from("Host,Site\nsw1,Caf"), 0xe9, 0x0a]));
    expect(cp1252.rows[0][1]).toBe("Café");
  });

  it("reads the first non-empty sheet of a workbook and names the others", async () => {
    const buf = await writeXlsxFile([
      { sheet: "Empty", data: [[null]] },
      { sheet: "Assets", data: [[{ value: "Hostname" }, { value: "Serial" }], [{ value: "sw01" }, { value: 123456789012 }]] },
      { sheet: "Notes", data: [[{ value: "x" }]] },
    ] as never).toBuffer();
    const t = await parseSpreadsheet(buf);
    expect(t.sheetName).toBe("Assets");
    expect(t.otherSheets).toEqual(["Notes"]);
    expect(t.columns).toEqual(["Hostname", "Serial"]);
    expect(t.rows).toEqual([["sw01", "123456789012"]]);
  });

  it("refuses an old binary .xls", async () => {
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
    await expect(parseSpreadsheet(ole)).rejects.toThrow(/old-format \.xls/);
  });

  it("refuses binary that is not a spreadsheet", async () => {
    await expect(parseSpreadsheet(Buffer.from([0x41, 0x00, 0x42]))).rejects.toThrow(/not a spreadsheet/);
  });

  it("refuses a zip that declares a huge inflated size before unpacking it", async () => {
    const buf = await writeXlsxFile([[{ value: "Host" }], [{ value: "a" }]] as never).toBuffer();
    const real = zipInflatedSize(buf);
    expect(real.entries).toBeGreaterThan(0);
    // Rewrite the first central-directory entry's uncompressed size to 300 MB.
    const forged = Buffer.from(buf);
    const eocd = forged.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const dir = forged.readUInt32LE(eocd + 16);
    forged.writeUInt32LE(300 * 1024 * 1024, dir + 24);
    await expect(parseSpreadsheet(forged)).rejects.toThrow(/too large to read once unpacked/);
  });

  it("refuses a truncated workbook", async () => {
    const buf = await writeXlsxFile([[{ value: "Host" }], [{ value: "a" }]] as never).toBuffer();
    await expect(parseSpreadsheet(buf.subarray(0, 200))).rejects.toThrow(/damaged/);
  });
});
