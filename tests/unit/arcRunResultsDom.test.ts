/**
 * tests/unit/arcRunResultsDom.test.ts — the Azure Arc "Run results" dialog in
 * public/js/agent-ssh-onboarding.js (SSH Deployment card).
 *
 * The dialog reads each machine's run-command outcome back from Azure. These
 * pin the three ways it went wrong in the field:
 *
 *   - a second Check outcomes did nothing (it only re-read rows still showing
 *     "not checked yet"), so a row stuck on "Creating" never moved
 *   - "Creating (exit 0)" rendered green: provisioningState is the ARM
 *     resource's lifecycle, not the script's, and Azure's exit code is 0
 *     before the script runs
 *   - outcomes needed a click at all: the dialog now polls unfinished rows
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { APP_SHELL_STUBS } from "./_appShellStubs.js";

const SRC = readFileSync(resolve(__dirname, "../../public/js/agent-ssh-onboarding.js"), "utf8");

const DISPATCH = {
  dispatched: 2, skipped: 1, failed: 0,
  results: [
    { armId: "/m/web-01", name: "web-01", dispatched: true },
    { armId: "/m/db-01", name: "db-01", dispatched: true },
    { armId: "/m/odd-01", name: "odd-01", dispatched: false, skipped: "OS unknown" },
  ],
};

let win: InstanceType<typeof Window>;
let doc: Document;
/** armId → queue of replies; the last one repeats. */
let replies: Record<string, unknown[]>;
let calls: string[];

async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}
async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
  await flush();
}

function outcome(name: string): string {
  const tr = Array.from(doc.querySelectorAll("#wssh-arc-results tr")).find((r) => r.textContent!.includes(name))!;
  return tr.querySelector(".wssh-arc-outcome")!.textContent || "";
}
function outcomeColor(name: string): string {
  const tr = Array.from(doc.querySelectorAll("#wssh-arc-results tr")).find((r) => r.textContent!.includes(name))!;
  return (tr.querySelector(".wssh-arc-outcome span") as HTMLElement | null)?.getAttribute("style") || "";
}
function checkBtn() {
  return doc.getElementById("wssh-arc-check") as HTMLButtonElement;
}
async function clickCheck() {
  checkBtn().click();
  await flush();
}

function open(timing: { first?: number; every?: number; ceiling?: number } = { first: 60_000, every: 60_000 }) {
  const ns = (win as any).PolarisAgentSshOnboarding;
  ns._setArcPollTiming(timing);
  ns._showArcResults("int-1", DISPATCH);
}

beforeEach(() => {
  win = new Window();
  doc = win.document as unknown as Document;
  replies = {};
  calls = [];
  (win as any).__reply = (armId: string) => {
    calls.push(armId);
    const q = replies[armId] || [null];
    const next = q.length > 1 ? q.shift() : q[0];
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve({ result: next });
  };
  const stubs = `
    function escapeHtml(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, function(c){
      return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]; }); }
    function showToast(){}
    function showConfirm(){ return Promise.resolve(true); }
    function debounce(fn){ return fn; }
    function closeModal(){ document.getElementById("modal-overlay").classList.remove("open"); }
    function openModal(title, body, footer){
      var o = document.getElementById("modal-overlay");
      if (!o) { o = document.createElement("div"); o.id = "modal-overlay"; document.body.appendChild(o); }
      o.classList.add("open");
      o.innerHTML = body + footer;
    }
    function _loadPanelScript(){ return Promise.resolve(); }
    var api = { serverSettings: {
      arcRunResult: function(id, armId){ return window.__reply(armId); },
    } };
  `;
  (win as any).eval(APP_SHELL_STUBS + "\n" + stubs + "\n" + SRC);
});

afterEach(() => {
  // Closing stops any pending poll timer from firing into the next test.
  (win as any).eval("closeModal()");
});

const CREATING = { provisioningState: "Creating", executionState: null, exitCode: null };
const RUNNING = { provisioningState: "Creating", executionState: "Running", exitCode: null };
const OK = { provisioningState: "Succeeded", executionState: "Succeeded", exitCode: 0, stdout: "sshd configured" };
const FAILED = { provisioningState: "Succeeded", executionState: "Failed", exitCode: 2, stderr: "Access denied" };

describe("Arc Run results — Check outcomes", () => {
  it("re-reads unfinished rows on every click, not only the first", async () => {
    replies["/m/web-01"] = [CREATING, OK];
    replies["/m/db-01"] = [CREATING, RUNNING];
    open();
    await clickCheck();
    expect(outcome("web-01")).toBe("Creating");
    await clickCheck();
    expect(outcome("web-01")).toBe("Succeeded (exit 0)sshd configured");
    expect(outcome("db-01")).toBe("Running");
    expect(calls).toEqual(["/m/web-01", "/m/db-01", "/m/web-01", "/m/db-01"]);
  });

  it("stops reading a row once its script has finished", async () => {
    replies["/m/web-01"] = [OK];
    replies["/m/db-01"] = [FAILED];
    open();
    await clickCheck();
    await clickCheck();
    expect(calls).toEqual(["/m/web-01", "/m/db-01"]);
  });

  it("never reads a machine that was not dispatched", async () => {
    open();
    await clickCheck();
    expect(calls).not.toContain("/m/odd-01");
  });

  it("does not paint a still-provisioning command green or show an exit code", async () => {
    replies["/m/web-01"] = [CREATING];
    open();
    await clickCheck();
    expect(outcome("web-01")).not.toMatch(/exit/);
    expect(outcomeColor("web-01")).not.toContain("success");
  });

  it("shows the exit code and the error once a script fails", async () => {
    replies["/m/db-01"] = [FAILED];
    open();
    await clickCheck();
    expect(outcome("db-01")).toBe("Failed (exit 2)Access denied");
    expect(outcomeColor("db-01")).toContain("danger");
  });

  it("paints a finished, exit-0 script green", async () => {
    replies["/m/web-01"] = [OK];
    open();
    await clickCheck();
    expect(outcome("web-01")).toContain("Succeeded (exit 0)");
    expect(outcomeColor("web-01")).toContain("success");
  });

  it("keeps a row whose lookup failed pending, and retries it", async () => {
    replies["/m/web-01"] = [new Error("HTTP 502"), OK];
    open();
    await clickCheck();
    expect(outcome("web-01")).toContain("HTTP 502");
    await clickCheck();
    expect(outcome("web-01")).toContain("Succeeded (exit 0)");
  });

  it("button text carries no ellipsis while checking", async () => {
    open();
    checkBtn().click();
    expect(checkBtn().textContent).toBe("Checking");
    await flush();
    expect(checkBtn().textContent).toBe("Check outcomes");
  });
});

describe("Arc Run results — automatic refresh", () => {
  it("polls unfinished rows without a click until every machine finishes", async () => {
    replies["/m/web-01"] = [CREATING, RUNNING, OK];
    replies["/m/db-01"] = [CREATING, OK];
    open({ first: 5, every: 5 });
    await sleep(60);
    expect(outcome("web-01")).toContain("Succeeded (exit 0)");
    expect(outcome("db-01")).toContain("Succeeded (exit 0)");
    expect(doc.getElementById("wssh-arc-poll")!.textContent).toBe("Every machine has finished.");
    const settled = calls.length;
    await sleep(30);
    expect(calls.length).toBe(settled);
  });

  it("stops polling when the dialog closes", async () => {
    replies["/m/web-01"] = [CREATING];
    open({ first: 5, every: 5 });
    await sleep(20);
    (win as any).eval("closeModal()");
    await flush();
    const atClose = calls.length;
    await sleep(40);
    expect(calls.length).toBe(atClose);
  });

  it("stops polling at the ceiling and says so", async () => {
    replies["/m/web-01"] = [CREATING];
    open({ first: 5, every: 5, ceiling: 20 });
    await sleep(60);
    const atCeiling = calls.length;
    await sleep(30);
    expect(calls.length).toBe(atCeiling);
    expect(doc.getElementById("wssh-arc-poll")!.textContent).toMatch(/Stopped refreshing/);
  });
});

describe("Arc Run results — agent install follow-up", () => {
  /** armId → queue of agentInstall states; the last one repeats. */
  let installs: Record<string, unknown[]>;
  beforeEach(() => {
    installs = {};
    (win as any).__reply = (armId: string) => {
      calls.push(armId);
      const q = replies[armId] || [null];
      const next = q.length > 1 ? q.shift() : q[0];
      const iq = installs[armId] || [null];
      const inst = iq.length > 1 ? iq.shift() : iq[0];
      return Promise.resolve({ result: next, agentInstall: inst });
    };
  });

  function agentCell(name: string): string {
    const tr = Array.from(doc.querySelectorAll("#wssh-arc-results tr")).find((r) => r.textContent!.includes(name))!;
    return tr.querySelector(".wssh-arc-install")?.textContent || "";
  }
  function openFollowing(agentInstall: unknown) {
    const ns = (win as any).PolarisAgentSshOnboarding;
    ns._setArcPollTiming({ first: 60_000, every: 60_000 });
    ns._showArcResults("int-1", { ...DISPATCH, agentInstall });
  }

  it("has no Agent column when the install was not asked for", () => {
    openFollowing({ requested: false, following: false });
    expect(doc.querySelector(".wssh-arc-install")).toBeNull();
  });

  it("keeps reading a finished script until the install is decided", async () => {
    replies["/m/web-01"] = [OK];
    replies["/m/db-01"] = [FAILED];
    installs["/m/web-01"] = [{ state: "waiting" }, { state: "installing" }];
    installs["/m/db-01"] = [{ state: "skipped", detail: "onboarding script did not succeed (Failed, exit 2)" }];
    openFollowing({ requested: true, following: true });
    expect(agentCell("web-01")).toMatch(/waiting/);
    await clickCheck();
    expect(agentCell("web-01")).toMatch(/waiting/);
    expect(agentCell("db-01")).toMatch(/not installed.*did not succeed/);
    await clickCheck();
    expect(agentCell("web-01")).toMatch(/installing/);
    await clickCheck();
    // web-01 read until it left "waiting" (twice), db-01 once; the third click reads neither.
    expect(calls.filter((c) => c === "/m/web-01")).toHaveLength(2);
    expect(calls.filter((c) => c === "/m/db-01")).toHaveLength(1);
  });

  it("says plainly when the server could not follow up", () => {
    openFollowing({ requested: true, following: false, reason: "No agent binaries available" });
    expect(doc.body.textContent).toMatch(/will not be installed/);
    expect(doc.body.textContent).toMatch(/No agent binaries available/);
    expect(doc.querySelector(".wssh-arc-install")).toBeNull();
  });
});
