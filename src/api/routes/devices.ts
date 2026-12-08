/**
 * src/api/routes/devices.ts — the registered-device gate's admin surface
 * (business rule 212(b)): every account's devices, the pending queue,
 * approve / reject / revoke, and one-time enrollment codes.
 *
 * Gated at the mount on devices:read; every act is devices:write. Acting on an
 * admin-equivalent account's devices needs an admin-equivalent caller (rule
 * 48 / assertNoPrivilegeEscalation): approving or revoking an admin's device
 * is not a lever a lesser role gets. Thin: the lifecycle and its Events live in
 * services/deviceGateService.ts.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import {
  accountForEnrollmentCode,
  approveDevice,
  deviceOwnerForAct,
  issueEnrollmentCode,
  listAllDevices,
  pendingDeviceCount,
  revokeDevice,
} from "../../services/deviceGateService.js";
import { assertNoPrivilegeEscalation, requirePermission } from "../middleware/permissions.js";
import { requestActor } from "../middleware/auth.js";
import { deviceGateConfig } from "../../utils/deviceGateConfig.js";
import { AppError } from "../../utils/errors.js";

const ListQuerySchema = z.object({
  status: z.enum(["pending", "active", "revoked", "all"]).optional(),
});
const IssueCodeSchema = z.object({ userId: z.string().min(1).max(64) });

const router = Router();

function actorOf(req: Request): string {
  return requestActor(req) ?? "unknown";
}

async function ownerChecked(req: Request): Promise<{ userId: string; username: string }> {
  const owner = await deviceOwnerForAct(req.params.id as string);
  assertNoPrivilegeEscalation(req, owner.rolePermissions, `the account "${owner.username}"`);
  return owner;
}

// GET /api/v1/devices?status=pending|active|revoked|all
router.get("/", async (req, res, next) => {
  try {
    const { status } = ListQuerySchema.parse(req.query);
    const cfg = deviceGateConfig();
    res.json({
      gate: cfg.enabled,
      lifetimeDays: Math.round(cfg.lifetimeMs / 86_400_000),
      enrollCodeMinutes: Math.round(cfg.enrollCodeMs / 60_000),
      devices: await listAllDevices({ status }),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/devices/pending-count — the Users nav entry's flashing dot.
// Zero while the gate is off: a request left from when it was on waits for
// nothing until it is switched back on.
router.get("/pending-count", async (_req, res, next) => {
  try {
    const gate = deviceGateConfig().enabled;
    res.json({ gate, count: gate ? await pendingDeviceCount() : 0 });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/approve
router.post("/:id/approve", requirePermission("devices", "write"), async (req, res, next) => {
  try {
    await ownerChecked(req);
    await approveDevice(req.params.id as string, actorOf(req));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/reject
router.post("/:id/reject", requirePermission("devices", "write"), async (req, res, next) => {
  try {
    await ownerChecked(req);
    res.json(await revokeDevice(req.params.id as string, "rejected", { actor: actorOf(req) }));
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/revoke — ends every session on the device at once.
router.post("/:id/revoke", requirePermission("devices", "write"), async (req, res, next) => {
  try {
    const owner = await ownerChecked(req);
    if (req.session?.userId === owner.userId && req.session.deviceId === req.params.id) {
      throw new AppError(400, "This is the device you are using. Sign out from the account menu instead.");
    }
    const keepSid = req.session?.userId === owner.userId ? req.sessionID : undefined;
    res.json(await revokeDevice(req.params.id as string, "revoked", { actor: actorOf(req), keepSid }));
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/enrollment-codes { userId } — the code is in this
// response and nowhere else; only its hash is stored.
router.post("/enrollment-codes", requirePermission("devices", "write"), async (req, res, next) => {
  try {
    const { userId } = IssueCodeSchema.parse(req.body);
    const target = await accountForEnrollmentCode(userId);
    assertNoPrivilegeEscalation(req, target.rolePermissions, `the account "${target.username}"`);
    const issued = await issueEnrollmentCode(userId, actorOf(req));
    res.set("Cache-Control", "no-store");
    res.status(201).json({ code: issued.code, expiresAt: issued.expiresAt, username: issued.username });
  } catch (err) {
    next(err);
  }
});

export default router;
