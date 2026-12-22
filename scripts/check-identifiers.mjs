#!/usr/bin/env node
// Identifier guard: fails when a tracked text file contains a word that identifies the
// environment Polaris was first built in (a real site, host, person, serial or address).
//
// The words themselves are never stored here — that would publish them. Every word in a
// file is lowercased and hashed with SHA-256, and the hash is looked up in
// scripts/identifier-hashes.json. A hit prints the file, line and the offending word so it
// can be replaced with a neutral example (see CONTRIBUTING.md → "Example data").
//
// Usage:
//   node scripts/check-identifiers.mjs                 every tracked file
//   node scripts/check-identifiers.mjs --staged        only files staged for commit (pre-commit)
//   node scripts/check-identifiers.mjs --hash <word>   print the hash to add a word to the list
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (w) => createHash("sha256").update(w).digest("hex");

const args = process.argv.slice(2);
if (args[0] === "--hash") {
  for (const w of args.slice(1)) console.log(sha(w.toLowerCase()));
  process.exit(0);
}

const HASHES = new Set(JSON.parse(readFileSync(join(ROOT, "scripts", "identifier-hashes.json"), "utf8")).sha256);
const SKIP = [/^package-lock\.json$/, /^src\/services\/(vendorMibs|stdMibs)\//, /^scripts\/identifier-hashes\.json$/];

const listArgs = args.includes("--staged")
  ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]
  : ["ls-files", "-z"];
const files = execFileSync("git", listArgs, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 })
  .split("\0").filter(Boolean).filter((f) => !SKIP.some((re) => re.test(f)));

// Words are runs of letters, digits, '.', '@' and '_' (hyphens split, so a device name like
// SITE-148F-1 is checked as its site part); trailing dots are dropped.
const WORD = /[a-z0-9@._]+/g;
const cache = new Map();
const isHit = (w) => {
  let hit = cache.get(w);
  if (hit === undefined) { hit = HASHES.has(sha(w)); cache.set(w, hit); }
  return hit;
};

const hits = [];
for (const f of files) {
  let buf;
  try { buf = readFileSync(join(ROOT, f)); } catch { continue; }
  if (buf.includes(0)) continue; // binary
  const lines = buf.toString("utf8").split("\n");
  lines.forEach((line, i) => {
    for (const m of line.toLowerCase().matchAll(WORD)) {
      const w = m[0].replace(/\.+$/, "");
      if (w.length >= 3 && isHit(w)) hits.push(`${f}:${i + 1}: "${w}"`);
    }
  });
}

if (hits.length) {
  console.error(`check-identifiers: ${hits.length} identifying word(s) found. Replace each with a neutral example:`);
  for (const h of hits.slice(0, 200)) console.error("  " + h);
  if (hits.length > 200) console.error(`  … and ${hits.length - 200} more`);
  process.exit(1);
}
console.log(`check-identifiers: ${files.length} file(s) clean.`);
