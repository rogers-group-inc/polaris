/**
 * tests/unit/operationNote.test.ts — the firmware upgrade's optional note
 * (business rule 93): one folded line, ≤500, blank = none.
 */

import { describe, it, expect } from "vitest";
import { normalizeOperationNote, OPERATION_NOTE_MAX } from "../../src/utils/operationNote.js";

describe("normalizeOperationNote", () => {
  it("absent or blank is no note", () => {
    expect(normalizeOperationNote(undefined)).toBeNull();
    expect(normalizeOperationNote(null)).toBeNull();
    expect(normalizeOperationNote("  \n\t ")).toBeNull();
  });

  it("folds newlines and control characters to one line", () => {
    expect(normalizeOperationNote("  CHG-1234\r\nper   vendor\u0007advice ")).toBe("CHG-1234 per vendor advice");
  });

  it("refuses non-text and anything over the cap, naming the noun", () => {
    expect(() => normalizeOperationNote(42, "upgrade note")).toThrow(/upgrade note must be text/);
    expect(normalizeOperationNote("x".repeat(OPERATION_NOTE_MAX))).toHaveLength(OPERATION_NOTE_MAX);
    expect(() => normalizeOperationNote("x".repeat(OPERATION_NOTE_MAX + 1))).toThrow(/keep it to 500/);
  });
});
