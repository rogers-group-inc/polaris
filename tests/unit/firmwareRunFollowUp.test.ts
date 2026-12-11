/**
 * tests/unit/firmwareRunFollowUp.test.ts — what happens to a firmware run
 * after it ended: the Recent Upgrades "Add notes" addendum (appended to the
 * asset's Notes, logged on the run) and business rule 221's daily re-check of
 * a failed / unverified run.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  runs: [] as Row[],
  assets: [] as Row[],
  primaries: [] as Row[],
  events: [] as Row[],
}));

vi.mock("../../src/services/eventLogService.js", () => ({ logEvent: async (e: Row) => { state.events.push(e); } }));
vi.mock("../../src/db.js", () => {
  const runModel = {
    findMany: async (q: { where: Row; take?: number }) => {
      const cutoff = ((q.where.OR as Row[])[0]!.finishedAt as { lte: Date }).lte;
      return state.runs.filter((r) => ["failed", "unverified"].includes(r.status as string) && !r.recheckEndedAt && r.finishedAt
        && (r.recheckLastAt ? (r.recheckLastAt as Date) <= cutoff : (r.finishedAt as Date) <= cutoff));
    },
    findUnique: async (q: { where: { id: string } }) => state.runs.find((r) => r.id === q.where.id) ?? null,
    update: async (q: { where: { id: string }; data: Row }) => { Object.assign(state.runs.find((r) => r.id === q.where.id)!, q.data); },
    groupBy: async () => {
      const max = new Map<string, Date>();
      for (const r of state.runs) {
        const prev = max.get(r.assetId as string);
        if (!prev || (r.startedAt as Date) > prev) max.set(r.assetId as string, r.startedAt as Date);
      }
      return [...max].map(([assetId, startedAt]) => ({ assetId, _max: { startedAt } }));
    },
  };
  const assetModel = {
    findMany: async () => state.assets,
    findUnique: async (q: { where: { id: string } }) => state.assets.find((a) => a.id === q.where.id) ?? null,
    update: async (q: { where: { id: string }; data: Row }) => { Object.assign(state.assets.find((a) => a.id === q.where.id)!, q.data); },
  };
  const tx = { $queryRaw: async () => [], firmwareUpgradeRun: runModel, asset: assetModel };
  return {
    prisma: {
      firmwareUpgradeRun: runModel,
      asset: assetModel,
      firmwareImage: { findMany: async () => state.primaries },
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  };
});

import {
  recheckVerdict, recheckLogLine, runNoteAddendum, appendToNotes, recheckFirmwareRuns, addRunNoteToAsset,
} from "../../src/services/firmwareRunFollowUpService.js";
import type { PrimaryImageLite } from "../../src/services/firmwareRepositoryService.js";

function primary(label: string, over: Partial<PrimaryImageLite> = {}): PrimaryImageLite {
  const [maj, min, pat] = label.split(".").map(Number);
  return {
    manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF", platform: "S108FF",
    versionMajor: maj!, versionMinor: min!, versionPatch: pat!, build: null, versionLabel: label,
    uploadedAt: new Date("2026-12-01T00:00:00Z"), ...over,
  };
}
const asset = (osVersion: string | null) => ({
  osVersion, manufacturer: "Fortinet", assetType: "switch", model: "FortiSwitch S108FF", serialNumber: "S108FFTF23000001",
});

describe("recheckVerdict (rule 221)", () => {
  const run = { toVersion: "7.4.10" };

  it("reverifies when the device now reports the target", () => {
    expect(recheckVerdict(run, asset("7.4.10 build2800"), [primary("7.4.10")], false)).toEqual({ kind: "reverified", reported: "7.4.10 build2800" });
  });

  it("keeps checking while the target is still the primary and the device is not there", () => {
    expect(recheckVerdict(run, asset("7.2.7"), [primary("7.4.10")], false)).toEqual({ kind: "still", reported: "7.2.7", primaryLabel: "7.4.10" });
  });

  it("stops when the primary moved — higher or lower — or there is none", () => {
    expect(recheckVerdict(run, asset("7.2.7"), [primary("7.4.11")], false)).toEqual({ kind: "primary-changed", primaryLabel: "7.4.11" });
    expect(recheckVerdict(run, asset("7.2.7"), [primary("7.4.9")], false)).toEqual({ kind: "primary-changed", primaryLabel: "7.4.9" });
    expect(recheckVerdict(run, asset("7.2.7"), [], false)).toEqual({ kind: "primary-changed", primaryLabel: null });
  });

  it("the device reaching the target wins over a changed primary", () => {
    expect(recheckVerdict(run, asset("7.4.10"), [primary("7.6.0")], false).kind).toBe("reverified");
  });

  it("a later run on the device supersedes this one, before anything else", () => {
    expect(recheckVerdict(run, asset("7.4.10"), [primary("7.4.10")], true)).toEqual({ kind: "superseded" });
  });

  it("an unreadable target stops; an unreadable device version keeps checking", () => {
    expect(recheckVerdict({ toVersion: "unknown" }, asset("7.2.7"), [primary("7.4.10")], false)).toEqual({ kind: "no-version" });
    expect(recheckVerdict(run, asset(null), [primary("7.4.10")], false).kind).toBe("still");
  });

  it("every verdict has a log line", () => {
    expect(recheckLogLine(run, { kind: "still", reported: null, primaryLabel: "7.4.10" }).msg).toContain("no readable version");
    expect(recheckLogLine(run, { kind: "primary-changed", primaryLabel: "7.4.11" }).msg).toContain("re-checks stopped");
  });
});

describe("Add notes addendum", () => {
  const run = { fromVersion: "7.2.7", toVersion: "7.4.10", status: "failed", startedAt: new Date(2026, 11, 1, 9, 5) };

  it("heads the text with when, who and which run", () => {
    expect(runNoteAddendum(run, "Console showed a bad flash.", "dana", new Date(2026, 11, 11, 14, 3)))
      .toBe("[2026-12-11 14:03 · dana] Firmware upgrade 7.2.7 → 7.4.10 (failed, started 2026-12-01 09:05)\nConsole showed a bad flash.");
  });

  it("appends after a blank line, or stands alone on empty notes", () => {
    expect(appendToNotes("Rack 4\n\n", "X")).toBe("Rack 4\n\nX");
    expect(appendToNotes(null, "X")).toBe("X");
    expect(appendToNotes("   ", "X")).toBe("X");
  });
});

describe("recheckFirmwareRuns + addRunNoteToAsset", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;

  beforeEach(() => {
    state.events = [];
    state.primaries = [primary("7.4.10")];
    state.assets = [
      { id: "a1", hostname: "SW-1", ipAddress: "10.0.0.1", notes: "Rack 4", ...asset("7.4.10 build2800") },
      { id: "a2", hostname: "SW-2", ipAddress: "10.0.0.2", notes: null, ...asset("7.2.7") },
    ];
    state.runs = [
      { id: "r1", assetId: "a1", fromVersion: "7.2.7", toVersion: "7.4.10", status: "unverified", startedAt: new Date(now.getTime() - 3 * day), finishedAt: new Date(now.getTime() - 2 * day), recheckLastAt: null, recheckEndedAt: null, log: [] },
      { id: "r2", assetId: "a2", fromVersion: "7.2.7", toVersion: "7.4.10", status: "failed", startedAt: new Date(now.getTime() - 3 * day), finishedAt: new Date(now.getTime() - 2 * day), recheckLastAt: null, recheckEndedAt: null, log: [] },
    ];
  });

  it("marks a run that reached its target succeeded, logs every check, and waits 24 h before the next", async () => {
    const out = await recheckFirmwareRuns(now);
    expect(out).toEqual({ checked: 2, reverified: 1, stopped: 0 });
    const [r1, r2] = state.runs;
    expect(r1).toMatchObject({ status: "succeeded", result: "reverified", verifiedVersion: "7.4.10 build2800", recheckEndReason: "reverified" });
    expect((r1!.log as Row[])[0]!.msg).toContain("marked succeeded");
    expect(r2).toMatchObject({ status: "failed", recheckLastAt: now, recheckEndedAt: null });
    expect((r2!.log as Row[])[0]!.msg).toContain("checking again in 24 h");
    expect(state.events.map((e) => e.action)).toEqual(["firmware.upgrade_reverified"]);

    // An hour later nothing is due.
    expect((await recheckFirmwareRuns(new Date(now.getTime() + 60 * 60 * 1000))).checked).toBe(0);

    // A day later the primary has moved on: the re-checks stop, and say so.
    state.primaries = [primary("7.4.11")];
    const later = await recheckFirmwareRuns(new Date(now.getTime() + day));
    expect(later).toEqual({ checked: 1, reverified: 0, stopped: 1 });
    expect(r2).toMatchObject({ status: "failed", recheckEndReason: "primary-changed" });
    expect((r2!.log as Row[])[1]!.msg).toContain("now 7.4.11, not 7.4.10");
    expect((await recheckFirmwareRuns(new Date(now.getTime() + 3 * day))).checked).toBe(0);
  });

  it("appends the note to the asset's Notes and logs it on the run", async () => {
    const out = await addRunNoteToAsset({ assetId: "a1", runId: "r1", text: "  Bench-tested OK.  ", actor: "dana", now });
    expect(out.notes.startsWith("Rack 4\n\n[")).toBe(true);
    expect(out.notes.endsWith("\nBench-tested OK.")).toBe(true);
    expect(state.assets[0]!.notes).toBe(out.notes);
    expect((state.runs[0]!.log as Row[])[0]!.msg).toBe("note added to the asset's Notes by dana: Bench-tested OK.");
    expect(state.events[0]).toMatchObject({ action: "firmware.run_note_added", resourceId: "a1" });
  });

  it("refuses another asset's run and an empty note", async () => {
    await expect(addRunNoteToAsset({ assetId: "a2", runId: "r1", text: "x", actor: "dana" })).rejects.toMatchObject({ httpStatus: 404 });
    await expect(addRunNoteToAsset({ assetId: "a1", runId: "r1", text: "   ", actor: "dana" })).rejects.toMatchObject({ httpStatus: 400 });
  });
});
