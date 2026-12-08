/**
 * src/api/routes/devices.ts — the registered-device gate's approver surface
 * (business rules 212(b) and 212(c)): every account's devices, one device for
 * the /device-approve.html page, approve / reject / revoke, one-time
 * enrollment codes, and the approver list itself.
 *
 * WHO may act is the approver list (deviceApproverService), not a function
 * key: every route here but the two /approvers ones runs requireDeviceApprover,
 * which needs a signed-in account on the list (a bearer token is never an
 * approver). The list is read and edited with the Users page's Settings modal,
 * so /approvers is gated on `authentication` like the rest of that modal.
 * Acting on an admin-equivalent account's devices still needs an
 * admin-equivalent caller (rule 48 / assertNoPrivilegeEscalation). Thin: the
 * lifecycle and its Events live in services/deviceGateService.ts.
 */

import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import {
  accountForEnrollmentCode,
  approveDevice,
  deviceOwnerForAct,
  getDeviceForApproval,
  issueEnrollmentCode,
  listAllDevices,
  pendingDeviceCount,
  revokeDevice,
} from "../../services/deviceGateService.js";
import {
  getDeviceApproverConfig,
  isDeviceApprover,
  listApproverChoices,
  saveDeviceApproverConfig,
  summarizeDeviceApprovers,
} from "../../services/deviceApproverService.js";
import { assertNoPrivilegeEscalation, requirePermission } from "../middleware/permissions.js";
import { requestActor } from "../middleware/auth.js";
import { deviceGateConfig } from "../../utils/deviceGateConfig.js";
import { AppError } from "../../utils/errors.js";

const ListQuerySchema = z.object({
  status: z.enum(["pending", "active", "revoked", "all"]).optional(),
});
const IssueCodeSchema = z.object({ userId: z.string().min(1).max(64) });
const ApproversSchema = z.object({
  admins: z.boolean(),
  roleIds: z.array(z.string().min(1).max(64)).max(200),
  tags: z.array(z.string().min(1).max(128)).max(200),
  userIds: z.array(z.string().min(1).max(64)).max(200),
});

const router = Router();

function actorOf(req: Request): string {
  return requestActor(req) ?? "unknown";
}

async function requireDeviceApprover(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    if (!(await isDeviceApprover(req.session?.userId))) {
      throw new AppError(403, "Only device approvers can do this. Approvers are set in Users › Settings › Device Registration.");
    }
    next();
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/devices/approvers — the list, a summary, and what the tab offers
// to pick from (roles with member counts, every account). Its own gate: the
// Users page's Settings modal is `authentication`.
router.get("/approvers", requirePermission("authentication", "read"), async (_req, res, next) => {
  try {
    const config = await getDeviceApproverConfig();
    const [summary, choices] = await Promise.all([summarizeDeviceApprovers(config), listApproverChoices()]);
    res.json({ gate: deviceGateConfig().enabled, config, summary, ...choices });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/approvers/preview — the summary for an unsaved list,
// so the tab can say "N approvers, M without email" and disable Save live.
router.post("/approvers/preview", requirePermission("authentication", "read"), async (req, res, next) => {
  try {
    const body = ApproversSchema.parse(req.body);
    res.json(await summarizeDeviceApprovers(body));
  } catch (err) {
    next(err);
  }
});

// PUT /api/v1/devices/approvers — replace the list. 400 when nobody on it has
// an email address.
router.put("/approvers", requirePermission("authentication", "write"), async (req, res, next) => {
  try {
    const body = ApproversSchema.parse(req.body);
    const config = await saveDeviceApproverConfig(body, actorOf(req));
    res.json({ config, summary: await summarizeDeviceApprovers(config) });
  } catch (err) {
    next(err);
  }
});

router.use(requireDeviceApprover);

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

// GET /api/v1/devices/:id — one device, for /device-approve.html.
router.get("/:id", async (req, res, next) => {
  try {
    res.json({ device: await getDeviceForApproval(req.params.id as string) });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/approve
router.post("/:id/approve", async (req, res, next) => {
  try {
    await ownerChecked(req);
    await approveDevice(req.params.id as string, actorOf(req));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/reject
router.post("/:id/reject", async (req, res, next) => {
  try {
    await ownerChecked(req);
    res.json(await revokeDevice(req.params.id as string, "rejected", { actor: actorOf(req) }));
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/revoke — ends every session on the device at once.
router.post("/:id/revoke", async (req, res, next) => {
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
router.post("/enrollment-codes", async (req, res, next) => {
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
