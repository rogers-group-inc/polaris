/**
 * tests/unit/agentUpgradeAvailable.test.ts — the agent card's Upgrade button
 * is drawn only when startUpgrade would have something to push: an
 * upgradeable status, a manifest with a binary for the agent's platform, and
 * a version the agent is not already running.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const fsm = vi.hoisted(() => ({ readFile: vi.fn() }));
vi.mock("node:fs/promises", async (orig) => ({ ...(await orig<typeof import("node:fs/promises")>()), readFile: fsm.readFile }));

import { agentUpgradeAvailable } from "../../src/services/agentInstallService.js";

const manifest = { currentVersion: "0.30.0", minimumCompatible: "0.1.0", binaries: { "windows-amd64": "polaris-agent-windows-amd64.exe" } };
const row = { installStatus: "active", agentVersion: "0.29.3", osPlatform: "windows", arch: "amd64" };

beforeEach(() => {
  fsm.readFile.mockReset();
  fsm.readFile.mockResolvedValue(JSON.stringify(manifest));
});

describe("agentUpgradeAvailable", () => {
  it("is true when the agent lags the built version", async () => {
    expect(await agentUpgradeAvailable(row)).toBe(true);
  });
  it("is false when the agent already runs the built version", async () => {
    expect(await agentUpgradeAvailable({ ...row, agentVersion: "0.30.0" })).toBe(false);
  });
  it("is false with no manifest (nothing built yet)", async () => {
    fsm.readFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    expect(await agentUpgradeAvailable(row)).toBe(false);
  });
  it("is false when no binary was built for the agent's platform", async () => {
    expect(await agentUpgradeAvailable({ ...row, osPlatform: "linux", arch: "arm64" })).toBe(false);
  });
  it("is false from a status an upgrade may not start from", async () => {
    expect(await agentUpgradeAvailable({ ...row, installStatus: "uninstalling" })).toBe(false);
  });
  it("is true for upgrade_failed — the Retry Upgrade path", async () => {
    expect(await agentUpgradeAvailable({ ...row, installStatus: "upgrade_failed" })).toBe(true);
  });
});
