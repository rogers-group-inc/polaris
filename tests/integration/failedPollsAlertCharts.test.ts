/**
 * tests/integration/failedPollsAlertCharts.test.ts
 *
 * Business rule 118(b) — a "failed polls in a row" alert email draws the chart
 * of the stream that stopped answering beside response time. The alert names
 * no sensor, mount or port, so buildAlertCharts picks one
 * (representativeStreamDimension) from the samples the device last reported.
 * Pinned against a real database because the pick is a query.
 */

import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { buildAlertCharts, representativeStreamDimension, CHART_TOKENS } from "../../src/services/alertChartService.js";

const d = dbDescribe;
const HOSTNAME = "failed-polls-alert-charts-test";
let assetId = "";

async function wipe(): Promise<void> {
  const old = await prisma.asset.findMany({ where: { hostname: HOSTNAME }, select: { id: true } });
  const ids = old.map((a) => a.id);
  if (!ids.length) return;
  await prisma.assetStorageSample.deleteMany({ where: { assetId: { in: ids } } });
  await prisma.assetHardwareSensorSample.deleteMany({ where: { assetId: { in: ids } } });
  await prisma.assetInterfaceSample.deleteMany({ where: { assetId: { in: ids } } });
  await prisma.assetTelemetrySample.deleteMany({ where: { assetId: { in: ids } } });
  await prisma.asset.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(async () => { if (dbReachable) await prisma.$connect(); });
afterAll(async () => {
  if (!dbReachable) return;
  try { await wipe(); await prisma.$disconnect(); } catch { /* noop */ }
});
beforeEach(async () => {
  if (!dbReachable) return;
  await wipe();
  const a = await prisma.asset.create({
    data: { hostname: HOSTNAME, assetType: "server", status: "active", ipAddress: "10.97.3.4", monitored: true, monitoredStorage: [] } as never,
  });
  assetId = a.id;
});

const ago = (min: number) => new Date(Date.now() - min * 60_000);

d("failed-polls alert charts (rule 118(b))", () => {
  it("picks the hottest temperature sensor and the fullest mount from the last day", async () => {
    await prisma.assetHardwareSensorSample.createMany({ data: [
      { assetId, timestamp: ago(5), sensorName: "CPU", sensorClass: "temperature", value: 71, unit: "C" },
      { assetId, timestamp: ago(5), sensorName: "Inlet", sensorClass: "temperature", value: 24, unit: "C" },
    ] as never });
    await prisma.assetStorageSample.createMany({ data: [
      { assetId, timestamp: ago(5), mountPath: "/", totalBytes: 100n, usedBytes: 20n },
      { assetId, timestamp: ago(5), mountPath: "/var", totalBytes: 100n, usedBytes: 95n },
    ] as never });
    expect(await representativeStreamDimension(assetId, "sensorFailedPolls")).toBe("CPU");
    expect(await representativeStreamDimension(assetId, "storageFailedPolls")).toBe("/var");
  });

  it("a CPU & memory alert draws CPU, memory and response time, and leads with CPU", async () => {
    const charts = await buildAlertCharts(assetId, CHART_TOKENS, { metric: "telemetryFailedPolls" });
    const drawn = [...charts.keys()].sort();
    expect(drawn).toEqual(["chart.cpu", "chart.memory", "chart.responseTime", "chart.trigger"]);
    expect(charts.get("chart.trigger")?.cid).toBe(charts.get("chart.cpu")?.cid);
  });

  it("a storage alert draws the picked mount beside response time", async () => {
    await prisma.assetStorageSample.createMany({ data: [
      { assetId, timestamp: ago(5), mountPath: "/data", totalBytes: 1000n, usedBytes: 800n },
    ] as never });
    const charts = await buildAlertCharts(assetId, CHART_TOKENS, { metric: "storageFailedPolls" });
    expect(charts.has("chart.responseTime")).toBe(true);
    expect(charts.has("chart.storage")).toBe(true);
    expect(charts.has("chart.cpu")).toBe(false);
    expect(charts.get("chart.storage")!.summary).toContain("/data");
  });
});
