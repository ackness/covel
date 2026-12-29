---
name: defensive-audit
description: Run a read-only over-defensive complexity vs. trust-boundary audit on a Covel diff, module, or codebase to identify provably safe simplifications without weakening security, atomicity, or consent invariants. Use when auditing defensive bloat, redundant validation, or duplicated wrappers before refactoring.
---

# Over-Defensive Complexity vs. Trust-Boundary Audit

Audit code read-only to separate **earned trust-boundary defenses** (must keep) from **redundant defensive complexity** (provably safe to simplify). Never weaken Covel's four promises in [`AGENTS.md`](../../../AGENTS.md) or the real trust boundaries cataloged in [`dev/practices.md`](../../../dev/practices.md).

## Guardrails

- **Strictly read-only**: modify zero tracked repository files; write long reports only to a temporary path outside the repository if requested.
- **Zero security regressions**: never recommend removing or relaxing validation at untrusted external inputs, crash-recovery boundaries, or consent checks.
- **Evidence over intuition**: verify callers, tests, and Git history before recommending any deletion.
- **Clarity & flat structure**: never propose simplifications that obscure intent, pack logic into cryptic one-liners, or add extra indirection/abstraction layers just to reduce line count.

## Workflow

1. **Define diff-scoped baseline.**
   - Record `git rev-parse HEAD`, files in scope, and read [`dev/practices.md`](../../../dev/practices.md) §3 and §5. Use targeted line-range reads instead of loading unrelated modules; skip mechanical checks already enforced by `scripts/check.ts` (`data-slot`, inline styles, theme CSS, core borders).
   - *Done when*: every target file and its covering test files are mapped.
2. **Inventory real trust boundaries (Must Keep).**
   - Map every untrusted entry or recovery boundary in scope against the normative table in [`dev/practices.md`](../../../dev/practices.md) §3 (HTTP/auth/CSRF/CSP, SSRF/proxy/key scrubbing, ZIP/V1/`form`/`card.media`/Markdown/theme/QuickJS/consent imports, atomic storage/fork/locks, and client theme/Safe Mode/storage rollbacks).
   - *Done when*: each real boundary in scope is explicitly listed as untouchable with `file:line`.
3. **Scan for over-defensive anti-patterns, style/test bloat & ratchet wins.**
   - Look specifically for:
     - **Redundant internal re-parsing**: re-validating objects already parsed by the caller or the same function with an identical schema.
     - **Duplicate hot-path work**: double key-scrubbing, repeated pre-lock full-directory scans/hashes that duplicate an authoritative in-lock TOCTOU check, or redundant `mkdirSync`/safety checks already enforced by a lock wrapper.
     - **Side-channel workarounds**: mutable error-tracking globals or cleanup loops compensating for an upstream error-propagation gap that can be fixed at the root.
     - **Duplicated UI, static-site & CSS abstractions**: copy-pasted state machines outside `web/shared/` or `web-ui/src/lib/`, per-plugin frontend special-casing duplicating generic `Block` rendering, bespoke controls duplicating the UI Kit (`NumberStepper`, `SegmentedControl`, `ActionBar`, `SecretInput`, `SearchField`, `SchemaForm`), or `site/` stylesheets/scripts duplicating `site/style.css` (`@font-face`, resets, `.sr-only`/`.skip-link`, `prefers-reduced-motion`), repeated HTML/tablist templates, or dead CSS classes.
     - **Double-stat races**: `existsSync` followed by `lstatSync` (replace with a single `lstatSync` + `ENOENT` guard so broken symlinks cannot slip past).
     - **Frontend (`web-ui/`) defensive bloat**: hand-rolled IndexedDB/storage or blob-download wrappers duplicating shared headless modules, copy-pasted Portal/Focus/URL-decode helpers across components, repeated error-notice builders, unused UI primitive files or zero-consumer root Context providers, and redundant SSR `typeof window`/`document` guards in a client-only SPA.
     - **Test bloat & copy-paste shortcuts**: copied `setup()`/mock-server helpers duplicating `tests/{plugin,http}-harness.ts` or `tests/browser/harness.ts`, plugin, `web/shared/*`/`web-ui/src/lib/*` state-machine, or `site/*.js` (`node:vm`) assertions placed in fragmented L3 Playwright runs instead of L1 unit tests, specs booting a fresh `--public` server per assertion instead of sharing one server, repeated multi-line builders across 3+ test cases, and redundant `cli/play.ts` spawns.
   - *Done when*: each candidate has exact `file:line`, mechanism, and minimal replacement.
4. **Apply Chesterton's Fence.**
   - For every candidate simplification, inspect `git log -S`, matching `tests/` assertions, and (for `web-ui/` and `site/`) `web-ui/DESIGN_SYSTEM.md`, CSS cascade specificity (`:where(...)` / Tailwind `@layer` / unlayered Theme Pack overrides), **all** responsive breakpoints and dark/light tokens, React 19 StrictMode double-effect behavior, Radix Portal/FocusScope timing, `signals@1`/`watch@1` lifecycle edge cases (such as immediate-expiry `published`→`expired` sequencing), and ErrorBoundary crash-isolation fallbacks (such as opening a sheet while the main feature view is suspended or errored).
   - Move any guard protecting a real concurrency, cross-language, plugin-border (`scripts/check.ts`), accessibility, responsive-layout, or regression case—and any candidate whose "simplification" would make control flow denser or add needless layering—out of the simplify list and into *Chesterton's Fence (Reviewed & Kept)*.
   - *Done when*: every remaining recommendation is provably behavior-preserving against all existing tests, responsive/theme parity, and the four promises.
5. **Quantify and rank findings.**
   - Estimate net line reduction, separate dead-code removals from logic simplifications, group safe changes into independent execution batches (respecting `scripts/check.ts` plugin import borders), and list the exact test files verifying each batch.
   - *Done when*: the report is directly actionable without guessing.

## Report Format

Emit these sections in order:

1. **Verdict & Scope**: `VERDICT: PASS` | `PASS WITH SIMPLIFICATIONS` | `BLOCK` (use `BLOCK` only if a real defect, broken-symlink/state bug, or missing security guard was discovered alongside bloat), commit SHA, files audited, and estimated net line reduction.
2. **Must Keep (Real Trust Boundaries)**: table of boundary category, `file:line`, and risk guarded.
3. **Provably Safe Simplifications (Ranked by ROI)**: for each item, give `file:line`, what it currently guards, why it is redundant, minimal safe replacement, estimated net line delta, and covering tests.
4. **Dead Code / Unused Exports**: unused files, exports, zero-consumer Context providers, or dead DOM/SSR guards verified to have zero callers across source and tests.
5. **Chesterton's Fence (Reviewed & Kept)**: complex guards inspected and confirmed necessary, citing the test, UX/a11y invariant, or regression each protects.
6. **Recommended Execution Batches**: ordered, low-risk batches with disjoint file sets.
7. **Not Checked**: explicit list of excluded files, unexecuted tests, or runtime paths not inspected.
