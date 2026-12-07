/**
 * src/utils/oidIndex.ts — Reads a table row's OID index suffix as the values
 * its MIB's INDEX clause names (SMIv2, RFC 2578 §7.7).
 *
 * A row of `cfdmiHbaPortTable` is addressed as `101.16.0.92.186.44.255.156.114.16.0.…`:
 * INDEX { vsanIndex, cfdmiHbaInfoId, cfdmiHbaPortId } packs a VSAN number and
 * two 8-byte WWNs into one dotted run. Showing that run as "the index" tells an
 * operator nothing, so a table widget shows each INDEX object as its own column,
 * decoded by its type:
 *
 *   integer types           one arc
 *   IpAddress               four arcs
 *   OCTET STRING (SIZE(n))  n arcs (one per byte), no length
 *   other OCTET STRING      a length arc, then that many byte arcs
 *   OBJECT IDENTIFIER       a length arc, then that many arcs
 *   IMPLIED last object     every remaining arc, no length
 *
 * Types reach their base through TEXTUAL-CONVENTIONs, looked up by the caller
 * (the uploaded and bundled MIBs) and then in the well-known table below, so a
 * TC module the operator never uploaded (CISCO-ST-TC, SNMPv2-TC) still decodes.
 */

import { compileSafeRegex } from "./safeRegex.js";

// Whole-file scan: RE2 (business rule 116(c)).
const TYPE_ASSIGN_RE = compileSafeRegex(String.raw`\b([A-Z][\w-]*)\s*::=\s*`);
const MACRO_RE = /^(OBJECT-TYPE|MODULE-IDENTITY|OBJECT-IDENTITY|NOTIFICATION-TYPE|OBJECT-GROUP|NOTIFICATION-GROUP|MODULE-COMPLIANCE|AGENT-CAPABILITIES|TRAP-TYPE|TEXTUAL-CONVENTION)\b/;

type IndexDisplay ="auto" | "text" | "hex" | "mac";

export type IndexSpec =
  | { kind: "integer"; enumValues?: Array<{ label: string; value: number }> }
  | { kind: "ipAddress" }
  | { kind: "fixedOctets"; size: number; display: IndexDisplay }
  | { kind: "octets"; implied: boolean; display: IndexDisplay }
  | { kind: "oid"; implied: boolean }
  | { kind: "unknown" };

export interface IndexColumn {
  name: string;
  spec: IndexSpec;
}

/**
 * Well-known TEXTUAL-CONVENTIONs, as the SYNTAX they refine. Consulted after
 * the operator's own MIBs, so an uploaded definition always wins.
 */
const WELL_KNOWN_TCS: Record<string, string> = {
  DisplayString:          "OCTET STRING (SIZE (0..255))",
  SnmpAdminString:        "OCTET STRING (SIZE (0..255))",
  PhysAddress:            "OCTET STRING",
  MacAddress:             "OCTET STRING (SIZE (6))",
  TruthValue:             "INTEGER { true(1), false(2) }",
  RowStatus:              "INTEGER",
  StorageType:            "INTEGER",
  TimeStamp:              "TimeTicks",
  TimeInterval:           "INTEGER",
  DateAndTime:            "OCTET STRING",
  InterfaceIndex:         "Integer32",
  InterfaceIndexOrZero:   "Integer32",
  InetAddressType:        "INTEGER { unknown(0), ipv4(1), ipv6(2), ipv4z(3), ipv6z(4), dns(16) }",
  InetAddress:            "OCTET STRING",
  InetPortNumber:         "Unsigned32",
  InetVersion:            "INTEGER",
  PhysicalIndex:          "Integer32",
  VlanIndex:              "Unsigned32",
  VlanId:                 "Integer32",
  PortList:               "OCTET STRING",
  // Cisco storage TCs (CISCO-ST-TC): WWNs and FC addresses are fixed-width.
  VsanIndex:              "Unsigned32",
  FcNameId:               "OCTET STRING (SIZE (8))",
  FcNameIdOrZero:         "OCTET STRING",
  FcAddressId:            "OCTET STRING (SIZE (3))",
  FcIfIndex:              "Integer32",
};

const INTEGER_RE = /^(INTEGER|Integer32|Unsigned32|Gauge32|Gauge|Counter32|Counter64|Counter|TimeTicks)\b/;

function parseEnum(syntax: string): Array<{ label: string; value: number }> | undefined {
  const m = syntax.match(/\{([^{}]+)\}/);
  if (!m) return undefined;
  const out: Array<{ label: string; value: number }> = [];
  for (const mm of m[1].matchAll(/([A-Za-z][A-Za-z0-9-]*)\s*\(\s*(-?\d+)\s*\)/g)) {
    out.push({ label: mm[1], value: parseInt(mm[2], 10) });
  }
  return out.length ? out : undefined;
}

/** The single fixed size of a `(SIZE (n))` constraint, or null for a range / list / none. */
function fixedSize(syntax: string): number | null {
  const m = syntax.match(/\bSIZE\s*\(\s*([^()]*)\)/i);
  if (!m) return null;
  const body = m[1].trim();
  return /^\d+$/.test(body) ? parseInt(body, 10) : null;
}

/**
 * The index spec for one INDEX object's SYNTAX. `lookupTc` maps a type name to
 * its SYNTAX from the operator's MIBs; the well-known table backs it.
 */
export function indexSpecFromSyntax(
  syntax: string | null,
  lookupTc: (name: string) => string | null,
  implied = false,
  depth = 0,
): IndexSpec {
  if (!syntax || depth > 8) return { kind: "unknown" };
  const s = syntax.replace(/\s+/g, " ").trim();
  if (INTEGER_RE.test(s)) {
    const enumValues = parseEnum(s);
    return enumValues ? { kind: "integer", enumValues } : { kind: "integer" };
  }
  if (/^IpAddress\b/.test(s)) return { kind: "ipAddress" };
  if (/^OBJECT IDENTIFIER\b/.test(s)) return { kind: "oid", implied };
  if (/^(OCTET STRING|BITS)\b/.test(s)) {
    const size = fixedSize(s);
    return size !== null && !implied ? { kind: "fixedOctets", size, display: "auto" } : { kind: "octets", implied, display: "auto" };
  }
  const name = s.match(/^([A-Za-z][\w-]*)/)?.[1];
  if (!name) return { kind: "unknown" };
  const base = lookupTc(name) ?? WELL_KNOWN_TCS[name] ?? null;
  const inner = indexSpecFromSyntax(base, lookupTc, implied, depth + 1);
  // A refinement on the use site (`SnmpAdminString (SIZE (8))`) narrows the TC.
  if (inner.kind === "octets" && !implied) {
    const size = fixedSize(s);
    if (size !== null) return { kind: "fixedOctets", size, display: displayFor(name) };
  }
  if (inner.kind === "fixedOctets" || inner.kind === "octets") {
    return { ...inner, display: inner.display === "auto" ? displayFor(name) : inner.display };
  }
  return inner;
}

function displayFor(tcName: string): IndexDisplay {
  if (tcName === "DisplayString" || tcName === "SnmpAdminString") return "text";
  if (tcName === "MacAddress" || tcName === "PhysAddress") return "mac";
  if (/^Fc(NameId|AddressId)/.test(tcName) || tcName === "PortList") return "hex";
  return "auto";
}

/** The arcs each fixed-width spec consumes; null when it depends on the data. */
function fixedWidth(spec: IndexSpec): number | null {
  if (spec.kind === "integer") return 1;
  if (spec.kind === "ipAddress") return 4;
  if (spec.kind === "fixedOctets") return spec.size;
  return null;
}

/**
 * Splits an index suffix into one arc run per column. null when the suffix does
 * not fit the columns exactly (wrong MIB, a short row): a guess would label the
 * wrong bytes. An `unknown` column takes the rest when it is last, the width the
 * fixed columns after it leave when it is not, else one arc.
 */
export function splitOidIndex(suffix: string, columns: IndexSpec[]): number[][] | null {
  const raw = String(suffix ?? "").replace(/^\./, "");
  if (!raw || columns.length === 0) return null;
  const arcs = raw.split(".");
  if (!arcs.every((a) => /^\d+$/.test(a))) return null;
  const nums = arcs.map(Number);
  const out: number[][] = [];
  let pos = 0;
  for (let i = 0; i < columns.length; i++) {
    const spec = columns[i]!;
    const left = nums.length - pos;
    const last = i === columns.length - 1;
    let take: number;
    let skip = 0;
    switch (spec.kind) {
      case "integer":     take = 1; break;
      case "ipAddress":   take = 4; break;
      case "fixedOctets": take = spec.size; break;
      case "octets":
      case "oid":
        if (spec.implied && last) { take = left; break; }
        if (left < 1) return null;
        skip = 1;
        take = nums[pos]!;
        break;
      case "unknown": {
        if (last) { take = left; break; }
        const after = columns.slice(i + 1).map(fixedWidth);
        take = after.every((w) => w !== null) ? left - after.reduce<number>((a, w) => a + (w ?? 0), 0) : 1;
        break;
      }
    }
    if (take < 0 || pos + skip + take > nums.length) return null;
    if (take === 0 && spec.kind !== "octets" && spec.kind !== "oid") return null;
    out.push(nums.slice(pos + skip, pos + skip + take));
    pos += skip + take;
  }
  return pos === nums.length ? out : null;
}

function hex(bytes: number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join(":");
}

function printable(bytes: number[]): boolean {
  return bytes.length > 0 && bytes.every((b) => b >= 32 && b <= 126);
}

/** One column's arcs as the value they encode. */
export function formatIndexPart(arcs: number[], spec: IndexSpec): string {
  switch (spec.kind) {
    case "integer": {
      const v = arcs[0]!;
      const label = spec.enumValues?.find((e) => e.value === v)?.label;
      return label ?? String(v);
    }
    case "ipAddress":
      return arcs.join(".");
    case "oid":
      return arcs.join(".");
    case "fixedOctets":
    case "octets": {
      if (arcs.some((b) => b > 255)) return arcs.join(".");
      if (arcs.length === 0) return "";
      if (spec.display === "text") return String.fromCharCode(...arcs);
      if (spec.display === "auto" && printable(arcs) && arcs.length > 1) return String.fromCharCode(...arcs);
      return hex(arcs);
    }
    case "unknown": {
      // A length-prefixed printable run reads as the name it is.
      if (arcs.length > 2 && arcs[0] === arcs.length - 1 && printable(arcs.slice(1))) return String.fromCharCode(...arcs.slice(1));
      return arcs.join(".");
    }
  }
}

/** The index suffix as one decoded value per column, or null when it does not fit them. */
export function decodeOidIndex(suffix: string, columns: IndexColumn[]): string[] | null {
  const parts = splitOidIndex(suffix, columns.map((c) => c.spec));
  if (!parts) return null;
  return parts.map((arcs, i) => formatIndexPart(arcs, columns[i]!.spec));
}

/**
 * The SYNTAX of each type assignment in a MIB's text: TEXTUAL-CONVENTIONs
 * (`Name ::= TEXTUAL-CONVENTION … SYNTAX <type>`) and plain SMIv1 aliases
 * (`Name ::= OCTET STRING (SIZE (8))`). `text` must already be comment-stripped.
 */
export function parseTypeAssignments(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of TYPE_ASSIGN_RE.execAll(text)) {
    const name = m[1] as string;
    const after = m.index + (m[0] as string).length;
    if (/^(BEGIN|SEQUENCE|CHOICE)\b/.test(text.slice(after, after + 10))) continue;
    if (text.startsWith("TEXTUAL-CONVENTION", after)) {
      // The SYNTAX of this TC: its last clause, before the next assignment.
      const next = text.indexOf("::=", after);
      const body = next < 0 ? text.slice(after) : text.slice(after, next);
      const s = body.search(/\bSYNTAX\b/);
      if (s < 0) continue;
      const syntax = scanType(body.slice(s + "SYNTAX".length));
      if (syntax) out.set(name, syntax);
      continue;
    }
    const syntax = scanType(text.slice(after, after + 400));
    if (syntax && !MACRO_RE.test(syntax)) out.set(name, syntax);
  }
  return out;
}

/**
 * One type expression from the start of `s`: a type name (two words for OCTET
 * STRING / OBJECT IDENTIFIER, optionally after an `[APPLICATION n] IMPLICIT`
 * tag) and the balanced `( … )` / `{ … }` groups that follow it.
 */
export function scanType(s: string): string | null {
  let rest = s.replace(/^\s+/, "").replace(/^\[[^\]]*\]\s*(IMPLICIT\s+)?/, "");
  const head = rest.match(/^(OCTET\s+STRING|OBJECT\s+IDENTIFIER|[A-Za-z][\w-]*)/);
  if (!head) return null;
  let out = head[1]!.replace(/\s+/g, " ");
  rest = rest.slice(head[0].length);
  for (;;) {
    const lead = rest.match(/^\s*/)![0].length;
    const open = rest[lead];
    if (open !== "(" && open !== "{") break;
    const close = open === "(" ? ")" : "}";
    let depth = 0;
    let end = -1;
    for (let i = lead; i < rest.length; i++) {
      if (rest[i] === open) depth++;
      else if (rest[i] === close && --depth === 0) { end = i; break; }
    }
    if (end < 0) break;
    out += " " + rest.slice(lead, end + 1).replace(/\s+/g, " ");
    rest = rest.slice(end + 1);
  }
  return out;
}
