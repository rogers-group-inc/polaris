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
  ENTITY_TABLE_WIDGET_TYPE, normalizeEntityTableConfig,
} from "../utils/entityTable.js";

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
}

export interface EntityRowWrite {
  rowKey: string;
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
    return {
      rowKey: r.rowKey,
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
    };
  });
}

/** Write one widget's poll: replace its reported rows, append its samples. */
export async function persistEntityTablePass(assetId: string, pass: EntityTablePass, now: Date = new Date()): Promise<void> {
  if (pass.rows.length === 0) return;
  const existing = await prisma.assetEntityRow.findMany({
    where: { assetId, widgetId: pass.widgetId },
    select: { rowKey: true, raw: true, rawAt: true, state: true, stateSince: true, firstSeen: true },
  });
  const writes = planEntityRowWrites(existing, pass.rows, pass.cfg, now);
  const keys = writes.map((w) => w.rowKey);
  await prisma.$transaction([
    prisma.assetEntityRow.deleteMany({ where: { assetId, widgetId: pass.widgetId, rowKey: { in: keys } } }),
    prisma.assetEntityRow.createMany({
      data: writes.map((w) => ({
        assetId, widgetId: pass.widgetId, rowKey: w.rowKey, label: w.label, address: w.address, port: w.port,
        state: w.state, stateRaw: w.stateRaw, stateSince: w.stateSince, level: w.level,
        values: w.values as object, raw: w.raw as object, rawAt: now, firstSeen: w.firstSeen, lastSeen: now,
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
  /** Sparkline points for the requested slots, oldest first. */
  spark: Array<{ t: number; v: number | null }>;
}

interface EntityTableView {
  widgetId: string;
  lastPollAt: string | null;
  rows: EntityRowView[];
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

/**
 * The list for one widget: every stored row, problem rows first, with a
 * sparkline summed over `sparkSlots` across `rangeSeconds`.
 */
async function getEntityTable(
  assetId: string,
  widgetId: string,
  opts: { rangeSeconds: number; sparkSlots: readonly number[]; sparkPoints?: number },
): Promise<EntityTableView> {
  const stored = await prisma.assetEntityRow.findMany({
    where: { assetId, widgetId },
    select: {
      rowKey: true, label: true, address: true, port: true, state: true, stateRaw: true, stateSince: true,
      level: true, values: true, firstSeen: true, lastSeen: true,
    },
  });
  if (stored.length === 0) return { widgetId, lastPollAt: null, rows: [] };
  const lastPoll = stored.reduce((m, r) => (r.lastSeen > m ? r.lastSeen : m), stored[0].lastSeen);
  const points = Math.max(4, Math.min(120, opts.sparkPoints ?? 30));
  const slots = slotColumns(opts.sparkSlots);
  const buckets = slots.length
    ? await entityHistoryBuckets(assetId, widgetId, {
        since: new Date(Date.now() - opts.rangeSeconds * 1000),
        bucketSeconds: Math.max(60, Math.floor(opts.rangeSeconds / points)),
        slots,
      })
    : new Map<string, Array<{ t: number; state: number | null; v: Record<string, number | null> }>>();
  const rank = (r: { state: number | null; level: string }) =>
    r.state === 0 ? 0 : r.level === "critical" ? 1 : r.level === "warning" ? 2 : r.state === 2 ? 4 : 3;
  const rows: EntityRowView[] = stored.map((r) => ({
    rowKey: r.rowKey,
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
    spark: (buckets.get(r.rowKey) ?? []).map((b) => {
      let sum: number | null = null;
      for (const s of slots) {
        const n = b.v[String(s)];
        if (n != null) sum = (sum ?? 0) + n;
      }
      return { t: b.t, v: sum };
    }),
  }));
  rows.sort((a, b) => {
    const ra = rank({ state: entityStateCode(a.state), level: a.level });
    const rb = rank({ state: entityStateCode(b.state), level: b.level });
    return ra - rb || a.label.localeCompare(b.label);
  });
  return { widgetId, lastPollAt: lastPoll.toISOString(), rows };
}

/** One row's page: its stored row plus every slot's bucketed series. */
async function getEntityRowHistory(
  assetId: string,
  widgetId: string,
  rowKey: string,
  opts: { rangeSeconds: number; slots: readonly number[]; points?: number },
): Promise<{ row: Omit<EntityRowView, "spark"> | null; bucketSeconds: number; series: Array<{ t: number; state: number | null; v: Record<string, number | null> }> }> {
  const r = await prisma.assetEntityRow.findUnique({
    where: { assetId_widgetId_rowKey: { assetId, widgetId, rowKey } },
    select: {
      rowKey: true, label: true, address: true, port: true, state: true, stateRaw: true, stateSince: true,
      level: true, values: true, firstSeen: true, lastSeen: true,
    },
  });
  const points = Math.max(30, Math.min(720, opts.points ?? 360));
  const bucketSeconds = Math.max(60, Math.floor(opts.rangeSeconds / points));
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
      rowKey: r.rowKey, label: r.label, address: r.address, port: r.port, state: entityStateFromCode(r.state),
      stateRaw: r.stateRaw, stateSince: r.stateSince ? r.stateSince.toISOString() : null,
      level: (r.level === "warning" || r.level === "critical" ? r.level : "none") as EntityLevelName,
      values: asNumRecord(r.values), firstSeen: r.firstSeen.toISOString(), lastSeen: r.lastSeen.toISOString(),
      current: !lastPoll || r.lastSeen.getTime() === lastPoll.getTime(),
    } : null,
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
  const rows = await prisma.assetEntityRow.findMany({
    where: { assetId, address: { not: null } },
    select: { widgetId: true, rowKey: true, label: true, address: true },
  });
  const out = new Map<string, Array<{ widgetId: string; rowKey: string; label: string }>>();
  for (const r of rows) {
    if (!r.address) continue;
    const arr = out.get(r.address) ?? [];
    arr.push({ widgetId: r.widgetId, rowKey: r.rowKey, label: r.label });
    out.set(r.address, arr);
  }
  return out;
}

// ─── Route-facing reads ─────────────────────────────────────────────────────

/** A firewall VIP shown on the row whose address it maps to. */
export interface EntityRowVip {
  name: string;
  extip: string | null;
  device: string;
  isVirtualServer: boolean;
  asset: { id: string; hostname: string | null } | null;
}

async function loadEntityWidget(widgetId: string): Promise<{ id: string; name: string; cfg: EntityTableConfig } | null> {
  const w = await prisma.manufacturerCustomWidget.findUnique({
    where: { id: widgetId },
    select: { id: true, name: true, widgetType: true, displayOptions: true },
  });
  if (!w || w.widgetType !== ENTITY_TABLE_WIDGET_TYPE) return null;
  return { id: w.id, name: w.name, cfg: normalizeEntityTableConfig((w.displayOptions as Record<string, unknown> | null)?.entityTable) };
}

/** Slots the list's sparkline sums: the definition's sparkline chart, else the first charted column. */
export function sparkSlotsFor(cfg: EntityTableConfig): number[] {
  const chart = cfg.sparkChart ?? cfg.columns.find((c) => c.chart)?.chart ?? null;
  if (chart) return cfg.columns.filter((c) => c.chart === chart).map((c) => c.slot);
  return cfg.columns.slice(0, 1).map((c) => c.slot);
}

/**
 * GET /assets/:id/entity-tables/:widgetId. `vips` is the asset's firewall VIP
 * list when the caller may read reservations, else null: each VIP is attached
 * to the rows whose address it maps to.
 */
export async function getAssetEntityTable(
  assetId: string,
  widgetId: string,
  opts: { rangeSeconds: number; vips: ReadonlyArray<EntityRowVip & { ip: string }> | null },
): Promise<null | {
  widget: { id: string; name: string; config: EntityTableConfig };
  lastPollAt: string | null;
  /** Rows the device returned at the last poll; above `config.maxRows` the rest are not stored. */
  totalRows: number | null;
  rows: Array<EntityRowView & { vips: EntityRowVip[] }>;
}> {
  const widget = await loadEntityWidget(widgetId);
  if (!widget) return null;
  const [table, latestCount] = await Promise.all([
    getEntityTable(assetId, widgetId, { rangeSeconds: opts.rangeSeconds, sparkSlots: sparkSlotsFor(widget.cfg) }),
    prisma.assetCustomWidgetSample.findFirst({
      where: { assetId, widgetId }, orderBy: { timestamp: "desc" }, select: { value: true },
    }),
  ]);
  const byIp = new Map<string, EntityRowVip[]>();
  for (const v of opts.vips ?? []) {
    const arr = byIp.get(v.ip) ?? [];
    arr.push({ name: v.name, extip: v.extip, device: v.device, isVirtualServer: v.isVirtualServer, asset: v.asset });
    byIp.set(v.ip, arr);
  }
  return {
    widget: { id: widget.id, name: widget.name, config: widget.cfg },
    lastPollAt: table.lastPollAt,
    totalRows: typeof latestCount?.value === "number" ? latestCount.value : null,
    rows: table.rows.map((r) => ({ ...r, vips: r.address ? (byIp.get(r.address) ?? []) : [] })),
  };
}

/** GET /assets/:id/entity-tables/:widgetId/row — one row's page. */
export async function getAssetEntityRow(
  assetId: string,
  widgetId: string,
  rowKey: string,
  opts: { rangeSeconds: number; vips: ReadonlyArray<EntityRowVip & { ip: string }> | null },
) {
  const widget = await loadEntityWidget(widgetId);
  if (!widget) return null;
  const hist = await getEntityRowHistory(assetId, widgetId, rowKey, {
    rangeSeconds: opts.rangeSeconds, slots: widget.cfg.columns.map((c) => c.slot),
  });
  if (!hist.row) return null;
  const address = hist.row.address;
  return {
    widget: { id: widget.id, name: widget.name, config: widget.cfg },
    row: hist.row,
    vips: address
      ? (opts.vips ?? []).filter((v) => v.ip === address)
          .map((v) => ({ name: v.name, extip: v.extip, device: v.device, isVirtualServer: v.isVirtualServer, asset: v.asset }))
      : [],
    bucketSeconds: hist.bucketSeconds,
    series: hist.series,
  };
}
