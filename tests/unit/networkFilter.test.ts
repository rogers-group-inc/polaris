/**
 * tests/unit/networkFilter.test.ts — rule 212(d), Auto-Registration's
 * "Discovered networks": which networks a "Which networks?" tree selects
 * (within CIDR / range, named, their "not"s, AND/OR/none/notAll), and the
 * sign-in matcher over CIDRs, single addresses and ranges.
 */

import { describe, it, expect } from "vitest";
import { buildAddressMatcher, networkMatchesFilter, selectNetworks } from "../../src/utils/networkFilter.js";
import type { ScopeConditionGroup } from "../../src/services/notificationTypes/scopeConditions.js";

const NETS = [
  { cidr: "10.20.0.0/16", name: "Plant 12 office" },
  { cidr: "10.41.0.0/22", name: "Plant 14 office" },
  { cidr: "10.60.0.0/16", name: "Data centre" },
  { cidr: "172.22.128.0/24", name: "Lab" },
  { cidr: "192.168.50.0/24", name: "Plant 12 guest Wi-Fi" },
  { cidr: "2001:db8::/48", name: "IPv6 core" },
];
const rule = (operator: string, value: string) => ({ field: "network", operator, value });
const pick = (f: ScopeConditionGroup | null) => selectNetworks(NETS, f).map((n) => n.cidr);

describe("networkMatchesFilter", () => {
  it("within CIDR: the whole network inside; an address picks the network holding it", () => {
    expect(pick({ op: "and", children: [rule("inCidr", "10.0.0.0/8")] })).toEqual(["10.20.0.0/16", "10.41.0.0/22", "10.60.0.0/16"]);
    expect(pick({ op: "and", children: [rule("inCidr", "10.60.4.25")] })).toEqual(["10.60.0.0/16"]);
    // A CIDR narrower than a network does not select it.
    expect(pick({ op: "and", children: [rule("inCidr", "10.20.4.0/24")] })).toEqual([]);
  });

  it("within range, with the short form", () => {
    expect(pick({ op: "and", children: [rule("inRange", "192.168.50.0-192.168.50.255")] })).toEqual(["192.168.50.0/24"]);
    expect(pick({ op: "and", children: [rule("inRange", "10.41.0.0-10.41.3.255")] })).toEqual(["10.41.0.0/22"]);
    // A range narrower than a network does not select it; a one-address range picks its network.
    expect(pick({ op: "and", children: [rule("inRange", "10.41.0.10-60")] })).toEqual([]);
    expect(pick({ op: "and", children: [rule("inRange", "10.41.0.10-10")] })).toEqual(["10.41.0.0/22"]);
  });

  it("named: wildcards, case-blind; IPv6 networks match by name only", () => {
    expect(pick({ op: "and", children: [rule("inSubnetNamed", "plant*")] })).toEqual(["10.20.0.0/16", "10.41.0.0/22", "192.168.50.0/24"]);
    expect(pick({ op: "and", children: [rule("inSubnetNamed", "IPv6*")] })).toEqual(["2001:db8::/48"]);
    expect(pick({ op: "and", children: [rule("inCidr", "0.0.0.0/1")] })).not.toContain("2001:db8::/48");
  });

  it("not conditions exclude; AND / OR / none / notAll", () => {
    const notGuestNotLab: ScopeConditionGroup = { op: "and", children: [rule("notInSubnetNamed", "*guest*"), rule("notInCidr", "172.22.128.0/24")] };
    expect(pick(notGuestNotLab)).toEqual(["10.20.0.0/16", "10.41.0.0/22", "10.60.0.0/16", "2001:db8::/48"]);
    expect(pick({ op: "or", children: [rule("inSubnetNamed", "Lab"), rule("inCidr", "10.60.0.0/16")] })).toEqual(["10.60.0.0/16", "172.22.128.0/24"]);
    expect(pick({ op: "none", children: [rule("inCidr", "10.0.0.0/8")] })).toEqual(["172.22.128.0/24", "192.168.50.0/24", "2001:db8::/48"]);
    expect(pick({ op: "notAll", children: [rule("inCidr", "10.0.0.0/8"), rule("inSubnetNamed", "Plant*")] })).toEqual([
      "10.60.0.0/16", "172.22.128.0/24", "192.168.50.0/24", "2001:db8::/48",
    ]);
    // Nested groups.
    const nested: ScopeConditionGroup = { op: "and", children: [rule("inCidr", "10.0.0.0/8"), { op: "or", children: [rule("inSubnetNamed", "Data*"), rule("inSubnetNamed", "*14*")] }] };
    expect(pick(nested)).toEqual(["10.41.0.0/22", "10.60.0.0/16"]);
  });

  it("null selects every network; an empty OR selects none", () => {
    expect(pick(null)).toHaveLength(NETS.length);
    expect(pick({ op: "or", children: [] })).toEqual([]);
    expect(networkMatchesFilter({ op: "and", children: [rule("inCidr", "not-a-cidr")] }, NETS[0]!)).toBe(false);
  });
});

describe("buildAddressMatcher", () => {
  const match = buildAddressMatcher(["10.20.0.0/16", "10.60.4.25", "10.41.0.10-10.41.0.60", "10.20.255.0/24", "2001:db8::/48"]);

  it("CIDRs, single addresses and ranges, inclusive at both ends", () => {
    expect(match("10.20.4.17")).toBe(true);
    expect(match("10.60.4.25")).toBe(true);
    expect(match("10.60.4.26")).toBe(false);
    expect(match("10.41.0.10")).toBe(true);
    expect(match("10.41.0.60")).toBe(true);
    expect(match("10.41.0.61")).toBe(false);
    expect(match("192.168.1.1")).toBe(false);
  });

  it("an IPv4-mapped address, IPv6, and junk", () => {
    expect(match("::ffff:10.20.0.1")).toBe(true);
    expect(match("2001:db8:0:1::5")).toBe(true);
    expect(match("2001:db9::1")).toBe(false);
    expect(match(undefined)).toBe(false);
    expect(match("not an ip")).toBe(false);
    expect(buildAddressMatcher([])("10.0.0.1")).toBe(false);
  });

  it("stays fast over thousands of networks", () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `10.${(i >> 8) & 255}.${i & 255}.0/24`);
    const t0 = performance.now();
    const m = buildAddressMatcher(many);
    for (let i = 0; i < 10_000; i++) m(`10.${i & 255}.${(i * 7) & 255}.9`);
    expect(m("10.3.4.5")).toBe(true);
    expect(m("11.0.0.1")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});
