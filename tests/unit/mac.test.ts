/**
 * tests/unit/mac.test.ts
 */

import { describe, it, expect } from "vitest";
import { normalizeMacOrNull } from "../../src/utils/mac.js";

describe("normalizeMacOrNull", () => {
  it("normalizes colon-separated lowercase to uppercase", () => {
    expect(normalizeMacOrNull("38:c0:ea:6f:7c:0c")).toBe("38:C0:EA:6F:7C:0C");
  });

  it("normalizes dash-separated form", () => {
    expect(normalizeMacOrNull("38-C0-EA-6F-7C-0C")).toBe("38:C0:EA:6F:7C:0C");
  });

  it("normalizes bare-hex (no separators) form", () => {
    expect(normalizeMacOrNull("38c0ea6f7c0c")).toBe("38:C0:EA:6F:7C:0C");
  });

  it("normalizes dotted Cisco-style form", () => {
    expect(normalizeMacOrNull("38c0.ea6f.7c0c")).toBe("38:C0:EA:6F:7C:0C");
  });

  it("returns null for the all-zero MAC", () => {
    expect(normalizeMacOrNull("00:00:00:00:00:00")).toBeNull();
    expect(normalizeMacOrNull("000000000000")).toBeNull();
  });

  it("returns null for empty / nullish input", () => {
    expect(normalizeMacOrNull("")).toBeNull();
    expect(normalizeMacOrNull(null)).toBeNull();
    expect(normalizeMacOrNull(undefined)).toBeNull();
  });

  it("returns null for the wrong number of hex digits", () => {
    expect(normalizeMacOrNull("38:c0:ea:81:55")).toBeNull();       // too short
    expect(normalizeMacOrNull("38:c0:ea:81:55:0c:00")).toBeNull(); // too long
  });

  it("returns null for non-hex garbage", () => {
    expect(normalizeMacOrNull("not-a-mac")).toBeNull();
    expect(normalizeMacOrNull("zz:zz:zz:zz:zz:zz")).toBeNull();
  });

  it("trims surrounding whitespace via the hex filter", () => {
    expect(normalizeMacOrNull("  38:C0:EA:6F:7C:0C  ")).toBe("38:C0:EA:6F:7C:0C");
  });
});
