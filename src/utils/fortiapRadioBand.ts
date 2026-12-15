/**
 * src/utils/fortiapRadioBand.ts
 *
 * Pure (no I/O) derivation of a FortiAP radio's frequency band from the two
 * fields Polaris walks out of FORTINET-FORTIAP-MIB::fapRadioTable
 * (1.3.6.1.4.1.12356.120.4.1.1):
 *   - fapRadioType        (.6)  — radio PHY/mode
 *   - fapRadioChannelOper (.14) — current operating channel
 *
 * There is no explicit band column in fapRadioTable, so band is derived. The
 * operating channel cleanly separates 2.4 GHz (1–14) from 5 GHz (32–177); the
 * one genuine ambiguity is 6 GHz (6E), whose channel numbers overlap the lower
 * 2.4/5 GHz ranges. We resolve 6 GHz from the radio type when it signals a
 * 6 GHz-capable PHY, and otherwise from clearly-6 GHz channel numbers (>177).
 *
 * Returned strings match what `AssetWirelessStation.band` stores:
 *   "2.4GHz" | "5GHz" | "6GHz" | null (unknown).
 *
 * NOTE: `fapRadioType` is an enumerated INTEGER whose exact value→band mapping
 * is not published in the public OID tree. We only treat *string* forms with an
 * explicit 6 GHz marker ("6e" / "6ghz") as a 6 GHz hint — never a bare number,
 * since a numeric enum value of 6 could mean anything. When the type carries no
 * usable hint, 6 GHz is still recovered from clearly-6 GHz channel numbers
 * (>177). Tune `is6GhzRadioType` once the live enum is confirmed.
 */

export type RadioBand = "2.4GHz" | "5GHz" | "6GHz";

/** Heuristic: does this fapRadioType value indicate a 6 GHz (6E) radio? */
export function is6GhzRadioType(radioType: number | string | null | undefined): boolean {
  return bandNamedByRadioType(radioType) === "6GHz";
}

/**
 * The band a radio TYPE string names outright, or null when it names none.
 *
 * FortiOS's controller spells the type with a band suffix on Wi-Fi 6/6E/7
 * radios — "802.11ax-2G", "802.11ax-5G", "802.11be-6G" — and the MIB labels
 * carry "2.4GHz" / "5GHz". When the type says it, it beats the channel: a
 * 6 GHz radio's channel numbers (1, 5, 9 … 233) overlap BOTH lower bands, so
 * channel 37 or 153 on a 6 GHz radio would otherwise read as 5 GHz, and a
 * radio with no channel (monitor mode, `oper_chan` 0) would read as nothing.
 * Only string markers count — never a bare number, whose enum value means
 * nothing here.
 */
export function bandNamedByRadioType(radioType: number | string | null | undefined): RadioBand | null {
  if (radioType == null || typeof radioType === "number") return null;
  const s = radioType.toLowerCase();
  // "6e", "11ax6e", "802.11ax-6e", "6ghz", "6 ghz", "802.11be-6g".
  if (/6e/.test(s) || /6\s*ghz/.test(s) || /(?:^|[-_\s/,])6g\b/.test(s)) return "6GHz";
  if (/2\.4\s*g(?:hz)?\b/.test(s) || /(?:^|[-_\s/,])2g\b/.test(s)) return "2.4GHz";
  if (/5\s*ghz/.test(s) || /(?:^|[-_\s/,])5g\b/.test(s)) return "5GHz";
  return null;
}

/**
 * Derive the band for one radio from its type + operating channel. A type
 * that names its band wins outright (bandNamedByRadioType); otherwise the
 * channel decides, with the type only able to mark a 6 GHz PHY.
 */
export function deriveRadioBand(
  radioType: number | string | null | undefined,
  channel: number | null | undefined,
): RadioBand | null {
  const named = bandNamedByRadioType(radioType);
  if (named) return named;
  const ch = typeof channel === "number" && Number.isFinite(channel) ? channel : null;
  if (ch == null) return null;
  // From here the channel is a GUESS for a 6 GHz radio, whose low channels
  // (1, 5, 9 …) collide with 2.4 GHz and whose 33-177 collide with 5 GHz.
  // radioBandIsGuess says when a caller should not let it overwrite a band
  // another source named.
  if (ch >= 1 && ch <= 14) return "2.4GHz";
  if (ch >= 32 && ch <= 177) return "5GHz";
  if (ch > 177) {
    // 6 GHz extended channels (181–233) have no 5 GHz counterpart.
    return "6GHz";
  }
  return null;
}

/**
 * True when deriveRadioBand's answer for this type + channel rests on the
 * channel alone AND that channel is one a 6 GHz radio can also use (6 GHz
 * channels are 1, 5, 9 … 233, i.e. ≡ 1 mod 4). Such a band is kept only
 * where nothing better is stored: it must never overwrite a band the
 * controller named from the radio type.
 */
export function radioBandIsGuess(
  radioType: number | string | null | undefined,
  channel: number | null | undefined,
): boolean {
  if (bandNamedByRadioType(radioType)) return false;
  if (typeof channel !== "number" || !Number.isFinite(channel)) return false;
  return channel >= 1 && channel <= 177 && channel % 4 === 1;
}
