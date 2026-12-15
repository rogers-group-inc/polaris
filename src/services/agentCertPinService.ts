/**
 * src/services/agentCertPinService.ts — the fleet's server-cert pin sets.
 *
 * Every Polaris Agent pins the HTTPS leaf it talks to (agent/internal/pinned).
 * A `ManagedAgent` row stores the pins the agent should trust — the canonical
 * `serverCertFingerprint` plus `additionalServerCertFingerprints` staged for a
 * rotation — and, from agent 0.32.1, `reportedCertPins`: the set the agent
 * says on heartbeat that it applied. Storing a pin proves nothing about the
 * agent; only the reported set does.
 *
 * The three verbs of a rotation live here so the manual Rotate modal (routes
 * in serverSettings.ts) and the automatic ACME rollover call the same code:
 *
 *   stageCertPin   — add the new pin to every active agent and nudge them.
 *   getCertPinSummary / listAgentsMissingPin — who has really picked it up.
 *   retireCertPin  — drop the old pin (never an agent's last), and, for an
 *                    automatic rollover, mark the agents it left behind.
 *
 * Moved out of the inline Prisma in routes/serverSettings.ts (2026-12-11). The
 * WS nudge now goes through publishConfigRefresh (pg_notify) rather than the
 * route's in-process refreshConfig: an agent's socket lives in whichever web
 * process it dialed, and on an HA install that is often not this one.
 */

import { prisma } from "../db.js";
import { chunkArray } from "../utils/chunk.js";
import { logEvent } from "./eventLogService.js";
import { publishConfigRefresh } from "./agentCommandWake.js";

const WRITE_CHUNK = 200;

/** Pins are compared lower-case; the wire format is `sha256:<64 hex>`. */
function norm(pin: string): string {
  return pin.trim().toLowerCase();
}

interface CertPinSummaryEntry {
  pin: string;
  /** Agents whose canonical pin this is. */
  canonical: number;
  /** Agents it is staged on. */
  staged: number;
  /** Agents that reported (heartbeat, agent ≥0.32.1) that they trust it. */
  reported: number;
}

export interface CertPinSummary {
  totalActiveAgents: number;
  /** Active agents that report their pin set at all (agent ≥0.32.1). */
  reportingAgents: number;
  pins: CertPinSummaryEntry[];
}

/**
 * Fleet-wide tally of every pin across active agents: canonical, staged and
 * — the one that counts before a cert swap — reported.
 */
export async function getCertPinSummary(): Promise<CertPinSummary> {
  const rows = await prisma.managedAgent.findMany({
    where:  { installStatus: "active" },
    select: {
      serverCertFingerprint:            true,
      additionalServerCertFingerprints: true,
      reportedCertPins:                 true,
      reportedCertPinsAt:               true,
    },
  });
  const tally = new Map<string, { canonical: number; staged: number; reported: number }>();
  const bump = (pin: string, key: "canonical" | "staged" | "reported") => {
    const k = norm(pin);
    const e = tally.get(k) ?? { canonical: 0, staged: 0, reported: 0 };
    e[key] += 1;
    tally.set(k, e);
  };
  let reportingAgents = 0;
  for (const r of rows) {
    bump(r.serverCertFingerprint, "canonical");
    for (const p of r.additionalServerCertFingerprints) bump(p, "staged");
    if (r.reportedCertPinsAt) reportingAgents += 1;
    for (const p of new Set(r.reportedCertPins.map(norm))) bump(p, "reported");
  }
  return {
    totalActiveAgents: rows.length,
    reportingAgents,
    pins: Array.from(tally.entries()).map(([pin, counts]) => ({ pin, ...counts })),
  };
}

export interface StageCertPinResult {
  pin: string;
  added: number;
  alreadyPresent: number;
  totalActive: number;
}

/**
 * Stage `pin` on every active agent that does not already store it. Idempotent.
 * Connected agents are nudged to refetch /config at once; an agent offline now
 * gets it when it reconnects (agentChannelService.attach re-sends refresh-config
 * while a pin is staged) or, from agent 0.32.0, on its heartbeat.
 */
export async function stageCertPin(pinIn: string, actor: string): Promise<StageCertPinResult> {
  const pin = norm(pinIn);
  const rows = await prisma.managedAgent.findMany({
    where:  { installStatus: "active" },
    select: { id: true, serverCertFingerprint: true, additionalServerCertFingerprints: true },
  });
  const toAdd = rows.filter((r) =>
    ![r.serverCertFingerprint, ...r.additionalServerCertFingerprints].some((p) => norm(p) === pin));
  // Batched transactions, never an await per agent (scale-check: 2,000 agents).
  for (const chunk of chunkArray(toAdd, WRITE_CHUNK)) {
    await prisma.$transaction(chunk.map((r) =>
      prisma.managedAgent.update({
        where: { id: r.id },
        data:  { additionalServerCertFingerprints: { push: pin } },
      })));
  }
  await publishConfigRefresh(toAdd.map((r) => r.id));

  const result = { pin, added: toAdd.length, alreadyPresent: rows.length - toAdd.length, totalActive: rows.length };
  await logEvent({
    action:       "agent.cert_pin_staged_bulk",
    level:        "info",
    actor,
    resourceType: "polaris-agent",
    message:      `Staged cert pin on ${result.added} agent(s) (${result.alreadyPresent} already had it)`,
    details:      { ...result },
  });
  return result;
}

export interface RetireCertPinOptions {
  /**
   * An automatic rollover passes when the new certificate went live and its
   * pin. Every active agent not seen since then that never reported the new
   * pin is marked `missedCertChangeAt`: it cannot complete a TLS handshake any
   * more and must be reinstalled. The manual flow passes nothing and marks
   * nobody — it has no recorded go-live time.
   */
  rollover?: { liveAt: Date; livePin: string };
}

export interface RetireCertPinResult {
  pin: string;
  removed: number;
  notPresent: number;
  lastPinSkipped: number;
  totalActive: number;
  /** Agents marked as having missed the change (automatic rollover only). */
  markedMissed: number;
}

/**
 * Retire `pin` from every active agent. A canonical pin is replaced by the
 * first staged one; an agent for which it is the LAST pin is left untouched
 * (`lastPinSkipped`) — an agent with no pins can never connect again.
 */
export async function retireCertPin(pinIn: string, actor: string, opts: RetireCertPinOptions = {}): Promise<RetireCertPinResult> {
  const pin = norm(pinIn);
  const rows = await prisma.managedAgent.findMany({
    where:  { installStatus: "active" },
    select: { id: true, serverCertFingerprint: true, additionalServerCertFingerprints: true },
  });
  let notPresent = 0;
  let lastPinSkipped = 0;
  const toUpdate: Array<{ id: string; remaining: string[] }> = [];
  for (const r of rows) {
    const union = [r.serverCertFingerprint, ...r.additionalServerCertFingerprints];
    const remaining = union.filter((p) => norm(p) !== pin);
    if (remaining.length === union.length) { notPresent += 1; continue; }
    if (remaining.length === 0) { lastPinSkipped += 1; continue; }
    toUpdate.push({ id: r.id, remaining });
  }
  for (const chunk of chunkArray(toUpdate, WRITE_CHUNK)) {
    await prisma.$transaction(chunk.map((u) =>
      prisma.managedAgent.update({
        where: { id: u.id },
        data: {
          serverCertFingerprint:            u.remaining[0],
          additionalServerCertFingerprints: u.remaining.slice(1),
        },
      })));
  }
  await publishConfigRefresh(toUpdate.map((u) => u.id));

  let markedMissed = 0;
  if (opts.rollover) {
    markedMissed = await markAgentsThatMissedRollover(opts.rollover.liveAt, opts.rollover.livePin, actor);
  }

  const result = { pin, removed: toUpdate.length, notPresent, lastPinSkipped, totalActive: rows.length, markedMissed };
  await logEvent({
    action:       "agent.cert_pin_retired_bulk",
    level:        "info",
    actor,
    resourceType: "polaris-agent",
    message:      `Retired cert pin from ${result.removed} agent(s) (${lastPinSkipped} skipped: would have been last pin)`,
    details:      { ...result },
  });
  return result;
}

/**
 * One UPDATE, not a loop: active agents not seen since the new cert went live
 * whose reported set lacks its pin. A heartbeat clears the mark again (routes/
 * agents.ts), so an agent that did hold the pin but had not reported it (an
 * agent older than 0.32.1) un-marks itself the moment it connects.
 */
async function markAgentsThatMissedRollover(liveAt: Date, livePinIn: string, actor: string): Promise<number> {
  const livePin = norm(livePinIn);
  const where = {
    installStatus:      "active",
    missedCertChangeAt: null,
    OR:  [{ lastSeenAt: null }, { lastSeenAt: { lt: liveAt } }],
    NOT: { reportedCertPins: { has: livePin } },
  };
  const missed = await prisma.managedAgent.findMany({
    where,
    select: { id: true, assetId: true, asset: { select: { hostname: true, ipAddress: true } } },
  });
  if (missed.length === 0) return 0;
  await prisma.managedAgent.updateMany({
    where: { id: { in: missed.map((m) => m.id) } },
    data:  { missedCertChangeAt: new Date() },
  });
  const names = missed.map((m) => m.asset?.hostname || m.asset?.ipAddress || m.assetId);
  await logEvent({
    action:       "agent.cert_change_missed",
    level:        "warning",
    actor,
    resourceType: "polaris-agent",
    message:      `${missed.length} agent(s) were offline for the whole certificate change and must be reinstalled: ` +
                  names.slice(0, 20).join(", ") + (names.length > 20 ? ` and ${names.length - 20} more` : ""),
    details:      { livePin, liveAt: liveAt.toISOString(), managedAgentIds: missed.map((m) => m.id).slice(0, 500) },
  });
  return missed.length;
}

export interface AgentMissingPin {
  managedAgentId: string;
  assetId: string;
  assetName: string;
  agentVersion: string | null;
  lastSeenAt: Date | null;
  /** False for an agent older than 0.32.1, which cannot report its pins. */
  reportsPins: boolean;
}

/**
 * Active agents that have not reported trusting `pin` — the ones a cert swap
 * would strand. Bounded: the list is for a screen and an Event, not a export.
 */
export async function listAgentsMissingPin(pinIn: string, limit = 500): Promise<AgentMissingPin[]> {
  const pin = norm(pinIn);
  const rows = await prisma.managedAgent.findMany({
    where:   { installStatus: "active", NOT: { reportedCertPins: { has: pin } } },
    select:  {
      id: true, assetId: true, agentVersion: true, lastSeenAt: true, reportedCertPinsAt: true,
      asset: { select: { hostname: true, ipAddress: true } },
    },
    orderBy: { lastSeenAt: "asc" },
    take:    limit,
  });
  return rows.map((r) => ({
    managedAgentId: r.id,
    assetId:        r.assetId,
    assetName:      r.asset?.hostname || r.asset?.ipAddress || r.assetId,
    agentVersion:   r.agentVersion,
    lastSeenAt:     r.lastSeenAt,
    reportsPins:    r.reportedCertPinsAt !== null,
  }));
}
