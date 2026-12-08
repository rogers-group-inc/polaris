/**
 * tests/unit/entityRowLookupService.test.ts
 *
 * Business rule 202(a) — Polaris's lookups on a table-with-history row:
 *   - the lookups definition: off unless ticked, nothing without an address
 *     column, and refused when malformed;
 *   - a translation publishes a row only when its port agrees (two services
 *     on one address are published separately);
 *   - the DNS pass asks about new or moved addresses first, then stale ones,
 *     once each, capped;
 *   - a poll carries the stored name while the address holds, and drops it
 *     when the address moves.
 */

import { describe, it, expect } from "vitest";
import { portSpecAdmits, translationsForRow, pickDnsAddresses } from "../../src/services/entityRowLookupService.js";
import { planEntityRowWrites } from "../../src/services/entityTableService.js";
import { normalizeEntityTableConfig, entityTableConfigProblem, hasEntityLookups } from "../../src/utils/entityTable.js";

describe("the lookups definition", () => {
  const base = { addressSymbol: "addr", columns: [] };

  it("is all off unless ticked, and only true ticks", () => {
    expect(normalizeEntityTableConfig(base).lookups).toEqual({ dns: false, firewallVip: false, ipam: false, owningAsset: false });
    expect(normalizeEntityTableConfig({ ...base, lookups: { dns: true, ipam: "yes", owningAsset: 1 } }).lookups)
      .toEqual({ dns: true, firewallVip: false, ipam: false, owningAsset: false });
    expect(hasEntityLookups(normalizeEntityTableConfig(base))).toBe(false);
    expect(hasEntityLookups(normalizeEntityTableConfig({ ...base, lookups: { firewallVip: true } }))).toBe(true);
  });

  it("looks nothing up without an address column", () => {
    expect(normalizeEntityTableConfig({ columns: [], lookups: { dns: true, firewallVip: true } }).lookups.dns).toBe(false);
  });

  it("refuses a malformed set, and a ticked lookup with no address column", () => {
    expect(entityTableConfigProblem({ ...base, lookups: { dns: true } })).toBeNull();
    expect(entityTableConfigProblem({ ...base, lookups: [] })).toMatch(/must be an object/);
    expect(entityTableConfigProblem({ ...base, lookups: { whois: true } })).toMatch(/Unknown Polaris lookup "whois"/);
    expect(entityTableConfigProblem({ ...base, lookups: { dns: "yes" } })).toMatch(/true or false/);
    expect(entityTableConfigProblem({ columns: [], lookups: { dns: true } })).toMatch(/need an address column/);
    // All unticked is fine without an address column.
    expect(entityTableConfigProblem({ columns: [], lookups: { dns: false } })).toBeNull();
  });
});

describe("portSpecAdmits", () => {
  it("matches a port, a range, and admits anything when either side has none", () => {
    expect(portSpecAdmits("443", 443)).toBe(true);
    expect(portSpecAdmits("443", 25)).toBe(false);
    expect(portSpecAdmits("8000-8010", 8005)).toBe(true);
    expect(portSpecAdmits("8000-8010", 8011)).toBe(false);
    expect(portSpecAdmits(null, 443)).toBe(true);
    expect(portSpecAdmits("0", 443)).toBe(true);
    expect(portSpecAdmits("443", null)).toBe(true);
    expect(portSpecAdmits("http", 80)).toBe(true);
  });
});

describe("translationsForRow", () => {
  const gate = { id: "g1", hostname: "hub-fw-01" };
  const hit = (over: Record<string, unknown>) => ({
    gate, device: "hub-fw-01", name: "x", kind: "vip" as const, extip: "203.0.113.10", extport: null, port: null,
    mappedIps: [] as string[], mappedport: null as string | null, realservers: [] as Array<{ ip: string; port: number | null }>, ...over,
  });

  it("publishes a VIP on its mapped address when the port agrees", () => {
    const hits = [
      hit({ name: "web", mappedIps: ["10.0.0.5"], extport: "443", mappedport: "443" }),
      hit({ name: "smtp", mappedIps: ["10.0.0.5"], extport: "25", mappedport: "25" }),
      hit({ name: "static", mappedIps: ["10.0.0.5"] }),
    ];
    expect(translationsForRow({ address: "10.0.0.5", port: 443 }, hits).map((p) => [p.name, p.port])).toEqual([["static", null], ["web", "443"]]);
    // A row with no port takes every translation of the address.
    expect(translationsForRow({ address: "10.0.0.5", port: null }, hits)).toHaveLength(3);
    expect(translationsForRow({ address: null, port: 443 }, hits)).toEqual([]);
  });

  it("publishes a virtual server on a real-server address", () => {
    const hits = [hit({ name: "pool", kind: "virtual-server", realservers: [{ ip: "10.0.0.7", port: 8443 }, { ip: "10.0.0.8", port: 8443 }] })];
    expect(translationsForRow({ address: "10.0.0.8", port: 8443 }, hits).map((p) => [p.name, p.kind, p.port])).toEqual([["pool", "virtual-server", "8443"]]);
    expect(translationsForRow({ address: "10.0.0.8", port: 80 }, hits)).toEqual([]);
  });
});

describe("pickDnsAddresses", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  const hours = (h: number) => new Date(now.getTime() - h * 3_600_000);

  it("asks new and moved addresses first, then the oldest past a day, once each, capped", () => {
    const rows = [
      { address: "10.0.0.1", dnsAddress: "10.0.0.1", dnsCheckedAt: hours(2) },   // fresh: skip
      { address: "10.0.0.2", dnsAddress: "10.0.0.2", dnsCheckedAt: hours(30) },  // stale
      { address: "10.0.0.3", dnsAddress: "10.0.0.3", dnsCheckedAt: hours(48) },  // staler
      { address: "10.0.0.4", dnsAddress: null, dnsCheckedAt: null },              // new
      { address: "10.0.0.5", dnsAddress: "10.0.0.9", dnsCheckedAt: hours(1) },   // moved
      { address: "10.0.0.4", dnsAddress: null, dnsCheckedAt: null },              // same address, another row
      { address: null, dnsAddress: null, dnsCheckedAt: null },
      { address: "not-an-ip", dnsAddress: null, dnsCheckedAt: null },
    ];
    expect(pickDnsAddresses(rows, now)).toEqual(["10.0.0.4", "10.0.0.5", "10.0.0.3", "10.0.0.2"]);
    expect(pickDnsAddresses(rows, now, 2)).toEqual(["10.0.0.4", "10.0.0.5"]);
  });
});

describe("the DNS name across polls", () => {
  const cfg = normalizeEntityTableConfig({ addressSymbol: "a", columns: [], lookups: { dns: true } });
  const t0 = new Date("2026-12-08T11:00:00Z");
  const t1 = new Date("2026-12-08T12:00:00Z");
  const reading = (address: string | null) => ({ rowKey: "vs", label: "vs", address, port: 443, stateRaw: null, state: null, raw: {} });
  const prev = { rowKey: "vs", raw: {}, rawAt: t0, state: null, stateSince: null, firstSeen: t0, dnsName: "portal.example.local", dnsAddress: "10.0.0.5", dnsCheckedAt: t0 };

  it("carries the name while the address holds", () => {
    const [w] = planEntityRowWrites([prev], [reading("10.0.0.5")], cfg, t1);
    expect([w.dnsName, w.dnsAddress, w.dnsCheckedAt]).toEqual(["portal.example.local", "10.0.0.5", t0]);
  });

  it("drops it when the address moves or goes, so the pass asks again", () => {
    for (const addr of ["10.0.0.6", null]) {
      const [w] = planEntityRowWrites([prev], [reading(addr)], cfg, t1);
      expect([w.dnsName, w.dnsAddress, w.dnsCheckedAt]).toEqual([null, null, null]);
    }
    const [fresh] = planEntityRowWrites([], [reading("10.0.0.5")], cfg, t1);
    expect(fresh.dnsName).toBeNull();
  });
});
