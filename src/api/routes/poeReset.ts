/**
 * src/api/routes/poeReset.ts — power-cycle PoE on one port of a managed
 * FortiSwitch (business rule 225). Mounted at /assets/:id/poe-reset, BEFORE
 * /assets, beside the reboot router.
 *
 * Reading whether it is offered is `assets:read`; sending it is
 * `assets:write` + the asset write scope — the reboot gate (rule 43(g)): whoever
 * may edit a switch may cut power to one of its ports, and the opt-in that
 * makes it possible at all is the gate integration's Allow PoE resets.
 *
 * Handlers are thin; every rule lives in poeResetService.
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { requirePermission } from "../middleware/permissions.js";
import { scopeAssetParam } from "../middleware/writeScope.js";
import { requestActor } from "../middleware/auth.js";
import { AppError } from "../../utils/errors.js";
import { getPoeResetAvailability, resetPoePort } from "../../services/poeResetService.js";

const PoeResetSchema = z.object({ port: z.string().trim().min(1, "port is required").max(64, "port is too long") }).strict();

function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

export const poeResetAssetRouter: Router = Router({ mergeParams: true });

poeResetAssetRouter.get("/", requirePermission("assets", "read"), handle(async (req, res) => {
  res.json(await getPoeResetAvailability(String(req.params.id)));
}));

poeResetAssetRouter.post("/", requirePermission("assets", "write"), scopeAssetParam("assets", "reset PoE on devices"), handle(async (req, res) => {
  const body = PoeResetSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(400, body.error.issues[0]?.code === "unrecognized_keys" ? "A PoE reset takes only a port" : (body.error.issues[0]?.message ?? "Invalid request"));
  const result = await resetPoePort({ assetId: String(req.params.id), port: body.data.port, actor: requestActor(req) ?? "unknown" });
  res.status(result.uncertain ? 202 : 200).json(result);
}));
