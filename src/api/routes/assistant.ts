/**
 * src/api/routes/assistant.ts — the floating AI assistant (business rule 95).
 *
 * Mounted at /api/v1/assistant behind requirePermission("assistant", "read").
 *
 *   GET    /status                          enabled llm integrations (name + model only) + settings
 *   GET    /conversations                   the caller's conversations, newest first
 *   POST   /conversations                   start one
 *   GET    /conversations/:id               its messages and report snapshots
 *   PATCH  /conversations/:id               rename
 *   DELETE /conversations/:id               delete
 *   DELETE /conversations/:id/messages      /clear — empty it, keep the thread
 *   POST   /conversations/:id/stop          Stop the running turn (a page change does not)
 *   POST   /conversations/:id/messages      ask; answers as a text/event-stream (JSON, or multipart
 *                                            with up to 4 `images` — pasted screenshots, rule 95(l) —
 *                                            and/or one `sheet` — an .xlsx / .csv of assets, rule 205)
 *   GET    /conversations/:id/images/:imageId   one stored screenshot's bytes
 *   GET    /conversations/:id/sheets/:sheetId/download?format=xlsx|csv
 *                                            the attached sheet with every row's match appended (rule 205)
 *   PUT    /settings                        conversation retention (serverSettingsSystem write)
 *   PUT    /preferences                     the caller's own Efficiency Advisor checkbox (rule 95(h)) and
 *                                            "Remember things" switch (rule 95(i))
 *   GET    /memory                          the caller's own memory entries (rule 95(i))
 *   POST   /memory                          add one (typed by the user; content-filtered like the model's)
 *   DELETE /memory/:id                      remove one of the caller's entries
 *   DELETE /memory                          forget everything
 *
 * SESSION-ONLY: a conversation belongs to a user, and a bearer token has none,
 * so token callers get a 403 here even when their role holds `assistant`.
 * Every conversation route is owner-scoped in the service (404 for anyone
 * else's id — rule 95(d)). Memory is the same: owner-only, no admin view.
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { z } from "zod";
import { AppError } from "../../utils/errors.js";
import { requirePermission, hasPermission } from "../middleware/permissions.js";
import { makeRateLimiter } from "../middleware/rateLimits.js";
import {
  listConversations,
  createConversation,
  getConversation,
  renameConversation,
  deleteConversation,
  clearConversation,
  getAssistantSettings,
  updateAssistantSettings,
  getEfficiencyAdvisor,
  setEfficiencyAdvisor,
  getConversationImage,
  IMAGE_LIMITS,
} from "../../services/assistantConversationService.js";
import { acceptsImages } from "../../services/llmService.js";
import { parseSpreadsheet, SHEET_LIMITS } from "../../utils/spreadsheetParse.js";
import { sheetDownload } from "../../services/assetListMatchService.js";
import {
  listAssistantIntegrations,
  resolveAssistantIntegration,
  streamAssistantTurn,
  registerTurn,
  releaseTurn,
  isTurnRunning,
  stopTurn,
} from "../../services/assistantChatService.js";
import {
  getMemoryEnabled,
  setMemoryEnabled,
  listMemory,
  addMemory,
  deleteMemory,
  clearMemory,
  MEMORY_LIMITS,
} from "../../services/assistantMemoryService.js";

const router = Router();

const CreateConversationSchema = z.object({
  title: z.string().max(120).optional(),
});

const RenameSchema = z.object({
  title: z.string().min(1).max(120),
});

// JSON, or multipart/form-data when screenshots ride along (rule 95(l)) —
// where every field arrives as a string, hence the "true"/"false" preprocess.
// "Message is empty" is judged in the handler, once the images are known.
const AskSchema = z.object({
  content: z.string().max(8000).optional(),
  integrationId: z.string().guid().optional(),
  regenerate: z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean().optional()),
});

// Screenshots (at most IMAGE_LIMITS.perMessage of IMAGE_LIMITS.maxBytes) and
// one spreadsheet (SHEET_LIMITS.maxBytes, rule 205) for one ask, in memory.
// Parsed here — after the session gate the router is mounted behind and after
// askLimiter — never by the app-wide 1 MB JSON parser, which stays the
// pre-auth ceiling. multer's per-file limit is the larger of the two; an image
// over its own 3.5 MB is refused by checkedImages (413).
const askUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Math.max(IMAGE_LIMITS.maxBytes, SHEET_LIMITS.maxBytes),
    files: IMAGE_LIMITS.perMessage + 1,
    fields: 10,
    fieldSize: 64 * 1024,
  },
});

function uploadAttachments(req: Request, res: Response, next: NextFunction) {
  askUpload.fields([{ name: "images", maxCount: IMAGE_LIMITS.perMessage }, { name: "sheet", maxCount: 1 }])(req, res, (err: unknown) => {
    if (!err) return next();
    const code = (err as { code?: string }).code;
    if (code === "LIMIT_FILE_SIZE") return next(new AppError(413, "A screenshot must be 3.5 MB or smaller, a spreadsheet 10 MB or smaller"));
    if (code === "LIMIT_FILE_COUNT" || code === "LIMIT_UNEXPECTED_FILE") {
      return next(new AppError(400, `At most ${IMAGE_LIMITS.perMessage} images (the "images" field) and one spreadsheet (the "sheet" field) per message`));
    }
    next(err);
  });
}

/** The uploaded files of one field (multer `.fields` gives a map). */
function uploaded(req: Request, field: string): Express.Multer.File[] {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  return files?.[field] ?? [];
}

/** A file name fit to show and to store: the base name, control characters removed. */
function cleanFileName(raw: string | undefined): string {
  // multer hands the name over as latin1 bytes; a UTF-8 name arrives mangled.
  let name = raw ? Buffer.from(raw, "latin1").toString("utf8") : "";
  if (name.includes("\ufffd")) name = raw ?? "";
  name = name.replace(/^.*[\\/]/, "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return name.slice(0, 200) || "spreadsheet";
}

const SettingsSchema = z.object({
  retentionDays: z.number().int().min(1).max(3650),
});

const PreferencesSchema = z.object({
  efficiencyAdvisor: z.boolean().optional(),
  memory: z.boolean().optional(),
}).refine((b) => b.efficiencyAdvisor !== undefined || b.memory !== undefined, "Nothing to change");

const MemoryAddSchema = z.object({
  text: z.string().min(1).max(MEMORY_LIMITS.entryChars),
});

const IdParam = z.string().guid();

// A local model answers slowly and each turn may run several lookups, so
// this bounds a runaway client rather than normal use: 30 questions a minute.
const askLimiter = makeRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  message: "Too many assistant messages — wait a minute and try again.",
});

function sessionUser(req: Request): { userId: string; username?: string } {
  const userId = req.session?.userId;
  if (!userId || req.apiToken) {
    throw new AppError(403, "The assistant is available to signed-in users only (API tokens have no conversations)");
  }
  return { userId, username: req.session?.username ?? undefined };
}

function convId(req: Request): string {
  const p = IdParam.safeParse(req.params.id);
  if (!p.success) throw new AppError(404, "Conversation not found");
  return p.data;
}

router.get("/status", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const [integrations, settings, efficiencyAdvisor, memory] = await Promise.all([
      listAssistantIntegrations(), getAssistantSettings(), getEfficiencyAdvisor(userId), getMemoryEnabled(userId),
    ]);
    res.json({ enabled: integrations.length > 0, integrations, retentionDays: settings.retentionDays, efficiencyAdvisor, memory });
  } catch (err) { next(err); }
});

// A personal display choice on the caller's own account: the `assistant`
// read gate the router is mounted behind is the whole permission.
router.put("/preferences", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const input = PreferencesSchema.parse(req.body);
    const [efficiencyAdvisor, memory] = await Promise.all([
      input.efficiencyAdvisor === undefined ? getEfficiencyAdvisor(userId) : setEfficiencyAdvisor(userId, input.efficiencyAdvisor),
      input.memory === undefined ? getMemoryEnabled(userId) : setMemoryEnabled(userId, input.memory),
    ]);
    res.json({ efficiencyAdvisor, memory });
  } catch (err) { next(err); }
});

// The caller's own memory (rule 95(i)). Like /preferences, the `assistant`
// read gate is the whole permission: these rows are the caller's, and every
// query is scoped to the session user (another user's id answers 404).
router.get("/memory", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const [entries, enabled] = await Promise.all([listMemory(userId), getMemoryEnabled(userId)]);
    res.json({ enabled, entries, limits: MEMORY_LIMITS });
  } catch (err) { next(err); }
});

router.post("/memory", async (req, res, next) => {
  try {
    const { userId, username } = sessionUser(req);
    const input = MemoryAddSchema.parse(req.body);
    const { entry, duplicate } = await addMemory(userId, input.text, "user", username);
    res.status(duplicate ? 200 : 201).json({ entry, duplicate });
  } catch (err) { next(err); }
});

router.delete("/memory/:id", async (req, res, next) => {
  try {
    const { userId, username } = sessionUser(req);
    const p = IdParam.safeParse(req.params.id);
    if (!p.success) throw new AppError(404, "Memory entry not found");
    await deleteMemory(userId, p.data, "user", username);
    res.status(204).send();
  } catch (err) { next(err); }
});

router.delete("/memory", async (req, res, next) => {
  try {
    const { userId, username } = sessionUser(req);
    res.json({ removed: await clearMemory(userId, username) });
  } catch (err) { next(err); }
});

router.put("/settings", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const input = SettingsSchema.parse(req.body);
    res.json(await updateAssistantSettings(input, req.session?.username ?? "unknown"));
  } catch (err) { next(err); }
});

router.get("/conversations", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    res.json({ conversations: await listConversations(userId) });
  } catch (err) { next(err); }
});

router.post("/conversations", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const input = CreateConversationSchema.parse(req.body ?? {});
    res.status(201).json(await createConversation(userId, input.title));
  } catch (err) { next(err); }
});

router.get("/conversations/:id", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const id = convId(req);
    const conv = await getConversation(userId, id);
    // pending: a turn is still being answered (possibly started on the page
    // the user just left) — the widget waits for it instead of re-asking.
    res.json({ ...conv, pending: isTurnRunning(id) });
  } catch (err) { next(err); }
});

// GET /conversations/:id/images/:imageId — one pasted screenshot (rule 95(l)),
// owner-only like the conversation. The type was sniffed from the bytes on
// upload; nosniff + a sandboxing CSP keep the browser from reading it as more.
router.get("/conversations/:id/images/:imageId", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const imageId = IdParam.safeParse(req.params.imageId);
    if (!imageId.success) throw new AppError(404, "Image not found");
    const img = await getConversationImage(userId, convId(req), imageId.data);
    res.setHeader("Content-Type", img.mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.send(img.bytes);
  } catch (err) { next(err); }
});

// GET /conversations/:id/sheets/:sheetId/download — the attached spreadsheet
// (rule 205) with every row's match appended, as .xlsx or .csv. Owner-only
// like the conversation; the asset facts in it are read now, so it needs
// Assets read as the match did.
const DownloadQuery = z.object({ format: z.enum(["xlsx", "csv"]).default("xlsx") });

router.get("/conversations/:id/sheets/:sheetId/download", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const sheetId = IdParam.safeParse(req.params.sheetId);
    if (!sheetId.success) throw new AppError(404, "Spreadsheet not found");
    if (!hasPermission(req, "assets", "read")) throw new AppError(403, "Downloading the match needs read access to Assets");
    const { format } = DownloadQuery.parse(req.query);
    const file = await sheetDownload(userId, convId(req), sheetId.data, format);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${file.fileName.replace(/[^\w .()-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.send(file.body);
  } catch (err) { next(err); }
});

router.patch("/conversations/:id", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const input = RenameSchema.parse(req.body);
    res.json(await renameConversation(userId, convId(req), input.title));
  } catch (err) { next(err); }
});

// POST /conversations/:id/stop — the Stop button. A page change no longer
// stops an answer (the stream is dropped, the turn carries on and is stored),
// so stopping is explicit. Owner-only, like every conversation route.
router.post("/conversations/:id/stop", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    const id = convId(req);
    await getConversation(userId, id); // 404 for anyone else's id
    res.json({ stopped: stopTurn(id, userId) });
  } catch (err) { next(err); }
});

router.delete("/conversations/:id/messages", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    await clearConversation(userId, convId(req));
    res.status(204).send();
  } catch (err) { next(err); }
});

router.delete("/conversations/:id", async (req, res, next) => {
  try {
    const { userId } = sessionUser(req);
    await deleteConversation(userId, convId(req));
    res.status(204).send();
  } catch (err) { next(err); }
});

// POST /conversations/:id/messages — one streamed turn.
//
// Everything that can fail cheaply (auth, body, ownership is checked inside
// streamAssistantTurn's beginTurn, the integration) fails BEFORE the stream
// opens, as an ordinary JSON error. Once the 200 + text/event-stream headers
// are out, failures arrive as an `error` event instead.
//
// `Cache-Control: no-transform` is load-bearing: the app-wide compression()
// middleware skips a response that carries it, and would otherwise buffer the
// stream into one late chunk. `X-Accel-Buffering: no` does the same for the
// shipped nginx front. A proxy that buffers anyway (a corporate load balancer)
// degrades this to "the whole answer arrives at once", never to a failure.
router.post("/conversations/:id/messages", askLimiter, uploadAttachments, async (req: Request, res: Response, next: NextFunction) => {
  let streaming = false;
  let controller: AbortController | null = null;
  let claimedId: string | null = null;
  try {
    const { userId, username } = sessionUser(req);
    const id = convId(req);
    const body = AskSchema.parse(req.body ?? {});
    const images = uploaded(req, "images").map((f) => f.buffer);
    const sheetFile = body.regenerate ? undefined : uploaded(req, "sheet")[0];
    if (!body.regenerate && !(body.content && body.content.trim()) && !images.length && !sheetFile) throw new AppError(400, "Message is empty");
    // Rule 205: matching a spreadsheet reads the whole inventory, so it needs
    // Assets read; the file is read here, before the stream opens, so a bad
    // one is an ordinary 400 naming what is wrong with it.
    if (sheetFile && !hasPermission(req, "assets", "read")) {
      throw new AppError(403, "Checking a spreadsheet against the inventory needs read access to Assets");
    }
    // A workbook gives one table per worksheet with data; each is matched on its own.
    const sheets = sheetFile
      ? (await parseSpreadsheet(sheetFile.buffer)).map((t) => ({ ...t, fileName: cleanFileName(sheetFile.originalname) }))
      : undefined;
    const integration = await resolveAssistantIntegration(body.integrationId);
    if (!integration) throw new AppError(409, "No AI Assistant integration is enabled. Add one under Integrations.");
    if (images.length && !acceptsImages(integration.config)) {
      throw new AppError(409, `The "${integration.name}" model is not set to accept images — an administrator can turn on "Accepts images" on the integration if the model can read them`);
    }

    // One turn per conversation at a time. A client disconnect (the user
    // changed page) does NOT abort it — see registerTurn; Stop is explicit.
    const turn = registerTurn(id, userId);
    controller = turn;
    claimedId = id;

    const write = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Ownership + the stored question happen inside streamAssistantTurn
    // before any model call; open the stream only once that has passed, by
    // deferring the headers to the first emitted event.
    const open = () => {
      if (streaming) return;
      streaming = true;
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
      write("open", { integration: { id: integration.id, name: integration.name, model: integration.config.model || "auto" } });
    };
    // Keep idle proxies from closing the socket while a slow model thinks.
    const heartbeat = setInterval(() => {
      if (streaming && !res.writableEnded && !res.destroyed) res.write(": keep-alive\n\n");
    }, 15_000);

    try {
      await streamAssistantTurn({
        req,
        userId,
        username,
        conversationId: id,
        integration,
        content: body.content,
        regenerate: body.regenerate,
        images: body.regenerate ? undefined : images,
        sheets,
        signal: turn.signal,
        emit: (event, data) => {
          open();
          write(event, data);
        },
      });
    } finally {
      clearInterval(heartbeat);
    }
    releaseTurn(id, turn);
    claimedId = null;
    open();
    res.end();
  } catch (err) {
    if (claimedId && controller) releaseTurn(claimedId, controller);
    if (streaming) {
      if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({ message: (err as Error)?.message || "The assistant failed" })}\n\n`);
        res.end();
      }
      return;
    }
    next(err);
  }
});

export default router;
