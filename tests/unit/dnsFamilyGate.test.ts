/**
 * tests/unit/dnsFamilyGate.test.ts — business rule 128(e): while IPv6 is off,
 * no system-resolver lookup in the process asks for an AAAA record.
 *
 * The real node:dns module is wrapped (the gate's whole point is to patch the
 * builtin), with the ORIGINAL lookups replaced by spies before install so no
 * query leaves the test. Covers the pure option mapping, every call shape of
 * dns.lookup, dns.promises.lookup, the node:dns/promises module object and a
 * named ESM import of it, the explicit-IPv6 refusal, and a toggle read live.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import dns from "node:dns";
import dnsPromisesModule from "node:dns/promises";
import {
  gatedLookupOptions,
  installDnsFamilyGate,
  ipv4OnlyLookups,
  _uninstallDnsFamilyGateForTests,
} from "../../src/utils/dnsFamilyGate.js";

describe("gatedLookupOptions", () => {
  it("passes options through untouched while IPv6 is on", () => {
    expect(gatedLookupOptions(undefined, false)).toEqual({});
    expect(gatedLookupOptions(6, false)).toEqual({ family: 6 });
    expect(gatedLookupOptions({ all: true, hints: 0 }, false)).toEqual({ all: true, hints: 0 });
  });

  it("asks for IPv4 only while off, keeping the other options", () => {
    expect(gatedLookupOptions(undefined, true)).toEqual({ family: 4 });
    expect(gatedLookupOptions(0, true)).toEqual({ family: 4 });
    expect(gatedLookupOptions({ all: true, hints: 0 }, true)).toEqual({ all: true, hints: 0, family: 4 });
    expect(gatedLookupOptions({ family: 4 }, true)).toEqual({ family: 4 });
  });

  it("refuses an explicit IPv6 lookup while off", () => {
    expect(gatedLookupOptions(6, true)).toBe("refuse");
    expect(gatedLookupOptions({ family: 6 }, true)).toBe("refuse");
    expect(gatedLookupOptions({ family: "IPv6" }, true)).toBe("refuse");
  });
});

describe("installDnsFamilyGate", () => {
  const realLookup = dns.lookup;
  const realPromisesLookup = dns.promises.lookup;
  let off = true;
  let cbSpy: ReturnType<typeof vi.fn>;
  let promSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    off = true;
    cbSpy = vi.fn((_h: string, _o: unknown, cb: (e: null, a: string, f: number) => void) => { cb(null, "192.0.2.1", 4); return {}; });
    promSpy = vi.fn(async () => ({ address: "192.0.2.1", family: 4 }));
    (dns as any).lookup = cbSpy;
    (dns.promises as any).lookup = promSpy;
    installDnsFamilyGate(() => off);
  });

  afterEach(() => {
    _uninstallDnsFamilyGateForTests();
    (dns as any).lookup = realLookup;
    (dns.promises as any).lookup = realPromisesLookup;
  });

  it("forces family 4 on every callback call shape while off", async () => {
    await new Promise<void>((r) => dns.lookup("fmg.example.test", () => r()));
    await new Promise<void>((r) => dns.lookup("fmg.example.test", { all: true, hints: 0 }, () => r()));
    await new Promise<void>((r) => (dns.lookup as any)("fmg.example.test", 0, () => r()));
    expect(cbSpy.mock.calls.map((c) => c[1])).toEqual([
      { family: 4 },
      { all: true, hints: 0, family: 4 },
      { family: 4 },
    ]);
  });

  it("forces family 4 through dns.promises, the node:dns/promises module and a named import", async () => {
    await dns.promises.lookup("vcenter.example.test");
    await dnsPromisesModule.lookup("vcenter.example.test", { all: true });
    const { lookup: named } = await import("node:dns/promises");
    await named("vcenter.example.test");
    expect(promSpy.mock.calls.map((c) => c[1])).toEqual([{ family: 4 }, { all: true, family: 4 }, { family: 4 }]);
  });

  it("refuses an explicit IPv6 lookup without asking the resolver", async () => {
    const err = await new Promise<NodeJS.ErrnoException>((r) => dns.lookup("host.example.test", { family: 6 }, (e) => r(e!)));
    expect(err.code).toBe("ENOTFOUND");
    await expect(dns.promises.lookup("host.example.test", 6)).rejects.toMatchObject({ code: "ENOTFOUND" });
    expect(cbSpy).not.toHaveBeenCalled();
    expect(promSpy).not.toHaveBeenCalled();
  });

  it("reads the switch on every lookup: on leaves the family to the caller", async () => {
    off = false;
    expect(ipv4OnlyLookups()).toBe(false);
    await new Promise<void>((r) => dns.lookup("host.example.test", { all: true }, () => r()));
    await dns.promises.lookup("host.example.test", 6);
    expect(cbSpy.mock.calls[0][1]).toEqual({ all: true });
    expect(promSpy.mock.calls[0][1]).toEqual({ family: 6 });
    off = true;
    expect(ipv4OnlyLookups()).toBe(true);
  });

  it("a predicate that throws reads as on (never blocks a lookup)", async () => {
    installDnsFamilyGate(() => { throw new Error("settings unavailable"); });
    expect(ipv4OnlyLookups()).toBe(false);
    await dns.promises.lookup("host.example.test");
    expect(promSpy.mock.calls[0][1]).toEqual({});
  });
});
