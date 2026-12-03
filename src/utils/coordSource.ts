/**
 * Who set an asset's latitude / longitude (`Asset.coordSource`):
 *   "manual"   — typed by an operator on the asset form; outranks everything.
 *   "topology" — taken from where the asset is placed on a map-based Device
 *                Map Topology view, on Save (business rule 203).
 *   null       — discovery-owned, or unset.
 *
 * Discovery never moves coordinates an operator set either way.
 */

/** True when discovery must leave the asset's coordinates alone. */
export function coordsHeldByOperator(coordSource: string | null | undefined): boolean {
  return coordSource === "manual" || coordSource === "topology";
}
