# Covel V3 Engineering Practices

Agent-agnostic workflow, audit protocol, trust-boundary discipline, and frontend standards for Covel V3. Architecture lives in [design.md](design.md) and [spec.md](spec.md); repository rules live in [AGENTS.md](../AGENTS.md).

## 1. Parallel Slice Workflow

Run multiple contributors or agents safely by isolating files, branches, processes, and state:

- **Disjoint ownership.** Partition concurrent tasks by non-overlapping files or folders (one plugin folder, UI slice, or host module per writer). Land shared contract, kernel, core state, or lockfile changes first on their own before parallel slices branch from the updated integration branch.
- **One task = one branch = one worktree = one port.** Create an isolated worktree per writer (`git worktree add <worktree-dir> -b <type/slug> <base>`). Never share `git stash`; assign distinct HTTP server ports and distinct temporary `--games` / `--packs` directories.
- **Small commits and line alarms.** Keep each Conventional Commit focused (~200 changed code lines), passing `pnpm check` on every commit. Treat `scripts/check.ts` limits (`kernel <= 1500`, `plugins/* <= 500`, `all code <= 18600`, `web-ui <= 19500`) as alarms to simplify rather than reasons to detour or split files artificially.
- **Flake triage without loosening gates.** When parallel worktrees trigger a host-contention timeout, reproduce the test solo in a clean run before concluding it is a flake. Never hide regressions by raising timeouts, skipping assertions, or weakening checks.
- **Copied-DB live verification.** Never point tests or trial servers at a user's live `~/.covel-v3/games.db`. Copy `games.db` (plus `-wal`/`-shm` sidecars if present) into a temporary directory outside the repository, run `--games <temp>/games.db`, inspect real saves with zero console/HTTP/CSP errors, and delete the temporary directory afterward.

## 2. Two-Round Independent Audit Loop

Non-trivial changes pass through independent review before merging:

1. **Author** builds, runs local checks, and delivers commits with explicit checks run and gaps left unverified.
2. **Round 1 read-only audit** (by someone who did not write the code) inspects invariants, concurrency, trust boundaries, and runtime probes without editing tracked files.
3. **Fix 1** addresses every blocker and agreed improvement with targeted regression tests.
4. **Round 2 verification audit** confirms fixes empirically and checks for regressions; at most two rounds total. If a blocker survives Round 2, redesign instead of patching a third time.
5. **Merge and triage** integrates the verified branch, deletes the temporary worktree/branch, and logs remaining minor items for a dedicated cleanup pass.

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
| **Imports & Sandboxes** | ZIP bomb/CRC/symlink/path-traversal guards, PNG IHDR/IDAT & base64 validation, `POST /packs/import-sillytavern` upload bounds, V1 read-only detection, `form` block guards (views-only, never `kernel@1/*`, no prototype keys), `card.media` (`http(s):` web URL check, non-web asset fork rewrite), `react-markdown` (`urlTransform` `http(s):` only, zero `rehype-raw`), QuickJS + `--permission` isolation, SHA-256 consent digests (`409` on grant-time digest drift; load-time snapshot/contract mismatch rejects as untrusted), JSON Schema allowlists | Re-parsing already-validated internal objects across adjacent functions in the same trust layer |
| **Storage, Locks & Disk** | Atomic temp+backup+rollback commits (including `forkGame` asset cloning/rollback), `0o600`/ACL secrets files, dead-PID (`ESRCH`) lock recovery, PostgreSQL advisory locks, `O_EXCL`/`O_NOFOLLOW` markers | Pre-lock repeated full-pack scans/hashes duplicating the authoritative in-lock TOCTOU check; `existsSync` + `lstatSync` races (use one `lstatSync` + `ENOENT` guard); mutable error side-channels masking root-cause error propagation |
| **Client State & Themes** | No remote `url()`/`@import`/`data:` CSS injection, `theme.json` `settings` & `world.json` `themeSettings` sanitization, color whitelist, 4-layer Safe Mode sentinel, `localStorage` transaction rollback, sensitive-key stripping on settings export/import | Copy-pasting headless state machines outside `web/shared/`; per-plugin frontend special-casing duplicating generic `Block` rendering; swallowing invalid drafts silently on tab switches |

**Chesterton's Fence rule:** before deleting any seemingly heavy guard, check `git log -S` and `tests/` to verify whether it enforces a tested concurrency, cross-language, or regression invariant. Leave earned guards intact.

## 4. Frontend (`web-ui/`) Engineering Standards

`web-ui/` (sharing pure headless logic from `web/shared/`) is the sole default web frontend served from `web-ui/dist/`. Normative tokens, primitives, z-index ladder, and React 19 rules live in [web-ui/DESIGN_SYSTEM.md](../web-ui/DESIGN_SYSTEM.md), [web-ui/components.json](../web-ui/components.json), and [docs/themes.md](../docs/themes.md). Apply these operational gates to every `web-ui/` change:

- **Stack & supply-chain gates**: React 19 + shadcn/ui (`style: "new-york"`, **Radix UI only**—never mix Base UI) + Tailwind v4. Honor `pnpm-workspace.yaml` (`minimumReleaseAge: 10080` / 7-day release-age gate and `blockExoticSubdeps: true`) without exceptions or bypass flags.
- **Reusable UI Kit & zero per-plugin hardcoding**: reuse the fixed UI Kit primitives (`NumberStepper`, `SegmentedControl`, `ActionBar`, `SecretInput`, `SearchField`, `KeyCap`, `Button loading`, `SchemaForm`, `ConfirmDialog`, `CommandPalette`, `MediaLightbox`, `MediaView`, safe `react-markdown` + `remark-gfm` prose, `patterns.tsx`) and drive gameplay UI strictly through the kernel's 5-block protocol (`text|card|choices|form|sound`, incl. `card.media`)—never add per-plugin or per-theme special-case frontend code.
- **Hard themeability invariant**: every new primitive and feature container MUST carry a semantic `data-slot="..."` attribute (preserving `data-plugin="<id>"` on plugin blocks), use semantic design tokens only (zero hardcoded hex/rgb, zero inline `style={{...}}` that blocks CSS overrides), and rely on Tailwind `@layer utilities` / `@layer components` (including base Home layouts `cinema`/`editorial`/`workbench`) so unlayered Theme Pack CSS (the 5 dual-mode packs `default`, `ink-mist`, `lantern-chronicle`, `midnight-dossier`, `breeze-stage` plus external packs, with all ambient `@keyframes` disabled under `prefers-reduced-motion: reduce`) overrides any element with zero `!important`. Keep native `<progress>` inside meters, named Tailwind groups (`group/<name>`), and `useLayoutEffect` CSS variable positioning for the Floating Panel.
- **Security, CSP & 4-Layer Safe Mode**: strict per-request nonce CSP (zero `'unsafe-inline'`, zero `dangerouslySetInnerHTML`/`innerHTML`, zero AI SDK imports, `assetsInlineLimit: 0`), pure ASCII in `.ts`/`.tsx` (`scripts/check.ts`), zero client persistence of API keys, and full preservation of 4-layer zero-code Safe Mode (`?safe=1`, 5× quick `Escape`, 15s external/custom theme trial, 300ms `<main>`/`settings-trigger` visibility sentinel).
- **i18n & accessibility**: 100% localized UI copy via `useApp().t()` across `en`/`zh`/`ja`/`ru` (0 hardcoded strings, 0 missing keys); WCAG 2.2 AA contrast across `#hex`/`rgb()`/`hsl()`; keyboard roving focus, accessible names on custom controls, modal trigger focus restoration, and portal-scoped `openOverlays` hotkey gating.
- **Verification**: run `pnpm --dir web-ui run check`, root `pnpm check`, relevant `tests/browser/react-*.spec.ts` against a real `web/serve.ts` server (0 CSP/console/page/HTTP errors), and visual checks across desktop (dark + light) and 390px phone (`zh-CN` or long-label locale) with `0px` horizontal overflow.
- **Lean testing discipline**:
  - **Test once at the lowest layer**: test plugin rules, schemas, parsers, and protocol invariants in fast `tests/*.test.ts` unit tests—never spin up Chromium for plugin logic rendered via the generic 5-block UI.
  - **One spec per UI domain, zero duplicate specs**: add new UI assertions to the matching domain spec (`react-home`, `react-settings`, `react-themes-rescue`, `react-game`, `react-forms-float`, `react-shell-ux`, `react-media-stage`, `official-worlds`, `packs-permissions`, `reading`, `browser-saves`, etc.); delete superseded legacy specs in the same PR.
  - **Share `tests/browser/harness.ts` & reuse browsers/servers**: reuse `openApp`/`openPage`, `createAndOpenGame`, `finishSetupChoices`, `startMockAiServer`, and `makeTestPng`/`makeTestWav` instead of copy-pasting mock servers or CSP traps; keep 1 Chromium launch per file and share 1 server across compatible tests.
  - **No tautological or copy-paste boilerplate**: cover regressions (including audit fixes) with focused assertions inside an existing flow rather than spawning a standalone file or extra server.

## 5. Docs Sync & Anti-Bloat Discipline

- **Edit canonical docs in place**: when features, contracts, themes, or UI primitives change, update the existing canonical files (`README.md`, `README.zh-CN.md`, `docs/authors.md`, `docs/themes.md`, `dev/{design,spec,later,practices}.md`, and `.claude/skills/*/SKILL.md`) alongside the code change—never create overlapping new markdown files.
- **Prune as you add**: delete obsolete legacy descriptions whenever new behavior replaces old behavior so documentation volume stays lean and accurate.
- **Verify docs site**: always run `pnpm --dir site run check` and confirm `AGENTS.md` stays strictly `<= 90` lines.

## 6. Project Skills

Reusable project-level workflows live under `.claude/skills/`:

- `create-world`: author and validate pure-data worlds and extensions.
- `create-plugin`: author and validate QuickJS-sandboxed game plugins.
- `covel-webui`: build and verify `web-ui/` features against `web-ui/DESIGN_SYSTEM.md`.
- `defensive-audit`: run a read-only trust-boundary vs. over-defensive complexity scan.
- `covel-v3-audit`: run a read-only invariant, concurrency, and security audit.
