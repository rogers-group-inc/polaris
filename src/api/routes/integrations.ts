/**
 * src/api/routes/integrations.ts — Integration CRUD + connection testing
 */

import { intQuery } from "../../utils/queryParams.js";
import { Router, type Request } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { AppError } from "../../utils/errors.js";
import { widgetLevelsOf, widgetLevelsProblem } from "../../utils/widgetLevel.js";
import { hasNoControlChars } from "../../utils/safeText.js";
import { purgeDirectoryContacts } from "../../services/directorySyncService.js";
import { detachIntegration, detachSummary, previewIntegrationDetach } from "../../services/integrationDetachService.js";
import { bumpDirectoryCache } from "../../services/directorySearchService.js";
import { requirePermission, hasPermission, credentialUseActor } from "../middleware/permissions.js";
import { requestActor } from "../middleware/auth.js";
import { recordCredentialUse, changedCredentialRefs } from "../../services/credentialUseAuditService.js";
import * as fortimanager from "../../services/fortimanagerService.js";
import { getFmgActivityForIntegration } from "../../services/fmgActivityService.js";
import { getIntegrationHealthSummary } from "../../services/integrationHealthService.js";
import * as fortigate from "../../services/fortigateService.js";
import * as entraId from "../../services/entraIdService.js";
import * as activeDirectory from "../../services/activeDirectoryService.js";
import * as vcenter from "../../services/vcenterService.js";
import * as unraid from "../../services/unraidService.js";
import * as truenas from "../../services/truenasService.js";
import * as proxmox from "../../services/proxmoxService.js";
import * as cohesity from "../../services/cohesityService.js";
import * as pure from "../../services/pureStorageService.js";
import * as azureArc from "../../services/azureArcService.js";
import { isValidIpAddress, ipInCidr, isPrivateIpv4 } from "../../utils/cidr.js";
import { isFortinetIntegrationType } from "../../utils/pollingCompatibility.js";
import { SECRET_MASK, isMaskedSecret } from "../../utils/secretMask.js";
import { restoreStoredSecrets } from "../../utils/secretDestination.js";
import { isBlockedOutboundHost, isBlockedLlmHost, isLoopbackHost } from "../../utils/netGuard.js";
import * as llm from "../../services/llmService.js";
import * as genericApi from "../../services/genericApiService.js";
import { GENERIC_API_TYPE } from "../../utils/genericApiSource.js";
import { retiredStreamMibField } from "../../utils/retiredStreamMib.js";
import {
  assertCanProvision,
  llmRepointKeys,
  provisionLlmAccess,
  deprovisionLlmAccess,
  regenerateLlmToken,
  checkLlmToolCalling,
} from "../../services/llmIntegrationService.js";
import { logEvent } from "./events.js";
import { getBaselines } from "../../services/discoveryDurationService.js";
import { requestCancel, listActiveRuns } from "../../services/discoveryRunState.js";
import { releaseDnsResolvedAt } from "../../services/dnsResolvedReservationService.js";
import { invalidateMonitorSettingsCache } from "../../services/monitoringService.js";
import { getManualMonitorSettings } from "../../services/monitorSettingsService.js";
import * as autoMonitor from "../../services/autoMonitorInterfacesService.js";
import * as autoMonitorStorage from "../../services/autoMonitorStorageService.js";
import {
  snapshotAddAsMonitoredByAssetType,
  sweepMonitoredForIntegration,
  applyFixedMonitorDefaults,
} from "../../services/monitorOverrideService.js";
import { checkForSlowRunsThrottled, triggerDiscovery, runPreflightTest } from "../../services/discovery/discoveryEngine.js";
import { INTEGRATION_ADAPTERS, isNonDiscoveryType } from "../../services/integrationAdapters.js";
import * as arcgis from "../../services/arcgisService.js";
import * as arcgisLayers from "../../services/arcgisLayerService.js";
import { arcgisBasemapOwner, invalidateArcgisBasemap } from "../../services/satelliteTileService.js";
import { listIntegrationFortigates } from "../../services/integrationFortigateRosterService.js";

const router = Router();

// Detect the masked-secret sentinel the GET endpoints emit (eight or more
// U+2022 BULLET characters). The integration edit modal pre-fills sensitive
// fields with this string; if the operator saves without retyping, the form
// echoes the bullets back to us and we MUST treat them as "no change" rather
// than persisting them as the real secret. Failing to do so produces auth
// tokens like "Bearer ••••••••" which Node's HTTP layer rejects with a
// "ByteString" error on the next API call.
function isMaskedSecretSentinel(value: unknown): boolean {
  return isMaskedSecret(value);
}

// ─── Query-API per-request credential override ──────────────────────────────
//
// The ad-hoc Query API tool may send a FortiGate API token with the request,
// used for THAT call only. The need is concrete: under FMG bypass mode Polaris
// stores ONE `fortigateApiToken` for the whole managed fleet, so when a token
// works on some gates and not others the operator has no way to try a different
// one without editing the integration — which would repoint discovery, polling
// and DHCP push at an unproven credential just to run a test.
//
// The override is deliberately NOT persisted anywhere: not to the integration,
// not to Events (the audit line records only THAT an override was used), and
// not to the browser's saved-query store. It lives for the duration of one
// request. Callers must never echo it back in a response.
//
// Note this widens no privilege: the route already sits behind
// `integrations:write`, and a caller with that level can rewrite the stored
// token outright. It only avoids making a destructive edit to run a read.
const OverrideApiTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  // A masked echo from a form must never be sent to a device as a token — the
  // same trap the stored-secret merge paths guard against.
  .refine((v) => !isMaskedSecretSentinel(v), "API token override looks like a masked placeholder")
  .optional();

const OverrideApiUserSchema = z.string().trim().min(1).max(128).optional();

/**
 * Return the integration config with its FortiGate credentials swapped for the
 * per-request override, or the config unchanged when no override was supplied.
 *
 * The field the token lands in differs by integration type: a standalone
 * FortiGate authenticates with `apiToken`, while an FMG in bypass mode carries
 * the per-gate credential as `fortigateApiToken` (its own `apiToken` is the
 * FortiManager's and is still needed to resolve the device's management IP —
 * so the FMG branch must not touch it).
 *
 * Returns a SHALLOW COPY; the caller's config object is never mutated, since it
 * came from Prisma and may be shared.
 */
function overrideFortigateCreds(
  config: unknown,
  apiToken: string | undefined,
  apiUser: string | undefined,
  type: "fortigate" | "fortimanager",
): Record<string, unknown> {
  const base = (config && typeof config === "object" ? config : {}) as Record<string, unknown>;
  if (!apiToken && !apiUser) return base;
  const out = { ...base };
  if (type === "fortigate") {
    if (apiToken) out.apiToken = apiToken;
    if (apiUser) out.apiUser = apiUser;
  } else {
    if (apiToken) out.fortigateApiToken = apiToken;
    if (apiUser) out.fortigateApiUser = apiUser;
  }
  return out;
}

// Safely stringify a proxy-query response, converting v8 string-limit and oversized
// payloads into a helpful 413 instead of an opaque 500.
const PROXY_RESPONSE_MAX_BYTES = 25 * 1024 * 1024;
function sendProxyJson(res: import("express").Response, result: unknown): void {
  let body: string;
  try {
    body = JSON.stringify(result);
  } catch (e) {
    if (e instanceof RangeError) {
      throw new AppError(413, "Response too large to return — narrow the query with filter= or format= parameters");
    }
    throw e;
  }
  if (body.length > PROXY_RESPONSE_MAX_BYTES) {
    const mb = (body.length / 1024 / 1024).toFixed(1);
    throw new AppError(413, `Response is ${mb} MB — narrow the query with filter= or format= parameters`);
  }
  res.type("application/json").send(body);
}

// Pre-compile every pattern in fortigate/switch/ap autoMonitor blocks so a
// syntactically broken pattern fails the save with a clear label instead of
// throwing later inside the apply pass. Dispatches on the block's `regex`
// flag — wildcards via compileWildcard, raw regex via compilePattern.
// Idempotent on configs without any byPatterns block.
function validateAutoMonitorPatterns(cfg: any): void {
  if (!cfg || typeof cfg !== "object") return;
  const labels: Record<string, string> = {
    fortigateMonitor:   "FortiGate auto-monitor",
    fortiswitchMonitor: "FortiSwitch auto-monitor",
    fortiapMonitor:     "FortiAP auto-monitor",
  };
  for (const field of Object.keys(labels)) {
    const sel = cfg[field]?.autoMonitorInterfaces;
    const byPatterns = sel?.byPatterns;
    if (!byPatterns || !Array.isArray(byPatterns.patterns)) continue;
    const isRegex = byPatterns.regex === true;
    for (const pat of byPatterns.patterns) {
      try {
        autoMonitor.compilePattern(pat, isRegex);
      } catch (err: any) {
        const flavor = isRegex ? "regex" : "pattern";
        throw new AppError(400, `${labels[field]} — invalid ${flavor} "${pat}": ${err?.message || "compile failed"}`);
      }
    }
  }
}

// GET /api/v1/integrations/health-summary — sidebar polling target. Returns
// the enabled integrations whose most recent connection test failed, so the
// sidebar can surface a notice prompting an operator to look, PLUS the
// FortiManager integrations whose fleet has outgrown the proxy transport.
// Lives in the read-gated section so any user who can see the integrations
// list also sees both indicators. Logic lives in integrationHealthService.
router.get("/health-summary", async (_req, res, next) => {
  try {
    res.json(await getIntegrationHealthSummary());
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/integrations/:id/fmg-activity — live readout of this
// integration's FmgWorker proxy + native lane state, fed by the heartbeat
// snapshot written by the process that runs FMG traffic (discovery role in
// split-role prod, the single process in "all" mode). Lives in the read-gated
// section so the integrations page can poll without write access.
router.get("/:id/fmg-activity", async (req, res, next) => {
  try {
    const integration = await prisma.integration.findUnique({
      where: { id: req.params.id },
      select: { id: true, type: true },
    });
    if (!integration) throw new AppError(404, "Integration not found");
    if (integration.type !== "fortimanager") {
      throw new AppError(400, "fmg-activity only applies to fortimanager integrations");
    }
    const readout = await getFmgActivityForIntegration(req.params.id);
    res.json(readout);
  } catch (err) {
    next(err);
  }
});

// /integrations is mounted with `integrations=read` at router.ts so any
// authenticated caller with read access can see the integration list. Every
// route below this line is a write — escalate the bar to `integrations=write`.
router.use(requirePermission("integrations", "write"));

// ─── Agent auto-deploy is an assets=fullwrite grant ──────────────────────
//
// `agentDeploy.enabled` on a class block makes discovery push the Polaris
// Agent to every newly-discovered agent-less device of that class — the same
// act as POST /assets/:id/agent/install, at fleet scale and unattended. That
// route is gated `assets=fullwrite` (see the deployment note in
// api/routes/assets.ts), so turning the toggle ON is gated the same way,
// CHAINED onto `integrations=write`: without it an integrations-write role
// (built-in `networkadmin`, which holds assets=read) could deploy the agent
// to the whole fleet through a checkbox it was never allowed to click on one
// device. Only the ON transition is gated — turning it OFF, and every save
// that leaves it as it was, need nothing extra, so a role that inherited an
// enabled block can still edit the rest of the integration (and switch it
// off).
const AGENT_DEPLOY_BLOCK_KEYS = ["workstationMonitor", "serverMonitor", "vmMonitor", "hostMonitor"] as const;

function agentDeployEnabledIn(config: unknown, blockKey: string): boolean {
  const block = (config as Record<string, any> | null | undefined)?.[blockKey];
  return !!block?.agentDeploy?.enabled;
}

function assertAgentDeployGrant(req: Request, prevConfig: unknown, nextConfig: unknown): void {
  const turnedOn = AGENT_DEPLOY_BLOCK_KEYS.filter(
    k => agentDeployEnabledIn(nextConfig, k) && !agentDeployEnabledIn(prevConfig, k),
  );
  if (turnedOn.length === 0) return;
  if (hasPermission(req, "agentDeploy", "write")) return;
  throw new AppError(
    403,
    "Forbidden — enabling Polaris Agent auto-deploy requires the Agent Deploy permission " +
    "(the same grant as deploying the agent to a single device).",
  );
}


// ─── Zod Schemas ─────────────────────────────────────────────────────────────

// "Auto-Monitor Interfaces" selection persisted on each *Monitor block. The
// shape is a multi-block union — each key is optional, presence = block on,
// and the apply pass takes the UNION across whichever blocks are present.
// `null` (or all keys missing) means the whole feature is off for that class.
// Strictly additive: discovery never strips an asset's monitoredInterfaces.
//
// `.strict()` on each block catches accidental fields (e.g. `onlyUp` on
// byNames) as a 400 instead of silent strip. The outer preprocess coerces
// the legacy single-mode shape (`{mode:"names"|"wildcard"|"type", ...}`)
// produced by older clients / stored configs into the new shape so PUTs
// from older UIs and migration-pending rows keep working.
const ByNamesSchema = z.object({
  names: z.array(z.string().trim().min(1)).min(1, "Pick at least one interface name").max(200, "Too many names — pick at most 200"),
}).strict();
const ByPatternsSchema = z.object({
  patterns: z.array(z.string().trim().min(1)).min(1, "Add at least one pattern").max(50, "Too many patterns — keep it under 50"),
  regex:    z.boolean().optional().default(false),
  onlyUp:   z.boolean().optional().default(false),
}).strict();
const ByTypesSchema = z.object({
  types:  z.array(z.enum(["physical", "aggregate", "vlan", "loopback", "tunnel"])).max(50).min(1),
  onlyUp: z.boolean().optional().default(true),
  // Tunnel-only exception to onlyUp: pin fully-down IPsec tunnels too. No-op
  // unless "tunnel" is among `types` AND onlyUp is true.
  includeDownTunnels: z.boolean().optional().default(false),
}).strict();
const ByLldpSchema = z.object({
  neighborTypes: z.array(z.enum(["firewall", "switch", "access_point", "server", "workstation", "router", "printer", "other"])).max(50).min(1),
}).strict();

const AutoMonitorInterfacesSchema = z.preprocess(
  // Coerce the legacy single-mode shape into the multi-block shape so older
  // saved bodies parse cleanly. New-shape bodies fall through unchanged.
  (val: any) => {
    if (!val || typeof val !== "object") return val;
    if ("byNames" in val || "byPatterns" in val || "byTypes" in val || "byLldp" in val) return val;
    if (val.mode === "names"    && Array.isArray(val.names))    return { byNames: { names: val.names } };
    if (val.mode === "wildcard" && Array.isArray(val.patterns)) return { byPatterns: { patterns: val.patterns, regex: false, onlyUp: val.onlyUp === true } };
    if (val.mode === "type"     && Array.isArray(val.types))    return { byTypes:    { types: val.types, onlyUp: val.onlyUp !== false } };
    return val;
  },
  z.object({
    byNames:    ByNamesSchema.optional(),
    byPatterns: ByPatternsSchema.optional(),
    byTypes:    ByTypesSchema.optional(),
    byLldp:     ByLldpSchema.optional(),
  }).strict().nullable().optional().default(null),
);

// Auto-monitor STORAGE selection (AD / Entra workstation+server classes).
// Net-new — no legacy stored shape exists, so (unlike interfaces) there is no
// preprocess coercion. Storage's only sample dimension is `mountPath`
// (AssetStorageSample.mountPath), so the selection is mountPath-shaped:
//   byNames    — exact mountPaths picked from the discovered aggregate
//   byPatterns — wildcard (default) or regex matched against mountPath
//   all        — pin every observed mount on every device of the class
//                (safe here: mount counts per device are small, unlike the
//                hundreds of interfaces a firewall carries — so interfaces
//                deliberately never offered an `all` block, storage does)
// Resolved/applied by src/services/autoMonitorStorageService.ts; the matched
// mountPaths are unioned (strictly additive) into Asset.monitoredStorage.
const StorageByNamesSchema = z.object({
  names: z.array(z.string().trim().min(1)).min(1, "Pick at least one mount").max(200, "Too many mounts — pick at most 200"),
}).strict();
const StorageByPatternsSchema = z.object({
  patterns: z.array(z.string().trim().min(1)).min(1, "Add at least one pattern").max(50, "Too many patterns — keep it under 50"),
  regex:    z.boolean().optional().default(false),
}).strict();
const StorageAllSchema = z.object({
  all: z.literal(true),
}).strict();

const AutoMonitorStorageSchema = z.object({
  byNames:    StorageByNamesSchema.optional(),
  byPatterns: StorageByPatternsSchema.optional(),
  all:        StorageAllSchema.optional(),
}).strict().nullable().optional().default(null);

// Per-class per-stream config block (Phase 2). Each integration carries one
// per asset class (FortiGate / FortiSwitch / FortiAP / Workstations / Servers
// depending on type). Every field is nullable so an operator can leave
// individual cells blank and inherit from the integration tier baseline /
// source default. `failureThreshold` only applies to responseTime; the
// resolver ignores it on the other streams.
const ClassStreamSchema = z.object({
  polling:          z.enum(["rest_api", "snmp", "winrm", "ssh", "icmp", "disabled"]).nullable().optional(),
  credentialId:     z.string().guid().nullable().optional(),
  intervalSeconds:  z.number().int().min(1).max(86400).nullable().optional(),
  timeoutMs:        z.number().int().min(100).max(120000).nullable().optional(),
  failureThreshold: z.number().int().min(1).max(100).nullable().optional(),
  // Fast-confirm re-probe cadence (business rule 30) — responseTime only, same
  // as failureThreshold: they're one policy ("how many confirmations, how fast").
  fastConfirmIntervalSec: z.number().int().min(5).max(300).nullable().optional(),
  // Retired per-stream MIB pin (business rule 173): accepted, never stored.
  mibId:            retiredStreamMibField(),
}).partial();

const ClassStreamsSchema = z.object({
  responseTime: ClassStreamSchema.optional(),
  cpuMemory:    ClassStreamSchema.optional(),
  temperature:  ClassStreamSchema.optional(),
  interfaces:   ClassStreamSchema.optional(),
  lldp:         ClassStreamSchema.optional(),
  // Storage is nullable at the class block level so the FortiAP class block
  // can carry an explicit null (APs have no mountable storage). The resolver
  // drops storage entries silently for FortiAP regardless.
  storage:      ClassStreamSchema.nullable().optional(),
}).partial();

// Per-integration switch/AP monitor stamping. When `enabled` is true,
// discovery sets each newly-found FortiSwitch/FortiAP's monitorType to
// "snmp" with the chosen credential — but only when the asset has no
// operator override. `addAsMonitored` controls whether `monitored=true`
// is also stamped on those new assets; without it they're created with
// monitorType configured but `monitored=false`, so operators can opt in
// asset-by-asset later. `addAsMonitored` requires `enabled` to be true
// (a switch/AP can't be monitored without a monitorType).
//
// Phase 2: `streams` carries the per-(class, stream) per-asset-class config
// (polling method / credential / interval / timeout / mibId per stream,
// failureThreshold on responseTime only). Operators edit each class's
// streams block from its subtab on the integration's Monitoring tab; the
// resolver dispatches into this block by Asset.assetType.
const FortinetClassMonitorSchema = z.object({
  enabled:               z.boolean().optional().default(false),
  snmpCredentialId:      z.string().guid().nullable().optional(),
  // Stored SSH credential used when the integration tier resolves any stream
  // for this asset class to "ssh". Type-aware sibling to snmpCredentialId.
  sshCredentialId:       z.string().guid().nullable().optional(),
  addAsMonitored:        z.boolean().optional().default(false),
  autoMonitorInterfaces: AutoMonitorInterfacesSchema,
  streams:               ClassStreamsSchema.optional(),
}).optional().prefault({ enabled: false, snmpCredentialId: null, sshCredentialId: null, addAsMonitored: false, autoMonitorInterfaces: null });

// FortiGate-class equivalent. FortiGates always get a monitorType stamped
// at discovery (the integration's native type), so this block only carries
// the `addAsMonitored` flag — no credential/enabled toggle needed.
//
// `pullSnmpLocation` (off by default) opts the integration into pulling
// SNMP sysLocation (OID 1.3.6.1.2.1.1.6.0) from each managed FortiGate
// during discovery, surfacing it on `Asset.snmpLocation` (General tab +
// the asset edit modal's Location prefill). Uses the resolved
// integration-tier monitoring SNMP credential.
//
// `useSnmpLocationCoords` (off by default; requires `pullSnmpLocation`)
// additionally geocodes the pulled sysLocation via Nominatim and uses the
// result as the FortiGate's map position. Geocoded coords are projection
// tier-1 — they OVERRIDE coordinates learned from the device (FMG metavars
// and CMDB gui-device-latitude/longitude), which is why this is a separate
// opt-in from the pull itself. (Pre-2026-07 builds geocoded implicitly
// whenever the pull was on; installs relying on that behavior must enable
// this toggle after updating.) The FMG-only `addressMetavar` geocode path
// is independent of this toggle.
//
// `pushGeocodedCoords` (off by default; UI-disabled when no geocode source
// is active) writes the geocoded lat/lng back to the FortiGate when the
// geocode path landed coords. FMG mode writes to BOTH the per-device
// metavars (named by `latitudeMetavar` / `longitudeMetavar`, defaulting to
// `Latitude` / `Longitude`) AND the CMDB `gui-device-latitude` /
// `gui-device-longitude` fields. Standalone FortiGate writes CMDB only.
//
// `latitudeMetavar` / `longitudeMetavar` name the FMG per-device metavariables
// Polaris reads (the discovery-time coord fallback) and writes (push-back).
// They default to FMG's common `Latitude` / `Longitude` convention; operators
// using a different metavar naming scheme override them here. Blank coerces
// back to the default. FMG-only — ignored by the standalone FortiGate path.
//
// `addressMetavar` names a FMG per-device metavariable holding a street
// address. When set + populated, Polaris geocodes that address string instead
// of (and in preference to) the SNMP sysLocation — the opt-in path for
// operators who don't want to pull sysLocation. Blank = disabled (default).
// FMG-only.
const MetavarName = (fallback: string) =>
  z.string().optional().default(fallback).transform((v) => v.trim() || fallback);
const FortiGateClassMonitorSchema = z.object({
  addAsMonitored:        z.boolean().optional().default(false),
  autoMonitorInterfaces: AutoMonitorInterfacesSchema,
  pullSnmpLocation:      z.boolean().optional().default(false),
  useSnmpLocationCoords: z.boolean().optional().default(false),
  pushGeocodedCoords:    z.boolean().optional().default(false),
  latitudeMetavar:       MetavarName("Latitude"),
  longitudeMetavar:      MetavarName("Longitude"),
  addressMetavar:        z.string().optional().default("").transform((v) => v.trim()),
  streams:               ClassStreamsSchema.optional(),
}).optional().prefault({
  addAsMonitored: false,
  autoMonitorInterfaces: null,
  pullSnmpLocation: false,
  useSnmpLocationCoords: false,
  pushGeocodedCoords: false,
  latitudeMetavar: "Latitude",
  longitudeMetavar: "Longitude",
  addressMetavar: "",
});

// SSRF guard shared by every integration config schema that carries a `host`.
// Blocks loopback / link-local / cloud-metadata / multicast literals while
// leaving RFC1918 LAN device addresses (the normal target) allowed. Empty host
// is permitted — a not-yet-configured integration. See src/utils/netGuard.ts
// and the 2026-06-03 security review (M4).
function refineConfigHost(cfg: { host?: string }, ctx: z.RefinementCtx): void {
  if (cfg.host && isBlockedOutboundHost(cfg.host)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["host"],
      message:
        `Host "${cfg.host.trim()}" is in a blocked range (loopback / link-local / ` +
        `metadata / multicast) and cannot be used as an integration target. ` +
        `Use the device's routable LAN address.`,
    });
  }
}

const FortiManagerConfigSchema = z.object({
  host:      z.string().optional().default(""),
  port:      z.number().int().min(1).max(65535).optional().default(443),
  apiUser:   z.string().optional().default(""),
  apiToken:  z.string().optional().default(""),
  adom:      z.string().optional().default("root"),
  // Default verify-ON for NEW integrations (2026-06-03 review, M1). Existing
  // rows carry an explicit stored value and the update path preserves it, so
  // this default never changes a configured integration's behavior — it only
  // makes a freshly-created one secure-by-default. Read paths honor the stored
  // value (`config.verifySsl === false` disables); an operator can still opt
  // out per-integration via the Monitoring tab (with a UI warning).
  verifySsl: z.boolean().optional().default(true),
  mgmtInterface: z.string().optional().default(""),
  interfaceInclude: z.array(z.string()).max(10_000).optional().default([]),
  interfaceExclude: z.array(z.string()).max(10_000).optional().default([]),
  dhcpInclude:   z.array(z.string()).max(10_000).optional().default([]),
  dhcpExclude:   z.array(z.string()).max(10_000).optional().default([]),
  inventoryExcludeInterfaces: z.array(z.string()).max(10_000).optional().default([]),
  inventoryIncludeInterfaces: z.array(z.string()).max(10_000).optional().default([]),
  deviceInclude: z.array(z.string()).max(10_000).optional().default([]),
  deviceExclude: z.array(z.string()).max(10_000).optional().default([]),
  discoveryParallelism: z.number().int().min(1).max(20).optional().default(5),
  useProxy: z.boolean().optional().default(true),
  fortigateApiUser:  z.string().optional().default(""),
  fortigateApiToken: z.string().optional().default(""),
  // FMG direct-mode (useProxy=false) TLS verification on the FortiGate REST
  // connections. Default verify-ON for NEW integrations (2026-06-03 review, M1).
  // Read path is `config.fortigateVerifySsl === true`, so existing rows (explicit
  // false, or legacy-undefined) keep their current no-verify behavior — only a
  // freshly-created integration is secure-by-default.
  fortigateVerifySsl: z.boolean().optional().default(true),
  // Optional: stored SNMP credential used by the integration's per-stream
  // polling-method tier-3 setting (Integration.config.monitorSettings.polling)
  // when the operator picks SNMP for a stream. Without a credential, the
  // resolver falls back to the source default and SNMP-keyed streams surface
  // a configuration error in the System tab refresh toast.
  monitorCredentialId: z.string().guid().nullable().optional(),
  // Stored SSH credential used by the integration's per-stream polling-method
  // tier-3 setting when the operator picks SSH for a stream. Type-aware
  // sibling to monitorCredentialId (which carries the SNMP credential).
  sshCredentialId: z.string().guid().nullable().optional(),
  // Per-class auto-monitor settings for assets discovered through this
  // integration. fortigateMonitor only carries `addAsMonitored` since
  // FortiGates always get a discoveredByIntegrationId stamp at discovery;
  // the switch / AP blocks also carry the SNMP-direct-polling toggle + credential.
  fortigateMonitor:   FortiGateClassMonitorSchema,
  fortiswitchMonitor: FortinetClassMonitorSchema,
  fortiapMonitor:     FortinetClassMonitorSchema,
  // When true, manual reservations created on subnets discovered by this
  // integration are pushed to the FortiGate at create time. Transport follows
  // useProxy: true → write via FMG /sys/proxy/json; false → write direct to
  // each FortiGate's REST API using fortigateApiUser/fortigateApiToken. The
  // push is verified by reading the entry back; any failure aborts the
  // reservation create entirely (no row persisted).
  pushReservations: z.boolean().optional().default(false),
  // When true, quarantining an asset will push MAC-based address-group
  // entries to every FortiGate seen by this integration that has sighted the
  // asset within the sightingMaxAgeDays window. Default false; operators must
  // opt in explicitly because quarantine push requires write access to the
  // FortiGate's address-group configuration.
  pushQuarantine: z.boolean().optional().default(false),
  // When true, FortiGates owned by this integration are polled for SD-WAN data
  // on their own cadence: Performance SLA health-check metrics
  // (/api/v2/monitor/virtual-wan/health-check) and SD-WAN service-rule member
  // selection (/api/v2/cmdb/system/sdwan). Surfaced on the asset's SD-WAN tab.
  // FortiOS-only; default off. Mirrored on FortiGateConfigSchema for parity.
  pullSdwan: z.boolean().optional().default(false),
  // How often that SD-WAN poll runs, in seconds (default 60). Its own cadence
  // since 2026-09 — it used to ride the interface scrape (10 min default).
  // Absent = 60; the monitor clamps to 60..86400 at read time as well
  // (sdwanIntervalFromConfig), because the PUT path merges config unvalidated.
  sdwanIntervalSeconds: z.number().int().min(60).max(86400).optional(),
  // ARP presence sweep. When true, right before each discovery cycle reads a
  // FortiGate's ARP table, Polaris fires one fire-and-forget UDP datagram at
  // every active dhcp_reservation IP on that device's subnets — forcing the
  // gate to ARP-resolve them so live-but-quiet devices (statically
  // configured, ICMP-firewalled) land in the table and stamp
  // Reservation.lastSeenArp for stale detection. Requires Polaris→subnet
  // routing + a permitting firewall policy to have any effect; where the
  // packet can't reach, the sweep silently does nothing (absence of an ARP
  // entry is never treated as evidence of absence). Default off — an
  // unannounced sweep of every reserved IP is IDS-visible, so operators must
  // opt in. Mirrored on FortiGateConfigSchema for parity.
  arpPresenceSweep: z.boolean().optional().default(false),
  // Auto-reserve discovered Fortinet infrastructure. When true, each discovery
  // cycle writes a real MAC→IP `reserved-address` entry on the owning FortiGate
  // for managed FortiSwitches / FortiAPs that currently hold their address by
  // dynamic lease — pinning an address the device is ALREADY using, so the
  // pool's occupancy doesn't change. Requires pushReservations (the transport
  // gate) and is ignored without it. Default off, and deliberately so: every
  // other DHCP write Polaris makes is an operator acting on one IP, whereas this
  // one runs on a schedule across a fleet. Bounded per cycle, MAC taken only
  // from the gate's own lease table, verified by read-back. Mirrored on
  // FortiGateConfigSchema for parity. See business rule 23.
  autoReserveFortinetInfra: z.boolean().optional().default(false),
  // Adopt the discovered device's MAC onto a PLACEHOLDER-MAC reservation. When
  // true, discovery replaces the synthetic MAC Polaris generated for a
  // not-yet-racked device with the real MAC of whatever it now sees answering at
  // that reserved IP (ARP table / device inventory), and re-pushes the corrected
  // binding to the gate. Only ever overwrites a MAC matching the configured
  // placeholder prefix — an operator-typed MAC is never touched. Requires
  // pushReservations (the transport gate) and is ignored without it. Default off.
  // Mirrored on FortiGateConfigSchema for parity. See business rule 26.
  adoptDiscoveredMac: z.boolean().optional().default(false),
  // Description sync (Polaris-primary). When true, operator descriptions in
  // Polaris are written back to the devices this integration discovered —
  // interface comments (AssetInterfaceOverride) to FortiGate system/interface
  // `description` / FortiSwitch port `description`, and Asset.description to
  // the device (FortiGate system/global `alias`, FortiSwitch managed-switch
  // `description`, FortiAP wtp `comment`). Where Polaris has no value, the
  // device value is adopted (seeded) instead. Polaris is primary: once it
  // holds a value, device-side edits are overwritten on the next sync
  // (audited). Transport follows useProxy, same as pushReservations. Default
  // off; requires device-config write access on the FMG admin profile / API
  // token. Mirrored on FortiGateConfigSchema for parity.
  //
  // Gated per device class: syncFortigateDescriptions (FortiGate alias +
  // interface comments), syncSwitchDescriptions (FortiSwitch + port
  // descriptions), syncApDescriptions (FortiAP location). No defaults on the
  // three — an unset key inherits the legacy `syncDescriptions` master toggle
  // (utils/descriptionSyncFlags.ts), which is kept only for that fallback.
  syncDescriptions: z.boolean().optional().default(false),
  syncFortigateDescriptions: z.boolean().optional(),
  syncSwitchDescriptions: z.boolean().optional(),
  syncApDescriptions: z.boolean().optional(),
  // Interface name to read for a managed FortiSwitch's management-access
  // (allowaccess) during the Phase 13.6 read. Defaults to "internal" at read
  // time when unset. The firewall's own management interface reuses
  // `mgmtInterface` above. FortiOS-only; mirrored on FortiGateConfigSchema.
  switchManagementInterface: z.string().trim().optional(),
  // When true, LLDP collection skips FortiLink-enabled interfaces (the
  // fortilink-flagged aggregate + its member ports, per the FortiGate CMDB
  // `fortilink` flag), so internal FortiGate↔FortiSwitch links don't appear in
  // the asset's LLDP Neighbor column. Filters at collection time on each
  // system-info pass; excluded neighbors age out on the next per-asset replace.
  // Peer-inferred FortiLink rows (synthesized from topology) are unaffected.
  // FortiOS-only; default off. Mirrored on FortiGateConfigSchema for parity.
  excludeFortilinkLldp: z.boolean().optional().default(false),
  // Allow reboots (business rule 115). When true, this integration's FortiOS
  // API token (`fortigateApiToken`, through the proxy or direct per useProxy)
  // may reboot the FortiGates it discovered — and their FortiLink switches and
  // CAPWAP APs, through the controlling gate — from an asset's Reboot button.
  // HA members are refused. Default off; requires a token whose admin profile
  // has System read-write. Mirrored on FortiGateConfigSchema for parity.
  allowReboot: z.boolean().optional().default(false),
  // Allow PoE resets (business rule 225). When true, the same token may
  // power-cycle PoE on one port of a FortiLink switch, through its controlling
  // gate, from the port's row menu. Default off; the token's admin profile
  // needs WiFi & Switch read-write. Mirrored on FortiGateConfigSchema.
  allowPoeReset: z.boolean().optional().default(false),
  // When true, the next discovery cycle AND every monitor job published for
  // assets owned by this integration will emit step-by-step structured logs
  // to pino at info level (visible in `journalctl -u polaris`). High log
  // volume — operators flip on for diagnosis and flip off when done.
  verboseLogging: z.boolean().optional().default(false),
}).superRefine(refineConfigHost);

const FortiGateConfigSchema = z.object({
  host:      z.string().optional().default(""),
  port:      z.number().int().min(1).max(65535).optional().default(443),
  apiUser:   z.string().optional().default(""),
  apiToken:  z.string().optional().default(""),
  vdom:      z.string().optional().default("root"),
  // Default verify-ON for NEW integrations (2026-06-03 review, M1). Existing
  // rows carry an explicit stored value and the update path preserves it, so
  // this default never changes a configured integration's behavior — it only
  // makes a freshly-created one secure-by-default. Read paths honor the stored
  // value (`config.verifySsl === false` disables); an operator can still opt
  // out per-integration via the Monitoring tab (with a UI warning).
  verifySsl: z.boolean().optional().default(true),
  mgmtInterface: z.string().optional().default(""),
  dhcpInclude:   z.array(z.string()).max(10_000).optional().default([]),
  dhcpExclude:   z.array(z.string()).max(10_000).optional().default([]),
  inventoryExcludeInterfaces: z.array(z.string()).max(10_000).optional().default([]),
  inventoryIncludeInterfaces: z.array(z.string()).max(10_000).optional().default([]),
  monitorCredentialId: z.string().guid().nullable().optional(),
  sshCredentialId:    z.string().guid().nullable().optional(),
  fortigateMonitor:   FortiGateClassMonitorSchema,
  fortiswitchMonitor: FortinetClassMonitorSchema,
  fortiapMonitor:     FortinetClassMonitorSchema,
  // Push manual reservations to the gate at create time — see
  // FortiManagerConfigSchema.pushReservations for shape + semantics. Transport
  // is always direct REST here (there is no FMG proxy to choose). Default off.
  //
  // These two were absent until 2026-08-31 while the shared Add/Edit modal
  // rendered the DHCP Push and Quarantine Push tabs for this type all along
  // (`_integrationTabs` gates them on `isFmg || isFgt`). z.object STRIPS
  // unknown keys, so ticking either box in the ADD flow silently dropped it:
  // the integration saved clean, the tab came back unticked, and
  // `quarantineAsset` skipped every sighting from it — surfacing as
  // "0/N FortiGate(s) accepted the push" rather than as a missing setting.
  // Only the Edit flow persisted them, and only by accident: the PUT validates
  // config as z.record(z.unknown()) and merges. Anything the UI offers on a
  // type has to exist in that type's create schema.
  pushReservations: z.boolean().optional().default(false),
  // Push asset quarantine entries to the gate — see
  // FortiManagerConfigSchema.pushQuarantine for shape + semantics. Default off.
  pushQuarantine: z.boolean().optional().default(false),
  // Pull SD-WAN Performance SLA health-check metrics + service-rule member
  // selection on their own cadence. See FortiManagerConfigSchema.pullSdwan /
  // sdwanIntervalSeconds for shape + semantics. FortiOS-only; default off.
  pullSdwan: z.boolean().optional().default(false),
  sdwanIntervalSeconds: z.number().int().min(60).max(86400).optional(),
  // ARP presence sweep — see FortiManagerConfigSchema.arpPresenceSweep for
  // shape + semantics. Default off.
  arpPresenceSweep: z.boolean().optional().default(false),
  // Auto-reserve discovered Fortinet infrastructure — see
  // FortiManagerConfigSchema.autoReserveFortinetInfra for shape + semantics.
  // Requires pushReservations. Default off.
  autoReserveFortinetInfra: z.boolean().optional().default(false),
  // Adopt the discovered device's MAC onto a placeholder-MAC reservation — see
  // FortiManagerConfigSchema.adoptDiscoveredMac for shape + semantics.
  // Requires pushReservations. Default off.
  adoptDiscoveredMac: z.boolean().optional().default(false),
  // Description sync (Polaris-primary) — see FortiManagerConfigSchema
  // .syncDescriptions for shape + semantics (incl. the three per-class
  // toggles and their legacy fallback). Default off.
  syncDescriptions: z.boolean().optional().default(false),
  syncFortigateDescriptions: z.boolean().optional(),
  syncSwitchDescriptions: z.boolean().optional(),
  syncApDescriptions: z.boolean().optional(),
  // Interface name to read for a managed FortiSwitch's management-access
  // (allowaccess) during the Phase 13.6 read. Defaults to "internal" when
  // unset. See FortiManagerConfigSchema.switchManagementInterface.
  switchManagementInterface: z.string().trim().optional(),
  // Exclude FortiLink-enabled interfaces from LLDP collection. See
  // FortiManagerConfigSchema.excludeFortilinkLldp for shape + semantics.
  // FortiOS-only; default off.
  excludeFortilinkLldp: z.boolean().optional().default(false),
  // Allow reboots with this integration's API token — see
  // FortiManagerConfigSchema.allowReboot (business rule 115). Default off.
  allowReboot: z.boolean().optional().default(false),
  // Allow PoE resets — see FortiManagerConfigSchema.allowPoeReset (business
  // rule 225). Default off.
  allowPoeReset: z.boolean().optional().default(false),
  // Per-integration verbose debug logging — see FortiManagerConfigSchema for
  // shape + semantics. Default false.
  verboseLogging: z.boolean().optional().default(false),
}).superRefine(refineConfigHost);

// Per-class monitor block for AD / Entra / Windows Server integrations.
// Mirrors the FMG/FortiGate class blocks but with the workstation/server
// shape — no `enabled` toggle (those integrations always discover),
// no per-class snmpCredentialId / sshCredentialId at the block level
// (per-stream credentials inside `streams` cover those), and no FortiGate-
// specific pullSnmpLocation / pushGeocodedCoords.
//
// `autoMonitorInterfaces` / `autoMonitorStorage`: post-discovery the matching
// interfaces / storage mounts are unioned into Asset.monitoredInterfaces /
// Asset.monitoredStorage (strictly additive, runs every discovery). These
// devices only produce interface/storage samples once the Polaris Agent is
// deployed and reporting, so the pins land on the discovery cycle after the
// agent first checks in — self-healing by design.
//
// `agentDeploy`: opt-in (default off). When enabled, discovery pushes the
// Polaris Agent to newly-discovered, agent-less devices of this class using
// the chosen SSH and/or WinRM credential (platform inferred from the device
// OS). Bounded concurrency + a per-run kickoff ceiling pace the rollout. See
// src/services/agentAutoDeployService.ts.
const AgentDeploySchema = z.object({
  enabled:           z.boolean().optional().default(false),
  sshCredentialId:   z.string().guid().nullable().optional(),
  winrmCredentialId: z.string().guid().nullable().optional(),
  maxConcurrent:     z.number().int().min(1).max(20).optional().default(4),
}).strict().nullable().optional().default(null);

const WorkstationServerClassMonitorSchema = z.object({
  enabled:               z.boolean().optional().default(true),
  addAsMonitored:        z.boolean().optional().default(false),
  autoMonitorInterfaces: AutoMonitorInterfacesSchema,
  autoMonitorStorage:    AutoMonitorStorageSchema,
  agentDeploy:           AgentDeploySchema,
  streams:               ClassStreamsSchema.optional(),
}).optional().prefault({ enabled: true, addAsMonitored: false, autoMonitorInterfaces: null, autoMonitorStorage: null, agentDeploy: null });

// Re-scan F81: WinRM over HTTP sends the account password as Basic auth in
// clear text, so a NEW integration defaults to HTTPS on 5986. An existing one
// stored with useSsl:false keeps working and is named on the capacity card.
const WindowsServerConfigSchema = z.object({
  host:      z.string().optional().default(""),
  port:      z.number().int().min(1).max(65535).optional().default(5986),
  username:  z.string().optional().default(""),
  password:  z.string().optional().default(""),
  useSsl:    z.boolean().optional().default(true),
  domain:    z.string().optional().default(""),
  dhcpInclude: z.array(z.string()).max(10_000).optional().default([]),
  dhcpExclude: z.array(z.string()).max(10_000).optional().default([]),
  // Per-class per-stream config for assets this integration discovers.
  workstationMonitor: WorkstationServerClassMonitorSchema,
  serverMonitor:      WorkstationServerClassMonitorSchema,
  // Per-integration verbose debug logging.
  verboseLogging: z.boolean().optional().default(false),
}).superRefine(refineConfigHost);

/**
 * The GAL sync's exclusion filter. Shared verbatim by the Entra and AD config
 * schemas — the two directories differ in what they can ANSWER, not in what an
 * operator wants to exclude, so one shape keeps the Directory tab identical
 * between them.
 *
 * Defaults live in normalizeDirectorySyncFilter, not here: the service is
 * reached by the discovery pass reading a stored config that may predate any
 * given field, so it cannot rely on route validation having filled them in.
 */
const DirectorySyncFilterSchema = z.object({
  excludeDisabled:        z.boolean().optional(),
  excludeSharedMailboxes: z.boolean().optional(),
  includeGroups:          z.boolean().optional(),
  includeOrgContacts:     z.boolean().optional(),
  ouInclude:     z.array(z.string().max(512)).max(100).optional(),
  ouExclude:     z.array(z.string().max(512)).max(100).optional(),
  groupExclude:  z.array(z.string().max(512)).max(50).optional(),
  domainInclude: z.array(z.string().max(253)).max(50).optional(),
  domainExclude: z.array(z.string().max(253)).max(50).optional(),
  nameExclude:   z.array(z.string().max(200)).max(100).optional(),
  maxEntries:    z.number().int().min(1).max(50_000).optional(),
}).optional().default({});

const EntraIdConfigSchema = z.object({
  tenantId:      z.string().optional().default(""),
  clientId:      z.string().optional().default(""),
  clientSecret:  z.string().optional().default(""),
  enableIntune:  z.boolean().optional().default(false),
  // Read each Intune device's detected apps into its Software tab. Needs
  // enableIntune; no extra Graph permission.
  pullSoftware:  z.boolean().optional().default(false),
  deviceInclude: z.array(z.string()).max(10_000).optional().default([]),
  deviceExclude: z.array(z.string()).max(10_000).optional().default([]),
  // The modal has posted this since the integration shipped and
  // entraIdService reads it, but it was never declared here — so z.object's
  // strip dropped it on every save and the checkbox did nothing (disabled
  // devices always synced as `decommissioned`). Declared now; the AD schema
  // has always had it.
  includeDisabled: z.boolean().optional().default(true),
  // Business rule 70, default OFF: decommission assets this integration
  // manages once their device leaves the tenant or is disabled in it.
  decommissionMissing: z.boolean().optional().default(false),
  // Post-sync network-presence verification (agent/probe signals + ICMP
  // fallback) — keeps Asset.lastSeen honest now that directory timestamps
  // no longer write it. Default ON (read-only against the targets); see
  // src/services/presenceVerificationService.ts.
  verifyPresence: z.boolean().optional().default(true),
  // Address-book GAL search (live typeahead; nothing is persisted). Default
  // OFF because it needs directory-read permissions this integration has never
  // required — without them every keystroke would 403. See
  // src/services/directorySearchService.ts.
  enableDirectorySearch: z.boolean().optional().default(false),
  // Address-book GAL SYNC (scheduled; stores the roster). Deliberately a
  // SEPARATE toggle from the search above: they need the same directory
  // grants, but they are not the same decision, because one reads and one
  // stores. Default OFF — switching it on puts employee names, addresses,
  // titles, departments and phone numbers in the database and in every
  // backup. See business rule 35 and src/services/directorySyncService.ts.
  enableDirectorySync: z.boolean().optional().default(false),
  directorySync: DirectorySyncFilterSchema,
  workstationMonitor: WorkstationServerClassMonitorSchema,
  serverMonitor:      WorkstationServerClassMonitorSchema,
  // Per-integration verbose debug logging.
  verboseLogging: z.boolean().optional().default(false),
  // Opt-in WRITE capability: lets Polaris publish the SSH onboarding scripts
  // to Intune as a Remediation (intunePublishService). Off by default because
  // it requires adding the Graph application permission
  // DeviceManagementScripts.ReadWrite.All to this app registration —
  // upgrading the credential from "reads device inventory" to "creates
  // device-management policy tenant-wide". Published policies are always left
  // UNASSIGNED; a human assigns them in Intune after reviewing the script.
  publishToIntune: z.boolean().optional().default(false),
});

// Reduced per-class block for classes that can't run the Polaris Agent and
// report no interfaces or mounts: no agent deploy, no interface/storage
// auto-monitor (those pins are agent-fed) — addAsMonitored + streams only.
// Streams still resolve per the monitor-settings hierarchy.
//
// Used by vCenter's ESXi-host class (datastore capacity renders from the
// current-state VcenterDatastore table, not the storage stream) and by Azure
// Arc's connected-Kubernetes-cluster class. Declared here, above both config
// schemas that reference it.
const VcenterHostClassMonitorSchema = z.object({
  enabled:        z.boolean().optional().default(true),
  addAsMonitored: z.boolean().optional().default(false),
  streams:        ClassStreamsSchema.optional(),
}).optional().prefault({ enabled: true, addAsMonitored: false });

// Azure Arc. Like Entra it has no host/port/verifySsl (the endpoint is fixed
// to management.azure.com) and therefore no .superRefine(refineConfigHost) —
// which is also why triggerDiscovery needs Arc in its hostless branch.
// Deliberately reuses workstationMonitor / serverMonitor verbatim so every
// downstream registry that keys on the BLOCK NAME (monitorOverrideService's
// raw SQL, classToBlockKey, the auto-monitor class maps) works unchanged.
const AzureArcConfigSchema = z.object({
  tenantId:     z.string().optional().default(""),
  clientId:     z.string().optional().default(""),
  clientSecret: z.string().optional().default(""),
  // Resource Graph = one query across every readable subscription. Falls back
  // to a per-subscription list automatically when ARG is unavailable.
  useResourceGraph: z.boolean().optional().default(true),
  // Explicit subscription ids; empty = every subscription the app can see.
  subscriptionInclude: z.array(z.string()).max(10_000).optional().default([]),
  // Wildcard filters. Resource group and tags are two INDEPENDENT axes, so
  // they get their own fields (and their own DOM ids in the modal) rather
  // than sharing the single deviceInclude/deviceExclude pair.
  resourceGroupInclude: z.array(z.string()).max(10_000).optional().default([]),
  resourceGroupExclude: z.array(z.string()).max(10_000).optional().default([]),
  deviceInclude: z.array(z.string()).max(10_000).optional().default([]),
  deviceExclude: z.array(z.string()).max(10_000).optional().default([]),
  // "key=value" / "key=*" lines matched against the Azure resource tags.
  tagInclude: z.array(z.string()).max(10_000).optional().default([]),
  tagExclude: z.array(z.string()).max(10_000).optional().default([]),
  // Opt-in WRITE capability: lets Polaris dispatch the SSH onboarding script
  // to Arc machines via Run Command (arcPublishService). Off by default —
  // discovery needs only the Reader role, while this needs one carrying
  // Microsoft.HybridCompute/machines/runCommands/write, assigned at a
  // subscription or resource-group scope. That is an Azure RBAC ROLE
  // ASSIGNMENT, not a Graph API permission like the Intune side. Unlike an
  // Intune Remediation there is no unassigned state: a run command EXECUTES
  // on creation, so the review gate is the operator's target selection.
  allowRunCommand: z.boolean().optional().default(false),
  // A Disconnected agent is a reachability statement, not a lifecycle one —
  // those machines are still assets by default.
  includeDisconnected: z.boolean().optional().default(true),
  // ONE EXTRA GET PER MACHINE — opt-in, concurrency-capped, deadline-bounded.
  fetchNetworkProfile: z.boolean().optional().default(false),
  // Phase 2/3 enrichment. Each is ONE additional Resource Graph query for the
  // whole tenant (not per machine) and NEITHER creates assets — both fold into
  // the owning machine's observed blob. Default off so an existing integration
  // keeps its current blob shape until an operator opts in.
  enableVmInstances: z.boolean().optional().default(false),
  enableSqlServer: z.boolean().optional().default(false),
  // Phase 4. Unlike the two above, connected clusters DO become assets
  // (assetType "kubernetes_cluster"), so this one changes the fleet.
  enableKubernetes: z.boolean().optional().default(false),
  // Mirror Azure resource tags onto Asset.tags as `azure:<key>=<value>`. Off by
  // default — a per-resource-unique tag (CreatedDate) would mint one registry
  // row per machine. azureTagKeys narrows by key wildcard; empty = every key.
  importAzureTags: z.boolean().optional().default(false),
  azureTagKeys: z.array(z.string()).max(10_000).optional().default([]),
  // Rule 70(a)'s opt-in: off, a machine that leaves Azure Arc keeps its asset
  // AND its source row.
  decommissionMissing: z.boolean().optional().default(false),
  // Installed software from Change Tracking & Inventory, read from these Log
  // Analytics workspaces (needs Log Analytics Reader on each).
  pullSoftware: z.boolean().optional().default(false),
  logAnalyticsWorkspaceIds: z.array(z.string().trim().guid("Each Log Analytics workspace ID is a GUID")).max(20).optional().default([]),
  // Post-sync network-presence verification — see EntraIdConfigSchema note.
  verifyPresence: z.boolean().optional().default(true),
  workstationMonitor: WorkstationServerClassMonitorSchema,
  serverMonitor:      WorkstationServerClassMonitorSchema,
  // Reduced block for connected Kubernetes clusters: a cluster runs no Polaris
  // Agent and reports no interfaces or mounts, so it takes the same shape as
  // vCenter's ESXi-host block — addAsMonitored + streams only.
  k8sMonitor:         VcenterHostClassMonitorSchema,
  // Per-integration verbose debug logging.
  verboseLogging: z.boolean().optional().default(false),
});

const ActiveDirectoryConfigSchema = z.object({
  host:            z.string().optional().default(""),
  port:            z.number().int().min(1).max(65535).optional().default(636),
  useLdaps:        z.boolean().optional().default(true),
  // Default verify-ON for NEW integrations (2026-06-03 review, M1). Existing
  // rows keep their stored value; read path is `!!config.verifyTls`.
  verifyTls:       z.boolean().optional().default(true),
  bindDn:          z.string().optional().default(""),
  bindPassword:    z.string().optional().default(""),
  baseDn:          z.string().optional().default(""),
  searchScope:     z.enum(["sub", "one"]).optional().default("sub"),
  ouInclude:       z.array(z.string()).max(10_000).optional().default([]),
  ouExclude:       z.array(z.string()).max(10_000).optional().default([]),
  includeDisabled: z.boolean().optional().default(true),
  // Business rule 70, default OFF: decommission assets this integration
  // manages once their computer object leaves the directory or is disabled.
  decommissionMissing: z.boolean().optional().default(false),
  // Post-sync network-presence verification — see EntraIdConfigSchema note.
  verifyPresence:  z.boolean().optional().default(true),
  // Address-book GAL search (live typeahead; nothing is persisted). Default
  // OFF because it needs directory-read permissions this integration has never
  // required — without them every keystroke would 403. See
  // src/services/directorySearchService.ts.
  enableDirectorySearch: z.boolean().optional().default(false),
  // Address-book GAL SYNC (scheduled; stores the roster). Deliberately a
  // SEPARATE toggle from the search above: they need the same directory
  // grants, but they are not the same decision, because one reads and one
  // stores. Default OFF — switching it on puts employee names, addresses,
  // titles, departments and phone numbers in the database and in every
  // backup. See business rule 35 and src/services/directorySyncService.ts.
  enableDirectorySync: z.boolean().optional().default(false),
  directorySync: DirectorySyncFilterSchema,
  workstationMonitor: WorkstationServerClassMonitorSchema,
  serverMonitor:      WorkstationServerClassMonitorSchema,
  // Per-integration verbose debug logging.
  verboseLogging: z.boolean().optional().default(false),
}).superRefine(refineConfigHost);

const VcenterConfigSchema = z.object({
  host:      z.string().optional().default(""),
  port:      z.number().int().min(1).max(65535).optional().default(443),
  // Default verify-ON for NEW integrations (same posture as FortiGate/AD).
  verifyTls: z.boolean().optional().default(true),
  username:  z.string().optional().default(""),
  password:  z.string().optional().default(""),
  // Wildcard filters matched against the VM name (e.g. "prod-*"). Include
  // wins when both are set (AD OU-filter semantics).
  vmInclude: z.array(z.string()).max(10_000).optional().default([]),
  vmExclude: z.array(z.string()).max(10_000).optional().default([]),
  // Post-sync network-presence verification — see EntraIdConfigSchema note.
  verifyPresence: z.boolean().optional().default(true),
  // Per-class per-stream config: VMs get the full workstation/server-style
  // block (they're guest OSes — agent deploy + auto-monitor apply); ESXi
  // hosts get the reduced block above.
  vmMonitor:   WorkstationServerClassMonitorSchema,
  hostMonitor: VcenterHostClassMonitorSchema,
  // Per-integration verbose debug logging.
  verboseLogging: z.boolean().optional().default(false),
}).superRefine(refineConfigHost);

// Unraid / TrueNAS SCALE. One schema for both: they own the same three asset
// classes and differ only in transport, which their services hide. All three
// class blocks are the REDUCED shape (addAsMonitored + streams) — Polaris
// cannot install its agent on the host or a container, and VM agent deploy
// would need a guest credential these integrations never hold. The host block
// defaults addAsMonitored ON: the host is the parent every workload's
// suppression hangs off, so it is always watched unless an operator says not.
const WorkloadHostClassMonitorSchema = z.object({
  enabled:        z.boolean().optional().default(true),
  addAsMonitored: z.boolean().optional().default(true),
  streams:        ClassStreamsSchema.optional(),
}).optional().prefault({ enabled: true, addAsMonitored: true });

const WorkloadConfigSchema = z.object({
  host:      z.string().optional().default(""),
  port:      z.number().int().min(1).max(65535).optional(),
  // HTTPS / WSS by default. Plain HTTP exists for a lab box or a TLS-
  // terminating proxy in front; TrueNAS revokes an API key used without TLS.
  useTls:    z.boolean().optional().default(true),
  verifyTls: z.boolean().optional().default(true),
  // The platform's API key, stored under the sealed `apiToken` key
  // (utils/configSecretFields.ts) — never `apiKey`, which is not sealed.
  apiToken:  z.string().optional().default(""),
  // Wildcard name filters (include wins), per class.
  vmInclude:        z.array(z.string()).max(10_000).optional().default([]),
  vmExclude:        z.array(z.string()).max(10_000).optional().default([]),
  containerInclude: z.array(z.string()).max(10_000).optional().default([]),
  containerExclude: z.array(z.string()).max(10_000).optional().default([]),
  // Unraid only: how long a snapshot listens to dockerContainerStats.
  statsWindowMs: z.number().int().min(1000).max(15000).optional(),
  hostMonitor:      WorkloadHostClassMonitorSchema,
  vmMonitor:        VcenterHostClassMonitorSchema,
  containerMonitor: VcenterHostClassMonitorSchema,
  verboseLogging: z.boolean().optional().default(false),
}).superRefine(refineConfigHost);

// Proxmox VE. The workload classes and blocks above, with Proxmox's own
// transport: an API token (`user@realm!name` + secret) instead of an API key,
// and a list of node addresses — any node answers for the cluster, so the
// extra ones are tried in order when the first does not answer. Every address
// gets the same SSRF guard as `host`.
const PROXMOX_TOKEN_ID_RE = /^[^\s@!]+@[^\s@!]+![A-Za-z][A-Za-z0-9._-]*$/;

const ProxmoxConfigSchema = z.object({
  host:          z.string().optional().default(""),
  fallbackHosts: z.array(z.string().trim().min(1)).max(32).optional().default([]),
  port:          z.number().int().min(1).max(65535).optional().default(8006),
  verifyTls:     z.boolean().optional().default(true),
  apiTokenId:    z.string().trim().optional().default("")
    .refine((v) => v === "" || PROXMOX_TOKEN_ID_RE.test(v), "Token ID must look like user@realm!tokenname (e.g. polaris@pve!monitor)"),
  // The token's secret, stored under the sealed `apiToken` key.
  apiToken:      z.string().optional().default(""),
  vmInclude:        z.array(z.string()).max(10_000).optional().default([]),
  vmExclude:        z.array(z.string()).max(10_000).optional().default([]),
  containerInclude: z.array(z.string()).max(10_000).optional().default([]),
  containerExclude: z.array(z.string()).max(10_000).optional().default([]),
  hostMonitor:      WorkloadHostClassMonitorSchema,
  vmMonitor:        VcenterHostClassMonitorSchema,
  containerMonitor: VcenterHostClassMonitorSchema,
  verboseLogging: z.boolean().optional().default(false),
}).superRefine((cfg, ctx) => {
  refineConfigHost(cfg, ctx);
  cfg.fallbackHosts.forEach((h, i) => {
    if (isBlockedOutboundHost(h)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fallbackHosts", i],
        message: `Host "${h}" is in a blocked range (loopback / link-local / metadata / multicast) and cannot be used as an integration target.`,
      });
    }
  });
});

// Cohesity (DataProtect / DataPlatform). A storage platform: hosts only — the
// cluster and each of its nodes — typed `storage` and watched through the
// hostMonitor block. Two ways in: an API key (the `apiKey` header; the key is
// stored under the sealed `apiToken`) or a local / AD account exchanged for a
// 24-hour access token (`password` is sealed). A Viewer role is enough.
const CohesityConfigSchema = z.object({
  host:       z.string().optional().default(""),
  port:       z.number().int().min(1).max(65535).optional().default(443),
  verifyTls:  z.boolean().optional().default(true),
  authMethod: z.enum(["apiKey", "password"]).optional().default("apiKey"),
  apiToken:   z.string().optional().default(""),
  username:   z.string().trim().max(256).optional().default(""),
  password:   z.string().optional().default(""),
  // Blank = LOCAL; an AD domain name for a directory account.
  domain:     z.string().trim().max(256).optional().default(""),
  hostMonitor: WorkloadHostClassMonitorSchema,
  verboseLogging: z.boolean().optional().default(false),
}).superRefine(refineConfigHost);

// Pure Storage (FlashArray / FlashBlade). Two transports, chosen per
// integration: "direct" logs into ONE array's REST API with an API token
// (sealed `apiToken`); "pure1" reads EVERY array in the organization through
// the Pure1 cloud API with an application ID (`clientId`) and its RSA private
// key (sealed `clientSecret`, passphrase in sealed `password`). Pure1's host is
// fixed; the array name filters apply to it only.
const PureConfigSchema = z.object({
  transport:    z.enum(["direct", "pure1"]).optional().default("direct"),
  host:         z.string().optional().default(""),
  port:         z.number().int().min(1).max(65535).optional().default(443),
  verifyTls:    z.boolean().optional().default(true),
  apiToken:     z.string().optional().default(""),
  clientId:     z.string().trim().max(256).optional().default(""),
  clientSecret: z.string().optional().default(""),
  password:     z.string().optional().default(""),
  arrayInclude: z.array(z.string()).max(10_000).optional().default([]),
  arrayExclude: z.array(z.string()).max(10_000).optional().default([]),
  hostMonitor:  WorkloadHostClassMonitorSchema,
  verboseLogging: z.boolean().optional().default(false),
}).superRefine(refineConfigHost).transform((cfg) =>
  cfg.transport === "pure1" ? { ...cfg, host: pure.PURE1_HOST, port: 443, verifyTls: true } : cfg);

// AI Assistant (model server) for the AI assistant (business rule 95). OpenAI-compatible
// chat completions — Ollama, LM Studio, vLLM, llama.cpp, LocalAI, Open WebUI.
// No discovery, no monitoring, no assets: it is read by the assistant routes
// only. The host guard is the llm variant (rule 95(g)): `allowLoopback` lifts
// the block for loopback ONLY, because a local model so often listens on the
// Polaris host itself. roleId / roleName / tokenId are stamped by the server
// at create time and are not accepted from the client.
//
// provider "azure" (rule 95(j)) is Azure AI Foundry: `host` may arrive as the
// pasted endpoint URL, which normalizeLlmProviderInput splits into host /
// port / useHttps / basePath BEFORE the shape check (so the host guard sees
// a hostname); `model` is the deployment name; the key rides `apiToken` and
// the service principal's secret `clientSecret` — both sealed at rest and
// masked on read like every other integration secret.
function normalizeLlmProviderInput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const cfg = { ...(raw as Record<string, unknown>) };
  if (cfg.provider !== "azure" || typeof cfg.host !== "string") return cfg;
  if (cfg.host.includes("://") || cfg.host.includes("/")) {
    const parsed = llm.parseAzureEndpoint(cfg.host);
    if (parsed) Object.assign(cfg, parsed);
  } else {
    // A bare hostname: Azure is HTTPS on 443 unless the stored row says otherwise.
    if (cfg.port === undefined) cfg.port = 443;
    if (cfg.useHttps === undefined) cfg.useHttps = true;
    if (cfg.basePath === undefined) cfg.basePath = "";
  }
  return cfg;
}

/**
 * An llm config as the stored row spells it: an Azure form may send a pasted
 * endpoint URL in `host`, which the schema splits into host / port / basePath.
 * Rule 111 compares destinations in that split form, or every pasted endpoint
 * would read as a moved host.
 */
function llmComparable(raw: unknown): Record<string, unknown> {
  const out = normalizeLlmProviderInput(raw);
  return out && typeof out === "object" ? (out as Record<string, unknown>) : {};
}

const LlmConfigSchema = z.preprocess(normalizeLlmProviderInput, z.object({
  provider:  z.enum(["openai", "azure"]).optional().default("openai"),
  host:      z.string().trim().min(1, "Host is required"),
  port:      z.number().int().min(1).max(65535).optional().default(11434),
  useHttps:  z.boolean().optional().default(false),
  verifySsl: z.boolean().optional().default(true),
  basePath:  z.string().trim().max(100).optional().default("/v1"),
  apiToken:  z.string().max(2048).optional().default(""),
  // What the chat window calls the assistant ("Ask Polaris", "NOC Bot"…);
  // blank = "Assistant". Also told to the model as its name.
  displayName: z.string().trim().max(40).optional().default(""),
  // Blank = the server's default pick at chat time (llmService.pickDefaultModel:
  // the first tool-calling model, else the first chat model).
  model:     z.string().trim().max(200).optional().default(""),
  temperature:      z.number().min(0).max(2).optional().default(0.2),
  maxToolRounds:    z.number().int().min(1).max(12).optional().default(llm.LLM_DEFAULTS.maxToolRounds),
  requestTimeoutMs: z.number().int().min(5_000).max(600_000).optional().default(120_000),
  maxRowsPerTool:   z.number().int().min(10).max(1000).optional().default(200),
  contextMessages:  z.number().int().min(2).max(100).optional().default(20),
  // The model server's context window in tokens — what each turn is budgeted
  // against (assistantChatService.contextBudget). Ollama's default is 4096
  // unless OLLAMA_CONTEXT_LENGTH raises it. Blank = the provider's default
  // (llmService.effectiveContextWindow), never a flat 8192 for a hosted model.
  contextWindow:    z.number().int().min(2048).max(1_000_000).optional(),
  // Minutes a conversation may sit idle before the chat window sets it aside
  // and starts fresh (/resume brings it back); 0 = never. Read by the desktop
  // widget and the phone's Chat tab via GET /assistant/status.
  idleResetMinutes: z.number().int().min(0).max(1440).optional().default(30),
  systemPromptExtra: z.string().max(4000).optional().default(""),
  allowLoopback:    z.boolean().optional().default(false),
  verboseLogging:   z.boolean().optional().default(false),
  // Azure AI Foundry only (provider "azure"); ignored for an OpenAI-compatible server.
  // "anthropic" = a Claude deployment on the Messages API, through the official Foundry SDK.
  azureApiShape:    z.enum(["v1", "deployments", "anthropic"]).optional().default("v1"),
  azureApiVersion:  z.string().trim().max(40).optional().default(llm.AZURE_DEFAULTS.apiVersion),
  azureAuth:        z.enum(["apiKey", "entra"]).optional().default("apiKey"),
  tenantId:         z.string().trim().max(100).optional().default(""),
  clientId:         z.string().trim().max(100).optional().default(""),
  clientSecret:     z.string().max(2048).optional().default(""),
  // Blank = the API shape's own audience (llmService.azureScope).
  azureScope:       z.string().trim().max(300).optional().default(""),
  omitTemperature:  z.boolean().optional().default(false),
  // Rule 95(l): may the chat window send pasted screenshots? No default —
  // unset means llmService.acceptsImages's per-provider answer.
  acceptsImages:    z.boolean().optional(),
}).superRefine((cfg, ctx) => {
  if (cfg.host && isBlockedLlmHost(cfg.host, cfg.allowLoopback)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["host"],
      message: isLoopbackHost(cfg.host)
        ? `Host "${cfg.host.trim()}" is a loopback address. Tick "Allow loopback" if the LLM server runs on the Polaris host itself.`
        : `Host "${cfg.host.trim()}" is in a blocked range (link-local / metadata / multicast) and cannot be used as an LLM server.`,
    });
  }
  if (cfg.provider !== "azure") return;
  const need = (ok: boolean, path: string, message: string) => {
    if (!ok) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  };
  need(!!cfg.model, "model", "Deployment name is required for Azure AI Foundry");
  if (cfg.azureAuth === "entra") {
    need(!!cfg.tenantId, "tenantId", "Tenant ID is required for Entra ID authentication");
    need(!!cfg.clientId, "clientId", "Client ID is required for Entra ID authentication");
    need(!!cfg.clientSecret, "clientSecret", "Client secret is required for Entra ID authentication");
    need(!cfg.azureScope || /^https:\/\/\S+$/.test(cfg.azureScope), "azureScope", "Token scope must be blank (the default) or an https:// URI, e.g. https://cognitiveservices.azure.com/.default");
  } else {
    need(!!cfg.apiToken, "apiToken", "API key is required for Azure AI Foundry key authentication");
  }
  if (cfg.azureApiShape === "deployments") {
    need(llm.AZURE_API_VERSION_RE.test(cfg.azureApiVersion), "azureApiVersion", "API version must look like 2024-10-21 (or 2025-04-01-preview)");
  }
}));

// Generic API ("build your own") — business rule 100. An operator-described
// REST feed mapped record by record onto assets through JSON paths
// (services/genericApiService.ts). Inventory only: no monitoring blocks, no
// push. Secrets live ONLY under the sealed keys apiToken / password /
// clientSecret; custom headers are stored as typed and the form says so.
const GenericApiHeaderSchema = z.object({
  // RFC 7230 token characters — anything else would be refused by Node, or
  // worse, be a header injection.
  name:  z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "Header names may only use letters, digits and !#$%&'*+.^_`|~-"),
  value: z.string().max(2000).refine((v) => !/[\r\n]/.test(v), "Header values may not contain line breaks"),
});

const GenericApiPathSchema = z.string().trim().max(512).optional();

// One optional path per mappable asset field (GENERIC_API_FIELDS), so a field
// added to the service is accepted here without a second list to keep in step.
const GenericApiFieldMapSchema = z.object(
  Object.fromEntries(genericApi.GENERIC_API_FIELDS.map((f) => [f, GenericApiPathSchema])) as
    Record<genericApi.GenericApiField, typeof GenericApiPathSchema>,
);

const GenericApiWidgetSchema = z.object({
  name:      z.string().trim().min(1, "A widget needs a name").max(64),
  type:      z.enum(["gauge", "line", "state"]),
  path:      z.string().trim().min(1, "A widget needs a path").max(512),
  unit:      z.string().trim().max(16).optional(),
  min:       z.number().finite().optional(),
  max:       z.number().finite().optional(),
  warningAt: z.number().finite().optional(),
  // The critical level (business rule 181), on the same side as warningAt.
  criticalAt: z.number().finite().optional(),
  // Which side of warningAt is the warning; absent = "above".
  warningWhen: z.enum(["above", "below"]).optional(),
  stateMap:  z.record(z.string(), z.unknown()).optional(),
}).superRefine((w, ctx) => {
  // Critical beyond warning on the problem side (business rule 181).
  const problem = widgetLevelsProblem(widgetLevelsOf(w));
  if (problem) ctx.addIssue({ code: "custom", message: `Widget "${w.name}": ${problem}`, path: ["criticalAt"] });
});

const GenericApiMonitorQuerySchema = z.object({
  name:        z.string().trim().max(100).optional().default(""),
  stream:      z.enum(genericApi.GENERIC_API_MONITOR_STREAMS),
  scope:       z.enum(["fleet", "asset"]).optional().default("fleet"),
  path:        z.string().trim().min(1, "A monitor query needs a path").max(2000)
    .refine((p) => genericApi.isSafeRequestPath(p), "A monitor query path must start with a single \"/\" (it may not name another host)"),
  method:      z.enum(["GET", "POST"]).optional().default("GET"),
  body:        z.string().max(20_000).optional().default(""),
  recordsPath: z.string().trim().max(512).optional().default(""),
  matchPath:   z.string().trim().max(512).optional().default(""),
  paginate:    z.boolean().optional().default(false),
  itemsPath:   z.string().trim().max(512).optional().default(""),
  map:         z.record(z.string(), z.string().trim().max(512)).optional().default({}),
  upValues:    z.array(z.string().trim().min(1).max(64)).max(20).optional().default([]),
  byteUnit:    z.enum(["B", "KB", "MB", "GB", "TB"]).optional().default("B"),
  widgets:     z.array(GenericApiWidgetSchema).max(200).optional().default([]),
  useByDefault: z.boolean().optional().default(true),
});

const GenericApiNetworkQuerySchema = z.object({
  name:        z.string().trim().max(100).optional().default(""),
  kind:        z.enum(genericApi.GENERIC_API_NETWORK_KINDS),
  path:        z.string().trim().min(1, "A network query needs a path").max(2000)
    .refine((p) => genericApi.isSafeRequestPath(p), "A network query path must start with a single \"/\" (it may not name another host)"),
  method:      z.enum(["GET", "POST"]).optional().default("GET"),
  body:        z.string().max(20_000).optional().default(""),
  recordsPath: z.string().trim().max(512).optional().default(""),
  paginate:    z.boolean().optional().default(false),
  map:         z.record(z.string(), z.string().trim().max(512)).optional().default({}),
});

const GenericApiConfigSchema = z.object({
  host:      z.string().trim().min(1, "Host is required").max(255)
    .refine((h) => !/[\/\s]/.test(h), "Host is a name or an address only — put the path in Request path"),
  port:      z.number().int().min(1).max(65535).optional(),
  useHttps:  z.boolean().optional().default(true),
  verifySsl: z.boolean().optional().default(true),
  path:      z.string().trim().max(2000).optional().default("/")
    .refine((p) => genericApi.isSafeRequestPath(p), "Request path must start with a single \"/\" (it may not name another host)"),
  method:    z.enum(["GET", "POST"]).optional().default("GET"),
  body:      z.string().max(20_000).optional().default(""),
  headers:   z.array(GenericApiHeaderSchema).max(20).optional().default([]),
  authType:  z.enum(["none", "bearer", "basic", "header", "query", "oauth2"]).optional().default("none"),
  apiToken:       z.string().max(4096).optional().default(""),
  authHeaderName: z.string().trim().max(100).optional().default("X-API-Key"),
  authQueryParam: z.string().trim().max(100).optional().default("api_key"),
  username:       z.string().max(256).optional().default(""),
  password:       z.string().max(1024).optional().default(""),
  tokenUrl:       z.string().trim().max(2000).optional().default(""),
  clientId:       z.string().max(512).optional().default(""),
  clientSecret:   z.string().max(4096).optional().default(""),
  scope:          z.string().max(1000).optional().default(""),
  pagination: z.object({
    mode:        z.enum(["none", "page", "offset", "cursor", "link"]).optional().default("none"),
    pageParam:   z.string().trim().max(100).optional().default(""),
    sizeParam:   z.string().trim().max(100).optional().default(""),
    pageSize:    z.number().int().min(1).max(10_000).optional().default(100),
    startPage:   z.number().int().min(0).max(1).optional().default(1),
    cursorPath:  GenericApiPathSchema,
    cursorParam: z.string().trim().max(100).optional().default(""),
    maxPages:    z.number().int().min(1).max(1000).optional().default(100),
  }).optional().prefault({ mode: "none" }),
  recordsPath: z.string().trim().max(512).optional().default(""),
  fieldMap: GenericApiFieldMapSchema.optional().default({}),
  // Per-record follow-up requests. Each path is a template whose {{…}}
  // placeholders are JSON paths into the main record; findInvalidPath (the
  // superRefine below) checks the template and every path.
  detailQueries: z.array(z.object({
    name:     z.string().trim().max(100).optional().default(""),
    path:     z.string().trim().min(1, "A detail query needs a path").max(2000)
      .refine((p) => genericApi.isSafeRequestPath(p), "A detail query path must start with a single \"/\" (it may not name another host)"),
    method:   z.enum(["GET", "POST"]).optional().default("GET"),
    body:     z.string().max(20_000).optional().default(""),
    fieldMap: GenericApiFieldMapSchema.optional().default({}),
  })).max(genericApi.GENERIC_API_LIMITS.maxDetailQueries, `At most ${genericApi.GENERIC_API_LIMITS.maxDetailQueries} detail queries`).optional().default([]),
  detailConcurrency: z.number().int().min(1).max(genericApi.GENERIC_API_LIMITS.maxDetailConcurrency).optional()
    .default(genericApi.GENERIC_API_LIMITS.defaultDetailConcurrency),
  // Requests that feed the monitor streams and custom widgets through the
  // `genericapi` polling method (rule 100(i)). Shapes here; what each stream
  // may map, the paths and the widget names are findInvalidMonitorQuery's.
  monitorQueries: z.array(GenericApiMonitorQuerySchema)
    .max(genericApi.GENERIC_API_MONITOR_LIMITS.maxQueries, `At most ${genericApi.GENERIC_API_MONITOR_LIMITS.maxQueries} monitor queries`)
    .optional().default([]),
  // The integration-tier monitor settings (written by PUT /monitor-settings/
  // integration/:id and by syncGenericApiMonitorDefaults). Carried through
  // unchanged — without it every save of the dialog would delete the tier.
  monitorSettings: z.record(z.string(), z.unknown()).optional(),
  // Address space read into IPAM (rule 100(j)). No `pushReservations` key, on
  // purpose: a feed never writes to a device, and releaseReservation reads
  // that key without checking the integration type.
  networkQueries: z.array(GenericApiNetworkQuerySchema)
    .max(genericApi.GENERIC_API_NETWORK_LIMITS.maxQueries, `At most ${genericApi.GENERIC_API_NETWORK_LIMITS.maxQueries} network queries`)
    .optional().default([]),
  deprecateMissingSubnets: z.boolean().optional().default(false),
  releaseMissingAddresses: z.boolean().optional().default(true),
  // Off: a network-only feed (an external IPAM) — no device sync, no identity
  // mapping required.
  readDevices: z.boolean().optional().default(true),
  identityField:       z.enum(["id", "serialNumber", "macAddress", "hostname"]).optional().default("id"),
  assetTypeDefault:    z.string().trim().max(32).optional().default("other"),
  assetTypeMap:        z.record(z.string(), z.string().trim().max(32))
    .refine((m) => Object.keys(m).length <= 100, "At most 100 type mappings").optional().default({}),
  manufacturerDefault: z.string().trim().max(100).optional().default(""),
  deviceInclude: z.array(z.string()).max(10_000).optional().default([]),
  deviceExclude: z.array(z.string()).max(10_000).optional().default([]),
  // Rule 70's opt-in: off, a record that leaves the feed keeps its asset AND
  // its source row.
  decommissionMissing: z.boolean().optional().default(false),
  // Post-sync network-presence verification — see EntraIdConfigSchema note.
  verifyPresence:   z.boolean().optional().default(true),
  maxRecords:       z.number().int().min(1).max(50_000).optional().default(10_000),
  requestTimeoutMs: z.number().int().min(1000).max(120_000).optional().default(30_000),
  verboseLogging:   z.boolean().optional().default(false),
}).superRefine((cfg, ctx) => {
  refineConfigHost(cfg, ctx);
  const badPath = genericApi.findInvalidPath(cfg as genericApi.GenericApiConfig);
  if (badPath) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["fieldMap"], message: badPath });
  const badMonitor = genericApi.findInvalidMonitorQuery(cfg as genericApi.GenericApiConfig);
  if (badMonitor) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["monitorQueries"], message: badMonitor });
  if (cfg.authType === "oauth2") {
    let tokenHost: string | null = null;
    try { tokenHost = new URL(cfg.tokenUrl).hostname; } catch { /* reported below */ }
    if (!tokenHost) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tokenUrl"], message: "OAuth needs a token URL (https://…)" });
    } else if (isBlockedOutboundHost(tokenHost)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tokenUrl"], message: `Token URL host "${tokenHost}" is in a blocked range (loopback / link-local / metadata / multicast)` });
    }
  }
  if (cfg.method === "POST" && cfg.body.trim()) {
    try { JSON.parse(cfg.body); } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body"], message: "Request body is not valid JSON" });
    }
  }
  if (cfg.readDevices !== false && !cfg.fieldMap[cfg.identityField]?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["fieldMap", cfg.identityField],
      message: `Map a path for the identity field (${cfg.identityField}) — it is what keeps one record on one asset`,
    });
  }
  if (cfg.readDevices === false && cfg.networkQueries.length === 0 && cfg.monitorQueries.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["readDevices"],
      message: "An integration that reads no devices needs at least one network query",
    });
  }
  const badNetwork = genericApi.findInvalidNetworkQuery(cfg as genericApi.GenericApiConfig);
  if (badNetwork) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["networkQueries"], message: badNetwork });
});

/** Rule 188(b): one type's line — any colour (ArcGIS's own), as #rrggbb. */
const ArcgisTypeStyleSchema = z.object({
  color: z.string().regex(arcgisLayers.TYPE_COLOR_RE),
  width: z.number().int().min(1).max(8),
  dash:  z.enum(arcgisLayers.LAYER_DASHES),
});

/** Rule 188: one ArcGIS feature layer Polaris reads. `layersProblem` checks the rest. */
const ArcgisLayerSchema = z.object({
  id:          z.string().uuid(),
  url:         z.string().trim().max(500),
  itemId:      z.string().trim().regex(/^[0-9a-f]{32}$/i).optional(),
  title:       z.string().trim().min(1).max(120),
  geometry:    z.enum(arcgisLayers.LAYER_GEOMETRIES),
  idField:     z.string().trim().max(64),
  labelField:  z.string().trim().max(64).optional(),
  popupFields: z.array(z.object({ name: z.string().trim().max(64), alias: z.string().trim().max(120) })).max(arcgisLayers.MAX_POPUP_FIELDS).optional().default([]),
  where:       z.string().trim().max(arcgisLayers.MAX_WHERE).optional(),
  style: z.object({
    color: z.enum(arcgisLayers.LAYER_COLORS),
    width: z.number().int().min(1).max(8),
    dash:  z.enum(arcgisLayers.LAYER_DASHES),
  }),
  // Rule 188(b): drawn by type. `typesProblem` checks values against `numeric`.
  types: z.object({
    field:   z.string().trim().max(64),
    numeric: z.boolean(),
    values: z.array(z.object({
      value: z.union([z.string().max(arcgisLayers.MAX_TYPE_VALUE), z.number()]),
      label: z.string().trim().max(120),
      on:    z.boolean(),
      style: ArcgisTypeStyleSchema,
    })).max(arcgisLayers.MAX_TYPES),
    other: z.object({ on: z.boolean(), style: ArcgisTypeStyleSchema }),
  }).optional(),
  // Rule 188(c): the area the layer covers, [w, s, e, n] degrees.
  extent: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90), z.number().min(-180).max(180), z.number().min(-90).max(90)]).optional(),
}).transform((l) => ({
  ...l,
  id: l.id.toLowerCase(),
  url: l.url.replace(/\/+$/, ""),
  labelField: l.labelField || undefined,
  where: l.where || undefined,
}));

/**
 * An ArcGIS portal sign-in (services/arcgisService.ts). `host` is derived from
 * the portal URL — never typed — so the generic host checks (the PUT SSRF
 * guard, the card) see the portal like any other integration's target.
 */
const ArcgisConfigSchema = z.object({
  portalUrl:    z.string().trim().max(500).optional().default(arcgis.ARCGIS_ONLINE_PORTAL),
  authMode:     z.enum(arcgis.ARCGIS_AUTH_MODES).optional().default("apiKey"),
  apiToken:     z.string().max(4096).optional().default(""),
  clientId:     z.string().trim().max(512).optional().default(""),
  clientSecret: z.string().max(4096).optional().default(""),
  username:     z.string().trim().max(256).optional().default(""),
  password:     z.string().max(1024).optional().default(""),
  verifySsl:    z.boolean().optional().default(true),
  verboseLogging: z.boolean().optional().default(false),
  // The satellite basemap (rule 183). Flat, so imageryUrl is a rule-111
  // destination key.
  basemapEnabled:     z.boolean().optional().default(false),
  basemapSource:      z.enum(arcgis.ARCGIS_BASEMAP_SOURCES).optional().default("world_imagery"),
  imageryUrl:         z.string().trim().max(500).optional().default(""),
  basemapAttribution: z.string().trim().max(200).optional().default(""),
  basemapMaxZoom:     z.number().int().min(1).max(22).optional().default(19),
  // The feature layers drawn on Topology views (rule 188), read only.
  // `layerHosts` is derived (never typed): the hosts outside the portal a
  // token goes to, a rule-111 destination key.
  layers: z.array(ArcgisLayerSchema).max(arcgisLayers.MAX_LAYERS).optional().default([]),
}).superRefine((cfg, ctx) => {
  const problem = arcgis.portalUrlProblem(cfg.portalUrl || arcgis.ARCGIS_ONLINE_PORTAL);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["portalUrl"], message: problem });
  const layersProblem = arcgisLayers.layersProblem(cfg.layers as arcgisLayers.ArcgisLayerConfig[]);
  if (layersProblem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["layers"], message: layersProblem });
  if (cfg.basemapSource === "service" && (cfg.basemapEnabled || cfg.imageryUrl)) {
    const imgProblem = arcgis.imageryUrlProblem(cfg.imageryUrl);
    if (imgProblem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["imageryUrl"], message: imgProblem });
    if (cfg.basemapEnabled && !cfg.basemapAttribution) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["basemapAttribution"], message: "Enter the credit the imagery service's terms require" });
    }
  }
  if (cfg.authMode === "appCredentials" && !cfg.clientId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["clientId"], message: "App credentials need a client ID" });
  }
  if (cfg.authMode === "userPassword" && !cfg.username) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["username"], message: "A named-user sign-in needs a username" });
  }
}).transform((cfg) => {
  const portalUrl = (cfg.portalUrl || arcgis.ARCGIS_ONLINE_PORTAL).replace(/\/+$/, "");
  const imageryUrl = cfg.imageryUrl.replace(/\/+$/, "");
  const layerHosts = arcgisLayers.layerHosts({ ...cfg, portalUrl, layers: cfg.layers as arcgisLayers.ArcgisLayerConfig[] });
  return { ...cfg, portalUrl, imageryUrl, layerHosts, host: new URL(portalUrl).hostname };
});

/**
 * Stamp the layer hosts a submitted ArcGIS config would send its token to, so
 * the rule-111 comparison sees a new host as a move. `base` fills keys the
 * request left out (an edit's stored config).
 */
function stampArcgisLayerHosts(sent: Record<string, unknown>, base: Record<string, unknown> = {}): void {
  if (sent.layers === undefined && sent.portalUrl === undefined) return;
  const merged = { ...base, ...sent } as arcgisLayers.ArcgisLayersConfig;
  try {
    sent.layerHosts = arcgisLayers.layerHosts({ ...merged, layers: Array.isArray(merged.layers) ? merged.layers : [] });
  } catch {
    // A malformed portal or layer URL: the schema refuses it below.
  }
}

/** Rule 183: only one ArcGIS integration supplies satellite imagery at a time. */
async function assertSingleArcgisBasemap(config: Record<string, unknown>, excludeId?: string): Promise<void> {
  if (config.basemapEnabled !== true) return;
  const owner = await arcgisBasemapOwner(excludeId);
  if (owner) {
    throw new AppError(409, `Only one ArcGIS integration can supply satellite imagery — "${owner.name}" already does. Turn its basemap off first.`);
  }
}

/** Server-stamped llm config keys a client may never set or overwrite. */
const LLM_SERVER_KEYS = ["roleId", "roleName", "tokenId", "toolCheck"] as const;

// An integration's name is shown in the Integrations list, in handlers and in audit
// Events. It may hold anything a person would type EXCEPT control characters
// (scan finding F176; business rule 109) — the page encodes it for its context, and
// this keeps a line break or separator out of the places that cannot.
const IntegrationNameSchema = z
  .string()
  .min(1, "Name is required")
  .refine(hasNoControlChars, "Name may not contain control characters");

const CreateIntegrationSchema = z.discriminatedUnion("type", [
  z.object({
    type:         z.literal("fortimanager"),
    name:         IntegrationNameSchema,
    config:       FortiManagerConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
  z.object({
    type:         z.literal("fortigate"),
    name:         IntegrationNameSchema,
    config:       FortiGateConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
  z.object({
    type:         z.literal("windowsserver"),
    name:         IntegrationNameSchema,
    config:       WindowsServerConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(4),
  }),
  z.object({
    type:         z.literal("entraid"),
    name:         IntegrationNameSchema,
    config:       EntraIdConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
  z.object({
    type:         z.literal("activedirectory"),
    name:         IntegrationNameSchema,
    config:       ActiveDirectoryConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
  z.object({
    type:         z.literal("vcenter"),
    name:         IntegrationNameSchema,
    config:       VcenterConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
  z.object({
    type:         z.literal("azurearc"),
    name:         IntegrationNameSchema,
    config:       AzureArcConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
  // Workloads come and go far faster than directory objects, so these
  // discover hourly by default (state between runs is the monitor's job).
  z.object({
    type:         z.literal("unraid"),
    name:         IntegrationNameSchema,
    config:       WorkloadConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(1),
  }),
  z.object({
    type:         z.literal("truenas"),
    name:         IntegrationNameSchema,
    config:       WorkloadConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(1),
  }),
  z.object({
    type:         z.literal("proxmox"),
    name:         IntegrationNameSchema,
    config:       ProxmoxConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(1),
  }),
  z.object({
    type:         z.literal("cohesity"),
    name:         IntegrationNameSchema,
    config:       CohesityConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(1),
  }),
  z.object({
    type:         z.literal("pure"),
    name:         IntegrationNameSchema,
    config:       PureConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(1),
  }),
  z.object({
    type:         z.literal("genericapi"),
    name:         IntegrationNameSchema,
    config:       GenericApiConfigSchema,
    enabled:      z.boolean().optional().default(true),
    autoDiscover: z.boolean().optional().default(true),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
  z.object({
    type:         z.literal("llm"),
    name:         IntegrationNameSchema,
    config:       LlmConfigSchema,
    enabled:      z.boolean().optional().default(true),
    // Nothing to discover — forced false at create regardless of input.
    autoDiscover: z.boolean().optional().default(false),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
  z.object({
    type:         z.literal("arcgis"),
    name:         IntegrationNameSchema,
    config:       ArcgisConfigSchema,
    enabled:      z.boolean().optional().default(true),
    // Nothing to discover — forced false at create regardless of input.
    autoDiscover: z.boolean().optional().default(false),
    pollInterval: z.number().int().min(1).max(24).optional().default(12),
  }),
]);

const UpdateIntegrationSchema = z.object({
  name:         z.string().min(1).optional(),
  config:       z.record(z.string(), z.unknown()).optional(),
  enabled:      z.boolean().optional(),
  autoDiscover: z.boolean().optional(),
  pollInterval: z.number().int().min(1).max(24).optional(),
});

// ─── Routes ──────────────────────────────────────────────────────────────────

// GET /api/v1/integrations
router.get("/", async (req, res, next) => {
  try {
    const limit = intQuery(req.query.limit, { fallback: 50, max: 200 })!;
    const offset = intQuery(req.query.offset, { fallback: 0 })!;
    const [integrations, total] = await Promise.all([
      prisma.integration.findMany({
        orderBy: { createdAt: "desc" },
        skip: offset,
        take: limit,
      }),
      prisma.integration.count(),
    ]);
    // Attach the rolling discovery-duration baseline so the card UI can show
    // operators what to size the poll interval against. Per-FortiGate sub-keys
    // are intentionally not surfaced here — the card is per-integration.
    const baselines = await getBaselines(integrations.map((i) => i.id));
    const safe = integrations.map((i) => {
      const bl = baselines.get(i.id) ?? null;
      return {
        ...stripSecret(i),
        discoveryBaseline: bl
          ? { avgMs: Math.round(bl.avgMs), sampleCount: bl.sampleCount }
          : null,
      };
    });
    res.json({ integrations: safe, total, limit, offset });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/integrations/discoveries — active background discoveries.
// Also runs slow-detection inline so the UI sees amber within one poll cycle
// of a run exceeding its baseline, without waiting for the 30s background job.
router.get("/discoveries", async (req, res) => {
  await checkForSlowRunsThrottled().catch(() => {});
  const now = Date.now();
  const rows = await listActiveRuns();
  const running = rows.map((row) => {
    const base = (row.startedAt ?? row.createdAt).getTime();
    const devices = (row.activeDevices as { name: string; startedAt: number }[]).map((d) => d.name);
    // FMG self-as-active-device: the old in-memory path surfaced the FMG itself
    // while its worker had inflight calls (roster + mgmt-IP resolve + CMDB
    // phases). That worker state is process-local to the discovery process, so
    // here (web process) we approximate: a running FortiManager run with no
    // per-device entries yet is in those FMG-bound phases — show the FMG.
    if (row.type === "fortimanager" && row.status === "running" && devices.length === 0) {
      devices.unshift(row.integrationName);
    }
    return {
      id: row.integrationId,
      name: row.integrationName,
      type: row.type,
      startedAt: base,
      elapsedMs: now - base,
      activeDevices: devices,
      slow: row.slowAlerted,
      slowDevices: row.slowAlertedDevices as string[],
      totalDevices: row.totalDevices,
      completedCount: row.completedCount,
      skippedOfflineCount: row.skippedOfflineCount,
      skippedErrorCount: row.skippedErrorCount,
      // Single-FortiGate scoped re-discovery marker (null = full run) —
      // drives the "Discovering <device>…" label on the integration card
      // and the asset slide-over's Re-discover busy state.
      scopeDeviceName: row.scopeDeviceName ?? null,
    };
  });
  res.json({ discoveries: running });
});

// DELETE /api/v1/integrations/:id/discover — abort an in-flight discovery.
// Admin-only: the router-level guard already requires integrations:write, but
// aborting a running discovery/query is a disruptive operation we restrict to
// admin-equivalent roles (integrations:fullwrite). networkadmin (write) cannot.
router.delete("/:id/discover", requirePermission("integrations", "fullwrite"), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    // Set the cancel flag on the run row; the discovery worker polls it and
    // aborts its local AbortController (the run may be executing in a separate
    // process, so there's no in-memory controller to call here).
    const cancelled = await requestCancel(id);
    if (!cancelled) { res.status(404).json({ error: "No active discovery for this integration" }); return; }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/integrations/:id
router.get("/:id", async (req, res, next) => {
  try {
    const integration = await prisma.integration.findUnique({
      where: { id: req.params.id },
    });
    if (!integration) throw new AppError(404, "Integration not found");
    res.json(stripSecret(integration));
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations
router.post("/", async (req, res, next) => {
  try {
    const input = CreateIntegrationSchema.parse(req.body);
    // Defensive: reject the masked-display sentinel ("••••••••") as a
    // literal secret value at create time. The edit modal pre-fills
    // sensitive fields with this string for visual masking; if a
    // workflow ever ports those values into a create call, we'd
    // otherwise persist literal bullets as the secret and the next
    // outgoing API call would fail with a "ByteString" error. The
    // PUT /:id and POST /test handlers fall back to the stored value
    // when they see this sentinel, but a fresh create has nothing to
    // fall back to — surface a clear error so the operator pastes the
    // real token instead.
    const createCfg = input.config as Record<string, unknown>;
    // Rule 127: a standalone FortiGate's gate is always monitored.
    applyFixedMonitorDefaults(input.type, createCfg);
    // A create can only ever turn auto-deploy ON (there is no prior config).
    assertAgentDeployGrant(req, null, createCfg);
    for (const field of ["apiToken", "fortigateApiToken", "password", "clientSecret", "bindPassword"] as const) {
      if (isMaskedSecretSentinel(createCfg[field])) {
        throw new AppError(
          400,
          `${field} appears to be the masked display value (a string of •). Paste the real secret value, not the placeholder.`,
        );
      }
    }
    if (isFortinetIntegrationType(input.type)) {
      const cfg = input.config as any;
      // Validate the integration-tier SNMP credential. Required whenever the
      // tier-3 polling block routes any stream through SNMP — the polling-
      // method routes already enforce that "polling=snmp + no credential"
      // is rejected, but catch it here at integration-save time too so the
      // operator sees an error before the integration is created.
      const credId = cfg.monitorCredentialId;
      if (credId) {
        const cred = await prisma.credential.findUnique({ where: { id: credId } });
        if (!cred) throw new AppError(400, "Selected monitor credential not found");
        if (cred.type !== "snmp") throw new AppError(400, "Monitor credential override must be SNMP");
      }
      const sshCredId = cfg.sshCredentialId;
      if (sshCredId) {
        const cred = await prisma.credential.findUnique({ where: { id: sshCredId } });
        if (!cred) throw new AppError(400, "Selected SSH credential not found");
        if (cred.type !== "ssh") throw new AppError(400, "SSH credential override must be SSH");
      }
      const polling = (cfg.monitorSettings && typeof cfg.monitorSettings === "object")
        ? (cfg.monitorSettings.polling as Record<string, unknown> | undefined) ?? {}
        : {};
      const snmpStreams: string[] = [];
      if (polling.responseTime === "snmp") snmpStreams.push("Response time");
      if (polling.telemetry    === "snmp") snmpStreams.push("Telemetry");
      if (polling.interfaces   === "snmp") snmpStreams.push("Interfaces");
      if (polling.lldp         === "snmp") snmpStreams.push("LLDP");
      if (snmpStreams.length > 0 && !credId) {
        throw new AppError(400, `Select an SNMP credential to route ${snmpStreams.join(", ")} via SNMP`);
      }
      const sshStreams: string[] = [];
      if (polling.responseTime === "ssh") sshStreams.push("Response time");
      if (polling.telemetry    === "ssh") sshStreams.push("Telemetry");
      if (polling.interfaces   === "ssh") sshStreams.push("Interfaces");
      if (polling.lldp         === "ssh") sshStreams.push("LLDP");
      if (sshStreams.length > 0 && !sshCredId) {
        throw new AppError(400, `Select an SSH credential to route ${sshStreams.join(", ")} via SSH`);
      }
      // Validate the per-class FortiSwitch / FortiAP monitor credentials.
      // Direct-polling SNMP requires a credential; ICMP fallback (when
      // addAsMonitored=true and direct polling is off) doesn't.
      for (const [field, label] of [
        ["fortiswitchMonitor", "FortiSwitch monitor credential"],
        ["fortiapMonitor",     "FortiAP monitor credential"],
      ] as const) {
        const block = cfg[field];
        const cId = block?.snmpCredentialId;
        if (block?.enabled && !cId) throw new AppError(400, `${label} must be selected when direct polling is enabled`);
        if (cId) {
          const cred = await prisma.credential.findUnique({ where: { id: cId } });
          if (!cred) throw new AppError(400, `${label} not found`);
          if (cred.type !== "snmp") throw new AppError(400, `${label} must be SNMP`);
        }
        const sId = block?.sshCredentialId;
        if (sId) {
          const cred = await prisma.credential.findUnique({ where: { id: sId } });
          if (!cred) throw new AppError(400, `${label.replace("monitor credential", "SSH credential")} not found`);
          if (cred.type !== "ssh") throw new AppError(400, `${label.replace("monitor credential", "SSH credential")} must be SSH`);
        }
      }
      // Pre-compile any wildcard patterns so a bad pattern is rejected with a
      // clear message instead of failing later in the apply pass.
      validateAutoMonitorPatterns(cfg);
    }
    // An llm integration also mints a role + API token (rule 95(f)); the
    // caller must hold the grants to do that by hand, checked before any
    // row is written.
    if (input.type === "llm") assertCanProvision(req);
    // Stamp verboseLoggingEnabledAt when creating with verbose logging already on.
    const createConfig: Record<string, unknown> = { ...(input.config as any) };
    if (createConfig.verboseLogging === true) {
      createConfig.verboseLoggingEnabledAt = new Date().toISOString();
    }
    if (input.type === GENERIC_API_TYPE) await applyGenericApiMonitorDefaults(createConfig);
    if (input.type === "arcgis") await assertSingleArcgisBasemap(createConfig);
    let integration = await prisma.integration.create({
      data: {
        type: input.type,
        name: input.name,
        config: createConfig as any,
        enabled: input.enabled,
        // llm / arcgis have nothing to discover — never let the scheduler pick them up.
        autoDiscover: isNonDiscoveryType(input.type) ? false : (input.autoDiscover ?? true),
        pollInterval: input.pollInterval,
      },
    });

    let llmAccess: Awaited<ReturnType<typeof provisionLlmAccess>> | null = null;
    if (input.type === "llm") {
      try {
        llmAccess = await provisionLlmAccess(integration, req.session?.username ?? "unknown");
      } catch (err) {
        // All or nothing: an llm integration without its role/token is not
        // what the operator asked for.
        await prisma.integration.delete({ where: { id: integration.id } }).catch(() => {});
        throw err;
      }
      integration = await prisma.integration.update({
        where: { id: integration.id },
        data: {
          config: {
            ...createConfig,
            roleId: llmAccess.roleId,
            roleName: llmAccess.roleName,
            tokenId: llmAccess.tokenId,
          } as any,
        },
      });
    }

    // Defensive: a new integration's id has no cached resolver entries yet,
    // but bumping the cache here keeps POST symmetric with PUT/DELETE and
    // covers the freshly-created → /monitor-settings/integration/:id PUT
    // path the frontend fires right after create.
    invalidateMonitorSettingsCache({ integrationId: integration.id });
    if (input.type === "arcgis") {
      invalidateArcgisBasemap();
      arcgisLayers.clearFeatureCache();
    }

    logEvent({ action: "integration.created", resourceType: "integration", resourceId: integration.id, resourceName: input.name, actor: req.session?.username, message: `Integration "${input.name}" (${input.type}) created` });
    await auditIntegrationCredentialRefs(req, integration.name, null, integration.config);

    const response: Record<string, unknown> = stripSecret(integration);

    // Shown ONCE — only the hash is stored (same contract as API Tokens).
    if (llmAccess) {
      response.llmAccess = {
        roleName: llmAccess.roleName,
        tokenName: llmAccess.tokenName,
        rawToken: llmAccess.rawToken,
        apiPath: "/api/v1",
      };
    }

    // Auto-register FortiManager/FortiGate IP as asset/reservation.
    // Literal comparison kept (not isFortinetIntegrationType): it's the
    // discriminant TS uses to narrow `input.config` to the Fortinet shapes.
    if ((input.type === "fortimanager" || input.type === "fortigate") && input.config.host) {
      const registration = await registerFortinetHost(input.type, input.config.host, input.name, false, [], req);
      if (registration?.conflicts?.length) {
        response.conflicts = registration.conflicts;
      }
    }

    // Auto-discovery on create is intentionally disabled — operators must run a
    // successful credential test, then trigger discovery explicitly.

    res.status(201).json(response);
  } catch (err) {
    next(err);
  }
});

// PUT /api/v1/integrations/:id
router.put("/:id", async (req, res, next) => {
  try {
    const existing = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError(404, "Integration not found");

    const input = UpdateIntegrationSchema.parse(req.body);
    const currentConfig = existing.config as Record<string, unknown>;
    let llmRepointedKeys: string[] = [];

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.enabled !== undefined) data.enabled = input.enabled;
    if (input.autoDiscover !== undefined) data.autoDiscover = input.autoDiscover;
    if (input.pollInterval !== undefined) data.pollInterval = input.pollInterval;
    if (input.config) {
      // Merge config — preserve secrets if not re-submitted OR if the form
      // echoed back the masked-display sentinel (a string of U+2022 bullets).
      // The previous falsy-only check let the bullets through as the literal
      // token, which then poisoned the stored value and broke every
      // subsequent FMG/FortiGate call with a "ByteString" error.
      const newConfig = { ...currentConfig, ...input.config };
      // A blank / masked secret keeps the stored one ONLY while the destination
      // (host, port, token URL, transport) is unchanged; a moved destination
      // needs the secret typed again (rule 111).
      const sentConfig = input.config as Record<string, unknown>;
      if (existing.type === "arcgis") stampArcgisLayerHosts(sentConfig, currentConfig);
      restoreStoredSecrets(newConfig, currentConfig, SECRET_CONFIG_KEYS, existing.type === "llm" ? llmComparable(sentConfig) : sentConfig);
      for (const k of SECRET_CONFIG_KEYS) {
        // Nothing stored and nothing typed: keep the key absent rather than "".
        if (newConfig[k] === undefined || isMaskedSecretSentinel(newConfig[k])) newConfig[k] = currentConfig[k];
      }
      if (existing.type === "llm") {
        // The loose update schema skips LlmConfigSchema, so run the merged
        // config through it here: that is both the shape check and the
        // loopback-aware host guard (rule 95(g)). Server-stamped keys are
        // carried from the stored row, never from the request.
        const { verboseLoggingEnabledAt, ...rest } = newConfig;
        for (const k of LLM_SERVER_KEYS) delete rest[k];
        const parsed = LlmConfigSchema.safeParse(rest);
        if (!parsed.success) throw new AppError(400, parsed.error.issues.map((i) => i.message).join("; "));
        for (const k of Object.keys(newConfig)) delete newConfig[k];
        Object.assign(newConfig, parsed.data, verboseLoggingEnabledAt ? { verboseLoggingEnabledAt } : {});
        for (const k of LLM_SERVER_KEYS) if (currentConfig[k] !== undefined) newConfig[k] = currentConfig[k];
        // A tool-calling verdict describes one model on one server; pointing
        // the integration elsewhere makes it stale until the next check.
        // A row saved before Azure support has no provider / shape: absent
        // means the default, so its first plain save is not a "move".
        const asStored: Record<string, unknown> = { provider: "openai", azureApiShape: "v1" };
        const moved = ["provider", "host", "port", "basePath", "useHttps", "model", "azureApiShape"]
          .some((k) => (newConfig[k] ?? asStored[k]) !== (currentConfig[k] ?? asStored[k]));
        if (moved) delete newConfig.toolCheck;
        // Business rule 111(e), re-scan F59: every user's prompts, history,
        // memory and tool results go wherever this integration points, and a
        // local model server usually has no token — so 111(a)'s "type the
        // secret again" never fires. Moving it (or rewriting the extra system
        // prompt every user's assistant is given) takes the grants creating
        // one does.
        llmRepointedKeys = llmRepointKeys(currentConfig, newConfig);
        if (llmRepointedKeys.length) assertCanProvision(req);
        data.autoDiscover = false;
      }
      if (existing.type === GENERIC_API_TYPE) {
        // The loose update schema skips GenericApiConfigSchema, so the merged
        // config is run through it here — the mapping, the paths, the token
        // URL guard and the header rules all apply to an edit as to a create.
        const { verboseLoggingEnabledAt, ...rest } = newConfig;
        const parsed = GenericApiConfigSchema.safeParse(rest);
        if (!parsed.success) throw new AppError(400, parsed.error.issues.map((i) => i.message).join("; "));
        for (const k of Object.keys(newConfig)) delete newConfig[k];
        Object.assign(newConfig, parsed.data, verboseLoggingEnabledAt ? { verboseLoggingEnabledAt } : {});
        await applyGenericApiMonitorDefaults(newConfig);
      }
      if (existing.type === "arcgis") {
        // The loose update schema skips ArcgisConfigSchema: re-run the merged
        // config through it, so the portal URL guard and the derived `host`
        // apply to an edit as to a create.
        const { verboseLoggingEnabledAt, host: _host, ...rest } = newConfig;
        const parsed = ArcgisConfigSchema.safeParse(rest);
        if (!parsed.success) throw new AppError(400, parsed.error.issues.map((i) => i.message).join("; "));
        for (const k of Object.keys(newConfig)) delete newConfig[k];
        Object.assign(newConfig, parsed.data, verboseLoggingEnabledAt ? { verboseLoggingEnabledAt } : {});
        await assertSingleArcgisBasemap(newConfig, existing.id);
        arcgis.clearArcgisTokenCache();
      }
      if (existing.type === "cohesity") {
        if (newConfig.authMethod !== undefined && newConfig.authMethod !== "apiKey" && newConfig.authMethod !== "password") {
          throw new AppError(400, 'authMethod must be "apiKey" or "password"');
        }
      }
      if (existing.type === "pure") {
        if (newConfig.transport !== undefined && newConfig.transport !== "direct" && newConfig.transport !== "pure1") {
          throw new AppError(400, 'transport must be "direct" or "pure1"');
        }
        // Pure1's host is fixed — whatever the form sent, the cloud transport
        // talks to Pure's API and nothing else.
        if (newConfig.transport === "pure1") Object.assign(newConfig, { host: pure.PURE1_HOST, port: 443, verifyTls: true });
      }
      if (isNonDiscoveryType(existing.type)) data.autoDiscover = false;
      // SSRF guard — the update path validates config as a loose record, so the
      // per-type schema's host refinement (refineConfigHost) doesn't run here.
      // Re-check the merged host explicitly so an edit can't smuggle in a
      // blocked target. See src/utils/netGuard.ts + the 2026-06-03 review (M4).
      // (llm was checked just above with its own loopback-aware variant.)
      if (existing.type !== "llm" && typeof newConfig.host === "string" && isBlockedOutboundHost(newConfig.host)) {
        throw new AppError(
          400,
          `Host "${newConfig.host.trim()}" is in a blocked range (loopback / link-local / ` +
          `metadata / multicast) and cannot be used as an integration target. ` +
          `Use the device's routable LAN address.`,
        );
      }
      // Proxmox carries more targets than `host` and a token ID with a fixed
      // shape — the loose update schema checks neither, so check them here.
      if (existing.type === "proxmox") {
        const fallbacks = newConfig.fallbackHosts;
        if (fallbacks !== undefined && (!Array.isArray(fallbacks) || fallbacks.some((h) => typeof h !== "string"))) {
          throw new AppError(400, "fallbackHosts must be a list of addresses");
        }
        for (const h of (fallbacks as string[] | undefined) ?? []) {
          if (isBlockedOutboundHost(h)) {
            throw new AppError(400, `Host "${h.trim()}" is in a blocked range (loopback / link-local / metadata / multicast) and cannot be used as an integration target.`);
          }
        }
        if (typeof newConfig.apiTokenId === "string" && newConfig.apiTokenId !== "" && !PROXMOX_TOKEN_ID_RE.test(newConfig.apiTokenId.trim())) {
          throw new AppError(400, "Token ID must look like user@realm!tokenname (e.g. polaris@pve!monitor)");
        }
      }
      // Validate the optional FMG/FortiGate response-time SNMP override.
      // Empty string and null both mean "clear" — normalize to null so the
      // probe path sees a consistent "not set" signal.
      if (isFortinetIntegrationType(existing.type)) {
        const credId = newConfig.monitorCredentialId;
        if (credId === "" || credId == null) {
          newConfig.monitorCredentialId = null;
        } else if (typeof credId === "string") {
          const cred = await prisma.credential.findUnique({ where: { id: credId } });
          if (!cred) throw new AppError(400, "Selected monitor credential not found");
          if (cred.type !== "snmp") throw new AppError(400, "Monitor credential override must be SNMP");
        }
        const sshCredId = newConfig.sshCredentialId;
        if (sshCredId === "" || sshCredId == null) {
          newConfig.sshCredentialId = null;
        } else if (typeof sshCredId === "string") {
          const cred = await prisma.credential.findUnique({ where: { id: sshCredId } });
          if (!cred) throw new AppError(400, "Selected SSH credential not found");
          if (cred.type !== "ssh") throw new AppError(400, "SSH credential override must be SSH");
        }
        // Match the POST validation: any tier-3 polling field set to "snmp"
        // requires a credential. Reads the polling block from monitorSettings,
        // not the legacy monitor*Source toggles.
        const polling = (newConfig.monitorSettings && typeof newConfig.monitorSettings === "object")
          ? ((newConfig.monitorSettings as Record<string, unknown>).polling as Record<string, unknown> | undefined) ?? {}
          : {};
        const snmpStreams: string[] = [];
        if (polling.responseTime === "snmp") snmpStreams.push("Response time");
        if (polling.telemetry    === "snmp") snmpStreams.push("Telemetry");
        if (polling.interfaces   === "snmp") snmpStreams.push("Interfaces");
        if (polling.lldp         === "snmp") snmpStreams.push("LLDP");
        if (snmpStreams.length > 0 && !newConfig.monitorCredentialId) {
          throw new AppError(400, `Select an SNMP credential to route ${snmpStreams.join(", ")} via SNMP`);
        }
        const sshStreams: string[] = [];
        if (polling.responseTime === "ssh") sshStreams.push("Response time");
        if (polling.telemetry    === "ssh") sshStreams.push("Telemetry");
        if (polling.interfaces   === "ssh") sshStreams.push("Interfaces");
        if (polling.lldp         === "ssh") sshStreams.push("LLDP");
        if (sshStreams.length > 0 && !newConfig.sshCredentialId) {
          throw new AppError(400, `Select an SSH credential to route ${sshStreams.join(", ")} via SSH`);
        }
        // Per-class FortiSwitch / FortiAP monitor credentials. Same rules as
        // POST: the credential must exist and match the expected type.
        for (const [field, label] of [
          ["fortiswitchMonitor", "FortiSwitch monitor credential"],
          ["fortiapMonitor",     "FortiAP monitor credential"],
        ] as const) {
          const block = (newConfig as any)[field];
          if (!block) continue;
          // Normalize empty-string credentialIds to null for consistency with the probe path.
          if (block.snmpCredentialId === "") block.snmpCredentialId = null;
          if (block.sshCredentialId  === "") block.sshCredentialId  = null;
          if (block.enabled && !block.snmpCredentialId) throw new AppError(400, `${label} must be selected when direct polling is enabled`);
          if (block.snmpCredentialId) {
            const cred = await prisma.credential.findUnique({ where: { id: block.snmpCredentialId } });
            if (!cred) throw new AppError(400, `${label} not found`);
            if (cred.type !== "snmp") throw new AppError(400, `${label} must be SNMP`);
          }
          if (block.sshCredentialId) {
            const sshLabel = label.replace("monitor credential", "SSH credential");
            const cred = await prisma.credential.findUnique({ where: { id: block.sshCredentialId } });
            if (!cred) throw new AppError(400, `${sshLabel} not found`);
            if (cred.type !== "ssh") throw new AppError(400, `${sshLabel} must be SSH`);
          }
        }
        validateAutoMonitorPatterns(newConfig);
      }
      // Manage the 30-minute verbose-logging timestamp. Stamp it the first time
      // verboseLogging is enabled (don't reset the clock on subsequent saves
      // while it's already on). Clear it when verboseLogging is disabled so the
      // window resets cleanly the next time the operator enables it.
      if (newConfig.verboseLogging === true && !newConfig.verboseLoggingEnabledAt) {
        newConfig.verboseLoggingEnabledAt = new Date().toISOString();
      } else if (newConfig.verboseLogging === false) {
        delete newConfig.verboseLoggingEnabledAt;
      }
      // Chained gate: flipping any class block's agentDeploy.enabled from off
      // to on needs assets=fullwrite. Checked on the MERGED config so a PUT
      // that omits the block (the common partial save) is compared against
      // what is actually stored, not against an absent key.
      assertAgentDeployGrant(req, currentConfig, newConfig);
      // Rule 127: a standalone FortiGate's gate is always monitored.
      applyFixedMonitorDefaults(existing.type, newConfig);
      data.config = newConfig;
    }

    const updated = await prisma.integration.update({
      where: { id: req.params.id },
      data,
    });
    await auditIntegrationCredentialRefs(req, updated.name, existing.config, updated.config);

    // Editing the Monitoring tab rewrites `config.monitorSettings` (tier-3 of
    // the resolver hierarchy). The resolver memoizes tier-3 lookups per
    // integration, so without an explicit invalidation the asset's badges and
    // the next monitor tick would keep using the previously-cached polling
    // method until process restart.
    invalidateMonitorSettingsCache({ integrationId: req.params.id });
    // Enabling, disabling or editing an ArcGIS basemap changes the imagery (rule 183).
    if (existing.type === "arcgis") {
      invalidateArcgisBasemap();
      arcgisLayers.clearFeatureCache();
    }

    // Auto-Monitor flag change sweep — if any per-class addAsMonitored value
    // flipped, sweep `monitored` on affected NON-override assets immediately
    // (without waiting for the next discovery cycle). Override assets are
    // left untouched: `monitorOverride` is an explicit operator pin, so a
    // flag flip respects it (operators re-align a pinned asset per-asset via
    // the Reset-to-integration-default action). We deliberately do NOT
    // recompute monitorOverride here — re-deriving it from the current
    // (monitored, flag) divergence would re-stamp pins onto assets whose
    // `monitored` only diverged for incidental reasons (decommission clamp,
    // created-before-flag-enabled, HA standby), which is exactly the bug the
    // explicit-intent model fixes. The frontend protects the operator from
    // accidental fleet-wide disables via a confirm modal at Save Changes.
    // Cheap when nothing changed — the sweep no-ops via its WHERE clause.
    {
      const oldSnap = snapshotAddAsMonitoredByAssetType(existing.type, existing.config as Record<string, unknown>);
      const newSnap = snapshotAddAsMonitoredByAssetType(existing.type, updated.config as Record<string, unknown>);
      // Every class the snapshot carries — a hand-written list here once left
      // kubernetes_cluster's flag flips unswept. Under a vcenter / unraid /
      // truenas / proxmox integration the server key reads vmMonitor and hypervisor
      // hostMonitor; container covers containerMonitor.
      const flipped = (Object.keys(newSnap) as Array<keyof typeof newSnap>)
        .some((k) => oldSnap[k] !== newSnap[k]);
      if (flipped) {
        const swept = await sweepMonitoredForIntegration(prisma, req.params.id);
        if (swept > 0) {
          logEvent({
            action: "integration.auto_monitor_swept",
            resourceType: "integration",
            resourceId: req.params.id,
            resourceName: updated.name,
            actor: req.session?.username,
            level: "info",
            message: `Auto-monitor swept ${swept} asset(s) for "${updated.name}" after addAsMonitored change`,
            details: { swept, from: oldSnap, to: newSnap },
          });
        }
      }
    }

    // Granting or withdrawing the token's right to reboot devices (rule 115)
    // is named in the record, not folded into a bare "updated".
    const rebootBefore = (existing.config as Record<string, unknown> | null)?.allowReboot === true;
    const rebootAfter = ((updated.config as Record<string, unknown>) || {}).allowReboot === true;
    const rebootFlip = rebootBefore !== rebootAfter;
    // The same for its right to power-cycle switch ports (rule 225).
    const poeBefore = (existing.config as Record<string, unknown> | null)?.allowPoeReset === true;
    const poeAfter = ((updated.config as Record<string, unknown>) || {}).allowPoeReset === true;
    const poeFlip = poeBefore !== poeAfter;
    const llmMoved = llmRepointedKeys.length > 0;
    logEvent({
      action: "integration.updated", resourceType: "integration", resourceId: req.params.id, resourceName: updated.name, actor: req.session?.username,
      level: rebootFlip || poeFlip || llmMoved ? "warning" : "info",
      message: `Integration "${updated.name}" updated${rebootFlip ? (rebootAfter ? " — its API token may now reboot devices" : " — its API token may no longer reboot devices") : ""}` +
        (poeFlip ? (poeAfter ? " — its API token may now reset PoE on switch ports" : " — its API token may no longer reset PoE on switch ports") : "") +
        (llmMoved ? ` — the AI Assistant now talks to a changed model server or prompt (${llmRepointedKeys.join(", ")}); every user's conversations go there` : ""),
      ...(rebootFlip || poeFlip || llmMoved
        ? { details: { ...(rebootFlip ? { allowReboot: rebootAfter } : {}), ...(poeFlip ? { allowPoeReset: poeAfter } : {}), ...(llmMoved ? { llmChanged: llmRepointedKeys } : {}) } }
        : {}),
    });

    // Switching the directory sync off (or disabling the integration) removes
    // the contacts it created. Leaving them would be worse than either state:
    // an employee roster nothing can refresh and nothing will ever remove,
    // still routing alerts and still in every backup, with no owner. Business
    // rule 35 — the sync only ever deletes what it wrote, and this is the
    // other half of that promise.
    const wasSyncing = existing.enabled && (existing.config as Record<string, unknown>)?.enableDirectorySync === true;
    const stillSyncing = updated.enabled && ((updated.config as Record<string, unknown>) || {}).enableDirectorySync === true;
    if (wasSyncing && !stillSyncing) {
      await purgeDirectoryContacts(
        req.params.id as string,
        updated.enabled ? "directory sync switched off" : "integration disabled",
        req.session?.username,
      ).catch((err: any) => {
        logEvent({ action: "contact.directory_sync.purge_failed", resourceType: "integration", resourceId: req.params.id, resourceName: updated.name, actor: req.session?.username, level: "error", message: `Could not remove directory-synced contacts for "${updated.name}": ${err?.message || "Unknown error"}` });
      });
    }
    // The opted-in set is cached for 60s; a config change must not leave a
    // just-disabled directory servable from it. (bumpDirectoryCache had no
    // callers at all before this — the header claimed a config change dropped
    // the cache and nothing did it.)
    if (existing.type === "entraid" || existing.type === "activedirectory") bumpDirectoryCache();

    const finalConfig = (updated.config as Record<string, unknown>) || {};
    const response: Record<string, unknown> = stripSecret(updated);

    // Auto-register FortiManager/FortiGate IP as asset/reservation
    if ((isFortinetIntegrationType(existing.type)) && finalConfig.host && typeof finalConfig.host === "string") {
      const registration = await registerFortinetHost(existing.type, finalConfig.host, updated.name, false, [], req);
      if (registration?.conflicts?.length) {
        response.conflicts = registration.conflicts;
      }
    }

    // Discovery is NOT auto-triggered on save — the operator starts it
    // explicitly from the Discover button, or the scheduler picks it up on
    // the next polling tick. Previously Save kicked off a run, which made
    // editing noisy (a filter tweak would block the next discovery slot
    // with a full run the operator didn't ask for).

    res.json(response);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/integrations/:id
// GET /api/v1/integrations/:id/delete-preview — what deleting this integration
// would detach, for the confirm dialog's numbers (business rule 160).
// `canDecommission` is whether THIS caller may tick the box: decommissioning is
// a fleet-wide act on assets, so it needs Full Read-Write there.
router.get("/:id/delete-preview", async (req, res, next) => {
  try {
    const existing = await prisma.integration.findUnique({ where: { id: req.params.id }, select: { id: true, name: true, type: true } });
    if (!existing) throw new AppError(404, "Integration not found");
    res.json({
      ...(await previewIntegrationDetach(existing)),
      canDecommission: hasPermission(req, "assets", "fullwrite"),
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/integrations/:id[?decommission=true]
router.delete("/:id", async (req, res, next) => {
  try {
    const existing = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError(404, "Integration not found");
    // Rule 160: the tick-box in the dialog. Refused, before anything changes,
    // for a caller who could not decommission those assets one by one.
    const decommission = req.query.decommission === "true" || req.query.decommission === "1";
    if (decommission && !hasPermission(req, "assets", "fullwrite")) {
      throw new AppError(403, "Forbidden — decommissioning the assets this integration discovered needs Full Read-Write on Assets");
    }
    // BEFORE the row goes. DirectoryContactSource deliberately has no FK on
    // integrationId (a cascade would strip the provenance and strand the
    // contacts it justified), so this is the only thing that cleans up.
    await purgeDirectoryContacts(req.params.id as string, "integration deleted", req.session?.username)
      .catch((err: any) => {
        logEvent({ action: "contact.directory_sync.purge_failed", resourceType: "integration", resourceId: req.params.id, resourceName: existing.name, actor: req.session?.username, level: "error", message: `Could not remove directory-synced contacts for "${existing.name}": ${err?.message || "Unknown error"}` });
      });
    if (existing.type === "llm") {
      await deprovisionLlmAccess(
        { id: existing.id, name: existing.name, config: existing.config as Record<string, unknown> },
        req.session?.username ?? "unknown",
      );
    }
    // Rule 160: detach what it discovered BEFORE the row goes, while its id
    // still finds its source rows, sightings, edges and pushed reservations.
    // A failure here leaves the integration in place to try again.
    const detached = await detachIntegration(
      { id: existing.id, name: existing.name, type: existing.type },
      { decommission, actor: req.session?.username },
    );
    await prisma.integration.delete({ where: { id: req.params.id } });
    invalidateMonitorSettingsCache({ integrationId: req.params.id });
    if (existing.type === "entraid" || existing.type === "activedirectory") bumpDirectoryCache();
    if (existing.type === "arcgis") {
      invalidateArcgisBasemap();
      arcgisLayers.clearFeatureCache();
    }
    logEvent({ action: "integration.deleted", resourceType: "integration", resourceId: req.params.id, resourceName: existing.name, actor: req.session?.username, message: `Integration "${existing.name}" deleted` + (detachSummary(detached) ? ` — ${detachSummary(detached)}` : ""), details: { detached } });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/:id/test
router.post("/:id/test", async (req, res, next) => {
  try {
    const integration = await prisma.integration.findUnique({
      where: { id: req.params.id },
    });
    if (!integration) throw new AppError(404, "Integration not found");

    logEvent({ action: "integration.test.started", resourceType: "integration", resourceId: req.params.id, resourceName: integration.name, actor: req.session?.username, message: `Connection test started for "${integration.name}"` });

    // The stored-integration test is the same per-type dispatch discovery
    // uses; the unsaved-form POST /test below keeps its own, because it
    // tests a narrowed draft config with no integration id.
    const result = await runPreflightTest(integration);

    // Save test result
    await prisma.integration.update({
      where: { id: req.params.id },
      data: { lastTestAt: new Date(), lastTestOk: result.ok },
    });

    logEvent({ action: "integration.test.completed", resourceType: "integration", resourceId: req.params.id, resourceName: integration.name, actor: req.session?.username, level: result.ok ? "info" : "warning", message: `Connection test ${result.ok ? "succeeded" : "failed"} for "${integration.name}": ${result.message}` });

    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/:id/test/fortigate-sample — direct-transport sanity check
// Pulls the FMG device list, picks a random managed FortiGate, and runs a
// FortiGate connection test against it using the stored direct-mode creds.
// Only valid for type=fortimanager integrations with useProxy=false; the
// client only invokes it after the main /:id/test call has succeeded.
router.post("/:id/test/fortigate-sample", async (req, res, next) => {
  try {
    const integration = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integration) throw new AppError(404, "Integration not found");
    if (integration.type !== "fortimanager") throw new AppError(400, "FortiGate sample test is only valid for FortiManager integrations");

    const cfg = integration.config as Record<string, unknown>;
    if (cfg.useProxy !== false) throw new AppError(400, "FortiGate sample test is only valid when the FMG proxy is disabled");

    const fgResult = await fortimanager.testRandomFortiGate(cfg as any, req.params.id);
    const backupNote = fgResult.ok && (fgResult.attempts?.length ?? 0) > 1
      ? ` (initial pick "${fgResult.attempts![0]}" failed; backup pick succeeded)`
      : "";
    const message = fgResult.ok
      ? `Randomly selected FortiGate "${fgResult.deviceName}" reachable${fgResult.version ? ` (FortiOS ${fgResult.version})` : ""}${backupNote}`
      : `Randomly selected FortiGate "${fgResult.deviceName}" failed: ${fgResult.message}`;

    // If the random FortiGate can't be reached, the direct-transport path
    // won't work — discovery would fail. Flip lastTestOk so the Discover
    // button reflects the real readiness, and stamp the timestamp.
    if (!fgResult.ok) {
      await prisma.integration.update({
        where: { id: req.params.id },
        data: { lastTestAt: new Date(), lastTestOk: false },
      }).catch(() => {});
    }

    logEvent({ action: "integration.test.fortigate-sample", resourceType: "integration", resourceId: req.params.id, resourceName: integration.name, actor: req.session?.username, level: fgResult.ok ? "info" : "warning", message: `FortiGate sample test ${fgResult.ok ? "succeeded" : "failed"} for "${integration.name}" on ${fgResult.deviceName} (attempts: ${(fgResult.attempts ?? [fgResult.deviceName]).join(", ")}): ${fgResult.message}` });

    res.json({ ok: fgResult.ok, message, deviceName: fgResult.deviceName });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/test/fortigate-sample — pre-save variant of the above.
// Used by the edit modal so the random-FortiGate check runs against the
// unsaved form config. If an existingId is supplied, blank secrets are
// merged from the stored config (same rule as /test).
router.post("/test/fortigate-sample", async (req, res, next) => {
  try {
    const input = CreateIntegrationSchema.parse(req.body);
    if (input.type !== "fortimanager") throw new AppError(400, "FortiGate sample test is only valid for FortiManager integrations");
    const cfg = input.config as Record<string, unknown>;
    if (cfg.useProxy !== false) throw new AppError(400, "FortiGate sample test is only valid when the FMG proxy is disabled");

    const existingId = typeof req.body?.id === "string" ? req.body.id : null;
    if (existingId) {
      const existing = await prisma.integration.findUnique({ where: { id: existingId } });
      if (existing) {
        if (existing.type !== "fortimanager") throw new AppError(400, "Integration is not a FortiManager integration");
        // Same masked-sentinel guard as the PUT /:id and POST /test handlers
        // — the edit modal echoes "••••••••" back as the form value when
        // the operator doesn't retype the token. Restored only while the
        // destination is unchanged (rule 111).
        restoreStoredSecrets(cfg, existing.config as Record<string, unknown>, ["apiToken", "fortigateApiToken"], (req.body?.config ?? {}) as Record<string, unknown>);
      }
    }

    const fgResult = await fortimanager.testRandomFortiGate(cfg as any, existingId ?? undefined);
    const backupNote = fgResult.ok && (fgResult.attempts?.length ?? 0) > 1
      ? ` (initial pick "${fgResult.attempts![0]}" failed; backup pick succeeded)`
      : "";
    const message = fgResult.ok
      ? `Randomly selected FortiGate "${fgResult.deviceName}" reachable${fgResult.version ? ` (FortiOS ${fgResult.version})` : ""}${backupNote}`
      : `Randomly selected FortiGate "${fgResult.deviceName}" failed: ${fgResult.message}`;

    if (existingId && !fgResult.ok) {
      await prisma.integration.update({
        where: { id: existingId },
        data: { lastTestAt: new Date(), lastTestOk: false },
      }).catch(() => {});
    }

    res.json({ ok: fgResult.ok, message, deviceName: fgResult.deviceName });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/integrations/:id/fortigates — the FortiGates this integration has
// discovered, by FortiManager device name: the Query API window's FortiGate
// picker. Same gate as the Query API itself (the router-level integrations:write).
router.get("/:id/fortigates", async (req, res, next) => {
  try {
    res.json({ fortigates: await listIntegrationFortigates(req.params.id) });
  } catch (err) {
    next(err);
  }
});

// Request bodies of POST /:id/query, one per integration type (and FortiManager's
// two modes). Module level per the route-file convention (CQ-B043) — they used
// to be built inline in the handler on every call.
const FmgGateQuerySchema = z.object({
  mode: z.literal("fortigate"),
  deviceName: z.string().min(1),
  method: z.enum(["GET", "POST", "PUT", "DELETE"]).optional().default("GET"),
  path: z.string().min(1),
  query: z.record(z.string(), z.string()).optional(),
  // JSON request body for POST/PUT (e.g. CMDB writes when testing the
  // description-sync surfaces). Ignored for GET/DELETE — fetch rejects
  // GET bodies outright.
  body: z.unknown().optional(),
  // Per-request credential override (see overrideFortigateCreds).
  apiToken: OverrideApiTokenSchema,
  apiUser: OverrideApiUserSchema,
});
const FmgRpcQuerySchema = z.object({
  mode: z.literal("fmg").optional(),
  method: z.string().min(1),
  params: z.array(z.unknown()),
});
const FortiGateQuerySchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "DELETE"]).optional().default("GET"),
  path: z.string().min(1),
  query: z.record(z.string(), z.string()).optional(),
  // JSON request body for POST/PUT — same semantics as the FMG
  // direct-to-FortiGate mode above.
  body: z.unknown().optional(),
  // Per-request credential override (see overrideFortigateCreds).
  apiToken: OverrideApiTokenSchema,
  apiUser: OverrideApiUserSchema,
});
const EntraQuerySchema = z.object({
  path: z.string().min(1),
  query: z.record(z.string(), z.string()).optional(),
});
const ActiveDirectoryQuerySchema = z.object({
  filter:     z.string().optional(),
  baseDn:     z.string().optional(),
  scope:      z.enum(["sub", "one", "base"]).optional(),
  attributes: z.array(z.string()).max(10_000).optional(),
  sizeLimit:  z.number().int().min(1).max(500).optional(),
});
const VcenterQuerySchema = z.object({
  method: z.enum(["GET", "POST"]).optional().default("GET"),
  path:   z.string().min(1),
  query:  z.record(z.string(), z.string()).optional(),
});
const AzureArcQuerySchema = z.object({
  method: z.enum(["GET", "POST"]).optional().default("GET"),
  path:   z.string().min(1),
  query:  z.record(z.string(), z.string()).optional(),
  body:   z.unknown().optional(),
});
const UnraidQuerySchema = z.object({
  query:     z.string().min(1).max(20000),
  variables: z.record(z.string(), z.unknown()).optional(),
});
const TrueNasQuerySchema = z.object({
  method: z.string().min(1).max(200),
  params: z.array(z.unknown()).optional().default([]),
});
const ProxmoxQuerySchema = z.object({ path: z.string().min(1).max(500) });
// Cohesity / Pure Storage: GET a read path on the service's allow-list.
const StoragePathQuerySchema = z.object({ path: z.string().min(1).max(500) });

// POST /api/v1/integrations/:id/query — proxy a manual API call to a FortiManager or FortiGate
router.post("/:id/query", async (req, res, next) => {
  try {
    const integration = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integration) throw new AppError(404, "Integration not found");

    if (integration.type === "fortimanager") {
      // Two transports under one endpoint:
      //  - mode "fmg" (default): JSON-RPC to FortiManager
      //  - mode "fortigate": REST direct to a managed FortiGate, using the
      //    integration's stored direct-mode credentials. FMG is still consulted
      //    to resolve the gate's real management-interface IP.
      const mode = (req.body && typeof req.body === "object" && (req.body as any).mode) || "fmg";

      if (mode === "fortigate") {
        const { deviceName, method, path, query, body, apiToken, apiUser } = FmgGateQuerySchema.parse(req.body);
        const effectiveBody = method === "POST" || method === "PUT" ? body : undefined;
        // A non-GET through the ad-hoc tool can mutate device config — audit it.
        // `usedTokenOverride` records THAT an override was supplied, never its
        // value: Event details are readable by anyone with events access and are
        // shipped off-host by the syslog/SFTP archivers.
        if (method !== "GET") {
          logEvent({ action: "integration.query.write", resourceType: "integration", resourceId: integration.id, resourceName: integration.name, actor: req.session?.username, level: "warning", message: `Ad-hoc ${method} ${path} sent directly to FortiGate "${deviceName}"${apiToken ? " (with a per-request API token override)" : ""}`, details: { deviceName, method, path, usedTokenOverride: Boolean(apiToken), ...(effectiveBody !== undefined ? { body: effectiveBody } : {}) } });
        }
        const result = await fortimanager.proxyQueryViaFortigate(
          overrideFortigateCreds(integration.config, apiToken, apiUser, "fortimanager") as any,
          deviceName,
          method,
          path,
          query,
          integration.id,
          effectiveBody,
        );
        sendProxyJson(res, result);
        return;
      }

      const { method, params } = FmgRpcQuerySchema.parse(req.body);
      const result = await fortimanager.proxyQuery(integration.config as any, method, params, integration.id);
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "fortigate") {
      const { method, path, query, body, apiToken, apiUser } = FortiGateQuerySchema.parse(req.body);
      const effectiveBody = method === "POST" || method === "PUT" ? body : undefined;
      if (method !== "GET") {
        logEvent({ action: "integration.query.write", resourceType: "integration", resourceId: integration.id, resourceName: integration.name, actor: req.session?.username, level: "warning", message: `Ad-hoc ${method} ${path} sent to FortiGate${apiToken ? " (with a per-request API token override)" : ""}`, details: { method, path, usedTokenOverride: Boolean(apiToken), ...(effectiveBody !== undefined ? { body: effectiveBody } : {}) } });
      }
      const result = await fortigate.proxyQuery(
        overrideFortigateCreds(integration.config, apiToken, apiUser, "fortigate") as any,
        method, path, query, effectiveBody,
      );
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "entraid") {
      const { path, query } = EntraQuerySchema.parse(req.body);
      const result = await entraId.proxyQuery(integration.config as any, path, query);
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "activedirectory") {
      const body = ActiveDirectoryQuerySchema.parse(req.body);
      const result = await activeDirectory.proxyQuery(integration.config as any, body);
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "vcenter") {
      // vSphere Automation REST surface only — proxyQuery rejects paths
      // outside "/api/" (the SOAP /sdk endpoint is not exposed to the modal).
      const { method, path, query } = VcenterQuerySchema.parse(req.body);
      const result = await vcenter.proxyQuery(integration.config as any, method, path, query);
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "azurearc") {
      // Azure Resource Manager surface only. proxyQuery pins the host to
      // management.azure.com, requires an api-version, and allows POST ONLY
      // to the Resource Graph query endpoint — otherwise the console would
      // be a general-purpose ARM write tool.
      const { method, path, query, body } = AzureArcQuerySchema.parse(req.body);
      const result = await azureArc.proxyQuery(integration.config as any, method, path, query, body);
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "unraid") {
      // GraphQL QUERIES only — proxyQuery refuses mutations / subscriptions.
      const { query, variables } = UnraidQuerySchema.parse(req.body);
      const result = await unraid.proxyQuery(integration.config as any, query, variables);
      // Every ad-hoc call with the stored key is audited (rule 117), as the
      // FortiGate write branch is.
      logEvent({ action: "integration.query", resourceType: "integration", resourceId: integration.id, resourceName: integration.name, actor: req.session?.username, message: `Ad-hoc GraphQL query sent to Unraid`, details: { query: query.slice(0, 2000) } });
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "truenas") {
      // Read methods only — proxyQuery refuses anything outside its allow-list.
      const { method, params } = TrueNasQuerySchema.parse(req.body);
      const result = await truenas.proxyQuery(integration.config as any, method, params);
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "proxmox") {
      // GET only, and only paths on proxmoxService's read allow-list.
      const { path } = ProxmoxQuerySchema.parse(req.body);
      const result = await proxmox.proxyQuery(integration.config as any, path);
      sendProxyJson(res, result);
      return;
    }

    if (integration.type === "cohesity" || integration.type === "pure") {
      // GET only, and only paths on the service's read allow-list. Audited
      // like every ad-hoc call made with a stored credential (rule 117).
      const { path } = StoragePathQuerySchema.parse(req.body);
      const result = integration.type === "cohesity"
        ? await cohesity.proxyQuery(integration.config as any, path)
        : await pure.proxyQuery(integration.config as any, path);
      logEvent({ action: "integration.query", resourceType: "integration", resourceId: integration.id, resourceName: integration.name, actor: req.session?.username, message: `Ad-hoc API read sent to ${integration.type === "cohesity" ? "Cohesity" : "Pure Storage"}`, details: { path: path.slice(0, 500) } });
      sendProxyJson(res, result);
      return;
    }

    throw new AppError(400, "API query is not supported for this integration type");
  } catch (err) {
    next(err);
  }
});

// ─── Auto-Monitor Interfaces ─────────────────────────────────────────────────
// Three endpoints power the "Auto-Monitor Interfaces" card on the integration
// modal's Monitoring tab subtabs:
//   - GET  ../interface-aggregate?class=...     → "By name" checklist source
//   - POST ../interface-aggregate/preview       → live preview while editing
//   - POST ../interface-aggregate/apply         → "Save and apply now" trigger
//
// The selection itself is persisted on Integration.config under
// fortigateMonitor / fortiswitchMonitor / fortiapMonitor as
// `autoMonitorInterfaces` and validated by the existing PUT handler.

// fortigate/fortiswitch/fortiap = FMG/FortiGate classes; workstation/server =
// AD/Entra classes; virtual_machine = the vCenter VM class (a klass name only —
// the assets are typed "server"; interface auto-monitor is class-agnostic in
// the service; ESXi hosts carry no auto-monitor).
const ClassQuerySchema = z.enum(["fortigate", "fortiswitch", "fortiap", "workstation", "server", "virtual_machine"]);

// Map an auto-monitor class to the Integration.config block that holds its
// `autoMonitorInterfaces` / `autoMonitorStorage` selection.
function classToBlockKey(klass: z.infer<typeof ClassQuerySchema>): string {
  switch (klass) {
    case "fortigate":   return "fortigateMonitor";
    case "fortiswitch": return "fortiswitchMonitor";
    case "fortiap":     return "fortiapMonitor";
    case "workstation": return "workstationMonitor";
    case "server":      return "serverMonitor";
    case "virtual_machine": return "vmMonitor";
  }
}

// Mirrors AutoMonitorInterfacesSchema from the top of the file but for the
// in-flight live preview that fires on every keystroke before Save. Same
// multi-block shape, same legacy-shape coercion, so an older UI build that
// posts the single-mode form still gets a useful preview.
//
// `baselineSelection` is optional. When provided, the service computes per-
// asset pin sets for BOTH selections from a single DB fetch and returns a
// `diff` block alongside the regular preview shape. Drives the "+X / −Y"
// delta hint that lets operators see what a checkbox toggle just changed.
// Older UI builds that don't send baselineSelection get the same preview
// shape as before — no diff.
const PreviewBodySchema = z.object({
  class:             ClassQuerySchema,
  selection:         AutoMonitorInterfacesSchema,
  baselineSelection: AutoMonitorInterfacesSchema.optional(),
});

router.get("/:id/interface-aggregate", async (req, res, next) => {
  try {
    const klass = ClassQuerySchema.parse(req.query.class);
    const integ = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integ) throw new AppError(404, "Integration not found");
    // Serve the precomputed cache (refreshed at the end of each discovery run).
    // Fall back to a live compute only when the cache has no entry for this class
    // yet — the window before the integration's first post-feature discovery.
    const cached = await autoMonitor.getCachedInterfaceAggregate(req.params.id, klass);
    if (cached) {
      res.json({ rows: cached.rows, computedAt: cached.computedAt });
      return;
    }
    const rows = await autoMonitor.getInterfaceAggregate(req.params.id, klass);
    res.json({ rows: rows.map((r) => ({ ifName: r.ifName, ifType: r.ifType, deviceCount: r.deviceCount })), computedAt: null });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/interface-aggregate/preview", async (req, res, next) => {
  try {
    const body = PreviewBodySchema.parse(req.body);
    const integ = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integ) throw new AppError(404, "Integration not found");
    // Cross-check patterns syntactically here too — the resolver would throw
    // on the first call inside previewAutoMonitorForClass, but doing it up
    // front means a clearer 400 in the editor.
    const byPatterns = body.selection?.byPatterns;
    if (byPatterns) {
      for (const pat of byPatterns.patterns) autoMonitor.compilePattern(pat, byPatterns.regex === true);
    }
    // Same syntactic validation for the baseline so a stale regex in the
    // last-sent selection doesn't 500 the diff request.
    const baselineByPatterns = body.baselineSelection?.byPatterns;
    if (baselineByPatterns) {
      for (const pat of baselineByPatterns.patterns) autoMonitor.compilePattern(pat, baselineByPatterns.regex === true);
    }
    // `baselineSelection` undefined → service returns no diff (back-compat).
    // `baselineSelection === null` (key present, value null) → service treats
    // it as "no pins at all" so the diff shows the full current set as adds.
    const baseline = "baselineSelection" in body ? (body.baselineSelection ?? null) : undefined;
    const result = await autoMonitor.previewAutoMonitorForClass(
      req.params.id,
      body.class,
      body.selection ?? null,
      baseline,
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post("/:id/interface-aggregate/apply", async (req, res, next) => {
  try {
    const klass = ClassQuerySchema.parse(req.body?.class);
    const integ = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integ) throw new AppError(404, "Integration not found");
    const cfg = (integ.config ?? {}) as Record<string, any>;
    const blockKey = classToBlockKey(klass);
    // Coerce legacy `{mode, ...}` rows on the fly so apply works even before
    // the one-shot migration job has rewritten this integration's config.
    const selection = autoMonitor.coerceLegacySelection(cfg[blockKey]?.autoMonitorInterfaces ?? null);
    const actor = (req as any).session?.username;
    // Run the apply in the BACKGROUND and return 202 immediately. On a large
    // fleet applyAutoMonitorForClass resolves the selection against every asset's
    // latest interface samples (a multi-second-to-minutes query at 2000 assets),
    // and awaiting it here wedged the modal's "Applying…" state for minutes. The
    // apply is strictly additive + idempotent AND re-runs on every discovery
    // (Phase 2c), so a fire-and-forget that loses to a process restart self-heals.
    void (async () => {
      try {
        const result = await autoMonitor.applyAutoMonitorForClass(req.params.id, klass, selection, actor);
        if (result.interfacesAdded > 0) {
          logEvent({
            action:       "integration.auto_monitor_interfaces.applied",
            resourceType: "integration",
            resourceId:   integ.id,
            resourceName: integ.name,
            actor,
            message:      `Auto-monitor interfaces applied for "${integ.name}" (${klass}) — ${result.devices} device(s), ${result.interfacesAdded} interface(s) added`,
            details:      { class: klass, devices: result.devices, interfacesAdded: result.interfacesAdded },
          });
        }
      } catch (e: any) {
        logEvent({
          action:       "integration.auto_monitor_interfaces.error",
          resourceType: "integration",
          resourceId:   integ.id,
          resourceName: integ.name,
          actor,
          level:        "warning",
          message:      `Auto-monitor interfaces apply failed for "${integ.name}" (${klass}): ${e?.message || "unknown error"}`,
          details:      { class: klass },
        });
      }
    })();
    res.status(202).json({ queued: true });
  } catch (err) {
    next(err);
  }
});

// ─── Auto-Monitor Storage (AD / Entra workstation+server classes) ────────────
// Storage-mount analog of the interface routes above. AD/Entra only — storage
// auto-monitor is not offered on the Fortinet classes, so the class param is
// the narrower workstation|server enum. Selection persists on
// Integration.config under workstationMonitor / serverMonitor as
// `autoMonitorStorage` and is validated by the PUT handler.
//   - GET  ../storage-aggregate?class=...   → "By name" checklist source
//   - POST ../storage-aggregate/preview     → live preview while editing
//   - POST ../storage-aggregate/apply       → "Save and apply now" trigger

const StorageClassQuerySchema = z.enum(["workstation", "server", "virtual_machine"]);

const StoragePreviewBodySchema = z.object({
  class:     StorageClassQuerySchema,
  selection: AutoMonitorStorageSchema,
});

router.get("/:id/storage-aggregate", async (req, res, next) => {
  try {
    const klass = StorageClassQuerySchema.parse(req.query.class);
    const integ = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integ) throw new AppError(404, "Integration not found");
    // Serve the precomputed cache; live-compute fallback only before the first
    // post-feature discovery run has populated it for this class.
    const cached = await autoMonitorStorage.getCachedStorageAggregate(req.params.id, klass);
    if (cached) {
      res.json({ rows: cached.rows, computedAt: cached.computedAt });
      return;
    }
    const rows = await autoMonitorStorage.getStorageAggregate(req.params.id, klass);
    res.json({ rows: rows.map((r) => ({ mountPath: r.mountPath, deviceCount: r.deviceCount })), computedAt: null });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/storage-aggregate/preview", async (req, res, next) => {
  try {
    const body = StoragePreviewBodySchema.parse(req.body);
    const integ = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integ) throw new AppError(404, "Integration not found");
    // Cross-check patterns syntactically up front for a clear 400 in the editor.
    const byPatterns = body.selection?.byPatterns;
    if (byPatterns) {
      for (const pat of byPatterns.patterns) autoMonitor.compilePattern(pat, byPatterns.regex === true);
    }
    const result = await autoMonitorStorage.previewAutoMonitorStorageForClass(
      req.params.id,
      body.class,
      body.selection ?? null,
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post("/:id/storage-aggregate/apply", async (req, res, next) => {
  try {
    const klass = StorageClassQuerySchema.parse(req.body?.class);
    const integ = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integ) throw new AppError(404, "Integration not found");
    const cfg = (integ.config ?? {}) as Record<string, any>;
    const blockKey = klass === "workstation" ? "workstationMonitor" : "serverMonitor";
    const selection = (cfg[blockKey]?.autoMonitorStorage ?? null) as autoMonitorStorage.AutoMonitorStorageSelection;
    const actor = (req as any).session?.username;
    // Background apply + 202, same rationale as interface-aggregate/apply:
    // additive + idempotent + re-runs on every discovery, so don't block the
    // request on the fleet-wide resolve.
    void (async () => {
      try {
        const result = await autoMonitorStorage.applyAutoMonitorStorageForClass(req.params.id, klass, selection, actor);
        if (result.mountsAdded > 0) {
          logEvent({
            action:       "integration.auto_monitor_storage.applied",
            resourceType: "integration",
            resourceId:   integ.id,
            resourceName: integ.name,
            actor,
            message:      `Auto-monitor storage applied for "${integ.name}" (${klass}) — ${result.devices} device(s), ${result.mountsAdded} mount(s) added`,
            details:      { class: klass, devices: result.devices, mountsAdded: result.mountsAdded },
          });
        }
      } catch (e: any) {
        logEvent({
          action:       "integration.auto_monitor_storage.error",
          resourceType: "integration",
          resourceId:   integ.id,
          resourceName: integ.name,
          actor,
          level:        "warning",
          message:      `Auto-monitor storage apply failed for "${integ.name}" (${klass}): ${e?.message || "unknown error"}`,
          details:      { class: klass },
        });
      }
    })();
    res.status(202).json({ queued: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/:id/auto-monitor-assets/preflight
//
// Returns per-class projected impact for an in-flight integration edit so
// the frontend can render a confirmation modal at Save Changes time. The
// operator's proposed addAsMonitored values are compared against current
// asset state (filtered to assets discovered by this integration); the
// response carries enough to render "N assets would have monitoring
// enabled / M would have it disabled (P are overridden and won't be
// touched)".
//
// The body's `proposed` map keys are the five auto-monitor asset types
// (firewall / switch / access_point / workstation / server). Any missing
// key is treated as "no proposed change" for that class (omitted from
// the response).
const AutoMonitorPreflightSchema = z.object({
  proposed: z.object({
    firewall:     z.boolean().optional(),
    switch:       z.boolean().optional(),
    access_point: z.boolean().optional(),
    workstation:  z.boolean().optional(),
    server:       z.boolean().optional(),
  }).default({}),
});

router.post("/:id/auto-monitor-assets/preflight", async (req, res, next) => {
  try {
    const { proposed } = AutoMonitorPreflightSchema.parse(req.body ?? {});
    const integ = await prisma.integration.findUnique({ where: { id: req.params.id } });
    if (!integ) throw new AppError(404, "Integration not found");

    // Per-class current addAsMonitored derived from the stored config (NOT
    // the proposed value — proposed comes from the request body).
    const current = snapshotAddAsMonitoredByAssetType(integ.type, integ.config as Record<string, unknown>);

    type ClassKey = "firewall" | "switch" | "access_point" | "workstation" | "server";
    const out: Record<ClassKey, {
      currentAddAsMonitored: boolean | null;
      proposedAddAsMonitored: boolean;
      total: number;
      overridden: number;
      wouldEnable: number;
      wouldDisable: number;
    }> = {} as any;

    const classKeys: ClassKey[] = ["firewall", "switch", "access_point", "workstation", "server"];
    for (const k of classKeys) {
      const proposedVal = proposed[k];
      if (proposedVal === undefined) continue;
      // Three groupBy queries combined into one scoped findMany — fleet-
      // bounded by integrationId + assetType so we read at most one
      // class-worth of rows.
      const rows = await prisma.asset.findMany({
        where: {
          discoveredByIntegrationId: req.params.id,
          assetType: k,
        },
        // fortinetTopology: HA-standby detection for the firewall class only
        // (tiny per-firewall blob; the other classes ignore it).
        select: { monitored: true, monitorOverride: true, fortinetTopology: k === "firewall" },
      });
      let overridden = 0;
      let wouldEnable = 0;
      let wouldDisable = 0;
      let standbyExempt = 0;
      for (const r of rows) {
        // HA standby firewalls are exempt from the class flag (their
        // effective default is always "not monitored" — see
        // sweepMonitoredForIntegration), so the sweep would never touch
        // them; counting one as would-enable would overstate the impact.
        if (k === "firewall" && ((r as { fortinetTopology?: unknown }).fortinetTopology as Record<string, unknown> | null)?.haRole === "secondary") { standbyExempt++; continue; }
        if (r.monitorOverride) { overridden++; continue; }
        if (proposedVal && !r.monitored) wouldEnable++;
        else if (!proposedVal && r.monitored) wouldDisable++;
      }
      out[k] = {
        currentAddAsMonitored: current[k],
        proposedAddAsMonitored: proposedVal,
        total: rows.length - standbyExempt,
        overridden,
        wouldEnable,
        wouldDisable,
      };
    }

    res.json({ integrationId: req.params.id, integrationName: integ.name, classes: out });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/:id/register — overwrite selected fields on conflicting reservation
router.post("/:id/register", async (req, res, next) => {
  try {
    const integration = await prisma.integration.findUnique({
      where: { id: req.params.id },
    });
    if (!integration) throw new AppError(404, "Integration not found");

    const config = integration.config as Record<string, unknown>;
    if (!config.host || typeof config.host !== "string") {
      throw new AppError(400, "Integration has no host configured");
    }

    // fields: which proposed fields to apply to the existing reservation
    const fields: string[] = Array.isArray(req.body?.fields) ? req.body.fields : [];
    const result = await registerFortinetHost(integration.type, config.host as string, integration.name, true, fields, req);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/llm/probe-tools — does this model really call
// tools? One real chat request offering a dummy tool (llmService.probeToolCalling),
// run only on the model the operator asks about, because it costs a model
// call. Body: { config, model, id? } — the form's (possibly unsaved) config,
// validated through LlmConfigSchema so the loopback-aware host guard applies;
// `id` lets a blank API key fall back to the stored one, as on POST /test.
const ProbeToolsSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  model:  z.string().trim().min(1).max(200),
  id:     z.string().guid().optional(),
});
router.post("/llm/probe-tools", async (req, res, next) => {
  try {
    const body = ProbeToolsSchema.parse(req.body);
    const raw: Record<string, unknown> = { ...body.config };
    for (const k of LLM_SERVER_KEYS) delete raw[k];
    if (body.id) {
      const stored = await prisma.integration.findFirst({ where: { id: body.id, type: "llm" }, select: { config: true } });
      const storedCfg = (stored?.config as Record<string, unknown> | undefined) ?? {};
      restoreStoredSecrets(raw, storedCfg, ["apiToken", "clientSecret"], llmComparable(body.config));
    }
    const parsed = LlmConfigSchema.safeParse(raw);
    if (!parsed.success) throw new AppError(400, parsed.error.issues.map((i) => i.message).join("; "));
    const toolCalling = await llm.probeToolCalling(parsed.data as llm.LlmConfig, body.model);
    res.json({ model: body.model, toolCalling });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/:id/llm/check-tools — run the tool-calling check
// against the model this SAVED integration will chat with, and record the
// verdict on the integration (config.toolCheck) for its card. The UI fires it
// after every create/save of an llm integration. Same gate as the router.
router.post("/:id/llm/check-tools", async (req, res, next) => {
  try {
    const toolCheck = await checkLlmToolCalling(req.params.id as string, req.session?.username ?? "unknown");
    res.json(toolCheck);
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/:id/llm/regenerate-token — replace the llm
// integration's API token (rule 95(f)). The old token stops working at once;
// the new one is returned ONCE. Same grant as minting a token by hand.
router.post("/:id/llm/regenerate-token", requirePermission("apiTokens", "write"), async (req, res, next) => {
  try {
    const integration = await prisma.integration.findUnique({ where: { id: req.params.id as string } });
    if (!integration) throw new AppError(404, "Integration not found");
    if (integration.type !== "llm") throw new AppError(400, "Only AI Assistant integrations carry a provisioned API token");
    const config = integration.config as Record<string, unknown>;
    const out = await regenerateLlmToken(
      { id: integration.id, name: integration.name, config },
      req.session?.username ?? "unknown",
      req,
    ); // writes config.tokenId itself, between minting the new token and deleting the old
    res.json({ roleName: out.roleName, tokenName: out.tokenName, rawToken: out.rawToken, apiPath: "/api/v1" });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/:id/discover — manually trigger DHCP discovery
router.post("/:id/discover", async (req, res, next) => {
  try {
    await triggerDiscovery(req.params.id, req.session?.username ?? "");
    res.status(202).json({ message: "Discovery started" });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/integrations/generic-api/preview — the Generic API dialog's
// Preview tab: read the FIRST page with the form's (unsaved) config and show
// the first raw record plus the first rows as discovery would map them. A
// read: nothing is written, nothing is stored. `id` (an existing Generic API
// integration) fills in secrets the edit form left blank. Router-level gate
// (integrations:write) — the same as Test Connection, which this extends.
const GenericApiPreviewSchema = z.object({
  id:     z.string().optional(),
  config: GenericApiConfigSchema,
  limit:  z.number().int().min(1).max(50).optional().default(10),
});

router.post("/generic-api/preview", async (req, res, next) => {
  try {
    const body = GenericApiPreviewSchema.parse(req.body);
    const cfg = body.config as Record<string, unknown>;
    if (body.id) {
      const stored = await prisma.integration.findFirst({ where: { id: body.id, type: GENERIC_API_TYPE }, select: { config: true } });
      if (stored) restoreGenericApiSecrets(cfg, stored.config as Record<string, unknown>, (req.body?.config ?? {}) as Record<string, unknown>);
    }
    res.json(await genericApi.previewGenericApi(cfg as unknown as genericApi.GenericApiConfig, body.limit));
  } catch (err) {
    next(err);
  }
});

/**
 * Keep a Generic API integration's tier-3 polling methods in step with its
 * monitor queries (rule 100(i), syncGenericApiMonitorDefaults): a stream a
 * query feeds "by default" resolves to `genericapi` for this feed's assets; a
 * stream whose query went away falls back to the tier below. The first time
 * there is anything to store, the tier is seeded from the manual tier — what
 * every other integration's Monitoring tab starts from — so turning on one
 * stream does not reset every cadence to the hard floor.
 */
async function applyGenericApiMonitorDefaults(cfg: Record<string, unknown>): Promise<void> {
  const stored = cfg.monitorSettings as Record<string, unknown> | undefined;
  const seed = stored ? null : ((await getManualMonitorSettings()) as Record<string, unknown> | null);
  const next = genericApi.syncGenericApiMonitorDefaults(stored, (cfg.monitorQueries ?? []) as genericApi.GenericApiMonitorQuery[], seed);
  if (next) cfg.monitorSettings = next;
}

/**
 * Rule 112: a stored credential bound to one of the integration's device
 * classes is sent to every device of that class. Record each binding the
 * write added or changed, by the config path that names it. Never throws.
 */
async function auditIntegrationCredentialRefs(req: Request, name: string, before: unknown, after: unknown): Promise<void> {
  const uses = changedCredentialRefs(before, after).map((r) => ({
    credentialId: r.credentialId,
    destination: `the devices integration "${name}" monitors (${r.path})`,
  }));
  if (uses.length) await recordCredentialUse(credentialUseActor(req), "integration.save", uses);
}

/** Every write-only secret an integration config can carry (the update path merges all of them). */
const SECRET_CONFIG_KEYS = ["apiToken", "fortigateApiToken", "password", "clientSecret", "bindPassword"] as const;

/** The secrets Test Connection may restore from the stored row, per integration type. */
const TEST_SECRET_KEYS: Record<string, readonly string[]> = {
  fortimanager: ["apiToken", "fortigateApiToken"],
  fortigate: ["apiToken"],
  windowsserver: ["password"],
  entraid: ["clientSecret"],
  activedirectory: ["bindPassword"],
  vcenter: ["password"],
  azurearc: ["clientSecret"],
  unraid: ["apiToken"],
  truenas: ["apiToken"],
  proxmox: ["apiToken"],
  cohesity: ["apiToken", "password"],
  pure: ["apiToken", "clientSecret", "password"],
  llm: ["apiToken", "clientSecret"],
  [GENERIC_API_TYPE]: ["apiToken", "password", "clientSecret"],
  arcgis: ["apiToken", "clientSecret", "password"],
};

/**
 * A Generic API edit form leaves a stored secret blank ("leave blank to keep
 * the current one"); restore each from the stored config so a Test or a
 * Preview runs with the real credential. Only when one is stored.
 */
function restoreGenericApiSecrets(cfg: Record<string, unknown>, stored: Record<string, unknown>, incoming: Record<string, unknown>): void {
  restoreStoredSecrets(cfg, stored, ["apiToken", "password", "clientSecret"], incoming);
}

// POST /api/v1/integrations/test — test without saving (for the create form)
router.post("/test", async (req, res, next) => {
  try {
    // An Azure llm config REQUIRES its key / client secret (rule 95(j)), and
    // the Edit form sends them blank to mean "keep the stored one" — so for
    // llm the stored secrets are restored before the shape check, not after.
    if (req.body?.type === "llm" && typeof req.body?.id === "string" && req.body.config && typeof req.body.config === "object") {
      const stored = await prisma.integration.findFirst({ where: { id: req.body.id, type: "llm" }, select: { config: true } });
      const storedCfg = (stored?.config as Record<string, unknown> | undefined) ?? {};
      const cfg = req.body.config as Record<string, unknown>;
      restoreStoredSecrets(cfg, storedCfg, ["apiToken", "clientSecret"], llmComparable(cfg));
    }
    const input = CreateIntegrationSchema.parse(req.body);

    // If an existing integration id is provided, merge unmasked secrets
    // from the stored config when the form fields were left blank.
    const existingId = typeof req.body?.id === "string" ? req.body.id : null;
    if (existingId) {
      const existing = await prisma.integration.findUnique({ where: { id: existingId } });
      if (existing) {
        // A stored secret is only ever used for the integration it belongs to: an
        // id of another type must not lend its password to this host (rule 111).
        if (existing.type !== input.type) {
          throw new AppError(400, `Integration "${existing.name}" is a ${existing.type} integration, not ${input.type}`);
        }
        const stored = existing.config as Record<string, unknown>;
        const cfg = input.config as Record<string, unknown>;
        // A blank / masked secret is restored only while the destination is
        // unchanged; compared against what the form SENT, so a schema default
        // never reads as a move.
        const sentRaw = (req.body?.config ?? {}) as Record<string, unknown>;
        const sent = input.type === "llm" ? llmComparable(sentRaw) : sentRaw;
        if (input.type === "arcgis") stampArcgisLayerHosts(sent);
        restoreStoredSecrets(cfg, stored, TEST_SECRET_KEYS[input.type] ?? [], sent);
      }
    }

    // The same per-type dispatch as the stored-integration test, minus the id:
    // this is an unsaved draft (services/integrationAdapters.ts, CQ-B064).
    // Indexed by the Zod-parsed literal, so a type added to
    // CreateIntegrationSchema without an adapter does not compile.
    const result = await INTEGRATION_ADAPTERS[input.type].testConnection(input.config);

    // If this test was tied to an existing integration and passed, stamp the
    // card's last-tested fields so the UI and the discovery gate see the
    // success. We only persist on success — a failing draft-form test should
    // not tear down a previously-working integration's "ok" status.
    if (existingId && result.ok) {
      await prisma.integration.update({
        where: { id: existingId },
        data: { lastTestAt: new Date(), lastTestOk: true },
      }).catch(() => {});
    }

    res.json(result);
  } catch (err) {
    next(err);
  }
});

// ─── ArcGIS layers, read only (rule 188) ─────────────────────────────────────

/**
 * The form's config as an ArcGIS sign-in, with the stored secrets restored for
 * an existing integration (only while the destination is unchanged — rule
 * 111). The layer list is not needed to search or read a layer.
 */
async function arcgisDraftConfig(body: unknown): Promise<arcgis.ArcgisConfig> {
  const b = (body ?? {}) as { id?: unknown; config?: unknown };
  const sent = { ...(b.config && typeof b.config === "object" ? b.config : {}) } as Record<string, unknown>;
  delete sent.layers;
  const cfg: Record<string, unknown> = { ...sent };
  if (typeof b.id === "string") {
    const stored = await prisma.integration.findFirst({ where: { id: b.id, type: "arcgis" }, select: { config: true } });
    if (!stored) throw new AppError(404, "ArcGIS integration not found");
    restoreStoredSecrets(cfg, stored.config as Record<string, unknown>, TEST_SECRET_KEYS.arcgis, sent);
  }
  const parsed = ArcgisConfigSchema.safeParse(cfg);
  if (!parsed.success) throw new AppError(400, parsed.error.issues.map((i) => i.message).join("; "));
  return parsed.data;
}

/**
 * A token goes to a layer host outside the portal only once that host is in
 * the SAVED config (rule 111): searching and reading a new host's layer from
 * the form would otherwise hand the stored secret to an address the caller
 * chose. A host not yet saved is read without a token.
 */
async function arcgisConfigForUrl(body: unknown, url: string): Promise<arcgis.ArcgisConfig> {
  const cfg = await arcgisDraftConfig(body);
  const host = new URL(url).hostname.toLowerCase();
  const probe = arcgisLayers.layerHosts({ ...cfg, layers: [{ url } as arcgisLayers.ArcgisLayerConfig] });
  if (!probe.includes(host)) return cfg;
  const b = (body ?? {}) as { id?: unknown };
  const stored = typeof b.id === "string"
    ? await prisma.integration.findFirst({ where: { id: b.id, type: "arcgis" }, select: { config: true } })
    : null;
  const saved = ((stored?.config as Record<string, unknown> | undefined)?.layerHosts ?? []) as string[];
  if (saved.includes(host)) return cfg;
  return { ...cfg, authMode: "none" };
}

function arcgisFailure(err: unknown, next: (e: unknown) => void): void {
  if (err instanceof arcgis.ArcgisError) return next(new AppError(502, err.message));
  next(err);
}

// POST /api/v1/integrations/arcgis/search — { id?, config, q?, scope?, start? }
// → feature services this sign-in can see, newest first.
router.post("/arcgis/search", async (req, res, next) => {
  try {
    const q = z.object({
      q: z.string().trim().max(200).optional(),
      scope: z.enum(["org", "mine"]).optional(),
      start: z.number().int().min(1).max(10000).optional(),
    }).parse(req.body ?? {});
    const cfg = await arcgisDraftConfig(req.body);
    res.json(await arcgisLayers.searchItems(cfg, q));
  } catch (err) {
    arcgisFailure(err, next);
  }
});

// POST /api/v1/integrations/arcgis/service-layers — { id?, config, url } → the
// layers of one feature service (tables left out).
router.post("/arcgis/service-layers", async (req, res, next) => {
  try {
    const { url } = z.object({ url: z.string().trim().url().max(500) }).parse(req.body ?? {});
    const cfg = await arcgisConfigForUrl(req.body, url);
    res.json({ layers: await arcgisLayers.serviceLayers(cfg, url) });
  } catch (err) {
    arcgisFailure(err, next);
  }
});

// POST /api/v1/integrations/arcgis/read-layer — { id?, config, url, itemId?, title? }
// → the layer's description and a ready-to-add layer entry.
router.post("/arcgis/read-layer", async (req, res, next) => {
  try {
    const b = z.object({
      url: z.string().trim().url().max(500),
      itemId: z.string().trim().regex(/^[0-9a-f]{32}$/i).optional(),
      title: z.string().trim().max(120).optional(),
    }).parse(req.body ?? {});
    const cfg = await arcgisConfigForUrl(req.body, b.url);
    const layer = await arcgisLayers.readLayer(cfg, b.url);
    res.json({ layer, entry: layer.geometry ? arcgisLayers.newLayerConfig(layer, b.itemId, b.title) : null });
  } catch (err) {
    arcgisFailure(err, next);
  }
});

// POST /api/v1/integrations/arcgis/layer-types — { id?, config, url, field }
// → the field's types: values, counts, ArcGIS's names and styles (rule 188(b)).
router.post("/arcgis/layer-types", async (req, res, next) => {
  try {
    const b = z.object({
      url: z.string().trim().url().max(500),
      field: z.string().trim().min(1).max(64),
    }).parse(req.body ?? {});
    const cfg = await arcgisConfigForUrl(req.body, b.url);
    res.json(await arcgisLayers.readTypes(cfg, b.url, b.field));
  } catch (err) {
    arcgisFailure(err, next);
  }
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface ConflictEntry {
  type: "reservation";
  existing: Record<string, unknown>;
  proposed: Record<string, unknown>;
}

/**
 * Register a FortiManager or FortiGate host IP as a subnet reservation and asset.
 * If force=false, returns conflicts instead of overwriting.
 * If force=true, overwrites selected fields on the existing reservation.
 */
async function registerFortinetHost(integrationType: string, host: string, integrationName: string, force: boolean, fields: string[] = [], req?: Request) {
  if (!isValidIpAddress(host)) return { conflicts: [], created: [] };

  const subnets = await prisma.subnet.findMany();
  const matchingSubnet = subnets.find((s) => ipInCidr(host, s.cidr));

  if (!matchingSubnet && !isPrivateIpv4(host)) return { conflicts: [], created: [] };

  const conflicts: ConflictEntry[] = [];
  const created: string[] = [];
  const hostname = integrationName.toLowerCase().replace(/\s+/g, "-");
  const isFortiGate = integrationType === "fortigate";
  const productLabel = isFortiGate ? "FortiGate" : "FortiManager";
  const assetType: "firewall" | "server" = isFortiGate ? "firewall" : "server";

  // ── Reservation ──
  const proposedReservation = {
    ipAddress: host,
    hostname,
    owner: "network-team",
    projectRef: `${productLabel} Integration`,
    notes: `Auto-registered from ${productLabel} integration: ${integrationName}`,
    status: "active" as const,
    sourceType: (isFortiGate ? "fortigate" : "fortimanager") as "fortigate" | "fortimanager",
  };

  if (matchingSubnet) {
    // Exclude dns_resolved rows — they're fallback markers that defer to any
    // authoritative source. The pre-create releaseDnsResolvedAt below flips
    // the marker so the unique-on-active constraint stays satisfied.
    const existingRes = await prisma.reservation.findFirst({
      where: {
        subnetId: matchingSubnet.id,
        ipAddress: host,
        status: "active",
        NOT: { sourceType: "dns_resolved" as any },
      },
    });

    if (existingRes) {
      if (force) {
        // Re-scan F79: overwriting a reservation is a reservations edit, and
        // the reservations key's own rule applies — Full RW for any row,
        // Read-Write for the caller's own. Integrations Read-Write alone
        // never let anyone rewrite someone else's reservation.
        if (req) {
          const own = !!existingRes.createdBy && existingRes.createdBy === requestActor(req);
          const may = hasPermission(req, "reservations", "fullwrite") || (own && hasPermission(req, "reservations", "write"));
          if (!may) {
            throw new AppError(
              403,
              `Overwriting the reservation for ${host} needs Full Read-Write on Reservations${own ? "" : ` (it belongs to ${existingRes.createdBy || "another user"})`}, or Read-Write when it is your own.`,
            );
          }
        }
        // Only overwrite the fields the admin selected
        const updateData: Record<string, unknown> = {};
        const allowedFields = ["hostname", "owner", "projectRef", "notes", "status"];
        for (const f of fields) {
          if (allowedFields.includes(f) && f in proposedReservation) {
            updateData[f] = (proposedReservation as Record<string, unknown>)[f];
          }
        }
        if (Object.keys(updateData).length > 0) {
          await prisma.reservation.update({
            where: { id: existingRes.id },
            data: updateData,
          });
        }
        created.push("reservation");
      } else {
        conflicts.push({
          type: "reservation",
          existing: {
            id: existingRes.id,
            ipAddress: existingRes.ipAddress,
            hostname: existingRes.hostname,
            owner: existingRes.owner,
            projectRef: existingRes.projectRef,
            notes: existingRes.notes,
            status: existingRes.status,
            subnetCidr: matchingSubnet.cidr,
          },
          proposed: { ...proposedReservation, subnetCidr: matchingSubnet.cidr },
        });
      }
    } else if (!req || hasPermission(req, "reservations", "write")) {
      // Auto-creating the reservation is a reservations write too (F79); a
      // caller without it saves the integration but gets no reservation.
      await releaseDnsResolvedAt(matchingSubnet.id, host);
      await prisma.reservation.create({
        data: { subnetId: matchingSubnet.id, ...proposedReservation, ...(req && requestActor(req) ? { createdBy: requestActor(req) } : {}) },
      });
      created.push("reservation");
    }
  }

  // ── Asset ──
  // Standalone FortiGate: skip the placeholder. The discovery's Phase 3 owns
  // FortiGate firewall asset creation as the single source of truth — it has
  // the real serial, model, OS version, geo coordinates, and resolved mgmt
  // IP (which can differ from the user-typed `host` when the FortiGate's
  // mgmt-interface lookup returns a different address). A placeholder here
  // creates a duplicate-asset risk: if the placeholder's hostname (= the
  // integration name) and IP (= `host`) don't both match what discovery
  // resolves, `findByEntry` misses and discovery creates a second asset
  // while the placeholder sits stale with no serial/coords.
  //
  // FortiManager: keep the placeholder. The FMG server itself is a separate
  // asset (assetType="server") from any FortiGate it manages (assetType=
  // "firewall"), so there's no collision with discovery's per-FortiGate
  // asset writes.
  if (!isFortiGate) {
    const existingAsset = await prisma.asset.findFirst({ where: { ipAddress: host, assetType } });
    if (!existingAsset) {
      const proposedAsset = {
        ipAddress: host,
        hostname,
        assetType,
        status: "active" as const,
        manufacturer: "Fortinet",
        model: productLabel,
        department: "Network Security",
        notes: `Auto-registered from ${productLabel} integration: ${integrationName}`,
        tags: [integrationType, "auto-registered"],
      };
      await prisma.asset.create({ data: proposedAsset });
      created.push("asset");
    }
  }

  return { conflicts, created };
}

function stripSecret(integration: Record<string, any>) {
  const config = { ...(integration.config as Record<string, unknown>) };
  for (const field of ["apiToken", "fortigateApiToken", "password", "clientSecret", "bindPassword"]) {
    if (config[field]) config[field] = SECRET_MASK;
  }
  return { ...integration, config };
}

export default router;
