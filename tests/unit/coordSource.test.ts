import { describe, it, expect } from "vitest";
import { coordsHeldByOperator } from "../../src/utils/coordSource.js";

describe("coordsHeldByOperator", () => {
  it("holds manual and topology coordinates", () => {
    expect(coordsHeldByOperator("manual")).toBe(true);
    expect(coordsHeldByOperator("topology")).toBe(true);
  });
  it("leaves discovery-owned or unset coordinates to discovery", () => {
    expect(coordsHeldByOperator(null)).toBe(false);
    expect(coordsHeldByOperator(undefined)).toBe(false);
    expect(coordsHeldByOperator("discovery")).toBe(false);
  });
});
