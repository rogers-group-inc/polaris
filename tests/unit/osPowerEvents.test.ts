/**
 * tests/unit/osPowerEvents.test.ts
 *
 * Rule 208: shutdown / restart / power-button entries pass the OS event-log
 * level filter when `agentEventLog.powerEvents` is on. Covers the fixed set
 * (utils/osPowerEvents.ts), the ingest filter and config round-trip in
 * osEventLogService (DB mocked), and the agentless query builders.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  settingFindUnique: vi.fn(),
  settingUpsert: vi.fn(),
  eventCount: vi.fn(),
  logEventsBatch: vi.fn(),
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: { findUnique: m.settingFindUnique, upsert: m.settingUpsert },
    event: { count: m.eventCount },
  },
}));
vi.mock("../../src/services/eventLogService.js", () => ({ logEventsBatch: m.logEventsBatch }));

import { isPowerEvent, WINDOWS_POWER_EVENT_IDS } from "../../src/utils/osPowerEvents.js";
import {
  ingestOsEventLog,
  getAgentEventLogConfig,
  updateAgentEventLogConfig,
  buildAuditInputs,
  type AgentEventLogConfig,
  type OsEventLogEntry,
} from "../../src/services/osEventLogService.js";
import { buildJournalctlCommand, buildWindowsEventLogScript } from "../../src/services/agentlessHostService.js";

const baseCfg: AgentEventLogConfig = {
  enabled: true,
  minLevel: "error",
  windowsChannels: ["System", "Application"],
  linuxMinPriority: 3,
  maxPerPush: 100,
  perAssetHourlyCap: 500,
  powerEvents: true,
};

const winShutdown: OsEventLogEntry = { channel: "System", provider: "User32", eventId: 1074, level: "info", message: "restart initiated by DOMAIN\\op" };
const winTransition: OsEventLogEntry = { channel: "System", provider: "Microsoft-Windows-Kernel-Power", eventId: 109, level: "info", message: "shutdown transition" };
const logindKey: OsEventLogEntry = { channel: "systemd-logind.service", provider: "systemd-logind", level: "info", message: "Power key pressed short." };
const logindSession: OsEventLogEntry = { channel: "systemd-logind.service", provider: "systemd-logind", level: "info", message: "New session 7 of user root." };
const infoNoise: OsEventLogEntry = { channel: "System", provider: "Service Control Manager", eventId: 7036, level: "info", message: "entered the running state" };

beforeEach(() => {
  vi.clearAllMocks();
  m.eventCount.mockResolvedValue(0);
  m.logEventsBatch.mockImplementation(async (rows: unknown[]) => rows.length);
});

describe("isPowerEvent", () => {
  it("matches every Windows provider + id in the set, and nothing across providers", () => {
    for (const [provider, ids] of Object.entries(WINDOWS_POWER_EVENT_IDS)) {
      for (const eventId of ids) expect(isPowerEvent({ provider, eventId })).toBe(true);
    }
    expect(isPowerEvent({ provider: "User32", eventId: 41 })).toBe(false);
    expect(isPowerEvent({ provider: "Microsoft-Windows-Kernel-Power", eventId: 42 })).toBe(false);
    expect(isPowerEvent({ provider: "EventLog", eventId: null })).toBe(false);
  });

  it("matches logind's power lines from either reader's field layout, not its session lines", () => {
    expect(isPowerEvent(logindKey)).toBe(true);
    // agentless journalctl reader: identifier as channel, unit as provider
    expect(isPowerEvent({ channel: "systemd-logind", provider: "systemd-logind.service", message: "System is powering down." })).toBe(true);
    expect(isPowerEvent(logindSession)).toBe(false);
    expect(isPowerEvent({ channel: "app.service", provider: "app", message: "System is rebooting." })).toBe(false);
  });
});

describe("ingestOsEventLog power events", () => {
  it("lets power events past the level filter when powerEvents is on", async () => {
    const r = await ingestOsEventLog("a1", "host", [winShutdown, winTransition, logindKey, logindSession, infoNoise], baseCfg);
    expect(r.accepted).toBe(3);
    const rows = m.logEventsBatch.mock.calls[0][0] as Array<{ details: Record<string, unknown> }>;
    expect(rows.every((row) => row.details.powerEvent === true)).toBe(true);
  });

  it("drops them like any info entry when powerEvents is off", async () => {
    const r = await ingestOsEventLog("a1", "host", [winShutdown, logindKey, infoNoise], { ...baseCfg, powerEvents: false });
    expect(r.accepted).toBe(0);
  });

  it("still applies the hourly cap to power events", async () => {
    m.eventCount.mockResolvedValue(500);
    const r = await ingestOsEventLog("a1", "host", [winShutdown], baseCfg);
    expect(r.accepted).toBe(0);
    expect(r.suppressed).toBe(1);
  });

  it("marks only power events in the audit details", () => {
    const [power, other] = buildAuditInputs("a1", null, [winShutdown, { ...infoNoise, level: "error" }]);
    expect(power.details.powerEvent).toBe(true);
    expect(other.details).not.toHaveProperty("powerEvent");
  });
});

describe("agentEventLog powerEvents setting", () => {
  it("defaults on, including for a stored config written before the field existed", async () => {
    m.settingFindUnique.mockResolvedValue(null);
    expect((await getAgentEventLogConfig()).powerEvents).toBe(true);
    m.settingFindUnique.mockResolvedValue({ value: { enabled: true, minLevel: "warning" } });
    expect((await getAgentEventLogConfig()).powerEvents).toBe(true);
  });

  it("persists an explicit off, and keeps it when a patch omits the field", async () => {
    m.settingFindUnique.mockResolvedValue({ value: { ...baseCfg } });
    const off = await updateAgentEventLogConfig({ powerEvents: false });
    expect(off.powerEvents).toBe(false);
    m.settingFindUnique.mockResolvedValue({ value: { ...baseCfg, powerEvents: false } });
    const kept = await updateAgentEventLogConfig({ minLevel: "warning" });
    expect(kept.powerEvents).toBe(false);
  });
});

describe("agentless builders with powerEvents", () => {
  it("journalctl spells the priorities out and ORs in systemd-logind", () => {
    const cmd = buildJournalctlCommand(15, 200, true);
    expect(cmd).not.toContain("-p warning");
    expect(cmd).toContain("PRIORITY=0 PRIORITY=1 PRIORITY=2 PRIORITY=3 PRIORITY=4 + SYSLOG_IDENTIFIER=systemd-logind");
    expect(cmd).toContain('--since "-15min"');
  });

  it("the Windows script adds an informational-only power query over the System log", () => {
    const s = buildWindowsEventLogScript(15, 200, true);
    expect(s).toContain("Level=@(1,2,3)");
    expect(s).toContain("$p=@{LogName='System';ProviderName=@('Microsoft-Windows-Kernel-Power','User32','EventLog');Id=@(41,109,1074,1076,6005,6006,6008);Level=@(0,4,5)");
    expect(s).toContain("$e+=@(Get-WinEvent -FilterHashtable $p");
  });

  it("leaves both commands as they were when off", () => {
    expect(buildJournalctlCommand(15, 200)).toContain("-p warning");
    expect(buildWindowsEventLogScript(15, 200)).not.toContain("$p=");
  });
});
