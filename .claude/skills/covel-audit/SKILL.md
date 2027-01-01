---
name: covel-audit
description: Run a read-only invariant, concurrency, and security audit of Covel changes across kernel, plugins, storage, models, sandbox, CLI, web UI, and docs using the four promises and concrete probes. Use when auditing a branch, PR, release candidate, or subsystem before merge.
---

# Covel Read-Only Invariant & Security Audit

Conduct an independent, read-only audit of Covel code, docs, or tests. Ground every finding in exact `file:line` references and concrete reproduction or invariant evidence. Keep [`AGENTS.md`](../../../AGENTS.md) and [`dev/practices.md`](../../../dev/practices.md) as the normative rulebook.

## Guardrails

- **Strictly read-only**: modify zero tracked repository files and leave the working tree clean. Write long reports only to a temporary path outside the repository when asked.
- **Protect user data and secrets**: never read live `~/.covel/games.db` directly (copy `games.db` together with any `-wal` and `-shm` sidecars to a temp directory outside the repo when probing live saves, and delete the temp directory afterward); never read, echo, or commit real API keys; never make paid model calls.
- **Evidence first**: empirically reproduce runtime bugs with isolated probes (temporary DBs, mocked providers, isolated Chromium) before elevating them to blockers.

## Workflow

1. **Establish risk-tiered, diff-focused scope.**
   - Record `git rev-parse HEAD`, base comparison range, touched files, and `git status --short`.
   - Read [`AGENTS.md`](../../../AGENTS.md), [`dev/practices.md`](../../../dev/practices.md), and only the specs relevant to touched files (locate target lines with `rg` rather than reading whole unrelated files).
   - **Skip mechanical re-counting**: `scripts/check.ts` already enforces core borders, `AGENTS.md <= 90`, `data-slot` catalog parity, pure ASCII, AI SDK/HTML-sink/JSX-inline-style/theme-CSS bans, and anti-boilerplate test hygiene at zero token cost—verify `node scripts/check.ts` passes instead of manually counting those.
   - *Done when*: touched subsystems, risk tier (routine vs. four-promise/kernel/milestone), and applicable invariants are mapped.
2. **Audit the four promises.**
   - **Saves are never damaged**: check atomic step commits, step-0/crash error propagation, undo/retry/branch/`goto`/restart/download/restore integrity, `forkGame` (`POST /games/:id/fork`) lineage + cloned asset isolation + rollback on failure, cross-version save loading, V1 read-only refusal, and public-mode IndexedDB quota/conflict/eviction/idle recovery.
   - **Secrets never leak**: verify hidden lore, hidden plot points, hidden values/stages, and hidden relations stay invisible to players and unrevealed prompts (including `always: true` interactions) and never drive visible notices or public check modifiers.
   - **Keys never leak**: verify upstream HTTP/SSE/media errors map to local fixed classes (zero partial key tails or proxy credentials in error strings, raw JSONL logs, or persisted media indexes), cross-chunk streaming scrubbing works without corrupting normal prose, and public visitor keys stay strictly in browser `localStorage` (`covel:publicModel`, for restart rehydration) and ephemeral server memory—never touching server disk, `sessionStorage`, IndexedDB, exports, or `/start` snapshots.
   - **Code runs only after consent**: verify untrusted packs are never imported before consent, SHA-256 digests bind module and `texts/` bytes (`409` on grant-time digest drift in `cli/trust.ts`, while load-time snapshot or declared-contract mismatch rejects the plugin as untrusted in `cli/plugins.ts`), QuickJS + Node `--permission` isolate external code, and `kernel@1` handoff stays restricted.
   - *Done when*: each promise in scope is explicitly verified or has a reproducible finding.
3. **Audit subsystem boundaries, theme safety, static site, and docs sync.**
   - **Kernel & plugins**: three-concept discipline, import borders and line limits (`scripts/check.ts`), `type: "form"` security invariants (allowed only in `view@1`, never step `shows`, never `kernel@1/*`, no prototype keys in `input`/`nest`/field `name`), `card.media` invariants (`http(s):` web URLs only, non-web asset IDs cloned on fork), `decision@1` never-default fallback & Vercel AI Gateway ambient key/OIDC isolation, `model@1/supportsParallelText` checking live config before fallback, `official.watch`/`signals@1` lifecycle invariants (optional dep validation like `expiresAt.elapsed` requiring `time@1`, `signals@1/changed` filtering active transition `kind`, ordered `published`→`expired` emission, cure/new-occurrence separation), `every(...)` multi-provider lookup (`persona@1` `find(Boolean)`), `ctx.step.retry` + `CONTEXT_LIMIT` cross-retry compaction bounds, request-ID replay cancellation, re-entrant `changes@1` atomicity, cache prefix stability, pure-ASCII source + complete `texts/` keys.
   - **CLI, host & network**: SSRF/DNS-pinning/no-redirect/TLS proxy checks, byte-bounded body reads (rejecting oversized bodies *before* allocating/copying), ZIP/V1 import validation, `theme.json` `settings` & `world.json` `themeSettings` sanitization (key/range/color/target regexes, no duplicate targets or prototype keys), dead-PID lock safety, World Editor bilingual `{ file }` preservation when optional `min(1)` fields are omitted in one language (`applyEditorPatch` / `patchValueWithRefs`), and Docker `.dockerignore`/BuildKit and Electron staging parity.
   - **Web UI (`web-ui/` & `web/shared/`)**: strict per-request nonce CSP (`securitypolicyviolation === 0`, zero `'unsafe-inline'`, zero raw HTML sinks or `rehype-raw`, `react-markdown` `http(s):`-only `urlTransform`), POST fetch SSE event ordering, single-subscription lifecycle, live turn progress (`generating_story`/`settling`), and per-branch `ActionDrafts` draft/rewrite recovery across reconnects/branch switches; `data-slot` & `data-plugin` themeability coverage; fixed UI Kit reuse (zero per-plugin frontend hardcoding, zero hardcoded hex/rgb or blocking inline styles); 6 dual-mode Theme Pack CSSOM & WCAG 2.2 AA contrast (including `rgb()`/`hsl()` and `prefers-reduced-motion: reduce`); 4-layer Safe Mode sentinel resilience (malicious external CSS hiding `<main>` or `[data-slot="settings-trigger"]` auto-reverts within 300ms); 100% 4-locale i18n; keyboard/focus restoration across `Dialog`, `Sheet`, AND `AlertDialog`/`ConfirmDialog`; overlay `<ErrorBoundary>` fallback placement inside the viewport with a dismissible Close control (never trapped below an `h-dvh overflow-hidden` shell); `React.lazy` rejection reset on route return/close; portal-scoped `openOverlays` hotkey gating; and 390px mobile + short-landscape `0px` overflow.
   - **Docs & showcase site (`site/`)**: shared `site/style.css` reuse (zero duplicated `@font-face`/resets), low-specificity base resets (`:where(...)`) preserving component/responsive cascade, all dark/light tokens and responsive breakpoints intact across desktop/tablet/mobile, safe release-asset regexes (excluding `portable` from installer patterns) + clickable Releases fallback links on API failure/missing assets, `pnpm exec tsc -p site && pnpm run check:site`, and `node:vm` tests in `tests/site.test.ts`.
   - **Lean, Bloat & Test-Tier Gate**: reject copied test boilerplate, newly created standalone regression/duplicate test files, Chromium E2E tests exercising pure plugin or `web/shared/`/`web-ui/src/lib/` logic that belongs in L1 `tests/*.test.ts`, per-assertion `--public` server boots that should share one server, duplicated CSS/templates across `site/` or `web-ui/`, dead code, hot-loop `.slice()`/`.find()`/`.includes()`/repeated normalization or unhoisted `Intl.*` churn, comma-expression side effects, deep `else if`/JSX nesting, and cryptic line-golfing or over-layered abstractions that hurt readability (accept justified growth cleanly when `scripts/check.ts` prints an advisory size alarm). Verify canonical docs (`docs/authors.md`, `docs/plugins.md`, `docs/packs.md`, `docs/reference/plugins.md`, `docs/zh/**`) were updated in place without overlapping markdown files.
   - *Done when*: every touched subsystem has been inspected and probed against failure/concurrency paths.
4. **Run targeted verification checks and probes.**
   - Run `pnpm check` (quiet dot reporter) plus only the suites relevant to the diff (`pnpm run check:ui`, `pnpm exec tsc -p site && pnpm run check:site`, targeted `tests/browser/<domain>.spec.ts`); do not run the full browser suite for backend-only diffs unless requested. Use isolated inline probes for subtle races (concurrent edits, `409` conflicts, simulated 401 key echoes, cookie/idle eviction, malicious theme CSS hiding `<main>`, offline chunk retry, multi-viewport `site/` CSS cascade).
   - For Playwright/Chromium probes on game routes (`/#/<id>`), wait with `waitUntil: "domcontentloaded"` and `document.documentElement.dataset.state` (`idle`/`choice`/`failed`) rather than `networkidle`, since POST SSE streams intentionally stay open.
   - *Done when*: every reported defect has concrete reproduction output and every skipped check is recorded.
5. **Write the triage report.**
   - Classify strictly: only broken promises, data loss, unplayable flows, or failing checks belong in `Must fix`.

## Report Format

Always return these exact sections:

1. **Summary & Verdict**: scope, commit SHA, and **`VERDICT: PASS` | `NEEDS FIXES` | `BLOCK`**.
2. **Must fix** (blocks merge): numbered items with `file:line`, concrete reproduction/evidence, and minimal fix.
3. **Should fix**: non-blocking correctness, security-in-depth, a11y, themeability, or test-coverage gaps.
4. **Minor**: localized polish, i18n, or documentation nits.
5. **Not checked**: exact commands/probes executed plus every surface intentionally omitted (live DB, real models, OS targets, unexecuted suites).
