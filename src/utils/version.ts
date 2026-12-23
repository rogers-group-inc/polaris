/**
 * src/utils/version.ts — App version derivation.
 *
 * Version format: `<major>.<minor>.<patch>`. Major and minor come from
 * package.json's `version` field. The patch counts the commits since the
 * current major.minor was released, so it restarts at every release
 * (1.0.0, 1.0.1, … then 1.1.0, 1.1.1, …). The release anchor is, in order:
 *
 *   1. the tag `v<major>.<minor>.0`, when it exists and is an ancestor of
 *      the commit being versioned — the tagged commit itself reads X.Y.0;
 *   2. otherwise the commit that last changed the `"version"` line of
 *      package.json (a fork without tags, a clone that did not fetch tags,
 *      or the window between merging a minor bump and tagging it);
 *   3. otherwise the patch is 0.
 *
 * The patch is NOT an ordering key: it restarts at every release. Anything
 * that must order two builds (the container image update check) compares
 * POLARIS_BUILD_COMMIT_COUNT, the total commit count, instead.
 *
 * Resolution order for the running process:
 *   1. POLARIS_BUILD_VERSION env var — the full version, baked into the
 *      Docker image at build time (the runtime has no .git to ask).
 *   2. The anchor rule above against HEAD — RHEL prod / dev, where the
 *      running tree is a real git checkout.
 *   3. `<major>.<minor>.0`.
 *
 * The rule is also computed in shell by .github/workflows/docker-publish.yml
 * (step "Compute build version"); change both together.
 *
 * Computed once at module load and cached, since the answer never changes
 * for the life of the process.
 */

import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FALLBACK_VERSION = "1.0.0";
const VERSION_FORMAT = /^\d+\.\d+\.\d+$/;

function readPackageMajorMinor(): { majorMinor: string; raw: string } {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ["../../package.json", "../../../package.json"]) {
      const p = join(here, rel);
      if (!existsSync(p)) continue;
      const pkg = JSON.parse(readFileSync(p, "utf-8"));
      const raw: string = pkg.version || FALLBACK_VERSION;
      return { majorMinor: majorMinorOf(raw), raw };
    }
  } catch {}
  return { majorMinor: majorMinorOf(FALLBACK_VERSION), raw: FALLBACK_VERSION };
}

/** "1.2.0" → "1.2". Pure. */
export function majorMinorOf(version: string): string {
  const [major, minor] = String(version).trim().replace(/^v/i, "").split(".");
  return `${parseInt(major, 10) || 0}.${parseInt(minor, 10) || 0}`;
}

// ─── The release-anchor rule ──────────────────────────────────────────────
//
// Written once as a sequence of git calls (a generator yields each call's
// argv and receives its stdout, or null when git exited non-zero), then
// driven two ways: synchronously at module load, asynchronously by the
// in-app updater, which must not block the event loop. Tests drive it with
// a fake runner.

/** Matches the top-level `"version":` line of package.json (git BRE). */
export const VERSION_LINE_PATTERN = "^[[:space:]]*.version.:";

export type GitRunSync = (args: string[]) => string | null;
export type GitRunAsync = (args: string[]) => Promise<string | null>;

function* releasePatchSteps(ref: string, majorMinor: string): Generator<string[], string, string | null> {
  const tag = `v${majorMinor}.0`;
  let anchor: string | null = null;
  const tagSha = yield ["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`];
  if (tagSha && tagSha.trim()) {
    const isAncestor = yield ["merge-base", "--is-ancestor", tag, ref];
    if (isAncestor !== null) anchor = tag;
  }
  if (!anchor) {
    const bump = yield ["log", "-1", "--format=%H", `-G${VERSION_LINE_PATTERN}`, ref, "--", "package.json"];
    const sha = bump?.trim() ?? "";
    if (/^[0-9a-f]{40}$/.test(sha)) anchor = sha;
  }
  if (!anchor) return "0";
  const count = yield ["rev-list", "--count", `${anchor}..${ref}`];
  const n = count?.trim() ?? "";
  return /^\d+$/.test(n) ? n : "0";
}

/** The patch for `ref` under the anchor rule, driven by a synchronous git runner. */
export function resolveReleasePatchSync(ref: string, majorMinor: string, run: GitRunSync): string {
  const steps = releasePatchSteps(ref, majorMinor);
  let next = steps.next();
  while (!next.done) next = steps.next(run(next.value));
  return next.value;
}

/** The patch for `ref` under the anchor rule, driven by an asynchronous git runner. */
export async function resolveReleasePatch(ref: string, majorMinor: string, run: GitRunAsync): Promise<string> {
  const steps = releasePatchSteps(ref, majorMinor);
  let next = steps.next();
  while (!next.done) next = steps.next(await run(next.value));
  return next.value;
}

/** Joins git argv into one shell command for an exec()-style runner. Every
 *  argument outside a plain-word set is double-quoted (sh and cmd.exe both
 *  honour that); none of the rule's arguments contains a double quote. `^` and
 *  braces are NOT plain: cmd.exe eats an unquoted caret, so
 *  `refs/tags/v1.0.0^{commit}` would reach git as `refs/tags/v1.0.0{commit}`
 *  on a Windows host. Pure. */
export function gitArgsToCommand(args: string[]): string {
  return ["git", ...args].map((a) => (/^[A-Za-z0-9._\/@:=%-]+$/.test(a) ? a : `"${a}"`)).join(" ");
}

const gitSync: GitRunSync = (args) => {
  try {
    return execFileSync("git", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
};

/** The full version this process reports, from the baked image value or the
 *  checkout. Exported for tests; production reads getAppVersion(). */
export function resolveAppVersion(env: NodeJS.ProcessEnv = process.env, run: GitRunSync = gitSync): string {
  const baked = env.POLARIS_BUILD_VERSION?.trim();
  if (baked && VERSION_FORMAT.test(baked)) return baked;
  const { majorMinor } = readPackageMajorMinor();
  return `${majorMinor}.${resolveReleasePatchSync("HEAD", majorMinor, run)}`;
}

const APP_VERSION = resolveAppVersion();

export function getAppVersion(): string {
  return APP_VERSION;
}

// The commit the RUNNING process was built from, captured once at boot. This
// is deliberately separate from "what does the checkout's HEAD say": the
// in-app updater pulls new code before it installs, builds and restarts, so
// after an update that failed part-way the checkout is ahead of the process
// serving requests. Comparing the checkout to the remote then says "up to
// date" while the old build keeps running with no way to finish (prod,
// 2026-09-10). Null where there is no git tree to ask (the Docker image) or
// git is not on PATH.
const RUNNING_COMMIT: string | null = (() => {
  try {
    const out = execSync("git rev-parse HEAD", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[0-9a-f]{40}$/.test(out) ? out : null;
  } catch {
    return null;
  }
})();

/** Full SHA of the commit this process booted from, or null when unknown. */
export function getRunningCommit(): string | null {
  return RUNNING_COMMIT;
}

// ─── Polaris Agent version (decoupled from Polaris version) ──────────────
//
// The Polaris Agent is version-tracked independently from Polaris itself.
// `agent/VERSION` is a one-line text file at the root of the agent module
// that ANY edit to agent code MUST also bump (per the polaris-agent skill's rebuild
// contract). Decoupling means:
//
//   - Polaris releases that don't touch agent/ produce zero auto-build
//     noise and no operator-visible Upgrade prompts.
//   - The agent binary's `--version` reports `agent/VERSION`, not Polaris's.
//   - `manifest.json` in data/agents/ tracks the agent's version, not
//     Polaris's, so directory names + the auto-build comparison key are
//     stable across Polaris patch releases.
//
// Caching: small mtime check (5 s) so a release tarball drop is picked up
// without a server restart. The file is tiny (one line); the stat + read
// cost on cache miss is negligible.

const AGENT_VERSION_FORMAT = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
const AGENT_VERSION_TTL_MS = 5_000;
const AGENT_VERSION_FALLBACK = "0.0.0-no-version-file";

let agentVersionCache: { value: string; checkedAt: number; mtimeMs: number } | null = null;

function locateAgentVersionFile(): string | null {
  // Mirrors `readPackageMajorMinor`'s walk; the agent/ directory sits
  // alongside package.json at the project root.
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ["../../agent/VERSION", "../../../agent/VERSION"]) {
      const p = join(here, rel);
      if (existsSync(p)) return p;
    }
  } catch { /* fall through */ }
  return null;
}

export function getAgentVersion(): string {
  const path = locateAgentVersionFile();
  if (!path) return AGENT_VERSION_FALLBACK;

  // Fast path: cache hit, mtime unchanged, within TTL.
  const now = Date.now();
  if (agentVersionCache && now - agentVersionCache.checkedAt < AGENT_VERSION_TTL_MS) {
    return agentVersionCache.value;
  }

  // Slow path: stat the file. If mtime matches the cached entry, just
  // bump checkedAt; otherwise re-read.
  try {
    const st = statSync(path);
    if (agentVersionCache && agentVersionCache.mtimeMs === st.mtimeMs) {
      agentVersionCache.checkedAt = now;
      return agentVersionCache.value;
    }
    const raw = readFileSync(path, "utf-8").trim();
    if (!AGENT_VERSION_FORMAT.test(raw)) {
      // Malformed file (e.g. operator pasted multiple lines or whitespace
      // that survived our trim). Don't crash; report the fallback so
      // operators see the symptom in Events / logs.
      return AGENT_VERSION_FALLBACK;
    }
    agentVersionCache = { value: raw, checkedAt: now, mtimeMs: st.mtimeMs };
    return raw;
  } catch {
    return AGENT_VERSION_FALLBACK;
  }
}

// Path to the agent/ directory itself — useful for the build service which
// needs to `cd` into it before invoking `go build`. Returns null when the
// directory can't be located (defensive — should never happen in a release
// tarball).
export function getAgentSourceDir(): string | null {
  const versionFile = locateAgentVersionFile();
  if (!versionFile) return null;
  return dirname(versionFile);
}

/** Dotted-numeric version compare: is `version` >= `min`? Non-numeric
 *  segments compare as 0; null/empty is never enough. Pure — unit-tested.
 *  Every server-side "only agents that understand X" gate reads this
 *  (script runs, path checks). */
export function versionAtLeast(version: string | null | undefined, min: string): boolean {
  if (!version) return false;
  const parse = (v: string) => v.trim().replace(/^v/i, "").split(".").map((p) => parseInt(p, 10) || 0);
  const a = parse(version);
  const b = parse(min);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}
