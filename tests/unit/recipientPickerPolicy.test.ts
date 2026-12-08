/**
 * tests/unit/recipientPickerPolicy.test.ts — the install's reboot / firmware
 * notification policy as the dialogs read it (business rule 217), and the
 * channel-less notify editor the Assets Settings modal uses for its
 * always-notify list. Loaded out of public/js/recipient-picker.js via node:vm
 * off window.PolarisRecipientPicker.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

type RP = {
  policyLocksNotify: (d: unknown) => boolean;
  policyRecipientsText: (d: unknown) => string;
  policyNoteHTML: (d: unknown) => string;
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

  it("names who the policy always adds, per line, from the dialog's catalogue", () => {
    const d = { ...DEFAULTS, policy: { required: true, recipients: { to: { recipientUserIds: ["u1"], recipientRoles: ["r-board"] }, cc: null, bcc: { addresses: ["audit@example.com"] } } } };
    const text = RP.policyRecipientsText(d);
    expect(text).toMatch(/^To: /);
    expect(text).toMatch(/Alice/);
    expect(text).toMatch(/Change Board/);
    expect(text).toMatch(/Bcc: audit@example\.com$/);
    expect(text).not.toMatch(/Cc:/);
  });

  it("the note says the email is required, and is empty while the policy is off", () => {
    expect(RP.policyNoteHTML({ ...DEFAULTS, policy: { required: false, recipients: null } })).toBe("");
    const note = RP.policyNoteHTML({ ...DEFAULTS, policy: { required: true, recipients: null } });
    expect(note).toMatch(/requires an email for every reboot and firmware upgrade/);
    expect(note).not.toMatch(/always adds/);
    const named = RP.policyNoteHTML({ ...DEFAULTS, policy: { required: true, recipients: { to: { addresses: ["<x>@example.com"] }, cc: null, bcc: null } } });
    expect(named).toMatch(/always adds To: &lt;x&gt;@example\.com/);
  });
});

describe("rule 217 — the always-notify editor has no channel list", () => {
  it("noChannels drops Send through; the dialogs keep it", () => {
    const d = { ...DEFAULTS, channels: [{ id: "ch-1", name: "SMTP", type: "smtp" }] };
    expect(RP.notifyEditor({ prefix: "onp", defaults: d, noChannels: true }).html()).not.toMatch(/Send through/);
    expect(RP.notifyEditor({ prefix: "rb", defaults: d }).html()).toMatch(/Send through/);
  });
});
