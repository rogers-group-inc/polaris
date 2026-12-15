// @vitest-environment happy-dom
/**
 * tests/unit/certRenewalCardDom.test.ts — the Automatic renewal card on
 * Server Settings → Web Server (business rule 222,
 * public/js/server-settings-cert-renewal.js): the three sources, the body the
 * card PUTs (secrets only when typed, never `secretSet`), the progress and
 * failing states, the HTTPS Certificate card's expiry pill while renewal is
 * on, and the confirm before a manual upload turns it off.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(process.cwd(), "public", "js", "server-settings-cert-renewal.js"), "utf-8");

const DAY = 24 * 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

const LE = "https://acme-v02.api.letsencrypt.org/directory";
const LE_STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";

function status(over: Record<string, any> = {}): any {
  const base: any = {
    config: {
      source: "off",
      renewalThresholdDays: 14,
      rolloverThresholdDays: 7,
      folderPath: null,
      acme: {
        directoryUrl: LE, email: "ops@example.com", names: ["polaris.example.com"], termsAgreed: true,
        eabKid: null, eabHmacSet: false, challenge: "dns-01", httpPort: 80,
        dns: { provider: "cloudflare", secretSet: true },
        aliasDomain: null, aliasOverrides: {}, dnsLookups: "public", dnsLookupServers: [],
      },
    },
    phase: "idle",
    acme: {
      presets: { letsencrypt: LE, "letsencrypt-staging": LE_STAGING },
      records: [{ name: "polaris.example.com", record: "_acme-challenge.polaris.example.com", cname: null }],
      failures: 0, nextAttemptAt: null, renewNowRequested: false, httpListener: "off",
    },
    live: { fingerprint: "sha256:aa", notAfter: iso(30 * DAY), names: ["polaris.example.com", "10.0.0.5"] },
    pending: null,
    previous: null,
    liveAt: null,
    lastError: null,
    availability: {
      proxyMode: true, installMethod: "wrapper",
      folder: { path: "/opt/polaris/data/cert-import", exists: true, writable: true }, nsupdate: true,
    },
  };
  return deepMerge(base, over);
}

function deepMerge(a: any, b: any): any {
  if (b === null || typeof b !== "object" || Array.isArray(b)) return b;
  const out = { ...a };
  for (const k of Object.keys(b)) out[k] = a && typeof a[k] === "object" && a[k] !== null && !Array.isArray(a[k]) ? deepMerge(a[k], b[k]) : b[k];
  return out;
}

let api: any;
let onChanged: ReturnType<typeof vi.fn>;

async function boot(st: any | Error) {
  const g = globalThis as any;
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  g.formatDateTime = (s: string) => "T(" + s + ")";
  g.showToast = vi.fn();
  g.showConfirm = vi.fn(async () => true);
  api = {
    serverSettings: {
      certRenewalGet: vi.fn(async () => { if (st instanceof Error) throw st; return st; }),
      certRenewalPut: vi.fn(async () => st),
      certRenewalTest: vi.fn(async () => ({ ok: false, steps: [{ step: "account", ok: true, message: "registered" }, { step: "dns", ok: false, message: "CNAME missing" }] })),
      certRenewalRenewNow: vi.fn(async () => st),
      certRenewalCheckNow: vi.fn(async () => st),
    },
  };
  g.api = api;
  new Function(SRC)();
  await g.PolarisCertRenewal.load();
  document.body.innerHTML = '<div id="host">' + g.PolarisCertRenewal.cardHtml() + "</div>";
  onChanged = vi.fn();
  g.PolarisCertRenewal.wire(onChanged);
  return g.PolarisCertRenewal;
}

const $ = (sel: string) => document.querySelector(sel) as HTMLInputElement;
const flush = () => new Promise((r) => setTimeout(r, 0));

function pick(name: string, value: string) {
  const el = document.querySelector(`input[name="${name}"][value="${value}"]`) as HTMLInputElement;
  el.checked = true;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

beforeEach(() => { document.body.innerHTML = ""; });

describe("certificate renewal card", () => {
  it("says why when the status cannot be loaded (not in proxy mode)", async () => {
    await boot(new Error("Proxy mode is off"));
    expect(document.body.textContent).toContain("Unavailable: Proxy mode is off");
    expect($("#cr-save-btn")).toBeNull();
  });

  it("off: Off badge, source first, nothing but the choice and Save; the radios switch the sections", async () => {
    await boot(status());
    expect($(".badge-disabled").textContent).toBe("Off");
    // Source is the first field on the card, ahead of the explanation and the progress.
    expect($("#cr-card").querySelector(".form-group")!.querySelector('input[name="cr-source"]')).not.toBeNull();
    expect($("#cr-body").style.display).toBe("none");
    expect($("#cr-body").contains($("#cr-thresholds"))).toBe(true);
    expect($("#cr-test-btn").style.display).toBe("none");
    expect($("#cr-check-btn").style.display).toBe("none");
    expect($("#cr-save-btn")).not.toBeNull();
    pick("cr-source", "folder");
    expect($("#cr-body").style.display).toBe("");
    expect($("#cr-folder").style.display).toBe("");
    expect($("#cr-acme").style.display).toBe("none");
    expect($("#cr-check-btn").style.display).toBe("");
    pick("cr-source", "acme");
    expect($("#cr-acme").style.display).toBe("");
    expect($("#cr-test-btn").style.display).toBe("");
    pick("cr-source", "off");
    expect($("#cr-body").style.display).toBe("none");
  });

  it("choosing Off hides a change in progress and Renew now until it is saved or undone", async () => {
    await boot(status({ config: { source: "acme" }, phase: "staged", pending: { fingerprint: "sha256:n", notAfter: "2027-01-29T00:00:00Z", receivedAt: "2026-12-15T00:00:00Z", source: "acme", rolloverAt: "2026-12-18T00:00:00Z", agentsReported: 0, agentsTotal: 0 } }));
    expect($("#cr-body").textContent).toContain("Renewal in progress");
    pick("cr-source", "off");
    expect($("#cr-body").style.display).toBe("none");
    expect($("#cr-renew-btn").style.display).toBe("none");
    pick("cr-source", "acme");
    expect($("#cr-renew-btn").style.display).toBe("");
  });

  it("names default to the live certificate's DNS names, never an IP", async () => {
    await boot(status({ config: { acme: { names: [] } } }));
    const chips = [...document.querySelectorAll("#cr-names .dr-chip")].map((c) => c.textContent!.replace("×", "").trim());
    expect(chips).toEqual(["polaris.example.com"]);
  });

  it("saving the folder source PUTs thresholds and the folder, no acme", async () => {
    await boot(status());
    pick("cr-source", "folder");
    $("#cr-renew").value = "20";
    $("#cr-roll").value = "10";
    $("#cr-folder-path").value = "/srv/certs";
    $("#cr-save-btn").click();
    await flush();
    expect(api.serverSettings.certRenewalPut).toHaveBeenCalledWith({
      source: "folder", renewalThresholdDays: 20, rolloverThresholdDays: 10, folderPath: "/srv/certs",
    });
    expect(onChanged).toHaveBeenCalled();
  });

  it("ACME DNS-01: a blank secret keeps the stored one, a typed one is sent, never secretSet", async () => {
    const R = await boot(status({ config: { source: "acme" } }));
    let body = (R as any)._collect();
    expect(body.acme.dns).toEqual({ provider: "cloudflare" });
    expect(body.acme.directoryUrl).toBe(LE);
    expect(body.acme.eabKid).toBeNull();
    $("#cr-dns-secret").value = "tok-123";
    body = (R as any)._collect();
    expect(body.acme.dns).toEqual({ provider: "cloudflare", apiToken: "tok-123" });
    expect(JSON.stringify(body)).not.toContain("secretSet");
  });

  it("switching provider redraws its fields; rfc2136 sends port as a number and a blank zone as null", async () => {
    const R = await boot(status({ config: { source: "acme" } }));
    const sel = $("#cr-dns-provider") as unknown as HTMLSelectElement;
    sel.value = "rfc2136";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    expect($("#cr-dns-keyName")).not.toBeNull();
    $("#cr-dns-server").value = "ns1.example.com";
    $("#cr-dns-keyName").value = "acme-key";
    $("#cr-dns-secret").value = "c2VjcmV0";
    const dns = (R as any)._collect().acme.dns;
    expect(dns).toEqual({ provider: "rfc2136", server: "ns1.example.com", port: 53, keyName: "acme-key", keyAlgorithm: "hmac-sha256", zone: null, keySecret: "c2VjcmV0" });
  });

  it("HTTP-01 sends the challenge port and no dns block; shows the node's listener state", async () => {
    const R = await boot(status({ config: { source: "acme", acme: { challenge: "http-01", httpPort: 8080 } }, acme: { httpListener: "needs-adopt" } }));
    expect($("#cr-http").style.display).toBe("");
    expect($("#cr-dns").style.display).toBe("none");
    expect($("#cr-http").textContent).toContain("Adopt managed mode");
    const body = (R as any)._collect();
    expect(body.acme.httpPort).toBe(8080);
    expect(body.acme.challenge).toBe("http-01");
    expect(body.acme.dns).toBeUndefined();
  });

  it("names: Enter adds a chip, × removes one, a pending typed name is collected", async () => {
    const R = await boot(status({ config: { source: "acme" } }));
    const input = $("#cr-name-input");
    input.value = "Alt.Example.com.";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(document.querySelectorAll("#cr-names .dr-chip").length).toBe(2);
    (document.querySelector('[data-cr-name-remove="0"]') as HTMLElement).click();
    input.value = "third.example.com";
    expect((R as any)._collect().acme.names).toEqual(["alt.example.com", "third.example.com"]);
  });

  it("custom CA shows the directory and EAB fields; the HMAC only when typed", async () => {
    const R = await boot(status({ config: { source: "acme", acme: { directoryUrl: "https://ca.corp/acme", eabKid: "kid1", eabHmacSet: true } } }));
    expect($("#cr-custom-ca").style.display).toBe("");
    let acme = (R as any)._collect().acme;
    expect(acme.directoryUrl).toBe("https://ca.corp/acme");
    expect(acme.eabKid).toBe("kid1");
    expect(acme.eabHmac).toBeUndefined();
    $("#cr-eab-hmac").value = "hmac";
    acme = (R as any)._collect().acme;
    expect(acme.eabHmac).toBe("hmac");
  });

  it("the challenge alias lists each CNAME to create", async () => {
    await boot(status({
      config: { source: "acme", acme: { aliasDomain: "acme.example.net" } },
      acme: { records: [{ name: "polaris.example.com", record: "polaris-example-com.acme.example.net", cname: "_acme-challenge.polaris.example.com" }] },
    }));
    const row = document.querySelector("#cr-dns .cr-records")!;
    expect(row.textContent).toContain("_acme-challenge.polaris.example.com");
    expect(row.textContent).toContain("polaris-example-com.acme.example.net");
  });

  it("Test paints its result in place without re-rendering the form", async () => {
    await boot(status({ config: { source: "acme" } }));
    $("#cr-email").value = "edited@example.com";
    $("#cr-test-btn").click();
    await flush(); await flush();
    expect(api.serverSettings.certRenewalTest).toHaveBeenCalled();
    expect(api.serverSettings.certRenewalTest.mock.calls[0][0].acme.email).toBe("edited@example.com");
    expect(document.querySelectorAll("#cr-test-result .tr-ok").length).toBe(1);
    expect(document.querySelectorAll("#cr-test-result .tr-no").length).toBe(1);
    expect(onChanged).not.toHaveBeenCalled();
    expect($("#cr-email").value).toBe("edited@example.com");
  });

  it("failing: amber edge, the yellow Renewal failing pill, the error and the retry time", async () => {
    await boot(status({
      config: { source: "acme" },
      lastError: { message: "DNS problem: NXDOMAIN", at: iso(-DAY) },
      acme: { failures: 3, nextAttemptAt: iso(DAY) },
    }));
    expect($("#cr-card").className).toContain("severity-edge-amber");
    expect($(".badge-level-warning").textContent).toBe("Renewal failing");
    expect(document.body.textContent).toContain("DNS problem: NXDOMAIN");
    expect(document.body.textContent).toContain("The last 3 attempts failed.");
  });

  it("staged: the stepper and the pin uptake bar", async () => {
    await boot(status({
      config: { source: "folder" }, phase: "staged",
      pending: { fingerprint: "sha256:bb", notAfter: iso(45 * DAY), receivedAt: iso(-DAY), source: "folder", rolloverAt: iso(6 * DAY), agentsReported: 412, agentsTotal: 418 },
    }));
    expect(document.body.textContent).toContain("412 / 418");
    expect(document.body.textContent).toContain("6 agents have not reported");
    expect(document.querySelector(".stepper-step.active")!.textContent).toContain("Pin to agents");
  });

  it("the threshold note follows the fields and refuses rollover ≥ renewal", async () => {
    const R = await boot(status({ config: { source: "folder" } }));
    expect($("#cr-threshold-note").textContent).toContain("7 days between renewal and rollover");
    $("#cr-roll").value = "14";
    $("#cr-roll").dispatchEvent(new Event("input", { bubbles: true }));
    expect($("#cr-threshold-note").textContent).toContain("must be below");
    expect((R as any)._thresholdNoteText(10, 5)).toContain("5 days between");
  });

  it("turning renewal off asks first", async () => {
    await boot(status({ config: { source: "acme" } }));
    (globalThis as any).showConfirm = vi.fn(async () => false);
    pick("cr-source", "off");
    $("#cr-save-btn").click();
    await flush();
    expect(api.serverSettings.certRenewalPut).not.toHaveBeenCalled();
  });

  it("hostnames are not title-cased by the badge class", async () => {
    await boot(status({ config: { source: "acme" } }));
    expect(($("#cr-names .dr-chip") as unknown as HTMLElement).style.textTransform).toBe("none");
  });

  it("no button, option or label ends in an ellipsis", () => {
    expect(SRC).not.toMatch(/\.\.\.["<]|…|&hellip;/);
  });
});

describe("expiry pill and manual upload", () => {
  it("off: the fixed bands (amber under 30 days, red under 7)", async () => {
    const R = await boot(status());
    expect(R.expiryPill(iso(20 * DAY), R.status())).toMatchObject({ pillClass: "badge-reserved", edge: "amber" });
    expect(R.expiryPill(iso(5 * DAY), R.status())).toMatchObject({ pillClass: "badge-deprecated", edge: "red" });
    expect(R.expiryPill(iso(40 * DAY), R.status())).toMatchObject({ pillClass: "badge-available", edge: "ok", hint: "" });
  });

  it("on: green until the Rollover Threshold, amber past it, red in the last three days", async () => {
    const R = await boot(status({ config: { source: "acme" } }));
    expect(R.expiryPill(iso(10.5 * DAY), R.status())).toMatchObject({ edge: "ok" });
    expect(R.expiryPill(iso(5.5 * DAY), R.status())).toMatchObject({ pillClass: "badge-reserved", edge: "amber" });
    expect(R.expiryPill(iso(2.5 * DAY), R.status())).toMatchObject({ edge: "red" });
    expect(R.expiryPill(iso(-DAY), R.status())).toMatchObject({ label: "EXPIRED", edge: "red" });
    expect(R.expiryPill(iso(20 * DAY), R.status()).hint).toContain("Rollover Threshold (7 days)");
  });

  it("a manual upload asks only while renewal is on, and then disables it", async () => {
    let R = await boot(status());
    expect(await R.manualUploadAllowed()).toEqual({ ok: true, disableAutomatic: false });
    expect((globalThis as any).showConfirm).not.toHaveBeenCalled();

    R = await boot(status({ config: { source: "folder" } }));
    expect(await R.manualUploadAllowed()).toEqual({ ok: true, disableAutomatic: true });
    expect((globalThis as any).showConfirm.mock.calls[0][0]).toContain("Turn off automatic renewal?");

    (globalThis as any).showConfirm = vi.fn(async () => false);
    expect(await R.manualUploadAllowed()).toEqual({ ok: false, disableAutomatic: false });
  });
});
