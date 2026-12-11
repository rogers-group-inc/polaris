/**
 * tests/unit/ipPanelRowMenu.test.ts — the network slide-over's address table
 * row verbs (`_ipRowVerbs` / `_ipRowMenuItems` / `_ipBulkMenuItems` in
 * public/js/ip-panel.js).
 *
 * The table lost its Actions column and its Release Selected button: every verb
 * is now a row-menu item, and a double click on the row runs the PRIMARY one.
 * The operator asked for the double click to open the reservation's Edit dialog,
 * so Edit must be primary wherever the caller may edit — and Reserve where there
 * is nothing to edit yet. The multi-row Release must count only the rows a
 * single-row menu would offer Release on, or it would release a VIP / interface
 * address the row menu deliberately withholds.
 *
 * Functions are sliced out of the browser file by name, as ipPanelStatusDom does.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const panelSrc = readFileSync(resolve(__dirname, "../../public/js/ip-panel.js"), "utf8");
const panelLines = panelSrc.split(/\r?\n/);

function fnSrc(name: string): string {
  const start = panelLines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`ip-panel.js: function ${name} not found`);
  const end = panelLines.findIndex((l, i) => i > start && l === "}");
  if (end < 0) throw new Error(`ip-panel.js: no end of function ${name}`);
  return panelLines.slice(start, end + 1).join("\n");
}

interface Item { label?: string; primary?: boolean; danger?: boolean; disabled?: boolean; heading?: string; separator?: boolean }
interface Model { ip: string; status: string; r: Record<string, unknown> | null; src: Record<string, unknown> }
interface Api {
  model: (ip: Record<string, unknown>) => Model;
  items: (m: Model) => Item[];
  bulk: (ms: Model[]) => Item[];
}

function load(perms: { edit: boolean; reserve: boolean }): Api {
  return new Function(
    "canEditReservation", "canReserveIps",
    `var _ipPanelPushEligible = false; var _ipPanelSubnetId = "s1";
     function _ipPanelClearSelection() {}
     ${fnSrc("_isLeaseBackedInfra")}
     ${fnSrc("_leaseExpiryOf")}
     ${fnSrc("_ipPanelTimeAgoVerbose")}
     ${fnSrc("_ipAllocationPresentation")}
     ${fnSrc("_ipStatusPresentation")}
     ${fnSrc("_ipPanelRowModel")}
     ${fnSrc("_ipRowVerbs")}
     ${fnSrc("_ipRowMenuItems")}
     ${fnSrc("_ipBulkMenuItems")}
     return { model: function (ip) { return _ipPanelRowModel(ip, false); }, items: _ipRowMenuItems, bulk: _ipBulkMenuItems };`,
  )(() => perms.edit, () => perms.reserve) as Api;
}

const labels = (items: Item[]) => items.filter((i) => i.label).map((i) => i.label);
const primary = (items: Item[]) => items.find((i) => i.primary)?.label ?? null;

function addr(address: string, reservation: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  return { address, type: "host", reservation, assetId: null, assetHostname: null, ...extra };
}
const manual = (over: Record<string, unknown> = {}) => ({ id: "r1", status: "active", sourceType: "manual", owner: "ops", hostname: "web1", ...over });

describe("IP panel row menu", () => {
  const api = load({ edit: true, reserve: true });

  it("an editable reservation opens Edit on click / double click and offers Release", () => {
    const items = api.items(api.model(addr("10.0.0.5", manual({ macAddress: "aa:bb:cc:dd:ee:ff" }))));
    expect(primary(items)).toBe("Edit");
    expect(labels(items)).toEqual(["Edit", "Copy IP address", "Copy MAC address", "Copy hostname", "Release reservation"]);
  });

  it("a free address opens Reserve", () => {
    const items = api.items(api.model(addr("10.0.0.6", null)));
    expect(primary(items)).toBe("Reserve");
  });

  it("a lease says Revoke, and Edit stays primary over Reserve", () => {
    const items = api.items(api.model(addr("10.0.0.7", manual({ sourceType: "dhcp_lease" }))));
    expect(primary(items)).toBe("Edit");
    expect(labels(items)).toContain("Reserve");
    expect(labels(items)).toContain("Revoke lease");
  });

  it("an interface address has no verb but copy, and opens its asset when linked", () => {
    const iface = api.model(addr("10.0.0.1", manual({ sourceType: "interface_ip" }), { assetId: "a1", assetHostname: "fw" }));
    const items = api.items(iface);
    expect(primary(items)).toBe("Open asset");
    expect(labels(items)).not.toContain("Release reservation");
    expect(labels(items)).not.toContain("Edit");
  });

  it("network and broadcast rows only copy", () => {
    const items = api.items(api.model({ address: "10.0.0.0", type: "network", reservation: null }));
    expect(primary(items)).toBeNull();
    expect(labels(items)).toEqual(["Copy IP address"]);
  });

  it("without the reservations grant there is no Edit / Reserve / Release", () => {
    const ro = load({ edit: false, reserve: false });
    expect(labels(ro.items(ro.model(addr("10.0.0.5", manual()))))).toEqual(["Copy IP address", "Copy hostname"]);
    expect(labels(ro.items(ro.model(addr("10.0.0.6", null))))).toEqual(["Copy IP address"]);
  });

  it("Status filters on the label the column shows", () => {
    expect(api.model(addr("10.0.0.7", manual({ sourceType: "dhcp_lease" }))).status).toBe("DHCP Lease");
    expect(api.model(addr("10.0.0.6", null)).status).toBe("Available");
  });
});

describe("IP panel selection menu", () => {
  const api = load({ edit: true, reserve: true });

  it("Release counts only the rows a row menu would release", () => {
    const ms = [
      api.model(addr("10.0.0.5", manual({ id: "a" }))),
      api.model(addr("10.0.0.6", null)),
      api.model(addr("10.0.0.7", manual({ id: "b", sourceType: "vip" }))),
    ];
    const items = api.bulk(ms);
    expect(items[0].heading).toBe("3 selected");
    const rel = items.find((i) => i.label && i.label.startsWith("Release"))!;
    expect(rel.label).toBe("Release (1)");
    expect(rel.disabled).toBe(false);
  });

  it("Release greys out, not red, when nothing selected can be released", () => {
    const items = api.bulk([api.model(addr("10.0.0.6", null)), api.model(addr("10.0.0.8", null))]);
    const rel = items.find((i) => i.label === "Release")!;
    expect(rel.disabled).toBe(true);
    expect(rel.danger).toBe(false);
  });
});

describe("IP panel table markup", () => {
  it("has no Actions column and no Release Selected button", () => {
    expect(panelSrc).not.toContain('data-col-id="actions"');
    expect(panelSrc).not.toContain("ip-panel-free-selected-btn");
  });
  it("filters Status from a value list and Lease Expiry by date range", () => {
    expect(panelSrc).toContain('data-sf-key="status" data-sf-options=""');
    expect(panelSrc).toContain('data-sf-key="expiry" data-sf-type="date"');
  });
});
