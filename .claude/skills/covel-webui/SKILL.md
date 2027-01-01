---
name: covel-webui
description: Build, modify, or verify Covel React 19, shadcn/ui, and Tailwind v4 interfaces under web-ui/ while preserving strict per-request nonce CSP, the 6-pack dual-mode Theme Pack CSS bridge, data-slot themeability, 100% 4-locale i18n, and WCAG 2.2 AA accessibility. Use when creating or editing web-ui/ features, components, styles, or React Playwright tests.
---

# Covel Web UI (`web-ui/`) Development

`web-ui/` (sharing pure headless logic from `web/shared/`) is the sole default Covel web frontend. Keep [`web-ui/DESIGN_SYSTEM.md`](../../../web-ui/DESIGN_SYSTEM.md), [`web-ui/components.json`](../../../web-ui/components.json), and [`docs/themes.md`](../../../docs/themes.md) as the single source of truth—do not duplicate their token tables here.

## Workflow

1. **Read contracts and reuse the fixed UI Kit & headless state.**
   - Read [`web-ui/DESIGN_SYSTEM.md`](../../../web-ui/DESIGN_SYSTEM.md), [`web-ui/components.json`](../../../web-ui/components.json), [`docs/themes.md`](../../../docs/themes.md), and [`dev/practices.md`](../../../dev/practices.md) §1, §4, §5.
   - Reuse the standardized UI Kit (`NumberStepper`, `SegmentedControl`, `ActionBar`, `SecretInput`, `SearchField`, `KeyCap`, `Button loading`, `SchemaForm` incl. `compact`, `ConfirmDialog`, `CommandPalette`, `MediaLightbox`, `MediaView`, `PublicNoticeBanner`, `NotFoundView`, `ReleaseDialog`, safe `react-markdown` + `remark-gfm` in `Prose.tsx`, and `patterns.tsx`), `web-ui/src/state/app.tsx`, and pure headless modules in `web/shared/` and `web-ui/src/lib/` (such as `ActionDrafts`/`moveActionDrafts`, `public-model-store.ts`, `theme-rescue.ts`) instead of duplicating state machines or inventing parallel controls.
   - *Done when*: every needed control maps to an existing primitive or L1-testable headless helper.
2. **Respect component, dependency, and protocol boundaries.**
   - **Radix UI only**: `web-ui/components.json` pins `style: "new-york"`, while Radix-only (`radix-ui`) is enforced through `web-ui/package.json` dependencies and source imports. Never mix Base UI into `web-ui/`.
   - **Supply-chain gates**: honor `pnpm-workspace.yaml` (`minimumReleaseAge: 10080`, `blockExoticSubdeps: true`) without bypass flags.
   - **Zero per-plugin hardcoding**: gameplay plugins communicate solely through the kernel's 5-block protocol (`text`, `card` incl. `card.media`, `choices`, `form`, `sound`). Never add plugin-specific UI branches; render plugin forms generically via `form-block` (`point-buy` budget/costs, `inline` toolbars) and card media via `MediaView`.
   - **React 19 hygiene, turn recovery & mechanical gates**: function components everywhere (except the React class `ErrorBoundary`), zero `forwardRef`, zero `any`, zero `GET EventSource` (use POST fetch SSE `streamGameEvents`), preserve per-branch draft/rewrite isolation (`ActionDrafts`), live turn progress (`generating_story`/`settling`), and request-ID replay cancellation, and never persist private-mode provider API keys client-side (public-mode visitor keys persist only in browser `localStorage` under `covel:publicModel`, never on server disk or exports). `scripts/check.ts` mechanically enforces pure ASCII, zero raw HTML sinks / `rehype-raw`, zero AI SDK imports, zero JSX inline `style={{`, `web-ui <= 21058`, `data-slot` catalog parity with `docs/themes.md`, and zero `!important`/`@import`/external `url(` in `themes/`.
   - *Done when*: code uses only sanctioned primitives, passes strict TypeScript, and keeps all mutations authoritative.
3. **Preserve hard themeability, responsive parity, nonce CSP, Floating Panel, and 4-Layer Safe Mode.**
   - **Hard themeability & CSS deduplication**: every new primitive and feature container MUST carry a semantic `data-slot="..."` attribute (preserving `data-plugin="<id>"` on plugin blocks), use semantic tokens only (zero hardcoded hex/rgb, zero inline `style={{...}}` that blocks CSS overrides), and rely on Tailwind `@layer utilities` / `@layer components` (or `:where(...)` low-specificity base resets on static `site/` pages) so unlayered Theme Pack CSS and component/responsive rules always win with zero `!important`. Keep native `<progress>` inside meters, named groups (`group/<name>`, never bare `.group`), `@media (prefers-reduced-motion: reduce)` neutralization on any ambient animation, and **all** existing responsive breakpoints and dark/light adaptations intact when refactoring CSS.
   - **Theme Packs & Floating Panel**: support all 6 dual-mode built-in packs (`default`, `nocturne`, `ink-mist`, `lantern-chronicle`, `midnight-dossier`, `breeze-stage`), declarative `theme.json` `settings` via compact `SchemaForm`, Global/World/Save scopes, and `useLayoutEffect` CSS variable positioning for `floating-panel` (never CSP-unsafe inline `<style>` tags).
   - **Strict nonce CSP & Safe Mode**: maintain `style-src 'self' 'nonce-...'` (`0` `'unsafe-inline'`, `assetsInlineLimit: 0`) and preserve all 4 Safe Mode layers (`?safe=1` banner, 5× quick `Escape`, 15s external/custom trial, 300ms `<main>` + `[data-slot="settings-trigger"]` visibility sentinel).
   - **Overlay lifecycle**: mount `OverlayTracker` / `useTrackOverlay()` only while actually open (dialogs, sheets, selects, and dropdown menus) so `openOverlays` tracks active count and returns to `0` when closed, and pair it with `FocusRestorer` (`web-ui/src/state/overlays.tsx`) to restore focus to the trigger on close without yanking focus away if the user already moved focus elsewhere. Keep skip-to-content focus local (`e.preventDefault()`, never mutating `location.hash`).
   - *Done when*: all 6 dual-mode Theme Packs, declarative settings, floating panels, responsive layouts, and nested overlays work with `0` CSP violations.
4. **Enforce 100% i18n and WCAG 2.2 AA accessibility.**
   - Route every visible label, placeholder, tooltip, aria-label, close label (`closeLabel={t("close")}`), and error through `useApp().t()` across `en`, `zh`, `ja`, and `ru` (zero hardcoded UI strings, zero missing keys).
   - Forward accessible names to custom controls (`Slider` thumbs, `IconButton`), sync roving DOM `.focus()` with `aria-controls`/`aria-labelledby` on custom tablists, keep array-row IDs unique, and preserve WCAG 2.2 AA contrast across `#hex`/`rgb()`/`hsl()`.
   - *Done when*: keyboard navigation, focus restoration, and localized UI work cleanly in desktop, tablet, and 390px mobile layouts (including short landscape screens) with `0px` horizontal overflow.
5. **Verify leanly on a real server before delivery.**
   - During iteration run only the affected domain spec (`node --test --test-timeout=60000 tests/browser/<domain>.spec.ts`); before commit run:
     ```sh
     pnpm run check:ui
     pnpm check
     node --test --test-timeout=60000 tests/browser/react-home.spec.ts tests/browser/react-game.spec.ts tests/browser/react-settings.spec.ts
     ```
   - Assert `0` `securitypolicyviolation` CSP events, `0` `pageerror`, `0` `console.error`, and `0` unexpected `HTTP >= 400`.
   - Follow the 3-tier test pyramid (`dev/practices.md` §5): test pure `web/shared/*` and `web-ui/src/lib/*` state machines (e.g. `ActionDrafts`) in fast L1 `tests/web-shared.test.ts`; add browser assertions to the matching existing domain spec using `tests/browser/harness.ts`, **sharing one `DemoServer`/`--public` server and reusable multi-cycle helpers (e.g. `installStreamGate`) across related assertions**, explicitly selecting the target world before opening a save ID on a shared server, and never creating standalone `*-fixes`/`*-regression` test files.
   - Visually inspect real Chromium renders across desktop (dark + light), tablet, and 390px phone (`zh-CN` or long-label locale); copy `~/.covel/games.db*` to a temporary folder outside the repo when testing real saves and delete the copy afterward.
   - *Done when*: all checks pass on clean HEAD and visual checks confirm crisp layout, responsive parity, and contrast.
