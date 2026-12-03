/**
 * tests/unit/burstPingNames.test.ts
 *
 * fping and ping are handed ADDRESSES, never names.
 *
 * Found on a production install, 2026-12-03: ten device names that failed
 * slowly in DNS made fping spend 75 s resolving before it sent a packet. The
 * wall-clock ceiling killed it with nothing printed, so every 500-host chunk
 * fell back to one `ping` process per host, per sweep, per monitor. Starting
 * those processes took 40% of the monitor's main thread; database pool
 * checkouts timed out behind them and the fleet's samples stopped being saved.
 *
 * So the process boundary is what these tests pin: what argv fping and ping
 * are started with, and that a result comes back under the name the caller
 * passed in.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

const h = vi.hoisted(() => ({
  spawned: [] as Array<{ cmd: string; args: string[] }>,
  /** What the fake fping prints for its targets; null = print nothing. */
  fpingPrints: true as boolean,
}));

vi.mock("node:child_process", () => ({
  spawn: (cmd: string, args: string[]) => {
    h.spawned.push({ cmd, args });
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (cmd === "fping") {
        // Targets follow the seven option pairs: -q, then six "-x value".
        const targets = args.slice(13);
        if (h.fpingPrints) {
          child.stderr.emit("data", targets.map((t) => `${t} : xmt/rcv/%loss = 5/5/0%, min/avg/max = 0.10/0.20/0.30`).join("\n"));
        } else {
          child.stderr.emit("data", "fping: something went wrong\n");
        }
      } else {
        child.stdout.emit("data", "5 packets transmitted, 5 received, 0% packet loss, time 804ms\nrtt min/avg/max/mdev = 0.1/0.2/0.3/0.0 ms\n");
      }
      child.emit("close", 0);
    });
    return child;
  },
}));

vi.mock("../../src/utils/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { burstPing, __setNameLookupForTests } from "../../src/utils/burstPing.js";
import { logger } from "../../src/utils/logger.js";

const NAMES: Record<string, string> = { "pve1.lab": "10.77.0.11", "alias.lab": "10.77.0.11" };

beforeEach(() => {
  h.spawned.length = 0;
  h.fpingPrints = true;
  vi.mocked(logger.warn).mockClear();
  __setNameLookupForTests(async (name) => {
    const address = NAMES[name];
    if (!address) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" });
    return { address };
  });
});

afterEach(() => { __setNameLookupForTests(null); });

describe("burstPing — names never reach the ping tools", () => {
  it("starts fping with addresses only, and answers under the caller's names", async () => {
    const got = await burstPing(["10.0.0.1", "pve1.lab", "no-such-host"], { backend: "fping" });

    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]!.cmd).toBe("fping");
    expect(h.spawned[0]!.args.slice(13).sort()).toEqual(["10.0.0.1", "10.77.0.11"]);

    expect(got.get("10.0.0.1")).toEqual({ sent: 5, received: 5, avgRttMs: 0.2 });
    expect(got.get("pve1.lab")).toEqual({ sent: 5, received: 5, avgRttMs: 0.2 });
    // Never attempted, so absent — not a 100% loss reading.
    expect(got.has("no-such-host")).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("pings an address two targets share once, and answers both", async () => {
    const got = await burstPing(["pve1.lab", "alias.lab", "10.77.0.11"], { backend: "fping" });
    expect(h.spawned[0]!.args.slice(13)).toEqual(["10.77.0.11"]);
    expect(Array.from(got.keys()).sort()).toEqual(["10.77.0.11", "alias.lab", "pve1.lab"]);
  });

  it("starts nothing when no target has an address", async () => {
    const got = await burstPing(["no-such-host", "also-missing"], { backend: "fping" });
    expect(got.size).toBe(0);
    expect(h.spawned).toHaveLength(0);
  });

  it("hands the per-host fallback addresses too", async () => {
    const got = await burstPing(["pve1.lab", "no-such-host", "10.0.0.1"], { backend: "ping" });
    expect(h.spawned.every((s) => s.cmd === "ping")).toBe(true);
    expect(h.spawned.map((s) => s.args[s.args.length - 1]).sort()).toEqual(["10.0.0.1", "10.77.0.11"]);
    expect(got.has("pve1.lab")).toBe(true);
    expect(got.has("no-such-host")).toBe(false);
  });

  it("says what fping printed when a chunk produces no summaries", async () => {
    h.fpingPrints = false;
    const got = await burstPing(["10.0.0.1"], { backend: "fping" });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0]![0]).toMatchObject({
      targets: 1, timedOut: false, spawnFailed: false, exitCode: 0, fpingSaid: "fping: something went wrong",
    });
    // The fallback still measures the host.
    expect(got.get("10.0.0.1")?.sent).toBe(5);
  });
});
