/**
 * src/services/poeResetService.ts — power-cycle PoE on one port of a managed
 * FortiSwitch (business rule 225).
 *
 * The opt-in is the switch's controlling FortiGate's integration: a
 * FortiManager or standalone FortiGate integration with `allowPoeReset` on
 * (identical on both dialogs — the parity convention). Nothing else
 * authorises it: a stored credential's `allowReboot` does not, and a switch no
 * FortiGate manages is refused. The request rides the integration's own link —
 * its token direct, FortiManager's proxy, or FortiManager's direct mode —
 * built by rebootService's shared `integrationLinkFor`, so the reboot and the
 * PoE reset can never disagree on what the integration's token reaches.
 *
 * The gate is addressed by its FortiManager DEVICE NAME and the switch by its
 * switch-id, looked up on the gate by SERIAL (which also proves the gate still
 * manages it) — never by `Asset.hostname` (fortinetParentKey's rule).
 *
 * The port must be one Polaris holds for the asset that reports PoE
 * (`AssetInterface.poeStatus` not null), so a typo, a non-PoE port or a port
 * of another switch is refused here rather than sent.
 *
 * One call, a few seconds, answered to the click: no run table, no hold. PoE
 * reset drops one port for a moment; it does not take the switch down. Every
 * attempt — sent, uncertain or refused by the gate — writes one Event.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { UNMONITORABLE_STATUSES } from "../utils/assetInvariants.js";
import { logEvent } from "./eventLogService.js";
import {
  ASSET_SELECT,
  controllerGateOf,
  integrationActionGrant,
  integrationLinkFor,
  isFortinet,
  loadIntegration,
  type AssetRow,
  type IntegrationRow,
} from "./rebootService.js";
import { _rebootTransportSeams, RebootSendError, type GateOps } from "./rebootTransports.js";

type PoeResetState =
  | "unsupported"   // not a Fortinet switch, or no serial to find it by
  | "not-managed"   // no controlling FortiGate
  | "no-grant"      // the gate's integration does not allow it (or has no token)
  | "blocked"       // rule-10 status, or a firmware flash / reboot is running
  | "available";

export interface PoeResetAvailability {
  state: PoeResetState;
  available: boolean;
  /** Operator-facing sentence for every non-available state. */
  reason: string | null;
  /** The FortiGate the reset is sent through. */
  via: { assetId: string | null; label: string } | null;
  /** What signs it, as the operator should read it. */
  authority: string | null;
}

interface PoePlan {
  asset: AssetRow;
  serial: string;
  integration: IntegrationRow;
  deviceName: string | null;
  via: { assetId: string | null; label: string };
  authority: string;
}

type PlanOrRefusal = { plan: PoePlan } | { state: Exclude<PoeResetState, "available">; reason: string; via?: PoePlan["via"] | null };

async function loadAsset(assetId: string): Promise<AssetRow> {
  const a = await prisma.asset.findUnique({ where: { id: assetId }, select: ASSET_SELECT }) as unknown as AssetRow | null;
  if (!a) throw new AppError(404, "Asset not found");
  return a;
}

async function planPoeReset(a: AssetRow): Promise<PlanOrRefusal> {
  if (a.assetType !== "switch" || !isFortinet(a.manufacturer)) {
    return { state: "unsupported", reason: "PoE reset is offered for FortiSwitches managed by a FortiGate." };
  }
  if ((UNMONITORABLE_STATUSES as readonly string[]).includes(a.status)) {
    return { state: "blocked", reason: `The switch is ${a.status}.` };
  }
  const serial = (a.serialNumber ?? "").trim();
  if (!serial) return { state: "unsupported", reason: "The FortiSwitch has no serial number, so its FortiGate cannot be asked to reset a port on it." };
  const ctl = await controllerGateOf(a);
  if (!ctl) return { state: "not-managed", reason: "The FortiSwitch is not FortiLink-managed by a FortiGate Polaris knows, so there is nothing to send the PoE reset through." };
  const viaLabel = ctl.gate ? (ctl.gate.hostname || ctl.gate.ipAddress || ctl.deviceName || "its FortiGate") : (ctl.deviceName || "its FortiGate");
  const via = { assetId: ctl.gate?.id ?? null, label: viaLabel };
  // The gate asset's integration when known, else the switch's own — one
  // FortiManager or one standalone gate discovers both (rebootService's order).
  const integration = ctl.gate?.discoveredByIntegrationId
    ? await loadIntegration(ctl.gate.discoveredByIntegrationId)
    : await loadIntegration(a.discoveredByIntegrationId);
  const grant = integrationActionGrant(integration, ctl.deviceName, "allowPoeReset");
  if (!grant.ok) return { state: "no-grant", reason: `PoE is reset through ${viaLabel}, and ${grant.why}.`, via };
  return { plan: { asset: a, serial, integration: integration!, deviceName: ctl.deviceName, via, authority: grant.label } };
}

/** Gates that read live work on the asset, not its route. Empty = clear. */
async function busyBlockers(assetId: string): Promise<string[]> {
  const [flash, reboot] = await Promise.all([
    prisma.firmwareUpgradeRun.findFirst({ where: { assetId, status: { in: ["queued", "running"] } }, select: { id: true } }),
    prisma.rebootRun.findFirst({ where: { assetId, status: { in: ["queued", "sending", "rebooting"] } }, select: { id: true } }),
  ]);
  const out: string[] = [];
  if (flash) out.push("a firmware upgrade is running on it");
  if (reboot) out.push("a reboot is in progress on it");
  return out;
}

export async function getPoeResetAvailability(assetId: string): Promise<PoeResetAvailability> {
  const a = await loadAsset(assetId);
  const r = await planPoeReset(a);
  if (!("plan" in r)) return { state: r.state, available: false, reason: r.reason, via: r.via ?? null, authority: null };
  const busy = await busyBlockers(a.id);
  if (busy.length) return { state: "blocked", available: false, reason: `Not now: ${busy.join(", and ")}.`, via: r.plan.via, authority: r.plan.authority };
  return { state: "available", available: true, reason: null, via: r.plan.via, authority: r.plan.authority };
}

export interface ResetPoePortInput {
  assetId: string;
  port: string;
  actor: string;
}

export interface ResetPoePortResult {
  port: string;
  via: string;
  authority: string;
  /** Set when the request went out but its answer was lost — the port may or may not have been reset. */
  uncertain: string | null;
}

export async function resetPoePort(input: ResetPoePortInput): Promise<ResetPoePortResult> {
  const port = input.port.trim();
  const a = await loadAsset(input.assetId);
  const r = await planPoeReset(a);
  if (!("plan" in r)) throw new AppError(r.state === "no-grant" || r.state === "blocked" ? 409 : 400, r.reason);
  const busy = await busyBlockers(a.id);
  if (busy.length) throw new AppError(409, `Not now: ${busy.join(", and ")}.`);

  const iface = await prisma.assetInterface.findUnique({
    where: { assetId_ifName: { assetId: a.id, ifName: port } },
    select: { poeStatus: true },
  });
  if (!iface) throw new AppError(400, `Port "${port}" is not an interface Polaris holds for this switch.`);
  if (iface.poeStatus == null) throw new AppError(400, `Port "${port}" does not report PoE.`);

  const { plan } = r;
  const label = a.hostname || a.ipAddress || a.id;
  const event = (level: "info" | "warning", message: string, details: Record<string, unknown>) => logEvent({
    action: "asset.poe_reset", resourceType: "asset", resourceId: a.id, resourceName: label, actor: input.actor, level, message,
    details: { port, via: plan.via.label, viaAssetId: plan.via.assetId, authority: plan.authority, integrationId: plan.integration.id, ...details },
  });

  let ops: GateOps | null = null;
  try {
    const link = await integrationLinkFor(plan.integration.id, plan.deviceName, "allowPoeReset");
    ops = _rebootTransportSeams.gateOps(link);
    const list = await ops.managedSwitches();
    const hit = (list ?? []).find((s) => s.serial.toUpperCase() === plan.serial.toUpperCase());
    if (!hit) throw new RebootSendError(`FortiGate ${plan.via.label} does not list a FortiSwitch with serial ${plan.serial} — it is not managed there now`);
    const switchId = hit.switchId || plan.serial;
    const sent = await ops.poeReset(switchId, port);
    const uncertain = sent.uncertain ?? null;
    await event("warning",
      uncertain
        ? `PoE reset on ${port} sent through ${plan.via.label}, but its answer was lost (${uncertain}) — check the port's PoE status`
        : `PoE reset on ${port} through ${plan.via.label}, signed by "${plan.authority}"`,
      { switchId, outcome: uncertain ? "uncertain" : "sent", ...(uncertain ? { error: uncertain } : {}) });
    return { port, via: plan.via.label, authority: plan.authority, uncertain };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await event("warning", `PoE reset on ${port} through ${plan.via.label} failed: ${msg}`, { outcome: "failed", error: msg });
    if (err instanceof AppError) throw err;
    throw new AppError(502, `The PoE reset was not sent: ${msg}`);
  } finally {
    if (ops) await ops.close().catch(() => undefined);
  }
}
