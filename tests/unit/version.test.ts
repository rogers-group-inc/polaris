/**
 * tests/unit/version.test.ts
 *
 * src/utils/version.ts — the running process's identity. `getAppVersion()` is
 * `<major>.<minor>.<commits since the release anchor>` (the v<major>.<minor>.0
 * tag, else the last package.json version bump); `getRunningCommit()` is HEAD's SHA captured
 * at boot, which the in-app updater compares against the checkout so a pulled-
 * but-never-installed update still reads as available (prod, 2026-09-10).
 * Both are computed once at module load, so this runs against the real tree.
 */

import { describe, it, expect } from "vitest";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  VERSION_LINE_PATTERN,
  getAppVersion,
  getRunningCommit,
  gitArgsToCommand,
  majorMinorOf,
  resolveAppVersion,
  resolveReleasePatch,
  resolveReleasePatchSync,
} from "../../src/utils/version.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function git(cmd: string): string {
  return execSync(cmd, { cwd: ROOT, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

describe("getAppVersion", () => {
  it("is <major>.<minor> from package.json plus a numeric patch", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    const [major, minor] = String(pkg.version).split(".");
    const v = getAppVersion();
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(v.startsWith(`${major}.${minor}.`)).toBe(true);
  });

  it("takes the patch from the commits since this checkout's release anchor", () => {
    // Skipped where the baked version wins (the Docker build).
    if (process.env.POLARIS_BUILD_VERSION) return;
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    const tag = `v${majorMinorOf(pkg.version)}.0`;
    let anchor = "";
    try {
      // Quoted: cmd.exe (Windows) eats an unquoted caret.
      git(`git rev-parse -q --verify "refs/tags/${tag}^{commit}"`);
      git(`git merge-base --is-ancestor ${tag} HEAD`);
      anchor = tag;
    } catch {
      anchor = git(`git log -1 --format=%H "-G${VERSION_LINE_PATTERN}" HEAD -- package.json`);
    }
    const patch = anchor ? git(`git rev-list --count ${anchor}..HEAD`) : "0";
    expect(getAppVersion().split(".")[2]).toBe(patch);
  });
});

describe("the release-anchor rule (releasePatchSteps)", () => {
  const BUMP = "b".repeat(40);
  /** A fake git: answers by argv prefix; unmatched calls exit non-zero (null). */
  function fakeGit(answers: Record<string, string>) {
    const calls: string[] = [];
    const run = (args: string[]) => {
      const cmd = args.join(" ");
      calls.push(cmd);
      for (const [prefix, out] of Object.entries(answers)) if (cmd.startsWith(prefix)) return out;
      return null;
    };
    return { run, calls };
  }

  it("counts from the v<major>.<minor>.0 tag when it is an ancestor of the ref", () => {
    const g = fakeGit({
      "rev-parse -q --verify refs/tags/v1.0.0^{commit}": "a".repeat(40) + "\n",
      "merge-base --is-ancestor v1.0.0 HEAD": "",
      "rev-list --count v1.0.0..HEAD": "3\n",
    });
    expect(resolveReleasePatchSync("HEAD", "1.0", g.run)).toBe("3");
    expect(g.calls.some((c) => c.startsWith("log "))).toBe(false);
  });

  it("reads 0 on the tagged commit itself", () => {
    const g = fakeGit({
      "rev-parse -q --verify refs/tags/v1.1.0^{commit}": "a".repeat(40),
      "merge-base --is-ancestor v1.1.0 HEAD": "",
      "rev-list --count v1.1.0..HEAD": "0\n",
    });
    expect(resolveReleasePatchSync("HEAD", "1.1", g.run)).toBe("0");
  });

  it("falls back to the last package.json version bump when the tag is not an ancestor", () => {
    const g = fakeGit({
      "rev-parse -q --verify refs/tags/v1.0.0^{commit}": "a".repeat(40),
      // merge-base --is-ancestor unmatched → exit 1 → not an ancestor
      [`log -1 --format=%H -G${VERSION_LINE_PATTERN} HEAD -- package.json`]: BUMP + "\n",
      [`rev-list --count ${BUMP}..HEAD`]: "12\n",
    });
    expect(resolveReleasePatchSync("HEAD", "1.0", g.run)).toBe("12");
  });

  it("falls back to the last version bump when no tag exists (a fork, or before the release is tagged)", () => {
    const g = fakeGit({
      [`log -1 --format=%H -G${VERSION_LINE_PATTERN} origin/HEAD -- package.json`]: BUMP,
      [`rev-list --count ${BUMP}..origin/HEAD`]: "2",
    });
    expect(resolveReleasePatchSync("origin/HEAD", "1.1", g.run)).toBe("2");
  });

  it("is 0 when nothing resolves, and never trusts non-numeric or non-SHA output", () => {
    expect(resolveReleasePatchSync("HEAD", "1.0", fakeGit({}).run)).toBe("0");
    expect(resolveReleasePatchSync("HEAD", "1.0", fakeGit({ "log -1": "not-a-sha" }).run)).toBe("0");
    expect(
      resolveReleasePatchSync("HEAD", "1.0", fakeGit({ "log -1": BUMP, "rev-list --count": "12; rm -rf /" }).run),
    ).toBe("0");
  });

  it("gives the same answer through the async driver", async () => {
    const g = fakeGit({
      "rev-parse -q --verify refs/tags/v1.0.0^{commit}": "a".repeat(40),
      "merge-base --is-ancestor v1.0.0 HEAD": "",
      "rev-list --count v1.0.0..HEAD": "5",
    });
    expect(await resolveReleasePatch("HEAD", "1.0", async (args) => g.run(args))).toBe("5");
  });
});

describe("resolveAppVersion", () => {
  it("prefers a well-formed baked POLARIS_BUILD_VERSION (the Docker image)", () => {
    const never = () => {
      throw new Error("git must not be asked when the version is baked");
    };
    expect(resolveAppVersion({ POLARIS_BUILD_VERSION: "1.0.3" }, never)).toBe("1.0.3");
  });

  it("ignores a malformed baked value and reads <major>.<minor>.<patch> from the checkout", () => {
    const v = resolveAppVersion({ POLARIS_BUILD_VERSION: "1.0" }, () => null);
    expect(v).toMatch(/^\d+\.\d+\.0$/);
  });
});

describe("helpers", () => {
  it("majorMinorOf keeps the first two numeric parts", () => {
    expect(majorMinorOf("1.0.0")).toBe("1.0");
    expect(majorMinorOf("v1.12.3")).toBe("1.12");
    expect(majorMinorOf("garbage")).toBe("0.0");
  });

  it("gitArgsToCommand quotes only what a shell would act on", () => {
    expect(gitArgsToCommand(["rev-list", "--count", "v1.0.0..origin/HEAD"])).toBe("git rev-list --count v1.0.0..origin/HEAD");
    expect(gitArgsToCommand(["rev-parse", "-q", "--verify", "refs/tags/v1.0.0^{commit}"])).toBe(
      'git rev-parse -q --verify "refs/tags/v1.0.0^{commit}"',
    );
    expect(gitArgsToCommand([`-G${VERSION_LINE_PATTERN}`])).toBe(`git "-G${VERSION_LINE_PATTERN}"`);
  });
});

describe("getRunningCommit", () => {
  it("is HEAD's full SHA in a git checkout", () => {
    const head = git("git rev-parse HEAD");
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(getRunningCommit()).toBe(head);
  });

  it("is a plain hex string or null — never anything a shell could act on", () => {
    const sha = getRunningCommit();
    expect(sha === null || /^[0-9a-f]{40}$/.test(sha)).toBe(true);
  });
});
