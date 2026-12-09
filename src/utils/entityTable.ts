/**
 * src/utils/entityTable.ts
 *
 * Pure rules for a "table with history" custom widget (business rule 202): a
 * manufacturer profile widget that names an SNMP table's columns so every row
 * of it is kept over time — a load balancer's virtual servers, a PDU's outlets,
 * a router's BGP peers. No vendor knowledge lives here: the profile declares
 * which column is the name, which the state, which values to keep and how to
 * read each one.
 *
 * The definition rides on `ManufacturerCustomWidget.displayOptions.entityTable`
 * (so the profile FILE format carries it unchanged); the widget's own `symbol`
 * is the NAME column. Everything here is dependency-free apart from the IP
 * canonicaliser, and never throws on a stored value: validation strictness
 * belongs on the authoring path (`entityTableConfigProblem`), while the
 * collector reads through `normalizeEntityTableConfig` so a hand-edited row
 * degrades to a usable definition instead of failing once per scrape.
 */

import { canonicalIp } from "./cidr.js";

export const ENTITY_TABLE_WIDGET_TYPE = "entityTable";
/** Value columns per widget — one fixed storage slot each (v1..v8). */
export const MAX_ENTITY_COLUMNS = 8;
export const DEFAULT_ENTITY_MAX_ROWS = 200;
/** Hard ceiling on rows kept per device, whatever the definition asks for. */
export const HARD_ENTITY_MAX_ROWS = 500;
/** A counter delta across a gap longer than this is not turned into a rate. */
export const MAX_RATE_GAP_SECONDS = 3600;

/**
 * "expected" is a row that reads as a problem but is built to: its name matches
 * the definition's `expectedPattern` (a load balancer's redirect virtual server
 * is DOWN on purpose — the redirect only fires while it is). Like "idle" it is
 * never a problem, never marked, never alerts.
 */
export type EntityState = "ok" | "idle" | "problem" | "expected";
export type EntityLevelName = "none" | "warning" | "critical";

interface EntityLevel {
  op: "above" | "below";
  value: number;
}

export interface EntityColumn {
  /** Storage slot, 1..MAX_ENTITY_COLUMNS. Stable for the life of the column. */
  slot: number;
  label: string;
  symbol: string;
  /** "raw" stores the value as read; "rate" the change per second between polls. */
  reading: "raw" | "rate";
  unit: string;
  /** Columns sharing a chart name are drawn together on a row's page. */
  chart: string | null;
  /** Applied to the stored value (8 turns a byte counter into bits). */
  scale: number;
  warning: EntityLevel | null;
  critical: EntityLevel | null;
  inList: boolean;
}

type EntityAddressRows = "all" | "with" | "without";

/**
 * What Polaris looks up on each row's address (business rule 202(a)). Every
 * one is off until the profile ticks it, and each is its own column under
 * "Looked up by Polaris" — never mistaken for what the device returned.
 */
export interface EntityLookups {
  /** Reverse (PTR) name, looked up in the background and kept on the row. */
  dns: boolean;
  /** The firewall translations (VIPs / virtual servers) that publish the address. */
  firewallVip: boolean;
  /** The IP management network the address falls in. */
  ipam: boolean;
  /** Another inventory asset that holds the address. */
  owningAsset: boolean;
}

const NO_LOOKUPS: EntityLookups = { dns: false, firewallVip: false, ipam: false, owningAsset: false };

/** True when the definition ticks any lookup. */
export function hasEntityLookups(cfg: EntityTableConfig): boolean {
  const l = cfg.lookups;
  return l.dns || l.firewallVip || l.ipam || l.owningAsset;
}

/** A row's address reading that is no address: nothing, or the unspecified address. */
function entityRowHasAddress(address: string | null): boolean {
  return !!address && address !== "0.0.0.0" && address !== "::";
}

export interface EntityTableConfig {
  stateSymbol: string | null;
  /** Raw readings that mean the row is healthy. */
  healthyValues: string[];
  /** Raw readings that are neither healthy nor a problem (administratively off). */
  idleValues: string[];
  stateLabels: { ok: string; idle: string; problem: string; expected: string };
  /** Case-insensitive regex on the row NAME: a matching row that is not healthy is "expected", not a problem. */
  expectedPattern: string | null;
  addressSymbol: string | null;
  /**
   * Which rows of the table this widget keeps, by the address column:
   * every row, only rows that have an address, or only rows that have none.
   * One SNMP table often holds two kinds of row told apart only by that
   * (a NetScaler's GSLB virtual servers have no address or port).
   */
  addressRows: EntityAddressRows;
  portSymbol: string | null;
  columns: EntityColumn[];
  maxRows: number;
  /** Lookups on the row's address; all false without an address column. */
  lookups: EntityLookups;
  /**
   * Business rule 218: reserve each row's address in IP management as a
   * `virtual_server` reservation. Only `true` turns it on; false without an
   * address column.
   */
  reserveAddresses: boolean;
}

const DEFAULT_LABELS = { ok: "Up", idle: "Out of service", problem: "Not up", expected: "Down by design" };

/** Longest `expectedPattern` kept. */
const MAX_EXPECTED_PATTERN = 200;
/** Longest row name the pattern is run against. */
const MAX_EXPECTED_SUBJECT = 256;

const expectedRegexCache = new Map<string, RegExp | null>();

/** The compiled name pattern, or null when there is none or it does not compile. */
function expectedRegex(pattern: string | null): RegExp | null {
  if (!pattern) return null;
  const hit = expectedRegexCache.get(pattern);
  if (hit !== undefined) return hit;
  let re: RegExp | null = null;
  try { re = new RegExp(pattern, "i"); } catch { re = null; }
  if (expectedRegexCache.size > 200) expectedRegexCache.clear();
  expectedRegexCache.set(pattern, re);
  return re;
}

function str(v: unknown, max = 200): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function strList(v: unknown): string[] {
  const src = Array.isArray(v) ? v : typeof v === "string" || typeof v === "number" ? String(v).split(",") : [];
  const out: string[] = [];
  for (const item of src) {
    const s = String(item ?? "").trim();
    if (s && !out.includes(s) && out.length < 32) out.push(s);
  }
  return out;
}

function level(v: unknown): EntityLevel | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const value = typeof o.value === "number" ? o.value : Number(o.value);
  if (!Number.isFinite(value) || o.value === null || o.value === "") return null;
  return { op: o.op === "below" ? "below" : "above", value };
}

/** A usable definition from whatever is stored. Never throws. */
export function normalizeEntityTableConfig(raw: unknown): EntityTableConfig {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const labels = o.stateLabels && typeof o.stateLabels === "object" ? (o.stateLabels as Record<string, unknown>) : {};
  const columns: EntityColumn[] = [];
  const usedSlots = new Set<number>();
  for (const c of Array.isArray(o.columns) ? o.columns : []) {
    if (!c || typeof c !== "object" || columns.length >= MAX_ENTITY_COLUMNS) continue;
    const col = c as Record<string, unknown>;
    const symbol = str(col.symbol);
    if (!symbol) continue;
    let slot = Number(col.slot);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_ENTITY_COLUMNS || usedSlots.has(slot)) {
      slot = 0;
      for (let s = 1; s <= MAX_ENTITY_COLUMNS; s++) if (!usedSlots.has(s)) { slot = s; break; }
      if (!slot) continue;
    }
    usedSlots.add(slot);
    const scale = Number(col.scale);
    columns.push({
      slot,
      label: str(col.label, 60) || symbol,
      symbol,
      reading: col.reading === "rate" ? "rate" : "raw",
      unit: str(col.unit, 20),
      chart: str(col.chart, 60) || null,
      scale: Number.isFinite(scale) && scale !== 0 ? scale : 1,
      warning: level(col.warning),
      critical: level(col.critical),
      inList: col.inList !== false,
    });
  }
  const maxRows = Number(o.maxRows);
  return {
    stateSymbol: str(o.stateSymbol) || null,
    healthyValues: strList(o.healthyValues),
    idleValues: strList(o.idleValues),
    stateLabels: {
      ok: str(labels.ok, 40) || DEFAULT_LABELS.ok,
      idle: str(labels.idle, 40) || DEFAULT_LABELS.idle,
      problem: str(labels.problem, 40) || DEFAULT_LABELS.problem,
      expected: str(labels.expected, 40) || DEFAULT_LABELS.expected,
    },
    // A pattern that does not compile is dropped, never thrown on a hot path.
    expectedPattern: expectedRegex(str(o.expectedPattern, MAX_EXPECTED_PATTERN) || null) ? str(o.expectedPattern, MAX_EXPECTED_PATTERN) : null,
    addressSymbol: str(o.addressSymbol) || null,
    // Meaningless without an address column, so it falls back to every row.
    addressRows: str(o.addressSymbol) && (o.addressRows === "with" || o.addressRows === "without") ? o.addressRows : "all",
    portSymbol: str(o.portSymbol) || null,
    columns,
    maxRows: Number.isInteger(maxRows) && maxRows >= 1 ? Math.min(maxRows, HARD_ENTITY_MAX_ROWS) : DEFAULT_ENTITY_MAX_ROWS,
    lookups: normalizeLookups(o.lookups, !!str(o.addressSymbol)),
    reserveAddresses: o.reserveAddresses === true && !!str(o.addressSymbol),
  };
}

/** Only `true` ticks a lookup; with no address column there is nothing to look up. */
function normalizeLookups(raw: unknown, hasAddress: boolean): EntityLookups {
  if (!hasAddress || !raw || typeof raw !== "object") return { ...NO_LOOKUPS };
  const o = raw as Record<string, unknown>;
  return { dns: o.dns === true, firewallVip: o.firewallVip === true, ipam: o.ipam === true, owningAsset: o.owningAsset === true };
}

/** Why a posted definition cannot be saved, or null when it can. */
export function entityTableConfigProblem(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return "A table with history needs its column definition";
  const o = raw as Record<string, unknown>;
  const cols = Array.isArray(o.columns) ? o.columns : [];
  if (cols.length > MAX_ENTITY_COLUMNS) return `A table with history keeps at most ${MAX_ENTITY_COLUMNS} value columns`;
  const slots = new Set<number>();
  const labels = new Set<string>();
  for (const c of cols) {
    const col = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
    const label = str(col.label, 60);
    if (!str(col.symbol)) return "Every value column needs a symbol";
    if (!label) return "Every value column needs a label";
    if (labels.has(label.toLowerCase())) return `Two value columns are both labelled "${label}"`;
    labels.add(label.toLowerCase());
    if (col.slot !== undefined) {
      const slot = Number(col.slot);
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_ENTITY_COLUMNS) return `Column "${label}" has an invalid slot`;
      if (slots.has(slot)) return `Two value columns share slot ${slot}`;
      slots.add(slot);
    }
    if (col.reading !== undefined && col.reading !== "raw" && col.reading !== "rate") return `Column "${label}" has an invalid reading`;
    const w = level(col.warning);
    const k = level(col.critical);
    if (w && k) {
      if (w.op !== k.op) return `Column "${label}": warning and critical must both be "above" or both "below"`;
      if (w.op === "above" ? k.value <= w.value : k.value >= w.value) return `Column "${label}": the critical level must lie beyond the warning level`;
    }
  }
  if (o.stateSymbol !== undefined && o.stateSymbol !== null && str(o.stateSymbol) && strList(o.healthyValues).length === 0) {
    return "A state column needs at least one healthy value";
  }
  if (typeof o.expectedPattern === "string" && o.expectedPattern.trim()) {
    const pattern = o.expectedPattern.trim();
    if (pattern.length > MAX_EXPECTED_PATTERN) return `The "down by design" name pattern is longer than ${MAX_EXPECTED_PATTERN} characters`;
    if (!expectedRegex(pattern)) return `The "down by design" name pattern is not a valid regular expression`;
    if (!str(o.stateSymbol)) return `A "down by design" name pattern needs a state column`;
  }
  if (o.addressRows !== undefined && o.addressRows !== null && o.addressRows !== "all") {
    if (o.addressRows !== "with" && o.addressRows !== "without") return "Rows to include must be all, with or without";
    if (!str(o.addressSymbol)) return "Including rows by address needs an address column";
  }
  if (o.lookups !== undefined && o.lookups !== null) {
    if (typeof o.lookups !== "object" || Array.isArray(o.lookups)) return "Polaris lookups must be an object";
    const l = o.lookups as Record<string, unknown>;
    for (const k of Object.keys(l)) {
      if (!(k in NO_LOOKUPS)) return `Unknown Polaris lookup "${k}"`;
      if (typeof l[k] !== "boolean") return `Polaris lookup "${k}" must be true or false`;
    }
    if (Object.values(l).some((v) => v === true) && !str(o.addressSymbol)) return "Polaris lookups need an address column";
  }
  if (o.reserveAddresses !== undefined && o.reserveAddresses !== null) {
    if (typeof o.reserveAddresses !== "boolean") return "Reserve addresses must be true or false";
    if (o.reserveAddresses && !str(o.addressSymbol)) return "Reserving addresses needs an address column";
  }
  if (o.maxRows !== undefined) {
    const n = Number(o.maxRows);
    if (!Number.isInteger(n) || n < 1 || n > HARD_ENTITY_MAX_ROWS) return `Rows kept per device must be between 1 and ${HARD_ENTITY_MAX_ROWS}`;
  }
  return null;
}

function sameReading(a: string, b: string): boolean {
  const na = Number(a);
  const nb = Number(b);
  if (a !== "" && b !== "" && Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * What a state reading means. `null` = unreadable, or the widget has no state
 * column: it is NOT collapsed into "ok" (a positive claim of health) nor into
 * "problem" (an alert about something that may not exist).
 *
 * `name` is the row's name: a row that would be a problem and whose name
 * matches `expectedPattern` is "expected" instead. A HEALTHY or idle matching
 * row keeps its own state — the pattern only excuses, it never relabels.
 */
export function classifyEntityState(raw: string | null | undefined, cfg: EntityTableConfig, name?: string | null): EntityState | null {
  if (!cfg.stateSymbol) return null;
  const v = (raw ?? "").trim();
  if (!v) return null;
  if (cfg.healthyValues.some((h) => sameReading(v, h))) return "ok";
  if (cfg.idleValues.some((h) => sameReading(v, h))) return "idle";
  // The pattern is an administrator's own regex (manufacturer profiles), by
  // design; the device-supplied name is capped so a pathological pattern
  // cannot be driven by an arbitrarily long SNMP string.
  if (name && expectedRegex(cfg.expectedPattern)?.test(name.slice(0, MAX_EXPECTED_SUBJECT))) return "expected";
  return "problem";
}

/** Stored code for a state: 1 ok, 2 idle, 3 expected, 0 problem, null unknown. */
export function entityStateCode(state: EntityState | null): number | null {
  return state === "ok" ? 1 : state === "idle" ? 2 : state === "expected" ? 3 : state === "problem" ? 0 : null;
}

export function entityStateFromCode(code: number | null | undefined): EntityState | null {
  return code === 1 ? "ok" : code === 2 ? "idle" : code === 3 ? "expected" : code === 0 ? "problem" : null;
}

function past(value: number, lv: EntityLevel | null): boolean {
  if (!lv) return false;
  return lv.op === "above" ? value >= lv.value : value <= lv.value;
}

export function columnLevel(value: number | null | undefined, col: EntityColumn): EntityLevelName {
  if (value == null || !Number.isFinite(value)) return "none";
  if (past(value, col.critical)) return "critical";
  if (past(value, col.warning)) return "warning";
  return "none";
}

/** The worst level any of a row's values is at. An idle or expected row is never marked. */
export function rowLevel(values: Record<string, number | null>, cfg: EntityTableConfig, state: EntityState | null): EntityLevelName {
  if (state === "idle" || state === "expected") return "none";
  let worst: EntityLevelName = "none";
  for (const col of cfg.columns) {
    const lv = columnLevel(values[String(col.slot)], col);
    if (lv === "critical") return "critical";
    if (lv === "warning") worst = "warning";
  }
  return worst;
}

/** An OID index as rows are matched on it: no leading dot, "0" for a scalar's empty one. */
export function bareRowIndex(index: string | null | undefined): string {
  return String(index ?? "").replace(/^\./, "") || "0";
}

/**
 * A table indexed by a NAME carries it in the OID index as a length followed by
 * one number per character ("6.116.115.99.116.115.116" is "tsctst"). The text
 * when the index is exactly that shape and printable, else null. The browser's
 * `_decodeTextIndex` is the same rule.
 */
export function decodeTextIndex(index: string): string | null {
  const parts = bareRowIndex(index).split(".");
  if (parts.length < 3) return null;
  const n = Number(parts[0]);
  if (!Number.isInteger(n) || n < 1 || n !== parts.length - 1) return null;
  let text = "";
  for (let i = 1; i < parts.length; i++) {
    const c = Number(parts[i]);
    if (!/^\d+$/.test(parts[i]) || c < 32 || c > 126) return null;
    text += String.fromCharCode(c);
  }
  return text;
}

export interface EntityWalks {
  /** OID index suffix → the row's name (the widget's own symbol). */
  names: Map<string, string>;
  state: Map<string, string> | null;
  address: Map<string, string> | null;
  port: Map<string, string> | null;
  /** slot → (OID index suffix → raw number). */
  columns: Map<number, Map<string, number>>;
}

export interface EntityRowReading {
  /** Stable identity: the row's name, so a reordered table keeps its history. */
  rowKey: string;
  label: string;
  address: string | null;
  port: number | null;
  stateRaw: string | null;
  state: EntityState | null;
  /** The row's OID index, bare (no leading dot): what another widget's rows are matched on. */
  index?: string | null;
  /** slot → raw reading, before rate / scale. */
  raw: Record<string, number | null>;
}

/**
 * Join the column walks on their shared OID index into rows. A row is every
 * index the NAME walk returned (or, failing that, any walk), keyed by name;
 * two rows with one name are told apart by their index. Capped at the
 * definition's `maxRows` — `total` reports how many the device returned.
 */
export function joinEntityRows(walks: EntityWalks, cfg: EntityTableConfig): { rows: EntityRowReading[]; total: number } {
  const order: string[] = [];
  const seenIdx = new Set<string>();
  const add = (m: Map<string, unknown> | null | undefined) => {
    if (!m) return;
    for (const k of m.keys()) if (!seenIdx.has(k)) { seenIdx.add(k); order.push(k); }
  };
  add(walks.names);
  if (order.length === 0) {
    add(walks.state);
    for (const m of walks.columns.values()) add(m);
  }
  const rows: EntityRowReading[] = [];
  const usedKeys = new Set<string>();
  // Rows the widget does not keep are dropped before the cap and the count,
  // so neither is spent on them.
  let kept = order;
  if (cfg.addressRows !== "all") {
    const want = cfg.addressRows === "with";
    kept = order.filter((idx) => entityRowHasAddress(canonicalIp(walks.address?.get(idx) ?? null)) === want);
  }
  for (const idx of kept) {
    if (rows.length >= cfg.maxRows) break;
    const name = (walks.names.get(idx) ?? "").trim();
    const bare = idx.replace(/^\./, "") || "0";
    let rowKey = (name || bare).slice(0, 200);
    if (usedKeys.has(rowKey)) rowKey = `${rowKey} (${bare})`.slice(0, 240);
    usedKeys.add(rowKey);
    const stateRaw = walks.state?.get(idx)?.trim() || null;
    const portNum = Number(walks.port?.get(idx));
    const raw: Record<string, number | null> = {};
    for (const col of cfg.columns) {
      const v = walks.columns.get(col.slot)?.get(idx);
      raw[String(col.slot)] = typeof v === "number" && Number.isFinite(v) ? v : null;
    }
    rows.push({
      rowKey,
      label: name || bare,
      address: canonicalIp(walks.address?.get(idx) ?? null),
      port: Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : null,
      stateRaw,
      state: classifyEntityState(stateRaw, cfg, name || bare),
      index: bare,
      raw,
    });
  }
  return { rows, total: kept.length };
}

/**
 * The values to STORE for one row: an as-read column scaled, a rate column as
 * the change per second since the previous poll. A rate with no previous
 * reading, a counter that went backwards (a reset), or a gap too long to be one
 * interval yields null — never a guess.
 */
export function deriveEntityValues(
  cfg: EntityTableConfig,
  raw: Record<string, number | null>,
  prev: { raw: Record<string, number | null>; at: Date } | null,
  now: Date,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  const dt = prev ? (now.getTime() - prev.at.getTime()) / 1000 : 0;
  for (const col of cfg.columns) {
    const key = String(col.slot);
    const cur = raw[key];
    if (cur == null || !Number.isFinite(cur)) { out[key] = null; continue; }
    if (col.reading === "raw") { out[key] = cur * col.scale; continue; }
    const before = prev?.raw?.[key];
    if (before == null || !Number.isFinite(before) || dt <= 0 || dt > MAX_RATE_GAP_SECONDS || cur < before) { out[key] = null; continue; }
    out[key] = ((cur - before) / dt) * col.scale;
  }
  return out;
}

/** Every MIB symbol a definition reads, for resolving them in one pass. */
export function entityTableSymbols(cfg: EntityTableConfig): string[] {
  const out = cfg.columns.map((c) => c.symbol);
  for (const s of [cfg.stateSymbol, cfg.addressSymbol, cfg.portSymbol]) if (s) out.push(s);
  return out;
}
