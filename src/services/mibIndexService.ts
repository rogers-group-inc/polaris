/**
 * src/services/mibIndexService.ts — What a table widget's OID index MEANS.
 *
 * A table widget walks one column and stores each row under its OID index
 * suffix. The suffix is the row's INDEX objects packed into arcs (a VSAN number
 * and two WWNs, an ifIndex, a length-prefixed name), so the card shows the
 * INDEX objects as columns of their own, decoded by type (utils/oidIndex.ts),
 * never the raw suffix.
 *
 * The column's row entry, its INDEX clause and each INDEX object's SYNTAX come
 * from the MIBs: the widget's own module first, then every uploaded and bundled
 * module (an INDEX object is often IMPORTed — `vsanIndex` lives in
 * CISCO-VSAN-MIB), and TEXTUAL-CONVENTIONs resolve the same way, backed by the
 * well-known table in oidIndex.ts. Parsed once per set of uploaded MIBs.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { prisma } from "../db.js";
import { logger } from "../utils/logger.js";
import { parseMibStructured, type MibSymbol } from "./mibService.js";
import { stripComments } from "./mibParserUtils.js";
import { STD_MIBS } from "./stdMibLibrary.js";
import { decodeOidIndex, indexSpecFromSyntax, parseTypeAssignments, type IndexColumn } from "../utils/oidIndex.js";

interface ModuleKnowledge {
  symbols: Map<string, MibSymbol>;
  types: Map<string, string>;
}

interface Knowledge {
  fingerprint: string;
  /** Uploaded MIB id → its module name. */
  moduleOfMib: Map<string, string>;
  byModule: Map<string, ModuleKnowledge>;
  /** First definition of each name across every module. */
  symbols: Map<string, MibSymbol>;
  types: Map<string, string>;
}

const STD_MIBS_DIR = join(dirname(fileURLToPath(import.meta.url)), "stdMibs");

let _knowledge: Knowledge | null = null;
let _stdModules: Array<{ moduleName: string; mk: ModuleKnowledge }> | null = null;

function parseModule(raw: string): ModuleKnowledge {
  const parsed = parseMibStructured(raw);
  return {
    symbols: new Map(parsed.symbols.map((s) => [s.name, s])),
    types:   parseTypeAssignments(stripComments(raw)),
  };
}

function stdModules(): Array<{ moduleName: string; mk: ModuleKnowledge }> {
  if (_stdModules) return _stdModules;
  const out: Array<{ moduleName: string; mk: ModuleKnowledge }> = [];
  const seen = new Set<string>();
  for (const def of STD_MIBS) {
    if (seen.has(def.filename)) continue;
    seen.add(def.filename);
    try {
      out.push({ moduleName: def.moduleName, mk: parseModule(readFileSync(join(STD_MIBS_DIR, def.filename), "utf-8")) });
    } catch (err) {
      logger.debug({ err, file: def.filename }, "Standard MIB unreadable for index decoding");
    }
  }
  _stdModules = out;
  return out;
}

async function loadKnowledge(): Promise<Knowledge> {
  const heads = await prisma.mibFile.findMany({
    select:  { id: true, size: true, uploadedAt: true },
    orderBy: { id: "asc" },
  });
  const fingerprint = heads.map((h) => `${h.id}:${h.size}:${h.uploadedAt.getTime()}`).join("|");
  if (_knowledge && _knowledge.fingerprint === fingerprint) return _knowledge;

  const rows = await prisma.mibFile.findMany({ select: { id: true, moduleName: true, contents: true } });
  const moduleOfMib = new Map<string, string>();
  const byModule = new Map<string, ModuleKnowledge>();
  const symbols = new Map<string, MibSymbol>();
  const types = new Map<string, string>();
  const add = (moduleName: string, mk: ModuleKnowledge): void => {
    if (!byModule.has(moduleName)) byModule.set(moduleName, mk);
    for (const [n, s] of mk.symbols) if (!symbols.has(n)) symbols.set(n, s);
    for (const [n, t] of mk.types) if (!types.has(n)) types.set(n, t);
  };
  for (const r of rows) {
    moduleOfMib.set(r.id, r.moduleName);
    try {
      add(r.moduleName, parseModule(r.contents));
    } catch (err) {
      logger.debug({ err, module: r.moduleName }, "MIB unparseable for index decoding");
    }
  }
  for (const s of stdModules()) add(s.moduleName, s.mk);
  _knowledge = { fingerprint, moduleOfMib, byModule, symbols, types };
  return _knowledge;
}

/** `symbol` without a numeric row suffix (`fooValue.2` → `fooValue`). */
function baseSymbol(symbol: string): string {
  return symbol.replace(/(\.\d+)+$/, "");
}

/**
 * The INDEX columns of the table `symbol` is a column of, typed for decoding.
 * Pure over the parsed knowledge; null when the symbol, its row or its INDEX
 * clause is not in any MIB Polaris has.
 */
export function indexColumnsFromKnowledge(
  symbol: string,
  own: ModuleKnowledge | null,
  all: { symbols: Map<string, MibSymbol>; types: Map<string, string> },
): IndexColumn[] | null {
  const find = (name: string): MibSymbol | undefined => own?.symbols.get(name) ?? all.symbols.get(name);
  const lookupTc = (name: string): string | null => own?.types.get(name) ?? all.types.get(name) ?? null;
  const col = find(baseSymbol(symbol));
  if (!col) return null;
  // The widget may name the row entry itself, or a column under it.
  let row = col.indexNames || col.augments ? col : col.parentName ? find(col.parentName) : undefined;
  // AUGMENTS shares the augmented entry's INDEX.
  for (let hops = 0; row && !row.indexNames && row.augments && hops < 4; hops++) row = find(row.augments);
  if (!row?.indexNames?.length) return null;
  const names = row.indexNames;
  return names.map((name, i) => {
    const obj = find(name);
    const implied = !!row!.indexImplied && i === names.length - 1;
    return { name, spec: indexSpecFromSyntax(obj?.syntax ?? null, lookupTc, implied) };
  });
}

/** The typed INDEX columns of a widget's table, or null when its MIBs do not say. */
export async function indexColumnsForWidget(mibId: string | null, symbol: string | null): Promise<IndexColumn[] | null> {
  if (!symbol) return null;
  const k = await loadKnowledge();
  const moduleName = mibId ? k.moduleOfMib.get(mibId) : undefined;
  const own = moduleName ? k.byModule.get(moduleName) ?? null : null;
  return indexColumnsFromKnowledge(symbol, own, k);
}

/**
 * Table-widget rows with their index decoded: each row gains `indexParts`, one
 * value per column, when the suffix fits the columns. Rows are copied, never
 * mutated (they are the stored sample's JSON).
 */
export function decodeTableRows<T extends { index?: unknown }>(
  rows: T[],
  columns: IndexColumn[],
): Array<T & { indexParts?: string[] }> {
  return rows.map((r) => {
    const parts = typeof r?.index === "string" ? decodeOidIndex(r.index, columns) : null;
    return parts ? { ...r, indexParts: parts } : { ...r };
  });
}
