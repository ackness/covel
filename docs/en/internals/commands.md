# Commands

This page lists the less commonly used commands at the root of the repository, and says what the Git hooks and CI each check. It is written for contributors who change the Covel source code. The commands you use every day (`pnpm dev`, `pnpm check`, `pnpm test`, and so on) are in [`AGENTS.md`](../../../AGENTS.md) at the root.

Every command on this page should run exactly as it is written. If you change a root script or its arguments, run it again, and fix this page in the same change.

## Dev and build

```bash
pnpm dev:electron     # desktop shell in development
pnpm --filter @covel/site dev    # the showcase website (apps/site) on port 5174
pnpm --filter @covel/site build  # its static build → apps/site/dist/
pnpm --filter @covel/docs dev    # the documentation site (apps/docs, pages in docs) on port 5175
pnpm --filter @covel/docs build  # its static build → apps/docs/dist/; a dead link fails it
pnpm exec turbo build --filter=@covel/site --filter=@covel/docs --concurrency=2 # parallel, cached site builds
pnpm build            # all Turbo build targets
pnpm build:electron   # production desktop installer → release/
pnpm format           # Prettier
pnpm clean            # remove build output of every package (turbo clean)
pnpm db:up            # start the PostgreSQL container only (needed before dev:pg / test:pg)
pnpm docker:up        # SQLite Compose stack (app only; docker/docker-compose.sqlite.yml)
pnpm docker:build     # the same, rebuilding the image first
pnpm docker:down      # stop the stack, keep the volume
pnpm docker:down-all  # stop the stack and DELETE the volume
pnpm docker:logs      # follow the stack's logs
pnpm docker:pg:up     # PostgreSQL Compose stack (postgres + app; docker/docker-compose.yml)
pnpm docker:pg:build  # the same, rebuilding the image first
pnpm docker:pg:down   # stop the stack, keep the volumes
pnpm docker:pg:down-all  # stop the stack and DELETE the volumes
pnpm docker:pg:logs   # follow the stack's logs
```

> [!CAUTION]
> `pnpm docker:down-all` and `pnpm docker:pg:down-all` delete the data volumes, so the database and application data disappear with them. To stop only the containers, use `pnpm docker:down` / `pnpm docker:pg:down`.

## Tests

```bash
pnpm test:plugins           # all bundled plugin Vitest suites in one process (CI runs it via //#test:plugins)
pnpm test:coverage:runtime  # @covel/runtime tests with coverage; fails under the floor in its vitest.config.ts (CI runs it)
pnpm test:coverage          # Vitest workspaces plus the desktop Node tests, reports under each package's coverage/
pnpm e2e                    # all default Playwright specs across both projects
pnpm e2e:ui                 # the same in the Playwright UI
pnpm e2e:extensions   # Playwright acceptance for a community plugin in an isolated home
pnpm e2e:verify       # API-driven real-LLM plugin harness against a running server (its keys come from .env.llm
                      # or the environment); --plugins sets initial selection, --slot overrides the story slot
pnpm e2e:replay       # replay the scripted sessions under tests/llm-replay/ without a model, each on a test
                      # server of its own, from a recording made on this machine (not committed); --record
                      # [session] records them first, against DEFAULT_BASE_URL with DEFAULT_API_KEY (or
                      # --upstream <origin>)
pnpm llm:replay       # record-and-replay proxy in front of a model endpoint, for repeating a scripted
                      # session without model calls: pnpm llm:replay --mode record --upstream <origin>
                      # --fixtures <dir>, then --mode replay --fixtures <dir>
node scripts/submission-report.mjs --help  # read-only sanitized submission/commit metrics from local artifacts
pnpm llm:replay:diff  # pnpm llm:replay:diff <a.requests> <b.requests> shows where two runs differ
pnpm prompt:prefix    # per runtime of a recorded session: the size of each turn's first model request, how
                      # much of it repeats the previous turn's from the start (the part a provider's prompt
                      # cache can serve), and where the two first differ: pnpm prompt:prefix <covel.db>
                      # [--session <id>] [--show <runtimeId>] [--json]
pnpm test:runtime     # standalone runtime harness CLI (packages/test-runtime)
pnpm test:plugin-lifecycle  # install, authorize, run, and remove a community ZIP through the real API
pnpm test:tabletop-plugin   # the same for tabletop-rules packed under a different plugin ID
pnpm pack:test-plugin       # write the ZIP test:plugin-lifecycle uses to test-results/
pnpm pack:tabletop-plugin   # write the ZIP test:tabletop-plugin uses to test-results/
```

Further reading:

- For how to write and run browser tests, see [`e2e-testing.md`](./e2e-testing.md).
- For the arguments and output of `e2e:verify`, `e2e:replay`, and `llm:replay`, see [Verify with a real model](../ship/real-model.md).
- For what the numbers in a `prompt:prefix` report mean, see [Prompt structure](../reference/prompt-structure.md).

## Authoring and packaging

```bash
pnpm plugin:extract <plugin-dir> # run your own entry factory and sync canonical PLUGIN.md; --check for CI, --json for a report
pnpm describe:authoring  # what a world may contain for the scanned plugins: files, data contracts
                      # with the path each file goes to and an example, plugin IDs and settings
                      # (--json, --check validates plugin examples, --plugins <dir>)
pnpm validate:collection  # static check of a covel-collection.yaml directory
pnpm create-collection    # scaffold a collection: pnpm create-collection <id> [dir]
pnpm pack:collection      # zip a collection for offline import: pnpm pack:collection <dir> [out.zip]
pnpm i18n             # translation tooling for a plugin or world directory: status, extract,
                      # translate (configured model; --to <dir> keeps a plugin's translation
                      # outside its package), lock
pnpm i18n:add         # add a UI locale to the web app (apps/web/src/i18n/locales/README.md)
```

`pnpm create-plugin <name> [-t dir] [-r a:function,b:agent]` generates a plugin from `templates/`. By default it is generated into the user plugin directory. With `--with-tools`, it is generated under the repository's `plugins/` instead. This option cannot be used together with `-t` or `-r`.

`pnpm plugin:extract` executes entry code with your permissions and is meant for your own package. By default it writes declarations and lists changed keys; `--check` writes nothing and lists added and removed names per key, exiting 1 on drift and 0 when in sync. `--json` emits the extraction result and drift. Extraction errors exit 1; invalid arguments exit 2. See [Plugins with local code](../plugins/local-code.md#4-write-the-entry-file) for the scope and localized-file rules. `pnpm validate:plugin` remains static and never executes the entry. It also syncs `extensions`: added and dropped by `<point>/<id>`, with the options of kept entries preserved.

`pnpm check:manifests` first validates every bundled plugin statically, then runs `plugin:extract --check` on every bundled plugin with an entry in one process. Bundled plugins are trusted repository code that the server tests already load, so executing the entries here adds no trust surface; `validate:plugin` itself is unchanged. When declarations and registrations disagree, it lists the differences per key and prints the fix command, `pnpm plugin:extract plugins/<id>`.

Further reading: for collections, see [Collections](../ship/collections.md). For the translation tools, see [i18n](../reference/i18n.md).

CLI and in-app validation share `validatePluginPackage` / `validateWorldPackage`; the plugin CLI keeps its first-failure output, and the app returns structured issues.

## Individual checks

Each check below can be run on its own. Except for the standalone commands noted below, all of them also run as part of `pnpm check`.

```bash
pnpm check:i18n       # web + plugin i18n coverage + plugin READMEs; tool definitions are English;
                      # Chinese text in framework source only in recorded files; every label and
                      # text of a bundled plugin has a current Chinese translation;
                      # every t() fallback in web code equals the en-US catalog text
pnpm check:prompts    # plugin and template prompts are English; each *.zh.md variant matches its English prompt;
                      # it also prints style and structure warnings, which do not fail it
pnpm prompts:lock     # record an English / *.zh.md pair after both languages changed
pnpm check:boundaries # public entry points, declared deps, package direction, unused exports,
                      # relative imports from tests into other workspaces
pnpm deps:check       # Fallow: unused/unlisted deps, unresolved imports, and circular dependencies (.fallowrc.jsonc)
pnpm deps:audit       # pnpm audit across runtime and dev dependencies (queries the npm registry; outside pnpm check)
pnpm check:audit      # pnpm audit --audit-level=high (queries the npm registry; also run weekly by dependency-audit.yml)
pnpm analyze          # Fallow report: dead code, duplication, complexity; exits non-zero
                      # while findings remain, so it is a report, not a gate
pnpm check:push --full  # every suite; --base <ref> measures from another branch
```

`pnpm deps:audit`, `pnpm check:audit`, `pnpm analyze`, and `pnpm check:push --full` are not part of `pnpm check`: `deps:audit` and `check:audit` query the npm registry so offline static checks stay deterministic (`.github/workflows/dependency-audit.yml` also runs `pnpm check:audit` weekly in read-only mode without installing packages or running lifecycle scripts), `analyze` is only a report, and `check:push --full` runs every suite in a clean checkout. For the rules on how to write prompts, see [Prompt style](../plugins/prompt-style.md).

`pnpm check` also includes the following checks, which you can run on their own too:

```bash
pnpm check:oxlint     # Oxlint; a warning fails it
pnpm check:env        # every production process.env read is registered in packages/shared/src/env/registry.ts
pnpm check:manifests  # pnpm validate:plugin on every bundled plugin (static), then plugin:extract --check on
                      # every bundled plugin with an entry (executes the trusted bundled entries)
pnpm check:schemas    # the generated schema reference matches the Zod schemas (fix with pnpm schemas:generate)
pnpm check:changelog  # the fragments in docs/changelog.d/ are well formed
pnpm check:scripts    # scripts/tests/*.test.mjs under node --test
pnpm check:workflows  # actionlint on .github/workflows/
```

The `check:scripts` test `ui-literal-baseline.test.mjs` counts JSX text and text props such as `title`, `placeholder`, `aria-label`, `alt`, and `label` per file in `apps/web/src`. It counts literals containing CJK characters or English words; skips `/debug`, tests, stories, and locale catalogs; and ignores classes, ids, URLs, and `t()` arguments. The detector's header lists its full rules. New files must have zero hits, and existing files cannot exceed `scripts/tests/ui-literal-baseline.json`. A decrease or deleted file also fails until the baseline is lowered.

```bash
node --test scripts/tests/ui-literal-baseline.test.mjs
node scripts/tests/ui-literal-baseline.test.mjs --update
```

The first command reports 5 passing tests. The second accepts only decreases, writes the baseline, and reports `Updated UI literal baseline (counts can only decrease).` It cannot accept new text.

The server's `instruction-language.test.ts` fixes `COVEL_INSTRUCTION_LOCALE=en`, loads an English Last Train Under Calder session, selects every bundled runtime's body, and assembles its context without a model call. It checks the bodies, static prompt contributions, framework templates, and assembled instructions. World content is excluded before assembly, so framework notes around data blocks remain checked.

```bash
pnpm --filter @covel/server exec vitest run tests/bootstrap/instruction-language.test.ts --maxWorkers=2
```

It reports 3 passing tests. A CJK instruction failure lists the source and line number; fix the body or missing English template instead of adding an exception.

`check:scripts` also checks compatibility wording in `apps/*/src`, `packages/*/src`, and plugin code, excluding tests and archives. `legacy`, `compat`, `compatible`, `compatibility`, `backward(s)`, `old format`, and `old decoder` require `ponytail:` on the same or preceding line and a matching [limits ledger](./technical-debt.md) entry. A few current API or domain terms may use the file allowlist in `scripts/tests/compat-wording.test.mjs`, with a reason for each entry. Delete obsolete branches and reword comments that describe current behavior.

## Release

```bash
pnpm changelog:release  # at release: pnpm changelog:release <version> [--date YYYY-MM-DD] moves the
                      # fragments into docs/CHANGELOG.md and deletes them (docs/changelog.d/README.md)
pnpm release:prepare  # pnpm release:prepare <version> [--dry-run] [--date YYYY-MM-DD]: sets the version in
                      # the root, apps/* and packages/* manifests and both README badges, then runs the
                      # changelog assembly; refuses a lower version or a dirty tree; no commit or tag
pnpm release:preflight  # static pre-tag gate: lockfile, imports, plugin/world/prompt structure
pnpm --filter @covel/desktop smoke:restart  # native restart check, also run by the macOS release job
```

The full release checklist is in [`desktop-packaging.md`](./desktop-packaging.md#release-checklist).

Relative links and image paths in changelog fragments start from `docs/changelog.d/`. `pnpm check:changelog` checks that their target files exist; preview and release assembly rebase the paths for `docs/CHANGELOG.md`, preserving queries and anchors. See the [fragment conventions](../../changelog.d/README.md).

## Git hooks and CI scope

A change goes through three checks: when you commit, when you push, and on the pull request.

| When                      | What runs                                                                                                                                   | What does not run                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Commit (pre-commit)       | Prettier and Oxlint on the changed files                                                                                                    | Type checking, tests                                                                                                              |
| Push (pre-push, optional) | Install in a clean checkout, then `pnpm check`; docs-only also runs documentation tests                                                     | Source test suites                                                                                                                |
| `pnpm check:push`         | The same as the pre-push hook, plus affected package tests and `pnpm e2e --list`                                                            | Unaffected packages, browser execution                                                                                            |
| Pull request (CI)         | Scope-selected static checks, tests, and builds: docs checks + Site for docs-only; full `pnpm check`, broad suites, and Site on broad paths | Non-release PRs skip PostgreSQL; docs-only and pure Web/API PRs without docs skip unrelated suites (pure Web/API also skips Site) |

### When committing and pushing

- The pre-commit configuration is in `.pre-commit-config.yaml`. The Oxlint rules are in `.oxlintrc.jsonc`. As with `pnpm check`, it runs with `--deny-warnings`, so a single warning counts as a failure. It does not do type checking. `pnpm check` does that.
- `pnpm hooks:install` installs the pre-push hook. For each pushed commit, it makes a clean checkout, installs dependencies, and runs `pnpm check`. Source pushes run no test suite; docs-only pushes also run the documentation tests below. CI runs selected tests in parallel for source pull requests, and `main` accepts only pull requests.
- `pnpm check:push` checks HEAD in the same way. It also adds the parts this change may affect: the packages changed since the remote main branch, the tests of the packages that depend on them, and `pnpm e2e --list`.
- `COVEL_PUSH_CHECK=affected git push` makes the hook do this too.

Workflow, script and E2E/config-only changes can select no package unit tests locally. Static checks and collection cover them here; source CI still requires full browser and extension execution. Local push checks never launch browsers or install Chromium.

### When all tests run

Some tests read files outside their own package. If a file is written in the `$TURBO_ROOT$` input of `turbo.json` for a test, that test runs whenever the file changes. So these inputs must stay accurate.

`lint` and `test` re-run only when a package they depend on, or a file listed in their `inputs`, changes. When a test or config file references another workspace's files by relative path, either depend on that package in `package.json` (and import through its entry) or list the files in that task's `$TURBO_ROOT$` inputs in `turbo.json`. `pnpm check:boundaries` rejects a reference with neither, because the cache would otherwise replay an old pass after the referenced code changed. Uncached tasks are exempt.

Documentation readers follow the same rule: the shared test task tracks the environment-variable reference, runtime tracks the hook reference, and plugin-loader tracks both plugin guides and the create-plugin skill. Mixed source/documentation changes therefore invalidate the relevant cached results, without running the same documentation tests twice.

All tests run in any of the following cases:

- The change touches the lockfile, `pnpm-workspace.yaml`, `turbo.json`, `vitest.base.ts`, `mise.toml`, the root `package.json`, or `tsconfig.json`.
- The change touches a root file that no rule covers (the rules are in `scripts/lib/push-scope.mjs`).
- You push to `main`, or you push a tag.
- The remote main branch cannot be found.
- You ask for it: `COVEL_PUSH_CHECK=full git push` or `pnpm check:push --full`.

Explicit full runs and pushes to `main` or tags run every suite and collect E2E tests even for docs-only changes.

Checkouts use the Turbo cache shared by all worktrees, so a task that ran with the same inputs replays its result directly. Passed checks are remembered for 12 hours and skip repeated checks only when they cover the current request. Affected results also require the same resolved comparison base: a narrower `--base` result cannot replace a check measured from remote main or a docs-only check; full results cover every scope. A new record removes only older records it actually covers, so different bases and documentation results can coexist for one commit.

### On pull requests

CI (`.github/workflows/ci.yml`) selects checks by path, and **only PRs narrow by domain** (the exact path allowlist lives in [`scripts/ci-scope.mjs`](../../../scripts/ci-scope.mjs); do not duplicate regexes here): pure `apps/web/src` source changes (excluding cross-layer and security-boundary inputs such as shared CSS `index.css`/`styles`, shared `catalog.tsx`, and plugin sandbox/bridge files) run Web lint/build, i18n, dependency/env and source static checks, Web unit tests, and Chromium smoke/extensions without the eight full browser shards, server, or PG; ordinary pure `apps/server/src/routes/api` and `apps/server/tests/api` changes run Server lint/build, dependency/env and source static checks, and the two-shard full Server suite without browser or PG; cross-layer or sensitive paths (such as actions, permissions/install, and SSE) and unknown scopes run broad coverage. Web/API changes that also touch docs still verify docs and build Site; pure-domain changes without docs skip Site. `focused` PRs (world data or unit tests) skip only the eight full browser shards (plus the global PG release-only rule). Documentation-only PRs skip source checks and retain documentation verification and Site. No non-release CI run (ordinary PR, `main` push, scheduled, or manual CI) starts PostgreSQL+pgvector; only `release:true` candidates and releases mandate PG, while ordinary storage suites (`tests`) keep SQLite coverage and local `pnpm test:pg` is optional. Path filtering happens at the job level: the workflow and required `Verification` always exist, avoiding a Pending merge gate and the GitHub trigger filter's 300-file limit hiding source changes. On broad coverage, static checks, remaining package tests/build, two Web shards, two server shards, runtime coverage, PostgreSQL (`release:true` only), eight full browser shards, and smoke/extensions run in parallel. Runtime runs once with the unchanged floor. Non-release CI calls Site once when docs or broad scope are selected (pure-domain PRs without docs skip Site); the other build excludes both sites. Releases skip Site, run preflight, and build in platform packaging jobs. See [`CONTRIBUTING.en.md`](../../CONTRIBUTING.en.md).

Site uses the Turbo command above to run the two independent builds in parallel; matching inputs restore `dist/`, and the required job must still succeed. Inputs include site configuration, `docs/**`, `SITE_BASE`, build environment files, lockfile, and toolchain; copying documentation output into the showcase happens after caching. Each task restores its cache once. Site's Actions cache key uses both build task hashes, so identical content does not create per-commit snapshots, with its cache directory limited to 128MB. Normal PR/main runs save under the restore step's original key only after success and an exact-key miss, with PR caches retaining GitHub's ref isolation. Releases and explicit-commit requests only restore Turbo, Electron, and Chromium caches, and disable setup-node's pnpm cache; Site builds of explicit commits follow the same rule. Desktop backends use bundled Electron RunAsNode, so standalone Node is no longer downloaded or cached. Electron caches are keyed by OS, architecture, and lockfile; release misses download again without saving. Scope selection uses shallow checkouts for release and explicit-commit requests because they need no diff; PR/main comparisons retain full commit and tree history. Control-script jobs use sparse checkout and blob filtering without materializing unrelated working-tree contents.

`main` accepts only pull requests (the `Protect main` ruleset: no direct push, force push, or deletion). CI's `Verification` aggregates the selected jobs, including Site when selected for the run: missing, skipped, failed, or cancelled required jobs cannot pass. `.github/workflows/gate.yml` supplies `All checks pass` for every pull request. It requires successful `Verification` and preserves failures from other checks. Rerun this gate after rerunning a failed check.

Broad coverage (without PG) also applies to source pushes to `main`, changes outside PR narrowing, explicit commits, and every daily (03:17 UTC) or ordinary manual run, with no public preview or deploy permission changes; scheduled and manual runs do not narrow even at a docs-only commit. Manual runs use the selected ref; neither scheduled nor manual CI publishes Pages. The eight one-worker shards cover both default projects on at most two allowed CPUs. Ordinary extensions remain required; only scheduled/manual runs add three repetitions of the timing-sensitive sandbox cases with zero retries. Budgets are 40 minutes per shard, 25 for smoke/extensions and 65 for `All checks pass`. See [browser testing](./e2e-testing.md#ci-execution-and-failure-evidence) for timings, seven-day artifacts and sequential local reproduction.

### Documentation-only changes

Docs-only changes take a short path: the local push hook still runs `pnpm check` and `pnpm test:docs:packages`. CI skips source lint and source suites, running only `pnpm check:schemas`, `pnpm check:changelog`, `pnpm test:docs`, and Site. Documentation-reference and technical-debt-ledger script tests each run once in CI's `test:docs`; the local full static gate already contains them, so the hook adds only package tests. Documentation test arguments are grouped by package, covering SDK README, Zod peer and export alignment, and declarative example execution and trust. Historical commits use the commands they actually provide.

Files that count as documentation (the rules are in `scripts/lib/change-scope.mjs`):

- `docs/**`
- `*.md` at the root
- `README.md` / `README.*.md` anywhere
- `AGENTS.md` / `CLAUDE.md` in subdirectories
- `.claude/skills/**`
- `.assets/**`
- `LICENSE`
- Issue and pull request templates

Points to keep in mind:

- Markdown that a loader reads is source code, not documentation: `PLUGIN.md`, `RUNTIME.md`, `WORLD.md`, and the files under `prompts/`.
- Changelog fragments (the files under `docs/changelog.d/`) count as documentation.
- A package test that reads documentation must be named in the root `test:docs:packages` script. Otherwise `scripts/tests/change-scope.test.mjs` fails.

## Tailwind spacing scale

Standard Tailwind utility classes that have numbers depend on the default `--spacing` scale. Before you override this variable globally, check whether any layouts with hard-coded sizes will change with it.
