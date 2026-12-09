/**
 * tests/unit/networkImportDom.test.ts — the browser half of IP management's
 * Import (public/js/network-import.js): the dialog that shows the server's
 * plan and runs the import.
 *
 * Pins: the preview names the file and the counts and lists every problem by
 * row; the Import button carries what it will create; a plan the caller cannot
 * import (addresses without reservations:write, or nothing to create) has no
 * Import button; a FortiGate push is called out; a clean import closes with a
 * toast and calls back, one with failures stays open listing them; a refused
 * preview shows the error and the format help. Also that the template's header
 * is the server's (the first spelling of each field).
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mapNetworkImportColumns } from "../../src/utils/networkImport.js";

const g = globalThis as Record<string, any>;
const SRC = readFileSync(resolve(__dirname, "../../public/js/network-import.js"), "utf8");

function plan(over: Record<string, unknown> = {}) {
  return {
    canAssign: true,
    ignoredColumns: [],
    tags: [],
    rowErrors: [{ row: 9, message: "No Network and no IP Address — the row was skipped" }],
    networks: [
      {
        row: 2, cidr: "10.1.0.0/24", name: "Office", vlan: 10, tags: [], action: "create",
        block: { id: "b", name: "Site", cidr: "10.0.0.0/16" }, errors: [], warnings: [],
        assignments: [
          { row: 3, ip: "10.1.0.5", hostname: "p1", action: "create", push: false, errors: [] },
          { row: 4, ip: "10.9.0.1", hostname: "p2", action: "error", push: false, errors: ["10.9.0.1 is not inside 10.1.0.0/24"] },
        ],
      },
    ],
    summary: { networksToCreate: 1, networksExisting: 0, networksWithErrors: 0, assignmentsToCreate: 1, assignmentsWithErrors: 2, assignmentsToPush: 0 },
    ...over,
  };
}

const file = { name: "nets.csv" };
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  document.body.innerHTML = "";
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.calloutHTML = (_v: string, title: string, body: string) => `<div class="callout">${title}|${body}</div>`;
  g.infoBox = (html: string) => `<div class="info">${html}</div>`;
  g.openModal = (title: string, body: string, footer: string) => {
    document.body.innerHTML = `<div id="modal-overlay" class="open"><h3>${title}</h3><div class="modal-body">${body}</div><div class="modal-footer">${footer}</div></div>`;
  };
  g.closeModal = vi.fn(() => { document.getElementById("modal-overlay")?.classList.remove("open"); });
  g.showToast = vi.fn();
  g.downloadCsv = vi.fn();
  g.api = { subnets: { importFile: vi.fn() } };
  (0, eval)(SRC);
});

const body = () => document.querySelector("#modal-overlay .modal-body")!.textContent ?? "";
const applyBtn = () => document.getElementById("netimp-apply") as HTMLButtonElement | null;

describe("PolarisNetworkImport", () => {
  it("previews the plan: counts, problems by row, and an Import button naming what it creates", async () => {
    g.api.subnets.importFile.mockResolvedValueOnce(plan());
    await g.PolarisNetworkImport.open(file, vi.fn());
    expect(g.api.subnets.importFile).toHaveBeenCalledWith(file, true);
    expect(body()).toContain("nets.csv");
    expect(body()).toContain("1 new network");
    expect(body()).toContain("Row 4");
    expect(body()).toContain("10.9.0.1 is not inside 10.1.0.0/24");
    expect(body()).toContain("Row 9");
    expect(applyBtn()!.textContent).toBe("Import 1 network and 1 IP assignment");
  });

  it("offers no Import when addresses need a grant the caller lacks, or nothing would be created", async () => {
    g.api.subnets.importFile.mockResolvedValueOnce(plan({ canAssign: false }));
    await g.PolarisNetworkImport.open(file);
    expect(applyBtn()).toBeNull();
    expect(body()).toContain("You cannot add IP assignments");

    g.api.subnets.importFile.mockResolvedValueOnce(plan({
      summary: { networksToCreate: 0, networksExisting: 0, networksWithErrors: 1, assignmentsToCreate: 0, assignmentsWithErrors: 0, assignmentsToPush: 0 },
    }));
    await g.PolarisNetworkImport.open(file);
    expect(applyBtn()).toBeNull();
  });

  it("calls out reservations that will be written to a FortiGate", async () => {
    const p = plan();
    (p.networks[0] as any).pushGate = "FW-1";
    p.summary.assignmentsToPush = 1;
    g.api.subnets.importFile.mockResolvedValueOnce(p);
    await g.PolarisNetworkImport.open(file);
    expect(body()).toContain("1 reservation will be written to a FortiGate");
    expect(body()).toContain("FW-1");
  });

  it("a clean import closes with a toast and calls back", async () => {
    const onDone = vi.fn();
    g.api.subnets.importFile
      .mockResolvedValueOnce(plan())
      .mockResolvedValueOnce({ networksCreated: 1, assignmentsCreated: 1, failures: [], summary: plan().summary });
    await g.PolarisNetworkImport.open(file, onDone);
    applyBtn()!.click();
    await flush(); await flush();
    expect(g.api.subnets.importFile).toHaveBeenLastCalledWith(file, false);
    expect(g.closeModal).toHaveBeenCalled();
    expect(g.showToast).toHaveBeenCalledWith("Imported 1 network and 1 IP assignment");
    expect(onDone).toHaveBeenCalled();
  });

  it("an import with failures stays open and lists them", async () => {
    g.api.subnets.importFile
      .mockResolvedValueOnce(plan())
      .mockResolvedValueOnce({
        networksCreated: 1, assignmentsCreated: 0, summary: plan().summary,
        failures: [{ row: 3, cidr: "10.1.0.0/24", ip: "10.1.0.5", message: "IP 10.1.0.5 is already reserved" }],
      });
    await g.PolarisNetworkImport.open(file, vi.fn());
    applyBtn()!.click();
    await flush(); await flush();
    expect(g.closeModal).not.toHaveBeenCalled();
    expect(body()).toContain("1 row failed while importing");
    expect(body()).toContain("IP 10.1.0.5 is already reserved");
    expect(document.getElementById("netimp-close")).not.toBeNull();
  });

  it("a refused preview shows the server's reason and the format help", async () => {
    g.api.subnets.importFile.mockRejectedValueOnce(new Error("The file has no Network column"));
    await g.PolarisNetworkImport.open(file);
    expect(body()).toContain("The file has no Network column");
    expect(body()).toContain("Download template");
  });

  it("the template's header is read in full by the server", () => {
    g.PolarisNetworkImport.downloadTemplate();
    const [header, rows] = g.downloadCsv.mock.calls[0];
    const { map, ignored } = mapNetworkImportColumns(header);
    expect(ignored).toEqual([]);
    expect(Object.keys(map)).toHaveLength(header.length);
    for (const r of rows) expect(r).toHaveLength(header.length);
  });
});
