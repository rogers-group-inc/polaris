/**
 * tests/unit/conflictRecheckService.test.ts — the Alerts panel Refresh's
 * on-demand conflict sweep: sums the three reconcilers, keeps going when one
 * fails, shares one pass across concurrent callers and honours the cooldown.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const ip = vi.fn();
const res = vi.fn();
const serial = vi.fn();
const invalidate = vi.fn();

vi.mock("../../src/services/duplicateIpConflictService.js", () => ({ reconcileDuplicateIpConflicts: () => ip() }));
vi.mock("../../src/services/duplicateReservationConflictService.js", () => ({ reconcileDuplicateReservationConflicts: () => res() }));
vi.mock("../../src/services/duplicateSerialConflictService.js", () => ({ reconcileSerialConflicts: () => serial() }));
vi.mock("../../src/services/reservationStaleService.js", () => ({ invalidateStaleReservationCount: () => invalidate() }));
vi.mock("../../src/utils/logger.js", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const { recheckConflicts, _resetConflictRecheckForTests, RECHECK_COOLDOWN_MS } = await import("../../src/services/conflictRecheckService.js");

beforeEach(() => {
  _resetConflictRecheckForTests();
  ip.mockReset().mockResolvedValue({ closed: 2, raised: 0 });
  res.mockReset().mockResolvedValue({ closed: 1, raised: 1 });
  serial.mockReset().mockResolvedValue({ closed: 0, raised: 0 });
  invalidate.mockReset();
});

describe("recheckConflicts", () => {
  it("runs all three sweeps and sums what they closed and raised", async () => {
    const r = await recheckConflicts();
    expect(r).toMatchObject({ closed: 3, raised: 1, failed: [] });
    expect(ip).toHaveBeenCalledTimes(1);
    expect(res).toHaveBeenCalledTimes(1);
    expect(serial).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("reports a failed sweep and still counts the others", async () => {
    serial.mockRejectedValue(new Error("boom"));
    const r = await recheckConflicts();
    expect(r).toMatchObject({ closed: 3, raised: 1, failed: ["serial"] });
  });

  it("shares one pass between callers that arrive while it runs", async () => {
    let release: (v: { closed: number; raised: number }) => void = () => {};
    ip.mockReturnValue(new Promise((r) => { release = r; }));
    const a = recheckConflicts();
    const b = recheckConflicts();
    release({ closed: 0, raised: 0 });
    expect(await a).toBe(await b);
    expect(ip).toHaveBeenCalledTimes(1);
  });

  it("returns the last result inside the cooldown, and scans again after it", async () => {
    const first = await recheckConflicts();
    const t = Date.now();
    expect(await recheckConflicts(t + 1)).toBe(first);
    expect(ip).toHaveBeenCalledTimes(1);
    await recheckConflicts(t + RECHECK_COOLDOWN_MS + 1);
    expect(ip).toHaveBeenCalledTimes(2);
  });
});
