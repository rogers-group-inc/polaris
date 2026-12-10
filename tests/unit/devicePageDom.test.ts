/**
 * tests/unit/devicePageDom.test.ts — /device.html, the browser-registration
 * screen (business rules 212(b) and 212(d)).
 *
 * Pinned: Self-Registration offers "Email me a code" only when it is on and
 * the account has an address; the sent state names the masked address and the
 * minutes left, and redeems through /auth/device/enroll; an account with no
 * address is told why; at the browser limit only "Ask an approver" is offered.
 * Rule 212(e): an approver the Self-approval setting covers sees "Approve this
 * browser" first (and "Approve it yourself" while pending); at the limit they
 * are told to de-register one first.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HTML = readFileSync(join(process.cwd(), "public", "device.html"), "utf-8");
const SRC = readFileSync(join(process.cwd(), "public", "js", "device.js"), "utf-8");
const BODY = HTML.slice(HTML.indexOf("<body>") + 6, HTML.indexOf("<script src=\"/js/api.js\""));
const g = globalThis as any;
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

const BASE = { gate: true, signedIn: true, username: "jsmith", https: true, state: "unregistered", maxActive: 5 };

async function render(status: Record<string, unknown>) {
  document.body.innerHTML = BODY;
  g.api = {
    auth: {
      deviceStatus: vi.fn(async () => ({ ...BASE, ...status })),
      requestDevice: vi.fn(async () => ({ state: "pending" })),
      selfApproveDevice: vi.fn(async () => ({ state: "active" })),
      enrollDevice: vi.fn(async () => ({ state: "active" })),
      emailDeviceCode: vi.fn(async () => ({ sent: true, maskedEmail: "j•••@example.com", expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() })),
    },
  };
  g.timeAgo = () => "just now";
  g.PolarisDeviceGate = { clearLocalData: vi.fn() };
  g.PolarisAuthFlow = { fetchBranding: vi.fn(async () => null) };
  g.PolarisBrandLogo = { applyTo: () => ({ showName: true, showSubtitle: false }), onThemeChange: () => {}, setFavicon: () => {} };
  g._csrfHeaders = () => ({});
  new Function(SRC)();
  await tick();
  const $ = (id: string) => document.getElementById(id)!;
  return { $, visible: (id: string) => !$(id).hidden };
}

beforeEach(() => { document.body.innerHTML = ""; });

describe("device.html — registering this browser", () => {
  it("without Self-Registration: a request and an enrollment code, no email button", async () => {
    const p = await render({ selfRegistration: false, hasEmail: true });
    expect(p.visible("dg-unregistered")).toBe(true);
    expect(p.visible("dg-self")).toBe(false);
    expect(p.$("dg-request-btn").textContent).toBe("Request registration");
    expect(p.visible("dg-code")).toBe(true);
    expect(p.visible("dg-no-email")).toBe(false);
  });

  it("with Self-Registration: Email me a code first, the request second", async () => {
    const p = await render({ selfRegistration: true, hasEmail: true, maskedEmail: "j•••@example.com" });
    expect(p.visible("dg-self")).toBe(true);
    expect(p.$("dg-request-btn").textContent).toBe("Ask an administrator to approve it");
    expect(p.$("dg-request-btn").className).toContain("btn-secondary");
  });

  it("sending a code shows Check your email with the masked address and the minutes; the code registers the browser", async () => {
    const p = await render({ selfRegistration: true, hasEmail: true });
    (p.$("dg-email-btn") as HTMLButtonElement).click();
    await tick();
    expect(p.visible("dg-sent")).toBe(true);
    expect(p.visible("dg-unregistered")).toBe(false);
    expect(p.$("dg-sent-msg").textContent).toBe("We sent a code to j•••@example.com. It works once and expires in 15 minutes.");
    (p.$("dg-sent-input") as HTMLInputElement).value = "ABCDE-12345";
    p.$("dg-sent-form").dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    expect(g.api.auth.enrollDevice).toHaveBeenCalledWith("ABCDE-12345");
  });

  it("too many codes is said plainly", async () => {
    const p = await render({ selfRegistration: true, hasEmail: true });
    g.api.auth.emailDeviceCode.mockImplementationOnce(async () => { const e: any = new Error("Too many"); e.status = 429; throw e; });
    (p.$("dg-email-btn") as HTMLButtonElement).click();
    await tick();
    expect(p.visible("dg-sent")).toBe(false);
    expect(p.$("dg-email-error").textContent).toBe("Too many codes sent. Wait a while and try again.");
  });

  it("Self-Registration on but no email address: the request, with why there is no code", async () => {
    const p = await render({ selfRegistration: true, hasEmail: false });
    expect(p.visible("dg-self")).toBe(false);
    expect(p.visible("dg-no-email")).toBe(true);
    expect(p.$("dg-request-btn").textContent).toBe("Request registration");
  });

  it("at the browser limit: Too many registered browsers, Ask an approver, no code entry", async () => {
    const p = await render({ selfRegistration: true, hasEmail: true, atLimit: true });
    expect(p.$("dg-unreg-title").textContent).toBe("Too many registered browsers");
    expect(p.$("dg-unreg-msg").textContent).toContain("You already have 5 registered browsers, jsmith.");
    expect(p.visible("dg-self")).toBe(false);
    expect(p.$("dg-request-btn").textContent).toBe("Ask an approver");
    expect(p.visible("dg-code")).toBe(false);
  });

  it("an approver allowed to approve their own: Approve this browser first; it needs a name, then registers", async () => {
    const p = await render({ selfApprove: true, selfRegistration: true, hasEmail: true });
    expect(p.visible("dg-selfapp")).toBe(true);
    expect(p.visible("dg-self")).toBe(false);
    expect(p.$("dg-request-btn").className).toContain("btn-secondary");
    p.$("dg-selfapp-btn").click();
    await tick();
    expect(p.$("dg-selfapp-error").textContent).toContain("Give this browser a name");
    expect(g.api.auth.selfApproveDevice).not.toHaveBeenCalled();
    (p.$("dg-name") as HTMLInputElement).value = "Work laptop";
    p.$("dg-selfapp-btn").click();
    await tick();
    expect(g.api.auth.selfApproveDevice).toHaveBeenCalledWith("Work laptop");
  });

  it("not allowed: no Approve this browser", async () => {
    const p = await render({ selfApprove: false });
    expect(p.visible("dg-selfapp")).toBe(false);
    expect(p.$("dg-request-btn").className).toContain("btn-primary");
  });

  it("allowed but at the limit: de-register one first", async () => {
    const p = await render({ selfApprove: true, atLimit: true });
    expect(p.visible("dg-selfapp")).toBe(false);
    expect(p.$("dg-unreg-msg").textContent).toContain("De-register one you no longer use first");
  });

  it("the Browser name box is pre-filled with the server's guess, and the request sends it", async () => {
    const p = await render({ suggestedName: "Safari on iPhone" });
    expect((p.$("dg-name") as HTMLInputElement).value).toBe("Safari on iPhone");
    p.$("dg-request-btn").click();
    await tick();
    expect(g.api.auth.requestDevice).toHaveBeenCalledWith("Safari on iPhone");
  });

  it("an unknown browser leaves the box empty, with its placeholder", async () => {
    const p = await render({ suggestedName: "Unknown browser" });
    expect((p.$("dg-name") as HTMLInputElement).value).toBe("");
  });

  it("on Android, the client-hint model replaces 'Android phone'", async () => {
    const getHighEntropyValues = vi.fn(async () => ({ model: "Pixel 8" }));
    Object.defineProperty(navigator, "userAgentData", { value: { getHighEntropyValues }, configurable: true });
    try {
      const p = await render({ suggestedName: "Chrome on Android phone" });
      expect(getHighEntropyValues).toHaveBeenCalledWith(["model"]);
      expect((p.$("dg-name") as HTMLInputElement).value).toBe("Chrome on Pixel 8");
    } finally {
      delete (navigator as any).userAgentData;
    }
  });

  it("pending and allowed: Approve it yourself", async () => {
    const p = await render({ state: "pending", selfApprove: true, request: { displayName: "Desk", thumbprint: "ab12-cd34" } });
    expect(p.visible("dg-pending")).toBe(true);
    expect(p.visible("dg-pending-selfapp")).toBe(true);
    p.$("dg-pending-selfapp-btn").click();
    await tick();
    expect(g.api.auth.selfApproveDevice).toHaveBeenCalledWith("");
  });
});
