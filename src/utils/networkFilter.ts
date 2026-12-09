/**
 * src/utils/networkFilter.ts — Auto-Registration's address matching (business
 * rule 212(d)). Pure.
 *
 * Two jobs:
 *   1. `networkMatchesFilter` / `selectNetworks` — which networks in IP
 *      management a "Which networks?" condition tree selects. The tree is the
 *      automations' AND/OR builder over one field, `network`, with the subnet
 *      operators (within CIDR / within range / named, each with its "not").
 *   2. `buildAddressMatcher` — the sign-in test: is this browser's address
 *      inside any of a list of CIDRs, single addresses or ranges? Built once
 *      per list (the caller caches it), then a binary search per address, so
 *      a few thousand discovered networks cost nothing per request.
 *
 * WHAT "within" MEANS FOR A NETWORK. A network is within a CIDR or a range when
 * every address of it is. A single address (a bare IP, a /32, or a one-address
 * range) also selects the network that HOLDS it, so typing a known address
 * picks its network rather than nothing.
 */

import type { ScopeConditionGroup, ScopeConditionRule } from "../services/notificationTypes/scopeConditions.js";
import { isValidIpAddress, isValidIpv4, parseIpv4Range, unwrapMappedIpv4 } from "./cidr.js";
import { ipMatchesAllowlist } from "./ipAllowlist.js";
import { compileWildcard } from "./wildcard.js";

export interface FilterNetwork {
  cidr: string;
  name: string;
}

interface Span {
  lo: number;
  hi: number;
}

function ipv4ToInt(ip: string): number | null {
  if (!isValidIpv4(ip)) return null;
  const o = ip.split(".").map(Number);
  return ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];
}

/** An IPv4 CIDR (or a bare IPv4 address, read as /32) as an inclusive span. */
function ipv4CidrSpan(raw: string): Span | null {
  const [addr, lenStr] = raw.trim().split("/");
  const base = ipv4ToInt(addr ?? "");
  if (base === null) return null;
  const len = lenStr === undefined ? 32 : Number(lenStr);
  if (!Number.isInteger(len) || len < 0 || len > 32) return null;
  const mask = len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
  const lo = (base & mask) >>> 0;
  return { lo, hi: (lo | (~mask >>> 0)) >>> 0 };
}

/** An IPv4 range "a-b" (or "a-50", last octet) as an inclusive span. */
function ipv4RangeSpan(raw: string): Span | null {
  const r = parseIpv4Range(raw);
  if (!r) return null;
  const lo = ipv4ToInt(r.first);
  const hi = ipv4ToInt(r.last);
  return lo === null || hi === null ? null : { lo, hi };
}

/** A typed entry — CIDR, single address or range — as a span (IPv4 only). */
export function entrySpan(raw: string): Span | null {
  const e = raw.trim();
  if (e.includes("-")) return ipv4RangeSpan(e);
  return ipv4CidrSpan(e);
}

/** Is the network wholly inside `span`, or is `span` one address the network holds? */
function networkWithin(net: Span, span: Span | null): boolean {
  if (!span) return false;
  if (net.lo >= span.lo && net.hi <= span.hi) return true;
  return span.lo === span.hi && span.lo >= net.lo && span.lo <= net.hi;
}

function ruleMatches(rule: ScopeConditionRule, net: FilterNetwork, span: Span | null): boolean {
  const v = (rule.value ?? "").trim();
  switch (rule.operator) {
    case "inCidr":
    case "notInCidr": {
      const hit = !!span && networkWithin(span, ipv4CidrSpan(v));
      return rule.operator === "notInCidr" ? !hit : hit;
    }
    case "inRange":
    case "notInRange": {
      const hit = !!span && networkWithin(span, ipv4RangeSpan(v));
      return rule.operator === "notInRange" ? !hit : hit;
    }
    case "inSubnetNamed":
    case "notInSubnetNamed": {
      let hit = false;
      try {
        hit = compileWildcard(v.toLowerCase()).test((net.name ?? "").toLowerCase());
      } catch {
        hit = false;
      }
      return rule.operator === "notInSubnetNamed" ? !hit : hit;
    }
    default:
      return false;
  }
}

function evaluate(group: ScopeConditionGroup, net: FilterNetwork, span: Span | null): boolean {
  const results = group.children.map((c) =>
    "op" in c ? evaluate(c as ScopeConditionGroup, net, span) : ruleMatches(c as ScopeConditionRule, net, span),
  );
  switch (group.op) {
    case "and": return results.every(Boolean);
    case "or": return results.some(Boolean);
    case "none": return !results.some(Boolean);
    case "notAll": return !results.every(Boolean);
    default: return false;
  }
}

/** Does the "Which networks?" tree select this network? IPv6 networks match only by name. */
export function networkMatchesFilter(filter: ScopeConditionGroup, net: FilterNetwork): boolean {
  return evaluate(filter, net, ipv4CidrSpan(net.cidr));
}

/** The networks a filter selects; `null` = every network. Keeps the input order. */
export function selectNetworks<T extends FilterNetwork>(nets: readonly T[], filter: ScopeConditionGroup | null): T[] {
  return filter ? nets.filter((n) => networkMatchesFilter(filter, n)) : [...nets];
}

/**
 * A matcher over CIDRs, single addresses and IPv4 ranges. IPv4 entries are
 * merged into sorted spans and searched in O(log n); IPv6 entries (rare: an
 * IPv6 network in IP management) fall back to the allowlist matcher.
 */
export function buildAddressMatcher(entries: readonly string[]): (ip: string | undefined) => boolean {
  const spans: Span[] = [];
  const v6: string[] = [];
  for (const raw of entries) {
    const e = String(raw ?? "").trim();
    if (!e) continue;
    const s = entrySpan(e);
    if (s) spans.push(s);
    else if (e.includes(":")) v6.push(e);
  }
  spans.sort((a, b) => a.lo - b.lo);
  const merged: Span[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.lo <= last.hi + 1) last.hi = Math.max(last.hi, s.hi);
    else merged.push({ ...s });
  }
  return (ip) => {
    if (!ip) return false;
    const addr = unwrapMappedIpv4(ip.trim());
    if (!isValidIpAddress(addr)) return false;
    const n = ipv4ToInt(addr);
    if (n === null) return v6.length > 0 && ipMatchesAllowlist(addr, v6);
    let lo = 0;
    let hi = merged.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = merged[mid]!;
      if (n < s.lo) hi = mid - 1;
      else if (n > s.hi) lo = mid + 1;
      else return true;
    }
    return false;
  };
}
