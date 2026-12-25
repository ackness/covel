---
name: covel-webui
description: Build, modify, or verify Covel V3 React 19, shadcn/ui, and Tailwind v4 interfaces under web-ui/ while preserving strict per-request nonce CSP, the 8-theme CSS bridge, 100% 4-locale i18n, and WCAG 2.2 AA accessibility. Use when creating or editing web-ui/ features, components, styles, or React Playwright tests.
---

# Covel V3 Web UI (`web-ui/`) Development

Build and polish `web-ui/` features on React 19, shadcn/ui, and Tailwind v4. Keep [`web-ui/DESIGN_SYSTEM.md`](../../../web-ui/DESIGN_SYSTEM.md) and [`web-ui/components.json`](../../../web-ui/components.json) as the single source of truth for tokens, primitives, z-index layers, and React 19 rules—do not duplicate or contradict them.

## Workflow

1. **Read contracts and reuse existing layers.**
   - Read [`web-ui/DESIGN_SYSTEM.md`](../../../web-ui/DESIGN_SYSTEM.md), [`web-ui/components.json`](../../../web-ui/components.json), and [`dev/practices.md`](../../../dev/practices.md) section 4.
   - Inspect `web-ui/src/state/app.tsx`, `web-ui/src/components/patterns.tsx`, `web-ui/src/components/ui/*`, and `web-ui/src/lib/headless.ts`.
   - Share headless client logic from `web/page/` instead of copying state machines; respect slice ownership when parallel branches are active.
   - *Done when*: you know which primitives, composites, and headless helpers to reuse without inventing parallel abstractions.
2. **Respect component, dependency, and code boundaries.**
   - **Radix UI only**: `web-ui/components.json` pins `style: "new-york"`, while Radix-only (`radix-ui`) is enforced through `web-ui/package.json` dependencies and source imports. Never mix Base UI into `web-ui/`.
   - **Supply-chain gates**: honor `pnpm-workspace.yaml` (`minimumReleaseAge: 10080`, `blockExoticSubdeps: true`) without bypass flags.
   - **React 19 hygiene**: function components everywhere (except the React class `ErrorBoundary`, which requires `getDerivedStateFromError`/`componentDidCatch`), zero `forwardRef`, zero `any`, zero `dangerouslySetInnerHTML`/`innerHTML`, zero AI SDK imports, zero `GET EventSource`—use POST fetch SSE `streamGameEvents`, pure ASCII in all `.ts`/`.tsx` files (`scripts/check.ts` enforces this), and zero client persistence of visitor/provider API keys.
   - *Done when*: implementation uses only sanctioned primitives, passes strict TypeScript, and keeps all state transitions authoritative.
3. **Preserve the 8-theme CSS bridge, nonce CSP, and overlay lifecycle.**
   - Map Tailwind tokens one-way onto V3's 8 themes via `@theme inline`; preserve `.game`, `[data-plugin="..."]`, native `<progress>` inside meters, and named groups (`group/<name>`, never bare `.group`—collides with `themes/book/theme.css`).
   - Use the defined z-index ladder (`--z-sheet: 50`, `--z-dialog: 60`, `--z-confirm: 65`, `--z-popover: 70`, `--z-toast: 80`), never ad-hoc `z-[...]`.
   - Maintain strict per-request nonce CSP (`style-src 'self' 'nonce-...'`, zero `'unsafe-inline'`, zero unnonced runtime `<style>` tags, `assetsInlineLimit: 0`).
   - Mount `OverlayTracker` / `useTrackOverlay()` only inside open portals (including dialogs, sheets, and dropdown menus) so `openOverlays` tracks active count and returns to `0` when closed, and pair it with `FocusRestorer` (`web-ui/src/state/overlays.tsx`) to restore focus to the trigger on close. Keep skip-to-content focus local (`e.preventDefault()`, never mutating `location.hash`).
   - *Done when*: all 8 themes (14 supported theme/mode combinations), custom Appearance tokens, and nested overlays work with zero CSP violations.
4. **Enforce 100% i18n and WCAG 2.2 AA accessibility.**
   - Route every visible label, placeholder, tooltip, aria-label, close label (`closeLabel={t("close")}`), and error through `useApp().t()` across `en`, `zh`, `ja`, and `ru` (zero hardcoded UI strings, zero missing keys across locales).
   - Forward accessible names to custom controls (`Slider` thumbs, `IconButton`), sync roving DOM `.focus()` with `aria-controls`/`aria-labelledby` on custom tablists, generate unique DOM IDs for keyed array rows, and preserve WCAG 2.2 AA contrast across `#hex`, `rgb()`, and `hsl()` colors.
   - *Done when*: keyboard navigation, focus restoration, and localized UI work cleanly in both desktop and 390px mobile layouts with `0px` horizontal overflow.
5. **Verify on a real `--ui react` server before delivery.**
   - Run:
     ```sh
     pnpm --dir web-ui run check
     pnpm check
     node --test --test-timeout=60000 tests/browser/react-home.spec.ts tests/browser/react-game.spec.ts tests/browser/react-settings.spec.ts
     ```
   - Assert `0` `securitypolicyviolation` CSP events, `0` `pageerror`, `0` `console.error`, and `0` unexpected `HTTP >= 400`.
   - Visually inspect real Chromium renders across desktop dark, desktop light, and 390px phone (`zh-CN` or long-label locale). When testing real saves, copy `~/.covel-v3/games.db*` to a temporary directory outside the repo and delete the copy afterward.
   - *Done when*: all checks pass on a clean HEAD and visual checks confirm crisp layout and contrast.
