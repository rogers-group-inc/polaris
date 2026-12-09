/**
 * tests/unit/entityRowReservationService.test.ts
 *
 * Business rule 218 — a table-with-history widget's rows' addresses as
 * virtual_server reservations, decided by the pure planner:
 *   - a free address, or one held by a dns_resolved / observed row, is
 *     reserved (the placeholder replaced silently);
 *   - a VIP, or a manual row already naming the virtual server, is stamped;
 *   - any other holder raises an "address in use" card — takeable only for a
 *     manual or DHCP row — and a rejected card is not raised again;
 *   - several rows on one address are one reservation with several holders;
 *   - a reservation is released when no row reports the address, but never
 *     while its table is too stale to judge.
 */

import { describe, it, expect } from "vitest";
import { planVirtualServerReservations, type AddressWant, type HolderRow, type ServerHolder, type PlanInput } from "../../src/services/entityRowReservationService.js";
import { normalizeEntityTableConfig, entityTableConfigProblem } from "../../src/utils/entityTable.js";

const ns1 = (rowKey: string, port: number | null = 443): ServerHolder => ({ assetId: "ns1", assetName: "ns-01", widgetId: "w", widgetName: "Virtual Servers", rowKey, label: rowKey, port });
const ns2 = (rowKey: string): ServerHolder => ({ ...ns1(rowKey), assetId: "ns2", assetName: "ns-02" });
const want = (address: string, holders: ServerHolder[], hostname = holders[0].label): AddressWant => ({ address, hostname, holders });
const row = (id: string, ip: string, sourceType: string, over: Partial<HolderRow> = {}): HolderRow =>
  ({ id, subnetId: "net", ipAddress: ip, sourceType, hostname: null, serverInfo: null, ...over });

function plan(over: Partial<PlanInput>) {
  return planVirtualServerReservations({ wants: [], unknown: new Set(), context: new Map(), existing: [], claims: [], ...over });
}

describe("the reserve setting", () => {
  it("is off unless true, and off without an address column", () => {
    expect(normalizeEntityTableConfig({ addressSymbol: "a", columns: [] }).reserveAddresses).toBe(false);
    expect(normalizeEntityTableConfig({ addressSymbol: "a", columns: [], reserveAddresses: "yes" }).reserveAddresses).toBe(false);
    expect(normalizeEntityTableConfig({ addressSymbol: "a", columns: [], reserveAddresses: true }).reserveAddresses).toBe(true);
    expect(normalizeEntityTableConfig({ columns: [], reserveAddresses: true }).reserveAddresses).toBe(false);
  });

  it("is refused when malformed or without an address column", () => {
    expect(entityTableConfigProblem({ addressSymbol: "a", columns: [], reserveAddresses: true })).toBeNull();
    expect(entityTableConfigProblem({ addressSymbol: "a", columns: [], reserveAddresses: 1 })).toMatch(/true or false/);
    expect(entityTableConfigProblem({ columns: [], reserveAddresses: true })).toMatch(/needs an address column/);
    expect(entityTableConfigProblem({ columns: [], reserveAddresses: false })).toBeNull();
  });
});

describe("planVirtualServerReservations", () => {
  it("reserves a free address, and replaces a DNS-resolved or observed placeholder silently", () => {
    const dns = row("d", "10.0.0.6", "dns_resolved");
    const p = plan({
      wants: [want("10.0.0.5", [ns1("vs_web")]), want("10.0.0.6", [ns1("vs_api")]), want("192.0.2.9", [ns1("vs_out")])],
      context: new Map([["10.0.0.5", { subnetId: "net", holder: null }], ["10.0.0.6", { subnetId: "net", holder: dns }]]),
    });
    expect(p.create.map((c) => [c.ipAddress, c.hostname, c.replace?.id ?? null])).toEqual([["10.0.0.5", "vs_web", null], ["10.0.0.6", "vs_api", "d"]]);
    // 192.0.2.9 is in no network: nothing to do.
    expect(p.raise).toEqual([]);
  });

  it("keeps one reservation for an HA pair, and rewrites it only when its holders or name change", () => {
    const pair = [ns1("vs_web"), ns2("vs_web")];
    const held = row("v", "10.0.0.5", "virtual_server", { hostname: "vs_web", serverInfo: { holders: pair } });
    const ctx = new Map([["10.0.0.5", { subnetId: "net", holder: held }]]);
    expect(plan({ wants: [want("10.0.0.5", pair)], context: ctx, existing: [held] }).update).toEqual([]);
    const renamed = plan({ wants: [want("10.0.0.5", pair, "portal.example.local")], context: ctx, existing: [held] });
    expect(renamed.update.map((u) => [u.id, u.hostname])).toEqual([["v", "portal.example.local"]]);
    const oneLeft = plan({ wants: [want("10.0.0.5", [ns1("vs_web")])], context: ctx, existing: [held] });
    expect(oneLeft.update[0].serverInfo.holders.map((h) => h.assetName)).toEqual(["ns-01"]);
  });

  it("stamps a VIP and a manual row that already names the virtual server, with no card", () => {
    const vip = row("p", "10.0.0.5", "vip");
    const named = row("m", "10.0.0.6", "manual", { hostname: "VS_API" });
    const p = plan({
      wants: [want("10.0.0.5", [ns1("vs_web")]), want("10.0.0.6", [ns1("vs_api")])],
      context: new Map([["10.0.0.5", { subnetId: "net", holder: vip }], ["10.0.0.6", { subnetId: "net", holder: named }]]),
    });
    expect(p.stamp.map((s) => [s.id, s.first])).toEqual([["p", true], ["m", true]]);
    expect(p.raise).toEqual([]);
  });

  it("raises an address-in-use card: takeable for a manual or DHCP holder, not for a device's own address", () => {
    const holders = [row("m", "10.0.0.5", "manual", { hostname: "someone" }), row("r", "10.0.0.6", "dhcp_reservation"), row("i", "10.0.0.7", "interface_ip"), row("x", "10.0.0.8", "external")];
    const p = plan({
      wants: holders.map((h, i) => want(h.ipAddress, [ns1("vs_" + i)])),
      context: new Map(holders.map((h) => [h.ipAddress, { subnetId: "net", holder: h }])),
    });
    expect(p.raise.map((r) => [r.holder.id, r.claim.canTake, r.claim.holderLabel])).toEqual([
      ["m", true, "Manual reservation"], ["r", true, "DHCP reservation"], ["i", false, "Interface IP"], ["x", false, "Another IPAM"],
    ]);
  });

  it("does not raise a card again once rejected, and refreshes a pending one only when it changed", () => {
    const holder = row("m", "10.0.0.5", "manual", { hostname: "someone" });
    const ctx = new Map([["10.0.0.5", { subnetId: "net", holder }]]);
    const w = want("10.0.0.5", [ns1("vs_web")]);
    expect(plan({ wants: [w], context: ctx, claims: [{ id: "c", reservationId: "m", status: "rejected", addressClaim: null }] }).raise).toEqual([]);
    const claim = { subnetId: "net", ipAddress: "10.0.0.5", hostname: "vs_web", holders: w.holders, holderSourceType: "manual", holderLabel: "Manual reservation", canTake: true };
    const same = plan({ wants: [w], context: ctx, claims: [{ id: "c", reservationId: "m", status: "pending", addressClaim: claim }] });
    expect([same.raise, same.retire]).toEqual([[], []]);
    const moved = plan({ wants: [want("10.0.0.5", [ns1("vs_web")], "web.example.local")], context: ctx, claims: [{ id: "c", reservationId: "m", status: "pending", addressClaim: claim }] });
    expect(moved.raise.map((r) => r.pendingId)).toEqual(["c"]);
  });

  it("releases and un-stamps what no row reports, retires its cards, and holds everything a stale table vouches for", () => {
    const vs = row("v", "10.0.0.5", "virtual_server", { serverInfo: { holders: [ns1("vs_old")] } });
    const stamped = row("p", "10.0.0.6", "vip", { serverInfo: { holders: [ns1("vs_gone")] } });
    const claim = { subnetId: "net", ipAddress: "10.0.0.7", hostname: "x", holders: [ns1("vs_x")], holderSourceType: "manual", holderLabel: "Manual reservation", canTake: true };
    const claims = [{ id: "c", reservationId: "m", status: "pending", addressClaim: claim }];
    const fresh = plan({ existing: [vs, stamped], claims });
    expect([fresh.release.map((r) => r.id), fresh.unstamp.map((r) => r.id), fresh.retire]).toEqual([["v"], ["p"], ["c"]]);
    // ns-01's table is over an hour old: the load balancer may simply be unreachable.
    const stale = plan({ existing: [vs, stamped], claims, unknown: new Set(["ns1|w"]) });
    expect([stale.release, stale.unstamp, stale.retire]).toEqual([[], [], []]);
  });

  it("moves a reservation left in a wider network into the network that now holds the address", () => {
    const wide = row("v", "10.0.0.5", "virtual_server", { subnetId: "wide", serverInfo: { holders: [ns1("vs_web")] } });
    const p = plan({ wants: [want("10.0.0.5", [ns1("vs_web")])], context: new Map([["10.0.0.5", { subnetId: "narrow", holder: null }]]), existing: [wide] });
    expect(p.release.map((r) => r.id)).toEqual(["v"]);
    expect(p.create.map((c) => c.subnetId)).toEqual(["narrow"]);
  });
});
