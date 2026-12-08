/**
 * src/api/routes/userTheme.ts
 *
 * The caller's OWN theme (business rule 216) — the account menu's Themes
 * dialog, the sidebar band's time-of-day steps and the phone all read and
 * write it here.
 *
 *   GET /me/theme → { theme, source, own, serverDefault }
 *   PUT /me/theme { theme } → { theme }   (theme null = back to the server default)
 *
 * A `/me/*` route like /me/timezone: strictly per caller, and NO
 * requirePermission gate — how an account's own screen is coloured changes
 * nothing about what it can reach, so the global requireAuth is the whole
 * gate. /auth/me carries the resolved theme too, so a page paints it without
 * a second round trip; this GET is for the dialog, which also wants the
 * server default to describe it.
 */

import { Router } from "express";
import { z } from "zod";
import { AppError } from "../../utils/errors.js";
import { getUserTheme, setUserTheme } from "../../services/userThemeService.js";

const router = Router();

// The shape is checked by the service's normalizer (one validator for the
// route, the server default and every read); here only that a body arrived.
const bodySchema = z.object({ theme: z.unknown() });

router.get("/", async (req, res, next) => {
  try {
    const userId = req.session?.userId;
    if (!userId) throw new AppError(401, "Not authenticated");
    res.json(await getUserTheme(userId));
  } catch (err) {
    next(err);
  }
});

router.put("/", async (req, res, next) => {
  try {
    const userId = req.session?.userId;
    if (!userId) throw new AppError(401, "Not authenticated");
    const { theme } = bodySchema.parse(req.body);
    res.json({ theme: await setUserTheme(userId, req.session?.username ?? "unknown", theme ?? null) });
  } catch (err) {
    next(err);
  }
});

export default router;
