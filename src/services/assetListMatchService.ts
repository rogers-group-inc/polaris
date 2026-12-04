/**
 * src/services/assetListMatchService.ts — "do the assets in this spreadsheet
 * exist in Polaris?" (business rule 205).
 *
 * A spreadsheet attached to an AI assistant turn is matched HERE, by Polaris,
 * row by row against the whole inventory — never by the model, which could
 * neither read 10 000 rows nor be trusted to count them (rule 95(c)). The
 * model gets the summary and reads rows through the sheet_matches tool.
 *
 *   1. detectIdentifierColumns picks the columns that name a device —
 *      hostname / DNS name, IP, MAC, serial number, asset tag — from the
 *      header AND the values (a column of IPs is an IP column whatever its
 *      header says; a "Name" column of people is not a hostname column).
 *   2. loadAssetIndex reads every asset ONCE, in four narrow queries, into
 *      in-memory maps keyed by the normalized value. One upload costs the
 *      same four queries at 100 assets or 20 000; no per-row query.
 *   3. matchRow resolves each row (matchRows over all of them):
 *        exact hits from every identifier column are intersected —
 *          one asset left            → found
 *          several left              → ambiguous (the identifiers fit more than one)
 *          none left (they disagree) → conflict (hostname says A, serial says B)
 *        only when nothing hit exactly, the partial hits — a short name vs
 *        the asset's full DNS name, or an address the asset HELD (IP
 *        history) — resolve the same way to partial / ambiguous / conflict;
 *        no hit at all → not_found; no identifier value in the row → no_identifier.
 *      A found / partial row also notes each identifier the asset holds a
 *      DIFFERENT value for ("Serial in Polaris: …") — the audit half.
 *
 * Decommissioned assets are matched (a list of "what we own" should say a
 * device is retired, not that it is missing) and counted apart in the summary.
 *
 * OWNER-ONLY like the conversation it belongs to (rule 95(d)): every read
 * takes the session user's id and scopes through message → conversation.
 * Matching needs `assets` read; the route and the tools check it.
 */

import writeXlsxFile from "write-excel-file/node";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { canonicalIp, isValidIpAddress } from "../utils/cidr.js";
import { macColonUpperOrNull, isAllZeroMac } from "../utils/mac.js";
import { publicBaseUrl } from "../utils/publicUrl.js";

export const IDENTIFIER_KINDS = ["hostname", "ip", "mac", "serial", "assetTag"] as const;
export type IdentifierKind = (typeof IDENTIFIER_KINDS)[number];

export const KIND_LABELS: Record<IdentifierKind, string> = {
  hostname: "Hostname", ip: "IP", mac: "MAC", serial: "Serial", assetTag: "Asset tag",
};

export const MATCH_RESULTS = ["found", "partial", "ambiguous", "conflict", "not_found", "no_identifier"] as const;
export type MatchResult = (typeof MATCH_RESULTS)[number];

export const RESULT_LABELS: Record<MatchResult, string> = {
  found: "Found", partial: "Partial match", ambiguous: "Ambiguous", conflict: "Conflict",
  not_found: "Not found", no_identifier: "No identifier",
};

/** Column name → identifier kind. A column not named is not an identifier. */
export type ColumnMapping = Record<string, IdentifierKind>;

/**
 * One row's result, stored compactly (a 10 000-row sheet stores 10 000 of these):
 * r = result, a = the asset (found / partial), on = the columns that matched it,
 * c = candidate asset ids (ambiguous / conflict, at most 5), k = how many
 * candidates there were, n = notes.
 */
export interface RowMatch {
  r: MatchResult;
  a?: string;
  on?: string[];
  c?: string[];
  k?: number;
  n?: string;
}

export interface SheetSummary {
  rowCount: number;
  counts: Record<MatchResult, number>;
  /** Found + partial rows by the identifier kind that matched them (a row can count under several). */
  matchedOn: Partial<Record<IdentifierKind, number>>;
  /** Found / partial rows whose asset is decommissioned. */
  decommissioned: number;
  /** Found / partial rows whose identifiers disagree with the asset somewhere (a note was written). */
  withDifferences: number;
  mapping: ColumnMapping;
  matchedAt: string;
}

// ─── Normalizing ────────────────────────────────────────────────────────────

/** Values that mean "nothing here" in an export. */
const BLANKS = new Set(["", "-", "--", "n/a", "na", "none", "null", "nil", "unknown", "tbd", "?", "0"]);

/** Serials that are a vendor's placeholder, shared by every unit — never an identity. */
const PLACEHOLDER_SERIALS = new Set([
  "TOBEFILLEDBYO.E.M.", "DEFAULTSTRING", "SYSTEMSERIALNUMBER", "NOTSPECIFIED", "NOTAPPLICABLE",
  "123456789", "0123456789", "1234567890", "NONE", "UNKNOWN", "INVALID", "OEM", "CHASSISSERIALNUMBER",
]);

function isBlank(v: string | null | undefined): boolean {
  return v == null || BLANKS.has(v.trim().toLowerCase());
}

/** A hostname / DNS name as compared: lower case, no trailing dot, no `DOMAIN\` prefix. Exported for tests. */
export function normHost(v: string): string | null {
  let s = v.trim().toLowerCase();
  const slash = s.lastIndexOf("\\");
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/\.+$/, "");
  return s && !isBlank(s) ? s : null;
}

/** The first label of a name ("sw01" of "sw01.corp.local"); an address is returned whole. Exported for tests. */
export function shortHost(v: string): string {
  if (isValidIpAddress(v)) return v;
  const dot = v.indexOf(".");
  return dot > 0 ? v.slice(0, dot) : v;
}

/** An address as compared: canonical form, any "/prefix" dropped. Exported for tests. */
export function normIp(v: string): string | null {
  const s = v.trim().replace(/\/\d{1,3}$/, "");
  return canonicalIp(s);
}

/** A MAC as compared (colon upper case), never the all-zero one. Exported for tests. */
export function normMac(v: string): string | null {
  if (isAllZeroMac(v)) return null;
  return macColonUpperOrNull(v);
}

/** A serial as compared: upper case, whitespace removed; vendor placeholders are null. Exported for tests. */
export function normSerial(v: string): string | null {
  const s = v.toUpperCase().replace(/\s+/g, "");
  if (!s || isBlank(s) || PLACEHOLDER_SERIALS.has(s)) return null;
  return s;
}

/** An asset tag as compared: trimmed, lower case. */
function normTag(v: string): string | null {
  const s = v.trim().toLowerCase();
  return s && !isBlank(s) ? s : null;
}

// ─── Column detection ───────────────────────────────────────────────────────

const HEADER_HINTS: Array<{ kind: IdentifierKind; re: RegExp }> = [
  { kind: "mac", re: /\bmac\b|mac[\s_-]*addr|physical[\s_-]*addr|hardware[\s_-]*addr|ethernet[\s_-]*addr/i },
  { kind: "serial", re: /serial|\bs\/?n\b|service[\s_-]*tag|svc[\s_-]*tag/i },
  { kind: "assetTag", re: /asset[\s_-]*(tag|no\b|num|#)|inventory[\s_-]*(tag|no\b|num|#)|property[\s_-]*(tag|no\b|num)/i },
  { kind: "ip", re: /\bip\b|ip[\s_-]*addr|ipv4|ipv6|\bip[\s_-]*address/i },
  { kind: "hostname", re: /host|fqdn|dns|computer|device[\s_-]*name|machine|server[\s_-]*name|node[\s_-]*name|system[\s_-]*name|^name$|^device$|^server$|^asset[\s_-]*name$/i },
];

/** Headers that are never an identifier, whatever their values look like. */
const NOT_IDENTIFIER = /owner|user|contact|person|manager|location|site|room|building|model|description|notes?|comment|vendor|manufacturer|department|cost|price|date|os\b|version|type|status|domain$/i;

const HOSTNAME_SHAPE = /^[a-z0-9][a-z0-9._\\-]{0,252}$/i;

/**
 * Which columns identify a device. Exported for tests.
 *
 * A column of addresses or MACs is taken by its values (≥ 80 % of its sampled
 * cells), whatever the header; a header hint needs the values to agree for
 * IP / MAC / hostname (≥ 50 %), and is enough on its own for serial and asset
 * tag (any text can be a serial). A header that names something else (owner,
 * location, model…) is never an identifier.
 */
export function detectIdentifierColumns(columns: string[], rows: string[][]): ColumnMapping {
  const out: ColumnMapping = {};
  columns.forEach((col, ci) => {
    const sample: string[] = [];
    for (const r of rows) {
      const v = r[ci];
      if (!isBlank(v)) sample.push(v.trim());
      if (sample.length >= 300) break;
    }
    if (!sample.length) return;
    const share = (test: (v: string) => boolean) => sample.filter(test).length / sample.length;
    const ipShare = share((v) => normIp(v) !== null);
    // A MAC written with separators, or as exactly 12 hex digits.
    const macShare = share((v) => normMac(v) !== null && (/[:.-]/.test(v) || /^[0-9a-f]{12}$/i.test(v)));
    const hostShare = share((v) => HOSTNAME_SHAPE.test(v) && /[a-z]/i.test(v) && normIp(v) === null && normMac(v) === null);
    const hint = HEADER_HINTS.find((h) => h.re.test(col))?.kind;
    if (NOT_IDENTIFIER.test(col) && !hint) return;
    // A serial / asset-tag header wins over the values' shape: a column of
    // 12-digit serials looks like bare MACs.
    if (hint === "serial" || hint === "assetTag") { out[col] = hint; return; }
    if (macShare >= 0.8) { out[col] = "mac"; return; }
    if (ipShare >= 0.8) { out[col] = "ip"; return; }
    if (hint === "mac" && macShare >= 0.5) { out[col] = "mac"; return; }
    if (hint === "ip" && ipShare >= 0.5) { out[col] = "ip"; return; }
    if (hint === "hostname" && hostShare >= 0.5) { out[col] = "hostname"; return; }
  });
  return out;
}

// ─── The inventory index ────────────────────────────────────────────────────

export interface IndexedAsset {
  id: string;
  hostname: string | null;
  dnsName: string | null;
  ipAddress: string | null;
  macAddress: string | null;
  serialNumber: string | null;
  assetTag: string | null;
  assetType: string;
  status: string;
}

export interface AssetIndex {
  assets: Map<string, IndexedAsset>;
  byName: Map<string, Set<string>>;
  byShort: Map<string, Set<string>>;
  byIp: Map<string, Set<string>>;
  byIpHistory: Map<string, Set<string>>;
  byMac: Map<string, Set<string>>;
  bySerial: Map<string, Set<string>>;
  byTag: Map<string, Set<string>>;
}

function add(map: Map<string, Set<string>>, key: string | null, id: string): void {
  if (!key) return;
  let s = map.get(key);
  if (!s) map.set(key, (s = new Set()));
  s.add(id);
}

/** The maps matchRow reads, from rows already loaded. Exported for tests. */
export function buildAssetIndex(
  assets: IndexedAsset[],
  macs: Array<{ assetId: string; mac: string }>,
  ipHistory: Array<{ assetId: string; ip: string }>,
): AssetIndex {
  const idx: AssetIndex = {
    assets: new Map(), byName: new Map(), byShort: new Map(), byIp: new Map(),
    byIpHistory: new Map(), byMac: new Map(), bySerial: new Map(), byTag: new Map(),
  };
  for (const a of assets) {
    idx.assets.set(a.id, a);
    for (const name of [a.hostname, a.dnsName]) {
      const n = name ? normHost(name) : null;
      if (!n) continue;
      add(idx.byName, n, a.id);
      add(idx.byShort, shortHost(n), a.id);
    }
    add(idx.byIp, a.ipAddress ? normIp(a.ipAddress) : null, a.id);
    add(idx.byMac, a.macAddress ? normMac(a.macAddress) : null, a.id);
    add(idx.bySerial, a.serialNumber ? normSerial(a.serialNumber) : null, a.id);
    add(idx.byTag, a.assetTag ? normTag(a.assetTag) : null, a.id);
  }
  for (const m of macs) if (idx.assets.has(m.assetId)) add(idx.byMac, normMac(m.mac), m.assetId);
  for (const h of ipHistory) if (idx.assets.has(h.assetId)) add(idx.byIpHistory, normIp(h.ip), h.assetId);
  return idx;
}

/**
 * Every asset, every MAC it has been seen with and every address it has held —
 * four narrow reads, run together. At 2000 assets this is a few thousand small
 * rows; it runs once per upload (shared by every worksheet of a workbook) or
 * re-match, never on a tick.
 */
export async function loadAssetIndex(): Promise<AssetIndex> {
  const [assets, macs, ipHistory] = await Promise.all([
    prisma.asset.findMany({
      select: {
        id: true, hostname: true, dnsName: true, ipAddress: true, macAddress: true,
        serialNumber: true, assetTag: true, assetType: true, status: true,
      },
    }),
    prisma.assetMacAddress.findMany({ select: { assetId: true, mac: true } }),
    prisma.assetIpHistory.findMany({ select: { assetId: true, ip: true } }),
  ]);
  return buildAssetIndex(assets.map((a) => ({ ...a, status: String(a.status) })), macs, ipHistory);
}

// ─── Matching ───────────────────────────────────────────────────────────────

/** `held`: a partial hit on an address the asset held before; `short`: on a short name. */
interface Hit { col: string; kind: IdentifierKind; ids: Set<string>; why?: "held" | "short" }

function intersect(sets: Set<string>[]): Set<string> {
  const [first, ...rest] = sets;
  const out = new Set<string>();
  for (const id of first) if (rest.every((s) => s.has(id))) out.add(id);
  return out;
}

function assetName(a: IndexedAsset | undefined): string {
  return a?.hostname || a?.dnsName || a?.ipAddress || a?.id.slice(0, 8) || "?";
}

/** What the asset holds for a column whose value it did not match on. */
function differenceNote(kind: IdentifierKind, value: string, a: IndexedAsset, idx: AssetIndex): string | null {
  switch (kind) {
    case "hostname": {
      const v = normHost(value);
      if (!v || !a.hostname) return null;
      const names = [a.hostname, a.dnsName].map((x) => (x ? normHost(x) : null));
      return names.includes(v) || names.some((x) => x && shortHost(x) === shortHost(v)) ? null : `Hostname in Polaris: ${a.hostname}`;
    }
    case "ip": {
      const v = normIp(value);
      if (!v || !a.ipAddress || normIp(a.ipAddress) === v) return null;
      return idx.byIpHistory.get(v)?.has(a.id) ? `IP in Polaris: ${a.ipAddress} (held ${v} before)` : `IP in Polaris: ${a.ipAddress}`;
    }
    case "mac": {
      const v = normMac(value);
      if (!v || idx.byMac.get(v)?.has(a.id)) return null;
      return a.macAddress ? `MAC in Polaris: ${a.macAddress}` : null;
    }
    case "serial": {
      const v = normSerial(value);
      if (!v || !a.serialNumber || normSerial(a.serialNumber) === v) return null;
      return `Serial in Polaris: ${a.serialNumber}`;
    }
    case "assetTag": {
      const v = normTag(value);
      if (!v || !a.assetTag || normTag(a.assetTag) === v) return null;
      return `Asset tag in Polaris: ${a.assetTag}`;
    }
  }
}

/** One row against the index. Exported for tests. */
export function matchRow(cells: string[], columns: string[], mapping: ColumnMapping, idx: AssetIndex): RowMatch {
  const exact: Hit[] = [];
  const partial: Hit[] = [];
  const used: Array<{ col: string; kind: IdentifierKind; value: string }> = [];
  for (const [col, kind] of Object.entries(mapping)) {
    const ci = columns.indexOf(col);
    const value = ci >= 0 ? cells[ci] : undefined;
    if (value == null || isBlank(value)) continue;
    // A value that normalizes to nothing (a placeholder serial, "N/A", a
    // malformed MAC) is no identifier: the row is not "not found" for it.
    const n = kind === "hostname" ? normHost(value)
      : kind === "ip" ? normIp(value)
      : kind === "mac" ? normMac(value)
      : kind === "serial" ? normSerial(value)
      : normTag(value);
    if (!n) continue;
    used.push({ col, kind, value });
    let e: Set<string> | undefined;
    let p: Set<string> | undefined;
    let why: Hit["why"];
    if (kind === "hostname") {
      // A hostname column holding an address is matched as one.
      const asIp = normIp(n);
      if (asIp) { e = idx.byIp.get(asIp); p = idx.byIpHistory.get(asIp); why = "held"; }
      else { e = idx.byName.get(n); p = idx.byShort.get(shortHost(n)); why = "short"; }
    } else if (kind === "ip") {
      e = idx.byIp.get(n); p = idx.byIpHistory.get(n); why = "held";
    } else if (kind === "mac") {
      e = idx.byMac.get(n);
    } else if (kind === "serial") {
      e = idx.bySerial.get(n);
    } else {
      e = idx.byTag.get(n);
    }
    if (e?.size) exact.push({ col, kind, ids: e });
    else if (p?.size) partial.push({ col, kind, ids: p, why });
  }
  if (!used.length) return { r: "no_identifier" };

  const resolve = (hits: Hit[], single: MatchResult): RowMatch => {
    const common = intersect(hits.map((h) => h.ids));
    if (common.size === 1) {
      const id = [...common][0];
      const a = idx.assets.get(id)!;
      const on = hits.map((h) => h.col);
      const notes = used
        .filter((u) => !on.includes(u.col))
        .map((u) => differenceNote(u.kind, u.value, a, idx))
        .filter((x): x is string => !!x);
      if (single === "partial") {
        notes.unshift(hits.map((h) => (h.why === "held" ? `${h.col}: an address it held before` : `${h.col}: same short name as ${assetName(a)}`)).join("; "));
      }
      return { r: single, a: id, on, ...(notes.length ? { n: notes.join("; ") } : {}) };
    }
    if (common.size > 1) {
      const ids = [...common];
      return {
        r: "ambiguous", on: hits.map((h) => h.col), k: ids.length, c: ids.slice(0, 5),
        n: `${ids.length} assets match: ${ids.slice(0, 5).map((x) => assetName(idx.assets.get(x))).join(", ")}${ids.length > 5 ? ", …" : ""}`,
      };
    }
    // The identifiers point at different assets.
    const all = new Set(hits.flatMap((h) => [...h.ids]));
    return {
      r: "conflict", on: hits.map((h) => h.col), k: all.size, c: [...all].slice(0, 5),
      n: hits.map((h) => `${h.col} matches ${[...h.ids].slice(0, 3).map((x) => assetName(idx.assets.get(x))).join(", ")}`).join("; "),
    };
  };

  if (exact.length) return resolve(exact, "found");
  if (partial.length) return resolve(partial, "partial");
  return { r: "not_found" };
}

/** Every row, plus the summary. Exported for tests. */
export function matchRows(columns: string[], rows: string[][], mapping: ColumnMapping, idx: AssetIndex, now: Date = new Date()): { results: RowMatch[]; summary: SheetSummary } {
  const counts = Object.fromEntries(MATCH_RESULTS.map((r) => [r, 0])) as Record<MatchResult, number>;
  const matchedOn: Partial<Record<IdentifierKind, number>> = {};
  let decommissioned = 0;
  let withDifferences = 0;
  const results = rows.map((cells) => {
    const m = matchRow(cells, columns, mapping, idx);
    counts[m.r]++;
    if (m.a) {
      for (const col of m.on ?? []) matchedOn[mapping[col]] = (matchedOn[mapping[col]] ?? 0) + 1;
      if (idx.assets.get(m.a)?.status === "decommissioned") decommissioned++;
      if (m.n && /in Polaris:/.test(m.n)) withDifferences++;
    }
    return m;
  });
  return {
    results,
    summary: { rowCount: rows.length, counts, matchedOn, decommissioned, withDifferences, mapping, matchedAt: now.toISOString() },
  };
}

// ─── Stored sheets ──────────────────────────────────────────────────────────

export interface SheetHeader {
  id: string;
  messageId: string;
  fileName: string;
  sheetName: string | null;
  columns: string[];
  rowCount: number;
  summary: SheetSummary | null;
  createdAt: Date;
}

const HEADER_SELECT = {
  id: true, messageId: true, fileName: true, sheetName: true, columns: true, rowCount: true, summary: true, createdAt: true,
} as const;

function toHeader(r: { id: string; messageId: string; fileName: string; sheetName: string | null; columns: unknown; rowCount: number; summary: unknown; createdAt: Date }): SheetHeader {
  const summary = r.summary && typeof r.summary === "object" && "counts" in (r.summary as object) ? r.summary as SheetSummary : null;
  return { ...r, columns: Array.isArray(r.columns) ? r.columns as string[] : [], summary };
}

/**
 * The sheets in a conversation, oldest first, without their rows. The chat
 * service calls this after ownership passed (beginTurn), so it takes no user.
 */
export async function conversationSheets(conversationId: string): Promise<SheetHeader[]> {
  const rows = await prisma.assistantSheet.findMany({
    where: { message: { conversationId } },
    orderBy: { createdAt: "asc" },
    select: HEADER_SELECT,
  });
  return rows.map(toHeader);
}

/** One sheet of the caller's conversation — the newest when no id is given. 404 for anyone else's. */
async function ownedSheet(userId: string, conversationId: string, sheetId?: string) {
  const row = await prisma.assistantSheet.findFirst({
    where: { ...(sheetId ? { id: sheetId } : {}), message: { conversationId, conversation: { userId } } },
    orderBy: { createdAt: "desc" },
    select: { ...HEADER_SELECT, rows: true, mapping: true, results: true },
  });
  if (!row) throw new AppError(404, sheetId ? "Spreadsheet not found" : "No spreadsheet is attached to this conversation");
  return {
    header: toHeader(row),
    rows: (Array.isArray(row.rows) ? row.rows : []) as string[][],
    mapping: (row.mapping && typeof row.mapping === "object" ? row.mapping : {}) as ColumnMapping,
    results: (Array.isArray(row.results) ? row.results : []) as unknown as RowMatch[],
  };
}

/**
 * Match (or re-match) a stored sheet and save the result. `mapping` replaces
 * the detected columns; without one the sheet's stored mapping is kept, or —
 * on the first match — detected. A column the sheet lacks is a 400 naming the
 * sheet's columns. `index` lets the worksheets of one upload share a single
 * inventory read; without it the inventory is read now.
 */
export async function matchSheet(
  userId: string, conversationId: string, sheetId: string | undefined, mapping?: ColumnMapping, index?: Promise<AssetIndex>,
): Promise<SheetHeader & { summary: SheetSummary }> {
  const sheet = await ownedSheet(userId, conversationId, sheetId);
  const columns = sheet.header.columns;
  if (mapping) {
    const bad = Object.keys(mapping).filter((c) => !columns.includes(c));
    if (bad.length) throw new AppError(400, `The spreadsheet has no column ${bad.map((b) => `"${b}"`).join(", ")}. Its columns: ${columns.join(", ")}`);
  }
  const use = mapping ?? (sheet.header.summary ? sheet.mapping : detectIdentifierColumns(columns, sheet.rows));
  const idx = await (index ?? loadAssetIndex());
  const { results, summary } = matchRows(columns, sheet.rows, use, idx);
  await prisma.assistantSheet.update({
    where: { id: sheet.header.id },
    data: { mapping: use as never, results: results as never, summary: summary as never, matchedAt: new Date(summary.matchedAt) },
  });
  return { ...sheet.header, summary };
}

/** The line the model reads about a sheet (its turn's note, and every resend). Exported for tests. */
export function sheetPromptNote(s: SheetHeader): string {
  const head = `[Spreadsheet attached here: "${s.fileName}"${s.sheetName ? `, sheet "${s.sheetName}"` : ""} (sheetId ${s.id}) — ${s.rowCount.toLocaleString("en-US")} rows; columns: ${s.columns.join(", ")}.`;
  if (!s.summary) return `${head} Not matched yet.]`;
  const sm = s.summary;
  const mapped = Object.entries(sm.mapping);
  const counts = MATCH_RESULTS.filter((r) => sm.counts[r] > 0).map((r) => `${RESULT_LABELS[r]} ${sm.counts[r].toLocaleString("en-US")}`).join(", ");
  return `${head} Polaris matched every row against the inventory at ${sm.matchedAt.slice(0, 16).replace("T", " ")} UTC` +
    (mapped.length
      ? ` using ${mapped.map(([c, k]) => `"${c}" as ${KIND_LABELS[k]}`).join(", ")}: ${counts}.`
      : `: NO column was recognized as a hostname, IP, MAC, serial or asset tag, so nothing could be matched — ask which column holds them, then call rematch_sheet.`) +
    (sm.decommissioned ? ` ${sm.decommissioned} matched asset(s) are decommissioned.` : "") +
    (sm.withDifferences ? ` ${sm.withDifferences} matched row(s) hold a value that differs from Polaris (see each row's note).` : "") +
    " These counts are Polaris's own — quote them. Read rows with sheet_matches; never guess a row.]";
}

// ─── Reading rows (the sheet_matches tool) ──────────────────────────────────

export interface SheetRowQuery {
  sheetId?: string;
  result?: MatchResult[];
  /** Only rows matched through this kind of identifier. */
  matchedOn?: IdentifierKind[];
  /** Only rows whose matched asset has one of these statuses. */
  assetStatus?: string[];
  /** Only rows whose `column` (any column when absent) contains `contains`, any case. */
  column?: string;
  contains?: string;
  offset?: number;
}

/** The fixed columns a row carries after the sheet's own. */
const MATCH_COLUMNS = [
  { key: "sheetRow", label: "Row" },
  { key: "polarisResult", label: "Polaris result" },
  { key: "polarisMatchedOn", label: "Matched on" },
  { key: "polarisHostname", label: "Polaris hostname" },
  { key: "polarisIp", label: "Polaris IP" },
  { key: "polarisType", label: "Polaris type" },
  { key: "polarisStatus", label: "Polaris status" },
  { key: "polarisNote", label: "Notes" },
] as const;

/**
 * A sheet's rows with their results, filtered, as report-shaped records:
 * the sheet's own columns keyed by their header, then MATCH_COLUMNS, then
 * `assetId`. Asset facts (hostname, IP, type, status) are read NOW, one query
 * for the distinct ids on the page, so a renamed device shows its current name.
 */
export async function querySheetRows(userId: string, conversationId: string, q: SheetRowQuery, cap: number): Promise<{
  sheet: SheetHeader;
  columns: Array<{ key: string; label: string }>;
  rows: Array<Record<string, unknown>>;
  total: number;
}> {
  const sheet = await ownedSheet(userId, conversationId, q.sheetId);
  const { header } = sheet;
  if (q.column && !header.columns.includes(q.column)) {
    throw new AppError(400, `The spreadsheet has no column "${q.column}". Its columns: ${header.columns.join(", ")}`);
  }
  const ci = q.column ? header.columns.indexOf(q.column) : -1;
  const needle = q.contains?.trim().toLowerCase() || null;
  const results = new Set(q.result ?? []);
  const kinds = new Set(q.matchedOn ?? []);
  const statuses = new Set((q.assetStatus ?? []).map((s) => s.toLowerCase()));

  // Asset status needs the asset; read every matched asset's status once when filtering on it.
  let statusOf: Map<string, string> | null = null;
  if (statuses.size) {
    const ids = Array.from(new Set(sheet.results.map((m) => m?.a).filter((x): x is string => !!x)));
    const rows = ids.length ? await prisma.asset.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } }) : [];
    statusOf = new Map(rows.map((r) => [r.id, String(r.status)]));
  }

  const picked: number[] = [];
  sheet.rows.forEach((cells, i) => {
    const m = sheet.results[i] ?? { r: "not_found" as const };
    if (results.size && !results.has(m.r)) return;
    if (kinds.size && !(m.on ?? []).some((c) => kinds.has(sheet.mapping[c]))) return;
    if (statusOf && !(m.a && statuses.has(statusOf.get(m.a) ?? ""))) return;
    if (needle) {
      const hay = ci >= 0 ? [cells[ci] ?? ""] : cells;
      if (!hay.some((c) => c.toLowerCase().includes(needle))) return;
    }
    picked.push(i);
  });
  const offset = Math.max(0, q.offset ?? 0);
  const page = picked.slice(offset, offset + cap);
  const ids = Array.from(new Set(page.map((i) => sheet.results[i]?.a).filter((x): x is string => !!x)));
  const assets = ids.length
    ? await prisma.asset.findMany({ where: { id: { in: ids } }, select: { id: true, hostname: true, ipAddress: true, assetType: true, status: true } })
    : [];
  const byId = new Map(assets.map((a) => [a.id, a]));
  const rows = page.map((i) => {
    const cells = sheet.rows[i];
    const m = sheet.results[i] ?? { r: "not_found" as const };
    const a = m.a ? byId.get(m.a) : undefined;
    const rec: Record<string, unknown> = {};
    header.columns.forEach((c, j) => { rec[c] = cells[j] ?? ""; });
    rec.sheetRow = i + 1;
    rec.polarisResult = RESULT_LABELS[m.r];
    rec.polarisMatchedOn = (m.on ?? []).join(", ") || null;
    rec.polarisHostname = a?.hostname ?? (m.a ? "(asset since deleted)" : null);
    rec.polarisIp = a?.ipAddress ?? null;
    rec.polarisType = a?.assetType ?? null;
    rec.polarisStatus = a ? String(a.status) : null;
    rec.polarisNote = m.n ?? null;
    if (m.a && a) rec.assetId = m.a;
    if (m.c?.length) rec.candidateAssetIds = m.c;
    return rec;
  });
  return {
    sheet: header,
    columns: [...header.columns.map((c) => ({ key: c, label: c })), ...MATCH_COLUMNS],
    rows,
    total: picked.length,
  };
}

// ─── Download ───────────────────────────────────────────────────────────────

/** A CSV cell: quoted when needed, and a leading = + - @ made inert (formula injection). Exported for tests. */
export function csvCell(v: unknown): string {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The whole sheet with its results appended — every row, not a report's
 * 5 000 — as .xlsx or .csv. A link column is added only when
 * POLARIS_PUBLIC_URL is set: a relative link means nothing inside Excel.
 */
export async function sheetDownload(userId: string, conversationId: string, sheetId: string, format: "xlsx" | "csv"): Promise<{ fileName: string; contentType: string; body: Buffer }> {
  const all = await querySheetRows(userId, conversationId, { sheetId }, Number.MAX_SAFE_INTEGER);
  const header = all.sheet;
  const base = publicBaseUrl();
  const extra = MATCH_COLUMNS.filter((c) => c.key !== "sheetRow");
  const headRow = [...header.columns, ...extra.map((c) => c.label), ...(base ? ["Polaris link"] : [])];
  const body = all.rows.map((r) => [
    ...header.columns.map((c) => r[c]),
    ...extra.map((c) => r[c.key]),
    ...(base ? [r.assetId ? `${base}/assets.html#view=asset:${r.assetId}` : ""] : []),
  ].map((v) => (v == null ? "" : String(v))));
  // A workbook's worksheets download separately, so when the upload held
  // several, the worksheet's name keeps their files apart; a one-sheet upload
  // keeps the plain name.
  const fileStem = header.fileName.replace(/\.(xlsx|xlsm|csv|txt)$/i, "") || "assets";
  const siblings = header.sheetName ? await prisma.assistantSheet.count({ where: { messageId: header.messageId } }) : 1;
  const stem = siblings > 1 ? `${fileStem} - ${header.sheetName!.replace(/[\\/:*?"<>|]/g, "_")}` : fileStem;
  if (format === "csv") {
    const text = [headRow, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
    return { fileName: `${stem} - Polaris match.csv`, contentType: "text/csv; charset=utf-8", body: Buffer.from("﻿" + text, "utf-8") };
  }
  const data = [
    headRow.map((h) => ({ value: h, fontWeight: "bold" as const })),
    ...body.map((row) => row.map((v) => (v === "" ? null : { value: v, type: String }))),
  ];
  const buf = await writeXlsxFile(data as never, { sheet: "Polaris match", stickyRowsCount: 1 } as never).toBuffer();
  return { fileName: `${stem} - Polaris match.xlsx`, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", body: buf };
}
