---
name: covel-webui
description: Build, modify, or verify Covel V3 React 19, shadcn/ui, and Tailwind v4 interfaces under web-ui/ while preserving strict per-request nonce CSP, the 5-pack dual-mode Theme Pack CSS bridge, data-slot themeability, 100% 4-locale i18n, and WCAG 2.2 AA accessibility. Use when creating or editing web-ui/ features, components, styles, or React Playwright tests.
---

# Covel V3 Web UI (`web-ui/`) Development

`web-ui/` (sharing pure headless logic from `web/shared/`) is the sole default Covel V3 web frontend. Keep [`web-ui/DESIGN_SYSTEM.md`](../../../web-ui/DESIGN_SYSTEM.md), [`web-ui/components.json`](../../../web-ui/components.json), and [`docs/themes.md`](../../../docs/themes.md) as the single source of truth—do not duplicate their token tables here.

## Workflow

1. **Read contracts and reuse the fixed UI Kit.**
   - Read [`web-ui/DESIGN_SYSTEM.md`](../../../web-ui/DESIGN_SYSTEM.md), [`web-ui/components.json`](../../../web-ui/components.json), [`docs/themes.md`](../../../docs/themes.md), and [`dev/practices.md`](../../../dev/practices.md) section 4.
   - Reuse the standardized UI Kit (`NumberStepper`, `SegmentedControl`, `ActionBar`, `SecretInput`, `SearchField`, `KeyCap`, `Button loading`, `SchemaForm` incl. `compact`, `ConfirmDialog`, `CommandPalette`, `MediaLightbox`, `MediaView`, safe `react-markdown` + `remark-gfm` in `Prose.tsx`, and `patterns.tsx`), `web-ui/src/state/app.tsx`, and headless modules in `web/shared/` instead of duplicating state machines or inventing parallel controls.
   - *Done when*: every needed control maps to an existing primitive or headless helper.
2. **Respect component, dependency, and protocol boundaries.**
   - **Radix UI only**: `web-ui/components.json` pins `style: "new-york"`, while Radix-only (`radix-ui`) is enforced through `web-ui/package.json` dependencies and source imports. Never mix Base UI into `web-ui/`.
   - **Supply-chain gates**: honor `pnpm-workspace.yaml` (`minimumReleaseAge: 10080`, `blockExoticSubdeps: true`) without bypass flags.
   - **Zero per-plugin hardcoding**: gameplay plugins communicate solely through the kernel's 5-block protocol (`text`, `card` incl. `card.media`, `choices`, `form`, `sound`). Never add plugin-specific UI branches; render plugin forms generically via `form-block` (`point-buy` budget/costs, `inline` toolbars) and card media via `MediaView`.
   - **React 19 hygiene & budget**: function components everywhere (except the React class `ErrorBoundary`, which requires `getDerivedStateFromError`/`componentDidCatch`), zero `forwardRef`, zero `any`, zero `dangerouslySetInnerHTML`/`innerHTML`/`rehype-raw`, zero AI SDK imports, zero `GET EventSource`—use POST fetch SSE `streamGameEvents`, pure ASCII in all `.ts`/`.tsx` files, stay within `scripts/check.ts` line limits (`web-ui <= 19500`), and never persist visitor/provider API keys client-side.
   - *Done when*: code uses only sanctioned primitives, passes strict TypeScript, and keeps all mutations authoritative.
3. **Preserve hard themeability, nonce CSP, Floating Panel, and 4-Layer Safe Mode.**
   - **Hard themeability invariant**: every new primitive and feature container MUST carry a semantic `data-slot="..."` attribute (preserving `data-plugin="<id>"` on plugin blocks), use semantic tokens only (zero hardcoded hex/rgb, zero inline `style={{...}}` that blocks CSS overrides), and rely on Tailwind `@layer utilities` / `@layer components` (including Home layouts `cinema`/`editorial`/`workbench`) so unlayered Theme Pack CSS overrides any element with zero `!important`. Keep native `<progress>` inside meters, named groups (`group/<name>`, never bare `.group`), and `@media (prefers-reduced-motion: reduce)` neutralization on any ambient animation.
   - **Theme Packs & Floating Panel**: support all 5 dual-mode built-in packs (`default`, `ink-mist`, `lantern-chronicle`, `midnight-dossier`, `breeze-stage`), declarative `theme.json` `settings` via compact `SchemaForm`, Global/World/Save scopes, and `useLayoutEffect` CSS variable positioning for `floating-panel` (never CSP-unsafe inline `<style>` tags).
   - **Strict nonce CSP & Safe Mode**: maintain `style-src 'self' 'nonce-...'` (`0` `'unsafe-inline'`, `assetsInlineLimit: 0`) and preserve all 4 Safe Mode layers (`?safe=1` banner, 5× quick `Escape`, 15s external/custom trial, 300ms `<main>` + `[data-slot="settings-trigger"]` visibility sentinel).
   - **Overlay lifecycle**: mount `OverlayTracker` / `useTrackOverlay()` only while actually open (dialogs, sheets, selects, and dropdown menus) so `openOverlays` tracks active count and returns to `0` when closed, and pair it with `FocusRestorer` (`web-ui/src/state/overlays.tsx`) to restore focus to the trigger on close. Keep skip-to-content focus local (`e.preventDefault()`, never mutating `location.hash`).
   - *Done when*: all 5 dual-mode Theme Packs, declarative settings, floating panels, and nested overlays work with `0` CSP violations.
4. **Enforce 100% i18n and WCAG 2.2 AA accessibility.**
   - Route every visible label, placeholder, tooltip, aria-label, close label (`closeLabel={t("close")}`), and error through `useApp().t()` across `en`, `zh`, `ja`, and `ru` (zero hardcoded UI strings, zero missing keys).
   - Forward accessible names to custom controls (`Slider` thumbs, `IconButton`), sync roving DOM `.focus()` with `aria-controls`/`aria-labelledby` on custom tablists, keep array-row IDs unique, and preserve WCAG 2.2 AA contrast across `#hex`/`rgb()`/`hsl()`.
   - *Done when*: keyboard navigation, focus restoration, and localized UI work cleanly in desktop and 390px mobile layouts with `0px` horizontal overflow.
5. **Verify end-to-end on a real server before delivery.**
   - Run:
     ```sh
     pnpm --dir web-ui run check
     pnpm check
     node --test --test-timeout=60000 tests/browser/react-home.spec.ts tests/browser/react-game.spec.ts tests/browser/react-settings.spec.ts
     ```
   - Assert `0` `securitypolicyviolation` CSP events, `0` `pageerror`, `0` `console.error`, and `0` unexpected `HTTP >= 400`.
   - Keep browser tests lean: test plugin/protocol logic in fast `tests/*.test.ts`, add UI/regression assertions to the matching existing domain spec using shared `tests/browser/harness.ts` helpers (1 Chromium launch per file, zero duplicated mock servers or CSP wrappers), and delete superseded specs in the same PR.
   - Visually inspect real Chromium renders across desktop dark, desktop light, and 390px phone (`zh-CN` or long-label locale); copy `~/.covel-v3/games.db*` to a temporary folder outside the repo when testing real saves and delete the copy afterward.
   - *Done when*: all checks pass on clean HEAD and visual checks confirm crisp layout and contrast.
