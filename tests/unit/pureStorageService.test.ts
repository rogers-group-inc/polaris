import { describe, it, expect } from "vitest";
import { generateKeyPairSync, createVerify } from "node:crypto";
import {
  pureTransport,
  pickRestVersion,
  buildPure1Jwt,
  pure1QuotedList,
  productFromOs,
  parsePureComponents,
  parsePureControllers,
  countPureAlerts,
  parsePurePerf,
  parsePureNics,
  pureManagementIp,
  parsePure1Catalogue,
  latestPure1Values,
  passesArrayFilter,
  pureArrayKey,
  pureArraySensors,
  buildPureHost,
  pureInterfaceRows,
  isProxyReadPath,
  PureCloudUnavailable,
  type PureArray,
} from "../../src/services/pureStorageService.js";
import { isHardwareSensorClass } from "../../src/utils/hardwareSensors.js";

function array(over: Partial<PureArray> = {}): PureArray {
  return {
    id: "a1", name: "FA-Prod-01", product: "FlashArray", os: "Purity//FA", version: "6.7.2", model: "FA-X70R4",
    serial: null, fqdn: null, mgmtIp: "10.1.1.10", capacityBytes: 1000, usedBytes: 250, dataReduction: 5.1,
    perf: { readIops: 100, writeIops: 50, readLatencyUs: 300, writeLatencyUs: 400, readBytesPerSec: 1e6, writeBytesPerSec: 2e6 },
    components: [], controllers: [], drives: [], blades: [], alerts: { critical: 0, warning: 0 }, nics: [], asOf: null,
    ...over,
  };
}

describe("Pure Storage transports", () => {
  it("defaults to the array's own REST API", () => {
    expect(pureTransport({})).toBe("direct");
    expect(pureTransport({ transport: "pure1" })).toBe("pure1");
  });

  it("picks the newest REST 2.x version and tells FlashArray from FlashBlade", () => {
    expect(pickRestVersion({ version: ["1.19", "2.4", "2.21", "2.9"] })).toEqual({ version: "2.21", flavor: "fa" });
    expect(pickRestVersion({ versions: ["1.12", "2.0", "2.13"] })).toEqual({ version: "2.13", flavor: "fb" });
    expect(pickRestVersion({ version: ["1.19"] })).toBeNull();
    expect(pickRestVersion(null)).toBeNull();
  });

  it("signs an RS256 JWT whose issuer is the application ID", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const jwt = buildPure1Jwt("pure1:apikey:abc", pem, undefined, 1_700_000_000);
    const [head, payload, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({ iss: "pure1:apikey:abc", iat: 1_700_000_000, exp: 1_700_003_600 });
    const v = createVerify("RSA-SHA256");
    v.update(`${head}.${payload}`);
    expect(v.verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
  });

  it("reads an encrypted key with its passphrase and refuses a bad key plainly", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const enc = privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "s3cret" }).toString();
    expect(buildPure1Jwt("id", enc, "s3cret", 1).split(".")).toHaveLength(3);
    expect(() => buildPure1Jwt("id", "not a key", undefined, 1)).toThrow(/private key could not be read/);
  });

  it("quotes Pure1 list parameters and strips embedded quotes", () => {
    expect(pure1QuotedList(["a", "b'c"])).toBe("'a','bc'");
  });

  it("marks a Pure1 outage as an intermediary failure, not the array's", () => {
    expect(new PureCloudUnavailable(503, "x").intermediary).toBe(true);
  });
});

describe("Pure Storage parsers", () => {
  it("names the product from the OS string", () => {
    expect(productFromOs("Purity//FB")).toBe("FlashBlade");
    expect(productFromOs("Purity//FA")).toBe("FlashArray");
    expect(productFromOs(null)).toBe("FlashArray");
  });

  it("normalizes Pure1's long hardware types and converts speeds to bits", () => {
    const comps = parsePureComponents([
      { name: "CT0.FAN1", type: "fan", status: "ok" },
      { name: "CH0.PWR0", type: "power_supply", status: "failed" },
      { name: "CT0.ETH0", type: "eth_port", status: "ok", speed: 1_250_000_000 },
      { name: "nameless" },
    ], "bytes");
    expect(comps.map((c) => c.type)).toEqual(["fan", "pwr", "eth"]);
    expect(comps[2].speedBps).toBe(10_000_000_000);
  });

  it("keeps only array controllers", () => {
    expect(parsePureControllers([
      { name: "CT0", type: "array_controller", mode: "primary", status: "ready" },
      { name: "SH9.SC0", type: "shelf_controller" },
      { name: "CT1", mode: "secondary" },
    ]).map((c) => c.name)).toEqual(["CT0", "CT1"]);
  });

  it("counts open alerts by severity", () => {
    expect(countPureAlerts([
      { state: "open", severity: "critical" }, { state: "closed", severity: "critical" },
      { severity: "warning" }, { state: "open", severity: "info" },
    ])).toEqual({ critical: 1, warning: 1 });
  });

  it("reads performance", () => {
    expect(parsePurePerf({ reads_per_sec: 10, writes_per_sec: 20, usec_per_read_op: 300, usec_per_write_op: 400, read_bytes_per_sec: 5, write_bytes_per_sec: 6 }))
      .toEqual({ readIops: 10, writeIops: 20, readLatencyUs: 300, writeLatencyUs: 400, readBytesPerSec: 5, writeBytesPerSec: 6 });
    expect(parsePurePerf(null)).toBeNull();
  });

  it("reads network interfaces in each product's shape and finds the management address", () => {
    const fa = parsePureNics([
      { name: "ct0.eth0", enabled: true, services: ["management"], eth: { address: "10.1.1.11", mac_address: "aa:bb:cc:00:00:01" }, speed: 10 },
      { name: "ct0.fc0", interface_type: "fc" },
    ], "gbits");
    expect(fa).toHaveLength(1);
    expect(fa[0]).toMatchObject({ address: "10.1.1.11", mac: "AA:BB:CC:00:00:01", speedBps: 10e9 });
    expect(pureManagementIp(fa)).toBe("10.1.1.11");
    const p1 = parsePureNics([{ name: "vir0", address: "10.1.1.10", hwaddr: "aa:bb:cc:00:00:02", services: ["management"], enabled: false }], "bits");
    expect(pureManagementIp(p1)).toBeNull();
  });

  it("keeps the finest resolution each Pure1 metric is available at", () => {
    const cat = parsePure1Catalogue([
      { name: "array_read_iops", availabilities: [{ resolution: 300000 }, { resolution: 30000 }] },
      { name: "array_total_load" },
    ]);
    expect(cat.get("array_read_iops")).toBe(30000);
    expect(cat.get("array_total_load")).toBe(300000);
  });

  it("takes the newest point of each Pure1 series", () => {
    const v = latestPure1Values([
      { name: "array_read_iops", resources: [{ id: "a1" }], data: [[2, 20], [1, 10], [3, null]] },
      { name: "array_write_iops", resources: [{ id: "a2" }], data: [] },
    ]);
    expect(v.get("array_read_iops")!.get("a1")).toBe(20);
    expect(v.has("array_write_iops")).toBe(false);
  });

  it("filters arrays by name, include winning", () => {
    expect(passesArrayFilter("fa-prod-1", [], [])).toBe(true);
    expect(passesArrayFilter("fa-prod-1", ["fa-prod-*"], ["*"])).toBe(true);
    expect(passesArrayFilter("fa-lab-1", ["fa-prod-*"], [])).toBe(false);
    expect(passesArrayFilter("fa-lab-1", [], ["*lab*"])).toBe(false);
  });
});

describe("Pure Storage hosts", () => {
  it("keys an array by its name, the same on both transports", () => {
    expect(pureArrayKey("  FA-Prod-01 ")).toBe("fa-prod-01");
  });

  it("emits only hardware-sensor classes and flags bad components", () => {
    const rows = pureArraySensors(array({
      controllers: [{ name: "CT0", mode: "primary", status: "ready", model: null, version: null }, { name: "CT1", mode: "offline", status: null, model: null, version: null }],
      components: [
        { name: "CH0.FAN0", type: "fan", status: "ok", temperatureC: null, serial: null, model: null, speedBps: null },
        { name: "CH0.PWR1", type: "pwr", status: "failed", temperatureC: null, serial: null, model: null, speedBps: null },
        { name: "CT0.TMP0", type: "tmp", status: "ok", temperatureC: 41, serial: null, model: null, speedBps: null },
        { name: "CH0.BAY1", type: "bay", status: "ok", temperatureC: null, serial: null, model: null, speedBps: null },
      ],
      drives: [{ name: "BAY1", status: "healthy" }, { name: "BAY2", status: "failed" }],
      alerts: { critical: 1, warning: 0 },
    }), Date.now());
    for (const r of rows) expect(isHardwareSensorClass(r.sensorClass)).toBe(true);
    const byName = new Map(rows.map((r) => [r.name, r]));
    expect(byName.get("Controller CT1 (offline)")!.alarmStatus).toBe("alarm");
    expect(byName.get("Controller CT0 (primary)")!.alarmStatus).toBe("ok");
    expect(byName.get("CH0.PWR1")).toMatchObject({ sensorClass: "power", alarmStatus: "alarm" });
    expect(byName.get("CT0.TMP0")).toMatchObject({ sensorClass: "temperature", value: 41, unit: "°C" });
    expect(byName.has("CH0.BAY1")).toBe(false);
    expect(byName.get("Failed or missing drives")).toMatchObject({ value: 1, alarmStatus: "alarm" });
    expect(byName.get("Open critical alerts")!.alarmStatus).toBe("alarm");
    expect(byName.get("Read latency")).toMatchObject({ value: 300, unit: "µs" });
  });

  it("reads an array offline when Pure1 has had no data from it for an hour", () => {
    const now = 10 * 3600_000;
    const fresh = buildPureHost(array({ asOf: now - 5 * 60_000 }), now);
    expect(fresh.online).toBeNull();
    const stale = buildPureHost(array({ asOf: now - 2 * 3600_000 }), now);
    expect(stale.online).toBe(false);
    expect(stale.offlineReason).toMatch(/120 minutes/);
    expect(stale.key).toBe("fa-prod-01");
    expect(stale.pools).toEqual([{ name: "Array capacity", kind: "array", totalBytes: 1000, usedBytes: 250, health: null }]);
  });

  it("takes a port's state from its hardware row when one matches", () => {
    const rows = pureInterfaceRows(array({
      nics: [
        { name: "CT0.ETH0", enabled: true, address: "10.1.1.11", mac: null, services: [], speedBps: null },
        { name: "ct1.eth0", enabled: true, address: null, mac: null, services: [], speedBps: 25e9 },
      ],
      components: [{ name: "ct0.eth0", type: "eth", status: "failed", temperatureC: null, serial: null, model: null, speedBps: 10e9 }],
    }));
    expect(rows[0]).toMatchObject({ operUp: false, speedMbps: 10_000 });
    expect(rows[1]).toMatchObject({ operUp: true, speedMbps: 25_000 });
  });
});

describe("Pure Storage Query API allow-list", () => {
  it("allows read resources only", () => {
    expect(isProxyReadPath("/arrays")).toBe(true);
    expect(isProxyReadPath("/alerts?filter=state='open'")).toBe(true);
    expect(isProxyReadPath("/metrics/history")).toBe(true);
    expect(isProxyReadPath("/admins")).toBe(false);
    expect(isProxyReadPath("/api-clients")).toBe(false);
    expect(isProxyReadPath("/arrays/../admins")).toBe(false);
  });
});
