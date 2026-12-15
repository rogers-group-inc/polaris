/**
 * tests/unit/apRadioHistory.test.ts — the FortiAP radio graphs' backend:
 * readApRadioHistory (one radio's channel utilization + client count, detail
 * and rollup tiers, stats over the VISIBLE window only) and getApRadioSummary
 * (the current AssetApRadio row the graphs title themselves with).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { readApRadioHistory, DETAIL_ANCHOR_CAP_MS } from "../../src/services/sampleHistoryService.js";
import { getApRadioSummary } from "../../src/services/apRadioService.js";

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);
const at = (min: number) => new Date(T0 + min * 60_000);
const since = at(0);
const until = at(60);

beforeEach(() => resetDbStub());

describe("readApRadioHistory — detail tier", () => {
  it("reads one radio's rows (tight select) and keeps the overflow rows out of the stats", async () => {
    stubbed(prisma.assetApRadioSample.findMany).mockImplementation((async (args: { where: { timestamp: { lt?: Date } } }) => {
      // The anchor read (lt: fetchSince) finds nothing older.
      if (args.where.timestamp.lt) return [];
      return [
        { timestamp: at(-3), channelUtilPct: 99, clientCount: 50 },   // lookback overflow
        { timestamp: at(1),  channelUtilPct: 20, clientCount: 4 },
        { timestamp: at(2),  channelUtilPct: 60, clientCount: null },
        { timestamp: at(3),  channelUtilPct: 40, clientCount: 8 },
      ];
    }) as never);
    const r = await readApRadioHistory("ap1", since, until, "detail", 2, at(-5));
    expect(r.samples).toHaveLength(4);
    expect(r.samples[1]).toEqual({ timestamp: at(1), channelUtilPct: 20, clientCount: 4 });
    expect(r.samples[0]).not.toHaveProperty("maxChannelUtilPct");
    expect(r.stats).toEqual({
      count: 3,
      avgChannelUtilPct: 40,
      minChannelUtilPct: 20,
      maxChannelUtilPct: 60,
      avgClientCount: 6,
      minClientCount: 4,
      maxClientCount: 8,
    });
    const main = stubbed(prisma.assetApRadioSample.findMany).mock.calls.find((c) => !c[0].where.timestamp.lt)![0];
    expect(main.where).toEqual({ assetId: "ap1", radioIndex: 2, timestamp: { gte: at(-5), lte: until } });
    expect(main.select).toEqual({ timestamp: true, channelUtilPct: true, clientCount: true });
  });

  it("anchors one row before the lookback edge, inside the anchor cap", async () => {
    stubbed(prisma.assetApRadioSample.findMany).mockResolvedValue([]);
    await readApRadioHistory("ap1", since, until, "detail", 1, at(-5));
    const anchor = stubbed(prisma.assetApRadioSample.findMany).mock.calls.find((c) => c[0].where.timestamp.lt)![0];
    expect(anchor.take).toBe(1);
    expect(anchor.orderBy).toEqual({ timestamp: "desc" });
    expect(anchor.where.timestamp).toEqual({ lt: at(-5), gte: new Date(T0 - DETAIL_ANCHOR_CAP_MS) });
  });

  it("an empty window reads null stats with a zero count", async () => {
    stubbed(prisma.assetApRadioSample.findMany).mockResolvedValue([]);
    const r = await readApRadioHistory("ap1", since, until, "detail", 1);
    expect(r.samples).toEqual([]);
    expect(r.stats).toEqual({
      count: 0, avgChannelUtilPct: null, minChannelUtilPct: null, maxChannelUtilPct: null,
      avgClientCount: null, minClientCount: null, maxClientCount: null,
    });
    // No fetchSince → no anchor read.
    expect(prisma.assetApRadioSample.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("readApRadioHistory — rollup tiers", () => {
  const bucket = (min: number, n: number, avgU: number | null, maxU: number | null, avgC: number | null, maxC: number | null) =>
    ({ bucketStart: at(min), sampleCount: n, avgChannelUtilPct: avgU, maxChannelUtilPct: maxU, avgClientCount: avgC, maxClientCount: maxC });

  it("hourly: bucket averages under the detail names, max* for the max line, sample-weighted stats over visible buckets", async () => {
    stubbed(prisma.assetApRadioSampleHourly.findMany).mockResolvedValue([
      bucket(-60, 60, 90, 100, 40, 60),     // overflow: line only
      bucket(0, 60, 30, 70, 10, 20),
      bucket(60, 20, 70, 95, 2, 5),
    ] as never);
    const r = await readApRadioHistory("ap1", since, until, "hourly", 2, at(-60));
    expect(r.samples[1]).toEqual({
      timestamp: at(0), channelUtilPct: 30, clientCount: 10,
      maxChannelUtilPct: 70, maxClientCount: 20, sampleCount: 60,
    });
    expect(r.stats.count).toBe(80);
    expect(r.stats.avgChannelUtilPct).toBeCloseTo((30 * 60 + 70 * 20) / 80);
    expect(r.stats.avgClientCount).toBeCloseTo((10 * 60 + 2 * 20) / 80);
    // Max = highest bucket max; min = lowest bucket AVERAGE (no per-bucket min kept).
    expect(r.stats.maxChannelUtilPct).toBe(95);
    expect(r.stats.minChannelUtilPct).toBe(30);
    expect(r.stats.maxClientCount).toBe(20);
    expect(r.stats.minClientCount).toBe(2);
    const q = stubbed(prisma.assetApRadioSampleHourly.findMany).mock.calls[0]![0];
    expect(q.where).toEqual({ assetId: "ap1", radioIndex: 2, bucketStart: { gte: at(-60), lte: until } });
    expect(prisma.assetApRadioSampleDaily.findMany).not.toHaveBeenCalled();
  });

  it("daily reads the daily table; a bucket without a client count stays null", async () => {
    stubbed(prisma.assetApRadioSampleDaily.findMany).mockResolvedValue([bucket(0, 1440, 25, 80, null, null)] as never);
    const r = await readApRadioHistory("ap1", since, until, "daily", 1);
    expect(r.samples[0]).toMatchObject({ clientCount: null, maxClientCount: null });
    expect(r.stats.avgClientCount).toBeNull();
    expect(r.stats.avgChannelUtilPct).toBe(25);
    expect(prisma.assetApRadioSampleHourly.findMany).not.toHaveBeenCalled();
  });
});

describe("getApRadioSummary", () => {
  it("reads the current radio row by (asset, radio index) with a tight select", async () => {
    const row = { radioIndex: 2, band: "5GHz", channel: 36, bandwidthMhz: 80, mode: "ap", clientCount: 14 };
    stubbed(prisma.assetApRadio.findUnique).mockResolvedValue(row as never);
    expect(await getApRadioSummary("ap1", 2)).toEqual(row);
    const q = stubbed(prisma.assetApRadio.findUnique).mock.calls[0]![0];
    expect(q.where).toEqual({ assetId_radioIndex: { assetId: "ap1", radioIndex: 2 } });
    expect(Object.keys(q.select).sort()).toEqual(["band", "bandwidthMhz", "channel", "clientCount", "mode", "radioIndex"]);
  });

  it("is null for a radio the AP no longer has", async () => {
    stubbed(prisma.assetApRadio.findUnique).mockResolvedValue(null);
    expect(await getApRadioSummary("ap1", 9)).toBeNull();
  });
});
