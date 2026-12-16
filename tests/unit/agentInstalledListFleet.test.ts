/**
 * tests/unit/agentInstalledListFleet.test.ts
 *
 * The Agents tab's "Installed Polaris Agents" slide-in and the Maintenance
 * card's out-of-date summary list the agent FLEET, which excludes a host whose
 * asset is decommissioned — the same filter upgradeAllOutdated applies
 * (agentUpgradeSkipDown.test.ts), so the list never shows a different set of
 * hosts from the one Upgrade all acts on.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/agentBuildService.js", () => ({
  getInventory: async () => ({ manifest: { currentVersion: "0.19.0" } }),
}));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

const { default: router } = await import("../../src/api/routes/serverSettings.js");
const app = express();
app.use(express.json());
app.use("/", router);
// Surface a thrown error as a 500 body so a failing route says why.
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message ?? err) }));

beforeEach(() => {
  resetDbStub();
  stubbed(prisma.managedAgent.findMany).mockResolvedValue([]);
});

const FLEET = { asset: { status: { not: "decommissioned" } } };

describe("installed agents exclude decommissioned hosts", () => {
  it("GET /agents/installed asks only for agents on non-decommissioned assets", async () => {
    const r = await request(app).get("/agents/installed");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(stubbed(prisma.managedAgent.findMany).mock.calls[0][0].where).toEqual(FLEET);
  });

  it("GET /agents/installed-summary counts only the same fleet", async () => {
    const r = await request(app).get("/agents/installed-summary");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(stubbed(prisma.managedAgent.findMany).mock.calls[0][0].where).toEqual(FLEET);
  });
});
