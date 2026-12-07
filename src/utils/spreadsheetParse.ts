/**
 * src/utils/spreadsheetParse.ts — read an uploaded .xlsx or .csv into a header
 * row and text rows (business rule 205: a spreadsheet of assets attached to
 * the AI assistant).
 *
 * The file is someone's export, so nothing about it is trusted:
 *   - the type comes from the leading bytes (a zip is an .xlsx, anything else
 *     that decodes as text is a CSV), never from the name or the upload's type;
 *   - an .xlsx is a zip, and a small zip can inflate to gigabytes, so its
 *     central directory is read FIRST (zipInflatedSize) and a workbook that
 *     declares more than MAX_INFLATED_BYTES, too many entries, or ZIP64 sizes
 *     is refused before read-excel-file unpacks anything;
 *   - rows, columns and cell length are capped (SHEET_LIMITS) — past the row
 *     cap the upload is refused with the count, not silently cut, because a
 *     "which of these exist" answer over part of a list reads as an answer
 *     over all of it. The same holds for a workbook: EVERY worksheet with data
 *     is read (each becomes its own list), the row cap counts all of them
 *     together, and a workbook with more than maxSheets such worksheets is
 *     refused rather than read in part.
 *
 * Every cell comes back as trimmed text: numbers as written (a serial stored
 * as a number stays its digits), dates as ISO dates, booleans as TRUE/FALSE.
 */

import readXlsxFile from "read-excel-file/node";
import { AppError } from "./errors.js";

export const SHEET_LIMITS = {
  /** Upload size, either format. */
  maxBytes: 10 * 1024 * 1024,
  /** Data rows (the header row not counted). */
  maxRows: 25_000,
  /** Worksheets with data rows in one workbook — each is matched and noted to the model separately. */
  maxSheets: 10,
  maxColumns: 100,
  /** A longer cell is cut — no identifier is this long. */
  maxCellChars: 500,
} as const;

/** What an .xlsx may declare it inflates to, all entries together. */
const MAX_INFLATED_BYTES = 200 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5_000;

export interface ParsedSheet {
  /** The workbook sheet that was read; null for a CSV. */
  sheetName: string | null;
  /** The header row, made unique and non-empty ("Column 3", "Name (2)"). */
  columns: string[];
  /** Data rows, each exactly columns.length long. */
  rows: string[][];
}

/** True when the bytes are a zip (an .xlsx / .xlsm is one). */
function isZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

/** The legacy binary .xls (an OLE compound file) — not readable here. */
function isOleCompound(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
}

/**
 * The total uncompressed size a zip's central directory declares, and its
 * entry count. Throws a 400 for a zip whose directory cannot be found or that
 * uses ZIP64 (no spreadsheet of a few MB needs it). Exported for tests.
 */
export function zipInflatedSize(buf: Buffer): { entries: number; bytes: number } {
  // End of central directory: 22 bytes + a comment of up to 65 535.
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new AppError(400, "The spreadsheet is damaged (not a complete .xlsx file)");
  const entries = buf.readUInt16LE(eocd + 10);
  const dirSize = buf.readUInt32LE(eocd + 12);
  const dirOffset = buf.readUInt32LE(eocd + 16);
  if (entries === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
    throw new AppError(400, "That workbook is too large to read");
  }
  if (dirOffset + dirSize > buf.length) throw new AppError(400, "The spreadsheet is damaged (not a complete .xlsx file)");
  let p = dirOffset;
  let bytes = 0;
  for (let n = 0; n < entries; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new AppError(400, "The spreadsheet is damaged (not a complete .xlsx file)");
    }
    const size = buf.readUInt32LE(p + 24);
    if (size === 0xffffffff) throw new AppError(400, "That workbook is too large to read");
    bytes += size;
    p += 46 + buf.readUInt16LE(p + 28) + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return { entries, bytes };
}

/** One cell as text. Exported for tests. */
export function cellText(v: unknown): string {
  if (v == null) return "";
  let s: string;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return "";
    // A date-only cell is midnight UTC; keep the time only when there is one.
    const iso = v.toISOString();
    s = iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.replace(".000Z", "Z");
  } else if (typeof v === "number") {
    s = Number.isFinite(v) ? (Number.isInteger(v) ? v.toFixed(0) : String(v)) : "";
  } else if (typeof v === "boolean") {
    s = v ? "TRUE" : "FALSE";
  } else {
    s = String(v);
  }
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  return s.length > SHEET_LIMITS.maxCellChars ? s.slice(0, SHEET_LIMITS.maxCellChars) : s;
}

/** The delimiter a CSV's first line uses: the most frequent of , ; tab outside quotes. */
function detectDelimiter(text: string): string {
  const end = text.indexOf("\n");
  const line = end < 0 ? text : text.slice(0, end);
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch in counts) counts[ch]++;
  }
  const [best, count] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return count > 0 ? best : ",";
}

/**
 * RFC 4180 CSV: quoted fields may hold the delimiter, newlines and doubled
 * quotes; CRLF or LF line ends. Stops once `maxRows` rows are read (the
 * caller refuses the upload past its cap). Exported for tests.
 */
export function parseCsv(text: string, maxRows: number = Number.MAX_SAFE_INTEGER): string[][] {
  const delim = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === "") { quoted = true; i++; continue; }
    if (ch === delim) { row.push(field); field = ""; i++; continue; }
    if (ch === "\r" || ch === "\n") {
      row.push(field); field = "";
      rows.push(row); row = [];
      if (rows.length >= maxRows) return rows;
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += ch; i++;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** UTF-8 (BOM stripped), or Windows-1252 when the bytes are not valid UTF-8 (an Excel "CSV" save). */
function decodeText(buf: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    text = new TextDecoder("windows-1252").decode(buf);
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * The header row's index: the first of the opening rows with at least half as
 * many filled cells as the fullest opening row (and at least two, when any row
 * has two) — so a title line above the table ("Asset export — May") is
 * skipped. Exported for tests.
 */
export function findHeaderRow(rows: string[][]): number {
  const filled = (r: string[]) => r.filter((c) => c !== "").length;
  const head = rows.slice(0, 10);
  const most = Math.max(0, ...head.map(filled));
  if (most === 0) return -1;
  const need = Math.max(Math.min(2, most), Math.ceil(most / 2));
  return head.findIndex((r) => filled(r) >= need);
}

/** Header names made non-empty and unique. Exported for tests. */
export function uniqueColumns(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((h, i) => {
    const base = h.replace(/\s+/g, " ").trim() || `Column ${i + 1}`;
    const key = base.toLowerCase();
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return n === 1 ? base : `${base} (${n})`;
  });
}

/** Cells as text → header + rows, trimmed to the used width, empty rows dropped. Exported for tests. */
export function tabulate(cells: string[][], sheetName: string | null): ParsedSheet {
  const headerAt = findHeaderRow(cells);
  if (headerAt < 0) throw new AppError(400, "The spreadsheet is empty");
  const body = cells.slice(headerAt + 1).filter((r) => r.some((c) => c !== ""));
  // The used width: the header's last filled cell or any row's, whichever is wider.
  let width = 0;
  for (const r of [cells[headerAt], ...body]) {
    for (let c = r.length - 1; c >= width; c--) if (r[c] !== "") { width = c + 1; break; }
  }
  if (width > SHEET_LIMITS.maxColumns) {
    throw new AppError(400, `The spreadsheet has ${width} columns — at most ${SHEET_LIMITS.maxColumns} can be read. Remove the columns you do not need.`);
  }
  if (body.length > SHEET_LIMITS.maxRows) {
    throw new AppError(400, `The spreadsheet has more than ${SHEET_LIMITS.maxRows.toLocaleString("en-US")} rows — split it into smaller files.`);
  }
  if (!body.length) throw new AppError(400, "The spreadsheet has a header row but no data rows");
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? "");
  return { sheetName, columns: uniqueColumns(pad(cells[headerAt])), rows: body.map(pad) };
}

/** True when the cells hold a header row with at least one filled row under it. */
function hasDataRows(cells: string[][]): boolean {
  const headerAt = findHeaderRow(cells);
  return headerAt >= 0 && cells.slice(headerAt + 1).some((r) => r.some((c) => c !== ""));
}

/**
 * Every worksheet of a workbook that holds a table, in workbook order. A sheet
 * with nothing under its header (a notes tab, a legend, a title page) is passed
 * over; a fault in a sheet that IS read names the sheet. Exported for tests.
 */
export function tabulateWorkbook(sheets: Array<{ sheet: string; cells: string[][] }>): ParsedSheet[] {
  const tables = sheets.filter((s) => hasDataRows(s.cells));
  if (!tables.length) {
    // Nothing under any header: report what the first non-empty sheet lacks.
    const first = sheets.find((s) => s.cells.some((r) => r.some((c) => c !== "")));
    if (!first) throw new AppError(400, "The spreadsheet is empty");
    return [tabulate(first.cells, first.sheet)];
  }
  if (tables.length > SHEET_LIMITS.maxSheets) {
    throw new AppError(400, `The workbook has ${tables.length} sheets with data — at most ${SHEET_LIMITS.maxSheets} can be read at once. Split it into smaller workbooks.`);
  }
  const out: ParsedSheet[] = [];
  let total = 0;
  for (const s of tables) {
    let t: ParsedSheet;
    try {
      t = tabulate(s.cells, s.sheet);
    } catch (err) {
      if (err instanceof AppError && tables.length > 1) throw new AppError(err.httpStatus, `Sheet "${s.sheet}": ${err.message}`);
      throw err;
    }
    total += t.rows.length;
    if (total > SHEET_LIMITS.maxRows) {
      throw new AppError(400, `The workbook has more than ${SHEET_LIMITS.maxRows.toLocaleString("en-US")} rows across its sheets — split it into smaller files.`);
    }
    out.push(t);
  }
  return out;
}

/**
 * Read an uploaded spreadsheet: one table for a CSV, one per worksheet with
 * data for a workbook. A 400 names what is wrong with it in words the person
 * can act on; nothing here throws anything else for bad input.
 */
export async function parseSpreadsheet(buf: Buffer): Promise<ParsedSheet[]> {
  if (!buf.length) throw new AppError(400, "The spreadsheet is empty");
  if (buf.length > SHEET_LIMITS.maxBytes) throw new AppError(413, "The spreadsheet must be 10 MB or smaller");
  if (isOleCompound(buf)) {
    throw new AppError(400, "That is an old-format .xls workbook — save it as .xlsx or .csv and attach it again");
  }
  if (isZip(buf)) {
    const { entries, bytes } = zipInflatedSize(buf);
    if (entries > MAX_ZIP_ENTRIES || bytes > MAX_INFLATED_BYTES) {
      throw new AppError(400, "That workbook is too large to read once unpacked — save the sheet you need as .csv");
    }
    let sheets: Array<{ sheet: string; data: unknown[][] }>;
    try {
      sheets = await readXlsxFile(buf) as Array<{ sheet: string; data: unknown[][] }>;
    } catch {
      throw new AppError(400, "That file could not be read as an Excel workbook (.xlsx)");
    }
    // Every worksheet with data. Rows past the cap are refused in
    // tabulateWorkbook; reading them all first is bounded by MAX_INFLATED_BYTES above.
    return tabulateWorkbook(sheets.map((s) => ({ sheet: s.sheet, cells: s.data.map((r) => r.map(cellText)) })));
  }
  const text = decodeText(buf);
  if (text.includes("\u0000")) throw new AppError(400, "That file is not a spreadsheet — attach an .xlsx or .csv file");
  // +12: room for a title line and the header above the cap's worth of data.
  const cells = parseCsv(text, SHEET_LIMITS.maxRows + 12).map((r) => r.map(cellText));
  return [tabulate(cells, null)];
}
