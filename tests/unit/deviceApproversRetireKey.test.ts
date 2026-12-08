/**
 * tests/unit/deviceApproversRetireKey.test.ts — rule 212(c) retired the
 * `devices` function key 212(b) added: who approves devices is the
 * `deviceApprovers` list now. The key must be gone from the catalogue AND
 * stripped from every stored matrix by the migration that seeds the list
 * (the key-removal rule), and the list must start with everyone who could
 * already approve, so nobody loses the grant on upgrade.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { FUNCTION_KEYS } from "../../src/api/middleware/permissions.js";

const root = resolve(__dirname, "../..");
const sql = readFileSync(resolve(root, "prisma/migrations/20261208220000_device_approvers/migration.sql"), "utf8");

describe("devices function key — retired by rule 212(c)", () => {
  it("is no longer catalogued", () => {
    expect(FUNCTION_KEYS.find((f) => f.key === "devices")).toBeUndefined();
  });

  it("the migration runs in one transaction (rule 197)", () => {
    expect(sql.trimStart().startsWith("BEGIN;")).toBe(true);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
  });

  it("seeds the list with administrators plus every role that held devices=write, guarded on absence", () => {
    expect(sql).toMatch(/'admins', true/);
    expect(sql).toMatch(/"permissions" ->> 'devices' = 'write'/);
    expect(sql).toMatch(/WHERE NOT EXISTS \(SELECT 1 FROM "settings" WHERE "key" = 'deviceApprovers'\)/);
  });

  it("strips the key from every stored matrix AFTER reading it, bumping updatedAt", () => {
    const seed = sql.indexOf("INSERT INTO \"settings\"");
    const strip = sql.indexOf("\"permissions\" - 'devices'");
    expect(seed).toBeGreaterThan(-1);
    expect(strip).toBeGreaterThan(seed);
    expect(sql.slice(strip)).toMatch(/"updatedAt" = CURRENT_TIMESTAMP/);
  });

  it("no route or client gate still names the key", () => {
    const routes = resolve(root, "src/api/routes");
    for (const f of readdirSync(routes).filter((n) => n.endsWith(".ts"))) {
      expect(readFileSync(resolve(routes, f), "utf8"), f).not.toMatch(/requirePermission\("devices"/);
    }
    for (const f of ["public/js/users.js", "public/js/app.js", "public/js/user-devices.js"]) {
      expect(readFileSync(resolve(root, f), "utf8"), f).not.toMatch(/permAtLeast\("devices"/);
    }
  });
});
