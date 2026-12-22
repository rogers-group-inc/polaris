# Dependency audit

npm and Go dependencies, and why they are handled differently from platform runtimes.

## Why this is not in the app

npm majors publish no end-of-life dates. There is no calendar to grade a dependency against —
only "a newer major exists" (`npm outdated`, needs the registry) and "there is an advisory"
(`npm audit`, same). Both violate the air-gap requirement the in-app warning is built around.

More decisively: what version of Express a Polaris install runs is fixed by its **build**, not
by its host. Every install of a given Polaris version has the identical answer, so a per-install
runtime check whose result is determined by the build number is a build-time assertion wearing a
monitoring costume — and the operator who would see it cannot act on it. Only the maintainer can.

So: **the platform runtimes are graded in the app; the dependencies are graded in CI and here.**

## The scanner feeds — four of them, and none is a superset

"Fix code scanning and dependabot" is a task about four separate feeds that overlap partially
and disagree often. Triage each on its own; clearing one says nothing about the others.

| Feed | Covers | Read it with |
|---|---|---|
| **Dependabot alerts** | advisories against the dependency tree | `gh api repos/:owner/:repo/dependabot/alerts` |
| **CodeQL / code scanning** | defects in **our own source**, server and browser — scanned on **every push to `main`** by GitHub's default setup (a repo setting; the nightly `codeql.yml` was removed 2026-11-24 because default setup refused its upload), so a pushed fix closes its alert within the hour | `gh api repos/:owner/:repo/code-scanning/alerts` |
| **`npm audit`** | advisories again, but a different verdict set from Dependabot's | `npm run audit:deps` |
| **Aikido** | SAST + secrets + IaC + container, via its MCP plugin | the `aikido:issues` skill |

Three things that cost time if you don't know them:

- **Filter Dependabot on `state == "open"`.** GitHub also carries `auto_dismissed` alerts — its
  own low-impact-dev-dependency rule — which never appear in the UI's default list but are very
  much still in `npm audit`. On 2026-09-11 `mysql2` was open and `deepmerge-ts` auto-dismissed,
  and only fixing both got `npm audit` to zero.
- **A CodeQL alert can be a false positive that is HIDING a true one.** See `src/utils/wildcard.ts`
  (2026-09-11): the alert sat on the escaped path because its escaping was a loop the analyzer
  could not follow, while the deliberately-raw path beside it drew nothing. Before dismissing one
  as a false positive, check whether its presence is suppressing the finding you'd actually want.
  Prefer rewriting into an idiom the analyzer recognizes over dismissing — a dismissal is invisible
  in the source, and the next reader re-litigates it.
- **CodeQL does not follow our HTML escaper** (`esc()` → `escapeHtml()` in `public/js/`), so
  every `innerHTML = … esc(x) …` whose `x` came from the DOM or an exception reads as
  `js/xss-through-dom` / `js/xss-through-exception`. Don't dismiss those: set operator text with
  `textContent` after the markup lands, or build the element. It is the idiom the analyzer
  recognizes, and it drops the dependence on every caller remembering `esc()`. The 2026-09-28
  sweep cleared the firmware tab that way (`renderAssetList` in `server-settings-firmware.js`).
  When the DOM-read value is not text but a token the markup is built FROM — a `data-*`
  attribute the page wrote itself and reads back as an id prefix or a list of enum keys —
  `textContent` does not apply. Canonicalize it at the read instead: re-pick enum values from
  the constant list (`CONSTANTS.filter(v => parsed.indexOf(v) !== -1)`, so every element
  comes from the constant), and gate a token on an anchored regex
  (`/^[A-Za-z0-9_-]+$/.test(raw) ? raw : fallback`), which CodeQL treats as a sanitizer.
  2026-10-20 (#119) cleared `openRecipientsModal` in `quiet-time-editor.js` that way.
- **The alert API carries no code flows; the SARIF does.** A `js/xss-through-dom` alert names
  only its sink (`box.innerHTML = html`) and the UI shows one path of several. Fetch the
  analysis: `gh api repos/:owner/:repo/code-scanning/analyses?ref=refs/heads/main` for the
  `javascript-typescript` id, then `gh api -H "Accept: application/sarif+json"
  repos/:owner/:repo/code-scanning/analyses/<id>` and walk `runs[0].results[].codeFlows`.
  On 2026-10-14 (#76) all four flows, from four different form fields, met at one unescaped
  `value="' + leaf.threshold + '"`. The sources were a red herring; the step where the flow
  first enters a string literal is the defect. Pick the newest analysis with
  `results_count > 0`: the most recent one is often an incremental run with zero results, and
  asking for its SARIF returns HTTP 422 "Analysis could not be processed".
- **Check whether the "incomplete" sanitizer is reachable at all.** The 2026-09-28
  `js/incomplete-sanitization` on the firmware tab escaped `"` but not `\` in a selector built
  from a node key, but `nodeKey()` URI-encodes every part, so neither character can occur. The
  first regression test written for it passed against the old code. Proving a finding means
  reverting the fix and watching the test fail. If it doesn't fail, the finding is a false
  positive: say so, and remove the fragile idiom anyway (compare the value, don't splice it).
- **A behaviour-preserving rewrite of a sanitizer or a guard regex needs a differential test, not
  a green suite.** Both 2026-09-11 regex fixes were proven by running old and new over a generated
  corpus and diffing the output. For `scripts/check-versions.mjs` this was the only possible proof:
  that rule has matched nothing since the 2026-09-09 incident removed every bare
  `dnf install -y postgresql`, so `check:versions` passes whether the regex works or not.
  Generate the corpus with `Math.random`, and check that the old matcher returned true a
  meaningful number of times. A hand-rolled `seed * 1103515245` LCG overflows doubles and
  collapses into a short cycle. On 2026-11-24 that produced "0 differences, 0 old matches" and
  looked like a pass.
- **CodeQL does not see a Zod bound.** `.max()`, `.regex()` and `.int()` in a route schema are
  invisible to the analyzer, and so is a bound behind a generic helper that returns `T`. The
  2026-11-24 sweep (#130-144, all raised at once by a query-pack update on old code) re-asserted
  each bound at the sink in a form it does recognise: an anchored `RE.test()` before a SQL
  identifier, `Array.isArray(x) ? x.slice(0, N) : []` before a `.length` loop,
  `if (v > MAX) return MAX` before a timer, and a length cap before a string walk. All of those
  closed on the next scan. Polynomial-ReDoS sites were rewritten without the ambiguous regex:
  index loops, `split("-").map(trim)`, `search()` + `slice`.
- **`js/request-forgery` (CodeQL 2.27) flags a user-supplied PATH under a fixed host.** A
  literal origin prefix does NOT clear it. `` `https://graph.microsoft.com/${path.slice(1)}` ``
  was pushed as the fix for #138, #139 and #143, and the next scan reported all three again
  with the flow running straight through the literal. When the host is pinned and the
  user-supplied part is either the feature (the Entra / Arc Query API consoles choose a Graph
  or ARM path) or already bounded (the weather tile's integer-checked z/x/y), dismiss with
  that reason. Don't rewrite it again: no prefix idiom satisfies this query. A user-supplied
  HOST is a different case, covered in the next bullet.
- **Reaching an operator-chosen host is a feature, not request forgery, but only behind the
  rule 110 guard.** The Generic API preview (#140) and the HA advisory probe (#141) exist to
  reach a host the operator typed. Both go through `assertOutboundHostAllowed` /
  `isBlockedOutboundHost` + `guardedLookup`, so they were dismissed as "won't fix" with that
  reason. Check for the guard before dismissing: the satellite-tile fetch (#142) had none and
  would fetch `http://169.254.169.254/`. It now refuses literal blocked addresses and fetches
  through `utils/guardedFetch`, and the alert is dismissed on that basis. Don't try to make CodeQL
  accept these with a fake allow-list. The ACME HTTP-01 Test (#151, 2026-12-15) was the #142
  case again: it now fetches through `guardedFetch`. In the same batch, the Route 53 writer (#150)
  was the path-only case: the host is fixed and the zone ID has already passed `^[A-Z0-9]{1,32}$`,
  so it was dismissed.

- **`js/unvalidated-dynamic-method-call`: replace the table, don't guard it.** A
  `TABLE[trigger.field](row)` lookup dispatches on a stored (user) value even when the type
  system narrows it. 2026-12-04 (#145) turned `STREAM_FAILED_POLLS` in `notifications/readings.ts`
  into a `switch` function, which needs no `hasOwnProperty` guard and keeps exhaustiveness.
- **`js/regex-injection` on an operator-authored pattern is the feature.** The entity-table
  "down by design" pattern (#147) is an administrator's regex in a manufacturer profile; escaping
  it would delete the feature. Cap the device-supplied SUBJECT at the sink
  (`MAX_EXPECTED_SUBJECT`) and dismiss with that reason.

## The quarterly pass

```
npm run audit:deps          # npm outdated + npm audit --audit-level=high, report only
npm run check:deps          # offline: installed majors vs the recorded targets
cd agent && go list -m -u all
```

`audit:deps` is a **reporting wrapper**, not a fixer: both halves are `|| true` and it always
exits 0. The audit level is a recorded decision rather than a remembered flag, and a non-zero
exit would go permanently red on a repo that has standing accepted advisories.

Read the report against `src/data/dependencyTargets.json`, which records the target major per
package and why anything is held back. Bump what is safe, open a decision for what is not, and
update the file with the new `reviewedAt`.

## Known false signals

**`npm audit` advises downgrading Prisma 7. That advice is wrong.** The flagged
`@hono/node-server` and `@prisma/dev` packages are Prisma 7's **dev-only bundled dev server** —
not in any runtime path — and the suggested "fix" is a major downgrade of the ORM. The standing
rule: never take it. This was assessed in `docs/security/review-2026-06-03.md`, which is a dated
snapshot; cite it for the assessment, do not copy its advisory counts here, because a copied
count looks current forever.

Other advisories that recur and stay non-actionable. These are structural facts about how the
tree is shaped, not a point-in-time count — check the reasoning still holds, but expect them back:

- **`mysql2`** — arrives through Prisma's CLI and dev tooling. **Polaris is PostgreSQL-only**;
  there is no MySQL connection anywhere in the app, so a MySQL auth-plugin or protocol advisory
  is unreachable by construction. It will nonetheless keep showing as high severity and keep
  making `prisma` itself look like a direct high finding.
- **`deepmerge-ts` via `@prisma/config`** — a stack exhaustion reached by merging recursive
  object graphs. Prisma config loading, not a request path.
- **`ip-address` (via `ip-cidr`)** — an XSS in `Address6`'s HTML-emitting methods. Polaris uses
  `ip-cidr` for IP math only and never for HTML emission, so it is not reachable.
- **`hono` / `@hono/node-server`** — Prisma 7's dev-only bundled dev server. Polaris does not use
  Hono at runtime. **Gone as of Prisma 7.10** (2026-09): zero paths to it remain in the lockfile
  and its override was deleted. If it reappears, it is Prisma tooling again, not a new exposure.

The pattern is worth naming: **most of what `npm audit` reports here is Prisma dev tooling**, and
because `prisma` is a direct dependency the aggregate makes the ORM look like the problem. That
is the mechanism behind the false "downgrade Prisma" fix. Judge reachability before severity.

**Never run `npm audit fix --force`.** It is what produces exactly the damage above: it will
happily take a major downgrade to clear a dev-only advisory.

## The overrides block

`package.json` carries nine `overrides`, each a hand-placed floor patching a transitive
advisory. The first five are runtime-reachable; the last four are not, and are floored anyway
for the reasons in the second and third tables:

| Override | Why |
|---|---|
| `dompurify` | XSS in the sanitizer reached through `jspdf`, which asks for `^3.3.1` so only a floor moves it (browser-side PDF export) |
| `qs` | `qs.stringify` DoS, reached through Express |
| `fflate` | transitive advisory |
| `@xmldom/xmldom` | reached through the SAML stack — this one is in a runtime auth path |
| `fast-uri` | path traversal / host confusion via percent-encoding, via ajv and Prisma engine tooling |

All three of the following reach the tree ONLY through `prisma`, which is a **devDependency** —
`npm prune --omit=dev` drops the whole subtree, so neither ships in the runtime image:

| Override | Why |
|---|---|
| `mysql2` | Floor `^3.25.0` since 2026-12-22 for GHSA-f763-mv98-7rv9 (SQL injection under the server's `NO_BACKSLASH_ESCAPES` mode). Before that, GHSA-3f6p-5ww8-9rcr: the client honours a server's auth-plugin switch to `mysql_clear_password`, leaking the plaintext password to a hostile or MITM server. Polaris has no MySQL datasource; the Prisma CLI just bundles every driver it can speak. Floored because `npm audit`'s suggested fix is a **prisma downgrade** — nonsense it will offer again every run |
| `deepmerge-ts` | stack exhaustion on recursive object graphs. `@prisma/config` **exact-pins** `7.1.5`, so an override is the only lever and it forces a major on a pinned transitive of the CLI. The merged graph is our own `prisma.config.ts`, not attacker input |
| `effect` | `Schema.TemplateLiteral` ReDoS (GHSA-7589-6fvf-x4pw, 2026-12-09; `npm audit` only, Dependabot had not raised it). `@prisma/config` **exact-pins** 3.20.0; the floor `^3.22.1` stays in the same major. `npm audit` again suggests a prisma downgrade |

Lint-only, through `eslint` → `minimatch`:

| Override | Why |
|---|---|
| `brace-expansion` | quadratic-time `{a},b}` expansion (CPU DoS). The only consumer is `minimatch` under eslint / typescript-eslint, matching our own lint globs, so nothing attacker-supplied reaches it. Floored (2026-10-05) when the lockfile still held 5.0.9 under an open Dependabot alert, so a lock regeneration cannot drop back below the fix |
| `minimatch` | globParts amplification in `firstPhasePreProcess` (GHSA-g3hv-75wg-m249, Dependabot #94, 2026-11-12); floor raised to `^11.0.10` for the matcher-cache `__proto__` poisoning (GHSA-3924-r96c-gp9w, Dependabot #99, 2026-12-09). eslint 10 and typescript-estree ask for `^10`, so the override **forces a major**: 11 is ESM-only and loads through `require(esm)` on the Node floor. The positive test is a clean `npm run lint` — an install that succeeds proves nothing, since the CJS consumers only load it when eslint runs. Same reachability as `brace-expansion`: our own lint globs, devDependency-only |

**Forcing a major on a Prisma-CLI transitive needs a positive test, not a green install.**
`npm install` succeeding proves nothing — `@prisma/config` is what consumes `deepmerge-ts`, and
it only runs when the CLI loads `prisma.config.ts` (so does `effect`). Exercise the three paths that do:
`npx prisma generate`, `npx prisma validate`, `npx prisma migrate status` (the last reaches the
loader before it needs a database, so "can't reach database server" is a pass). All three must
still print `Loaded Prisma config from prisma.config.ts`.

Rules:

- **Dependabot does not know the block exists.** A grouped parent bump can make an override
  redundant (harmless, but it accumulates and misleads) or **insufficient** (the parent moved to
  a range the floor no longer covers — a real hole that looks patched).
- Before deleting one, run `npm ls <pkg>` and confirm every path to it already resolves above the
  floor. "The parent bumped" is not the same as "every path bumped".
- When adding one, record the reason in the same commit. An override with no rationale is
  indistinguishable from a mistake six months later.

## The Go module set

Eight modules in `agent/go.mod`, low churn. `go list -m -u all` from `agent/` lists updates;
`govulncheck` is worth running before a release but is not part of the routine pass.

Every agent-side bump implies `agent/VERSION`, a rebuild of every platform binary and a re-sign,
so the review cost dwarfs the bump. That is why Dependabot watches this monthly, not weekly.

`gopsutil` deserves specific attention: it reads OS internals for the sample streams, so a bump
can change what a metric *means* on one platform and not another. Check one Linux and one Windows
agent report sane values before shipping.

**`golang.org/x/sys` cannot be bumped independently of the Go floor, and Dependabot will not
say so.** Its `go` directive tracks the current Go release closely — v0.44.0 requires go 1.25,
v0.48.0 requires 1.26 — so a PR that looks like a one-line module bump silently demands a
toolchain move across all 14 Go pin sites. Dependabot #134 (v0.20.0 → v0.48.0) sat unmergeable
for exactly that reason and became a trivial merge the moment the Go floor reached 1.26. **When
a `golang.org/x/*` PR appears, read the target version's `go` directive first**:
`go mod download golang.org/x/sys@vX.Y.Z` then read `go` out of
`$(go env GOMODCACHE)/cache/download/golang.org/x/sys/@v/vX.Y.Z.mod`. There is no intermediate
version to retreat to — the lowest release carrying a given fix already carries its go directive.

**Cross-compile all six targets after any x/sys bump** — it *is* the syscall layer, so it can
build on the host GOOS and fail on another: `GOOS=… GOARCH=… go build ./...` over
linux/darwin/windows × amd64/arm64.

**A Go Dependabot PR is never mergeable as it stands.** It edits `agent/go.mod` + `go.sum`
and nothing else, so it lacks the three things every agent-side bump needs: the target in
`src/data/dependencyTargets.json` (without it `check:deps` fails, which turns Check docs red on
`main`), `agent/VERSION`, and the regenerated `rsrc_windows_{amd64,arm64}.syso` (`make -C agent
winres`). Dependabot #178 (x/sys v0.48.0 → v0.49.0) was merged bare on 2026-11-02 and broke
`main` until a follow-up commit (agent 0.28.1) added all three. Put them on the PR branch
before merging, the way #134's follow-up did for 0.17.3.

## Dependabot

`.github/dependabot.yml`, four ecosystems.

**A full PR cap silently blocks SECURITY updates too.** npm is `open-pull-requests-limit: 5`, and on 2026-09-09 all five slots were held by open version-update PRs — so `nodemailer` (4 alerts, one high) and `js-yaml` (1 high) had open Dependabot **alerts with no PR attached**, which reads exactly like Dependabot having nothing to say about them. If an alert has no PR, count the open PRs before concluding anything. Merging the backlog is what unblocks it; hand-bumping is faster.

**Dependabot is not a superset of the other scanner, and vice versa.** Aikido's SCA findings carry `AIKIDO-*` ids from its own advisory database rather than GHSA/CVE, so Dependabot reports none of them (in that same pass: `ws`, `pg`, `pg-connection-string`, `jose`, `zod`, `undici`, `dompurify`, `fast-copy`, `raw-body`). Aikido was in turn silent on the dev-only ones Dependabot caught. Read both feeds.

**npm at `/`**, weekly, grouped:

| Group | Contents | Why grouped |
|---|---|---|
| `prisma` | `prisma`, `@prisma/client`, `@prisma/adapter-pg` | one version; any one merged alone breaks the build |
| `typescript-toolchain` | `typescript`, `typescript-eslint`, `eslint` | move together or lint breaks |
| `vitest` | `vitest`, `@vitest/coverage-v8`, `happy-dom`, `supertest` | coverage must match the runner version |
| `types` | `@types/*` **except `@types/node`** | `@types/node` is a Node-pin family member |
| `prod-minor-patch` / `dev-minor-patch` | everything else, minor and patch only | volume control |

Majors are **ignored** for the architectural set (express, the Prisma trio, zod, pg, pg-boss,
undici, multer, pino), for `@types/node`, and — since 2026-09-16 — for **`typescript`**. An
ignored major is not invisible — the playbooks and the quarterly `npm outdated` catch it —
whereas an un-ignored one becomes a PR that sits open forever and trains everyone to ignore
Dependabot.

**Why `typescript`'s major joined that list, and the failure mode to recognise.** typescript 7
is the native Go port, and no typescript-eslint release accepts it: every version through
`8.70.1-alpha.21` still peer-caps at `typescript >=4.8.4 <6.1.0` (checked 2026-09-16). A grouped
`typescript-toolchain` PR therefore arrives carrying **typescript alone**, because the other two
members have nowhere to go — which defeats the whole point of grouping them. The part worth
recognising: **npm does not refuse the bump, it prunes.** To satisfy the peer range it drops
`@typescript-eslint/{eslint-plugin,parser,type-utils,utils}` out of the lockfile and leaves the
`typescript-eslint` meta-package behind with no parser under it, so the lockfile looks plausible
and `eslint.config.mjs` — which imports `typescript-eslint` directly — has nothing to parse with.
An incremental `npm install` papers over it; `npm ci` fails with ERESOLVE. **Same shape as the
`@eslint/js` trap: only a clean install fails, so only CI tells you.** That was PR #144, closed
unmergeable. Lift the ignore when typescript-eslint's peer range opens past 6.1.0, and move the
whole group in one commit. The hold is recorded on the `typescript` row of
`src/data/dependencyTargets.json` as well, which is where `check:deps` will point a future reader.

**A `vitest`-group PR can change how an integration test's server lives, and only the
`integration` job notices.** supertest 7.3.0 (PR #158, 2026-09-28) shares the server it
auto-starts for `request.agent(app)` across that agent's requests and **closes it once none is
in flight**. An agent kept past that point — `tests/integration/networkScans.test.ts` cached one
logged-in agent per user across tests, to stay under the login rate limiter — then gets
`ECONNREFUSED`, and every image build on `main` was red until the file was changed. The PR's own
checks were green: pull requests run only `Check docs`, never the `integration` job. A test that
reuses an agent across tests must hand supertest an `http.Server` it started itself (`listen(0)`
in `beforeAll`, `close()` in `afterAll`): supertest never closes a server it did not start. Before
merging a `vitest`-group PR, run `npx vitest run tests/integration --no-file-parallelism` against a
real database.

**gomod at `/agent`**, monthly, limit 3. See above.

**github-actions at `/`**, weekly, one grouped PR. The pinned `actions/*` set rots invisibly.
Expect this to **not** touch `node-version` — that is a Node pin and belongs to `check:versions`.

**Every `uses:` is pinned to a 40-hex commit SHA with the version in a trailing comment**
(`actions/checkout@3d3c42e5… # v7.0.1`), never to a tag — since 2026-09. A tag is mutable, and
`docker-publish.yml`'s build job holds `packages: write` + `id-token: write`, which is enough to
publish a provenance-signed image under our own name; whoever controls an action's repository
could re-point `v4` at new code and reach that. Dependabot understands the SHA-plus-comment form
and rewrites both halves, so this costs nothing to keep current — but **a PR that replaces a SHA
with a bare tag is a regression, not an update.** Resolve a new pin from the release tag, e.g.
`gh api repos/<owner>/<action>/tags --jq '.[] | select(.name=="v7.0.1") | .commit.sha'`.

The same workflow refuses to build a `v*` **tag that is not reachable from the default branch**.
Branch protection does not cover tag creation, so without it anyone with write access could tag
an unreviewed commit and have it published and attested. The check asks the API
(`repos/…/compare/<default>…<sha>`, accepting only `identical` or `behind`) rather than doing a
local `git fetch`, because the checkout deliberately keeps no credentials to fetch with.

**docker at `/`**, weekly, with **node majors ignored**. Dependabot reads Dockerfile `FROM` lines
and would otherwise offer `node:24-trixie` → the next major: a whole-family platform bump
disguised as a one-line PR. Ignoring the major turns it into a useful "20.x moved" signal instead
of a trap. It will not touch the compose files, which use floating tags it could not bump anyway.

## Triage

A Dependabot PR that touches a **pin family** member is not mergeable on its own — it is one site
of many. Close it and do the bump properly through
[version-pin-inventory.md](version-pin-inventory.md), or the other twenty-two sites stay behind.

**A grouped PR carrying only ONE member of its group is a red flag, not a small PR.** The groups
exist because their members must move together; Dependabot splitting one out means the others
were blocked, and it will not say by what. Read the peer ranges before reading the changelog.

Everything else: read the changelog, check it is not in the ignored architectural set, let CI
run, and merge. `npm run check:versions` and `npm run check:deps` both run in CI, so a PR that
breaks a family or drops a major below its recorded target fails there.

## A major an `npm outdated` row cannot actually deliver: the vendored set

`cytoscape-dagre` sits in `devDependencies` at **2.5.0** while the registry is on **4.0.1**, and
that is not neglect. The file that runs is `public/js/vendor/cytoscape-dagre.js` — a byte copy of
`node_modules/cytoscape-dagre/cytoscape-dagre.js`. Bumping the npm range alone changes **nothing
at runtime**; it only makes the recorded version disagree with the file, which is worse than
being behind.

Doing it properly means copying the new dist into `public/js/vendor/` and re-checking the page,
and for this package v4 also changes the wiring: 2.5.0's UMD takes `dagre` as a factory argument
(hence the separate `public/js/vendor/dagre.min.js` global), while 4.x bundles it and its factory
takes none. So `dagre.min.js` stops being cytoscape-dagre's dependency, and whether it can be
deleted depends on who else reads that global.

It was left at 2.5.0 in the 2026-09-09 pass for that reason: the layout it drives is the
Application Map (`public/js/appmap.js` runs `layout({ name: "dagre", … })`), which is a real page
whose output has to be *looked at*, not a fallback that can be reasoned about. Do it as a UI
change with the page open — `polaris-ui-canon` → tech-stack-frontend.md — not as part of a
dependency sweep.

The same holds for the rest of the vendored set: Leaflet, leaflet.markercluster, leaflet-draw,
Cytoscape, dagre, html-to-image.

## What is deliberately not automated

- **No scheduled `npm audit` workflow.** It would be red on day one and stay red, owned by
  nobody. Dependabot already produces reviewable PRs on a schedule.
- **No auto-merge**, even for patches. The `overrides` interaction above is exactly the kind of
  thing that needs eyes.
- **No dependency count on the Maintenance tab.** The operator seeing it cannot act on it.
