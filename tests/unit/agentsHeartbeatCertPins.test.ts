/**
 * tests/unit/agentsHeartbeatCertPins.test.ts — POST /agents/heartbeat stores the
 * pin set the agent reports (agent ≥0.32.1) and clears the "missed a
 * certificate change" mark: a heartbeat proves the agent can complete a TLS
 * handshake with the cert being served.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
// The router mounts the bearer gate and rate limiter itself; stand the gate in
// for an agent that authenticated as ma-1.
vi.mock("../../src/api/middleware/auth.js", async (orig) => ({
  ...(await orig<object>()),
  requireAgentBearer: (req: { managedAgent?: unknown }, _res: unknown, next: () => void) => {
    req.managedAgent = { managedAgentId: "ma-1", assetId: "asset-1" };
    next();
  },
}));
vi.mock("../../src/api/middleware/rateLimits.js", async (orig) => ({
  ...(await orig<object>()),
  agentApiLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { agentsRouter } from "../../src/api/routes/agents.js";

const PIN_A = "sha256:" + "a".repeat(64);
const PIN_B = "sha256:" + "B".repeat(64);

function app() {
  const a = express();
  a.use(express.json());
  a.use("/", agentsRouter);
  a.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((err as { name?: string }).name === "ZodError" ? 400 : 500).json({ error: err.message });
  });
  return a;
}

beforeEach(() => {
  resetDbStub();
  stubbed(prisma.managedAgent.update).mockResolvedValue({});
  stubbed(prisma.asset.findUnique).mockResolvedValue(null);
});

describe("POST /heartbeat cert pins", () => {
  it("stores the reported pin set, lower-cased, with its time, and clears missedCertChangeAt", async () => {
    const res = await request(app()).post("/heartbeat").send({ agentVersion: "0.32.1", certPins: `${PIN_A},${PIN_B}` });
    expect(res.status).toBe(200);
    const data = stubbed(prisma.managedAgent.update).mock.calls[0][0].data;
    expect(data.reportedCertPins).toEqual([PIN_A, PIN_B.toLowerCase()]);
    expect(data.reportedCertPinsAt).toBeInstanceOf(Date);
    expect(data.missedCertChangeAt).toBeNull();
  });

  it("an older agent that sends no certPins leaves the reported set alone but still clears the mark", async () => {
    await request(app()).post("/heartbeat").send({ agentVersion: "0.31.0" });
    const data = stubbed(prisma.managedAgent.update).mock.calls[0][0].data;
    expect(data).not.toHaveProperty("reportedCertPins");
    expect(data.missedCertChangeAt).toBeNull();
  });

  it("refuses a certPins value that is not a list of sha256 pins", async () => {
    const res = await request(app()).post("/heartbeat").send({ certPins: "sha256:zz;rm -rf" });
    expect(res.status).toBe(400);
    expect(prisma.managedAgent.update).not.toHaveBeenCalled();
  });
});
