/**
 * src/services/arcPublishService.ts — run the SSH onboarding scripts on
 * Azure Arc-connected machines.
 *
 * The Arc counterpart to intunePublishService, and deliberately shaped
 * differently because the two vehicles differ in the way that matters most:
 *
 *   Intune  — a Remediation is INERT until assigned. Polaris uploads it
 *             targeting nothing and a human assigns it. Review gate =
 *             assignment.
 *   Arc     — a run command EXECUTES the moment it is created. There is no
 *             inert state to hand a reviewer. Review gate = TARGET SELECTION,
 *             which is why this takes an explicit list of ARM ids and will not
 *             expand a filter on the caller's behalf.
 *
 * Arc is also what covers the half Intune cannot: Intune does not deploy
 * scripts to Linux, and does not manage traditional Windows Server at all.
 * Arc reaches both, and `dispatchRunCommand` sends each machine the script
 * matching its OS.
 *
 * Opt-in. Refuses unless the Arc integration carries
 * `config.allowRunCommand === true`, which the operator sets on that
 * integration's Script Publishing tab after granting the service principal a
 * role carrying `Microsoft.HybridCompute/machines/runCommands/write`. Note
 * that is an AZURE RBAC ROLE ASSIGNMENT at a subscription/resource-group
 * scope — NOT a Graph API permission like the Intune side. Different consent
 * model, common point of confusion, so the tab says so explicitly.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventLogService.js";
import {
  dispatchRunCommand,
  listRunCommandTargets,
  readRunCommandResult,
  type ArcRunCommandTarget,
  type ArcRunCommandDispatch,
  type AzureArcConfig,
} from "./azureArcService.js";
import { getOnboardingScript } from "./windowsSshOnboardingService.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { logger } from "../utils/logger.js";

/**
 * Name of the run-command resource Polaris creates on each machine. Stable, so
 * re-running replaces the previous one rather than accumulating resources —
 * and so an operator can find ours among any others in the portal.
 */
export const ARC_RUN_COMMAND_NAME = "polaris-ssh-onboarding";

/** Hard cap per dispatch. A slip in the picker should not become a fleet-wide event. */
const MAX_TARGETS_PER_DISPATCH = 200;

export interface ArcPublishTarget {
  integrationId: string;
  integrationName: string;
  enabled: boolean;
}

export async function listPublishTargets(): Promise<ArcPublishTarget[]> {
  const rows = await prisma.integration.findMany({
    where: { type: "azurearc" },
    select: { id: true, name: true, config: true },
    orderBy: { name: "asc" },
  });
  return rows.map((r) => ({
    integrationId: r.id,
    integrationName: r.name,
    enabled: ((r.config ?? {}) as Record<string, unknown>).allowRunCommand === true,
  }));
}

async function loadEnabledIntegration(
  integrationId: string,
): Promise<{ name: string; config: AzureArcConfig }> {
  const row = await prisma.integration.findUnique({ where: { id: integrationId } });
  if (!row) throw new AppError(404, "Integration not found");
  if (row.type !== "azurearc") {
    throw new AppError(400, "Running scripts requires an Azure Arc integration");
  }
  const config = (row.config ?? {}) as Record<string, unknown>;
  if (config.allowRunCommand !== true) {
    throw new AppError(
      400,
      `Running scripts is not enabled on "${row.name}" — turn on "Allow Polaris to run deployment scripts" ` +
        "on that integration's Script Publishing tab first.",
    );
  }
  return { name: row.name, config: config as unknown as AzureArcConfig };
}

/**
 * The Polaris Agent already on an Arc machine, as the picker shows it. Found
 * through the asset discovery linked to the machine (its `arc` AssetSource,
 * externalId = the lowercased ARM id) and that asset's ManagedAgent row.
 */
interface ArcMachineAgent {
  assetId: string;
  installStatus: string;
  agentVersion: string | null;
  lastSeenAt: string | null;
}

export interface ArcPickerMachine extends ArcRunCommandTarget {
  /** null = no agent row on the linked asset, or the machine has no asset yet. */
  agent: ArcMachineAgent | null;
}

/**
 * Machines the operator can pick from, each with the agent it already carries.
 * Read-only; nothing executes here. One query for the whole roster (an IN on
 * the unique (sourceKind, externalId) index), so 2000 machines cost the same
 * round trip as 2.
 */
export async function listMachines(integrationId: string): Promise<ArcPickerMachine[]> {
  const { config } = await loadEnabledIntegration(integrationId);
  const roster = await listRunCommandTargets(config);
  if (roster.length === 0) return [];
  const sources = (await prisma.assetSource.findMany({
    where: { sourceKind: "arc", externalId: { in: roster.map((m) => m.armId.toLowerCase()) } },
    select: {
      externalId: true,
      asset: { select: { id: true, managedAgent: { select: { installStatus: true, agentVersion: true, lastSeenAt: true } } } },
    },
  })) ?? [];
  const byArmId = new Map<string, ArcMachineAgent>();
  for (const s of sources) {
    const a = s.asset?.managedAgent;
    if (!a) continue;
    byArmId.set(s.externalId.toLowerCase(), {
      assetId: s.asset.id,
      installStatus: a.installStatus,
      agentVersion: a.agentVersion ?? null,
      lastSeenAt: a.lastSeenAt ? a.lastSeenAt.toISOString() : null,
    });
  }
  return roster.map((m) => ({ ...m, agent: byArmId.get(m.armId.toLowerCase()) ?? null }));
}

export interface ArcPublishResult {
  dispatched: number;
  skipped: number;
  failed: number;
  results: ArcRunCommandDispatch[];
  /**
   * The agent-install follow-up. `requested` echoes the caller's opt-in;
   * `following` is true when Polaris is watching the dispatched machines and
   * will install on each whose script succeeds; `reason` says why it is not
   * (the server cannot install an agent at all right now).
   */
  agentInstall: { requested: boolean; following: boolean; reason?: string };
}

export interface RunOnboardingOptions {
  /** After the script succeeds on a machine, install the Polaris Agent on it. */
  installAgent?: boolean;
}

/**
 * Run the onboarding script on the named machines.
 *
 * THIS EXECUTES CODE AS root/SYSTEM ON EVERY MACHINE PASSED IN. The caller is
 * responsible for having put an explicit, human-reviewed list in `armIds` —
 * there is deliberately no "all machines" affordance anywhere in this path.
 */
export async function runOnboardingOnMachines(
  integrationId: string,
  armIds: readonly string[],
  actor: string,
  opts: RunOnboardingOptions = {},
): Promise<ArcPublishResult> {
  if (armIds.length === 0) throw new AppError(400, "Select at least one machine");
  if (armIds.length > MAX_TARGETS_PER_DISPATCH) {
    throw new AppError(400, `At most ${MAX_TARGETS_PER_DISPATCH} machines per run`);
  }

  const { name: integrationName, config } = await loadEnabledIntegration(integrationId);

  // Resolve the ids against the live roster rather than trusting the client's
  // copy: the subscription/resourceGroup/region in the URL and body come from
  // Azure, not from a request body a caller could point elsewhere.
  const roster = await listRunCommandTargets(config);
  const byId = new Map(roster.map((m) => [m.armId.toLowerCase(), m]));
  const targets: ArcRunCommandTarget[] = [];
  const unknown: string[] = [];
  // Each machine once, however often (and in whatever case) the selection
  // names it — until 2026-11-14 a repeat created the same run command twice,
  // the second replacing the first while it might still be running as root.
  const seen = new Set<string>();
  for (const id of armIds) {
    const key = String(id).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = byId.get(key);
    if (hit) targets.push(hit);
    else unknown.push(String(id));
  }
  if (targets.length === 0) {
    throw new AppError(400, "None of the selected machines are in this integration's Arc roster");
  }

  // The install follow-up is checked BEFORE anything runs: a server that
  // cannot install an agent (no TLS, no binaries) should say so in this
  // response, not half an hour later once the scripts have finished.
  const agentInstall: ArcPublishResult["agentInstall"] = { requested: opts.installAgent === true, following: false };
  if (agentInstall.requested) {
    const { agentInstallPreflight } = await import("./agentInstallService.js");
    const blocked = await agentInstallPreflight();
    if (blocked) agentInstall.reason = blocked;
  }

  const [win, lin] = await Promise.all([
    getOnboardingScript("windows", "remediation"),
    getOnboardingScript("linux", "remediation"),
  ]);

  const results = await dispatchRunCommand(
    config,
    targets,
    { windows: win.script, linux: lin.script },
    { runCommandName: ARC_RUN_COMMAND_NAME },
  );

  const dispatched = results.filter((r) => r.dispatched).length;
  const skipped = results.filter((r) => r.skipped).length;
  const failed = results.filter((r) => !r.dispatched && !r.skipped).length;

  // Warning level: this ran code as root/SYSTEM on real machines. One event
  // for the batch with the per-machine roll-up — a per-machine event at 200
  // targets would bury the Events page.
  await logEvent({
    action: "arc.run_command_executed",
    resourceType: "integration",
    resourceId: integrationId,
    resourceName: integrationName,
    actor,
    level: "warning",
    message:
      `Ran the SSH onboarding script on ${dispatched} Arc machine(s) via "${integrationName}" ` +
      `(${skipped} skipped, ${failed} failed) — the script grants administrative SSH access`,
    details: {
      runCommandName: ARC_RUN_COMMAND_NAME,
      dispatched, skipped, failed,
      machines: results.map((r) => ({ name: r.name, dispatched: r.dispatched, skipped: r.skipped, error: r.error })),
      ...(unknown.length ? { unknownArmIds: unknown } : {}),
      agentInstall,
    },
  });

  if (agentInstall.requested && !agentInstall.reason) {
    const sent = new Set(results.filter((r) => r.dispatched).map((r) => r.armId.toLowerCase()));
    const followed = targets.filter((t) => sent.has(t.armId.toLowerCase()));
    if (followed.length > 0) {
      agentInstall.following = true;
      startInstallFollowUp(integrationId, integrationName, config, followed, actor);
    }
  }

  return { dispatched, skipped, failed, results, agentInstall };
}

// ─── Install the agent once onboarding succeeds ─────────────────────────
//
// The onboarding script authorizes the managed deployment key; the natural
// next step is the agent install over that key. Polaris does it itself rather
// than leaving the Run results dialog to drive it, so closing the dialog does
// not cancel the install. The follow-up reads each machine's run command until
// the script is terminal, then hands every machine that exited 0 to
// `bulkInstallAgents` with the managed SSH credential for its platform — the
// same eligibility rules, failed-row retry and bounded pool as the assets
// page's Deploy Agent.
//
// State is in-process only. A restart mid-follow-up drops it: the scripts still
// run, and the operator deploys from the assets page as before. The follow-up
// is advisory convenience, never the record — every install it starts writes
// its own ManagedAgent row and Events.

/** Per-machine follow-up state, as the Run results dialog shows it. */
export interface ArcAgentInstallState {
  state: "waiting" | "installing" | "skipped";
  detail?: string;
}

const FOLLOW_EVERY_MS = 15_000;
/** Windows onboarding can install the OpenSSH capability, which is slow. */
const FOLLOW_CEILING_MS = 30 * 60 * 1000;
/** Concurrent ARM reads per pass. ARM throttles per subscription. */
const FOLLOW_READ_CONCURRENCY = 4;
/** Finished entries are kept this long for the dialog to read, then dropped. */
const FOLLOW_KEEP_MS = 2 * 60 * 60 * 1000;

interface FollowEntry extends ArcAgentInstallState { batch: number; at: number }
const followState = new Map<string, FollowEntry>();
let followBatchSeq = 0;
/** Test seam: the running follow-ups, so a test can await one. */
const runningFollowUps = new Set<Promise<void>>();

function followKey(integrationId: string, armId: string): string {
  return `${integrationId}|${armId.toLowerCase()}`;
}

/** The install follow-up's state for one machine, or null when none was asked for. */
export function getAgentInstallState(integrationId: string, armId: string): ArcAgentInstallState | null {
  const e = followState.get(followKey(integrationId, armId));
  if (!e) return null;
  return e.detail ? { state: e.state, detail: e.detail } : { state: e.state };
}

function pruneFollowState(now: number): void {
  for (const [k, e] of followState) {
    if (e.state !== "waiting" && now - e.at > FOLLOW_KEEP_MS) followState.delete(k);
  }
}

function startInstallFollowUp(
  integrationId: string,
  integrationName: string,
  config: AzureArcConfig,
  targets: ArcRunCommandTarget[],
  actor: string,
): void {
  const batch = ++followBatchSeq;
  const now = Date.now();
  pruneFollowState(now);
  // A newer dispatch to the same machine takes it over: the run command it
  // reads is the same resource, and the older batch must not install off it.
  for (const t of targets) followState.set(followKey(integrationId, t.armId), { state: "waiting", batch, at: now });
  const p = followAndInstall(integrationId, integrationName, config, targets, actor, batch)
    .catch((err) => logger.error({ err, integrationId }, "Arc onboarding agent-install follow-up crashed"))
    .finally(() => { runningFollowUps.delete(p); });
  runningFollowUps.add(p);
}

/** Test seam: wait for every running follow-up to finish. */
export async function _awaitFollowUpsForTests(): Promise<void> {
  while (runningFollowUps.size) await Promise.all([...runningFollowUps]);
}

/** Test seam: shrink the follow-up's timings and clear its state. */
export function _setFollowUpTimingForTests(t: { everyMs?: number; ceilingMs?: number }): void {
  followTiming.everyMs = t.everyMs ?? FOLLOW_EVERY_MS;
  followTiming.ceilingMs = t.ceilingMs ?? FOLLOW_CEILING_MS;
  followState.clear();
}
const followTiming = { everyMs: FOLLOW_EVERY_MS, ceilingMs: FOLLOW_CEILING_MS };

async function followAndInstall(
  integrationId: string,
  integrationName: string,
  config: AzureArcConfig,
  targets: ArcRunCommandTarget[],
  actor: string,
  batch: number,
): Promise<void> {
  const mine = (t: ArcRunCommandTarget) => followState.get(followKey(integrationId, t.armId))?.batch === batch;
  const set = (t: ArcRunCommandTarget, state: ArcAgentInstallState) => {
    if (mine(t)) followState.set(followKey(integrationId, t.armId), { ...state, batch, at: Date.now() });
  };

  const startedAt = Date.now();
  let pending = targets.slice();
  let installing = 0;
  let notAttempted = 0;
  let skipped = 0;

  while (pending.length > 0) {
    await sleep(followTiming.everyMs);
    pending = pending.filter(mine);
    if (pending.length === 0) break;

    const ready: ArcRunCommandTarget[] = [];
    const still: ArcRunCommandTarget[] = [];
    await mapWithConcurrency(pending, FOLLOW_READ_CONCURRENCY, async (t) => {
      let r: Awaited<ReturnType<typeof readRunCommandResult>>;
      try {
        r = await readRunCommandResult(config, t, ARC_RUN_COMMAND_NAME);
      } catch {
        still.push(t); // a lookup error is retried next pass, like the dialog does
        return;
      }
      const exec = (r?.executionState ?? "").toLowerCase();
      const prov = (r?.provisioningState ?? "").toLowerCase();
      if (exec === "succeeded" && r?.exitCode === 0) { ready.push(t); return; }
      if (TERMINAL_EXEC.has(exec) || /^(failed|canceled|cancelled)$/.test(prov)) {
        notAttempted++;
        set(t, { state: "skipped", detail: `onboarding script did not succeed (${r?.executionState ?? r?.provisioningState}${r?.exitCode != null ? `, exit ${r.exitCode}` : ""})` });
        return;
      }
      still.push(t);
    });

    if (ready.length > 0) {
      const out = await installOnMachines(integrationId, ready, actor);
      for (const t of ready) {
        const s = out.get(t.armId.toLowerCase()) ?? { state: "skipped" as const, detail: "not handed to the installer" };
        if (s.state === "installing") installing++; else skipped++;
        set(t, s);
      }
    }

    pending = still;
    if (pending.length > 0 && Date.now() - startedAt >= followTiming.ceilingMs) {
      for (const t of pending) set(t, { state: "skipped", detail: "onboarding script had not finished after 30 minutes — deploy the agent from the asset" });
      notAttempted += pending.length;
      break;
    }
  }

  await logEvent({
    action: "arc.onboarding_agent_install",
    resourceType: "integration",
    resourceId: integrationId,
    resourceName: integrationName,
    actor,
    level: "info",
    message:
      `Agent install after Arc onboarding via "${integrationName}": ${installing} started, ` +
      `${skipped} skipped, ${notAttempted} not attempted (onboarding did not succeed)`,
    details: { installing, skipped, notAttempted, machines: targets.length },
  }).catch(() => { /* best-effort audit */ });
}

const TERMINAL_EXEC = new Set(["succeeded", "failed", "timedout", "canceled", "cancelled"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start the agent install on machines whose onboarding succeeded. Resolves
 * each machine to its asset through the `arc` AssetSource (one query), then
 * one `bulkInstallAgents` call per platform with that platform's managed
 * deployment credential — the key the script just authorized. Returns the
 * outcome per lowercased ARM id; never throws.
 */
async function installOnMachines(
  integrationId: string,
  ready: ArcRunCommandTarget[],
  actor: string,
): Promise<Map<string, ArcAgentInstallState>> {
  const out = new Map<string, ArcAgentInstallState>();
  try {
    const sources = (await prisma.assetSource.findMany({
      where: { sourceKind: "arc", externalId: { in: ready.map((t) => t.armId.toLowerCase()) } },
      select: { externalId: true, assetId: true },
    })) ?? [];
    const assetByArm = new Map(sources.map((s) => [s.externalId.toLowerCase(), s.assetId]));

    const { getOnboardingState } = await import("./windowsSshOnboardingService.js");
    const { bulkInstallAgents } = await import("./agentInstallService.js");
    const { credentialIds } = await getOnboardingState();

    for (const platform of ["windows", "linux"] as const) {
      const group = ready.filter((t) => (t.osType === "windows" ? "windows" : "linux") === platform);
      if (group.length === 0) continue;
      const assetIds: string[] = [];
      const armByAsset = new Map<string, string>();
      for (const t of group) {
        const arm = t.armId.toLowerCase();
        const assetId = assetByArm.get(arm);
        if (!assetId) {
          out.set(arm, { state: "skipped", detail: "no Polaris asset for this machine yet — run the Arc discovery, then deploy from the asset" });
          continue;
        }
        assetIds.push(assetId);
        armByAsset.set(assetId, arm);
      }
      if (assetIds.length === 0) continue;
      const credentialId = credentialIds[platform];
      if (!credentialId) {
        for (const arm of armByAsset.values()) out.set(arm, { state: "skipped", detail: `no ${platform} SSH deployment key has been generated` });
        continue;
      }
      try {
        const r = await bulkInstallAgents({ assetIds, sshCredentialId: credentialId, actor });
        const skippedBy = new Map(r.skipped.map((s) => [s.assetId, s.reason]));
        for (const [assetId, arm] of armByAsset) {
          const reason = skippedBy.get(assetId);
          out.set(arm, reason ? { state: "skipped", detail: reason } : { state: "installing" });
        }
      } catch (err: any) {
        for (const arm of armByAsset.values()) out.set(arm, { state: "skipped", detail: err?.message || "install could not start" });
      }
    }
  } catch (err: any) {
    logger.warn({ err, integrationId }, "Arc onboarding follow-up could not start agent installs");
    for (const t of ready) {
      const arm = t.armId.toLowerCase();
      if (!out.has(arm)) out.set(arm, { state: "skipped", detail: err?.message || "install could not start" });
    }
  }
  return out;
}

/**
 * Roster reads cached briefly per integration for the outcome poll. The Run
 * results dialog polls every unfinished machine on a timer, and resolving each
 * armId through a fresh roster read would cost one full Arc listing per machine
 * per pass — 200 listings a pass at the dispatch cap. A minute is far shorter
 * than any roster change that matters here (a machine leaving Arc mid-run just
 * reads as a 404 from the run-command GET).
 */
const ROSTER_TTL_MS = 60_000;
const rosterCache = new Map<string, { at: number; roster: Promise<ArcRunCommandTarget[]> }>();

function cachedRoster(integrationId: string, config: AzureArcConfig): Promise<ArcRunCommandTarget[]> {
  const now = Date.now();
  const hit = rosterCache.get(integrationId);
  if (hit && now - hit.at < ROSTER_TTL_MS) return hit.roster;
  const roster = listRunCommandTargets(config);
  rosterCache.set(integrationId, { at: now, roster });
  // A failed listing must not be served from cache for the next minute.
  roster.catch(() => {
    if (rosterCache.get(integrationId)?.roster === roster) rosterCache.delete(integrationId);
  });
  return roster;
}

/** Test seam: drop the outcome-poll roster cache. */
export function _resetRosterCacheForTests(): void {
  rosterCache.clear();
}

/** Poll one machine's outcome after a dispatch. */
export async function getMachineResult(integrationId: string, armId: string) {
  const { config } = await loadEnabledIntegration(integrationId);
  const roster = await cachedRoster(integrationId, config);
  const target = roster.find((m) => m.armId.toLowerCase() === String(armId).toLowerCase());
  if (!target) throw new AppError(404, "Machine not found in this integration's Arc roster");
  return readRunCommandResult(config, target, ARC_RUN_COMMAND_NAME);
}
