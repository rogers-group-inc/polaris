/**
 * tests/unit/networkImport.test.ts — src/utils/networkImport.ts: reading IP
 * management's Import file (networks + their IP assignments) into drafts.
 *
 * Pins: header aliases (case / space / underscore blind, first duplicate
 * wins, the rest listed as ignored), the refusal of a file with no Network
 * column, grouping rows by normalized CIDR with the first filled Name / VLAN /
 * Description kept and a differing later one warned, tags split and merged
 * case-blind, the name defaulting to the CIDR, host bits warned, a blank-
 * Network address placed in the narrowest file network holding it, every
 * per-address check (valid, inside, duplicate, hostname, MAC format, the
 * all-zero MAC — rule 97), IPv6, and the per-file caps.
 */

import { describe, it, expect } from "vitest";
import { AppError } from "../../src/utils/errors.js";
import {
  buildNetworkImportDraft,
  mapNetworkImportColumns,
  splitTagCell,
  NETWORK_IMPORT_LIMITS,
  NETWORK_IMPORT_TEMPLATE_HEADER,
} from "../../src/utils/networkImport.js";

const HEADER = ["Network", "Name", "VLAN", "Description", "Tags", "IP Address", "Hostname", "MAC Address", "Owner", "Project", "Notes"];

/** A row in HEADER order from a partial object. */
function row(v: Partial<Record<"net" | "name" | "vlan" | "desc" | "tags" | "ip" | "host" | "mac" | "owner" | "proj" | "notes", string>>): string[] {
  return [v.net ?? "", v.name ?? "", v.vlan ?? "", v.desc ?? "", v.tags ?? "", v.ip ?? "", v.host ?? "", v.mac ?? "", v.owner ?? "", v.proj ?? "", v.notes ?? ""];
}

describe("mapNetworkImportColumns", () => {
  it("matches headers ignoring case, spaces, underscores, dashes and dots", () => {
    const { map, ignored } = mapNetworkImportColumns(["cidr", "network_name", "Vlan-ID", "ip address", "Host.Name", "mac", "Location"]);
    expect(map).toEqual({ cidr: 0, name: 1, vlan: 2, ip: 3, hostname: 4, mac: 5 });
    expect(ignored).toEqual(["Location"]);
  });

  it("reads the first of two columns that answer to one field and lists the second as ignored", () => {
    const { map, ignored } = mapNetworkImportColumns(["Network", "Subnet"]);
    expect(map.cidr).toBe(0);
    expect(ignored).toEqual(["Subnet"]);
  });

  it("the template header maps every field", () => {
    const { map, ignored } = mapNetworkImportColumns(NETWORK_IMPORT_TEMPLATE_HEADER);
    expect(Object.keys(map)).toHaveLength(NETWORK_IMPORT_TEMPLATE_HEADER.length);
    expect(ignored).toEqual([]);
  });
});

describe("splitTagCell", () => {
  it("splits on ; | and , and drops blanks and case-blind repeats", () => {
    expect(splitTagCell(" site:plant4; Office |office, ,lab")).toEqual(["site:plant4", "Office", "lab"]);
    expect(splitTagCell("")).toEqual([]);
  });
});

describe("buildNetworkImportDraft", () => {
  it("refuses a file with no Network column", () => {
    expect(() => buildNetworkImportDraft({ columns: ["Name", "IP"], rows: [["a", "10.0.0.1"]] })).toThrow(AppError);
    expect(() => buildNetworkImportDraft({ columns: ["Name", "IP"], rows: [["a", "10.0.0.1"]] })).toThrow(/no Network column/);
  });

  it("groups rows by normalized CIDR and attaches each address row", () => {
    const d = buildNetworkImportDraft({
      columns: HEADER,
      rows: [
        row({ net: "10.20.30.0/24", name: "Plant 4 Office", vlan: "30", desc: "Office LAN", tags: "site:plant4" }),
        row({ net: "10.20.30.0/24", ip: "10.20.30.10", host: "printer-01", mac: "00-11-22-33-44-55", owner: "jdoe", proj: "P-1", notes: "front desk" }),
        row({ net: "10.20.30.0/24", ip: "10.20.30.11", host: "printer-02" }),
      ],
    });
    expect(d.networks).toHaveLength(1);
    const n = d.networks[0];
    expect(n).toMatchObject({ row: 2, cidr: "10.20.30.0/24", name: "Plant 4 Office", vlan: 30, purpose: "Office LAN", tags: ["site:plant4"], errors: [], warnings: [] });
    expect(n.assignments).toEqual([
      { row: 3, ip: "10.20.30.10", hostname: "printer-01", macAddress: "00:11:22:33:44:55", owner: "jdoe", projectRef: "P-1", notes: "front desk", errors: [] },
      { row: 4, ip: "10.20.30.11", hostname: "printer-02", errors: [] },
    ]);
    expect(d.rowErrors).toEqual([]);
  });

  it("a row may carry a network and its first address together", () => {
    const d = buildNetworkImportDraft({ columns: HEADER, rows: [row({ net: "10.1.0.0/24", name: "A", ip: "10.1.0.5", host: "h" })] });
    expect(d.networks[0].name).toBe("A");
    expect(d.networks[0].assignments.map((a) => a.ip)).toEqual(["10.1.0.5"]);
  });

  it("keeps the first filled Name / VLAN / Description and warns on a different later one; merges tags", () => {
    const d = buildNetworkImportDraft({
      columns: HEADER,
      rows: [
        row({ net: "10.1.0.0/24", name: "A", vlan: "10", tags: "x" }),
        row({ net: "10.1.0.0/24", name: "B", vlan: "10", desc: "later", tags: "X;y" }),
      ],
    });
    const n = d.networks[0];
    expect(n.name).toBe("A");
    expect(n.purpose).toBe("later");
    expect(n.tags).toEqual(["x", "y"]);
    expect(n.warnings).toEqual(['Row 3 gives Name "B"; "A" from an earlier row is kept']);
  });

  it("names a network with no Name after its CIDR", () => {
    const d = buildNetworkImportDraft({ columns: ["Network"], rows: [["192.168.5.0/24"]] });
    expect(d.networks[0].name).toBe("192.168.5.0/24");
  });

  it("zeroes host bits and says so", () => {
    const d = buildNetworkImportDraft({ columns: ["Network"], rows: [["10.1.1.5/24"]] });
    expect(d.networks[0].cidr).toBe("10.1.1.0/24");
    expect(d.networks[0].warnings[0]).toMatch(/host bits set — imported as 10\.1\.1\.0\/24/);
  });

  it("flags a Network cell that is not a CIDR, and a bad VLAN", () => {
    const d = buildNetworkImportDraft({ columns: HEADER, rows: [row({ net: "10.1.1.1" }), row({ net: "10.2.0.0/16", vlan: "5000" })] });
    expect(d.networks[0].errors[0]).toMatch(/not a network in CIDR notation/);
    expect(d.networks[1].errors[0]).toMatch(/VLAN "5000" is not a number from 1 to 4094/);
  });

  it("places a blank-Network address in the narrowest network of the file that holds it", () => {
    const d = buildNetworkImportDraft({
      columns: HEADER,
      rows: [
        row({ net: "10.0.0.0/16" }),
        row({ net: "10.0.5.0/24" }),
        row({ ip: "10.0.5.9", host: "a" }),
        row({ ip: "10.0.9.9", host: "b" }),
        row({ ip: "172.16.0.1", host: "c" }),
        row({ name: "orphan" }),
      ],
    });
    expect(d.networks[0].assignments.map((a) => a.ip)).toEqual(["10.0.9.9"]);
    expect(d.networks[1].assignments.map((a) => a.ip)).toEqual(["10.0.5.9"]);
    expect(d.rowErrors).toEqual([
      { row: 6, message: expect.stringMatching(/172\.16\.0\.1 is in no network listed in this file/) },
      { row: 7, message: "No Network and no IP Address — the row was skipped" },
    ]);
  });

  it("checks each address: valid, inside its network, listed once, named, MAC well-formed and not all-zero", () => {
    const d = buildNetworkImportDraft({
      columns: HEADER,
      rows: [
        row({ net: "10.1.0.0/24", ip: "10.1.0.300", host: "a" }),
        row({ net: "10.1.0.0/24", ip: "10.9.0.1", host: "b" }),
        row({ net: "10.1.0.0/24", ip: "10.1.0.7", host: "c" }),
        row({ net: "10.1.0.0/24", ip: "10.1.0.7", host: "d" }),
        row({ net: "10.1.0.0/24", ip: "10.1.0.8" }),
        row({ net: "10.1.0.0/24", ip: "10.1.0.9", host: "e", mac: "zz:zz" }),
        row({ net: "10.1.0.0/24", ip: "10.1.0.10", host: "f", mac: "00:00:00:00:00:00" }),
      ],
    });
    const errs = d.networks[0].assignments.map((a) => a.errors);
    expect(errs[0][0]).toMatch(/not an IP address/);
    expect(errs[1][0]).toMatch(/10\.9\.0\.1 is not inside 10\.1\.0\.0\/24/);
    expect(errs[2]).toEqual([]);
    expect(errs[3][0]).toMatch(/already listed on row 4/);
    expect(errs[4]).toEqual(["Hostname is required"]);
    expect(errs[5][0]).toMatch(/"zz:zz" is not a MAC address/);
    expect(errs[6][0]).toMatch(/all-zero MAC/);
  });

  it("reads IPv6 networks and addresses, canonicalizing the address", () => {
    const d = buildNetworkImportDraft({ columns: HEADER, rows: [row({ net: "2001:db8:1::/64", ip: "2001:DB8:1:0::5", host: "v6" })] });
    expect(d.networks[0].errors).toEqual([]);
    expect(d.networks[0].warnings).toEqual([]);
    expect(d.networks[0].assignments[0]).toMatchObject({ ip: "2001:db8:1::5", errors: [] });
  });

  it("refuses a file over the network cap", () => {
    const rows = Array.from({ length: NETWORK_IMPORT_LIMITS.maxNetworks + 1 }, (_, i) => [`10.${Math.floor(i / 256)}.${i % 256}.0/24`]);
    expect(() => buildNetworkImportDraft({ columns: ["Network"], rows })).toThrow(/at most 1,000 can be imported at once/);
  });

  it("lists columns it does not read", () => {
    const d = buildNetworkImportDraft({ columns: ["Network", "Site"], rows: [["10.0.0.0/24", "x"]] });
    expect(d.ignoredColumns).toEqual(["Site"]);
  });
});
