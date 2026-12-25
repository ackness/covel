---
name: covel-v3-audit
description: Run a read-only invariant, concurrency, and security audit of Covel V3 changes across kernel, plugins, storage, models, sandbox, CLI, web UI, and docs using the four promises and concrete probes. Use when auditing a branch, PR, release candidate, or subsystem before merge.
---

# Covel V3 Read-Only Invariant & Security Audit

Conduct an independent, read-only audit of Covel V3 code, docs, or tests. Ground every finding in exact `file:line` references and concrete reproduction or invariant evidence. Keep [`AGENTS.md`](../../../AGENTS.md) and [`dev/practices.md`](../../../dev/practices.md) as the normative rulebook.

## Guardrails

- **Strictly read-only**: modify zero tracked repository files and leave the working tree clean. Write long reports only to a temporary path outside the repository when asked.
- **Protect user data and secrets**: never read live `~/.covel-v3/games.db` directly (copy `games.db` together with any `-wal` and `-shm` sidecars to a temp directory outside the repo when probing live saves, and delete the temp directory afterward); never read, echo, or commit real API keys; never make paid model calls.
- **Evidence first**: empirically reproduce runtime bugs with isolated probes (temporary DBs, mocked providers, isolated Chromium) before elevating them to blockers.

## Workflow

1. **Establish scope and baseline.**
   - Record `git rev-parse HEAD`, base comparison range, touched files, and `git status --short`.
   - Read [`AGENTS.md`](../../../AGENTS.md), [`dev/practices.md`](../../../dev/practices.md), and relevant design/contract specs (`dev/design.md`, `dev/spec.md`, `docs/themes.md`, `web-ui/DESIGN_SYSTEM.md`).
   - *Done when*: touched subsystems and applicable invariants are mapped.
2. **Audit the four promises.**
   - **Saves are never damaged**: check atomic step commits, step-0/crash error propagation, undo/retry/branch/`goto`/restart/download/restore integrity, `forkGame` (`POST /games/:id/fork`) lineage + cloned asset isolation + rollback on failure, cross-version save loading, V1 read-only refusal, and public-mode IndexedDB quota/conflict/eviction/idle recovery.
   - **Secrets never leak**: verify hidden lore, hidden plot points, hidden values/stages, and hidden relations stay invisible to players and unrevealed prompts (including `always: true` interactions) and never drive visible notices or public check modifiers.
   - **Keys never leak**: verify upstream HTTP/SSE/media errors map to local fixed classes (zero partial key tails or proxy credentials in error strings, raw JSONL logs, or persisted media indexes), cross-chunk streaming scrubbing works without corrupting normal prose, and public visitor keys never touch `localStorage`, `sessionStorage`, IndexedDB, exports, or `/start` snapshots.
   - **Code runs only after consent**: verify untrusted packs are never imported before consent, SHA-256 digests bind module and `texts/` bytes (`409` on grant-time digest drift in `cli/trust.ts`, while load-time snapshot or declared-contract mismatch rejects the plugin as untrusted in `cli/plugins.ts`), QuickJS + Node `--permission` isolate external code, and `kernel@1` handoff stays restricted.
   - *Done when*: each promise in scope is explicitly verified or has a reproducible finding.
3. **Audit subsystem boundaries, theme safety, and docs sync.**
   - **Kernel & plugins**: three-concept discipline, import borders and line limits (`scripts/check.ts`), `type: "form"` security invariants (allowed only in `view@1`, never step `shows`, never `kernel@1/*`, no prototype keys in `input`/`nest`/field `name`), `card.media` invariants (`http(s):` web URLs only, non-web asset IDs cloned on fork), `decision@1` never-default fallback & Vercel AI Gateway ambient key/OIDC isolation, re-entrant `changes@1` atomicity, cache prefix stability, pure-ASCII source + complete `texts/` keys.
   - **CLI, host & network**: SSRF/DNS-pinning/no-redirect/TLS proxy checks, byte-bounded body reads (rejecting oversized bodies *before* allocating/copying), ZIP/PNG/V1 and `POST /packs/import-sillytavern` import validation, `theme.json` `settings` & `world.json` `themeSettings` sanitization (key/range/color/target regexes, no duplicate targets or prototype keys), dead-PID lock safety, World Editor bilingual `{ file }` preservation when optional `min(1)` fields are omitted in one language (`applyEditorPatch` / `patchValueWithRefs`), and Docker `.dockerignore`/BuildKit and Electron staging parity.
   - **Web UI (`web-ui/` & `web/shared/`)**: strict per-request nonce CSP (`securitypolicyviolation === 0`, zero `'unsafe-inline'`, zero raw HTML sinks or `rehype-raw`, `react-markdown` `http(s):`-only `urlTransform`), POST fetch SSE event ordering and single-subscription lifecycle, `data-slot` & `data-plugin` themeability coverage, fixed UI Kit reuse (zero per-plugin frontend hardcoding, zero hardcoded hex/rgb or blocking inline styles), 5 dual-mode Theme Pack CSSOM & WCAG 2.2 AA contrast (including `rgb()`/`hsl()` and `prefers-reduced-motion: reduce`), 4-layer Safe Mode sentinel resilience (malicious external CSS hiding `<main>` or `[data-slot="settings-trigger"]` auto-reverts within 300ms), 100% 4-locale i18n, keyboard/focus restoration across `Dialog`, `Sheet`, AND `AlertDialog`/`ConfirmDialog`, overlay `<ErrorBoundary>` fallback placement inside the viewport with a dismissible Close control (never trapped below an `h-dvh overflow-hidden` shell), `React.lazy` rejection reset on route return/close, portal-scoped `openOverlays` hotkey gating, and 390px mobile `0px` overflow.
   - **Docs Sync & Anti-Bloat**: verify canonical docs (`README*.md`, `docs/*.md`, `dev/*.md`, `.claude/skills/*/SKILL.md`) were updated in place alongside code changes with stale legacy text deleted, zero overlapping markdown files added, `AGENTS.md <= 90` lines, and `pnpm --dir site run check` green.
   - *Done when*: every touched subsystem has been inspected and probed against failure/concurrency paths.
4. **Run verification checks and targeted probes.**
   - Run applicable static, unit, and browser checks (`pnpm check`, `pnpm --dir web-ui run check`, targeted `tests/browser/*.spec.ts`, `pnpm --dir site run check`) and isolated inline probes for subtle races (concurrent edits, `409` conflicts, simulated 401 key echoes, cookie/idle eviction, malicious theme CSS hiding `<main>`, offline chunk retry).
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
