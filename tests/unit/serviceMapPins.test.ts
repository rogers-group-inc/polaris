/**
 * tests/unit/serviceMapPins.test.ts — business rule 206: a service is mapped
 * only while it is monitored. Un-monitoring un-maps; mapping an unmonitored
 * unit is refused; a legacy mapped-only unit is left alone by an edit that
 * does not touch it.
 */

import { describe, it, expect } from "vitest";
import { resolveServiceMapPins } from "../../src/utils/serviceMapPins.js";

describe("resolveServiceMapPins (rule 206)", () => {
  it("un-monitoring a mapped unit un-maps it", () => {
    const r = resolveServiceMapPins(
      { monitoredServices: ["a", "b"], mappedServices: ["a", "b"] },
      { monitoredServices: ["b"] },
    );
    expect(r).toEqual({ mappedServices: ["b"], unmonitoredMapped: [] });
  });

  it("the cascade wins over a posted Map pin for the unit being un-monitored", () => {
    const r = resolveServiceMapPins(
      { monitoredServices: ["a"], mappedServices: ["a"] },
      { monitoredServices: [], mappedServices: ["a"] },
    );
    expect(r).toEqual({ mappedServices: [], unmonitoredMapped: [] });
  });

  it("refuses mapping a unit that is not monitored", () => {
    const r = resolveServiceMapPins(
      { monitoredServices: ["a"], mappedServices: [] },
      { mappedServices: ["a", "x"] },
    );
    expect(r.unmonitoredMapped).toEqual(["x"]);
    expect(r.mappedServices).toBeUndefined();
  });

  it("accepts monitoring and mapping a unit in the same write", () => {
    const r = resolveServiceMapPins(
      { monitoredServices: [], mappedServices: [] },
      { monitoredServices: ["a"], mappedServices: ["a"] },
    );
    expect(r).toEqual({ unmonitoredMapped: [] });
  });

  it("leaves a mapped-only unit from before the rule alone when the write does not touch it", () => {
    const existing = { monitoredServices: ["a"], mappedServices: ["legacy"] };
    expect(resolveServiceMapPins(existing, { monitoredServices: ["a", "b"] })).toEqual({ unmonitoredMapped: [] });
    expect(resolveServiceMapPins(existing, { mappedServices: ["legacy", "a"] })).toEqual({ unmonitoredMapped: [] });
  });

  it("treats null pin arrays as empty", () => {
    expect(resolveServiceMapPins({ monitoredServices: null, mappedServices: null }, { mappedServices: ["a"] }).unmonitoredMapped).toEqual(["a"]);
  });
});
