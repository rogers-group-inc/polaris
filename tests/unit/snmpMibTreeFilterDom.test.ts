/**
 * tests/unit/snmpMibTreeFilterDom.test.ts — Asset details → Device Query →
 * SNMP Walk: typing in the Object name field filters the MIB browse tree
 * (`_wireSnmpWalkTab`, `_renderSnmpMibTree` in public/js/assets-snmp.js).
 *
 * The filter is a case-blind substring match on the symbol name, applied in
 * place (rows hidden, never re-rendered — the scroller keeps its position).
 * Only typing narrows the tree: a click on a symbol fills the field without
 * collapsing the list, and a MIB change clears the filter.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach } from "vitest";
import { assetsSource } from "./_assetsSource.js";

const lines = assetsSource().split(/\r?\n/);

function fnSrc(name: string): string {
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`function ${name} not found`);
  const end = lines.findIndex((l, i) => i > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}

const STRUCTURE = {
  moduleName: "TEST-MIB",
  tables: [
    { name: "ifTable", rowSymbol: "ifEntry", columns: ["ifIndex", "ifDescr"] },
    { name: "lldpRemTable", rowSymbol: "lldpRemEntry", columns: ["lldpRemSysName"] },
  ],
  symbols: [
    { name: "sysDescr", baseType: "OCTET STRING", fullOid: "1.3.6.1.2.1.1.1" },
    { name: "sysUpTime", baseType: "TimeTicks", fullOid: "1.3.6.1.2.1.1.3" },
    { name: "ifNumber", baseType: "INTEGER", fullOid: "1.3.6.1.2.1.2.1" },
  ],
};

function wire() {
  document.body.innerHTML =
    '<select id="snmp-walk-mib"></select>' +
    '<label id="snmp-walk-oid-label"></label><input id="snmp-walk-oid">' +
    '<select id="snmp-walk-cred"><option value="c1">c1</option></select>' +
    '<input id="snmp-walk-max" value="500">' +
    '<button id="btn-snmp-walk"></button><button id="btn-snmp-walk-abort"></button>' +
    '<span id="snmp-walk-countdown"></span><button id="btn-snmp-walk-copy"></button>' +
    '<span id="snmp-walk-status"></span>' +
    '<div id="snmp-walk-mib-tree"></div><div id="snmp-walk-results"></div>';
  new Function(
    "var _snmpMibCache = [];\n" +
    "var _snmpMibStructureCache = { 'std:TEST': " + JSON.stringify(STRUCTURE) + " };\n" +
    "var _SNMP_STANDARD_MIBS = [{ id: 'std:TEST', label: 'TEST-MIB' }, { id: 'std:OTHER', label: 'OTHER-MIB' }];\n" +
    "_snmpMibStructureCache['std:OTHER'] = " + JSON.stringify(STRUCTURE) + ";\n" +
    "var _snmpWalkLastMibId = 'std:TEST'; var _snmpWalkLastObjectName = ''; var _snmpWalkLastOid = '1.3.6.1.2.1.1';\n" +
    "var api = { serverSettings: {} };\n" +
    "function showToast() {}\n" +
    "function escapeHtml(s) { return String(s == null ? '' : s); }\n" +
    ["_renderSnmpMibTree", "_applySnmpMibTreeSelection", "_wireSnmpWalkTab"].map(fnSrc).join("\n") +
    "\n_wireSnmpWalkTab({ id: 'a1', ipAddress: '10.0.0.1' });",
  )();
}

const input = () => document.getElementById("snmp-walk-oid") as HTMLInputElement;
const tree = () => document.getElementById("snmp-walk-mib-tree")!;
const visible = () =>
  Array.from(tree().querySelectorAll<HTMLElement>(".snmp-mib-tree-row"))
    .filter((el) => el.style.display !== "none" && (el.closest(".snmp-mib-tree-section") as HTMLElement).style.display !== "none")
    .map((el) => el.getAttribute("data-name"));
const type = (v: string) => {
  input().value = v;
  input().dispatchEvent(new Event("input"));
};
const empty = () => tree().querySelector<HTMLElement>(".snmp-mib-tree-empty")!;

describe("SNMP walk — Object name filters the MIB tree", () => {
  beforeEach(wire);

  it("shows every symbol before anything is typed", () => {
    expect(visible()).toEqual(["ifTable", "lldpRemTable", "sysDescr", "sysUpTime", "ifNumber"]);
  });

  it("narrows to names containing the typed text, case-blind, across both sections", () => {
    type("IF");
    expect(visible()).toEqual(["ifTable", "ifNumber"]);
  });

  it("hides a section with no matching rows", () => {
    type("sys");
    expect(visible()).toEqual(["sysDescr", "sysUpTime"]);
    const sections = Array.from(tree().querySelectorAll<HTMLElement>(".snmp-mib-tree-section"));
    expect(sections.map((s) => s.style.display)).toEqual(["none", ""]);
  });

  it("says so when nothing matches, and recovers when the text is cleared", () => {
    type("nomatch");
    expect(visible()).toEqual([]);
    expect(empty().style.display).toBe("");
    expect(empty().textContent).toContain("nomatch");
    type("");
    expect(visible()).toHaveLength(5);
    expect(empty().style.display).toBe("none");
  });

  it("a click on a symbol fills the field without narrowing the tree", () => {
    type("sys");
    (tree().querySelector('[data-name="sysUpTime"]') as HTMLElement).click();
    expect(input().value).toBe("sysUpTime");
    expect(visible()).toEqual(["sysDescr", "sysUpTime"]);
  });

  it("a MIB change clears the filter", () => {
    type("lldp");
    expect(visible()).toEqual(["lldpRemTable"]);
    const sel = document.getElementById("snmp-walk-mib") as HTMLSelectElement;
    sel.value = "std:OTHER";
    sel.dispatchEvent(new Event("change"));
    expect(visible()).toHaveLength(5);
  });
});
