/**
 * src/utils/deviceLabel.ts — a person-readable name for the browser a user
 * signed in from ("Chrome on Windows", "Safari on iPhone"), guessed from the
 * User-Agent header (business rule 212).
 *
 * It is a LABEL, never an identity: the device is recognised by its cookie, and
 * a browser that lies about itself only mislabels its own row. Order matters —
 * Edge and Opera carry "Chrome" in their UA, Chrome carries "Safari", and iPadOS
 * Safari may claim to be a Mac.
 */

const MAX_UA_LENGTH = 512;

function browserOf(ua: string): string | null {
  if (/\bEdg(e|A|iOS)?\//.test(ua)) return "Edge";
  if (/\b(OPR|Opera)\//.test(ua)) return "Opera";
  if (/\bSamsungBrowser\//.test(ua)) return "Samsung Internet";
  if (/\bFirefox\/|\bFxiOS\//.test(ua)) return "Firefox";
  if (/\bChrome\/|\bCriOS\//.test(ua)) return "Chrome";
  if (/\bSafari\//.test(ua) && /\bVersion\//.test(ua)) return "Safari";
  if (/\bcurl\//i.test(ua)) return "curl";
  return null;
}

function platformOf(ua: string): string | null {
  if (/\biPhone\b/.test(ua)) return "iPhone";
  if (/\biPad\b/.test(ua)) return "iPad";
  if (/\bAndroid\b/.test(ua)) return /\bMobile\b/.test(ua) ? "Android phone" : "Android tablet";
  if (/\bWindows\b/.test(ua)) return "Windows";
  if (/\bCrOS\b/.test(ua)) return "ChromeOS";
  if (/\bMac OS X\b|\bMacintosh\b/.test(ua)) return "Mac";
  if (/\bLinux\b/.test(ua)) return "Linux";
  return null;
}

/** "Chrome on Windows"; "Unknown browser" when the header says nothing useful. */
export function deviceLabelFromUserAgent(userAgent: string | undefined | null): string {
  const ua = (userAgent ?? "").slice(0, MAX_UA_LENGTH);
  const browser = browserOf(ua);
  const platform = platformOf(ua);
  if (browser && platform) return `${browser} on ${platform}`;
  if (browser) return browser;
  if (platform) return `Browser on ${platform}`;
  return "Unknown browser";
}

/** The stored copy of the header: trimmed and capped, null when absent. */
export function storableUserAgent(userAgent: string | undefined | null): string | null {
  const ua = (userAgent ?? "").trim();
  return ua ? ua.slice(0, MAX_UA_LENGTH) : null;
}
