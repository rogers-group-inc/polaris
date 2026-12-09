/**
 * tests/unit/duplicateHostnameMergePolicy.test.ts — the canonical-pick policy
 * behind the mergeDuplicateHostnameAssets sweep (extracted to
 * assetGhostMergeService by the 2026-08 audit precisely so it's testable).
 */

import { describe, it, expect } from "vitest";
import {
  decideDuplicateHostnameGroup,
  decideDuplicateSerialGroup,
  decideSerialHostnameGhost,
  type DuplicateHostnameAssetRow,
  type SerialHostnamePairRow,
} from "../../src/services/assetGhostMergeService.js";

function row(over: Partial<DuplicateHostnameAssetRow> & { id: string }): DuplicateHostnameAssetRow {
  return {
    hostname: "dup-host",
    ipAddress: null,
    macAddress: null,
    serialNumber: null,
    manufacturer: null,
    model: null,
    assetType: null,
    os: null,
    osVersion: null,
    assignedTo: null,
    notes: null,
    learnedLocation: null,
    acquiredAt: null,
    lastSeen: null,
    lastSeenSource: null,
    monitored: false,
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    tags: [],
    sources: [],
    ...over,
  };
}

describe("decideDuplicateHostnameGroup", () => {
  it("identity-tagged (entra) beats fortigate-endpoint regardless of recency", () => {
    const endpoint = row({ id: "e", sources: [{ sourceKind: "fortigate-endpoint" }], lastSeen: new Date("2026-06-01") });
    const entra = row({ id: "a", sources: [{ sourceKind: "entra" }], lastSeen: new Date("2026-01-01") });
    const d = decideDuplicateHostnameGroup([endpoint, entra]);
    expect(d.kind).toBe("merge");
    if (d.kind === "merge") {
      expect(d.canonical.id).toBe("a");
      expect(d.ghosts.map((g) => g.id)).toEqual(["e"]);
      expect(d.tiers).toEqual([1, 5]);
    }
  });

  // Groups of at most MAX_PLAUSIBLE_HOSTNAME_DUPLICATES (3), so the tier
  // ladder is walked in overlapping triples.
  it.each([
    [["orphan", "manual", "ep"], "ep"],
    [["manual", "ep", "fw"], "fw"],
    [["ep", "fw", "sw"], "sw"],
  ])("tier ladder: switch 2 > firewall 4 > endpoint 5 > manual 6 > orphan 7 (%j → %s)", (ids, want) => {
    const kinds: Record<string, string | null> = {
      orphan: null, manual: "manual", ep: "fortigate-endpoint", fw: "fortigate-firewall", sw: "fortiswitch",
    };
    const d = decideDuplicateHostnameGroup(
      ids.map((id) => row({ id, sources: kinds[id] ? [{ sourceKind: kinds[id]! }] : [] })),
    );
    expect(d.kind).toBe("merge");
    if (d.kind === "merge") expect(d.canonical.id).toBe(want);
  });

  // Rule 91(k): the inventory kinds rank with the directories. Unlisted, an
  // asset holding an Arc machine + a vCenter VM ranked with "no sources" and
  // was absorbed into a bare AD record (prod 2026-12-08/09).
  it.each(["arc", "vcenter-vm", "vcenter-host", "proxmox-qemu", "unraid-vm", "cohesity-node"])(
    "%s ranks tier 1, above a fortigate-endpoint row",
    (kind) => {
      const d = decideDuplicateHostnameGroup([
        row({ id: "ep", sources: [{ sourceKind: "fortigate-endpoint" }], lastSeen: new Date("2026-06-01") }),
        row({ id: "inv", sources: [{ sourceKind: kind }], lastSeen: new Date("2026-01-01") }),
      ]);
      expect(d.kind).toBe("merge");
      if (d.kind === "merge") {
        expect(d.canonical.id).toBe("inv");
        expect(d.tiers).toEqual([1, 5]);
      }
    },
  );

  it("a Generic API record never outranks a first-party source (tier 5, rule 100)", () => {
    const d = decideDuplicateHostnameGroup([
      row({ id: "feed", sources: [{ sourceKind: "generic-api" }], lastSeen: new Date("2026-06-01") }),
      row({ id: "fw", sources: [{ sourceKind: "fortigate-firewall" }], lastSeen: new Date("2026-01-01") }),
    ]);
    expect(d.kind).toBe("merge");
    if (d.kind === "merge") expect(d.canonical.id).toBe("fw");
  });

  it("the best tier across an asset's sources wins (endpoint+ad row ranks tier 1)", () => {
    const d = decideDuplicateHostnameGroup([
      row({ id: "hybrid", sources: [{ sourceKind: "fortigate-endpoint" }, { sourceKind: "ad" }] }),
      row({ id: "plain", sources: [{ sourceKind: "fortigate-endpoint" }] }),
    ]);
    expect(d.kind).toBe("merge");
    if (d.kind === "merge") expect(d.canonical.id).toBe("hybrid");
  });

  it("same tier: most-recent lastSeen wins, then most-recent updatedAt", () => {
    const older = row({ id: "old", sources: [{ sourceKind: "ad" }], lastSeen: new Date("2026-02-01") });
    const newer = row({ id: "new", sources: [{ sourceKind: "entra" }], lastSeen: new Date("2026-03-01") });
    const d1 = decideDuplicateHostnameGroup([older, newer]);
    expect(d1.kind === "merge" && d1.canonical.id).toBe("new");

    const a = row({ id: "a", sources: [{ sourceKind: "ad" }], updatedAt: new Date("2026-02-01") });
    const b = row({ id: "b", sources: [{ sourceKind: "ad" }], updatedAt: new Date("2026-03-01") });
    const d2 = decideDuplicateHostnameGroup([a, b]);
    expect(d2.kind === "merge" && d2.canonical.id).toBe("b");
  });

  it("skips a group where same-tier siblings carry conflicting non-null MACs", () => {
    const d = decideDuplicateHostnameGroup([
      row({ id: "x", sources: [{ sourceKind: "entra" }], macAddress: "AA:BB:CC:DD:EE:01" }),
      row({ id: "y", sources: [{ sourceKind: "ad" }], macAddress: "AA:BB:CC:DD:EE:02" }),
    ]);
    expect(d.kind).toBe("skip");
    if (d.kind === "skip") expect(d.reason).toContain("conflicting MACs");
  });

  // Rule 91(f): before 2026-11-04 the MAC check ran only between rows tied at
  // one tier, so an Intune "iPhone" absorbed every DHCP-discovered "iPhone".
  it("skips when the conflicting-MAC sibling sits at a lower tier (rule 91(f))", () => {
    const d = decideDuplicateHostnameGroup([
      row({ id: "x", hostname: "iPhone", sources: [{ sourceKind: "intune" }], macAddress: "AA:BB:CC:DD:EE:01" }),
      row({ id: "y", hostname: "iPhone", sources: [{ sourceKind: "fortigate-endpoint" }], macAddress: "AA:BB:CC:DD:EE:02" }),
    ]);
    expect(d.kind).toBe("skip");
    if (d.kind === "skip") expect(d.reason).toContain("conflicting MACs");
  });

  it("a MAC-less canonical does not bridge two siblings whose MACs differ (rule 91(f))", () => {
    const d = decideDuplicateHostnameGroup([
      row({ id: "dir", sources: [{ sourceKind: "entra" }] }),
      row({ id: "e1", sources: [{ sourceKind: "fortigate-endpoint" }], macAddress: "AA:BB:CC:DD:EE:01" }),
      row({ id: "e2", sources: [{ sourceKind: "fortigate-endpoint" }], macAddress: "AA:BB:CC:DD:EE:02" }),
    ]);
    expect(d.kind).toBe("skip");
  });

  it("still merges a MAC-less record into the one row that carries a MAC", () => {
    const d = decideDuplicateHostnameGroup([
      row({ id: "dir", sources: [{ sourceKind: "entra" }] }),
      row({ id: "e1", sources: [{ sourceKind: "fortigate-endpoint" }], macAddress: "AA:BB:CC:DD:EE:01" }),
    ]);
    expect(d.kind).toBe("merge");
    if (d.kind === "merge") expect(d.canonical.id).toBe("dir");
  });

  it("refuses a group larger than one device could leave behind, even with no MACs (rule 91(f))", () => {
    const d = decideDuplicateHostnameGroup(
      ["a", "b", "c", "d"].map((id) => row({ id, hostname: "espressif", sources: [{ sourceKind: "fortigate-endpoint" }] })),
    );
    expect(d.kind).toBe("skip");
    if (d.kind === "skip") expect(d.reason).toContain("shared name");
  });

  it("a group of exactly the cap is still judged on its MACs", () => {
    const d = decideDuplicateHostnameGroup(
      ["a", "b", "c"].map((id) => row({ id, sources: [{ sourceKind: "manual" }] })),
    );
    expect(d.kind).toBe("merge");
  });

  it("matching MACs in different formats do not trigger the skip", () => {
    const d = decideDuplicateHostnameGroup([
      row({ id: "x", sources: [{ sourceKind: "entra" }], macAddress: "AA:BB:CC:DD:EE:01" }),
      row({ id: "y", sources: [{ sourceKind: "ad" }], macAddress: "aa-bb-cc-dd-ee-01" }),
    ]);
    expect(d.kind).toBe("merge");
  });

  it("all-zero MACs never count as conflicting (rejected by the match key)", () => {
    const d = decideDuplicateHostnameGroup([
      row({ id: "x", sources: [{ sourceKind: "entra" }], macAddress: "00:00:00:00:00:00" }),
      row({ id: "y", sources: [{ sourceKind: "ad" }], macAddress: "AA:BB:CC:DD:EE:02" }),
    ]);
    expect(d.kind).toBe("merge");
  });
});

/**
 * The serial pass shares the tier ordering and drops the MAC tie-break: a
 * shared hostname has an innocent explanation (two devices named the same),
 * a shared REAL serial does not. Callers filter the group through rule 83's
 * `isUsableSerial` + vendor-default cap first, so anything reaching here is
 * one device recorded twice.
 */
describe("decideDuplicateSerialGroup", () => {
  it("picks the sourced row over the orphan — the prod FortiSwitch case", () => {
    // One switch recorded twice: the older row lost its AssetSource when the
    // newer asset claimed the (fortiswitch, serial) unique key.
    const orphan = row({
      id: "older-no-sources",
      sources: [],
      serialNumber: "S108FFTV21018409",
      lastSeen: new Date("2026-09-22"),
    });
    const sourced = row({
      id: "newer-fortiswitch",
      sources: [{ sourceKind: "fortiswitch" }],
      serialNumber: "S108FFTV21018409",
      lastSeen: new Date("2026-09-22"),
    });
    const d = decideDuplicateSerialGroup([orphan, sourced]);
    expect(d.kind).toBe("merge");
    if (d.kind === "merge") {
      expect(d.canonical.id).toBe("newer-fortiswitch");
      expect(d.ghosts.map((g) => g.id)).toEqual(["older-no-sources"]);
    }
  });

  it("merges despite conflicting MACs, where the hostname pass would refuse", () => {
    // Same tier, two different MACs. The hostname pass skips this as
    // "two different devices"; on a shared serial it is one chassis with a
    // baseMac and a DHCP-learned mgmt MAC, and must still merge.
    const a = row({ id: "a", sources: [{ sourceKind: "fortiswitch" }], macAddress: "AA:BB:CC:DD:EE:01", serialNumber: "S108FFTV21018409" });
    const b = row({ id: "b", sources: [{ sourceKind: "fortiswitch" }], macAddress: "AA:BB:CC:DD:EE:99", serialNumber: "S108FFTV21018409" });

    expect(decideDuplicateHostnameGroup([a, b]).kind).toBe("skip");
    expect(decideDuplicateSerialGroup([a, b]).kind).toBe("merge");
  });

  it("refuses hosts that differ in both name and address: cloned appliances reporting one serial", () => {
    // Prod 2026-12-03: an HA pair and a DR NetScaler VPX, one serial between them.
    const ns1 = row({ id: "ns1", hostname: "corns1", ipAddress: "10.0.0.11", serialNumber: "HE2H81UJ47" });
    const ns2 = row({ id: "ns2", hostname: "corns2.example.com", ipAddress: "10.0.0.12", serialNumber: "HE2H81UJ47" });
    const dr = row({ id: "dr", hostname: "flxns1", ipAddress: "10.9.0.11", serialNumber: "HE2H81UJ47" });
    const d = decideDuplicateSerialGroup([ns1, ns2, dr]);
    expect(d.kind).toBe("skip");
    if (d.kind === "skip") expect(d.reason).toMatch(/two hosts reporting one serial/);
  });

  it("still merges one device recorded twice: same name, or same address, or a side with neither", () => {
    const base = { serialNumber: "S108FFTV21018409" };
    // Same name (one fully qualified), different addresses.
    expect(decideDuplicateSerialGroup([
      row({ id: "a", hostname: "IDF-1", ipAddress: "10.0.0.5", ...base }),
      row({ id: "b", hostname: "idf-1.example.com", ipAddress: "10.0.1.5", ...base }),
    ]).kind).toBe("merge");
    // Different names, same address.
    expect(decideDuplicateSerialGroup([
      row({ id: "a", hostname: "IDF-1", ipAddress: "10.0.0.5", ...base }),
      row({ id: "b", hostname: "switch-old", ipAddress: "10.0.0.5", ...base }),
    ]).kind).toBe("merge");
    // One side has no address, or is named by the serial itself.
    expect(decideDuplicateSerialGroup([
      row({ id: "a", hostname: "IDF-1", ipAddress: "10.0.0.5", ...base }),
      row({ id: "b", hostname: "other", ipAddress: null, ...base }),
    ]).kind).toBe("merge");
    expect(decideDuplicateSerialGroup([
      row({ id: "a", hostname: "IDF-1", ipAddress: "10.0.0.5", ...base }),
      row({ id: "b", hostname: "S108FFTV21018409", ipAddress: "10.0.9.9", ...base }),
    ]).kind).toBe("merge");
  });

  it("keeps the hostname pass's tier order — identity sources still win", () => {
    const sw = row({ id: "sw", sources: [{ sourceKind: "fortiswitch" }], lastSeen: new Date("2026-09-01") });
    const entra = row({ id: "en", sources: [{ sourceKind: "entra" }], lastSeen: new Date("2026-01-01") });
    const d = decideDuplicateSerialGroup([sw, entra]);
    if (d.kind === "merge") expect(d.canonical.id).toBe("en");
  });

  it("breaks a tier tie on lastSeen, so the live record survives", () => {
    const stale = row({ id: "stale", sources: [{ sourceKind: "fortiap" }], lastSeen: new Date("2026-01-01") });
    const live = row({ id: "live", sources: [{ sourceKind: "fortiap" }], lastSeen: new Date("2026-09-22") });
    const d = decideDuplicateSerialGroup([stale, live]);
    if (d.kind === "merge") {
      expect(d.canonical.id).toBe("live");
      expect(d.ghosts.map((g) => g.id)).toEqual(["stale"]);
    }
  });
});

// Business rule 91 — two usable serials that differ are two devices whatever
// the tier. A FortiLink fleet names its switch-ids per site, so two switches
// legitimately share a hostname; the MAC tie-break only guards a pair that
// BOTH carry a MAC.
describe("decideDuplicateHostnameGroup — conflicting serials (rule 91)", () => {
  it("skips two managed switches with different serials even when one has no MAC", () => {
    const a = row({ id: "a", sources: [{ sourceKind: "fortiswitch" }], serialNumber: "S248EPTF000A", macAddress: "70:4C:A5:00:00:0A" });
    const b = row({ id: "b", sources: [{ sourceKind: "fortiswitch" }], serialNumber: "S248EPTF000B", macAddress: null });
    const d = decideDuplicateHostnameGroup([a, b]);
    expect(d.kind).toBe("skip");
    if (d.kind === "skip") expect(d.reason).toContain("conflicting serials");
  });

  it("skips across tiers too — a serial-bearing endpoint ghost is not absorbed into a different-serial switch", () => {
    const sw = row({ id: "sw", sources: [{ sourceKind: "fortiswitch" }], serialNumber: "S248EPTF000A" });
    const ep = row({ id: "ep", sources: [{ sourceKind: "fortigate-endpoint" }], serialNumber: "S248EPTF000B" });
    expect(decideDuplicateHostnameGroup([sw, ep]).kind).toBe("skip");
  });

  it("still merges when the serials agree or one side has none", () => {
    const sw = row({ id: "sw", sources: [{ sourceKind: "fortiswitch" }], serialNumber: "S248EPTF000A" });
    const same = row({ id: "same", sources: [{ sourceKind: "fortigate-endpoint" }], serialNumber: "s248eptf000a" });
    const none = row({ id: "none", sources: [{ sourceKind: "fortigate-endpoint" }], serialNumber: null });
    const d = decideDuplicateHostnameGroup([sw, same, none]);
    expect(d.kind).toBe("merge");
    if (d.kind === "merge") expect(d.ghosts.map((g) => g.id).sort()).toEqual(["none", "same"]);
  });

  it("ignores placeholder serials (rule 84) when judging the conflict", () => {
    const a = row({ id: "a", sources: [{ sourceKind: "fortigate-endpoint" }], serialNumber: "To Be Filled By O.E.M." });
    const b = row({ id: "b", sources: [{ sourceKind: "fortigate-endpoint" }], serialNumber: "Default string" });
    expect(decideDuplicateHostnameGroup([a, b]).kind).toBe("merge");
  });
});

describe("decideSerialHostnameGhost", () => {
  const SERIAL = "S148FFTF25033194";
  const ghost = (over: Partial<SerialHostnamePairRow> = {}): SerialHostnamePairRow => ({
    id: "ghost",
    hostname: SERIAL,
    serialNumber: null,
    sources: [{ sourceKind: "fortigate-endpoint" }],
    ...over,
  });
  const sw = (over: Partial<SerialHostnamePairRow> = {}): SerialHostnamePairRow => ({
    id: "switch",
    hostname: "GAINESBOROPLANT-148F-1",
    serialNumber: SERIAL,
    sources: [{ sourceKind: "fortiswitch" }],
    ...over,
  });

  it("merges an endpoint placeholder named after a switch's serial into the switch", () => {
    const d = decideSerialHostnameGhost(ghost(), [sw()]);
    expect(d).toEqual({ kind: "merge", canonical: sw() });
  });

  it("matches case- and whitespace-insensitively", () => {
    const d = decideSerialHostnameGhost(ghost({ hostname: ` ${SERIAL.toLowerCase()} ` }), [sw()]);
    expect(d.kind).toBe("merge");
  });

  it("still merges a placeholder that also carries the empty manual row", () => {
    const g = ghost({ sources: [{ sourceKind: "fortigate-endpoint" }, { sourceKind: "manual" }] });
    expect(decideSerialHostnameGhost(g, [sw()]).kind).toBe("merge");
  });

  it("refuses a ghost with an authoritative source of its own", () => {
    const g = ghost({ sources: [{ sourceKind: "fortigate-endpoint" }, { sourceKind: "entra" }] });
    expect(decideSerialHostnameGhost(g, [sw()]).kind).toBe("skip");
  });

  it("refuses a hostname that is not a usable serial", () => {
    const g = ghost({ hostname: "To Be Filled By O.E.M." });
    const c = sw({ serialNumber: "To Be Filled By O.E.M." });
    expect(decideSerialHostnameGhost(g, [c]).kind).toBe("skip");
  });

  it("refuses a ghost carrying a different usable serial", () => {
    const g = ghost({ serialNumber: "FGT61FTK22083255" });
    expect(decideSerialHostnameGhost(g, [sw()]).kind).toBe("skip");
  });

  it("refuses when the serial-holder is itself only an endpoint placeholder", () => {
    const c = sw({ sources: [{ sourceKind: "fortigate-endpoint" }] });
    expect(decideSerialHostnameGhost(ghost(), [c]).kind).toBe("skip");
  });

  it("refuses when two assets carry the serial", () => {
    const d = decideSerialHostnameGhost(ghost(), [sw(), sw({ id: "switch-2" })]);
    expect(d.kind).toBe("skip");
  });

  it("never pairs the ghost with itself", () => {
    const g = ghost({ serialNumber: SERIAL });
    expect(decideSerialHostnameGhost(g, [g]).kind).toBe("skip");
  });
});
