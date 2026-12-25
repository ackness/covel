# Covel V3 Web UI Design System

> **North Star**: **Clean, Efficient, Beautiful, Intuitive, Elegant, Animated**

This document is the shared architecture and UI contract for Slices 1–4 (`src/features/{home,game,settings,game-settings}`). Reuse these tokens, primitives, and patterns rather than inventing ad-hoc styles or conflicting libraries.

## 1. Layered Surfaces, Elevation & 8-Theme Bridge

All Tailwind v4 / shadcn color tokens (`@theme inline` in `src/index.css`) bind one-way onto V3's 8 theme stylesheets (`/themes/<id>/theme.css`), dark/light `light-dark()` pairs (`@custom-variant dark` bound to `html[data-mode="dark"]`), and live Appearance overrides:

- **4 Surface Levels**: `--ground` (`bg-background`) -> `--surface` (`bg-card`; intentionally `transparent` in `Book`) -> `--raised` (`bg-secondary`) -> `--dialog-bg` (`bg-popover`, always opaque). Note: V3 `--muted` is foreground ink (`--color-muted-foreground`), never a background fill!
- **Gradients & Control Contrast**: Preserve full `background` values (`--page-bg`, `--accent-bg`, `--fill`) so `Aurora` and `Nocturne` gradients render intact. Control borders use `--line-strong` (`>= 3:1` WCAG 2.2 contrast on Light Panel); `--line` is reserved for decorative dividers.
- **Theme/World DOM Contract**: Keep native `<progress>` inside `Progress`/`MeterBar` (preserves `themes/book/theme.css` and `worlds/mistport/style.css` `.row:not(:has(progress))`), keep `.game` / `[data-plugin="..."]` hooks, and NEVER use bare Tailwind `.group` (collides with `themes/book/theme.css:103` — use named groups like `group/card`).
- **Strict Z-Index Ladder** (never use ad-hoc `z-[999]`):
  - `--z-base: 0` (backdrops), `--z-sticky: 20` (headers), `--z-topbar: 30` (rail/mobile nav), `--z-sheet: 50` (drawers + backdrop), `--z-dialog: 60` (dialogs + backdrop), `--z-confirm: 65` (ConfirmDialog + backdrop — dims Sheets & Dialogs cleanly!), `--z-popover: 70` (select/menu/tooltip/popover), `--z-toast: 80` (toast viewport).

## 2. Typography, Layout & Motion

- **3 Font Roles**: `--font-ui`, `--font-story` (`.covel-prose` with `--story-size`/`--story-leading`/`--story-gap`), `--font-mono` (`.covel-tabular` for HP, dice, turns, tokens, costs).
- **Modern CSS**: Use named `@container` queries (`@container/side`, `@container/stage`, `@container/settings`) for adaptive cards while keeping `64rem` viewport handoff for desktop rail vs mobile Sheet. Use `.covel-scroll` (`scrollbar-gutter: stable` native scroll container) and `Textarea autoGrow` (`field-sizing: content` capped at `11rem` with `rows` fallback).
- **Motion Tokens** (`prefers-reduced-motion: reduce` disables all): `--dur-fast: 120ms`, `--dur-base: 180ms`, `--dur-overlay: 260ms`, `--ease-out: cubic-bezier(0.16, 1, 0.3, 1)`. Built-in utilities: Radix `data-[state]` animations, `.anim-prose-in`, `.anim-view-swap`, `.anim-backdrop`, `.anim-portrait`, `.covel-shimmer`, `active:scale-[0.985]`.

## 3. Three-Tier Notifications & Modal State

Never use native `alert()`, `confirm()`, or `prompt()`. Every `Dialog`, `Sheet`, and `ConfirmDialog` automatically registers via `useTrackOverlay()` into `useApp().openOverlays` (replacing legacy `dialog[open]` queries for deferring cross-tab Home reloads and blocking game/stage hotkeys):

1. **Tier 1 — Toast (`useToast()`)**: Transient action feedback (`Saved`, `Copied`, `Restored`). Deduplicates active toasts deterministically, max 4 visible, auto-dismisses at 4.5s above mobile nav.
2. **Tier 2 — Inline Alert (`<Alert>`)**: Persistent contextual notices & form errors (`variant="destructive"` uses `aria-live="assertive"`).
3. **Tier 3 — ConfirmDialog (`useConfirm()`)**: Destructive confirmations (`--z-confirm: 65`, dims parent Sheets/Dialogs cleanly), supporting `extraAction` (e.g. Download before delete) and retryable async `onConfirm`.

## 4. Primitives, Composites & Strict CSP

- **Radix UI Only**: `components.json` is pinned to `style: "new-york"` with `radix-ui` (`@/lib/utils` for `cn()`). Never mix Base UI into `web-ui/`.
- **Strict Nonce CSP (Zero `'unsafe-inline'`)**: `web/server.ts` injects a per-request random nonce (`<meta name="csp-nonce">`) paired with `style-src 'self' 'nonce-...'`, `script-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`. `initCspNonce()` feeds `get-nonce` (`react-style-singleton`) and Radix `SelectPrimitive.Viewport`; `ScrollArea` uses native `.covel-scroll` (zero runtime `<style>` injection); Vite sets `assetsInlineLimit: 0` and handles `vite:preloadError` without force-reloading mid-draft.
- **Primitives & Composites**: `Button` + `IconButton` (enforces `aria-label`), `data-slot` on every primitive, required localized `closeLabel={t("close")}`, `patterns.tsx` (`SettingRow`, `PanelSection`, `SurfaceCard`, `EmptyState`, `StatusBadge`, `MeterBar`, `ModalHeader`, `ActionFooter`), `ErrorBoundary`, `AssetImage`, `SchemaForm` contract, and `src/hooks/*`.

## 5. React 19 Architecture Do / Don't & Migration Policy

- **DO**: Use **POST fetch SSE** (`streamGameEvents`, NEVER `GET EventSource`) with one authoritative session store per open game; `useSyncExternalStore` for external stores (`location.hash`, reading/sound prefs); `React.lazy` + `Suspense` + scoped `<ErrorBoundary>` for heavy views/overlays; `useTransition`/`useDeferredValue` ONLY for search/filter/graph (keep composer, Stop, choices, `seen` synchronous); pure function components (zero `forwardRef`, zero `any`, zero state-sync `useEffect` anti-patterns); pure ASCII in `.ts`/`.tsx` (enforced by `scripts/check.ts`); zero `dangerouslySetInnerHTML`/`innerHTML`; 100% i18n via `useApp().t()` (plus `bootstrap-texts.json` for pre-`/start` offline recovery).
- **DO NOT**: Never use `useOptimistic` for committed steps, permissions, branches, or saves (at most a pending player bubble); never use `useActionState` as a substitute for SSE `views` readiness; skip React Compiler in the initial wave; skip `content-visibility: auto` on story history (breaks reading-window scroll anchoring); skip `<Activity>` on live game/sound/API-key forms; skip `ViewTransition` on streaming turns; never persist API keys in store snapshots, exports, or Vite env.
- **Migration Mode (`--ui=legacy|react`)**: During Slices 1–4, `createWeb` and `web/serve.ts` explicitly default to `legacy` (never silently auto-taking over when `web-ui/dist` exists; invalid values and missing `dist` under `--ui=react` fail loudly). `Dockerfile` and `desktop/scripts/stage.ts` remain explicitly on `legacy` until all 4 slices pass full parity & cutover verification.
