/**
 * src/utils/locationCodes.ts
 *
 * Physical-location codes embedded in FortiSwitch/FortiAP admin descriptions,
 * e.g. "a:Depot b:Shop f:2 r:North Closet jb:112-305":
 *
 *   a: area    b: building    f: floor    r: room    jb: junction box
 *
 * Hierarchy (outermost first): area > building > floor > room > junction box.
 *
 * Parsed server-side only — the topology endpoint resolves each node's
 * effective codes (Asset.description → device description; Asset.notes is
 * deliberately NOT a source — notes are operator-only and never inform the
 * topology map) and ships the final strings, so the browser never needs the
 * grammar.
 *
 * Grammar: keys are case-insensitive and match only at start-of-string or
 * after whitespace, so "hub:5" / "shelf:3" are not tokens. A value runs until
 * the next known token or end of string and is trimmed; an empty value means
 * the key is absent. Leading prose and unknown "xx:" tokens are ignored.
 * A duplicated key keeps its last occurrence.
 */

export type LocationCodes = {
  area: string | null;
  building: string | null;
  floor: string | null;
  room: string | null;
  junctionBox: string | null;
};

const EMPTY: LocationCodes = { area: null, building: null, floor: null, room: null, junctionBox: null };

const KEY_TO_FIELD: Record<string, keyof LocationCodes> = {
  a: "area",
  b: "building",
  f: "floor",
  r: "room",
  jb: "junctionBox",
};

// Longest keys first ("jb" before "b") so a multi-letter key is never
// shadowed by a single-letter prefix. Matches only at ^ or after whitespace.
const TOKEN_RE = /(?:^|\s)(jb|a|b|f|r):/gi;

/** Parse a:/b:/f:/r:/jb: codes out of a free-text description. */
export function parseLocationCodes(raw: string | null | undefined): LocationCodes {
  if (!raw || typeof raw !== "string") return { ...EMPTY };
  const out: LocationCodes = { ...EMPTY };

  TOKEN_RE.lastIndex = 0;
  type Hit = { field: keyof LocationCodes; valueStart: number; tokenStart: number };
  const hits: Hit[] = [];
  for (let m = TOKEN_RE.exec(raw); m; m = TOKEN_RE.exec(raw)) {
    const key = m[1].toLowerCase();
    hits.push({
      field: KEY_TO_FIELD[key],
      // m.index points at the leading whitespace when one was consumed.
      tokenStart: m.index,
      valueStart: m.index + m[0].length,
    });
  }

  for (let i = 0; i < hits.length; i++) {
    const end = i + 1 < hits.length ? hits[i + 1].tokenStart : raw.length;
    const value = raw.slice(hits[i].valueStart, end).trim();
    if (value) out[hits[i].field] = value; // duplicate key: last non-empty wins
  }
  return out;
}

/**
 * Resolve a node's effective codes: when the Polaris description carries ANY
 * codes it defines the grouping EXCLUSIVELY (removing a key from the
 * description removes the node from that group — no per-key fall-through to
 * a stale device-side copy); a description with no codes falls back to the
 * device description wholesale. The old per-key merge dated from the
 * notes-over-description era and made codes impossible to remove while the
 * device copy lagged a sync/discovery cycle. Notes are deliberately not a
 * source.
 */
export function resolveEffectiveLocation(sources: {
  description?: string | null;
  deviceDescription?: string | null;
}): LocationCodes {
  const fromDescription = parseLocationCodes(sources.description);
  if (hasLocationCodes(fromDescription)) return fromDescription;
  return parseLocationCodes(sources.deviceDescription);
}

/** True when the resolved codes carry at least one value. */
export function hasLocationCodes(codes: LocationCodes): boolean {
  return codes.area !== null || codes.building !== null || codes.floor !== null ||
    codes.room !== null || codes.junctionBox !== null;
}

/**
 * Canonical grouping key for a code value: trim, collapse internal
 * whitespace, lowercase. Display surfaces keep the original trimmed casing;
 * only group membership compares via this key.
 */
export function locationGroupKey(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

// (The device-description → Asset.notes sync and its shouldSyncDescriptionToNotes
// gate were removed 2026-07: notes are operator-only. Discovery still stamps the
// "Auto-discovered from FortiGate …" boilerplate at asset CREATION, but never
// touches notes on an existing asset.)
