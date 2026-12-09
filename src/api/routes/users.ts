/**
 * src/api/routes/users.ts — User management (list, create, reset password, delete)
 *
 * Role identity is referenced by `roleId` (FK → Role). Every user-returning
 * response includes `role: { id, name }` so the frontend renders the badge
 * from a single field. Role assignment goes through PUT /:id/role with
 * `{ roleId }`. Region tag assignment goes through PUT /:id/regions with
 * `{ regionTags }` (admin operator-driven; effective region set for a
 * session is union(user.regionTags, group-derived)).
 *
 * `lastAdminEquivalent` invariant: any operation that would leave Polaris
 * with zero users holding an admin-equivalent role (`users=fullwrite` AND
 * `roles=fullwrite`) is refused with 409.
 *
 * Business rule 207(a): the default administrator (`User.isDefaultAdmin`)
 * keeps its role and is never deleted — both refused with 409. Disabling it
 * is the supported way to take it out of use.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { AppError } from "../../utils/errors.js";
import { hashPassword, passwordPolicySchema } from "../../utils/password.js";
import { assertPasswordMeetsPolicy } from "../../services/passwordPolicyService.js";
import { countPasskeysByUser, listPasskeys, deleteAllPasskeys } from "../../services/passkeyService.js";
import { clearLockout } from "../../utils/loginLockout.js";
import {
  countAdminEquivalentUsers,
  isAdminEquivalentRole,
} from "../../services/roleService.js";
import { requirePermission, hasPermission, assertNoPrivilegeEscalation, assertGrantWithinCaller, assertTagChangeAllowed } from "../middleware/permissions.js";
import { revokeUserSessions } from "../../services/sessionRevocationService.js";
import { normalizeTags } from "../../utils/tagNormalize.js";
import * as mfaPending from "../../utils/mfaPending.js";
import { logEvent } from "./events.js";
import { deleteUserAndTombstoneOwnership, assertUsernameNotReserved, tombstoneTotal } from "../../services/userOwnershipService.js";
import { releaseUserOwnership, type ReleasedOwnership } from "../../services/savedOwnershipService.js";
import { bumpRecipientIndex } from "../../services/notificationRecipientService.js";
import { listPendingBookingsBy } from "../../services/userBookingService.js";
import { inWriteScope, resolveWriteScope } from "../../services/writeScopeService.js";
import {
  deviceSummaryByUser,
  listUserDevices,
  removeDevice,
  renameDevice,
  signOutDevice,
  signOutOtherDevices,
} from "../../services/userDeviceService.js";
import { pendingDevicesByUser } from "../../services/deviceGateService.js";
import { isDeviceApprover } from "../../services/deviceApproverService.js";
import { deviceGateConfig } from "../../services/deviceGateSettingsService.js";
import { findUserWithRoleById } from "../../services/loginUserService.js";
import { requestActor } from "../middleware/auth.js";

/** "3 private filters deleted; 2 public items now ownerless" — for the audit Event. */
function releasedSummary(r: ReleasedOwnership): string {
  const del = r.deleted.folders + r.deleted.filters + r.deleted.dashboards;
  const orphan = r.ownerless.folders + r.ownerless.filters + r.ownerless.dashboards;
  const parts: string[] = [];
  if (del) parts.push(`${del} private saved folder(s) / filter(s) / dashboard(s) deleted`);
  if (orphan) parts.push(`${orphan} public one(s) now ownerless`);
  return parts.join("; ");
}

const router = Router();

// Rule 207(a). One message for both refusals: it names the way that IS open.
const DEFAULT_ADMIN_FIXED =
  "This is the default administrator — its role cannot be changed and it cannot be deleted. Disable it instead.";

// Shape only. The complexity bar is the operator's live policy, asserted by
// assertPasswordMeetsPolicy() inside each handler — shared with the setup
// wizard and the self-service change in auth.ts. See utils/passwordPolicy.ts.
const passwordSchema = passwordPolicySchema;

const RegionTagsSchema = z.array(z.string().max(64)).max(64);

const CreateUserSchema = z.object({
  username: z.string().min(1).max(64),
  password: passwordSchema,
  roleId:   z.string().guid("roleId must be a UUID"),
  regionTags: RegionTagsSchema.optional(),
  otherTags: RegionTagsSchema.optional(),
});

const ResetPasswordSchema = z.object({
  password: passwordSchema,
});

const UpdateRoleSchema = z.object({
  roleId: z.string().guid("roleId must be a UUID"),
});

const RenameDeviceSchema = z.object({
  name: z.string().max(80).nullable(),
});

const UpdateRegionsSchema = z.object({
  regionTags: RegionTagsSchema.optional(),
  otherTags: RegionTagsSchema.optional(),
});

const USER_LIST_SELECT = {
  id: true,
  username: true,
  authProvider: true,
  displayName: true,
  email: true,
  lastLogin: true,
  createdAt: true,
  updatedAt: true,
  totpEnabledAt: true,
  needsRoleReview: true,
  regionTags: true,
  otherTags: true,
  disabledAt: true,
  disabledBy: true,
  isDefaultAdmin: true,
  role: { select: { id: true, name: true, color: true, isProtected: true, isBuiltIn: true } },
} as const;

// GET /api/v1/users/role-review-notifications — sidebar badge feed
// Lists users whose `needsRoleReview` flag is currently set (i.e. completed
// their first login and an admin hasn't dismissed the notification yet).
// Mounted before "/" since Express matches in declaration order; "/" still
// works because "/role-review-notifications" only matches its exact path.
router.get("/role-review-notifications", async (_req, res, next) => {
  try {
    const rows = await prisma.user.findMany({
      where: { needsRoleReview: true },
      select: USER_LIST_SELECT,
      orderBy: { lastLogin: "asc" },
    });
    res.json({ users: rows, count: rows.length });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/users/:id/role-review — dismiss the notification for one user
router.delete("/:id/role-review", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const user = await prisma.user.findUnique({
      where: { id },
      select: { id: true, needsRoleReview: true },
    });
    if (!user) throw new AppError(404, "User not found");
    if (user.needsRoleReview) {
      await prisma.user.update({ where: { id }, data: { needsRoleReview: false } });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/users
router.get("/", async (req, res, next) => {
  try {
    // Rule 212(b): devices waiting for approval, for the flashing dot beside a
    // username — only to a device approver (rule 212(c)), and only while the
    // gate is on (a request left from when it was on waits for nothing).
    // Decided alongside the account list, not after it.
    const [users, onlineUserIds, showPending] = await Promise.all([
      prisma.user.findMany({
        select: USER_LIST_SELECT,
        orderBy: { username: "asc" },
      }),
      getOnlineUserIds(),
      (async () => (await deviceGateConfig()).enabled && (await isDeviceApprover(req.session?.userId)))(),
    ]);
    // One grouped count for the whole page rather than a per-row query: at a
    // few hundred accounts the N+1 would be the most expensive thing on this
    // endpoint, and the answer is a single indexed group-by.
    const ids = users.map((u) => u.id);
    const [passkeyCounts, deviceSummary, pendingDevices] = await Promise.all([
      countPasskeysByUser(ids),
      deviceSummaryByUser(ids),
      showPending ? pendingDevicesByUser(ids) : Promise.resolve(new Map<string, number>()),
    ]);
    res.json(users.map((u) => {
      const { totpEnabledAt, ...rest } = u;
      const devices = deviceSummary.get(u.id);
      return {
        ...rest,
        isOnline: onlineUserIds.has(u.id),
        totpEnabled: !!totpEnabledAt,
        passkeyCount: passkeyCounts.get(u.id) ?? 0,
        deviceCount: devices?.total ?? 0,
        signedInDeviceCount: devices?.signedIn ?? 0,
        ...(showPending ? { pendingDeviceCount: pendingDevices.get(u.id) ?? 0 } : {}),
      };
    }));
  } catch (err) {
    next(err);
  }
});

// Query the connect-pg-simple session store for non-expired sessions and
// extract their `userId`s. Returns an empty set if the session table does not
// yet exist (e.g. first boot before anyone has logged in).
async function getOnlineUserIds(): Promise<Set<string>> {
  try {
    // The distinct user ids only — shipping every live session's whole JSON to
    // Node to read one field from each grew with the session count.
    const rows = await prisma.$queryRaw<{ user_id: string | null }[]>`
      SELECT DISTINCT (sess::jsonb)->>'userId' AS user_id FROM session WHERE expire > NOW()
    `;
    const ids = new Set<string>();
    for (const row of rows) if (typeof row.user_id === "string") ids.add(row.user_id);
    return ids;
  } catch {
    return new Set();
  }
}

/**
 * Business rule 48, applied to the TARGET of an account action.
 *
 * `users:write` is a rung below admin-equivalent (users=fullwrite AND
 * roles=fullwrite). Resetting someone's password, removing their second
 * factors, deleting them or changing their role are each a way to BECOME
 * that account, so they are refused on an admin-equivalent account unless the
 * caller is admin-equivalent too. Accounts on any lesser role stay in reach of
 * `users:write` — that is the delegation this key exists for.
 */
function assertMayActOnAccount(
  req: Request,
  user: { username: string; role: { permissions: unknown } },
): void {
  assertNoPrivilegeEscalation(req, user.role.permissions, `the account "${user.username}"`);
}

/**
 * End the target's live sessions after an act that should cut them off: a
 * deleted account, a new role, a reset password, second factor or passkeys. A
 * session otherwise outlives all of those (scan finding F188). When an
 * administrator acts on their OWN account the session they are using is kept.
 */
async function endSessionsOf(req: Request, targetUserId: string): Promise<void> {
  const keep = req.session?.userId === targetUserId ? req.sessionID : undefined;
  await revokeUserSessions(targetUserId, keep);
}

// POST /api/v1/users
router.post("/", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const { username, password, roleId, regionTags, otherTags } = CreateUserSchema.parse(req.body);
    assertUsernameNotReserved(username);

    const [existing, role] = await Promise.all([
      prisma.user.findUnique({ where: { username } }),
      prisma.role.findUnique({ where: { id: roleId } }),
    ]);
    if (existing) throw new AppError(409, `User "${username}" already exists`);
    if (!role) throw new AppError(400, `Role ${roleId} not found`);
    await assertPasswordMeetsPolicy(password);
    // Rule 48: creating an account on an admin-equivalent role — with a
    // password the creator chooses — is the shortest path from users:write to
    // full control of the install. Rule 114(g): nor on any role that grants
    // more than the creator holds.
    assertGrantWithinCaller(req, role.permissions, `the role "${role.name}"`);

    const passwordHash = await hashPassword(password);
    const user = await prisma.user.create({
      data: {
        username,
        passwordHash,
        roleId: role.id,
        authProvider: "local",
        regionTags: normalizeTags(regionTags ?? [], "region tag"),
        otherTags: normalizeTags(otherTags ?? [], "tag"),
      },
      select: USER_LIST_SELECT,
    });
    logEvent({
      action: "user.created",
      resourceType: "user",
      resourceId: user.id,
      resourceName: user.username,
      actor: req.session?.username,
      message: `User "${user.username}" created with role "${role.name}"`,
    });
    res.status(201).json(user);
  } catch (err) {
    next(err);
  }
});

// PUT /api/v1/users/:id/password
router.put("/:id/password", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const { password } = ResetPasswordSchema.parse(req.body);
    const user = await prisma.user.findUnique({ where: { id }, include: { role: true } });
    if (!user) throw new AppError(404, "User not found");
    if (user.authProvider !== "local") throw new AppError(400, "Cannot reset password for SSO/LDAP accounts — credentials are managed by the identity provider.");
    assertMayActOnAccount(req, user);
    await assertPasswordMeetsPolicy(password);

    const passwordHash = await hashPassword(password);
    await prisma.user.update({
      where: { id },
      data: { passwordHash },
    });
    clearLockout(user.username);
    // A pending TOTP challenge was minted against the OLD password — a
    // successful password step must not survive the reset.
    mfaPending.revokeForUser(id);
    // ...and neither must a session opened with the old one.
    await endSessionsOf(req, id);
    logEvent({
      action: "user.password_reset",
      level: "warning",
      resourceType: "user",
      resourceId: id,
      resourceName: user.username,
      actor: req.session?.username,
      message: `Password reset for user "${user.username}" by an administrator`,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// PUT /api/v1/users/:id/role — assign a new role
router.put("/:id/role", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const { roleId } = UpdateRoleSchema.parse(req.body);
    const [user, role] = await Promise.all([
      prisma.user.findUnique({ where: { id }, include: { role: true } }),
      prisma.role.findUnique({ where: { id: roleId } }),
    ]);
    if (!user) throw new AppError(404, "User not found");
    if (!role) throw new AppError(400, `Role ${roleId} not found`);

    // Prevent demoting yourself
    if (req.session?.userId === user.id) {
      throw new AppError(400, "You cannot change your own role");
    }
    if (user.isDefaultAdmin) throw new AppError(409, DEFAULT_ADMIN_FIXED);

    // Rule 48: the self-check above is not an escalation guard — it only stops
    // you editing your OWN row. Promoting somebody else into an
    // admin-equivalent role is the same escalation by one extra step — and, by
    // rule 114(g), so is moving them onto any role above the caller's own.
    assertGrantWithinCaller(req, role.permissions, `the role "${role.name}"`);

    // ...and the mirror image: an account that is ALREADY admin-equivalent is not
    // demoted (or re-roled) by someone who is not.
    assertMayActOnAccount(req, user);

    // lastAdminEquivalent invariant: refuse to move the last admin-equiv
    // user into a non-admin-equiv role.
    if (await isAdminEquivalentRole(user.roleId) && !(await isAdminEquivalentRole(role.id))) {
      const remaining = await countAdminEquivalentUsers(user.id);
      if (remaining === 0) {
        throw new AppError(409, "Cannot reassign — this is the last admin-equivalent account. Promote another user first.");
      }
    }

    const updated = await prisma.user.update({
      where: { id },
      data: { roleId: role.id, needsRoleReview: false },
      select: USER_LIST_SELECT,
    });
    // The account's sessions carry the OLD role's snapshot. End them so the
    // new role (up or down) applies from the next sign-in (scan finding F188).
    await endSessionsOf(req, id);
    logEvent({
      action: "user.role_changed",
      resourceType: "user",
      resourceId: user.id,
      resourceName: user.username,
      actor: req.session?.username,
      message: `Role for "${user.username}" changed from "${user.role.name}" to "${role.name}"`,
      details: { from: user.role.name, to: role.name },
    });
    res.json({ ok: true, user: updated });
  } catch (err) {
    next(err);
  }
});

// PUT /api/v1/users/:id/regions — set the user's region + other-tag scope
// (additive on top of the role's tags and any group-derived tags). Each field
// is optional; an empty array clears that dimension. These are operator-set
// tags only — group-derived tags are computed at /auth/me, never persisted.
router.put("/:id/regions", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const { regionTags, otherTags } = UpdateRegionsSchema.parse(req.body);
    const before = await prisma.user.findUnique({ where: { id }, select: { id: true, username: true, regionTags: true, otherTags: true } });
    if (!before) throw new AppError(404, "User not found");
    // A user's tags are their write reach (rule 141): the Tags key's grant,
    // chained on the user edit.
    assertTagChangeAllowed(req, before.regionTags, regionTags);
    assertTagChangeAllowed(req, before.otherTags, otherTags);

    const data: { regionTags?: string[]; otherTags?: string[] } = {};
    const details: Record<string, unknown> = {};
    if (regionTags !== undefined) {
      data.regionTags = normalizeTags(regionTags, "region tag");
      details.regions = { from: before.regionTags, to: data.regionTags };
    }
    if (otherTags !== undefined) {
      data.otherTags = normalizeTags(otherTags, "tag");
      details.other = { from: before.otherTags, to: data.otherTags };
    }
    const updated = await prisma.user.update({ where: { id }, data, select: USER_LIST_SELECT });
    logEvent({
      action: "user.regions_updated",
      resourceType: "user",
      resourceId: updated.id,
      resourceName: updated.username,
      actor: req.session?.username,
      message: `Tag scope for "${updated.username}" updated`,
      details,
    });
    res.json({ ok: true, user: updated });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/users/:id/totp — admin-initiated TOTP reset
// Used when a user lost their device and can't produce a backup code.
// Clears the secret + backup codes so the user can re-enroll on next login.
router.delete("/:id/totp", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const user = await prisma.user.findUnique({ where: { id }, include: { role: true } });
    if (!user) throw new AppError(404, "User not found");
    assertMayActOnAccount(req, user);
    if (!user.totpEnabledAt && !user.totpSecret) {
      throw new AppError(400, "Two-factor auth is not configured for this user.");
    }

    await prisma.user.update({
      where: { id },
      data: { totpSecret: null, totpEnabledAt: null, totpBackupCodes: [], totpLastStep: null },
    });
    await endSessionsOf(req, id);
    logEvent({
      action: "user.totp_reset",
      level: "warning",
      resourceType: "user",
      resourceId: id,
      resourceName: user.username,
      actor: req.session?.username,
      message: `Two-factor auth reset for user "${user.username}" by an administrator`,
    });

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/users/:id/passkeys — what this account has registered
router.get("/:id/passkeys", requirePermission("users", "read"), async (req, res, next) => {
  try {
    res.json({ passkeys: await listPasskeys(req.params.id as string) });
  } catch (err) {
    next(err);
  }
});

// ─── Devices (business rule 212) ─────────────────────────────────────────────
// The browsers and apps an account has signed in from. Reading is users:read;
// every act on another account's devices is users:write AND passes
// assertMayActOnAccount (rule 48: ending an admin's sessions is not a lever a
// lesser role gets). Acting on your OWN account keeps the session you are using.

async function loadAccountForDeviceAct(req: Request) {
  const user = await findUserWithRoleById(req.params.id as string);
  if (!user) throw new AppError(404, "User not found");
  assertMayActOnAccount(req, user);
  return user;
}

/** The device the caller is on is signed out from the account menu, not here. */
function refuseOwnCurrentDevice(req: Request, targetUserId: string): void {
  if (req.session?.userId === targetUserId && req.session.deviceId === req.params.deviceId) {
    throw new AppError(400, "This is the device you are using. Sign out from the account menu instead.");
  }
}

function deviceActor(req: Request, targetUserId: string) {
  return {
    actor: requestActor(req),
    keepSid: req.session?.userId === targetUserId ? req.sessionID : undefined,
  };
}

// GET /api/v1/users/:id/devices
router.get("/:id/devices", requirePermission("users", "read"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const user = await prisma.user.findUnique({ where: { id }, select: { id: true } });
    if (!user) throw new AppError(404, "User not found");
    const current = req.session?.userId === id ? req.session.deviceId : undefined;
    // The Asset column names and opens assets, so it rides on assets:read.
    const assets = hasPermission(req, "assets", "read");
    // `gate` (rule 212(b)): the slide-over offers Approve / Reject and the
    // enrollment code only while registered devices are required.
    res.json({ devices: await listUserDevices(id, current, { withAssets: assets }), assets, gate: (await deviceGateConfig()).enabled });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/users/:id/devices/sign-out-all — "Sign out everywhere"
router.post("/:id/devices/sign-out-all", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const user = await loadAccountForDeviceAct(req);
    res.json(await signOutOtherDevices(user.id, deviceActor(req, user.id)));
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/users/:id/devices/:deviceId/sign-out
router.post("/:id/devices/:deviceId/sign-out", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const user = await loadAccountForDeviceAct(req);
    refuseOwnCurrentDevice(req, user.id);
    res.json(await signOutDevice(user.id, req.params.deviceId as string, deviceActor(req, user.id)));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/v1/users/:id/devices/:deviceId — rename (null clears)
router.patch("/:id/devices/:deviceId", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const { name } = RenameDeviceSchema.parse(req.body);
    const user = await loadAccountForDeviceAct(req);
    await renameDevice(user.id, req.params.deviceId as string, name, deviceActor(req, user.id));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/users/:id/devices/:deviceId — Remove: sign out AND forget
router.delete("/:id/devices/:deviceId", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const user = await loadAccountForDeviceAct(req);
    refuseOwnCurrentDevice(req, user.id);
    res.json(await removeDevice(user.id, req.params.deviceId as string, deviceActor(req, user.id)));
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/users/:id/passkeys — admin-initiated revoke of ALL of them.
//
// The counterpart of the TOTP reset above, and needed for the same reason: a
// passkey the operator has configured as a second factor stands between the
// user and their account, so a lost authenticator needs an admin path back.
// Removing them all is safe — a local account always has a password, so this
// can only ever widen the way in, never close it.
router.delete("/:id/passkeys", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const user = await prisma.user.findUnique({ where: { id }, select: { username: true, role: true } });
    if (!user) throw new AppError(404, "User not found");
    assertMayActOnAccount(req, user);

    const removed = await deleteAllPasskeys(id);
    if (removed === 0) throw new AppError(400, "This user has no passkeys registered.");

    // A half-finished login holding a passkey second factor must not survive
    // the credential it was going to use.
    mfaPending.revokeForUser(id);
    await endSessionsOf(req, id);
    logEvent({
      action: "user.passkeys_revoked",
      level: "warning",
      resourceType: "user",
      resourceId: id,
      resourceName: user.username,
      actor: req.session?.username,
      message: `${removed} passkey${removed === 1 ? "" : "s"} revoked for user "${user.username}" by an administrator`,
    });
    res.json({ ok: true, removed });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/users/:id/disable-preview — what a disable would release, for
// the confirm dialog's numbers. Read-only.
router.get("/:id/disable-preview", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const mine = { ownerId: id };
    const priv = { ...mine, visibility: "private" };
    const pub = { ...mine, visibility: "public" };
    // Rule 140(b): the reboots and firmware upgrades this account has booked
    // still fire after it is disabled or deleted, so the dialog lists them.
    // `canCancel` is the cancel route's own gate (assets:write + the write
    // scope), judged for THIS caller — the dialog cancels through those routes.
    const target = await prisma.user.findUnique({ where: { id }, select: { username: true } });
    if (!target) throw new AppError(404, "User not found");
    const pending = await listPendingBookingsBy(target.username);
    const mayWriteAssets = hasPermission(req, "assets", "write");
    const assetScope = mayWriteAssets && pending.length > 0 ? await resolveWriteScope(req, "assets") : null;
    const bookings = pending.map((b) => ({
      kind: b.kind,
      id: b.id,
      assetId: b.assetId,
      assetName: b.assetName,
      scheduledFor: b.scheduledFor.toISOString(),
      detail: b.detail,
      canCancel: !!assetScope && inWriteScope(assetScope, b.scope),
    }));
    const [pf, pfi, pd, uf, ufi, ud] = await Promise.all([
      prisma.savedFolder.count({ where: priv }),
      prisma.savedTableFilter.count({ where: priv }),
      prisma.savedDashboard.count({ where: priv }),
      prisma.savedFolder.count({ where: pub }),
      prisma.savedTableFilter.count({ where: pub }),
      prisma.savedDashboard.count({ where: pub }),
    ]);
    res.json({
      deleted: { folders: pf, filters: pfi, dashboards: pd },
      ownerless: { folders: uf, filters: ufi, dashboards: ud },
      bookings,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/users/:id/disable — business rule 140. The account can no
// longer sign in by ANY path (auth.ts refuses where every path stamps its
// session), every live session ends now, and its saved items are released
// exactly as a delete releases them. Enabling does not give them back.
router.post("/:id/disable", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const user = await prisma.user.findUnique({ where: { id }, include: { role: true } });
    if (!user) throw new AppError(404, "User not found");
    if (req.session?.userId === user.id) throw new AppError(400, "You cannot disable your own account");
    assertMayActOnAccount(req, user);
    if (user.disabledAt) throw new AppError(409, `"${user.username}" is already disabled`);
    // lastAdminEquivalent invariant: a disabled admin controls nothing.
    if (await isAdminEquivalentRole(user.roleId)) {
      const remaining = await countAdminEquivalentUsers(user.id);
      if (remaining === 0) {
        throw new AppError(409, "Cannot disable — this is the last active admin-equivalent account. Promote another user first.");
      }
    }

    // Stamp FIRST, so a sign-in racing the release is already refused.
    await prisma.user.update({
      where: { id },
      data: { disabledAt: new Date(), disabledBy: req.session?.username ?? null },
    });
    await revokeUserSessions(id);
    // A password step already passed must not finish into a session.
    mfaPending.revokeForUser(id);
    // Rule 140(a): a disabled account receives nothing. Its browsers stop being
    // push endpoints (nobody else can remove another user's subscriptions, and
    // more than one sender reads them), and the recipient index drops it now
    // rather than at its next refresh. A re-enabled user's browser subscribes
    // again by itself the next time it opens Polaris (rule 39).
    const pushDevices = (await prisma.pushSubscription.deleteMany({ where: { userId: id } })).count;
    bumpRecipientIndex();
    const released = await releaseUserOwnership(id);
    const savedNote = releasedSummary(released);
    logEvent({
      action: "user.disabled",
      resourceType: "user",
      resourceId: user.id,
      resourceName: user.username,
      actor: req.session?.username,
      level: "warning",
      message: `User "${user.username}" disabled — signed out everywhere, can no longer sign in and no longer receives alerts` +
        (pushDevices ? `; ${pushDevices} push device(s) removed` : "") +
        (savedNote ? `; ${savedNote}` : ""),
      details: { savedItems: released, pushDevicesRemoved: pushDevices },
    });
    res.json({ ok: true, released });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/users/:id/enable — lets the account sign in again. Nothing the
// disable released comes back.
router.post("/:id/enable", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const user = await prisma.user.findUnique({ where: { id }, include: { role: true } });
    if (!user) throw new AppError(404, "User not found");
    assertMayActOnAccount(req, user);
    if (!user.disabledAt) throw new AppError(409, `"${user.username}" is not disabled`);
    await prisma.user.update({ where: { id }, data: { disabledAt: null, disabledBy: null } });
    bumpRecipientIndex(); // rule 140(a): a recipient again from now, not from the index's next refresh
    // A lockout earned before the disable should not greet the returning user.
    clearLockout(user.username);
    logEvent({
      action: "user.enabled",
      resourceType: "user",
      resourceId: user.id,
      resourceName: user.username,
      actor: req.session?.username,
      message: `User "${user.username}" enabled — can sign in again`,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/users/:id
router.delete("/:id", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const user = await prisma.user.findUnique({ where: { id }, include: { role: true } });
    if (!user) throw new AppError(404, "User not found");

    // Prevent deleting yourself
    if (req.session?.userId === user.id) {
      throw new AppError(400, "You cannot delete your own account");
    }
    if (user.isDefaultAdmin) throw new AppError(409, DEFAULT_ADMIN_FIXED);
    assertMayActOnAccount(req, user);

    // lastAdminEquivalent invariant
    if (await isAdminEquivalentRole(user.roleId)) {
      const remaining = await countAdminEquivalentUsers(user.id);
      if (remaining === 0) {
        throw new AppError(409, "Cannot delete — this is the last admin-equivalent account. Promote another user first.");
      }
    }

    // Business rule 140: their PRIVATE saved folders / filters / dashboards go
    // with them (nobody else could ever see them), their PUBLIC ones stay —
    // others are using them, and a published dashboard may be on a wallboard
    // right now — but become OWNERLESS, manageable only at fullwrite. The same
    // release a disable makes.
    const released = await releaseUserOwnership(id);

    // Rule 48(e), re-scan F85: their rows' ownership goes with the account.
    const tomb = await deleteUserAndTombstoneOwnership(user);
    const owned = tombstoneTotal(tomb);
    await endSessionsOf(req, id);
    const savedNote = releasedSummary(released);
    logEvent({
      action: "user.deleted",
      resourceType: "user",
      resourceId: user.id,
      resourceName: user.username,
      actor: req.session?.username,
      message: `User "${user.username}" deleted (was role "${user.role.name}")` +
        (owned ? `; ${owned} row(s) they owned are now owned by no account (Full Read-Write holders can still change them)` : "") +
        (savedNote ? `; ${savedNote}` : ""),
      details: { ...(owned ? { ownedRowsTombstoned: tomb } : {}), savedItems: released },
    });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
