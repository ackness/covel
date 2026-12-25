# Covel V3 Web UI Design System

> **North Star**: **Clean, Efficient, Beautiful, Intuitive, Elegant, Animated**

This document is the shared UI contract for all feature slices (`src/features/home`, `src/features/game`, `src/features/settings`, `src/features/game-settings`). Reuse these tokens, primitives, and composites rather than inventing ad-hoc styles.

## 1. Layered Surfaces, Elevation & Theme Bridge

All Tailwind v4 / shadcn color tokens (`@theme inline` in `src/index.css`) bind directly to V3's 8 theme stylesheets (`/themes/<id>/theme.css`), dark/light `light-dark()` pairs, and live Appearance overrides:

- **4 Surface Levels**: `--ground` (`bg-background`, page canvas) -> `--surface` (`bg-card`, rail/cards) -> `--raised` (`bg-secondary`, controls/hover plates) -> `--dialog-bg` (`bg-popover`, modals/sheets/menus).
- **Elevation**: `--shadow-sm` (cards/buttons), `--shadow-md` (menus/popovers/toasts), `--shadow-lg` (dialogs/sheets). Borders default to hairline `--line` (`border-border`), inputs to `--line-strong` (`border-input`).
- **Strict Z-Index Ladder** (never use arbitrary `z-[999]`):
  - `--z-base: 0` (backdrops), `--z-sticky: 20` (sticky headers), `--z-topbar: 30` (rail/mobile nav), `--z-overlay: 40` (scrim), `--z-sheet: 50` (drawers/sheets), `--z-dialog: 60` (dialogs/confirm), `--z-popover: 70` (select/menu/tooltip/popover), `--z-toast: 80` (toast viewport).

## 2. Typography & Motion

- **3 Font Roles**: `--font-ui` (UI chrome), `--font-story` (`.covel-prose` reading canvas with `--story-size`/`--story-leading`/`--story-gap`), `--font-mono` (`.covel-tabular` for HP, dice, turns, tokens, costs).
- **Motion Tokens**: `--dur-fast: 120ms`, `--dur-base: 180ms`, `--dur-overlay: 260ms`, `--ease-out: cubic-bezier(0.16, 1, 0.3, 1)`.
- **Built-in GPU-Composited Utilities** (`src/index.css`, all disabled under `prefers-reduced-motion: reduce`):
  - Overlays: Radix `data-[state=open/closed]` animations on Dialog, Sheet (left/right/bottom), Popover, Select, DropdownMenu, Collapsible, and Toast (enter + smooth exit).
  - Content & Stage: `.anim-prose-in` (180ms fade + 6px rise), `.anim-view-swap` (180ms view fade), `.anim-backdrop` (260ms crossfade), `.anim-portrait` (200ms speaker spotlight transition), `.covel-shimmer` (async `AssetImage` placeholder), `Progress`/`MeterBar` smooth `transition-[width]`, tactile `active:scale-[0.985]` on buttons and `SurfaceCard interactive`.

## 3. Three-Tier Notification System

Never use native `alert()`, `confirm()`, or `prompt()`:

1. **Tier 1 — Toast (`useToast()` from `@/state/toast.tsx`)**: Transient action feedback (`Saved`, `Copied`, `Restored`, `Key cleared`). Max 4 visible, auto-dismisses at 4.5s, positioned above mobile bottom nav.
2. **Tier 2 — Inline Alert (`<Alert>` from `@/components/ui/alert.tsx`)**: Persistent banners, connection/model notices, and form validation errors (`variant="destructive"` announces with `aria-live="assertive"`).
3. **Tier 3 — ConfirmDialog (`useConfirm()` from `@/components/ConfirmDialog.tsx`)**: Irreversible or destructive actions (Delete save, Reset settings, Revoke permission). Supports `extraAction` (e.g. Download before delete) and async `onConfirm` returning an error string to stay open for retry.

## 4. Primitives & Composites

- **Button Matrix** (`@/components/ui/button.tsx`): `primary` (one main CTA per view/dialog), `secondary`, `outline`, `ghost`, `destructive`, `link`; sizes `xs`, `sm`, `md`, `lg`, `icon`, `icon-sm`; built-in `loading` spinner (`aria-busy`).
- **`IconButton`**: Required for all icon-only actions — enforces `aria-label: string` at the TypeScript level.
- **Radix Primitives** (`@/components/ui/*`): Every wrapper emits `data-slot="..."` and requires localized `closeLabel={t("close")}` on closable overlays (`DialogContent`, `SheetContent`, `ToastProvider`).
- **Composites** (`@/components/patterns.tsx`): `SettingRow`, `PanelSection`, `SurfaceCard`, `EmptyState`, `StatusBadge`, `MeterBar`, `ModalHeader`, `ActionFooter`.
- **Resilience & Media**: `ErrorBoundary` (`@/components/ErrorBoundary.tsx`), `AssetImage` (`@/components/AssetImage.tsx`, ref-counted async asset poller), `SchemaForm` (`@/components/SchemaForm.tsx` + `schema-form-types.ts`).

## 5. Engineering, i18n & Accessibility Rules

- **100% i18n**: Zero hardcoded visible strings or English `aria-label` defaults in `src/`. Use `useApp().t(key, values)` from `/start` (`en`, `zh`, `ja`, `ru`). Any new generic key must be added to all 4 `cli/texts/*/texts.json` files.
- **WCAG 2.2 AA & Keyboard**: Preserve `<a href="#main-content">` skip link, semantic landmarks (`<nav>`, `<main>`, `<header>`), single `<h1>` per view, `aria-hidden="true"` on decorative Lucide icons, `:focus-visible` ring, `100dvh` + `env(safe-area-inset-bottom)`, and logical spacing (`ps-*`/`pe-*`/`start-*`/`end-*`) for RTL.
- **React 19 & shadcn/ui Conventions**: Standard `components.json` (Tailwind v4 CSS-first, `rsc: false`, `@/lib/utils` for `cn()`), plain function components (zero `forwardRef`), custom hooks under `src/hooks/*` (`useSyncExternalStore` for external stores, no state-sync `useEffect` anti-patterns), `strict: true` with zero `any`, pure ASCII in `.ts`/`.tsx` files, zero `dangerouslySetInnerHTML`/`innerHTML`/inline scripts, and direct imports from `@/lib/headless.ts` for shared pure V3 logic.
