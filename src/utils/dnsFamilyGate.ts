/**
 * src/utils/dnsFamilyGate.ts — while IPv6 is off, the process sends no AAAA
 * query through the system resolver (business rule 128(e)).
 *
 * Every outbound connection Polaris opens to a NAME — global fetch, userland
 * undici (with or without a dispatcher), node:http(s), net, tls, ldapts, ssh2,
 * net-snmp — and every explicit `dns.lookup` / `dns.promises.lookup` ends in
 * Node's `dns.lookup`, which asks getaddrinfo with family 0 and no
 * AI_ADDRCONFIG (fetch passes `hints: 0`): glibc then sends an A AND an AAAA
 * query for every name, whatever the install's IPv6 switch says. Threading
 * `family: 4` through each transport would miss the next one somebody adds,
 * so this wraps the one function they all reach:
 *
 *   - family unspecified (0 / undefined) → `family: 4`: the A query only;
 *   - family 6 asked explicitly → refused with ENOTFOUND, no query sent;
 *   - family 4, and an IP literal (Node answers a literal itself) → unchanged.
 *
 * It does NOT cover the c-ares `dns.Resolver` (`resolve6`) or DoH / DoT, which
 * Polaris drives itself — dnsService gates those — nor a spawned binary that
 * resolves on its own (`ping` gets `-4` from icmpPing via `ipv4OnlyLookups`).
 *
 * The predicate is read on every lookup, so a Server Settings toggle takes
 * effect as soon as the process's ipv6 cache refreshes (rule 128(a)). Installed
 * once per process by `ipv6GateService.installIpv6DnsGate` from src/index.ts,
 * before app.js loads; `syncBuiltinESMExports` carries the wrapper into named
 * ESM imports (`import { lookup } from "node:dns/promises"`).
 */

import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";

type LookupFn = typeof dns.lookup;
type PromisesLookupFn = typeof dns.promises.lookup;

let ipv4Only: () => boolean = () => false;
let installed: { lookup: LookupFn; promisesLookup: PromisesLookupFn } | null = null;

/** Should a lookup ask for IPv4 only right now? False until the gate is installed. */
export function ipv4OnlyLookups(): boolean {
  try {
    return ipv4Only();
  } catch {
    return false;
  }
}

/**
 * The options a lookup should run with, or "refuse" for an explicit IPv6-only
 * lookup while IPv4-only. Accepts every shape `dns.lookup` takes as its second
 * argument (undefined, a family number, an options object). Pure — exported for tests.
 */
export function gatedLookupOptions(options: unknown, v4Only: boolean): dns.LookupOptions | "refuse" {
  const opts: dns.LookupOptions =
    typeof options === "number" ? { family: options }
      : options && typeof options === "object" ? { ...(options as dns.LookupOptions) }
        : {};
  if (!v4Only) return opts;
  const fam = opts.family as unknown;
  if (fam === 6 || fam === "IPv6") return "refuse";
  return { ...opts, family: 4 };
}

function refusal(hostname: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname} (IPv6 is switched off)`), {
    code: "ENOTFOUND",
    syscall: "getaddrinfo",
    hostname,
  });
}

/**
 * Wrap `dns.lookup` and `dns.promises.lookup` so they read `isIpv4Only()` on
 * every call. Idempotent: a second install only replaces the predicate.
 */
export function installDnsFamilyGate(isIpv4Only: () => boolean): void {
  ipv4Only = isIpv4Only;
  if (installed) return;
  const origLookup = dns.lookup;
  const origPromisesLookup = dns.promises.lookup;
  installed = { lookup: origLookup, promisesLookup: origPromisesLookup };

  const gated = function lookup(this: unknown, hostname: string, options: unknown, callback?: unknown) {
    if (typeof options === "function") {
      callback = options;
      options = undefined;
    }
    const opts = gatedLookupOptions(options, ipv4OnlyLookups());
    if (opts === "refuse") {
      const err = refusal(hostname);
      process.nextTick(() => (callback as (e: NodeJS.ErrnoException) => void)(err));
      return {};
    }
    return (origLookup as any).call(this, hostname, opts, callback);
  };
  const gatedPromises = function lookup(this: unknown, hostname: string, options?: unknown) {
    const opts = gatedLookupOptions(options, ipv4OnlyLookups());
    if (opts === "refuse") return Promise.reject(refusal(hostname));
    return (origPromisesLookup as any).call(this, hostname, opts);
  };

  (dns as any).lookup = gated;
  (dns.promises as any).lookup = gatedPromises;
  syncBuiltinESMExports();
}

/** Tests only: put the original lookups back and forget the predicate. */
export function _uninstallDnsFamilyGateForTests(): void {
  ipv4Only = () => false;
  if (!installed) return;
  (dns as any).lookup = installed.lookup;
  (dns.promises as any).lookup = installed.promisesLookup;
  installed = null;
  syncBuiltinESMExports();
}
