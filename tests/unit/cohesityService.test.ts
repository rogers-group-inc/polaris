import { describe, it, expect } from "vitest";
import {
  cohesityEnumWord,
  parseCohesityCluster,
  parseCohesityNodes,
  countCohesityAlerts,
  parseCohesityLastRunStats,
  parseCohesityDisks,
  parseCohesitySpeedMbps,
  parseCohesityInterfaces,
  parseCohesityStorageDomains,
  cohesityClusterSensors,
  cohesityNodeSensors,
  buildCohesityHosts,
  isProxyReadPath,
} from "../../src/services/cohesityService.js";
import { isHardwareSensorClass } from "../../src/utils/hardwareSensors.js";

const CLUSTER = {
  id: 1234,
  name: "cohesity-dc1",
  clusterSoftwareVersion: "7.1.2_u3",
  clusterType: "kPhysical",
  nodeCount: 3,
  stats: {
    dataReductionRatio: 4.2,
    usagePerfStats: {
      physicalCapacityBytes: 1000,
      totalPhysicalUsageBytes: 400,
      readIos: 50, writeIos: 70, numBytesRead: 5000, numBytesWritten: 7000,
      readLatencyMsecs: 1.5, writeLatencyMsecs: 2.5,
    },
  },
};

const NODES = [
  {
    id: 11, ip: "10.0.0.11", hostName: "node-a", cohesityNodeSerial: "SN-A", productModel: "C4600",
    nodeSoftwareVersion: "7.1.2", diskCount: 12, offlineDiskCount: 1, inMaintenanceMode: false,
    chassisInfo: { chassisSerial: "CH-1", chassisName: "chassis-1" }, slotNumber: 2,
    nodeHardwareInfo: { memorySizeBytes: 256 },
    stats: { usagePerfStats: { physicalCapacityBytes: 300, totalPhysicalUsageBytes: 120 } },
  },
  { id: 12, ip: "10.0.0.12", chassisInfo: { chassisSerial: "CH-1" }, removalState: "kMarkedForRemoval" },
  { ip: "10.0.0.99" }, // no id: skipped
];

describe("Cohesity parsers", () => {
  it("drops the k prefix from enum words only", () => {
    expect(cohesityEnumWord("kPhysical")).toBe("Physical");
    expect(cohesityEnumWord("kilo")).toBe("kilo");
    expect(cohesityEnumWord("")).toBeNull();
  });

  it("reads the cluster's identity, capacity and 30-second I/O", () => {
    const c = parseCohesityCluster(CLUSTER);
    expect(c).toMatchObject({ id: "1234", name: "cohesity-dc1", version: "7.1.2_u3", clusterType: "Physical", nodeCount: 3, capacityBytes: 1000, usedBytes: 400, dataReductionRatio: 4.2 });
    expect(c.perf).toEqual({ readOps: 50, writeOps: 70, readBytes: 5000, writtenBytes: 7000, readLatencyMs: 1.5, writeLatencyMs: 2.5 });
    expect(parseCohesityCluster(null).name).toBeNull();
  });

  it("reads nodes, falling back to the chassis serial and skipping id-less rows", () => {
    const nodes = parseCohesityNodes(NODES);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toMatchObject({ id: "11", serial: "SN-A", model: "C4600", capacityBytes: 300, usedBytes: 120, offlineDiskCount: 1, chassisName: "chassis-1", slot: 2, markedForRemoval: false });
    expect(nodes[1]).toMatchObject({ id: "12", serial: "CH-1", markedForRemoval: true });
  });

  it("counts only open alerts, by severity", () => {
    expect(countCohesityAlerts([
      { severity: "kCritical", alertState: "kAlertOpen" },
      { severity: "kCritical", alertState: "kAlertResolved" },
      { severity: "kWarning" },
      { severity: "kInfo", alertState: "kAlertOpen" },
    ])).toEqual({ critical: 1, warning: 1, info: 1 });
    expect(countCohesityAlerts(undefined)).toEqual({ critical: 0, warning: 0, info: 0 });
  });

  it("reads the last-run summary", () => {
    expect(parseCohesityLastRunStats({ numRunsFailed: 2, numRunsFailedSla: 1, numRunsMetSla: 40 })).toEqual({ failed: 2, slaMissed: 1, metSla: 40 });
  });

  it("reads local disks from either shape", () => {
    const disks = parseCohesityDisks({ disksList: [{ nodeId: 11, location: "slot 3", serialNumber: "D1", status: "Online", ssdUsedPercentage: 12, ssdUsageLevel: "Normal" }, { id: 9 }] });
    expect(disks).toHaveLength(2);
    expect(disks[0]).toMatchObject({ nodeId: "11", name: "slot 3", status: "Online", ssdUsedPct: 12 });
    expect(disks[1].name).toBe("disk 9");
    expect(parseCohesityDisks([{ location: "x" }])).toHaveLength(1);
  });

  it("turns link speeds into Mbps", () => {
    expect(parseCohesitySpeedMbps("10Gb/s")).toBe(10_000);
    expect(parseCohesitySpeedMbps("25000Mbps")).toBe(25_000);
    expect(parseCohesitySpeedMbps(1000)).toBe(1000);
    expect(parseCohesitySpeedMbps("unknown")).toBeNull();
    expect(parseCohesitySpeedMbps(0)).toBeNull();
  });

  it("reads interfaces grouped by node, nested or flat", () => {
    const nested = parseCohesityInterfaces([{ nodeId: 11, interfaces: [{ name: "bond0", isUp: true, speed: "10G", macAddress: "aa:bb:cc:dd:ee:ff", stats: { rxBytes: 5, txBytes: 6, rxErrors: 0 } }] }]);
    expect(nested).toEqual([{ nodeId: "11", rows: [expect.objectContaining({ name: "bond0", operUp: true, speedMbps: 10_000, macAddress: "AA:BB:CC:DD:EE:FF", rxBytes: 5, txBytes: 6, rxErrors: 0 })] }]);
    const flat = parseCohesityInterfaces({ nodeNetworkInterfaces: [{ nodeId: 12, name: "eth0", isConnected: false }, { name: "orphan" }] });
    expect(flat).toEqual([{ nodeId: "12", rows: [expect.objectContaining({ name: "eth0", operUp: false })] }]);
  });

  it("reads storage domains that report a capacity", () => {
    const pools = parseCohesityStorageDomains([
      { name: "DefaultStorageDomain", stats: { usagePerfStats: { physicalCapacityBytes: 900, totalPhysicalUsageBytes: 300 } } },
      { name: "empty" },
    ]);
    expect(pools).toEqual([{ name: "Storage domain DefaultStorageDomain", kind: "storage-domain", totalBytes: 900, usedBytes: 300, health: null }]);
  });
});

describe("Cohesity sensors and hosts", () => {
  const info = parseCohesityCluster(CLUSTER);
  const nodes = parseCohesityNodes(NODES);

  it("raises an alarm for open critical alerts and failed protection runs", () => {
    const rows = cohesityClusterSensors(info, { critical: 2, warning: 1, info: 0 }, { failed: 1, slaMissed: 0, metSla: 5 });
    const byName = new Map(rows.map((r) => [r.name, r]));
    expect(byName.get("Open critical alerts")).toMatchObject({ value: 2, alarmStatus: "alarm" });
    expect(byName.get("Failed protection runs (24 h)")).toMatchObject({ value: 1, alarmStatus: "alarm" });
    expect(byName.get("Protection runs missing SLA (24 h)")).toMatchObject({ value: 0, alarmStatus: "ok" });
    expect(byName.get("Read latency")).toMatchObject({ value: 1.5, unit: "ms" });
  });

  it("emits only hardware-sensor classes automations can filter on", () => {
    const rows = [
      ...cohesityClusterSensors(info, { critical: 0, warning: 0, info: 0 }, { failed: 0, slaMissed: 0, metSla: 0 }),
      ...cohesityNodeSensors(nodes[0], parseCohesityDisks([{ nodeId: 11, location: "s1", status: "Online" }])),
    ];
    for (const r of rows) expect(isHardwareSensorClass(r.sensorClass)).toBe(true);
  });

  it("flags offline and failing disks and worn SSDs on a node", () => {
    const disks = parseCohesityDisks([
      { nodeId: 11, location: "s1", status: "Online" },
      { nodeId: 11, location: "s2", status: "Offline" },
      { nodeId: 11, location: "s3", status: "Online", ssdUsedPercentage: 95, ssdUsageLevel: "Critical" },
      { nodeId: 11, location: "s4", status: "New" },
    ]);
    const rows = cohesityNodeSensors(nodes[0], disks);
    const byName = new Map(rows.map((r) => [r.name, r]));
    expect(byName.get("Offline disks")).toMatchObject({ value: 1, alarmStatus: "alarm" });
    expect(byName.get("Disk s1")!.alarmStatus).toBe("ok");
    expect(byName.get("Disk s2 (Offline)")!.alarmStatus).toBe("alarm");
    expect(byName.get("Disk s3")).toMatchObject({ value: 95, unit: "% worn", alarmStatus: "alarm" });
    expect(byName.get("Disk s4 (New)")!.alarmStatus).toBe("ok");
  });

  it("builds the cluster host plus one host per node", () => {
    const hosts = buildCohesityHosts({
      info, nodes, alerts: { critical: 0, warning: 0, info: 0 }, disks: [],
      slow: { at: 0, domains: parseCohesityStorageDomains([{ name: "sd1", stats: { usagePerfStats: { physicalCapacityBytes: 10, totalPhysicalUsageBytes: 1 } } }]), protection: null },
    }, "cohesity-vip.example");
    expect(hosts.map((h) => h.key)).toEqual(["cluster", "11", "12"]);
    expect(hosts[0]).toMatchObject({ hostname: "cohesity-dc1", manufacturer: "Cohesity", ip: "cohesity-vip.example" });
    expect(hosts[0].pools.map((p) => p.name)).toEqual(["Cluster", "Storage domain sd1"]);
    expect(hosts[1]).toMatchObject({ ip: "10.0.0.11", serial: "SN-A" });
  });
});

describe("Cohesity Query API allow-list", () => {
  it("allows the read paths and nothing that writes or reaches outside", () => {
    expect(isProxyReadPath("/irisservices/api/v1/public/cluster?fetchStats=true")).toBe(true);
    expect(isProxyReadPath("/irisservices/api/v1/public/nodes/11")).toBe(true);
    expect(isProxyReadPath("/v2/disks/local")).toBe(true);
    expect(isProxyReadPath("/irisservices/api/v1/public/users")).toBe(false);
    expect(isProxyReadPath("/irisservices/api/v1/public/accessTokens")).toBe(false);
    expect(isProxyReadPath("/irisservices/api/v1/public/cluster/../users")).toBe(false);
    expect(isProxyReadPath("https://evil.example/irisservices/api/v1/public/cluster")).toBe(false);
  });
});
