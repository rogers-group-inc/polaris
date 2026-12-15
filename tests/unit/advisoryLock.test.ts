/**
 * withTryAdvisoryLock — runs the function only when the session lock is won,
 * always unlocks and closes the side connection, and runs uncoordinated when
 * there is no database URL.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ url: "postgres://x", locked: true, calls: [] as string[] }));

vi.mock("../../src/utils/dbConnections.js", () => ({ getDirectDatabaseUrl: () => m.url }));
vi.mock("pg", () => ({
  default: {
    Client: class {
      async connect() { m.calls.push("connect"); }
      async query(sql: string) {
        m.calls.push(sql.includes("unlock") ? "unlock" : "trylock");
        return { rows: [{ locked: m.locked }] };
      }
      async end() { m.calls.push("end"); }
    },
  },
}));

const { withTryAdvisoryLock } = await import("../../src/utils/advisoryLock.js");

beforeEach(() => { m.url = "postgres://x"; m.locked = true; m.calls = []; });

describe("withTryAdvisoryLock", () => {
  it("runs the function under the lock, then unlocks and closes", async () => {
    const r = await withTryAdvisoryLock(1, 2, async () => { m.calls.push("fn"); return 42; });
    expect(r).toBe(42);
    expect(m.calls).toEqual(["connect", "trylock", "fn", "unlock", "end"]);
  });

  it("returns null without running when another process holds the lock", async () => {
    m.locked = false;
    const fn = vi.fn();
    expect(await withTryAdvisoryLock(1, 2, fn)).toBeNull();
    expect(fn).not.toHaveBeenCalled();
    expect(m.calls).toEqual(["connect", "trylock", "end"]);
  });

  it("unlocks and closes when the function throws", async () => {
    await expect(withTryAdvisoryLock(1, 2, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(m.calls).toEqual(["connect", "trylock", "unlock", "end"]);
  });

  it("runs uncoordinated with no database URL", async () => {
    m.url = "";
    expect(await withTryAdvisoryLock(1, 2, async () => "ran")).toBe("ran");
    expect(m.calls).toEqual([]);
  });
});
