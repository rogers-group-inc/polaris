/**
 * src/utils/serviceMapPins.ts — business rule 206: a service is mapped only
 * while it is monitored.
 *
 * On the Services tab a unit's Map box (Asset.mappedServices, Application Map
 * connection attribution) needs its Monitor box (Asset.monitoredServices,
 * journal / Event Log tailing). Two consequences, both judged against the
 * pin sets the asset already holds:
 *
 *   - un-monitoring a unit un-maps it too (the cascade), and
 *   - mapping a unit that will not be monitored is refused.
 *
 * Only what THIS write changes is judged: a unit mapped-but-unmonitored before
 * the rule existed (or written by a path that does not run this) is neither
 * dropped nor refused by an unrelated edit. Pure.
 */

export interface ServicePinSets {
  monitoredServices?: string[] | null;
  mappedServices?:    string[] | null;
}

export interface ServiceMapPinsResult {
  /** The mappedServices to write, set only when the cascade changed it. */
  mappedServices?: string[];
  /** Units this write would map without monitoring them (→ 400). */
  unmonitoredMapped: string[];
}

export function resolveServiceMapPins(existing: ServicePinSets, input: ServicePinSets): ServiceMapPinsResult {
  const wasMonitored = new Set(existing.monitoredServices ?? []);
  const wasMapped = new Set(existing.mappedServices ?? []);
  const monitored = input.monitoredServices != null ? new Set(input.monitoredServices) : wasMonitored;
  let mapped = input.mappedServices != null ? [...new Set(input.mappedServices)] : [...wasMapped];
  let cascaded = false;

  if (input.monitoredServices != null) {
    const unmonitored = new Set([...wasMonitored].filter((u) => !monitored.has(u)));
    if (unmonitored.size > 0) {
      const kept = mapped.filter((u) => !unmonitored.has(u));
      if (kept.length !== mapped.length) { mapped = kept; cascaded = true; }
    }
  }

  const unmonitoredMapped = mapped.filter((u) => !wasMapped.has(u) && !monitored.has(u));
  const result: ServiceMapPinsResult = { unmonitoredMapped };
  if (cascaded) result.mappedServices = mapped;
  return result;
}
