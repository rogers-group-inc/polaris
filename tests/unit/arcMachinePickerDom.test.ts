/**
 * tests/unit/arcMachinePickerDom.test.ts — the Azure Arc "Choose machines"
 * picker in public/js/agent-ssh-onboarding.js (SSH Deployment card).
 *
 * The picker dispatches a script that runs as root/SYSTEM, so what it sends
 * must be exactly what the operator ticked. These pin the TableSF conversion:
 * per-column sort + filters, no Resource group column, and a selection that
 * lives outside the DOM so a sort or filter repaint cannot drop or add a tick.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { APP_SHELL_STUBS } from "./_appShellStubs.js";

const TABLE_SF_SRC = readFileSync(resolve(__dirname, "../../public/js/table-sf.js"), "utf8");
const SRC = readFileSync(resolve(__dirname, "../../public/js/agent-ssh-onboarding.js"), "utf8");

const MACHINES = [
  { armId: "/sub/x/m/web-02", name: "web-02", osType: "Windows", status: "Connected", resourceGroup: "rg", agent: null },
  { armId: "/sub/x/m/db-01", name: "db-01", osType: "Linux", status: "Disconnected", resourceGroup: "rg",
    agent: { assetId: "a1", installStatus: "active", agentVersion: "0.31.0", lastSeenAt: null } },
  { armId: "/sub/x/m/web-10", name: "web-10", osType: "Windows", status: "Connected", resourceGroup: "rg", agent: null },
  { armId: "/sub/x/m/odd-01", name: "odd-01", osType: "", status: "Connected", resourceGroup: "rg", agent: null },
];

let win: InstanceType<typeof Window>;
let doc: Document;
let runCalls: string[][];
let installFlags: unknown[];

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

async function openPicker() {
  const btn = doc.createElement("button");
  btn.setAttribute("data-wssh-arc", "int-1");
  btn.setAttribute("data-wssh-arc-name", "Arc prod");
  doc.body.appendChild(btn);
  (win as any).PolarisAgentSshOnboarding._openArcMachinePicker(btn);
  await flush();
}

function rowNames(): string[] {
  return Array.from(doc.querySelectorAll("#wssh-arc-rows tr td:nth-child(2)")).map((td) => td.textContent || "");
}

function tick(name: string) {
  const box = Array.from(doc.querySelectorAll<HTMLInputElement>(".wssh-arc-pick"))
    .find((c) => c.closest("tr")!.textContent!.includes(name))!;
  box.checked = true;
  box.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
}

beforeEach(() => {
  win = new Window();
  doc = win.document as unknown as Document;
  runCalls = [];
  (win as any).__runCalls = runCalls;
  (win as any).__machines = MACHINES;
  const stubs = `
    function escapeHtml(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, function(c){
      return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]; }); }
    function showToast(){}
    function showConfirm(){ return Promise.resolve(true); }
    function debounce(fn){ return fn; }
    function closeModal(){}
    function openModal(title, body, footer){
      var m = document.getElementById("modal-host");
      if (!m) { m = document.createElement("div"); m.id = "modal-host"; document.body.appendChild(m); }
      m.innerHTML = body + footer;
    }
    function _loadPanelScript(){ return Promise.resolve(); }
    var api = { serverSettings: {
      arcMachines: function(){ return Promise.resolve({ machines: window.__machines }); },
      arcRun: function(id, armIds, installAgent){ window.__runCalls.push(armIds); window.__installFlags.push(installAgent); return Promise.resolve({ dispatched: armIds.length, skipped: 0, failed: 0, results: [] }); },
    } };
    function canDeployAgent(){ return window.__canDeploy === true; }
  `;
  installFlags = [];
  (win as any).__installFlags = installFlags;
  (win as any).eval(APP_SHELL_STUBS + "\n" + stubs + "\n" + TABLE_SF_SRC + "\n" + SRC);
});

describe("Arc machine picker", () => {
  it("has sortable/filterable columns and no Resource group column", async () => {
    await openPicker();
    const heads = Array.from(doc.querySelectorAll("#modal-host thead th")).map((th) => th.textContent || "");
    expect(heads.join(" ")).not.toMatch(/Resource group/i);
    const keys = Array.from(doc.querySelectorAll("#modal-host thead th[data-sf-key]")).map((th) => th.getAttribute("data-sf-key"));
    expect(keys).toEqual(["name", "osLabel", "statusLabel", "agentLabel"]);
    expect(doc.querySelectorAll("#modal-host .sf-sort-icon").length).toBe(4);
    expect(doc.getElementById("wssh-arc-filter")).toBeNull();
  });

  it("sorts the Machine column naturally", async () => {
    await openPicker();
    const nameHeader = doc.querySelector('th[data-sf-key="name"] .sf-header') as HTMLElement;
    nameHeader.click();
    expect(rowNames()).toEqual(["db-01", "odd-01", "web-02", "web-10"]);
    nameHeader.click();
    expect(rowNames()).toEqual(["web-10", "web-02", "odd-01", "db-01"]);
  });

  it("keeps a tick through a sort and through a filter that hides the row", async () => {
    await openPicker();
    tick("web-02");
    (doc.querySelector('th[data-sf-key="name"] .sf-header') as HTMLElement).click();
    const box = Array.from(doc.querySelectorAll<HTMLInputElement>(".wssh-arc-pick"))
      .find((c) => c.getAttribute("data-armid") === "/sub/x/m/web-02")!;
    expect(box.checked).toBe(true);

    // OS filter → Linux only: web-02 is hidden but still selected.
    const pop = doc.querySelector('th[data-sf-key="osLabel"] .sf-multi-popover') as HTMLElement;
    const linux = pop.querySelector('input[value="Linux"]') as HTMLInputElement;
    linux.checked = true;
    pop.dispatchEvent(new win.Event("change") as unknown as Event);
    expect(rowNames()).toEqual(["db-01"]);
    expect(doc.getElementById("wssh-arc-run")!.textContent).toBe("Run on 1 machine");
  });

  it("header tick box takes only the filtered rows, skipping unknown-OS and active-agent machines", async () => {
    await openPicker();
    const pop = doc.querySelector('th[data-sf-key="statusLabel"] .sf-multi-popover') as HTMLElement;
    (pop.querySelector('input[value="Connected"]') as HTMLInputElement).checked = true;
    pop.dispatchEvent(new win.Event("change") as unknown as Event);
    expect(rowNames().sort()).toEqual(["odd-01", "web-02", "web-10"]);

    const all = doc.getElementById("wssh-arc-all") as HTMLInputElement;
    all.checked = true;
    all.dispatchEvent(new win.Event("change") as unknown as Event);
    expect(all.checked).toBe(true);
    expect(doc.getElementById("wssh-arc-run")!.textContent).toBe("Run on 2 machines");

    (doc.getElementById("wssh-arc-run") as HTMLButtonElement).click();
    await flush();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].slice().sort()).toEqual(["/sub/x/m/web-02", "/sub/x/m/web-10"]);
    // No Agent Deploy: no install box, and the run never asks for one.
    expect(doc.getElementById("wssh-arc-install")).toBeNull();
    expect(installFlags).toEqual([false]);
  });

  it("offers install-after-onboarding to Agent Deploy, ticked, and sends it", async () => {
    (win as any).__canDeploy = true;
    await openPicker();
    const box = doc.getElementById("wssh-arc-install") as HTMLInputElement;
    expect(box).not.toBeNull();
    expect(box.checked).toBe(true);
    tick("web-02");
    (doc.getElementById("wssh-arc-run") as HTMLButtonElement).click();
    await flush();
    expect(installFlags).toEqual([true]);
  });

  it("sends installAgent=false when the box is unticked", async () => {
    (win as any).__canDeploy = true;
    await openPicker();
    (doc.getElementById("wssh-arc-install") as HTMLInputElement).checked = false;
    tick("web-02");
    (doc.getElementById("wssh-arc-run") as HTMLButtonElement).click();
    await flush();
    expect(installFlags).toEqual([false]);
  });
});
