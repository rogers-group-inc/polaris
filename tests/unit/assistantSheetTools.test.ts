/**
 * tests/unit/assistantSheetTools.test.ts — rule 205: the assistant's
 * spreadsheet tools (sheet_matches, rematch_sheet).
 *
 * Pinned: both check the CALLER's `assets` read before reading anything; they
 * read the caller's own conversation (userId + conversationId from the turn);
 * a model's words for a result / kind are mapped to the stored codes;
 * rematch_sheet merges the change into the current mapping ("none" drops a
 * column) and tells the widget; sheet_matches is a create_report source whose
 * columns are the sheet's own.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  querySheetRows: vi.fn(),
  matchSheet: vi.fn(),
  conversationSheets: vi.fn(),
}));

vi.mock("../../src/db.js", () => ({ prisma: {} }));
vi.mock("../../src/services/assetListMatchService.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  querySheetRows: h.querySheetRows,
  matchSheet: h.matchSheet,
  conversationSheets: h.conversationSheets,
}));

import { runAssistantTool, sheetCode, REPORT_SOURCE_NAMES } from "../../src/services/assistantToolService.js";

const reqWith = (perms: Record<string, string>) => ({ roleSnapshot: { name: "r", permissions: perms }, session: {} }) as any;
const ctx = (perms: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  req: reqWith(perms), maxRows: 50, userId: "u1", conversationId: "c1", ...extra,
});

const header = {
  id: "s1", messageId: "m1", fileName: "list.xlsx", sheetName: null, columns: ["Host", "Serial", "Owner"], rowCount: 3, createdAt: new Date(),
  summary: { rowCount: 3, counts: { found: 2, partial: 0, ambiguous: 0, conflict: 0, not_found: 1, no_identifier: 0 }, matchedOn: {}, decommissioned: 0, withDifferences: 0, mapping: { Host: "hostname", Owner: "hostname" }, matchedAt: "2026-12-03T12:00:00.000Z" },
};

beforeEach(() => vi.clearAllMocks());

describe("sheetCode", () => {
  it("maps a model's words to the stored codes", () => {
    expect(sheetCode("Not Found")).toBe("not_found");
    expect(sheetCode("missing")).toBe("not_found");
    expect(sheetCode("serial number")).toBe("serial");
    expect(sheetCode("asset tag")).toBe("assetTag");
    expect(sheetCode("ignore")).toBe("none");
    expect(sheetCode("found")).toBe("found");
  });
});

describe("sheet_matches", () => {
  it("refuses without assets read and reads nothing", async () => {
    const res = await runAssistantTool("sheet_matches", "{}", ctx({}));
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res.data)).toMatch(/Not permitted/);
    expect(h.querySheetRows).not.toHaveBeenCalled();
  });

  it("reads the caller's own conversation, with words mapped to codes, and hides the report columns", async () => {
    h.querySheetRows.mockResolvedValue({
      sheet: header, columns: [{ key: "Host", label: "Host" }], total: 1,
      rows: [{ Host: "ghost", polarisResult: "Not found" }],
    });
    const res = await runAssistantTool("sheet_matches", JSON.stringify({ result: "not found", matchedOn: ["serial number"] }), ctx({ assets: "read" }));
    expect(res.ok).toBe(true);
    expect(h.querySheetRows).toHaveBeenCalledWith("u1", "c1", expect.objectContaining({ result: ["not_found"], matchedOn: ["serial"] }), 50);
    const data = res.data as any;
    expect(data.total).toBe(1);
    expect(data.rows).toEqual([{ Host: "ghost", polarisResult: "Not found" }]);
    expect(data.reportColumns).toBeUndefined();
  });

  it("is a report source: create_report carries the sheet's own columns", async () => {
    expect(REPORT_SOURCE_NAMES).toContain("sheet_matches");
    h.querySheetRows.mockResolvedValue({
      sheet: header, total: 1,
      columns: [{ key: "Host", label: "Host" }, { key: "polarisResult", label: "Polaris result" }],
      rows: [{ Host: "ghost", polarisResult: "Not found" }],
    });
    const onReport = vi.fn();
    const res = await runAssistantTool("create_report", JSON.stringify({ title: "Missing", source: "sheet_matches", args: { result: ["not_found"] } }), ctx({ assets: "read" }, { onReport }));
    expect(res.ok).toBe(true);
    expect(onReport.mock.calls[0][0]).toMatchObject({
      title: "Missing", rowCount: 1,
      columns: [{ key: "Host", label: "Host" }, { key: "polarisResult", label: "Polaris result" }],
      rows: [{ Host: "ghost", polarisResult: "Not found" }],
    });
  });

  it("says so when the conversation has no sheet", async () => {
    const { AppError } = await import("../../src/utils/errors.js");
    h.querySheetRows.mockRejectedValue(new AppError(404, "No spreadsheet is attached to this conversation"));
    const res = await runAssistantTool("sheet_matches", "{}", ctx({ assets: "read" }));
    expect(res).toEqual({ ok: false, data: { error: "No spreadsheet is attached to this conversation" } });
  });
});

describe("rematch_sheet", () => {
  it("refuses without assets read", async () => {
    const res = await runAssistantTool("rematch_sheet", JSON.stringify({ columns: { Serial: "serial" } }), ctx({}));
    expect(res.ok).toBe(false);
    expect(h.matchSheet).not.toHaveBeenCalled();
  });

  it("merges the change into the current mapping, drops a 'none' column, and tells the widget", async () => {
    h.conversationSheets.mockResolvedValue([header]);
    const after = { ...header, summary: { ...header.summary, mapping: { Host: "hostname", Serial: "serial" }, counts: { ...header.summary.counts, found: 3, not_found: 0 } } };
    h.matchSheet.mockResolvedValue(after);
    const onSheet = vi.fn();
    const res = await runAssistantTool("rematch_sheet", JSON.stringify({ columns: { Serial: "serial number", Owner: "ignore" } }), ctx({ assets: "read" }, { onSheet }));
    expect(res.ok).toBe(true);
    expect(h.matchSheet).toHaveBeenCalledWith("u1", "c1", "s1", { Host: "hostname", Serial: "serial" });
    expect(onSheet).toHaveBeenCalledWith(after);
    expect((res.data as any).totals).toEqual({ Found: 3 });
  });
});
