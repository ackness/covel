# AGENTS.md

Covel: a very small kernel plus replaceable plugins, for narrative RPGs and games that need no model. **Playable** in CLI, web (private or `--public` browser-save mode), Docker, and thin Electron shell, with 4 bundled worlds, 35 official plugins, 5 dual-mode themes, 4 languages (`en`/`zh`/`ja`/`ru`), Pack Studio, pack installer, world editor, and docs site (`site/`); external plugins run in QuickJS after consent (see `docs/plugins.md`).

## Principles that matter most

The first two versions got out of control because features kept piling up. Therefore:

1. **Only three concepts: plugin, contract, step.** A way to play is a combination of plugins working through contracts, never a feature of the page or the kernel; name the plugins and contracts before writing. If they do not suffice, improve a contract once for every plugin. Anything new must be explained with these concepts. If it cannot be, stop and ask the owner; add no new concept, special case, compatibility layer or switch.
2. **A thing belongs where the whole becomes simplest**, the kernel included—the kernel is not off-limits when one distilled, carefully weighed primitive brings real leverage across plugins or clients after assessing its impact on saves, contracts, and sandboxes; line limits are an alarm to look again, never a detour. Keep only what stronger models will not obsolete; model workarounds belong in replaceable plugins with stated assumptions.
3. **Evidence first.** A failure in real play comes before the code. Do not write a new plugin when an existing one will do.
4. **Before adding, see what can go.** One way to do each thing: when the new one comes in, the old one goes. Delete one thing at a time and check with the fixed playtest that nothing got worse.
5. **Records are complete, what the model sees may change.** The log is only appended to; the beginning of what is sent to the model stays the same, which decides the cost.
6. **Build the thinnest path that runs first**, then grow it from real use.
7. **Stop at the third fix in the same place.** Delete or redesign it; no more patches.

When unsure, pick the simpler option and say what was given up.

## Commands

Node 26 runs server and CLI TypeScript directly; `web-ui/` builds via Vite (`web-ui/dist/`). Models live in `~/.covel/models.json`, see `README.md`; without it the answers are fixed. Only list commands here that were really run.

```sh
pnpm install --frozen-lockfile && pnpm --dir web-ui install --frozen-lockfile && pnpm --dir web-ui run build
pnpm check && pnpm run check:ui && pnpm exec tsc -p site && pnpm run check:site   # types, borders, theme/test hygiene, site & quiet unit tests
pnpm test:browser   # Playwright desktop/phone/locale suite (quiet dot)
node --test --test-timeout=60000 tests/play.test.ts   # targeted test during dev (add --test-name-pattern=... or use pnpm test:verbose)
node web/serve.ts --port 3300 --games <games.db> --models <models.json> --debug <record.jsonl>   # web UI (add --public for isolated visitors); cli/play.ts takes --game and --language
node scripts/playtest.ts playtests/letter.json --language zh-CN --models <models.json> --out <folder outside the repo>   # speed, tokens, cache, memory
```

## Architecture

- **The kernel** does three things: load plugins, route contracts, run steps. Its border is what it knows, not how long it is: no story, model, platform or user. When plugins or clients would each do the same work around it, it belongs inside.
- **A step**: call a method that changes something → queue, open a draft → run, possibly calling other contracts → commit once; whatever failed leaves nothing.
- **The baton**: whoever provides `main@1` right now answers the player. The narrator only tells the story; the bookkeeper then calls the methods it led to, which may hand the baton to combat or report a roll of the dice. The kernel then takes the next step by itself.
- **Saves**: the log is the only truth and state is computed from it. Undo, retry and branches all continue from an older step; no step is ever deleted, only a whole game when the player asks. A file with all its steps is a saved game. The choice of plugins is state too.
- **Plugins** never import each other, only call contracts; they write only their own state; each thing has one bookkeeper. Official plugins have no privileges and aim for under 500 lines; shorter is better; the check has a limit for all code, raised only for a finished step of the plan and named in the delivery. Official means that most worlds use it; what only one world needs lives with that world.
- **Only JSON crosses a border and every call is async**, so the same plugin can run directly or in a sandbox, where every plugin from a pack runs.
- **Display**: a plugin says what something is, the client decides how to draw it.
- **Languages**: any language works; never write `if (chinese)`. Hand players a key and values, which become words when somebody reads them; use `ctx.t` for the model; pass only data between plugins. Texts, prompts included, live in `texts/<language>/`, never in code.
- **Models** are only used through `model@1`; plugins name no concrete model. Tools, system prompt and world are fixed when a game starts and changing facts go into the newest message, or the cache is lost. Ids that a model sees are short, `quest-k3f9` from `ctx.id`, never UUIDs.
- **Storage, models, login and chat platforms are plugins too**. They start with the program, and game plugins cannot see storage or login. Several users or profiles mean several kernels, not a kernel feature.

Four things must always hold: saves are not damaged, secrets do not leak, keys do not leak, code runs only after consent. Other rare cases just fail with a clear error. **Git never holds anything private**: no path of somebody's computer, key, password, private address or player's game, neither in files nor in commit messages; write `<folder>` or name the environment variable. `pnpm check` looks for paths and common keys, also in unpushed commits; fix the commit itself, a later one does not help. A key that was pushed is revoked first. Before the first public release old formats are not supported: every contract stays `@1` and is changed in place.

## Read more only when needed

| Task | Read |
| --- | --- |
| Where a feature belongs; milestones & acceptance | `dev/design.md` sections 1, 2, 10 |
| Kernel, saves, undo; writing worlds, plugins, packs, contracts | `dev/spec.md`, `docs/authors.md`, `docs/plugins.md`, `docs/packs.md`, `docs/reference/plugins.md` |
| Models, prompts, cost; worlds, extensions, changing a running game | `dev/design.md` sections 4, 5, 6 |
| Web page, `web-ui/`, `site/`, themes, bots, sandbox | `dev/spec.md` 4–5, `web-ui/DESIGN_SYSTEM.md`, `docs/themes.md` |
| Pre-code anti-bloat, CSS/test rules, workflow, audits; future ideas | `dev/practices.md`, `.claude/skills/`; `dev/later.md`, `dev/design.md` 9 |

Default branch on GitHub (`ackness/covel`) is `main` (Covel 0.1+); PRs target `main` and must pass `check.yml` (`All checks pass`). Copy no large blocks and import nothing across repositories.

## Rules of this repository

- **Keep what works and its plain style**: the three-column page and one input box, starting, undo, saves, CLI. New things sit beside them and stay invisible where unused; ask the owner before reworking any of it.
- **Reuse before writing (code, CSS, templates)**: before coding, check existing helpers, UI Kit (`web-ui/DESIGN_SYSTEM.md`), shared stylesheets (`site/style.css`, Tailwind `@layer` tokens), and test harnesses (`tests/{plugin,http}-harness.ts`, `tests/browser/harness.ts`). Deduplicate repeated templates/selectors/builders up front; keep page CSS resets low-specificity (`:where(...)`/`@layer`), preserve **all** responsive breakpoints and dark/light adaptations, and verify refactored layouts in real Chromium across desktop/tablet/mobile. Never trade clarity for fewer lines—avoid cryptic one-liners, dense chains, or extra indirection layers.
- **Flat control flow & lean hot paths**: keep nesting shallow (use early returns, `switch`, or flat in-file helpers), ban comma-expression side effects (`if (x) (a(), b())`) and chained ternaries; in loops/comparators, precompute normalized keys, use `Set`/`Map` over repeated `.find()`/`.includes()`, avoid hot `.slice()` allocations, and hoist `Intl.*` formatters (see `dev/practices.md` §1).
- **Contract & lifecycle discipline up front**: reject inputs whose optional contract is absent (`fail("invalid_input", ...)`), pick the first non-empty provider in `every(...)` lists (`find(Boolean)`), filter `signals@1` listeners by transition `kind` (emitting lifecycle transitions in order), check live config before fallback capability probes, and degrade missing/rate-limited external assets to actionable links.
- **Small steps & right-tier tests**: one commit does one thing (~200 changed code lines), passes `pnpm check`, and checks each invariant **once at the lowest tier** (`dev/practices.md` §5): pure logic, `web/shared/*`, `web-ui/src/lib/*`, and `site/*.js` (`node:vm`) in L1 unit tests; reserve L3 Playwright for real-browser/SSE/layout checks, sharing servers and reusable helpers instead of per-case setups. Fold fixes into matching **existing** domain test files; test size alarms are advisory—justify growth cleanly instead of padding.
- Change one plugin at a time, or only the kernel. Changing the three concepts, `kernel@1` or `main@1` needs the owner's consent.
- Every delivery says what was added, what was removed, which checks ran and what was not checked. Docs, code, comments and commits are in English; translations live in `texts/`, `docs/zh/`, `worlds/` and `playtests/`.
- Commit locally on a task branch from `main` (Conventional Commits). Ask the owner every time before pushing, opening/merging PRs, tagging, or releasing.

## Where things are written

| Place | For whom | What | How long |
| --- | --- | --- | --- |
| `README.md`, `docs/`, `site/` | players, world & plugin authors | installing, playing, authoring, homepage/docs (sync `docs/zh/`) | permanent |
| `AGENTS.md` | every agent | lasting conclusions needed before coding | permanent |
| `dev/` | agents and the owner | design, spec, practices, later: only what holds now | permanent |
| commit messages | history readers | why, what it replaces, playtest results (Conventional Commits) | permanent |
| `$TMPDIR` outside the repo (or optional ignored `progress/`) | task agents | briefs, reports, temp DBs/scripts/logs | deleted after merge |

- **Nothing temporary goes into the repository or a worktree**, not even ignored (except optional local `progress/`). Move useful conclusions to `dev/` or commits, turn reusable scripts into tests, delete the rest. Documents for people do not describe internal process rules.

## Several agents at once

- Keep the main checkout clean on `main`; isolate parallel writers in one worktree/branch/port per task (no `git stash`), splitting by disjoint folders and landing shared contracts/harnesses first.
- Review depth scales with risk (`dev/practices.md` §2): 1 verifier pass (with Lean/Bloat check) for routine work; at most 2 rounds + focused cross-model audit for four-promise, kernel, or milestone changes.
- Only the integrator updates this file, `dev/`, root config, and lockfiles during parallel runs; merge verified branches one at a time, then delete temporary branches and worktrees.

## Updating this file

- Only lasting conclusions most tasks need: owner decisions, finished milestones, or repeated mistakes. Edit in place, delete outdated lines, stay within 90 lines. The principles need the owner's consent.
