/**
 * tests/unit/subnetImportService.test.ts — src/services/subnetImportService.ts:
 * IP management's Import (networks + IP assignments from a file).
 *
 * planNetworkImport, on the shared db stub: a new network lands in the most
 * specific block (rule 2) or errors when none holds it; an exclusion covering
 * it errors (rule 42); an overlap with a network in the same block errors, in
 * either direction, and so does one with an earlier row of the file (rule 1);
 * an existing network takes its addresses (and warns that its fields are left
 * alone), refuses when deprecated or ambiguous; an address held by a row a
 * create cannot supersede errors, a lease-like one does not; a push-eligible
 * network needs a MAC and marks the address `push`; an address under a failed
 * network errors; the summary counts and the tags list.
 *
 * applyNetworkImport: only `create` rows go through createSubnet /
 * createReservation, with the actor; a failed network skips its addresses; a
 * failed address is reported and the rest go on; one `subnet.imported` Event.
 *
 * readNetworkImportFile: a CSV reads into its header and rows.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));

const mocks = vi.hoisted(() => ({
  createSubnet: vi.fn(),
  createReservation: vi.fn(),
  loadExclusions: vi.fn(),
}));
vi.mock("../../src/services/subnetService.js", () => ({ createSubnet: mocks.createSubnet }));
vi.mock("../../src/services/reservationService.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createReservation: mocks.createReservation,
}));
vi.mock("../../src/services/subnetExclusionService.js", () => ({ loadExclusions: mocks.loadExclusions }));

import { prisma } from "../../src/db.js";
import { resetDbStub } from "./_dbStub.js";
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
import {
  planNetworkImport,
  applyNetworkImport,
  readNetworkImportFile,
} from "../../src/services/subnetImportService.js";

const db = prisma as any;
const HEADER = ["Network", "Name", "Tags", "IP Address", "Hostname", "MAC Address"];

const BLOCKS = [
  { id: "b-wide", name: "Corp", cidr: "10.0.0.0/8", ipVersion: "v4" },
  { id: "b-site", name: "Site", cidr: "10.20.0.0/16", ipVersion: "v4" },
  { id: "b-v6", name: "V6", cidr: "2001:db8::/32", ipVersion: "v6" },
];

function existing(over: Record<string, unknown> = {}) {
  return {
    id: "s-old", cidr: "10.20.9.0/24", status: "available", fortigateDevice: null,
    block: { id: "b-site", name: "Site", cidr: "10.20.0.0/16" }, integration: null,
    ...over,
  };
}

/** Stubs: `existingRows` for the by-CIDR read, `siblings` for the per-block read, `held` reservations. */
function stub(opts: { existingRows?: unknown[]; siblings?: unknown[]; held?: unknown[]; exclusions?: unknown[] } = {}) {
  db.subnet.findMany.mockImplementation(async (args: any) => {
    if (args.where?.cidr) return opts.existingRows ?? [];
    return opts.siblings ?? [];
  });
  db.ipBlock.findMany.mockResolvedValue(BLOCKS);
  db.reservation.findMany.mockResolvedValue(opts.held ?? []);
  mocks.loadExclusions.mockResolvedValue(opts.exclusions ?? []);
}

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  mocks.createSubnet.mockReset();
  mocks.createReservation.mockReset();
  mocks.loadExclusions.mockReset();
});

describe("planNetworkImport", () => {
  it("places a new network in the most specific containing block and plans its addresses", async () => {
    stub();
    const plan = await planNetworkImport({
      columns: HEADER,
      rows: [
        ["10.20.30.0/24", "Office", "site:a", "", "", ""],
        ["10.20.30.0/24", "", "", "10.20.30.10", "printer", ""],
      ],
    });
    expect(plan.networks[0]).toMatchObject({ action: "create", block: { id: "b-site" } });
    expect(plan.networks[0].assignments[0]).toMatchObject({ action: "create", push: false });
    expect(plan.tags).toEqual(["site:a"]);
    expect(plan.summary).toEqual({
      networksToCreate: 1, networksExisting: 0, networksWithErrors: 0,
      assignmentsToCreate: 1, assignmentsWithErrors: 0, assignmentsToPush: 0,
    });
  });

  it("errors a network no block holds, and one an exclusion covers", async () => {
    stub({ exclusions: [{ cidr: "10.20.40.0/22", name: "Lab" }] });
    const plan = await planNetworkImport({ columns: ["Network"], rows: [["172.16.0.0/24"], ["10.20.41.0/24"]] });
    expect(plan.networks[0].errors[0]).toMatch(/No IP block contains 172\.16\.0\.0\/24/);
    expect(plan.networks[1].errors[0]).toMatch(/inside the excluded range 10\.20\.40\.0\/22 \(Lab\)/);
    expect(plan.networks.every((n) => n.action === "error")).toBe(true);
  });

  it("errors an overlap with a network already in the block, either way round", async () => {
    stub({ siblings: [{ cidr: "10.20.50.0/24", blockId: "b-site" }, { cidr: "10.20.64.0/18", blockId: "b-site" }] });
    const plan = await planNetworkImport({ columns: ["Network"], rows: [["10.20.48.0/20"], ["10.20.70.0/24"], ["10.20.1.0/24"]] });
    expect(plan.networks[0].errors[0]).toMatch(/overlaps the existing network 10\.20\.50\.0\/24/);
    expect(plan.networks[1].errors[0]).toMatch(/overlaps the existing network 10\.20\.64\.0\/18/);
    expect(plan.networks[2].action).toBe("create");
  });

  it("refuses a later row overlapping an earlier one of the file", async () => {
    stub();
    const plan = await planNetworkImport({ columns: ["Network"], rows: [["10.20.0.0/20"], ["10.20.5.0/24"]] });
    expect(plan.networks[0].action).toBe("create");
    expect(plan.networks[1].errors[0]).toBe("10.20.5.0/24 overlaps 10.20.0.0/20 (row 2) in this file");
  });

  it("adds addresses to an existing network and warns that its fields are left alone", async () => {
    stub({ existingRows: [existing()] });
    const plan = await planNetworkImport({ columns: HEADER, rows: [["10.20.9.0/24", "New name", "", "10.20.9.5", "h", ""]] });
    const n = plan.networks[0];
    expect(n).toMatchObject({ action: "existing", subnetId: "s-old" });
    expect(n.warnings).toContain("This network already exists — its name, VLAN, description and tags are left as they are");
    expect(n.assignments[0].action).toBe("create");
    expect(plan.tags).toEqual([]);
  });

  it("errors an existing deprecated network and a CIDR that exists twice", async () => {
    stub({ existingRows: [
      existing({ status: "deprecated" }),
      existing({ id: "s-a", cidr: "10.30.0.0/24" }), existing({ id: "s-b", cidr: "10.30.0.0/24", block: { id: "b-wide", name: "Corp", cidr: "10.0.0.0/8" } }),
    ] });
    const plan = await planNetworkImport({ columns: HEADER, rows: [["10.20.9.0/24", "", "", "10.20.9.5", "h", ""], ["10.30.0.0/24", "", "", "", "", ""]] });
    expect(plan.networks[0].errors[0]).toMatch(/deprecated/);
    expect(plan.networks[0].assignments[0].errors).toEqual(["Its network is not imported (see the network's errors)"]);
    expect(plan.networks[1].errors[0]).toMatch(/2 networks already exist with this CIDR/);
  });

  it("errors an address already held, unless the holder is one a create supersedes", async () => {
    stub({
      existingRows: [existing()],
      held: [
        { subnetId: "s-old", ipAddress: "10.20.9.5", sourceType: "manual", dhcpBinding: null, hostname: "taken" },
        { subnetId: "s-old", ipAddress: "10.20.9.6", sourceType: "dhcp_lease", dhcpBinding: null, hostname: "lease" },
      ],
    });
    const plan = await planNetworkImport({ columns: HEADER, rows: [
      ["10.20.9.0/24", "", "", "10.20.9.5", "a", ""],
      ["10.20.9.0/24", "", "", "10.20.9.6", "b", ""],
    ] });
    expect(plan.networks[0].assignments[0].errors).toEqual(["10.20.9.5 is already reserved (taken)"]);
    expect(plan.networks[0].assignments[1].action).toBe("create");
  });

  it("on a push-eligible network an address needs a MAC, and one with a MAC is marked push", async () => {
    stub({ existingRows: [existing({
      fortigateDevice: "FW-1",
      integration: { type: "fortigate", config: { pushReservations: true } },
    })] });
    const plan = await planNetworkImport({ columns: HEADER, rows: [
      ["10.20.9.0/24", "", "", "10.20.9.5", "a", ""],
      ["10.20.9.0/24", "", "", "10.20.9.6", "b", "aa:bb:cc:dd:ee:ff"],
    ] });
    expect(plan.networks[0].pushGate).toBe("FW-1");
    expect(plan.networks[0].assignments[0].errors[0]).toMatch(/MAC address is required — .*FortiGate FW-1/);
    expect(plan.networks[0].assignments[1]).toMatchObject({ action: "create", push: true });
    expect(plan.summary.assignmentsToPush).toBe(1);
  });

  it("places an IPv6 network in its IPv6 block", async () => {
    stub();
    const plan = await planNetworkImport({ columns: HEADER, rows: [["2001:db8:5::/64", "", "", "2001:db8:5::9", "v6", ""]] });
    expect(plan.networks[0]).toMatchObject({ action: "create", block: { id: "b-v6" } });
  });
});

describe("applyNetworkImport", () => {
  it("creates only planned rows, with the actor, and records one summary Event", async () => {
    stub({ existingRows: [existing()] });
    const plan = await planNetworkImport({ columns: HEADER, rows: [
      ["10.20.30.0/24", "Office", "t", "10.20.30.10", "printer", "aa:bb:cc:dd:ee:ff"],
      ["10.20.9.0/24", "", "", "10.20.9.5", "h", ""],
      ["172.16.0.0/24", "", "", "172.16.0.1", "x", ""],
    ] });
    mocks.createSubnet.mockResolvedValue({ id: "s-new" });
    mocks.createReservation.mockResolvedValue({ id: "r" });

    const result = await applyNetworkImport(plan, { createdBy: "alice", actor: "alice" });

    expect(mocks.createSubnet).toHaveBeenCalledTimes(1);
    expect(mocks.createSubnet).toHaveBeenCalledWith({
      blockId: "b-site", cidr: "10.20.30.0/24", name: "Office", purpose: undefined, vlan: undefined,
      tags: ["t"], createdBy: "alice", actor: "alice",
    });
    expect(mocks.createReservation.mock.calls.map((c) => [c[0].subnetId, c[0].ipAddress, c[0].macAddress])).toEqual([
      ["s-new", "10.20.30.10", "AA:BB:CC:DD:EE:FF"],
      ["s-old", "10.20.9.5", undefined],
    ]);
    expect(result).toMatchObject({ networksCreated: 1, assignmentsCreated: 2, failures: [] });
    expect(eventLog.logEvent).toHaveBeenCalledTimes(1);
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ action: "subnet.imported", actor: "alice", level: "info" });
  });

  it("a failed network skips its addresses; a failed address is reported and the rest go on", async () => {
    stub();
    const plan = await planNetworkImport({ columns: HEADER, rows: [
      ["10.20.30.0/24", "", "", "10.20.30.10", "a", ""],
      ["10.20.31.0/24", "", "", "10.20.31.10", "b", ""],
      ["10.20.31.0/24", "", "", "10.20.31.11", "c", ""],
    ] });
    mocks.createSubnet
      .mockRejectedValueOnce(new Error("Subnet 10.20.30.0/24 overlaps with existing subnet 10.20.30.0/25"))
      .mockResolvedValueOnce({ id: "s-31" });
    mocks.createReservation
      .mockRejectedValueOnce(new Error("IP 10.20.31.10 is already reserved"))
      .mockResolvedValueOnce({ id: "r" });

    const result = await applyNetworkImport(plan, { actor: "bob" });

    expect(result.networksCreated).toBe(1);
    expect(result.assignmentsCreated).toBe(1);
    expect(result.failures).toEqual([
      { row: 2, cidr: "10.20.30.0/24", message: "Subnet 10.20.30.0/24 overlaps with existing subnet 10.20.30.0/25" },
      { row: 2, cidr: "10.20.30.0/24", ip: "10.20.30.10", message: "Skipped — its network was not created" },
      { row: 3, cidr: "10.20.31.0/24", ip: "10.20.31.10", message: "IP 10.20.31.10 is already reserved" },
    ]);
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ level: "warning" });
  });
});

describe("readNetworkImportFile", () => {
  it("reads a CSV into its header and rows", async () => {
    const sheet = await readNetworkImportFile(Buffer.from("Network,Name\n10.0.0.0/24,A\n"));
    expect(sheet.columns).toEqual(["Network", "Name"]);
    expect(sheet.rows).toEqual([["10.0.0.0/24", "A"]]);
  });
});
