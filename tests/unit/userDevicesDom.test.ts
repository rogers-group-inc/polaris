/**
 * tests/unit/userDevicesDom.test.ts — business rule 212: the shared device
 * table and row menu in public/js/user-devices.js (PolarisDevices), used by the
 * Users page's Devices slide-over and the account menu's My devices.
 *
 * Pinned: names are escaped, the current device is marked and can be neither
 * signed out nor removed from here, a signed-out device's Sign out is greyed,
 * and a read-only viewer gets no live verbs.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Device = {
  id: string; label: string; name: string | null; displayName: string; signedIn: boolean;
  sessionCount: number; isCurrent: boolean; lastSeenAt: string; firstSeenAt: string; lastIp: string | null;
};
type Item = { label?: string; disabled?: boolean; danger?: boolean; separator?: boolean; title?: string };
interface Api {
  _tableHTML(devices: Device[], opts: { showFirstSeen?: boolean; emptyText?: string }): string;
  _menuItems(d: Device, ctx: Record<string, unknown>): Item[];
}

let PD: Api;

function dev(over: Partial<Device> = {}): Device {
  return {
    id: "d1", label: "Chrome on Windows", name: null, displayName: "Chrome on Windows", signedIn: true,
    sessionCount: 1, isCurrent: false, lastSeenAt: "2026-12-07T10:00:00Z", firstSeenAt: "2026-06-18T10:00:00Z", lastIp: "10.0.0.5",
    ...over,
  };
}

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  g.escapeHtml = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.timeAgo = () => "just now";
  g.formatDateTime = (v: string) => v;
  g.formatDate = (v: string) => String(v).slice(0, 10);
  const src = readFileSync(join(process.cwd(), "public", "js", "user-devices.js"), "utf-8");
  new Function(src)();
  PD = (window as unknown as { PolarisDevices: Api }).PolarisDevices;
});

describe("tableHTML", () => {
  it("escapes the device name and marks the current device", () => {
    const html = PD._tableHTML([dev({ displayName: "<img src=x>", isCurrent: true })], { showFirstSeen: true });
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).toContain("This device");
    expect(html).toContain("data-row-menu-row");
    expect(html).toContain("row-menu-trigger device-menu");
    expect(html).toContain("First seen");
  });

  it("shows Signed in / Signed out from live sessions", () => {
    expect(PD._tableHTML([dev()], {})).toContain("Signed in");
    expect(PD._tableHTML([dev({ signedIn: false, sessionCount: 0 })], {})).toContain("Signed out");
  });

  it("draws an empty state with no devices", () => {
    expect(PD._tableHTML([], {})).toContain("empty-state");
  });
});

describe("menuItems", () => {
  const ctx = { canWrite: true, source: {}, reload: () => {}, whoText: "jsmith", whoseText: "jsmith's" };

  it("offers Rename, Sign out and Remove device", () => {
    const labels = PD._menuItems(dev(), ctx).filter((i) => !i.separator).map((i) => i.label);
    expect(labels).toEqual(["Rename", "Sign out", "Remove device"]);
  });

  it("the device you are on can be renamed but neither signed out nor removed", () => {
    const items = PD._menuItems(dev({ isCurrent: true }), ctx).filter((i) => !i.separator);
    expect(items.find((i) => i.label === "Rename")!.disabled).toBeFalsy();
    expect(items.find((i) => i.label === "Sign out")!.disabled).toBe(true);
    expect(items.find((i) => i.label === "Remove device")!.disabled).toBe(true);
  });

  it("a signed-out device's Sign out is greyed; Remove stays", () => {
    const items = PD._menuItems(dev({ signedIn: false, sessionCount: 0 }), ctx).filter((i) => !i.separator);
    expect(items.find((i) => i.label === "Sign out")!.disabled).toBe(true);
    expect(items.find((i) => i.label === "Remove device")!.disabled).toBeFalsy();
  });

  it("a read-only viewer gets no live verbs", () => {
    const items = PD._menuItems(dev(), { ...ctx, canWrite: false });
    expect(items.every((i) => i.disabled)).toBe(true);
  });
});
