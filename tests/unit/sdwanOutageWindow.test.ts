/**
 * tests/unit/sdwanOutageWindow.test.ts
 *
 * Business rule 67(a): an outage resets an averaged SD-WAN member window.
 * The incident: a WAN port went down, its overlays reported 100 % loss while
 * rule 90 yielded them to the down port, and the moment the port came back the
 * 15-minute loss average (still holding the outage) fired a false loss alert.
 */
import { describe, it, expect } from "vitest";
import { sdwanOutageKeys, sdwanOutageKey, prepareSdwanWindow } from "../../src/utils/sdwanDimensions.js";

const NOW = Date.parse("2026-12-01T17:52:00Z");
const min = (m: number) => new Date(NOW - m * 60_000);
const row = (agoMin: number, state: string, link = "Overlay-1", healthCheck = "Microsoft") =>
  ({ assetId: "a1", timestamp: min(agoMin), healthCheck, link, state });

describe("sdwanOutageKeys (time window)", () => {
  const since = NOW - 15 * 60_000;

  it("flags a member whose window holds a down sample", () => {
    const rows = [row(14, "down"), row(10, "down"), row(5, "up"), row(1, "up")];
    expect(sdwanOutageKeys(rows, since)).toEqual(new Set([sdwanOutageKey(rows[0]!)]));
  });

  it("releases the member once the outage ages out of the window", () => {
    const rows = [row(20, "down"), row(16, "down"), row(10, "up"), row(1, "up")];
    expect(sdwanOutageKeys(rows, since).size).toBe(0);
  });

  it("keys per member: one member's outage does not silence another", () => {
    const rows = [row(5, "down", "Overlay-1"), row(5, "up", "Overlay-2"), row(1, "up", "Overlay-2")];
    const keys = sdwanOutageKeys(rows, since);
    expect(keys.has(sdwanOutageKey(rows[0]!))).toBe(true);
    expect(keys.has(sdwanOutageKey(rows[1]!))).toBe(false);
  });

  it("flags a member whose newest sample is down even outside the window (the rule-178 stand-in)", () => {
    const rows = [row(30, "up"), row(20, "down")];
    expect(sdwanOutageKeys(rows, since).size).toBe(1);
  });

  it("never flags an all-up member", () => {
    expect(sdwanOutageKeys([row(10, "up"), row(1, "up")], since).size).toBe(0);
  });
});

describe("prepareSdwanWindow (count window)", () => {
  it("cuts the newest-first series at the most recent down sample", () => {
    const series = [
      { v: 0, row: { state: "up" } },
      { v: 2, row: { state: "up" } },
      { v: 100, row: { state: "down" } },
      { v: 1, row: { state: "up" } },
    ];
    expect(prepareSdwanWindow(series)).toEqual([0, 2]);
  });

  it("keeps the whole series when the member never went down", () => {
    expect(prepareSdwanWindow([{ v: 1, row: { state: "up" } }, { v: null, row: { state: "up" } }])).toEqual([1, null]);
  });
});
