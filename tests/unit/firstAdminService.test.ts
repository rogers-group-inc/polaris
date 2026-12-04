/**
 * tests/unit/firstAdminService.test.ts — business rule 207: an install with no
 * accounts gets one administrator, its password in the state directory, and
 * the file goes once the password no longer signs the account in.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stateDir = mkdtempSync(join(tmpdir(), "polaris-first-admin-"));
process.env.POLARIS_STATE_DIR = stateDir;

const tx = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  user: { count: vi.fn(), create: vi.fn() },
  role: { findFirst: vi.fn() },
}));
const db = vi.hoisted(() => ({
  user: { count: vi.fn(), findUnique: vi.fn() },
  $transaction: vi.fn(),
}));
const pw = vi.hoisted(() => ({
  hashPassword: vi.fn(async (p: string) => `hash(${p})`),
  verifyPassword: vi.fn(),
}));
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../../src/db.js", () => ({ prisma: db }));
vi.mock("../../src/utils/password.js", () => pw);
vi.mock("../../src/services/eventLogService.js", () => ({ logEvent }));
vi.mock("../../src/services/passwordPolicyService.js", async () => {
  const { defaultPasswordPolicy } = await import("../../src/utils/passwordPolicy.js");
  return { getPasswordPolicy: vi.fn(async () => defaultPasswordPolicy()) };
});

const svc = await import("../../src/services/firstAdminService.js");
const { defaultPasswordPolicy, passwordPolicyError } = await import("../../src/utils/passwordPolicy.js");

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(svc.INITIAL_ADMIN_PASSWORD_FILE, { force: true });
  db.$transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
  db.user.count.mockResolvedValue(0);
  tx.user.count.mockResolvedValue(0);
  tx.role.findFirst.mockResolvedValue({ id: "role-admin" });
});

afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

describe("generateInitialAdminPassword", () => {
  it("meets the policy, every class, at least 24 characters, and differs each time", () => {
    const policy = { ...defaultPasswordPolicy(), requireLowercase: true, requireUppercase: true, requireNumber: true, requireSpecial: true };
    const a = svc.generateInitialAdminPassword(policy);
    const b = svc.generateInitialAdminPassword(policy);
    expect(a.length).toBeGreaterThanOrEqual(24);
    expect(passwordPolicyError(a, policy)).toBeNull();
    expect(a).not.toBe(b);
  });

  it("honours a minimum longer than 24", () => {
    const policy = { ...defaultPasswordPolicy(), minLength: 40 };
    expect(svc.generateInitialAdminPassword(policy).length).toBe(40);
  });
});

describe("ensureFirstAdmin", () => {
  it("creates admin on an empty install and writes the password to a 0600 file, never into the Event", async () => {
    const result = await svc.ensureFirstAdmin();
    expect(result).toMatchObject({ created: true, username: "admin", passwordFile: svc.INITIAL_ADMIN_PASSWORD_FILE, password: null });
    const written = readFileSync(svc.INITIAL_ADMIN_PASSWORD_FILE, "utf8").trim();
    expect(tx.user.create).toHaveBeenCalledWith({
      data: { username: "admin", passwordHash: `hash(${written})`, roleId: "role-admin", authProvider: "local", isDefaultAdmin: true },
    });
    if (process.platform !== "win32") expect(statSync(svc.INITIAL_ADMIN_PASSWORD_FILE).mode & 0o777).toBe(0o600);
    expect(tx.$executeRaw).toHaveBeenCalled();
    expect(logEvent).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logEvent.mock.calls[0][0])).not.toContain(written);
  });

  it("leaves an install with any user alone", async () => {
    db.user.count.mockResolvedValue(3);
    expect(await svc.ensureFirstAdmin()).toEqual({ created: false, reason: "users-exist" });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(existsSync(svc.INITIAL_ADMIN_PASSWORD_FILE)).toBe(false);
  });

  it("creates nothing when another process got there first under the lock", async () => {
    tx.user.count.mockResolvedValue(1);
    expect(await svc.ensureFirstAdmin()).toEqual({ created: false, reason: "users-exist" });
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(existsSync(svc.INITIAL_ADMIN_PASSWORD_FILE)).toBe(false);
  });

  it("reports a missing admin role instead of creating a roleless account", async () => {
    tx.role.findFirst.mockResolvedValue(null);
    expect(await svc.ensureFirstAdmin()).toEqual({ created: false, reason: "no-admin-role" });
    expect(tx.user.create).not.toHaveBeenCalled();
  });
});

describe("retireInitialAdminPasswordFile", () => {
  it("keeps the file while its password still signs admin in", async () => {
    writeFileSync(svc.INITIAL_ADMIN_PASSWORD_FILE, "secret\n");
    db.user.findUnique.mockResolvedValue({ passwordHash: "H" });
    pw.verifyPassword.mockResolvedValue({ valid: true, needsRehash: false });
    expect(await svc.retireInitialAdminPasswordFile()).toBe(false);
    expect(existsSync(svc.INITIAL_ADMIN_PASSWORD_FILE)).toBe(true);
    expect(pw.verifyPassword).toHaveBeenCalledWith("secret", "H");
  });

  it("deletes it once the password was changed, or the account is gone", async () => {
    writeFileSync(svc.INITIAL_ADMIN_PASSWORD_FILE, "secret\n");
    db.user.findUnique.mockResolvedValue({ passwordHash: "H" });
    pw.verifyPassword.mockResolvedValue({ valid: false, needsRehash: false });
    expect(await svc.retireInitialAdminPasswordFile()).toBe(true);
    expect(existsSync(svc.INITIAL_ADMIN_PASSWORD_FILE)).toBe(false);

    writeFileSync(svc.INITIAL_ADMIN_PASSWORD_FILE, "secret\n");
    db.user.findUnique.mockResolvedValue(null);
    expect(await svc.retireInitialAdminPasswordFile()).toBe(true);
    expect(logEvent).toHaveBeenCalledTimes(2);
  });

  it("does nothing when there is no file", async () => {
    expect(await svc.retireInitialAdminPasswordFile()).toBe(false);
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});
