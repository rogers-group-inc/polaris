/**
 * src/services/entityTableService.ts
 *
 * Storage and reads for "table with history" custom widgets (business rule
 * 202). The pure rules — state, levels, rates, row identity — live in
 * utils/entityTable.ts; this file owns the two tables:
 *
 *   asset_entity_rows     current rows, replaced per poll for the rows the
 *                         device reported (delete-replace, carrying firstSeen
 *                         and stateSince across), left alone for rows it did
 *                         not, which age out on the interfaces detail window.
 *   asset_entity_samples  one history row per named row per poll.
 *
 * Scale: a pass costs one read and one three-statement transaction per widget,
 * whatever the row count, and only devices with such a widget switched on pay
 * it. The row cap (`maxRows`, hard ceiling 500) bounds both tables.
 */

import { prisma } from "../db.js";
import { logger } from "../utils/logger.js";
import {
  type EntityTableConfig, type EntityRowReading, type EntityLevelName, type EntityState,
  deriveEntityValues, rowLevel, entityStateCode, entityStateFromCode, MAX_ENTITY_COLUMNS,
  ENTITY_TABLE_WIDGET_TYPE, normalizeEntityTableConfig, bareRowIndex, decodeTextIndex, hasEntityLookups,
} from "../utils/entityTable.js";
import { lookUpEntityRows, type EntityRowLookups } from "./entityRowLookupService.js";

export interface EntityTablePass {
  widgetId: string;
  cfg: EntityTableConfig;
  rows: EntityRowReading[];
  /** Rows the device returned, before the cap. */
  total: number;
}

interface ExistingRow {
  rowKey: string;
  raw: unknown;
  rawAt: Date;
  state: number | null;
  stateSince: Date | null;
  firstSeen: Date;
  dnsName?: string | null;
  dnsAddress?: string | null;
  dnsCheckedAt?: Date | null;
}

export interface EntityRowWrite {
  rowKey: string;
  rowIndex: string | null;
  label: string;
  address: string | null;
  port: number | null;
  state: number | null;
  stateRaw: string | null;
  stateSince: Date | null;
  level: EntityLevelName;
  values: Record<string, number | null>;
  raw: Record<string, number | null>;
  firstSeen: Date;
  /** Polaris's PTR answer (rule 202(a)), carried while the address is the one it was looked up for. */
  dnsName: string | null;
  dnsAddress: string | null;
  dnsCheckedAt: Date | null;
}

function asNumRecord(v: unknown): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  if (v && typeof v === "object") {
    for (const [k, n] of Object.entries(v as Record<string, unknown>)) out[k] = typeof n === "number" && Number.isFinite(n) ? n : null;
  }
  return out;
}

/**
 * Pure: what one poll writes, given what was stored. `stateSince` moves only
 * when the state really changes; `firstSeen` is carried; a rate needs the
 * previous poll's raw counters.
 */
export function planEntityRowWrites(
  existing: readonly ExistingRow[],
  readings: readonly EntityRowReading[],
  cfg: EntityTableConfig,
  now: Date,
): EntityRowWrite[] {
  const byKey = new Map(existing.map((e) => [e.rowKey, e]));
  return readings.map((r) => {
    const prev = byKey.get(r.rowKey) ?? null;
    const values = deriveEntityValues(cfg, r.raw, prev ? { raw: asNumRecord(prev.raw), at: prev.rawAt } : null, now);
    const state = entityStateCode(r.state);
    // Each poll deletes and re-creates the row: the name looked up for this
    // address rides across; a changed address drops it, so the job asks again.
    const keepDns = !!prev && !!r.address && prev.dnsAddress === r.address;
    return {
      rowKey: r.rowKey,
      rowIndex: r.index ?? null,
      label: r.label,
      address: r.address,
      port: r.port,
      state,
      stateRaw: r.stateRaw,
      stateSince: prev && prev.state === state ? (prev.stateSince ?? now) : now,
      level: rowLevel(values, cfg, r.state),
      values,
      raw: r.raw,
      firstSeen: prev?.firstSeen ?? now,
      dnsName: keepDns ? (prev!.dnsName ?? null) : null,
      dnsAddress: keepDns ? r.address : null,
      dnsCheckedAt: keepDns ? (prev!.dnsCheckedAt ?? null) : null,
    };
  });
}

/** Write one widget's poll: replace its reported rows, append its samples. */
export async function persistEntityTablePass(assetId: string, pass: EntityTablePass, now: Date = new Date()): Promise<void> {
  if (pass.rows.length === 0) return;
  const existing = await prisma.assetEntityRow.findMany({
    where: { assetId, widgetId: pass.widgetId },
    select: { rowKey: true, raw: true, rawAt: true, state: true, stateSince: true, firstSeen: true, dnsName: true, dnsAddress: true, dnsCheckedAt: true },
  });
  const writes = planEntityRowWrites(existing, pass.rows, pass.cfg, now);
  const keys = writes.map((w) => w.rowKey);
  await prisma.$transaction([
    prisma.assetEntityRow.deleteMany({ where: { assetId, widgetId: pass.widgetId, rowKey: { in: keys } } }),
    prisma.assetEntityRow.createMany({
      data: writes.map((w) => ({
        assetId, widgetId: pass.widgetId, rowKey: w.rowKey, rowIndex: w.rowIndex, label: w.label, address: w.address, port: w.port,
        state: w.state, stateRaw: w.stateRaw, stateSince: w.stateSince, level: w.level,
        values: w.values as object, raw: w.raw as object, rawAt: now, firstSeen: w.firstSeen, lastSeen: now,
        dnsName: w.dnsName, dnsAddress: w.dnsAddress, dnsCheckedAt: w.dnsCheckedAt,
      })),
    }),
    prisma.assetEntitySample.createMany({
      data: writes.map((w) => ({
        assetId, widgetId: pass.widgetId, rowKey: w.rowKey, timestamp: now, state: w.state,
        v1: w.values["1"] ?? null, v2: w.values["2"] ?? null, v3: w.values["3"] ?? null, v4: w.values["4"] ?? null,
        v5: w.values["5"] ?? null, v6: w.values["6"] ?? null, v7: w.values["7"] ?? null, v8: w.values["8"] ?? null,
      })),
    }),
  ]);
}

/** Persist every table of a pass; one widget's failure does not cost the others. */
export async function persistEntityTables(assetId: string, passes: readonly EntityTablePass[], now: Date = new Date()): Promise<void> {
  for (const pass of passes) {
    try {
      await persistEntityTablePass(assetId, pass, now);
    } catch (err) {
      logger.warn({ err, assetId, widgetId: pass.widgetId }, "Table-with-history persistence failed");
    }
  }
}

/** Drop current rows no poll has reported since `cutoff` (the retention prune). */
export async function pruneStaleEntityRows(cutoff: Date): Promise<number> {
  const res = await prisma.assetEntityRow.deleteMany({ where: { lastSeen: { lt: cutoff } } });
  return res.count;
}

// ─── Reads ──────────────────────────────────────────────────────────────────

export interface EntityRowView {
  rowKey: string;
  /** The row's OID index at the last poll; null on a row stored before it was kept. */
  rowIndex: string | null;
  /** member widget id → its reading for this row (a state probe's is 1 or 0); empty when no widget is added to the table. */
  extra: Record<string, number | string | null>;
  label: string;
  address: string | null;
  port: number | null;
  state: EntityState | null;
  stateRaw: string | null;
  stateSince: string | null;
  level: EntityLevelName;
  values: Record<string, number | null>;
  firstSeen: string;
  lastSeen: string;
  /** False when the latest poll did not report this row. */
  current: boolean;
}

interface EntityTableView {
  widgetId: string;
  lastPollAt: string | null;
  rows: EntityRowView[];
  /** rowKey -> the stored PTR answer and the address it was for. */
  dns: Map<string, { dnsName: string | null; dnsAddress: string | null }>;
}

/** Naive-UTC literal for a `timestamp(3)` column — never a tz-aware compare. */
function naiveUtc(d: Date): string {
  return d.toISOString().replace("Z", "");
}

function slotColumns(slots: readonly number[]): number[] {
  return [...new Set(slots.filter((s) => Number.isInteger(s) && s >= 1 && s <= MAX_ENTITY_COLUMNS))];
}

/**
 * Bucketed history for one widget on one asset: the average of each requested
 * slot per bucket, per row (or for one row). Slots are validated integers, so
 * the column list is built from them, never from input text.
 */
async function entityHistoryBuckets(
  assetId: string,
  widgetId: string,
  opts: { since: Date; bucketSeconds: number; slots: readonly number[]; rowKey?: string },
): Promise<Map<string, Array<{ t: number; state: number | null; v: Record<string, number | null> }>>> {
  const slots = slotColumns(opts.slots);
  const bucket = Math.max(1, Math.floor(opts.bucketSeconds));
  const cols = slots.map((s) => `avg("v${s}") AS "v${s}"`).join(", ");
  const params: unknown[] = [assetId, widgetId, naiveUtc(opts.since), bucket];
  let rowFilter = "";
  if (opts.rowKey !== undefined) { params.push(opts.rowKey); rowFilter = ` AND "rowKey" = $5`; }
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT "rowKey",
            (floor(extract(epoch FROM "timestamp") / $4::int) * $4::int)::bigint AS "t",
            min("state") AS "state"${cols ? ", " + cols : ""}
       FROM "asset_entity_samples"
      WHERE "assetId" = $1 AND "widgetId" = $2 AND "timestamp" >= $3::timestamp${rowFilter}
      GROUP BY "rowKey", 2
      ORDER BY "rowKey", 2`,
    ...params,
  );
  const out = new Map<string, Array<{ t: number; state: number | null; v: Record<string, number | null> }>>();
  for (const r of rows) {
    const key = String(r.rowKey);
    const v: Record<string, number | null> = {};
    for (const s of slots) {
      const n = r[`v${s}`];
      v[String(s)] = n == null ? null : Number(n);
    }
    const arr = out.get(key) ?? [];
    arr.push({ t: Number(r.t) * 1000, state: r.state == null ? null : Number(r.state), v });
    out.set(key, arr);
  }
  return out;
}

/** The list for one widget: every stored row, problem rows first. Current values only; history is the row page's. */
async function getEntityTable(assetId: string, widgetId: string): Promise<EntityTableView> {
  const stored = await prisma.assetEntityRow.findMany({
    where: { assetId, widgetId },
    select: {
      rowKey: true, rowIndex: true, label: true, address: true, port: true, state: true, stateRaw: true, stateSince: true,
      level: true, values: true, firstSeen: true, lastSeen: true, dnsName: true, dnsAddress: true,
    },
  });
  if (stored.length === 0) return { widgetId, lastPollAt: null, rows: [], dns: new Map() };
  const lastPoll = stored.reduce((m, r) => (r.lastSeen > m ? r.lastSeen : m), stored[0].lastSeen);
  const rank = (r: { state: number | null; level: string }) =>
    r.state === 0 ? 0 : r.level === "critical" ? 1 : r.level === "warning" ? 2 : r.state === 2 ? 4 : 3;
  const rows: EntityRowView[] = stored.map((r) => ({
    rowKey: r.rowKey,
    rowIndex: r.rowIndex,
    extra: {},
    label: r.label,
    address: r.address,
    port: r.port,
    state: entityStateFromCode(r.state),
    stateRaw: r.stateRaw,
    stateSince: r.stateSince ? r.stateSince.toISOString() : null,
    level: (r.level === "warning" || r.level === "critical" ? r.level : "none") as EntityLevelName,
    values: asNumRecord(r.values),
    firstSeen: r.firstSeen.toISOString(),
    lastSeen: r.lastSeen.toISOString(),
    current: r.lastSeen.getTime() === lastPoll.getTime(),
  }));
  rows.sort((a, b) => {
    const ra = rank({ state: entityStateCode(a.state), level: a.level });
    const rb = rank({ state: entityStateCode(b.state), level: b.level });
    return ra - rb || a.label.localeCompare(b.label);
  });
  return { widgetId, lastPollAt: lastPoll.toISOString(), rows, dns: new Map(stored.map((r) => [r.rowKey, { dnsName: r.dnsName, dnsAddress: r.dnsAddress }])) };
}

/** One row's page: its stored row plus every slot's bucketed series. */
async function getEntityRowHistory(
  assetId: string,
  widgetId: string,
  rowKey: string,
  opts: { rangeSeconds: number; slots: readonly number[]; points?: number },
): Promise<{ row: EntityRowView | null; dns: { dnsName: string | null; dnsAddress: string | null }; bucketSeconds: number; series: Array<{ t: number; state: number | null; v: Record<string, number | null> }> }> {
  const r = await prisma.assetEntityRow.findUnique({
    where: { assetId_widgetId_rowKey: { assetId, widgetId, rowKey } },
    select: {
      rowKey: true, rowIndex: true, label: true, address: true, port: true, state: true, stateRaw: true, stateSince: true,
      level: true, values: true, firstSeen: true, lastSeen: true, dnsName: true, dnsAddress: true,
    },
  });
  const bucketSeconds = rowBucketSeconds(opts.rangeSeconds, opts.points);
  // The widget's latest poll, so the page can say whether this row was in it
  // (the list's `current`, computed the same way).
  const [buckets, newest] = await Promise.all([
    entityHistoryBuckets(assetId, widgetId, {
      since: new Date(Date.now() - opts.rangeSeconds * 1000), bucketSeconds, slots: opts.slots, rowKey,
    }),
    prisma.assetEntityRow.aggregate({ where: { assetId, widgetId }, _max: { lastSeen: true } }),
  ]);
  const lastPoll = newest._max.lastSeen;
  return {
    row: r ? {
      rowKey: r.rowKey, rowIndex: r.rowIndex, extra: {}, label: r.label, address: r.address, port: r.port, state: entityStateFromCode(r.state),
      stateRaw: r.stateRaw, stateSince: r.stateSince ? r.stateSince.toISOString() : null,
      level: (r.level === "warning" || r.level === "critical" ? r.level : "none") as EntityLevelName,
      values: asNumRecord(r.values), firstSeen: r.firstSeen.toISOString(), lastSeen: r.lastSeen.toISOString(),
      current: !lastPoll || r.lastSeen.getTime() === lastPoll.getTime(),
    } : null,
    dns: { dnsName: r?.dnsName ?? null, dnsAddress: r?.dnsAddress ?? null },
    bucketSeconds,
    series: buckets.get(rowKey) ?? [],
  };
}

/**
 * Addresses the asset's table-with-history rows hold, with the row that holds
 * each — what a firewall VIP is matched against (the General tab drops a VIP
 * whose address is here; the row shows it instead).
 */
export async function entityRowsByAddress(assetId: string): Promise<Map<string, Array<{ widgetId: string; rowKey: string; label: string }>>> {
  const all = await prisma.assetEntityRow.findMany({
    where: { assetId, address: { not: null } },
    select: { widgetId: true, rowKey: true, label: true, address: true },
  });
  // Rule 202(a): a VIP moves onto a row only when that widget ticks the
  // Published by lookup; otherwise it stays on the General tab.
  const widgetIds = [...new Set(all.map((r) => r.widgetId))];
  const widgets = widgetIds.length
    ? await prisma.manufacturerCustomWidget.findMany({ where: { id: { in: widgetIds } }, select: { id: true, displayOptions: true } })
    : [];
  const ticked = new Set(widgets
    .filter((w) => normalizeEntityTableConfig((w.displayOptions as Record<string, unknown> | null)?.entityTable).lookups.firewallVip)
    .map((w) => w.id));
  const rows = all.filter((r) => ticked.has(r.widgetId));
  const out = new Map<string, Array<{ widgetId: string; rowKey: string; label: string }>>();
  for (const r of rows) {
    if (!r.address) continue;
    const arr = out.get(r.address) ?? [];
    arr.push({ widgetId: r.widgetId, rowKey: r.rowKey, label: r.label });
    out.set(r.address, arr);
  }
  return out;
}

// ─── Widgets shown as columns (business rule 202) ───────────────────────────
// The profile's layout can put a plain table widget or a state probe INTO a
// table as a column: onto a table with history (matched on the row's OID
// index), or into a table made of such widgets alone. Display only: the member
// widget keeps its own samples, which is what these reads join on open.

/** A column a member widget adds to a table. */
export interface EntityExtraColumn {
  /** The member widget's id. */
  id: string;
  label: string;
  kind: "number" | "state";
  unit: string | null;
  /** A state probe's own words for 1 and 0, and which side is the problem. */
  stateMap: { trueLabel: string; falseLabel: string; trueIsProblem: boolean } | null;
  /** False when the widget is switched off for this asset: the column stays, blank. */
  enabled: boolean;
}

interface ExtraReading { v: number | string | null; label: string | null; at: Date }

interface LayoutTableForAsset {
  id: string;
  name: string;
  extras: EntityExtraColumn[];
}

/**
 * The layout table behind `id` on this asset: the columns added to a table with
 * history when `id` is that widget (`isEntity`), else the table of widgets
 * whose own id it is. Null when the asset's profile has no such table, or none
 * of its members applies to this model.
 */
async function layoutTableForAsset(assetId: string, id: string, isEntity: boolean): Promise<LayoutTableForAsset | null> {
  const asset = await prisma.asset.findUnique({
    where: { id: assetId },
    select: { manufacturer: true, os: true, model: true, assetType: true },
  });
  if (!asset) return null;
  const { widgetProfileForAsset, widgetAppliesToModel, enabledWidgetIdsForAsset } = await import("./customWidgetEnablementService.js");
  const profile = widgetProfileForAsset(asset);
  const table = (profile?.widgetLayout?.tables ?? []).find((t) => (isEntity ? t.entity === id : !t.entity && t.id === id));
  if (!profile || !table) return null;
  const enabled = await enabledWidgetIdsForAsset(assetId);
  const extras: EntityExtraColumn[] = [];
  for (const m of table.widgets) {
    const w = profile.widgets.find((x) => x.id === m.id);
    if (!w || !widgetAppliesToModel(w.modelPattern, asset.model)) continue;
    const unit = typeof w.displayOptions?.unit === "string" && w.displayOptions.unit ? String(w.displayOptions.unit) : null;
    extras.push({
      id: w.id,
      label: m.label || w.name,
      kind: w.widgetType === "state" ? "state" : "number",
      unit: w.widgetType === "state" ? null : unit,
      stateMap: w.widgetType === "state"
        ? {
            trueLabel: String((w.stateMap as { trueLabel?: unknown } | null)?.trueLabel || "true"),
            falseLabel: String((w.stateMap as { falseLabel?: unknown } | null)?.falseLabel || "false"),
            trueIsProblem: (w.stateMap as { trueIsProblem?: unknown } | null)?.trueIsProblem !== false,
          }
        : null,
      enabled: enabled.has(w.id),
    });
  }
  if (extras.length === 0) return null;
  return { id: table.id, name: table.name, extras };
}

/**
 * Each member's latest reading per row index. A table widget's newest sample is
 * its whole row set; a state probe's rows are the newest sighting of each row.
 * At most eight members (the layout's cap): one small read each, on open only.
 */
async function loadExtraReadings(assetId: string, extras: readonly EntityExtraColumn[]): Promise<Map<string, Map<string, ExtraReading>>> {
  const out = new Map<string, Map<string, ExtraReading>>();
  const live = extras.filter((e) => e.enabled);
  const numeric = live.filter((e) => e.kind === "number");
  const states = live.filter((e) => e.kind === "state");
  const [tableSamples, stateRows] = await Promise.all([
    Promise.all(numeric.map((e) => prisma.assetCustomWidgetSample.findFirst({
      where: { assetId, widgetId: e.id, kind: "table" }, orderBy: { timestamp: "desc" }, select: { value: true, timestamp: true },
    }))),
    states.length
      ? prisma.assetStateSample.findMany({
          where: { assetId, probeId: { in: states.map((e) => e.id) } },
          orderBy: { timestamp: "desc" },
          take: 2000,
          select: { probeId: true, rowKey: true, rowLabel: true, value: true, timestamp: true },
        })
      : Promise.resolve([]),
  ]);
  numeric.forEach((e, i) => {
    const s = tableSamples[i];
    const byIndex = new Map<string, ExtraReading>();
    for (const r of Array.isArray(s?.value) ? (s!.value as unknown[]) : []) {
      if (!r || typeof r !== "object") continue;
      const row = r as { index?: unknown; value?: unknown };
      const v = typeof row.value === "number" && Number.isFinite(row.value) ? row.value : typeof row.value === "string" ? row.value : null;
      byIndex.set(bareRowIndex(String(row.index ?? "")), { v, label: null, at: s!.timestamp });
    }
    out.set(e.id, byIndex);
  });
  for (const e of states) out.set(e.id, new Map());
  for (const r of stateRows) {
    const byIndex = out.get(r.probeId);
    const idx = bareRowIndex(r.rowKey);
    if (!byIndex || byIndex.has(idx)) continue;
    byIndex.set(idx, { v: r.value === 1 ? 1 : 0, label: r.rowLabel && r.rowLabel !== r.rowKey ? r.rowLabel : null, at: r.timestamp });
  }
  return out;
}

function extraValuesFor(index: string | null, extras: readonly EntityExtraColumn[], readings: Map<string, Map<string, ExtraReading>>): Record<string, number | string | null> {
  const out: Record<string, number | string | null> = {};
  for (const e of extras) out[e.id] = index == null ? null : (readings.get(e.id)?.get(index)?.v ?? null);
  return out;
}

/**
 * The rows of a table made of widgets alone: every index any member reported,
 * named by a state probe's row label, else the name the index encodes, else the
 * index. Pure.
 */
export function buildWidgetTableRows(extras: readonly EntityExtraColumn[], readings: Map<string, Map<string, ExtraReading>>): EntityRowView[] {
  const seen = new Map<string, { label: string | null; at: Date }>();
  for (const e of extras) {
    for (const [idx, r] of readings.get(e.id) ?? []) {
      const cur = seen.get(idx);
      if (!cur) seen.set(idx, { label: r.label, at: r.at });
      else {
        if (!cur.label && r.label) cur.label = r.label;
        if (r.at > cur.at) cur.at = r.at;
      }
    }
  }
  let newest: Date | null = null;
  for (const s of seen.values()) if (!newest || s.at > newest) newest = s.at;
  const rows: EntityRowView[] = [...seen.entries()].map(([idx, s]) => ({
    rowKey: idx,
    rowIndex: idx,
    label: s.label || decodeTextIndex(idx) || idx,
    address: null,
    port: null,
    state: null,
    stateRaw: null,
    stateSince: null,
    level: "none" as EntityLevelName,
    values: {},
    extra: extraValuesFor(idx, extras, readings),
    firstSeen: s.at.toISOString(),
    lastSeen: s.at.toISOString(),
    current: !newest || s.at.getTime() === newest.getTime(),
  }));
  rows.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  return rows;
}

/** One member's history for one row index, bucketed: a number's average, a state's worst (max) reading. */
async function extraSeries(
  assetId: string,
  extra: EntityExtraColumn,
  index: string,
  since: Date,
  bucketSeconds: number,
): Promise<Array<{ t: number; v: number | null }>> {
  const bucket = Math.max(1, Math.floor(bucketSeconds));
  const rows = extra.kind === "state"
    ? await prisma.$queryRawUnsafe<Array<{ t: unknown; v: unknown }>>(
        `SELECT (floor(extract(epoch FROM "timestamp") / $4::int) * $4::int)::bigint AS "t", max("value") AS "v"
           FROM "asset_state_samples"
          WHERE "assetId" = $1 AND "probeId" = $2 AND "timestamp" >= $3::timestamp
            AND (ltrim("rowKey", '.') = $5 OR ($5 = '0' AND "rowKey" = ''))
          GROUP BY 1 ORDER BY 1`,
        assetId, extra.id, naiveUtc(since), bucket, index,
      )
    : await prisma.$queryRawUnsafe<Array<{ t: unknown; v: unknown }>>(
        `SELECT (floor(extract(epoch FROM s."timestamp") / $4::int) * $4::int)::bigint AS "t", avg(x."v") AS "v"
           FROM "asset_custom_widget_samples" s
          CROSS JOIN LATERAL (
            SELECT (e->>'value')::double precision AS "v"
              FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s."value") = 'array' THEN s."value" ELSE '[]'::jsonb END) e
             WHERE ltrim(e->>'index', '.') = $5 AND jsonb_typeof(e->'value') = 'number'
             LIMIT 1
          ) x
          WHERE s."assetId" = $1 AND s."widgetId" = $2 AND s."timestamp" >= $3::timestamp
          GROUP BY 1 ORDER BY 1`,
        assetId, extra.id, naiveUtc(since), bucket, index,
      );
  return rows.map((r) => ({ t: Number(r.t) * 1000, v: r.v == null ? null : Number(r.v) }));
}

async function extrasWithSeries(assetId: string, extras: readonly EntityExtraColumn[], index: string | null, since: Date, bucketSeconds: number) {
  return Promise.all(extras.map(async (e) => ({
    ...e,
    series: index == null || !e.enabled ? [] : await extraSeries(assetId, e, index, since, bucketSeconds),
  })));
}

/** How the row page buckets a range (the one rule, shared by a table with history and a table of widgets). */
function rowBucketSeconds(rangeSeconds: number, points = 360): number {
  return Math.max(60, Math.floor(rangeSeconds / Math.max(30, Math.min(720, points))));
}

// ─── Route-facing reads ─────────────────────────────────────────────────────

async function loadEntityWidget(widgetId: string): Promise<{ id: string; name: string; cfg: EntityTableConfig } | null> {
  const w = await prisma.manufacturerCustomWidget.findUnique({
    where: { id: widgetId },
    select: { id: true, name: true, widgetType: true, displayOptions: true },
  });
  if (!w || w.widgetType !== ENTITY_TABLE_WIDGET_TYPE) return null;
  return { id: w.id, name: w.name, cfg: normalizeEntityTableConfig((w.displayOptions as Record<string, unknown> | null)?.entityTable) };
}

/**
 * GET /assets/:id/entity-tables/:widgetId. Each row carries `lookups`: what
 * Polaris looked up on its address, for the lookups the widget ticks (rule
 * 202(a)). `access.networks` is the caller's subnets:read; without it the
 * Network lookup is left out.
 *
 * `widgetId` is a table-with-history widget, or the id of a layout table made
 * of widgets alone (`custom`). Either way `extras` are the columns member
 * widgets add, and each row's `extra` holds their readings.
 */
export async function getAssetEntityTable(
  assetId: string,
  widgetId: string,
  access: { networks: boolean },
): Promise<null | {
  widget: { id: string; name: string; config: EntityTableConfig };
  lastPollAt: string | null;
  /** Rows the device returned at the last poll; above `config.maxRows` the rest are not stored. */
  totalRows: number | null;
  rows: Array<EntityRowView & { lookups: EntityRowLookups }>;
  extras: EntityExtraColumn[];
  custom: boolean;
}> {
  const widget = await loadEntityWidget(widgetId);
  const layout = await layoutTableForAsset(assetId, widgetId, !!widget);
  const extras = layout?.extras ?? [];
  const readings = extras.length ? await loadExtraReadings(assetId, extras) : new Map<string, Map<string, ExtraReading>>();
  if (!widget) {
    if (!layout) return null;
    const rows = buildWidgetTableRows(extras, readings);
    const last = rows.reduce<string | null>((m, r) => (!m || r.lastSeen > m ? r.lastSeen : m), null);
    return {
      widget: { id: layout.id, name: layout.name, config: normalizeEntityTableConfig({}) },
      lastPollAt: last, totalRows: null, rows: rows.map((r) => ({ ...r, lookups: {} })), extras, custom: true,
    };
  }
  const [table, latestCount] = await Promise.all([
    getEntityTable(assetId, widgetId),
    prisma.assetCustomWidgetSample.findFirst({
      where: { assetId, widgetId }, orderBy: { timestamp: "desc" }, select: { value: true },
    }),
  ]);
  const looked = hasEntityLookups(widget.cfg)
    ? await lookUpEntityRows(assetId, table.rows.map((r) => ({
        rowKey: r.rowKey, address: r.address, port: r.port,
        dnsName: table.dns.get(r.rowKey)?.dnsName ?? null, dnsAddress: table.dns.get(r.rowKey)?.dnsAddress ?? null,
      })), widget.cfg.lookups, access)
    : new Map<string, EntityRowLookups>();
  return {
    widget: { id: widget.id, name: widget.name, config: widget.cfg },
    lastPollAt: table.lastPollAt,
    totalRows: typeof latestCount?.value === "number" ? latestCount.value : null,
    rows: table.rows.map((r) => ({
      ...r, extra: extraValuesFor(r.rowIndex, extras, readings), lookups: looked.get(r.rowKey) ?? {},
    })),
    extras,
    custom: false,
  };
}

/** GET /assets/:id/entity-tables/:widgetId/row — one row's page. */
export async function getAssetEntityRow(
  assetId: string,
  widgetId: string,
  rowKey: string,
  opts: { rangeSeconds: number; networks: boolean },
) {
  const widget = await loadEntityWidget(widgetId);
  const layout = await layoutTableForAsset(assetId, widgetId, !!widget);
  const extras = layout?.extras ?? [];
  const since = new Date(Date.now() - opts.rangeSeconds * 1000);
  if (!widget) {
    if (!layout) return null;
    const row = buildWidgetTableRows(extras, await loadExtraReadings(assetId, extras)).find((r) => r.rowKey === rowKey);
    if (!row) return null;
    const bucketSeconds = rowBucketSeconds(opts.rangeSeconds);
    return {
      widget: { id: layout.id, name: layout.name, config: normalizeEntityTableConfig({}) },
      row, lookups: {} as EntityRowLookups, bucketSeconds, series: [],
      extras: await extrasWithSeries(assetId, extras, row.rowIndex, since, bucketSeconds),
      custom: true,
    };
  }
  const hist = await getEntityRowHistory(assetId, widgetId, rowKey, {
    rangeSeconds: opts.rangeSeconds, slots: widget.cfg.columns.map((c) => c.slot),
  });
  if (!hist.row) return null;
  const row = hist.row;
  const [readings, looked] = await Promise.all([
    extras.length ? loadExtraReadings(assetId, extras) : Promise.resolve(new Map<string, Map<string, ExtraReading>>()),
    hasEntityLookups(widget.cfg)
      ? lookUpEntityRows(assetId, [{ rowKey: row.rowKey, address: row.address, port: row.port, ...hist.dns }], widget.cfg.lookups, { networks: opts.networks })
      : Promise.resolve(new Map<string, EntityRowLookups>()),
  ]);
  return {
    widget: { id: widget.id, name: widget.name, config: widget.cfg },
    row: { ...row, extra: extraValuesFor(row.rowIndex, extras, readings) },
    lookups: looked.get(row.rowKey) ?? {},
    bucketSeconds: hist.bucketSeconds,
    series: hist.series,
    extras: await extrasWithSeries(assetId, extras, hist.row.rowIndex, since, hist.bucketSeconds),
    custom: false,
  };
}
