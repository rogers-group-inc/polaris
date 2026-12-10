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
  thumbprint?: string; asset?: { id: string; name: string } | null; status?: string; expired?: boolean;
};
type Item = { label?: string; disabled?: boolean; danger?: boolean; separator?: boolean; title?: string; primary?: boolean };
interface Api {
  _tableHTML(devices: Device[], opts: { showFirstSeen?: boolean; showAsset?: boolean; showThumbprint?: boolean; emptyText?: string }): string;
  _sortPendingFirst(devices: Device[]): Device[];
  _tipHTML(d: Device): string;
  _menuItems(d: Device, ctx: Record<string, unknown>): Item[];
  openForUser(user: { id: string; username: string }, opts: Record<string, unknown>): void;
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
    expect(html).toContain("This browser");
    expect(html).toContain("data-row-menu-row");
    expect(html).toContain("row-menu-trigger device-menu");
    expect(html).toContain("First seen");
  });

  it("shows Signed in / Signed out from live sessions", () => {
    expect(PD._tableHTML([dev()], {})).toContain("Signed in");
    expect(PD._tableHTML([dev({ signedIn: false, sessionCount: 0 })], {})).toContain("Signed out");
  });

  it("makes the last address a click-to-copy cell and keeps the name free of a native title", () => {
    const html = PD._tableHTML([dev({ name: "Work laptop", displayName: "Work laptop" })], {});
    expect(html).toContain('class="mono copy-cell" title="Click to copy" data-copy="10.0.0.5"');
    expect(html).not.toMatch(/device-menu"[^>]*title=/);
  });

  it("draws the Asset column only when asked, the name a button that opens the asset", () => {
    const d = dev({ asset: { id: "a1", name: "LT-<0042>" } });
    expect(PD._tableHTML([d], {})).not.toContain("Asset");
    const html = PD._tableHTML([d, dev({ id: "d2", asset: null })], { showAsset: true });
    expect(html).toContain("<th style=\"width:160px\">Asset</th>");
    expect(html).toContain('class="dep-tree-link device-asset" data-asset-id="a1"');
    expect(html).toContain("LT-&lt;0042&gt;</button>");
    // Not a .row-menu-trigger: a right click on it must still open the ROW's menu.
    expect(html).not.toMatch(/row-menu-trigger[^"]*device-asset/);
  });

  it("the hover card shows a copyable thumbprint and, for a renamed device, its detected label", () => {
    const tip = PD._tipHTML(dev({ thumbprint: "a3f9-1c22", name: "Work laptop", displayName: "Work laptop" }));
    expect(tip).toContain('data-copy="a3f9-1c22"');
    expect(tip).toContain("copy-cell");
    expect(tip).toContain("Detected as");
    expect(PD._tipHTML(dev({ thumbprint: "a3f9-1c22" }))).not.toContain("Detected as");
  });

  it("draws an empty state with no devices", () => {
    expect(PD._tableHTML([], {})).toContain("empty-state");
  });
});

describe("menuItems", () => {
  const ctx = { canWrite: true, source: {}, reload: () => {}, whoText: "jsmith", whoseText: "jsmith's" };

  it("offers Rename, Sign out and Remove device", () => {
    const labels = PD._menuItems(dev(), ctx).filter((i) => !i.separator).map((i) => i.label);
    expect(labels).toEqual(["Rename", "Sign out", "Remove browser"]);
  });

  it("offers Copy thumbprint first when the device has one, read-only viewers too", () => {
    expect(PD._menuItems(dev({ thumbprint: "a3f9-1c22" }), ctx)[0].label).toBe("Copy thumbprint");
    const ro = PD._menuItems(dev({ thumbprint: "a3f9-1c22" }), { ...ctx, canWrite: false });
    expect(ro[0]).toMatchObject({ label: "Copy thumbprint" });
    expect(ro[0].disabled).toBeFalsy();
  });

  it("the device you are on can be renamed but neither signed out nor removed", () => {
    const items = PD._menuItems(dev({ isCurrent: true }), ctx).filter((i) => !i.separator);
    expect(items.find((i) => i.label === "Rename")!.disabled).toBeFalsy();
    expect(items.find((i) => i.label === "Sign out")!.disabled).toBe(true);
    expect(items.find((i) => i.label === "Remove browser")!.disabled).toBe(true);
  });

  it("a signed-out device's Sign out is greyed; Remove stays", () => {
    const items = PD._menuItems(dev({ signedIn: false, sessionCount: 0 }), ctx).filter((i) => !i.separator);
    expect(items.find((i) => i.label === "Sign out")!.disabled).toBe(true);
    expect(items.find((i) => i.label === "Remove browser")!.disabled).toBeFalsy();
  });

  it("a read-only viewer gets no live verbs", () => {
    const items = PD._menuItems(dev(), { ...ctx, canWrite: false });
    expect(items.every((i) => i.disabled)).toBe(true);
  });
});

// ─── Rule 212(b): a device waiting for approval ──────────────────────────────

describe("pending devices (rule 212(b))", () => {
  const admin = { canWrite: true, admin: true, canApprove: true, source: {}, reload: () => {}, whoText: "jsmith", whoseText: "jsmith's" };
  const pending = (over: Partial<Device> = {}) =>
    dev({ status: "pending", expired: false, signedIn: false, sessionCount: 0, thumbprint: "7c0e-b14a", ...over });

  it("badges a pending request, and an expired one differently", () => {
    expect(PD._tableHTML([pending()], {})).toContain('class="badge badge-reserved"');
    expect(PD._tableHTML([pending()], {})).toContain("Pending");
    expect(PD._tableHTML([pending({ expired: true })], {})).toContain("Request expired");
  });

  it("draws a Thumbprint column, copyable, when asked (the gate is on)", () => {
    const html = PD._tableHTML([pending()], { showThumbprint: true });
    expect(html).toContain(">Thumbprint</th>");
    expect(html).toContain('data-copy="7c0e-b14a"');
    expect(PD._tableHTML([pending()], {})).not.toContain(">Thumbprint</th>");
  });

  it("an approver's menu: Approve is the primary verb, then Copy thumbprint, then Reject", () => {
    const items = PD._menuItems(pending(), admin);
    expect(items.filter((i) => !i.separator).map((i) => i.label)).toEqual(["Approve", "Copy thumbprint", "Reject"]);
    expect(items[0]).toMatchObject({ label: "Approve", primary: true });
    expect(items.find((i) => i.label === "Reject")).toMatchObject({ danger: true });
  });

  it("for a non-approver, Approve and Reject are greyed and nothing is primary", () => {
    const items = PD._menuItems(pending(), { ...admin, canApprove: false });
    expect(items.find((i) => i.label === "Approve")).toMatchObject({ disabled: true });
    expect(items.find((i) => i.label === "Reject")).toMatchObject({ disabled: true });
    expect(items.some((i) => i.primary)).toBe(false);
  });

  it("an expired request cannot be approved but can be rejected", () => {
    const items = PD._menuItems(pending({ expired: true }), admin);
    expect(items.find((i) => i.label === "Approve")).toMatchObject({ disabled: true });
    expect(items.find((i) => i.label === "Reject")!.disabled).toBeFalsy();
  });

  it("My devices (not the admin slide-over) treats its own pending browser like any device", () => {
    const labels = PD._menuItems(pending(), { ...admin, admin: false }).filter((i) => !i.separator).map((i) => i.label);
    expect(labels).not.toContain("Approve");
    expect(labels).toContain("Remove browser");
  });

  it("puts waiting requests first, then expired ones, then the rest in the server's order", () => {
    const rows = [dev({ id: "a" }), pending({ id: "x", expired: true }), dev({ id: "b" }), pending({ id: "p" })];
    expect(PD._sortPendingFirst(rows).map((d) => d.id)).toEqual(["p", "x", "a", "b"]);
  });
});

// ─── Rule 212(d): a browser de-registered for going unused ────────────────────

describe("expired browsers (rule 212(d))", () => {
  const lapsed = () => ({ ...dev({ id: "z", status: "revoked", signedIn: false, thumbprint: "a3f9-1c22" }), lapsedAt: "2026-12-01T10:00:00Z" }) as unknown as Device;

  it("is drawn greyed with an Expired badge, and sorts last", () => {
    const html = PD._tableHTML([lapsed()], {});
    expect(html).toContain('class="pd-lapsed"');
    expect(html).toContain(">Expired</span>");
    expect(PD._sortPendingFirst([lapsed(), dev({ id: "a" })]).map((d) => d.id)).toEqual(["a", "z"]);
  });

  it("offers only Copy thumbprint and Remove browser", () => {
    const items = PD._menuItems(lapsed(), { canWrite: true, admin: true, source: {}, reload: () => {} });
    expect(items.filter((i) => !i.separator).map((i) => i.label)).toEqual(["Copy thumbprint", "Remove browser"]);
  });
});

// ─── The Browsers slide-over's Refresh button ─────────────────────────────────

describe("Browsers slide-over: Refresh", () => {
  it("re-reads the list in place and tells the Users page, without closing", async () => {
    const g = globalThis as Record<string, unknown>;
    let calls = 0;
    let lists: Device[][] = [[dev({ id: "a" })], [dev({ id: "a" }), dev({ id: "b", displayName: "Edge on Windows", status: "pending" })]];
    g.api = { users: { devices: async () => ({ devices: lists[Math.min(calls++, 1)], gate: true, assets: false }) } };
    let closed = false;
    g.buildSlideover = (o: { prefix: string; title: string; headerActions: string; bodyHTML: string; footer: string }) => {
      const el = document.createElement("div");
      el.innerHTML = `<h3 id="${o.prefix}-title">${o.title}</h3><div id="${o.prefix}-meta"></div>${o.headerActions}${o.bodyHTML}${o.footer}`;
      document.body.appendChild(el);
      return { open: () => {}, close: () => { closed = true; } };
    };
    let changes = 0;
    PD.openForUser({ id: "u1", username: "jsmith" }, { canWrite: true, onChange: () => { changes++; } });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.querySelectorAll("#user-devices-content tr[data-row-menu-row]")).toHaveLength(1);

    const btn = document.getElementById("user-devices-refresh") as HTMLButtonElement;
    expect(btn.textContent).toBe("Refresh");
    btn.click();
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe("Refreshing…");
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(2);
    expect(changes).toBe(1);
    expect(document.querySelectorAll("#user-devices-content tr[data-row-menu-row]")).toHaveLength(2);
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe("Refresh");
    expect(closed).toBe(false);
    lists = [];
  });
});
