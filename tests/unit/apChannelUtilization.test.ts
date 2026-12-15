/**
 * tests/unit/apChannelUtilization.test.ts
 *
 * Business rule 204 — FortiAP per-radio channel utilization: parsed off the
 * controller's managed_ap row, carried by the CPU & memory poll into its own
 * sample table, shown per radio on the Wireless tab, and alerted on one radio
 * at a time by the apChannelUtilPct automation metric.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));

import { parseFortiapRadioUtilization, parseFortiapTelemetrySnapshot } from "../../src/utils/fortiapMonitorRow.js";
import { resolveAssetMetricReadings, apRadioDimLabel } from "../../src/services/notifications/readings.js";
import { getApRadioInventory } from "../../src/services/apRadioService.js";
import { METRIC_META } from "../../src/services/notificationTypes.js";
import { ASSET_METRICS } from "../../src/services/notificationTypes/triggers.js";
import { METRIC_DIMENSIONS } from "../../src/services/notificationTypes/dimensions.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

beforeEach(() => resetDbStub());

describe("parseFortiapRadioUtilization", () => {
  it("reads channel_utilization_percent per radio, with the radio's band and channel", () => {
    const out = parseFortiapRadioUtilization({
      radio: [
        { radio_id: 1, radio_type: "802.11ax,n,g-only", oper_chan: 6, channel_utilization_percent: 41 },
        { radio_id: 2, radio_type: "802.11ax-5G", oper_chan: 36, channel_utilization_percent: 87 },
      ],
    });
    expect(out).toEqual([
      { radioIndex: 1, band: "2.4GHz", channel: 6, channelUtilPct: 41, clientCount: null },
      { radioIndex: 2, band: "5GHz", channel: 36, channelUtilPct: 87, clientCount: null },
    ]);
  });

  it("carries the radio's client count from the same row, null when the row has none", () => {
    const out = parseFortiapRadioUtilization({
      radio: [
        { radio_id: 1, oper_chan: 6, channel_utilization_percent: 41, client_count: 9 },
        { radio_id: 2, oper_chan: 36, channel_utilization_percent: 87, sta_count: "14" },
        { radio_id: 3, oper_chan: 1, channel_utilization_percent: 5 },
      ],
    });
    expect(out?.map((r) => [r.radioIndex, r.clientCount])).toEqual([[1, 9], [2, 14], [3, null]]);
  });

  it("accepts the other spellings FortiOS releases use", () => {
    const out = parseFortiapRadioUtilization({ radio: [{ "radio-id": 1, "channel-utilization": "12" }, { radio_id: 2, chan_util: 3 }] });
    expect(out?.map((r) => r.channelUtilPct)).toEqual([12, 3]);
  });

  it("leaves out a radio with no figure or an impossible one, never storing 0", () => {
    const out = parseFortiapRadioUtilization({
      radio: [{ radio_id: 1 }, { radio_id: 2, channel_utilization_percent: 140 }, { radio_id: 3, channel_utilization_percent: -1 }],
    });
    expect(out).toBeUndefined();
  });

  it("leaves out a disabled radio", () => {
    const out = parseFortiapRadioUtilization({
      radio: [{ radio_id: 1, mode: "disabled", channel_utilization_percent: 0 }, { radio_id: 2, mode: "AP", channel_utilization_percent: 5 }],
    });
    expect(out?.map((r) => r.radioIndex)).toEqual([2]);
  });

  it("leaves out a radio that is not on air (oper_chan 0), and reads none from a real FP231F row", () => {
    // Shape of a managed_ap radio[] seen on FortiOS 7.6.9 with an FP231F v7.6.5:
    // AP radios with no channel report 0%; `channel_utilization` is a boolean
    // switch; the Monitor radio carries a scan range, not a percent.
    const out = parseFortiapRadioUtilization({
      radio: [
        { radio_id: 1, mode: "AP", radio_type: "802.11ax-2G", oper_chan: 0, channel_utilization: true, channel_utilization_percent: 0 },
        { radio_id: 2, mode: "AP", radio_type: "802.11ax-5G", oper_chan: 0, channel_utilization: true, channel_utilization_percent: 0 },
        { radio_id: 3, mode: "Monitor", min_2g_channel: 4, min_2g_channel_utilization: 2, max_2g_channel: 6, max_2g_channel_utilization: 38 },
        { radio_id: 4, mode: "Virtual Lan AP" },
        { radio_id: 5, mode: "Not Exist" },
      ],
    });
    expect(out).toBeUndefined();
    const live = parseFortiapRadioUtilization({ radio: [{ radio_id: 1, mode: "AP", oper_chan: 0, channel_utilization_percent: 0 }, { radio_id: 2, mode: "AP", oper_chan: 36, channel_utilization: true, channel_utilization_percent: 17 }] });
    expect(live?.map((r) => [r.radioIndex, r.channelUtilPct])).toEqual([[2, 17]]);
  });

  it("is undefined when the row has no radio array", () => {
    expect(parseFortiapRadioUtilization({ name: "AP" })).toBeUndefined();
  });

  it("rides the telemetry snapshot the controller cache stores", () => {
    const snap = parseFortiapTelemetrySnapshot({ cpu_usage: 4, radio: [{ radio_id: 2, oper_chan: 149, channel_utilization_percent: 55 }] });
    expect(snap.cpuPct).toBe(4);
    expect(snap.radioUtilization).toEqual([{ radioIndex: 2, band: "5GHz", channel: 149, channelUtilPct: 55, clientCount: null }]);
  });
});

describe("apChannelUtilPct automation metric", () => {
  const findMany = stubbed(prisma.assetApRadioSample.findMany);
  const asset = { id: "ap1", hostname: "FAP-LOBBY", tags: [] } as never;
  const trigger = (extra: Record<string, unknown> = {}) =>
    ({ type: "asset_metric", metric: "apChannelUtilPct", operator: ">", threshold: 70, aggregation: "latest", ...extra }) as never;
  const T0 = Date.now() - 300_000;
  const row = (radioIndex: number, s: number, pct: number | null, band = "5GHz", channel = 36) =>
    ({ assetId: "ap1", timestamp: new Date(T0 + s * 1000), radioIndex, band, channel, channelUtilPct: pct });

  it("is a registered, per-radio percentage metric", () => {
    expect(ASSET_METRICS).toContain("apChannelUtilPct");
    expect(METRIC_META.apChannelUtilPct).toMatchObject({ unit: "%" });
    expect(METRIC_DIMENSIONS.apChannelUtilPct).toEqual(["radioBand"]);
  });

  it("produces one reading per radio, keyed on the radio index and named for band and channel", async () => {
    findMany.mockResolvedValue([row(2, 120, 88), row(1, 120, 20, "2.4GHz", 6), row(2, 60, 80), row(1, 60, 25, "2.4GHz", 6)]);
    const readings = await resolveAssetMetricReadings(trigger(), [asset]);
    const byKey = Object.fromEntries(readings.map((r) => [r.dimKey, r]));
    expect(Object.keys(byKey).sort()).toEqual(["1", "2"]);
    expect(byKey["2"]).toMatchObject({ value: 88, dimLabel: "Radio 2 (5 GHz, ch 36)" });
    expect(byKey["1"]).toMatchObject({ value: 20, dimLabel: "Radio 1 (2.4 GHz, ch 6)" });
    // The series the poll-counted hold is counted off, newest first.
    expect(byKey["2"]!.series).toEqual([88, 80]);
  });

  it("narrows to one band in SQL", async () => {
    findMany.mockResolvedValue([]);
    await resolveAssetMetricReadings(trigger({ dimensionFilter: { radioBand: "2.4GHz" } }), [asset]);
    expect(findMany.mock.calls[0]![0].where).toMatchObject({ assetId: { in: ["ap1"] }, band: "2.4GHz" });
  });

  it("labels a radio with no band or channel by its index alone", () => {
    expect(apRadioDimLabel({ radioIndex: 3, band: null, channel: null })).toBe("Radio 3");
  });
});

describe("getApRadioInventory — the Wireless tab's Channel utilization column", () => {
  it("attaches each radio's newest reading, and null where none is fresh", async () => {
    stubbed(prisma.assetApRadio.findMany).mockResolvedValue([
      { radioIndex: 1, band: "2.4GHz" }, { radioIndex: 2, band: "5GHz" },
    ] as never);
    stubbed(prisma.assetApVap.findMany).mockResolvedValue([]);
    const newer = new Date(Date.now() - 60_000);
    const older = new Date(Date.now() - 120_000);
    stubbed(prisma.assetApRadioSample.findMany).mockResolvedValue([
      { radioIndex: 2, channelUtilPct: 64, timestamp: newer },
      { radioIndex: 2, channelUtilPct: 10, timestamp: older },
    ] as never);
    const radios = await getApRadioInventory("ap1");
    expect(radios.find((r) => r.radioIndex === 2)).toMatchObject({ channelUtilPct: 64, channelUtilAt: newer });
    expect(radios.find((r) => r.radioIndex === 1)).toMatchObject({ channelUtilPct: null, channelUtilAt: null });
    const where = stubbed(prisma.assetApRadioSample.findMany).mock.calls[0]![0].where;
    expect(where.assetId).toBe("ap1");
    expect(where.timestamp.gte).toBeInstanceOf(Date);
  });
});
