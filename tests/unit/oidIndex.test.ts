import { describe, it, expect } from "vitest";
import {
  decodeOidIndex,
  formatIndexPart,
  indexSpecFromSyntax,
  parseTypeAssignments,
  scanType,
  splitOidIndex,
  type IndexColumn,
} from "../../src/utils/oidIndex.js";
import { indexColumnsFromKnowledge, decodeTableRows } from "../../src/services/mibIndexService.js";
import { parseMibStructured } from "../../src/services/mibService.js";

const none = () => null;

describe("indexSpecFromSyntax", () => {
  it("reads base types", () => {
    expect(indexSpecFromSyntax("Integer32 (1..4094)", none)).toEqual({ kind: "integer" });
    expect(indexSpecFromSyntax("IpAddress", none)).toEqual({ kind: "ipAddress" });
    expect(indexSpecFromSyntax("OCTET STRING (SIZE (8))", none)).toEqual({ kind: "fixedOctets", size: 8, display: "auto" });
    expect(indexSpecFromSyntax("OCTET STRING (SIZE (0..32))", none)).toEqual({ kind: "octets", implied: false, display: "auto" });
    expect(indexSpecFromSyntax("OCTET STRING", none, true)).toEqual({ kind: "octets", implied: true, display: "auto" });
    expect(indexSpecFromSyntax(null, none)).toEqual({ kind: "unknown" });
  });

  it("keeps enum labels", () => {
    expect(indexSpecFromSyntax("INTEGER { up(1), down(2) }", none)).toEqual({
      kind: "integer", enumValues: [{ label: "up", value: 1 }, { label: "down", value: 2 }],
    });
  });

  it("follows textual conventions, the operator's first", () => {
    expect(indexSpecFromSyntax("FcNameId", none)).toEqual({ kind: "fixedOctets", size: 8, display: "hex" });
    expect(indexSpecFromSyntax("VsanIndex", none)).toEqual({ kind: "integer" });
    expect(indexSpecFromSyntax("FcNameId", (n) => (n === "FcNameId" ? "OCTET STRING (SIZE (16))" : null)))
      .toMatchObject({ kind: "fixedOctets", size: 16 });
    expect(indexSpecFromSyntax("SnmpAdminString (SIZE (4))", none)).toEqual({ kind: "fixedOctets", size: 4, display: "text" });
    expect(indexSpecFromSyntax("AcmeThing", none)).toEqual({ kind: "unknown" });
  });

  it("stops on a self-referencing convention", () => {
    expect(indexSpecFromSyntax("Loop", (n) => (n === "Loop" ? "Loop" : null))).toEqual({ kind: "unknown" });
  });
});

describe("splitOidIndex", () => {
  it("splits fixed and length-prefixed parts", () => {
    expect(splitOidIndex("3.4.116.101.115.116", [{ kind: "integer" }, { kind: "octets", implied: false, display: "auto" }]))
      .toEqual([[3], [116, 101, 115, 116]]);
    expect(splitOidIndex(".10.0.0.1.7", [{ kind: "ipAddress" }, { kind: "integer" }])).toEqual([[10, 0, 0, 1], [7]]);
    expect(splitOidIndex("1.2.3", [{ kind: "integer" }, { kind: "oid", implied: true }])).toEqual([[1], [2, 3]]);
  });

  it("refuses a suffix that does not fit exactly", () => {
    expect(splitOidIndex("1.2", [{ kind: "integer" }])).toBeNull();
    expect(splitOidIndex("1", [{ kind: "integer" }, { kind: "integer" }])).toBeNull();
    expect(splitOidIndex("9.1", [{ kind: "octets", implied: false, display: "auto" }])).toBeNull();
    expect(splitOidIndex("a.1", [{ kind: "integer" }])).toBeNull();
    expect(splitOidIndex("", [{ kind: "integer" }])).toBeNull();
  });

  it("sizes an unknown part from the fixed parts around it", () => {
    expect(splitOidIndex("1.2.3.4", [{ kind: "unknown" }, { kind: "integer" }])).toEqual([[1, 2, 3], [4]]);
    expect(splitOidIndex("1.2.3.4", [{ kind: "integer" }, { kind: "unknown" }])).toEqual([[1], [2, 3, 4]]);
  });
});

describe("formatIndexPart", () => {
  it("prints each type as its value", () => {
    expect(formatIndexPart([2], { kind: "integer", enumValues: [{ label: "down", value: 2 }] })).toBe("down");
    expect(formatIndexPart([116, 101, 115, 116], { kind: "octets", implied: false, display: "auto" })).toBe("test");
    expect(formatIndexPart([0, 9, 15, 1, 2, 3], { kind: "fixedOctets", size: 6, display: "mac" })).toBe("00:09:0f:01:02:03");
    expect(formatIndexPart([65, 66], { kind: "fixedOctets", size: 2, display: "hex" })).toBe("41:42");
    expect(formatIndexPart([4, 110, 97, 109, 101], { kind: "unknown" })).toBe("name");
  });
});

describe("type assignments", () => {
  it("collects TEXTUAL-CONVENTION and plain aliases, not macros or rows", () => {
    const text = `
      FcNameId ::= TEXTUAL-CONVENTION
        STATUS current
        DESCRIPTION "x"
        SYNTAX OCTET STRING (SIZE (8))
      VsanIndex ::= TEXTUAL-CONVENTION
        DISPLAY-HINT "d"
        STATUS current
        DESCRIPTION "y"
        SYNTAX Unsigned32 (1..4094)
      Legacy ::= OCTET STRING (SIZE (6))
      FooEntry ::= SEQUENCE { a INTEGER }
      Mod DEFINITIONS ::= BEGIN
    `;
    const t = parseTypeAssignments(text);
    expect(t.get("FcNameId")).toBe("OCTET STRING (SIZE (8))");
    expect(t.get("VsanIndex")).toBe("Unsigned32 (1..4094)");
    expect(t.get("Legacy")).toBe("OCTET STRING (SIZE (6))");
    expect(t.has("FooEntry")).toBe(false);
  });

  it("scanType keeps balanced groups only", () => {
    expect(scanType(" INTEGER { a(1), b(2) }\n next")).toBe("INTEGER { a(1), b(2) }");
    expect(scanType("[APPLICATION 0] IMPLICIT OCTET STRING (SIZE (4))")).toBe("OCTET STRING (SIZE (4))");
  });
});

// The FC HBA host-name table from the screenshot that asked for this:
// INDEX { vsanIndex, cfdmiHbaInfoId, cfdmiHbaPortId }, two FcNameId WWNs.
const FDMI = `CISCO-FDMI-MIB DEFINITIONS ::= BEGIN
IMPORTS vsanIndex FROM CISCO-VSAN-MIB FcNameId FROM CISCO-ST-TC;
cfdmiHbaPortTable OBJECT-TYPE
  SYNTAX SEQUENCE OF CfdmiHbaPortEntry
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "ports"
  ::= { cfdmi 3 }
cfdmiHbaPortEntry OBJECT-TYPE
  SYNTAX CfdmiHbaPortEntry
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "a port"
  INDEX { vsanIndex, cfdmiHbaInfoId, cfdmiHbaPortId }
  ::= { cfdmiHbaPortTable 1 }
CfdmiHbaPortEntry ::= SEQUENCE { cfdmiHbaPortId FcNameId, cfdmiHbaPortHostName SnmpAdminString }
cfdmiHbaPortId OBJECT-TYPE
  SYNTAX FcNameId
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "wwn"
  ::= { cfdmiHbaPortEntry 1 }
cfdmiHbaPortHostName OBJECT-TYPE
  SYNTAX SnmpAdminString
  MAX-ACCESS read-only
  STATUS current
  DESCRIPTION "host"
  ::= { cfdmiHbaPortEntry 2 }
cfdmiHbaInfoTable OBJECT-TYPE
  SYNTAX SEQUENCE OF CfdmiHbaInfoEntry
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "hbas"
  ::= { cfdmi 2 }
cfdmiHbaInfoEntry OBJECT-TYPE
  SYNTAX CfdmiHbaInfoEntry
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "an hba"
  INDEX { vsanIndex, cfdmiHbaInfoId }
  ::= { cfdmiHbaInfoTable 1 }
cfdmiHbaInfoId OBJECT-TYPE
  SYNTAX FcNameId
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "hba id"
  ::= { cfdmiHbaInfoEntry 1 }
END`;

function knowledgeOf(raw: string) {
  const p = parseMibStructured(raw);
  const mk = { symbols: new Map(p.symbols.map((s) => [s.name, s])), types: parseTypeAssignments(raw) };
  return mk;
}

describe("indexColumnsFromKnowledge", () => {
  const mk = knowledgeOf(FDMI);
  const idx = "101.16.0.92.186.44.255.156.114.16.0.92.186.44.255.156.114";

  it("decodes the FDMI host-name row into VSAN and two WWNs", () => {
    const cols = indexColumnsFromKnowledge("cfdmiHbaPortHostName", mk, mk)!;
    expect(cols.map((c) => c.name)).toEqual(["vsanIndex", "cfdmiHbaInfoId", "cfdmiHbaPortId"]);
    expect(decodeOidIndex(idx, cols)).toEqual(["101", "10:00:5c:ba:2c:ff:9c:72", "10:00:5c:ba:2c:ff:9c:72"]);
  });

  it("decodes rows without mutating them", () => {
    const cols = indexColumnsFromKnowledge("cfdmiHbaPortHostName", mk, mk)!;
    const rows = [{ index: idx, value: "plpcoresx4" }, { index: "1.2", value: "x" }];
    const out = decodeTableRows(rows, cols);
    expect(out[0]!.indexParts).toHaveLength(3);
    expect(out[1]!.indexParts).toBeUndefined();
    expect((rows[0] as Record<string, unknown>).indexParts).toBeUndefined();
  });

  it("follows AUGMENTS and IMPLIED", () => {
    const raw = `M DEFINITIONS ::= BEGIN
aEntry OBJECT-TYPE
  SYNTAX AEntry
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "a"
  INDEX { aIdx, IMPLIED aName }
  ::= { aTable 1 }
aIdx OBJECT-TYPE
  SYNTAX Integer32
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "i"
  ::= { aEntry 1 }
aName OBJECT-TYPE
  SYNTAX DisplayString
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "n"
  ::= { aEntry 2 }
bEntry OBJECT-TYPE
  SYNTAX BEntry
  MAX-ACCESS not-accessible
  STATUS current
  DESCRIPTION "b"
  AUGMENTS { aEntry }
  ::= { bTable 1 }
bValue OBJECT-TYPE
  SYNTAX Integer32
  MAX-ACCESS read-only
  STATUS current
  DESCRIPTION "v"
  ::= { bEntry 1 }
END`;
    const k = knowledgeOf(raw);
    const cols = indexColumnsFromKnowledge("bValue.7", k, k)! as IndexColumn[];
    expect(cols.map((c) => c.name)).toEqual(["aIdx", "aName"]);
    expect(decodeOidIndex("7.101.116.104.48", cols)).toEqual(["7", "eth0"]);
  });

  it("is null for a symbol no MIB defines", () => {
    expect(indexColumnsFromKnowledge("nope", null, mk)).toBeNull();
  });
});
