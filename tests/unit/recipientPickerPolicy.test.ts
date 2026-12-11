/**
 * tests/unit/recipientPickerPolicy.test.ts — the install's reboot / firmware
 * notification policy as the dialogs read it (business rule 217), and the
 * channel list's label on the notify editor (the Assets Settings modal's
 * always-notify list calls it "Delivery"). Loaded out of
 * public/js/recipient-picker.js via node:vm off window.PolarisRecipientPicker.
 *
 * The dialogs carry no policy note (removed 2026-12-11 at the owner's
 * request): the locked Email notifications box is the whole signal.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

type RP = {
  policyLocksNotify: (d: unknown) => boolean;
  policyNoteHTML?: unknown;
  policyRecipientsText?: unknown;
  notifyEditor: (o: Record<string, unknown>) => { html: () => string };
};

let RP: RP;

beforeAll(() => {
  const src = readFileSync(resolve(__dirname, "../../public/js/recipient-picker.js"), "utf8");
  const sandbox: Record<string, unknown> = {
    window: {} as Record<string, unknown>,
    document: { addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } },
    escapeHtml: (x: unknown) => String(x == null ? "" : x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string)),
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  RP = (sandbox.window as Record<string, unknown>).PolarisRecipientPicker as RP;
});

const DEFAULTS = {
  users: [{ id: "u1", username: "alice", displayName: "Alice", email: "alice@example.com" }],
  catalog: { roles: [{ id: "r-board", name: "Change Board" }], regionLevels: { maxLevel: 1 } },
};

describe("rule 217 — the dialogs read the install policy", () => {
  it("locks only while the policy is required", () => {
    expect(RP.policyLocksNotify(null)).toBe(false);
    expect(RP.policyLocksNotify({ ...DEFAULTS, policy: { required: false, recipients: null } })).toBe(false);
    expect(RP.policyLocksNotify({ ...DEFAULTS, policy: { required: true, recipients: null } })).toBe(true);
  });

  it("offers no policy note any more", () => {
    expect(RP.policyNoteHTML).toBeUndefined();
    expect(RP.policyRecipientsText).toBeUndefined();
  });
});

describe("the notify editor's channel list", () => {
  const d = { ...DEFAULTS, channels: [{ id: "ch-1", name: "SMTP", type: "smtp" }] };

  it("is 'Send through' in the dialogs, and can be renamed — the always-notify list's 'Delivery'", () => {
    expect(RP.notifyEditor({ prefix: "rb", defaults: d }).html()).toMatch(/Send through/);
    const onp = RP.notifyEditor({ prefix: "onp", defaults: d, channelsLabel: "Delivery" }).html();
    expect(onp).toMatch(/Delivery/);
    expect(onp).not.toMatch(/Send through/);
  });

  it("noChannels drops it altogether", () => {
    expect(RP.notifyEditor({ prefix: "x", defaults: d, noChannels: true }).html()).not.toMatch(/Send through/);
  });
});

describe("rule 217 — lockPolicy shows the Always notify list as locked pills", () => {
  const policy = { required: true, recipients: { to: { recipientRoles: ["r-board"] }, cc: null, bcc: { addresses: ["audit@example.com"] } } };
  const d = { ...DEFAULTS, channels: [{ id: "ch-1", name: "SMTP", type: "smtp" }], policy };
  /** The locked chips in rendered HTML, each with its inner markup. */
  const lockedChips = (html: string) => html.match(/<span class="tag-chip na-locked"[^>]*>.*?<\/span>(?=\s*(<span class="tag-chip|<input|<\/div>))/g) ?? [];

  it("renders the list grey and without a ×, the operator's own pills beside it", () => {
    const ed = RP.notifyEditor({ prefix: "fw", defaults: d, lockPolicy: true, spec: { to: { addresses: ["me@example.com"] }, cc: null, bcc: null, channelIds: [] } });
    const html = ed.html();
    expect(html).toMatch(/na-locked[^>]*data-value="r-board"/);
    expect(html).toMatch(/na-locked[^>]*data-value="audit@example.com"/);
    for (const chip of lockedChips(html)) expect(chip).not.toMatch(/tag-chip-delete/);
    // The operator's own pill is an ordinary, removable one.
    expect(html).toMatch(/<span class="tag-chip"[^>]*data-value="me@example.com"/);
    expect(html).toMatch(/tag-chip-delete/);
  });

  it("drops an own pill the list already holds — no duplicate", () => {
    const ed = RP.notifyEditor({ prefix: "fw", defaults: d, lockPolicy: true, spec: { to: { recipientRoles: ["r-board"] }, cc: null, bcc: null, channelIds: [] } });
    expect(ed.html().match(/data-value="r-board"/g)).toHaveLength(1);
  });

  it("nothing is locked without lockPolicy, or while the policy is off", () => {
    expect(RP.notifyEditor({ prefix: "fws", defaults: d }).html()).not.toMatch(/na-locked/);
    const off = { ...d, policy: { ...policy, required: false } };
    expect(RP.notifyEditor({ prefix: "fw", defaults: off, lockPolicy: true }).html()).not.toMatch(/na-locked/);
  });

  it("is ready with only the locked list in To — the server books with it", () => {
    const root = { querySelector: (sel: string) => (sel.includes("notify-channel") ? {} : null) };
    const ready = (o: Record<string, unknown>) => (RP.notifyEditor(o) as unknown as { ready: (r: unknown) => boolean }).ready(root);
    expect(ready({ prefix: "fw", defaults: d, lockPolicy: true })).toBe(true);
    expect(ready({ prefix: "fw", defaults: d })).toBe(false);
  });
});
