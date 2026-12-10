/**
 * src/api/routes/devices.ts — browser registration's administrator surface
 * (business rules 212(b), 212(c) and 212(d)): the settings, the approver list,
 * every account's browsers, one browser for the /device-approve.html page,
 * approve / reject / revoke, and one-time enrollment codes.
 *
 * Two gates:
 *   /settings and /approvers — Users › Settings › Browser Registration, for
 *       ADMIN-EQUIVALENT accounts only (Full Read-Write on Users AND Roles),
 *       and only from a browser session: a bearer token can never change the
 *       gate's settings (requireAdminSession).
 *   everything else — the approver list (deviceApproverService), not a
 *       function key: requireDeviceApprover needs a signed-in account on the
 *       list (a bearer token is never an approver).
 * Approve and reject are open to every approver whatever their role — the
 * approval email goes to the list, so the list is the authority (212(c)).
 * Revoking an admin-equivalent account's browser, or issuing it an enrollment
 * code, still needs an admin-equivalent caller (rule 48 /
 * assertNoPrivilegeEscalation). Thin: the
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
  SELF_APPROVE_REFUSED,
} from "../../services/deviceGateService.js";
import {
  GateEnableRefused,
  deviceGateConfig,
  gateEnableChecks,
  getDeviceGateSettingsView,
  saveDeviceGateSettings,
} from "../../services/deviceGateSettingsService.js";
import { networkFilterMeta, previewDiscoveredNetworks } from "../../services/deviceGateNetworkService.js";
import { AUTO_REGISTER_SCOPES, DEVICE_GATE_LIMITS, SELF_APPROVAL_VALUES } from "../../utils/deviceGateConfig.js";
import { networkFilterConditionSchema } from "../../services/notificationTypes/scopeConditions.js";
import {
  getDeviceApproverConfig,
  isDeviceApprover,
  mayApproveOwnBrowser,
  listApproverChoices,
  saveDeviceApproverConfig,
  summarizeDeviceApprovers,
} from "../../services/deviceApproverService.js";
import { assertNoPrivilegeEscalation, requirePermission } from "../middleware/permissions.js";
import { requestActor } from "../middleware/auth.js";
import { AppError } from "../../utils/errors.js";

const ListQuerySchema = z.object({
  status: z.enum(["pending", "active", "revoked", "all"]).optional(),
});
const IssueCodeSchema = z.object({ userId: z.string().min(1).max(64) });
const ApproveSchema = z.object({ replaceDeviceId: z.string().min(1).max(64).nullish() }).optional();
const L = DEVICE_GATE_LIMITS;
const SettingsSchema = z.object({
  settings: z.object({
    enabled: z.boolean(),
    lifetimeDays: z.number().int().min(L.lifetimeDays[0]).max(L.lifetimeDays[1]),
    graceSeconds: z.number().int().min(L.graceSeconds[0]).max(L.graceSeconds[1]),
    pendingMax: z.number().int().min(L.pendingMax[0]).max(L.pendingMax[1]),
    enrollCodeMinutes: z.number().int().min(L.enrollCodeMinutes[0]).max(L.enrollCodeMinutes[1]),
    maxActive: z.number().int().min(L.maxActive[0]).max(L.maxActive[1]),
    selfRegistration: z.boolean(),
    autoRegister: z.object({
      enabled: z.boolean(),
      scope: z.enum(AUTO_REGISTER_SCOPES),
      cidrs: z.array(z.string().max(64)).max(500),
      // Discovered networks: "Which networks?"; null = every discovered network.
      networkFilter: networkFilterConditionSchema.nullish().transform((v) => v ?? null),
    }),
    selfApproval: z.enum(SELF_APPROVAL_VALUES),
  }),
});
const NetworkPreviewSchema = z.object({ networkFilter: networkFilterConditionSchema.nullish() });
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

/**
 * Users › Settings › Browser Registration: an admin-equivalent account on a
 * browser session. A bearer token is refused even when its role would pass.
 */
const requireAdminSession = [
  (req: Request, _res: Response, next: NextFunction) => {
    if (req.apiToken) return next(new AppError(403, "Browser registration settings can only be changed from a signed-in browser."));
    next();
  },
  requirePermission("users", "fullwrite"),
  requirePermission("roles", "fullwrite"),
];

async function requireDeviceApprover(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    if (!(await isDeviceApprover(req.session?.userId))) {
      throw new AppError(403, "Only browser approvers can do this. Approvers are set in Users › Settings › Browser Registration.");
    }
    next();
  } catch (err) {
    next(err);
  }
}

// GET /api/v1/devices/approvers — the list, a summary, and what the tab offers
// to pick from (roles with member counts, every account).
router.get("/approvers", ...requireAdminSession, async (_req, res, next) => {
  try {
    const config = await getDeviceApproverConfig();
    const [summary, choices] = await Promise.all([summarizeDeviceApprovers(config), listApproverChoices()]);
    res.json({ gate: (await deviceGateConfig()).enabled, config, summary, ...choices });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/approvers/preview — the summary for an unsaved list,
// so the tab can say "N approvers, M without email" and disable Save live.
router.post("/approvers/preview", ...requireAdminSession, async (req, res, next) => {
  try {
    const body = ApproversSchema.parse(req.body);
    res.json(await summarizeDeviceApprovers(body));
  } catch (err) {
    next(err);
  }
});

// PUT /api/v1/devices/approvers — replace the list. 400 when nobody on it has
// an email address.
router.put("/approvers", ...requireAdminSession, async (req, res, next) => {
  try {
    const body = ApproversSchema.parse(req.body);
    const config = await saveDeviceApproverConfig(body, actorOf(req));
    res.json({ config, summary: await summarizeDeviceApprovers(config) });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/devices/settings — the tab: effective settings, which are locked
// by .env (and by which variable), the address Polaris sees this request
// from, whether turning the gate on would be allowed now, and the "Which
// networks?" builder catalog. Never the list of networks: "Discovered
// networks" previews through the route below.
router.get("/settings", ...requireAdminSession, async (req, res, next) => {
  try {
    const [view, checks] = await Promise.all([
      getDeviceGateSettingsView(),
      gateEnableChecks({ userId: req.session?.userId, sessionDeviceId: req.session?.deviceId }),
    ]);
    res.json({ ...view, yourIp: req.ip ?? null, enableChecks: checks, networkFilterMeta: networkFilterMeta() });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/settings/network-preview { networkFilter } — what an
// unsaved "Which networks?" selects: { count, total, matched (first 200),
// ipInside (is the caller's own address in it) }.
router.post("/settings/network-preview", ...requireAdminSession, async (req, res, next) => {
  try {
    const body = NetworkPreviewSchema.parse(req.body ?? {});
    res.json(await previewDiscoveredNetworks(body.networkFilter ?? null, { ip: req.ip }));
  } catch (err) {
    next(err);
  }
});

// PUT /api/v1/devices/settings { settings } → { view, reported }. 409 with
// code "gate_enable_refused" + checks when turning it on would lock everyone
// out. A reported change (one that lets more in) emails every approver. Locked (.env) fields keep the environment's value.
router.put("/settings", ...requireAdminSession, async (req, res, next) => {
  try {
    const body = SettingsSchema.parse(req.body);
    const result = await saveDeviceGateSettings(
      body.settings,
      { actor: actorOf(req), userId: req.session?.userId, sessionDeviceId: req.session?.deviceId, ip: req.ip },
    );
    res.json(result);
  } catch (err) {
    if (err instanceof GateEnableRefused) {
      res.status(409).json({ error: err.message, code: err.code, checks: err.checks });
      return;
    }
    next(err);
  }
});

router.use(requireDeviceApprover);

/**
 * Approve and reject: any approver, whatever their role (rule 212(c)). Being
 * on the approver list is what the approval email is sent on, so the email
 * and the authority agree; rule 48's privilege check is NOT applied here, so
 * a lower-role approver can approve an administrator's browser. Self-approval
 * (rule 212(e)) still applies.
 */
async function ownerForDecision(req: Request): Promise<{ userId: string; username: string }> {
  return deviceOwnerForAct(req.params.id as string);
}

/**
 * Revoke: rule 48 still applies — de-registering an admin-equivalent
 * account's browser ends its sessions, so it needs an admin-equivalent caller.
 */
async function ownerChecked(req: Request): Promise<{ userId: string; username: string }> {
  const owner = await deviceOwnerForAct(req.params.id as string);
  assertNoPrivilegeEscalation(req, owner.rolePermissions, `the account "${owner.username}"`);
  return owner;
}

/**
 * Rule 212(e): acting on one's OWN account (approving one's browser, issuing
 * oneself an enrollment code) needs the Self-approval setting to cover the
 * approver; at "Nobody" (the default) another approver must do it. Returns
 * whether this is a self-act.
 */
async function assertSelfApprovalAllowed(req: Request, ownerUserId: string): Promise<boolean> {
  if (req.session?.userId !== ownerUserId) return false;
  const cfg = await deviceGateConfig();
  if (!(await mayApproveOwnBrowser(ownerUserId, cfg.selfApproval))) throw new AppError(403, SELF_APPROVE_REFUSED);
  return true;
}

// GET /api/v1/devices?status=pending|active|revoked|all
router.get("/", async (req, res, next) => {
  try {
    const { status } = ListQuerySchema.parse(req.query);
    const cfg = await deviceGateConfig();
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
    const gate = (await deviceGateConfig()).enabled;
    res.json({ gate, count: gate ? await pendingDeviceCount() : 0 });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/devices/:id — one browser, for /device-approve.html. Carries
// atLimit + the owner's browsers when approving would need one de-registered.
router.get("/:id", async (req, res, next) => {
  try {
    res.json({ device: await getDeviceForApproval(req.params.id as string) });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/approve { replaceDeviceId? } — at the owner's
// limit, replaceDeviceId names the browser to de-register (409 without it).
router.post("/:id/approve", async (req, res, next) => {
  try {
    const owner = await ownerForDecision(req);
    const self = await assertSelfApprovalAllowed(req, owner.userId);
    const body = ApproveSchema.parse(req.body ?? {});
    const { replaced } = await approveDevice(req.params.id as string, actorOf(req), { replaceDeviceId: body?.replaceDeviceId ?? null, self });
    res.json({ ok: true, replaced });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/reject
router.post("/:id/reject", async (req, res, next) => {
  try {
    await ownerForDecision(req);
    res.json(await revokeDevice(req.params.id as string, "rejected", { actor: actorOf(req) }));
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/devices/:id/revoke — ends every session on the browser at once.
router.post("/:id/revoke", async (req, res, next) => {
  try {
    const owner = await ownerChecked(req);
    if (req.session?.userId === owner.userId && req.session.deviceId === req.params.id) {
      throw new AppError(400, "This is the browser you are using. Sign out from the account menu instead.");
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
    await assertSelfApprovalAllowed(req, userId);
    const issued = await issueEnrollmentCode(userId, actorOf(req));
    res.set("Cache-Control", "no-store");
    res.status(201).json({ code: issued.code, expiresAt: issued.expiresAt, username: issued.username });
  } catch (err) {
    next(err);
  }
});

export default router;
