/**
 * tests/unit/streamFailingField.test.ts
 *
 * Business rule 118(b) — the four "failed polls in a row" asset-state fields
 * (CPU & memory, interfaces, hardware sensors, storage) and the pure helpers
 * behind them. The stamps themselves are written against a real database
 * (tests/integration/pollAttemptStamps.test.ts); what is pinned here is the
 * contract around the reading: the vocabulary, the count that freezes when
 * attempts stop, the hand-off to asset-down, the cadence it is counted in and
 * the sentence an alert reads.
 */

import { describe, it, expect } from "vitest";
import { ruleInputSchema, FIELD_META, type Trigger } from "../../src/services/notificationTypes.js";
import { ASSET_STATE_FIELDS } from "../../src/services/notificationTypes/triggers.js";
import { streamFailedPolls, resolveAssetStateReadings } from "../../src/services/notifications/readings.js";
import { triggerHandsOffWhenDeviceDown } from "../../src/services/notifications/scope.js";
import { streamForMetric } from "../../src/services/notificationCadenceService.js";
import { pollFailureText, POLL_ERROR_MAX_LEN } from "../../src/services/monitoring/pollStamps.js";
import { triggerSummary } from "../../src/utils/triggerSummary.js";
import { chartTokenForMetric, chartTokensForAlert, CHART_TOKENS, pickRepresentativeSensor, pickRepresentativeMount, pickRepresentativePort } from "../../src/services/alertChartService.js";
import { foldFailedPollsHold } from "../../src/services/notificationTypes/triggers.js";

const FIELDS = ["telemetryFailedPolls", "systemInfoFailedPolls", "sensorFailedPolls", "storageFailedPolls"] as const;
const rule = (trigger: unknown) => ({ name: "r", scope: { allAssets: true }, trigger });
const T0 = new Date(Date.UTC(2026, 10, 30, 12, 0, 0));

describe("stream-failing state fields (rule 118(b))", () => {
  it("are numeric state fields the wizard renders", () => {
    for (const f of FIELDS) {
      expect(ASSET_STATE_FIELDS).toContain(f);
      expect(FIELD_META[f]).toMatchObject({ kind: "number" });
      expect(FIELD_META[f].label).toMatch(/failed polls in a row/);
    }
  });

  it("the retired minutes fields no longer validate", () => {
    for (const field of ["telemetryFailingMinutes", "systemInfoFailingMinutes"]) {
      expect(ruleInputSchema.safeParse(rule({ type: "asset_state", field, operator: ">=", value: 60 })).success).toBe(false);
    }
  });

  it("accept an ordered comparison, alone and beside monitor status", () => {
    const single = { type: "asset_state", field: "sensorFailedPolls", operator: ">=", value: 3 };
    expect(ruleInputSchema.safeParse(rule(single)).success).toBe(true);
    const composite = {
      type: "composite", kind: "asset", op: "or",
      children: FIELDS.map((field) => ({ type: "asset_state", field, operator: ">=", value: 3 })),
    };
    expect(ruleInputSchema.safeParse(rule(composite)).success).toBe(true);
  });

  it("count holds in the cadence of the pass that collects them", () => {
    expect(streamForMetric("telemetryFailedPolls")).toBe("cpuMemory");
    expect(streamForMetric("systemInfoFailedPolls")).toBe("systemInfo");
    // Hardware sensors are collected in the CPU / memory pass.
    expect(streamForMetric("sensorFailedPolls")).toBe("cpuMemory");
    expect(streamForMetric("storageFailedPolls")).toBe("storage");
  });

  it("draw each stream's own chart", () => {
    expect(chartTokenForMetric("telemetryFailedPolls")).toBe("chart.cpu");
    expect(chartTokenForMetric("systemInfoFailedPolls")).toBe("chart.interfaceIn");
    expect(chartTokenForMetric("sensorFailedPolls")).toBe("chart.sensor");
    expect(chartTokenForMetric("storageFailedPolls")).toBe("chart.storage");
  });

  it("hand off to asset-down: a dark device is the outage, not a poll failure", () => {
    for (const field of FIELDS) {
      const t = { type: "asset_state", field, operator: ">=", value: 3 } as Trigger;
      expect(triggerHandsOffWhenDeviceDown(t)).toBe(true);
    }
  });

  it("read the stated sentence", () => {
    const trigger = { type: "asset_state", field: "telemetryFailedPolls", operator: ">=", value: 3 };
    expect(triggerSummary({ trigger, value: 4 })).toBe("CPU & memory polls have failed 4 times in a row");
    expect(triggerSummary({ trigger: { ...trigger, field: "systemInfoFailedPolls" }, value: 1 }))
      .toBe("Interface polls have failed once in a row");
    expect(triggerSummary({ trigger: { ...trigger, field: "sensorFailedPolls" }, value: 3 }))
      .toBe("Hardware sensor polls have failed 3 times in a row");
    expect(triggerSummary({ trigger: { ...trigger, field: "storageFailedPolls" }, value: 0 }))
      .toBe("Storage polls are succeeding");
  });
});

describe("streamFailedPolls", () => {
  it("has no reading for a stream never attempted", () => {
    expect(streamFailedPolls(null, 0)).toBeNull();
    expect(streamFailedPolls(null, 5)).toBeNull();
  });

  it("reads 0 while the stream is healthy, and the count while it fails", () => {
    expect(streamFailedPolls(T0, 0)).toBe(0);
    expect(streamFailedPolls(T0, 7)).toBe(7);
  });
});

describe("resolveAssetStateReadings — the four failed-polls fields", () => {
  const asset = (over: Record<string, unknown>) => ({ id: "a1", hostname: "gw1", tags: [], ...over }) as never;

  it("reads each stream's own counter, timed by its own attempt stamp", async () => {
    const row = asset({
      lastTelemetryAttemptAt: T0, telemetryFailedPolls: 1,
      lastSystemInfoAttemptAt: T0, systemInfoFailedPolls: 2,
      lastSensorAttemptAt: T0, sensorFailedPolls: 3,
      lastStorageAttemptAt: T0, storageFailedPolls: 4,
    });
    const expected = { telemetryFailedPolls: 1, systemInfoFailedPolls: 2, sensorFailedPolls: 3, storageFailedPolls: 4 };
    for (const field of FIELDS) {
      const out = await resolveAssetStateReadings({ type: "asset_state", field, operator: ">=", value: 1 } as never, [row]);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ assetId: "a1", value: expected[field], readingAt: T0 });
    }
  });

  it("gives no reading for a stream never attempted — a fleet-wide rule cannot fire on it", async () => {
    const out = await resolveAssetStateReadings(
      { type: "asset_state", field: "storageFailedPolls", operator: ">=", value: 0 } as never,
      [asset({ lastStorageAttemptAt: null, storageFailedPolls: 0 })],
    );
    expect(out).toEqual([]);
  });
});

describe("pollFailureText", () => {
  it("keeps the collector's message, trimmed", () => {
    expect(pollFailureText("  connection refused (ECONNREFUSED) ", "x")).toBe("connection refused (ECONNREFUSED)");
  });

  it("falls back when the collector said nothing", () => {
    expect(pollFailureText(undefined, "The device returned no CPU / memory data")).toBe("The device returned no CPU / memory data");
    expect(pollFailureText("   ", "fallback")).toBe("fallback");
  });

  it("caps a long message so a thrown body cannot land in the column whole", () => {
    const out = pollFailureText("x".repeat(5000), "f");
    expect(out.length).toBe(POLL_ERROR_MAX_LEN);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("foldFailedPollsHold (rule 118(b)): the count is the hold", () => {
  it("folds a hold stacked on a failed-polls condition into its count and clears the hold", () => {
    const out = foldFailedPollsHold({ type: "asset_state", field: "telemetryFailedPolls", operator: ">=", value: 50, forPolls: 5, forDurationSec: 600 } as never) as Record<string, unknown>;
    expect(out).toMatchObject({ field: "telemetryFailedPolls", operator: ">=", value: 5, forDurationSec: 0 });
    expect(out.forPolls).toBeUndefined();
  });

  it("stamps every failed-polls leaf of a tree and leaves other leaves alone", () => {
    const out = foldFailedPollsHold({
      type: "composite", kind: "asset", op: "and", forPolls: 4, forDurationSec: 480,
      children: [
        { type: "asset_state", field: "storageFailedPolls", operator: ">=", value: 1 },
        { type: "asset_state", field: "monitorStatus", operator: "==", value: "up" },
      ],
    } as never) as Record<string, any>;
    expect(out.children[0]).toMatchObject({ value: 4, operator: ">=" });
    expect(out.children[1]).toMatchObject({ field: "monitorStatus", value: "up" });
    expect(out.forPolls).toBeUndefined();
  });

  it("passes through a trigger with no hold or no failed-polls condition", () => {
    const noHold = { type: "asset_state", field: "sensorFailedPolls", operator: ">=", value: 3 };
    expect(foldFailedPollsHold(noHold as never)).toBe(noHold);
    const other = { type: "asset_metric", metric: "cpuPct", operator: ">", threshold: 90, forPolls: 3 };
    expect(foldFailedPollsHold(other as never)).toBe(other);
  });

  it("is applied on save, so an API author lands on the same shape", () => {
    const parsed = ruleInputSchema.parse(rule({ type: "asset_state", field: "telemetryFailedPolls", operator: ">=", value: 1, forPolls: 6, forDurationSec: 720 }));
    expect(parsed.trigger).toMatchObject({ value: 6, forDurationSec: 0 });
    expect((parsed.trigger as { forPolls?: number }).forPolls).toBeUndefined();
  });

  it("marks all four fields hold-counted for the builder", () => {
    for (const f of FIELDS) expect(FIELD_META[f]).toMatchObject({ holdCounted: true });
  });
});

describe("failed-polls alert charts (rule 118(b)): the stream's own chart beside response time", () => {
  const ALL = new Set(CHART_TOKENS);
  const has = { port: true, sensor: true, mount: true, ratePort: true };
  it("CPU & memory: CPU, memory and response time - no loss, no sensor", () => {
    expect([...chartTokensForAlert(ALL, "telemetryFailedPolls", has)].sort())
      .toEqual(["chart.cpu", "chart.memory", "chart.responseTime"]);
  });
  it("sensors / storage / interfaces: their own chart and response time", () => {
    expect([...chartTokensForAlert(ALL, "sensorFailedPolls", has)].sort()).toEqual(["chart.responseTime", "chart.sensor"]);
    expect([...chartTokensForAlert(ALL, "storageFailedPolls", has)].sort()).toEqual(["chart.responseTime", "chart.storage"]);
    expect([...chartTokensForAlert(ALL, "systemInfoFailedPolls", has)].sort()).toEqual(["chart.interfaceIn", "chart.interfaceOut", "chart.responseTime"]);
  });
  it("with nothing to draw for the stream, response time stands alone", () => {
    const none = { port: false, sensor: false, mount: false, ratePort: false };
    expect([...chartTokensForAlert(ALL, "storageFailedPolls", none)]).toEqual(["chart.responseTime"]);
  });
  it("the trigger alias leads with the stream's chart", () => {
    expect(chartTokenForMetric("sensorFailedPolls")).toBe("chart.sensor");
    expect(chartTokenForMetric("storageFailedPolls")).toBe("chart.storage");
    expect(chartTokenForMetric("systemInfoFailedPolls")).toBe("chart.interfaceIn");
    expect([...chartTokensForAlert(new Set(["chart.trigger", "chart.responseTime"] as const), "telemetryFailedPolls", has)].sort())
      .toEqual(["chart.cpu", "chart.responseTime"]);
  });
});

describe("the representative a failed-polls chart draws", () => {
  it("sensors: the hottest temperature at its newest reading, else any sensor", () => {
    expect(pickRepresentativeSensor([
      { sensorName: "CPU", sensorClass: "temperature", value: 60 },
      { sensorName: "PSU", sensorClass: "temperature", value: 45 },
      { sensorName: "Fan1", sensorClass: "fan", value: 9000 },
      { sensorName: "CPU", sensorClass: "temperature", value: 99 }, // older row
    ])).toBe("CPU");
    expect(pickRepresentativeSensor([{ sensorName: "Fan1", sensorClass: "fan", value: 9000 }])).toBe("Fan1");
    expect(pickRepresentativeSensor([])).toBeNull();
  });
  it("storage: the fullest mount, pinned first; a dark stream falls back to the first pin", () => {
    const rows = [
      { mountPath: "/", usedBytes: 50n, totalBytes: 100n },
      { mountPath: "/var", usedBytes: 90n, totalBytes: 100n },
    ];
    expect(pickRepresentativeMount(rows, [])).toBe("/var");
    expect(pickRepresentativeMount(rows, ["/"])).toBe("/");
    expect(pickRepresentativeMount([], ["/data"])).toBe("/data");
  });
  it("interfaces: the busiest port by in + out rate over its last two samples", () => {
    const t = (s: number) => new Date(Date.UTC(2026, 10, 30, 12, 0, s));
    expect(pickRepresentativePort([
      { ifName: "port1", timestamp: t(60), inOctets: 2000n, outOctets: 0n },
      { ifName: "wan1", timestamp: t(60), inOctets: 900000n, outOctets: 0n },
      { ifName: "port1", timestamp: t(0), inOctets: 1000n, outOctets: 0n },
      { ifName: "wan1", timestamp: t(0), inOctets: 0n, outOctets: 0n },
    ], [])).toBe("wan1");
    expect(pickRepresentativePort([], ["port9"])).toBe("port9");
  });
});
