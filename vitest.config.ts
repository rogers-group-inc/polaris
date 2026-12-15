import { defineConfig, defaultExclude } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./tests/setup.ts"],
    // `.claude/worktrees/*` holds full scratch checkouts of this repo (one per
    // in-flight branch). Vitest's default include walks the whole cwd and the
    // default exclude doesn't cover them, so every worktree's tests were being
    // collected into `npm test` — silently inflating the suite, and failing loudly
    // once a worktree diverged enough to hit a real DB. Those checkouts are not
    // part of this project's suite; each has its own.
    exclude: [...defaultExclude, "**/.claude/**"],
    // The 5 s / 10 s defaults are too tight for the full unit run (~1400 files in parallel):
    // tests that finish in 1-2 s alone (a child-process spawn, a source scan, an image render)
    // crossed 5 s under that load, ~70 times in six weeks of the error log (review 3,
    // 2026-12-11). 15 s still fails a genuine hang quickly; a test that needs more says so itself.
    testTimeout: 15_000,
    hookTimeout: 30_000,
  },
});
