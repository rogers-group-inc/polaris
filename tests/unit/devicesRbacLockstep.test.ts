/**
 * tests/unit/devicesRbacLockstep.test.ts — the `devices` function key (rule
 * 212(b)): in the catalogue AND seeded onto every existing role by a
 * migration (requirePermission has no admin bypass, so an unseeded key reads
 * `none` for every admin on an existing install), seeded NARROWLY, and never
 * onto the built-in Restricted role (rule 214).
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FUNCTION_KEYS, levelsFor } from "../../src/api/middleware/permissions.js";

const sql = readFileSync(resolve(__dirname, "../../prisma/migrations/20261208180000_device_gate/migration.sql"), "utf8");
const seed = sql.slice(sql.indexOf("'{devices}'"));
const arm = (from: string) => new RegExp(`WHEN '${from}'\\s*THEN '"(\\w+)"'`).exec(seed)?.[1] ?? null;

describe("devices function key — lockstep", () => {
  it("is catalogued under Users with none | read | write", () => {
    const def = FUNCTION_KEYS.find((f) => f.key === "devices");
    expect(def?.section).toBe("users");
    expect(levelsFor("devices")).toEqual(["none", "read", "write"]);
  });

  it("a migration seeds it, guarded on absence", () => {
    expect(seed).toMatch(/NOT \("permissions" \? 'devices'\)/);
  });

  it("only account administrators (users=fullwrite) get write; users write/read get read", () => {
    expect(arm("fullwrite")).toBe("write");
    expect(arm("write")).toBe("read");
    expect(arm("read")).toBe("read");
    expect(seed).toMatch(/ELSE '"none"'/);
  });

  it("skips the built-in Restricted role", () => {
    expect(seed).toMatch(/AND NOT \("is_built_in" AND lower\("name"\) = 'restricted'\)/);
  });

  it("bumps updatedAt so live sessions pick it up", () => {
    expect(seed).toMatch(/"updatedAt" = CURRENT_TIMESTAMP/);
  });
});
