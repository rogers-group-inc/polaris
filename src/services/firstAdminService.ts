/**
 * src/services/firstAdminService.ts — the first administrator of an install
 * that has no accounts (business rule 207).
 *
 * The first-run wizard creates the administrator, but it runs only while
 * DATABASE_URL is unset. Every scripted install path (deploy/setup-*.sh, the
 * multi-container compose stack) writes DATABASE_URL before Polaris first
 * starts, and prisma/seed.ts refuses NODE_ENV=production — so those installs
 * came up with no account at all and nobody could sign in.
 *
 * So the migrations role, at boot, mints one local `admin` (built-in admin
 * role) when the users table is EMPTY, with a random password that meets the
 * operator's complexity policy. The password is handed over the way the setup
 * token is (rule 108): written to `<state dir>/initial-admin-password`, mode
 * 0600, so reading it proves access to the host. The log names the file, never
 * the password, unless the file could not be written. A file whose password
 * no longer signs the account in is deleted at the next boot.
 */

import { randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { prisma } from "../db.js";
import { STATE_DIR } from "../utils/paths.js";
import { hashPassword, verifyPassword } from "../utils/password.js";
import { passwordPolicyError, type PasswordPolicy } from "../utils/passwordPolicy.js";
import { getPasswordPolicy } from "./passwordPolicyService.js";
import { logEvent } from "./eventLogService.js";
import { AppError } from "../utils/errors.js";

const INITIAL_ADMIN_USERNAME = "admin";
export const INITIAL_ADMIN_PASSWORD_FILE = resolve(STATE_DIR, "initial-admin-password");

// Arbitrary but fixed: serializes two processes that boot as the migrations
// role at once (an HA pair mid-failover), so only one of them mints.
const FIRST_ADMIN_LOCK_KEY = 207_000_001;

const LOWER = "abcdefghijkmnopqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGIT = "23456789";
const SPECIAL = "-_.!@#%+=";

function pick(set: string): string {
  return set[randomInt(set.length)];
}

/**
 * A random password that meets `policy`: at least 24 characters (or the
 * policy's minimum, if longer), one of every class, shuffled.
 */
export function generateInitialAdminPassword(policy: PasswordPolicy): string {
  const length = Math.max(24, policy.minLength);
  const all = LOWER + UPPER + DIGIT + SPECIAL;
  const chars = [pick(LOWER), pick(UPPER), pick(DIGIT), pick(SPECIAL)];
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  const password = chars.join("");
  const problem = passwordPolicyError(password, policy);
  if (problem) throw new AppError(500, `generated initial admin password fails the policy: ${problem}`);
  return password;
}

export type FirstAdminResult =
  | { created: false; reason: "users-exist" | "no-admin-role" }
  | { created: true; username: string; passwordFile: string | null; password: string | null };

/**
 * Mint the first administrator when the users table is empty. Idempotent: an
 * install with any user at all (local, SSO or LDAP) is left alone.
 *
 * `password` in the result is non-null only when the file could not be written,
 * so the caller can print it as the one remaining way to hand it over.
 */
export async function ensureFirstAdmin(): Promise<FirstAdminResult> {
  if ((await prisma.user.count()) > 0) return { created: false, reason: "users-exist" };

  const policy = await getPasswordPolicy();
  const password = generateInitialAdminPassword(policy);
  const passwordHash = await hashPassword(password);

  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${FIRST_ADMIN_LOCK_KEY})`;
    if ((await tx.user.count()) > 0) return "users-exist" as const;
    const role = await tx.role.findFirst({ where: { name: "admin" }, select: { id: true } });
    if (!role) return "no-admin-role" as const;
    await tx.user.create({
      // Rule 207(a): the default administrator — role fixed, never deleted.
      data: { username: INITIAL_ADMIN_USERNAME, passwordHash, roleId: role.id, authProvider: "local", isDefaultAdmin: true },
    });
    return "created" as const;
  });
  if (outcome !== "created") return { created: false, reason: outcome };

  let passwordFile: string | null = INITIAL_ADMIN_PASSWORD_FILE;
  try {
    mkdirSync(dirname(INITIAL_ADMIN_PASSWORD_FILE), { recursive: true });
    writeFileSync(INITIAL_ADMIN_PASSWORD_FILE, password + "\n", { mode: 0o600 });
    try { chmodSync(INITIAL_ADMIN_PASSWORD_FILE, 0o600); } catch { /* not supported on this platform */ }
  } catch {
    passwordFile = null;
  }

  await logEvent({
    level: "warning",
    action: "user.initial_admin_created",
    resourceType: "user",
    resourceName: INITIAL_ADMIN_USERNAME,
    actor: "system",
    message: passwordFile
      ? `No accounts existed, so Polaris created the administrator "${INITIAL_ADMIN_USERNAME}"; its password is in ${passwordFile} (readable only on this host). Change it after signing in.`
      : `No accounts existed, so Polaris created the administrator "${INITIAL_ADMIN_USERNAME}"; the state directory was not writable, so its password was printed to the service log once.`,
    details: { passwordFile },
  });

  return { created: true, username: INITIAL_ADMIN_USERNAME, passwordFile, password: passwordFile ? null : password };
}

/**
 * Delete the initial-password file once it no longer signs `admin` in — the
 * password was changed, or the account renamed or deleted. Returns true when
 * the file was removed. A file that still works is kept: the operator has not
 * signed in and changed it yet.
 */
export async function retireInitialAdminPasswordFile(): Promise<boolean> {
  if (!existsSync(INITIAL_ADMIN_PASSWORD_FILE)) return false;
  let stored = "";
  try {
    stored = readFileSync(INITIAL_ADMIN_PASSWORD_FILE, "utf8").trim();
  } catch {
    return false;
  }
  const user = await prisma.user.findUnique({
    where: { username: INITIAL_ADMIN_USERNAME },
    select: { passwordHash: true },
  });
  if (user && stored) {
    const { valid } = await verifyPassword(stored, user.passwordHash);
    if (valid) return false;
  }
  try {
    unlinkSync(INITIAL_ADMIN_PASSWORD_FILE);
  } catch {
    return false;
  }
  await logEvent({
    action: "user.initial_admin_password_retired",
    resourceType: "user",
    resourceName: INITIAL_ADMIN_USERNAME,
    actor: "system",
    message: `Deleted ${INITIAL_ADMIN_PASSWORD_FILE}: the password in it no longer signs "${INITIAL_ADMIN_USERNAME}" in.`,
  });
  return true;
}
