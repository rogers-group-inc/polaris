/**
 * tests/unit/deviceLabel.test.ts — business rule 212: the guessed device label.
 * Order-sensitive UAs (Edge and Opera carry "Chrome", Chrome carries "Safari").
 */

import { describe, it, expect } from "vitest";
import { deviceLabelFromUserAgent, storableUserAgent } from "../../src/utils/deviceLabel.js";

const UA = {
  chromeWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  edgeWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  safariIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  chromeIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1",
  firefoxMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.6; rv:133.0) Gecko/20100101 Firefox/133.0",
  safariMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  chromeAndroid: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  operaLinux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0",
};

describe("deviceLabelFromUserAgent", () => {
  it.each([
    [UA.chromeWin, "Chrome on Windows"],
    [UA.edgeWin, "Edge on Windows"],
    [UA.safariIphone, "Safari on iPhone"],
    [UA.chromeIphone, "Chrome on iPhone"],
    [UA.firefoxMac, "Firefox on Mac"],
    [UA.safariMac, "Safari on Mac"],
    [UA.chromeAndroid, "Chrome on Android phone"],
    [UA.operaLinux, "Opera on Linux"],
  ])("%s → %s", (ua, label) => {
    expect(deviceLabelFromUserAgent(ua)).toBe(label);
  });

  it("falls back when the header says nothing useful", () => {
    expect(deviceLabelFromUserAgent(undefined)).toBe("Unknown browser");
    expect(deviceLabelFromUserAgent("")).toBe("Unknown browser");
    expect(deviceLabelFromUserAgent("curl/8.4.0")).toBe("curl");
  });
});

describe("storableUserAgent", () => {
  it("trims, caps at 512 and maps empty to null", () => {
    expect(storableUserAgent("  x  ")).toBe("x");
    expect(storableUserAgent("")).toBeNull();
    expect(storableUserAgent(null)).toBeNull();
    expect(storableUserAgent("a".repeat(600))!.length).toBe(512);
  });
});
