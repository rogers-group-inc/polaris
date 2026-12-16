/**
 * tests/unit/workloadStateTrigger.test.ts
 *
 * Business rule 223 — the two workload asset-state fields: `workloadState`
 * (a discovered VM's / container's running / stopped / paused / other) and
 * `containerUpdateAvailable` (the platform's own image-update check). Pinned
 * here: the vocabulary, the one query the resolver makes and what it reads,
 * NO READING for anything that is not a workload or could not answer, the
 * discovery-run anchor and cadence, the hand-off posture and the sentence.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { ruleInputSchema, FIELD_META, type Trigger } from "../../src/services/notificationTypes.js";
import { ASSET_STATE_FIELDS } from "../../src/services/notificationTypes/triggers.js";
import { resolveAssetStateReadings } from "../../src/services/notifications/readings.js";
import { compareValue } from "../../src/services/notifications/ruleModel.js";
import { triggerHandsOffWhenDeviceDown } from "../../src/services/notifications/scope.js";
import {
  streamForMetric,
  discoveryIntervalSec,
  resolveAssetCadenceSec,
  resolveScopeCadence,
} from "../../src/services/notificationCadenceService.js";
import { triggerSummary } from "../../src/utils/triggerSummary.js";

const rule = (trigger: unknown) => ({ name: "r", scope: { allAssets: true }, trigger });
const T0 = new Date(Date.UTC(2026, 11, 16, 12, 0, 0));
const T1 = new Date(Date.UTC(2026, 11, 16, 16, 0, 0));
const asset = (id: string) => ({ id, hostname: id, tags: [] }) as never;
const state = (field: string, operator = "==", value: unknown = "stopped") =>
  ({ type: "asset_state", field, operator, value }) as never;

beforeEach(() => resetDbStub());

describe("workload state fields (rule 223) — vocabulary", () => {
  it("are state fields the wizard renders as a picker", () => {
    expect(ASSET_STATE_FIELDS).toContain("workloadState");
    expect(ASSET_STATE_FIELDS).toContain("containerUpdateAvailable");
    expect(FIELD_META.workloadState).toMatchObject({ kind: "enum", values: ["running", "stopped", "paused", "other"] });
    expect(FIELD_META.containerUpdateAvailable).toMatchObject({ kind: "bool", values: ["true", "false"] });
  });

  it("validate alone and beside monitor status", () => {
    expect(ruleInputSchema.safeParse(rule({ type: "asset_state", field: "containerUpdateAvailable", operator: "==", value: "true" })).success).toBe(true);
    expect(ruleInputSchema.safeParse(rule({ type: "asset_state", field: "workloadState", operator: "!=", value: "running" })).success).toBe(true);
    const composite = {
      type: "composite", kind: "asset", op: "and",
      children: [
        { type: "asset_state", field: "workloadState", operator: "==", value: "stopped" },
        { type: "asset_state", field: "tag", operator: "==", value: "prod" },
      ],
    };
    expect(ruleInputSchema.safeParse(rule(composite)).success).toBe(true);
  });

  it("compare a stored boolean against the picker's string", () => {
    expect(compareValue(true, "==", "true")).toBe(true);
    expect(compareValue(false, "==", "true")).toBe(false);
  });

  it("freeze through an outage instead of handing off: a stopped container IS often the down device", () => {
    expect(triggerHandsOffWhenDeviceDown({ type: "asset_state", field: "workloadState", operator: "==", value: "stopped" } as Trigger)).toBe(false);
    expect(triggerHandsOffWhenDeviceDown({ type: "asset_state", field: "containerUpdateAvailable", operator: "==", value: "true" } as Trigger)).toBe(false);
  });

  it("read as sentences", () => {
    const upd = { type: "asset_state", field: "containerUpdateAvailable", operator: "==", value: "true" };
    expect(triggerSummary({ trigger: upd, value: true })).toBe("A container image update is available");
    expect(triggerSummary({ trigger: upd, value: false })).toBe("The container is up to date");
    const st = { type: "asset_state", field: "workloadState", operator: "==", value: "stopped" };
    expect(triggerSummary({ trigger: st, value: "paused" })).toBe("Workload is paused");
  });
});

describe("workload state fields (rule 223) — readings", () => {
  const row = (assetId: string, virtualization: unknown, syncedAt: Date | null = T0) => ({ assetId, syncedAt, asset: { virtualization } });

  it("reads the stored blob in ONE query over the workload source kinds, anchored on syncedAt", async () => {
    stubbed(prisma.assetSource.findMany).mockResolvedValue([
      row("c1", { role: "container", state: "stopped", updateAvailable: true }),
      row("v1", { role: "vm", state: "running" }),
    ]);
    const out = await resolveAssetStateReadings(state("workloadState"), [asset("c1"), asset("v1"), asset("sw1")]);
    expect(prisma.assetSource.findMany).toHaveBeenCalledTimes(1);
    const where = stubbed(prisma.assetSource.findMany).mock.calls[0]![0].where;
    expect(where.assetId).toEqual({ in: ["c1", "v1", "sw1"] });
    expect(where.sourceKind.in).toEqual(expect.arrayContaining(["unraid-container", "unraid-vm", "truenas-app", "proxmox-lxc", "proxmox-qemu"]));
    expect(where.sourceKind.in).not.toContain("unraid-host");
    expect(out).toEqual([
      expect.objectContaining({ assetId: "c1", value: "stopped", readingAt: T0 }),
      expect.objectContaining({ assetId: "v1", value: "running", readingAt: T0 }),
    ]);
  });

  it("asks only container kinds for the update flag", async () => {
    stubbed(prisma.assetSource.findMany).mockResolvedValue([row("c1", { role: "container", state: "running", updateAvailable: true })]);
    const out = await resolveAssetStateReadings(state("containerUpdateAvailable", "==", "true"), [asset("c1")]);
    const kinds: string[] = stubbed(prisma.assetSource.findMany).mock.calls[0]![0].where.sourceKind.in;
    expect(kinds).toEqual(expect.arrayContaining(["unraid-container", "truenas-app", "proxmox-lxc"]));
    expect(kinds.some((k) => k.endsWith("-vm") || k === "proxmox-qemu")).toBe(false);
    expect(out).toEqual([expect.objectContaining({ assetId: "c1", value: true })]);
  });

  it("gives NO READING when the platform could not say, or the blob is not a workload's", async () => {
    stubbed(prisma.assetSource.findMany).mockResolvedValue([
      row("lxc", { role: "container", state: "running", updateAvailable: null }), // Proxmox never answers
      row("vm", { role: "vm", state: "running", updateAvailable: true }),           // a VM has no image update
      row("odd", { role: "container", state: "EXITED" }),                           // not one of the four
      row("none", null),
    ]);
    const ids = ["lxc", "vm", "odd", "none"].map(asset);
    expect(await resolveAssetStateReadings(state("containerUpdateAvailable", "==", "true"), ids)).toEqual([]);
    const st = await resolveAssetStateReadings(state("workloadState"), ids);
    expect(st.map((r) => r.assetId)).toEqual(["lxc", "vm"]);
  });

  it("keeps the newest-synced source when an asset carries two", async () => {
    stubbed(prisma.assetSource.findMany).mockResolvedValue([
      row("c1", { role: "container", state: "running" }, T0),
      row("c1", { role: "container", state: "stopped" }, T1),
    ]);
    const out = await resolveAssetStateReadings(state("workloadState"), [asset("c1")]);
    expect(out).toEqual([expect.objectContaining({ assetId: "c1", value: "stopped", readingAt: T1 })]);
  });

  it("makes no query for an empty scope", async () => {
    expect(await resolveAssetStateReadings(state("workloadState"), [])).toEqual([]);
    expect(prisma.assetSource.findMany).not.toHaveBeenCalled();
  });
});

describe("workload state fields (rule 223) — cadence", () => {
  it("count holds in discovery runs", () => {
    expect(streamForMetric("workloadState")).toBe("discovery");
    expect(streamForMetric("containerUpdateAvailable")).toBe("discovery");
  });

  it("converts the integration's pollInterval hours to seconds, refusing nonsense", () => {
    expect(discoveryIntervalSec(4)).toBe(14_400);
    expect(discoveryIntervalSec(1)).toBe(3600);
    for (const bad of [0, -1, null, undefined, Number.NaN]) expect(discoveryIntervalSec(bad as never)).toBeNull();
  });

  it("resolves one device's cadence from its discovering integration", async () => {
    stubbed(prisma.asset.findUnique).mockResolvedValue({ discoveredByIntegration: { pollInterval: 6 } });
    expect(await resolveAssetCadenceSec("c1", "workloadState")).toBe(21_600);
    stubbed(prisma.asset.findUnique).mockResolvedValue({ discoveredByIntegration: null });
    expect(await resolveAssetCadenceSec("c1", "workloadState")).toBeNull();
  });

  it("summarizes a scope's discovery intervals and counts only discovered devices", async () => {
    stubbed(prisma.asset.findMany)
      .mockResolvedValueOnce([{ id: "c1" }, { id: "c2" }, { id: "x" }]) // loadScopeAssetIds
      .mockResolvedValueOnce([
        { discoveredByIntegration: { pollInterval: 4 } },
        { discoveredByIntegration: { pollInterval: 4 } },
        { discoveredByIntegration: null },
      ]);
    const c = await resolveScopeCadence({ allAssets: true } as never, "containerUpdateAvailable");
    expect(c).toMatchObject({ stream: "discovery", mode: 14_400, min: 14_400, max: 14_400, assetCount: 2 });
  });
});
