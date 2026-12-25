# Covel V3 Engineering Practices

Agent-agnostic workflow, audit protocol, trust-boundary discipline, and frontend standards for Covel V3. Architecture lives in [design.md](design.md) and [spec.md](spec.md); repository rules live in [AGENTS.md](../AGENTS.md).

## 1. Parallel Slice Workflow

Run multiple contributors or agents safely by isolating files, branches, processes, and state:

- **Disjoint ownership.** Partition concurrent tasks by non-overlapping files or folders (one plugin folder, UI slice, or host module per writer). Land shared contract, kernel, core state, or lockfile changes first on their own before parallel slices branch from the updated integration branch.
- **One task = one branch = one worktree = one port.** Create an isolated worktree per writer (`git worktree add <worktree-dir> -b <type/slug> <base>`). Never share `git stash`; assign distinct HTTP server ports and distinct temporary `--games` / `--packs` directories.
- **Small commits and line alarms.** Keep each Conventional Commit focused (~200 changed code lines), passing `pnpm check` on every commit. Treat `scripts/check.ts` limits (`kernel <= 1500`, `plugins/* <= 500`, global line cap) as alarms to simplify rather than reasons to detour or split files artificially.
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
| **Imports & Sandboxes** | ZIP bomb/CRC/symlink/path-traversal guards, PNG IHDR/IDAT & base64 validation, V1 read-only detection, QuickJS + `--permission` isolation, SHA-256 consent digests (`409` on grant-time digest drift; load-time snapshot/contract mismatch rejects as untrusted), JSON Schema allowlists | Re-parsing already-validated internal objects across adjacent functions in the same trust layer |
| **Storage, Locks & Disk** | Atomic temp+backup+rollback commits, `0o600`/ACL secrets files, dead-PID (`ESRCH`) lock recovery, PostgreSQL advisory locks, `O_EXCL`/`O_NOFOLLOW` markers | Pre-lock repeated full-pack scans/hashes duplicating the authoritative in-lock TOCTOU check; `existsSync` + `lstatSync` races (use one `lstatSync` + `ENOENT` guard); mutable error side-channels masking root-cause error propagation |
| **Client State & Themes** | No remote `url()`/`@import`/`data:` CSS injection, color whitelist, `localStorage` transaction rollback, sensitive-key stripping on settings export/import | Copy-pasting headless state machines across UIs instead of sharing one pure module; swallowing invalid drafts silently on tab switches |

**Chesterton's Fence rule:** before deleting any seemingly heavy guard, check `git log -S` and `tests/` to verify whether it enforces a tested concurrency, cross-language, or regression invariant. Leave earned guards intact.

## 4. Frontend (`web-ui/`) Engineering Standards

The normative design tokens, primitives, z-index ladder, and React 19 Do/Don't rules live in [web-ui/DESIGN_SYSTEM.md](../web-ui/DESIGN_SYSTEM.md) and [web-ui/components.json](../web-ui/components.json). Keep those files as the single source of truth; apply these operational gates to every `web-ui/` change:

- **Stack & supply-chain gates**: React 19 + shadcn/ui (`style: "new-york"`, **Radix UI only**—never mix Base UI) + Tailwind v4. Honor `pnpm-workspace.yaml` (`minimumReleaseAge: 10080` / 7-day release-age gate and `blockExoticSubdeps: true`) without exceptions or bypass flags.
- **Security & CSP**: zero `'unsafe-inline'`, zero `dangerouslySetInnerHTML`/`innerHTML`, zero AI SDK imports, `assetsInlineLimit: 0`, pure ASCII in `.ts`/`.tsx` (enforced by `scripts/check.ts`), and zero client persistence of visitor or provider API keys.
- **Theme bridge & DOM contract**: bind Tailwind tokens one-way onto V3's 8 themes via `@theme inline`; preserve `.game`, `[data-plugin="..."]`, native `<progress>`, and named groups (`group/<name>`, never bare `.group`); compute readable `--on-accent` contrast across `#hex`, `rgb()`, and `hsl()`.
- **i18n & accessibility**: 100% localized UI copy via `useApp().t()` across `en`/`zh`/`ja`/`ru` (0 hardcoded strings, 0 missing keys); WCAG 2.2 AA contrast; keyboard roving focus, accessible names on custom controls, modal trigger focus restoration, and portal-scoped `openOverlays` hotkey gating.
- **Verification**: run `pnpm --dir web-ui run check`, root `pnpm check`, relevant `tests/browser/react-*.spec.ts` against a real `web/serve.ts` server (0 CSP/console/page/HTTP errors), and visual checks across desktop (dark + light) and 390px phone (`zh-CN` or long-label locale) with `0px` horizontal overflow.

## 5. Project Skills

Reusable project-level workflows live under `.claude/skills/`:

- `create-world`: author and validate pure-data worlds and extensions.
- `create-plugin`: author and validate QuickJS-sandboxed game plugins.
- `covel-webui`: build and verify `web-ui/` features against `web-ui/DESIGN_SYSTEM.md`.
- `defensive-audit`: run a read-only trust-boundary vs. over-defensive complexity scan.
- `covel-v3-audit`: run a read-only invariant, concurrency, and security audit.
