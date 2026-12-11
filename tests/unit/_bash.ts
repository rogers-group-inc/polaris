/**
 * tests/unit/_bash.ts — the bash the shell-script tests run.
 *
 * On Linux / macOS (CI, the RHEL and Docker builds) it is plain `bash`. On Windows a bare
 * `bash` is whatever PATH finds first, and from PowerShell that is
 * `C:\Windows\system32\bash.exe`: WSL, a Linux VM that has no drive letters (D: is /mnt/d).
 * Every test that handed it `D:/…/deploy/x.sh` got exit 127 — 74 failures in one run
 * (error-log review 3, 2026-12-11) — while the same run from Git Bash passed. So on Windows
 * resolve Git for Windows' own bash, which understands `D:/…`, by full path.
 *
 * Override with POLARIS_TEST_BASH. When no Git Bash is found it falls back to `bash`, and the
 * tests' own `haveBash` probes decide whether to skip.
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

function resolveBash(): string {
  if (process.env.POLARIS_TEST_BASH) return process.env.POLARIS_TEST_BASH;
  if (process.platform !== "win32") return "bash";
  const candidates: string[] = [];
  // `git --exec-path` → <git>/mingw64/libexec/git-core; bash is <git>/bin/bash.exe.
  const exec = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
  if (exec.status === 0 && exec.stdout.trim()) {
    candidates.push(join(dirname(dirname(dirname(exec.stdout.trim()))), "bin", "bash.exe"));
  }
  for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")]) {
    if (root) candidates.push(join(root, "Git", "bin", "bash.exe"));
  }
  return candidates.find((c) => existsSync(c)) ?? "bash";
}

/** The bash executable for spawnSync / execFileSync in tests. */
export const BASH = resolveBash();
