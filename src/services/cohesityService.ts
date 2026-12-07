/**
 * src/services/cohesityService.ts
 *
 * Cohesity integration — one Cohesity DataPlatform cluster, read through the
 * cluster's REST API (`/irisservices/api/v1/public` and `/v2`) with an API key
 * (header `apiKey`) or a local / AD account's 24-hour access token. The first
 * STORAGE platform on the workload sync (services/discovery/workloadSync.ts):
 * it produces hosts only, typed `storage` —
 *
 *   key "cluster"  the cluster itself: its VIP (the integration's host), its
 *                  capacity and storage domains (the storage stream), its
 *                  30-second I/O figures, its open alerts and its last day of
 *                  protection runs (hardware-sensor rows).
 *   key <node id>  each node: its own address, serial and model, its capacity,
 *                  its disks' health and its network ports.
 *
 * Read-only: Polaris only issues GETs (the access-token POST aside), and the
 * documented account is a Viewer. One snapshot per monitor tick answers for
 * the whole cluster; the protection-run summary and storage domains are re-read
 * at most every five minutes.
 *
 * Shapes are from Cohesity's generated SDKs (management-sdk-python for v1,
 * cohesity_sdk for v2). Two reads are parsed defensively because the SDK's own
 * model for them is not trustworthy: `/public/interface` (deserialized into an
 * empty model upstream) and `/public/viewBoxes` stats. A field absent there
 * yields no row, never a zero.
 */

import { request as httpsRequest } from "node:https";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { workloadHostUsageKey } from "../utils/workloadSources.js";
import type {
  WorkloadDiscoveryResult,
  WorkloadDisk,
  WorkloadHost,
  WorkloadHostUsage,
  WorkloadInterfaceReading,
  WorkloadPool,
  WorkloadSensor,
  WorkloadSnapshot,
} from "./discovery/workloadSync.js";

export interface CohesityConfig {
  /** The cluster VIP or FQDN. */
  host: string;
  port?: number;
  verifyTls?: boolean;
  /** "apiKey" (default) or "password" (username / password / domain → a 24-hour access token). */
  authMethod?: "apiKey" | "password";
  /** The API key (stored under the sealed `apiToken` config key). */
  apiToken?: string;
  username?: string;
  password?: string;
  /** "LOCAL" for a cluster account, else the AD domain. */
  domain?: string;
}

const DEFAULT_PORT = 443;
const REQUEST_TIMEOUT_MS = 20_000;
/** Protection-run summary and storage domains: re-read at most this often by the monitor tick. */
const SLOW_REFRESH_MS = 5 * 60_000;
/** An access token lives 24 h; renew well before. */
const TOKEN_TTL_MS = 20 * 60 * 60_000;
const V1 = "/irisservices/api/v1/public";

// ─── Transport ───────────────────────────────────────────────────────────────

/** A failure that is the network's or the server's, not an answer about the cluster. */
class CohesityUnreachable extends AppError {}

function translateNetworkError(err: any, host: string, port: number): AppError {
  const code = err?.code;
  const where = `${host}:${port}`;
  if (code === "ECONNREFUSED") return new CohesityUnreachable(502, `Connection refused — ${where}`);
  if (code === "ENOTFOUND") return new CohesityUnreachable(502, `Host not found — ${host}`);
  if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
    return new CohesityUnreachable(504, `Connection timed out — ${where}`);
  }
  if (
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" || code === "CERT_HAS_EXPIRED" || code === "ERR_TLS_CERT_ALTNAME_INVALID"
  ) {
    return new AppError(502, `TLS certificate error (${code}) — install a certificate your CA signed on the cluster, add that CA under Server Settings → Trusted Certificate Authorities, or disable TLS verification`);
  }
  return new CohesityUnreachable(502, err?.message || "Cohesity connection error");
}

interface RawResponse { status: number; body: string }

function send(
  config: CohesityConfig,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawResponse> {
  const host = String(config.host ?? "").trim().replace(/^\[(.*)\]$/, "$1");
  const port = config.port || DEFAULT_PORT;
  return new Promise<RawResponse>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: host,
        port,
        path,
        method,
        headers: {
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
          ...headers,
        },
        rejectUnauthorized: config.verifyTls !== false,
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("timeout", () => { try { req.destroy(); } catch { /* noop */ } reject(new CohesityUnreachable(504, `Cohesity API request timed out — ${host}:${port}`)); });
    req.on("error", (err) => reject(translateNetworkError(err, host, port)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Access tokens per cluster + account, process lifetime. */
const tokenCache = new Map<string, { token: string; at: number }>();
const tokenKey = (c: CohesityConfig) => `${c.host}:${c.port || DEFAULT_PORT}|${c.domain || "LOCAL"}\\${c.username}`;

function usesPassword(config: CohesityConfig): boolean {
  return config.authMethod === "password";
}

async function accessToken(config: CohesityConfig, fresh = false): Promise<string> {
  const key = tokenKey(config);
  const cached = tokenCache.get(key);
  if (!fresh && cached && Date.now() - cached.at < TOKEN_TTL_MS) return cached.token;
  if (!config.username || !config.password) throw new AppError(400, "Cohesity password sign-in needs a username and a password");
  const res = await send(config, "POST", `${V1}/accessTokens`, {}, JSON.stringify({
    username: config.username,
    password: config.password,
    domain: (config.domain || "LOCAL").trim() || "LOCAL",
  }));
  let parsed: any = null;
  try { parsed = JSON.parse(res.body); } catch { /* below */ }
  if (res.status < 200 || res.status >= 300 || typeof parsed?.accessToken !== "string") {
    const msg = str(parsed?.message) ?? `HTTP ${res.status}`;
    throw new AppError(502, `Cohesity refused the sign-in (${msg}) — check the username, password and domain`);
  }
  tokenCache.set(key, { token: parsed.accessToken, at: Date.now() });
  return parsed.accessToken;
}

async function authHeaders(config: CohesityConfig, fresh = false): Promise<Record<string, string>> {
  if (usesPassword(config)) return { Authorization: `Bearer ${await accessToken(config, fresh)}` };
  if (!config.apiToken) throw new AppError(400, "Cohesity integration has no API key configured");
  return { apiKey: config.apiToken };
}

/** GET a path (absolute, starting with /irisservices or /v2). A 401 on a token re-signs once. */
async function cohesityGet<T = any>(config: CohesityConfig, path: string): Promise<T> {
  let res = await send(config, "GET", path, await authHeaders(config));
  if (res.status === 401 && usesPassword(config)) {
    res = await send(config, "GET", path, await authHeaders(config, true));
  }
  if (res.status === 401 || res.status === 403) {
    throw new AppError(502, usesPassword(config)
      ? `Cohesity refused the account's token (HTTP ${res.status}) on ${path} — check its role`
      : `Cohesity rejected the API key (HTTP ${res.status}) on ${path} — check the key and its role`);
  }
  if (res.status === 429) throw new CohesityUnreachable(503, `Cohesity is rate-limiting requests (HTTP 429) on ${path}`);
  let parsed: any = null;
  try { parsed = res.body ? JSON.parse(res.body) : null; } catch { /* below */ }
  if (res.status < 200 || res.status >= 300) {
    const msg = str(parsed?.message) ?? str(parsed?.errorMsg) ?? `HTTP ${res.status}`;
    if (res.status >= 500) throw new CohesityUnreachable(502, `Cohesity ${path}: ${msg}`);
    throw new AppError(502, `Cohesity ${path}: ${msg}`);
  }
  return parsed as T;
}

/** A read the snapshot can do without: logs and yields null instead of failing the whole read. */
async function optionalGet<T = any>(config: CohesityConfig, path: string): Promise<T | null> {
  try {
    return await cohesityGet<T>(config, path);
  } catch (err: any) {
    if (err instanceof CohesityUnreachable) throw err;
    logger.debug({ path, err: err?.message }, "cohesity: optional read failed — left out of this snapshot");
    return null;
  }
}

// ─── Pure parsers (exported for tests) ───────────────────────────────────────

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** "kPhysical" → "Physical": Cohesity's enum words carry a k prefix. */
export function cohesityEnumWord(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  return /^k[A-Z]/.test(s) ? s.slice(1) : s;
}

export interface CohesityClusterInfo {
  id: string | null;
  name: string | null;
  version: string | null;
  clusterType: string | null;
  nodeCount: number | null;
  capacityBytes: number | null;
  usedBytes: number | null;
  dataReductionRatio: number | null;
  /** The cluster's own 30-second window: operations and bytes in it, and the mean latency of each. */
  perf: {
    readOps: number | null;
    writeOps: number | null;
    readBytes: number | null;
    writtenBytes: number | null;
    readLatencyMs: number | null;
    writeLatencyMs: number | null;
  };
}

export function parseCohesityCluster(raw: unknown): CohesityClusterInfo {
  const c = (raw ?? {}) as Record<string, any>;
  const u = (c.stats?.usagePerfStats ?? {}) as Record<string, any>;
  return {
    id: c.id !== undefined && c.id !== null ? String(c.id) : null,
    name: str(c.name),
    version: str(c.clusterSoftwareVersion),
    clusterType: cohesityEnumWord(c.clusterType),
    nodeCount: num(c.nodeCount),
    capacityBytes: num(u.physicalCapacityBytes),
    usedBytes: num(u.totalPhysicalUsageBytes),
    dataReductionRatio: num(c.stats?.dataReductionRatio),
    perf: {
      readOps: num(u.readIos),
      writeOps: num(u.writeIos),
      readBytes: num(u.numBytesRead),
      writtenBytes: num(u.numBytesWritten),
      readLatencyMs: num(u.readLatencyMsecs),
      writeLatencyMs: num(u.writeLatencyMsecs),
    },
  };
}

export interface CohesityNode {
  id: string;
  ip: string | null;
  hostname: string | null;
  serial: string | null;
  model: string | null;
  version: string | null;
  memTotalBytes: number | null;
  capacityBytes: number | null;
  usedBytes: number | null;
  diskCount: number | null;
  offlineDiskCount: number | null;
  inMaintenance: boolean;
  markedForRemoval: boolean;
  chassisName: string | null;
  slot: number | null;
}

export function parseCohesityNodes(raw: unknown): CohesityNode[] {
  const out: CohesityNode[] = [];
  for (const n of arr(raw)) {
    if (n?.id === undefined || n?.id === null) continue;
    const u = (n.stats?.usagePerfStats ?? {}) as Record<string, any>;
    out.push({
      id: String(n.id),
      ip: str(n.ip),
      hostname: str(n.hostName),
      // The node's own serial; the chassis serial only when the node has none
      // (a multi-node chassis shares it, so it is a weaker identity).
      serial: str(n.cohesityNodeSerial) ?? str(n.chassisInfo?.chassisSerial),
      model: str(n.productModel),
      version: str(n.nodeSoftwareVersion),
      memTotalBytes: num(n.nodeHardwareInfo?.memorySizeBytes),
      capacityBytes: num(u.physicalCapacityBytes) ?? num(n.maxPhysicalCapacityBytes),
      usedBytes: num(u.totalPhysicalUsageBytes),
      diskCount: num(n.diskCount),
      offlineDiskCount: num(n.offlineDiskCount),
      inMaintenance: n.inMaintenanceMode === true,
      markedForRemoval: n.isMarkedForRemoval === true || (str(n.removalState) !== null && n.removalState !== "kDontRemove"),
      chassisName: str(n.chassisInfo?.chassisName),
      slot: num(n.slotNumber),
    });
  }
  return out;
}

export interface CohesityAlertCounts { critical: number; warning: number; info: number }

/** Open alerts by severity (the list was already filtered to kAlertOpen). */
export function countCohesityAlerts(raw: unknown): CohesityAlertCounts {
  const out = { critical: 0, warning: 0, info: 0 };
  for (const a of arr(raw)) {
    const state = str(a?.alertState);
    if (state && state !== "kAlertOpen") continue;
    const sev = str(a?.severity);
    if (sev === "kCritical") out.critical++;
    else if (sev === "kWarning") out.warning++;
    else if (sev === "kInfo") out.info++;
  }
  return out;
}

export interface CohesityProtectionSummary { failed: number | null; slaMissed: number | null; metSla: number | null }

export function parseCohesityLastRunStats(raw: unknown): CohesityProtectionSummary {
  const r = (raw ?? {}) as Record<string, any>;
  return { failed: num(r.numRunsFailed), slaMissed: num(r.numRunsFailedSla), metSla: num(r.numRunsMetSla) };
}

export interface CohesityDisk {
  nodeId: string | null;
  name: string;
  serial: string | null;
  status: string | null;
  ssdUsedPct: number | null;
  ssdLevel: string | null;
}

/** /v2/disks/local → `{ disksList: [...] }`. */
export function parseCohesityDisks(raw: unknown): CohesityDisk[] {
  const list = arr((raw as any)?.disksList ?? raw);
  const out: CohesityDisk[] = [];
  for (const d of list) {
    const name = str(d?.location) ?? (d?.id !== undefined ? `disk ${d.id}` : null);
    if (!name) continue;
    out.push({
      nodeId: d?.nodeId !== undefined && d?.nodeId !== null ? String(d.nodeId) : null,
      name,
      serial: str(d?.serialNumber),
      status: str(d?.status),
      ssdUsedPct: num(d?.ssdUsedPercentage),
      ssdLevel: str(d?.ssdUsageLevel),
    });
  }
  return out;
}

/** "10Gb/s", "25000Mbps", "10G", 10000 → Mbps. */
export function parseCohesitySpeedMbps(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  const s = str(v);
  if (!s) return null;
  const m = /^(\d+(?:\.\d+)?)\s*([GMK])?/i.exec(s.replace(/\s+/g, ""));
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? "M").toUpperCase();
  return unit === "G" ? n * 1000 : unit === "K" ? n / 1000 : n;
}

export interface CohesityNodeInterfaces { nodeId: string; rows: WorkloadInterfaceReading[] }

/**
 * `/public/interface?includeStats=true`. Accepts the shapes it has been seen
 * in: an array of `{ nodeId, interfaces: [...] }`, the v2-style
 * `{ nodeNetworkInterfaces: [...] }`, or a flat array of interfaces each
 * carrying its `nodeId`.
 */
export function parseCohesityInterfaces(raw: unknown): CohesityNodeInterfaces[] {
  const top = Array.isArray(raw) ? raw : arr((raw as any)?.nodeNetworkInterfaces);
  const byNode = new Map<string, WorkloadInterfaceReading[]>();
  const add = (nodeId: unknown, i: any) => {
    if (nodeId === undefined || nodeId === null) return;
    const name = str(i?.name);
    if (!name) return;
    const st = (i?.stats ?? {}) as Record<string, any>;
    const key = String(nodeId);
    const rows = byNode.get(key) ?? [];
    rows.push({
      name,
      operUp: typeof i?.isUp === "boolean" ? i.isUp : typeof i?.isConnected === "boolean" ? i.isConnected : null,
      rxBytes: num(st.rxBytes),
      txBytes: num(st.txBytes),
      rxErrors: num(st.rxErrors),
      txErrors: num(st.txErrors),
      rxDrops: num(st.rxDropped),
      txDrops: num(st.txDropped),
      speedMbps: parseCohesitySpeedMbps(i?.speed),
      ipAddress: str(i?.staticIp) ?? str(i?.staticIP) ?? null,
      macAddress: str(i?.macAddress)?.toUpperCase() ?? null,
    });
    byNode.set(key, rows);
  };
  for (const entry of top) {
    if (Array.isArray(entry?.interfaces)) {
      for (const i of entry.interfaces) add(entry.nodeId, i);
    } else {
      add(entry?.nodeId, entry);
    }
  }
  return [...byNode].map(([nodeId, rows]) => ({ nodeId, rows }));
}

/** `/public/viewBoxes?fetchStats=true` → one pool per storage domain that reports a capacity. */
export function parseCohesityStorageDomains(raw: unknown): WorkloadPool[] {
  const out: WorkloadPool[] = [];
  for (const v of arr(raw)) {
    const name = str(v?.name);
    if (!name) continue;
    const u = (v?.stats?.usagePerfStats ?? {}) as Record<string, any>;
    const total = num(u.physicalCapacityBytes) ?? num(v?.physicalQuota?.hardLimitBytes);
    const used = num(u.totalPhysicalUsageBytes);
    if (total === null && used === null) continue;
    out.push({ name: `Storage domain ${name}`, kind: "storage-domain", totalBytes: total, usedBytes: used, health: null });
  }
  return out;
}

const PERF_WINDOW = "last 30 s";

/** The cluster host's sensor rows: I/O in the cluster's 30-second window, open alerts, protection runs. */
export function cohesityClusterSensors(
  info: CohesityClusterInfo,
  alerts: CohesityAlertCounts | null,
  protection: CohesityProtectionSummary | null,
): WorkloadSensor[] {
  const rows: WorkloadSensor[] = [];
  const perf = (name: string, value: number | null, unit: string) => {
    if (value !== null) rows.push({ name, sensorClass: "other", value, unit, alarmStatus: null });
  };
  perf(`Read operations (${PERF_WINDOW})`, info.perf.readOps, "ops");
  perf(`Write operations (${PERF_WINDOW})`, info.perf.writeOps, "ops");
  perf(`Bytes read (${PERF_WINDOW})`, info.perf.readBytes, "B");
  perf(`Bytes written (${PERF_WINDOW})`, info.perf.writtenBytes, "B");
  perf("Read latency", info.perf.readLatencyMs, "ms");
  perf("Write latency", info.perf.writeLatencyMs, "ms");
  if (alerts) {
    rows.push({ name: "Open critical alerts", sensorClass: "other", value: alerts.critical, unit: null, alarmStatus: alerts.critical > 0 ? "alarm" : "ok" });
    rows.push({ name: "Open warning alerts", sensorClass: "other", value: alerts.warning, unit: null, alarmStatus: null });
  }
  if (protection) {
    if (protection.failed !== null) {
      rows.push({ name: "Failed protection runs (24 h)", sensorClass: "other", value: protection.failed, unit: null, alarmStatus: protection.failed > 0 ? "alarm" : "ok" });
    }
    if (protection.slaMissed !== null) {
      rows.push({ name: "Protection runs missing SLA (24 h)", sensorClass: "other", value: protection.slaMissed, unit: null, alarmStatus: protection.slaMissed > 0 ? "alarm" : "ok" });
    }
  }
  return rows;
}

const DISK_OK = new Set(["Online"]);
const DISK_IDLE = new Set(["New", "Empty", "Removing", "OkToRemove", "Activating"]);

/** A node's sensor rows: offline disks, maintenance, and each disk's health and SSD wear. */
export function cohesityNodeSensors(node: CohesityNode, disks: CohesityDisk[]): WorkloadSensor[] {
  const rows: WorkloadSensor[] = [];
  if (node.offlineDiskCount !== null) {
    rows.push({ name: "Offline disks", sensorClass: "disk", value: node.offlineDiskCount, unit: null, alarmStatus: node.offlineDiskCount > 0 ? "alarm" : "ok" });
  }
  rows.push({ name: "Maintenance mode", sensorClass: "other", value: node.inMaintenance ? 1 : 0, unit: null, alarmStatus: null });
  for (const d of disks) {
    const bad = d.status !== null && !DISK_OK.has(d.status) && !DISK_IDLE.has(d.status);
    const worn = d.ssdLevel === "Warning" || d.ssdLevel === "Critical";
    rows.push({
      name: `Disk ${d.name}${d.status && !DISK_OK.has(d.status) ? ` (${d.status})` : ""}`,
      sensorClass: "disk",
      value: d.ssdUsedPct,
      unit: d.ssdUsedPct !== null ? "% worn" : null,
      alarmStatus: d.status === null && d.ssdLevel === null ? null : bad || worn ? "alarm" : "ok",
    });
  }
  return rows;
}

// ─── The read ────────────────────────────────────────────────────────────────

interface ClusterRead {
  info: CohesityClusterInfo;
  nodes: CohesityNode[];
  alerts: CohesityAlertCounts | null;
  disks: CohesityDisk[];
  interfaces: CohesityNodeInterfaces[];
  slow: { at: number; domains: WorkloadPool[]; protection: CohesityProtectionSummary | null };
  complete: boolean;
  durationMs: number;
}

const slowByCluster = new Map<string, ClusterRead["slow"]>();
const clusterKey = (c: CohesityConfig) => `${c.host}:${c.port || DEFAULT_PORT}`;

async function readSlow(config: CohesityConfig): Promise<ClusterRead["slow"]> {
  const now = Date.now();
  const since = (now - 24 * 3600_000) * 1000;
  const [domains, lastRun] = await Promise.all([
    optionalGet(config, `${V1}/viewBoxes?fetchStats=true`),
    optionalGet(config, `${V1}/stats/protectionRuns/lastRun?fromTimeUsecs=${since}&toTimeUsecs=${now * 1000}`),
  ]);
  return {
    at: now,
    domains: parseCohesityStorageDomains(domains),
    protection: lastRun ? parseCohesityLastRunStats(lastRun) : null,
  };
}

async function readCluster(config: CohesityConfig, forceSlow: boolean): Promise<ClusterRead> {
  const started = Date.now();
  const key = clusterKey(config);
  const cachedSlow = slowByCluster.get(key);
  const slowDue = forceSlow || !cachedSlow || started - cachedSlow.at > SLOW_REFRESH_MS;
  const [clusterRaw, nodesRaw, alertsRaw, disksRaw, ifRaw, slow] = await Promise.all([
    cohesityGet(config, `${V1}/cluster?fetchStats=true`),
    cohesityGet(config, `${V1}/nodes?fetchStats=true`),
    optionalGet(config, `${V1}/alerts?maxAlerts=1000&alertStateList=kAlertOpen`),
    optionalGet(config, "/v2/disks/local"),
    optionalGet(config, `${V1}/interface?includeStats=true`),
    slowDue ? readSlow(config) : Promise.resolve(cachedSlow!),
  ]);
  if (slowDue) slowByCluster.set(key, slow);
  return {
    info: parseCohesityCluster(clusterRaw),
    nodes: parseCohesityNodes(nodesRaw),
    alerts: alertsRaw === null ? null : countCohesityAlerts(Array.isArray(alertsRaw) ? alertsRaw : (alertsRaw as any)?.alertsList ?? []),
    disks: disksRaw === null ? [] : parseCohesityDisks(disksRaw),
    interfaces: ifRaw === null ? [] : parseCohesityInterfaces(ifRaw),
    slow,
    // The node list is the inventory; a failed optional read leaves it whole.
    complete: true,
    durationMs: Date.now() - started,
  };
}

const MANUFACTURER = "Cohesity";
const OS = "Cohesity DataPlatform";

export function buildCohesityHosts(read: Pick<ClusterRead, "info" | "nodes" | "alerts" | "disks" | "slow">, clusterHost: string): WorkloadHost[] {
  const { info } = read;
  const clusterPools: WorkloadPool[] = [];
  if (info.capacityBytes !== null || info.usedBytes !== null) {
    clusterPools.push({ name: "Cluster", kind: "cluster", totalBytes: info.capacityBytes, usedBytes: info.usedBytes, health: null });
  }
  clusterPools.push(...read.slow.domains);
  const cluster: WorkloadHost = {
    key: "cluster",
    hostname: info.name,
    os: OS,
    osVersion: info.version,
    ip: clusterHost,
    serial: null,
    manufacturer: MANUFACTURER,
    model: `Cohesity cluster${info.clusterType ? ` (${info.clusterType})` : ""}`,
    cpuCount: null,
    memTotalBytes: null,
    uptimeSeconds: null,
    pools: clusterPools,
    disks: [],
    sensors: cohesityClusterSensors(info, read.alerts, read.slow.protection),
    detail: {
      vendor: "cohesity",
      role: "cluster",
      clusterId: info.id,
      clusterType: info.clusterType,
      nodeCount: info.nodeCount ?? read.nodes.length,
      capacityBytes: info.capacityBytes,
      usedBytes: info.usedBytes,
      dataReductionRatio: info.dataReductionRatio,
      openAlerts: read.alerts,
      protection: read.slow.protection,
    },
  };
  const disksByNode = new Map<string, CohesityDisk[]>();
  for (const d of read.disks) {
    if (!d.nodeId) continue;
    const list = disksByNode.get(d.nodeId) ?? [];
    list.push(d);
    disksByNode.set(d.nodeId, list);
  }
  const nodes: WorkloadHost[] = read.nodes.map((n) => {
    const pools: WorkloadPool[] = n.capacityBytes !== null || n.usedBytes !== null
      ? [{ name: "Node capacity", kind: "node", totalBytes: n.capacityBytes, usedBytes: n.usedBytes, health: null }]
      : [];
    const disks: WorkloadDisk[] = [];
    return {
      key: n.id,
      hostname: n.hostname ?? (info.name ? `${info.name}-node-${n.id}` : `node-${n.id}`),
      os: OS,
      osVersion: n.version ?? info.version,
      ip: n.ip,
      serial: n.serial,
      manufacturer: MANUFACTURER,
      model: n.model,
      cpuCount: null,
      memTotalBytes: n.memTotalBytes,
      uptimeSeconds: null,
      pools,
      disks,
      sensors: cohesityNodeSensors(n, disksByNode.get(n.id) ?? []),
      detail: {
        vendor: "cohesity",
        role: "node",
        clusterName: info.name,
        nodeId: n.id,
        chassis: n.chassisName,
        slot: n.slot,
        diskCount: n.diskCount,
        offlineDiskCount: n.offlineDiskCount,
        inMaintenance: n.inMaintenance,
        markedForRemoval: n.markedForRemoval,
      },
    };
  });
  return [cluster, ...nodes];
}

function toResult(read: ClusterRead, config: CohesityConfig): WorkloadDiscoveryResult {
  return {
    platform: "cohesity",
    hosts: buildCohesityHosts(read, String(config.host ?? "").trim()),
    vms: [],
    containers: [],
    inventoryComplete: read.complete,
    presentVmNames: [],
    presentContainerNames: [],
  };
}

// ─── Public surface ──────────────────────────────────────────────────────────

export async function testConnection(config: CohesityConfig): Promise<{ ok: boolean; message: string }> {
  try {
    const [clusterRaw, nodesRaw] = await Promise.all([
      cohesityGet(config, `${V1}/cluster?fetchStats=true`),
      cohesityGet(config, `${V1}/nodes`),
    ]);
    const info = parseCohesityCluster(clusterRaw);
    const nodes = parseCohesityNodes(nodesRaw);
    const used = info.capacityBytes && info.usedBytes !== null ? ` — ${Math.round((info.usedBytes / info.capacityBytes) * 100)}% of capacity used` : "";
    return {
      ok: true,
      message: `Connected to cluster "${info.name ?? "unnamed"}"${info.version ? ` (Cohesity ${info.version})` : ""} — ${nodes.length} node(s)${used}`,
    };
  } catch (err: any) {
    return { ok: false, message: err instanceof AppError ? err.message : err?.message || "Unknown error" };
  }
}

export async function discoverInventory(config: CohesityConfig): Promise<WorkloadDiscoveryResult> {
  return toResult(await readCluster(config, true), config);
}

/** One monitor tick: the cluster and every node, with each node's port counters. */
export async function fetchCohesitySnapshot(config: CohesityConfig): Promise<WorkloadSnapshot> {
  const read = await readCluster(config, false);
  const inventory = toResult(read, config);
  const hosts = new Map<string, WorkloadHostUsage>();
  const ifByNode = new Map(read.interfaces.map((x) => [x.nodeId, x.rows]));
  for (const h of inventory.hosts) {
    if (!h.key || h.key === "cluster") continue;
    hosts.set(workloadHostUsageKey(h.key), {
      cpuPct: null,
      memUsedBytes: null,
      memTotalBytes: h.memTotalBytes,
      interfaces: ifByNode.get(h.key) ?? [],
    });
  }
  return { fetchedAt: Date.now(), durationMs: read.durationMs, inventory, hosts, vmUsage: new Map(), containerUsage: new Map() };
}

/**
 * Read-only path allow-list for the Query API modal: the reads an operator
 * needs to answer "why does Polaris show X", never anything that changes the
 * cluster (the transport only issues GET).
 */
const PROXY_PATH_RE = /^(\/irisservices\/api\/v1\/public\/(basicClusterInfo|cluster(\/status)?|nodes(\/\d+)?|node\/status|alerts(\/[A-Za-z0-9:_-]+)?|interface|viewBoxes(\/\d+)?|stats\/(storage|alerts|viewBoxes|protectionRuns\/lastRun)|protectionJobs|protectionRuns)|\/v2\/(clusters(\/(state|nodes))?|chassis|disks\/local|network\/interfaces|alerts-summary|data-protect\/protection-groups))(\?[A-Za-z0-9=&_.,:%-]*)?$/;

export function isProxyReadPath(path: string): boolean {
  return PROXY_PATH_RE.test(path);
}

export async function proxyQuery(config: CohesityConfig, path: string): Promise<unknown> {
  const p = path.startsWith("/") ? path : `/${path}`;
  if (!isProxyReadPath(p)) throw new AppError(400, `Not an allowed read path: ${p}`);
  return cohesityGet(config, p);
}
