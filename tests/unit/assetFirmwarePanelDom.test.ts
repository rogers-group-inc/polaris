/**
 * tests/unit/assetFirmwarePanelDom.test.ts — the Firmware card on the asset
 * details System tab (`assetFirmwarePanelHTML` and friends in
 * public/js/assets.js; business rule 87).
 *
 * The card is the only place an operator sees what the Repository can do to
 * THIS device, so what is pinned is the state vocabulary the server hands it
 * and what each state withholds: the Upgrade verb is assets:write-only (the
 * facts stay visible at read); a running flash shows stage and percent and no
 * verb; a card for a server does not exist at all (a FortiGate has one); and the
 * approval dialog names the exact image — version, platform, file, hash —
 * with the button dead until the operator says they checked it.
 *
 * assets.js is a ~20k-line browser script with no module boundary, so the
 * functions under test are sliced out by name and eval'd — the approach of
 * tests/unit/assetAgentPanelOfferDom.test.ts.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadSharedModules } from "./_sharedModules.js";
import { assetsSource } from "./_assetsSource.js";

// assets.js / the mobile files read PolarisChartShared + PolarisAssetShared,
// which their pages load first (public/js/chart-shared.js, asset-shared.js).
loadSharedModules();

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const g = globalThis as Record<string, any>;
const assetsLines = assetsSource().split(/\r?\n/);

function fnSrc(name: string): string {
  const start = assetsLines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`assets.js: function ${name} not found`);
  const end = assetsLines.findIndex((l, i) => i > start && l === "}");
  if (end < 0) throw new Error(`assets.js: no end of function ${name}`);
  return assetsLines.slice(start, end + 1).join("\n");
}
function varSrc(name: string): string {
  const start = assetsLines.findIndex((l) => l.startsWith(`var ${name} = `));
  if (start < 0) throw new Error(`assets.js: var ${name} not found`);
  const end = assetsLines.findIndex((l, i) => i >= start && /;\s*$/.test(l));
  return assetsLines.slice(start, end + 1).join("\n");
}

// The card reads two keys: `assets` (write = the Upgrade verb, 2026-09-26) and
// `firmware` (read = the "Open the Repository" link). Each test sets both.
let perms: Record<string, string> = {};
const RANK: Record<string, number> = { none: 0, read: 1, write: 2, fullwrite: 3 };

beforeEach(() => {
  perms = { assets: "write", firmware: "read" };
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.timeAgo = () => "5 minutes ago";
  g.formatDateTime = (v: unknown) => new Date(v as string).toISOString();
  g.formatBytes = (n: number) => n + " B";
  g.permAtLeast = (key: string, want: string) => RANK[perms[key] ?? "none"]! >= RANK[want]!;
  for (const name of ["_assetFirmwareEligible", "_fwBadge", "_fwImageLine", "_fwRunResultHTML", "_fwStageRow", "_fwProgressHTML", "_fwRunHistoryHTML", "assetFirmwarePanelHTML", "_fwApprovalBlockHTML", "_fwApprovalModalHTML", "_fwScheduleFieldsHTML", "_fwNotifyEditor", "_opPolicyLocks", "_opPolicyNote", "_fwNotifyHTML", "_fwLocalInputValue", "_fwBrowserZone", "_fwWhenText"]) {
    (0, eval)(fnSrc(name));
  }
  (0, eval)(varSrc("_FW_STAGE_LABELS"));
  // The notify editor (To / Cc / Bcc picker + email channels) lives in recipient-picker.js.
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/recipient-picker.js"), "utf8"));
  (0, eval)(varSrc("_FW_NOTIFY_HINT_NOW"));
  (0, eval)(varSrc("_FW_NOTIFY_HINT_SCHEDULED"));
});

const asset = (over: Record<string, unknown> = {}) => ({ id: "a1", hostname: "lab-sw1", ipAddress: "10.0.0.5", serialNumber: "S108FFTF23001234", assetType: "switch", ...over });
const image = (over: Record<string, unknown> = {}) => ({
  id: "img-1", manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF", platform: "S108FF", versionLabel: "7.6.8 build1164",
  role: "primary", filename: "FSW_108F-v7-build1164-FORTINET.out", sizeBytes: 45678901, sha256: "deadbeef", uploadedBy: "dmoore", uploadedAt: "2026-09-20T14:02:00Z", ...over,
});
const fw = (over: Record<string, unknown> = {}) => ({
  state: "available", available: true, reason: null, engine: "fortiswitch-https", platform: "S108FF", current: "7.4.3 build0542",
  image: image(), backupImage: null, credential: { credentialId: "c1", credentialName: "FSW admin", scope: "manufacturer" }, blockers: [], activeRun: null, lastRun: null, ...over,
});
function render(a: Record<string, unknown>, f: unknown): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = g.assetFirmwarePanelHTML(a, f);
  return host;
}
const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

describe("who gets a card", () => {
  it("switches, access points and firewalls only", () => {
    expect(g._assetFirmwareEligible(asset())).toBe(true);
    expect(g._assetFirmwareEligible(asset({ assetType: "access_point" }))).toBe(true);
    expect(g._assetFirmwareEligible(asset({ assetType: "server" }))).toBe(false);
    expect(g._assetFirmwareEligible(asset({ assetType: "firewall" }))).toBe(true);
    expect(g.assetFirmwarePanelHTML(asset({ assetType: "server" }), fw())).toBe("");
    expect(g.assetFirmwarePanelHTML(asset(), null)).toBe("");
  });
});

describe("the states, in the server's words", () => {
  it("unsupported: the reason, no verb", () => {
    const r = render(asset(), fw({ state: "unsupported", available: false, reason: "No upgrade engine for Aruba switches — images can be stored in the Repository but Polaris cannot apply them.", image: null }));
    expect(text(r)).toContain("Not supported");
    expect(text(r)).toContain("No upgrade engine for Aruba switches");
    expect(r.querySelector("#btn-fw-upgrade")).toBeNull();
  });
  it("no-image: the reason and a link to the Repository", () => {
    const r = render(asset(), fw({ state: "no-image", available: false, reason: "No firmware is in the Repository for Fortinet switches.", image: null }));
    expect(text(r)).toContain("No image");
    expect(r.querySelector('a[href="/server-settings.html?tab=firmware"]')).not.toBeNull();
  });
  it("up-to-date: the Current badge", () => {
    const r = render(asset(), fw({ state: "up-to-date", available: false, reason: "No Repository image is newer than 7.6.8 build1164.", current: "7.6.8 build1164", image: null }));
    expect(text(r)).toContain("Current");
    expect(text(r)).toContain("Running 7.6.8 build1164");
  });
  it("no-credential: amber, the image still shown, the link", () => {
    const r = render(asset(), fw({ state: "no-credential", available: false, reason: "7.6.8 build1164 is available, but no device admin login is bound…", credential: null }));
    expect(text(r)).toContain("No login bound");
    expect(r.querySelector("#btn-fw-upgrade")).toBeNull();
  });
  it("available at assets:write: the facts and the verb, naming the version", () => {
    const r = render(asset(), fw());
    expect(text(r)).toContain("Upgrade available");
    expect(text(r)).toContain("Current: 7.4.3 build0542");
    expect(text(r)).toContain("Available: 7.6.8 build1164 (S108FF)");
    expect(text(r)).toContain("Login: FSW admin (manufacturer binding)");
    expect(text(r.querySelector("#btn-fw-upgrade"))).toBe("Upgrade firmware to 7.6.8 build1164…");
    expect(r.querySelector("#btn-fw-history")).not.toBeNull();
  });
  it("available at assets:read: the facts, the hint, no verb", () => {
    perms = { assets: "read", firmware: "read" };
    const r = render(asset(), fw());
    expect(text(r)).toContain("Available: 7.6.8 build1164");
    expect(r.querySelector("#btn-fw-upgrade")).toBeNull();
    expect(text(r)).toMatch(/needs Read-Write on Assets/);
  });
  it("Repository Read-Write alone does not flash — uploading an image is not upgrading a device", () => {
    perms = { assets: "read", firmware: "write" };
    expect(render(asset(), fw()).querySelector("#btn-fw-upgrade")).toBeNull();
    // …and the verb needs no Repository grant at all.
    perms = { assets: "write", firmware: "none" };
    expect(render(asset(), fw()).querySelector("#btn-fw-upgrade")).not.toBeNull();
  });
  it("names the backup when it is also eligible", () => {
    const r = render(asset(), fw({ backupImage: image({ id: "img-2", role: "backup", versionLabel: "7.6.5 build1105" }) }));
    expect(text(r)).toContain("Also eligible: 7.6.5 build1105 (S108FF) (the model’s backup)");
  });
  it("running: stage, percent rows done/active, step, no verb", () => {
    const run = { id: "run-1", status: "running", stage: "deploying", fromVersion: "7.4.3 build0542", toVersion: "7.6.8 build1164", progress: { erase: 100, write: 40, verify: 0, curStep: 2, totStep: 5 }, startedAt: "2026-09-25T01:00:00Z" };
    const r = render(asset(), fw({ state: "running", available: false, activeRun: run }));
    expect(text(r)).toContain("Upgrading");
    // The switch's step counter is never shown — prod saw it pinned at 6/40.
    expect(text(r)).toContain("Stage: Deploying");
    expect(text(r)).not.toMatch(/step \d+ of \d+/);
    const rows = Array.from(r.querySelectorAll(".fw-stage"));
    expect(rows.map((x) => text(x.querySelector(".fw-stage-label")))).toEqual(["Erasing flash", "Writing image", "Verifying image"]);
    expect(rows[0]!.classList.contains("is-done")).toBe(true);
    expect(rows[1]!.classList.contains("is-active")).toBe(true);
    expect((rows[1]!.querySelector(".fw-progress-fill") as HTMLElement).getAttribute("style")).toMatch(/width:40%/);
    expect(r.querySelector("#btn-fw-upgrade")).toBeNull();
    expect(r.querySelector("#asset-fw-progress")).not.toBeNull();
  });
  it("rebooting and verifying draw indeterminate rows once reached", () => {
    const r = render(asset(), fw({ state: "running", available: false, activeRun: { id: "r", status: "running", stage: "verifying", toVersion: "7.6.8 build1164", progress: { erase: 100, write: 100, verify: 100 } } }));
    const labels = Array.from(r.querySelectorAll(".fw-stage")).map((x) => text(x.querySelector(".fw-stage-label")));
    expect(labels).toEqual(["Erasing flash", "Writing image", "Verifying image", "Rebooting", "Verifying new version"]);
    expect(r.querySelectorAll(".fw-progress.is-indeterminate")).toHaveLength(1);
  });
  it("the monitoring wait: finished no-percent steps read FULL, only the wait slides", () => {
    const r = render(asset(), fw({ state: "running", available: false, activeRun: { id: "r", status: "running", stage: "recovering", toVersion: "7.6.8 build1164", progress: null } }));
    const rows = Array.from(r.querySelectorAll(".fw-stage"));
    expect(rows.map((x) => text(x.querySelector(".fw-stage-label")))).toEqual(["Rebooting", "Verifying new version", "Waiting for monitoring to answer"]);
    expect(text(r)).toContain("Stage: Waiting for monitoring to answer");
    for (const done of rows.slice(0, 2)) {
      expect(done.classList.contains("is-done")).toBe(true);
      expect((done.querySelector(".fw-progress-fill") as HTMLElement).getAttribute("style")).toMatch(/width:100%/);
    }
    expect(rows[2]!.querySelector(".fw-progress.is-indeterminate")).not.toBeNull();
    expect(r.querySelectorAll(".fw-progress.is-indeterminate")).toHaveLength(1);
  });
  it("shows the last run's result under the facts: succeeded, unverified, failed", () => {
    expect(text(render(asset(), fw({ lastRun: { status: "succeeded", result: "upgraded", verifiedVersion: "7.6.8 build1164", toVersion: "7.6.8 build1164", finishedAt: "2026-09-25T01:20:00Z" } })))).toContain("Upgraded to 7.6.8 build1164, 5 minutes ago");
    expect(text(render(asset(), fw({ lastRun: { status: "unverified", toVersion: "7.6.8 build1164", error: "no answer" } })))).toMatch(/couldn’t confirm the version/);
    const failed = render(asset(), fw({ lastRun: { status: "failed", stage: "staging", toVersion: "7.6.8 build1164", error: "the switch did not accept the image (500)" } }));
    expect(text(failed)).toContain("Upgrade to 7.6.8 build1164 failed at uploading image: the switch did not accept the image (500)");
  });
  it("an error reading availability is one honest line", () => {
    const r = render(asset(), { error: "request failed" });
    expect(text(r)).toContain("Couldn’t read upgrade status: request failed");
    expect(r.querySelector("#btn-fw-history")).toBeNull();
  });
});

describe("the approval dialog", () => {
  it("names the device and every fact about the image, and no radio when there is one image", () => {
    const host = document.createElement("div");
    host.innerHTML = g._fwApprovalModalHTML(asset(), fw());
    const t = text(host);
    expect(t).toContain("lab-sw1 (10.0.0.5)");
    expect(t).toContain("S108FFTF23001234");
    expect(Array.from(host.querySelectorAll("dd")).map(text)).toContain("7.4.3 build0542");
    expect(t).toContain("FSW admin (manufacturer binding)");
    expect(t).toContain("7.6.8 build1164 · the model’s primary image");
    expect(t).toContain("FSW_108F-v7-build1164-FORTINET.out (45678901 B)");
    expect(t).toContain("deadbeef");
    expect(t).toContain("Fortinet › switch › FortiSwitch S108FF");
    expect(host.querySelectorAll('input[name="fw-approve-image"]')).toHaveLength(1);
    expect((host.querySelector('input[name="fw-approve-image"]') as HTMLElement).getAttribute("style")).toMatch(/display:none/);
    expect(host.querySelector("#fw-approve-ack")).not.toBeNull();
    expect(t).toMatch(/reboots during the upgrade/);
  });
  it("offers the backup as a second radio with the primary checked", () => {
    const host = document.createElement("div");
    host.innerHTML = g._fwApprovalModalHTML(asset(), fw({ backupImage: image({ id: "img-2", role: "backup", versionLabel: "7.6.5 build1105" }) }));
    const radios = Array.from(host.querySelectorAll('input[name="fw-approve-image"]')) as HTMLInputElement[];
    expect(radios.map((r) => r.value)).toEqual(["img-1", "img-2"]);
    expect(radios[0]!.hasAttribute("checked")).toBe(true);
    expect(radios[1]!.hasAttribute("checked")).toBe(false);
    expect(text(host)).toContain("the backup is this model’s previous image");
    expect(text(host)).toContain("7.6.5 build1105 · the model’s backup image");
  });
});

describe("the handoff from openViewModal to the async-sections mount", () => {
  // The availability is read in openViewModal but rendered from
  // _mountAssetViewAsyncSections; the first browser open of a mock AP threw
  // "firmwareAvail is not defined" because the helper never received it.
  it("_mountAssetViewAsyncSections takes firmwareAvail as a parameter and the caller passes it", () => {
    const mountSrc = fnSrc("_mountAssetViewAsyncSections");
    expect(mountSrc.split("\n")[0]).toContain("firmwareAvail)");
    expect(mountSrc).toContain("_rerenderFirmwarePanel(a, firmwareAvail)");
    const call = assetsLines.find((l) => l.includes("_mountAssetViewAsyncSections(a,"));
    expect(call).toContain("firmwareAvail);");
  });
});

// ─── Scheduled upgrades (business rule 93) ───────────────────────────────────
// One dialog for now and later: the card has ONE upgrade verb, and the dialog's
// "Schedule for later" box turns the flash into a booking (operator decision,
// 2026-10-06 — two buttons on the card were one too many).
describe("scheduled upgrades: one Upgrade button, a Schedule for later box in its dialog", () => {
  beforeEach(() => {
    for (const name of ["_fwScheduleHTML", "_fwParseEmails"]) {
      (0, eval)(fnSrc(name));
    }
  });
  const booking = (over: Record<string, unknown> = {}) => ({
    id: "sch-1", assetId: "a1", imageId: "img-1", toVersion: "7.6.8 build1164", scheduledFor: new Date(Date.now() + 9 * 3_600_000).toISOString(),
    notifyEmails: ["ops@example.com", "noc@example.com"], status: "pending", error: null, createdBy: "alice", ...over,
  });
  const dialog = (f: unknown, opts?: Record<string, unknown>) => {
    const host = document.createElement("div");
    host.innerHTML = g._fwApprovalModalHTML(asset(), f, opts);
    return host;
  };

  it("the card offers ONE verb — Upgrade — and no separate Schedule button", () => {
    const el = render(asset(), fw());
    expect(text(el.querySelector("#btn-fw-upgrade"))).toBe("Upgrade firmware to 7.6.8 build1164…");
    expect(el.querySelector("#btn-fw-schedule")).toBeNull();
    expect(el.querySelectorAll("button.btn-primary, button.btn-secondary").length).toBe(1);
    expect(el.querySelector("#asset-fw-schedule")).toBeNull();
  });

  // GET …/schedules/defaults: the remembered spec (else the operator), the
  // picker's catalogue, and the email channels (oldest first).
  const DEFAULTS = {
    notify: { to: { recipientUserIds: ["u-me"], recipientDeviceRegionLevels: [1] }, cc: { addresses: ["noc@example.com"] }, bcc: null, channelIds: [] },
    notifyEmails: ["me@example.com"],
    users: [{ id: "u-me", username: "me", displayName: "Me Myself", email: "me@example.com" }],
    catalog: { roles: [], regions: [], regionLevels: { maxLevel: 2, byName: {} }, tagCatalog: [] },
    channels: [{ id: "ch-smtp", name: "Office SMTP", type: "smtp" }, { id: "ch-m365", name: "M365", type: "oauth_m365" }],
  };
  const pills = (host: Element, field: string) =>
    Array.from(host.querySelectorAll(`.na-recip-box[data-field="${field}"] > .tag-chip`)).map((c) => c.getAttribute("data-label"));

  it("the dialog carries an unticked 'Schedule for later' box whose time and recipient fields stay hidden until ticked", () => {
    const host = dialog(fw(), { defaults: DEFAULTS });
    const box = host.querySelector("#fw-approve-schedule") as HTMLInputElement;
    expect(box).not.toBeNull();
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
    expect(text(box.closest("label"))).toBe("Schedule for later");
    const fields = host.querySelector("#fw-sched-fields") as HTMLElement;
    expect(fields.style.display).toBe("none");
    const when = host.querySelector("#fw-sched-when") as HTMLInputElement;
    expect(when.getAttribute("type")).toBe("datetime-local");
    expect(when.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    // Who hears about it is the notify block, not the schedule fields.
    expect(host.querySelector("#fw-sched-fields .na-recip-box")).toBeNull();
    // The image approval is the same either way.
    expect(host.querySelector("#fw-approve-ack")).not.toBeNull();
    expect(host.querySelector('input[name="fw-approve-image"]')).not.toBeNull();
  });

  it("an unticked 'Email notifications' box for a flash now: the automations' To / Cc / Bcc picker, pre-filled from the remembered spec, and the email channels", () => {
    const host = dialog(fw(), { defaults: DEFAULTS });
    const box = host.querySelector("#fw-approve-notify") as HTMLInputElement;
    expect(box).not.toBeNull();
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
    expect(text(box.closest("label"))).toBe("Email notifications");
    expect((host.querySelector("#fw-notify-fields") as HTMLElement).style.display).toBe("none");
    // The automations picker: three pill boxes, every kind (a user, the device's L1 region users) in To.
    expect(host.querySelectorAll("#fw-notify-recips .na-recip-box")).toHaveLength(3);
    expect(pills(host, "to")).toEqual(["Asset’s L1 Region Users", "Me Myself"]);
    expect(pills(host, "cc")).toEqual(["noc@example.com"]);
    expect(pills(host, "bcc")).toEqual([]);
    // The email channels — never push — the oldest ticked when the spec names none.
    const chans = Array.from(host.querySelectorAll("#fw-notify-channels [data-notify-channel]")) as HTMLInputElement[];
    expect(chans.map((c) => [c.getAttribute("data-notify-channel"), c.checked])).toEqual([["ch-smtp", true], ["ch-m365", false]]);
    expect(text(host.querySelector("#fw-notify-channels"))).toContain("Microsoft 365");
    expect(text(host.querySelector("#fw-notify-hint"))).toContain("when the upgrade starts and when it finishes");
  });

  it("blocked right now: 'Email notifications' is ticked and locked with the schedule — a booking always emails someone", () => {
    const blocked = fw({ state: "blocked", available: false, blockers: ["the device is down"] });
    const host = dialog(blocked, { mode: "schedule-only", defaults: DEFAULTS });
    const box = host.querySelector("#fw-approve-notify") as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
    expect((host.querySelector("#fw-notify-fields") as HTMLElement).style.display).toBe("");
    expect(text(host.querySelector("#fw-notify-hint"))).toContain("when it is scheduled, when it starts and when it finishes");
  });

  it("a pending booking still offers 'Email notifications' for a flash now", () => {
    const host = dialog(fw({ schedule: { id: "s", toVersion: "7.6.8 build1164", scheduledFor: new Date(Date.now() + 3_600_000).toISOString(), notifyEmails: [] } }));
    expect(host.querySelector("#fw-approve-schedule")).toBeNull();
    expect(host.querySelector("#fw-approve-notify")).not.toBeNull();
  });

  it("blocked right now: the same Upgrade verb, and the dialog opens with scheduling ticked and locked", () => {
    const blocked = fw({ state: "blocked", available: false, reason: "7.6.8 build1164 is available, but the device is down.", blockers: ["the device is down — an upgrade needs a device that is answering"] });
    const el = render(asset(), blocked);
    expect(text(el.querySelector("#btn-fw-upgrade"))).toBe("Upgrade firmware to 7.6.8 build1164…");
    expect(el.querySelector("#btn-fw-schedule")).toBeNull();
    const host = dialog(blocked, { mode: "schedule-only" });
    const box = host.querySelector("#fw-approve-schedule") as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
    expect((host.querySelector("#fw-sched-fields") as HTMLElement).style.display).toBe("");
    expect(text(host)).toContain("This device cannot be upgraded right now");
    expect(text(host)).toContain("Right now the device is down");
  });

  it("a pending booking: shown on the card with Change and Cancel; the dialog offers no second booking", () => {
    const el = render(asset(), fw({ schedule: booking() }));
    const box = el.querySelector("#asset-fw-schedule");
    expect(text(box)).toContain("Scheduled: upgrade to 7.6.8 build1164 at");
    expect(text(box)).toContain("(in 9 h)");
    expect(text(box)).toContain("Start and results emailed to ops@example.com, noc@example.com · booked by alice");
    expect(el.querySelector("#btn-fw-schedule-edit")).not.toBeNull();
    expect(el.querySelector("#btn-fw-schedule-cancel")).not.toBeNull();
    const host = dialog(fw({ schedule: booking() }));
    expect(host.querySelector("#fw-approve-schedule")).toBeNull();
    expect(text(host)).toContain("is already scheduled for");
  });

  it("Change… opens the dialog straight on the schedule fields, pre-filled from the booking", () => {
    const b = booking({ scheduledFor: "2030-01-02T08:30:00Z" });
    const host = dialog(fw({ schedule: b }), { mode: "change", existing: b, defaults: DEFAULTS });
    expect(host.querySelector("#fw-approve-schedule")).toBeNull();
    expect((host.querySelector("#fw-sched-when") as HTMLInputElement).value).toBe(g._fwLocalInputValue(new Date("2030-01-02T08:30:00Z")));
    // A booking made with plain addresses shows them as address pills — its own, not the remembered spec.
    expect(pills(host, "to")).toEqual(["ops@example.com", "noc@example.com"]);
    expect((host.querySelector("#fw-approve-notify") as HTMLInputElement).disabled).toBe(true);
  });

  it("Change… on a booking made with the picker shows its spec and its channels", () => {
    const b = booking({
      notifyRecipients: { to: { recipientDeviceRegion: true, addresses: ["ops@example.com"] }, cc: null, bcc: { addresses: ["audit@example.com"] } },
      notifyChannelIds: ["ch-m365"],
    });
    const host = dialog(fw({ schedule: b }), { mode: "change", existing: b, defaults: DEFAULTS });
    expect(pills(host, "to")).toEqual(["Asset’s Region Users", "ops@example.com"]);
    expect(pills(host, "bcc")).toEqual(["audit@example.com"]);
    const chans = Array.from(host.querySelectorAll("#fw-notify-channels [data-notify-channel]")) as HTMLInputElement[];
    expect(chans.filter((c) => c.checked).map((c) => c.getAttribute("data-notify-channel"))).toEqual(["ch-m365"]);
  });

  it("reads the picker back as the server's notify spec", () => {
    const host = dialog(fw(), { defaults: DEFAULTS });
    document.body.appendChild(host);
    const ed = g._fwNotifyEditor(DEFAULTS, null);
    const fields = host.querySelector("#fw-notify-fields") as HTMLElement;
    expect(ed.ready(fields)).toBe(true);
    expect(ed.read(fields)).toEqual({
      to: { recipientUserIds: ["u-me"], recipientDeviceRegionLevels: [1] },
      cc: { addresses: ["noc@example.com"] },
      bcc: null,
      channelIds: ["ch-smtp"],
    });
    // Nothing in To, or no channel ticked: not ready.
    (host.querySelector('#fw-notify-channels [data-notify-channel="ch-smtp"]') as HTMLInputElement).checked = false;
    expect(ed.ready(fields)).toBe(false);
    host.remove();
  });

  it("changing a booking when nothing is offered any more keeps its image, by name", () => {
    const b = booking();
    const host = dialog(fw({ state: "up-to-date", image: null, schedule: b }), { mode: "change", existing: b });
    expect(host.querySelector("#fw-approve-ack")).toBeNull();
    expect(text(host)).toContain("Firmware to push: 7.6.8 build1164 (as booked");
  });

  it("a booking waiting on a related flash says what it waits for", () => {
    const el = render(asset(), fw({ schedule: booking({ error: "A firmware upgrade is running on core-sw1" }) }));
    expect(text(el.querySelector("#asset-fw-schedule"))).toContain("Waiting: A firmware upgrade is running on core-sw1");
  });

  it("the booking shows in states with no image too (already current), and at assets:read without verbs", () => {
    perms.assets = "read";
    const el = render(asset(), fw({ state: "up-to-date", available: false, image: null, schedule: booking() }));
    expect(el.querySelector("#asset-fw-schedule")).not.toBeNull();
    expect(el.querySelector("#btn-fw-schedule-edit")).toBeNull();
    expect(el.querySelector("#btn-fw-schedule-cancel")).toBeNull();
  });

  it("recipients split on commas, semicolons and whitespace", () => {
    expect(g._fwParseEmails(" a@x.com, b@x.com;c@x.com\nd@x.com ,, ")).toEqual(["a@x.com", "b@x.com", "c@x.com", "d@x.com"]);
  });
});
