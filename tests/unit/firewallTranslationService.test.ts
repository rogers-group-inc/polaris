/**
 * tests/unit/firewallTranslationService.test.ts — business rule 215, a
 * FortiGate's address translations.
 *
 *   • `parseVipDetail` reads both transports' encodings the same way (FortiOS
 *     REST strings + `{ range }` rows; FMG one-element arrays + range strings),
 *     and never guesses an integer enum it cannot name.
 *   • `translationRowsByDevice` keeps ranges, ports and the realserver pool.
 *   • `planTranslationWrites` upserts every reported object and deletes only
 *     what the gate no longer reports.
 *   • `persistFirewallTranslations` touches only gates whose read ANSWERED,
 *     resolves the gate by serial, and writes one Event per changed gate.
 *   • `readFirewallTranslations` adds the device and (permission-gated)
 *     network lookups.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/utils/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/services/eventLogService.js", () => ({ logEventsBatch: vi.fn(async () => 0) }));
vi.mock("../../src/services/subnetService.js", () => ({ networksForAddresses: vi.fn(async () => new Map()) }));

import { parseVipDetail, type DiscoveredVip } from "../../src/services/fortimanagerService.js";
import {
  translationRowsByDevice, planTranslationWrites, persistFirewallTranslations, readFirewallTranslations,
} from "../../src/services/firewallTranslationService.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { logEventsBatch } from "../../src/services/eventLogService.js";
import { networksForAddresses } from "../../src/services/subnetService.js";

beforeEach(() => {
  resetDbStub();
  vi.mocked(logEventsBatch).mockClear();
  vi.mocked(networksForAddresses).mockClear();
});

describe("parseVipDetail", () => {
  it("reads a FortiOS REST row", () => {
    const d = parseVipDetail({
      name: "web", type: "static-nat", extip: "203.0.113.10", portforward: "enable", protocol: "tcp",
      extport: "443", mappedport: "8443", comment: "Portal ", mappedip: [{ range: "10.0.0.5" }],
    }, "root");
    expect(d).toMatchObject({
      vdom: "root", vipType: "static-nat", extipRange: "203.0.113.10", mappedRanges: ["10.0.0.5"],
      protocol: "tcp", portforward: true, extport: "443", mappedport: "8443", comment: "Portal", realservers: [],
    });
  });

  it("reads FMG's one-element arrays and range strings, and a virtual server's pool", () => {
    const d = parseVipDetail({
      type: ["server-load-balance"], extip: ["203.0.113.30-203.0.113.33"], portforward: 1,
      extport: 443, mappedport: 0, mappedip: ["10.0.2.10-10.0.2.13"], "server-type": ["https"], "ldb-method": "round-robin",
      realservers: [{ ip: ["10.0.3.11"], port: 443, status: "active" }, { ip: "10.0.3.12", port: "443", status: "disable" }, { ip: "" }],
    }, "root");
    expect(d.extipRange).toBe("203.0.113.30-203.0.113.33");
    expect(d.mappedRanges).toEqual(["10.0.2.10-10.0.2.13"]);
    expect(d.portforward).toBe(true);
    expect(d.extport).toBe("443");
    expect(d.mappedport).toBeNull();
    expect(d.serverType).toBe("https");
    expect(d.ldbMethod).toBe("round-robin");
    expect(d.realservers).toEqual([
      { ip: "10.0.3.11", port: 443, status: "active" },
      { ip: "10.0.3.12", port: 443, status: "disable" },
    ]);
  });

  it("never guesses an integer enum", () => {
    const d = parseVipDetail({ type: 2, protocol: 1, portforward: 0, realservers: [{ ip: "10.0.0.1", status: 1 }] }, "root");
    expect(d.vipType).toBeNull();
    expect(d.protocol).toBeNull();
    expect(d.portforward).toBe(false);
    expect(d.realservers[0].status).toBeNull();
  });
});

const vip = (over: Partial<DiscoveredVip> = {}): DiscoveredVip => ({
  device: "FGT-A", name: "web", extip: "203.0.113.10", mappedips: ["10.0.0.5"], extintf: "wan1",
  isVirtualServer: false, realservers: [],
  detail: parseVipDetail({ extip: "203.0.113.10", mappedip: [{ range: "10.0.0.5" }], portforward: "enable", protocol: "tcp", extport: "443", mappedport: "8443" }, "root"),
  ...over,
});

describe("translationRowsByDevice", () => {
  it("buckets by device, case-folded, and keeps the first of a repeated name", () => {
    const m = translationRowsByDevice([vip(), vip({ device: "fgt-a", extip: "198.51.100.1" }), vip({ device: "FGT-B", name: "mail" })]);
    expect([...m.keys()].sort()).toEqual(["fgt-a", "fgt-b"]);
    expect(m.get("fgt-a")!).toHaveLength(1);
    expect(m.get("fgt-a")![0]).toMatchObject({ extip: "203.0.113.10", mappedIps: ["10.0.0.5"], portforward: true, extport: "443", kind: "vip" });
  });

  it("falls back to the first-IP shape when a producer gave no detail", () => {
    const m = translationRowsByDevice([vip({ detail: undefined, isVirtualServer: true, mappedips: [], realservers: ["10.0.3.11"] })]);
    expect(m.get("fgt-a")![0]).toMatchObject({
      kind: "virtual-server", extipRange: "203.0.113.10", realservers: [{ ip: "10.0.3.11", port: null, status: null }], realserverIps: ["10.0.3.11"],
    });
  });
});

describe("planTranslationWrites", () => {
  it("upserts everything reported and deletes only what is gone", () => {
    const rows = translationRowsByDevice([vip(), vip({ name: "new-one" })]).get("fgt-a")!;
    const plan = planTranslationWrites([{ id: "r1", vdom: "root", name: "web" }, { id: "r2", vdom: "root", name: "old" }], rows);
    expect(plan.upserts.map((r) => r.name)).toEqual(["web", "new-one"]);
    expect(plan.deleteIds).toEqual(["r2"]);
    expect(plan.added).toEqual(["new-one"]);
    expect(plan.removed).toEqual(["old"]);
  });

  it("an answering gate that reports nothing loses its rows", () => {
    const plan = planTranslationWrites([{ id: "r1", vdom: "root", name: "web" }], []);
    expect(plan.deleteIds).toEqual(["r1"]);
  });
});

describe("persistFirewallTranslations", () => {
  const base = { integrationId: "int-1", deviceSerials: new Map([["FGT-A", "SER-A"], ["FGT-B", "SER-B"]]) };

  it("does nothing when no gate answered", async () => {
    const r = await persistFirewallTranslations({ ...base, vips: [vip()], answeredDevices: [] });
    expect(r.gatesWritten).toBe(0);
    expect(prisma.assetSource.findMany).not.toHaveBeenCalled();
  });

  it("writes only answering gates, resolved by serial; the others are left alone", async () => {
    stubbed(prisma.assetSource.findMany).mockResolvedValue([{ assetId: "gate-a", externalId: "SER-A", asset: { hostname: "hub-fw" } }]);
    stubbed(prisma.firewallTranslation.findMany).mockResolvedValue([{ id: "r9", assetId: "gate-a", vdom: "root", name: "gone" }]);
    const r = await persistFirewallTranslations({
      ...base, vips: [vip(), vip({ device: "FGT-B", name: "other" })], answeredDevices: ["FGT-A", "FGT-C"],
    });
    expect(r).toMatchObject({ gatesWritten: 1, rowsWritten: 1, unresolvedDevices: ["fgt-c"] });
    expect(stubbed(prisma.assetSource.findMany).mock.calls[0][0].where.externalId.in).toEqual(["SER-A"]);
    expect(prisma.firewallTranslation.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["r9"] } } });
    const up = stubbed(prisma.firewallTranslation.upsert).mock.calls[0][0];
    expect(up.where).toEqual({ assetId_vdom_name: { assetId: "gate-a", vdom: "root", name: "web" } });
    expect(up.create).toMatchObject({ assetId: "gate-a", extport: "443", mappedRanges: ["10.0.0.5"] });
    const events = vi.mocked(logEventsBatch).mock.calls[0][0];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "asset.translations.changed", resourceId: "gate-a" });
    expect(events[0].message).toContain("added web");
    expect(events[0].message).toContain("removed gone");
  });

  it("a gate's first fill is one 'recorded' line, not a list of names", async () => {
    stubbed(prisma.assetSource.findMany).mockResolvedValue([{ assetId: "gate-a", externalId: "SER-A", asset: { hostname: "hub-fw" } }]);
    stubbed(prisma.firewallTranslation.findMany).mockResolvedValue([]);
    await persistFirewallTranslations({ ...base, vips: [vip(), vip({ name: "b" })], answeredDevices: ["FGT-A"] });
    const events = vi.mocked(logEventsBatch).mock.calls[0][0];
    expect(events[0]).toMatchObject({ action: "asset.translations.recorded", details: { count: 2 } });
  });

  it("an unchanged gate writes no Event", async () => {
    stubbed(prisma.assetSource.findMany).mockResolvedValue([{ assetId: "gate-a", externalId: "SER-A", asset: { hostname: "hub-fw" } }]);
    stubbed(prisma.firewallTranslation.findMany).mockResolvedValue([{ id: "r1", assetId: "gate-a", vdom: "root", name: "web" }]);
    await persistFirewallTranslations({ ...base, vips: [vip()], answeredDevices: ["FGT-A"] });
    expect(logEventsBatch).not.toHaveBeenCalled();
  });

  it("never throws", async () => {
    stubbed(prisma.assetSource.findMany).mockRejectedValue(new Error("db down"));
    const log = vi.fn();
    await expect(persistFirewallTranslations({ ...base, vips: [vip()], answeredDevices: ["FGT-A"], log })).resolves.toMatchObject({ gatesWritten: 0 });
    expect(log).toHaveBeenCalledWith("error", expect.stringContaining("db down"));
  });
});

describe("readFirewallTranslations", () => {
  const dbRow = (over: Record<string, unknown> = {}) => ({
    id: "t1", assetId: "gate-a", integrationId: "int-1", device: "FGT-A", vdom: "root", name: "web", kind: "vip", vipType: "static-nat",
    extip: "203.0.113.10", extipRange: "203.0.113.10", extintf: "wan1", mappedRanges: ["10.0.0.5"], mappedIps: ["10.0.0.5"],
    protocol: "tcp", portforward: true, extport: "443", mappedport: "8443", serverType: null, ldbMethod: null,
    realservers: [], realserverIps: [], comment: null,
    firstSeen: new Date("2026-12-01T00:00:00Z"), lastSeen: new Date("2026-12-08T10:00:00Z"), ...over,
  });

  it("is null for a missing asset", async () => {
    stubbed(prisma.asset.findUnique).mockResolvedValue(null);
    expect(await readFirewallTranslations("x", { includeNetworks: true })).toBeNull();
  });

  it("adds the device at each address, counts a range, and the network when allowed", async () => {
    stubbed(prisma.asset.findUnique).mockResolvedValue({ id: "gate-a" });
    stubbed(prisma.firewallTranslation.findMany).mockResolvedValue([
      dbRow(),
      dbRow({ id: "t2", name: "cams", mappedRanges: ["10.0.2.10-10.0.2.13"], mappedIps: ["10.0.2.10"] }),
      dbRow({ id: "t3", name: "lb", kind: "virtual-server", mappedRanges: [], mappedIps: [],
        realservers: [{ ip: "10.0.3.11", port: 443, status: "active" }], realserverIps: ["10.0.3.11"] }),
    ]);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      { id: "srv", hostname: "web-srv", ipAddress: "10.0.0.5", associatedIpRows: [] },
      { id: "c1", hostname: "cam1", ipAddress: "10.0.2.10", associatedIpRows: [] },
      { id: "c2", hostname: "cam2", ipAddress: null, associatedIpRows: [{ ip: "10.0.2.12" }] },
      { id: "app", hostname: "app-01", ipAddress: "10.0.3.11", associatedIpRows: [] },
    ]);
    const net = { subnetId: "s1", cidr: "10.0.0.0/24", name: "DMZ", vlan: null, gate: "FGT-A" };
    vi.mocked(networksForAddresses).mockResolvedValue(new Map([["10.0.0.5|FGT-A", net]]) as never);
    stubbed(prisma.integration.findUnique).mockResolvedValue({ type: "fortimanager" });
    const r = (await readFirewallTranslations("gate-a", { includeNetworks: true }))!;
    expect(r.collectedAt).toBe("2026-12-08T10:00:00.000Z");
    expect(r.networksIncluded).toBe(true);
    expect(r.source).toBe("fortimanager");
    expect(stubbed(prisma.integration.findUnique).mock.calls[0][0].where).toEqual({ id: "int-1" });
    const [web, cams, lb] = r.translations;
    expect(web.mapped[0]).toMatchObject({ range: "10.0.0.5", device: { id: "srv" }, deviceCount: null, network: net });
    expect(cams.mapped[0]).toMatchObject({ device: null, deviceCount: 2, network: null });
    expect(lb.realservers[0]).toMatchObject({ ip: "10.0.3.11", port: 443, status: "active", device: { id: "app" } });
    // Every expanded range address went into the one asset query.
    const where = stubbed(prisma.asset.findMany).mock.calls[0][0].where;
    expect(where.OR[0].ipAddress.in).toEqual(expect.arrayContaining(["10.0.2.11", "10.0.2.13"]));
  });

  it("leaves the network out entirely without subnets:read", async () => {
    stubbed(prisma.asset.findUnique).mockResolvedValue({ id: "gate-a" });
    stubbed(prisma.firewallTranslation.findMany).mockResolvedValue([dbRow()]);
    stubbed(prisma.asset.findMany).mockResolvedValue([]);
    const r = (await readFirewallTranslations("gate-a", { includeNetworks: false }))!;
    expect(networksForAddresses).not.toHaveBeenCalled();
    expect(r.networksIncluded).toBe(false);
    expect(r.translations[0].mapped[0].network).toBeUndefined();
  });

  it("an address two assets claim names neither", async () => {
    stubbed(prisma.asset.findUnique).mockResolvedValue({ id: "gate-a" });
    stubbed(prisma.firewallTranslation.findMany).mockResolvedValue([dbRow()]);
    stubbed(prisma.asset.findMany).mockResolvedValue([
      { id: "a", hostname: "a", ipAddress: "10.0.0.5", associatedIpRows: [] },
      { id: "b", hostname: "b", ipAddress: "10.0.0.5", associatedIpRows: [] },
    ]);
    const r = (await readFirewallTranslations("gate-a", { includeNetworks: false }))!;
    expect(r.translations[0].mapped[0].device).toBeNull();
  });
});
