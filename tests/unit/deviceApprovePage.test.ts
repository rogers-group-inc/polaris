/**
 * tests/unit/deviceApprovePage.test.ts — /device-approve.html (business rule
 * 212(c)), the page a "device waiting" email's Review request button opens.
 *
 * Loading is a GET and approving is a POST (a mail gateway's prefetch must
 * never approve); the page never decides who may approve (a 403 from the API
 * is "you're not an approver"); and every state the request can be in by the
 * time someone clicks has its own screen.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE_SRC = readFileSync(join(process.cwd(), "public", "js", "device-approve.js"), "utf-8");

const DEVICE = {
  id: "dev-1",
  userId: "u-1",
  username: "jsmith",
  userDisplayName: "Jane Smith",
  displayName: "Work laptop",
  browser: "Chrome on Windows",
  thumbprint: "7c0e-b14a",
  status: "pending",
  expired: false,
  requestedAt: new Date(Date.now() - 180_000).toISOString(),
  expiresAt: new Date(Date.now() + 720_000).toISOString(),
  lastIp: "203.0.113.40",
  authProvider: "azure",
  approvedBy: null as string | null,
  approvedAt: null as string | null,
  revokedBy: null as string | null,
  revokeKind: null as string | null,
};

const g = globalThis as any;
const tick = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };

function httpError(status: number, message = "nope") {
  const e: any = new Error(message);
  e.status = status;
  return e;
}

async function renderPage(opts?: { device?: Partial<typeof DEVICE>; getFails?: number; approveFails?: { status: number; message: string; after?: Partial<typeof DEVICE> } }) {
  document.body.innerHTML = `
    <div class="da-card" id="da-card">
      <div class="da-brand" id="da-brand" style="display:none"></div>
      <h1 class="da-title" id="da-title">Loading request…</h1>
      <p class="da-lead" id="da-lead"></p>
      <div id="da-body"></div>
    </div>`;
  let row = { ...DEVICE, ...(opts?.device ?? {}) };
  const calls: string[] = [];
  g.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ appName: "" }) }));
  g.PolarisBrandLogo = { applyTo: vi.fn(), onThemeChange: vi.fn() };
  g.api = {
    auth: { me: vi.fn(async () => ({ username: "mlopez" })) },
    devices: {
      get: vi.fn(async () => {
        calls.push("get");
        if (opts?.getFails) throw httpError(opts.getFails);
        return { device: row };
      }),
      approve: vi.fn(async () => {
        calls.push("approve");
        if (opts?.approveFails) {
          if (opts.approveFails.after) row = { ...row, ...opts.approveFails.after };
          throw httpError(opts.approveFails.status, opts.approveFails.message);
        }
        row = { ...row, status: "active", approvedBy: "mlopez", approvedAt: new Date().toISOString() };
        return { ok: true };
      }),
      reject: vi.fn(async () => {
        calls.push("reject");
        row = { ...row, status: "revoked", revokeKind: "rejected", revokedBy: "mlopez" };
        return { ok: true };
      }),
      issueEnrollmentCode: vi.fn(async (userId: string) => {
        calls.push("code:" + userId);
        return { code: "ABCDE-FGHJK", expiresAt: new Date(Date.now() + 900_000).toISOString(), username: "jsmith" };
      }),
    },
  };
  new Function(PAGE_SRC)();
  await tick();
  return {
    calls,
    title: () => document.getElementById("da-title")!.textContent,
    lead: () => document.getElementById("da-lead")!.textContent,
    body: () => document.getElementById("da-body")!,
    click: async (sel: string) => { (document.querySelector(sel) as HTMLElement).click(); await tick(); },
  };
}

describe("device-approve.js", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/device-approve.html?id=dev-1");
    vi.restoreAllMocks();
  });

  it("a waiting request shows who, the thumbprint, and Approve / Reject — and loading approves nothing", async () => {
    const p = await renderPage();
    expect(p.title()).toBe("Approve a browser?");
    expect(p.body().querySelector(".da-thumb")!.textContent).toBe("7c0e-b14a");
    expect(p.body().innerHTML).toContain("jsmith (Jane Smith)");
    expect(p.body().innerHTML).toContain("Azure SAML");
    expect(p.body().querySelector("#da-approve")).toBeTruthy();
    expect(p.body().querySelector("#da-reject")).toBeTruthy();
    expect(p.calls).toEqual(["get"]);
  });

  it("Approve posts, then says so", async () => {
    const p = await renderPage();
    await p.click("#da-approve");
    expect(p.calls).toContain("approve");
    expect(p.title()).toBe("Browser approved");
    // No "Open <user>'s browsers" button: it opened the APPROVER's own session.
    expect(p.body().querySelector('a[href^="/users.html"]')).toBeNull();
  });

  it("at the owner's limit, approving names the browser to de-register: least recently used preselected (rule 212(d))", async () => {
    const p = await renderPage({
      device: {
        atLimit: true,
        ownerBrowsers: [
          { id: "old-1", displayName: "Home PC", browser: "Edge on Windows", lastSeenAt: "2026-10-01T10:00:00Z" },
          { id: "old-2", displayName: "Work phone", browser: "Safari on iPhone", lastSeenAt: "2026-12-08T10:00:00Z" },
        ],
      } as any,
    });
    const btn = p.body().querySelector("#da-approve") as HTMLButtonElement;
    expect(btn.textContent).toBe("De-register Home PC and approve");
    const second = p.body().querySelector('input[value="old-2"]') as HTMLInputElement;
    second.checked = true;
    second.dispatchEvent(new Event("change", { bubbles: true }));
    expect(btn.textContent).toBe("De-register Work phone and approve");
    await p.click("#da-approve");
    expect(g.api.devices.approve).toHaveBeenCalledWith("dev-1", "old-2");
    expect(p.lead()).toContain("Work phone was de-registered");
  });

  it("Reject posts, then says so", async () => {
    const p = await renderPage();
    await p.click("#da-reject");
    expect(p.calls).toContain("reject");
    expect(p.title()).toBe("Request rejected");
  });

  it("someone else got there first: names them", async () => {
    const p = await renderPage({ device: { status: "active", approvedBy: "rkhan", approvedAt: new Date().toISOString() } });
    expect(p.title()).toBe("Already approved");
    expect(p.lead()).toContain("rkhan");
    expect(p.body().querySelector("#da-approve")).toBeNull();
  });

  it("a code redemption names the issuer", async () => {
    const p = await renderPage({ device: { status: "active", approvedBy: "code:rkhan" } });
    expect(p.title()).toBe("Already registered");
    expect(p.lead()).toContain("issued by rkhan");
  });

  it("an approval that loses a race re-reads and shows what is true now", async () => {
    const p = await renderPage({ approveFails: { status: 409, message: "Already decided", after: { status: "active", approvedBy: "rkhan" } } });
    await p.click("#da-approve");
    expect(p.title()).toBe("Already approved");
  });

  it("a refused approval on a still-waiting request keeps the form, with the reason", async () => {
    const p = await renderPage({ approveFails: { status: 403, message: "Only an administrator can act on an administrator's devices." } });
    await p.click("#da-approve");
    expect(p.title()).toBe("Approve a browser?");
    expect(p.body().querySelector(".ack-error")!.textContent).toContain("administrator");
  });

  it("an expired request offers an enrollment code for the owner, shown once", async () => {
    const p = await renderPage({ device: { expired: true } });
    expect(p.title()).toBe("Request expired");
    await p.click("#da-code");
    expect(p.calls).toContain("code:u-1");
    expect(p.title()).toBe("Enrollment code");
    expect(p.body().querySelector(".da-code")!.textContent).toBe("ABCDE-FGHJK");
  });

  it("a 403 on load is 'not an approver'; a 404 is 'not here'", async () => {
    expect((await renderPage({ getFails: 403 })).title()).toBe("You're not an approver");
    expect((await renderPage({ getFails: 404 })).title()).toBe("This request is not here any more");
  });

  it("escapes what the requester typed", async () => {
    const p = await renderPage({ device: { displayName: '<img src=x onerror="alert(1)">' } });
    expect(p.body().querySelector("img")).toBeNull();
    expect(p.body().innerHTML).toContain("&lt;img");
  });
});
