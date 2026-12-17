/**
 * tests/unit/arcOnboardInstall.test.ts
 *
 * The agent-install follow-up of an Arc onboarding run: once a machine's
 * onboarding script finishes with exit 0, Polaris installs the agent on it
 * over the managed deployment key. Pinned here: nothing installs before the
 * script succeeds, a failed script is never installed on, each platform gets
 * its own managed credential, a machine with no asset is skipped with a
 * reason, and a server that cannot install refuses up front.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  integrations: [] as any[],
  sources: [] as Array<{ externalId: string; assetId: string }>,
  roster: [] as any[],
  results: new Map<string, any>(),
  preflight: null as string | null,
  bulkInstallAgents: vi.fn(),
  credentialIds: { windows: "cred-win", linux: "cred-lin" } as Record<string, string | null>,
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    integration: {
      findUnique: vi.fn(async ({ where }: any) => h.integrations.find((i) => i.id === where.id) ?? null),
      findMany: vi.fn(async () => h.integrations),
    },
    assetSource: {
      findMany: vi.fn(async ({ where }: any) =>
        h.sources.filter((s) => where.externalId.in.includes(s.externalId))),
    },
  },
}));

vi.mock("../../src/services/eventLogService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";

vi.mock("../../src/services/azureArcService.js", () => ({
  listRunCommandTargets: vi.fn(async () => h.roster),
  dispatchRunCommand: vi.fn(async (_c: any, targets: any[]) =>
    targets.map((t: any) => ({ armId: t.armId, name: t.name, dispatched: true }))),
  readRunCommandResult: vi.fn(async (_c: any, t: any) => h.results.get(t.name) ?? { executionState: "Running", provisioningState: "Succeeded", exitCode: null }),
}));

vi.mock("../../src/services/windowsSshOnboardingService.js", () => ({
  getOnboardingScript: vi.fn(async (platform: string) => ({ platform, script: `${platform}-script` })),
  getOnboardingState: vi.fn(async () => ({ credentialIds: h.credentialIds })),
}));

vi.mock("../../src/services/agentInstallService.js", () => ({
  agentInstallPreflight: vi.fn(async () => h.preflight),
  bulkInstallAgents: h.bulkInstallAgents,
}));

import {
  runOnboardingOnMachines,
  getAgentInstallState,
  _awaitFollowUpsForTests,
  _setFollowUpTimingForTests,
} from "../../src/services/arcPublishService.js";

const INT_ID = "11111111-1111-1111-1111-111111111111";
const done = { executionState: "Succeeded", provisioningState: "Succeeded", exitCode: 0 };

function machine(name: string, osType = "linux") {
  return {
    armId: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.HybridCompute/machines/${name}`,
    name, subscriptionId: "s", resourceGroup: "rg", azureRegion: "eastus", osType, status: "Connected",
  };
}
const armLower = (m: any) => m.armId.toLowerCase();

beforeEach(() => {
  resetEventLogStub();
  h.integrations = [{ id: INT_ID, name: "Corp Arc", type: "azurearc", config: { allowRunCommand: true } }];
  h.sources = [];
  h.roster = [];
  h.results.clear();
  h.preflight = null;
  h.credentialIds = { windows: "cred-win", linux: "cred-lin" };
  h.bulkInstallAgents.mockReset().mockImplementation(async () => ({ requested: 0, kicked: 0, retried: 0, skipped: [] }));
  _setFollowUpTimingForTests({ everyMs: 1, ceilingMs: 200 });
});

describe("Arc onboarding → agent install follow-up", () => {
  it("does nothing unless asked", async () => {
    h.roster = [machine("a")];
    h.results.set("a", done);
    const r = await runOnboardingOnMachines(INT_ID, [h.roster[0].armId], "op");
    await _awaitFollowUpsForTests();
    expect(r.agentInstall).toEqual({ requested: false, following: false });
    expect(h.bulkInstallAgents).not.toHaveBeenCalled();
    expect(getAgentInstallState(INT_ID, h.roster[0].armId)).toBeNull();
  });

  it("installs once the script succeeds, with each platform's managed credential", async () => {
    const lin = machine("lin", "linux");
    const win = machine("win", "windows");
    h.roster = [lin, win];
    h.sources = [{ externalId: armLower(lin), assetId: "asset-lin" }, { externalId: armLower(win), assetId: "asset-win" }];
    h.results.set("lin", done);
    h.results.set("win", done);

    const r = await runOnboardingOnMachines(INT_ID, [lin.armId, win.armId], "op", { installAgent: true });
    expect(r.agentInstall).toEqual({ requested: true, following: true });
    expect(getAgentInstallState(INT_ID, lin.armId)).toEqual({ state: "waiting" });
    await _awaitFollowUpsForTests();

    const calls = h.bulkInstallAgents.mock.calls.map((c) => c[0]);
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ assetIds: ["asset-win"], sshCredentialId: "cred-win", actor: "op" }),
      expect.objectContaining({ assetIds: ["asset-lin"], sshCredentialId: "cred-lin", actor: "op" }),
    ]));
    // Never WinRM: the onboarding authorized an SSH key.
    for (const c of calls) expect(c.winrmCredentialId).toBeUndefined();
    expect(getAgentInstallState(INT_ID, lin.armId)).toEqual({ state: "installing" });
    expect(getAgentInstallState(INT_ID, win.armId.toUpperCase())).toEqual({ state: "installing" });
  });

  it("never installs on a machine whose script failed", async () => {
    const m = machine("bad");
    h.roster = [m];
    h.sources = [{ externalId: armLower(m), assetId: "asset-bad" }];
    h.results.set("bad", { executionState: "Failed", provisioningState: "Succeeded", exitCode: 1 });

    await runOnboardingOnMachines(INT_ID, [m.armId], "op", { installAgent: true });
    await _awaitFollowUpsForTests();
    expect(h.bulkInstallAgents).not.toHaveBeenCalled();
    expect(getAgentInstallState(INT_ID, m.armId)).toMatchObject({ state: "skipped", detail: expect.stringMatching(/did not succeed.*exit 1/) });
  });

  it("treats a Succeeded state with a non-zero exit as a failure", async () => {
    const m = machine("nz");
    h.roster = [m];
    h.sources = [{ externalId: armLower(m), assetId: "asset-nz" }];
    h.results.set("nz", { executionState: "Succeeded", provisioningState: "Succeeded", exitCode: 3 });
    await runOnboardingOnMachines(INT_ID, [m.armId], "op", { installAgent: true });
    await _awaitFollowUpsForTests();
    expect(h.bulkInstallAgents).not.toHaveBeenCalled();
  });

  it("skips a machine with no Polaris asset, with a reason", async () => {
    const m = machine("orphan");
    h.roster = [m];
    h.results.set("orphan", done);
    await runOnboardingOnMachines(INT_ID, [m.armId], "op", { installAgent: true });
    await _awaitFollowUpsForTests();
    expect(h.bulkInstallAgents).not.toHaveBeenCalled();
    expect(getAgentInstallState(INT_ID, m.armId)).toMatchObject({ state: "skipped", detail: expect.stringMatching(/no Polaris asset/) });
  });

  it("carries the installer's own skip reason through (e.g. an active agent)", async () => {
    const m = machine("has-agent");
    h.roster = [m];
    h.sources = [{ externalId: armLower(m), assetId: "asset-1" }];
    h.results.set("has-agent", done);
    h.bulkInstallAgents.mockResolvedValue({
      requested: 1, kicked: 0, retried: 0,
      skipped: [{ assetId: "asset-1", hostname: "h", reason: "agent already installed (status=active)" }],
    });
    await runOnboardingOnMachines(INT_ID, [m.armId], "op", { installAgent: true });
    await _awaitFollowUpsForTests();
    expect(getAgentInstallState(INT_ID, m.armId)).toEqual({ state: "skipped", detail: "agent already installed (status=active)" });
  });

  it("refuses to follow up when the server cannot install an agent, but still runs the script", async () => {
    const m = machine("a");
    h.roster = [m];
    h.preflight = "No agent binaries available";
    const r = await runOnboardingOnMachines(INT_ID, [m.armId], "op", { installAgent: true });
    expect(r.dispatched).toBe(1);
    expect(r.agentInstall).toEqual({ requested: true, following: false, reason: "No agent binaries available" });
    await _awaitFollowUpsForTests();
    expect(getAgentInstallState(INT_ID, m.armId)).toBeNull();
  });

  it("gives up at the ceiling on a script that never finishes", async () => {
    const m = machine("slow");
    h.roster = [m];
    h.sources = [{ externalId: armLower(m), assetId: "asset-slow" }];
    _setFollowUpTimingForTests({ everyMs: 1, ceilingMs: 5 });
    await runOnboardingOnMachines(INT_ID, [m.armId], "op", { installAgent: true });
    await _awaitFollowUpsForTests();
    expect(h.bulkInstallAgents).not.toHaveBeenCalled();
    expect(getAgentInstallState(INT_ID, m.armId)).toMatchObject({ state: "skipped", detail: expect.stringMatching(/had not finished/) });
  });

  it("writes one summary Event when the follow-up ends", async () => {
    const m = machine("a");
    h.roster = [m];
    h.sources = [{ externalId: armLower(m), assetId: "asset-a" }];
    h.results.set("a", done);
    await runOnboardingOnMachines(INT_ID, [m.armId], "op", { installAgent: true });
    await _awaitFollowUpsForTests();
    const ev = eventLog.logEvent.mock.calls.map((c: any[]) => c[0]).filter((e: any) => e.action === "arc.onboarding_agent_install");
    expect(ev).toHaveLength(1);
    expect(ev[0].details).toMatchObject({ installing: 1, skipped: 0, notAttempted: 0 });
  });
});
