# Covel Engineering Practices

Agent-agnostic workflow, audit protocol, trust-boundary discipline, and frontend standards for Covel. Architecture lives in [design.md](design.md) and [spec.md](spec.md); repository rules live in [AGENTS.md](../AGENTS.md).

## 1. Parallel Slice Workflow & Pre-Task Gates

Run contributors or agents safely by isolating files, branches, processes, and state—prefer single-agent execution for small/medium tasks, and parallelize only genuinely independent large slices:

- **3-line pre-task brief gate.** Before writing code, CSS, or tests, state three lines in the task brief: (1) reuse inventory—which existing helpers, shared stylesheets/tokens, UI Kit controls, or test harnesses/servers are reused and what old code/tests get deleted; (2) expected net line delta for source and tests; (3) which **existing** domain test file and lowest valid tier (L1/L2/L3 below) verifies each invariant (no new test files unless adding a new plugin or top-level UI domain).
- **Clarity & flat structure over line count.** Simplifying code must make it easier to read, never denser or more layered. Reject cryptic one-liners, nested ternary chains, comma-expression side effects (`if (cond) (a = 1, b = 2);`), single-use pass-through wrappers, and deep helper indirection added just to shave lines; prefer plain, flat, explicit control flow (early returns, `switch`, and small in-file helpers/subcomponents when nesting exceeds ~6 levels).
- **Hot-path & loop hygiene.** Avoid repeated work inside hot paths and loops: use index loops instead of `.slice()` allocations in core state lookups (`kernel/draft.ts`), build a `Set`/`Map` once instead of `.includes()`/`.find()` inside loops or filters, precompute normalized strings (`trim().toLowerCase()`, `normalize("NFKC")`) and derived `.sort()` keys once rather than per comparison/field, hoist `Intl.*` formatters instead of re-instantiating them in render/turn loops, and share tiny repeated helpers in the nearest existing layer (`#contracts/agent`, `web/server.ts`) instead of copy-pasting inconsistent variants.
- **Contract, plugin & static-site invariants up front.** Prevent recurring review defects before writing code:
  - *Plugins & contracts*: fail fast with `fail("invalid_input", ...)` when an input requires an absent optional contract (e.g. clock deadlines requiring `time@1`); never assume `providers[0]` is non-empty across `every(...)` lists (`find(Boolean)`); filter `signals@1/changed` listeners explicitly by active transition `kind` and emit ordered transitions (`published` before immediate `expired`); check live config before fallback in capability probes (`supportsParallelText`, etc.).
  - *Static site (`site/`) & CSS reuse*: load shared `site/style.css` before page stylesheets (`site/home.css`) instead of duplicating `@font-face`, box-sizing, `.sr-only`/`.skip-link`, or `prefers-reduced-motion`; keep page base resets at low/zero specificity (`:where(...)` or Tailwind `@layer`) so component and responsive rules win; extract shared template/tablist helpers in `site/home.{ts,js}`; guard overlapping download/asset regexes (e.g. excluding `portable` from installer patterns) and degrade API failures or missing assets to clickable fallback links; preserve **all** responsive breakpoints and dark/light tokens, verifying CSS refactors in real Chromium across desktop (dark + light), tablet, and mobile viewports plus `pnpm exec tsc -p site && pnpm run check:site`.
- **Disjoint ownership & shared foundations first.** Partition concurrent tasks by non-overlapping files or folders (one plugin folder, UI slice, or host module per writer). Land shared contract, kernel, core state, shared test harness (`tests/{plugin,http}-harness.ts`, `tests/browser/harness.ts`), UI primitive, or lockfile changes first on their own before parallel slices branch from the updated integration branch.
- **One task = one branch = one worktree = one port.** Create an isolated worktree per writer (`git worktree add <worktree-dir> -b <type/slug> <base>`). Never share `git stash`; assign distinct HTTP server ports and distinct temporary `--games` / `--packs` directories.
- **Small commits, mechanical gates & advisory size alarms.** Keep each Conventional Commit focused (~200 changed code lines), passing `pnpm check` on every commit (`check.yml` runs `static` alongside `ui`, then shares the UI build across the Linux/Windows `unit` and `browser` shards except the Windows UI check behind the required `All checks pass` gate, pinned via `mise.toml` to Node `26.13.1` and pnpm `12.30.1`). `scripts/check.ts` hard-enforces structural and hygiene borders (`kernel <= 1800`, `plugins/* <= 500`, `all code <= 33400`, `web-ui <= 24000`, `AGENTS.md <= 90`, exact `data-slot` catalog parity, zero JSX inline `style={{`, zero banned theme CSS `!important`/`@import`/external `url(`, and anti-laziness test rules banning `*-fixes`/`*-regression` files and raw `createWeb()` outside `tests/http-harness.ts`). Test total lines/file counts (ref `14000 / 48` unit, `7300 / 14` browser), per-file size (`> 600` src / `> 700` test), and extra `cli/play.ts` spawns are **advisory alarms, not rigid clamps**: they exist to catch copy-paste bloat and lazy tests, and justified growth is welcome when explained concisely in the delivery/review. Treat all caps as alarms to look again rather than reasons to line-golf or detour.
- **Flake triage without loosening gates.** When parallel worktrees trigger a host-contention timeout, reproduce the test solo in a clean run before concluding it is a flake. Never hide regressions by raising timeouts, skipping assertions, or weakening checks.
- **Copied-DB live verification.** Never point tests or trial servers at a user's live `~/.covel/games.db`. Copy `games.db` (plus `-wal`/`-shm` sidecars if present) into a temporary directory outside the repository, run `--games <temp>/games.db`, inspect real saves with zero console/HTTP/CSP errors, and delete the temporary directory afterward.

## 2. Risk-Tiered Audit Loop & Right-Sized Effort

Match review depth and reasoning effort to real risk instead of running full multi-round audits on every small edit:

- **Routine changes** (ordinary UI, copy/i18n, world data, single-plugin tweaks, test refactors): green `pnpm check` + **1 independent verifier pass** (which includes a Lean/Bloat check). Skip redundant second rounds and cross-model audits.
- **High-risk changes** (touching any of the four promises—saves/persistence, secret isolation, keys/proxy/SSRF, sandbox/consent/CSP—or `kernel/`, cross-platform IO, or milestone cutovers): up to **2 independent audit rounds**, plus **1 focused cross-model audit** on the minimal diff. If a blocker survives Round 2, redesign instead of patching a third time.
- **Right-size reasoning effort:** use light/low effort for copy, docs, and mechanical edits; medium effort for routine implementation and single-round reviews; high effort only for architecture, concurrency, or four-promise work. Reserve scarce cross-model auditors strictly for high-risk or milestone gates.
- **Lean/bloat veto on sight:** every reviewer rejects copied test boilerplate, wrong-tier E2E specs, dead code, redundant defensive layers, **and** cryptic line-golfing or needless abstraction layers during the normal review pass rather than deferring cleanup to later waves. Do not manually re-count invariants already guaranteed at zero token cost by `scripts/check.ts`.
- **Merge and triage:** integrate the verified branch into `main`, delete the temporary worktree/branch, and track any remaining minor follow-ups outside the repo (or in an issue / optional local `progress/` note).

### Audit Framing & Report Format

Anchor every audit on **invariants**, **state isolation**, **TOCTOU/concurrency**, **error handling**, and the **four promises** (saves are never damaged, secrets never leak, keys never leak, external code runs only after consent).

Structure audit output consistently:

- **Verdict**: `VERDICT: PASS` | `NEEDS FIXES` | `BLOCK` (only broken promises, data loss, unplayable flows, or failing checks block merge).
- **Must fix**: blocking findings with `file:line`, concrete reproduction or evidence, and minimal fix.
- **Should fix**: non-blocking reliability, security-in-depth, a11y, or correctness gaps.
- **Minor**: localized polish or i18n nits.
- **Not checked**: exact commands/probes executed and surfaces intentionally omitted.

### High-Signal Verification Probes

Use concrete, isolated probes rather than relying on static reading alone:

- **Cross-version saves**: generate multi-plugin SQLite saves on the baseline revision, open and download/restore them on the candidate revision, undo across plugin switches, and assert prior steps remain identical.
- **QuickJS sandbox portability**: import and execute external plugin code inside `cli/sandbox.ts` to verify no Node/filesystem/network leakage and clean per-call VM reset.
- **CSSOM & theme parity**: compare computed rules, colors, and contrast in real Chromium across dark/light modes and bundled themes instead of eyeballing stylesheets.
- **Strict nonce CSP**: attach a `securitypolicyviolation` listener before page load and assert `0` violations while exercising dialogs, sheets, dropdowns, selects, sliders, and toasts, alongside `0` `pageerror`, `0` `console.error`, and `0` unexpected `HTTP >= 400`.
- **Packaging & `.dockerignore` hygiene**: inspect BuildKit build contexts and staging whitelists so wildcard ignores (such as `assets` or `media`) never strip required source files and production bundles fail loudly when artifacts are missing.
- **Secret-safe real-API checks**: source credentials only inside an isolated subshell and reference only the variable name (`"key": "<ENV_VAR>"`) in temporary `models.json`—never read key files into context, echo values, or commit them. Simulate provider failures with synthetic keys to confirm zero fragments enter raw logs, error strings, or persisted indexes.

## 3. Trust-Boundary vs. Over-Defensive Discipline

Keep defenses crisp at real untrusted boundaries and prune redundant internal scaffolding.

| Category | Must Keep (Real Trust Boundaries) | Over-Defensive Anti-Patterns to Prune |
| --- | --- | --- |
| **HTTP, Auth & CSP** | `timingSafeEqual` auth, `sec-fetch-site`/`Origin`/`Host` CSRF checks, per-request random nonce CSP (`style-src 'self' 'nonce-...'`, `frame-ancestors 'none'`), byte-bounded UTF-8 body readers | Dual byte-vs-UTF-16 body readers; client-only validation duplicating authoritative server checks without UX value |
| **Network, Proxy & Keys** | Private/loopback/metadata IP & DNS-pinning SSRF guards, no-redirect & cross-origin header stripping, outer-proxy TLS verification, upstream error mapping to local classes, cross-chunk secret scrubbing | Double-scrubbing the same key on hot streaming paths when the callee already scrubs it; forwarding raw upstream provider bodies |
| **Imports & Sandboxes** | ZIP bomb/CRC/symlink/path-traversal guards, V1 read-only detection, `form` block guards (views-only, never `kernel@1/*`, no prototype keys), `card.media` (`http(s):` web URL check, non-web asset fork rewrite), `agent@1`/`watch@1` untrusted-input separation & cost-bearing consent flags, `react-markdown` (`urlTransform` `http(s):` only, zero `rehype-raw`), QuickJS + `--permission` isolation, SHA-256 consent digests (`409` on grant-time digest drift; load-time snapshot/contract mismatch rejects as untrusted), JSON Schema allowlists | Re-parsing already-validated internal objects across adjacent functions in the same trust layer |
| **Storage, Locks & Disk** | Atomic temp+backup+rollback commits (including `forkGame` asset cloning/rollback), `0o600`/ACL secrets files, dead-PID (`ESRCH`) lock recovery, PostgreSQL advisory locks, `O_EXCL`/`O_NOFOLLOW` markers | Pre-lock repeated full-pack scans/hashes duplicating the authoritative in-lock TOCTOU check; `existsSync` + `lstatSync` races (use one `lstatSync` + `ENOENT` guard); mutable error side-channels masking root-cause error propagation |
| **Client State & Themes** | No remote `url()`/`@import`/`data:` CSS injection, `theme.json` `settings` & `world.json` `themeSettings` sanitization, color whitelist, 4-layer Safe Mode sentinel, `localStorage` transaction rollback, sensitive-key stripping on settings export/import | Copy-pasting headless state machines outside `web/shared/`; per-plugin frontend special-casing duplicating generic `Block` rendering; swallowing invalid drafts silently on tab switches |

**Chesterton's Fence rule:** before deleting any seemingly heavy guard, check `git log -S` and `tests/` to verify whether it enforces a tested concurrency, cross-language, or regression invariant. Leave earned guards intact.

## 4. Frontend (`web-ui/`) Engineering Standards

`web-ui/` (sharing pure headless logic from `web/shared/`) is the sole default web frontend served from `web-ui/dist/`. Normative tokens, primitives, z-index ladder, and React 19 rules live in [web-ui/DESIGN_SYSTEM.md](../web-ui/DESIGN_SYSTEM.md), [web-ui/components.json](../web-ui/components.json), and [docs/themes.md](../docs/themes.md). Apply these operational gates to every `web-ui/` change:

- **Stack & supply-chain gates**: React 19 + shadcn/ui (`style: "new-york"`, **Radix UI only**—never mix Base UI) + Tailwind v4. Honor `pnpm-workspace.yaml` (`minimumReleaseAge: 4320` / 3-day release-age gate and `blockExoticSubdeps: true`) without exceptions or bypass flags.
- **Reusable UI Kit, headless state & zero per-plugin hardcoding**: reuse the fixed UI Kit primitives (`NumberStepper`, `SegmentedControl`, `ActionBar`, `SecretInput`, `SearchField`, `KeyCap`, `Button loading`, `SchemaForm`, `ConfirmDialog`, `CommandPalette`, `MediaLightbox`, `MediaView`, safe `react-markdown` + `remark-gfm` prose, `patterns.tsx`), keep pure client state machines in `web/shared/` or `web-ui/src/lib/` (such as `ActionDrafts`/`moveActionDrafts`) so they stay L1-testable, and drive gameplay UI strictly through the kernel's 5-block protocol (`text|card|choices|form|sound`, incl. `card.media`)—never add per-plugin or per-theme special-case frontend code.
- **Hard themeability invariant**: every new primitive and feature container MUST carry a semantic `data-slot="..."` attribute (preserving `data-plugin="<id>"` on plugin blocks), use semantic design tokens only (zero hardcoded hex/rgb, zero inline `style={{...}}` that blocks CSS overrides), and rely on Tailwind `@layer utilities` / `@layer components` (including base Home layouts `cinema`/`editorial`/`workbench`) so unlayered Theme Pack CSS (the 6 dual-mode packs `default`, `nocturne`, `ink-mist`, `lantern-chronicle`, `midnight-dossier`, `breeze-stage` plus external packs, with all ambient `@keyframes` disabled under `prefers-reduced-motion: reduce`) overrides any element with zero `!important`. Keep native `<progress>` inside meters, named Tailwind groups (`group/<name>`), and `useLayoutEffect` CSS variable positioning for the Floating Panel.
- **Security, CSP & 4-Layer Safe Mode**: strict per-request nonce CSP (zero `'unsafe-inline'`, zero `dangerouslySetInnerHTML`/`innerHTML`, zero AI SDK imports, `assetsInlineLimit: 0`), pure ASCII in `.ts`/`.tsx` (`scripts/check.ts`), zero client persistence of private-mode provider API keys (public-mode visitor credentials persist only as ciphertext in browser `localStorage` under `covel:publicModel`, with a separate non-exportable encryption key in IndexedDB, never on server disk or exports), and full preservation of 4-layer zero-code Safe Mode (`?safe=1`, 5× quick `Escape`, 15s external/custom theme trial, 300ms `<main>`/`settings-trigger` visibility sentinel).
- **i18n & accessibility**: 100% localized UI copy via `useApp().t()` across `en`/`zh`/`ja`/`ru` (0 hardcoded strings, 0 missing keys); WCAG 2.2 AA contrast across `#hex`/`rgb()`/`hsl()`; keyboard roving focus, accessible names on custom controls, modal trigger focus restoration, and portal-scoped `openOverlays` hotkey gating.
- **Verification**: run `pnpm run check:ui`, targeted `node --test --test-timeout=60000 tests/browser/<domain>.spec.ts` during dev, full `pnpm check` before commit, and visual checks across desktop (dark + light), tablet, and 390px phone (`zh-CN` or long-label locale) with `0px` horizontal overflow.

## 5. Three-Tier Test Pyramid

Verify every invariant **once at the lowest effective tier**, extract small local builders when 3+ cases share identical setups, and fold regressions (including audit fixes) into existing flows as concise assertions:

| Tier | Scope & Harness | Explicitly Avoid |
| --- | --- | --- |
| **L1 Memory Unit** (`tests/*.test.ts`, ms) | Default choice for plugin rules, schemas, parsers, state machines (`web/shared/*`, `web-ui/src/lib/*` like `ActionDrafts`), static scripts executed via `node:vm` (`site/home.js` in `tests/site.test.ts`), security validators, and bug regressions using `storageMemory()` + `tests/plugin-harness.ts` | Repeating SQLite restart, download/restore, temp-world `checkPack`, or CLI spawns per plugin (`kernel`, `storage`, and `worlds` tests already cover them), or copy-pasting identical multi-line model/plugin setup across cases |
| **L2 Protocol / Process** (`tests/*.test.ts`, s) | Real boundaries only: HTTP auth/CSRF/CSP/SSE, proxy SSRF/TLS, QuickJS sandbox, ZIP import, SQLite/PG persistence, multi-command CLI sessions via `tests/http-harness.ts` | Spawning a fresh `cli/play.ts` child process per assertion or copying `createWeb()` boilerplate outside `tests/http-harness.ts` |
| **L3 Browser E2E** (`tests/browser/*.spec.ts`, ref `<= 14` specs) | Real-browser concerns only: layout/responsive, zero CSP violations, focus/dialog/hotkey UX, live SSE/turn progress, theme CSSOM & 4-layer Safe Mode, smoke flows via `tests/browser/harness.ts` (1 Chromium per file; **share one `DemoServer`/`--public` server and multi-cycle helpers like `installStreamGate` across related cases**, isolating shared-server state by explicit world/save selection) | Spinning up Chromium for plugin rules or headless `web/shared/`/`web-ui/src/lib/` permutations, booting a fresh `--public` server per assertion, or keeping superseded legacy specs |

## 6. Token, Context & Docs Hygiene

- **Targeted reads over full dumps**: locate symbols with code search/`rg` and read only the needed line ranges—avoid loading full >400-line files or historical logs when only one handler changed.
- **Quiet test defaults & single full run**: `pnpm check`, `pnpm test`, and `pnpm test:browser` default to `--test-reporter=dot` (quiet on green, full stack trace on failure; use `pnpm test:verbose` when verbose spec output is needed). During iteration, run only the 1–2 affected test files; run the full suite once before commit/merge.
- **Session resets & optional local notes**: start fresh sessions between milestones instead of dragging heavily compacted threads; if optional local `progress/` notes are used in the main checkout, keep them compact and never commit them.
- **Edit canonical docs in place**: update existing canonical files (`README.md`, `README.zh-CN.md`, `docs/authors.md`, `docs/plugins.md`, `docs/packs.md`, `docs/themes.md`, `docs/reference/plugins.md`, `docs/zh/**`, `site/`, `dev/{design,spec,later,practices}.md`, `.claude/skills/*/SKILL.md`) alongside code changes, prune obsolete descriptions, run `pnpm exec tsc -p site && pnpm run check:site`, and rely on `scripts/check.ts` for `AGENTS.md <= 90` and `data-slot` parity.

## 7. Project Skills

Reusable project-level workflows live under `.claude/skills/`:

- `create-world`: author and validate pure-data worlds and extensions.
- `create-plugin`: author and validate QuickJS-sandboxed game plugins.
- `covel-webui`: build and verify `web-ui/` features against `web-ui/DESIGN_SYSTEM.md`.
- `live-playtest`: run a real-model, interactive CLI playtest as a player to reproduce gameplay/memory/CLI issues and audit `--debug` traces.
- `defensive-audit`: run a read-only trust-boundary vs. over-defensive complexity scan.
- `covel-audit`: run a read-only invariant, concurrency, and security audit.
